#!/usr/bin/env bash
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)
HELPER="$ROOT/infrastructure/deploy/compose-application.sh"
COMPOSE="$ROOT/infrastructure/docker/docker-compose.yml"
STAGING_COMPOSE="$ROOT/infrastructure/docker/docker-compose.staging.yml"
PLACEHOLDER='registry.invalid/diis/pg-backup@sha256:0000000000000000000000000000000000000000000000000000000000000000'
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
FIXTURE="$TMP/checkout"
mkdir -p "$FIXTURE/infrastructure/deploy" "$FIXTURE/infrastructure/docker"
cp "$HELPER" "$ROOT/infrastructure/deploy/staging-db-environment.py" "$FIXTURE/infrastructure/deploy/"
HELPER="$FIXTURE/infrastructure/deploy/compose-application.sh"
export HOME="$TMP/home"
if command -v cygpath >/dev/null 2>&1; then
  export USERPROFILE
  USERPROFILE=$(cygpath -w "$HOME")
fi
RUNTIME_LINE="$FIXTURE/infrastructure/docker/.env.staging"
MIGRATION_LINE="$HOME/.local/state/diis-deploy/staging-migration.env"
mkdir -p "$(dirname "$MIGRATION_LINE")"
umask 077
export TEST_STAGE_RUNTIME='postgresql://diis_staging_runtime:runtime%40fixture@postgres:5432/smk_staging_db'
export TEST_STAGE_MIGRATOR='postgresql://diis_staging_migrator:migration-fixture@postgres:5432/smk_staging_db'
write_valid_pair() {
  printf 'STAGING_DATABASE_URL=%s\n' "$TEST_STAGE_RUNTIME" >"$RUNTIME_LINE"
  printf 'STAGING_MIGRATION_DATABASE_URL=%s\n' "$TEST_STAGE_MIGRATOR" >"$MIGRATION_LINE"
}
write_valid_pair

mkdir -p "$TMP/bin"
cat >"$TMP/bin/docker" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
printf 'PG_BACKUP_IMAGE=%s\n' "${PG_BACKUP_IMAGE-<unset>}" >>"$DIIS_FAKE_DOCKER_LOG"
printf 'ARGS=%s\n' "$*" >>"$DIIS_FAKE_DOCKER_LOG"
if [[ " $* " == *' -p smk-staging '* ]]; then
  [ "${STAGING_DATABASE_URL-}" = "$TEST_STAGE_RUNTIME" ]
  if [[ " $* " == *' api-migrate '* ]] && [[ " $* " == *' run '* ]]; then
    [ "${STAGING_MIGRATION_DATABASE_URL-}" = "$TEST_STAGE_MIGRATOR" ]
    echo 'MIGRATION_ROLE_SELECTED' >>"$DIIS_FAKE_DOCKER_LOG"
  else
    [ -z "${STAGING_MIGRATION_DATABASE_URL-}" ]
    echo 'MIGRATION_URL_ABSENT' >>"$DIIS_FAKE_DOCKER_LOG"
  fi
fi
SH
chmod +x "$TMP/bin/docker"

export DIIS_FAKE_DOCKER_LOG="$TMP/docker.log"

run_approved() {
  local operation=$1
  local branch=$2
  local env_file=$3
  PATH="$TMP/bin:$PATH" bash "$HELPER" "$operation" "$branch" "$env_file" \
    >>"$TMP/app.out"
}

# Poison both ambient inputs, including a dotenv fallback, to verify binding to the validated pair.
export STAGING_DATABASE_URL='postgresql://wrong:bad@postgres:5432/smk_db'
export STAGING_MIGRATION_DATABASE_URL='postgresql://wrong:bad@postgres:5432/smk_db'
printf 'STAGING_MIGRATION_DATABASE_URL=ambient-file-fallback\n' >>"$RUNTIME_LINE"
PATH="$TMP/bin:$PATH" bash "$HELPER" validate-staging-db staging .env.staging >"$TMP/validated.out"
grep -Fx 'STAGING_DATABASE_SCOPE_OK' "$TMP/validated.out" >/dev/null
[ ! -e "$DIIS_FAKE_DOCKER_LOG" ]
run_approved init-staging staging .env.staging
run_approved build-app staging .env.staging
run_approved build-app main .env
run_approved migrate staging .env.staging
run_approved migrate main .env
run_approved deploy-app staging .env.staging
run_approved deploy-app main .env

