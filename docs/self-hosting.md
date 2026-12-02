# Self-hosting with Docker Compose

This guide describes the self-hosted deployment path. A single Docker Compose
stack runs PostgreSQL, one-shot database setup and migration jobs, the Next.js
app, an hourly maintenance sidecar, and Caddy for TLS. The stack lives in
[`deploy/portal/docker-compose.yml`](../deploy/portal/docker-compose.yml)
and [`deploy/portal/.env.example`](../deploy/portal/.env.example).

This is not a one-command install. You must supply a real environment file,
two public hostnames on separate registrable domains, and DNS that points at
the host before the stack can serve traffic. Vercel is an alternative
deployment target; see [deployment-vercel.md](deployment-vercel.md).

## What the stack runs

| Service | Role | Lifecycle |
|---|---|---|
| `db` | PostgreSQL 17 with a persistent `brief_pgdata` volume | Long-running |
| `db-init` | Applies `db/bootstrap.sql` as the cluster superuser, then rotates every login role to the password from `.env` | One-shot; must exit 0 |
| `migrate` | Applies `db/migrations/*.sql` as `migrator`; the only container with `MIGRATE_DATABASE_URL` | One-shot; must exit 0 |
| `app` | Next.js server on port 3000; reads `DATABASE_URL` (`app_runtime`) and `AUTH_DATABASE_URL` (`auth_runtime`) | Long-running |
| `cron` | Calls the cleanup, digest, and Git routes once an hour with `CRON_SECRET` | Long-running sidecar |
| `caddy` | Terminates TLS and proxies both hostnames to `app` | Long-running |

`app` starts only after `db` is healthy and `migrate` has completed
successfully. `caddy` starts only after `app` is healthy. The maintenance
sidecar starts after `app` is healthy and then loops hourly.

## Requirements

- A Linux host (or macOS for local evaluation) with Docker Engine and the
  Compose v2 plugin.
- Two hostnames on **different registrable domains**, for example
  `portal.<your-domain>` and `content.<your-other-domain>`. They may point at
  the same host.
- DNS control for both names.
- Inbound TCP 443 for HTTPS, and TCP 80 for ACME HTTP challenges and the
  automatic HTTP-to-HTTPS redirect. Both are published in the example Compose
  file; keep them reachable in production.
- Outbound HTTPS from the host for image pulls, certificate issuance, and
  Resend API calls.
- A Resend account with a verified sending domain if you want email sign-in.

The app refuses to start in production when `APP_ORIGIN` and `CONTENT_ORIGIN`
are the same hostname or share a registrable domain. Host-only session cookies
are not port-scoped, so a different port is not sufficient separation.

## Configure the environment

```bash
cd deploy/portal
cp .env.example .env
```

Edit `.env` before the first start. The Compose file uses `${VAR:?set VAR in
deploy/portal/.env}` for required values, so a missing value stops the stack
with a clear error instead of silently defaulting.

### Required values

| Variable | Purpose |
|---|---|
| `POSTGRES_DB`, `POSTGRES_PASSWORD` | Database name and cluster superuser password |
| `APP_DATABASE_PASSWORD`, `AUTH_DATABASE_PASSWORD` | Runtime role passwords; handed to `app` |
| `MIGRATE_DATABASE_PASSWORD` | Migration role password; handed only to `migrate` |
| `INGEST_DATABASE_PASSWORD` | Password for the reserved `ingest_runtime` role; rotated by `db-init`. No ingest service ships in the public stack |
| `APP_ORIGIN` | Public app origin, `https://portal.<your-domain>` |
| `CONTENT_ORIGIN` | Public content origin, `https://content.<your-other-domain>` |
| `AUTH_URL` | Must equal `APP_ORIGIN` exactly |
| `AUTH_SECRET` | At least 32 characters, random, unique to this deployment |
| `INSTANCE_SETUP_TOKEN` | One-time token for the first-run setup wizard; at least 32 random characters |
| `CRON_SECRET` | Bearer secret for the maintenance routes; random and high-entropy |
| `APP_HOST`, `CONTENT_HOST` | Bare hostnames Caddy serves; use public names in production |
| `ACME_EMAIL` | Contact address for the ACME account |

`AUTH_RESEND_KEY` and `EMAIL_FROM` are not required by the Compose file, but
setup reports email as failed outside demo mode unless both are usable.
`EMAIL_FROM` must be an address on a domain you verified with Resend; the
reserved documentation domains (`example.com`, `example.test`, and similar) are
treated as placeholders.

`AGENT_KEYS_ALLOWED` is closed by default. Set it to `true`, `1`, `on`, or
`yes` only when you intend to use agent keys **and** the owner has enabled the
database half from **Agent keys** at `/you/keys`. Both halves are required.

