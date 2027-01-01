"""Offline regression for the one-operator staging OCI verification path."""
import copy
import importlib.util
import json
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import zipfile

ROOT = Path(__file__).resolve().parents[3]
SPEC = importlib.util.spec_from_file_location("solo", ROOT / "infrastructure/deploy/verify-staging-oci-solo.py")
solo = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(solo)
fixture_oci = runpy.run_path(str(Path(__file__).with_name("staging-oci-publication-test.py")))["fixture_oci"]


class SoloOciTests(unittest.TestCase):
    revision = "2e2fee66b3be3fb2524fdd777ba4bbd09efb409d"
    tree = "12a7a6c741f9fe073fc25e251db56499fd0da52f"
    workflow_sha = "c" * 40
    workflow_blob = "d" * 40
    run_id = 47
    attempt = 2

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name)
        self.zips = {
            "api": self.archive("api"),
            "web": self.archive("web"),
        }
        self.artifacts = [
            self.artifact(component, path, index)
            for index, (component, path) in enumerate(self.zips.items(), start=11)
        ]
        self.run = {
            "id": self.run_id, "repository": {"id": solo.BUILDER_ID}, "head_repository": {"id": solo.BUILDER_ID},
            "head_sha": self.workflow_sha, "head_branch": "main", "path": solo.WORKFLOW + "@main",
            "event": "workflow_dispatch", "status": "completed", "conclusion": "success",
            "run_attempt": self.attempt, "actor": {"id": 9}, "triggering_actor": {"id": 9},
        }
        self.metadata = {
            f"repos/{solo.DIIS}/branches/staging": {"commit": {"sha": self.revision}, "protected": True},
            f"repos/{solo.BUILDER}": {"private": True, "id": solo.BUILDER_ID},
            f"repos/{solo.BUILDER}/contents/{solo.WORKFLOW}?ref={self.workflow_sha}":
                {"type": "file", "sha": self.workflow_blob},
            f"repos/{solo.BUILDER}/actions/runs/{self.run_id}": self.run,
            f"repos/{solo.BUILDER}/actions/runs/{self.run_id}/attempts/{self.attempt}/jobs?per_page=30":
                {"total_count": 2, "jobs": [
                    {"name": "build (api)", "conclusion": "success"},
                    {"name": "build (web)", "conclusion": "success"},
                ]},
            f"repos/{solo.BUILDER}/actions/runs/{self.run_id}/artifacts?per_page=30":
                {"total_count": 2, "artifacts": self.artifacts},
            "user": {"id": 9},
        }

    def archive(self, component, *, drift=None, damaged_layer=False, extra_name=None):
        layout = self.folder / component / "image.oci"
        release = f"{self.revision[:12]}-{self.run_id}-{self.attempt}-a"
        root = fixture_oci(layout, self.revision, release, component)
        (layout / "oci-layout").write_text('{"imageLayoutVersion":"1.0.0"}', encoding="utf-8")
        image, _ = solo.receipt.inspect_image(layout, root, self.revision, release, component)
        row = {"schema": solo.receipt.SCHEMA, "revision": self.revision, "tree": self.tree,
               "workflowRevision": self.workflow_sha, "runId": self.run_id, "runAttempt": self.attempt,
               "release": release, "component": component, "rootDigest": root,
               "publicVapidSha256": "e" * 64 if component == "web" else None,
               "scan": {"tool": "grype", "version": solo.receipt.GRYPE_VERSION, "critical": 0,
                        "dbSha256": "f" * 64, "reportSha256": "b" * 64}, **image, **(drift or {})}
        if damaged_layer:
            path = solo.receipt.blob_path(layout, "sha256:" + solo.receipt.sha(b"synthetic private layer"))
            path.write_bytes(b"synthetic damaged layer")
        archive = self.folder / f"{component}.zip"
        with zipfile.ZipFile(archive, "w") as bundle:
            bundle.writestr("receipt.json", json.dumps(row))
            for path in layout.rglob("*"):
                if path.is_file():
                    bundle.write(path, path.relative_to(layout.parent).as_posix())
            if extra_name:
                bundle.writestr(extra_name, "blocked")
        return archive

    def artifact(self, component, path, ident):
        return {
            "id": ident, "name": f"solo-staging-a-{component}-{self.attempt}", "expired": False,
            "size_in_bytes": path.stat().st_size, "digest": "sha256:" + solo.receipt.file_sha(path),
            "workflow_run": {"id": self.run_id, "repository_id": solo.BUILDER_ID, "head_sha": self.workflow_sha},
        }

    def git(self, ref):
        return {
            f"{self.revision}^{{tree}}": self.tree,
            f"{self.revision}:{solo.TEMPLATE}": self.workflow_blob,
        }[ref]

    def verify(self, **overrides):
        args = dict(revision=self.revision, tree=self.tree, workflow_sha=self.workflow_sha,
                    run_id=self.run_id, slot="a", api_zip=self.zips["api"], web_zip=self.zips["web"])
        with patch.object(solo, "api", side_effect=lambda key: copy.deepcopy(self.metadata[key])), \
             patch.object(solo, "git_object", side_effect=self.git):
            return solo.verify(**(args | overrides))

    def test_one_operator_verifies_real_fixture_graphs(self):
        result = self.verify()
        self.assertEqual(result["tree"], self.tree)
        self.assertEqual(result["runAttempt"], self.attempt)
        self.assertEqual(set(result["images"]), {"api", "web"})
        for image in result["images"].values():
            for field in ("rootDigest", "platformDigest", "configDigest"):
                self.assertRegex(image[field], solo.receipt.DIGEST)
        self.assertNotIn("diis-staging-verified-pull-v2", json.dumps(result))

    def test_private_receipt_and_wire_are_bound_to_the_same_checked_zip(self):
        with patch.object(sys, "path", [str(ROOT / "infrastructure/deploy"), *sys.path]):
            import staging_oci_private_handoff as handoff
        verified = handoff.solo
        metadata = {part: item for part, item in zip(self.zips, self.artifacts)}
        by_id = {item["id"]: self.zips[part] for part, item in metadata.items()}
        git = {"HEAD": self.revision, "HEAD^{tree}": self.tree}
        args = (self.revision, self.workflow_sha, self.run_id, "a")
        with patch.object(verified, "git_object", side_effect=git.__getitem__), \
             patch.object(verified, "read_remote", return_value=(self.attempt, metadata)), \
             patch.object(handoff, "download", side_effect=lambda item, path: shutil.copyfile(by_id[item["id"]], path)):
            preview = self.folder / "preview"
            handoff.prepare(preview, *args)
            raw = (preview / "receipt.json").read_bytes()
            expected = handoff.transfer.sha(raw)
            body = json.loads(raw)
            self.assertEqual(body["schema"], handoff.transfer.PRIVATE_SCHEMA)
            self.assertNotIn("ghcr.io", raw.decode())
            self.assertFalse((preview / "pair.bin").exists())
            approved = self.folder / "approved"
            handoff.prepare(approved, *args, expected=expected)
            self.assertEqual((approved / "receipt.json").read_bytes(), raw)
            plans = handoff.transfer.receipt_image_plans(body)
            with (approved / "pair.bin").open("rb") as wire:
                self.assertEqual(wire.read(65), (expected + "\n").encode())
                import io
                for plan in plans:
                    for blob in plan.blobs:
                        handoff.transfer.copy_blob(wire, io.BytesIO(), blob)
                self.assertFalse(wire.read(1))
            rejected = self.folder / "rejected"
            with self.assertRaisesRegex(ValueError, "approved-receipt-drift"):
                handoff.prepare(rejected, *args, expected="0" * 64)
            self.assertFalse(rejected.exists())
            metadata["web"]["digest"] = "sha256:" + "0" * 64
            with self.assertRaisesRegex(ValueError, "solo-oci-zip-digest"):
                handoff.prepare(rejected, *args, expected=expected)
            self.assertFalse(rejected.exists())

    def test_private_download_caps_response_at_artifact_size(self):
        with patch.object(sys, "path", [str(ROOT / "infrastructure/deploy"), *sys.path]):
            import staging_oci_private_handoff as handoff
        popen = subprocess.Popen
        artifact = {"id": 99, "size_in_bytes": 16}
        for byte_count in (16, 1024 * 1024):
            with self.subTest(byte_count=byte_count), patch.object(handoff.subprocess, "Popen", side_effect=lambda *args, **kwargs:
                    popen([sys.executable, "-c", f"import sys;sys.stdout.buffer.write(b'x'*{byte_count})"], **kwargs)):
                path = self.folder / f"test-download-{byte_count}"
                if byte_count == 16:
                    handoff.download(artifact, path)
                else:
                    with self.assertRaisesRegex(ValueError, "private-handoff-download"):
                        handoff.download(artifact, path)
                self.assertEqual(path.stat().st_size, 16)

    def test_rejects_wrong_sha_tree_workflow_and_public_repo_before_reading_zip(self):
        with patch.object(solo, "inspect_zip") as read:
            with self.assertRaisesRegex(ValueError, "source-tree-mismatch"):
                self.verify(tree="e" * 40)
            self.metadata[f"repos/{solo.DIIS}/branches/staging"]["commit"]["sha"] = "e" * 40
            with self.assertRaisesRegex(ValueError, "tip-changed"):
                self.verify()
            self.metadata[f"repos/{solo.DIIS}/branches/staging"]["commit"]["sha"] = self.revision
            self.metadata[f"repos/{solo.BUILDER}/contents/{solo.WORKFLOW}?ref={self.workflow_sha}"]["sha"] = "e" * 40
            with self.assertRaisesRegex(ValueError, "workflow-blob-mismatch"):
                self.verify()
            self.metadata[f"repos/{solo.BUILDER}"]["private"] = False
            with self.assertRaisesRegex(ValueError, "builder-not-private"):
                self.verify()
            read.assert_not_called()

    def test_rejects_other_operator_or_workflow_run(self):
        for field in ("actor", "triggering_actor", "head_sha", "event"):
            old = self.run[field]
            with self.subTest(field=field):
                self.run[field] = {"id": 10} if isinstance(old, dict) else "not-approved"
                with self.assertRaisesRegex(ValueError, "run-mismatch"):
                    self.verify()
                self.run[field] = old

    def test_rejects_missing_expired_and_wrong_run_artifacts(self):
        self.artifacts[0]["expired"] = True
        with self.assertRaisesRegex(ValueError, "artifact-untrusted"):
            self.verify()
        self.artifacts[0]["expired"] = False
        self.artifacts[0]["workflow_run"]["id"] += 1
        with self.assertRaisesRegex(ValueError, "artifact-untrusted"):
            self.verify()
        self.artifacts[0]["workflow_run"]["id"] -= 1
        self.artifacts[0]["name"] = "other-attempt"
        with self.assertRaisesRegex(ValueError, "missing-or-ambiguous"):
            self.verify()

    def test_rejects_corrupt_zip_even_if_same_size(self):
        path = self.zips["api"]
        value = path.read_bytes()
        path.write_bytes(b"X" + value[1:])
        with self.assertRaisesRegex(ValueError, "zip-digest"):
            self.verify()

    def test_source_replacement_after_snapshot_keeps_verified_bytes(self):
        path = self.zips["api"]
        replacement = path.with_name("new-download.zip")
        replacement.write_bytes(b"unfinished download")
        open_zip = zipfile.ZipFile

        def open_after_download_changes(snapshot):
            if replacement.exists():
                replacement.replace(path)
            return open_zip(snapshot)

        expected = self.verify()["images"]
        with patch.object(solo.zipfile, "ZipFile", side_effect=open_after_download_changes):
            self.assertEqual(self.verify()["images"], expected)
        self.assertEqual(path.read_bytes(), b"unfinished download")

    def test_source_changes_before_snapshot_are_rejected_before_zip_read(self):
        path = self.zips["api"]
        original_size = path.stat().st_size

        def availability_after_download_changes(_):
            path.write_bytes(b"\0" * original_size)
            return SimpleNamespace(free=original_size + solo.LOCAL_RESERVE_BYTES)

        with patch.object(solo.shutil, "disk_usage", side_effect=availability_after_download_changes), \
             patch.object(solo.zipfile, "ZipFile") as read:
            with self.assertRaisesRegex(ValueError, "zip-digest"):
                self.verify()
            read.assert_not_called()

    def test_holds_if_snapshot_or_extraction_exceeds_available_space(self):
        reserve = solo.LOCAL_RESERVE_BYTES
        size = self.zips["api"].stat().st_size
        for samples in ((size + reserve - 1,), (size + reserve, reserve)):
            with self.subTest(samples=samples), \
                 patch.object(solo.shutil, "disk_usage",
                              side_effect=[SimpleNamespace(free=free) for free in samples]) as usage:
                with self.assertRaisesRegex(ValueError, "local-space"):
                    self.verify()
                self.assertEqual(usage.call_count, len(samples))

    def test_rejects_layer_corruption_even_with_matching_zip_digest(self):
        path = self.archive("api", damaged_layer=True)
        self.artifacts[0] = self.artifact("api", path, 11)
        with self.assertRaisesRegex(ValueError, "oci-blob-digest-mismatch"):
            self.verify()

    def test_rejects_receipt_or_config_mismatch_with_matching_zip_digest(self):
        for drift, message in (({"tree": "f" * 40}, "receipt-binding"),
                               ({"configDigest": "sha256:" + "a" * 64}, "image-receipt-mismatch")):
            with self.subTest(drift=drift):
                path = self.archive("api", drift=drift)
                self.artifacts[0] = self.artifact("api", path, 11)
                with self.assertRaisesRegex(ValueError, message):
                    self.verify()

    def test_rejects_unexpected_zip_paths(self):
        path = self.archive("api", extra_name="../outside")
        self.artifacts[0] = self.artifact("api", path, 11)
        with self.assertRaisesRegex(ValueError, "zip-layout"):
            self.verify()

    def test_staging_drift_during_verification_withholds_evidence(self):
        inspect = solo.inspect_zip
        branch = self.metadata[f"repos/{solo.DIIS}/branches/staging"]

        def verify_then_move(*args):
            result = inspect(*args)
            branch["commit"]["sha"] = "f" * 40
            return result

        with patch.object(solo, "inspect_zip", side_effect=verify_then_move), \
             self.assertRaisesRegex(ValueError, "source-or-custody-drift"):
            self.verify()

    def test_template_triggers_only_private_manual_build_and_exports_only_to_actions(self):
        workflow = (ROOT / solo.TEMPLATE).read_text(encoding="utf-8")
        self.assertIn("workflow_dispatch:", workflow)
        self.assertNotIn("\n  push:", workflow)
        self.assertIn(f"github.repository_id == '{solo.BUILDER_ID}' && github.event.repository.private", workflow)
        self.assertIn("github.triggering_actor == vars.DIIS_STAGING_OCI_OPERATOR", workflow)
        self.assertIn("vars.DIIS_STAGING_OCI_GHCR_ENABLED == 'true'", workflow)
        self.assertNotIn("packages:", workflow)
        self.assertNotIn("docker push", workflow)
        self.assertNotIn("docker login", workflow)
        self.assertIn('type=oci,name=localhost/diis-staging-$DIIS_IMAGE_COMPONENT:$release,tar=false,', workflow)
        self.assertNotIn("PUBLISHER_TOKEN", workflow)
        self.assertNotIn("WRITER_TOKEN", workflow)
        self.assertIn("retention-days: 1", workflow)
        self.assertLess(workflow.index("docker info"), workflow.index("docker/setup-buildx-action@"))
        self.assertLess(workflow.index(".private == true"), workflow.index("actions/upload-artifact@"))


if __name__ == "__main__":
    unittest.main()
