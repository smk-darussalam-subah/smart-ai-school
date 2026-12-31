#!/usr/bin/env python3
"""Publish already-attested staging images after explicit package and run approval."""
import base64
import hashlib
import http.client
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
ENVIRONMENT = "staging-image-publication"
APPROVAL_JSON = "DIIS_STAGING_OCI_PUBLICATION_APPROVAL_JSON"
APPROVAL_HASH = "DIIS_STAGING_OCI_PUBLICATION_APPROVAL_SHA256"
APPROVAL_READER = "DIIS_STAGING_OCI_APPROVAL_READ_TOKEN"
HASH = re.compile(r"[a-f0-9]{64}")
COMPONENTS = ("api", "web")
SLOTS = ("a", "b")
CUSTODY = importlib.util.spec_from_file_location("staging_oci_custody",
    Path(__file__).with_name("staging-oci-custody.py"))
custody = importlib.util.module_from_spec(CUSTODY)
CUSTODY.loader.exec_module(custody)
receipt_checks = custody.receipt_checks
metadata = custody.metadata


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


def live_approval(token):
    """Read the two authoritative variables together, without a runner snapshot."""
    require(bool(token), "staging-publication-approval-reader")
    conn = http.client.HTTPSConnection("api.github.com", timeout=15)
    try:
        conn.request("GET", f"/repos/{REPO}/environments/{ENVIRONMENT}/variables?per_page=30", headers={
            "Authorization": "Bearer " + token,
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "diis-staging-oci-publication",
            "Cache-Control": "no-cache, no-store",
        })
        response = conn.getresponse()
        require(response.status == 200, "staging-publication-approval-unavailable")
        raw = response.read(2 * 1024**2 + 1)
    except (OSError, http.client.HTTPException):
        raise ValueError("staging-publication-approval-unavailable") from None
    finally:
        conn.close()
    require(len(raw) <= 2 * 1024**2, "staging-publication-approval-response")
    variables = json.loads(raw, object_pairs_hook=metadata.pairs)["variables"]
    selected = {}
    required = {APPROVAL_JSON, APPROVAL_HASH}
    for entry in variables:
        name = entry["name"]
        if name in required:
            require(name not in selected and type(entry["value"]) is str, "staging-publication-approval-response")
            selected[name] = entry["value"]
    require(set(selected) == required, "staging-publication-approval-missing")
    proof = selected[APPROVAL_HASH]
    return approval_packet(selected[APPROVAL_JSON].encode(), proof,
                           os.environ["GITHUB_SHA"], os.environ["REQUESTED_BUILD"], int(time.time())), proof


def preflight(approval_token, registry_token):
    source, build_id = os.environ["GITHUB_SHA"], os.environ["REQUESTED_BUILD"]
    require(os.environ["GITHUB_REPOSITORY"] == REPO and os.environ["GITHUB_REF"] == REF,
            "staging-publication-ref")
    approval, approval_sha = live_approval(approval_token)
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
    gate = metadata.request(f"repos/{REPO}/environments/{ENVIRONMENT}")
    branches = metadata.request(f"repos/{REPO}/environments/{ENVIRONMENT}/deployment-branch-policies")
    reviewers = [item for item in gate["protection_rules"] if item["type"] == "required_reviewers"]
    require(gate["can_admins_bypass"] is False and len(reviewers) == 1 and reviewers[0]["reviewers"] and
            gate["deployment_branch_policy"] == {"protected_branches": False, "custom_branch_policies": True}
            and [(item["name"], item["type"]) for item in branches["branch_policies"]] == [("staging", "branch")],
            "staging-publication-environment")
    for component, packet in approval["packages"].items():
        require(packet == {"mode": "existing"}, "staging-release-package-bootstrap-required")
        path = custody.package_path(metadata.PACKAGES[component])
        metadata.private_package(metadata.request(path, token=registry_token), component)
    return approval, run, approval_sha


def verified_receipt(directory, key, expected_hash, build):
    path = directory / "receipt.json"
    raw = path.read_bytes()
    require(len(raw) < 16384 and sha(raw) == expected_hash, "staging-publication-receipt-hash")
    receipt = json.loads(raw, object_pairs_hook=metadata.pairs)
    source = build["head_sha"]
    slot, component = key.split("-")
    release = f"{source[:12]}-{build['id']}-{build['run_attempt']}-{slot}"
    require(receipt["schema"] == receipt_checks.SCHEMA and receipt["revision"] == source and
            receipt["workflowRevision"] == source and receipt["runId"] == build["id"] and
            receipt["runAttempt"] == build["run_attempt"] and receipt["release"] == release and
            receipt["component"] == component and
            all(receipt_checks.DIGEST.fullmatch(receipt[field]) for field in ("rootDigest", "platformDigest", "configDigest")),
            "staging-publication-artifact-binding")
    require(type(receipt["layerBytes"]) is int and receipt["layerBytes"] > 0 and
            ((component == "web" and HASH.fullmatch(receipt["publicVapidSha256"])) or
             (component == "api" and receipt["publicVapidSha256"] is None)),
            "staging-publication-artifact-configuration")
    verify_attestation(path, source)
    scan = receipt["scan"]
    require(scan.get("tool") == "grype" and scan.get("version") == receipt_checks.GRYPE_VERSION
            and type(scan.get("critical")) is int and scan["critical"] == 0
            and type(scan.get("matches")) is int and scan["matches"] >= 0
            and all(HASH.fullmatch(scan[field]) for field in ("dbSha256", "reportSha256"))
            and bool(HASH.fullmatch(receipt["sbomSha256"])), "staging-publication-scan")
    return receipt


