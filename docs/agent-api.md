# Agent API

The agent API is the scoped HTTP surface for automated clients. It stores and
serves briefing items, immutable changesets, assets, share links, patterns and
agent workflow records. The portal itself runs no model: an agent supplies the
HTML and metadata, and every write becomes a changeset the owner can inspect.

- Base URL: your deployment origin, for example `https://portal.example.com`.
- Transport: HTTPS, JSON request and response bodies.
- Authentication: `Authorization: Bearer <agent-key>` on every `/api/v1` route.
- Discovery: [`GET /api/openapi.json`](#discovery) returns the machine-readable
  contract for the routes implemented by the running instance.

Source of truth for scopes and route authorization: `web/lib/scopes.ts`. The
OpenAPI document is generated from the same operation matrix, so scope metadata
in the spec and behavior at runtime cannot drift silently.

## Authentication

Every agent request carries an agent key in a Bearer header:

```http
GET /api/v1/briefings HTTP/1.1
Host: portal.example.com
Authorization: Bearer <agent-key>
Accept: application/json
```

Keys are created by the owner in the portal. The plaintext key is shown once;
the database stores only its SHA-256 hash. Cookies and browser sessions are not
accepted on this surface.

An agent key is usable only when both halves of the agent-key gate are open:

1. the deployment environment enables agent keys (`AGENT_KEYS_ALLOWED`), and
2. the owner has opened the database-side gate in the portal.

A key also has an expiry and can be revoked. Authentication failures are
deliberately uniform: an absent, malformed, unknown, expired, revoked or
gate-closed key all return the same `401 unauthorized` response with
`WWW-Authenticate: Bearer realm="agent"`. The response never reveals which
check failed.

```json
{
  "error": {
    "code": "unauthorized",
    "message": "A valid agent key is required."
  }
}
```

Failed Bearer attempts are rate-limited per client address. Once that budget is
exhausted the caller receives `429 rate_limited` instead of another `401`.

## Scopes

Scopes are granted per key. They constrain what a key can do before item-level
authorization is applied.

| Scope | Grants |
|---|---|
| `read` | Read own items and explicitly granted items. Required on every key. |
| `library` | Read every published, non-tombstoned item in the library. |
| `content` | Create and update changesets on own items. |
| `assets` | Attach bundle files to own changesets. |
| `publish` | Publish, unpublish and archive own items. |
| `share` | Mint and revoke share links for own items. |
| `notify` | Reserved for notification emission; not exposed by a route yet. |
| `inbox` | Read the key inbox, create requests, reply, and use forms. |
| `interactive` | Create or read interactive, script-capable content. |

A new key's default selection is **`read`, `content`, `assets`, `inbox`**.
`read` is always added when a key is created, even if the request omits it.
An explicit empty selection normalizes to read-only rather than to the broader
default. The default key is therefore an ordinary authoring key, not a
publisher: it **cannot publish, unpublish, archive, share, read the whole
library, or create interactive content** until the owner explicitly grants the
corresponding scope.

`publish` is a standalone capability. A publish-only key does not need
`content`, and a content-only key cannot publish. The same separation applies to
`share` and `interactive`. A content write to an already published item by a
key without `publish` fails with `409 conflict` and reason `publish_required`
instead of silently removing the item from the library.

Some scopes are conditional on the request body:

| Operation | Base scope | Adds |
|---|---|---|
| Create or update a briefing | `content` | `interactive` if `interactive: true`; `publish` if `publish: true` |
| Create from a pattern | `content` | `publish` if `publish: true` |
| Create an answer with HTML | `content` | `interactive` when `html` is present; `publish` if `publish: true` |
| Read content of an interactive item | `read` | `interactive` |

### Item-level access

Route scopes are necessary but not sufficient. After the scope check, the target
item is checked:

- Agents read items they created plus items the owner explicitly granted to the
  key. The `library` scope adds published, non-tombstoned items.
- Agents write, publish, share and attach assets only to items their own key
  created. Content scope does not grant access to another key's item or to an
  owner-created item.
- Archived and tombstoned items are read-only or invisible as appropriate.
- An item outside the key's reach returns `404 not_found`, not a hint that it
  exists.
- Members can read published items and their own drafts; the owner sees
  everything. Members are not publishers in the current product model.

## Conventions

### Request and response bodies

All bodies are JSON. Send `Content-Type: application/json`. Parse errors,
unknown fields, invalid UUIDs and schema violations return
`400 invalid_request`.

Body limits are enforced before and while reading, not after buffering:

| Body | Limit |
|---|---|
| JSON request body | 12 MiB |
| Asset endpoint body (base64 envelope) | 11 MiB |
| Decoded asset file | 8 MiB |
| Briefing HTML | 8 MiB |

An oversized body returns `413 payload_too_large`. A short or absent
`Content-Length` does not bypass the limit; the stream is cancelled once the cap
is crossed.

### Pagination

List endpoints that support pagination accept `limit` and, where documented, a
`cursor`. `limit` is bounded by the route schema (typically 1–100); an
out-of-range value returns `400 invalid_request`. Briefing lists return:

```json
{
  "data": [],
  "nextCursor": null
}
```

Pass `nextCursor` back as the `cursor` query parameter. A `null` cursor means
the end of the result set. Other list endpoints return `{ "data": [...] }` and
may cap results without a cursor.

### Idempotency

Write routes in the OpenAPI document advertise an optional `Idempotency-Key`
header, up to 200 characters. The routes that honor it reserve the key, perform
the domain write and store the response in one transaction, so a crash or a
failed write leaves no partial state and can be retried safely.

- Replaying the same method, path and body with the same key returns the stored
  response and performs no second write.
- Reusing the key for a different request returns `409 conflict`.
- A key that is still in flight returns `409 conflict`; retry after the first
  request finishes.
- Stored responses are redacted and size-bounded. In particular, a share mint
  never stores or replays a plaintext token or `/a/<token>` URL.

`Idempotency-Key` is honored by briefing create/update, asset upload, publish,
unpublish, archive, rollback, pattern create and share minting. Other write
endpoints are documented as naturally idempotent only where they are.

### Rate limits

Rate limits are fixed-window counters stored in PostgreSQL, not in process
memory. Each authenticated request costs one request unit; a write method also
costs one write unit.

| Bucket | Limit | Window |
|---|---|---|
| Agent key requests | 60 | 60 seconds |
| Agent key writes | 20 | 60 seconds |
| Failed Bearer attempts per client address | 20 | 15 minutes |

A `429 rate_limited` response includes the request budget and retry delay:

```http
X-RateLimit-Limit: 60
X-RateLimit-Remaining: 0
X-RateLimit-Reset: 1767225600
Retry-After: 12
```

`X-RateLimit-Reset` is epoch seconds. There is no unlimited fallback when the
database is unavailable.

### Errors

Every error uses one envelope:

```json
{
  "error": {
    "code": "invalid_request",
    "message": "The request is not valid."
  }
}
```

| HTTP | `error.code` | Meaning |
|---|---|---|
| 400 | `invalid_request` | Malformed JSON, invalid field, UUID, cursor, limit or body cap |
| 401 | `unauthorized` | Missing, malformed, unknown, expired, revoked or gate-closed key |
| 403 | `insufficient_scope` | The key lacks a required scope, or the owner policy blocks the action |
| 403 | `approval_required` | The owner policy requires an approved request for this action |
| 403 | `gate_closed` | Agent keys are not enabled on this instance |
| 404 | `not_found` | The item, changeset, share, form, answer or run is outside the key's reach |
| 409 | `conflict` | State conflict; see the conflict reasons below |
| 413 | `payload_too_large` | The request body exceeds the route cap |
| 429 | `rate_limited` | The request or write budget is exhausted |
| 500 | `internal_error` | Unexpected failure. Details are not returned. |

A conflict carries a stable reason. Depending on the route it appears at
`error.reason` and at top level:

```json
{
  "error": {
    "code": "conflict",
    "message": "The base changeset is stale.",
    "reason": "base_mismatch"
  },
  "reason": "base_mismatch",
  "current": { "changesetId": "00000000-0000-0000-0000-000000000000" }
}
```

| Reason | Cause |
|---|---|
| `slug_conflict` | A briefing with that slug already exists |
| `base_mismatch` | `base_changeset_id` does not match the current changeset |
| `publish_required` | A content write would change an already published item |
| `archived` | The item is archived and read-only |
| `no_changeset` | The item has no changeset for this operation |
| `no_entry` | The item has no `index.html` entry document |
| `idempotency_mismatch` | The idempotency key was used for a different request |
| `idempotency_in_progress` | The idempotency reservation is still being processed |

Messages are human-readable and may become more specific; branch on `code`,
`reason` and `current`, not on prose.

## Changeset model

Every content write creates an immutable changeset. A changeset records a full
manifest of content-addressed files, a parent changeset, the acting key, and
optional provenance: `run_id`, `model`, `prompt_hash`, `pattern_slug` and
`pattern_version`. The item's `current_changeset_id` points at the latest
changeset. Earlier changesets remain readable at
`GET /api/v1/changesets/{id}`.

If Git projection is enabled, each changeset also has a `gitStatus` of
`pending`, `committed` or `failed`. Projection is asynchronous and off the read
path: a pending or failed projection does not block reading, editing or
publishing the item.

The normal sequence is:

1. `POST /api/v1/briefings` creates the item and its first changeset. The item
   is a draft unless `publish: true` is sent with the `publish` scope.
2. `PUT /api/v1/briefings/{slug}` writes a new changeset whose parent is the
   current one. Send `base_changeset_id` to make the write conditional: a stale
   base returns `409 base_mismatch` with the current id and writes nothing.
3. `POST /api/v1/briefings/{slug}/assets` adds or replaces one file in another
   new changeset. Assets cannot replace the entry document and cannot add HTML
   or CSS; use a content update for those.
4. `POST /api/v1/briefings/{slug}/publish` changes the item status to
   `published`. `unpublish` returns it to `draft`. `archive` marks it
   `archived` and read-only. These status changes do not create content
   changesets.
5. `POST /api/v1/briefings/{slug}/rollback` creates a **new** changeset that
   copies the target changeset's files. It does not edit or delete history.

An asset upload preserves the item's status: adding a file to a published item
does not unpublish it, but the key still needs `publish` to touch a published
item.

### Provenance

Writes may record optional provenance, which is stored on the changeset and
surfaced in changeset reads and Git projection:

| Field | Meaning | Bound |
|---|---|---|
| `run_id` | Caller-defined run or trace id | 200 characters |
| `model` | Model name or identifier | 120 characters |
| `prompt_hash` | Hash of the prompt or input that produced the content | 128 characters |
| `pattern_slug` | Source pattern, when the item came from a pattern | 120 characters |
| `pattern_version` | Source pattern version | Integer, 0–1,000,000 |

`run_id`, `model` and `prompt_hash` are accepted on briefing and pattern writes.
`pattern_slug` and `pattern_version` are normally set by
`POST /patterns/{slug}/create`; the pattern render route derives them from the
selected pattern instead of trusting the caller. Provenance is descriptive; it
does not grant access or change authorization.

## Endpoints

All routes below are under `/api/v1` and require Bearer authentication. The
scope column lists route scopes before conditional scopes.

### Briefings

| Method | Path | Scope | Purpose |
|---|---|---|---|
| `GET` | `/briefings` | `read` | List own and granted briefings |
| `POST` | `/briefings` | `content` | Create a briefing and first changeset |
| `GET` | `/briefings/{slug}` | `read` | Read metadata and current manifest |
| `PUT` | `/briefings/{slug}` | `content` | Create a new content changeset |
| `GET` | `/briefings/{slug}/content` | `read` | Mint a short-lived content URL |
| `POST` | `/briefings/{slug}/assets` | `assets` | Attach one bundle file |
| `POST` | `/briefings/{slug}/publish` | `publish` | Publish or keep published |
| `POST` | `/briefings/{slug}/unpublish` | `publish` | Return to draft |
| `POST` | `/briefings/{slug}/archive` | `publish` | Archive and revoke access |
| `POST` | `/briefings/{slug}/rollback` | `content` | Restore a changeset tree as a new changeset |

`GET /briefings` query parameters:

| Name | Type | Notes |
|---|---|---|
| `q` | string | Free-text search, max 200 characters |
| `limit` | integer | 1–100 |
| `cursor` | ISO timestamp | `nextCursor` from the previous page |

`POST /briefings` body:

| Field | Type | Notes |
|---|---|---|
| `title` | string | Required, 1–200 characters |
| `html` | string | Required, up to 8 MiB |
| `slug` | string | Optional, 1–80 characters; generated from the title otherwise |
| `summary` | string | Up to 2,000 characters |
| `type` | enum | `report`, `deck`, `diagram`, `tool`, `code-review`, `design-system`, `explainer`, `data`, `letter`, `answer`, `other` |
| `category` | string | Up to 200 characters |
| `tags` | string[] | Up to 20, each up to 40 characters |
| `theme` | string or null | Up to 40 characters |
| `interactive` | boolean | Requires `interactive` |
| `publish` | boolean | Requires `publish`; otherwise a draft |
| `honorSourceDate` | boolean | Optional, create-only source-date switch. Takes effect only when the item has a source write time; a create here has none, so the item starts at its arrival and `sourceDate` stays null |
| `run_id` | string | Optional provenance, up to 200 characters |
| `model` | string | Optional provenance, up to 120 characters |
| `prompt_hash` | string | Optional provenance, up to 128 characters |
| `pattern_slug` | string | Optional provenance, up to 120 characters |
| `pattern_version` | integer | Optional provenance, 0 or greater |

`PUT /briefings/{slug}` accepts the same fields except `slug`, plus
`base_changeset_id` (UUID or null) for compare-and-swap. It does not accept
`honorSourceDate`: an update that sends it is ignored and the stored switch does
not change. `title` and `html` are required; this is a full content replacement,
not a patch. Sending `publish: true` on a draft publishes it in the same
operation if the key has `publish`.

A briefing read returns metadata and the current manifest, not HTML bytes:

```json
{
  "data": {
    "id": "00000000-0000-0000-0000-000000000000",
    "slug": "quarterly-review",
    "title": "Quarterly review",
    "summary": "A short summary.",
    "type": "report",
    "status": "draft",
    "interactive": false,
    "currentChangesetId": "11111111-1111-1111-1111-111111111111",
    "activityAt": "2026-12-05T09:00:00.000Z",
    "sourceDate": null,
    "honorSourceDate": false,
    "files": []
  }
}
```

The read exposes the activity key as `activityAt`, the recorded source write
time as `sourceDate`, and the per-item switch as `honorSourceDate`. List
entries use the same record. `sourceDate` is set when the switch was honoured
and the item has a source write time. A later content change can move
`activityAt`; `sourceDate` does not move, and turning the switch off clears it.

`PUT` returns `200`; `POST` returns `201`.

#### Content URL

`GET /briefings/{slug}/content` mints a ten-minute URL for the current
changeset:

```json
{
  "data": {
    "token": "<content-token>",
    "mode": "static",
    "entryPath": "index.html",
    "url": "https://content.example.com/c/<content-token>/index.html",
    "expiresInSeconds": 600
  }
}
```

The content origin serves the bundle outside the app origin. For an interactive
item the key also needs the `interactive` scope; a read-only key cannot mint a
script-capable content URL. An archived item or an item without an entry
document returns `409 conflict`.

#### Assets

`POST /briefings/{slug}/assets` body:

| Field | Type | Notes |
|---|---|---|
| `path` | string | Required bundle-relative path, max 500 characters |
| `content_base64` | string | Required base64 bytes; decoded file up to 8 MiB |
| `content_type` | string | Optional MIME type, max 120 characters |
| `base_changeset_id` | UUID or null | Optional compare-and-swap |
| provenance fields | | Same bounds as briefing writes |

The response contains the new changeset id and file metadata. The path cannot be
absolute, contain `..`, backslashes, control characters or duplicate/case-folded
collisions, and cannot target the entry document or add HTML/CSS.

### Lifecycle

| Operation | Result |
|---|---|
| Publish | Item status becomes `published`. Publishing an already published item is a no-op that keeps it live. |
| Unpublish | Item status becomes `draft`; content tokens and share links are revoked immediately. |
| Archive | Item status becomes `archived`; content tokens and share links are revoked; further writes return `409 archived`. |
| Rollback | Creates a new changeset copying the target changeset's files, revokes content tokens, and moves `current_changeset_id` to the new changeset. |

Rollback body:

```json
{
  "changeset_id": "22222222-2222-2222-2222-222222222222",
  "base_changeset_id": "33333333-3333-3333-3333-333333333333"
}
```

`changeset_id` must belong to the same item, otherwise `404 not_found`.
`base_changeset_id` is optional compare-and-swap. Rolling back a published item
also requires `publish`, because it changes the live item; a content-only key
receives `409 publish_required`. The response is the new changeset id and slug.
Rollback never rewrites Git history; the Git projection worker records the new
changeset as a forward commit.

### Changesets

`GET /changesets/{id}` returns metadata, manifest files, blocks and provenance:

```json
{
  "data": {
    "id": "11111111-1111-1111-1111-111111111111",
    "itemId": "00000000-0000-0000-0000-000000000000",
    "slug": "quarterly-review",
    "parentId": null,
    "agentKeyId": "44444444-4444-4444-4444-444444444444",
    "message": "Create briefing",
    "files": [],
    "blocks": [],
    "gitCommit": null,
    "gitStatus": "pending",
    "runId": null,
    "model": null,
    "promptHash": null,
    "patternSlug": null,
    "patternVersion": null,
    "createdAt": "2026-01-01T00:00:00.000Z"
  }
}
```

A changeset outside the key's reach returns `404 not_found`.

### Shares

| Method | Path | Scope | Purpose |
|---|---|---|---|
| `POST` | `/briefings/{slug}/share` | `share` | Mint a share link for an own item |
| `GET` | `/briefings/{slug}/shares` | `read` | List this key's shares for an own item |
| `DELETE` | `/briefings/{slug}/shares/{shareId}` | `share` | Revoke one of this key's shares |

Mint body is optional:

```json
{ "days": 14 }
```

`days` is 1–90; the default is 14. The first response returns the plaintext
token and absolute URL exactly once:

```json
{
  "data": {
    "shareId": "55555555-5555-5555-5555-555555555555",
    "itemId": "00000000-0000-0000-0000-000000000000",
    "token": "<share-token>",
    "url": "https://portal.example.com/a/<share-token>",
    "expiresAt": "2026-01-15T00:00:00.000Z"
  }
}
```

An idempotent replay returns metadata only, with `link: "redacted"`. The
plaintext token and URL are never persisted for replay. Mint a fresh link with a
new `Idempotency-Key` if the original URL was lost.

Listing returns share metadata and access counters but never token hashes.
Revocation returns `{ "data": { "shareId": "...", "revoked": true } }`. A share
belonging to another key or item returns `404 not_found`.

### Patterns

| Method | Path | Scope | Purpose |
|---|---|---|---|
| `GET` | `/patterns` | `read` | List public patterns with manifests |
| `GET` | `/patterns/{slug}` | `read` | Get one public pattern and its files |
| `POST` | `/patterns/{slug}/create` | `content` | Render a pattern into a new briefing |

Create body:

| Field | Type | Notes |
|---|---|---|
| `title` | string | Required, 1–200 characters |
| `slug` | string | Optional, 1–80 characters |
| `summary` | string | Up to 2,000 characters |
| `category` | string | Up to 200 characters |
| `tags` | string[] | Up to 20, each up to 40 characters |
| `theme` | string or null | Up to 40 characters; must be a known theme |
| `slots` | object | Slot name to string, key up to 80 characters, value up to 20,000 characters |
| `publish` | boolean | Requires `publish`; otherwise a draft |
| `run_id`, `model`, `prompt_hash` | provenance | Same bounds as briefing writes |

The pattern slug and version come from the selected pattern; they are not
caller-supplied. Pattern-created items are static, so `interactive` is not
accepted. The response includes the new briefing, its changeset id and the
recorded pattern provenance. An unknown pattern returns `404 not_found`; a
pattern with no runnable template returns `409 conflict`.

### Approvals

Approval requests let the owner review a specific action before it executes.
Each key has a per-action policy: `auto`, `ask` or `blocked`. Actions are
`create_draft`, `update`, `publish`, `share`, `interactive` and `external`.
`external` covers replying to a human request. Policy can only narrow a
capability the key already has through its scopes.

| Action | Scope the key must already hold |
|---|---|
| `create_draft`, `update` | `content` |
| `publish` | `publish` |
| `share`, `external` | `share` |
| `interactive` | `interactive` |

| Method | Path | Scope | Purpose |
|---|---|---|---|
| `GET` | `/approvals` | authenticated key | List this key's approval requests |
| `POST` | `/approvals` | authenticated key | Create a payload-bound approval request |
| `DELETE` | `/approvals/{id}` | authenticated key | Cancel a pending request |

`GET /approvals` accepts `status` (`pending`, `approved`, `denied`,
`cancelled`, `expired`) and `limit` (1–200).

`POST /approvals` body:

| Field | Type | Notes |
|---|---|---|
| `action` | enum | `create_draft`, `update`, `publish`, `share`, `interactive`, `external` |
| `resource_type` | string | Required, 1–64 characters |
| `resource_id` | UUID | Required; must match the item or request in `path` when the path names one |
| `method` | enum | `POST`, `PUT`, `PATCH`, `DELETE` |
| `path` | string | Must start with `/api/v1/` |
| `payload_hash` | string | SHA-256 hex digest of the exact retry payload |
| `expires_in_seconds` | integer | Optional, 60–2,592,000 seconds |

The payload hash is:

```text
sha256(METHOD + "\n" + pathname + "\n" + rawBodyBytes)
```

Use uppercase method, the pathname without a query string, and the exact bytes
that will be sent on the retry. The server recomputes the hash before consuming
the request.

Create the approval request, wait for the owner to approve it, then retry the
same method, path and body with `X-Approval-Id: <approval-id>`. A create or
update body that also publishes or enables interactive mode may need
`X-Approval-Publish-Id` or `X-Approval-Interactive-Id` when that action's
policy is `ask`.

Approval requests are single-use and bound to one payload. An `ask` action
without a matching approval returns `403 approval_required`; a `blocked` action
returns `403 insufficient_scope`. A failed write does not consume the approval.

### Forms

Forms collect structured clarification from the owner. Field types are
deliberately small: `text`, `select` and `checkbox`.

| Method | Path | Scope | Purpose |
|---|---|---|---|
| `GET` | `/forms` | `inbox` | List this key's forms |
| `GET` | `/forms/{id}` | `inbox` | Read one form and its owner answer |
| `POST` | `/forms` | `inbox` | Ask the owner a structured question |

`GET /forms` accepts `status` (`pending`, `answered`, `cancelled`) and `limit`
(1–100, default 50).

`POST /forms` body:

| Field | Type | Notes |
|---|---|---|
| `title` | string | Required, 1–200 characters |
| `prompt` | string | Required, 1–4,000 characters |
| `fields` | array | 1–8 fields, unique keys |
| `run_id` | string | Optional, up to 200 characters |

Each field has `key` (lowercase identifier, max 40 characters), `label` (max 160
characters), `type` (`text`, `select`, `checkbox`), `required` (boolean, default
false) and, for `select` only, `options` (1–20 strings, each max 160
characters). A form is answered by the owner in the portal; the answer is
available in `GET /forms/{id}`.

### Answers

Answers are durable text plus citations, not a chat transcript. They may also
carry an optional interactive artifact.

| Method | Path | Scope | Purpose |
|---|---|---|---|
| `GET` | `/answers` | `read` | List this key's answers |
| `GET` | `/answers/{id}` | `read` | Read one answer |
| `POST` | `/answers` | `content` | Store an answer and citations |

`POST /answers` body:

| Field | Type | Notes |
|---|---|---|
| `question` | string | Required, 1–4,000 characters |
| `answer` | string | Required, 1–20,000 characters |
| `citations` | array | Up to 20, each `{ slug, block_id?, quote? }` |
| `html` | string | Optional interactive artifact, up to 8 MiB |
| `title` | string | Optional, 1–200 characters |
| `publish` | boolean | Requires `publish` |
| `run_id`, `model` | provenance | Same bounds as briefing writes |

Citations must reference items the key can read; an unreadable slug returns
`400 invalid_request`. When `html` is present the answer creates an ordinary
interactive briefing item, so the key needs `interactive`; a `publish: true`
also needs `publish`. The answer row stores the item id and slug.

### Runs

Runs are an append-only activity log scoped to the key.

| Method | Path | Scope | Purpose |
|---|---|---|---|
| `GET` | `/runs` | `read` | List recent runs |
| `GET` | `/runs/{runId}` | `read` | Read one run's events |
| `POST` | `/runs/events` | `content` | Append one event |

`GET /runs` accepts `limit` 1–100. `POST /runs/events` body:

| Field | Type | Notes |
|---|---|---|
| `run_id` | string | Required, 1–200 characters |
| `kind` | enum | `started`, `step`, `draft`, `approval`, `completed`, `failed`, `message` |
| `item_id` | UUID or null | Optional related item |
| `message` | string | Optional, up to 4,000 characters |
| `payload` | object | Optional structured detail |

The response is the appended event with id, key, run id, kind, item, message,
payload and timestamp. Events are append-only; there is no update or delete
route.

### Inbox and requests

| Method | Path | Scope | Purpose |
|---|---|---|---|
| `GET` | `/inbox` | `inbox` | List this key's inbox events, newest first |
| `POST` | `/inbox/{id}/ack` | `inbox` | Mark one event read and handled |
| `GET` | `/requests` | `inbox` | List this key's human requests |
| `POST` | `/requests` | `inbox` | Queue a request for this key |
| `POST` | `/requests/{id}/reply` | `inbox` | Reply to a request |

`GET /inbox` accepts `limit` 1–100 (default 50). Events include item and request
metadata so a client can follow the referenced item after acknowledgement.

`POST /inbox/{id}/ack` is idempotent: repeated calls keep the original
`read_at` and `handled_at` timestamps.

`POST /requests` body:

| Field | Type | Notes |
|---|---|---|
| `prompt` | string | Required, 10–4,000 characters |
| `pattern_id` | UUID or null | Optional pattern reference |
| `pattern_slug` | string | Optional public pattern slug, max 120 characters |
| `theme` | string or null | Optional theme, max 40 characters |

The request is scoped to the authenticated key; `pattern_slug` must resolve to a
public pattern or the route returns `400 invalid_request`. A new request starts
with status `open` and also creates an inbox event. The owner sees it in the
portal and the key can poll `GET /requests`.

`POST /requests/{id}/reply` body:

| Field | Type | Notes |
|---|---|---|
| `status` | enum | `accepted`, `done`, `declined` |
| `message` | string | Optional, up to 2,000 characters |

`done` and `declined` complete the request. A message is also recorded as a
system inbox event. Replying may require an `external` approval depending on the
key policy.

### Notifications

A `notify` scope and a planned `POST /notifications` operation exist in the
scope matrix, but the route is not implemented in this release. It is therefore
absent from the OpenAPI paths and returns `404` if called. Do not depend on it.

## Discovery

`GET /api/openapi.json` returns OpenAPI 3.1.0 for the implemented agent routes.
It does not require authentication.

```bash
curl -sS https://portal.example.com/api/openapi.json | jq '.paths | keys[]'
```

The document includes:

- `servers[0].url` set to the instance's configured app origin;
- a `bearerAuth` HTTP bearer security scheme applied to every operation;
- `operationId` values derived from the operation names, with dots replaced by
  underscores (for example `briefings_create`);
- `x-required-scopes` and, where relevant, `x-conditional-scopes` on each
  operation;
- the `Idempotency-Key` header parameter on write methods;
- request bodies, success schemas and the shared error/conflict schemas.

The OpenAPI paths are generated from the same implemented-operation set that
`web/lib/scopes.ts` exports, so the document is the best way for a client to
discover exactly what the running version exposes.

## End-to-end example

Create a draft, revise it with compare-and-swap, publish it with a key that has
the `publish` scope, and mint a content URL:

```bash
BASE=https://portal.example.com
KEY=<agent-key>

# 1. Create a draft. Returns the item and its first changeset id.
curl -sS -X POST "$BASE/api/v1/briefings" \
  -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: create-quarterly-review-1' \
  -d '{
    "title": "Quarterly review",
    "html": "<!doctype html><html><body><h1>Quarterly review</h1></body></html>",
    "type": "report"
  }'

# 2. Write a new changeset only if the current one is still the base.
curl -sS -X PUT "$BASE/api/v1/briefings/quarterly-review" \
  -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: update-quarterly-review-1' \
  -d '{
    "title": "Quarterly review",
    "html": "<!doctype html><html><body><h1>Quarterly review</h1><p>Final.</p></body></html>",
    "base_changeset_id": "<current-changeset-id>"
  }'

# 3. Publish. This key must have the publish scope; content alone is not enough.
curl -sS -X POST "$BASE/api/v1/briefings/quarterly-review/publish" \
  -H "Authorization: Bearer $KEY" \
  -H 'Idempotency-Key: publish-quarterly-review-1'

# 4. Mint a ten-minute content URL.
curl -sS "$BASE/api/v1/briefings/quarterly-review/content" \
  -H "Authorization: Bearer $KEY"
```

If the key's policy is `ask` for publishing, step 3 first needs an approval
request and an `X-Approval-Id` header on the retry. See
[Approvals](#approvals).

## Related documents

- [MCP server](mcp.md) — the stateless MCP wrapper over this API.
- [Git projection](git-projection.md) — optional changeset commits to Git.
- [Patterns](patterns.md) — the pattern package and create-from-pattern flow.
- [Security](security.md) — key storage, scope boundaries, and rate limits.
- [Architecture](architecture.md) — how the app, database, storage and content
  origin fit together.
