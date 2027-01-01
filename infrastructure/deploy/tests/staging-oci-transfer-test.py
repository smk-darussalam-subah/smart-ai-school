"""Regression controls for offline staging transfer and controller admission."""
import base64
import gzip
import importlib.util
import io
import json
import os
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch

DEPLOY = Path(__file__).resolve().parents[1]


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


transfer = load("transfer", DEPLOY / "staging_oci_transfer.py")
pair = load("pair", DEPLOY / "staging-pair-rollout.py")
REVISION = "b" * 40
TREE = "c" * 40
RELEASE = REVISION[:12] + "-12345-1-b"


def descriptor(data, media):
    return {"digest": "sha256:" + transfer.sha(data), "size": len(data), "mediaType": media}


def fixtures(folder):
    """Construct two small OCI Linux/amd64 images with real, distinct rootfs layers."""
    layouts, images = {}, {}
    for component, package in transfer.PACKAGES.items():
        source = io.BytesIO()
        with tarfile.open(fileobj=source, mode="w") as archive:
            member = tarfile.TarInfo("fixture-" + component)
            data = (component + "\n").encode() * 800
            member.size = len(data)
            archive.addfile(member, io.BytesIO(data))
        unpacked = source.getvalue()
        layer = gzip.compress(unpacked, mtime=0)
        config = json.dumps({
            "architecture": "amd64", "os": "linux",
            "rootfs": {"type": "layers", "diff_ids": ["sha256:" + transfer.sha(unpacked)]},
            "config": {"Labels": {"org.opencontainers.image.revision": REVISION,
                                  "org.diis.staging.release": RELEASE,
                                  "org.diis.staging.component": component}},
        }).encode()
        manifest = json.dumps({
            "schemaVersion": 2, "mediaType": transfer.IMAGE_MANIFEST,
            "config": descriptor(config, transfer.IMAGE_CONFIG),
            "layers": [descriptor(layer, "application/vnd.oci.image.layer.v1.tar+gzip")],
        }).encode()
        layout = folder / ("layout-" + component)
        blobs = layout / "blobs" / "sha256"
        blobs.mkdir(parents=True)
        for data in (manifest, config, layer):
            (blobs / transfer.sha(data)).write_bytes(data)
        layouts[component] = layout
        images[component] = {"reference": f"{transfer.REGISTRY}/{package}@sha256:{transfer.sha(manifest)}",
                             "configDigest": "sha256:" + transfer.sha(config), "layerBytes": len(layer),
                             "platformManifestBase64": base64.b64encode(manifest).decode()}
    receipt = json.dumps({"schema": "diis-staging-verified-pull-v2", "images": images,
                          "revision": REVISION, "tree": TREE, "release": RELEASE,
                          "buildRun": 12345, "buildAttempt": 1,
                          "publicVapidSha256": transfer.sha(b"fixture-key")}).encode()
    approvals = folder / "approvals"
    approvals.mkdir(mode=0o700)
    path = approvals / (transfer.sha(receipt) + ".json")
    path.write_bytes(receipt)
    inbox = folder / "inbox"
    inbox.mkdir(mode=0o700)
    return path, inbox, layouts


