#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# Deployment smoke test for Vercel and the local/VPS stack (security,
# requirement, requirement, requirement).
#
# It checks the deployed surface over HTTP and, where it can, the running app
# container. Every prerequisite that is absent is reported as SKIP, never as a
# pass:
#   * /api/healthz (falls back to /healthz) returns 200 with ok=true;
#   * https responses carry HSTS (http is skipped honestly);
#   * the Auth.js session cookie, when observable, is HttpOnly, SameSite,
#     Path=/, Secure and __Host- on https, with no Domain;
#   * the content host returns 404 for app routes and sets no cookie;
#   * the app environment does not contain MIGRATE_DATABASE_URL;
#   * login, setup and share surfaces answer without a 5xx and an unknown
#     share is refused.
#
# It never prints a cookie value, a DSN or a response body. Any FAIL exits 1;
# SKIPs do not. Suitable for a release gate or a cron alert.
#
# Usage:
#   deploy/portal/smoke.sh --app-url http://app.localhost:8080 \
#                          --content-url http://content.localhost:8080
#   deploy/portal/smoke.sh --app-url https://brief.example \
#                          --content-url https://content.brief.example \
#                          --session-cookie "$SESSION_COOKIE"
#   deploy/portal/smoke.sh --app-url https://... --content-url https://... \
#                          --session-set-cookie-file /secure/signin-headers.txt
#   deploy/portal/smoke.sh --app-url https://... --content-url https://... \
#                          --vercel --vercel-env production
#
# Options:
#   --app-url URL             app origin (or APP_URL)
#   --content-url URL         content origin (or CONTENT_URL)
#   --timeout SECONDS         per-request timeout (default 10)
#   --insecure                do not verify TLS certificates (self-signed staging)
#   --session-cookie VALUE    session cookie header value, e.g. from a browser
#   --session-set-cookie-file FILE
#                             file with the raw Set-Cookie line(s) from a fresh
#                             sign-in; validates the flags without a request
#   --share-url URL           a known-good share link to check as well
#   --app-env-file FILE       dotenv-style file that must not name
#                             MIGRATE_DATABASE_URL (checked before compose)
#   --compose-dir DIR         compose directory (default deploy/portal)
#   --compose-file FILE       compose file (default <compose-dir>/docker-compose.yml)
#   --skip-compose            never inspect the local app container
#   --vercel                  check `vercel env ls` for MIGRATE_DATABASE_URL
#   --vercel-env NAME         Vercel environment to list (default production)
#   --skip-healthz, --skip-content, --skip-auth, --skip-env, --skip-share
#                             explicit skips for a deliberately absent surface
#   --expect-setup-complete   require /setup not to render the wizard
#   -h, --help                this help
#
# Requires bash and curl. Docker is optional (compose env check); the Vercel
# CLI is optional (--vercel). Exit status: 0 when no check failed.
# ---------------------------------------------------------------------------
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
COMPOSE_DIR="$SCRIPT_DIR"
COMPOSE_FILE=""
APP_URL="${APP_URL:-}"
CONTENT_URL="${CONTENT_URL:-}"
TIMEOUT=10
INSECURE=0
SESSION_COOKIE="${SESSION_COOKIE:-}"
SESSION_SET_COOKIE_FILE=""
SHARE_URL=""
APP_ENV_FILE=""
SKIP_COMPOSE=0
USE_VERCEL=0
VERCEL_ENV="production"
EXPECT_SETUP_COMPLETE=0
SKIP_HEALTHZ=0
SKIP_CONTENT=0
SKIP_AUTH=0
SKIP_ENV=0
SKIP_SHARE=0

FAILS=0
SKIPS=0
PASSES=0
HDR_FILE=""
BODY_FILE=""
TMP_DIR=""

usage() {
  awk 'NR == 1 { next } /^set -euo pipefail$/ { exit } /^#/ { sub(/^# ?/, ""); print }' \
    "${BASH_SOURCE[0]}"
}

log() { printf 'smoke: %s\n' "$*"; }
pass() { PASSES=$((PASSES + 1)); printf 'PASS  %s\n' "$*"; }
fail() { FAILS=$((FAILS + 1)); printf 'FAIL  %s\n' "$*" >&2; }
skip() { SKIPS=$((SKIPS + 1)); printf 'SKIP  %s\n' "$*"; }

die() {
  printf 'smoke: error: %s\n' "$*" >&2
  exit 2
}

