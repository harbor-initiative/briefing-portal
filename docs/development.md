# Development

This guide is for working on the Briefing Portal codebase. It covers the
repository layout, a local instance, tests, CI, the content contract, and the
conventions the code follows. Operator tasks are in
[self-hosting.md](self-hosting.md) and [operations.md](operations.md); the
contribution process is in the root [CONTRIBUTING.md](../CONTRIBUTING.md).

## Repository layout

```text
.
├── .github/                 CI, CodeQL, issue and pull-request templates
├── db/
│   ├── bootstrap.sql        Local development roles and grants
│   └── migrations/          Numbered forward SQL migrations
├── deploy/portal/           Docker Compose stack, Caddyfile, smoke script
├── docs/                    Public documentation
├── examples/                Minimal agent and MCP client examples
├── web/                     Next.js application
│   ├── app/                 App Router routes, server actions, REST and MCP
│   ├── components/          React components and CSS modules
│   ├── lib/                 Database, auth, content, patterns, storage, workers
│   ├── packages/ui/         Workspace design-system package
│   ├── public/              Static assets
│   ├── scripts/             Migration, seed, link, projection, test-db helpers
│   ├── tests/               Unit, database, HTTP, agent, Git, performance, e2e
│   ├── instrumentation.ts   Production environment assertion at startup
│   ├── proxy.ts             Host routing and security headers
│   └── package.json         Commands, dependencies, engine floor
├── CONTRIBUTING.md          Contribution policy
├── SECURITY.md              Private vulnerability reporting
└── LICENSE                  Apache-2.0
```

The web app is a single pnpm workspace rooted at `web/`; the reusable UI package
is `web/packages/ui`. There is no separate service for the content origin: both
hostnames resolve to the same Next.js application and routing is by `Host`.

## Prerequisites

| Tool | Version | Needed for |
|---|---|---|
| Node.js | >= 22.13 | Web app, scripts, tests |
| pnpm | 10.6.4 | Install and every `pnpm` command |
| PostgreSQL | 17 | Local database |
| Docker | Current | Disposable test database and Compose stack |
| Bash and curl | Current | `test-db.sh`, smoke checks, examples |
| Playwright browsers | Installed per checkout | Browser tests only |

`package.json` pins pnpm through `packageManager` and Node through `engines`.
Use Corepack or install that pnpm version; a different major can rewrite the
lockfile.

## First local instance

Start PostgreSQL 17. Any local installation works; this creates a scratch
container on port 5432:

```bash
docker run -d --name brief-portal-pg \
  -e POSTGRES_PASSWORD=postgres \
  -e POSTGRES_DB=brief_portal \
  -p 5432:5432 \
  postgres:17-alpine
```

Install and configure:

```bash
cd web
pnpm install --frozen-lockfile
cp .env.example .env.local
```

Edit `web/.env.local`. The defaults match the scratch database above. At
minimum:

- `APP_ORIGIN`, `CONTENT_ORIGIN`, and `AUTH_URL` for the two local origins;
- `AUTH_SECRET` and `INSTANCE_SETUP_TOKEN` (random values);
- `DATABASE_URL` (`app_runtime`), `AUTH_DATABASE_URL` (`auth_runtime`), and
  `MIGRATE_DATABASE_URL` (`migrator`);
- `STORAGE_DRIVER=local` and a `STORAGE_LOCAL_ROOT`.

For local work without an email provider, uncomment `DEMO_MODE=1`. Demo mode is
ignored when `NODE_ENV=production` and is not a production bypass. Without it,
configure `AUTH_RESEND_KEY` and `EMAIL_FROM` and use a non-consumer owner
address.

Create the local roles once as a database superuser, then apply the schema:

```bash
psql postgres://postgres:postgres@127.0.0.1:5432/brief_portal -f ../db/bootstrap.sql
set -a && . ./.env.local && set +a
pnpm migrate
```

`pnpm migrate` and the seed scripts do not read `.env.local` on their own.
Export it first as shown. `db/bootstrap.sql` creates local-only roles with
throwaway passwords; it is not a production bootstrap.

Run the two origins in separate terminals:

```bash
pnpm dev          # app origin, http://localhost:3000
pnpm dev:content  # content origin, http://content.localhost:3001
```

The content origin needs its own build directory and port because it serves
untrusted original HTML under a different host and CSP. A production-mode
content build is:

```bash
pnpm build:content
pnpm content
```

Open `http://localhost:3000/setup?token=$INSTANCE_SETUP_TOKEN` and complete the
wizard. Remove `INSTANCE_SETUP_TOKEN` from the environment afterward.

## Commands

Run commands from `web/` unless noted.