[ "$(grep -Fc "PG_BACKUP_IMAGE=$PLACEHOLDER" "$TMP/docker.log")" -eq 7 ]
grep -Fx 'ARGS=compose -p smk-staging -f docker-compose.yml -f docker-compose.staging.yml --env-file .env.staging run --rm db-init-staging' "$TMP/docker.log" >/dev/null
grep -Fx 'ARGS=compose -p smk-staging -f docker-compose.yml -f docker-compose.staging.yml --env-file .env.staging build --no-cache --build-arg API_URL=http://smk-staging-api:3001 api web api-migrate' "$TMP/docker.log" >/dev/null
grep -Fx 'ARGS=compose -f docker-compose.yml --env-file .env build --no-cache api web api-migrate' "$TMP/docker.log" >/dev/null
grep -Fx 'ARGS=compose -p smk-staging -f docker-compose.yml -f docker-compose.staging.yml --env-file .env.staging --profile migrate run --rm --no-deps api-migrate' "$TMP/docker.log" >/dev/null
grep -Fx 'ARGS=compose -f docker-compose.yml --env-file .env --profile migrate run --rm --no-deps api-migrate' "$TMP/docker.log" >/dev/null
grep -Fx 'ARGS=compose -p smk-staging -f docker-compose.yml -f docker-compose.staging.yml --env-file .env.staging up -d --no-deps api web' "$TMP/docker.log" >/dev/null
grep -Fx 'ARGS=compose -f docker-compose.yml --env-file .env up -d --no-deps api web' "$TMP/docker.log" >/dev/null
[ "$(grep -Fc 'COMPOSE_APPLICATION_SCOPE status=backup-unselected' "$TMP/app.out")" -eq 7 ]
[ "$(grep -Fxc MIGRATION_ROLE_SELECTED "$TMP/docker.log")" -eq 1 ]
[ "$(grep -Fxc MIGRATION_URL_ABSENT "$TMP/docker.log")" -eq 3 ]
unset STAGING_DATABASE_URL STAGING_MIGRATION_DATABASE_URL
echo 'APPROVED_OPERATIONS_EXACT_OK'

before_lines=$(wc -l <"$TMP/docker.log")
reject_without_docker() {
  local expected_reason=$1
  shift
  set +e
  PATH="$TMP/bin:$PATH" bash "$HELPER" "$@" \
    >"$TMP/rejected.out" 2>"$TMP/rejected.err"
  local status=$?
  set -e
  [ "$status" -eq 64 ]
  grep -Fx "COMPOSE_APPLICATION_SCOPE_REJECTED reason=$expected_reason" \
    "$TMP/rejected.err" >/dev/null
  [ "$(wc -l <"$TMP/docker.log")" -eq "$before_lines" ]
}

reject_without_docker invalid-arity --project-name run stop api
reject_without_docker unsupported-branch build --push api
reject_without_docker invalid-arity up api
reject_without_docker invalid-arity deploy-app staging .env.staging extra
reject_without_docker unsupported-operation stop staging .env.staging
reject_without_docker unsupported-operation pg-backup staging .env.staging
reject_without_docker environment-file-mismatch build-app staging .env
reject_without_docker environment-file-mismatch deploy-app main .env.staging
reject_without_docker operation-branch-mismatch init-staging main .env
reject_without_docker operation-branch-mismatch validate-staging-db main .env
echo 'COMMAND_SMUGGLING_MATRIX_REJECTED_OK'

