# Configuration

Configuration is environment-only. The repository ships two example files:

- `web/.env.example` for `pnpm dev`, tests and a single-process deployment.
- `deploy/portal/.env.example` for the Docker Compose stack, including Caddy.

The public Compose file uses one image for the app, migration and cron services;
it has no ingest profile or source mount. The example covers app and content
hostnames, database role passwords, storage, and the one-time setup token.

Copy an example to the real file, replace every development value and never
commit the result. The examples use reserved `example.test` addresses and
local-only passwords; those are placeholders, not deployable secrets.

Production startup runs `assertProductionEnv()` from `web/instrumentation.ts`.
It collects every issue and fails startup rather than falling back. Outside
production the same getters return local defaults so `next dev`, builds and
tests remain usable.

## Origins and authentication

| Variable | Purpose | Local example | Production rule |
|---|---|---|---|
| `APP_ORIGIN` | Public origin of the application, including the reader and share pages | `http://localhost:3000` | Absolute HTTPS origin; no path, query, fragment or credentials |
| `CONTENT_ORIGIN` | Public origin that serves token-scoped bundle bytes | `http://content.localhost:3001` | Absolute HTTPS origin; different hostname **and registrable domain** from `APP_ORIGIN` |
| `AUTH_URL` | Auth.js base URL | `http://localhost:3000` | Must equal `APP_ORIGIN` |
| `AUTH_TRUST_HOST` | Trust the forwarded host behind Caddy or a platform proxy | `true` | `true` when TLS terminates at a proxy |
| `AUTH_SECRET` | Auth.js signing/encryption secret | `replace-with-32-random-bytes` | At least 32 characters, not a shipped placeholder, not a low-diversity repeated string |
| `DEMO_MODE` | Local demo shortcut; ignored when `NODE_ENV=production` | Commented out | Never enabled in production |
| `PUBLIC_DEMO` | Enables the separate read-only hosted demo principal and route allowlist | Unset | Only on an isolated demo deployment; never on a production instance |
| `PUBLIC_DEMO_INSTANCE_ID` | Must match the seeded `instance_settings.public_demo_instance` marker | Unset | Required when `PUBLIC_DEMO` is on; unique per demo |

`APP_ORIGIN` and `CONTENT_ORIGIN` are deliberately different even in local
development. Host-only cookies are not port-scoped, so `localhost:3000` and
`localhost:3001` would still share a cookie namespace if the hostname were the
same. The local content host uses `content.localhost` to make the boundary real.
Production also rejects two hostnames that share a registrable domain (for
example `portal.example.com` and `content.portal.example.com`).

`AUTH_SECRET` is required in production. Generate a new value per instance, for
example with `openssl rand -base64 48`. Rotating it invalidates existing
sessions. Do not reuse it for another environment.

`DEMO_MODE` accepts `1`, `true`, `yes` or `on`. Outside production it skips the
email-delivery requirement during setup, permits consumer mailbox domains, and
creates the owner session directly after setup. It has no effect in production,
including the Compose app container.

`PUBLIC_DEMO` is a separate, production-safe read-only mode for the hosted
synthetic demo. It creates no session, permits no setup, login, email, agent
keys, or writes, and requires the database marker to match
`PUBLIC_DEMO_INSTANCE_ID`. It must use a dedicated database and Blob store and
must never be enabled on a normal instance. See [Demo](demo.md).

## Database

| Variable | Purpose | Local example | Production rule |
|---|---|---|---|
| `APP_DATABASE_URL` | Pooled `app_runtime` connection. Takes precedence over `DATABASE_URL`; set it on any host where a platform integration manages `DATABASE_URL`. | Unset (optional) | Same role contract as `DATABASE_URL`; the live-session guard checks whichever variable the app pool resolved |
| `DATABASE_URL` | Pooled application connection for `app_runtime` | `postgres://app_runtime:***@127.0.0.1:5432/brief_portal` | Login role with no superuser, no `BYPASSRLS`, no `service_role` membership, and no ownership of `items` |
| `AUTH_DATABASE_URL` | Auth.js adapter and setup connection for `auth_runtime` | `postgres://auth_runtime:auth@127.0.0.1:5432/brief_portal` | Separate login role; never exposed to the app pool |
| `MIGRATE_DATABASE_URL` | Unpooled migration connection for `migrator` | `postgres://migrator:migrate@127.0.0.1:5432/brief_portal` | Only the migration job receives it; never the app runtime |

