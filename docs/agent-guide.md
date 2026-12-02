# Agent guide

This guide is for coding agents working on Briefing Portal. The entry contract
is [AGENTS.md](../AGENTS.md); this document supplies the repository map, setup,
database, test, deployment, troubleshooting, and licensing detail behind it.

All `pnpm` commands run from `web/`. Node.js must be >= 22.13 and pnpm 10.6.4
(the pinned `packageManager`). Commands below were checked against
`web/package.json`, `web/.env.example`, and the linked documents.

## Repository map

```text
.
├── AGENTS.md                Agent entry contract
├── db/
│   ├── bootstrap.sql        Local-only roles and fixed throwaway passwords
│   └── migrations/          Numbered forward SQL migrations
├── deploy/portal/           Docker Compose, Caddy, smoke script, .env.example
├── docs/                    Public documentation (this guide included)
├── examples/                Minimal agent and MCP client examples
├── web/                     Next.js 16 application workspace
│   ├── app/                 App Router routes, server actions, API, MCP
│   ├── components/          React components and CSS modules
│   ├── lib/                 Database, auth, content, patterns, storage, workers
│   ├── packages/ui/         Workspace design system
│   ├── public/              Static assets
│   ├── scripts/             migrate, seed, mint-link, test-db, projection
│   ├── tests/               Unit, db, http, agent, e2e, perf
│   ├── instrumentation.ts   Production environment assertion
│   ├── proxy.ts             Host routing and security headers
│   ├── vercel.json          Cron schedules
│   └── package.json         Commands, dependencies, engine floor
├── .github/workflows/       CI and CodeQL
└── CONTRIBUTING.md, SECURITY.md, SUPPORT.md, LICENSE
```

Both origins are the same Next.js application. Routing is by `Host`: the app
origin serves the application and API, and the content origin serves only
token-scoped bundle paths. There is no second service.

Detailed references: [architecture](architecture.md),
[data model](data-model.md), [content isolation](content-isolation.md),
[agent API](agent-api.md), [MCP](mcp.md), and [patterns](patterns.md).

## Fresh clone

```bash
git clone https://github.com/harbor-initiative/briefing-portal.git
cd briefing-portal/web
corepack enable
corepack prepare pnpm@10.6.4 --activate
pnpm install --frozen-lockfile
cp .env.example .env.local
```

Edit `web/.env.local`. At minimum set:

| Variable | Local value |
|---|---|
| `APP_ORIGIN` | `http://localhost:3000` |
| `CONTENT_ORIGIN` | `http://content.localhost:3001` |
| `AUTH_URL` | `http://localhost:3000` |
| `AUTH_SECRET` | random, for example `openssl rand -hex 32` |
| `DATABASE_URL` | `postgres://app_runtime:app@127.0.0.1:5432/brief_portal` |
| `AUTH_DATABASE_URL` | `postgres://auth_runtime:auth@127.0.0.1:5432/brief_portal` |
| `MIGRATE_DATABASE_URL` | `postgres://migrator:migrate@127.0.0.1:5432/brief_portal` |
| `INSTANCE_SETUP_TOKEN` | random, for example `openssl rand -hex 32` |
| `STORAGE_DRIVER` | `local` |
| `STORAGE_LOCAL_ROOT` | `./.data/content` |

For a local run without email, uncomment `DEMO_MODE=1`. Demo mode is effective
only when `NODE_ENV` is not `production`; it is not a production bypass. The
three DSNs match the scratch database below and the throwaway passwords in
`db/bootstrap.sql`. Do not commit `.env.local`.

```bash
docker run -d --name brief-portal-pg \
  -e POSTGRES_PASSWORD=postgres \
  -e POSTGRES_DB=brief_portal \
  -p 5432:5432 \
  postgres:17-alpine
docker exec -i brief-portal-pg psql -U postgres -d brief_portal < ../db/bootstrap.sql

set -a && . ./.env.local && set +a
pnpm migrate
```

The migration and seed scripts do not read `.env.local` themselves; export it
first as shown. Run the origins in separate terminals:

```bash
pnpm dev          # app origin:     http://localhost:3000
pnpm dev:content  # content origin: http://content.localhost:3001
```

The origins must differ by hostname, not only by port, because session cookies
are host-only. Complete setup at
`http://localhost:3000/setup?token=$INSTANCE_SETUP_TOKEN`, then remove the token
and restart. Setup is one-time and does not create an agent key.

## Database roles and migrations

