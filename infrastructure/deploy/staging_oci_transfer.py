#!/usr/bin/env python3
"""Receive a reviewed staging OCI pair without a registry credential or a remote shell."""
import argparse
import base64
from contextlib import contextmanager
from dataclasses import dataclass
import hashlib
import io
import json
import os
from pathlib import Path
import re
import signal
import stat
import sys
import tarfile
import tempfile

if os.name == "posix":
    import fcntl

SSH_COMMAND = "diis-staging-oci-receive-v1"
PACKAGES = {"api": "diis-api", "web": "diis-web"}
REGISTRY = "ghcr.io/smk-darussalam-subah"
HASH = re.compile(r"[0-9a-f]{64}")
DIGEST = re.compile(r"sha256:[0-9a-f]{64}")
IMAGE_MANIFEST = "application/vnd.oci.image.manifest.v1+json"
IMAGE_CONFIG = "application/vnd.oci.image.config.v1+json"
IMAGE_LAYERS = {
    "application/vnd.oci.image.layer.v1.tar",
    "application/vnd.oci.image.layer.v1.tar+gzip",
    "application/vnd.oci.image.layer.v1.tar+zstd",
}
MAX_RECEIPT_BYTES = 65536
MAX_CONFIG_BYTES = 32 * 1024**2
MAX_PAIR_BYTES = 16 * 1024**3
FREE_FLOOR = 24 * 1024**3
CHUNK = 1024**2
PULL_SCHEMA = "diis-staging-verified-pull-v2"
PRIVATE_SCHEMA = "diis-staging-verified-offline-v1"


class TransferError(ValueError):
    pass


def require(condition, reason):
    if not condition:
        raise TransferError(reason)


def sha(data):
    return hashlib.sha256(data).hexdigest()


@dataclass(frozen=True)
class Image:
    component: str
    manifest: bytes
    digest: str
    blobs: tuple

    @property
    def size(self):
        return sum(blob["size"] for blob in self.blobs)


def image_plans(images, *, private=False):
    require(isinstance(images, dict) and set(images) == set(PACKAGES), "transfer-unexpected-components")
    plans = []
    for component, package in PACKAGES.items():
        entry = images[component]
        prefix = f"{REGISTRY}/{package}@"
        if private:
            require("reference" not in entry and DIGEST.fullmatch(entry["platformDigest"]),
                    "transfer-invalid-private-digest")
            digest = entry["platformDigest"]
        else:
            reference = entry["reference"]
            digest = reference.removeprefix(prefix)
            require(reference.startswith(prefix) and DIGEST.fullmatch(digest), "transfer-invalid-reference")
        encoded = entry["platformManifestBase64"]
        require(isinstance(encoded, str) and len(encoded) <= MAX_RECEIPT_BYTES, "transfer-manifest-size")
        manifest = base64.b64decode(encoded, validate=True)
        require("sha256:" + sha(manifest) == digest, "transfer-manifest-digest")
        graph = json.loads(manifest)
        require(graph["schemaVersion"] == 2 and graph["mediaType"] == IMAGE_MANIFEST
                and "manifests" not in graph and isinstance(graph["layers"], list)
                and graph["layers"], "transfer-not-oci-platform-manifest")
        config, layers = graph["config"], graph["layers"]
        require(config["digest"] == entry["configDigest"] and config["mediaType"] == IMAGE_CONFIG,
                "transfer-config-digest")
        for blob in (config, *layers):
            require(DIGEST.fullmatch(blob["digest"]) and type(blob["size"]) is int
                    and 0 < blob["size"] <= MAX_PAIR_BYTES, "transfer-invalid-blob")
        require(config["size"] <= MAX_CONFIG_BYTES and all(blob["mediaType"] in IMAGE_LAYERS for blob in layers)
                and type(entry["layerBytes"]) is int and sum(blob["size"] for blob in layers) == entry["layerBytes"],
                "transfer-layer-binding")
        # Keep the order fixed and send a repeated digest only once per component.
        blobs = {}
        for blob in (config, *layers):
            require(blob["digest"] not in blobs or blobs[blob["digest"]] == blob, "transfer-ambiguous-blob")
            blobs[blob["digest"]] = blob
        plans.append(Image(component, manifest, digest, tuple(blobs.values())))
    require(sum(plan.size for plan in plans) <= MAX_PAIR_BYTES, "transfer-pair-limit")
    return plans


