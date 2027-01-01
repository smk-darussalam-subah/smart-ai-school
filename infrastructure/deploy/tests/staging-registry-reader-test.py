#!/usr/bin/env python3
"""Local contract for the private GitHub Actions staging pull credential."""
import base64
from contextlib import redirect_stderr, redirect_stdout
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import textwrap
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

ROOT = Path(__file__).resolve().parents[3]
SPEC = importlib.util.spec_from_file_location(
    "staging_reader", ROOT / "infrastructure/deploy/validate-staging-registry-reader.py"
)
reader = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(reader)
REVISION = "a" * 40
TREE = "b" * 40
TOKEN = "synthetic-job-token"
WORKFLOW = (ROOT / ".github/workflows/deploy.yml").read_text(encoding="utf-8")
CALLER = (ROOT / "infrastructure/deploy/staging-digest-deploy.yml").read_text(encoding="utf-8")
PACKAGES = ("diis-api", "diis-web")


def sha(data):
    return hashlib.sha256(data).hexdigest()


class ReaderTests(unittest.TestCase):
    def setUp(self):
        self.raw = {}
        images = {}
        for component, package, char in zip(("api", "web"), PACKAGES, "cd"):
            config = "sha256:" + char * 64
            raw = json.dumps({"schemaVersion": 2, "config": {"digest": config}}).encode()
            self.raw[package] = raw
            images[component] = {"reference": f"ghcr.io/{reader.ORG}/{package}@sha256:{sha(raw)}",
                                 "configDigest": config, "layerBytes": 10,
                                 "platformManifestBase64": base64.b64encode(raw).decode()}
        self.receipt = {"schema": "diis-staging-verified-pull-v2", "revision": REVISION,
                        "tree": TREE, "images": images}
        self.install = {"total_count": 1, "repositories": [
            {"id": reader.READER_REPO_ID, "full_name": reader.READER_REPO, "private": True}
        ]}
        self.requests = []
        self.deny = {}
        self.wrong_manifest = None
        self.checkout = [REVISION, TREE]
        self.actor = "fixture-operator"

    def get(self, host, path, authorization, accept, reason):
        self.requests.append((host, path))
        if (host, path) in self.deny:
            raise ValueError(reason)
        if host == "api.github.com":
            self.assertEqual(path, "/installation/repositories?per_page=2")
            self.assertTrue(authorization.startswith("Bearer "))
            return json.dumps(self.install).encode()
        self.assertEqual(host, "ghcr.io")
        if path.startswith("/token?"):
            args = parse_qs(urlsplit(path).query)
            self.assertEqual(args["service"], ["ghcr.io"])
            scope = args["scope"][0]
            self.assertIn(scope, [f"repository:{reader.ORG}/{p}:pull" for p in PACKAGES])
            package = scope.split("/")[-1].split(":")[0]
            self.assertEqual(base64.b64decode(authorization.removeprefix("Basic ")).decode(),
                             f"{self.actor}:{TOKEN}")
            return json.dumps({"token": "fixture-" + package}).encode()
        package = path.split("/")[3]
        self.assertIn(package, PACKAGES)
        self.assertEqual(authorization, "Bearer fixture-" + package)
        self.assertTrue(path.endswith("/manifests/sha256:" + sha(self.raw[package])))
        self.assertIn("application/vnd.oci.image.manifest.v1+json", accept)
        return self.wrong_manifest if self.wrong_manifest is not None else self.raw[package]

    def execute(self, **overrides):
        raw = json.dumps(self.receipt).encode()
        env = {
            "DIIS_STAGING_OCI_ENABLED": "true",
            "DIIS_STAGING_SSH_FINGERPRINT": "SHA256:" + "F" * 43,
            "DIIS_STAGING_PULL_ACTOR": self.actor,
            "DIIS_STAGING_PULL_REPO": reader.READER_REPO,
            "DIIS_STAGING_PULL_REPO_ID": str(reader.READER_REPO_ID),
            "DIIS_STAGING_PULL_TOKEN": TOKEN,
            "DIIS_EXPECTED_SHA": REVISION,
            "DIIS_STAGING_DIGEST_RECEIPT_SHA256": sha(raw),
            "DIIS_STAGING_DIGEST_RECEIPT_BASE64": base64.b64encode(raw).decode(),
        }
        out, err = io.StringIO(), io.StringIO()
        with (patch.dict(os.environ, env | overrides, clear=True),
              patch.object(reader, "get", side_effect=self.get),
              patch.object(reader.subprocess, "check_output", return_value="\n".join(self.checkout)),
              redirect_stdout(out), redirect_stderr(err)):
            code = reader.main()
            self.assertNotIn("DIIS_STAGING_PULL_TOKEN", os.environ)
        self.assertNotIn(TOKEN, out.getvalue() + err.getvalue())
        self.assertNotIn("fixture-diis-", out.getvalue() + err.getvalue())
        return code, out.getvalue(), err.getvalue()

    def rejected(self, reason, **overrides):
        code, out, err = self.execute(**overrides)
        self.assertEqual((code, out), (64, ""))
        self.assertEqual(err.strip(), f"DEPLOY_CONTEXT_REJECTED reason={reason}")

    def test_private_job_verifies_the_two_exact_manifests(self):
        self.assertEqual(self.execute(), (0, "STAGING_REGISTRY_READER_VERIFIED\n", ""))
        self.assertEqual(len(self.requests), 5)

    def test_disabled_missing_host_verification_or_untrusted_caller_stops_offline(self):
        for name, value, reason in (
            ("DIIS_STAGING_OCI_ENABLED", "", "registry-reader-disabled-or-missing-host-fingerprint"),
            ("DIIS_STAGING_SSH_FINGERPRINT", "", "registry-reader-disabled-or-missing-host-fingerprint"),
            ("DIIS_STAGING_PULL_REPO", "smk-darussalam-subah/smart-ai-school", "registry-reader-untrusted-repository"),
            ("DIIS_STAGING_PULL_REPO_ID", "1", "registry-reader-untrusted-repository"),
            ("DIIS_STAGING_PULL_TOKEN", "", "registry-reader-missing-job-credential"),
        ):
            with self.subTest(name=name):
                self.rejected(reason, **{name: value})
        self.assertEqual(self.requests, [])

    def test_expired_or_personal_token_denied_by_installation_endpoint(self):
        self.deny["api.github.com", "/installation/repositories?per_page=2"] = 401
        self.rejected("registry-reader-installation")
        self.deny["api.github.com", "/installation/repositories?per_page=2"] = 403
        self.rejected("registry-reader-installation", DIIS_STAGING_PULL_TOKEN="synthetic-personal-token")
        self.assertTrue(all(host == "api.github.com" for host, _ in self.requests))

    def test_unrelated_public_and_broad_installations_are_rejected(self):
        repository = self.install["repositories"][0].copy()
        for payload in (
            {"total_count": 1, "repositories": [repository | {"id": 9}]},
            {"total_count": 1, "repositories": [repository | {"private": False}]},
            {"total_count": 2, "repositories": [repository, repository]},
            {"total_count": 1, "repositories": [repository | {"full_name": "org/unrelated"}]},
        ):
            with self.subTest(payload=payload):
                self.install = payload
                self.rejected("registry-reader-installation")
        self.assertTrue(all(host == "api.github.com" for host, _ in self.requests))

    def test_each_release_manifest_requires_verified_access(self):
        for component, package in zip(("api", "web"), PACKAGES):
            with self.subTest(package=package):
                self.deny.clear()
                self.deny["ghcr.io", f"/v2/{reader.ORG}/{package}/manifests/sha256:{sha(self.raw[package])}"] = 403
                self.rejected(f"registry-reader-package-{component}")

    def test_manifest_and_config_must_equal_the_reviewed_digests(self):
        self.wrong_manifest = b"changed manifest"
        self.rejected("registry-reader-package-api")
        self.wrong_manifest = None
        self.receipt["images"]["api"]["configDigest"] = "sha256:" + "e" * 64
        self.rejected("registry-reader-package-api")

    def test_receipt_manifest_evidence_must_match_registry_response(self):
        image = self.receipt["images"]["web"]
        image.pop("platformManifestBase64")
        self.rejected("registry-reader-package-web")
        image["platformManifestBase64"] = base64.b64encode(self.raw["diis-web"] + b" ").decode()
        self.rejected("registry-reader-package-web")

    def test_legacy_receipt_stops_before_network(self):
        self.receipt["schema"] = "diis-staging-verified-pull-v1"
        self.rejected("registry-reader-receipt-source")
        self.assertEqual(self.requests, [])

    def test_receipt_hash_tree_and_checkout_are_bound_before_network(self):
        self.rejected("registry-reader-receipt-hash", DIIS_STAGING_DIGEST_RECEIPT_SHA256="0" * 64)
        self.receipt["tree"] = "0" * 40
        self.rejected("registry-reader-receipt-source")
        self.checkout = ["f" * 40, TREE]
        self.rejected("registry-reader-checkout-drift")
        self.assertEqual(self.requests, [])

    def test_tag_candidate_package_and_missing_image_never_enter_registry(self):
        for reference in (f"ghcr.io/{reader.ORG}/diis-api:latest",
                          f"ghcr.io/{reader.ORG}/diis-staging-candidate-api@sha256:" + "b" * 64,
                          "ghcr.io/other/diis-api@sha256:" + "b" * 64):
            self.receipt["images"]["api"]["reference"] = reference
            self.rejected("registry-reader-receipt-reference")
        del self.receipt["images"]["api"]
        self.rejected("registry-reader-receipt-components")
        self.assertEqual(self.requests, [])