| Role | Used for | Boundary |
|---|---|---|
| `app_runtime` | `DATABASE_URL`; request queries | No superuser, no `BYPASSRLS`, must not own `items` |
| `auth_runtime` | `AUTH_DATABASE_URL`; Auth.js tables and setup | Not the library runtime role |
| `migrator` | `MIGRATE_DATABASE_URL`; schema changes | Never given to the deployed app |
| `ingest_runtime` | Import/projection worker | `BYPASSRLS`; must not serve traffic |
| `anon`, `authenticated`, `service_role`, `schema_owner` | RLS group roles | `NOLOGIN` |

`db/bootstrap.sql` creates these locally with fixed throwaway passwords and is
for disposable databases only. A production deployment creates the roles
manually with random passwords; the SQL is in
[deployment-vercel.md](deployment-vercel.md#1-database-roles). Do not run
bootstrap in production.

Apply schema changes with the runner:

```bash
cd web
set -a && . ./.env.local && set +a
pnpm migrate
```

The runner takes a session advisory lock, applies forward migrations in
lexicographic order, records filename, checksum, timestamp, and duration in
`schema_migrations`, skips unchanged applied files, and refuses a changed one.
Never edit an applied migration; add the next numbered file. Never apply
`db/migrations/*.sql` with `psql -f`: that bypasses ordering, checksums, and
later grants and functions. `*_down.sql` files are not applied by a normal
migration. Run migrations before promoting a release that needs them; a build
does not migrate.

For a production or Vercel migration, use the direct (unpooled) migrator
connection string, and keep it out of the deployed environment:

```bash
cd web
MIGRATE_DATABASE_URL='postgresql://migrator:<password>@<direct-host>/<database>?sslmode=require' \
  pnpm migrate
```

## Seeding

### Local demo library

`pnpm seed:demo` loads 37 demo items: 31 adapted HTML-effectiveness pages and
six fictional briefings, plus the single private **Demo library** collection.
The hosted public demo instead seeds two members-visible collections. It is
idempotent, requires an active owner from completed setup, requires
`STORAGE_DRIVER=local`, and uses `AUTH_DATABASE_URL` and
`MIGRATE_DATABASE_URL`.

```bash
cd web
set -a && . ./.env.local && set +a
pnpm seed:demo
```

To seed the twelve built-in patterns instead, use `pnpm seed`; it resolves an
owner from `PATTERN_OWNER_ID` or `AUTH_DATABASE_URL`. Neither seed creates
accounts or changes access control.

### Public demo library

The hosted public demo does not run `/setup`. `pnpm seed:public-demo` writes the
completed setup state, a fixed synthetic owner, a synthetic non-owner reader,
two members-visible collections (Demo library and HTML effectiveness), and the
item content. It requires `PUBLIC_DEMO=1`,
`PUBLIC_DEMO_INSTANCE_ID`, and the one-shot `PUBLIC_DEMO_SEED=1`, plus the
seeder-only `PUBLIC_DEMO_AUTH_DATABASE_URL` and
`PUBLIC_DEMO_MIGRATE_DATABASE_URL`. The runtime `DATABASE_URL` and
`AUTH_DATABASE_URL` must address the same demo database.

```bash
cd web
set -a && . ./.env.local && set +a
MIGRATE_DATABASE_URL="$PUBLIC_DEMO_MIGRATE_DATABASE_URL" pnpm migrate
pnpm seed:public-demo
```

Use an empty database created for the demo and a dedicated private Blob store.
The seeder refuses production-looking hosts or database names, a remote
production DSN reused through the normal variables, a different existing demo
marker, or a different owner. With `STORAGE_DRIVER=vercel-blob` it requires
`PUBLIC_DEMO_BLOB_READ_WRITE_TOKEN` and never falls back to
`BLOB_READ_WRITE_TOKEN`; it writes private objects under `demo/`. Local storage
is for local verification only.

After seeding, remove `PUBLIC_DEMO_SEED`; keep `PUBLIC_DEMO=1` and the marker,
which the running app needs. The marker in `instance_settings` must match
`PUBLIC_DEMO_INSTANCE_ID` exactly, or the read pages fail closed. See
[demo.md](demo.md) for the full contract and blocked routes, and
[demo-operations.md](demo-operations.md) for the in-place rebuild, postflight
checks, rollback, monitoring, secret rotation, and release evidence record.

## Test matrix

| Command | What it covers | Requirements |
|---|---|---|
| `pnpm test` | Unit and contract tests | None |
| `pnpm test:db` | PostgreSQL, RLS, grants, migrations, idempotency, concurrency | Migrated PostgreSQL 17 |
| `pnpm test:http` | HTTP, auth, content, share, MCP, security behavior | Migrated database |
| `pnpm test:agent` | End-to-end agent API flow | Migrated database |
| `pnpm test:e2e` | Playwright Chromium, WebKit, Firefox | Migrated database and Playwright browsers |
| `pnpm test:perf` | 5,000-item search benchmark, 150 ms p95 budget | `DATABASE_URL`; fails rather than skips |
| `pnpm test:all` | Unit plus DB, HTTP, agent, and browser suites | Docker and Playwright |

The disposable harness creates a uniquely named `postgres:17-alpine` container,
applies bootstrap and every forward migration, exports the three test DSNs,
runs the command, and removes the container unless `--keep` is given. It never
touches a development or deployment database.

```bash
cd web
./scripts/test-db.sh -- pnpm test:db
./scripts/test-db.sh -- pnpm test:http
./scripts/test-db.sh -- pnpm test:agent
./scripts/test-db.sh -- pnpm test:e2e
./scripts/test-db.sh -- pnpm test:perf
```

Install browsers once per checkout:

```bash
cd web
pnpm exec playwright install --with-deps chromium webkit firefox
```

Playwright starts a local app server for `test:e2e` unless
`PLAYWRIGHT_SKIP_WEB_SERVER=1` is set. Tests and screenshots use synthetic
content and must not depend on a real mail provider or the public network.
`pnpm test:all` requires Docker because it runs the database wrapper.

CI in `.github/workflows/ci.yml` runs the frozen-lockfile install, typecheck,
lint, unit tests, database and RLS tests, HTTP and agent tests, a production
build and start smoke, and Playwright. The required check aggregates those jobs.
A local subset is useful feedback, not a replacement.

## Clean Vercel deployment

Vercel is a project plus managed services, not a one-click install. The full
order and details are in [deployment-vercel.md](deployment-vercel.md).

1. Create a Neon PostgreSQL 17 project. Create `anon`, `authenticated`,
   `service_role`, `schema_owner`, `app_runtime`, `auth_runtime`,
   `ingest_runtime`, and `migrator` with unique random passwords. Grant
   `anon, authenticated` to `app_runtime`, and `ingest_runtime, schema_owner` to
   `migrator`. Do not run `db/bootstrap.sql`.
2. From a checkout, run `pnpm migrate` with the direct unpooled migrator DSN.
   Do not put `MIGRATE_DATABASE_URL` in Vercel.
3. Create a private Vercel Blob store and set `STORAGE_DRIVER=vercel-blob` and
   `BLOB_READ_WRITE_TOKEN`. Local storage is ephemeral on Vercel.
4. Verify a Resend sending domain with SPF, DKIM, and DMARC; set
   `AUTH_RESEND_KEY` and a real `EMAIL_FROM`. Documentation domains and consumer
   mailbox domains are rejected outside demo mode.
5. Import the repository with **Root Directory** `web/` and the Next.js preset.
   Set `DATABASE_URL` and `AUTH_DATABASE_URL` to pooled runtime connections,
   plus `AUTH_SECRET`, `AUTH_URL`, `AUTH_TRUST_HOST=true`, `APP_ORIGIN`,
   `CONTENT_ORIGIN`, and `INSTANCE_SETUP_TOKEN`. `AUTH_URL` must equal
   `APP_ORIGIN`; app and content origins need different registrable domains.
   Set `CRON_SECRET`; keep `AGENT_KEYS_ALLOWED` closed unless intended.
6. Deploy, then attach both hostnames and their DNS records. The content host
   serves only `/c/*`; app paths there return 404 and set no cookie.
7. Open `https://<app-host>/setup?token=<INSTANCE_SETUP_TOKEN>`, complete the
   environment checks, then remove the token and redeploy.
8. Verify `/healthz` returns `{"ok":true}`, `/api/healthz` matches, content
   tokens fail closed, cron routes reject missing authorization, and
   `schema_migrations` contains every forward migration. Record backup and
   restore expectations.

Constraints: Vercel Functions cap bodies at 4.5 MB, below the app's own limits.
The committed crons in `web/vercel.json` are hourly and every 15 minutes, so
they require a plan with sub-daily cron. Do not add the same schedules with a
CLI. A public-demo deployment follows the `PUBLIC_DEMO` path above and stays on
a dedicated database and Blob store; it is not a normal production instance.

For the Compose path, start at [self-hosting.md](self-hosting.md). It runs
`NODE_ENV=production`, so `DEMO_MODE` does not apply. `deploy/portal/.env` must
replace every placeholder password and secret. Local HTTPS uses a Caddy
internal CA that must be trusted once per machine; it is a development artifact,
not a production certificate. Backups, TLS renewal, and host hardening are the
operator's responsibility.

## Troubleshooting

| Symptom | Check |
|---|---|
| `pnpm migrate` cannot find `MIGRATE_DATABASE_URL` | Export `.env.local` in that shell; the script does not read it |
| Setup says origins share a domain | Use different registrable domains in production; `.localhost` is exempt locally |
| Setup reports email missing | Set `DEMO_MODE=1` locally, or a real `AUTH_RESEND_KEY` and non-placeholder `EMAIL_FROM` |
| Reader frame is blank | Start `pnpm dev:content`; confirm `CONTENT_ORIGIN` matches exactly, including port |
| Port 5432 is busy | Change the Docker host port and all three DSNs together |
| Migration refuses a changed file | Restore the applied file; add a new numbered migration instead |
| Vercel startup fails | Function logs name the environment variables that failed the assertion |
| Public demo reads fail closed | `PUBLIC_DEMO_INSTANCE_ID` must equal the seeded marker, and the synthetic reader must exist |
| Playwright cannot launch | Run `pnpm exec playwright install` for the local Playwright version |
| App rejects the database role | `DATABASE_URL` must not be a superuser, `BYPASSRLS`, a `service_role` member, or the owner of `items` |

More failure modes: [troubleshooting.md](troubleshooting.md).

## Example agent tasks

**Documentation-only change.** Read `AGENTS.md` and the relevant document. Edit
Markdown only; check that every command exists in `web/package.json` and every
path exists. Do not run builds or formatters unless asked.

**New database change.** Add `db/migrations/NNNN_description.sql`; never edit an
applied file. Update the data model or operations docs and the affected code in
the same change. Verify with `./scripts/test-db.sh -- pnpm test:db` when
database work is in scope.

**New REST behavior.** Add a thin route handler under `web/app/api/v1/`, put
shared behavior in `web/lib/`, validate input with Zod, enforce the documented
scope, and reuse the typed error envelope. Cover the role and scope paths in
`pnpm test:http` or `pnpm test:agent`, and update [agent-api.md](agent-api.md).

**Reader or content-origin change.** Keep the app and content origins separate;
never serve `/c/*` from the app host and never add `'self'` to `frame-src`.
Exercise the change with `pnpm test:e2e` and check the contract in
[content-isolation.md](content-isolation.md).

**Pattern or demo-content change.** Keep content synthetic and self-contained.
Update the seed and the matching documentation, then reseed a disposable
database. Never point a seed at an instance with real data.

## Third-party content and licensing

The repository is licensed under the Apache License 2.0; see [LICENSE](../LICENSE).
Contributions are accepted under the same license and require a DCO sign-off:
`git commit -s`. The project uses the DCO instead of a contributor license
agreement.

- [NOTICE](../NOTICE) is the attribution summary. No third-party application
  source is vendored; runtime and build dependencies are declared in
  `web/package.json` and pinned in `web/pnpm-lock.yaml`, each under its own
  upstream license. The adapted HTML-effectiveness demo corpus is attributed
  separately in NOTICE, [demo-assets.md](demo-assets.md), and the corpus
  directory's `ATTRIBUTION.md`.
- Do not copy code, assets, or documentation from another project unless the
  license is compatible and the attribution is recorded. Update `NOTICE` when
  attribution changes.
- Do not add external asset URLs, CDNs, embeds, or third-party scripts to
  documents, patterns, or the UI. Content bundles are self-contained; the host
  CSP allows assets only from the configured content origin. Pattern templates
  have no script support and no external stylesheet loader.
- Patterns and manifests carry `license` and `attribution` metadata for rights
  and credit. Set them for anything you add.
- Use only material you have the right to publish. Do not commit customer
  content, private data, real email addresses, production exports, or assets
  without a recorded license. All demo organisations, people, figures, and
  quotations are fictional.
- Docs screenshots use the synthetic demo and must not show tokens, private
  briefings, or real accounts.

## Related reading

- [Getting started](getting-started.md)
- [Development](development.md)
- [Configuration](configuration.md)
- [Demo mode](demo.md)
- [Public demo operations](demo-operations.md)
- [Deployment on Vercel](deployment-vercel.md)
- [Self-hosting](self-hosting.md)
- [Troubleshooting](troubleshooting.md)
- [CONTRIBUTING](../CONTRIBUTING.md) and [SUPPORT](../SUPPORT.md)
