# Deploying on Vercel

This guide covers the hosted deployment path: a Vercel project running the
Next.js app, Neon for PostgreSQL, private Vercel Blob for content bytes, Resend
for magic-link email, and two custom hostnames. It is written for the code in
`web/`; the Compose alternative is in [self-hosting.md](self-hosting.md).

Vercel is a project plus managed services. It is not a single deploy command:
you create the database roles and run migrations, connect storage and email,
set environment variables, deploy, and attach both domains. Plan the order
before you start.

## Before you begin

- **Vercel plan:** the committed [`web/vercel.json`](../web/vercel.json)
  schedules a daily cleanup (`0 4 * * *`) and does not schedule `/healthz`.
  Vercel's Hobby plan allows only daily cron runs; adding sub-daily digest or
  Git entries needs a plan that supports sub-daily cron jobs. Confirm the
  current limit for the plan you buy.
- **Neon project:** a database you own, with both its pooled and direct
  connection strings available. Use the direct (unpooled) connection for
  migrations and the pooled connection for the app.
- **Private Vercel Blob store:** the app writes with `access: "private"` and
  reads through the SDK. A public store is not the intended configuration.
- **Resend account and a verified sending domain:** SPF, DKIM, and DMARC set up
  for the domain in `EMAIL_FROM`.
- **Two hostnames on different registrable domains:** for example
  `portal.<your-domain>` and `content.<your-other-domain>`. The app refuses to
  start when the app and content origins share a registrable domain. A separate
  subdomain of the same domain is not enough.
- **DNS control** for both hostnames.

## Overview of the steps

1. Create the production database roles.
2. Run migrations with the unpooled migrator connection.
3. Create the private Blob store and connect it to the project.
4. Configure Resend and sender identity.
5. Import the project, set environment variables, and deploy.
6. Attach the app and content domains.
7. Complete the setup wizard and remove the setup token.
8. Verify the deployment and record backup expectations.

## 1. Database roles

Create a Neon project, then connect as the project owner and create the role
set below. Replace `<database>` with the database name and each password with a
unique, random value (URL-safe characters are simplest).

Do **not** run [`db/bootstrap.sql`](../db/bootstrap.sql) in production. That
file is for disposable local databases: it installs fixed throwaway passwords
and is immediately rotated only by the Compose `db-init` service.

```sql
-- Group roles used by row-level security policies.
create role anon nologin noinherit;
create role authenticated nologin noinherit;
create role service_role nologin noinherit;
create role schema_owner nologin noinherit;

-- Login roles. Use distinct random passwords.
create role app_runtime login noinherit password '<app-password>';
create role auth_runtime login password '<auth-password>';
create role ingest_runtime login bypassrls password '<ingest-password>';
create role migrator login password '<migrator-password>';

-- The app switches into anon/authenticated per transaction.
grant anon, authenticated to app_runtime;

-- Later migrations reassign SECURITY DEFINER functions to ingest_runtime, so
-- the migrator must be a member. schema_owner is part of the standard role set.
grant ingest_runtime to migrator;
grant schema_owner to migrator;

grant usage, create on schema public to migrator, ingest_runtime, schema_owner;
grant usage on schema public to anon, authenticated, app_runtime, auth_runtime;
grant create on database <database> to migrator;
grant connect on database <database>
  to anon, authenticated, app_runtime, auth_runtime, ingest_runtime, migrator;
```

`ingest_runtime` must exist even if you do not run ingestion: the migrations
alter function ownership to it, and the app checks `service_role` membership at
startup. Keep the `bypassrls` attribute on `ingest_runtime` only; the app
runtime and auth runtime must never have it.

Role contract:

| Role | Used for | Must not be able to |
|---|---|---|
| `app_runtime` | `DATABASE_URL`; request queries with transaction-local identity | Bypass RLS, own `items`, or be a `service_role` member |
| `auth_runtime` | `AUTH_DATABASE_URL`; Auth.js adapter tables and setup | Read library content through app policies |
| `migrator` | `MIGRATE_DATABASE_URL`; schema changes only | Serve application traffic |
| `ingest_runtime` | Optional import/projection worker; `BYPASSRLS` | Serve application traffic |
| `service_role` | Group role referenced by policies and startup checks | Log in |

The app verifies the **live session**, not just the connection string. If
`DATABASE_URL` authenticates as a superuser, a `BYPASSRLS` role, a member of
`service_role`, or the owner of `items`, database access and health checks fail
with an unsafe-role error.

## 2. Run migrations