need_value() {
  (( $# >= 2 )) || die "$1 requires a value"
}

cleanup() {
  local rc=$?
  trap - EXIT INT TERM
  if [[ -n "$TMP_DIR" && -d "$TMP_DIR" ]]; then
    rm -rf -- "$TMP_DIR"
  fi
  exit "$rc"
}
trap cleanup EXIT INT TERM

while (( $# > 0 )); do
  case "$1" in
    --app-url)
      need_value "$@"; APP_URL="$2"; shift 2 ;;
    --content-url)
      need_value "$@"; CONTENT_URL="$2"; shift 2 ;;
    --timeout)
      need_value "$@"; TIMEOUT="$2"; shift 2 ;;
    --insecure)
      INSECURE=1; shift ;;
    --session-cookie)
      need_value "$@"; SESSION_COOKIE="$2"; shift 2 ;;
    --session-set-cookie-file)
      need_value "$@"; SESSION_SET_COOKIE_FILE="$2"; shift 2 ;;
    --share-url)
      need_value "$@"; SHARE_URL="$2"; shift 2 ;;
    --app-env-file)
      need_value "$@"; APP_ENV_FILE="$2"; shift 2 ;;
    --compose-dir)
      need_value "$@"; COMPOSE_DIR="$2"; shift 2 ;;
    --compose-file)
      need_value "$@"; COMPOSE_FILE="$2"; shift 2 ;;
    --skip-compose)
      SKIP_COMPOSE=1; shift ;;
    --vercel)
      USE_VERCEL=1; shift ;;
    --vercel-env)
      need_value "$@"; VERCEL_ENV="$2"; shift 2 ;;
    --expect-setup-complete)
      EXPECT_SETUP_COMPLETE=1; shift ;;
    --skip-healthz)
      SKIP_HEALTHZ=1; shift ;;
    --skip-content)
      SKIP_CONTENT=1; shift ;;
    --skip-auth)
      SKIP_AUTH=1; shift ;;
    --skip-env)
      SKIP_ENV=1; shift ;;
    --skip-share)
      SKIP_SHARE=1; shift ;;
    -h|--help)
      usage; exit 0 ;;
    *)
      usage >&2; die "unknown option: $1" ;;
  esac
done

[[ -n "$APP_URL" ]] || die "--app-url is required (or APP_URL)"
[[ "$TIMEOUT" =~ ^[0-9]+$ ]] || die "--timeout must be an integer"
command -v curl >/dev/null 2>&1 || die "curl is not installed"

case "$APP_URL" in
  */) APP_URL="${APP_URL%/}" ;;
esac
if [[ -n "$CONTENT_URL" ]]; then
  case "$CONTENT_URL" in
    */) CONTENT_URL="${CONTENT_URL%/}" ;;
  esac
fi
if [[ -z "$COMPOSE_FILE" ]]; then
  COMPOSE_FILE="$COMPOSE_DIR/docker-compose.yml"
fi

umask 077
TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/brief-portal-smoke.XXXXXX") \
  || die "cannot create a temporary directory"
HDR_FILE="$TMP_DIR/headers"
BODY_FILE="$TMP_DIR/body"

CURL_BASE=(--silent --show-error --max-time "$TIMEOUT" --globoff)
if [[ "$INSECURE" == "1" ]]; then
  CURL_BASE+=(--insecure)
fi

