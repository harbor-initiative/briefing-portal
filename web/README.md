# Briefing Portal web app

Next.js 16 App Router implementation of Briefing Portal: the reader, library,
agent API, workbench, patterns, and the separate content origin. System
boundaries are in [architecture](../docs/architecture.md), the schema and roles
in [the data model](../docs/data-model.md), and the content-origin contract in
[content isolation](../docs/content-isolation.md).

Deployment:

- [Vercel with Neon, private Blob, and Resend](../docs/deployment-vercel.md)
- [Self-hosting with Docker Compose](../docs/self-hosting.md)
- [Troubleshooting](../docs/troubleshooting.md)

## Requirements

- Node.js 22.13 or newer (`web/package.json` declares `>=22.13`).
- pnpm 10.
- PostgreSQL 17 for any command that touches the database.
- Docker only for the disposable test database wrapper.

## Local development

```bash
cd web
pnpm install
cp .env.example .env.local
```

Fill in `.env.local`. At minimum:

- `APP_ORIGIN`, `CONTENT_ORIGIN`, and `AUTH_URL` (local defaults are
  `http://localhost:3000` and `http://content.localhost:3001`);
- `AUTH_SECRET`;
- `DATABASE_URL`, `AUTH_DATABASE_URL`, and `MIGRATE_DATABASE_URL`;
- `INSTANCE_SETUP_TOKEN`;
- storage settings (`STORAGE_DRIVER=local` and `STORAGE_LOCAL_ROOT`).

`APP_ORIGIN` and `CONTENT_ORIGIN` must be different hostnames. They may share a
port only if the hostnames differ; the app compares the full `Host`, including
the port, and host-only cookies are not port-scoped.

Start PostgreSQL 17. If you do not already have one:

```bash
docker run --rm -d --name brief-portal-devdb \
  -e POSTGRES_USER=postgres \
  -e POSTGRES_PASSWORD=postgres \
  -e POSTGRES_DB=brief_portal \
  -p 127.0.0.1:5432:5432 \
  -v brief-portal-devdb:/var/lib/postgresql/data \
  postgres:17-alpine
```

Create the local roles once, against an empty database, as a superuser:

```bash
psql postgres://postgres:postgres@127.0.0.1:5432/brief_portal -f ../db/bootstrap.sql
```

`db/bootstrap.sql` is a local-only helper. It installs fixed throwaway
passwords for `app_runtime`, `auth_runtime`, `migrator`, and `ingest_runtime`.
Never use it for a deployed instance.

Apply the schema. The scripts do not read `.env.local` on their own, so export
it first:

```bash
set -a && . ./.env.local && set +a
pnpm migrate
```

The migration runner takes an advisory lock, applies every forward file in
`../db/migrations` in order, and records filename, checksum, and duration in
`schema_migrations`. It is safe to re-run. Applied files are immutable; add a
new migration instead of editing one.

### Run the two origins

The app and the content bundle server are separate processes and must use
separate origins in development:

```bash
pnpm dev          # app origin http://localhost:3000
pnpm dev:content  # content origin http://content.localhost:3001
```

`pnpm dev:content` writes to `.next-content` and listens on port 3001. For a
production-mode content server:

```bash
pnpm build:content
pnpm content
```

Open `http://localhost:3000/setup?token=$INSTANCE_SETUP_TOKEN`. The setup page
pre-fills the token from the query string; you can also paste it into the form.
It checks the database, a storage write/read/delete round-trip, and email
configuration. It does not create an agent key. Remove `INSTANCE_SETUP_TOKEN`
from `.env.local` and restart after setup completes.

To run the whole stack in containers instead, see
[self-hosting.md](../docs/self-hosting.md). The Compose app runs with
`NODE_ENV=production`, so demo mode does not apply there.

## Demo mode

`DEMO_MODE` is a local development switch. Truthy values are `1`, `true`, `yes`,
and `on`, case-insensitive. It is effective only when `NODE_ENV` is not
`production`; there is no production bypass.

```bash
# web/.env.local
DEMO_MODE=1
```

Demo mode:

- allows setup and new sign-ins on consumer mailbox domains such as `gmail.com`;
- treats email delivery as advisory and signs the setup owner in directly;
- does not open anonymous access to the library.

Normal production refuses consumer domains and always requires email sign-in.
There is no anonymous owner, password fallback, or direct demo sign-in.

### Seed demo content

After setup has created an active owner, seed synthetic library items:

```bash
cd web
set -a && . ./.env.local && set +a
pnpm seed:demo
```

`pnpm seed:demo` is idempotent. It requires `STORAGE_DRIVER=local`, an active
owner, `AUTH_DATABASE_URL`, and `MIGRATE_DATABASE_URL` (the catalogue is written
as the ingest role). It writes fixed demo slugs and rewrites storage keys in
place, under the same `STORAGE_LOCAL_ROOT` the app uses. All demo organizations,
people, and figures are fictional. Refresh the app after seeding.

To seed the built-in pattern library instead:

```bash
pnpm seed
```

That script needs an active owner; it resolves one from `AUTH_DATABASE_URL` or
accepts `PATTERN_OWNER_ID` / `PATTERN_OWNER_EMAIL`.

## Access control

Sign-in is a magic link. Admission is evaluated in this order:

1. An existing active user is always allowed.
2. A new address on a consumer mailbox domain is refused unless demo mode is
   on.
