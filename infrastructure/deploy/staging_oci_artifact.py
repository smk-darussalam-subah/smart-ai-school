#!/usr/bin/env python3
"""Prepare or verify the private Actions artifact used by the staging OCI receiver."""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import zipfile

import staging_oci_transfer as transfer

PRIVATE_REPO = "smk-darussalam-subah/ghcr804-seed-release-1221050338"
PRIVATE_REPO_ID = 1505161444
HANDOFF_WORKFLOW = ".github/workflows/staging-digest-deploy.yml"
ARTIFACT_NAME = "reviewed-staging-oci"
MAX_ARCHIVE_BYTES = transfer.MAX_PAIR_BYTES + 64 * 1024**2
SHA = re.compile(r"[0-9a-f]{40}")
NUMBER = re.compile(r"[1-9][0-9]{0,15}")


def checked(*args, **kwargs):
    result = subprocess.run(args, stderr=subprocess.PIPE, timeout=1200, **kwargs)
    transfer.require(result.returncode == 0, "staging-oci-dependency-failed")
    return result


def receipt_plans(raw, digest, revision, tree):
    transfer.require(len(raw) <= transfer.MAX_RECEIPT_BYTES and transfer.sha(raw) == digest,
                     "staging-oci-receipt-drift")
    receipt = json.loads(raw)
    transfer.require(receipt["schema"] == "diis-staging-verified-pull-v2"
                     and SHA.fullmatch(revision) and receipt["revision"] == revision and receipt["tree"] == tree,
                     "staging-oci-receipt-source")
    return transfer.image_plans(receipt["images"])


def checkout_tree(revision):
    commit, tree = checked("git", "rev-parse", "HEAD", "HEAD^{tree}", stdout=subprocess.PIPE).stdout.decode().splitlines()
    transfer.require(commit == revision, "staging-oci-checkout-drift")
    return tree


