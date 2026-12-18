# Architecture

Briefing Portal is a self-hosted library for agent output: briefings, reports,
dashboards, diagrams and other generated documents. It is a single web
application with one PostgreSQL schema, one content-origin contract and two
first-class deployment targets. One deployment serves one client instance; the
product does not implement shared multi-tenancy.

The implementation lives in `web/`; the database contract lives in
`db/migrations/` and `db/bootstrap.sql`. This document describes the shape of
the running system. The exact tables and roles are in
[Data model](data-model.md), the security controls are in
[Security](security.md), and the origin boundary is in
[Content isolation](content-isolation.md).

## System shape

```mermaid
flowchart LR
  user[Browser] -->|app requests| app[Next.js app]
  user -->|share link| app
  agent[Agent] -->|REST or MCP| app
  app --> db[(PostgreSQL)]
  app --> storage[(Private object storage or local disk)]
  app --> mail[Resend]
  app --> content[Same app, content host]
  user -->|/c token| content
  content --> db
  content --> storage
```

The app host owns identity, navigation, metadata, search, notes, share links and
the reader shell. A second hostname, the content origin, serves only
token-scoped bundle bytes. Both hosts resolve to the same Next.js application in
the reference deployment; routing is by `Host`, not by a second codebase.

There is no separate frontend service, API gateway, search cluster or queue.
Background work is limited to scheduled cleanup and Git projection.

## Runtime stack

| Layer | Implementation | Consequence |
|---|---|---|
| Web framework | Next.js App Router with React Server Components and TypeScript | Server-rendered pages; one portable Node runtime |
| Database | PostgreSQL | One schema and SQL dialect for self-hosting or managed Postgres |
| Database access | `pg` (node-postgres) with raw SQL | Access predicates stay in SQL and RLS, not an ORM |
| Authentication | Auth.js v5 with PostgreSQL adapter and database sessions | Magic-link or passkey sign-in; server-revocable sessions |
| Storage | `local` filesystem or private `vercel-blob` | One storage interface, no public bucket |
| Email | Resend | Magic links; optional digest |
| Scheduled work | Vercel Cron or the compose `cron` sidecar | Daily cleanup, optional digest/Git projection; health probe on demand |
| Agent API | REST under `/api/v1`, described by OpenAPI | Idempotent, scoped writes; thin MCP wrapper |
| Content isolation | Separate cookieless origin plus short-lived capability tokens | Agent HTML never shares the app session |

Versions are pinned in the application manifests. The architecture does not
depend on a specific hosting plan; the operator supplies the database, storage,
mail credentials and DNS.

## Request planes

### App session requests

1. `web/proxy.ts` checks the `Host` header. On the app host it applies the app
   Content Security Policy and security headers; it never sends app requests to
   the content route.
2. Auth.js resolves a database session from the host-only session cookie. A
   suspended user is refused and their session rows are removed.
3. The page or route opens a database transaction through `withUser()`. The
   transaction sets `app.user_id`, selects the `authenticated` role when a user
   is present (otherwise `anon`), and executes SQL under row-level security.
4. The app reads items, changesets and reader state, or mutates them subject to
   the RLS policies. HTML, XHTML and SVG bundle bytes are not served from the
   app origin. PDFs are the narrow exception: an app-origin route streams only
   `application/pdf` for a live content token, because browser PDF viewers
   commonly refuse the content origin's sandbox CSP.

### Content-origin requests

1. A request to `https://<content-host>/c/<token>/<path>` reaches the content
   route. The proxy and the route both require the exact content hostname; any
   other path on that host is a uniform 404.
2. The route hashes the token and calls `app_resolve_content_token()`. The
   database checks expiry, revocation, item status, the current changeset, the
   token mode and the exact manifest path.
3. The route reads the blob key from the resolved manifest entry, optionally
   sanitizes a static document, rewrites root-absolute URLs, injects a
   token-scoped base, and returns the body with the content CSP. No cookie is
   set or read.

### PDF reads

An inline PDF uses `/api/pdf/<token>/<path>` on the app host, not the content
host. The route accepts `GET`/`HEAD`, requires the app host, resolves the same
content token and exact manifest entry, and refuses anything whose classified
type is not `application/pdf` with the uniform 404. It sets no cookie, adds no
content-origin sandbox policy, returns `Content-Disposition: inline` with
`nosniff`, `no-referrer` and `private, no-store`, and supports byte ranges where
the storage driver can seek.
It is a PDF-only path, never a route for HTML, SVG or another manifest entry.

### Share-link requests

1. `/a/<share-token>` stays on the app origin. A `GET` reads metadata through an
   inert database function; previews, crawlers and reloads cannot spend a link.
2. An explicit `POST` to the share-open route calls `app_open_share()` with the
   token hash. That call validates the share, spends a single-use link once,
   records the open, and mints a 10-minute content token.
3. The content token is placed in a host-only `HttpOnly` cookie on the app
   origin. The reader embeds the item from the content origin with that token.
   A refresh route can mint another token only when the browser proves
   possession of a previously issued token; the share itself is not re-spent.

### Agent requests

1. An agent calls `/api/v1/...` with `Authorization: Bearer <key>`.
2. The application checks the deploy-time agent gate and the instance gate,
   hashes the key, and authenticates it through the database. All authentication
   failures return the same 401.
3. Per-key request and write budgets are consumed before route work. The
   transaction sets `app.agent_key_id` and runs as `authenticated`, so RLS
   limits reads to the key's own items plus explicit grants, or the published
   library when the key has the `library` scope.
4. The route checks its operation scope, applies idempotency for writes, writes
   a new changeset or lifecycle change, and records access. Content tokens are
   minted through the same capability-token path as human reads.

### Setup and maintenance