@unittest.skipUnless(os.name == "posix" and os.geteuid() == 0, "requires disposable Linux filesystem and root approval")
class TransferTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.receipt, self.inbox, self.layouts = fixtures(self.root)
        self.hash = self.receipt.stem
        self.raw = io.BytesIO()
        transfer.send(self.receipt, self.layouts, self.raw)
        self.wire = self.raw.getvalue()
        self.candidate = pair.release(REVISION, RELEASE, "b")
        self.candidate["sourceReceiptSha256"] = self.hash
        self.candidate["imageReferences"] = json.loads(self.receipt.read_bytes())["images"]

    def receive(self, data=None, operation=transfer.SSH_COMMAND):
        source = data if hasattr(data, "read") else io.BytesIO(self.wire if data is None else data)
        with patch.dict(transfer.os.environ, {"SSH_ORIGINAL_COMMAND": operation}), \
                patch.object(transfer, "available_bytes", return_value=transfer.FREE_FLOOR + transfer.MAX_PAIR_BYTES):
            return transfer.receive(self.receipt.parent, self.inbox, source)

    def test_complete_pair_and_retry(self):
        self.assertEqual(self.receive(), self.hash)
        self.assertEqual(list(self.inbox.iterdir()), [self.inbox / self.hash])
        original = {file: (file.stat().st_ino, file.stat().st_mtime_ns)
                    for file in (self.inbox / self.hash).glob("*/*")}
        self.assertEqual(self.receive(), self.hash)
        wrong = self.wire[:-1] + bytes([self.wire[-1] ^ 1])
        with self.assertRaisesRegex(transfer.TransferError, "transfer-blob-digest"):
            self.receive(wrong)
        self.assertEqual({file: (file.stat().st_ino, file.stat().st_mtime_ns) for file in original}, original)
        for plan in transfer.approved_receipt(self.receipt, self.hash):
            archive = io.BytesIO()
            transfer.write_oci_archive(self.inbox, self.hash, plan, archive)
            with tarfile.open(fileobj=archive) as image:
                self.assertEqual(image.extractfile("blobs/sha256/" + plan.digest[7:]).read(), plan.manifest)

    def test_private_receipt_is_accepted_only_for_offline_import(self):
        receipt = json.loads(self.receipt.read_bytes())
        receipt["schema"] = transfer.PRIVATE_SCHEMA
        artifacts = {}
        for index, (component, image) in enumerate(receipt["images"].items(), start=1):
            image["platformDigest"] = image.pop("reference").rsplit("@", 1)[1]
            artifacts[component] = {"artifactId": index, "zipDigest": "sha256:" + "a" * 64,
                                    "rootDigest": "sha256:" + "b" * 64,
                                    "candidateReceiptSha256": "c" * 64, "sbomSha256": "d" * 64,
                                    "scan": {"critical": 0}}
        receipt["origin"] = {"repositoryId": 1505083679, "workflowSha": "e" * 40, "artifacts": artifacts}
        raw = json.dumps(receipt).encode()
        self.hash = transfer.sha(raw)
        self.receipt = self.receipt.parent / (self.hash + ".json")
        self.receipt.write_bytes(raw)
        wire = io.BytesIO()
        transfer.send(self.receipt, self.layouts, wire)
        self.wire = wire.getvalue()
        self.assertEqual(self.receive(), self.hash)
        self.assertEqual(self.receive(), self.hash)
        previous = pair.release("a" * 40, "previous-a", "a")
        with patch.object(pair, "command", side_effect=[TREE, "fixture-key"]), \
             patch.object(pair, "verify_staging_push_config"):
            candidate = pair.verified_pull_receipt(self.receipt, self.hash, REVISION, "b", previous, offline=True)
        self.assertEqual(candidate["key"], RELEASE)
        with patch.object(pair, "command", return_value=TREE), \
             self.assertRaisesRegex(pair.RolloutError, "staging-image-source-mismatch"):
            pair.verified_pull_receipt(self.receipt, self.hash, REVISION, "b", previous)
        receipt["origin"]["artifacts"]["web"]["artifactId"] = 1
        with self.assertRaisesRegex(transfer.TransferError, "transfer-private-duplicate-artifact"):
            transfer.receipt_image_plans(receipt)

    def test_denied_command_never_reads_stdin(self):
        class Unreadable(io.BytesIO):
            def readline(self, *args):
                raise AssertionError("blocked command read stdin")
        for command in ("", "read-production", "diis-staging-oci-receive-v1 other"):
            with self.subTest(command=command), self.assertRaisesRegex(transfer.TransferError, "transfer-command-denied"):
                self.receive(Unreadable(), command)

    def test_incomplete_corrupt_and_extra_bytes_leave_no_pair(self):
        wrong = bytearray(self.wire)
        wrong[-1] ^= 1
        for data, reason in ((self.wire[:-1], "incomplete-blob"), (wrong, "blob-digest"),
                             (self.wire + b"x", "trailing-bytes")):
            with self.subTest(reason=reason), self.assertRaisesRegex(transfer.TransferError, reason):
                self.receive(data)
            self.assertEqual(list(self.inbox.iterdir()), [])

    def test_receipt_withdrawn_during_transfer(self):
        receipt = self.receipt

        class Withdrawal(io.BytesIO):
            def read(self, length=-1):
                data = super().read(length)
                if not data:
                    receipt.unlink()
                return data

        with self.assertRaises(FileNotFoundError):
            self.receive(Withdrawal(self.wire))
        self.assertEqual(list(self.inbox.iterdir()), [])

    def test_changed_receipt_and_untrusted_permissions(self):
        original = self.receipt.read_bytes()
        self.receipt.write_bytes(original + b" ")
        with self.assertRaisesRegex(transfer.TransferError, "approval-receipt-drift"):
            self.receive()
        self.receipt.write_bytes(original)
        self.receipt.chmod(0o666)
        with self.assertRaisesRegex(transfer.TransferError, "file-permissions"):
            self.receive()
        previous = pair.release("a" * 40, "before-a", "a")
        with patch.object(pair, "command") as command:
            with self.assertRaisesRegex(pair.RolloutError, "transfer-file-permissions"):
                pair.verified_pull_receipt(self.receipt, self.hash, REVISION, "b", previous, offline=True)
        command.assert_not_called()
        self.assertFalse(list(self.inbox.iterdir()))

    def test_symlink_and_insufficient_space_stop_before_staging(self):
        original = self.root / "symlink-target"
        self.receipt.rename(original)
        self.receipt.symlink_to(original)
        with self.assertRaises(OSError):
            self.receive()
        self.receipt.unlink()
        original.rename(self.receipt)
        with patch.dict(os.environ, {"SSH_ORIGINAL_COMMAND": transfer.SSH_COMMAND}), \
                patch.object(transfer, "available_bytes", return_value=transfer.FREE_FLOOR):
            with self.assertRaisesRegex(transfer.TransferError, "transfer-insufficient-disk"):
                transfer.receive(self.receipt.parent, self.inbox, io.BytesIO(self.wire))
        self.assertFalse(list(self.inbox.iterdir()))

    def test_concurrent_transfer_gets_no_staging_bundle(self):
        fd = os.open(self.inbox, os.O_DIRECTORY)
        self.addCleanup(os.close, fd)
        transfer.fcntl.flock(fd, transfer.fcntl.LOCK_EX | transfer.fcntl.LOCK_NB)
        with self.assertRaises(BlockingIOError):
            self.receive()
        self.assertFalse(list(self.inbox.iterdir()))

    def test_compromised_staged_second_image_never_invokes_docker_load(self):
        self.receive()
        victim = next((self.inbox / self.hash / "web").iterdir())
        data = victim.read_bytes()
        victim.write_bytes(bytes([data[0] ^ 1]) + data[1:])
        info = [str(self.inbox), '[["driver-type","io.containerd.snapshotter.v1"]]']
        with patch.object(pair, "PULL_FREE_FLOOR", 0), patch.object(pair, "command", side_effect=info) as command:
            with self.assertRaisesRegex(pair.RolloutError, "transfer-staged-blob-digest"):
                pair.import_candidate(self.candidate, self.receipt, self.inbox)
        self.assertEqual([call.args[:2] for call in command.call_args_list], [("docker", "info")] * 2)

    def test_controller_stops_on_bad_descriptor_before_release_tags(self):
        self.receive()
        info = [str(self.inbox), '[["driver-type","io.containerd.snapshotter.v1"]]', "", "", "", ""]
        with patch.object(pair, "PULL_FREE_FLOOR", 0), patch.object(pair, "command", side_effect=info) as command, \
                patch.object(pair, "inspect", return_value={"Descriptor": {"digest": "sha256:" + "f" * 64}}):
            with self.assertRaisesRegex(pair.RolloutError, "staging-import-platform-manifest-mismatch"):
                pair.import_candidate(self.candidate, self.receipt, self.inbox)
        operations = [call.args[:3] for call in command.call_args_list]
        self.assertEqual(operations.count(("docker", "image", "load")), 1)
        self.assertNotIn(("docker", "image", "tag"), operations)

    def test_controller_rejects_classic_store_and_low_space_before_load(self):
        self.receive()
        for status, reason in (("[]", "staging-import-needs-containerd"),
                               ('[["driver-type","io.containerd.snapshotter.v1"]]', "insufficient-disk")):
            with self.subTest(status=status), patch.object(pair, "PULL_FREE_FLOOR", 2**50), \
                    patch.object(pair, "command", side_effect=[str(self.inbox), status]) as command:
                with self.assertRaisesRegex(pair.RolloutError, reason):
                    pair.import_candidate(self.candidate, self.receipt, self.inbox)
            self.assertEqual([call.args[:2] for call in command.call_args_list], [("docker", "info")] * 2)

    def test_import_rejects_production_and_missing_receipt_before_any_command(self):
        with patch.object(pair, "ENVIRONMENT", "production"), patch.object(pair, "command") as command:
            with self.assertRaisesRegex(pair.RolloutError, "staging-import-forbidden-in-production"):
                pair.import_candidate(self.candidate, self.receipt, self.inbox)
            with self.assertRaisesRegex(pair.RolloutError, "staging-import-requires-approved-receipt"):
                pair.rollout(REVISION, "1", "1", [], None, self.inbox)
        command.assert_not_called()

    def test_staging_push_configuration_reports_only_readiness(self):
        public = "synthetic-public-key"
        private = "synthetic-private-key"
        model = {"services": {
            "api": {"environment": {
                "VAPID_PUBLIC_KEY": public, "VAPID_PRIVATE_KEY": private, "VAPID_SUBJECT": "mailto:qa@example.invalid",
            }},
            "web": {"environment": {"NEXT_PUBLIC_VAPID_PUBLIC_KEY": public}},
        }}
        previous = pair.release("a" * 40, "before-a", "a")
        status = io.StringIO()
        with patch.object(pair, "compose", return_value=json.dumps(model)) as compose, \
                patch.object(pair, "command", return_value="ok") as command, \
                patch("sys.stdout", status):
            pair.verify_staging_push_config(self.candidate, previous, pair.hash_bytes(public.encode()))
        compose.assert_called_once_with(self.candidate, "deploy", "config", "--format", "json", "api", "web")
        self.assertEqual(command.call_args.args[:4], ("docker", "exec", "-i", pair.name(previous, "api")))
        self.assertNotIn(private, command.call_args.args)
        self.assertEqual(json.loads(command.call_args.kwargs["input_text"])["privateKey"], private)
        self.assertEqual(status.getvalue(), "STAGING_PWA_PUSH_CONFIG_VERIFIED source=host receipt=matched\n")

    def test_staging_push_configuration_rejects_missing_and_mismatched_host_values(self):
        public = "synthetic-public-key"
        api = {"VAPID_PUBLIC_KEY": public, "VAPID_PRIVATE_KEY": "synthetic-private-key",
               "VAPID_SUBJECT": "mailto:qa@example.invalid"}
        previous = pair.release("a" * 40, "before-a", "a")
        for api_config, web_key, reason in (
            (api | {"VAPID_PRIVATE_KEY": ""}, public, "staging-push-host-config-missing"),
            (api, "another-public-key", "staging-push-host-public-config-mismatch"),
        ):
            with self.subTest(reason=reason), patch.object(pair, "compose", return_value=json.dumps({"services": {
                "api": {"environment": api_config}, "web": {"environment": {"NEXT_PUBLIC_VAPID_PUBLIC_KEY": web_key}},
            }})), patch.object(pair, "command") as command:
                with self.assertRaisesRegex(pair.RolloutError, reason):
                    pair.verify_staging_push_config(self.candidate, previous, pair.hash_bytes(public.encode()))
                command.assert_not_called()

    def test_rollout_with_failed_import_does_not_build_journal_or_switch(self):
        previous = pair.release("a" * 40, "before-a", "a")
        with patch.object(pair, "STATE", self.root), patch.object(pair, "GATE", self.root / "gate"), \
                patch.object(pair, "command", side_effect=[REVISION, ""]), \
                patch.object(pair, "active_pair", return_value=previous), patch.object(pair, "verify_pair"), \
                patch.object(pair, "assert_same_migrations"), \
                patch.object(pair, "verified_pull_receipt", return_value=self.candidate), \
                patch.object(pair, "import_candidate", side_effect=pair.RolloutError("transfer-staged-blob-digest")), \
                patch.object(pair, "retain_web") as retain, patch.object(pair, "atomic_json") as persist, \
                patch.object(pair, "compose") as compose, patch.object(pair, "stop_pair") as stop, \
                patch.object(pair, "hold") as hold:
            with self.assertRaisesRegex(pair.RolloutError, "transfer-staged-blob-digest"):
                pair.rollout(REVISION, "1", "1", [], (self.receipt, self.hash), self.inbox)
        for operation in (retain, persist, compose, stop, hold):
            operation.assert_not_called()


if __name__ == "__main__":
    unittest.main()
