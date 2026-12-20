#!/usr/bin/env python3
"""Own versioned application admission, image pairing and rollback."""
import argparse
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import threading
import time
from urllib.parse import urlsplit

ENVIRONMENT = "staging"
STACK = "smk-staging"
MEMBER_LABEL = "org.diis.staging"
LEGACY_NAMES = {"smk-staging-api", "smk-staging-web"}
ROOT = Path(__file__).resolve().parents[2]
STATE = Path.home() / ".local/state/diis-staging-pair"
GATE = STATE / "gate"
ACTIVE = GATE / "active"
JOURNAL = STATE / "journal.json"
PREVIOUS = STATE / "previous.json"
GATE_CONTAINER = "smk-staging-pair-gate"
NETWORK = "smk-staging-net"
SHA = re.compile(r"[0-9a-f]{40}")
KEY = re.compile(r"[a-z0-9][a-z0-9-]{0,35}-[ab]")
IMAGE = re.compile(r"sha256:[0-9a-f]{64}")
SERVICES = ("api", "web")
STAGING_PULL_PACKAGES = {"api": "diis-api", "web": "diis-web"}
STAGING_PULL_REGISTRY = "ghcr.io/smk-darussalam-subah"
PULL_FREE_FLOOR = 24 * 1024**3


def use_production():
    global ENVIRONMENT, STACK, MEMBER_LABEL, LEGACY_NAMES, STATE, GATE, ACTIVE
    global JOURNAL, PREVIOUS, GATE_CONTAINER, NETWORK, KEY, RETAINED_API_URL
    ENVIRONMENT = "production"
    STACK = "smk-production"
    MEMBER_LABEL = "org.diis.production"
    LEGACY_NAMES = {"smk-api", "smk-web"}
    STATE = Path.home() / ".local/state/diis-production-pair"
    GATE = STATE / "gate"
    ACTIVE = GATE / "active"
    JOURNAL = STATE / "journal.json"
    PREVIOUS = STATE / "previous.json"
    GATE_CONTAINER = "smk-production-pair-gate"
    NETWORK = "smk-network"
    KEY = re.compile(r"[a-z0-9][a-z0-9-]{0,35}-[abl]")
    RETAINED_API_URL = f"http://{GATE_CONTAINER}:3002"


def legacy(pair):
    return ENVIRONMENT == "production" and pair["slot"] == "l"

RETAINED_WEB_LIMIT = 2
RETAINED_API_URL = f"http://{GATE_CONTAINER}:3002"


class RolloutError(Exception):
    pass


OPERATION_ERRORS = (RolloutError, OSError, ValueError, KeyError, subprocess.TimeoutExpired)


def require(value, reason):
    if not value:
        raise RolloutError(reason)


def command(*args, env=None, timeout=75):
    # Child output is captured because Compose can include resolved credentials.
    result = subprocess.run(args, env=env, cwd=ROOT / "infrastructure/docker",
                            capture_output=True, text=True, timeout=timeout)
    require(result.returncode == 0, f"command-failed-{args[0]}-{result.returncode}")
    return result.stdout.strip()


def inspect(*args):
    return json.loads(command("docker", *args))[0]


def hash_bytes(value):
    return hashlib.sha256(value).hexdigest()


def sync(directory):
    with contextlib.ExitStack() as stack:
        fd = os.open(directory, os.O_DIRECTORY)
        stack.callback(os.close, fd)
        os.fsync(fd)


def atomic_json(path, value):
    fd, name = tempfile.mkstemp(dir=path.parent, prefix=".tmp-pair-")
    try:
        with os.fdopen(fd, "w") as stream:
            json.dump(value, stream)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, path)
        sync(path.parent)
    finally:
        Path(name).unlink(missing_ok=True)


def read_json(path):
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError) as error:
        raise RolloutError("invalid-staging-state") from error


def release(revision, key, slot):
    require(SHA.fullmatch(revision) and KEY.fullmatch(key)
            and slot in ({"a", "b", "l"} if ENVIRONMENT == "production" else {"a", "b"})
            and key.endswith("-" + slot), "invalid-release-identity")
    return {"revision": revision, "key": key, "slot": slot}


