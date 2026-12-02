#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# Disposable PostgreSQL 17 for the web evidence harness.
#
# Starts postgres:17-alpine in its own uniquely named container on a random
# loopback port, waits for readiness, applies db/bootstrap.sql, then applies
# every db/migrations/*.sql in lexicographic order as the migrator role. It
# exports DATABASE_URL, AUTH_DATABASE_URL and MIGRATE_DATABASE_URL and removes
# the container when it exits. It never touches the dev/deploy compose stack.
#
# Usage:
#   web/scripts/test-db.sh -- pnpm --dir web test:db
#   web/scripts/test-db.sh -- pnpm --dir web test:http
#   web/scripts/test-db.sh              # hold the database open until Ctrl-C
#
# Options:
#   --name NAME    container name (default: brief-portal-testdb-<user>-<pid>-<rand>)
#   --port PORT    fixed loopback port (default: a free ephemeral port)
#   --image IMAGE  postgres image (default: postgres:17-alpine)
#   --keep         leave the container running after the command exits
#   -h, --help     show this help
#
# Environment overrides: TEST_DB_IMAGE, TEST_DB_NAME, TEST_DB_CONTAINER,
# TEST_DB_PORT, TEST_DB_KEEP.
#
# Requires docker and bash. No local psql client is used: every file is fed to
# the container's own psql over stdin.
# ---------------------------------------------------------------------------
set -euo pipefail

usage() {
  awk 'NR == 1 { next } /^set -euo pipefail$/ { exit } /^#/ { sub(/^# ?/, ""); print }' \
    "${BASH_SOURCE[0]}"
}

IMAGE="${TEST_DB_IMAGE:-postgres:17-alpine}"
DB_NAME="${TEST_DB_NAME:-brief_portal}"
CONTAINER_NAME="${TEST_DB_CONTAINER:-}"
HOST_PORT="${TEST_DB_PORT:-}"
KEEP="${TEST_DB_KEEP:-0}"
COMMAND=()

