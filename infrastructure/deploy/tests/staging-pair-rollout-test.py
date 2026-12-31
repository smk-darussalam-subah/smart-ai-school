"""Contract regressions for the staging-only controller."""
import contextlib
import hashlib
import importlib.util
import json
import os
import subprocess
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location("staging_pair", Path(__file__).parents[1] / "staging-pair-rollout.py")
pair = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(pair)


class StagingPairTests(unittest.TestCase):
    @staticmethod
    def pins():
        return {
            "images": {service: "sha256:" + "a" * 64 for service in ("api", "web", "migrate")},
            "containers": {service: "a" * 64 for service in ("api", "web")},
        }
    def test_admission_selection_is_atomic_and_release_specific(self):
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory)
            gate = state / "gate"
            (gate / "releases").mkdir(parents=True)
            with patch.multiple(pair, STATE=state, GATE=gate, ACTIVE=gate / "active"), patch.object(pair, "verify_pair"):
                before = pair.release("a" * 40, "first-a", "a") | self.pins()
                after = pair.release("b" * 40, "second-b", "b") | self.pins()
                pair.admit(before)
                self.assertTrue((pair.ACTIVE / "version-first-a").is_file())
                pair.hold()
                self.assertFalse(pair.ACTIVE.exists())
                pair.admit(after)
                self.assertTrue((pair.ACTIVE / "version-second-b").is_file())
                self.assertFalse((pair.ACTIVE / "version-first-a").exists())
                self.assertEqual(pair.active_pair(), after)

    def run_rollout(self, fail_at=None, digest=False):
        before = pair.release("a" * 40, "baseline-a", "a") | {"images": {}, "containers": {}}
        events = []
        held = False
        records = {}
        built = {"api": "api-image", "web": "web-image", "migrate": "migration-image"}

        def command(*args, **kwargs):
            if args[:3] == ("git", "rev-parse", "HEAD"):
                return "b" * 40
            if args[0] == "git":
                return "unchanged-ledger-tree"
            if args[:2] == ("docker", "ps"):
                return ""
            if args[0] == "bash":
                events.append(("post-staging",))
                if fail_at == "post":
                    raise pair.RolloutError("test-postcheck")
                return ""
            raise AssertionError(args)

        def compose(candidate, operation, *args):
            if operation == "build":
                self.assertFalse(held)
            else:
                self.assertTrue(held)
            events.append((operation, args[-1]))
            self.assertEqual(candidate["slot"], "b")
            if operation == "deploy" and args[-1] == "web" and fail_at == "web":
                raise pair.RolloutError("test-web-start")

        def journal(path, value):
            records[path] = value
            path.touch()

        def hold():
            nonlocal held
            self.assertTrue(pair.JOURNAL.exists())
            held = True
            events.append(("hold",))

        def restore(old, candidate):
            self.assertEqual(old, before)
            self.assertEqual(candidate["images"], built)
            self.assertTrue(pair.JOURNAL.exists())
            events.append(("restore",))
            pair.JOURNAL.unlink()

        def admit(candidate):
            self.assertTrue(held)
            self.assertEqual(candidate["containers"], {"api": "id-api", "web": "id-web"})
            events.append(("admit",))

        def pull_candidate(candidate):
            self.assertFalse(held)
            events.append(("pull-by-digest",))
            if fail_at == "pull":
                raise pair.RolloutError("test-registry-unavailable")

        with tempfile.TemporaryDirectory() as directory, contextlib.ExitStack() as stack:
            state = Path(directory)
            stack.enter_context(patch.multiple(pair, STATE=state, GATE=state, JOURNAL=state/"journal.json",
                                               PREVIOUS=state/"previous.json"))
            for symbol, implementation in {
                "active_pair": lambda: before, "verify_pair": lambda _: {"api": "id-api", "web": "id-web"},
                "command": command, "compose": compose, "image_ids": lambda _: built,
                "atomic_json": journal, "hold": hold, "restore": restore, "admit": admit,
                "stop_pair": lambda _: events.append(("stop-old",)), "service_info": lambda *_: {},
                "wait_service": lambda *_: events.append(("api-ready",)),
                "retain_web": lambda _: None, "prune_retained_web": lambda _: None,
                "verified_pull_receipt": lambda *_: pair.release("b" * 40, "bbbbbbbbbbbb-12345-1-b", "b"),
                "pull_candidate": pull_candidate,
            }.items():
                stack.enter_context(patch.object(pair, symbol, side_effect=implementation))
            rollout_arguments = ("b" * 40, "12345", "1", ("0", "1", "2", "3"))
            receipt = (Path("image.json"), "e" * 64) if digest else None
            if fail_at:
                with self.assertRaises(pair.RolloutError):
                    pair.rollout(*rollout_arguments, image_receipt=receipt)
            else:
                pair.rollout(*rollout_arguments, image_receipt=receipt)
                self.assertEqual(records[pair.PREVIOUS], before)
            self.assertFalse(pair.JOURNAL.exists())
        return events

    def test_partial_web_failure_never_admits_candidate(self):
        self.assertEqual(self.run_rollout("web"), [
            ("build", "api-migrate"), ("hold",), ("stop-old",),
            ("migrate", "cd /app/packages/database; exec /app/node_modules/.bin/prisma migrate status"),
            ("deploy", "api"), ("api-ready",), ("deploy", "web"), ("restore",),
        ])

    def test_commit_and_postcheck_failure_order(self):
        ok = self.run_rollout()
        self.assertEqual(ok[-2:], [("admit",), ("post-staging",)])
        self.assertEqual(self.run_rollout("post")[-3:], [("admit",), ("post-staging",), ("restore",)])

    def test_digest_rollout_uses_existing_gate_without_local_build(self):
        events = self.run_rollout(digest=True)
        self.assertEqual(events[:3], [("pull-by-digest",), ("hold",), ("stop-old",)])
        self.assertFalse(any(event[0] == "build" for event in events))
        self.assertEqual(events[-2:], [("admit",), ("post-staging",)])

    def test_failed_pull_keeps_previous_pair_without_journal(self):
        self.assertEqual(self.run_rollout("pull", digest=True), [("pull-by-digest",)])

    def test_migration_change_stops_before_runtime_transition(self):
        with patch.object(pair, "command", side_effect=["old-tree", "new-tree"]):
            with self.assertRaisesRegex(pair.RolloutError, "migration-change"):
                pair.assert_same_migrations({"revision": "a" * 40}, "b" * 40)


