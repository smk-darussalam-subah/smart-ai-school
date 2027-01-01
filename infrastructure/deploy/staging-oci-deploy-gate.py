#!/usr/bin/env python3
"""Admit one approved OCI rollout from the low-privilege staging SSH account."""
import argparse
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import socket
import stat
import struct
import subprocess
import sys
import time

CONFIG = Path("/etc/diis/staging-oci-deploy")
STATE = Path("/home/appuser/.local/state/diis-oci-deploy")
PAIR_STATE = STATE.with_name("diis-staging-pair")
IMAGE_APPROVALS = Path("/var/lib/diis/staging-oci/approvals")
STAGING_CHECKOUT = Path("/opt/diis-staging/smart-ai-school")
SOCKET = "/run/diis-staging-oci-deploy.sock"
SSH_USER = "diis-stage-ssh"
WORKER_USER = "appuser"
REQUEST = re.compile(r"diis-staging-oci-deploy-v1 ([0-9a-f]{40}) ([1-9][0-9]{0,14}) ([1-9][0-9]{0,3}) ([0-9a-f]{64})")
APPLIED = "DIIS_STAGING_OCI_DEPLOY_APPLIED"
MAX_FRAME = 256
RUN_TIMEOUT = 1200


class Rejected(ValueError):
    pass


def require(ok, reason):
    if not ok:
        raise Rejected(reason)


def request_fields(line):
    match = REQUEST.fullmatch(line)
    require(match is not None, "command-denied")
    return match.groups()


def directory(path, owner):
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == owner and not info.st_mode & 0o022
            and path.resolve() == path, "unsafe-directory")


def root_file(path, maximum):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW), "rb") as stream:
        info = os.fstat(stream.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022
                and 0 < info.st_size <= maximum, "unsafe-trusted-file")
        data = stream.read(maximum + 1)
        require(len(data) == info.st_size, "trusted-file-drift")
        return data


def unique_fields(items):
    result = {}
    for key, value in items:
        require(key not in result, "duplicate-approval-field")
        result[key] = value
    return result


def approval(path, fields, worker_hash):
    obj = json.loads(root_file(path, 8192), object_pairs_hook=unique_fields)
    revision, run, attempt, receipt = fields
    expected = {"environment": "staging", "revision": revision, "run": run,
                "attempt": attempt, "receipt": receipt, "workerSha256": worker_hash}
    required = set(expected) | {"expiresUnix"}
    require(isinstance(obj, dict) and set(obj) == required and all(obj[k] == v for k, v in expected.items()),
            "approval-mismatch")
    expiry = obj["expiresUnix"]
    require(type(expiry) is int and 0 < expiry - time.time() <= 24 * 3600, "approval-expired-or-unbounded")
    return obj


@contextmanager
def run_lock(path):
    fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and not info.st_mode & 0o077,
                "unsafe-run-lock")
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
    finally:
        os.close(fd)


def verify_active_pair(revision, receipt_digest, *, allow_inactive=False):
    raw = root_file(IMAGE_APPROVALS / f"{receipt_digest}.json", 65536)
    require(hashlib.sha256(raw).hexdigest() == receipt_digest, "active-pair-receipt-drift")
    receipt = json.loads(raw, object_pairs_hook=unique_fields)
    release = receipt["release"]
    schema = receipt["schema"]
    require(schema in ("diis-staging-verified-offline-v1", "diis-staging-verified-pull-v2")
            and receipt["revision"] == revision
            and re.fullmatch(rf"{revision[:12]}-[1-9][0-9]{{0,14}}-[1-9][0-9]{{0,3}}-[ab]", release),
            "active-pair-receipt-mismatch")
    active = PAIR_STATE / "gate/active"
    require(not (PAIR_STATE / "journal.json").exists(), "active-pair-transition-pending")
    if not (active.is_symlink() and os.readlink(active) == f"releases/{release}"):
        require(allow_inactive, "approved-pair-not-active")
        return False
    pair = json.loads((PAIR_STATE / f"{release}.json").read_bytes(), object_pairs_hook=unique_fields)
    images = receipt["images"]
    # The inbox import requires containerd. Docker records the platform manifest ID.
    expected = {name: (images[name]["platformDigest"] if schema == "diis-staging-verified-offline-v1"
                       else images[name]["reference"].rsplit("@", 1)[-1]) for name in ("api", "web")}
    require(pair["revision"] == revision and pair["key"] == release and pair["slot"] == release[-1]
            and pair["sourceReceiptSha256"] == receipt_digest and pair["imageReferences"] == images
            and all(re.fullmatch(r"sha256:[0-9a-f]{64}", digest) and pair["images"][name] == digest
                    for name, digest in expected.items()),
            "active-pair-image-mismatch")
    return True


