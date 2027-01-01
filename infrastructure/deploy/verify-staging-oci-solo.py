#!/usr/bin/env python3
"""Verify one private staging OCI build pair. This command only reads."""
import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import zipfile

DIIS = "smk-darussalam-subah/smart-ai-school"
BUILDER = "smk-darussalam-subah/oci-lab-src-1221031901"
BUILDER_ID = 1505083679
WORKFLOW = ".github/workflows/staging-oci-solo-build.yml"
TEMPLATE = "infrastructure/deploy/staging-oci-solo-build.yml"
SHA = re.compile(r"[a-f0-9]{40}")
MAX_BYTES = 16 * 1024**3
MAX_ZIP = MAX_BYTES + 64 * 1024**2
LOCAL_RESERVE_BYTES = 64 * 1024**2
COPY_CHUNK_BYTES = 1024**2
OCI_MEMBER = re.compile(r"image\.oci/(?:index\.json|oci-layout|blobs/sha256/[a-f0-9]{64})")
SPEC = importlib.util.spec_from_file_location("staging_oci_receipt", Path(__file__).with_name("staging-oci-receipt.py"))
receipt = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(receipt)
require = receipt.require


def command(*args):
    result = subprocess.run(args, capture_output=True, timeout=30)
    require(result.returncode == 0, f"solo-oci-read-failed-{args[0]}")
    return result.stdout


def api(endpoint):
    return json.loads(command("gh", "api", "--method", "GET", endpoint))


def git_object(ref):
    return command("git", "rev-parse", "--verify", ref).decode().strip()


def read_remote(revision, tree, workflow_sha, run_id, slot):
    require(git_object(f"{revision}^{{tree}}") == tree, "solo-oci-source-tree-mismatch")
    branch = api(f"repos/{DIIS}/branches/staging")
    require(branch["protected"] is True and branch["commit"]["sha"] == revision,
            "solo-oci-staging-tip-changed")
    repo = api(f"repos/{BUILDER}")
    require(repo["id"] == BUILDER_ID and repo["private"] is True, "solo-oci-builder-not-private")
    definition = api(f"repos/{BUILDER}/contents/{WORKFLOW}?ref={workflow_sha}")
    require(definition["type"] == "file" and definition["sha"] == git_object(f"{revision}:{TEMPLATE}"),
            "solo-oci-workflow-blob-mismatch")
    run = api(f"repos/{BUILDER}/actions/runs/{run_id}")
    operator = api("user")["id"]
    require(run["id"] == run_id and run["repository"]["id"] == BUILDER_ID
            and run["head_repository"]["id"] == BUILDER_ID and run["head_sha"] == workflow_sha
            and run["head_branch"] == "main" and run["path"].split("@", 1)[0] == WORKFLOW
            and run["event"] == "workflow_dispatch" and run["actor"]["id"] == operator
            and run["triggering_actor"]["id"] == operator
            and run["status"] == "completed" and run["conclusion"] == "success"
            and type(run["run_attempt"]) is int and run["run_attempt"] > 0,
            "solo-oci-run-mismatch")
    attempt = run["run_attempt"]
    jobs = api(f"repos/{BUILDER}/actions/runs/{run_id}/attempts/{attempt}/jobs?per_page=30")
    require(jobs["total_count"] == len(jobs["jobs"]) == 2
            and {job["name"] for job in jobs["jobs"] if job["conclusion"] == "success"}
            == {"build (api)", "build (web)"}, "solo-oci-pair-build-incomplete")
    index = api(f"repos/{BUILDER}/actions/runs/{run_id}/artifacts?per_page=30")
    require(index["total_count"] == len(index["artifacts"]), "solo-oci-artifact-list-incomplete")
    artifacts = {}
    for component in ("api", "web"):
        name = f"solo-staging-{slot}-{component}-{attempt}"
        matches = [item for item in index["artifacts"] if item["name"] == name]
        require(len(matches) == 1, "solo-oci-artifact-missing-or-ambiguous")
        item = matches[0]
        origin = item["workflow_run"]
        require(item["expired"] is False and receipt.DIGEST.fullmatch(item["digest"])
                and 0 < item["size_in_bytes"] <= MAX_ZIP
                and origin["id"] == run_id and origin["repository_id"] == BUILDER_ID
                and origin["head_sha"] == workflow_sha, "solo-oci-artifact-untrusted")
        artifacts[component] = item
    require(artifacts["api"]["id"] != artifacts["web"]["id"], "solo-oci-duplicate-artifact")
    return attempt, artifacts


def capture_zip(source, artifact, snapshot, directory):
    expected_size = artifact["size_in_bytes"]
    source_stat = source.stat()
    require(stat.S_ISREG(source_stat.st_mode) and source_stat.st_size == expected_size
            and 0 < expected_size <= MAX_ZIP, "solo-oci-zip-digest")
    require(shutil.disk_usage(directory).free >= expected_size + LOCAL_RESERVE_BYTES, "solo-oci-local-space")
    digest = hashlib.sha256()
    remaining = expected_size
    # Hash exactly the bytes copied into the private stream that ZipFile will read.
    with source.open("rb") as incoming:
        while remaining:
            chunk = incoming.read(min(remaining, COPY_CHUNK_BYTES))
            require(chunk, "solo-oci-zip-digest")
            require(snapshot.write(chunk) == len(chunk), "solo-oci-zip-snapshot-write")
            digest.update(chunk)
            remaining -= len(chunk)
        require(not incoming.read(1) and "sha256:" + digest.hexdigest() == artifact["digest"],
                "solo-oci-zip-digest")
    snapshot.seek(0)


