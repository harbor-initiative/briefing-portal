# Contributing to Briefing Portal

Briefing Portal is a self-hosted library for agent output, maintained by Harbor
Initiative. Contributions to the application, database schema, deployment
templates, tests, and documentation are welcome.

By participating, you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md).
Report vulnerabilities privately according to [SECURITY.md](SECURITY.md). For
usage questions and non-security bugs, see [SUPPORT.md](SUPPORT.md).

## Before you start

- For a reproducible bug, open an issue with the environment, steps, expected
  result, actual result, and sanitized logs.
- For a usage or design question, use GitHub Discussions when the repository
  has it enabled; otherwise use the question issue form.
- For a substantial feature, schema change, or public API change, open an issue
  or discussion first so the approach can be agreed before you spend time on it.
- Do not open a public issue or pull request for an undisclosed vulnerability.
  Follow [SECURITY.md](SECURITY.md) instead.

## Requirements

- Node.js 22.13 or newer
- pnpm 10.6.4 (the version declared in `web/package.json`)
- PostgreSQL 17
- Docker, for the disposable database test harness and the full test suite
- A Unix-like shell for the documented commands

The web application lives in `web/`. The reusable UI package is in
`web/packages/ui/`. Database bootstrap and migrations are in `db/`. Deployment
templates are in `deploy/`. Documentation is Markdown in `docs/` and the
component READMEs.

## Local development

There are two supported paths. The direct Node path is the quickest way to work
on the application and can use demo mode without an email provider. The Docker
Compose path exercises the container, database, Caddy, and content origin
together.

### Option A: direct Node development

Start a scratch PostgreSQL 17 instance. Any local PostgreSQL 17 installation
works; this Docker command creates a disposable one on port 5432:

```bash
docker run --name brief-portal-pg \
  -e POSTGRES_PASSWORD=postgres \
  -e POSTGRES_DB=brief_portal \
  -p 5432:5432 \
  -d postgres:17
```

Install dependencies and create the local environment:

```bash
cd web
pnpm install --frozen-lockfile
cp .env.example .env.local
```

Edit `web/.env.local`. At minimum, set `AUTH_SECRET`,
`INSTANCE_SETUP_TOKEN`, `APP_ORIGIN`, `CONTENT_ORIGIN`, and `AUTH_URL`. For
local work, keep `STORAGE_DRIVER=local` and uncomment `DEMO_MODE=1`; demo mode
is honored only when `NODE_ENV` is not `production` and is never a production
bypass. Without demo mode, configure `AUTH_RESEND_KEY` and `EMAIL_FROM` and use
a non-consumer owner address.

Create the local roles once as a database superuser, then apply migrations:

```bash
psql postgres://postgres:postgres@127.0.0.1:5432/brief_portal -f ../db/bootstrap.sql
set -a && . ./.env.local && set +a
pnpm migrate
```

`db/bootstrap.sql` creates the local-only roles and placeholder passwords used
by the example environment. It is not a production bootstrap. Run the two
origins in separate terminals:

```bash
pnpm dev          # app origin, http://localhost:3000
pnpm dev:content  # content origin, http://content.localhost:3001
```

Open `http://localhost:3000/setup?token=$INSTANCE_SETUP_TOKEN` and complete the
setup checks. In demo mode the owner is signed in directly and email delivery is
advisory. Remove `INSTANCE_SETUP_TOKEN` from the environment after setup.

Useful commands:

| Command | Purpose |
| --- | --- |
| `pnpm migrate` | Apply forward migrations with an advisory lock |
| `pnpm seed` | Seed built-in patterns |
| `pnpm seed:demo` | Load synthetic demo content into a local instance |
| `pnpm mint-link <email>` | Issue a one-time sign-in link for an existing active user |
| `pnpm dev` / `pnpm dev:content` | Development servers for the app and content origins |
| `pnpm build` / `pnpm build:content` | Production builds |
| `pnpm start` / `pnpm content` | Start production builds |

### Option B: Docker Compose stack

The compose stack is documented in
[deploy/portal/README.md](deploy/portal/README.md). It runs PostgreSQL, one-shot
`db-init` and `migrate` services, the app, Caddy, and a cron container.

```bash
cd deploy/portal
cp .env.example .env
# Replace every local-only password and secret; set IMAGE_TAG.
docker compose up -d --build
```

The local origins are `https://app.localhost:8443` and
`https://content.localhost:8443`. Caddy uses its internal CA, so trust the root
certificate once per machine as described in the deployment README. The app
container runs in production mode: set a verified `AUTH_RESEND_KEY` and a real
non-consumer owner address before completing `/setup` there. Never reuse the
example secrets outside local development.

## Tests and checks

Run the checks relevant to your change from `web/`:

| Command | Scope |
| --- | --- |
| `pnpm typecheck` | TypeScript, no emit |
| `pnpm lint` | ESLint |
| `pnpm test` | Unit and contract tests; no database or browser |
| `pnpm test:db` | PostgreSQL, RLS, migration, idempotency, and concurrency tests |
| `pnpm test:http` | HTTP, auth, content, share, and server tests |
| `pnpm test:agent` | End-to-end agent API flow |
| `pnpm test:e2e` | Playwright browser tests |
| `pnpm test:perf` | 5,000-item search benchmark with the 150 ms p95 budget |
| `pnpm test:all` | Full local harness; requires Docker |