class WorkflowTests(unittest.TestCase):
    def setUp(self):
        self.public = "smk-darussalam-subah/smart-ai-school"
        self.private = reader.READER_REPO
        step = WORKFLOW.split("- name: Select trusted deployment target", 1)[1]
        self.command = textwrap.dedent(step.split("        run: |\n", 1)[1].split(
            "\n      - name: Checkout validation contract", 1)[0])

    def execute(self, private=False, offline=False, branch="staging", **overrides):
        repo = self.private if private else self.public
        file = "staging-digest-deploy.yml" if private else "deploy.yml"
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "target"
            ref = f"refs/heads/{branch}"
            env = {
                "PATH": os.environ["PATH"], "GITHUB_OUTPUT": str(output),
                "DIIS_CALLER_REPOSITORY": repo, "DIIS_CALLER_REPOSITORY_ID": str(reader.READER_REPO_ID),
                "DIIS_CALLER_REF": ref, "DIIS_CALLER_REF_PROTECTED": "true",
                "DIIS_CALLER_WORKFLOW": f"{repo}/.github/workflows/{file}@{ref}",
                "DIIS_CALLER_SHA": "f" * 40, "DIIS_CALLER_EVENT": "workflow_dispatch",
                "DIIS_REQUESTED_RECEIPT_HASH": "c" * 64 if offline else "",
                "DIIS_ARTIFACT_ID": "123456" if offline else "",
                "DIIS_ARTIFACT_WORKFLOW_SHA": "a" * 40 if offline else "",
                "DIIS_OFFLINE_ENABLED": "true",
            } | overrides
            result = subprocess.run(["bash", "-c", self.command], env=env, capture_output=True, text=True)
            fields = dict(line.split("=", 1) for line in output.read_text().splitlines()) if output.exists() else {}
            return result.returncode, fields

    @unittest.skipUnless(os.name == "posix" and shutil.which("bash"), "requires Linux shell")
    def test_staging_digest_keeps_the_exact_dispatch_sha(self):
        result, target = self.execute(offline=True)
        self.assertEqual(result, 0)
        self.assertEqual(target, {"ref": "refs/heads/staging", "sha": "f" * 40,
                                  "branch": "staging", "digest": "true"})

    @unittest.skipUnless(os.name == "posix" and shutil.which("bash"), "requires Linux shell")
    def test_private_builder_dispatch_accepts_only_one_complete_staging_source(self):
        source = {"DIIS_ARTIFACT_ID": "", "DIIS_BUILDER_RUN_ID": "12345", "DIIS_BUILDER_SLOT": "b"}
        self.assertEqual(self.execute(offline=True, **source)[0], 0)
        for overrides in ({"DIIS_ARTIFACT_ID": "123"}, {"DIIS_BUILDER_SLOT": ""},
                          {"DIIS_BUILDER_RUN_ID": ""}, {"DIIS_BUILDER_SLOT": "c"},
                          {"DIIS_OFFLINE_ENABLED": "false"}, {"DIIS_CALLER_EVENT": "push"}):
            self.assertEqual(self.execute(offline=True, **(source | overrides)), (64, {}))
        self.assertEqual(self.execute(offline=True, branch="main", **source), (64, {}))

    @unittest.skipUnless(os.name == "posix" and shutil.which("bash"), "requires Linux shell")
    def test_public_main_and_standard_staging_remain_valid_without_token(self):
        for branch in ("main", "staging"):
            result, target = self.execute(branch=branch, DIIS_CALLER_EVENT="push")
            self.assertEqual(result, 0)
            self.assertEqual(target["branch"], branch)
            self.assertEqual(target["digest"], "false")

    @unittest.skipUnless(os.name == "posix" and shutil.which("bash"), "requires Linux shell")
    def test_ineligible_digest_dispatch_never_reaches_ssh(self):
        self.assertEqual(self.execute(private=True, offline=True), (64, {}))
        self.assertEqual(self.execute(branch="main", offline=True), (64, {}))
        for override in (
            {"DIIS_CALLER_REF_PROTECTED": "false"},
            {"DIIS_CALLER_WORKFLOW": "different"},
            {"DIIS_CALLER_EVENT": "push"},
            {"DIIS_OFFLINE_ENABLED": "false"},
            {"DIIS_REQUESTED_RECEIPT_HASH": ""},
            {"DIIS_ARTIFACT_ID": "0"},
            {"DIIS_ARTIFACT_WORKFLOW_SHA": "latest"},
        ):
            with self.subTest(override=override):
                self.assertEqual(self.execute(offline=True, **override), (64, {}))

    def test_offline_handoff_is_ordered_and_does_not_forward_registry_credentials(self):
        fetch, remainder = WORKFLOW.split("- name: Verify private OCI handoff", 1)
        verified, remainder = remainder.split("- name: Send OCI through the restricted staging receiver", 1)
        sender, ssh = remainder.split("- name: Deploy via SSH", 1)
        self.assertIn("environment:", fetch)
        self.assertIn("staging_oci_artifact.py fetch", verified)
        self.assertIn("DIIS_STAGING_OCI_ARTIFACT_READ_TOKEN", verified)
        self.assertIn("send-staging-oci.sh", sender)
        transfer, broker = sender.split("- name: Request approved staging OCI rollout", 1)
        self.assertIn("DIIS_STAGING_OCI_RECEIVE_KEY", transfer)
        self.assertIn("DIIS_STAGING_OCI_DEPLOY_KEY", broker)
        self.assertIn("send-staging-oci.sh deploy", broker)
        self.assertIn("outputs.digest == 'true'", broker)
        self.assertIn("outputs.digest != 'true'", ssh.split("uses:", 1)[0])
        self.assertIn('--image-inbox "$inbox"', ssh)
        for forbidden in ("GH_TOKEN", "DIIS_STAGING_PULL_TOKEN", "github.token", "docker login", "continue-on-error"):
            self.assertNotIn(forbidden, sender + ssh)
        self.assertIn("path: exporter", CALLER)
        self.assertIn("ref: refs/heads/staging", CALLER)
        self.assertIn("../exporter/infrastructure/deploy/staging_oci_artifact.py export", CALLER)
        self.assertIn("retention-days: 1", CALLER)
        self.assertNotIn("secrets: inherit", CALLER)
        self.assertNotIn("DIIS_STAGING_SSH", CALLER)
        self.assertEqual(CALLER.count("packages: read"), 1)
        self.assertNotIn("packages: read", WORKFLOW)
        self.assertNotIn("packages: write", CALLER + WORKFLOW)

    def test_ssh_step_uses_only_the_validated_targets_environment_credentials(self):
        deploy = WORKFLOW.split("\n  deploy:\n", 1)[1]
        self.assertIn(f"if: github.repository == '{self.public}'", deploy.split("steps:", 1)[0])
        environment = "outputs.branch == 'main' && 'production' || 'staging'"
        self.assertIn(environment, deploy.split("steps:", 1)[0])
        guard, ssh = deploy.split("- name: Deploy via SSH", 1)
        for field, purpose in (("host", "HOST"), ("key", "KEY"), ("fingerprint", "FINGERPRINT")):
            selected = (f"secrets[needs.validate-deployment-context.outputs.branch == 'main' && "
                        f"'DIIS_PRODUCTION_SSH_{purpose}' || 'DIIS_STAGING_SSH_{purpose}']")
            self.assertIn(f"DIIS_SSH_{purpose}: " + "${{ " + selected + " }}", guard)
            self.assertIn(f"{field}: " + "${{ " + selected + " }}", ssh)
        for value in ("secrets.SERVER_HOST", "secrets.SSH_PRIVATE_KEY", "STAGING_SSH_FINGERPRINT:"):
            self.assertNotIn(value, CALLER)
        self.assertNotIn("continue-on-error", guard)

    @unittest.skipUnless(os.name == "posix" and shutil.which("bash"), "requires Linux shell")
    def test_missing_key_host_or_fingerprint_fails_before_ssh(self):
        guard = WORKFLOW.split("- name: Require deployment environment SSH credentials", 1)[1]
        guard = guard.split("- name: Send OCI through the restricted staging receiver", 1)[0]
        command = textwrap.dedent(guard.split("        run: |\n", 1)[1])
        env = {
            "PATH": os.environ["PATH"],
            "DIIS_SSH_HOST": "host.invalid",
            "DIIS_SSH_KEY": "synthetic-selected-private-key",
            "DIIS_SSH_FINGERPRINT": "SHA256:" + "F" * 43,
            "SERVER_HOST": "legacy.invalid",
            "SSH_PRIVATE_KEY": "synthetic-legacy-key",
        }
        for overrides, expected in (
            ({}, 0),
            ({"DIIS_SSH_HOST": ""}, 64),
            ({"DIIS_SSH_KEY": "  "}, 64),
            ({"DIIS_SSH_FINGERPRINT": ""}, 64),
            ({"DIIS_SSH_FINGERPRINT": "unsupported"}, 64),
        ):
            with self.subTest(overrides=overrides):
                result = subprocess.run(["bash", "-e", "-c", command], env=env | overrides,
                                        capture_output=True, text=True)
                self.assertEqual(result.returncode, expected)
                self.assertNotIn(env["DIIS_SSH_KEY"], result.stdout + result.stderr)
                self.assertNotIn(env["SSH_PRIVATE_KEY"], result.stdout + result.stderr)

    def test_ssh_maintenance_workflows_follow_their_authorized_environment(self):
        workflows = ROOT / ".github/workflows"
        targets = {
            "add-vapid-keys.yml": "production",
            "apply-kc-theme.yml": "production",
            "fix-staging-nextauth.yml": "staging",
            "fix-staging-redis.yml": "production",  # Reads the production Redis credential.
            "patch-keycloak-uuid.yml": "production",
        }
        for path in workflows.glob("*.yml"):
            body = path.read_text(encoding="utf-8")
            with self.subTest(workflow=path.name):
                self.assertNotIn("secrets.SERVER_HOST", body)
                self.assertNotIn("secrets.SSH_PRIVATE_KEY", body)
                if path.name in targets:
                    target = targets[path.name]
                    job = body.rsplit(f"environment: {target}", 1)[1]
                    checkout, ssh = job.split("uses: ./.github/actions/diis-ssh", 1)
                    self.assertIn("uses: actions/checkout@", checkout)
                    ref = "inputs.expected_sha" if path.name == "apply-kc-theme.yml" else "github.sha"
                    self.assertIn("ref: ${{ " + ref + " }}", checkout)
                    self.assertIn("persist-credentials: false", checkout)
                    self.assertIn("with:", ssh)
                    prefix = f"secrets.DIIS_{target.upper()}_SSH_"
                    for field, purpose in (("host", "HOST"), ("key", "KEY")):
                        self.assertIn(f"{field}: " + "${{ " + prefix + purpose + " }}", body)
                    self.assertIn("fingerprint: " + "${{ " + prefix + "FINGERPRINT || 'unconfigured' }}", body)

    def test_ssh_calls_use_the_local_digest_pinned_action(self):
        workflows = ROOT / ".github/workflows"
        action = ROOT / ".github/actions/diis-ssh"
        callers = set()
        for path in workflows.glob("*.yml"):
            body = path.read_text(encoding="utf-8")
            self.assertNotIn("uses: appleboy/ssh-action", body, path.name)
            if "uses: ./.github/actions/diis-ssh" in body:
                callers.add(path.name)
        self.assertEqual(callers, {
            "deploy.yml", "add-vapid-keys.yml", "apply-kc-theme.yml",
            "fix-staging-nextauth.yml", "fix-staging-redis.yml", "patch-keycloak-uuid.yml",
        })
        self.assertIn('image: "Dockerfile"', (action / "action.yml").read_text(encoding="utf-8"))
        dockerfile = (action / "Dockerfile").read_text(encoding="utf-8").splitlines()
        base_images = [line for line in dockerfile if line.startswith("FROM ")]
        self.assertEqual(len(base_images), 1)
        self.assertRegex(base_images[0], r"^FROM ghcr\.io/appleboy/drone-ssh@sha256:[a-f0-9]{64}$")


if __name__ == "__main__":
    unittest.main()