def inspect_zip(source, artifact, revision, tree, workflow_sha, run_id, attempt, slot, component, consume=None, scratch_parent=None):
    with tempfile.TemporaryDirectory(prefix="diis-solo-oci-", dir=scratch_parent) as directory, \
         tempfile.TemporaryFile(dir=directory) as snapshot:
        scratch = Path(directory)
        capture_zip(source, artifact, snapshot, scratch)
        with zipfile.ZipFile(snapshot) as archive:
            members = [info for info in archive.infolist() if not info.is_dir()]
            names = [info.filename for info in members]
            require(len(archive.infolist()) <= 1024 and len(set(names)) == len(names)
                    and {"receipt.json", "image.oci/index.json", "image.oci/oci-layout"} <= set(names)
                    and all(name == "receipt.json" or OCI_MEMBER.fullmatch(name) for name in names)
                    and all(stat.S_IFMT(info.external_attr >> 16) in (0, stat.S_IFREG) for info in members),
                    "solo-oci-zip-layout")
            unpacked = sum(info.file_size for info in members)
            require(0 < unpacked <= MAX_BYTES and archive.getinfo("receipt.json").file_size <= 16384
                    and archive.getinfo("image.oci/index.json").file_size <= 65536
                    and archive.getinfo("image.oci/oci-layout").file_size <= 1024,
                    "solo-oci-zip-size")
            require(shutil.disk_usage(scratch).free >= unpacked + LOCAL_RESERVE_BYTES, "solo-oci-local-space")
            for info in members:
                target = scratch / info.filename
                target.parent.mkdir(parents=True, exist_ok=True)
                with archive.open(info) as incoming, target.open("xb") as outgoing:
                    shutil.copyfileobj(incoming, outgoing, COPY_CHUNK_BYTES)
        raw = (scratch / "receipt.json").read_bytes()
        binding = json.loads(raw)
        release = f"{revision[:12]}-{run_id}-{attempt}-{slot}"
        require(re.fullmatch(r"[a-z0-9][a-z0-9-]{0,35}-[ab]", release)
                and binding["schema"] == receipt.SCHEMA and binding["revision"] == revision
                and binding["tree"] == tree and binding["workflowRevision"] == workflow_sha
                and binding["runId"] == run_id and binding["runAttempt"] == attempt
                and binding["release"] == release and binding["component"] == component
                and receipt.DIGEST.fullmatch(binding["rootDigest"])
                and ((component == "web" and receipt.HASH.fullmatch(binding["publicVapidSha256"]))
                     or (component == "api" and binding["publicVapidSha256"] is None)),
                "solo-oci-receipt-binding")
        scan = binding["scan"]
        require(scan["tool"] == "grype" and scan["version"] == receipt.GRYPE_VERSION
                and type(scan["critical"]) is int and scan["critical"] == 0
                and all(receipt.HASH.fullmatch(scan[field]) for field in ("dbSha256", "reportSha256")),
                "solo-oci-scan-binding")
        image, _ = receipt.inspect_image(scratch / "image.oci", binding["rootDigest"], revision, release, component)
        require(all(binding[key] == value for key, value in image.items()), "solo-oci-image-receipt-mismatch")
        if consume is not None:
            consume(scratch / "image.oci", binding, image)
    return {"artifact": artifact["id"], "zipDigest": artifact["digest"], "receiptSha256": receipt.sha(raw),
            "rootDigest": binding["rootDigest"], "publicVapidSha256": binding["publicVapidSha256"], **image}


def verify(revision, tree, workflow_sha, run_id, slot, api_zip, web_zip):
    require(all(SHA.fullmatch(value) for value in (revision, tree, workflow_sha))
            and 0 < run_id < 10**16 and slot in ("a", "b"), "solo-oci-invalid-input")
    attempt, artifacts = read_remote(revision, tree, workflow_sha, run_id, slot)
    images = {
        component: inspect_zip(path, artifacts[component], revision, tree, workflow_sha,
                               run_id, attempt, slot, component)
        for component, path in (("api", api_zip), ("web", web_zip))
    }
    require(sum(image["layerBytes"] for image in images.values()) <= MAX_BYTES, "solo-oci-pair-size")
    require(api(f"repos/{DIIS}/branches/staging")["commit"]["sha"] == revision
            and api(f"repos/{BUILDER}")["private"] is True, "solo-oci-source-or-custody-drift")
    return {"schema": "diis-staging-oci-verified-private-build-v1", "revision": revision, "tree": tree,
            "builderRepoId": BUILDER_ID, "workflowSha": workflow_sha, "runId": run_id,
            "runAttempt": attempt, "slot": slot, "images": images}


def main():
    parser = argparse.ArgumentParser(allow_abbrev=False, description=__doc__)
    parser.add_argument("--revision", required=True)
    parser.add_argument("--tree", required=True)
    parser.add_argument("--workflow-sha", required=True)
    parser.add_argument("--run-id", type=int, required=True)
    parser.add_argument("--slot", choices=("a", "b"), required=True)
    parser.add_argument("--api-zip", type=Path, required=True)
    parser.add_argument("--web-zip", type=Path, required=True)
    args = parser.parse_args()
    print(json.dumps(verify(**vars(args)), indent=2))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, KeyError, TypeError, zipfile.BadZipFile, subprocess.SubprocessError) as error:
        reason = str(error) if str(error).startswith(("solo-oci-", "oci-")) else type(error).__name__
        raise SystemExit(f"STAGING_SOLO_OCI_STOP {reason}") from None