The app pool reads `APP_DATABASE_URL` first and falls back to `DATABASE_URL`.
The app checks the live session of the resolved connection string before
serving. It refuses a role that is a superuser, has `BYPASSRLS`, is a member
of `service_role`, or owns the `items` table. The refusal logs
`unsafe DATABASE_URL role <name>: …`; the message names `DATABASE_URL` by
tradition even when the pool resolved `APP_DATABASE_URL`. The role must still
be able to become `anon` and `authenticated` within a transaction;
`app_runtime` is created `NOINHERIT` for that reason.

`AUTH_DATABASE_URL` falls back to `DATABASE_URL` when absent in the library
code, but the intended and documented deployment uses a separate
`auth_runtime` connection. The adapter needs access to the auth tables and the
settings keys used by setup.

Run migrations with `MIGRATE_DATABASE_URL` and the schema files in
`db/migrations/`. The migration runner takes an advisory lock, records applied
filenames and checksums in `schema_migrations`, and runs one connection at a
time. `MIGRATIONS_DIR` optionally overrides the migration directory and
defaults to `db/migrations` relative to the runner. The Compose `migrate`
service sets it to `/app/db/migrations`.

### Compose database variables

These are consumed by the `db` and `db-init` services, not by the application.

| Variable | Purpose |
|---|---|
| `POSTGRES_DB` | Database name |
| `POSTGRES_SUPERUSER` | Cluster superuser used by the database image and the one-shot bootstrap |
| `POSTGRES_PASSWORD` | Superuser password; local only in the example |
| `APP_DATABASE_PASSWORD` | Password assigned to `app_runtime` by `db-init` |
| `AUTH_DATABASE_PASSWORD` | Password assigned to `auth_runtime` |
| `MIGRATE_DATABASE_PASSWORD` | Password assigned to `migrator` |
| `INGEST_DATABASE_PASSWORD` | Password assigned to `ingest_runtime` |

The passwords are interpolated into connection URLs, so use URL-safe characters
(no `@`, `:`, `/` or `#`). `db-init` applies `db/bootstrap.sql` (which contains
local-only passwords) and immediately rotates every login role to the values in
the environment before `migrate` or `app` can start. The app service receives
only the app and auth passwords, never the superuser, migrator or ingest
password.

## Email

| Variable | Purpose | Local example | Production rule |
|---|---|---|---|
| `AUTH_RESEND_KEY` | Resend API key for magic links and optional digest mail | Empty | Required for magic-link sign-in and a passing non-demo setup check; non-placeholder |
| `EMAIL_FROM` | Sender address | `brief@example.test` | Required with the same key; a real sender on a verified domain, not a reserved example address |

Setup reports email as failed when `AUTH_RESEND_KEY` is empty, placeholder-like,
or `EMAIL_FROM` is missing or an example address. Demo mode reports email as not
required. Magic links are sent by Auth.js through Resend; the link lifetime is
15 minutes.

## Agent gate, setup and cron

| Variable | Purpose | Local example | Production rule |
|---|---|---|---|
| `AGENT_KEYS_ALLOWED` | Deploy-time half of the agent-key gate | Empty | Set to `1`, `true`, `yes` or `on` only when the agent surface should be available |
| `INSTANCE_SETUP_TOKEN` | One-time capability for `/setup` | `replace-with-a-long-random-token` | At least 32 characters and not a placeholder; remove after setup |
| `CRON_SECRET` | Bearer secret for scheduled routes | Empty | Required when scheduled cleanup/digest/Git routes are enabled; high entropy |