Passwords are embedded in connection URLs, so use URL-safe characters. Hex is a
safe choice:

```bash
openssl rand -hex 24   # each database password
openssl rand -hex 32   # AUTH_SECRET, INSTANCE_SETUP_TOKEN, CRON_SECRET
```

`IMAGE_TAG` selects the app image tag shared by `app`, `migrate`, and `cron`.
For production, build and record one tag per release, ideally the Git SHA, so
you can redeploy the previous image for rollback.

### Production hostnames

```dotenv
APP_HOST=portal.<your-domain>
CONTENT_HOST=content.<your-other-domain>
CADDY_HTTP_PORT=80
CADDY_HTTPS_PORT=443
APP_ORIGIN=https://portal.<your-domain>
CONTENT_ORIGIN=https://content.<your-other-domain>
AUTH_URL=https://portal.<your-domain>
```

Create DNS records for both hostnames that resolve to the host. Use bare
hostnames without a scheme in `APP_HOST` and `CONTENT_HOST`; Caddy then obtains
public certificates automatically.

## Start the stack

```bash
cd deploy/portal
docker compose up -d --build
```

Watch the one-shot jobs. Both must exit with status 0:

```bash
docker compose ps -a
docker compose logs db-init
docker compose logs migrate
```

The startup order is deliberate:

1. `db` starts and passes its `pg_isready` healthcheck.
2. `db-init` runs `db/bootstrap.sql`. That file creates the local role set with
   fixed throwaway passwords; `db-init` immediately replaces every login role
   password with the value from `.env`. It exits before anything else can use
   the roles.
3. `migrate` takes a session advisory lock and applies each forward migration in
   lexicographic order, recording filename, checksum, and duration in
   `schema_migrations`. Re-running it is safe and skips already-applied files.
4. `app` starts and exposes port 3000 only on the internal network.
5. `cron` begins its hourly loop.
6. `caddy` starts and serves both hostnames.

Migration files named `*_down.sql` are rollback files, not part of the forward
sequence, and are never applied by the runner.

## First-run setup

Open:

```text
https://portal.<your-domain>/setup?token=<INSTANCE_SETUP_TOKEN>
```

The setup page pre-fills the token from the query string. It performs three
checks and reports their real results:

- **Database:** a query succeeds through the auth pool.
- **Storage:** a write, read, and delete round-trip succeeds.
- **Email:** a non-placeholder Resend key and sender are configured. Delivery
  is verified by the first sign-in, not by the setup page.

Setup does not complete while any check fails.

Setup records the owner, the allowed email domain, exact allowed addresses,
instance name, branding, and visual material. It does not create an
agent key. When setup completes, the route closes.

After setup, rotate `INSTANCE_SETUP_TOKEN` to a new random value and recreate
the app:

```bash
# Replace the INSTANCE_SETUP_TOKEN line in .env with: openssl rand -hex 32
docker compose up -d app
```

The Compose file treats the variable as required for interpolation, so deleting
the line makes `docker compose up` fail. Rotate it instead. The setup route is
closed once setup completes, so the old token is no longer accepted.

