# Agent instructions

This file is the entry point for coding agents working in this repository.
Humans should start with [CONTRIBUTING.md](CONTRIBUTING.md); the deep guide for
agents is [docs/agent-guide.md](docs/agent-guide.md).

## What this repository is

Briefing Portal is a self-hosted library for output produced by agents. Agents
submit HTML packages with provenance as immutable changesets; people review,
publish, and read them later. The portal runs no model, no vector database, and
no background inference.

- The application is the `web/` pnpm workspace: Next.js 16 App Router, React
  Server Components, raw SQL, and PostgreSQL row-level security.
- PostgreSQL 17 stores catalogue, auth, changesets, shares, and patterns.
- A separate content origin serves original HTML under capability tokens.
- The REST API is `/api/v1`; the MCP endpoint is `POST /api/mcp`.
- One instance serves one team. It is not a chatbot, note editor, file browser,
  RAG answer engine, or multi-tenant SaaS.

The repository is a public preview. Do not describe it as production-ready,
promise support, or invent customer claims.

## Read order

1. This file.
2. [docs/agent-guide.md](docs/agent-guide.md) — repository map, setup, tests,
   deployment, licensing, and example tasks.
3. [docs/development.md](docs/development.md) — layout, commands, CI, content
   contract, and coding conventions.
4. [docs/getting-started.md](docs/getting-started.md) — fresh clone to a
   running local instance.
5. The task-specific document: [architecture](docs/architecture.md),
   [security](docs/security.md), [data model](docs/data-model.md),
   [content isolation](docs/content-isolation.md), [agent API](docs/agent-api.md),
   [MCP](docs/mcp.md), or [patterns](docs/patterns.md).
6. [CONTRIBUTING.md](CONTRIBUTING.md) and, for security-sensitive work,
   [SECURITY.md](SECURITY.md).

## Working directory and requirements

Run every `pnpm` command from `web/`. The repository root has no package
manifest.

| Tool | Version | Notes |
|---|---|---|
| Node.js | >= 22.13 | Enforced by `web/package.json` `engines` |
| pnpm | 10.6.4 | Pinned by `packageManager`; use Corepack |
| PostgreSQL | 17 | Any commands that touch the database |
| Docker | current | Disposable test database and the Compose stack |
| Playwright browsers | installed per checkout | Browser tests only |

```bash
corepack enable
corepack prepare pnpm@10.6.4 --activate
```

A different pnpm 10.x installs, but the lockfile and CI are built against
10.6.4. Do not use npm or yarn.

## Local setup

```bash
git clone https://github.com/harbor-initiative/briefing-portal.git
cd briefing-portal/web
pnpm install --frozen-lockfile
cp .env.example .env.local
```

Edit `web/.env.local`. The defaults match the scratch database below. Set at
least `APP_ORIGIN`, `CONTENT_ORIGIN`, `AUTH_URL`, `AUTH_SECRET`,
`INSTANCE_SETUP_TOKEN`, the three database URLs, and local storage. For a local
demo without email, also set `DEMO_MODE=1`; demo mode is ignored when
`NODE_ENV=production`.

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

`db/bootstrap.sql` is local-only: it creates fixed throwaway passwords. Never
use it for a deployed instance. `pnpm migrate` and the seed scripts do not read
`.env.local` on their own, so export it first as shown. Never apply
`db/migrations/*.sql` with `psql -f`.

Run the two origins in separate terminals, both from `web/`:

```bash
pnpm dev          # app origin:     http://localhost:3000
pnpm dev:content  # content origin: http://content.localhost:3001
```

Open `http://localhost:3000/setup?token=$INSTANCE_SETUP_TOKEN`, complete setup,
then remove `INSTANCE_SETUP_TOKEN` from the environment and restart. Setup does
not create an agent key; the agent-key gate is closed by default.

## Commands

All commands run from `web/`. The source of truth is `web/package.json`.

| Command | Purpose | Needs |
|---|---|---|
| `pnpm dev` | App origin in development | PostgreSQL |
| `pnpm dev:content` | Content origin on port 3001 | — |
| `pnpm build` | Production build of the app | — |
| `pnpm build:content` | Production build of the content origin | — |
| `pnpm start` / `pnpm content` | Serve those production builds | build output |
| `pnpm typecheck` | TypeScript, no emit | — |
| `pnpm lint` | ESLint | — |
| `pnpm test` | Unit and contract tests | — |
| `pnpm test:db` | PostgreSQL, RLS, migrations, concurrency | migrated database |
| `pnpm test:http` | HTTP, auth, content, share, MCP | migrated database |
| `pnpm test:agent` | End-to-end agent API flow | migrated database |
| `pnpm test:e2e` | Playwright browser suites | migrated database, Playwright browsers |
| `pnpm test:perf` | 5,000-item search benchmark, 150 ms p95 | migrated database |
| `pnpm test:all` | Unit plus DB, HTTP, agent, and browser suites | Docker and Playwright |
| `pnpm migrate` | Advisory-locked forward migrations | `MIGRATE_DATABASE_URL` |
| `pnpm seed` | Install or update the built-in patterns | active owner |
| `pnpm seed:demo` | Load the local synthetic demo library | active owner, local storage |
| `pnpm seed:public-demo` | Load the read-only public demo | `PUBLIC_DEMO=1`, `PUBLIC_DEMO_SEED=1` |
| `pnpm mint-link <email>` | One-time sign-in link for an active user | migrated database |

