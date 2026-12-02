# Security model

Briefing Portal stores documents produced by agents and serves their original
HTML, assets and interactive artifacts. The central security decision is that
agent-authored active content is untrusted. Agent-authored HTML, SVG and scripts
never execute with the app session or another origin's authority; they are
reachable only through short-lived capabilities minted after an access check.
PDFs have one narrow same-origin reader route and are restricted to
`application/pdf`, so that route cannot serve active markup.

This document describes the implemented controls. The schema is in
[Data model](data-model.md); the exact origin contract is in
[Content isolation](content-isolation.md). Code references are to `web/` and
`db/migrations/`.

## Reporting a vulnerability

Use GitHub's private vulnerability reporting for the repository:

<https://github.com/harbor-initiative/briefing-portal/security/advisories/new>

Do not include exploit details, real share links, agent keys, session cookies or
private briefing content in a public issue. If private reporting is unavailable,
open a minimal public issue asking the maintainers to establish a private
channel, without technical details. This is a community-supported project;
there is no guaranteed response time.

## Threat model

| Asset | Adversary or failure | Primary control |
|---|---|---|
| Session and account data | Network attacker; account takeover | TLS, host-only `HttpOnly` session cookie, database sessions, magic-link admission policy, passkey verification, rate limits |
| Briefing bytes | Malicious or compromised agent-authored HTML | Separate cookieless content origin, opaque-origin sandbox, CSP, static sanitizer, exact manifest allowlist |
| Other items | Cross-item token or path probing | Token bound to item, changeset and mode; exact manifest path; uniform 404 |
| Share links | Link leakage; preview spending; replay | SHA-256 storage, expiry, revocation, explicit POST open, single-use spend once, 24-hour proof-bound refresh |
| Agent API | Stolen key; over-broad agent; key enumeration | Two-part gate, scoped keys, per-key/route authorization, rate limits, uniform 401, revocation cascades |
| Database | App compromise trying to bypass RLS | Dedicated `app_runtime` role, forced RLS, no superuser/BYPASSRLS, startup role assertion |
| Secrets | Leak through logs, responses or backups | Environment-only secrets, hashed bearer material, redacted idempotency replay, no public storage |
| Audit trail | Repudiation; IP/email leakage | Database audit rows, hashed rate-limit identifiers, 90-day retention |

Out of scope for this document: a compromised host or hypervisor, a database
superuser, a malicious operator who can read backups, and denial of service
against the hosting provider. Those are deployment trust boundaries, not
application controls.

## Database roles and RLS

The app never connects with a role that can ignore row-level security.
`web/lib/db.ts` checks the live PostgreSQL session for `rolsuper`,
`rolbypassrls`, membership in `service_role`, and ownership of `items`. If any is
true, the app refuses to serve queries.

The roles are:

- `app_runtime` — login role used by the app pool. It is `NOINHERIT`, a member
  of `anon` and `authenticated`, and is not a member of `ingest_runtime`.
- `anon` / `authenticated` — non-login request roles selected per transaction.
- `auth_runtime` — Auth.js adapter and setup only; it can read and write auth
  records and the settings keys setup needs.
- `ingest_runtime` — BYPASSRLS worker that owns the `SECURITY DEFINER`
  functions.
- `migrator` — schema migration role. It is a member of `ingest_runtime` so it
  can reassign definer ownership during migrations.
- `service_role` and `schema_owner` — reserved non-login roles; the app does not
  use them.

Every tenant table has `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL
SECURITY`. A table owner is therefore still filtered, which is why the definer
functions are owned by the BYPASSRLS worker rather than the migration role.
Anonymous callers reach shares and content tokens only through narrowly granted
definer functions; they have no direct table access to token hashes.

The access predicates are:

- Owner: all items and all owner surfaces.
- Active member: published, non-tombstoned items, plus items they created.
- Live agent key: items it created, plus explicit `agent_key_grants`, plus
  published, non-tombstoned items when the key has the `library` scope.
- Suspended user: no session and no identity; treated as anonymous.

