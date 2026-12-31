"""Verify release bindings before the Staging controller can close admission."""
import base64
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("staging_pair", Path(__file__).parents[1] / "staging-pair-rollout.py")
pair = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pair)


class StagingDigestTests(unittest.TestCase):
    def setUp(self):
        self.revision = "b" * 40
        self.release = "bbbbbbbbbbbb-12345-1-b"
        self.vapid = "public-staging-key"
        self.images = {}
        for (component, package), token in zip(pair.STAGING_PULL_PACKAGES.items(), "ab"):
            config = "sha256:" + token * 64
            raw = json.dumps({"schemaVersion": 2, "config": {"digest": config}, "layers": []}).encode()
            self.images[component] = dict(
                reference=f"ghcr.io/smk-darussalam-subah/{package}@sha256:{pair.hash_bytes(raw)}",
                configDigest=config, platformManifestBase64=base64.b64encode(raw).decode(), layerBytes=1024,
            )
        self.receipt = dict(schema="diis-staging-verified-pull-v2", revision=self.revision, tree="c" * 40,
                            release=self.release, buildRun=12345, buildAttempt=1,
                            publicVapidSha256=pair.hash_bytes(self.vapid.encode()), images=self.images)
        self.previous = pair.release("a" * 40, "previous-a", "a")
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.file = Path(self.directory.name) / "receipt.json"

    def check_receipt(self, expected_hash=None):
        raw = json.dumps(self.receipt).encode()
        self.file.write_bytes(raw)
        with patch.object(pair, "command", side_effect=["c" * 40, self.vapid]):
            return pair.verified_pull_receipt(self.file, expected_hash or pair.hash_bytes(raw),
                                              self.revision, "b", self.previous)

    def test_stage_receipt_binds_release_and_both_components(self):
        result = self.check_receipt()
        self.assertEqual(result["key"], self.release)
        self.assertEqual(result["imageReferences"], self.images)

    def test_rejects_wrong_registry_and_copied_tag(self):
        for reference in ("ghcr.io/other/project@sha256:" + "a" * 64,
                          "ghcr.io/smk-darussalam-subah/diis-api:latest"):
            with self.subTest(reference=reference):
                self.images["api"]["reference"] = reference
                with self.assertRaisesRegex(pair.RolloutError, "invalid-staging-image-reference"):
                    self.check_receipt()

    def test_rejects_digest_receipt_modified_after_approval(self):
        with self.assertRaisesRegex(pair.RolloutError, "staging-image-receipt-drift"):
            self.check_receipt("0" * 64)

    def test_rejects_public_build_configuration_drift(self):
        self.receipt["publicVapidSha256"] = "0" * 64
        with self.assertRaisesRegex(pair.RolloutError, "staging-image-public-config-mismatch"):
            self.check_receipt()

    def test_rejects_legacy_receipt(self):
        self.receipt["schema"] = "diis-staging-verified-pull-v1"
        with self.assertRaisesRegex(pair.RolloutError, "staging-image-source-mismatch"):
            self.check_receipt()

    def test_rejects_missing_invalid_or_reencoded_platform_manifest(self):
        image = self.images["api"]
        proof = image["platformManifestBase64"]
        for encoded, reason in (
            ("", "staging-platform-manifest-missing"),
            ("invalid!", "invalid-staging-platform-manifest"),
            (base64.b64encode(base64.b64decode(proof) + b" ").decode(), "staging-platform-manifest-drift"),
        ):
            image["platformManifestBase64"] = encoded
            with self.subTest(reason=reason), self.assertRaisesRegex(pair.RolloutError, reason):
                self.check_receipt()

    def test_rejects_config_from_another_manifest(self):
        self.images["web"]["configDigest"] = self.images["api"]["configDigest"]
        with self.assertRaisesRegex(pair.RolloutError, "staging-platform-config-drift"):
            self.check_receipt()

    def test_rejects_index_even_when_the_reference_matches_its_hash(self):
        raw = b'{"schemaVersion":2,"manifests":[]}'
        image = self.images["api"]
        image["reference"] = image["reference"].split("@")[0] + "@sha256:" + pair.hash_bytes(raw)
        image["platformManifestBase64"] = base64.b64encode(raw).decode()
        with self.assertRaisesRegex(pair.RolloutError, "invalid-staging-platform-manifest"):
            self.check_receipt()

    def test_rejects_wrong_slot_or_revision(self):
        self.receipt["release"] = "bbbbbbbbbbbb-12345-1-a"
        with self.assertRaisesRegex(pair.RolloutError, "staging-image-release-mismatch"):
            self.check_receipt()
        self.receipt["revision"] = "0" * 40
        with self.assertRaisesRegex(pair.RolloutError, "staging-image-source-mismatch"):
            self.check_receipt()

    def test_insufficient_free_space_stops_before_pull(self):
        with patch.object(pair.os, "statvfs", return_value=type("Usage", (), {"f_bavail": 1, "f_frsize": 1024})()):
            with patch.object(pair, "command") as command:
                with self.assertRaisesRegex(pair.RolloutError, "insufficient-disk"):
                    pair.pull_candidate(self.check_receipt())
                command.assert_not_called()

    def test_failed_digest_cannot_publish_local_release_tags(self):
        candidate = self.check_receipt()
        with patch.object(pair.os, "statvfs", return_value=type("Usage", (), {
            "f_bavail": pair.PULL_FREE_FLOOR, "f_frsize": 2,
        })()), patch.object(pair, "command", return_value="[]") as command, patch.object(pair, "inspect", return_value={
            "Id": "sha256:" + "f" * 64, "RepoDigests": [self.images["api"]["reference"]],
            "Os": "linux", "Architecture": "amd64", "Config": {"Labels": {}},
        }):
            with self.assertRaisesRegex(pair.RolloutError, "pulled-staging-config-mismatch"):
                pair.pull_candidate(candidate)
            self.assertEqual(command.call_count, 2)
            self.assertEqual(command.call_args.args[:2], ("docker", "pull"))

    def test_containerd_descriptor_must_match_the_manifest_before_any_tag(self):
        candidate = self.check_receipt()
        image = self.images["api"]
        correct = image["reference"].split("@")[1]
        for descriptor in (
            None,
            {"digest": image["configDigest"], "mediaType": pair.PLATFORM_MANIFEST_MEDIA_TYPES[0]},
            {"digest": correct, "mediaType": "application/vnd.oci.image.index.v1+json"},
        ):
            with (self.subTest(descriptor=descriptor),
                  patch.object(pair.os, "statvfs", return_value=type("Usage", (), {
                      "f_bavail": pair.PULL_FREE_FLOOR, "f_frsize": 2,
                  })()),
                  patch.object(pair, "command", return_value='[["driver-type","io.containerd.snapshotter.v1"]]') as command,
                  patch.object(pair, "inspect", return_value={
                      "Id": image["configDigest"], "Descriptor": descriptor, "Config": {"Labels": {}},
                  })):
                with self.assertRaisesRegex(pair.RolloutError, "pulled-staging-platform-manifest-mismatch"):
                    pair.pull_candidate(candidate)
                self.assertEqual([attempt.args[:2] for attempt in command.call_args_list],
                                 [("docker", "info"), ("docker", "pull")])


if __name__ == "__main__":
    unittest.main()
