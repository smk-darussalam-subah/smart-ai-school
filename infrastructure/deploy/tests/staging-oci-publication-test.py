"""Offline checks for the package-publication approval and private custody boundary."""
import base64
import importlib.util
import json
from pathlib import Path
import re
import shutil
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import Mock, patch

SPEC = importlib.util.spec_from_file_location("publisher", Path(__file__).parents[1] / "staging-oci-publication.py")
publisher = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(publisher)


class PublicationPacketTests(unittest.TestCase):
    def setUp(self):
        self.now = 1000
        self.source = "a" * 40
        self.build_run = "12345"
        self.packet = dict(schema=publisher.SCHEMA, sourceSha=self.source, buildRunId=self.build_run,
                           tree="b" * 40, expires=self.now + 10,
                           packages={component: {"mode":"existing"} for component in publisher.COMPONENTS},
                           receipts={f"{slot}-{component}":"c" * 64 for slot in publisher.SLOTS
                                     for component in publisher.COMPONENTS})

    def verify(self, raw=None, proof=None, source=None, run=None):
        data = raw or json.dumps(self.packet).encode()
        return publisher.approval_packet(data, proof or publisher.sha(data), source or self.source,
                                         run or self.build_run, self.now)

    def test_exact_approval_packet(self):
        self.assertEqual(self.verify(), self.packet)

    def test_wrong_hash_and_duplicate_keys(self):
        with self.assertRaisesRegex(ValueError, "approval-hash"):
            self.verify(proof="0" * 64)
        data = json.dumps(self.packet).encode().replace(b"{", b'{"sourceSha":"invalid",', 1)
        with self.assertRaisesRegex(ValueError, "duplicate-key"):
            self.verify(raw=data)

    def test_wrong_build_or_checkout(self):
        for values in ({"source": "c" * 40}, {"run": "54321"}):
            with self.subTest(values=values), self.assertRaisesRegex(ValueError, "approval-binding"):
                self.verify(**values)

    def test_expired_or_over_broad_window(self):
        for expiry in (self.now, self.now + 3601):
            with self.subTest(expiry=expiry), self.assertRaisesRegex(ValueError, "approval-binding"):
                self.packet["expires"] = expiry
                self.verify()

    def test_all_components_and_slots_are_required(self):
        self.packet["receipts"].pop("a-web")
        with self.assertRaisesRegex(ValueError, "publication-components"):
            self.verify()

    def test_publication_job_is_staging_only_and_separate_from_host_deploy(self):
        root = Path(__file__).resolve().parents[3]
        deploy = (root / ".github/workflows/deploy.yml").read_text(encoding="utf-8")
        workflow = (root / ".github/workflows/staging-oci-release.yml").read_text(encoding="utf-8")
        build, publication = workflow.split("\n  publish-staging-oci:\n", 1)
        self.assertNotIn("publish-staging-oci", deploy)
        self.assertIn("group: diis-shared-host-deployment", deploy)
        self.assertNotRegex(workflow, r"(?m)^\s+packages:")
        self.assertNotRegex(deploy, r"(?m)^\s+packages:")
        self.assertIn("group: diis-staging-image-publication", publication)
        self.assertIn("github.ref == 'refs/heads/staging'", publication)
        self.assertIn("environment: staging-image-publication", publication)
        self.assertIn("needs: build", publication)
        actions = re.findall(r"^\s*- uses: (\S+)$", publication, re.MULTILINE)
        self.assertEqual([action.split("@")[0] for action in actions],
                         ["actions/checkout", "actions/download-artifact", "actions/upload-artifact"])
        self.assertTrue(all(re.fullmatch(r"[^@]+@[a-f0-9]{40}", action) for action in actions))
        self.assertLess(publication.index("staging-oci-publication.py preflight"),
                        publication.index("actions/download-artifact@"))
        build_paths = re.findall(r"(?m)^          path: (.+)$", build)
        self.assertEqual(build_paths, ["${{ runner.temp }}/digest/receipt.json"])
        self.assertLess(build.index("staging-oci-custody.py"), build.index("actions/upload-artifact@"))
        self.assertIn("environment: staging-image-candidate", build)
        self.assertIn("DIIS_STAGING_OCI_WRITER_TOKEN", build)
        self.assertNotIn("DIIS_STAGING_OCI_WRITER_TOKEN", publication)
        self.assertNotIn("DIIS_STAGING_OCI_PUBLISHER_TOKEN", build)
        self.assertNotIn("GH_TOKEN:", build)
        self.assertEqual(publication.count("secrets.DIIS_STAGING_OCI_PUBLISHER_TOKEN"), 2)
        self.assertEqual(publication.count("GH_TOKEN:"), 1)
        self.assertNotIn("secrets.DIIS_STAGING_OCI_PULL_TOKEN", deploy)
        self.assertLess(deploy.index("staging_oci_artifact.py fetch"), deploy.index("Deploy via SSH"))
        self.assertNotIn("github.token", deploy)
        self.assertNotIn("DIIS_STAGING_OCI_WRITER_TOKEN", deploy)
        self.assertNotIn("DIIS_STAGING_OCI_PUBLISHER_TOKEN", deploy)
        self.assertEqual(workflow.count("DIIS_STAGING_OCI_GHCR_ENABLED == 'true'"), 2)
        self.assertNotIn("aws", workflow)
        self.assertLess(build.index("staging-oci-receipt.py"), build.index("attest-build-provenance@"))
        self.assertLess(build.index("attest-build-provenance@"), build.index("staging-oci-custody.py"))
        self.assertIn("push-to-registry: false", build)
        self.assertNotIn("org.opencontainers.image.source", build)
        self.assertIn('type=oci,name=localhost/diis-staging-$DIIS_IMAGE_COMPONENT:$release,tar=false,', build)
        self.assertNotIn("DIIS_STAGING_OCI_APPROVAL_READ_TOKEN", build)
        self.assertEqual(publication.count("secrets.DIIS_STAGING_OCI_APPROVAL_READ_TOKEN"), 2)
        self.assertNotIn("vars.DIIS_STAGING_OCI_PUBLICATION_APPROVAL_", publication)
        published_paths = re.findall(r"(?m)^          path: (.+)$", publication)
        self.assertEqual(published_paths[-1], "${{ env.STAGING_ARCHIVES }}/pull-receipt-*.json")