invalid_pair() {
  local operation=$1
  local key=$2
  local before
  before=$(wc -l <"$TMP/docker.log")
  set +e
  PATH="$TMP/bin:$PATH" bash "$HELPER" "$operation" staging .env.staging \
    >"$TMP/db-rejected.out" 2>"$TMP/db-rejected.err"
  local status=$?
  set -e
  [ "$status" -eq 64 ]
  grep -F "STAGING_DATABASE_SCOPE_REJECTED $key:" "$TMP/db-rejected.err" >/dev/null
  [ "$(wc -l <"$TMP/docker.log")" -eq "$before" ]
  ! grep -E 'runtime%40fixture|migration-fixture|postgresql://' "$TMP/db-rejected.out" "$TMP/db-rejected.err"
  write_valid_pair
}
write_valid_pair
: >"$RUNTIME_LINE"
invalid_pair validate-staging-db STAGING_DATABASE_URL
printf 'STAGING_DATABASE_URL=\n' >"$RUNTIME_LINE"
invalid_pair build-app STAGING_DATABASE_URL
printf 'STAGING_DATABASE_URL=%s\n' "$TEST_STAGE_MIGRATOR" >"$RUNTIME_LINE"
invalid_pair deploy-app STAGING_DATABASE_URL
printf 'STAGING_DATABASE_URL=postgresql://smk_admin:bad@postgres:5432/smk_staging_db\n' >"$RUNTIME_LINE"
invalid_pair init-staging STAGING_DATABASE_URL
printf 'STAGING_DATABASE_URL=%s\n' "${TEST_STAGE_RUNTIME/smk_staging_db/smk_db}" >"$RUNTIME_LINE"
invalid_pair deploy-app STAGING_DATABASE_URL
printf 'STAGING_DATABASE_URL=%s\n' "${TEST_STAGE_RUNTIME/@postgres:/@unexpected:}" >"$RUNTIME_LINE"
invalid_pair validate-staging-db STAGING_DATABASE_URL
printf 'STAGING_DATABASE_URL=%s\n' "${TEST_STAGE_RUNTIME/:5432\//:5433/}" >"$RUNTIME_LINE"
invalid_pair validate-staging-db STAGING_DATABASE_URL
printf 'STAGING_DATABASE_URL=%s\n' "$TEST_STAGE_RUNTIME?host=other" >"$RUNTIME_LINE"
invalid_pair validate-staging-db STAGING_DATABASE_URL
printf 'STAGING_DATABASE_URL=postgresql://diis_staging_runtime:%%00@postgres:5432/smk_staging_db\n' >"$RUNTIME_LINE"
invalid_pair validate-staging-db STAGING_DATABASE_URL
printf ' export STAGING_DATABASE_URL = %s\n' "$TEST_STAGE_RUNTIME" >>"$RUNTIME_LINE"
invalid_pair validate-staging-db STAGING_DATABASE_URL
printf 'STAGING_DATABASE_URL=%s\n' "${TEST_STAGE_RUNTIME/runtime%40fixture/%ff}" >"$RUNTIME_LINE"
invalid_pair validate-staging-db STAGING_DATABASE_URL
printf 'STAGING_MIGRATION_DATABASE_URL=\n' >"$MIGRATION_LINE"
invalid_pair migrate STAGING_MIGRATION_DATABASE_URL
rm -- "$MIGRATION_LINE"
invalid_pair validate-staging-db STAGING_MIGRATION_DATABASE_URL
printf 'STAGING_MIGRATION_DATABASE_URL=%s\n' "$TEST_STAGE_RUNTIME" >"$MIGRATION_LINE"
invalid_pair migrate STAGING_MIGRATION_DATABASE_URL
printf 'STAGING_MIGRATION_DATABASE_URL=%s\n' "${TEST_STAGE_MIGRATOR/smk_staging_db/smk_db}" >"$MIGRATION_LINE"
invalid_pair migrate STAGING_MIGRATION_DATABASE_URL
printf 'STAGING_MIGRATION_DATABASE_URL=%s\n' "$TEST_STAGE_MIGRATOR" >>"$MIGRATION_LINE"
invalid_pair validate-staging-db STAGING_MIGRATION_DATABASE_URL
if python3 -c 'import os; raise SystemExit(os.name != "posix")'; then
  chmod 644 "$MIGRATION_LINE"
  invalid_pair validate-staging-db STAGING_MIGRATION_DATABASE_URL
  chmod 600 "$MIGRATION_LINE"
fi
echo 'STAGING_DATABASE_INVALID_INPUTS_REJECTED_WITHOUT_DOCKER_OR_SECRET_OUTPUT'

grep -F '${PG_BACKUP_IMAGE:?reviewed digest-pinned pg-backup image is required}' \
  "$COMPOSE" >/dev/null
grep -F 'PG_BACKUP_IMAGE_REFERENCE: ${PG_BACKUP_IMAGE:?reviewed digest-pinned pg-backup image is required}' \
  "$COMPOSE" >/dev/null