def deploy(fields):
    worker = pwd.getpwnam(WORKER_USER)
    require(os.geteuid() == worker.pw_uid and worker.pw_uid != 0, "wrong-worker-user")
    directory(CONFIG.parent, 0)
    directory(CONFIG, 0)
    directory(CONFIG / "approvals", 0)
    directory(STATE, worker.pw_uid)
    require(not STATE.stat().st_mode & 0o077, "unsafe-run-state")
    revision, run, attempt, receipt = fields
    identity = f"{run}-{attempt}"
    plan = CONFIG / "approvals" / f"{identity}.json"
    script = root_file(CONFIG / "rollout.sh", 65536)
    fingerprint = hashlib.sha256(script).hexdigest()
    expected = approval(plan, fields, fingerprint)
    claim = STATE / f"{identity}.started"
    done = STATE / f"{identity}.done"
    serialized = (" ".join(fields) + "\n").encode()
    with run_lock(STATE / ".lock"):
        require(approval(plan, fields, fingerprint) == expected, "approval-changed")
        if done.exists():
            require(done.read_bytes() == serialized, "completed-request-mismatch")
            verify_active_pair(revision, receipt)
            return
        require(not claim.exists(), "attempt-already-consumed")
        already_active = verify_active_pair(revision, receipt, allow_inactive=True)
        env = {
            "PATH": "/usr/local/bin:/usr/bin:/bin",
            "HOME": worker.pw_dir,
            "USER": WORKER_USER,
            "DIIS_GITHUB_REF": "refs/heads/staging",
            "DIIS_DEPLOY_BRANCH": "staging",
            "DIIS_EXPECTED_SHA": revision,
            "DIIS_RUN_ID": run,
            "DIIS_RUN_ATTEMPT": attempt,
            "DIIS_STAGING_DIGEST_RECEIPT_SHA256": receipt,
        }
        # Consume authorization before launching. An interrupted attempt needs review and a new approval.
        with claim.open("xb") as marker:
            marker.write(serialized)
            marker.flush()
            os.fsync(marker.fileno())
        sync_dir = os.open(STATE, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(sync_dir)
            if already_active:
                # Confirm an approved pair left serving after a lost or rejected acknowledgement.
                controller = STAGING_CHECKOUT / "infrastructure/deploy/staging-pair-rollout.py"
                result = subprocess.run(["/usr/bin/python3", "-IB", str(controller), "preflight"],
                                        stdin=subprocess.DEVNULL, env=env, cwd=STAGING_CHECKOUT / "infrastructure/docker",
                                        stdout=sys.stderr, timeout=60)
            else:
                # A command such as docker compose run can read stdin. Keep it separate from the program.
                result = subprocess.run(["/bin/bash", "-c", script], stdin=subprocess.DEVNULL, env=env,
                                        cwd=worker.pw_dir, stdout=sys.stderr, timeout=RUN_TIMEOUT)
            require(result.returncode == 0, "staging-worker-failed")
            verify_active_pair(revision, receipt)
            os.replace(claim, done)
            os.fsync(sync_dir)
        finally:
            os.close(sync_dir)


def receive_frame(connection):
    with connection.makefile("rb") as stream:
        frame = stream.read(MAX_FRAME + 1)
    require(0 < len(frame) <= MAX_FRAME and frame.endswith(b"\n"), "bad-request-frame")
    return frame[:-1].decode("ascii")


def serve(connection):
    peer = connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
    _, uid, _ = struct.unpack("3i", peer)
    require(uid != 0 and uid != os.geteuid() and uid == pwd.getpwnam(SSH_USER).pw_uid, "wrong-socket-peer")
    connection.settimeout(5)
    deploy(request_fields(receive_frame(connection)))
    connection.settimeout(5)
    connection.sendall((APPLIED + "\n").encode())


def relay():
    require(os.geteuid() == pwd.getpwnam(SSH_USER).pw_uid, "wrong-ssh-user")
    line = os.environ.get("SSH_ORIGINAL_COMMAND", "")
    request_fields(line)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        connection.settimeout(RUN_TIMEOUT + 20)
        connection.connect(SOCKET)
        connection.sendall((line + "\n").encode())
        connection.shutdown(socket.SHUT_WR)
        require(receive_frame(connection) == APPLIED, "staging-host-rejected")
    print(APPLIED)


def main():
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument("mode", choices=("ssh", "worker"))
    args = parser.parse_args()
    try:
        if args.mode == "ssh":
            relay()
        else:
            os.umask(0o077)
            with socket.socket(fileno=0) as connection:
                serve(connection)
    except (Rejected, OSError, ValueError, TypeError, KeyError, subprocess.TimeoutExpired) as error:
        reason = str(error) if isinstance(error, Rejected) else "unavailable"
        print(f"DIIS_STAGING_OCI_DEPLOY_REJECTED reason={reason}", file=sys.stderr)
        return 64
    return 0


if __name__ == "__main__":
    sys.exit(main())