For database-backed suites, prefer the disposable harness:

```bash
cd web
./scripts/test-db.sh -- pnpm test:db
./scripts/test-db.sh -- pnpm test:http
./scripts/test-db.sh -- pnpm test:agent
./scripts/test-db.sh -- pnpm test:e2e
```

It starts its own `postgres:17-alpine` container and never touches a
development or deployment database. Browser tests need
`pnpm exec playwright install` once per checkout. CI in
`.github/workflows/ci.yml` is the shared requirement; a local subset is not a
substitute.

## Public demo safety

The hosted public demo is a read-only, synthetic, no-account deployment. It has
no sign-in, email, agent keys, uploads, annotation writes, shares, or other writes.
Only the published demo hostname is supported. Treat every other hostname in
this repository as a placeholder.

- `PUBLIC_DEMO=1` and `PUBLIC_DEMO_INSTANCE_ID` enable the read contract; the
  database marker must match the deployment exactly.
- Seed with `pnpm seed:public-demo`, never by pointing `pnpm seed:demo` at a
  deployed instance. Remove `PUBLIC_DEMO_SEED` after seeding.
- Use a dedicated, empty database and a dedicated private Blob store. Never
  reuse a production `DATABASE_URL`, `AUTH_DATABASE_URL`,
  `MIGRATE_DATABASE_URL`, or `BLOB_READ_WRITE_TOKEN` for the demo.
- Keep `DEMO_MODE`, `AUTH_RESEND_KEY`, `EMAIL_FROM`, `INSTANCE_SETUP_TOKEN`, and
  `AGENT_KEYS_ALLOWED` empty when `PUBLIC_DEMO` is enabled. Startup rejects the
  combination.
- Seed only synthetic material. The marker proves intent, not that the data is
  fictional.
- Do not widen the allowlist in `web/proxy.ts`, disable host routing, or add
  write paths to make a demo page work. The proxy allowlist is the read-only
  boundary, and failures must stay closed with the uniform 404.

## Deployment boundaries

| Target | What it is | Rules |
|---|---|---|
| Hosted public demo | `PUBLIC_DEMO` read-only deployment | Dedicated database and Blob; no accounts, mail, agent access, or writes; synthetic content only; not production |
| Normal production on Vercel | Full instance | Root Directory `web/`; Neon, private Blob, Resend, two hostnames on different registrable domains; migrate separately with the unpooled migrator DSN |
| Docker Compose | Full local or VPS stack | `deploy/portal/`, its own `.env`, Caddy TLS; runs `NODE_ENV=production`, so demo mode does not apply |

Never deploy the public demo against production data or production credentials.
Never promote a demo deployment, and do not present it as a normal instance.
On Vercel, `MIGRATE_DATABASE_URL` belongs in the shell that runs migrations,
not in the deployed environment. Vercel Functions cap request and response
bodies at 4.5 MB regardless of app limits. The committed cron schedules are
sub-daily and require a plan that supports them. See
[docs/deployment-vercel.md](docs/deployment-vercel.md) and
[docs/self-hosting.md](docs/self-hosting.md).

## Files, ownership, and generated output

- `.github/CODEOWNERS` defines review ownership. `db/`, `deploy/`, `web/lib/`,
  `web/proxy.ts`, `.github/`, and `LICENSE` are maintainer-reviewed surfaces.
- Sources of truth: `web/package.json` (commands and versions),
  `web/.env.example` and `deploy/portal/.env.example` (configuration),
  `web/vercel.json` (cron), and `.github/workflows/ci.yml` (checks).
- Migrations are append-only numbered files in `db/migrations/`. The runner
  records checksums and refuses a changed file. `*_down.sql` files are not
  applied by a normal migration.
- Do not add a second component library, styling system, or client state
  framework. Use `web/packages/ui` and existing CSS modules.
- Keep route handlers thin; put shared behavior in `web/lib/` so REST, MCP, and
  the UI agree.
- Update `docs/`, the relevant README, and the example environment file in the
  same change as user-visible behavior.

Generated or local files are not committed: `node_modules/`, `web/.next*`,
`web/.data/`, `web/.vercel/`, Playwright and coverage output, `*.tsbuildinfo`,
`web/next-env.d.ts`, and `.env*` files other than `.env.example`. Do not edit
build output or recreate these files by hand.

## Secret handling

- Secrets come from the environment, never from source or the database.
  `.env.example` files contain placeholders only.
- Never commit `.env.local`, real database passwords, API keys, agent keys,
  share links, or private hosts. `.gitignore` already excludes them.
- Generate independent values with `openssl rand -hex 32`. Production startup
  rejects placeholders, short secrets, non-HTTPS origins, and app/content
  origins on the same registrable domain.
- Remove `INSTANCE_SETUP_TOKEN` after setup. `AUTH_SECRET` rotation invalidates
  sessions. Keep the agent-key gate closed until it is deliberately opened.
- Tests, fixtures, screenshots, and demo content use synthetic data only.

## Where to get help

- Failure modes: [docs/troubleshooting.md](docs/troubleshooting.md).
- Security model and reporting: [docs/security.md](docs/security.md) and
  [SECURITY.md](SECURITY.md). Never report a vulnerability in a public issue.
- Support scope: [SUPPORT.md](SUPPORT.md). Community support is best effort;
  do not promise response times or commercial support.
- Usage questions and reproducible bugs: GitHub Discussions or the issue forms
  in `.github/ISSUE_TEMPLATE/`.