def receipt_image_plans(receipt):
    schema = receipt["schema"]
    require(schema in (PULL_SCHEMA, PRIVATE_SCHEMA), "transfer-approval-schema")
    if schema == PRIVATE_SCHEMA:
        origin = receipt["origin"]
        require(origin["repositoryId"] == 1505083679 and re.fullmatch(r"[a-f0-9]{40}", origin["workflowSha"])
                and set(origin["artifacts"]) == set(PACKAGES), "transfer-private-origin")
        for artifact in origin["artifacts"].values():
            require(type(artifact["artifactId"]) is int and artifact["artifactId"] > 0
                    and all(DIGEST.fullmatch(artifact[key]) for key in ("zipDigest", "rootDigest"))
                    and all(HASH.fullmatch(artifact[key]) for key in ("candidateReceiptSha256", "sbomSha256"))
                    and type(artifact["scan"]["critical"]) is int and artifact["scan"]["critical"] == 0,
                    "transfer-private-artifact")
        require(origin["artifacts"]["api"]["artifactId"] != origin["artifacts"]["web"]["artifactId"],
                "transfer-private-duplicate-artifact")
    return image_plans(receipt["images"], private=schema == PRIVATE_SCHEMA)


def safe_directory(path, owner, *, private=False):
    require(path.is_absolute() and path.resolve(strict=True) == path, "transfer-directory-path")
    st = path.stat()
    mask = 0o077 if private else 0o022
    require(stat.S_ISDIR(st.st_mode) and st.st_uid == owner and not st.st_mode & mask, "transfer-directory-permissions")


@contextmanager
def regular_file(path, *, owner=None, length=None):
    # Non-blocking open prevents an unexpected FIFO from suspending the receiver.
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        st = os.fstat(stream.fileno())
        require(stat.S_ISREG(st.st_mode), "transfer-not-regular-file")
        if owner is not None:
            require(st.st_uid == owner and not st.st_mode & 0o022, "transfer-file-permissions")
        if length is not None:
            require(st.st_size == length, "transfer-blob-size")
        yield stream


def approved_receipt_bytes(path, expected):
    require(HASH.fullmatch(expected) and path.name == expected + ".json", "transfer-receipt-name")
    safe_directory(path.parent, 0)
    for ancestor in path.parent.parents:
        st = ancestor.stat()
        require(st.st_uid == 0 and (not st.st_mode & 0o022 or st.st_mode & stat.S_ISVTX),
                "transfer-untrusted-approval-ancestor")
    with regular_file(path, owner=0) as stream:
        data = stream.read(MAX_RECEIPT_BYTES + 1)
    require(len(data) <= MAX_RECEIPT_BYTES and sha(data) == expected, "transfer-approval-receipt-drift")
    return data


def approved_receipt(path, expected):
    data = approved_receipt_bytes(path, expected)
    receipt = json.loads(data)
    return receipt_image_plans(receipt)


def copy_blob(source, destination, blob):
    remaining = blob["size"]
    checksum = hashlib.sha256()
    while remaining:
        data = source.read(min(remaining, CHUNK))
        require(data, "transfer-incomplete-blob")
        remaining -= len(data)
        checksum.update(data)
        destination.write(data)
    require("sha256:" + checksum.hexdigest() == blob["digest"], "transfer-blob-digest")