3. An address in the instance's exact-email allowlist is allowed.
4. Otherwise the address must match the instance's single allowed email domain
   exactly.

The owner sets the allowed domain and exact addresses during setup. The exact
allowlist is the `allowed_emails` instance setting, also edited in **Admin →
Access** as one address per line or comma-separated. The owner address is
always included; an exact address is admitted even when the domain is empty.

Production requires email sign-in. Resend must be configured for new sign-ins.
For an existing active user after setup, when Resend is not wired:

```bash
set -a && . ./.env.local && set +a
pnpm mint-link <owner-email>
```

`mint-link` prints a one-time link. It requires an active user, so it is not a
bootstrap step and cannot be used before setup finishes.

## Content origin

Original HTML and bundle assets are served only from `CONTENT_ORIGIN` under
`/c/<token>/...`. The app origin never serves `/c/*`; it returns the same
uniform 404 the content host uses for a miss. This keeps untrusted documents
away from the app's cookies and CSP.

- The content route imports no auth/session module and compares the full
  `Host`, including a local port.
- The app CSP sets `frame-src` to exactly `CONTENT_ORIGIN`, never `'self'`.
- Static content is sandboxed without scripts; interactive content uses
  `sandbox="allow-scripts"`, never `allow-same-origin`.
- Tokens are short-lived, opaque, and scoped to one item, changeset, manifest,
  and mode. Invalid, expired, cross-item, traversal, and not-in-manifest
  requests all return the same 404.
- The content origin sets no cookies and adds no CORS headers. The session
  cookie is host-only on the app origin and uses the `__Host-` prefix over
  HTTPS.

## Commands

| Command | Purpose |
|---|---|
| `pnpm dev` | App origin in development |
| `pnpm dev:content` | Content origin in development (port 3001, `.next-content`) |
| `pnpm build` | Production build of the app |
| `pnpm build:content` / `pnpm content` | Production build and serve of the content origin |
| `pnpm start` | Serve the app build |
| `pnpm migrate` | Advisory-locked migration runner; needs `MIGRATE_DATABASE_URL` |
| `pnpm seed` | Idempotent pattern-library seed |
| `pnpm seed:demo` | Idempotent synthetic demo content; local storage and an active owner |
| `pnpm mint-link <email>` | One-time sign-in link for an existing active user |
| `pnpm typecheck` | `tsc --noEmit` |
| `pnpm lint` | ESLint |
| `pnpm test` | Unit tests only; no database or browser |
| `pnpm test:db` | PostgreSQL, RLS, grants, migrations, idempotency, concurrency |
| `pnpm test:http` | HTTP, auth, content, share, MCP, and security behavior |
| `pnpm test:agent` | End-to-end agent API flow |
| `pnpm test:e2e` | Playwright Chromium, WebKit, and Firefox |
| `pnpm test:perf` | 5,000-item search benchmark with a 150 ms p95 budget |
| `pnpm test:all` | Unit, database, HTTP, agent, and browser suites |

## Test matrix

Unit tests need no services:

```bash
pnpm test
```

Database-backed suites need a migrated PostgreSQL 17. The wrapper starts a
disposable container, applies `db/bootstrap.sql` and every forward migration,
exports the three DSNs, runs the command, and removes the container:

```bash
./scripts/test-db.sh -- pnpm test:db
./scripts/test-db.sh -- pnpm test:http
./scripts/test-db.sh -- pnpm test:agent
./scripts/test-db.sh -- pnpm test:e2e
./scripts/test-db.sh -- pnpm test:perf
```

Or point the suites at an existing migrated database by exporting
`DATABASE_URL`, `AUTH_DATABASE_URL`, and `MIGRATE_DATABASE_URL` yourself.

`pnpm test:all` runs unit, database, HTTP, agent, and browser suites under one
disposable database:

```bash
pnpm test:all
```

Notes:

- Playwright starts a local dev server for `test:e2e` unless
  `PLAYWRIGHT_SKIP_WEB_SERVER=1` is set; browser binaries must be installed for
  the local Playwright version.
- `test:perf` fails rather than skips when `DATABASE_URL` is absent. Seeding
  runs as the ingest role and cleans up its own rows.
- The wrapper uses Docker and a free loopback port; it never touches a
  development or deployment database.

## Database boundaries

- `lib/db.ts` refuses an app pool whose live role is a superuser, has
  `BYPASSRLS`, is a member of `service_role`, or owns `items`.
- Auth.js uses `AUTH_DATABASE_URL` (`auth_runtime`).
- App queries use `DATABASE_URL` (`app_runtime`), switch to `anon` or
  `authenticated` per transaction, and set `app.user_id` or
  `app.agent_key_id` transaction-locally.
- The deployed app must never receive `MIGRATE_DATABASE_URL`. Local
  maintenance scripts (`pnpm migrate`, `pnpm seed:demo`) use it deliberately.
- The database migrations create the catalog, auth tables, instance settings,
  agent keys, content tokens, share links, patterns, notes, and row-level
  security policies.

## Storage

The web adapter implements two drivers:

- `local` — files under `STORAGE_LOCAL_ROOT` (default `./.data/content`).
  Suitable for development and Compose.
- `vercel-blob` — private Vercel Blob, authenticated with
  `BLOB_READ_WRITE_TOKEN`.

`STORAGE_DRIVER=s3` is not implemented and throws. Local storage on Vercel is
ephemeral; use `vercel-blob` there. Private Blob range reads fall back to a full
response rather than claiming a partial range.