Route-level scope checks are separate from row-level reach. A scope miss returns
`403 insufficient_scope`; a target outside the principal's reach returns
`404 not_found`. The database policy remains the final authority even if a route
check is wrong.

## Authentication

Auth.js v5 with the PostgreSQL adapter provides database sessions. A user
signs in with a Resend magic link or a previously registered WebAuthn passkey;
the magic link remains the fallback. Demo mode, available only outside
production, creates the owner session directly after setup. Sessions have a
30-day maximum age and a one-hour update age. The session cookie is:

- `HttpOnly`, `SameSite=Lax`, `Path=/`.
- `Secure` and named with the `__Host-` prefix when the app origin is HTTPS.
- Host-only: no `Domain` attribute. The content hostname never receives it.

Magic-link admission is checked before a link is sent and again when it is
used:

- An existing user is admitted only when `status = 'active'`.
- A new address is refused if its domain is a known consumer mailbox domain,
  unless demo mode is enabled outside production.
- Otherwise the exact address may be in `allowed_emails`, or its domain must
  match `allowed_email_domain`.
- A suspended user's `getSessionAndUser()` result is discarded and their
  sessions are deleted.

Passkeys are registered from an authenticated account. Registration and
authentication challenges live only in auth-runtime tables, expire after five
minutes, and are deleted when consumed, so a challenge cannot be replayed. The
verifier checks the challenge, expected origin, relying-party ID and stored
credential counter server-side. A passkey sign-in creates the same database
session and host-only cookie as a magic link, and a suspended account is
refused.

Email addresses are normalized by one strict parser: printable ASCII only, one
`@`, a valid domain, no quoted local parts, commas or semicolons, and no
fullwidth `@` homoglyphs. This prevents one address from being admitted and a
different mailbox from being resolved downstream.

Rate limits are fixed-window counters in PostgreSQL. The database receives only
hashes, never raw emails or IP addresses.

| Bucket | Limit |
|---|---|
| Login attempts per address | 5 per hour |
| Login attempts per IP | 20 per hour |
| Failed bearer attempts per IP | 20 per 15 minutes |
| Agent requests per key | 60 per minute |
| Agent writes per key | 20 per minute |
| Setup attempts per IP | 5 per 15 minutes |

A limiter outage fails closed for login and setup where the code requires a
decision. The bearer-failure limiter does not turn a failed authentication into
a 500; it adds a 429 after the budget is spent without revealing whether a key
exists.

## Sessions and CSRF

The share page submits its open action as a `POST` form. The refresh route
additionally requires a host-only `HttpOnly` cookie, so a cross-site form cannot
send it; that is the CSRF control for refresh. The application does not accept a
content token from a query parameter for share refresh.

The content origin is cookieless. It does not initialize Auth.js, read the app
session, set `Set-Cookie`, or return CORS credentials. A request carrying an app
cookie to the content host is ignored.

## Agent keys

An agent key authenticates the REST API and MCP surface. It is a bearer secret
with the form `bp_<base64url>`, generated from 32 random bytes. Only its SHA-256
is stored. The plaintext is shown once at creation and is never returned again.

### Two-part gate

Agent keys are closed by default. A key is usable only when both halves are
open:

1. `AGENT_KEYS_ALLOWED` is a truthy deploy-time value (`1`, `true`, `yes`, `on`).
2. The database setting `agent_keys_enabled` is JSON `true`, which also requires
   setup to be complete.

Either half alone leaves the key surface closed. Key creation is refused by the
application and by a database insert trigger while the gate is closed. Closing
the gate revokes every agent-created share and its content tokens in the same
transaction. The owner opens the database half explicitly; the environment flag
is an operator decision.

### Scopes

| Scope | Authority |
|---|---|
| `read` | Read own items and explicitly granted items. Baseline for every key. |
| `library` | Read every published, non-tombstoned item. |
| `content` | Create and update changesets on own items. |
| `assets` | Attach bundle files to own changesets. |
| `publish` | Publish, unpublish and archive own items. |
| `share` | Mint share links for own items. |
| `notify` | Emit notification events for the owning account. |
| `inbox` | Read the key inbox and reply to human requests. |
| `interactive` | Create or read interactive, script-capable content. |