The agent surface requires **both** `AGENT_KEYS_ALLOWED` and the database setting
`agent_keys_enabled` (which itself requires completed setup). One without the
other stays closed. Set the environment flag only after setup, and open the
database half from the owner key page.

`INSTANCE_SETUP_TOKEN` is required while setup is open. Startup does not fail
when it is absent, because the app cannot read the database setup flag during
environment validation; the setup route still requires the token before
accepting input. Remove the variable after setup completes. Setup is protected
by a per-IP attempt budget and writes the owner, brand, allowed domain and
`setup_complete` marker in one transaction. It never creates an agent key and
never opens the agent gate.

`CRON_SECRET` is checked as a bearer token on `/api/cron/cleanup`,
`/api/cron/digest` and `/api/cron/git`. A missing or empty secret makes those
routes fail closed. The Compose `cron` sidecar sends the secret hourly and calls
all three routes; Vercel schedules are declared in `web/vercel.json`.

## Storage

| Variable | Purpose | Local example | Production rule |
|---|---|---|---|
| `STORAGE_DRIVER` | Storage adapter | `local` | `local` or `vercel-blob` |
| `STORAGE_LOCAL_ROOT` | Root directory for the local driver | `./.data/content` | Absolute, persistent path; the app user must be able to write it |
| `BLOB_READ_WRITE_TOKEN` | Private Blob credential | Empty | Required when `STORAGE_DRIVER=vercel-blob`; keep server-side |

The local driver rejects absolute keys, NUL bytes and keys that resolve outside
the root. The Blob driver writes private objects and reads server-side only. No
driver exposes a public URL. The content route resolves a token to a manifest
entry and then to a storage key; a raw key in a request is not accepted.

In Compose, `STORAGE_LOCAL_ROOT=/data/content` and that path is a named volume
shared by the app and the cron sidecar. A backup must include both the database
and this volume.

## Compose and Caddy

| Variable | Purpose | Local example | Production rule |
|---|---|---|---|
| `IMAGE_TAG` | Tag for the app/migrate/cron image | `local` | Deploy an immutable tag, such as the git SHA, so rollback is possible |
| `APP_HOST` | Caddy site address for the app | `app.localhost` | Public hostname or explicit `https://` URL |
| `CONTENT_HOST` | Caddy site address for content | `content.localhost` | Different public hostname and registrable domain |
| `ACME_EMAIL` | ACME account contact for automatic HTTPS | `admin@example.test` | A real operational address |
| `CADDY_HTTP_PORT` | Host port mapped to Caddy port 80 | `8080` | `80` in production |
| `CADDY_HTTPS_PORT` | Host port mapped to Caddy port 443 | `8443` | `443` in production |

The Compose stack maps Caddy to host ports and passes `APP_ORIGIN`,
`CONTENT_ORIGIN` and `AUTH_URL` from the environment file to the app. Keep the
origins in sync with `CADDY_HTTPS_PORT`. For local `.localhost` names Caddy
uses its internal CA; for public hostnames it uses automatic HTTPS.

The content vhost proxies to the same app, whose content-host branch serves
only `/c/*` and returns the uniform 404 for everything else. It adds no cookies
and no CORS headers. The app vhost proxies everything else and sets HSTS and
basic security headers. Both hosts must route to the same application image.

`MCP_INTERNAL_ORIGIN` is an optional Compose value (default
`http://app:3000`) used by the MCP wrapper for internal fetches. It is not a
public origin and should not point at the content host.

## Ingest

The public Compose stack does not ship the legacy Python ingester. The
`ingest_runtime` database role remains because migrations own or reference it,
and `db-init` rotates its password; no ingest service or source mount is
included in the public stack. If you add your own importer, keep it outside the
app runtime and bound it with `instance_settings.import_allow` and
`import_deny`.

## Local and production examples

Local development with `pnpm dev`:

```dotenv
APP_ORIGIN=http://localhost:3000
CONTENT_ORIGIN=http://content.localhost:3001
AUTH_URL=http://localhost:3000
AUTH_TRUST_HOST=true
AUTH_SECRET=<at-least-32-random-characters>
DATABASE_URL=postgres://app_runtime:app@127.0.0.1:5432/brief_portal
AUTH_DATABASE_URL=postgres://auth_runtime:auth@127.0.0.1:5432/brief_portal
MIGRATE_DATABASE_URL=postgres://migrator:migrate@127.0.0.1:5432/brief_portal
INSTANCE_SETUP_TOKEN=<at-least-32-random-characters>
STORAGE_DRIVER=local
STORAGE_LOCAL_ROOT=./.data/content
```

A production shape:

```dotenv
APP_ORIGIN=https://portal.example.com
CONTENT_ORIGIN=https://content.example.net
AUTH_URL=https://portal.example.com
AUTH_TRUST_HOST=true
AUTH_SECRET=<unique-random-secret>
DATABASE_URL=postgres://app_runtime:<password>@db.example.net:5432/brief_portal
AUTH_DATABASE_URL=postgres://auth_runtime:<password>@db.example.net:5432/brief_portal
AUTH_RESEND_KEY=<resend-key>
EMAIL_FROM=briefings@mail.example.com
AGENT_KEYS_ALLOWED=
INSTANCE_SETUP_TOKEN=<one-time-setup-secret>
STORAGE_DRIVER=vercel-blob
BLOB_READ_WRITE_TOKEN=<private-blob-token>
CRON_SECRET=<unique-random-secret>
```

`portal.example.com`, `content.example.net`, `mail.example.com`,
`example.test` and `db.example.net` are documentation placeholders. A bare
reserved example domain (`example.com`, `example.org`, `example.net`,
`example.test`, `example.invalid`) is rejected as a production origin, and the
same domains are rejected as email sender domains, including their subdomains.
Replace every example hostname with a real one before starting the app.

## Secrets and placeholders

Treat these values as secrets and never commit them:

- `AUTH_SECRET` — Auth.js signing material. Rotating it invalidates sessions.
- `INSTANCE_SETUP_TOKEN` — one-time setup capability.
- `CRON_SECRET` — bearer for scheduled routes.
- `AUTH_RESEND_KEY` — mail provider credential.
- `BLOB_READ_WRITE_TOKEN` — private Blob credential.
- `POSTGRES_PASSWORD`, `APP_DATABASE_PASSWORD`, `AUTH_DATABASE_PASSWORD`,
  `MIGRATE_DATABASE_PASSWORD`, `INGEST_DATABASE_PASSWORD` — database
  credentials.

Generate each independently, for example `openssl rand -hex 32`. Do not reuse
one value across instances or environments. `AUTH_SECRET` must survive deploys;
changing it signs every user out. The setup token and cron secret should be
removed or rotated when their purpose ends.

The example files contain values such as `replace-with-32-random-bytes`,
`replace-with-a-long-random-token`, `local-only-*`, `example.test` and empty
mail/Blob keys. They are development placeholders. Production startup rejects
the known placeholder patterns and reserved example origins; the mail setup
check rejects reserved example sender domains. An empty `AUTH_RESEND_KEY` is
valid only in demo mode; an empty `BLOB_READ_WRITE_TOKEN` is valid only when
`STORAGE_DRIVER=local`.

## Validation behavior

In production, startup reports all of the following at once:

- A required origin is missing, not an absolute URL, not HTTPS, includes
  credentials, has a path/query/fragment, or is a reserved placeholder host.
- `APP_ORIGIN` and `CONTENT_ORIGIN` use the same hostname or the same
  registrable domain.
- `AUTH_URL` is not the same origin as `APP_ORIGIN`.
- `AUTH_SECRET` is missing, shorter than 32 characters, a shipped placeholder or
  low-diversity.
- `INSTANCE_SETUP_TOKEN` contains the shipped `replace-with` placeholder or is a
  weak secret when set.

Error messages name variables and never echo secret values. Outside production
the assertion is a no-op and development defaults apply. The setup screen also
rechecks the content-origin separation before writing any settings, so an
instance cannot complete setup with a same-domain content host even if it was
started in a non-production mode.