# Split a URL into scheme/host/port without relying on external tools.
split_url() {
  local url=$1
  if [[ ! "$url" =~ ^(https?)://([^/:]+)(:([0-9]+))?(/.*)?$ ]]; then
    die "not an absolute http(s) URL: $url"
  fi
  U_SCHEME="${BASH_REMATCH[1]}"
  U_HOST="${BASH_REMATCH[2]}"
  U_PORT="${BASH_REMATCH[4]}"
  U_PATH="${BASH_REMATCH[5]}"
  if [[ -z "$U_PORT" ]]; then
    if [[ "$U_SCHEME" == "https" ]]; then U_PORT=443; else U_PORT=80; fi
  fi
}

# http_get URL [curl args...] -> prints the numeric status (000 on transport error)
http_get() {
  local url=$1
  shift
  split_url "$url"
  local -a resolve
  resolve=()
  case "$U_HOST" in
    localhost|*.localhost)
      resolve=(--resolve "$U_HOST:$U_PORT:127.0.0.1")
      ;;
  esac
  : >"$HDR_FILE"
  : >"$BODY_FILE"
  local code
  if ! code=$(curl "${CURL_BASE[@]}" "${resolve[@]}" "$@" \
      --dump-header "$HDR_FILE" --output "$BODY_FILE" --write-out '%{http_code}' "$url" 2>"$TMP_DIR/curl.err"); then
    printf '000'
    return 0
  fi
  printf '%s' "$code"
}

header_value() {
  local name=$1
  tr -d '\r' <"$HDR_FILE" | awk -v n="$name" '
    index(tolower($0), tolower(n) ":") == 1 {
      sub(/^[^:]*:[ \t]*/, ""); print; exit
    }'
}

has_header() {
  local name=$1
  tr -d '\r' <"$HDR_FILE" | grep -qi "^${name}:" 
}

body_matches() {
  grep -qiE "$1" "$BODY_FILE"
}

# ---------------------------------------------------------------------------
# 1. Health
# ---------------------------------------------------------------------------
HEALTH_STATUS=""
if [[ "$SKIP_HEALTHZ" == "1" ]]; then
  skip "healthz (--skip-healthz)"
else
  code=$(http_get "$APP_URL/api/healthz")
  if [[ "$code" != "200" ]]; then
    alt=$(http_get "$APP_URL/healthz")
    if [[ "$alt" == "200" ]]; then
      code=200
      log "used /healthz (canonical route /api/healthz returned $code)"
    fi
  fi
  if [[ "$code" != "200" ]]; then
    fail "healthz: $APP_URL/api/healthz returned $code"
  elif ! grep -q '"ok"[[:space:]]*:[[:space:]]*true' "$BODY_FILE"; then
    fail "healthz: 200 but the body does not report ok=true"
  else
    pass "healthz: 200 and ok=true"
    HEALTH_STATUS=$code
  fi
fi

# ---------------------------------------------------------------------------
# 2. TLS / HSTS
# ---------------------------------------------------------------------------
split_url "$APP_URL"
if [[ "$U_SCHEME" == "https" ]]; then
  if [[ -z "$HEALTH_STATUS" ]]; then
    http_get "$APP_URL/api/healthz" >/dev/null
  fi
  if ! has_header "strict-transport-security"; then
    fail "HSTS: https response has no Strict-Transport-Security header"
  else
    hsts=$(header_value "strict-transport-security")
    max_age=$(printf '%s' "$hsts" | tr '[:upper:]' '[:lower:]' | sed -n 's/.*max-age=\([0-9][0-9]*\).*/\1/p')
    if [[ -z "$max_age" || "$max_age" -le 0 ]]; then
      fail "HSTS: header has no positive max-age"
    else
      pass "HSTS: max-age=$max_age"
    fi
  fi
else
  skip "TLS/HSTS: APP_URL is not https (local harness or plain HTTP)"
fi

# ---------------------------------------------------------------------------
# 3. Session cookie flags
# ---------------------------------------------------------------------------
validate_set_cookie_line() {
  local line=$1 where=$2
  local lower
  lower=$(printf '%s' "$line" | tr '[:upper:]' '[:lower:]')
  case "$lower" in
    *"session-token="*) : ;;
    *) return 0 ;;
  esac
  local ok=0
  case "$lower" in *"httponly"*) : ;; *) fail "session cookie ($where): missing HttpOnly"; ok=1 ;; esac
  case "$lower" in
    *"samesite=lax"*|*"samesite=strict"*) : ;;
    *) fail "session cookie ($where): missing SameSite=Lax/Strict"; ok=1 ;;
  esac
  case "$lower" in *"path=/"*) : ;; *) fail "session cookie ($where): missing Path=/"; ok=1 ;; esac
  case "$lower" in *"domain="*) fail "session cookie ($where): must not set Domain"; ok=1 ;; esac
  if [[ "$U_SCHEME" == "https" ]]; then
    case "$lower" in *"secure"*) : ;; *) fail "session cookie ($where): missing Secure"; ok=1 ;; esac
    local namepart=${lower#set-cookie:}
    namepart=${namepart# }
    case "$namepart" in
      "__host-authjs.session-token="*) : ;;
      *) fail "session cookie ($where): https requires the __Host- prefix"; ok=1 ;;
    esac
  fi
  if (( ok == 0 )); then
    pass "session cookie ($where): HttpOnly, SameSite, Path, Secure/__Host- as applicable"
  fi
  return 0
}

if [[ "$SKIP_AUTH" == "1" ]]; then
  skip "session cookie (--skip-auth)"