Scopes are necessary but not sufficient: the key must also own the item or hold
a grant. An agent cannot forge `created_by`, move ownership, clear a tombstone,
create an explicit fork, or publish without the `publish` scope. A publish-only
key can change lifecycle fields but not content fields. A key without
`interactive` cannot mint an interactive content token even for an item it owns.

### Rate limits, idempotency and audit

Every request spends the per-key request budget; writes also spend the tighter
write budget. A malformed, unknown, expired, revoked or gate-closed key returns
the same 401 body and `WWW-Authenticate: Bearer realm="agent"`. A missing key
never reveals whether the gate is open.

Write routes accept `Idempotency-Key`. Reservations, the domain write and the
stored response commit atomically. A replay of the same method, path and body
returns the stored response; a different body with the same key is a conflict.
Stored responses are redacted: a share replay never returns the plaintext token
or the `/a/<token>` URL.

Key creation, revocation, gate changes and significant content actions write
`access_log` rows. Audit rows carry an actor and channel; raw IPs are not stored.

## Share links

A share link is a bearer credential for one item, not for the library. Tokens
are generated from two random UUIDs (64 hex characters), and only the SHA-256
hash is stored. The link lives at `/a/<token>` on the app origin.

- `scope` is constrained to `item`; folder sharing is not implemented.
- Expiry is bounded to 1–90 days; the default is 14 days.
- A share may be single-use.
- A share is rendered only for a published, non-tombstoned item.
- Metadata reads (`app_share_target`, `app_share_files`, `app_share_state`) are
  inert: no spend, no counter, no audit row.
- The explicit open is a `POST` to the app route. It spends a single-use link
  exactly once, records `opened_at`, and mints a 10-minute content token.
- A `GET`, `HEAD`, preview or crawler cannot spend the link, and a
  double-submitted open cannot spend it twice; the open endpoint is
  method-restricted.
- The content token is stored in a host-only, `HttpOnly`, `SameSite=Lax` cookie
  named `bp_content_<hash-prefix>`. Its value includes the token expiry and the
  token. The cookie lives for the 24-hour proof window, while the token itself
  expires after ten minutes.
- A refresh endpoint can mint a new ten-minute token without re-spending the
  share, but only when the browser presents a previously issued content token
  whose hash is still a matching row for that share. A revoked row never counts;
  an expired row remains proof for 24 hours. The shape of the cookie alone is
  not accepted.
- Revoking a share revokes its content tokens. Expiring a share does the same
  through cleanup. Revoking or deleting the creating agent key revokes its
  shares and tokens.

The content token, not the share token, is what reaches the content host. The
share token never appears in a content-origin URL.

## Content capability tokens

A content token is an opaque bearer capability for one item, one changeset and
one mode. It is generated from 32 random bytes as unpadded base64url and stored
only as a SHA-256 hash.

Minting is a database decision:

- The item must exist, not be tombstoned, and have a current changeset.
- The requested mode must match `items.interactive`.
- A published item is readable by an authorized member or agent; a draft requires
  owner/write/read authority for a preview.
- An agent key needs the `interactive` scope for interactive mode.
- A share mint requires a live share for the same item, a live creating key, and
  a published item, and spends a single-use share at most once.

Resolution checks, in SQL:

- `revoked_at is null` and `expires_at > now()`.
- The item is published, or a draft token was minted by a user/agent for preview.
- `items.current_changeset_id = token.changeset_id`.
- `token.mode` equals the mode implied by `items.interactive`.
- The share row is live when `share_id` is set.
- The requested path is an exact manifest entry, not a directory or storage key.

Any failure returns no row, and the route returns the same 404 body for every
failure. Tokens are never reused across items or changesets. Unpublish, archive,
delete and rollback invalidate affected tokens. Cleanup removes expired token
rows after the 24-hour proof window.

## Content isolation and CSP

All original HTML, including static documents, is served from the content origin,
never from an app path such as `/content/...`. Interactive content is allowed to
run scripts only on that origin, inside an opaque-origin sandbox. Static content
is sanitized and served without scripts. The app CSP frames only the exact
content origin and never `'self'`.

