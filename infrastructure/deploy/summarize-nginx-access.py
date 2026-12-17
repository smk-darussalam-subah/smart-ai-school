"""Summarize legacy combined and DIIS JSON access logs from stdin."""

import json
import math
import re
import sys
from collections import Counter, defaultdict

TARGETS = {
    "production-web", "production-api", "staging-web", "staging-api", "shared-auth", "other",
}
ROUTES = {
    "next-static", "landing-static", "auth", "stream", "api", "dashboard",
    "home", "service-worker", "health", "other",
}
EXACT_ROUTES = {"/": "home", "/sw.js": "service-worker", "/health": "health"}
LEGACY_REQUEST = re.compile(
    r'"(?:GET|POST|HEAD|PATCH|PUT|DELETE|OPTIONS) (/[^ ]*) HTTP/[^"]+" ([1-5]\d{2}) '
)


def legacy_route(path):
    if path in EXACT_ROUTES:
        return EXACT_ROUTES[path]
    if path.startswith("/_next/static/"):
        return "next-static"
    if path.startswith("/landing/"):
        return "landing-static"
    if any(path == route or path.startswith(route + "/")
           for route in ("/api/auth", "/login", "/auth", "/consent", "/realms")):
        return "auth"
    if path.startswith("/api/"):
        return "stream" if path.endswith("/stream") else "api"
    if path == "/dashboard" or path.startswith("/dashboard/"):
        return "dashboard"
    return "other"


def read_record(line):
    if line.lstrip().startswith("{"):
        try:
            entry = json.loads(line)
        except ValueError:
            return None
        if not isinstance(entry, dict):
            return None
        target, route, status, duration = (entry.get(key) for key in ("target", "route", "status", "rt"))
        if (not isinstance(target, str) or target not in TARGETS
                or not isinstance(route, str) or route not in ROUTES
                or type(status) is not int or not 100 <= status <= 599):
            return None
        try:
            milliseconds = float(duration) * 1000 if type(duration) in (int, float) else None
        except OverflowError:
            milliseconds = None
        if milliseconds is not None and (not math.isfinite(milliseconds) or milliseconds < 0):
            milliseconds = None
        return "json", target, route, status, milliseconds

    match = LEGACY_REQUEST.search(line)
    if match is None:
        return None
    path, _, _query = match[1].partition("?")
    return "legacy", "legacy-mixed", legacy_route(path), int(match[2]), None


def summarize(lines):
    formats = {"legacy": 0, "json": 0}
    ignored = 0
    groups = defaultdict(Counter)
    targets = defaultdict(dict)
    for line in lines:
        record = read_record(line)
        if record is None:
            ignored += 1
            continue
        kind, target, route, status, milliseconds = record
        formats[kind] += 1
        groups[route][status] += 1
        row = targets[target].setdefault(route, {
            "statuses": Counter(), "timed": 0, "meanMs": 0.0, "maxMs": 0.0,
        })
        row["statuses"][status] += 1
        if milliseconds is not None:
            row["timed"] += 1
            # The running mean avoids an overflowing sum of finite durations.
            row["meanMs"] += (milliseconds - row["meanMs"]) / row["timed"]
            row["maxMs"] = max(row["maxMs"], milliseconds)

    for routes in targets.values():
        for row in routes.values():
            timed = row["timed"]
            row["meanMs"] = round(row["meanMs"], 3) if timed else None
            row["maxMs"] = round(row["maxMs"], 3) if timed else None
    return {"parsed": sum(formats.values()), "formats": formats, "ignored": ignored,
            "groups": groups, "targets": targets}


if __name__ == "__main__":
    print(json.dumps(summarize(sys.stdin), indent=2, sort_keys=True, allow_nan=False))
