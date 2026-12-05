# MCP endpoint

Briefing Portal exposes its scoped agent operations as Model Context Protocol
(MCP) tools at `POST /api/mcp`.

The portal runs no model. MCP here is an adapter: each tool call is forwarded to
the corresponding `/api/v1` REST route with the caller's own Bearer token. The
portal does not hold a conversation, generate content or keep model state. Any
model belongs to the MCP client; the portal stores and serves what the client
writes.

This is the same agent surface described in [agent-api.md](agent-api.md).
Scopes, item-level access, changesets, idempotency, rate limits and audit are
enforced by the REST routes, not reimplemented in the MCP layer.

## Transport

| Item | Value |
|---|---|
| Endpoint | `POST /api/mcp` |
| Protocol | MCP Streamable HTTP |
| Protocol versions | `2025-11-25` (latest), `2025-06-18`, `2025-03-26`, `2024-11-05`, `2024-10-07` |
| Session | None. Stateless: every POST carries its own Bearer token and JSON-RPC message. No `Mcp-Session-Id` is issued. |
| Response encoding | JSON. SSE streaming is not opened for a request. |
| Resumability | None. No event store and no `Last-Event-ID` replay. |
| `GET` / `DELETE` | `405` with JSON-RPC error `-32000`. There is no standalone SSE stream and no session to delete. |
| Runtime | Node.js, not Edge. |
| Server identity | `brief-portal`, version `1.0.0` |

Send both accepted media types on a POST:

```http
Accept: application/json, text/event-stream
```

Missing either media type is rejected before the message is handled. Responses
are JSON; do not expect an event stream.

Because the transport is stateless, `initialize`, `tools/list` and `tools/call`
may arrive on the same connection or on separate connections. Each POST is
authenticated independently. The MCP client protocol still requires
`initialize` before tool calls.

## Authentication

Every POST requires an agent key:

```http
Authorization: Bearer <agent-key>
```

- Keys are created by the owner and stored as SHA-256 hashes; the plaintext key
  is shown once.
- Both halves of the agent-key gate must be open: the deployment environment
  flag and the database-side owner gate.
- Expiry, revocation and per-key rate limits are enforced by the same
  authentication path as REST.
- Authentication failures are uniform. Absent, malformed, unknown, expired,
  revoked and gate-closed keys return the same `401` JSON-RPC error.
- No cookies or browser-session headers are used.

Bad authentication returns a JSON-RPC envelope, not a tool result:

```json
{
  "jsonrpc": "2.0",
  "id": null,
  "error": {
    "code": -32001,
    "message": "A valid agent key is required.",
    "data": { "code": "unauthorized" }
  }
}
```

The response also sets `WWW-Authenticate: Bearer realm="agent"`.

### Authorization

Tool pre-flight uses the same operation matrix as the REST routes
(`web/lib/scopes.ts`). A missing route scope is a JSON-RPC
`insufficient_scope` error before any upstream call. The wrapped REST route
repeats the scope check and applies item-level authorization.

The default key scopes are `read`, `content`, `assets` and `inbox`. That key
**cannot publish**; `publish_briefing`, and `create_briefing` /
`update_briefing` with `publish: true`, require the `publish` scope. Share,
interactive content and library-wide reads also require their explicit scopes.

A key sees its own items plus explicit owner grants. The `library` scope adds
published, non-tombstoned items. Publish, share and interactive content
operations remain limited to items the key itself created, even with the
corresponding scope.

### Upstream origin

A tool call is forwarded to the portal's configured internal origin, never to a
caller-supplied host:

1. `MCP_INTERNAL_ORIGIN`, when set (useful for a containerised deployment where
   the app cannot reach its public URL), otherwise
2. `APP_ORIGIN`.

The Bearer token is sent only to that origin. Cookies and browser-session
headers are not forwarded. `X-Forwarded-For` and `X-Real-IP` are forwarded when
present so the REST route can apply its client-address rate limits.

## Tools

`tools/list` returns the 20 tools below. The JSON Schema returned by the running
server is authoritative; this table describes the contract and the underlying
REST operation.

