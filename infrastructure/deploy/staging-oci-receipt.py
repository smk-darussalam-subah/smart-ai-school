"""Bind an OCI artifact to the staging source, platform and rollout identity."""
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import tarfile


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def blob(archive, descriptor, read_json=False):
    digest = descriptor["digest"]
    require(re.fullmatch(r"sha256:[a-f0-9]{64}", digest), "invalid OCI digest")
    member = archive.getmember("blobs/sha256/" + digest[7:])
    require(member.isfile() and member.size == descriptor["size"], "invalid OCI blob")
    with archive.extractfile(member) as stream:
        if read_json:
            require(member.size <= 8 * 1024 * 1024, "oversized OCI metadata")
            data = stream.read()
            actual = hashlib.sha256(data).hexdigest()
        else:
            actual = hashlib.file_digest(stream, "sha256").hexdigest()
    require(digest == "sha256:" + actual, "OCI blob digest mismatch")
    if read_json:
        return json.loads(data)


def inspect_image(path, root_digest, revision, release, component):
    with tarfile.open(path, "r") as archive:
        unique_names = archive.getnames()
        require(len(unique_names) == len(set(unique_names)), "duplicate OCI archive entry")
        with archive.extractfile("index.json") as stream:
            local_index = json.load(stream)
        roots = [item for item in local_index["manifests"] if item["digest"] == root_digest]
        require(len(roots) == 1, "OCI root digest mismatch")
        root = blob(archive, roots[0], read_json=True)
        matches = [item for item in root["manifests"]
                   if item.get("platform", {}).get("os") == "linux"
                   and item.get("platform", {}).get("architecture") == "amd64"]
        require(len(matches) == 1, "OCI Linux amd64 image missing or ambiguous")
        image = blob(archive, matches[0], read_json=True)
        config = blob(archive, image["config"], read_json=True)
        require(config["os"] == "linux" and config["architecture"] == "amd64", "OCI platform drift")
        labels = config["config"].get("Labels", {})
        require(labels.get("org.opencontainers.image.revision") == revision and
                labels.get("org.diis.staging.release") == release and
                labels.get("org.diis.staging.component") == component, "OCI source or release binding mismatch")
        for layer in image["layers"]:
            blob(archive, layer)
        attestations = [item for item in root["manifests"]
                        if item.get("annotations", {}).get("vnd.docker.reference.digest") == matches[0]["digest"]
                        and item["annotations"].get("vnd.docker.reference.type") == "attestation-manifest"]
        require(len(attestations) == 1, "missing image build attestations")
        attestation = blob(archive, attestations[0], read_json=True)
        predicates = set()
        for layer in attestation["layers"]:
            statement = blob(archive, layer, read_json=True)
            predicates.add(statement["predicateType"])
        require(any("slsa.dev/provenance/" in item for item in predicates) and
                any("spdx.dev/Document" in item for item in predicates), "missing provenance or SBOM")
        return dict(platformDigest=matches[0]["digest"], configDigest=image["config"]["digest"],
                    layerBytes=sum(item["size"] for item in image["layers"]),
                    predicates=sorted(predicates))


def main(directory, release):
    revision = os.environ["DIIS_STAGING_SOURCE"]
    tree = os.environ["DIIS_STAGING_TREE"]
    component = os.environ["DIIS_IMAGE_COMPONENT"]
    require(re.fullmatch(r"[a-f0-9]{40}", revision) and re.fullmatch(r"[a-f0-9]{40}", tree)
            and component in {"api", "web"}, "invalid staging source or component")
    metadata = json.loads((directory / "buildx.json").read_text())
    archive = directory / "image.oci.tar"
    digest = metadata["containerimage.digest"]
    image = inspect_image(archive, digest, revision, release, component)
    with archive.open("rb") as stream:
        archive_sha = hashlib.file_digest(stream, "sha256").hexdigest()
    receipt = dict(schema="diis-staging-oci-candidate-v1", revision=revision, tree=tree,
                   workflowRevision=os.environ["GITHUB_SHA"], runId=int(os.environ["GITHUB_RUN_ID"]),
                   runAttempt=int(os.environ["GITHUB_RUN_ATTEMPT"]), component=component, release=release,
                   publicVapidSha256=os.environ["DIIS_PUBLIC_VAPID_SHA"] if component == "web" else None,
                   rootDigest=digest, archiveSha256=archive_sha, archiveBytes=archive.stat().st_size, **image)
    (directory / "receipt.json").write_text(json.dumps(receipt, indent=2) + "\n")
    print(json.dumps(receipt))


if __name__ == "__main__":
    main(Path(sys.argv[1]), sys.argv[2])
