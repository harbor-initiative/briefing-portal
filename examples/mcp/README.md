# MCP client example

Briefing Portal exposes its agent API as an [MCP](https://modelcontextprotocol.io/)
server at `POST /api/mcp`. The portal runs no model: the endpoint wraps the same
scoped REST operations in MCP tools, and any model belongs to your client. This
directory contains a client configuration and notes on the transport, scopes and
the draft/publish split.

## Files

- [`mcp.json`](mcp.json) — client entry for the `brief-portal` MCP server.
- [`../agent/curl-create-draft.sh`](../agent/curl-create-draft.sh) — a runnable
  REST example that creates a draft without MCP.

## Before you start

1. You need a running portal instance and its public origin, for example
   `https://portal.example.com` or `http://localhost:3000` in local development.
2. An owner must open the agent-key gate at **You → Agent keys**. The gate
   needs the deploy flag `AGENT_KEYS_ALLOWED` and the instance setting; the
   Agent keys page shows which condition is closed.
3. An owner creates a key at **You → Agent keys** (`/you/keys`). The plaintext
   key is shown once; only its hash is stored. Revoke it there if it leaks.

There is no anonymous access. Every MCP POST and every REST agent call needs its
own `Authorization: Bearer <agent-key>` header. A key sees the items it created
plus items explicitly granted to it; the opt-in `library` scope adds published,
non-tombstoned items.

## Configure a client

Merge the `mcpServers` entry from [`mcp.json`](mcp.json) into your client's MCP
configuration. Common locations:

| Client | File |
|---|---|
| Claude Code | `.mcp.json` at the project root |
| Cursor | `.cursor/mcp.json` |

Other clients keep the same `url` and `headers` but may use a different
top-level key or file name; consult the client's MCP documentation.

Replace `${APP_ORIGIN}` with the instance origin and `${AGENT_KEY}` with the key.
Many clients expand `${VAR}` from the environment; others do not. If yours does
not, substitute the literal values before use and keep the file out of version
control. Never commit a real key.

`type: "http"` selects the Streamable HTTP transport (sometimes called
`streamable-http` or "remote" in a client UI). If your client names it
differently, keep the `url` and `headers` values and choose the client's remote
HTTP transport. Do not add cookies; they are ignored.

The `url` is the portal's public origin plus `/api/mcp`. The server forwards
tool calls to its own internal origin (`MCP_INTERNAL_ORIGIN` when set, otherwise
`APP_ORIGIN`), so a self-hosted deployment behind a reverse proxy does not need a
different client URL.

## Transport in one screen

| Item | Value |
|---|---|
| Endpoint | `POST /api/mcp` |
| Protocol | MCP Streamable HTTP |
| Session | None. Stateless: every POST carries its own bearer token and is handled independently; no `Mcp-Session-Id` is issued. |
| Response | JSON. The server enables JSON responses and does not open an SSE stream. |
| Resumability | None. No event store or `Last-Event-ID` replay. |
| `GET` / `DELETE` | `405` with JSON-RPC error `-32000`. There is no standalone SSE stream and no session to delete. |
| Authentication | `Authorization: Bearer <agent-key>` on every POST; failures are a uniform `401`. |

A POST must also send `Accept: application/json, text/event-stream`, as required
by the Streamable HTTP transport. MCP client libraries send this for you; a
hand-written request must include it or the server returns `406` before handling
the message.

Because the transport is stateless, `initialize`, `tools/list` and `tools/call`
may share a connection or use separate connections, and each request is
authenticated on its own. A client still performs `initialize` before calling
tools. It reports `serverInfo: { "name": "brief-portal", "version": "1.0.0" }`
and repeats the no-model statement in `instructions`.

To check connectivity without a client:

```bash
curl -sS "$APP_ORIGIN/api/mcp" \
  -H "Authorization: Bearer $AGENT_KEY" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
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

The response is JSON, not an SSE stream. Supported protocol versions include
`2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05` and `2024-10-07`.

## Scopes

A key is an identity with a fixed scope set. The default key receives `read`,
`content`, `assets` and `inbox`; the remaining scopes are opt-in when the key is
created.

| Scope | What it allows |
|---|---|
| `read` | Read own items and explicitly granted items. |
| `library` | Read every published, non-tombstoned item in the library. |
| `content` | Create and update changesets on own items. |
| `assets` | Attach bundle files to own changesets. |
| `publish` | Publish, unpublish and archive own items. |
| `share` | Mint share links for own items, with content write access. |
| `notify` | Emit notification events for the owning account. |
| `inbox` | Read the key inbox and reply to human requests. |
| `interactive` | Create or read interactive (script-capable) content. |

The MCP tools map to the same operation matrix as the REST routes:

| Tool | Required scope | REST operation |
|---|---|---|
| `list_briefings`, `get_briefing` | `read` | `GET /api/v1/briefings`, `GET /api/v1/briefings/:slug` |
| `create_briefing`, `update_briefing` | `content` | `POST /api/v1/briefings`, `PUT /api/v1/briefings/:slug` |
| `upload_asset` | `assets` | `POST /api/v1/briefings/:slug/assets` |
| `publish_briefing` | `publish` | `POST /api/v1/briefings/:slug/publish` |
| `mint_share` | `share` | `POST /api/v1/briefings/:slug/share` |
| `list_patterns`, `get_pattern` | `read` | `GET /api/v1/patterns`, `GET /api/v1/patterns/:slug` |
| `create_from_pattern` | `content` | `POST /api/v1/patterns/:slug/create` |
| `get_inbox`, `ack_inbox`, `send_request`, `reply_to_request` | `inbox` | `/api/v1/inbox`, `/api/v1/requests` |
| `list_approvals`, `cancel_approval` | any valid key | `/api/v1/approvals` |
| `create_approval` | action scope | `POST /api/v1/approvals` |
| `list_runs`, `get_run` | `read` | `/api/v1/runs` |
| `append_run_event` | `content` | `POST /api/v1/runs/events` |

`create_briefing` and `update_briefing` additionally require `publish` when the
body sets `"publish": true`, and `interactive` when it sets
`"interactive": true`. `create_from_pattern` can request `publish` but never
creates interactive content. A missing scope is a JSON-RPC
`insufficient_scope` (`-32002`) error before the wrapped REST call.

## Draft and publish

A new briefing is a draft unless the request explicitly publishes it:

- `create_briefing` without `publish` stores a draft and needs only `content`.
  The draft is readable by the key that created it, by the owner, and by keys
  with an explicit grant. It is not part of the published library, so `library`
  does not reveal it.
- `create_briefing` with `"publish": true` publishes immediately. It needs
  `content` and `publish`.
- `publish_briefing` publishes an existing own item and needs `publish`; it does
  not need `content`. The REST surface also exposes unpublish and archive under
  the same scope.
- An update on a published item needs the `publish` scope as well as `content`.
  A content-only key that tries to rewrite a published item gets a `conflict`
  with code `publish_required` instead of silently unpublishing it.

Every write creates an immutable changeset. `update_briefing` accepts
`base_changeset_id` for compare-and-swap: a stale base returns a `conflict` with
the current changeset id. Publish and share actions can be gated by the
instance's approval policy; an `ask` policy returns `approval_required`, which
you resolve with a payload-bound approval and then retry the same request with
the `x-approval-id` header.

The REST example in this directory creates a draft:

```bash
cd examples/agent
APP_ORIGIN='https://portal.example.com' AGENT_KEY='...' ./curl-create-draft.sh
```

The equivalent MCP call is `tools/call` with name `create_briefing` and
arguments `{ "title": "...", "type": "report", "html": "<article ...>" }`. The
tool result carries the wrapped REST JSON in both `content[0].text` and
`structuredContent`.

## Errors and limits

| JSON-RPC code | Meaning |
|---|---|
| `-32001` | `unauthorized` — missing, malformed, unknown, expired, revoked or gate-closed key (HTTP `401`) |
| `-32002` | `insufficient_scope` — the key lacks a required scope |
| `-32003` | `operation_unavailable` — the wrapped REST operation is missing |
| `-32004` | `rate_limited` — the per-key budget is exhausted |
| `-32602` | invalid params, invalid tool arguments or unknown tool |
| `-32603` | internal error |
| `-32000` | method not allowed (`GET` / `DELETE`) |

Item-level failures from the wrapped REST call are tool errors (`isError: true`)
with the REST code preserved. Authentication failures are deliberately uniform:
absent, malformed, unknown, expired, revoked and gate-closed keys all look the
same.

Agent keys allow 60 requests/minute and 20 writes/minute. A tool call
authenticates twice, so the effective ceiling is about 30 tool calls/minute. A
write should send an `Idempotency-Key` header on the MCP POST; it is forwarded to
the wrapped REST call, so a retry returns the original result instead of writing
twice.

Body limits: MCP request 13 MiB, REST JSON 12 MiB, HTML content 8 MiB, decoded
asset about 8 MiB. On Vercel the platform's own 4.5 MB request-body limit applies
first to large asset uploads. `get_briefing` returns metadata and the changeset
manifest only; content is fetched through the REST content route.

## Related documents

- [`../../docs/mcp.md`](../../docs/mcp.md) — full MCP contract, tool schemas and
  error details.
- [`../../docs/architecture.md`](../../docs/architecture.md) — agent
  surface, changesets and content isolation.
- [`../../docs/deployment-vercel.md`](../../docs/deployment-vercel.md) — instance
  deployment, environment variables and setup.
- [`../../web/README.md`](../../web/README.md) — local development and the
  self-hosted stack.