elif [[ -n "$SESSION_SET_COOKIE_FILE" ]]; then
  [[ -f "$SESSION_SET_COOKIE_FILE" ]] || die "set-cookie file not found: $SESSION_SET_COOKIE_FILE"
  split_url "$APP_URL"
  found=0
  while IFS= read -r line || [[ -n "$line" ]]; do
    case "$line" in
      [Ss]et-[Cc]ookie:*) found=1; validate_set_cookie_line "$line" "file" ;;
    esac
  done <"$SESSION_SET_COOKIE_FILE"
  if [[ "$found" == "0" ]]; then
    skip "session cookie: no Set-Cookie line in $SESSION_SET_COOKIE_FILE"
  fi
elif [[ -n "$SESSION_COOKIE" ]]; then
  split_url "$APP_URL"
  code=$(http_get "$APP_URL/api/auth/session" -H "Cookie: $SESSION_COOKIE")
  if [[ "$code" == "000" ]]; then
    skip "session cookie: session request failed; flags not observable"
  else
    lines=$(tr -d '\r' <"$HDR_FILE" | grep -i '^set-cookie:' || true)
    if [[ -z "$lines" ]]; then
      skip "session cookie: Auth.js did not refresh the cookie on /api/auth/session; supply --session-set-cookie-file from a fresh sign-in to check flags"
    else
      while IFS= read -r line; do
        validate_set_cookie_line "$line" "refresh"
      done <<<"$lines"
    fi
  fi
else
  skip "session cookie: no --session-cookie or --session-set-cookie-file supplied"
fi

# ---------------------------------------------------------------------------
# 4. Content host must not serve app routes
# ---------------------------------------------------------------------------
if [[ "$SKIP_CONTENT" == "1" ]]; then
  skip "content-host app paths (--skip-content)"
elif [[ -z "$CONTENT_URL" ]]; then
  skip "content-host app paths: no --content-url supplied"
else
  content_failed=0
  for path in "/" "/login" "/setup" "/api/healthz" "/api/auth/session" "/api/v1/briefings" "/api/cron/cleanup"; do
    code=$(http_get "$CONTENT_URL$path")
    if [[ "$code" != "404" ]]; then
      fail "content host: $CONTENT_URL$path returned $code, expected 404"
      content_failed=1
    fi
    if has_header "set-cookie"; then
      fail "content host: $CONTENT_URL$path sent Set-Cookie"
      content_failed=1
    fi
  done
  code=$(http_get "$CONTENT_URL/c/smoke-not-a-token/index.html")
  if [[ "$code" != "404" ]]; then
    fail "content host: unknown content token returned $code, expected 404"
    content_failed=1
  fi
  split_url "$CONTENT_URL"
  if [[ "$U_SCHEME" == "https" ]]; then
    if ! has_header "strict-transport-security"; then
      fail "HSTS: content host https response has no Strict-Transport-Security header"
      content_failed=1
    fi
  fi
  if [[ "$content_failed" == "0" ]]; then
    pass "content host: app routes and unknown tokens return 404 with no cookie"
  fi
fi

# ---------------------------------------------------------------------------
# 5. No migrator DSN in the app environment
# ---------------------------------------------------------------------------
env_failed=0
if [[ "$SKIP_ENV" == "1" ]]; then
  skip "app environment (--skip-env)"
elif [[ -n "$APP_ENV_FILE" ]]; then
  [[ -f "$APP_ENV_FILE" ]] || die "app env file not found: $APP_ENV_FILE"
  if grep -Eq '^[[:space:]]*(export[[:space:]]+)?MIGRATE_DATABASE_URL[[:space:]]*=' "$APP_ENV_FILE"; then
    fail "app env file names MIGRATE_DATABASE_URL"
    env_failed=1
  fi
  if grep -Eq '^[[:space:]]*(export[[:space:]]+)?DATABASE_URL[[:space:]]*=[^#]*migrator' "$APP_ENV_FILE"; then
    fail "app env file DATABASE_URL appears to use the migrator role"
    env_failed=1
  fi
  if [[ "$env_failed" == "0" ]]; then
    pass "app env file: no MIGRATE_DATABASE_URL"
  fi
