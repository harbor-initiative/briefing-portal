#!/usr/bin/env bash
# Create a draft briefing through the Briefing Portal agent REST API.
#
# Requires curl and jq. No key is stored in this file.
#
#   APP_ORIGIN=https://portal.example.com \
#   AGENT_KEY='paste-the-key-here' \
#   ./curl-create-draft.sh
#
# The key needs the `content` scope. No `publish` field is sent, so the
# briefing is stored as a draft and the `publish` scope is not required.
# See ../../docs/mcp.md for scopes, the approval flow and the MCP wrapper.

set -euo pipefail

: "${APP_ORIGIN:?Set APP_ORIGIN to the portal origin, for example https://portal.example.com}"
: "${AGENT_KEY:?Set AGENT_KEY to an agent key with the content scope}"

for bin in curl jq; do
  if ! command -v "$bin" >/dev/null 2>&1; then
    printf 'Missing required command: %s\n' "$bin" >&2
    exit 1
  fi
done

# Tolerate a trailing slash on APP_ORIGIN without producing a double slash.
origin="${APP_ORIGIN%/}"

# The document is a bare semantic article: one <article> root with the
# contract attributes, exactly one <h1> matching the title, and a stable
# data-block-id plus data-block-kind on every section. No <html>, <head>,
# <body>, scripts, styles or forms.
title="Hello from a Briefing Portal agent"
html="$(cat <<'HTML'
<article data-schema="1" data-briefing-type="report">
  <h1>Hello from a Briefing Portal agent</h1>
  <p>This draft was created through the agent REST API with a single semantic HTML document.</p>
  <section data-block-id="summary" data-block-kind="summary">
    <h2>Summary</h2>
    <p>The portal validated the article, stored it as an immutable changeset and returned the
      item metadata. The item is a draft until someone with the publish scope publishes it.</p>
  </section>
  <section data-block-id="next-actions" data-block-kind="next-actions">
    <h2>Next actions</h2>
    <ul>
      <li>Read the item back with <code>GET /api/v1/briefings/{slug}</code>.</li>
      <li>Send <code>"publish": true</code> with the <code>publish</code> scope to publish it.</li>
    </ul>
  </section>
</article>
HTML
)"

payload="$(jq -n \
  --arg title "$title" \
  --arg html "$html" \
  '{
    title: $title,
    type: "report",
    summary: "A minimal semantic draft created by examples/agent/curl-create-draft.sh.",
    tags: ["example", "agent"],
    html: $html
  }')"

body="$(mktemp "${TMPDIR:-/tmp}/briefing-portal-response.XXXXXX")"
trap 'rm -f "$body"' EXIT

# Capture the status separately so an error body is still shown to the user.
http_status="$(
  curl -sS -o "$body" -w '%{http_code}' \
    -X POST "${origin}/api/v1/briefings" \
    -H "Authorization: Bearer ${AGENT_KEY}" \
    -H "Content-Type: application/json" \
    -H "Idempotency-Key: example-create-draft-$(date +%s)" \
    --data-binary "$payload"
)" || {
  printf 'Request failed before an HTTP response arrived. Check APP_ORIGIN and connectivity.\n' >&2
  exit 1
}

cat "$body"
printf '\n'

case "$http_status" in
  2*)
    ;;
  *)
    printf 'Create failed with HTTP %s. Check the key scope and that the agent-key gate is open.\n' \
      "$http_status" >&2
    exit 1
    ;;
esac

printf 'Created draft: %s\n' \
  "$(jq -r '"\(.data.slug) (\(.data.status))"' "$body")"