| Tool | Scope | REST operation |
|---|---|---|
| `list_briefings` | `read` | `GET /api/v1/briefings` |
| `get_briefing` | `read` | `GET /api/v1/briefings/{slug}` |
| `create_briefing` | `content` (+ `interactive` / `publish` when requested) | `POST /api/v1/briefings` |
| `update_briefing` | `content` (+ `interactive` / `publish` when requested) | `PUT /api/v1/briefings/{slug}` |
| `upload_asset` | `assets` | `POST /api/v1/briefings/{slug}/assets` |
| `publish_briefing` | `publish` | `POST /api/v1/briefings/{slug}/publish` |
| `mint_share` | `share` | `POST /api/v1/briefings/{slug}/share` |
| `list_patterns` | `read` | `GET /api/v1/patterns` |
| `get_pattern` | `read` | `GET /api/v1/patterns/{slug}` |
| `create_from_pattern` | `content` (+ `publish` when requested) | `POST /api/v1/patterns/{slug}/create` |
| `get_inbox` | `inbox` | `GET /api/v1/inbox` |
| `ack_inbox` | `inbox` | `POST /api/v1/inbox/{id}/ack` |
| `send_request` | `inbox` | `POST /api/v1/requests` |
| `reply_to_request` | `inbox` | `POST /api/v1/requests/{id}/reply` |
| `list_approvals` | authenticated key | `GET /api/v1/approvals` |
| `create_approval` | action scope | `POST /api/v1/approvals` |
| `cancel_approval` | authenticated key | `DELETE /api/v1/approvals/{id}` |
| `list_runs` | `read` | `GET /api/v1/runs` |
| `get_run` | `read` | `GET /api/v1/runs/{runId}` |
| `append_run_event` | `content` | `POST /api/v1/runs/events` |

A successful tool result contains the wrapped REST JSON in both
`content[0].text` and `structuredContent`. A REST failure returns
`{ "error": { "code", "message", "status" } }` in the same two fields with
`isError: true`.

There is deliberately no content-body tool. `get_briefing` returns metadata and
the current changeset manifest, not HTML bytes. Use the REST content route to
mint a ten-minute content URL.

### Briefing tools

#### `list_briefings`

| Argument | Type | Bound |
|---|---|---|
| `q` | string | 200 characters |
| `limit` | integer | 1–100 |
| `cursor` | ISO timestamp | 100 characters; use `nextCursor` from the prior page |

Returns `{ "data": [...], "nextCursor": string|null }`.

#### `get_briefing`

| Argument | Type | Bound |
|---|---|---|
| `slug` | string | 1–200 characters, required |

Returns `{ "data": { ...metadata, files: [...] } }`.

#### `create_briefing`

| Argument | Type | Bound |
|---|---|---|
| `title` | string | 1–200 characters, required |
| `html` | string | 1 byte to 8 MiB, required |
| `slug` | string | 1–80 characters |
| `summary` | string | 2,000 characters |
| `type` | enum | `report`, `deck`, `diagram`, `tool`, `code-review`, `design-system`, `explainer`, `data`, `letter`, `answer`, `other` |
| `category` | string | 200 characters |
| `tags` | string[] | 20 items, 40 characters each |
| `theme` | string or null | 40 characters |
| `interactive` | boolean | Requires `interactive` |
| `publish` | boolean | Requires `publish`; otherwise a draft |
| `honor_source_date` | boolean | Per-item source-date switch; create-only. Takes effect only when the item has a source write time; a create here has none, so the item starts at its arrival |
| `run_id`, `model`, `prompt_hash`, `pattern_slug`, `pattern_version` | provenance | Same bounds as REST |

Returns the created briefing. The write is an immutable changeset.
`honor_source_date` maps to the REST field `honorSourceDate`.

#### `update_briefing`