echo 'DIRECT_BACKUP_GUARD_RETAINED_OK'

if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  : >"$TMP/empty.env"
  set +e
  docker compose --env-file "$TMP/empty.env" -f "$COMPOSE" config --services \
    >"$TMP/strict.out" 2>"$TMP/strict.err"
  strict_status=$?
  set -e
  [ "$strict_status" -ne 0 ]
  grep -F 'reviewed digest-pinned pg-backup image is required' "$TMP/strict.err" >/dev/null

  PG_BACKUP_IMAGE="$PLACEHOLDER" docker compose --env-file "$TMP/empty.env" \
    -f "$COMPOSE" config --services >"$TMP/main-configured.out" 2>"$TMP/main-configured.err"
  for service in api web pg-backup; do
    grep -Fx "$service" "$TMP/main-configured.out" >/dev/null
  done

  PG_BACKUP_IMAGE="$PLACEHOLDER" docker compose --env-file "$TMP/empty.env" \
    -p smk-staging -f "$COMPOSE" -f "$STAGING_COMPOSE" config --services \
    >"$TMP/staging-configured.out" 2>"$TMP/staging-configured.err"
  for service in api web db-init-staging pg-backup; do
    grep -Fx "$service" "$TMP/staging-configured.out" >/dev/null
  done
  PG_BACKUP_IMAGE="$PLACEHOLDER" docker compose --env-file "$TMP/empty.env" \
    -p smk-staging -f "$COMPOSE" -f "$STAGING_COMPOSE" --profile migrate \
    config --services >"$TMP/migrate-configured.out" 2>"$TMP/migrate-configured.err"
  grep -Fx 'api-migrate' "$TMP/migrate-configured.out" >/dev/null
  PG_BACKUP_IMAGE="$PLACEHOLDER" STAGING_DATABASE_URL="$TEST_STAGE_RUNTIME" \
    STAGING_MIGRATION_DATABASE_URL="$TEST_STAGE_MIGRATOR" docker compose --env-file "$TMP/empty.env" \
    -p smk-staging -f "$COMPOSE" -f "$STAGING_COMPOSE" --profile migrate \
    config --format json >"$TMP/roles.json" 2>"$TMP/roles.err"
  python3 - "$TMP/roles.json" <<'PYTHON'
import json
import os
import sys

with open(sys.argv[1], encoding="utf-8") as stream:
    services = json.load(stream)["services"]
api = services["api"]["environment"]
migration = services["api-migrate"]["environment"]
assert api["DATABASE_URL"] == os.environ["TEST_STAGE_RUNTIME"]
assert migration["DATABASE_URL"] == os.environ["TEST_STAGE_MIGRATOR"]
assert os.environ["TEST_STAGE_MIGRATOR"] not in api.values()
assert os.environ["TEST_STAGE_RUNTIME"] not in migration.values()
assert api["GUARD_STAGING_DB"] == migration["GUARD_STAGING_DB"] == "1"
PYTHON
  PG_BACKUP_IMAGE="$PLACEHOLDER" STAGING_DATABASE_URL="$TEST_STAGE_RUNTIME" \
    STAGING_MIGRATION_DATABASE_URL='' docker compose --env-file "$TMP/empty.env" \
    -p smk-staging -f "$COMPOSE" -f "$STAGING_COMPOSE" --profile migrate \
    config --format json >"$TMP/no-migrate-url.json" 2>"$TMP/no-migrate-url.err"
  python3 - "$TMP/no-migrate-url.json" <<'PYTHON'
import json
import os
import sys

with open(sys.argv[1], encoding="utf-8") as stream:
    services = json.load(stream)["services"]
assert services["api"]["environment"]["DATABASE_URL"] == os.environ["TEST_STAGE_RUNTIME"]
assert services["api-migrate"]["environment"]["DATABASE_URL"] == ""
PYTHON
  echo 'REAL_COMPOSE_APPLICATION_MODELS_OK role-routing=verified'
else
  echo 'REAL_COMPOSE_APPLICATION_MODELS_SKIPPED reason=docker-compose-unavailable'
fi

echo 'COMPOSE_APPLICATION_CONTRACT_PASS'
