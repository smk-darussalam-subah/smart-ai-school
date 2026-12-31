#!/usr/bin/env python3
"""Put candidates in pre-existing private GHCR packages, using a separate writer."""
from contextlib import contextmanager
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

REPO = "smk-darussalam-subah/smart-ai-school"
ORG = REPO.split("/")[0]
REF = "refs/heads/staging"
WORKFLOW = ".github/workflows/staging-oci-release.yml"
WORKFLOW_REF = f"{REPO}/{WORKFLOW}@{REF}"
CANDIDATES = {"api": "diis-staging-candidate-api", "web": "diis-staging-candidate-web"}
WRITER_ACTOR = "DIIS_STAGING_OCI_WRITER_ACTOR"
WRITER_TOKEN = "DIIS_STAGING_OCI_WRITER_TOKEN"
PUBLISHER_ACTOR = "DIIS_STAGING_OCI_PUBLISHER_ACTOR"
PUBLISHER_TOKEN = "DIIS_STAGING_OCI_PUBLISHER_TOKEN"
META = importlib.util.spec_from_file_location("publication_metadata",
    Path(__file__).with_name("verify-publication-metadata.py"))
metadata = importlib.util.module_from_spec(META)
META.loader.exec_module(metadata)
CHECKS = importlib.util.spec_from_file_location("staging_oci_receipt",
    Path(__file__).with_name("staging-oci-receipt.py"))
receipt_checks = importlib.util.module_from_spec(CHECKS)
CHECKS.loader.exec_module(receipt_checks)
require = receipt_checks.require


def call(*args, env=None, stdin=None, timeout=90):
    child_env = (os.environ if env is None else env).copy()
    child_env.pop("GH_TOKEN", None)
    run = subprocess.run(args, env=child_env, input=stdin, capture_output=True, timeout=timeout)
    require(run.returncode == 0, f"{args[0]}-{args[1]}-exit-{run.returncode}")
    return run.stdout


def context_check():
    require(os.environ.get("GITHUB_REPOSITORY") == REPO and os.environ.get("GITHUB_REF") == REF
            and os.environ.get("GITHUB_WORKFLOW_REF") == WORKFLOW_REF, "custody-workflow")


def package_path(name):
    return f"orgs/{ORG}/packages/container/{name}"


def candidate_reference(component, token):
    name = CANDIDATES[component]
    package = metadata.request(package_path(name), token=token)
    require(package.get("name") == name and package.get("visibility") == "private"
            and package.get("package_type") == "container" and package.get("repository") is None,
            "custody-package-must-be-private-and-unlinked")
    return f"ghcr.io/{ORG}/{name}"


def service_credential(actor_var, token_var, other_actor_var, *excluded_tokens):
    actor = os.environ.get(actor_var, "")
    other_actor = os.environ.get(other_actor_var, "")
    token = os.environ.pop(token_var, "")
    require(all(re.fullmatch(r"[A-Za-z0-9-]{1,39}", name) for name in (actor, other_actor))
            and actor.lower() != other_actor.lower()
            and token and token not in (os.environ.get("GH_TOKEN"), *excluded_tokens),
            "custody-separate-service-credentials")
    require(metadata.request("user", token=token)["login"].lower() == actor.lower(),
            "custody-service-identity")
    return actor, token


@contextmanager
def registry_auth(actor, token):
    require(bool(actor) and bool(token), "custody-registry-credential")
    with tempfile.TemporaryDirectory(prefix="staging-oci-auth-", dir=os.environ["RUNNER_TEMP"]) as config:
        call("docker", "login", "ghcr.io", "-u", actor, "--password-stdin",
             env=os.environ | {"DOCKER_CONFIG": config}, stdin=token.encode())
        yield Path(config) / "config.json"


def verified_manifest_bytes(reference, digest, auth):
    raw = call("skopeo", "inspect", "--raw", "--authfile", str(auth), f"docker://{reference}")
    require("sha256:" + receipt_checks.sha(raw) == digest, "registry-manifest-mismatch")
    return raw


def store(directory):
    context_check()
    actor, token = service_credential(WRITER_ACTOR, WRITER_TOKEN, PUBLISHER_ACTOR)
    for component in CANDIDATES:
        path = package_path(metadata.PACKAGES[component])
        # The publisher verifies existence and linkage with its own credential.
        require(metadata.request(path, allow_absent=True, token=token) is None,
                "custody-writer-can-access-release-package")
    receipt = json.loads((directory / "receipt.json").read_bytes())
    release = receipt["release"]
    require(bool(re.fullmatch(r"[a-f0-9]{12}-[1-9][0-9]*-[1-9][0-9]*-[ab]", release)),
            "custody-candidate-release-binding")
    reference = candidate_reference(receipt["component"], token)
    digest = receipt["rootDigest"]
    layout = directory / "image.oci"
    receipt_checks.inspect_image(layout, digest, receipt["revision"], release, receipt["component"])
    with registry_auth(actor, token) as auth:
        ref_tag = f"{reference}:{release}"
        call("skopeo", "copy", "--all", "--preserve-digests", "--dest-authfile", str(auth),
             f"oci:{layout}", f"docker://{ref_tag}", timeout=240)
        verified_manifest_bytes(ref_tag, digest, auth)
    candidate_reference(receipt["component"], token)
    print(f"STAGING_CANDIDATE_STORED {receipt['component']} {digest}")


def download(receipt, layout, auth, token):
    reference = candidate_reference(receipt["component"], token)
    digest = receipt["rootDigest"]
    require(bool(receipt_checks.DIGEST.fullmatch(digest)), "custody-candidate-digest")
    call("skopeo", "copy", "--all", "--preserve-digests", "--src-authfile", str(auth),
         f"docker://{reference}@{digest}", f"oci:{layout}:candidate", timeout=240)


if __name__ == "__main__":
    try:
        store(Path(sys.argv[1]))
    except (KeyError, TypeError, ValueError, OSError, subprocess.TimeoutExpired):
        raise SystemExit("STAGING_CANDIDATE_STOP: private custody validation failed") from None