Setup is a one-time capability protected by `INSTANCE_SETUP_TOKEN`, a per-IP
attempt budget and a database advisory lock. It creates the owner, settings and
`setup_complete` marker through the auth-runtime pool. It deliberately does not
create an agent key or open the agent gate.

Cleanup and other scheduled routes require a bearer `CRON_SECRET` and run
`app_cleanup_expired()` or the relevant idempotent job. A missing secret fails
closed.

## Data and access model

- **Items** are catalogue entries with a stable slug, status (`draft`,
  `published`, `archived`), content classification and a pointer to the current
  changeset.
- **Changesets** are immutable version records. Each one carries a JSON
  manifest of bundle files (`path`, `blob_key`, `sha256`, `bytes`, MIME). A
  database trigger rejects manifest rewrites; a new version requires a new row.
- **Blobs** are private storage objects addressed by manifest keys, never by a
  URL supplied by a reader. The database manifest is the authority for which
  bytes belong to a version.
- **Roles** are database roles, not an application convention. The app runtime
  cannot bypass RLS; Auth.js uses a separate role; migrations use a third role
  that the app never receives. Details are in [Data model](data-model.md).
- **Grants and publication** are separate decisions. An agent's default reach is
  its own items plus explicit grants. A member sees the published library plus
  their own items. The owner sees everything.

## Content origin

The app and content hosts must use different hostnames and, in production,
different registrable domains. The session cookie is host-only and uses the
`__Host-` prefix when served over HTTPS. The content host never receives it,
never sets a cookie, and serves only exact manifest entries from a capability
token. Interactive content runs in an opaque-origin sandbox with scripts;
static content runs without scripts. The full contract, including CSP, URL
rewriting, MIME handling, ranges and the 4.5 MB buffered-document cap, is in
[Content isolation](content-isolation.md).

This boundary is what allows an agent to produce arbitrary HTML without giving
that HTML the app session, the parent frame or another item's bytes.

## Storage

`web/lib/storage.ts` exposes one interface with two drivers:

- `local` writes under `STORAGE_LOCAL_ROOT` and rejects keys that escape the
  root.
- `vercel-blob` writes private blobs; reads happen server-side after the token
  check.

Content types come from the changeset manifest, then a filename fallback, then
a conservative allowlist. Unknown types are downloads, not inline documents.
Storage never serves a public URL. The content route resolves
`token → item → changeset → manifest entry → blob key`; a raw key in a request
has no meaning.

## Deployment topologies

Both topologies run the same application and schema. They differ in who
provisions the database, storage, mail and scheduler.

| Concern | Vercel topology | Compose topology |
|---|---|---|
| App | Vercel functions/Next.js project | `app` container behind Caddy |
| Database | Managed PostgreSQL (for example Neon) | `db` container with a persistent volume |
| Storage | Private Blob store | Local volume (or a private Blob store) |
| Mail | Resend | Resend |
| Scheduler | Vercel Cron entries in `web/vercel.json` | `cron` sidecar calling the same routes |
| TLS / host routing | Platform domains plus a separate content hostname | Caddy vhosts for app and content hosts |
| Migrations | Pre-deploy job using `MIGRATE_DATABASE_URL` | One-shot `migrate` service after `db-init` |

### Vercel

The application is deployed as a Next.js project. A managed PostgreSQL database,
a private Blob store and Resend are connected through environment variables. The
content hostname is attached to the same project or to a separate content
project that shares the database and storage. If it is a separate project, it
must run the same content route and must not initialize the app session or
middleware.

The app and content hostnames must not be the same hostname or share a
registrable domain. A preview environment that does not have its own content
origin cannot pass the production origin assertion; do not point a preview at
the production content origin with a production-session assumption.

### Docker Compose (VPS or local)

`deploy/portal/docker-compose.yml` runs:

- `db` — PostgreSQL with a persistent data volume.
- `db-init` — one-shot role bootstrap and password rotation, using the local
  `db/bootstrap.sql` roles.
- `migrate` — one-shot migration runner. It is the only service with
  `MIGRATE_DATABASE_URL`.
- `app` — the Next.js server; it receives only app and auth database roles.
- `caddy` — TLS and host routing. The app vhost proxies everything; the content
  vhost also proxies to the app so the app's uniform content-host 404 contract
  applies.
- `cron` — hourly calls to cleanup, digest and Git routes with `CRON_SECRET`.

The app starts only after `db-init` and `migrate` have completed successfully.
The content volume is shared by the app and the cron sidecar. Caddy adds no
cookies and no CORS headers.

One instance is the isolation boundary. Do not point two clients at one
database, one content volume or one agent-key namespace.

## Failure and lifecycle behavior

- An item is archived or tombstoned rather than hard-deleted; catalogue
  reconciliation preserves history.
- Unpublishing, archiving, rollback, key revocation and share revocation
  invalidate affected content tokens. Expired tokens stop resolving
  immediately; cleanup removes expired rows later.
- Cleanup removes expired sessions and verification tokens, revokes expired
  shares, cascades token revocation, prunes audit rows after 90 days, and
  removes expired idempotency and rate-limit records.
- Storage and database backups are operator responsibilities. A database-only
  restore leaves content unavailable; restore the blob set that matches the
  manifest.
- Production startup validates the environment before serving. Missing,
  placeholder or weak secrets, non-HTTPS origins, a mismatched `AUTH_URL`, or
  app/content hosts on the same registrable domain fail startup rather than
  falling back silently.

## Non-goals

The reference implementation does not include a public multi-tenant SaaS, a
GraphQL API, a client-side state framework, a separate search service or a
public blob bucket. Agents integrate through the documented REST API and MCP
wrapper; the UI reads the same database through the same access predicates.