PDF is the one same-origin exception. The app-origin `/api/pdf/<token>/<path>`
route resolves the same content token and streams only `application/pdf`; a
manifest entry of any other type is the uniform 404. It sets no cookie and no
CORS header, returns `Content-Disposition: inline` with `nosniff`,
`no-referrer` and `private, no-store`, and remains covered by the app-origin CSP
from the proxy. It cannot serve HTML, XHTML or SVG, so it does not create a
second active-content origin.

The implementation:

- Rejects every non-`GET`/`HEAD` content method with the uniform 404.
- Requires the exact content `Host`, a token matching
  `[A-Za-z0-9_-]{16,128}`, and a non-empty path.
- Rejects traversal, NUL bytes, absolute paths, empty segments and
  over-encoded traversal.
- Serves only exact manifest entries; a raw blob key in the URL has no meaning.
- Sets `Content-Security-Policy`, `Referrer-Policy: no-referrer`,
  `X-Content-Type-Options: nosniff` and `Cache-Control: private, no-store` on
  content responses. No response sets a cookie.
- Allows `Access-Control-Allow-Origin: *` only on non-document assets (CSS,
  JavaScript, fonts, images, audio, video). HTML, XHTML, SVG, JSON, text,
  Markdown, CSV and PDF never receive it.
- Treats HTML, XHTML and SVG as documents, sanitizes static documents with a
  real parser, and refuses to serve an unknown MIME type inline.
- Caps buffered documents at 4,500,000 bytes and returns an explicit 413 rather
  than truncating.

The exact CSP strings, header behavior, URL rewriting, range behavior and share
flow are in [Content isolation](content-isolation.md). Those details are part of
the security boundary, not implementation trivia.

## Secret handling

- `AUTH_SECRET`, `INSTANCE_SETUP_TOKEN`, `CRON_SECRET`, database passwords,
  `AUTH_RESEND_KEY` and `BLOB_READ_WRITE_TOKEN` come from the environment. They
  are not stored in the database or returned by an API.
- Production startup rejects missing values, shipped placeholders, secrets
  shorter than 32 characters, low-diversity secrets, non-HTTPS origins, origins
  with a path/query/fragment or credentials, `AUTH_URL` different from
  `APP_ORIGIN`, and app/content origins on the same hostname or registrable
  domain. Error messages name variables, not values.
- `AUTH_SECRET` signs Auth.js material. Rotating it invalidates existing
  sessions. `INSTANCE_SETUP_TOKEN` is a one-time capability; remove it after
  setup.
- `CRON_SECRET` is compared in constant time after hashing both sides. A missing
  secret makes cron routes fail closed.
- Agent keys and share tokens are stored only as SHA-256 hashes. Content tokens
  are stored the same way. The plaintext is returned once and never replayed.
- Idempotency replay bodies are redacted. The share route stores only
  `shareId`, `itemId`, `expiresAt` and a `link: "redacted"` marker; the token and
  URL are not persisted for replay.
- Rate-limit keys are hashed by the application, hashed again inside the
  definer function, and stored only as 64-character digests. The audit log
  stores a hashed IP where an address is needed, not a raw address.
- Storage is private. A storage key is not an authorization token. The content
  route reads through `token → item → changeset → manifest` and never resolves a
  request path directly to a blob.

## Operator responsibilities

The application cannot protect against a host that is already compromised or an
operator who gives the app a superuser DSN. Deployment must:

- Use distinct, high-entropy secrets per instance and rotate the shipped
  development values.
- Give the app only `app_runtime`; keep `auth_runtime`, `migrator` and
  `ingest_runtime` credentials in their intended services.
- Terminate TLS and forward the correct `Host`; both hosts stay on HTTPS in
  production.
- Keep the database and blob store private.
- Back up the database and content blobs together, and restore both.
- Remove `INSTANCE_SETUP_TOKEN` after setup and keep the agent gate closed until
  the operator is ready to expose the agent surface.
- Review any new CSP allowance, CORS allowance, scope or RLS policy as a
  security change, not a convenience change.
