#!/usr/bin/env python3
"""Verify the OCI graph and bind its scan to the staging receipt."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys

SCHEMA = "diis-staging-oci-candidate-v2"
GRYPE_VERSION = "0.118.0"
HASH = re.compile(r"[a-f0-9]{64}")
DIGEST = re.compile(r"sha256:[a-f0-9]{64}")


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def file_sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def blob_path(layout, digest):
    require(DIGEST.fullmatch(digest), "invalid-oci-digest")
    return layout / "blobs" / "sha256" / digest.removeprefix("sha256:")


def blob(layout, descriptor, read_json=False):
    digest = descriptor["digest"]
    path = blob_path(layout, digest)
    require(path.is_file() and path.stat().st_size == descriptor["size"], "invalid-oci-blob")
    if not read_json:
        require(digest == "sha256:" + file_sha(path), "oci-blob-digest-mismatch")
        return None
    require(descriptor["size"] <= 32 * 1024 * 1024, "oversized-oci-metadata")
    raw = path.read_bytes()
    require(digest == "sha256:" + sha(raw), "oci-blob-digest-mismatch")
    return json.loads(raw)


def inspect_image(layout, root_digest, revision, release, component):
    index = json.loads((layout / "index.json").read_bytes())
    [root_descriptor] = index["manifests"]
    require(root_descriptor["digest"] == root_digest, "oci-root-digest-mismatch")
    root = blob(layout, root_descriptor, read_json=True)
    require(len(root["manifests"]) == 2, "unexpected-staging-oci-descriptors")
    matches = [item for item in root["manifests"]
               if item.get("platform", {}).get("os") == "linux"
               and item.get("platform", {}).get("architecture") == "amd64"]
    require(len(matches) == 1, "oci-linux-amd64-missing-or-ambiguous")
    platform = matches[0]
    image = blob(layout, platform, read_json=True)
    config = blob(layout, image["config"], read_json=True)
    require(config["os"] == "linux" and config["architecture"] == "amd64", "oci-platform-drift")
    labels = config["config"].get("Labels", {})
    require(labels.get("org.opencontainers.image.revision") == revision
            and "org.opencontainers.image.source" not in labels
            and labels.get("org.diis.staging.release") == release
            and labels.get("org.diis.staging.component") == component,
            "oci-source-or-release-binding-mismatch")
    for layer in image["layers"]:
        blob(layout, layer)
    attestations = [item for item in root["manifests"]
                    if item.get("annotations", {}).get("vnd.docker.reference.digest") == platform["digest"]
                    and item["annotations"].get("vnd.docker.reference.type") == "attestation-manifest"]
    require(len(attestations) == 1, "missing-oci-build-attestations")
    attestation = blob(layout, attestations[0], read_json=True)
    blob(layout, attestation["config"])
    predicates, spdx = set(), None
    for layer in attestation["layers"]:
        statement = blob(layout, layer, read_json=True)
        predicate = statement["predicateType"]
        subjects = statement["subject"]
        require(any(subject.get("digest", {}).get("sha256") == platform["digest"].removeprefix("sha256:")
                    for subject in subjects),
                f"oci-attestation-platform-mismatch subjectCount={len(subjects)}")
        require(predicate not in predicates, "duplicate-oci-attestation-predicate")
        predicates.add(predicate)
        if predicate == "https://spdx.dev/Document":
            document = statement["predicate"]
            require(document.get("spdxVersion", "").startswith("SPDX-2.")
                    and isinstance(document.get("packages"), list) and document["packages"],
                    "invalid-or-empty-oci-sbom")
            spdx = json.dumps(document, sort_keys=True, separators=(",", ":")).encode()
    require(spdx is not None and any(item.startswith("https://slsa.dev/provenance/") for item in predicates),
            "missing-oci-provenance-or-sbom")
    return (dict(platformDigest=platform["digest"], configDigest=image["config"]["digest"],
                 layerBytes=sum(item["size"] for item in image["layers"]), predicates=sorted(predicates),
                 sbomSha256=sha(spdx)), spdx)


def run_grype(executable, *args):
    result = subprocess.run([str(executable), *args], capture_output=True, timeout=180)
    require(result.returncode == 0, "staging-grype-scan-or-database-failed")
    return result.stdout


def scan_sbom(executable, directory, sbom):
    path = directory / "scan-input.spdx.json"
    path.write_bytes(sbom)
    status = json.loads(run_grype(executable, "db", "status", "-o", "json"))
    require(status.get("valid") is True, "staging-grype-database-invalid")
    db_hash = file_sha(Path(status["path"]))
    report = run_grype(executable, f"sbom:{path}", "--fail-on", "critical", "-o", "json")
    result = json.loads(report)
    require(result["descriptor"]["name"] == "grype" and result["descriptor"]["version"] == GRYPE_VERSION
            and isinstance(result["matches"], list), "staging-grype-report-invalid")
    require(all(isinstance(match["vulnerability"]["severity"], str)
                and match["vulnerability"]["severity"].lower() != "critical"
                for match in result["matches"]), "staging-grype-critical")
    return dict(tool="grype", version=GRYPE_VERSION, critical=0, dbSha256=db_hash,
                reportSha256=sha(report), matches=len(result["matches"]))


def main(directory, release, executable):
    revision = os.environ["DIIS_STAGING_SOURCE"]
    tree = os.environ["DIIS_STAGING_TREE"]
    component = os.environ["DIIS_IMAGE_COMPONENT"]
    require(re.fullmatch(r"[a-f0-9]{40}", revision) and re.fullmatch(r"[a-f0-9]{40}", tree)
            and component in {"api", "web"}, "invalid-staging-source-or-component")
    digest = json.loads((directory / "buildx.json").read_bytes())["containerimage.digest"]
    image, sbom = inspect_image(directory / "image.oci", digest, revision, release, component)
    scan = scan_sbom(executable, directory, sbom)
    receipt = dict(schema=SCHEMA, revision=revision, tree=tree,
                   workflowRevision=os.environ["GITHUB_SHA"], runId=int(os.environ["GITHUB_RUN_ID"]),
                   runAttempt=int(os.environ["GITHUB_RUN_ATTEMPT"]), component=component, release=release,
                   publicVapidSha256=os.environ["DIIS_PUBLIC_VAPID_SHA"] if component == "web" else None,
                   rootDigest=digest, scan=scan, **image)
    (directory / "receipt.json").write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")
    print(f"STAGING_SCAN_PASSED {component} {digest} critical=0 matches={scan['matches']}")


if __name__ == "__main__":
    main(Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3]))
