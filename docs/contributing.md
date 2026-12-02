# Contributing

Briefing Portal is maintained by Harbor Initiative and welcomes contributions to
the application, database schema, deployment templates, tests, examples, and
documentation.

The repository-wide policy is the root [CONTRIBUTING.md](../CONTRIBUTING.md). It
covers the code of conduct, issue and pull-request expectations, the Developer
Certificate of Origin sign-off, security-sensitive changes, and review. Read it
before your first pull request. This page only points to the developer entry
points.

## Local development

[Development](development.md) is the full guide: repository layout,
prerequisites, database setup, development servers, test commands, the CI
matrix, the content contract, and coding conventions.

A short path from a fresh clone:

```bash
cd web
pnpm install --frozen-lockfile
cp .env.example .env.local
# Fill in the database URLs and local secrets; see development.md.
psql postgres://postgres:postgres@127.0.0.1:5432/brief_portal -f ../db/bootstrap.sql
set -a && . ./.env.local && set +a
pnpm migrate
pnpm dev          # app origin
pnpm dev:content  # content origin, in a second terminal
```

Then complete `/setup`, and use `pnpm seed` for the built-in patterns or
`pnpm seed:demo` for synthetic demo content. The development guide explains
which environment values are required, how the disposable database harness
works, and how to run the database, HTTP, agent, and browser tests.

## Before you open a pull request

Run the checks that cover your change. At minimum:

```bash
cd web
pnpm typecheck
pnpm lint
pnpm test
```

Add `pnpm test:db` for database, RLS, or migration changes;
`pnpm test:http` or `pnpm test:agent` for API behavior; and `pnpm test:e2e` for
reader, setup, Workbench, or content-origin changes. Migration files are
forward-only: add a new numbered file instead of editing one that has already
been applied, and keep content and database changes compatible with the
[upgrade](upgrade.md) contract.

## Security reports

Do not open a public issue for a vulnerability. Follow
[SECURITY.md](../SECURITY.md) and report privately. Treat authentication,
authorization, row-level security, agent scopes, content isolation, share
links, secrets, and dependency or deployment changes as security-sensitive.

## Documentation and examples

- User and operator documentation lives in `docs/`; start at the
  [documentation index](index.md).
- Keep commands, paths, defaults, and environment names aligned with the code.
- Use synthetic data in examples, screenshots, fixtures, and issue reports.
  Never include tokens, connection strings, private briefings, or personal
  data.
- Update the relevant doc in the same change as user-visible behavior.

## License

Contributions are accepted under the Apache License 2.0, the same license as the
project. The root [CONTRIBUTING.md](../CONTRIBUTING.md) explains the required
sign-off and the contribution terms.
