#!/usr/bin/env python3
import importlib.util
import io
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

DEPLOY = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(DEPLOY))
import staging_oci_artifact as artifact

SPEC = importlib.util.spec_from_file_location("transfer_fixture", Path(__file__).with_name("staging-oci-transfer-test.py"))
fixture = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(fixture)


class ArtifactTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.receipt, _, layouts = fixture.fixtures(self.root)
        raw = io.BytesIO()
        artifact.transfer.send(self.receipt, layouts, raw)
        self.wire = raw.getvalue()
        self.archive = self.root / "artifact.zip"
        self.destination = self.root / "payload"

    def make_archive(self, wire=None, receipt=None, extra=None):
        with zipfile.ZipFile(self.archive, "w") as stream:
            stream.writestr("pair.bin", self.wire if wire is None else wire)
            stream.writestr("receipt.json", self.receipt.read_bytes() if receipt is None else receipt)
            if extra:
                stream.writestr(extra, "fixture")

    def test_approval_and_all_blobs_are_verified(self):
        self.make_archive()
        artifact.validate_archive(self.archive, self.destination, self.receipt.stem, fixture.REVISION, fixture.TREE)
        self.assertEqual((self.destination / "pair.bin").read_bytes(), self.wire)

    def test_blob_corruption_and_wrong_checkout_fail(self):
        self.make_archive(wire=self.wire[:-1] + bytes([self.wire[-1] ^ 1]))
        with self.assertRaisesRegex(artifact.transfer.TransferError, "transfer-blob-digest"):
            artifact.validate_archive(self.archive, self.destination, self.receipt.stem, fixture.REVISION, fixture.TREE)
        with self.assertRaisesRegex(artifact.transfer.TransferError, "staging-oci-receipt-source"):
            artifact.validate_archive(self.archive, self.root / "other", self.receipt.stem, fixture.REVISION, "d" * 40)

    def test_extra_entry_and_modified_receipt_fail(self):
        self.make_archive(extra="../outside")
        with self.assertRaisesRegex(artifact.transfer.TransferError, "staging-oci-artifact-entries"):
            artifact.validate_archive(self.archive, self.destination, self.receipt.stem, fixture.REVISION, fixture.TREE)
        self.make_archive(receipt=self.receipt.read_bytes() + b" ")
        with self.assertRaisesRegex(artifact.transfer.TransferError, "staging-oci-receipt-drift"):
            artifact.validate_archive(self.archive, self.root / "other", self.receipt.stem, fixture.REVISION, fixture.TREE)
        self.assertFalse((self.root / "outside").exists())

    def metadata(self):
        repo = {"id": artifact.PRIVATE_REPO_ID, "private": True}
        info = {"id": 12, "name": artifact.ARTIFACT_NAME, "expired": False,
                "size_in_bytes": 512, "digest": "sha256:" + "a" * 64, "workflow_run": {"id": 34}}
        run = {"id": 34, "repository": repo.copy(), "path": artifact.HANDOFF_WORKFLOW,
               "head_sha": "a" * 40, "head_branch": "main", "event": "workflow_dispatch",
               "status": "completed", "conclusion": "success"}
        return repo, info, run

    def test_only_expected_private_export_run_is_accepted(self):
        with patch.object(artifact, "api", side_effect=self.metadata()):
            path, item = artifact.checked_artifact("12", "a" * 40)
        self.assertEqual(path, f"repos/{artifact.PRIVATE_REPO}/actions/artifacts/12")
        self.assertEqual(item["id"], 12)
        for selection, key, value in (
            (0, "private", False), (0, "id", 1), (1, "expired", True),
            (1, "name", "other"), (1, "digest", None), (2, "head_sha", "b" * 40),
            (2, "head_branch", "test"), (2, "event", "pull_request"), (2, "path", ".github/workflows/other.yml"),
        ):
            with self.subTest(key=key):
                metadata = self.metadata()
                metadata[selection][key] = value
                with patch.object(artifact, "api", side_effect=metadata), self.assertRaises(ValueError):
                    artifact.checked_artifact("12", "a" * 40)

    def test_download_drift_blocks_payload_creation(self):
        self.make_archive()
        data = self.archive.read_bytes()
        with patch.object(artifact, "checkout_tree", return_value=fixture.TREE), \
                patch.object(artifact, "checked") as command:
            command.side_effect = lambda *_, stdout: stdout.write(data)
            with patch.object(artifact, "api", side_effect=self.metadata()):
                with self.assertRaisesRegex(artifact.transfer.TransferError, "staging-oci-artifact-digest"):
                    artifact.fetch_artifact(self.destination, fixture.REVISION, self.receipt.stem, "12", "a" * 40)
            self.assertFalse(self.destination.exists())
            metadata = self.metadata()
            metadata[1]["digest"] = "sha256:" + artifact.transfer.sha(data)
            with patch.object(artifact, "api", side_effect=metadata):
                artifact.fetch_artifact(self.destination, fixture.REVISION, self.receipt.stem, "12", "a" * 40)
        self.assertEqual((self.destination / "pair.bin").read_bytes(), self.wire)

    def test_sender_requires_expected_host_and_receiver_receipt(self):
        (self.root / "diis-approved-oci").mkdir()
        (self.root / "diis-approved-oci" / "pair.bin").write_bytes(self.wire)
        commands = self.root / "bin"
        commands.mkdir()
        marker = self.root / "ssh-called"
        keygen = commands / "ssh-keygen"
        keygen.write_text("#!/bin/bash\necho \"256 $FIXTURE_ACTUAL test (ED25519)\"\n")
        keygen.chmod(0o700)
        ssh = commands / "ssh"
        ssh.write_text("#!/bin/bash\nset -eu\n[[ -z ${DIIS_SSH_KEY+x} && ${*: -2} == 'appuser@host.invalid diis-staging-oci-receive-v1' ]]\n"
                       "printf yes > \"$FIXTURE_MARKER\"\ncat >/dev/null\nprintf '%s\\n' \"$FIXTURE_REPLY\"\n")
        ssh.chmod(0o700)
        fingerprint = "SHA256:" + "a" * 43
        env = {
            "PATH": f"{commands}:{os.environ['PATH']}", "RUNNER_TEMP": str(self.root),
            "DIIS_SSH_KEY": "synthetic-private-key", "DIIS_HOST": "host.invalid",
            "DIIS_HOST_KEY": "ssh-ed25519 YQ==", "DIIS_HOST_FINGERPRINT": fingerprint,
            "DIIS_RECEIPT_SHA": self.receipt.stem, "FIXTURE_ACTUAL": fingerprint,
            "FIXTURE_MARKER": str(marker), "FIXTURE_REPLY": "STAGING_OCI_TRANSFER_READY receipt=" + self.receipt.stem,
        }
        script = ["bash", str(DEPLOY / "send-staging-oci.sh")]
        denied = subprocess.run(script, env=env | {"FIXTURE_ACTUAL": "SHA256:" + "b" * 43}, capture_output=True)
        self.assertEqual(denied.returncode, 64)
        self.assertFalse(marker.exists())
        denied = subprocess.run(script, env=env | {"FIXTURE_REPLY": "wrong-receipt"}, capture_output=True)
        self.assertEqual(denied.returncode, 64)
        accepted = subprocess.run(script, env=env, capture_output=True)
        self.assertEqual(accepted.returncode, 0, accepted.stderr)
        self.assertTrue(marker.exists())
        self.assertFalse(list(self.root.glob("diis-oci-ssh.*")))


if __name__ == "__main__":
    unittest.main()