Run the migration runner from a checkout, with the **unpooled** migrator
connection string. Neon's pooled endpoint can break session-level advisory
locking; the direct endpoint is the correct one for migrations.

```bash
cd web
pnpm install
MIGRATE_DATABASE_URL='postgresql://migrator:<migrator-password>@<direct-host>/<database>?sslmode=require' \
  pnpm migrate
```

The runner:

- takes a fixed session advisory lock, so two deploys cannot migrate at once;
- creates `schema_migrations` if needed and applies every
  `db/migrations/*.sql` file in lexicographic order;
- stores each filename, SHA-256 checksum, timestamp, and duration;
- skips files already recorded with the same checksum, and refuses to continue
  if an applied file changed;
- wraps each migration in a transaction and exits non-zero on failure.

Apply the whole sequence. Do not run `psql -f db/migrations/0001_init.sql` as a
shortcut: later migrations add functions, grants, and policies that setup and
the app require.

Keep `MIGRATE_DATABASE_URL` out of Vercel's environment. It belongs in the
shell that runs migrations, not in the deployed app. Set `DATABASE_URL` and
`AUTH_DATABASE_URL` for the app to pooled runtime connections.

If you deploy a new release that includes migrations, run them **before**
promoting that release. A build does not apply migrations.

## 3. Private Blob storage

Create a Blob store with private access and connect it to the Vercel project.
Copy its read-write token into `BLOB_READ_WRITE_TOKEN`; the web storage adapter
reads that variable and does not use OIDC variable names.

```dotenv
STORAGE_DRIVER=vercel-blob
BLOB_READ_WRITE_TOKEN=<blob-read-write-token>
```

The app uploads and reads through `@vercel/blob` with private access. Do not
expose a permanent blob URL as access control, and do not point the app at a
public store. The content route performs the authorization check and then
streams bytes on the separate content origin.

Local storage is not usable on Vercel: function filesystems are ephemeral.
`STORAGE_DRIVER=local` exists for development and the Compose stack. The web
adapter implements only `local` and `vercel-blob`; it has no S3 driver.

Private Blob range reads currently fall back to a full-object response in the
storage adapter rather than claiming a partial range. Do not assume HTTP Range
streaming for large media without testing it against your store.

## 4. Resend and sender identity

1. Verify the sending domain in Resend and publish its SPF, DKIM, and DMARC
   records.
2. Set `AUTH_RESEND_KEY` and `EMAIL_FROM` in the Vercel environment.
3. Use a real mailbox or sender on the verified domain. Reserved documentation
   domains (such as `example.com` and `example.test`) are treated as
   placeholders, and setup reports email as failed.
4. Sign-in is a magic link. The app normalizes the address, checks the
   instance's allowed domain and exact-address allowlist, and refuses inactive
   users with the same neutral response.

Optional digest email is separate from sign-in. It sends only when
`DIGEST_EMAIL_ENABLED` is truthy **and** the Resend credentials are usable.
Leave it unset unless you want the digest cron to send mail.

Consumer mailbox domains (for example `gmail.com`) are rejected in production.
The owner can add exact addresses through setup or **Admin → Access**; an exact
address is allowed even when the instance allowed domain is empty or different.

## 5. Vercel project and environment

Import the repository into Vercel and set the **Root Directory** to `web/`.
Use the Next.js framework preset. The project needs the Node.js runtime for
database routes; the health and content routes declare it explicitly.

Set these variables for Production. Set equivalent values for Preview only if
you also give each preview environment its own origins.

| Variable | Required | Notes |
|---|---|---|
| `APP_DATABASE_URL` | Optional | Pooled `app_runtime` connection for the app pool; takes precedence over `DATABASE_URL`. Set it when a platform integration (Neon on Vercel Marketplace) owns and rewrites `DATABASE_URL` |
| `DATABASE_URL` | Yes | Pooled `app_runtime` connection |
| `AUTH_DATABASE_URL` | Yes | Pooled `auth_runtime` connection |
| `AUTH_SECRET` | Yes | At least 32 random characters; unique per environment |
| `AUTH_URL` | Yes | Must equal `APP_ORIGIN` exactly |
| `AUTH_TRUST_HOST` | Yes | `true` behind Vercel; callback URLs depend on it |
| `APP_ORIGIN` | Yes | `https://portal.<your-domain>` |
| `CONTENT_ORIGIN` | Yes | `https://content.<your-other-domain>`; different registrable domain |
| `STORAGE_DRIVER` | Yes | `vercel-blob` on Vercel |
| `BLOB_READ_WRITE_TOKEN` | Yes | Private Blob read-write token |
| `AUTH_RESEND_KEY` | Yes for sign-in | Resend API key |
| `EMAIL_FROM` | Yes for sign-in | Sender on the verified domain |
| `INSTANCE_SETUP_TOKEN` | Yes until setup | Random, at least 32 characters; remove after setup |
| `CRON_SECRET` | Yes | Bearer secret for cron routes |
| `AGENT_KEYS_ALLOWED` | Optional | Deploy half of the agent-key gate; closed unless truthy |
| `DIGEST_EMAIL_ENABLED` | Optional | Enables digest email when truthy |
| `MCP_INTERNAL_ORIGIN` | Optional | Internal base for MCP self-calls; defaults to the app origin |
| `GIT_*`, `GITHUB_TOKEN` | Optional | Git projection only; also needs a worker database URL |