def private_auth(body, actor, token):
    transfer.require(actor and token, "staging-oci-reader-unavailable")
    encoded = base64.b64encode(f"{actor}:{token}".encode()).decode()
    fd = os.open(body, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as target:
        json.dump({"auths": {"ghcr.io": {"auth": encoded}}}, target)


def export_artifact(destination, revision, expected):
    transfer.require(os.environ.get("GITHUB_REPOSITORY") == PRIVATE_REPO and
                     os.environ.get("GITHUB_REPOSITORY_ID") == str(PRIVATE_REPO_ID)
                     and os.environ.get("GITHUB_REF") == "refs/heads/main"
                     and os.environ.get("GITHUB_EVENT_NAME") == "workflow_dispatch",
                     "staging-oci-untrusted-exporter")
    encoded = os.environ.pop("DIIS_APPROVED_RECEIPT_BASE64", "")
    transfer.require(0 < len(encoded) <= 4 * ((transfer.MAX_RECEIPT_BYTES + 2) // 3), "staging-oci-receipt-length")
    raw = base64.b64decode(encoded, validate=True)
    plans = receipt_plans(raw, expected, revision, checkout_tree(revision))
    token = os.environ.pop("DIIS_PACKAGE_JOB_TOKEN", "")
    actor = os.environ.get("GITHUB_ACTOR", "")
    destination.mkdir(mode=0o700)
    receipt_path = destination / "receipt.json"
    receipt_path.write_bytes(raw)
    with tempfile.TemporaryDirectory(prefix="diis-oci-download-", dir=destination.parent) as directory:
        scratch = Path(directory)
        auth = scratch / "registry.json"
        private_auth(auth, actor, token)
        layouts = {}
        for plan in plans:
            package = transfer.PACKAGES[plan.component]
            layout = scratch / plan.component
            checked("skopeo", "copy", "--src-authfile", str(auth), "--preserve-digests",
                    f"docker://{transfer.REGISTRY}/{package}@{plan.digest}", f"oci:{layout}:reviewed",
                    stdout=subprocess.PIPE)
            layouts[plan.component] = layout
        with (destination / "pair.bin").open("xb") as wire:
            transfer.send(receipt_path, layouts, wire)


def api(path):
    return json.loads(checked("gh", "api", "--method", "GET", path, stdout=subprocess.PIPE).stdout)


def checked_artifact(artifact_id, source):
    transfer.require(NUMBER.fullmatch(artifact_id) and SHA.fullmatch(source), "staging-oci-artifact-input")
    repo = api(f"repos/{PRIVATE_REPO}")
    transfer.require(repo["id"] == PRIVATE_REPO_ID and repo["private"] is True,
                     "staging-oci-artifact-repository")
    path = f"repos/{PRIVATE_REPO}/actions/artifacts/{artifact_id}"
    artifact = api(path)
    run_id = str(artifact["workflow_run"]["id"])
    transfer.require(NUMBER.fullmatch(run_id), "staging-oci-artifact-run-id")
    run = api(f"repos/{PRIVATE_REPO}/actions/runs/{run_id}")
    digest = artifact["digest"]
    transfer.require(str(artifact["id"]) == artifact_id and artifact["name"] == ARTIFACT_NAME
                     and artifact["expired"] is False and isinstance(digest, str) and transfer.DIGEST.fullmatch(digest)
                     and 0 < artifact["size_in_bytes"] <= MAX_ARCHIVE_BYTES
                     and str(run["id"]) == run_id and run["repository"]["id"] == PRIVATE_REPO_ID
                     and run["path"].split("@", 1)[0] == HANDOFF_WORKFLOW and run["head_sha"] == source
                     and run["head_branch"] == "main" and run["event"] == "workflow_dispatch"
                     and run["status"] == "completed" and run["conclusion"] == "success",
                     "staging-oci-artifact-untrusted")
    return path, artifact


def validate_archive(archive, destination, expected, revision, tree):
    destination.mkdir(mode=0o700)
    with zipfile.ZipFile(archive) as bundle:
        transfer.require(sorted(bundle.namelist()) == ["pair.bin", "receipt.json"], "staging-oci-artifact-entries")
        transfer.require(0 < bundle.getinfo("receipt.json").file_size <= transfer.MAX_RECEIPT_BYTES,
                         "staging-oci-receipt-length")
        plans = receipt_plans(bundle.read("receipt.json"), expected, revision, tree)
        transfer.require(bundle.getinfo("pair.bin").file_size == 65 + sum(plan.size for plan in plans),
                         "staging-oci-payload-length")
        with bundle.open("pair.bin") as stream, (destination / "pair.bin").open("xb") as output:
            header = stream.read(65)
            transfer.require(header == (expected + "\n").encode(), "staging-oci-payload-header")
            output.write(header)
            for plan in plans:
                for blob in plan.blobs:
                    transfer.copy_blob(stream, output, blob)
            transfer.require(not stream.read(1), "staging-oci-payload-extra-bytes")


def fetch_artifact(destination, revision, expected, artifact_id, source):
    path, info = checked_artifact(artifact_id, source)
    tree = checkout_tree(revision)
    with tempfile.TemporaryDirectory(prefix="diis-oci-artifact-", dir=destination.parent) as work:
        archive = Path(work) / "artifact.zip"
        with archive.open("xb") as buffer:
            checked("gh", "api", "--method", "GET", path + "/zip", stdout=buffer)
        transfer.require(0 < archive.stat().st_size <= MAX_ARCHIVE_BYTES,
                         "staging-oci-artifact-size")
        with archive.open("rb") as reader:
            digest = hashlib.sha256()
            for block in iter(lambda: reader.read(transfer.CHUNK), b""):
                digest.update(block)
        transfer.require("sha256:" + digest.hexdigest() == info["digest"], "staging-oci-artifact-digest")
        validate_archive(archive, destination, expected, revision, tree)


def main():
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument("mode", choices=("export", "fetch"))
    parser.add_argument("destination", type=Path)
    parser.add_argument("revision")
    parser.add_argument("receipt")
    parser.add_argument("--artifact")
    parser.add_argument("--source")
    args = parser.parse_args()
    try:
        transfer.require(SHA.fullmatch(args.revision) and transfer.HASH.fullmatch(args.receipt),
                         "staging-oci-handoff-input")
        if args.mode == "export":
            export_artifact(args.destination, args.revision, args.receipt)
        else:
            transfer.require(args.artifact and args.source, "staging-oci-handoff-input")
            fetch_artifact(args.destination, args.revision, args.receipt, args.artifact, args.source)
    except (OSError, KeyError, TypeError, ValueError, zipfile.BadZipFile, subprocess.SubprocessError) as error:
        reason = str(error) if isinstance(error, transfer.TransferError) else "staging-oci-handoff-failed"
        raise SystemExit(reason) from None


if __name__ == "__main__":
    main()
