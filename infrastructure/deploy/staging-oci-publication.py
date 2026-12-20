#!/usr/bin/env python3
"""Publish already-attested staging images after explicit package and run approval."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time

REPO = "smk-darussalam-subah/smart-ai-school"
REF = "refs/heads/staging"
WORKFLOW = ".github/workflows/staging-oci-release.yml"
SCHEMA = "diis-staging-oci-publication-v1"
HASH = re.compile(r"[a-f0-9]{64}")
DIGEST = re.compile(r"sha256:[a-f0-9]{64}")
COMPONENTS = ("api", "web")
SLOTS = ("a", "b")
META = importlib.util.spec_from_file_location("publication_metadata",
    Path(__file__).with_name("verify-publication-metadata.py"))
metadata = importlib.util.module_from_spec(META)
META.loader.exec_module(metadata)


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def call(*args, env=None, stdin=None, timeout=90):
    run = subprocess.run(args, env=env, input=stdin, capture_output=True, timeout=timeout)
    require(run.returncode == 0, f"{args[0]}-{args[1]}-exit-{run.returncode}")
    return run.stdout


def approval_packet(raw, proof, source, build_id, now):
    require(len(raw) <= 20000 and HASH.fullmatch(proof) and sha(raw) == proof,
            "staging-publication-approval-hash")
    approval = json.loads(raw, object_pairs_hook=metadata.pairs)
    require(set(approval) == {"schema", "sourceSha", "buildRunId", "tree", "expires", "packages", "receipts"} and
            approval["schema"] == SCHEMA and
            re.fullmatch(r"[a-f0-9]{40}", source) and re.fullmatch(r"[1-9][0-9]*", build_id) and
            approval["sourceSha"] == source and approval["buildRunId"] == build_id and
            re.fullmatch(r"[a-f0-9]{40}", approval["tree"]) and
            type(approval["expires"]) is int and now < approval["expires"] <= now + 3600,
            "staging-publication-approval-binding")
    require(set(approval["packages"]) == set(COMPONENTS) and
            set(approval["receipts"]) == {f"{slot}-{component}" for slot in SLOTS for component in COMPONENTS}
            and all(HASH.fullmatch(value) for value in approval["receipts"].values()),
            "staging-publication-components")
    return approval


def preflight():
    source, build_id = os.environ["GITHUB_SHA"], os.environ["REQUESTED_BUILD"]
    now = int(time.time())
    require(os.environ["GITHUB_REPOSITORY"] == REPO and os.environ["GITHUB_REF"] == REF,
            "staging-publication-ref")
    approval = approval_packet(os.environ["PUBLICATION_APPROVAL"].encode(), os.environ["APPROVAL_SHA"],
                               source, build_id, now)
    require(call("git", "rev-parse", "HEAD", "HEAD^{tree}").decode().splitlines() == [source, approval["tree"]],
            "staging-publication-checkout")
    require(metadata.request(f"repos/{REPO}/branches/staging")["commit"]["sha"] == source,
            "staging-publication-tip-changed")
    run = metadata.request(f"repos/{REPO}/actions/runs/{build_id}")
    attempt = os.environ["GITHUB_RUN_ATTEMPT"]
    require(str(run["id"]) == build_id == os.environ["GITHUB_RUN_ID"] and
            str(run["run_attempt"]) == attempt and run["head_sha"] == source and run["head_branch"] == "staging" and
            run["path"].split("@", 1)[0] == WORKFLOW and
            run["repository"]["full_name"] == REPO, "staging-publication-build-run")
    jobs = metadata.request(f"repos/{REPO}/actions/runs/{build_id}/attempts/{attempt}/jobs?per_page=100")
    successful = {job["name"] for job in jobs["jobs"] if job["conclusion"] == "success"}
    require({f"build ({part}, {slot})" for slot in SLOTS for part in COMPONENTS} <= successful,
            "staging-publication-build-incomplete")
    name = "staging-image-publication"
    gate = metadata.request(f"repos/{REPO}/environments/{name}")
    branches = metadata.request(f"repos/{REPO}/environments/{name}/deployment-branch-policies")
    reviewers = [item for item in gate["protection_rules"] if item["type"] == "required_reviewers"]
    require(gate["can_admins_bypass"] is False and len(reviewers) == 1 and reviewers[0]["reviewers"] and
            gate["deployment_branch_policy"] == {"protected_branches": False, "custom_branch_policies": True}
            and [(item["name"], item["type"]) for item in branches["branch_policies"]] == [("staging", "branch")],
            "staging-publication-environment")
    for component, packet in approval["packages"].items():
        mode = packet["mode"]
        package_name = metadata.PACKAGES[component]
        package = metadata.request(f"orgs/smk-darussalam-subah/packages/container/{package_name}",
                                   allow_absent=mode == "first")
        if mode == "first":
            require(package is None, "first-staging-package-already-exists")
            metadata.first_publication({"status": 404, "package": package_name},
                packet["evidenceJson"].encode(), packet["evidenceSha256"], source, build_id, component, now)
        else:
            require(mode == "existing", "invalid-staging-publication-mode")
            metadata.private_package(package, component)
    return approval, run


def verified_artifact(directory, key, expected_hash, build):
    path = directory / "receipt.json"
    raw = path.read_bytes()
    require(len(raw) < 16384 and sha(raw) == expected_hash, "staging-publication-receipt-hash")
    receipt = json.loads(raw, object_pairs_hook=metadata.pairs)
    source = build["head_sha"]
    slot, component = key.split("-")
    release = f"{source[:12]}-{build['id']}-{build['run_attempt']}-{slot}"
    require(receipt["schema"] == "diis-staging-oci-candidate-v1" and receipt["revision"] == source and
            receipt["workflowRevision"] == source and receipt["runId"] == build["id"] and
            receipt["runAttempt"] == build["run_attempt"] and receipt["release"] == release and
            receipt["component"] == component and
            all(DIGEST.fullmatch(receipt[field]) for field in ("rootDigest", "platformDigest", "configDigest")),
            "staging-publication-artifact-binding")
    require(type(receipt["layerBytes"]) is int and receipt["layerBytes"] > 0 and
            ((component == "web" and HASH.fullmatch(receipt["publicVapidSha256"])) or
             (component == "api" and receipt["publicVapidSha256"] is None)),
            "staging-publication-artifact-configuration")
    archive = directory / "image.oci.tar"
    for artifact in (path, archive):
        call("gh", "attestation", "verify", str(artifact), "--repo", REPO, "--deny-self-hosted-runners",
             "--source-digest", source, "--source-ref", REF, "--signer-workflow", REPO + "/" + WORKFLOW)
    with archive.open("rb") as stream:
        require(hashlib.file_digest(stream, "sha256").hexdigest() == receipt["archiveSha256"],
                "staging-publication-archive-hash")
    return receipt, archive


def publish(directory, approval, build):
    evidence = {key: verified_artifact(directory / ("staging-" + key), key, value, build)
                for key, value in approval["receipts"].items()}
    for receipt, _ in evidence.values():
        require(receipt["tree"] == approval["tree"], "staging-publication-tree")
    # Verify every input before starting any package write. Use a job-private Docker auth file.
    with tempfile.TemporaryDirectory(prefix="staging-publisher-", dir=os.environ["RUNNER_TEMP"]) as config:
        dockerenv = os.environ | {"DOCKER_CONFIG": config}
        call("docker", "login", "ghcr.io", "-u", os.environ["GITHUB_ACTOR"], "--password-stdin",
             env=dockerenv, stdin=os.environ["GH_TOKEN"].encode())
        auth = os.path.join(config, "config.json")
        result = {}
        for key, (receipt, archive) in sorted(evidence.items()):
            package = metadata.PACKAGES[receipt["component"]]
            repository = f"ghcr.io/smk-darussalam-subah/{package}"
            tag = f"{receipt['release']}-{os.environ['GITHUB_RUN_ID']}-{os.environ['GITHUB_RUN_ATTEMPT']}"
            print(f"STAGING_PACKAGE_WRITE_PENDING {key}", flush=True)
            call("skopeo", "copy", "--all", "--preserve-digests", "--dest-authfile", auth,
                 f"oci-archive:{archive}", f"docker://{repository}:{tag}", timeout=240)
            for digest in (receipt["rootDigest"], receipt["platformDigest"]):
                raw = call("skopeo", "inspect", "--raw", "--authfile", auth, f"docker://{repository}@{digest}")
                require("sha256:" + sha(raw) == digest, "registry-manifest-mismatch")
            require(json.loads(raw)["config"]["digest"] == receipt["configDigest"], "registry-config-mismatch")
            metadata.private_package(metadata.request(f"orgs/smk-darussalam-subah/packages/container/{package}"),
                                     receipt["component"])
            result[key] = {"reference": repository + "@" + receipt["platformDigest"],
                           "configDigest": receipt["configDigest"], "layerBytes": receipt["layerBytes"]}
            print(f"STAGING_PACKAGE_WRITE_VERIFIED {key}", flush=True)
    for slot in SLOTS:
        web, _ = evidence[f"{slot}-web"]
        output = {"schema":"diis-staging-verified-pull-v1", "revision":approval["sourceSha"],
                  "tree":approval["tree"], "release":web["release"], "buildRun":build["id"],
                  "buildAttempt":build["run_attempt"], "publicVapidSha256":web["publicVapidSha256"],
                  "images":{part:result[f"{slot}-{part}"] for part in COMPONENTS}}
        (directory / f"pull-receipt-{slot}.json").write_text(json.dumps(output, indent=2) + "\n")


def main(mode):
    require(mode in {"preflight", "publish"}, "staging-publication-operation")
    approval, build = preflight()
    if mode == "publish":
        publish(Path(os.environ["STAGING_ARCHIVES"]), approval, build)
    print("STAGING_OCI_PUBLICATION_" + mode.upper() + "_VERIFIED")


if __name__ == "__main__":
    try:
        main(sys.argv[1])
    except (ValueError, OSError, KeyError, TypeError, subprocess.TimeoutExpired) as error:
        # Child error output can contain registry credentials.
        raise SystemExit(f"STAGING_OCI_PUBLICATION_STOP {type(error).__name__}: reconciliation required") from None
