#!/usr/bin/env python3
"""Validate and bind the separate PostgreSQL identities used by staging deploys."""

import os
from pathlib import Path
import re
import stat
import sys
from urllib.parse import unquote


RUNTIME_KEY = "STAGING_DATABASE_URL"
MIGRATION_KEY = "STAGING_MIGRATION_DATABASE_URL"
MIGRATION_FILE = Path(".local/state/diis-deploy/staging-migration.env")
ROLE_BY_KEY = {
    RUNTIME_KEY: "diis_staging_runtime",
    MIGRATION_KEY: "diis_staging_migrator",
}


def read_url(path, key):
    """Read a single canonical dotenv assignment without evaluating file content."""
    try:
        original = path.lstat()
        if not stat.S_ISREG(original.st_mode):
            raise ValueError(f"{key}: expected-regular-file")
        with path.open(encoding="utf-8") as stream:
            properties = os.fstat(stream.fileno())
            if not stat.S_ISREG(properties.st_mode) or not os.path.samestat(original, properties):
                raise ValueError(f"{key}: expected-regular-file")
            if key == MIGRATION_KEY and os.name == "posix":
                if properties.st_uid != os.geteuid() or properties.st_mode & 0o077:
                    raise ValueError(f"{key}: expected-private-file")
            assignment = re.compile(rf"^\s*(?:export\s+)?{key}\s*=")
            rows = [line.rstrip("\r\n") for line in stream if assignment.match(line)]
    except (OSError, UnicodeError):
        raise ValueError(f"{key}: unreadable-file") from None

    if len(rows) != 1 or not rows[0].startswith(f"{key}="):
        raise ValueError(f"{key}: expected-one-assignment")
    value = rows[0].partition("=")[2]
    role = ROLE_BY_KEY[key]
    pattern = rf"postgresql://{role}:((?:[a-zA-Z0-9._~-]|%[0-9a-fA-F]{{2}})+)@postgres:5432/smk_staging_db"
    match = re.fullmatch(pattern, value)
    if not match:
        raise ValueError(f"{key}: expected-staging-role-and-target")
    try:
        password = unquote(match[1], errors="strict")
    except UnicodeError:
        raise ValueError(f"{key}: invalid-password") from None
    if not password.strip() or not password.isprintable() or password in {"PLACEHOLDER", "<ENCODED_PASSWORD>"}:
        raise ValueError(f"{key}: invalid-password")
    return value


def main(env_file, operation):
    runtime = read_url(Path(env_file), RUNTIME_KEY)
    migration = read_url(Path.home() / MIGRATION_FILE, MIGRATION_KEY)
    if operation == "validate":
        print("STAGING_DATABASE_SCOPE_OK")
    elif operation == "migrate":
        sys.stdout.buffer.write(f"{runtime}\n{migration}\n".encode("ascii"))
    else:
        sys.stdout.buffer.write(f"{runtime}\n".encode("ascii"))


if __name__ == "__main__":
    try:
        main(*sys.argv[1:])
    except ValueError as error:
        print(f"STAGING_DATABASE_SCOPE_REJECTED {error}", file=sys.stderr)
        sys.exit(64)