def verify_attestation(path, source):
    call("gh", "attestation", "verify", str(path), "--repo", REPO, "--deny-self-hosted-runners",
         "--source-digest", source, "--source-ref", REF, "--signer-workflow", REPO + "/" + WORKFLOW)


def publish(directory, approval, build, approval_sha, approval_token, registry_actor, registry_token):
    receipts = {key: verified_receipt(directory / ("staging-" + key), key, expected_hash, build)
                for key, expected_hash in approval["receipts"].items()}
    for receipt in receipts.values():
        require(receipt["tree"] == approval["tree"], "staging-publication-tree")
    evidence = {}
    result = {}
    with tempfile.TemporaryDirectory(prefix="staging-candidate-", dir=os.environ["RUNNER_TEMP"]) as scratch, \
         custody.registry_auth(registry_actor, registry_token) as auth:
        for key, receipt in receipts.items():
            layout = Path(scratch) / key
            custody.download(receipt, layout, auth, registry_token)
            root = receipt_checks.blob_path(layout, receipt["rootDigest"])
            image, _ = receipt_checks.inspect_image(layout, receipt["rootDigest"], build["head_sha"],
                                                     receipt["release"], receipt["component"])
            require(all(receipt[field] == value for field, value in image.items()),
                    "staging-candidate-receipt-mismatch")
            verify_attestation(root, build["head_sha"])
            evidence[key] = receipt, layout
        # The authenticated reads above are never used as evidence of current approval.
        require(preflight(approval_token, registry_token)[2] == approval_sha, "staging-publication-approval-changed")
        for key, (receipt, layout) in sorted(evidence.items()):
            component = receipt["component"]
            package = metadata.PACKAGES[component]
            repository = f"ghcr.io/{custody.ORG}/{package}"
            tag = f"{receipt['release']}-{os.environ['GITHUB_RUN_ID']}-{os.environ['GITHUB_RUN_ATTEMPT']}"
            package_path = custody.package_path(package)
            metadata.private_package(metadata.request(package_path, token=registry_token), component)
            require(live_approval(approval_token)[1] == approval_sha, "staging-publication-approval-changed")
            print(f"STAGING_PACKAGE_WRITE_PENDING {key}", flush=True)
            custody.call("skopeo", "copy", "--all", "--preserve-digests", "--dest-authfile", str(auth),
                 f"oci:{layout}:candidate", f"docker://{repository}:{tag}", timeout=240)
            # Verify the actual tag plus the bound Linux manifest. An OCI index has no config.
            custody.verified_manifest_bytes(f"{repository}:{tag}", receipt["rootDigest"], auth)
            reference = f"{repository}@{receipt['platformDigest']}"
            manifest_bytes = custody.verified_manifest_bytes(reference, receipt["platformDigest"], auth)
            platform = json.loads(manifest_bytes)
            require(platform["config"]["digest"] == receipt["configDigest"], "registry-config-mismatch")
            metadata.private_package(metadata.request(package_path, token=registry_token), component)
            result[key] = {"reference": reference, "configDigest": receipt["configDigest"],
                           "platformManifestBase64": base64.b64encode(manifest_bytes).decode("ascii"),
                           "layerBytes": receipt["layerBytes"]}
            print(f"STAGING_PACKAGE_WRITE_VERIFIED {key}", flush=True)
        require(live_approval(approval_token)[1] == approval_sha, "staging-publication-approval-changed")
    pull_receipts = {}
    for slot in SLOTS:
        web, _ = evidence[f"{slot}-web"]
        output = {"schema":"diis-staging-verified-pull-v2", "revision":approval["sourceSha"],
                  "tree":approval["tree"], "release":web["release"], "buildRun":build["id"],
                  "buildAttempt":build["run_attempt"], "publicVapidSha256":web["publicVapidSha256"],
                  "images":{part:result[f"{slot}-{part}"] for part in COMPONENTS}}
        raw = (json.dumps(output, indent=2) + "\n").encode("utf-8")
        require(len(raw) <= 65536, "staging-pull-receipt-too-large")
        pull_receipts[slot] = raw
    for slot, raw in pull_receipts.items():
        (directory / f"pull-receipt-{slot}.json").write_bytes(raw)


def main(mode):
    require(mode in {"preflight", "publish"}, "staging-publication-operation")
    custody.context_check()
    approval_token = os.environ.pop(APPROVAL_READER, "")
    require(bool(approval_token) and approval_token != os.environ.get("GH_TOKEN"),
            "staging-publication-approval-reader")
    registry_actor, registry_token = custody.service_credential(
        custody.PUBLISHER_ACTOR, custody.PUBLISHER_TOKEN, custody.WRITER_ACTOR, approval_token,
    )
    approval, build, approval_sha = preflight(approval_token, registry_token)
    if mode == "publish":
        publish(Path(os.environ["STAGING_ARCHIVES"]), approval, build, approval_sha,
                approval_token, registry_actor, registry_token)
    print("STAGING_OCI_PUBLICATION_" + mode.upper() + "_VERIFIED")


if __name__ == "__main__":
    try:
        main(sys.argv[1])
    except (ValueError, OSError, KeyError, TypeError, subprocess.TimeoutExpired) as error:
        # Child error output can contain registry credentials.
        raise SystemExit(f"STAGING_OCI_PUBLICATION_STOP {type(error).__name__}: reconciliation required") from None