def validate_record(pair, *, pinned=True):
    release(pair["revision"], pair["key"], pair["slot"])
    require(all(IMAGE.fullmatch(pair["images"].get(component, "")) for component in (SERVICES if legacy(pair) else (*SERVICES, "migrate"))),
            "invalid-pair-image-receipt")
    if pinned:
        require(all(re.fullmatch(r"[0-9a-f]{64}", pair.get("containers", {}).get(component, ""))
                    for component in SERVICES), "invalid-pair-container-receipt")

def project(pair):
    return f"{STACK}-pair-{pair['slot']}"


def name(pair, service):
    return f"{project(pair)}-{service}"


def route(pair, service):
    return f"{STACK}-pair-{pair['key']}-{service}"


def asset(pair, service):
    return f"diis-{ENVIRONMENT}-pair-{service}:{pair['key']}"


def retained_project(key):
    return f"{STACK}-retained-{key}"


def gate_mount_target():
    return f"/var/lib/diis-{ENVIRONMENT}-pair"


def gateway():
    require(STATE.is_dir() and STATE.resolve() == STATE
            and STATE.stat().st_uid == os.geteuid() and not STATE.stat().st_mode & 0o077
            and GATE.is_dir() and GATE.resolve() == GATE and GATE.stat().st_uid == os.geteuid(),
            "staging-gate-state-not-provisioned")
    obj = inspect("container", "inspect", GATE_CONTAINER)
    require(obj["State"]["Running"] and obj["Config"]["Labels"].get(f"{MEMBER_LABEL}.gate") == "1",
            "staging-gate-not-running")
    networks = obj["NetworkSettings"]["Networks"]
    require(set(networks) == {NETWORK} and LEGACY_NAMES
            <= set(networks[NETWORK]["Aliases"]), "staging-gate-network-mismatch")
    require(any(m["Type"] == "bind" and m["Source"] == str(GATE) and not m["RW"]
                and m["Destination"] == gate_mount_target() for m in obj["Mounts"]),
            "staging-gate-state-not-read-only")
    config = ROOT / "infrastructure/deploy" / f"{ENVIRONMENT}-pair-gate.conf"
    active_config = command("docker", "exec", GATE_CONTAINER, "cat", "/etc/nginx/nginx.conf")
    require(hash_bytes(active_config.encode()) == hash_bytes(config.read_text().strip().encode()),
            "staging-gate-config-drift")
    # Their DNS names belong to the gateway after explicit staging-only commissioning.
    found = command("docker", "ps", "--format", "{{.Names}}")
    require(not LEGACY_NAMES.intersection(found.splitlines()), "legacy-listeners-still-active")
    if ENVIRONMENT == "production":
        require(obj["HostConfig"]["RestartPolicy"]["Name"] == "unless-stopped"
                and not any((obj["HostConfig"]["PortBindings"] or {}).values()),
                "invalid-production-gate-containment")


def active_pair():
    path = Path(os.readlink(ACTIVE)) if ACTIVE.is_symlink() else Path()
    require(len(path.parts) == 2 and path.parts[0] == "releases" and KEY.fullmatch(path.name),
            "active-pair-missing")
    pair = read_json(STATE / f"{path.name}.json")
    require(pair["key"] == path.name, "active-pair-record-mismatch")
    validate_record(pair)
    return pair


def image_ids(pair):
    images = {}
    for service in (SERVICES if legacy(pair) else (*SERVICES, "migrate")):
        obj = inspect("image", "inspect", asset(pair, service))
        require(IMAGE.fullmatch(obj["Id"]), "invalid-image-digest")
        if service != "migrate" and not legacy(pair):
            labels = obj["Config"]["Labels"] or {}
            require(labels.get(f"{MEMBER_LABEL}.release") == pair["key"]
                    and labels.get("org.opencontainers.image.revision") == pair["revision"],
                    "built-image-source-mismatch")
        images[service] = obj["Id"]
    return images


