# Demo mode and the public demo

Briefing Portal has two demo paths:

- the **hosted public demo**, a read-only deployment with synthetic content and
  no sign-in;
- **local demo mode**, a development instance you run yourself.

Neither is a production instance. The live hosted demo is
[**app.brief.harborgovcon.com**](https://app.brief.harborgovcon.com).
Treat only that published hostname as the supported demo; any other hostname in
this repository or its examples is a placeholder.

For the procedure to rebuild, verify, roll back, and monitor the hosted demo,
see the [public demo operations runbook](demo-operations.md).

## What the hosted public demo is

The hosted public demo is a separate Briefing Portal deployment with a narrow,
read-only surface:

- **Synthetic and adapted demo content only.** The seed ships a
  **31-example corpus** of standalone HTML pages adapted from the public,
  Apache-2.0 `html-effectiveness` gallery, plus **six fictional briefings**:
  five semantic documents and one legacy HTML page. The adapted pages are
  public demo content with their own attribution; see
  [Demo assets](demo-assets.md). The six synthetic briefings are written for
  this repository, and every organization, person, repository, metric,
  incident, and quotation in them is invented. Nothing in the seed is customer
  material, private data, or copied proprietary copy.
- **Read-only.** Only `GET` and `HEAD` requests on an allowlist are admitted.
  Everything else receives the same uniform 404 as a missing content bundle.
- **No sign-in.** There is no `/login`, no `/setup`, no magic link, no passkey,
  and no session row. The app resolves one fixed synthetic reader so the
  row-level-security (RLS) read queries have a principal. No browser cookie is
  minted, and a copied or pre-existing session cookie resolves to no user.
- **No email.** The deployment keeps Resend and `EMAIL_FROM` empty and never
  sends mail.
- **A separate database and storage.** The demo must use its own PostgreSQL
  database and its own private Blob store (or local storage during local
  verification). It must not point at a production database or a production
  Blob store.
- **Not production.** It is a showcase of the reading loop. It has no per-user
  accounts, no collaboration, no agent access, and no administrative surface.

## What works

| Surface | What a visitor can do |
|---|---|
| `/` | Browse the demo library, its categories, and the seeded collections |
| `/search` and `/api/search` | Full-text search across the published demo items |
| `/collections` | Land on the seeded, members-visible **Demo library** and **HTML effectiveness** collections |
| `/collections/<id>` | Open that collection and its pinned items |
| `/b/<slug>` | Read a briefing in the app-hosted reader |
| Reader annotations | See existing annotations on semantic items; the seed itself creates no annotation rows |
| Reader original view | Render the adapted HTML examples and the legacy synthetic page from the isolated content origin |
| Reader theme | Have original pages follow the reader's light, dark, or system appearance |

The reader is the same application reader used by a normal instance. The five
synthetic semantic documents render as host-rendered HTML; the corpus pages
and the sixth synthetic legacy page render inside the sandboxed frame from the
cookieless content origin. The corpus includes static documents and
script-capable interactive examples; those scripts run only inside the
sandboxed frame. The original view passes the current appearance as a
presentation-only query value, so adapted pages follow the active theme without
a script bridge. The demo collections are seeded with `members` visibility, so
the synthetic reader can list and open them.

Health probes (`/healthz`, `/api/healthz`) and the authenticated cleanup cron
(`/api/cron/cleanup`, which requires `CRON_SECRET`) are also admitted so the
deployment can be operated without opening an operations UI.

## What is blocked

Every request outside the allowlist gets a uniform `404` with no route-specific
body, and app responses carry `X-Robots-Tag: noindex`. In particular:

| Blocked | Examples |
|---|---|
| Setup and sign-in | `/setup`, `/login`, `/api/auth/*` |
| Agent access | `/api/v1/*`, `/api/mcp`, agent keys, key management |
| Writes | Any non-`GET`/`HEAD` method, annotation create/edit/delete, collection edits, uploads |
| Sharing and export | Share links, share management, PDF export |
| Workbench and owner surfaces | `/workbench`, `/you/*`, `/admin/*` |
| Application content bundles on the app host | `/c/*` |
| Unknown paths | Any path not explicitly allowed, including encoded-separator and traversal attempts |

The content host is narrower still: it serves only token-scoped bundle paths of
the form `/c/<token>/<path>`. Every other path on the content host — including
`/`, `/login`, `/setup`, and `/api/*` — returns the same uniform 404. The app
host never serves content bundles.

The seed also writes `agent_keys_enabled = false` and creates no agent key, so
even a routing mistake would not find a usable key.

## Local verification

You can run the same read-only contract against a local database and local
storage. This is the recommended way to check the demo without a hosted
deployment.

### Prerequisites

- PostgreSQL 17 with the repository's roles, as described in
  [Getting started](getting-started.md).
- A migrated, empty database dedicated to this demo. Do not reuse a database
  that already has a real owner or a different public-demo marker.
- Local storage is supported: set `STORAGE_DRIVER=local`.

### Environment

Add the public-demo settings to `web/.env.local`. The seed reads its own
database URLs; the running app reads the normal runtime URLs, which must point
at the same demo database.

```dotenv
# Public demo read contract.
PUBLIC_DEMO=1
PUBLIC_DEMO_INSTANCE_ID=local-public-demo-2026-01

# Seeder-only settings. Set PUBLIC_DEMO_SEED only for the seed command.
PUBLIC_DEMO_SEED=1
PUBLIC_DEMO_AUTH_DATABASE_URL=postgres://auth_runtime:auth@127.0.0.1:5432/brief_portal
PUBLIC_DEMO_MIGRATE_DATABASE_URL=postgres://migrator:migrate@127.0.0.1:5432/brief_portal

# Runtime database. These must address the same public-demo database.
DATABASE_URL=postgres://app_runtime:app@127.0.0.1:5432/brief_portal
AUTH_DATABASE_URL=postgres://auth_runtime:auth@127.0.0.1:5432/brief_portal

# Local storage.
STORAGE_DRIVER=local
STORAGE_LOCAL_ROOT=./.data/content

# Content origin used by the reader and the seeder.
CONTENT_ORIGIN=http://content.localhost:3001
```

Keep `DEMO_MODE`, `AUTH_RESEND_KEY`, `EMAIL_FROM`, `INSTANCE_SETUP_TOKEN`, and
`AGENT_KEYS_ALLOWED` empty. The public demo does not use the local demo
sign-in and must not carry mail or agent-key configuration; the production
environment check rejects the combination.

Apply the schema, then seed:

```bash
cd web
set -a && . ./.env.local && set +a
MIGRATE_DATABASE_URL="$PUBLIC_DEMO_MIGRATE_DATABASE_URL" pnpm migrate
pnpm seed:public-demo
```

You do not open `/setup` for this path. The seed writes the completed setup
state, the synthetic owner, and the synthetic reader; there is no owner account
to create and no setup token to use.

`pnpm seed:public-demo` requires both `PUBLIC_DEMO=1` and
`PUBLIC_DEMO_SEED=1`. It refuses:

- a production-looking host or database name;
- a remote production DSN reused through `DATABASE_URL`, `AUTH_DATABASE_URL`,
  or `MIGRATE_DATABASE_URL`;
- a database that already carries a different public-demo marker;
- a database that already has a different owner.

Reusing the local development DSNs above is allowed because the hosts are
loopback addresses. Pointing the seeder at a real instance is not.

The seed is **idempotent**. Item IDs, slugs, collection IDs, user IDs, storage
keys, and the instance marker are fixed, and the rows are upserted inside a
transaction with an advisory lock. Rerunning it does not duplicate items,
users, files, or the marker. It also writes the marker last, so a partially
seeded database never looks readable.

Run both local origins as usual:

```bash
pnpm dev          # app:     http://localhost:3000
pnpm dev:content  # content: http://content.localhost:3001
```

Open `http://localhost:3000`. You should see the 37 demo items (31 adapted HTML
examples and six synthetic briefings), the members-visible collections landing,
search results, the reader, and the same 404s for blocked routes. Remove
`PUBLIC_DEMO_SEED` after seeding; keep `PUBLIC_DEMO=1` and
`PUBLIC_DEMO_INSTANCE_ID`, which the running app needs.

### Local storage

With `STORAGE_DRIVER=local`, the seeder writes the demo files under
`STORAGE_LOCAL_ROOT` (usually `web/.data/content`). It uses no network and no
Blob token. The app reads the same keys through the normal local storage
adapter.

## Hosted deployment variables and boundaries

A hosted public demo runs in production mode, so it must also pass the standard
production environment checks: HTTPS origins, distinct app and content
hostnames on different registrable domains, `AUTH_URL` equal to `APP_ORIGIN`,
and a strong `AUTH_SECRET`.

| Variable | Role |
|---|---|
| `PUBLIC_DEMO=1` | Enables the read-only public-demo contract |
| `PUBLIC_DEMO_INSTANCE_ID` | Marker the deployment expects; must match the database row exactly |
| `APP_ORIGIN`, `CONTENT_ORIGIN`, `AUTH_URL` | The two public origins and the auth origin |
| `AUTH_SECRET` | Auth.js secret; still required at startup |
| `DATABASE_URL` | App runtime role for RLS-scoped reads |
| `AUTH_DATABASE_URL` | Auth runtime role for the marker and synthetic reader lookup |
| `PUBLIC_DEMO_AUTH_DATABASE_URL` | Auth-role DSN for the seeder only |
| `PUBLIC_DEMO_MIGRATE_DATABASE_URL` | Migrator-role DSN for the seeder only |
| `PUBLIC_DEMO_SEED=1` | One-shot opt-in for the seed command; remove afterwards |
| `STORAGE_DRIVER` | `local` for local verification; `vercel-blob` for a hosted demo |
| `BLOB_READ_WRITE_TOKEN` | Runtime token for the dedicated demo Blob store when using Blob |
| `PUBLIC_DEMO_BLOB_READ_WRITE_TOKEN` | Seeder-only token for that same demo Blob store |
| `CRON_SECRET` | Optional; authorizes the cleanup cron |

The following must be empty when `PUBLIC_DEMO` is enabled. The startup check
rejects the deployment instead of silently ignoring them:

```text
DEMO_MODE
AUTH_RESEND_KEY
EMAIL_FROM
INSTANCE_SETUP_TOKEN
AGENT_KEYS_ALLOWED
```

There is no `/setup` to complete, no Resend key to verify, and no agent-key
gate to open. The seeder writes `setup_complete = true`, the synthetic owner,
the synthetic non-owner reader, the brand, the demo collections, and the content
directly.

### The marker must match

At seed time the seeder writes the value of `PUBLIC_DEMO_INSTANCE_ID` into
`instance_settings` under `public_demo_instance`. At request time the app reads
that row and the fixed synthetic reader in one statement. The values must match
exactly.

If `PUBLIC_DEMO=1` is set but:

- `PUBLIC_DEMO_INSTANCE_ID` is missing or a placeholder,
- the database has no marker,
- the marker differs, or
- the reader row is missing, inactive, or an owner,

then no reader is returned. The read pages fail closed rather than serve data
anonymously. Changing the deployment marker without reseeding the database
takes the demo down; it does not widen access.

### Dedicated database and Blob store

Use an empty database and a Blob store created for the demo alone:

- Do not reuse production `DATABASE_URL`, `AUTH_DATABASE_URL`, or
  `MIGRATE_DATABASE_URL` as the demo's runtime or seed targets.
- Do not reuse a production `BLOB_READ_WRITE_TOKEN`.
- The seeder requires `PUBLIC_DEMO_BLOB_READ_WRITE_TOKEN` when
  `STORAGE_DRIVER=vercel-blob` and never falls back to
  `BLOB_READ_WRITE_TOKEN`. Every object it writes is private and lives under the
  `demo/` prefix.
- The running app still reads Blob objects through its normal storage adapter,
  so `BLOB_READ_WRITE_TOKEN` must be a token for that same dedicated demo store.
- Local storage is for local verification; a hosted deployment needs storage
  that survives restarts.

The seed refuses a database whose owner is not the fixed synthetic owner. That
check is a guardrail, not proof that a database contains only synthetic data.
Seed only an empty database you created for the demo.

### Operating the hosted deployment

Use the [public demo operations runbook](demo-operations.md) for the in-place
rebuild, postflight verification, rollback and recovery, monitoring and
alerting, secret rotation, incident checklist, and the per-release evidence
record. This page defines the read-only contract; the runbook defines the
procedure an operator follows.

## Security limitations

The public demo is a demonstration, not a confidentiality boundary:

- **Everything seeded is public.** There is no per-visitor identity and no
  private reader scope. Only publish synthetic material.
- **The marker does not make data synthetic.** It proves which instance the
  deployment intends to serve. If real data is loaded into the demo database,
  the members-visible read scope can expose it. The dedicated-database rule and
  the seeder's checks reduce that risk; they do not eliminate operator error.
- **The proxy allowlist is the outer gate.** Path and method containment lives
  in `web/proxy.ts`; the synthetic principal lives in `web/lib/public-demo.ts`.
  A deployment that disables the proxy, changes the allowlist, or routes around
  it loses the read-only guarantee.
- **No accounts means no account-level controls.** There are no sessions,
  profiles, key management, or owner actions to audit. Availability and rate
  limits depend on the hosting platform.
- **No writes means no persistence for visitors.** Annotation, collection,
  share, and upload actions are unavailable; do not expect changes to survive.
- **It is not a production instance.** Do not use it for real briefings,
  private links, customer data, credentials, or any material you would not
  publish.

### Reporting issues

Do not open a public issue, discussion, or pull request for a suspected
vulnerability, and do not include private briefing content in a public report.
Follow the repository's [security policy](../SECURITY.md): use GitHub private
vulnerability reporting when available, or email
[hello@harborgovcon.com](mailto:hello@harborgovcon.com) with
`Security report: Briefing Portal` in the subject line.

Test only the published hosted demo, an instance you own or operate, or one for
which you have explicit written permission. The published demo is read-only and
synthetic; it is not an invitation to probe other deployments or to retain data
you can read.