Generate independent random values; do not reuse one across environments:

```bash
openssl rand -hex 32   # AUTH_SECRET, INSTANCE_SETUP_TOKEN, CRON_SECRET
openssl rand -hex 24   # each database role password
```

`APP_ORIGIN`, `CONTENT_ORIGIN`, and `AUTH_URL` must be absolute **https**
origins with no path, query, or fragment. Production startup rejects
placeholders, weak secrets, and same-domain app/content pairs. Never put
secrets in `NEXT_PUBLIC_*` variables.

### Integration-managed `DATABASE_URL`

A platform integration can own and rewrite `DATABASE_URL`. The Neon
integration on Vercel Marketplace is the concrete case: it re-syncs the
project variables and sets `DATABASE_URL` to `neondb_owner`, a role with
`BYPASSRLS` and `service_role` membership.

- The app's DSN belongs in `APP_DATABASE_URL` on a Marketplace-connected
  project. The app pool reads `APP_DATABASE_URL` first and falls back to
  `DATABASE_URL`, so the integration keeps `DATABASE_URL` for itself.
- After any integration change, verify the role the app actually connects
  as, not the variable. A fresh deployment whose `/healthz` returns
  `{"ok":false}` while older instances still answer is this failure. The
  probe body never names the role; the app or function logs carry the
  `unsafe DATABASE_URL role <name>: …` line.
- Never loosen `assertAppRole` to make a deploy pass. The guard is what
  keeps RLS meaningful. Point `APP_DATABASE_URL` at the `app_runtime` DSN
  instead.

Deploy the project. If startup fails, the function logs show the environment
assertion listing every problem it found; see
[troubleshooting.md](troubleshooting.md).

### Platform body limits

Vercel Functions cap request and response bodies at 4.5 MB. This is a platform
limit, so it applies even where the app allows more:

- `web/next.config.ts` sets a 10 MB server-action body limit.
- The agent asset route reads at most 11 MB of request JSON for an asset.
- Neither raises the Vercel cap, and base64 adds overhead, so the effective
  upload ceiling on Vercel is below 4.5 MB of file bytes.

Keep document bundles and media within the platform cap, or use the agent asset
API to place large objects in the private Blob store rather than uploading them
through a function request. Large response bodies (for example an HTML bundle
served from the content route) are also subject to the response cap.

## 6. Cron

[`web/vercel.json`](../web/vercel.json) is the source of truth for scheduled
jobs. The committed entries are:

| Route | Schedule | Purpose |
|---|---|---|
| `/api/cron/cleanup` | `0 4 * * *` | Expired sessions, verification tokens, and share links |

`/healthz` is a database-backed liveness probe and is **not scheduled**. On a
Neon Free project every scheduled query wakes compute for 5 minutes, so a
15-minute probe alone spent about 61 of the 100 CU-hour monthly allowance
(2026-12-18). Call it on demand, or from a monitor only if you accept the
compute cost.

Do not add the same schedules with a CLI command; that duplicates them. Edit
`vercel.json` and redeploy.

`/api/cron/digest` and `/api/cron/git` exist but are not scheduled by default.
Add entries only after configuring digest email or Git projection.

All three cron API routes reject requests without `Authorization: Bearer
$CRON_SECRET` by returning 404, so set `CRON_SECRET` in the project. Vercel's
cron invocations include that bearer header when the variable is present;
verify the behavior for your plan before relying on it. Cron delivery is
best-effort and may duplicate, so handlers are written to be retry-safe.

`/healthz` is public: it reads no secret and returns only `{"ok":true|false}`.
It is a probe, not an alerting system.

## 7. Domains and content isolation

Add both hostnames to the same Vercel project and create the DNS records Vercel
shows for each. For subdomains this is typically a CNAME; use the exact values
from the dashboard rather than guessing an apex record.

