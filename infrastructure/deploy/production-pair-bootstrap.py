
#!/usr/bin/env python3
"""Commission the first production pair from the running, pinned legacy images."""
import importlib.util
from pathlib import Path
import sys

path = Path(__file__).with_name("staging-pair-rollout.py")
spec = importlib.util.spec_from_file_location("pair_rollout", path)
pair = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pair)
pair.use_production()

JOURNAL = pair.STATE / "bootstrap.json"
SERVICES = pair.SERVICES
LABEL = pair.MEMBER_LABEL + ".bootstrap"


def check_http():
    for attempt in range(14):
        try:
            for host, route in (("api.smkdarussalamsubah.sch.id", "/health"),
                                ("smkdarussalamsubah.sch.id", "/login")):
                content = pair.command("curl", "-fkSs", "--max-time", "6",
                                       "--resolve", f"{host}:443:127.0.0.1", f"https://{host}{route}", timeout=8)
                pair.require(bool(content), "production-ingress-body-empty")
            return
        except pair.OPERATION_ERRORS:
            if attempt == 13:
                raise
            pair.time.sleep(2)


def named(name):
    found = pair.command("docker", "ps", "-aq", "--no-trunc", "--filter", f"name=^/{name}$").splitlines()
    pair.require(len(found) <= 1 and all(pair.re.fullmatch(r"[0-9a-f]{64}", x) for x in found),
                 "ambiguous-bootstrap-container")
    return pair.inspect("container", "inspect", found[0]) if found else None


def seed_identity(record, service, pin=None):
    obj = named(pair.name(record, service))
    if obj:
        labels = obj["Config"]["Labels"]
        pair.require((pin is None or obj["Id"] == pin) and obj["Image"] == record["images"][service]
                     and labels.get("com.docker.compose.project") == pair.project(record)
                     and labels.get("com.docker.compose.service") == service, "bootstrap-seed-ownership-mismatch")
    return obj


def legacy_receipt():
    legacy = {}
    for service in SERVICES:
        obj = named("smk-" + service)
        pair.require(obj and obj["State"]["Running"] and pair.NETWORK in obj["NetworkSettings"]["Networks"]
                     and obj["Config"]["Labels"].get("com.docker.compose.service") == service
                     and not any((obj["HostConfig"]["PortBindings"] or {}).values()), "invalid-production-legacy")
        legacy[service] = {"id": obj["Id"], "image": obj["Image"]}
    pair.check_production_database(legacy["api"]["id"])
    pair.wait_service(legacy["api"]["id"], pair.API_HEALTH)
    check_http()
    return legacy


def recover(receipt):
    # Restore only objects owned by this transaction. Failed cleanup retains
    # the journal and never starts conflicting legacy listeners.
    pair.hold()
    gate = named(pair.GATE_CONTAINER)
    if gate:
        pair.require((not receipt["gate"] or receipt["gate"] == gate["Id"])
                     and gate["Config"]["Labels"].get(LABEL) == receipt["pair"]["key"],
                     "bootstrap-gate-ownership-mismatch")
        pair.command("docker", "rm", "-f", gate["Id"], timeout=45)
    for service in reversed(SERVICES):
        obj = seed_identity(receipt["pair"], service, receipt["containers"].get(service))
        if obj:
            pair.command("docker", "rm", "-f", obj["Id"], timeout=45)
    for service in SERVICES:
        original = receipt["legacy"][service]
        obj = named("smk-" + service)
        pair.require(obj and obj["Id"] == original["id"] and obj["Image"] == original["image"],
                     "bootstrap-original-container-drift")
        if not obj["State"]["Running"]:
            pair.command("docker", "start", obj["Id"], timeout=45)
    check_http()
    (pair.STATE / "bootstrapped.json").unlink(missing_ok=True)
    pair.atomic_json(pair.STATE / "bootstrap-recovered.json", receipt)
    JOURNAL.unlink()
    pair.sync(pair.STATE)