class StagingPairRollbackTests(unittest.TestCase):
    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        state = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        gate = state / "gate"
        (gate / "releases").mkdir(parents=True)
        stack.enter_context(patch.multiple(pair, STATE=state, GATE=gate, ACTIVE=gate / "active",
                                           JOURNAL=state / "journal.json", PREVIOUS=state / "previous.json"))
        self.registry = {}
        self.container_actions = []
        self.start_failures = {}
        self.unhealthy = set()
        self.readiness_checks = []
        self.revision = "a" * 40
        self.failure = None
        for symbol, implementation in {
            "command": self.command, "compose": self.compose, "image_ids": self.images,
            "gateway": lambda: None, "wait_service": self.wait_service,
        }.items():
            stack.enter_context(patch.object(pair, symbol, side_effect=implementation))

        self.a = pair.release(self.revision, "baseline-a", "a")
        self.a["images"] = self.images(self.a)
        for service in pair.SERVICES:
            self.install(self.a, service)
        self.a["containers"] = pair.verify_pair(self.a)
        pair.admit(self.a)
        self.b = self.rollout("b", "12345")

    @staticmethod
    def pin(value):
        return hashlib.sha256(value.encode()).hexdigest()

    def images(self, record):
        return {service: "sha256:" + self.pin(f"{record['key']}:{service}")
                for service in (*pair.SERVICES, "migrate")}

    def install(self, record, service):
        self.registry[pair.name(record, service)] = {
            "Id": self.pin(f"container:{record['key']}:{service}"),
            "Image": self.images(record)[service],
            "State": {"Running": True},
            "Config": {"Labels": {"com.docker.compose.project": pair.project(record)}},
            "NetworkSettings": {"Networks": {pair.NETWORK: {"Aliases": [pair.route(record, service)]}}},
            "HostConfig": {"PortBindings": {}},
            "api_url": f"http://{pair.route(record, 'api')}:3001",
        }

    def command(self, *args, **kwargs):
        if args[:3] == ("git", "rev-parse", "HEAD"):
            return self.revision
        if args[:2] == ("git", "rev-parse"):
            return "same-migration-tree"
        if args[:4] == ("docker", "ps", "--all", "--filter"):
            return "\n".join(obj["Config"]["Labels"]["org.diis.staging.retained"]
                             for obj in self.registry.values() if "org.diis.staging.retained" in obj["Config"]["Labels"])
        if args[:3] == ("docker", "ps", "--all"):
            return "\n".join(f"{name} {obj['Id']}" for name, obj in self.registry.items())
        if args[:2] == ("docker", "ps"):
            return "\n".join(name for name, obj in self.registry.items() if obj["State"]["Running"])
        if args[:3] == ("docker", "container", "inspect"):
            if args[3] not in self.registry:
                raise pair.RolloutError("fixture-container-missing")
            return json.dumps([self.registry[args[3]]])
        if args[:3] == ("docker", "image", "inspect"):
            key = args[3].rsplit(":", 1)[-1]
            return json.dumps([{"Id": self.images({"key": key})["web"]}])
        if args[:2] == ("docker", "exec"):
            return self.registry[args[2]]["api_url"]
        if args[:2] in {("docker", "stop"), ("docker", "start")}:
            name, obj = next((n, o) for n, o in self.registry.items() if o["Id"] == args[-1])
            self.container_actions.append((args[1], name))
            if args[1] == "start" and name in self.start_failures:
                raise self.start_failures[name]
            obj["State"]["Running"] = args[1] == "start"
            return ""
        if args[:3] == ("docker", "rm", "--force"):
            name = next(n for n, obj in self.registry.items() if obj["Id"] == args[3])
            self.assertTrue(name.startswith("smk-staging-retained-"))
            del self.registry[name]
            return ""
        if args[0] == "bash" and args[2] == "post-staging":
            return ""
        raise AssertionError(args)

    def compose(self, record, operation, *args, retained=False):
        if retained:
            self.assertEqual(args, ("up", "-d", "--no-deps", "--no-build", "--pull", "never", "web"))
            project = pair.retained_project(record["key"])
            container = project + "-web"
            self.registry[container] = {
                "Id": self.pin(container), "Image": record["images"]["web"], "State": {"Running": True},
                "Config": {"Labels": {"com.docker.compose.project": project, "com.docker.compose.service": "web",
                                      "org.diis.staging.retained": record["key"]}},
                "NetworkSettings": {"Networks": {pair.NETWORK: {"Aliases": [container]}}},
                "HostConfig": {"PortBindings": {}}, "api_url": pair.RETAINED_API_URL,
            }
            return
        if operation != "build":
            self.assertFalse(pair.ACTIVE.exists())
        if operation == "migrate" and self.failure == "before-slot-reuse":
            raise pair.RolloutError("fixture-before-slot-reuse")
        if operation == "deploy":
            service = args[-1]
            if service == "web" and self.failure == "web-start":
                raise pair.RolloutError("fixture-web-start-failed")
            self.install(record, service)

    def wait_service(self, container, _):
        self.assertTrue(self.registry[container]["State"]["Running"])
        self.readiness_checks.append((container, pair.ACTIVE.exists()))
        if container in self.unhealthy:
            raise pair.RolloutError("pair-health-timeout")

    def rollout(self, revision, run):
        self.revision = revision * 40
        pair.rollout(self.revision, run, "1", ("sha", "tree", "digest", "file"))
        return pair.active_pair()

    @staticmethod
    def cli(mode):
        with patch.object(sys, "argv", ["controller", mode]):
            pair.main()

    def assert_serves(self, record):
        self.assertEqual(pair.active_pair(), record)
        live_pair = [name for name in self.command("docker", "ps").splitlines()
                     if not name.startswith("smk-staging-retained-")]
        self.assertEqual(live_pair, [pair.name(record, service) for service in pair.SERVICES])
        self.assertFalse(pair.JOURNAL.exists())

    def assert_retained(self, *records):
        keys = {record["key"] for record in records}
        self.assertEqual({item.name for item in (pair.GATE / "retained").iterdir()}, keys)
        self.assertEqual({name for name in self.registry if name.startswith("smk-staging-retained-")},
                         {pair.retained_project(key) + "-web" for key in keys})
        for record in records:
            self.assertEqual(pair.retained_web_info(record["key"])["Image"], record["images"]["web"])

    def test_failed_third_release_invalidates_replaced_pair_and_keeps_b_serving(self):
        self.failure = "web-start"
        with self.assertRaisesRegex(pair.RolloutError, "fixture-web-start-failed"):
            self.rollout("c", "12346")
        self.assertNotEqual(self.registry[pair.name(self.a, "api")]["Id"], self.a["containers"]["api"])
        self.assertFalse(pair.PREVIOUS.exists())
        self.container_actions.clear()
        with self.assertRaisesRegex(pair.RolloutError, "rollback-target-unavailable"):
            self.cli("rollback")
        self.cli("recover")
        self.assertEqual(self.container_actions, [])
        self.assert_serves(self.b)

    def test_manual_rollback_checks_both_target_containers_before_closing_admission(self):
        del self.registry[pair.name(self.a, "web")]
        self.container_actions.clear()
        with patch.object(pair, "hold", wraps=pair.hold) as hold:
            with self.assertRaisesRegex(pair.RolloutError, "rollback-target-unavailable"):
                self.cli("rollback")
            hold.assert_not_called()
        self.assertEqual(self.container_actions, [])
        self.assert_serves(self.b)

    def test_failure_before_slot_reuse_retains_the_valid_rollback_target(self):
        self.failure = "before-slot-reuse"
        with self.assertRaisesRegex(pair.RolloutError, "fixture-before-slot-reuse"):
            self.rollout("c", "12346")
        self.assertEqual(pair.read_json(pair.PREVIOUS), self.a)
        self.assert_serves(self.b)
        self.cli("rollback")
        self.assert_serves(self.a)

    def test_successful_third_release_can_roll_back_and_reactivate(self):
        self.assert_retained(self.a)
        c = self.rollout("c", "12346")
        self.assert_serves(c)
        self.assert_retained(self.a, self.b)
        self.assertEqual(pair.read_json(pair.PREVIOUS), self.b)
        self.cli("rollback")
        self.assert_serves(self.b)
        self.assert_retained(self.a, c)
        self.assertEqual(pair.read_json(pair.PREVIOUS), c)
        self.cli("rollback")
        self.assert_serves(c)
        self.assert_retained(self.a, self.b)

    def test_retention_keeps_only_two_retired_web_builds(self):
        c = self.rollout("c", "12346")
        d = self.rollout("d", "12347")
        self.assert_serves(d)
        self.assert_retained(self.b, c)

    def test_retained_web_readiness_failure_stops_before_taking_active_pair_offline(self):
        self.unhealthy.add(pair.retained_project(self.b["key"]) + "-web")
        self.container_actions.clear()
        with self.assertRaisesRegex(pair.RolloutError, "pair-health-timeout"):
            self.rollout("c", "12346")
        self.assertEqual(self.container_actions, [])
        self.assert_serves(self.b)
        self.assertFalse((pair.GATE / "retained" / self.b["key"]).exists())

    def test_manual_rollback_proceeds_when_the_outgoing_retained_web_cannot_start(self):
        self.unhealthy.add(pair.retained_project(self.b["key"]) + "-web")
        self.cli("rollback")
        self.assert_serves(self.a)
        self.assertEqual(pair.read_json(pair.PREVIOUS), self.b)
        self.assert_retained()

    def test_manual_rollback_restores_the_original_pair_when_reader_and_target_fail(self):
        self.unhealthy.update({pair.retained_project(self.b["key"]) + "-web", pair.name(self.a, "web")})
        with self.assertRaisesRegex(pair.RolloutError, "rollback-failed-active-pair-restored"):
            self.cli("rollback")
        self.assert_serves(self.b)
        self.assertEqual(pair.read_json(pair.PREVIOUS), self.a)
        self.assert_retained(self.a)

    def test_recover_with_a_missing_target_leaves_healthy_admission_and_journal_intact(self):
        journal = {"previous": self.a, "candidate": self.b, "manual": True}
        pair.atomic_json(pair.JOURNAL, journal)
        del self.registry[pair.name(self.a, "api")]
        self.container_actions.clear()
        with patch.object(pair, "hold", wraps=pair.hold) as hold:
            with self.assertRaisesRegex(pair.RolloutError, "rollback-target-unavailable"):
                self.cli("recover")
            hold.assert_not_called()
        self.assertEqual(pair.read_json(pair.JOURNAL), journal)
        self.assertEqual(pair.active_pair(), self.b)
        self.assertEqual(self.container_actions, [])

    def test_recover_completes_an_interrupted_manual_rollback(self):
        pair.atomic_json(pair.JOURNAL, {"previous": self.a, "candidate": self.b, "manual": True})
        pair.hold()
        pair.stop_pair(self.b)
        self.cli("recover")
        self.assert_serves(self.a)
        self.assertEqual(pair.read_json(pair.PREVIOUS), self.b)
        self.cli("recover")
        self.assert_serves(self.a)

    def test_manual_rollback_recovers_the_active_pair_on_api_or_web_failure(self):
        for service in pair.SERVICES:
            for stage in ("start", "readiness"):
                with self.subTest(service=service, stage=stage):
                    name = pair.name(self.a, service)
                    self.unhealthy = {name} if stage == "readiness" else set()
                    self.start_failures = {name: pair.RolloutError("docker-start-failed")} if stage == "start" else {}
                    self.readiness_checks.clear()
                    with self.assertRaisesRegex(pair.RolloutError, "rollback-failed-active-pair-restored"):
                        self.cli("rollback")
                    self.assert_serves(self.b)
                    self.assertEqual(pair.read_json(pair.PREVIOUS), self.a)
                    self.assertEqual(self.readiness_checks[-2:],
                                     [(pair.name(self.b, s), False) for s in pair.SERVICES])
                    self.container_actions.clear()
                    self.cli("recover")
                    self.assertEqual(self.container_actions, [])

    def test_both_unhealthy_keep_gate_closed_and_recover_retries_only_the_original_pair(self):
        self.unhealthy = {pair.name(self.a, "web"), pair.name(self.b, "api")}
        with self.assertRaisesRegex(pair.RolloutError, "rollback-active-pair-recovery-required"):
            self.cli("rollback")
        self.assertFalse(pair.ACTIVE.exists())
        self.assertTrue(pair.read_json(pair.JOURNAL)["restoreActive"])
        self.assertEqual(pair.read_json(pair.PREVIOUS), self.a)
        self.container_actions.clear()
        self.unhealthy.remove(pair.name(self.b, "api"))
        self.cli("recover")
        self.assert_serves(self.b)
        self.assertFalse(any(name.startswith(pair.project(self.a)) for _, name in self.container_actions))

    def test_interruption_while_restarting_active_pair_keeps_recovery_direction(self):
        self.unhealthy = {pair.name(self.a, "web")}
        self.start_failures[pair.name(self.b, "web")] = KeyboardInterrupt()
        with self.assertRaises(KeyboardInterrupt):
            self.cli("rollback")
        self.assertFalse(pair.ACTIVE.exists())
        self.assertTrue(pair.read_json(pair.JOURNAL)["restoreActive"])
        self.assertTrue(self.registry[pair.name(self.b, "api")]["State"]["Running"])
        self.assertFalse(self.registry[pair.name(self.b, "web")]["State"]["Running"])
        self.container_actions.clear()
        self.start_failures.clear()
        self.cli("recover")
        self.assertEqual(self.container_actions, [("start", pair.name(self.b, "web"))])
        self.assert_serves(self.b)

    def test_interruption_after_target_admission_preserves_the_inverse_rollback(self):
        save = pair.atomic_json

        def interrupt_before_swapping_previous(path, record):
            if path == pair.PREVIOUS:
                raise OSError("write-interrupted")
            return save(path, record)

        with patch.object(pair, "atomic_json", side_effect=interrupt_before_swapping_previous):
            with self.assertRaisesRegex(OSError, "write-interrupted"):
                self.cli("rollback")
        self.assertEqual(pair.active_pair(), self.a)
        self.assertFalse(pair.read_json(pair.JOURNAL).get("restoreActive"))
        self.cli("recover")
        self.assert_serves(self.a)
        self.assertEqual(pair.read_json(pair.PREVIOUS), self.b)

    def test_target_fails_after_inverse_receipt_was_saved_but_rollback_was_interrupted(self):
        with patch.object(pair, "finish_recovery", side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                self.cli("rollback")
        self.assertEqual(pair.active_pair(), self.a)
        self.assertEqual(pair.read_json(pair.PREVIOUS), self.b)
        self.unhealthy = {pair.name(self.a, "web")}
        with self.assertRaisesRegex(pair.RolloutError, "rollback-failed-active-pair-restored"):
            self.cli("recover")
        self.assert_serves(self.b)
        self.assertEqual(pair.read_json(pair.PREVIOUS), self.a)




class ProductionPairTests(unittest.TestCase):
    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        config = {
            "ENVIRONMENT", "STACK", "MEMBER_LABEL", "LEGACY_NAMES", "STATE", "GATE", "ACTIVE",
            "JOURNAL", "PREVIOUS", "GATE_CONTAINER", "NETWORK", "KEY", "RETAINED_API_URL",
        }
        stack.enter_context(patch.multiple(pair, **{key: getattr(pair, key) for key in config}))
        pair.use_production()

    def test_production_gate_mount_matches_the_bootstrap_path(self):
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory)
            gate = state / "gate"
            gate.mkdir()
            config = Path(__file__).parents[1] / "production-pair-gate.conf"
            obj = {
                "State": {"Running": True},
                "Config": {"Labels": {"org.diis.production.gate": "1"}},
                "NetworkSettings": {"Networks": {"smk-network": {"Aliases": ["smk-api", "smk-web"]}}},
                "Mounts": [{"Type": "bind", "Source": str(gate), "RW": False,
                            "Destination": "/var/lib/diis-production-pair"}],
                "HostConfig": {"RestartPolicy": {"Name": "unless-stopped"}, "PortBindings": {}},
            }
            with patch.multiple(pair, STATE=state, GATE=gate, inspect=lambda *_: obj,
                                command=lambda *cmd: "" if cmd[1] == "ps" else config.read_text().strip()):
                pair.gateway()
                obj["Mounts"][0]["Destination"] = "/var/lib/diis-staging-pair"
                with self.assertRaisesRegex(pair.RolloutError, "gate-state-not-read-only"):
                    pair.gateway()

    def test_workflow_retry_binds_rollback_to_active_ingress(self):
        root = Path(__file__).resolve().parents[3]
        source = (root / ".github/workflows/deploy.yml").read_text()
        marker = "              docker exec smk-nginx cat /etc/nginx/nginx.conf"
        start = source.index(marker)
        end = source.index("            fi\n            git merge --ff-only", start)
        interval = source[start:end]
        body = "set -euo pipefail\ndocker() { printf '%s\\n' \"$RUNTIME_BODY\"; }\n"
        body += "git() { printf '%s\\n' \"$PARENT_BODY\"; }\n" + interval
        with tempfile.TemporaryDirectory() as directory:
            working = Path(directory)
            path = working / "infrastructure/nginx/nginx.conf"
            path.parent.mkdir(parents=True)
            snapshot = working / "rollback.conf"
            for current, live, previous, rc, marker in (
                ("old", "old", "parent", 0, "checkout"),
                ("new", "old", "approved", 0, "retry-parent"),
                ("new", "drifted", "approved", 1, "unbound-ingress-rollback-source"),
                ("old", "unbound", "different", 1, "unbound-ingress-rollback-source"),
            ):
                with self.subTest(current=current, live=live, previous=previous):
                    path.write_text(current + "\n")
                    env = os.environ | {"EXPECTED_SHA": "approved", "PRODUCTION_HOST_BEFORE": previous,
                                         "NGINX_ROLLBACK_CONFIG": str(snapshot), "RUNTIME_BODY": live,
                                         "PARENT_BODY": "old"}
                    result = subprocess.run(["bash", "-c", body], cwd=working, env=env,
                                            capture_output=True, text=True, timeout=12)
                    self.assertEqual(result.returncode, rc, result.stderr)
                    self.assertIn(marker, result.stdout)
                    self.assertEqual(snapshot.read_text(), live + "\n")
                    self.assertEqual(path.read_text(), current + "\n")

    def test_production_database_scope(self):
        pair.production_database("postgresql://fixture:fixture@postgres:5432/smk_db")
        for url in ("postgresql://fixture:fixture@postgres:5432/smk_staging_db",
                    "postgresql://fixture:fixture@elsewhere:5432/smk_db",
                    "postgresql://fixture@postgres:5432/smk_db"):
            with self.subTest(url=url), self.assertRaisesRegex(pair.RolloutError, "database-target"):
                pair.production_database(url)

    def test_legacy_pair_has_two_immutable_images_only_in_production(self):
        record = pair.release("a" * 40, "legacy-aaaaaaaaaaaa-l", "l")
        record["images"] = {service: "sha256:" + "a" * 64 for service in pair.SERVICES}
        record["containers"] = {service: "b" * 64 for service in pair.SERVICES}
        pair.validate_record(record)
        self.assertTrue(pair.legacy(record))
        self.assertEqual(pair.route(record, "api"), "smk-production-pair-legacy-aaaaaaaaaaaa-l-api")
        with patch.object(pair, "ENVIRONMENT", "staging"), self.assertRaises(pair.RolloutError):
            pair.validate_record(record)

    def test_production_rollout_reuses_partial_restore_path_after_ingress_failure(self):
        before = pair.release("a" * 40, "legacy-aaaaaaaaaaaa-l", "l")
        events = []
        bundle = {"api": "new-api", "web": "new-web", "migrate": "new-migrate"}

        def command(*args, **_):
            if args[0] == "git":
                return "b" * 40 if args[-1] == "HEAD" else "ledger"
            if args[0] == "docker":
                return ""
            self.assertEqual(args[2:], ("rollout-production", "nginx-digest", "rollback-file"))
            events.append("ingress-failure")
            raise pair.RolloutError("fixture-ingress-failed")

        def restore(previous, candidate):
            self.assertEqual(previous, before)
            self.assertEqual(candidate["images"], bundle)
            self.assertEqual(candidate["slot"], "a")
            events.append("restored")

        with tempfile.TemporaryDirectory() as path:
            private = Path(path)
            with patch.multiple(
                pair, STATE=private, GATE=private, JOURNAL=private / "journal.json",
                active_pair=lambda: before, command=command, compose=lambda *_: None,
                verify_pair=lambda _: {}, image_ids=lambda _: bundle,
                retain_web=lambda _: None, hold=lambda: events.append("hold"),
                stop_pair=lambda _: None, service_info=lambda *_: {}, wait_service=lambda *_: None,
                admit=lambda _: events.append("admit"), restore=restore,
            ):
                with self.assertRaisesRegex(pair.RolloutError, "fixture-ingress-failed"):
                    pair.rollout("b" * 40, "12345", "1", ("nginx-digest", "rollback-file"))
        self.assertEqual(events, ["hold", "admit", "ingress-failure", "restored"])

    def test_legacy_web_health_rejects_unexpected_deployment_id(self):
        with patch.object(pair, "command", return_value="http://legacy:3001"), patch.object(pair, "wait_service") as wait:
            pair.verify_web("legacy-web", None, "http://legacy:3001")
        self.assertIn("!text.includes", wait.call_args.args[1])