- App domain: serves the application, sign-in, setup, API, and the
  authenticated reader.
- Content domain: a separate cookieless origin that serves only `/c/*`.
  Requests to app paths on the content host return 404 and set no cookie.

The routing is by `Host`, backed by the configured origins:

- `CONTENT_ORIGIN` must be a different registrable domain from `APP_ORIGIN`.
- The app's CSP `frame-src` is exactly `CONTENT_ORIGIN`, never `'self'`.
- The session cookie is host-only on the app origin (`__Host-` in HTTPS) and
  must never reach the content origin.
- Content tokens are short-lived, opaque, and scoped to one item, changeset,
  manifest, and mode. Invalid, expired, cross-item, traversal, and
  not-in-manifest requests all return the same 404.

Preview deployments need their own app and content hostnames, or the
production assertion will fail for that environment. Do not point previews at
the production content origin.

## 8. Setup and go-live

Open the app origin:

```text
https://portal.<your-domain>/setup?token=<INSTANCE_SETUP_TOKEN>
```

Setup records the owner, allowed domain and exact addresses, instance name,
branding, and visual material. It checks the database, a storage
write/read/delete round-trip, and email configuration, and it reports real
failures rather than claiming success. Setup does not complete while a check
fails, and it closes the route once complete.

Agent keys remain closed by default. Opening them requires **both**
`AGENT_KEYS_ALLOWED` (deploy-time) and the database half enabled by the owner
from **Agent keys** at `/you/keys`.
Do not set `AGENT_KEYS_ALLOWED` merely to make setup pass; setup does not need
it.

After setup:

1. Remove `INSTANCE_SETUP_TOKEN` from the Vercel environment and redeploy.
2. Rotate or confirm every production secret is unique and random.
3. Confirm `MIGRATE_DATABASE_URL` is absent from the Vercel environment.
4. Run the smoke test if you have a shell with `curl`.
5. Record where database and blob backups are stored.

## 9. Verification checklist

- [ ] `/healthz` returns 200 with `{"ok":true}`.
- [ ] `/api/healthz` returns the same body (alias).
- [ ] Setup completed once; `/setup` no longer renders the wizard, and the
      token is gone from the environment.
- [ ] A magic link arrives from the verified sender.
- [ ] A new address outside the allowed domain is refused with the same neutral
      response as an unknown account.
- [ ] Anonymous access to `/` shows sign-in and leaks no private titles.
- [ ] A share link works while logged out, and expiry, single-use, and
      revocation behave as configured.
- [ ] The content origin returns 404 without a token and 404 for expired or
      revoked tokens.
- [ ] The content origin returns 404 for app paths and sends no `Set-Cookie`.
- [ ] The app and content origins are on different registrable domains.
- [ ] Cron routes return 404 without the bearer secret and succeed with it.
- [ ] `schema_migrations` contains every forward migration, with no checksum
      failures on a second run.
- [ ] Database and blob backups exist off Vercel, and a restore has been
      drilled.
- [ ] `MIGRATE_DATABASE_URL` does not exist in the deployment environment.

The smoke helper in [`deploy/portal/smoke.sh`](../deploy/portal/smoke.sh) can
check health, HSTS, cookie flags, content-host isolation, and the environment
when given `--vercel --vercel-env production`. It reports unobservable checks
as `SKIP`.

## Upgrades and rollback

- Run new migrations with the unpooled migrator DSN before promoting the build
  that needs them.
- Promote the previous Vercel deployment for an application-only rollback.
- Migrations are additive by convention. For a bad migration, restore the
  database to a point before it started, then redeploy the previous build.
- Restore Blob objects from the same backup set as the database. A
  database-only restore leaves content metadata pointing at missing bytes.
- Never roll back by pointing an older site at the new database.

## Backup expectations

Vercel does not back up your application data for you:

- **Database:** Neon provides point-in-time restore for the history window
  included with your plan. Confirm the window meets your recovery point
  objective. For longer retention, take your own `pg_dump -Fc` on a schedule.
- **Blobs:** private Blob has no snapshot. Enumerate the store, copy the bytes
  to a destination outside Vercel, and keep a SHA-256 inventory next to the
  database dump. The authoritative blob keys and hashes live in
  `changesets.files`.
- **Drill the pair:** restore the dump into a scratch database and the blobs
  into a scratch directory, then compare every `blob_key` and `sha256`. The
  repository does not ship a backup or restore script for you; treat this as an
  operator runbook and prove it before you need it.

Choose and record recovery point and recovery time targets for your instance.
No provider default substitutes for a tested restore.