def bootstrap(prior):
    pair.require(pair.SHA.fullmatch(prior) and pair.command("git", "symbolic-ref", "--short", "HEAD") == "main"
                 and pair.command("git", "rev-parse", "HEAD^") == prior, "bootstrap-source-mismatch")
    pair.require(not named(pair.GATE_CONTAINER), "bootstrap-gate-already-present")
    original = legacy_receipt()
    if pair.STATE.exists():
        pair.require(not JOURNAL.exists() and not (pair.STATE / "bootstrapped.json").exists()
                     and pair.STATE.resolve() == pair.STATE and pair.STATE.stat().st_uid == pair.os.geteuid()
                     and not pair.STATE.stat().st_mode & 0o077, "bootstrap-state-not-recoverable")
        recovered = pair.read_json(pair.STATE / "bootstrap-recovered.json")
        pair.require(recovered["legacy"] == original and recovered["pair"]["revision"] == prior,
                     "bootstrap-recovery-evidence-mismatch")
    ingress = named("smk-nginx")
    pair.require(ingress and ingress["State"]["Running"]
                 and pair.NETWORK in ingress["NetworkSettings"]["Networks"], "bootstrap-ingress-mismatch")
    record = pair.release(prior, f"legacy-{prior[:12]}-l", "l")
    for service in SERVICES:
        pair.require(not named(pair.name(record, service)), "bootstrap-slot-already-present")
        pair.command("docker", "image", "tag", original[service]["image"], pair.asset(record, service))
    record["images"] = pair.image_ids(record)
    pair.require(all(record["images"][service] == original[service]["image"] for service in SERVICES),
                 "bootstrap-legacy-image-drift")
    pair.STATE.mkdir(mode=0o700, exist_ok=True)
    pair.GATE.mkdir(mode=0o755, exist_ok=True)
    (pair.GATE / "releases").mkdir(mode=0o755, exist_ok=True)
    for folder in (pair.GATE, pair.GATE / "releases"):
        folder.chmod(0o755)
    config = pair.STATE / "nginx.conf"
    config.write_bytes(path.with_name("production-pair-gate.conf").read_bytes())
    config.chmod(0o644)
    receipt = {"pair": record, "legacy": original, "containers": {}, "gate": None}
    pair.atomic_json(JOURNAL, receipt)
    mount = f"type=bind,src={config},dst=/etc/nginx/nginx.conf,readonly"
    try:
        pair.command("docker", "run", "--rm", "--pull", "never", "--network", "none",
                     "--mount", mount, ingress["Image"], "nginx", "-t")
        for service in SERVICES:
            pair.compose(record, "deploy", "up", "--no-start", "--no-deps", "--no-build", "--pull", "never", service)
            obj = seed_identity(record, service)
            pair.require(obj and not obj["State"]["Running"], "legacy-seed-not-stopped")
            receipt["containers"][service] = obj["Id"]
            pair.atomic_json(JOURNAL, receipt)
        for service in reversed(SERVICES):
            pair.command("docker", "stop", "--time", "30", original[service]["id"], timeout=50)
        receipt["gate"] = pair.command("docker", "create", "--pull", "never", "--name", pair.GATE_CONTAINER,
                                       "--restart", "unless-stopped", "--label", f"{pair.MEMBER_LABEL}.gate=1",
                                       "--label", f"{LABEL}={record['key']}", "--network", pair.NETWORK,
                                       "--network-alias", "smk-web", "--network-alias", "smk-api", "--memory", "192m",
                                       "--mount", mount, "--mount",
                                       f"type=bind,src={pair.GATE},dst={pair.gate_mount_target()},readonly",
                                       ingress["Image"])
        pair.atomic_json(JOURNAL, receipt)
        pair.command("docker", "start", receipt["gate"], timeout=45)
        pair.gateway()
        for service in SERVICES:
            pair.command("docker", "start", receipt["containers"][service], timeout=45)
            if service == "api":
                pair.wait_service(receipt["containers"][service], pair.API_HEALTH)
        pair.admit(record | {"containers": receipt["containers"]})
        check_http()
        pair.atomic_json(pair.STATE / "bootstrapped.json", receipt)
        JOURNAL.unlink()
        (pair.STATE / "bootstrap-recovered.json").unlink(missing_ok=True)
        pair.sync(pair.STATE)
    except BaseException:
        recover(receipt)
        raise


def main():
    pair.os.umask(0o077)
    with pair.production_host_lock():
        if sys.argv[1:] == ["recover"]:
            recover(pair.read_json(JOURNAL))
        else:
            pair.require(len(sys.argv) == 2, "bootstrap-invalid-arguments")
            bootstrap(sys.argv[1])


if __name__ == "__main__":
    try:
        main()
    except pair.OPERATION_ERRORS as error:
        reason = str(error) if isinstance(error, pair.RolloutError) else type(error).__name__
        raise SystemExit(f"PRODUCTION_PAIR_BOOTSTRAP_BLOCKED reason={reason}") from None