elif [[ "$SKIP_COMPOSE" != "1" && -f "$COMPOSE_FILE" ]] && command -v docker >/dev/null 2>&1 \
  && docker compose -f "$COMPOSE_FILE" ps -q app 2>/dev/null | grep -q .; then
  if verdict=$(docker compose -f "$COMPOSE_FILE" exec -T app sh -c \
      'if [ -n "${MIGRATE_DATABASE_URL+x}" ]; then echo present; else echo absent; fi' 2>/dev/null); then
    case "$verdict" in
      present)
        fail "app container environment contains MIGRATE_DATABASE_URL"
        env_failed=1 ;;
      *)
        pass "app container environment has no MIGRATE_DATABASE_URL" ;;
    esac
  else
    skip "app environment: could not exec into the app container"
  fi
elif [[ "$USE_VERCEL" == "1" ]]; then
  if ! command -v vercel >/dev/null 2>&1; then
    skip "Vercel environment: vercel CLI not installed"
  elif listing=$(vercel env ls "$VERCEL_ENV" 2>/dev/null); then
    if printf '%s\n' "$listing" | grep -q 'MIGRATE_DATABASE_URL'; then
      fail "Vercel $VERCEL_ENV environment names MIGRATE_DATABASE_URL"
      env_failed=1
    else
      pass "Vercel $VERCEL_ENV environment has no MIGRATE_DATABASE_URL"
    fi
  else
    skip "Vercel environment: vercel env ls failed (not logged in?)"
  fi
else
  skip "app environment: no local app container, --app-env-file or --vercel supplied"
fi

# ---------------------------------------------------------------------------
# 6. Basic login, setup and share surfaces
# ---------------------------------------------------------------------------
if [[ "$SKIP_AUTH" == "1" ]]; then
  skip "login/setup surfaces (--skip-auth)"
else
  code=$(http_get "$APP_URL/login")
  if [[ "$code" != "200" ]]; then
    fail "login: $APP_URL/login returned $code, expected 200"
  elif ! has_header "content-security-policy"; then
    fail "login: response has no Content-Security-Policy header"
  else
    pass "login: 200 with a CSP header"
  fi

  code=$(http_get "$APP_URL/api/auth/providers")
  if [[ "$code" != "200" ]]; then
    fail "login: /api/auth/providers returned $code, expected 200"
  else
    pass "login: Auth.js providers endpoint responds"
  fi

  code=$(http_get "$APP_URL/")
  case "$code" in
    200|302|303|307|308) pass "anonymous app root: $code (no 5xx)" ;;
    *) fail "anonymous app root: returned $code" ;;
  esac

  code=$(http_get "$APP_URL/setup")
  case "$code" in
    200|302|303|307|308|404|410) pass "setup: responds $code" ;;
    *) fail "setup: returned $code" ;;
  esac
  code=$(http_get "$APP_URL/setup?token=smoke-invalid-token")
  if [[ "$code" == 5* || "$code" == "000" ]]; then
    fail "setup: invalid token returned $code"
  elif body_matches 'setup[[:space:]]+complete|owner[[:space:]]+created'; then
    fail "setup: invalid token appears to have completed setup"
  else
    pass "setup: invalid token rejected without a 5xx"
  fi
  if [[ "$EXPECT_SETUP_COMPLETE" == "1" ]]; then
    if [[ "$code" == "200" ]]; then
      fail "setup: --expect-setup-complete but /setup?token=... still renders"
    else
      pass "setup: completed instance no longer renders the wizard"
    fi
  fi
fi

if [[ "$SKIP_SHARE" == "1" ]]; then
  skip "share surfaces (--skip-share)"
else
  unknown="smoke-does-not-exist-$$-$(date -u +%s)"
  code=$(http_get "$APP_URL/a/$unknown")
  case "$code" in
    200)
      if body_matches 'invalid|expired|revoked|already used|not found'; then
        pass "share: unknown token is refused with an explanatory page"
      else
        fail "share: unknown token returned 200 without a refusal message"
      fi ;;
    404|410) pass "share: unknown token returns $code" ;;
    *) fail "share: unknown token returned $code" ;;
  esac
  if [[ -n "$SHARE_URL" ]]; then
    code=$(http_get "$SHARE_URL")
    if [[ "$code" != "200" ]]; then
      fail "share: supplied share URL returned $code"
    elif has_header "set-cookie" && tr -d '\r' <"$HDR_FILE" | grep -qi '^set-cookie:.*session-token'; then
      fail "share: supplied share URL set a session cookie"
    else
      pass "share: supplied share URL responds 200 without a session cookie"
    fi
  fi
fi

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------
printf 'smoke: %d passed, %d failed, %d skipped\n' "$PASSES" "$FAILS" "$SKIPS"
if (( FAILS > 0 )); then
  exit 1
fi
exit 0