def fixture_oci(layout, source, release, component, *, wrong_subject=False, empty_subject=False, empty_sbom=False):
    def put(data):
        raw = data if isinstance(data, bytes) else json.dumps(data, sort_keys=True).encode()
        digest = "sha256:" + publisher.sha(raw)
        path = publisher.receipt_checks.blob_path(layout, digest)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(raw)
        return {"digest": digest, "size": len(raw)}

    labels = {"org.opencontainers.image.revision": source, "org.diis.staging.release": release,
              "org.diis.staging.component": component}
    configuration = put({"architecture": "amd64", "os": "linux", "config": {"Labels": labels}}) | {
        "mediaType": "application/vnd.oci.image.config.v1+json"}
    manifest = put({"schemaVersion": 2, "mediaType": "application/vnd.oci.image.manifest.v1+json",
                    "config": configuration, "layers": [put(b"synthetic private layer") | {
                        "mediaType": "application/vnd.oci.image.layer.v1.tar"}]})
    subject = [{"name": f"pkg:docker/localhost/diis-staging-{component}@{release}?platform=linux%2Famd64",
                "digest": {"sha256": ("f" * 64 if wrong_subject else manifest["digest"][7:])}}]
    if empty_subject:
        subject = []
    spdx = {"spdxVersion": "SPDX-2.3", "packages": [] if empty_sbom else [{"name": "synthetic"}]}
    layers = [put({"subject": subject, "predicateType": kind, "predicate": value})
              for kind, value in (("https://slsa.dev/provenance/v0.2", {}),
                                  ("https://spdx.dev/Document", spdx))]
    envelope = put({"config": put({}), "layers": layers})
    root = put({"manifests": [
        manifest | {"platform": {"os": "linux", "architecture": "amd64"}},
        envelope | {"annotations": {"vnd.docker.reference.digest": manifest["digest"],
                                    "vnd.docker.reference.type": "attestation-manifest"}},
    ]})
    (layout / "index.json").write_text(json.dumps({"manifests": [root]}), encoding="utf-8")
    return root["digest"]