class ProductionBootstrapRecoveryTests(unittest.TestCase):
    @staticmethod
    def load_bootstrap():
        path = Path(__file__).parents[1] / "production-pair-bootstrap.py"
        spec = importlib.util.spec_from_file_location("production_bootstrap", path)
        bootstrap = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(bootstrap)
        return bootstrap

    def exercise_recovery(self, foreign_gate):
        boot = self.load_bootstrap()
        with tempfile.TemporaryDirectory() as private:
            private = Path(private)
            target = private / "bootstrap.json"
            target.touch()
            receipt = {"pair": {"key": "legacy-aaaaaaaaaaaa-l"}, "gate": "gate", "containers": {},
                       "legacy": {"api": {"id": "legacy-api", "image": "api-image"},
                                  "web": {"id": "legacy-web", "image": "web-image"}}}
            gate = {"Id": "gate", "Config": {"Labels": {boot.LABEL: "foreign" if foreign_gate else receipt["pair"]["key"]}}}
            original = {
                f"smk-{name}": {"Id": record["id"], "Image": record["image"], "State": {"Running": False}}
                for name, record in receipt["legacy"].items()
            }
            events = []

            def named(name):
                return gate if name == boot.pair.GATE_CONTAINER else original[name]

            def command(*args, **_):
                events.append((args[1], args[-1]))

            with patch.multiple(boot, JOURNAL=target, named=named, check_http=lambda: events.append(("health", "legacy")),
                                seed_identity=lambda _record, service, _pin: {"Id": f"seed-{service}"}):
                with patch.multiple(boot.pair, STATE=private, command=command,
                                    hold=lambda: events.append(("hold", "admission"))):
                    if foreign_gate:
                        with self.assertRaisesRegex(boot.pair.RolloutError, "gate-ownership"):
                            boot.recover(receipt)
                        self.assertTrue(target.exists())
                        self.assertEqual(events, [("hold", "admission")])
                    else:
                        boot.recover(receipt)
                        self.assertFalse(target.exists())
                        self.assertEqual(json.loads((private / "bootstrap-recovered.json").read_text()), receipt)
                        self.assertEqual(events, [
                            ("hold", "admission"), ("rm", "gate"), ("rm", "seed-web"), ("rm", "seed-api"),
                            ("start", "legacy-api"), ("start", "legacy-web"), ("health", "legacy"),
                        ])

    def test_bootstrap_recovers_pinned_legacy_after_failed_first_cutover(self):
        self.exercise_recovery(False)

    def test_bootstrap_does_not_delete_unowned_gate_or_open_legacy_while_unresolved(self):
        self.exercise_recovery(True)


if __name__ == "__main__":
    unittest.main()
