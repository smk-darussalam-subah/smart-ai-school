#!/usr/bin/env python3
"""Validate the private Actions pull token and the reviewed staging digests before SSH."""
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
from urllib.parse import urlencode


META = importlib.util.spec_from_file_location(
    "publication_metadata", Path(__file__).with_name("verify-publication-metadata.py")
)
metadata = importlib.util.module_from_spec(META)
META.loader.exec_module(metadata)
ORG = metadata.REPOSITORY.split("/")[0]
READER_REPO = f"{ORG}/ghcr804-seed-release-1221050338"
READER_REPO_ID = 1505161444
SHA = re.compile(r"[a-f0-9]{40}")
HASH = re.compile(r"[a-f0-9]{64}")
DIGEST = re.compile(r"sha256:[a-f0-9]{64}")
LOGIN = re.compile(r"[A-Za-z0-9-]{1,39}")
SSH_FINGERPRINT = re.compile(r"SHA256:[A-Za-z0-9+/]{43}=?")
PLATFORM_MEDIA = ", ".join(("application/vnd.oci.image.manifest.v1+json",
                             "application/vnd.docker.distribution.manifest.v2+json"))
MAX_RESPONSE = 2 * 1024 * 1024
MAX_RECEIPT = 65536


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def get(host, path, authorization, accept, reason):
    # Keep credentials on the fixed HTTPS service and never follow a redirect.
    connection = http.client.HTTPSConnection(host, timeout=10)
    try:
        connection.request("GET", path, headers={
            "Authorization": authorization,
            "Accept": accept,
            "User-Agent": "diis-staging-pull-preflight",
            "X-GitHub-Api-Version": "2022-11-28",
        })
        response = connection.getresponse()
        require(response.status == 200, reason)
        body = response.read(MAX_RESPONSE + 1)
        require(len(body) <= MAX_RESPONSE, "registry-reader-response-too-large")
        return body
    except (OSError, http.client.HTTPException):
        raise ValueError(reason) from None
    finally:
        connection.close()


def pull_images(encoded, receipt_hash, revision, tree):
    require(HASH.fullmatch(receipt_hash) and 0 < len(encoded) <= 4 * ((MAX_RECEIPT + 2) // 3),
            "registry-reader-invalid-receipt")
    raw = base64.b64decode(encoded, validate=True)
    require(len(raw) <= MAX_RECEIPT and hashlib.sha256(raw).hexdigest() == receipt_hash,
            "registry-reader-receipt-hash")
    receipt = json.loads(raw, object_pairs_hook=metadata.pairs)
    require(SHA.fullmatch(revision) and SHA.fullmatch(tree)
            and receipt["schema"] == "diis-staging-verified-pull-v2"
            and receipt["revision"] == revision and receipt["tree"] == tree,
            "registry-reader-receipt-source")
    images = receipt["images"]
    require(isinstance(images, dict) and set(images) == {"api", "web"},
            "registry-reader-receipt-components")
    for component, image in images.items():
        prefix = f"ghcr.io/{ORG}/{metadata.PACKAGES[component]}@"
        reference = image["reference"]
        require(reference.startswith(prefix) and DIGEST.fullmatch(reference[len(prefix):])
                and DIGEST.fullmatch(image["configDigest"])
                and type(image["layerBytes"]) is int and image["layerBytes"] > 0,
                "registry-reader-receipt-reference")
    return images


def verify_installation(token):
    denial = "registry-reader-installation"
    payload = json.loads(get("api.github.com", "/installation/repositories?per_page=2",
                             "Bearer " + token, "application/vnd.github+json", denial),
                         object_pairs_hook=metadata.pairs)
    repositories = payload["repositories"]
    require(payload["total_count"] == 1 and isinstance(repositories, list) and len(repositories) == 1,
            denial)
    repository = repositories[0]
    require(repository["id"] == READER_REPO_ID and repository["full_name"] == READER_REPO
            and repository["private"] is True, denial)


def verify_manifest(actor, token, component, image):
    reference, _, digest = image["reference"].removeprefix("ghcr.io/").partition("@")
    denial = f"registry-reader-package-{component}"
    query = urlencode({"service": "ghcr.io", "scope": f"repository:{reference}:pull"})
    basic = base64.b64encode(f"{actor}:{token}".encode()).decode("ascii")
    credentials = json.loads(get("ghcr.io", "/token?" + query, "Basic " + basic, "application/json", denial),
                             object_pairs_hook=metadata.pairs)
    grant = credentials["token"]
    require(isinstance(grant, str) and re.fullmatch(r"[A-Za-z0-9_./+=-]+", grant), denial)
    raw = get("ghcr.io", f"/v2/{reference}/manifests/{digest}", "Bearer " + grant, PLATFORM_MEDIA, denial)
    require("sha256:" + hashlib.sha256(raw).hexdigest() == digest, denial)
    require(base64.b64encode(raw).decode("ascii") == image.get("platformManifestBase64"), denial)
    manifest = json.loads(raw, object_pairs_hook=metadata.pairs)
    require(manifest["config"]["digest"] == image["configDigest"], denial)


def main():
    token = os.environ.pop("DIIS_STAGING_PULL_TOKEN", "")
    try:
        require(os.environ.get("DIIS_STAGING_OCI_ENABLED") == "true"
                and SSH_FINGERPRINT.fullmatch(os.environ.get("DIIS_STAGING_SSH_FINGERPRINT", "")),
                "registry-reader-disabled-or-missing-host-fingerprint")
        require(os.environ.get("DIIS_STAGING_PULL_REPO") == READER_REPO
                and os.environ.get("DIIS_STAGING_PULL_REPO_ID") == str(READER_REPO_ID),
                "registry-reader-untrusted-repository")
        actor = os.environ.get("DIIS_STAGING_PULL_ACTOR", "")
        require(LOGIN.fullmatch(actor) and token, "registry-reader-missing-job-credential")
        revision = os.environ.get("DIIS_EXPECTED_SHA", "")
        actual = subprocess.check_output(["git", "rev-parse", "HEAD", "HEAD^{tree}"], text=True,
                                         stderr=subprocess.DEVNULL, timeout=5).splitlines()
        require(len(actual) == 2 and actual[0] == revision, "registry-reader-checkout-drift")
        images = pull_images(os.environ.get("DIIS_STAGING_DIGEST_RECEIPT_BASE64", ""),
                             os.environ.get("DIIS_STAGING_DIGEST_RECEIPT_SHA256", ""), revision, actual[1])
        verify_installation(token)
        for component in ("api", "web"):
            verify_manifest(actor, token, component, images[component])
    except (ValueError, KeyError, TypeError, IndexError, AttributeError, OSError, subprocess.SubprocessError) as error:
        reason = str(error)
        if not re.fullmatch(r"registry-reader-[a-z-]+", reason):
            reason = "registry-reader-invalid-response"
        print(f"DEPLOY_CONTEXT_REJECTED reason={reason}", file=sys.stderr)
        return 64
    print("STAGING_REGISTRY_READER_VERIFIED")
    return 0


if __name__ == "__main__":
    sys.exit(main())