def fake_package(name, repository=None, **overrides):
    return {"name": name, "visibility": "private", "package_type": "container",
            "repository": repository} | overrides


class PrivateCustodyTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.path = Path(scratch.name)
        self.source = "a" * 40
        self.release = "aaaaaaaaaaaa-12345-1-a"
        self.layout = self.path / "image.oci"
        self.root = fixture_oci(self.layout, self.source, self.release, "api")
        receipt = {"component": "api", "revision": self.source,
                   "release": self.release, "rootDigest": self.root}
        (self.path / "receipt.json").write_text(json.dumps(receipt), encoding="utf-8")
        self.env = {"GITHUB_REPOSITORY": publisher.REPO, "GITHUB_REF": publisher.REF,
                    "GITHUB_WORKFLOW_REF": publisher.custody.WORKFLOW_REF,
                    publisher.custody.WRITER_ACTOR: "fixture-builder",
                    publisher.custody.PUBLISHER_ACTOR: "fixture-publisher",
                    publisher.custody.WRITER_TOKEN: "fixture-writer-credential",
                    "GH_TOKEN": "fixture-read-token", "RUNNER_TEMP": str(self.path)}

    def metadata(self, path, allow_absent=False, token=None):
        if path == "user":
            return {"login": "fixture-builder"}
        name = path.rsplit("/", 1)[1]
        if name in ("diis-api", "diis-web"):
            self.assertTrue(allow_absent)
            return None
        return fake_package(name)

    def command(self, *args, **kwargs):
        self.assertNotIn(publisher.custody.WRITER_TOKEN, publisher.os.environ)
        if args[:2] == ("docker", "login"):
            self.assertEqual(kwargs["stdin"], b"fixture-writer-credential")
        if args[:2] == ("skopeo", "inspect"):
            return publisher.receipt_checks.blob_path(self.layout, self.root).read_bytes()
        return b""

    def test_private_candidate_only_write_and_digest_readback(self):
        with (patch.dict(publisher.os.environ, self.env, clear=True),
              patch.object(publisher.metadata, "request", side_effect=self.metadata) as request,
              patch.object(publisher.custody, "call", side_effect=self.command) as registry):
            publisher.custody.store(self.path)
        requests = [item.kwargs for item in request.call_args_list if "diis-api" in item.args[0]]
        self.assertEqual(requests, [{"allow_absent": True, "token": "fixture-writer-credential"}])
        self.assertTrue(all(item.kwargs["token"] == "fixture-writer-credential"
                            for item in request.call_args_list))
        copies = [item.args for item in registry.call_args_list if item.args[:2] == ("skopeo", "copy")]
        self.assertEqual(len(copies), 1)
        self.assertIn("--preserve-digests", copies[0])
        self.assertIn("/diis-staging-candidate-api:", copies[0][-1])

    def test_refuses_wrong_scope_or_unsafe_package_before_login(self):
        for variant in ("actor", "release", "ref", "shared_token", "same_actor", "public", "linked", "wrong_name"):
            def metadata(path, **kwargs):
                if variant == "actor" and path == "user":
                    return {"login": "wrong"}
                if variant == "release" and kwargs.get("allow_absent"):
                    return fake_package("diis-api")
                if "candidate" in path:
                    candidate = "diis-staging-candidate-api"
                    if variant == "public":
                        return fake_package(candidate, visibility="public")
                    if variant == "linked":
                        return fake_package(candidate, {"full_name": publisher.REPO})
                    if variant == "wrong_name":
                        return fake_package("diis-staging-candidate-web")
                return self.metadata(path, **kwargs)
            env = self.env.copy()
            if variant == "ref":
                env["GITHUB_REF"] = "refs/heads/main"
            if variant == "shared_token":
                env["GH_TOKEN"] = env[publisher.custody.WRITER_TOKEN]
            if variant == "same_actor":
                env[publisher.custody.PUBLISHER_ACTOR] = "Fixture-Builder"
            with (self.subTest(variant=variant), patch.dict(publisher.os.environ, env, clear=True),
                  patch.object(publisher.metadata, "request", side_effect=metadata),
                  patch.object(publisher.custody, "call") as registry):
                with self.assertRaises(ValueError):
                    publisher.custody.store(self.path)
                registry.assert_not_called()

    def test_registry_cli_does_not_receive_workflow_token(self):
        with (patch.dict(publisher.os.environ, {"GH_TOKEN": "workflow-only", "PATH": "/test"}, clear=True),
              patch.object(publisher.custody.subprocess, "run",
                           return_value=SimpleNamespace(returncode=0, stdout=b"fixture")) as run):
            self.assertEqual(publisher.custody.call("skopeo", "inspect"), b"fixture")
        self.assertEqual(run.call_args.kwargs["env"], {"PATH": "/test"})

    def test_wrong_attestation_subject_and_empty_sbom(self):
        for flags, message in (({"wrong_subject": True}, "oci-attestation-platform-mismatch subjectCount=1"),
                               ({"empty_subject": True}, "oci-attestation-platform-mismatch subjectCount=0"),
                               ({"empty_sbom": True}, "invalid-or-empty-oci-sbom")):
            layout = self.path / next(iter(flags))
            digest = fixture_oci(layout, self.source, self.release, "api", **flags)
            with self.subTest(flags=flags), self.assertRaisesRegex(ValueError, message):
                publisher.receipt_checks.inspect_image(layout, digest, self.source, self.release, "api")

    def test_grype_rejects_invalid_db_critical_failed_command_and_wrong_version(self):
        database = self.path / "fixture.db"
        database.write_bytes(b"database fixture")
        for variant in ("pass", "bad_db", "critical", "scanner_error", "wrong_version"):
            def subprocess_run(args, **kwargs):
                if args[1] == "db":
                    data = {"valid": variant != "bad_db", "path": str(database)}
                else:
                    self.assertEqual(args[2:4], ["--fail-on", "critical"])
                    self.assertEqual(Path(args[1][5:]).read_bytes(), b"verified SPDX")
                    descriptor = {"name": "grype", "version": "0.0.0" if variant == "wrong_version" else "0.118.0"}
                    matches = [{"vulnerability": {"severity": "Critical"}}] if variant == "critical" else []
                    data = {"descriptor": descriptor, "matches": matches}
                return SimpleNamespace(returncode=2 if variant == "scanner_error" else 0,
                                       stdout=json.dumps(data).encode())
            with (self.subTest(variant=variant),
                  patch.object(publisher.receipt_checks.subprocess, "run", side_effect=subprocess_run)):
                if variant == "pass":
                    proof = publisher.receipt_checks.scan_sbom("fixture", self.path, b"verified SPDX")
                    self.assertEqual(proof["dbSha256"], publisher.sha(database.read_bytes()))
                    self.assertEqual(proof["critical"], 0)
                else:
                    with self.assertRaises(ValueError):
                        publisher.receipt_checks.scan_sbom("fixture", self.path, b"verified SPDX")

    def test_named_oci_reaches_scan_and_emits_digest_bound_receipt(self):
        checks = publisher.receipt_checks
        database = self.path / "fixture.db"
        database.write_bytes(b"database fixture")
        environment = {"DIIS_STAGING_SOURCE": self.source, "DIIS_STAGING_TREE": "b" * 40,
                       "DIIS_IMAGE_COMPONENT": "api", "GITHUB_SHA": "c" * 40,
                       "GITHUB_RUN_ID": "12345", "GITHUB_RUN_ATTEMPT": "1"}
        for empty_subject in (True, False):
            with self.subTest(empty_subject=empty_subject):
                directory = self.path / str(empty_subject)
                layout = directory / "image.oci"
                digest = fixture_oci(layout, self.source, self.release, "api", empty_subject=empty_subject)
                (directory / "buildx.json").write_text(json.dumps({"containerimage.digest": digest}))
                report = json.dumps({"descriptor": {"name": "grype", "version": checks.GRYPE_VERSION},
                                     "matches": []}).encode()
                status = json.dumps({"valid": True, "path": str(database)}).encode()
                with (patch.dict(publisher.os.environ, environment, clear=True),
                      patch.object(checks, "run_grype", side_effect=[status, report]) as scanner):
                    if empty_subject:
                        with self.assertRaisesRegex(ValueError, "oci-attestation-platform-mismatch subjectCount=0"):
                            checks.main(directory, self.release, "fixture-grype")
                        scanner.assert_not_called()
                        self.assertFalse((directory / "receipt.json").exists())
                    else:
                        checks.main(directory, self.release, "fixture-grype")
                        self.assertEqual(scanner.call_count, 2)
                        image, sbom = checks.inspect_image(layout, digest, self.source, self.release, "api")
                        receipt = json.loads((directory / "receipt.json").read_bytes())
                        self.assertEqual(receipt["rootDigest"], digest)
                        self.assertEqual(receipt["platformDigest"], image["platformDigest"])
                        self.assertEqual(receipt["configDigest"], image["configDigest"])
                        self.assertEqual(receipt["sbomSha256"], publisher.sha(sbom))
                        self.assertEqual(receipt["scan"]["reportSha256"], publisher.sha(report))
                        self.assertEqual(receipt["scan"]["dbSha256"], publisher.sha(database.read_bytes()))
                        self.assertEqual(receipt["scan"]["critical"], 0)


class LiveApprovalTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.path = Path(scratch.name)
        self.now = 1000
        self.source = "a" * 40
        self.tree = "b" * 40
        self.run = 12345
        self.reader_token = "fixture-read-only"
        self.writes = []
        self.downloads = []
        self.live_reads = 0
        self.login_count = 0
        self.http_status = 200
        self.change_during_download = None
        self.change_after_write = None
        self.invalid_attestation = None
        self.tamper_download = False
        self.published = {}
        self.package_requests = []
        self.package_denied = None
        self.invalid_publisher_identity = False
        self.parent_env = {
            "GITHUB_REPOSITORY": publisher.REPO, "GITHUB_REF": publisher.REF,
            "GITHUB_WORKFLOW_REF": publisher.custody.WORKFLOW_REF,
            "GITHUB_SHA": self.source, "GITHUB_RUN_ID": str(self.run), "REQUESTED_BUILD": str(self.run),
            "GITHUB_RUN_ATTEMPT": "1", "GITHUB_ACTOR": "fixture-workflow-actor",
            publisher.custody.WRITER_ACTOR: "fixture-builder",
            publisher.custody.PUBLISHER_ACTOR: "fixture-publisher",
            publisher.custody.PUBLISHER_TOKEN: "fixture-package-credential",
            "GH_TOKEN": "fixture-workflow-token", publisher.APPROVAL_READER: self.reader_token,
            "RUNNER_TEMP": str(self.path), "STAGING_ARCHIVES": str(self.path),
        }
        self.manifests = {}
        receipts = {}
        for slot in publisher.SLOTS:
            for component in publisher.COMPONENTS:
                key = f"{slot}-{component}"
                release = f"{self.source[:12]}-{self.run}-1-{slot}"
                layout = self.path / "registry" / key
                root = fixture_oci(layout, self.source, release, component)
                image, _ = publisher.receipt_checks.inspect_image(layout, root, self.source, release, component)
                self.manifests[root] = layout
                receipt = {
                    "schema": publisher.receipt_checks.SCHEMA, "revision": self.source, "tree": self.tree,
                    "workflowRevision": self.source, "runId": self.run, "runAttempt": 1,
                    "release": release, "component": component, "rootDigest": root, **image,
                    "publicVapidSha256": "d" * 64 if component == "web" else None,
                    "scan": {"tool": "grype", "version": "0.118.0", "matches": 0, "critical": 0,
                             "dbSha256": "e" * 64, "reportSha256": "f" * 64},
                }
                raw = json.dumps(receipt).encode()
                folder = self.path / ("staging-" + key)
                folder.mkdir()
                (folder / "receipt.json").write_bytes(raw)
                receipts[key] = publisher.sha(raw)
        self.packet = {"schema": publisher.SCHEMA, "sourceSha": self.source, "tree": self.tree,
                       "buildRunId": str(self.run), "expires": self.now + 90, "receipts": receipts,
                       "packages": {name: {"mode": "existing"} for name in publisher.COMPONENTS}}
        self.set_variables(json.dumps(self.packet))
        # A runner snapshot still populated must never become a fallback.
        self.parent_env.update(PUBLICATION_APPROVAL=self.variables[publisher.APPROVAL_JSON],
                               APPROVAL_SHA=self.variables[publisher.APPROVAL_HASH])

    def set_variables(self, raw):
        self.variables = {publisher.APPROVAL_JSON: raw,
                          publisher.APPROVAL_HASH: publisher.sha(raw.encode())}

    def connection(self, host, timeout):
        self.assertEqual((host, timeout), ("api.github.com", 15))
        conn = Mock()

        def response():
            self.live_reads += 1
            variables = [{"name": name, "value": value} for name, value in self.variables.items()]
            return Mock(status=self.http_status, read=Mock(return_value=json.dumps({"variables": variables}).encode()))

        uri = f"/repos/{publisher.REPO}/environments/{publisher.ENVIRONMENT}/variables?per_page=30"

        def request(method, path, headers):
            self.assertEqual((method, path), ("GET", uri))
            self.assertEqual(headers["Authorization"], "Bearer " + self.reader_token)
            self.assertIn("no-cache", headers["Cache-Control"])

        conn.request.side_effect = request
        conn.getresponse.side_effect = response
        return conn

    def metadata(self, path, allow_absent=False, token=None):
        prefix = f"repos/{publisher.REPO}"
        gate = f"{prefix}/environments/{publisher.ENVIRONMENT}"
        run = f"{prefix}/actions/runs/{self.run}"
        if path == "user":
            self.assertEqual(token, "fixture-package-credential")
            return {"login": "unexpected-account" if self.invalid_publisher_identity else "fixture-publisher"}
        if path.startswith("orgs/"):
            name = path.rsplit("/", 1)[-1]
            self.package_requests.append((name, token))
            if token != "fixture-package-credential" or name == self.package_denied:
                raise ValueError("fixture-package-access-denied")
            return fake_package(name, None if "candidate" in name else {"full_name": publisher.REPO})
        self.assertIsNone(token)
        return {
            f"{prefix}/branches/staging": {"commit": {"sha": self.source}},
            run: {"id": self.run, "run_attempt": 1, "head_sha": self.source, "head_branch": "staging",
                  "path": publisher.WORKFLOW, "repository": {"full_name": publisher.REPO}},
            run + "/attempts/1/jobs?per_page=100": {
                "jobs": [{"name": f"build ({part}, {slot})", "conclusion": "success"}
                         for part in publisher.COMPONENTS for slot in publisher.SLOTS]},
            gate: {"can_admins_bypass": False,
                   "deployment_branch_policy": {"protected_branches": False, "custom_branch_policies": True},
                   "protection_rules": [{"type": "required_reviewers", "reviewers": [{"id": 1}]}]},
            gate + "/deployment-branch-policies": {"branch_policies": [{"name": "staging", "type": "branch"}]},
        }[path]

    def command(self, *args, **kwargs):
        self.assertNotIn(publisher.APPROVAL_READER, publisher.os.environ)
        self.assertNotIn(publisher.APPROVAL_READER, kwargs.get("env", {}))
        self.assertNotIn(publisher.custody.PUBLISHER_TOKEN, publisher.os.environ)
        self.assertNotIn(publisher.custody.PUBLISHER_TOKEN, kwargs.get("env", {}))
        if args[:2] == ("git", "rev-parse"):
            return (self.source + chr(10) + self.tree + chr(10)).encode()
        if args[:3] == ("gh", "attestation", "verify"):
            for flag, value in (("--source-digest", self.source), ("--source-ref", publisher.REF),
                                ("--signer-workflow", publisher.REPO + "/" + publisher.WORKFLOW)):
                self.assertEqual(args[args.index(flag) + 1], value)
            if Path(args[3]).name == self.invalid_attestation:
                raise ValueError("bad-attestation")
            return b"fixture verified"
        if args[:2] == ("docker", "login"):
            self.assertEqual(args[4], "fixture-publisher")
            self.assertEqual(kwargs["stdin"], b"fixture-package-credential")
            self.login_count += 1
            return b"fixture login"
        if args[:2] == ("skopeo", "copy") and args[-2].startswith("docker://"):
            self.assertIn("--preserve-digests", args)
            digest = args[-2].rsplit("@", 1)[-1]
            self.downloads.append(digest)
            if len(self.downloads) == 1 and self.change_during_download:
                self.change_during_download()
            target = Path(args[-1][4:].rsplit(":", 1)[0])
            shutil.copytree(self.manifests[digest], target)
            if self.tamper_download:
                publisher.receipt_checks.blob_path(target, digest).write_bytes(b"tampered")
            return b"candidate copied"
        if args[:2] == ("skopeo", "copy"):
            self.assertNotIn("staging-candidate-", args[-1])
            self.writes.append(args[-1])
            if len(self.writes) == 1 and self.change_after_write:
                self.change_after_write()
            layout = Path(args[-2][4:].rsplit(":", 1)[0])
            digest = json.loads((layout / "index.json").read_bytes())["manifests"][0]["digest"]
            self.published[args[-1]] = layout, digest
            return b"fixture registry write"
        if args[:2] == ("skopeo", "inspect"):
            if "@" in args[-1]:
                digest = args[-1].rsplit("@", 1)[-1]
                layout = next(layout for layout, _ in self.published.values()
                              if publisher.receipt_checks.blob_path(layout, digest).is_file())
            else:
                layout, digest = self.published[args[-1]]
            return publisher.receipt_checks.blob_path(layout, digest).read_bytes()
        self.fail(f"Unexpected command {args[:2]}")

    def run_publication(self):
        with (patch.dict(publisher.os.environ, self.parent_env, clear=True),
              patch.object(publisher.http.client, "HTTPSConnection", side_effect=self.connection),
              patch.object(publisher.metadata, "request", side_effect=self.metadata),
              patch.object(publisher, "call", side_effect=self.command),
              patch.object(publisher.custody, "call", side_effect=self.command),
              patch.object(publisher.time, "time", side_effect=lambda: self.now)):
            publisher.main("publish")

    def test_revoked_during_download_blocks_all_release_writes(self):
        self.change_during_download = lambda: self.variables.pop(publisher.APPROVAL_HASH)
        with self.assertRaisesRegex(ValueError, "staging-publication-approval-missing"):
            self.run_publication()
        self.assertEqual(len(self.downloads), 4)
        self.assertEqual(self.live_reads, 2)
        self.assertEqual((self.login_count, self.writes), (1, []))

    def test_replacement_during_download_is_rejected_even_with_a_valid_new_hash(self):
        self.change_during_download = lambda: self.set_variables(json.dumps(self.packet, indent=2))
        with self.assertRaisesRegex(ValueError, "staging-publication-approval-changed"):
            self.run_publication()
        self.assertEqual((self.login_count, self.writes), (1, []))

    def test_approval_endpoint_denied_during_download_fails_closed(self):
        self.change_during_download = lambda: setattr(self, "http_status", 403)
        with self.assertRaisesRegex(ValueError, "staging-publication-approval-unavailable"):
            self.run_publication()
        self.assertEqual((self.login_count, self.writes), (1, []))

    def test_expiry_during_download_blocks_all_writes(self):
        self.change_during_download = lambda: setattr(self, "now", self.packet["expires"])
        with self.assertRaisesRegex(ValueError, "staging-publication-approval-binding"):
            self.run_publication()
        self.assertEqual((self.login_count, self.writes), (1, []))

    def test_revocation_after_a_write_stops_later_writes(self):
        self.change_after_write = lambda: self.variables.pop(publisher.APPROVAL_JSON)
        with self.assertRaisesRegex(ValueError, "staging-publication-approval-missing"):
            self.run_publication()
        self.assertEqual(len(self.writes), 1)
        self.assertFalse(list(self.path.glob("pull-receipt-*.json")))

    def test_unchanged_live_approval_allows_each_write_and_full_receipts(self):
        self.run_publication()
        self.assertEqual(len(self.writes), 4)
        self.assertEqual({name for name, _ in self.package_requests},
                         set(publisher.custody.CANDIDATES.values()) | {"diis-api", "diis-web"})
        self.assertEqual({token for _, token in self.package_requests}, {"fixture-package-credential"})
        self.assertEqual(self.live_reads, 7)
        for slot in ("a", "b"):
            receipt = json.loads((self.path / f"pull-receipt-{slot}.json").read_bytes())
            self.assertEqual(receipt["schema"], "diis-staging-verified-pull-v2")
            for component, image in receipt["images"].items():
                candidate = json.loads((self.path / f"staging-{slot}-{component}" / "receipt.json").read_bytes())
                digest = candidate["platformDigest"]
                manifest = publisher.receipt_checks.blob_path(self.manifests[candidate["rootDigest"]], digest)
                self.assertEqual(base64.b64decode(image["platformManifestBase64"], validate=True), manifest.read_bytes())
                self.assertTrue(image["reference"].endswith("@" + digest))
                self.assertEqual(image["configDigest"], candidate["configDigest"])

    def test_missing_reader_credential_never_uses_runner_snapshot(self):
        del self.parent_env[publisher.APPROVAL_READER]
        with self.assertRaisesRegex(ValueError, "staging-publication-approval-reader"):
            self.run_publication()
        self.assertEqual((self.live_reads, self.downloads, self.writes), (0, [], []))


    def test_bad_attestation_and_tampered_download_never_write(self):
        for variant in ("receipt", "root", "download"):
            self.invalid_attestation = ("receipt.json" if variant == "receipt" else
                                        (next(iter(self.manifests))[7:] if variant == "root" else None))
            self.tamper_download = variant == "download"
            with self.subTest(variant=variant), self.assertRaises(ValueError):
                self.run_publication()
            self.assertFalse(self.writes)
            self.assertFalse(list(self.path.glob("pull-receipt-*.json")))

    def test_critical_in_attested_scan_receipt_stops_before_download(self):
        path = self.path / "staging-a-api" / "receipt.json"
        receipt = json.loads(path.read_bytes())
        receipt["scan"]["critical"] = 1
        raw = json.dumps(receipt).encode()
        path.write_bytes(raw)
        self.packet["receipts"]["a-api"] = publisher.sha(raw)
        self.set_variables(json.dumps(self.packet))
        with self.assertRaisesRegex(ValueError, "publication-scan"):
            self.run_publication()
        self.assertFalse(self.downloads)
        self.assertFalse(self.writes)

    def test_first_release_creation_needs_precreated_private_package(self):
        self.packet["packages"]["api"] = {"mode": "first"}
        self.set_variables(json.dumps(self.packet))
        with self.assertRaisesRegex(ValueError, "bootstrap-required"):
            self.run_publication()
        self.assertFalse(self.writes)

    def test_revocation_after_last_write_withholds_pull_receipts(self):
        command = self.command
        def revoke_on_fourth(*args, **kwargs):
            result = command(*args, **kwargs)
            if args[:2] == ("skopeo", "copy") and args[-1].startswith("docker://") and len(self.writes) == 4:
                self.variables.pop(publisher.APPROVAL_HASH)
            return result
        self.command = revoke_on_fourth
        with self.assertRaisesRegex(ValueError, "approval-missing"):
            self.run_publication()
        self.assertEqual(len(self.writes), 4)
        self.assertFalse(list(self.path.glob("pull-receipt-*.json")))


    def test_missing_shared_or_wrong_publisher_identity_stops_before_login(self):
        for variant in ("missing", "workflow-token", "approval-token", "builder-actor", "wrong-identity"):
            env = self.parent_env.copy()
            if variant == "missing":
                self.parent_env.pop(publisher.custody.PUBLISHER_TOKEN)
            if variant == "workflow-token":
                self.parent_env[publisher.custody.PUBLISHER_TOKEN] = self.parent_env["GH_TOKEN"]
            if variant == "approval-token":
                self.parent_env[publisher.custody.PUBLISHER_TOKEN] = self.reader_token
            if variant == "builder-actor":
                self.parent_env[publisher.custody.PUBLISHER_ACTOR] = "FIXTURE-BUILDER"
            self.invalid_publisher_identity = variant == "wrong-identity"
            try:
                with self.subTest(variant=variant), self.assertRaisesRegex(ValueError, "custody-"):
                    self.run_publication()
                self.assertEqual((self.login_count, self.writes), (0, []))
            finally:
                self.parent_env = env

    def test_denied_package_stops_before_release_writes_with_no_token_fallback(self):
        for name in ("diis-api", "diis-staging-candidate-web"):
            self.package_denied = name
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, "fixture-package-access-denied"):
                self.run_publication()
            self.assertIn((name, "fixture-package-credential"), self.package_requests)
            self.assertFalse(self.writes)
            self.assertFalse(list(self.path.glob("pull-receipt-*.json")))


if __name__ == "__main__":
    unittest.main()