The Compose image ships the migration runner but not the developer scripts, and
it does not expose a bootstrap link generator. Configure Resend before setup and
confirm delivery with the first sign-in. The local development path in
[`web/README.md`](../web/README.md#local-development) has `pnpm mint-link` for
an existing active user, but it runs from a checkout, not from the deployed
container.

## TLS

### Production

With bare public hostnames and ports 80/443, Caddy obtains and renews
certificates automatically. Keep the `brief_caddy` and `brief_caddy_config`
volumes; they hold the certificate and account state. If another proxy already
terminates TLS in front of this stack, map Caddy to loopback ports and forward
the original `Host` header and forwarded-protocol headers unchanged.

### Local evaluation

The shipped `.env.example` uses `app.localhost` and `content.localhost` with
host ports 8080/8443. Caddy serves those over TLS using its internal CA. Trust
the root certificate once per machine, or every browser request will warn:

```bash
cd deploy/portal
docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt ./caddy-root.crt

# macOS
sudo security add-trusted-cert -d -r trustRoot \
  -k /Library/Keychains/System.keychain ./caddy-root.crt

# Debian/Ubuntu
sudo cp ./caddy-root.crt /usr/local/share/ca-certificates/brief-portal-caddy.crt
sudo update-ca-certificates
```

Then open `https://app.localhost:8443/setup?token=...`. The local origins and
ports in `.env` must match the mapped HTTPS port. The root certificate is a
local development artifact; do not distribute or trust it for production.

## Storage

The Compose stack sets `STORAGE_DRIVER=local` and mounts the `brief_content`
volume at `/data/content`. Blob keys are paths under that root. The app, not
Caddy, serves content bytes; the app's content-host branch serves only `/c/*`
and returns the uniform 404 for every other path. Caddy adds no cookies or CORS
headers.

Local storage is not an object store with replication or lifecycle rules.
Protect the volume, include it in every backup, and keep it on a filesystem with
enough free space for the full library plus working headroom.

`STORAGE_DRIVER=vercel-blob` is intended for Vercel. It requires
`BLOB_READ_WRITE_TOKEN` and network access to Vercel Blob; the web storage
adapter supports only `local` and `vercel-blob`, not S3.

## Maintenance sidecar and email

The `cron` service calls `/api/cron/cleanup`, `/api/cron/digest`, and
`/api/cron/git` once an hour with `Authorization: Bearer $CRON_SECRET`. Each
route returns 404 when the secret is missing or wrong. The sidecar logs each
result and keeps looping; it does not retry a failed call until the next hour.

- `cleanup` removes expired sessions, verification tokens, and share links.
- `digest` only sends email when `DIGEST_EMAIL_ENABLED` is truthy and Resend
  credentials are usable; otherwise it skips.
- `git` skips cleanly when Git projection is not configured.

If you enable Git projection, set `GIT_PROVIDER`, `GIT_REPO`, and the related
worker variables, and give the worker a database URL for a role that can read
changesets. Projection failures remain visible as failed status in the app and
are retried on the next run.

## Health checks

Public probes:

- `GET /healthz`
- `GET /api/healthz` (alias)

Both run a database query through the app runtime role. They return
`{"ok":true}` with 200 or `{"ok":false}` with 503 and never expose pool, role, or
error details. A 503 can therefore mean the database is unreachable **or** the
app runtime role is misconfigured; check the app logs rather than probing for
details.

The `app` container also has a Docker healthcheck against `/healthz`. To check
the deployed surface, including TLS/HSTS, cookie flags, content-host isolation,
and the absence of `MIGRATE_DATABASE_URL` in the app environment:

```bash
deploy/portal/smoke.sh \
  --app-url https://portal.<your-domain> \
  --content-url https://content.<your-other-domain>
```

The script reports anything it cannot observe as `SKIP`, never as a pass.

## Upgrade

1. Read the release notes and back up the database and content volume first.
2. Fetch the new revision and review new migrations.
3. Build and tag the new image, then set `IMAGE_TAG` to the new value in
   `.env`.
4. Run `docker compose up -d --build`.
5. Confirm `db-init` and `migrate` exited 0, then check `/healthz` and the smoke
   test.

Migrations are forward-only and checksummed. If an applied migration file
changes, the runner refuses to continue rather than silently diverge; add a new
migration instead. If a release requires a schema rollback, restore the
database and the matching content volume from the same backup set.

To roll back an application-only change, set `IMAGE_TAG` to the previous tag and
run `docker compose up -d`. Do not roll back a schema change by pointing the app
at an older database dump without restoring the matching content.

## Backup and restore expectations

The repository does not ship backup or restore scripts. Treat backup as an
operator responsibility and test the restore path before you depend on it.

At minimum, capture these as one consistent set:

- The PostgreSQL database, via `pg_dump -Fc` (or a filesystem/physical backup
  with the database stopped).
- The `brief_content` volume, preserving relative paths.
- The application `IMAGE_TAG` and the migration ledger state, so a restore can
  be matched to the running code.

Because row-level security is forced on the catalog tables, dump with a
superuser or a role with `BYPASSRLS`; `migrator` and `app_runtime` are not
sufficient. Restore the database and content together: metadata without bytes
produces broken documents, and bytes without metadata are not addressable.
Verify a restore into a scratch database and scratch volume, and compare
`changesets.files` blob keys and SHA-256 values against the restored tree.

Choose your own recovery point and time objectives and record them. A practical
starting point is a daily backup with a shorter retention of weekly copies, but
the right cadence depends on how much library activity you can afford to
recreate.

## Security checklist

- Do not publish PostgreSQL. Only `app` and the one-shot services use it.
- Use unique database passwords and secrets; never reuse the local-only values
  from `.env.example`.
- Keep the app runtime role non-superuser and non-`BYPASSRLS`; the app refuses
  database access with an unsafe role, and health checks fail.
- Keep `MIGRATE_DATABASE_URL` out of the `app` environment. Compose enforces
  this by passing it only to `migrate`.
- Rotate or remove `INSTANCE_SETUP_TOKEN` after setup. The setup route is closed
  either way.
- Leave `AGENT_KEYS_ALLOWED` closed unless you have reviewed the agent surface
  and enabled the database half.
- Keep the Caddy certificate volumes private and renew certificates before
  expiry (Caddy does this automatically while running).
- Put the host behind a firewall that exposes only 80/443 (and SSH from
  trusted addresses).

For common failures, see [troubleshooting.md](troubleshooting.md).