def available_bytes(path):
    usage = os.statvfs(path)
    return usage.f_bavail * usage.f_frsize


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def receive(approvals, inbox, source):
    require(os.name == "posix", "transfer-receiver-needs-posix")
    require(os.environ.get("SSH_ORIGINAL_COMMAND") == SSH_COMMAND, "transfer-command-denied")
    safe_directory(inbox, os.geteuid(), private=True)
    expected = source.readline(65).decode("ascii")
    require(len(expected) == 65 and expected.endswith("\n") and HASH.fullmatch(expected[:-1]),
            "transfer-header-invalid")
    expected = expected[:-1]
    approval = approvals / (expected + ".json")
    plans = approved_receipt(approval, expected)
    target = inbox / expected
    # Lock the inbox directory itself. All receivers serialize before allocating any image data.
    fd = os.open(inbox, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if target.exists() or target.is_symlink():
            safe_directory(target, os.geteuid(), private=True)
            with open(os.devnull, "wb") as sink:
                for plan in plans:
                    part = target / plan.component
                    safe_directory(part, os.geteuid(), private=True)
                    for blob in plan.blobs:
                        with regular_file(part / blob["digest"][7:], owner=os.geteuid(), length=blob["size"]) as saved:
                            copy_blob(saved, sink, blob)
                        copy_blob(source, sink, blob)
                require(not source.read(1), "transfer-trailing-bytes")
            approved_receipt(approval, expected)
            return expected
        require(available_bytes(inbox) >= FREE_FLOOR + sum(plan.size for plan in plans),
                "transfer-insufficient-disk")
        with tempfile.TemporaryDirectory(prefix=".incoming-", dir=inbox) as incoming:
            pair = Path(incoming) / "pair"
            pair.mkdir(mode=0o700)
            for plan in plans:
                part = pair / plan.component
                part.mkdir(mode=0o700)
                for blob in plan.blobs:
                    path = part / blob["digest"][7:]
                    with path.open("xb") as stream:
                        copy_blob(source, stream, blob)
                        stream.flush()
                        os.fsync(stream.fileno())
                sync_directory(part)
            require(not source.read(1), "transfer-trailing-bytes")
            sync_directory(pair)
            approved_receipt(approval, expected)
            os.rename(pair, target)
        os.fsync(fd)
    finally:
        os.close(fd)
    return expected


def send(receipt_path, layouts, destination):
    with regular_file(receipt_path) as stream:
        data = stream.read(MAX_RECEIPT_BYTES + 1)
    require(len(data) <= MAX_RECEIPT_BYTES, "transfer-receipt-size")
    receipt = json.loads(data)
    plans = receipt_image_plans(receipt)
    destination.write((sha(data) + "\n").encode("ascii"))
    for plan in plans:
        for blob in plan.blobs:
            path = layouts[plan.component] / "blobs" / "sha256" / blob["digest"][7:]
            with regular_file(path, length=blob["size"]) as source:
                copy_blob(source, destination, blob)


class VerifiedReader:
    def __init__(self, source):
        self.source = source
        self.checksum = hashlib.sha256()

    def read(self, size):
        data = self.source.read(size)
        self.checksum.update(data)
        return data


def import_tag(plan):
    return f"diis-staging-import-{plan.component}:{plan.digest[7:]}"


def write_oci_archive(inbox, expected, plan, output):
    require(HASH.fullmatch(expected), "transfer-header-invalid")
    pair = inbox / expected
    safe_directory(pair, os.geteuid(), private=True)
    part = pair / plan.component
    safe_directory(part, os.geteuid(), private=True)
    descriptor = {
        "mediaType": IMAGE_MANIFEST, "digest": plan.digest, "size": len(plan.manifest),
        "annotations": {
            "org.opencontainers.image.ref.name": plan.digest[7:],
            "io.containerd.image.name": f"docker.io/library/{import_tag(plan)}",
        },
    }
    documents = {
        "oci-layout": b'{"imageLayoutVersion":"1.0.0"}',
        "index.json": json.dumps({"schemaVersion": 2, "manifests": [descriptor]}).encode(),
        "blobs/sha256/" + plan.digest[7:]: plan.manifest,
    }
    # Build the archive locally. SSH input never provides a filename, OCI tag, or tar header.
    with tarfile.open(fileobj=output, mode="w", format=tarfile.USTAR_FORMAT) as archive:
        for name, data in documents.items():
            header = tarfile.TarInfo(name)
            header.size = len(data)
            archive.addfile(header, io.BytesIO(data))
        for blob in plan.blobs:
            name = blob["digest"][7:]
            with regular_file(part / name, owner=os.geteuid(), length=blob["size"]) as source:
                reader = VerifiedReader(source)
                header = tarfile.TarInfo("blobs/sha256/" + name)
                header.size = blob["size"]
                archive.addfile(header, reader)
                require(reader.checksum.hexdigest() == name, "transfer-staged-blob-digest")
    output.seek(0)


def expired(*_):
    raise TransferError("transfer-timeout")


def main():
    parser = argparse.ArgumentParser(allow_abbrev=False)
    modes = parser.add_subparsers(dest="mode", required=True)
    writer = modes.add_parser("send", allow_abbrev=False)
    for param in ("receipt", "api_layout", "web_layout"):
        writer.add_argument(param, type=Path)
    receiver = modes.add_parser("receive", allow_abbrev=False)
    receiver.add_argument("approvals", type=Path)
    receiver.add_argument("inbox", type=Path)
    args = parser.parse_args()
    try:
        if args.mode == "send":
            send(args.receipt, {"api": args.api_layout, "web": args.web_layout}, sys.stdout.buffer)
        else:
            os.umask(0o077)
            signal.signal(signal.SIGALRM, expired)
            signal.alarm(600)
            try:
                expected = receive(args.approvals, args.inbox, sys.stdin.buffer)
            finally:
                signal.alarm(0)
            print(f"STAGING_OCI_TRANSFER_READY receipt={expected}")
    except (ValueError, KeyError, TypeError, AttributeError, OSError) as error:
        reason = str(error) if isinstance(error, TransferError) else "transfer-invalid-or-unavailable"
        print(f"STAGING_OCI_TRANSFER_REJECTED reason={reason}", file=sys.stderr)
        return 64
    return 0


if __name__ == "__main__":
    sys.exit(main())
