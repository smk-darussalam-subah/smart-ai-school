#!/usr/bin/env python3
"""Prepare an exact private build receipt, or reproduce its approved offline wire payload."""
import argparse
import base64
import contextlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
import zipfile

import staging_oci_transfer as transfer


SPEC = importlib.util.spec_from_file_location("solo", Path(__file__).with_name("verify-staging-oci-solo.py"))
solo = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(solo)


def download(artifact, path):
    route = f"repos/{solo.BUILDER}/actions/artifacts/{artifact['id']}/zip"
    remaining = artifact["size_in_bytes"]
    with path.open("xb") as target, subprocess.Popen(["gh", "api", "--method", "GET", route],
                                                       stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as child:
        def stop():
            if child.poll() is None:
                child.kill()

        deadline = threading.Timer(700, stop)
        deadline.start()
        try:
            while remaining:
                block = child.stdout.read(min(transfer.CHUNK, remaining))
                transfer.require(block, "private-handoff-download")
                target.write(block)
                remaining -= len(block)
            transfer.require(not child.stdout.read(1) and child.wait(timeout=30) == 0,
                             "private-handoff-download")
        finally:
            deadline.cancel()
            stop()
            child.wait()


def prepare(destination, revision, workflow_sha, run_id, slot, expected=None):
    transfer.require(solo.SHA.fullmatch(revision) and solo.SHA.fullmatch(workflow_sha)
                     and 0 < run_id < 10**15 and slot in ("a", "b")
                     and (expected is None or transfer.HASH.fullmatch(expected)), "private-handoff-input")
    transfer.require(solo.git_object("HEAD") == revision, "private-handoff-checkout")
    tree = solo.git_object("HEAD^{tree}")
    attempt, artifacts = solo.read_remote(revision, tree, workflow_sha, run_id, slot)
    transfer.require(0 < attempt <= 9999, "private-handoff-build-attempt")
    transfer.require(not destination.exists() and not destination.is_symlink(), "private-handoff-destination")

    # Two copies of one ZIP, extracted layout, and any wire bytes already written.
    # The verifier checks the actual unpacked length before extraction as well.
    peak = 3 * max(item["size_in_bytes"] for item in artifacts.values())
    if expected is not None:
        peak += sum(item["size_in_bytes"] for item in artifacts.values())
    transfer.require(shutil.disk_usage(destination.parent).free >= peak + solo.LOCAL_RESERVE_BYTES,
                     "private-handoff-capacity")

    images, evidence = {}, {}
    with tempfile.TemporaryDirectory(prefix="diis-private-handoff-", dir=destination.parent) as directory:
        scratch = Path(directory)
        output = scratch / "output"
        output.mkdir(mode=0o700)
        with contextlib.ExitStack() as stack:
            wire = stack.enter_context((output / "pair.bin").open("xb")) if expected else None
            if wire is not None:
                wire.write((expected + "\n").encode("ascii"))
            for component, artifact in artifacts.items():
                archive = scratch / f"{component}.zip"
                transfer.require(shutil.disk_usage(scratch).free >= artifact["size_in_bytes"] + solo.LOCAL_RESERVE_BYTES,
                                 "private-handoff-download-capacity")
                download(artifact, archive)

                def consume(layout, binding, verified):
                    with (layout / "blobs" / "sha256" / verified["platformDigest"][7:]).open("rb") as stream:
                        manifest = stream.read(transfer.MAX_RECEIPT_BYTES + 1)
                    transfer.require(len(manifest) <= transfer.MAX_RECEIPT_BYTES, "private-handoff-manifest-size")
                    images[component] = {"platformDigest": verified["platformDigest"],
                                         "configDigest": verified["configDigest"],
                                         "layerBytes": verified["layerBytes"],
                                         "platformManifestBase64": base64.b64encode(manifest).decode("ascii")}
                    evidence[component] = {"artifactId": artifact["id"], "zipDigest": artifact["digest"],
                                           "rootDigest": binding["rootDigest"],
                                           "sbomSha256": verified["sbomSha256"], "scan": binding["scan"]}
                    if wire is not None:
                        graph = json.loads(manifest)
                        unique = {}
                        for descriptor in (graph["config"], *graph["layers"]):
                            transfer.require(descriptor["digest"] not in unique or unique[descriptor["digest"]] == descriptor,
                                             "transfer-ambiguous-blob")
                            unique[descriptor["digest"]] = descriptor
                        for digest, descriptor in unique.items():
                            transfer.require(wire.tell() - 65 + descriptor["size"] <= transfer.MAX_PAIR_BYTES
                                             and shutil.disk_usage(scratch).free >= descriptor["size"] + solo.LOCAL_RESERVE_BYTES,
                                             "private-handoff-wire-capacity")
                            with (layout / "blobs" / "sha256" / digest[7:]).open("rb") as source:
                                transfer.copy_blob(source, wire, descriptor)

                proof = solo.inspect_zip(archive, artifact, revision, tree, workflow_sha, run_id, attempt,
                                         slot, component, consume=consume, scratch_parent=scratch)
                evidence[component]["candidateReceiptSha256"] = proof["receiptSha256"]
                if component == "web":
                    vapid = proof["publicVapidSha256"]
                archive.unlink()

        receipt = {"schema": transfer.PRIVATE_SCHEMA, "revision": revision, "tree": tree,
                   "release": f"{revision[:12]}-{run_id}-{attempt}-{slot}", "buildRun": run_id,
                   "buildAttempt": attempt, "publicVapidSha256": vapid,
                   "origin": {"repositoryId": solo.BUILDER_ID, "workflowSha": workflow_sha,
                              "artifacts": evidence}, "images": images}
        plans = transfer.receipt_image_plans(receipt)
        raw = (json.dumps(receipt, sort_keys=True, separators=(",", ":")) + "\n").encode()
        digest = transfer.sha(raw)
        transfer.require(len(raw) <= transfer.MAX_RECEIPT_BYTES, "private-handoff-receipt-size")
        if expected is not None:
            transfer.require(digest == expected and (output / "pair.bin").stat().st_size == 65 + sum(plan.size for plan in plans),
                             "private-handoff-approved-receipt-drift")
        next_attempt, next_artifacts = solo.read_remote(revision, tree, workflow_sha, run_id, slot)
        transfer.require(next_attempt == attempt and artifacts == next_artifacts, "private-handoff-remote-drift")
        (output / "receipt.json").write_bytes(raw)
        os.rename(output, destination)
    print(f"PRIVATE_OCI_HANDOFF_VERIFIED receipt={digest} run={run_id} attempt={attempt} slot={slot}")


def main():
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument("destination", type=Path)
    parser.add_argument("revision")
    parser.add_argument("workflow_sha")
    parser.add_argument("run_id", type=int)
    parser.add_argument("slot", choices=("a", "b"))
    parser.add_argument("--expected")
    args = parser.parse_args()
    try:
        prepare(**vars(args))
    except (ValueError, OSError, KeyError, TypeError, subprocess.SubprocessError, zipfile.BadZipFile) as error:
        reason = str(error) if str(error).startswith(("private-handoff-", "solo-oci-", "oci-", "transfer-")) else type(error).__name__
        raise SystemExit(f"PRIVATE_OCI_HANDOFF_REJECTED reason={reason}") from None


if __name__ == "__main__":
    main()