Accepts all `create_briefing` fields except `honor_source_date`, plus required
`slug`, and optional `base_changeset_id` (UUID or null) for compare-and-swap.
`title` and `html` are required. A stale base returns a `conflict` tool error
with the current changeset id. A content-only key cannot rewrite a published
item; that returns `conflict` with code `publish_required`.

#### `upload_asset`

| Argument | Type | Bound |
|---|---|---|
| `slug` | string | 1–200 characters, required |
| `path` | string | 1–500 characters, required |
| `content_base64` | base64 string | Request body up to 11 MiB; decoded file up to 8 MiB |
| `content_type` | string | 120 characters |
| `base_changeset_id` | UUID or null | Optional |
| provenance fields | | Same bounds as REST |

The tool validates that the value is base64. The asset cannot replace the entry
document and cannot add HTML or CSS. Attaching an asset to an already published
item also requires the `publish` scope, matching the REST rule for published
writes.

#### `publish_briefing`

`{ "slug": string }`. Requires `publish`; does not require `content`.

### Pattern tools

`list_patterns` takes no arguments and returns public patterns with manifests.
`get_pattern` takes `{ "slug": string }` (1–200 characters) and returns the
manifest and files.

`create_from_pattern` renders a public pattern into a draft changeset:

| Argument | Type | Bound |
|---|---|---|
| `pattern_slug` | string | Pattern slug, 1–200 characters, required |
| `title` | string | 1–200 characters, required |
| `slug` | string | Optional slug for the new briefing, 1–80 characters |
| `summary` | string | 2,000 characters |
| `category` | string | 200 characters |
| `tags` | string[] | 20 items, 40 characters each |
| `theme` | string | 40 characters; a known theme, or omitted for the pattern default |
| `slots` | object | Keys up to 80 characters, values up to 20,000 characters |
| `publish` | boolean | Requires `publish`; otherwise a draft |
| `run_id`, `model`, `prompt_hash` | provenance | Same bounds as REST |

The pattern slug and version are recorded from the selected pattern, not from
the caller. The tool does not accept `interactive`; pattern-created items are
static.

### Share tool

`mint_share`:

| Argument | Type | Bound |
|---|---|---|
| `slug` | string | 1–200 characters, required |
| `days` | integer | 1–90, default 14 |

Requires `share`. The first call returns the plaintext token and absolute URL
once. An idempotent replay returns metadata with `link: "redacted"`; mint a new
link with a new `Idempotency-Key` if the original URL was lost.

### Inbox and request tools

#### `get_inbox`

| Argument | Type | Bound |
|---|---|---|
| `limit` | integer | 1–100, default 50 |

Returns this key's events, newest first, including request events and item
slugs.

#### `ack_inbox`

`{ "id": UUID }`. Marks the event read and handled. Idempotent; repeated calls
keep the original timestamps.

#### `send_request`

| Argument | Type | Bound |
|---|---|---|
| `prompt` | string | 10–4,000 characters, required |
| `pattern_slug` | string | 120 characters |
| `theme` | string or null | 40 characters |

Requires `inbox`. The target key comes from the Bearer token, not from the tool
arguments. The owner sees the request in the portal; the key can poll it with
`GET /api/v1/requests`.

#### `reply_to_request`

| Argument | Type | Bound |
|---|---|---|
| `id` | UUID | Required |
| `status` | enum | `accepted`, `done`, `declined` |
| `message` | string | 2,000 characters |

### Approval tools

An `ask` action returns `approval_required`. Create one payload-bound request,
wait for the owner, then retry the same method, path and body with the
`X-Approval-Id` header. The payload hash is:

```text
sha256(METHOD + "\n" + pathname + "\n" + rawBodyBytes)
```

`create_approval` arguments:

| Argument | Type | Bound |
|---|---|---|
| `action` | enum | `create_draft`, `update`, `publish`, `share`, `interactive`, `external` |
| `resource_type` | string | 1–64 characters |
| `resource_id` | UUID | Required |
| `method` | enum | `POST`, `PUT`, `PATCH`, `DELETE` |
| `path` | string | Must start with `/api/v1/` |
| `payload_hash` | SHA-256 hex | Required |
| `expires_in_seconds` | integer | 60–2,592,000 |