| Command | Purpose |
|---|---|
| `pnpm dev` | Next.js development server, app origin |
| `pnpm dev:content` | Development server for the content origin on port 3001 |
| `pnpm build` | Production build of the app |
| `pnpm build:content` | Production build of the content origin |
| `pnpm start` | Start the production app build |
| `pnpm content` | Start the production content build |
| `pnpm migrate` | Apply forward migrations with an advisory lock |
| `pnpm seed` | Install or update the twelve built-in patterns |
| `pnpm seed:demo` | Load synthetic demo content; local storage and an active owner required |
| `pnpm mint-link <email>` | One-time sign-in link for an existing active user |
| `pnpm export:briefing --slug <slug>` | Export one item and changeset as a deterministic, checksum-verified briefing artifact; see [briefing artifact](briefing-artifact.md) |
| `pnpm typecheck` | TypeScript, no emit |
| `pnpm lint` | ESLint |
| `pnpm test` | Unit and contract tests; no database or browser |
| `pnpm test:db` | PostgreSQL, RLS, migration, idempotency, and concurrency tests |
| `pnpm test:http` | HTTP, auth, content, share, and server tests |
| `pnpm test:agent` | End-to-end agent API flow |
| `pnpm test:e2e` | Playwright browser tests |
| `pnpm test:perf` | 5,000-item search benchmark with the 150 ms p95 budget |
| `pnpm test:all` | Full local harness; requires Docker |

The pattern seed and demo seed both require setup to have created an active
owner. `pnpm seed` resolves the owner from `PATTERN_OWNER_ID` or through
`AUTH_DATABASE_URL`; `pnpm seed:demo` additionally requires
`MIGRATE_DATABASE_URL` and refuses any storage driver other than `local`.

### Database test harness

`test-db.sh` starts a uniquely named `postgres:17-alpine` container on a free
loopback port, applies `db/bootstrap.sql` and every forward migration, exports
the three test connection strings, runs the command, and removes the container
unless `--keep` is given. It never touches a dev or deploy stack.

```bash
cd web
./scripts/test-db.sh -- pnpm test:db
./scripts/test-db.sh -- pnpm test:http
./scripts/test-db.sh              # hold the database open until Ctrl-C
```

It requires Docker and bash; no local `psql` client is used. Options include
`--name`, `--port`, `--image`, and `--keep`; environment overrides are
documented at the top of the script.

### Browser tests

Install browsers once per checkout:

```bash
cd web
pnpm exec playwright install --with-deps chromium webkit firefox
pnpm test:e2e
```

The Playwright configuration starts the app on a test port with a local database
and local storage. Tests use synthetic content and must not depend on a real
mail provider or public network.

## CI matrix

The workflow in `.github/workflows/ci.yml` runs on pushes to `main` and on pull
requests. Every job uses Ubuntu with Node 22 and pnpm 10.6.4; the database jobs
use the `postgres:17-alpine` service image. Nothing deploys, and every DSN or
token is a local placeholder or fake CI value.

| Job | What it proves |
|---|---|
| `web` | Frozen-lockfile install, `pnpm typecheck`, `pnpm lint`, `pnpm test` |
| `database` | Bootstrap and all forward migrations apply, then `pnpm test:db`; the 5,000-item search benchmark runs as a non-blocking signal and its log is uploaded |
| `http` | Bootstrap and migrations, then `pnpm test:http` and `pnpm test:agent` against a local Next server |
| `e2e` | Bootstrap and migrations, production `pnpm build`, Playwright browsers for Chromium, WebKit, and Firefox, then `pnpm test:e2e` |
| `build-start` | Production `pnpm build`, `next start` on a test port, `/login` returns 200 with a sign-in form, `/healthz` returns 200 with `{"ok":true}` |
| `required` | Aggregates `web`, `database`, `http`, `e2e`, and `build-start`; configure this as the required branch-protection check |

A separate CodeQL workflow analyzes JavaScript and TypeScript on pushes and pull
requests to `main`, plus a weekly schedule. A local subset is useful feedback,
but the CI result is the shared requirement.

## Content contract

New agent work is a package, not an arbitrary HTML page:

```text
manifest.json
document.html
artifact.css        optional, scoped
assets/...          optional
```

`manifest.json` declares:

- `schemaVersion` (currently `1`), title, summary, and a type from the content
  type list;
- category, tags, and theme;
- `interactive: false` for semantic documents;
- `entryPath`, and files with digest, size, and MIME type;
- blocks/outline, capability flags, and license/attribution for assets.

`document.html` requirements:

- one root `<article data-briefing-type="…" data-schema="1">`;
- one `<h1>` matching the manifest title;
- a stable `data-block-id` on every annotatable block;
- semantic `<section>` and heading structure;
- no scripts, event-handler attributes, forms, or external navigations;
- asset URLs resolved through the content-origin capability token.

