"""Bind an unpublished OCI build to the checkout and public build profile."""

import hashlib
import json
import os
import re
import sys
from pathlib import Path


def verify(layout, metadata, revision, tree, profile, config_hash):
    expected_labels = {
        "org.opencontainers.image.revision": revision,
        "org.diis.source.tree": tree,
        "org.diis.shadow.profile": profile,
        "org.diis.shadow.public-config-sha256": config_hash,
    }

    def blob(descriptor):
        digest = descriptor["digest"]
        if not re.fullmatch(r"sha256:[a-f0-9]{64}", digest):
            raise ValueError("Invalid OCI digest")
        path = layout / "blobs" / "sha256" / digest.removeprefix("sha256:")
        if path.stat().st_size != descriptor["size"]:
            raise ValueError("OCI descriptor size mismatch")
        return path

    def read_descriptor(descriptor):
        payload = blob(descriptor).read_bytes()
        if "sha256:" + hashlib.sha256(payload).hexdigest() != descriptor["digest"]:
            raise ValueError("OCI descriptor digest mismatch")
        return json.loads(payload)

    index = (layout / "index.json").read_bytes()
    [descriptor] = json.loads(index)["manifests"]
    if descriptor["digest"] != metadata["containerimage.digest"]:
        raise ValueError("Build metadata does not match exported OCI image")
    manifest = read_descriptor(descriptor)
    config = read_descriptor(manifest["config"])
    if (config["os"], config["architecture"]) != ("linux", "amd64"):
        raise ValueError("Unexpected image platform")
    labels = config["config"]["Labels"]
    if any(labels.get(key) != value for key, value in expected_labels.items()):
        raise ValueError("Image source or configuration does not match the build")
    if manifest["config"]["digest"] != metadata["containerimage.config.digest"]:
        raise ValueError("Unexpected image config digest")

    return {
        "revision": revision,
        "tree": tree,
        "profile": profile,
        "publicConfigSha256": config_hash,
        "platform": "linux/amd64",
        "manifestDigest": descriptor["digest"],
        "configDigest": manifest["config"]["digest"],
        "indexSha256": hashlib.sha256(index).hexdigest(),
        "compressedLayerBytes": sum(blob(layer).stat().st_size for layer in manifest["layers"]),
        "promotionEligible": False,
    }


if __name__ == "__main__":
    layout, metadata, revision, tree, profile, config_hash, build, elapsed, output = sys.argv[1:]
    receipt = verify(Path(layout), json.loads(Path(metadata).read_text()), revision, tree, profile, config_hash)
    receipt.update(
        build=int(build),
        elapsedSeconds=int(elapsed),
        workflowRun=os.getenv("GITHUB_RUN_ID"),
        workflowAttempt=os.getenv("GITHUB_RUN_ATTEMPT"),
    )
    with Path(output).open("x", encoding="utf-8") as stream:
        json.dump(receipt, stream, indent=2)
        stream.write("\n")