`list_approvals` accepts `status` (`pending`, `approved`, `denied`, `cancelled`,
`expired`) and `limit` (1–200). The `cancel_approval` tool accepts only the
request `id`; the underlying REST route also accepts an optional `reason` body
when called directly. Approval requests are single-use and bound to the exact
retry payload.

### Run tools

`list_runs` accepts `limit` (1–100) and returns recent run summaries. `get_run`
takes `run_id` (1–200 characters) and returns the run's append-only events.
`append_run_event`:

| Argument | Type | Bound |
|---|---|---|
| `run_id` | string | 1–200 characters, required |
| `kind` | enum | `started`, `step`, `draft`, `approval`, `completed`, `failed`, `message` |
| `item_id` | UUID or null | Optional |
| `message` | string | 4,000 characters |
| `payload` | object | Optional structured detail |

Requires `content`. Events are append-only.

## REST-only features

MCP covers the common authoring and workflow loop, not every REST route. These
operations are available only through `/api/v1`:

| Feature | REST route |
|---|---|
| Unpublish | `POST /api/v1/briefings/{slug}/unpublish` |
| Archive | `POST /api/v1/briefings/{slug}/archive` |
| Rollback | `POST /api/v1/briefings/{slug}/rollback` |
| Mint a content URL | `GET /api/v1/briefings/{slug}/content` |
| Read a changeset | `GET /api/v1/changesets/{id}` |
| List shares | `GET /api/v1/briefings/{slug}/shares` |
| Revoke a share | `DELETE /api/v1/briefings/{slug}/shares/{shareId}` |
| List forms | `GET /api/v1/forms` |
| Read a form and its answer | `GET /api/v1/forms/{id}` |
| Create a form | `POST /api/v1/forms` |
| List answers | `GET /api/v1/answers` |
| Read an answer | `GET /api/v1/answers/{id}` |
| Store an answer | `POST /api/v1/answers` |
| Notifications | Planned; no route in this release |

Forms and answers are intentionally REST-only: they are structured,
longer-lived exchanges between the agent and the owner, and the MCP tool list
stays focused on item authoring and the approval loop. An MCP client with the
agent key can call those REST routes directly using the same Bearer token.

## Limits

| Limit | Value |
|---|---|
| MCP request body | 13 MiB (`JSON_BODY_LIMIT_BYTES + 1 MiB`), enforced by the transport before parsing |
| REST JSON body | 12 MiB |
| REST asset body | 11 MiB |
| Briefing HTML | 8 MiB |
| Decoded asset | 8 MiB |
| Tool argument elements | 10,000 |
| Tool argument nesting | 8 levels |
| Upstream REST timeout | 30 seconds |
| Agent key requests | 60 per minute |
| Agent key writes | 20 per minute |

The MCP handshake authenticates the key against the request budget. The wrapped
REST route then authenticates the same Bearer again under the operation's real
method. A tool call therefore costs two request units, plus one write unit when
the wrapped operation is a write. The effective ceiling is roughly 30 tool
calls per minute, of which at most 20 can be writes. This is the same
database-backed limiter used by REST; there is no in-memory fallback.

Write tool calls should carry an `Idempotency-Key` header on the MCP POST. The
wrapper forwards the header to the wrapped REST route, so a retry returns the
original result and performs no second write. Send one write per POST when using
it; a JSON-RPC batch would share the same key. A replayed `mint_share` is
redacted as described above.

Large `upload_asset` bodies can hit a hosting platform's lower request-body cap
before the MCP transport sees them. If the platform caps request bodies below
the limits above, upload smaller files or use a deployment that permits the
configured size.

## Errors

HTTP-level failures use a JSON-RPC error envelope:

| Code | Meaning | Typical HTTP status |
|---|---|---|
| `-32001` | `unauthorized`: missing, malformed, unknown, expired, revoked or gate-closed key | 401 |
| `-32002` | `insufficient_scope`: the key lacks a required scope | 200 (JSON-RPC error inside the session) |
| `-32003` | `operation_unavailable`: reserved for a tool whose underlying REST route is not implemented | 200 (JSON-RPC error inside the session) |
| `-32004` | `rate_limited`: the key budget is exhausted | 429 |
| `-32602` | Invalid params, invalid tool arguments or unknown tool | 200 (JSON-RPC error inside the session) |
| `-32603` | Internal error | 500 |
| `-32000` | Method not allowed (`GET` / `DELETE`) | 405 |

The transport also returns the standard `-32700` parse error, `-32600` invalid
request and `-32601` unknown method envelopes for malformed messages.

Item-level failures from the wrapped REST route are **tool errors**
(`isError: true`) with the REST code preserved in `structuredContent.error.code`:
`not_found`, `insufficient_scope`, `conflict`, `payload_too_large`,
`rate_limited`, `invalid_request`, `approval_required`. The wrapper adds
`upstream_unavailable`, `upstream_timeout`, `invalid_upstream_response` and
`configuration_error` when the upstream call itself fails.

Error messages are stable and client-safe. The wrapper never returns raw
database, storage or stack messages, and never echoes the Bearer token.

Unknown tools and invalid arguments also produce an `access_log` entry with
bounded detail. Audit failure never changes the API result.

## Audit and provenance

- A successful tool call is audited by the wrapped REST route under its
  operation name (`briefings.create`, `inbox.ack`, and so on), including the
  changeset provenance supplied by the caller.
- MCP pre-flight failures (unknown tool, invalid arguments, missing scope) write
  an `access_log` row with action `mcp.tool` and bounded detail.
- Successful writes create immutable changesets with parent, actor, run id,
  model and prompt hash. Git projection, when enabled, consumes those rows. MCP
  does not write Git directly.

## Client configuration

A Streamable HTTP MCP server entry with the agent key in a header:

```json
{
  "mcpServers": {
    "brief-portal": {
      "type": "http",
      "url": "https://portal.example.com/api/mcp",
      "headers": {
        "Authorization": "Bearer <agent-key>"
      }
    }
  }
}
```

Use the client's documented transport name if it differs; the endpoint is a
standard streamable HTTP MCP server with JSON responses.

`initialize` is a normal JSON-RPC POST:

```bash
curl -sS https://portal.example.com/api/mcp \
  -H 'Authorization: Bearer <agent-key>' \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "initialize",
    "params": {
      "protocolVersion": "2025-11-25",
      "capabilities": {},
      "clientInfo": { "name": "example-agent", "version": "1.0.0" }
    }
  }'
```

List the tools:

```bash
curl -sS https://portal.example.com/api/mcp \
  -H 'Authorization: Bearer <agent-key>' \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{
    "jsonrpc": "2.0",
    "id": 2,
    "method": "tools/list",
    "params": {}
  }'
```

Call a tool. This creates a draft with the default key scopes:

```bash
curl -sS https://portal.example.com/api/mcp \
  -H 'Authorization: Bearer <agent-key>' \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Idempotency-Key: mcp-create-quarterly-review-1' \
  -d '{
    "jsonrpc": "2.0",
    "id": 3,
    "method": "tools/call",
    "params": {
      "name": "create_briefing",
      "arguments": {
        "title": "Quarterly review",
        "html": "<!doctype html><html><body><h1>Quarterly review</h1></body></html>",
        "type": "report"
      }
    }
  }'
```

Publishing requires a key with the explicit `publish` scope:

```json
{
  "jsonrpc": "2.0",
  "id": 4,
  "method": "tools/call",
  "params": {
    "name": "publish_briefing",
    "arguments": { "slug": "quarterly-review" }
  }
}
```

The response is JSON, not SSE. Do not send cookies; the endpoint ignores them.

## Related documents

- [Agent API](agent-api.md) — the REST contract and item-level rules behind
  these tools.
- [Security](security.md) — key storage, scope boundaries, and rate limits.
- [Architecture](architecture.md) — the agent surface, changesets and content
  origin.
