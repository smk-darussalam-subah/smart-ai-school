"""Runner-only replay using attested DIIS images and a loopback registry."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import time
from unittest.mock import patch

REPO = "smk-darussalam-subah/smart-ai-school"
SOURCE = "4086030663deca55787ffcaced62f100798d65d9"
TREE = "baf266ada05f0ee66b4e414577cb245d3ce3f572"
NETWORK = "diis-digest-ci"
REGISTRY = "127.0.0.1:15000"
PG = "pgvector/pgvector:pg16"
DB = "smk_staging_db"
ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("pair", ROOT / "staging-pair-rollout.py")
app = importlib.util.module_from_spec(spec)
spec.loader.exec_module(app)


def run(*args, timeout=90, hide_errors=False):
    result = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
    if result.returncode:
        detail = "" if hide_errors else result.stderr[-1000:]
        raise RuntimeError(f"{args[0]} {args[1]} exit={result.returncode} {detail}")
    return result.stdout.strip()


def docker(*args, **kwargs):
    return run("docker", *args, **kwargs)


def wait_for(operation, name):
    for _ in range(45):
        try:
            return operation()
        except (RuntimeError, subprocess.TimeoutExpired):
            time.sleep(2)
    raise RuntimeError(f"Timeout waiting for {name}")


def attest(artifact):
    for item in ("receipt.json", "image.oci.tar"):
        run("gh", "attestation", "verify", str(artifact / item), "--repo", REPO, "--deny-self-hosted-runners",
            "--signer-workflow", REPO + "/.github/workflows/staging-digest-candidate.yml",
            "--source-digest", os.environ["BUILD_WORKFLOW_HEAD"], "--source-ref",
            "refs/heads/ci/diis-staging-digest-20261220", timeout=120)
    receipt = json.loads((artifact / "receipt.json").read_text())
    with (artifact / "image.oci.tar").open("rb") as stream:
        assert hashlib.file_digest(stream, "sha256").hexdigest() == receipt["archiveSha256"]
    assert receipt["revision"] == SOURCE and receipt["tree"] == TREE and str(receipt["runId"]) == os.environ["BUILD_RUN"]
    assert receipt["workflowRevision"] == os.environ["BUILD_WORKFLOW_HEAD"]
    return receipt


def fixture_inspect(image, key, component):
    obj = json.loads(docker("image", "inspect", image))[0]
    assert obj["Config"]["Labels"]["org.diis.staging.release"] == key
    assert obj["Config"]["Labels"]["org.diis.staging.component"] == component
    return obj["Id"]


def main(inputs, output):
    assert os.environ.get("GITHUB_ACTIONS") == "true" and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
    output.mkdir()
    # No production endpoint, volume, credential or network is present in this runner.
    assert not docker("ps", "-aq")
    run("gh", "attestation", "trusted-root", "--verify-only", timeout=60)
    expected = [f"staging-{slot}-{component}" for slot in "ba" for component in ("api", "web")]
    with ThreadPoolExecutor(max_workers=4) as executor:
        verified = dict(zip(expected, executor.map(attest, (inputs / item for item in expected))))
    (output / "attested-images.json").write_text(json.dumps(verified, indent=2) + "\n")
    state = output / "gate-state"
    gate = state / "gate"
    (gate / "releases").mkdir(parents=True)
    stage_secret = secrets.token_hex(20)
    web_secret = secrets.token_hex(32)
    registry_container = "ci-digest-registry"
    seed = "seed-ci-a"
    target_ref = {}
    docker("run", "-d", "--name", registry_container, "-p", REGISTRY + ":5000", "registry:2.8.3")
    wait_for(lambda: run("curl", "-fsS", "http://" + REGISTRY + "/v2/"), "registry")
    for name, receipt in verified.items():
        package = app.STAGING_PULL_PACKAGES[receipt["component"]]
        tag = name
        repo = f"{REGISTRY}/{package}"
        run("skopeo", "--override-os", "linux", "--override-arch", "amd64", "copy",
            "--dest-tls-verify=false", "--preserve-digests",
            f"oci-archive:{inputs / name / 'image.oci.tar'}", f"docker://{repo}:{tag}", timeout=160)
        raw = subprocess.check_output(["curl", "-fsS", "-H",
            "Accept: application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json",
            f"http://{repo.split('/', 1)[0]}/v2/{package}/manifests/{receipt['platformDigest']}"], timeout=20)
        assert "sha256:" + hashlib.sha256(raw).hexdigest() == receipt["platformDigest"]
        target_ref[name] = repo + "@" + receipt["platformDigest"]

    docker("network", "create", "--internal", NETWORK)
    docker("run", "-d", "--name", "ci-digest-db", "--network", NETWORK, "--network-alias", "postgres",
           "-e", f"POSTGRES_PASSWORD={stage_secret}", "-e", "POSTGRES_DB=" + DB, PG)
    docker("run", "-d", "--name", "ci-digest-redis", "--network", NETWORK, "--network-alias", "redis",
           "redis:7-alpine", "redis-server", "--save", "", "--appendonly", "no")
    wait_for(lambda: docker("exec", "ci-digest-db", "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-d", DB), "Postgres")

    def db(sql, database=DB):
        return docker("exec", "ci-digest-db", "psql", "-XAtq", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", database, "-c", sql,
                      hide_errors=True)

    db("CREATE EXTENSION vector; CREATE EXTENSION \"uuid-ossp\"; CREATE EXTENSION pg_trgm;")
    db(f"CREATE ROLE diis_staging_migrator LOGIN PASSWORD '{stage_secret}';"
       f"CREATE ROLE diis_staging_runtime LOGIN PASSWORD '{stage_secret}';"
       "ALTER DATABASE smk_staging_db OWNER TO diis_staging_migrator;")
    db("CREATE DATABASE smk_db", "postgres")
    db("REVOKE CONNECT ON DATABASE smk_db FROM PUBLIC", "postgres")
    api_env = {"NODE_ENV": "production", "API_PORT": "3001", "REDIS_URL": "redis://redis:6379",
               "REDIS_QUEUE_NAMESPACE": "ci_digest_lab", "KEYCLOAK_URL": "http://keycloak.invalid:8080",
               "KEYCLOAK_REALM": "qa", "KEYCLOAK_CLIENT_ID": "diis-api", "KEYCLOAK_CLIENT_SECRET": "synthetic-ci-lab",
               "AI_PROVIDER": "ollama", "GUARD_STAGING_DB": "1", "WEB_URL": "http://qa.invalid"}
    migrate_url = f"postgresql://diis_staging_migrator:{stage_secret}@postgres:5432/{DB}"
    runtime_url = f"postgresql://diis_staging_runtime:{stage_secret}@postgres:5432/{DB}"
    db_api = "node:20-alpine"
    docker("pull", db_api)
    fixture = output / "seed.cjs"
    fixture.write_text("""const h=require('node:http');h.createServer((q,r)=>{if(q.url==='/health'){
      r.setHeader('content-type','application/json');return r.end('{"info":{"database":{"status":"up"}}}');}
      r.setHeader('content-type','text/html');r.end('<html data-dpl-id="seed-ci-a"></html>');
    }).listen(Number(process.env.PORT),'0.0.0.0');""")
    cfg = state / "gate.conf"
    cfg.write_bytes((ROOT / "staging-pair-gate.conf").read_bytes())
    docker("run", "-d", "--name", "ci-digest-gate", "--network", NETWORK, "--network-alias", app.GATE_CONTAINER,
           "-v", f"{cfg}:/etc/nginx/nginx.conf:ro", "-v", f"{gate}:{app.gate_mount_target()}:ro", "nginx:1.28-alpine")
    context = {"migrated": False}
    permanent = {}

    def command(*args, **kwargs):
        if args[:3] == ("git", "rev-parse", "HEAD"):
            return SOURCE
        if args[:3] == ("git", "rev-parse", "HEAD^{tree}"):
            return TREE
        if args[:2] == ("git", "rev-parse") and args[2] == SOURCE + ":packages/database/prisma/migrations":
            return run(*args)
        if args[0] == "bash" and args[2] == "post-staging":
            page(app.active_pair())
            return ""
        if args[0] != "docker":
            raise AssertionError(f"Unexpected tool {args[0]}")
        try:
            return docker(*args[1:], timeout=kwargs.get("timeout", 90))
        except RuntimeError as error:
            raise app.RolloutError("lab-docker-" + args[1]) from error

    def compose(record, operation, *args, retained=False):
        service = args[-1]
        if operation == "migrate":
            image = app.asset(record, "migrate")
            def prisma(action):
                return docker("run", "--rm", "--pull", "never", "--network", NETWORK,
                              "-e", "GUARD_STAGING_DB=1", "-e", f"DATABASE_URL={migrate_url}",
                              "--entrypoint", "sh", image, "-ceu", f"cd /app/packages/database; exec /app/node_modules/.bin/prisma migrate {action}",
                              timeout=110, hide_errors=True)
            if not context["migrated"]:
                prisma("deploy")
                db("""DO $$DECLARE s text; BEGIN FOR s IN SELECT nspname FROM pg_namespace
                WHERE nspname NOT LIKE 'pg_%' AND nspname NOT IN ('information_schema') LOOP
                EXECUTE format('GRANT USAGE ON SCHEMA %I TO diis_staging_runtime',s);
                EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO diis_staging_runtime',s);
                EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO diis_staging_runtime',s);
                END LOOP; END$$;""")
                context["migrated"] = True
            status = prisma("status")
            assert "up to date" in status
            return
        assert operation == "deploy" and "--no-build" in args and service in app.SERVICES
        is_seed = record["key"] == seed
        environment = (dict(api_env, DATABASE_URL=runtime_url) if service == "api"
                       else {"NEXTAUTH_URL":"http://qa.invalid", "NEXTAUTH_SECRET":web_secret,
                             "KEYCLOAK_ISSUER":"http://keycloak.invalid/realms/qa", "KEYCLOAK_CLIENT_ID":"diis-web",
                             "KEYCLOAK_CLIENT_SECRET":"synthetic-ci-lab", "HOSTNAME":"0.0.0.0",
                             "API_URL": app.RETAINED_API_URL if retained else f"http://{app.route(record, 'api')}:3001",
                             "NEXT_PUBLIC_VAPID_PUBLIC_KEY":"synthetic-public-lab-key"})
        project = app.retained_project(record["key"]) if retained else app.project(record)
        container = project + "-web" if retained else app.name(record, service)
        labels = {f"{app.MEMBER_LABEL}.retained": record["key"]} if retained else {}
        definition = {"container_name":container, "pull_policy":"never", "environment":environment, "labels":labels,
                      "image": app.asset(record, service), "networks":{"isolated":{"aliases":[
                          container, app.route(record, service)] if not retained else [container]}}}
        if is_seed:
            environment["PORT"] = "3001" if service == "api" else "3000"
            definition.update(entrypoint=["node", "/seed.cjs"], volumes=[f"{fixture}:/seed.cjs:ro"])
        # Dispose all synthetic credentials along with the runner. Evidence contains no Compose files.
        recipe = state / f"{project}-{service}.json"
        recipe.write_text(json.dumps(dict(services={service:definition},
              networks={"isolated":{"external":True, "name":NETWORK}})))
        try:
            docker("compose", "-p", project, "-f", str(recipe), "up", "-d", "--no-deps", "--no-build", "--pull", "never", service,
                   hide_errors=True)
        finally:
            recipe.unlink(missing_ok=True)

    def page(record, version=None):
        url = "http://127.0.0.1:3000/login"
        args = ("-H", f"x-deployment-id: {version}", "-H", "RSC: 1") if version else ()
        body = docker("exec", "ci-digest-gate", "wget", "-qO-", *args, url)
        assert ('data-dpl-id="' + record["key"] + '"') in body
        return body

    def ledger():
        result = db("""SELECT count(*) || ':' || md5(string_agg(migration_name || ':' || checksum, ',' ORDER BY migration_name))
          FROM public._prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL""")
        assert re.fullmatch(r"75:[a-f0-9]{32}", result)
        return result

    def capture(label, info):
        permanent[label] = info
        (output / "rollout.json").write_text(json.dumps(permanent, indent=2) + "\n")

    def release_receipt(slot):
        rows = {component: verified[f"staging-{slot}-{component}"] for component in app.SERVICES}
        web = rows["web"]
        data = dict(schema="diis-staging-verified-pull-v1", revision=SOURCE, tree=TREE,
              release=web["release"], buildRun=web["runId"], buildAttempt=web["runAttempt"],
              publicVapidSha256=app.hash_bytes(b"synthetic-public-lab-key"),
              images={part:dict(reference=target_ref[f"staging-{slot}-{part}"], configDigest=row["configDigest"],
                                layerBytes=row["layerBytes"]) for part, row in rows.items()})
        raw = json.dumps(data).encode()
        path = state / f"{slot}.json"
        path.write_bytes(raw)
        return path, app.hash_bytes(raw)

    def run_rollout(slot):
        bound = release_receipt(slot)
        with app.measure_staging_disk("pull-by-digest-ci-isolated-" + slot):
            app.rollout(SOURCE, "123", "1", ("isolated",), bound)
        active = app.active_pair()
        page(active)
        assert active["revision"] == SOURCE and not app.JOURNAL.exists() and active["slot"] == slot
        for component, item in active["imageReferences"].items():
            assert active["images"][component] == item["configDigest"]
        assert active["images"]["migrate"] == active["images"]["api"]
        capture("rollout-" + slot, dict(active=active, ledger=ledger()))
        return active

    try:
        with patch.multiple(app, STATE=state, GATE=gate, ACTIVE=gate / "active",
                            JOURNAL=state / "journal.json", PREVIOUS=state / "previous.json",
                            NETWORK=NETWORK, STAGING_PULL_REGISTRY=REGISTRY, PULL_FREE_FLOOR=2*1024**3,
                            command=command, compose=compose):
            original = app.release(SOURCE, seed, "a")
            for part in (*app.SERVICES, "migrate"):
                docker("tag", db_api, app.asset(original, part))
            original["images"] = dict.fromkeys((*app.SERVICES, "migrate"), docker("image", "inspect", "--format", "{{.Id}}", db_api))
            for service in app.SERVICES:
                compose(original, "deploy", "up", "--no-build", service)
            original["containers"] = app.verify_pair(original)
            app.admit(original)
            page(original)
            # Missing immutable manifest is rejected before creating a journal or changing active admission.
            bad, _ = release_receipt("b")
            value = json.loads(bad.read_text())
            value["images"]["api"]["reference"] = f"{REGISTRY}/diis-api@sha256:" + "0"*64
            raw = json.dumps(value).encode()
            bad.write_bytes(raw)
            try:
                app.rollout(SOURCE, "123", "1", ("isolated",), (bad, app.hash_bytes(raw)))
            except app.RolloutError as error:
                assert str(error) == "lab-docker-pull"
            else:
                raise AssertionError("Nonexistent digest pulled")
            assert app.active_pair() == original and not app.JOURNAL.exists()
            page(original)
            capture("invalidDigest", "previous-pair-still-healthy")
            first = run_rollout("b")
            second = run_rollout("a")
            with app.measure_staging_disk("rollback-ci-isolated"):
                app.rollback(first, second)
            assert app.active_pair() == first and app.verify_pair(first) == first["containers"]
            page(first)
            assert ledger() == permanent["rollout-a"]["ledger"] == permanent["rollout-b"]["ledger"]
            assert not app.JOURNAL.exists()
            for role in ("diis_staging_runtime", "diis_staging_migrator"):
                assert db(f"SELECT has_database_privilege('{role}','smk_db','CONNECT')") == "f"
            rejection = subprocess.run(["docker","exec","ci-digest-gate","wget","-S","-O","/dev/null",
                "--header=x-deployment-id: "+second["key"], "--header=Next-Action: fixture", "--post-data=fixture",
                "http://127.0.0.1:3000/login"], capture_output=True, text=True, timeout=10)
            assert "409" in rejection.stderr and rejection.returncode
            capture("rollback", dict(active=first, exactPreviousContainerIds=True, ledger=ledger(), stagingCannotConnectToProduction=True,
                                      staleWriteHttp=409))
            print("STAGING_DIGEST_ISOLATED_REPLAY_OK", flush=True)
    finally:
        # GitHub-hosted runner is disposable. Keep only sanitized evidence.
        for path in sorted(state.rglob("*"), key=lambda item: len(item.parts), reverse=True):
            if path.is_symlink() or path.is_file():
                path.unlink()
            else:
                path.rmdir()
        state.rmdir()
        fixture.unlink()


if __name__ == "__main__":
    main(Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve())