An optional `artifact.css` is validated and archived, but the v1 host renderer
does not apply it. Host material tokens control presentation.

The validator in `web/lib/content-contract.ts` is shared by REST, MCP, the UI,
and tests. It runs before a changeset is accepted and returns structured errors
with `code`, `message`, `suggestion`, and `path`. Invalid content leaves the
previous version readable. Unknown types, themes, or filters return `400`, not
an empty result.

Legacy HTML is original-only and read-only; it is not upgraded into the semantic
contract. Scripted artifacts are **interactive** content, validated separately
and served under a different content mode. Neither path is a shortcut around
the content origin.

The deeper origin contract is in [content-isolation.md](content-isolation.md);
the data model is in [data-model.md](data-model.md).

## Coding conventions

### TypeScript and React

- TypeScript strict mode and ESM. Application source is TypeScript; `allowJs`
  is false. Tooling configuration files may use `.mjs`. The `@/*` alias maps to
  `web/`.
- App Router with React Server Components by default. Add `"use client"` only
  for state, effects, or browser APIs, and keep server-only code out of client
  modules.
- Mutations from the UI use server actions; agent operations use route handlers
  under `web/app/api/v1`. Route handlers are thin wrappers around `lib/`
  functions so REST, MCP, and the UI share behavior.
- Use the workspace UI package and existing CSS modules. Do not add a second
  component library, styling system, or client state framework.

### Database and access control

- `pg` with parameterized raw SQL. There is no ORM; access predicates belong in
  SQL and row-level security, not in application filters.
- Queries run through `withUser`, `withAgent`, or the auth pool. These helpers
  check the runtime role, open a transaction, set the transaction-local
  identity, and switch to `anon` or `authenticated`.
- Never use the migrator or ingest DSN in the app. `DATABASE_URL` must resolve to
  a non-superuser, non-`BYPASSRLS` role that does not own `items`.
- Migrations are new numbered files (`NNNN_description.sql`). Never edit a file
  that has already been applied; the runner records checksums and refuses a
  changed file. Forward migrations are the deploy path; `*_down.sql` files are
  excluded by the runner.
- Keep writes transactional and rely on the database for uniqueness,
  idempotency, and state transitions that must hold under concurrency.

### Validation and errors

- Validate untrusted input at the boundary with Zod; do not pass raw JSON into
  SQL or storage.
- Use typed API errors with stable codes and client-safe messages. The error
  envelope is `{ "error": { "code": "...", "message": "..." } }`; unexpected
  failures become a generic `500` and are logged server-side.
- Bound request bodies before parsing; the API helpers enforce the documented
  limits.
- Content-contract validation is pure and deterministic. Keep it free of
  database, storage, network, and Next.js imports so the same input produces
  the same errors everywhere.
- Escape or sanitize at the rendering boundary. Pattern slots are escaped;
  static documents are sanitized again on the content route.

### Tests and fixtures

- Vitest for unit, database, HTTP, and agent tests; Playwright for browsers.
- The default `pnpm test` run excludes `tests/db`, `tests/http`, `tests/agent`,
  and `tests/harness`; those need a database or server.
- Database tests use the harness DSNs and run without file parallelism. Do not
  point them at a database you care about.
- Fixtures and screenshots use synthetic data only. Never commit credentials,
  private briefings, real email addresses, or production exports.
- A bug fix should fail without the fix and pass with it. Do not weaken a test
  or skip a case to make a change pass.

### Migrations and schema changes

- Add a forward migration in `db/migrations`; do not rewrite history.
- Keep changes additive where practical. Existing changesets are immutable, and
  a content rollback is a new changeset, not a database rewrite.
- If a migration changes ownership, grants, functions, or row-level security,
  treat it as security-sensitive and test the affected role paths.
- Run `pnpm test:db` against a disposable database after schema changes.

### Documentation and configuration

- Update `docs/`, the relevant README, and the example environment file in the
  same change as user-visible behavior.
- Use the public vocabulary: app origin, content origin, material, changeset,
  pattern, slot. Do not introduce a second name for an existing concept.
- Document operator actions (new variables, defaults, migration steps, rollback
  behavior) where an operator will look for them.

## Before opening a pull request

Run at least the checks that cover your change:

```bash
cd web
pnpm typecheck
pnpm lint
pnpm test
```

Add `pnpm test:db`, `pnpm test:http`, or `pnpm test:agent` when the change
touches the database, HTTP surface, or agent flow. Run `pnpm test:e2e` for
reader, setup, Workbench, or content-origin changes. The repository
[CONTRIBUTING.md](../CONTRIBUTING.md) covers DCO sign-off, review expectations,
and the full policy.