while (( $# > 0 )); do
  case "$1" in
    --name)
      (( $# >= 2 )) || { printf '%s\n' "--name requires a value" >&2; exit 2; }
      CONTAINER_NAME="$2"
      shift 2
      ;;
    --port)
      (( $# >= 2 )) || { printf '%s\n' "--port requires a value" >&2; exit 2; }
      HOST_PORT="$2"
      shift 2
      ;;
    --image)
      (( $# >= 2 )) || { printf '%s\n' "--image requires a value" >&2; exit 2; }
      IMAGE="$2"
      shift 2
      ;;
    --keep)
      KEEP=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      COMMAND=("$@")
      break
      ;;
    -*)
      printf 'unknown option: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
    *)
      COMMAND=("$@")
      break
      ;;
  esac
done

log() {
  printf '[test-db] %s\n' "$*" >&2
}

die() {
  log "$*"
  exit 1
}

command -v docker >/dev/null 2>&1 || die "docker is required but was not found"

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
WEB_DIR=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
REPO_ROOT=$(CDPATH= cd -- "$WEB_DIR/.." && pwd)

if [[ -z "$CONTAINER_NAME" ]]; then
  USER_TAG=$(printf '%s' "${USER:-$(id -un 2>/dev/null || printf user)}" \
    | tr -cs '[:alnum:]_.-' '-')
  USER_TAG=${USER_TAG#-}
  USER_TAG=${USER_TAG%-}
  CONTAINER_NAME="brief-portal-testdb-${USER_TAG:-user}-$$-${RANDOM}"
fi

if docker container inspect "$CONTAINER_NAME" >/dev/null 2>&1; then
  die "container $CONTAINER_NAME already exists; choose another --name or remove it"
fi

cleanup() {
  status=$?
  trap - EXIT INT TERM
  if [[ "$KEEP" == "1" ]]; then
    log "leaving container $CONTAINER_NAME running (--keep)"
    printf '[test-db] DATABASE_URL=%s\n' "${DATABASE_URL:-}" >&2
  else
    docker rm --force "$CONTAINER_NAME" >/dev/null 2>&1 || true
    log "removed container $CONTAINER_NAME"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

log "starting $IMAGE as $CONTAINER_NAME"
run_args=(
  run
  --detach
  --name "$CONTAINER_NAME"
  --label "brief-portal.test-db=true"
  --env POSTGRES_USER=postgres
  --env POSTGRES_PASSWORD=postgres
  --env POSTGRES_DB="$DB_NAME"
)
if [[ -n "$HOST_PORT" ]]; then
  run_args+=(--publish "127.0.0.1:${HOST_PORT}:5432")
else
  run_args+=(--publish "127.0.0.1::5432")
fi
run_args+=("$IMAGE")
docker "${run_args[@]}" >/dev/null

if [[ -n "$HOST_PORT" ]]; then
  PORT="$HOST_PORT"
else
  PORT_MAPPING=$(docker port "$CONTAINER_NAME" 5432/tcp | head -n 1)
  [[ -n "$PORT_MAPPING" ]] || die "could not read the mapped port for $CONTAINER_NAME"
  PORT=${PORT_MAPPING##*:}
fi
[[ "$PORT" =~ ^[0-9]+$ ]] || die "invalid mapped port: $PORT"

READY=0
for (( attempt = 1; attempt <= 60; attempt++ )); do
  if docker exec "$CONTAINER_NAME" \
    pg_isready --username=postgres --dbname="$DB_NAME" >/dev/null 2>&1; then
    READY=1
    break
  fi
  if [[ "$(docker inspect --format '{{.State.Running}}' "$CONTAINER_NAME" 2>/dev/null || printf false)" != "true" ]]; then
    docker logs "$CONTAINER_NAME" >&2 || true
    die "postgres container exited before becoming ready"
  fi
  sleep 1
done
if (( READY != 1 )); then
  docker logs "$CONTAINER_NAME" >&2 || true
  die "postgres did not become ready within 60s"
fi

apply_sql() {
  local file=$1
  local role=$2
  [[ -f "$file" ]] || die "missing SQL file: $file"
  log "applying $(basename "$file") as $role"
  docker exec --interactive "$CONTAINER_NAME" \
    psql --no-psqlrc --set=ON_ERROR_STOP=1 \
    --username="$role" --dbname="$DB_NAME" <"$file"
}

apply_sql "$REPO_ROOT/db/bootstrap.sql" postgres

# Only forward migrations run. A rollback file (*_down.sql or *.down.sql) in
# the same directory must never be applied as part of bringing a database up.
shopt -s nullglob
MIGRATIONS=()
for candidate in "$REPO_ROOT"/db/migrations/*.sql; do
  case "$(basename "$candidate")" in
    *_down.sql|*.down.sql)
      log "skipping rollback file $(basename "$candidate")"
      continue
      ;;
  esac
  MIGRATIONS+=("$candidate")
done
shopt -u nullglob
(( ${#MIGRATIONS[@]} > 0 )) || die "no forward migrations found in $REPO_ROOT/db/migrations"
for migration in "${MIGRATIONS[@]}"; do
  apply_sql "$migration" migrator
done

DATABASE_URL="postgres://app_runtime:app@127.0.0.1:${PORT}/${DB_NAME}"
AUTH_DATABASE_URL="postgres://auth_runtime:auth@127.0.0.1:${PORT}/${DB_NAME}"
MIGRATE_DATABASE_URL="postgres://migrator:migrate@127.0.0.1:${PORT}/${DB_NAME}"
export DATABASE_URL AUTH_DATABASE_URL MIGRATE_DATABASE_URL

log "ready on 127.0.0.1:${PORT}/${DB_NAME} (container $CONTAINER_NAME)"
printf 'export DATABASE_URL=%q\n' "$DATABASE_URL"
printf 'export AUTH_DATABASE_URL=%q\n' "$AUTH_DATABASE_URL"
printf 'export MIGRATE_DATABASE_URL=%q\n' "$MIGRATE_DATABASE_URL"

if (( ${#COMMAND[@]} > 0 )); then
  log "running: ${COMMAND[*]}"
  STATUS=0
  "${COMMAND[@]}" || STATUS=$?
  exit "$STATUS"
fi

log "database is ready; press Ctrl-C to stop and remove the container"
while :; do
  sleep 3600
done