def service_info(pair, service, require_running=True):
    obj = inspect("container", "inspect", name(pair, service))
    nets = obj["NetworkSettings"]["Networks"]
    require(obj["Image"] == pair["images"][service]
            and obj["Config"]["Labels"].get("com.docker.compose.project") == project(pair)
            and route(pair, service) in nets[NETWORK]["Aliases"]
            and not any((obj["HostConfig"]["PortBindings"] or {}).values()), "pair-container-binding-mismatch")
    if "containers" in pair:
        require(obj["Id"] == pair["containers"][service], "pair-container-id-drift")
    if require_running:
        require(obj["State"]["Running"], "pair-container-not-running")
    return obj


def wait_service(container, code):
    for _ in range(35):
        probe = subprocess.run(["docker", "exec", container, "node", "-e", code],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
        if probe.returncode == 0:
            return
        time.sleep(2)
    raise RolloutError("pair-health-timeout")


API_HEALTH = """fetch('http://127.0.0.1:3001/health',{signal:AbortSignal.timeout(2500)})
.then(async r=>process.exit(r.ok&&(await r.json()).info?.database?.status==='up'?0:1))
.catch(()=>process.exit(1))"""


def verify_web(container, release_key, api_url):
    require(command("docker", "exec", container, "printenv", "API_URL") == api_url, "web-api-url-mismatch")
    marker_check = ("!text.includes('data-dpl-id=')" if release_key is None
                    else f"text.includes('data-dpl-id=\"'+{json.dumps(release_key)}+'\"')")
    wait_service(container, f"""fetch('http://127.0.0.1:3000/login',{{signal:AbortSignal.timeout(2500)}})
.then(async r=>process.exit(r.ok&&((text)=>{marker_check})(await r.text())?0:1))
.catch(()=>process.exit(1))""")


def verify_pair(pair):
    containers = {service: service_info(pair, service)["Id"] for service in SERVICES}
    wait_service(name(pair, "api"), API_HEALTH)
    if ENVIRONMENT == "production":
        check_production_database(name(pair, "api"))
    verify_web(name(pair, "web"), None if legacy(pair) else pair["key"], f"http://{route(pair, 'api')}:3001")
    return containers


def hold():
    ACTIVE.unlink(missing_ok=True)
    sync(GATE)


def admit(pair):
    verify_pair(pair)
    folder = GATE / "releases" / pair["key"]
    folder.mkdir(mode=0o755, exist_ok=True)
    folder.chmod(0o755)
    for marker in (folder / pair["slot"], folder / ("version-" + pair["key"])):
        marker.touch(mode=0o644)
        marker.chmod(0o644)
    sync(folder)
    atomic_json(STATE / f"{pair['key']}.json", pair)
    # The gateway never sees a half-written selection. Interrupted transitions remain held.
    temporary = GATE / f".active-{os.getpid()}"
    try:
        temporary.symlink_to(f"releases/{pair['key']}")
        os.replace(temporary, ACTIVE)
        sync(GATE)
    finally:
        temporary.unlink(missing_ok=True)
    print(f"{ENVIRONMENT.upper()}_PAIR_ACTIVE release={pair['key']} slot={pair['slot']}", flush=True)


def compose(pair, operation, *args, retained=False):
    if ENVIRONMENT == "production":
        return production_compose(pair, operation, *args, retained=retained)
    env = os.environ | {
        "DIIS_STAGING_SLOT": pair["slot"], "DIIS_STAGING_RELEASE": pair["key"],
        "DIIS_STAGING_REVISION": pair["revision"],
        "PG_BACKUP_IMAGE": "registry.invalid/diis/backup-unselected:never",
    }
    urls = command("python3", str(ROOT / "infrastructure/deploy/staging-db-environment.py"),
                   ".env.staging", operation).splitlines()
    require(len(urls) == (2 if operation == "migrate" else 1), "staging-db-binding")
    env.update(STAGING_DATABASE_URL=urls[0], STAGING_MIGRATION_DATABASE_URL=urls[1] if len(urls) == 2 else "")
    project_name = retained_project(pair["key"]) if retained else project(pair)
    overlay = ("-f", "docker-compose.staging-retained-web.yml") if retained else ()
    command("docker", "compose", "-p", project_name, "-f", "docker-compose.yml",
            "-f", "docker-compose.staging.yml", "-f", "docker-compose.staging-pair.yml", *overlay,
            "--env-file", ".env.staging", *args, env=env, timeout=1000 if operation == "build" else 150)


def production_database(value):
    target = urlsplit(value)
    require(target.scheme in {"postgres", "postgresql"} and target.hostname == "postgres"
            and target.port == 5432 and target.path == "/smk_db" and target.username and target.password,
            "invalid-production-database-target")


def check_production_database(container):
    production_database(command("docker", "exec", container, "printenv", "DATABASE_URL"))


def production_compose(pair, operation, *args, retained=False):
    env = os.environ | {
        "DIIS_PRODUCTION_SLOT": pair["slot"], "DIIS_PRODUCTION_RELEASE": pair["key"],
        "DIIS_PRODUCTION_REVISION": pair["revision"],
        "DIIS_PRODUCTION_RETAINED_LEGACY_ALIAS": ("smk-production-retained-legacy-web" if legacy(pair)
                                                  else retained_project(pair["key"]) + "-web"),
        "PG_BACKUP_IMAGE": "registry.invalid/diis/backup-unselected:never",
    }
    # Lock the deployment's DATABASE_URL to the local production env file.
    values = (ROOT / "infrastructure/docker/.env").read_text().splitlines()
    db_values = [line.removeprefix("DATABASE_URL=") for line in values if line.startswith("DATABASE_URL=")]
    require(len(db_values) == 1, "production-database-url-missing-or-duplicated")
    production_database(db_values[0])
    env["DATABASE_URL"] = db_values[0]
    env["GUARD_STAGING_DB"] = "0"
    project_name = retained_project(pair["key"]) if retained else project(pair)
    overlay = ("-f", "docker-compose.production-retained-web.yml") if retained else ()
    command("docker", "compose", "-p", project_name, "-f", "docker-compose.yml",
            "-f", "docker-compose.production-pair.yml", *overlay,
            "--env-file", ".env", *args, env=env, timeout=1000 if operation == "build" else 150)


def retained_web_info(key):
    project_name = retained_project(key)
    container = project_name + "-web"
    obj = inspect("container", "inspect", container)
    labels = obj["Config"]["Labels"]
    nets = obj["NetworkSettings"]["Networks"]
    require(labels.get(f"{MEMBER_LABEL}.retained") == key
            and labels.get("com.docker.compose.project") == project_name
            and labels.get("com.docker.compose.service") == "web"
            and set(nets) == {NETWORK} and container in nets[NETWORK]["Aliases"]
            and not any((obj["HostConfig"]["PortBindings"] or {}).values()), "retained-web-binding-mismatch")
    return obj


def retain_web(pair):
    key = pair["key"]
    try:
        require(inspect("image", "inspect", asset(pair, "web"))["Id"] == pair["images"]["web"],
                "retained-web-image-drift")
        compose(pair, "deploy", "up", "-d", "--no-deps", "--no-build", "--pull", "never", "web", retained=True)
        obj = retained_web_info(key)
        require(obj["Image"] == pair["images"]["web"] and obj["State"]["Running"], "retained-web-image-drift")
        verify_web(retained_project(key) + "-web", None if legacy(pair) else key, RETAINED_API_URL)
    except OPERATION_ERRORS:
        prune_retained_web(pair)
        raise
    folder = GATE / "retained"
    folder.mkdir(mode=0o755, exist_ok=True)
    folder.chmod(0o755)
    (folder / key).touch(mode=0o644)
    if legacy(pair):
        (folder / "legacy").touch(mode=0o644)
    sync(folder)
    sync(GATE)


def prune_retained_web(active):
    # Evict the reader after withdrawing its route. Never remove pair containers or volumes here.
    try:
        folder = GATE / "retained"
        markers = [p for p in folder.iterdir() if KEY.fullmatch(p.name) and p.is_file()] if folder.exists() else []
        retired = sorted((p for p in markers if p.name != active["key"]),
                         key=lambda p: (p.stat().st_mtime_ns, p.name), reverse=True)
        keep = {p.name for p in retired[:RETAINED_WEB_LIMIT]}
        for marker in markers:
            if marker.name not in keep:
                marker.unlink()
        if folder.exists():
            if ENVIRONMENT == "production" and not any(key.endswith("-l") for key in keep):
                (folder / "legacy").unlink(missing_ok=True)
            sync(folder)
        inventory = command("docker", "ps", "--all", "--filter", f"label={MEMBER_LABEL}.retained",
                            "--format", '{{.Label "' + MEMBER_LABEL + '.retained"}}')
        for key in set(inventory.splitlines()) - keep:
            if KEY.fullmatch(key):
                obj = retained_web_info(key)
                command("docker", "rm", "--force", obj["Id"], timeout=40)
    except OPERATION_ERRORS:
        print("STAGING_PAIR_RETAINED_WEB_CLEANUP_DEFERRED", flush=True)


def stop_pair(pair, partial=False):
    # Stop Web before API so actions admitted before the fence still meet their original API.
    running = set(command("docker", "ps", "--format", "{{.Names}}").splitlines())
    for service in reversed(SERVICES):
        if partial and name(pair, service) not in running:
            continue
        obj = service_info(pair, service, require_running=False)
        if obj["State"]["Running"]:
            command("docker", "stop", "--time", "30", obj["Id"], timeout=40)


def discard_replaced_previous(candidate):
    if not PREVIOUS.exists():
        return
    retained = read_json(PREVIOUS)
    if retained["slot"] != candidate["slot"]:
        return
    validate_record(retained)
    # A failed deploy can replace just one container of the prior rollback pair.
    # Only discard it when a successful Docker inventory confirms the replacement.
    try:
        inventory = command("docker", "ps", "--all", "--no-trunc", "--format", "{{.Names}} {{.ID}}")
    except (RolloutError, OSError, subprocess.TimeoutExpired):
        print(f"STAGING_PAIR_PREVIOUS_CHECK_DEFERRED release={retained['key']}", flush=True)
        return
    expected = {f"{name(retained, service)} {retained['containers'][service]}" for service in SERVICES}
    if not expected.issubset(inventory.splitlines()):
        PREVIOUS.unlink()
        print(f"STAGING_PAIR_PREVIOUS_INVALIDATED release={retained['key']}", flush=True)


def rollback_target(pair):
    try:
        validate_record(pair)
        return [service_info(pair, service, require_running=False) for service in SERVICES]
    except OPERATION_ERRORS:
        raise RolloutError("rollback-target-unavailable") from None


def switch_pair(target, outgoing, containers):
    hold()
    stop_pair(outgoing, partial=True)
    for obj in containers:
        if not obj["State"]["Running"]:
            command("docker", "start", obj["Id"])
    admit(target)


def finish_recovery():
    JOURNAL.unlink()
    sync(STATE)


def restore(previous, candidate):
    containers = rollback_target(previous)
    validate_record(candidate, pinned="containers" in candidate)
    switch_pair(previous, candidate, containers)
    discard_replaced_previous(candidate)
    finish_recovery()
    prune_retained_web(previous)


def rollback(target, current, *, restore_active=False):
    validate_record(current)
    if not restore_active:
        containers = rollback_target(target)
        journal = {"previous": target, "candidate": current, "manual": True}
        if not JOURNAL.exists():
            try:
                retain_web(current)
            except OPERATION_ERRORS:
                # A retained reader is optional during incident recovery.
                print(f"STAGING_PAIR_ROLLBACK_RETENTION_UNAVAILABLE release={current['key']}", flush=True)
            atomic_json(JOURNAL, journal)
        try:
            switch_pair(target, current, containers)
        except OPERATION_ERRORS:
            # During recovery, retry the formerly active pair even if the
            # process stops before it can bring that pair back.
            atomic_json(JOURNAL, journal | {"restoreActive": True})
        else:
            atomic_json(PREVIOUS, current)
            finish_recovery()
            prune_retained_web(target)
            return
    try:
        switch_pair(current, target, rollback_target(current))
        # The interrupted rollback may already have written its inverse receipt.
        atomic_json(PREVIOUS, target)
    except OPERATION_ERRORS:
        raise RolloutError("rollback-active-pair-recovery-required") from None
    finish_recovery()
    prune_retained_web(current)
    if not restore_active:
        raise RolloutError("rollback-failed-active-pair-restored") from None


def assert_same_migrations(previous, revision):
    old = command("git", "rev-parse", previous["revision"] + ":packages/database/prisma/migrations")
    new = command("git", "rev-parse", revision + ":packages/database/prisma/migrations")
    require(old == new, "migration-change-needs-a-compatible-rollback")


def verified_pull_receipt(path, expected_hash, revision, slot, previous):
    require(ENVIRONMENT == "staging" and re.fullmatch(r"[0-9a-f]{64}", expected_hash),
            "invalid-staging-image-receipt-hash")
    with path.open("rb") as stream:
        raw = stream.read(65537)
    require(len(raw) <= 65536 and hash_bytes(raw) == expected_hash, "staging-image-receipt-drift")
    receipt = json.loads(raw)
    require(receipt["schema"] == "diis-staging-verified-pull-v1" and receipt["revision"] == revision
            and receipt["tree"] == command("git", "rev-parse", "HEAD^{tree}"),
            "staging-image-source-mismatch")
    run, attempt = str(receipt["buildRun"]), str(receipt["buildAttempt"])
    require(re.fullmatch(r"[1-9][0-9]{0,14}", run) and re.fullmatch(r"[1-9][0-9]{0,3}", attempt),
            "invalid-staging-image-build-identity")
    candidate = release(revision, f"{revision[:12]}-{run}-{attempt}-{slot}", slot)
    require(receipt["release"] == candidate["key"], "staging-image-release-mismatch")
    key = command("docker", "exec", name(previous, "web"), "printenv", "NEXT_PUBLIC_VAPID_PUBLIC_KEY")
    require(hash_bytes(key.encode()) == receipt["publicVapidSha256"], "staging-image-public-config-mismatch")
    require(set(receipt["images"]) == set(STAGING_PULL_PACKAGES), "staging-image-component-mismatch")
    for component, package in STAGING_PULL_PACKAGES.items():
        image = receipt["images"][component]
        prefix = f"{STAGING_PULL_REGISTRY}/{package}@"
        reference = image["reference"]
        require(reference.startswith(prefix) and IMAGE.fullmatch(reference[len(prefix):])
                and IMAGE.fullmatch(image["configDigest"]) and type(image["layerBytes"]) is int
                and image["layerBytes"] > 0, "invalid-staging-image-reference")
    candidate["sourceReceiptSha256"] = expected_hash
    candidate["imageReferences"] = receipt["images"]
    return candidate


def pull_candidate(candidate):
    def require_space(reserve=0):
        usage = os.statvfs("/")
        require(usage.f_bavail * usage.f_frsize >= PULL_FREE_FLOOR + reserve, "staging-pull-insufficient-disk")

    receipt = candidate["imageReferences"]
    require_space(sum(image["layerBytes"] for image in receipt.values()) * 4)
    for component, item in receipt.items():
        reference = item["reference"]
        command("docker", "pull", "--platform", "linux/amd64", reference, timeout=350)
        obj = inspect("image", "inspect", reference)
        labels = obj["Config"]["Labels"] or {}
        require(reference in obj["RepoDigests"] and obj["Id"] == item["configDigest"]
                and obj["Os"] == "linux" and obj["Architecture"] == "amd64"
                and labels.get("org.opencontainers.image.revision") == candidate["revision"]
                and labels.get("org.diis.staging.release") == candidate["key"]
                and labels.get("org.diis.staging.component") == component,
                "pulled-staging-image-mismatch")
        require_space()
    for component in (*SERVICES, "migrate"):
        # Both current Compose API profiles use the same Dockerfile and final target.
        reference = receipt["api" if component == "migrate" else component]["reference"]
        command("docker", "image", "tag", reference, asset(candidate, component))


@contextlib.contextmanager
def measure_staging_disk(mode):
    docker_root = command("docker", "info", "--format", "{{.DockerRootDir}}")
    require(os.stat(docker_root).st_dev == os.stat("/").st_dev, "docker-filesystem-measurement-mismatch")

    def measurement():
        usage = os.statvfs(docker_root)
        return {"atUnix": time.time(), "availableBytes": usage.f_bavail * usage.f_frsize}

    baseline = measurement()
    samples = [baseline]
    stop = threading.Event()

    def sample():
        while not stop.wait(1):
            samples.append(measurement())

    monitor = threading.Thread(target=sample, daemon=True)
    monitor.start()
    try:
        yield
    finally:
        stop.set()
        monitor.join()
        last = measurement()
        samples.append(last)
        peak = min(samples, key=lambda value: value["availableBytes"])
        print("STAGING_DISK_PEAK " + json.dumps({
            "mode": mode, "sampleIntervalSeconds": 1, "sampleCount": len(samples),
            "baseline": baseline, "minimumFree": peak, "end": last,
            "peakUsedIncreaseBytes": baseline["availableBytes"] - peak["availableBytes"],
        }), flush=True)


def rollout(revision, run, attempt, postcheck, image_receipt=None):
    require(re.fullmatch(r"[1-9][0-9]{0,14}", run) and re.fullmatch(r"[1-9][0-9]{0,3}", attempt),
            "invalid-run-identity")
    require(command("git", "rev-parse", "HEAD") == revision, "checkout-sha-mismatch")
    previous = active_pair()
    verify_pair(previous)
    assert_same_migrations(previous, revision)
    slot = "b" if previous["slot"] == "a" else "a"
    candidate = (verified_pull_receipt(*image_receipt, revision, slot, previous) if image_receipt
                 else release(revision, f"{revision[:12]}-{run}-{attempt}-{slot}", slot))
    require(not (STATE / f"{candidate['key']}.json").exists()
            and not (GATE / "releases" / candidate["key"]).exists(), "staging-release-already-used")
    running = set(command("docker", "ps", "--format", "{{.Names}}").splitlines())
    require(not any(name(candidate, service) in running for service in SERVICES), "inactive-pair-is-running")
    if image_receipt:
        pull_candidate(candidate)
    else:
        compose(candidate, "build", "build", "--no-cache", "api", "web", "api-migrate")
    candidate["images"] = image_ids(candidate)
    retain_web(previous)
    atomic_json(JOURNAL, {"previous": previous, "candidate": candidate})
    try:
        hold()
        stop_pair(previous)
        # Refuse to apply a pending migration in an image whose rollback is expected to be app-only.
        compose(candidate, "migrate", "--profile", "migrate", "run", "--rm", "--no-deps",
                "--entrypoint", "sh", "api-migrate", "-ceu",
                "cd /app/packages/database; exec /app/node_modules/.bin/prisma migrate status")
        require(image_ids(candidate) == candidate["images"], "candidate-image-drift")
        compose(candidate, "deploy", "up", "-d", "--no-deps", "--no-build", "--pull", "never", "api")
        service_info(candidate, "api")
        wait_service(name(candidate, "api"), API_HEALTH)
        require(image_ids(candidate) == candidate["images"], "candidate-image-drift")
        compose(candidate, "deploy", "up", "-d", "--no-deps", "--no-build", "--pull", "never", "web")
        candidate["containers"] = verify_pair(candidate)
        atomic_json(JOURNAL, {"previous": previous, "candidate": candidate})
        admit(candidate)
        ingress_operation = "rollout-production" if ENVIRONMENT == "production" else "post-staging"
        command("bash", str(ROOT / "infrastructure/deploy/diis-shared-ingress.sh"),
                ingress_operation, *postcheck, timeout=160 if ENVIRONMENT == "production" else 110)
    except BaseException:
        restore(previous, candidate)
        raise
    atomic_json(PREVIOUS, previous)
    finish_recovery()
    prune_retained_web(candidate)


@contextlib.contextmanager
def production_host_lock():
    path = Path.home() / ".local/state/diis-deploy/deploy.lock"
    expected = path.stat()
    try:
        inherited = os.fstat(9)
    except OSError:
        inherited = None
    if inherited and (inherited.st_dev, inherited.st_ino) == (expected.st_dev, expected.st_ino):
        # The official SSH workflow holds the same descriptor while running us.
        fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
    else:
        with path.open("r") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            yield


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--production", action="store_true")
    parsers = parser.add_subparsers(dest="mode", required=True)
    parsers.add_parser("preflight")
    deploy = parsers.add_parser("rollout")
    for value in ("revision", "run", "attempt"):
        deploy.add_argument(value)
    deploy.add_argument("ingress_arguments", nargs="+")
    deploy.add_argument("--image-receipt", type=Path)
    deploy.add_argument("--image-receipt-sha256")
    parsers.add_parser("recover")
    parsers.add_parser("rollback")
    parsers.add_parser("active-api")
    initialize = parsers.add_parser("register")
    for value in ("revision", "key", "slot"):
        initialize.add_argument(value)
    args = parser.parse_args()
    if args.mode == "rollout":
        require(bool(args.image_receipt) == bool(args.image_receipt_sha256),
                "incomplete-staging-image-receipt")
        require(not (args.production and args.image_receipt), "staging-receipt-forbidden-in-production")
    if args.production:
        use_production()
    require(args.mode != "rollout" or len(args.ingress_arguments) == (2 if args.production else 4),
            "invalid-ingress-argument-count")
    host_lock = production_host_lock() if args.production and args.mode != "active-api" else contextlib.nullcontext()
    with host_lock:
        run_locked(args)


def run_locked(args):
    gateway()
    with (STATE / "pair.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if args.mode == "recover":
            if not JOURNAL.exists():
                print("STAGING_PAIR_RECOVERY_NOT_REQUIRED", flush=True)
                return
            journal = read_json(JOURNAL)
            if journal.get("manual") is True:
                rollback(journal["previous"], journal["candidate"], restore_active=journal.get("restoreActive") is True)
            else:
                restore(journal["previous"], journal["candidate"])
            return
        require(not JOURNAL.exists() and not (STATE / "bootstrap.json").exists(),
                "interrupted-rollout-requires-recovery")
        if args.mode == "register":
            require(not ACTIVE.is_symlink() and not ACTIVE.exists() and not PREVIOUS.exists(), "staging-gate-already-initialized")
            pair = release(args.revision, args.key, args.slot)
            pair["images"] = image_ids(pair)
            pair["containers"] = verify_pair(pair)
            admit(pair)
        elif args.mode == "preflight":
            verify_pair(active_pair())
        elif args.mode == "active-api":
            current = active_pair()
            print(service_info(current, "api")["Id"])
        elif args.mode == "rollout":
            receipt = (args.image_receipt, args.image_receipt_sha256) if args.image_receipt else None
            disk = (measure_staging_disk("pull-by-digest" if receipt else "host-cold-build")
                    if ENVIRONMENT == "staging" else contextlib.nullcontext())
            with disk:
                rollout(args.revision, args.run, args.attempt, args.ingress_arguments, receipt)
        else:
            current = active_pair()
            require(PREVIOUS.is_file(), "rollback-target-unavailable")
            previous = read_json(PREVIOUS)
            assert_same_migrations(previous, current["revision"])
            rollback(previous, current)


if __name__ == "__main__":
    try:
        main()
    except OPERATION_ERRORS as error:
        reason = str(error) if isinstance(error, RolloutError) else type(error).__name__
        raise SystemExit(f"STAGING_PAIR_BLOCKED reason={reason}") from None