`web/scripts/test-db.sh -- <command>` starts a disposable PostgreSQL 17
container, applies the bootstrap and forward migrations, exports the test
connection strings, runs the command, and removes the container. Use it when
you need an isolated database:

```bash
cd web
./scripts/test-db.sh -- pnpm test:db
```

Install Playwright browsers once before running the end-to-end suite:

```bash
pnpm exec playwright install
```

A change is not ready for review if `pnpm typecheck`, `pnpm lint`, `pnpm test`,
or a directly affected suite fails. Run the full `pnpm test:all` when your
change touches database roles, migrations, storage, the HTTP surface, or
cross-origin behavior. Do not disable, skip, or weaken a test to make a change
pass; fix the behavior or explain the gap in the pull request.

## Pull requests

- Branch from the current default branch and keep the change focused. Separate
  unrelated refactors, formatting, and dependency updates.
- Include tests for new behavior and for the failure mode you fixed. A bug fix
  should fail without the fix and pass with it.
- Keep the public API and database schema backward compatible when practical. If
  a breaking change is unavoidable, describe the migration path and the
  operator action required.
- Add database changes as new numbered migration files. Do not edit a migration
  that has already been applied; the migration runner records checksums and
  refuses changed files.
- Update documentation in the same pull request as the code. This includes
  environment variables, defaults, setup steps, API contracts, and security
  behavior.
- Describe what changed and why, link the issue when one exists, and call out
  security implications, deployment steps, and rollback steps.
- Include screenshots or recordings for interface changes only when they use
  synthetic data. Remove tokens, email addresses, and private briefing content.
- Do not commit `.env` files, local databases, generated build output,
  `node_modules`, test artifacts, or secrets. Use the example environment files
  and placeholders.
- Keep commits reviewable and their messages descriptive. Maintainers may ask
  you to squash or restructure commits before merge.
- Be responsive to review comments. Reviews are best effort; see
  [SUPPORT.md](SUPPORT.md) for the support model.

CI runs type checking, linting, unit tests, database and RLS tests, HTTP and
agent tests, browser tests, the search benchmark, and a production build and
start smoke. A passing local subset does not replace the full CI result.

## Developer Certificate of Origin

All commits must be signed off under the
[Developer Certificate of Origin, version 1.1](https://developercertificate.org/).
The project uses the DCO instead of a separate contributor license agreement.
Signing off certifies that you wrote the contribution or otherwise have the
right to submit it under the project's license.

Add the sign-off automatically:

```bash
git commit -s -m "Describe the change"
```

The commit then contains a line using your real identity and an address you are
entitled to use:

```text
Signed-off-by: Your Name <you@example.com>
```

Every commit in a pull request must carry a sign-off. To add sign-offs to an
existing branch, rebase onto the base branch and sign off the commits:

```bash
git rebase --signoff origin/main
```

Replace `origin/main` with the repository's default branch if it is named
differently. Then update your pull request branch. Contributions are accepted
under the [Apache License 2.0](LICENSE), the same license as the project.

## Security-sensitive changes

Treat the following as security-sensitive and expect additional review:

- authentication, sessions, magic links, passkeys, allowlists, and sign-in
  policy;
- authorization, row-level security policies, database roles and grants,
  `app.user_id` handling, and scope checks;
- content-origin isolation, host validation, cookies, security headers, and
  cross-origin behavior;
- share links, agent keys, access tokens, capability URLs, and storage access;
- encryption, hashing, random value generation, and secret handling;
- migrations that change ownership, privileges, functions, or row-level
  security;
- dependency upgrades and deployment defaults that affect exposure.

For these changes:

- explain the threat model and the security property being preserved or
  changed;
- include regression tests that exercise the authorization or isolation
  boundary, not only the happy path;
- describe rollout, rollback, and any required secret rotation or operator
  action;
- never weaken or disable row-level security, host checks, cookie flags, or
  access checks as a shortcut;
- do not include exploit details for an unfixed vulnerability in a public pull
  request or issue.

If you are unsure whether a change is safe to discuss publicly, email
[hello@harborgovcon.com](mailto:hello@harborgovcon.com) before opening the pull
request. Report actual vulnerabilities through the private channels in
[SECURITY.md](SECURITY.md).

## Documentation rules

Documentation is part of the product and is published from this repository as
Markdown. There is no separate documentation site.

- Update the relevant document in the same pull request as the behavior change.
  Do not leave setup instructions, environment variable tables, or API examples
  stale.
- Use repository terminology consistently: briefings, changesets, patterns,
  agent keys, shares, collections, the app origin, and the content origin.
- Keep commands copy-pasteable and complete. State the working directory when it
  matters, and use the same script names and flags as the code.
- Use relative links between repository documents and verify that new links
  resolve. Link to the specific section rather than duplicating long
  explanations.
- Use placeholders for hosts, credentials, and identifiers. Never include real
  secrets, personal email addresses, customer content, private briefings, or
  production connection strings.
- Use synthetic data in examples, screenshots, and fixtures.
- Keep public documentation free of private deployment details, internal
  planning notes, and references to non-public infrastructure.
- Prefer short paragraphs, descriptive headings, fenced code blocks with a
  language tag, and tables for command or configuration references.
- Remove statements that are no longer true. Do not document unreleased
  behavior as if it were already available.

## Questions

Usage questions belong in GitHub Discussions when enabled, or in the question
issue form. Security reports belong in the private channels described in
[SECURITY.md](SECURITY.md). Commercial deployment and support are separate from
community contribution; see [SUPPORT.md](SUPPORT.md).
