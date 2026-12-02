# Docker Compose deployment

This directory contains a self-hosted stack for the Briefing Portal: PostgreSQL,
two one-shot database jobs, the Next.js app, an hourly maintenance sidecar, and
Caddy for TLS. The stack is defined in
[`docker-compose.yml`](docker-compose.yml), configured through
[`.env.example`](.env.example), and served through [`Caddyfile`](Caddyfile).

This is not a one-command install. You must supply a real environment file, two
public hostnames on separate registrable domains, and DNS that points at the
host before the stack can serve traffic. For the hosted path, see
[deployment-vercel.md](../../docs/deployment-vercel.md); this README does not
repeat that guide.

## Requirements

- A Linux host (or macOS for local evaluation) with Docker Engine and the
  Compose v2 plugin.
- Two hostnames on **different registrable domains**, for example
  `portal.<your-domain>` and `content.<your-other-domain>`. They may resolve to
  the same host.
- DNS control for both names, with A/AAAA records pointing at the host.
- Inbound TCP 443 for HTTPS and TCP 80 for ACME HTTP challenges and the
  HTTP-to-HTTPS redirect. Both are published by the example Compose file; keep
  them reachable in production.
- Outbound HTTPS for image pulls, certificate issuance, and email delivery.
- A Resend account with a verified sending domain if you want email sign-in.
- `openssl` (or another random generator) to create secrets.

The app refuses to start in production when `APP_ORIGIN` and `CONTENT_ORIGIN`
share a hostname or registrable domain. Host-only cookies are not port-scoped,
so using a different port is not sufficient separation.

## What the stack runs

| Service | Role | Lifecycle |
|---|---|---|
| `db` | PostgreSQL 17 with the persistent `brief_pgdata` volume | Long-running |
| `db-init` | Applies `db/bootstrap.sql` as the cluster superuser, then rotates every login role to the password from `.env` | One-shot; must exit 0 |
| `migrate` | Applies `db/migrations/*.sql` as `migrator`; the only service given `MIGRATE_DATABASE_URL` | One-shot; must exit 0 |
| `app` | Next.js server on port 3000; uses `DATABASE_URL` (`app_runtime`) and `AUTH_DATABASE_URL` (`auth_runtime`) | Long-running |
| `cron` | Calls the cleanup, digest, and Git routes with `CRON_SECRET` | Long-running sidecar |
| `caddy` | Terminates TLS and proxies both hostnames to `app` | Long-running |

Startup order is enforced by Compose dependencies:

1. `db` starts and passes its `pg_isready` healthcheck.
2. `db-init` runs `db/bootstrap.sql`, then replaces every login role password
   with the value from `.env`. Nothing else uses those roles until it exits.
3. `migrate` takes a session advisory lock and applies forward migrations in
   lexicographic order, recording filename, checksum, and duration in
   `schema_migrations`. Re-running it is safe and skips applied files.
4. `app` starts and listens on port 3000 on the internal network only.
5. `cron` starts its hourly loop and `caddy` begins serving both hostnames.

Migration files ending in `_down.sql` are rollback artifacts, not part of the
forward sequence, and are never applied by the runner.

## Configure the environment

```bash
cd deploy/portal
cp .env.example .env
```

Edit `.env` before the first start. The Compose file uses
`${VAR:?set VAR in deploy/portal/.env}` for required values, so a missing value
stops the stack with a clear error instead of silently defaulting. `.env` is
git-ignored; never commit real secrets.

### Required values

| Variable | Purpose |
|---|---|
| `IMAGE_TAG` | App image tag shared by `app`, `migrate`, and `cron`; use the Git SHA for a release |
| `POSTGRES_DB`, `POSTGRES_PASSWORD` | Database name and cluster superuser password |
| `APP_DATABASE_PASSWORD`, `AUTH_DATABASE_PASSWORD` | Runtime role passwords handed to `app` |
| `MIGRATE_DATABASE_PASSWORD` | Migration role password handed only to `migrate` |
| `INGEST_DATABASE_PASSWORD` | Ingest role password; required by `db-init` and the migrations |
| `APP_ORIGIN`, `CONTENT_ORIGIN` | Public app and content origins, on separate registrable domains |
| `AUTH_URL` | Must equal `APP_ORIGIN` exactly |
| `AUTH_SECRET` | At least 32 random characters, unique to this deployment |
| `INSTANCE_SETUP_TOKEN` | One-time token for the first-run setup wizard |
| `CRON_SECRET` | Bearer secret for the maintenance routes |
| `APP_HOST`, `CONTENT_HOST` | Bare hostnames Caddy serves |
| `ACME_EMAIL` | Contact address for the ACME account |

`STORAGE_DRIVER=local` and `STORAGE_LOCAL_ROOT=/data/content` are the Compose
storage defaults. Do not set `BLOB_READ_WRITE_TOKEN` on this stack; it belongs
to the Vercel deployment.

`AUTH_RESEND_KEY` and `EMAIL_FROM` are not required by Compose, but setup
reports email as failed outside demo mode unless both are usable. `EMAIL_FROM`
must be an address on a domain verified with Resend; reserved documentation
domains such as `example.com` and `example.test` are treated as placeholders.

`AGENT_KEYS_ALLOWED` is closed by default. Set it to `true`, `1`, `on`, or `yes`
only when agent keys are intended **and** the owner enables the database half
from **Agent keys** at `/you/keys`. Both halves are required.

Passwords are embedded in connection URLs, so use URL-safe characters. Hex is a
safe choice:

```bash
openssl rand -hex 24   # each database password
openssl rand -hex 32   # AUTH_SECRET, INSTANCE_SETUP_TOKEN, CRON_SECRET
```

Replace every `replace-with-*` value. Record one `IMAGE_TAG` per release so a
previous image can be redeployed; the default `local` is only for evaluation.

## Hosts, DNS, and ports

### Local evaluation

The shipped `.env.example` serves `app.localhost` and `content.localhost` on
host ports 8080 and 8443:

```dotenv
APP_HOST=app.localhost
CONTENT_HOST=content.localhost
CADDY_HTTP_PORT=8080
CADDY_HTTPS_PORT=8443
APP_ORIGIN=https://app.localhost:8443
CONTENT_ORIGIN=https://content.localhost:8443
AUTH_URL=https://app.localhost:8443
```

Both names resolve to loopback and reach the same app container; the app
selects behavior by `Host`. The content vhost proxies to the app, whose
content-host branch serves only `/c/*` and returns the uniform 404 for every
other path, without cookies or CORS headers.

Caddy issues local certificates from its internal CA. Trust the root once per
machine, or browsers warn on every request:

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

The local root certificate is a development artifact. Do not distribute it or
trust it for production.

### Production

Use bare public hostnames without a scheme, and map ports 80 and 443:

```dotenv
APP_HOST=portal.<your-domain>
CONTENT_HOST=content.<your-other-domain>
CADDY_HTTP_PORT=80
CADDY_HTTPS_PORT=443
APP_ORIGIN=https://portal.<your-domain>
CONTENT_ORIGIN=https://content.<your-other-domain>
AUTH_URL=https://portal.<your-domain>
```

Caddy then obtains and renews public certificates automatically. Keep the
`brief_caddy` and `brief_caddy_config` volumes; they hold certificate and ACME
account state. If another proxy already terminates TLS, bind Caddy to loopback
ports and forward the original `Host` and forwarded-protocol headers unchanged.

## Start the stack

```bash
cd deploy/portal
docker compose up -d --build
```

Watch the one-shot jobs; both must exit with status 0 before the app is
healthy:

```bash
docker compose ps -a
docker compose logs db-init
docker compose logs migrate
```

The app image is built from the repository root by the Compose `build` block
and tagged `brief-portal-app:${IMAGE_TAG}`. If you push images to a registry,
use the same tag in your deployment and keep the previous image available for
rollback.

## First-run setup

Open the setup route on the app origin:

```text
https://<APP_HOST>/setup?token=<INSTANCE_SETUP_TOKEN>
```

For the local defaults this is
`https://app.localhost:8443/setup?token=<INSTANCE_SETUP_TOKEN>`.

Setup checks the database, storage round-trip, and email configuration, and
reports their real results. It does not complete while any check fails. On
success it records the owner, allowed email domain and addresses, instance name,
branding, and visual material, and the route then returns 404.

After setup, rotate `INSTANCE_SETUP_TOKEN` to a new random value and recreate
the app so the old token is out of the environment:

```bash
# Replace the INSTANCE_SETUP_TOKEN line in .env, then:
docker compose up -d app
```

The Compose file treats the variable as required, so rotate it rather than
deleting the line. The setup route is closed after setup either way.

## Health checks and smoke test

Public probes:

- `GET /healthz`
- `GET /api/healthz` (alias)

Both run a database query through the app runtime role. They return
`{"ok":true}` with 200 or `{"ok":false}` with 503 and never expose pool, role, or
error details. A 503 can mean the database is unreachable or the runtime role is
misconfigured; check the app logs rather than probing for details. The `app`
container also has a Docker healthcheck against `/healthz`.

For the deployed surface, use the smoke helper. It checks health, HSTS, session
cookie flags when observable, content-host isolation, setup/login/share
surfaces, and that `MIGRATE_DATABASE_URL` is absent from the app environment.
Anything it cannot observe is reported as `SKIP`, never `PASS`; any `FAIL`
exits non-zero.

```bash
# Local stack. Drop --insecure once the Caddy root is trusted.
deploy/portal/smoke.sh \
  --app-url https://app.localhost:8443 \
  --content-url https://content.localhost:8443 \
  --insecure

# Production.
deploy/portal/smoke.sh \
  --app-url https://portal.<your-domain> \
  --content-url https://content.<your-other-domain>
```

## Storage

The stack sets `STORAGE_DRIVER=local` and mounts the `brief_content` volume at
`/data/content`. Blob keys are paths under that root. The app, not Caddy, serves
content bytes.

Local storage has no replication, lifecycle rules, or provider snapshots.
Protect the volume, include it in every backup, and keep enough free space for
the full library plus working headroom. `STORAGE_DRIVER=vercel-blob` and
`BLOB_READ_WRITE_TOKEN` are for the Vercel deployment only; the web storage
adapter supports `local` and `vercel-blob`, not S3.

## Maintenance sidecar

The `cron` service calls these routes once an hour with
`Authorization: Bearer $CRON_SECRET`:

- `/api/cron/cleanup` removes expired sessions, verification tokens, and share
  links.
- `/api/cron/digest` sends email only when digest email is enabled and Resend
  credentials are usable; otherwise it skips.
- `/api/cron/git` skips cleanly when Git projection is not configured.

Each route returns 404 when the secret is missing or wrong. The sidecar logs
each result and continues; a failed call is retried on the next hourly pass, not
immediately. Vercel uses `web/vercel.json` instead of this service.

## Backup and restore expectations

**Backup and restore scripts are not shipped in the public tree.** Backup is an
operator responsibility. Provide your own tested backup path before you depend
on this deployment, and record the recovery point and recovery time targets you
choose. No provider default substitutes for a tested restore.

Capture these as one consistent set:

- The PostgreSQL database with `pg_dump -Fc`. Row-level security is forced on
  the catalog tables, so dump with a superuser or a role with `BYPASSRLS`;
  `migrator` and `app_runtime` are not sufficient.
- The `brief_content` volume, preserving relative paths.
- The application `IMAGE_TAG` and the migration ledger state, so a restore can
  be matched to the running code.

Quiesce writes, or snapshot the database and volume together; a dump and a blob
archive taken at different times are not a consistent set. As an illustration
using this stack:

```bash
cd deploy/portal

# Database dump as the cluster superuser (RLS cannot be bypassed by app roles).
docker compose exec -T db sh -c \
  'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > database.dump

# Content volume, with paths relative to /data/content.
docker compose exec -T app tar -czf - -C /data/content . > content.tar.gz
```

Restore the database and content together. Metadata without bytes produces
broken documents, and bytes without metadata are not addressable.

Prove the restore path into a scratch database and scratch volume before an
incident: restore the dump, unpack the content archive, then compare every
`blob_key` and `sha256` in `changesets.files` against the restored tree. A
restore that only covers one half is incomplete. Keep the backup destination
off the stack host and outside the Compose volumes.

For the hosted path, the equivalent expectations are in
[deployment-vercel.md](../../docs/deployment-vercel.md#backup-expectations):
Neon point-in-time restore for the database, plus your own Blob export with a
SHA-256 inventory.

## Upgrade

1. Read the release notes and back up the database and content volume first.
2. Fetch the new revision and review new migrations.
3. Build and tag the new image, then set `IMAGE_TAG` to the new value in `.env`.
4. Run `docker compose up -d --build`.
5. Confirm `db-init` and `migrate` exited 0, then check `/healthz` and run the
   smoke test.

Migrations are forward-only and checksummed. If an applied migration file
changes, the runner refuses to continue rather than silently diverge; add a new
migration instead.

## Rollback

- **Application-only:** set `IMAGE_TAG` to the previous release and run
  `docker compose up -d`. Keep prior images available on the host or in your
  registry.
- **Schema change:** restore the database and the matching content volume from
  the same pre-migration backup set, then run the previous `IMAGE_TAG`.
- Never point an older app at a database whose schema it does not expect.
- Never roll back by pointing another site or an older deployment at this
  database.

If a release needs a schema rollback, restoring the database alone is not
enough: a database-only restore leaves content metadata pointing at missing or
mismatched bytes.

## Security checklist

- Do not publish PostgreSQL; only the app and one-shot services use it.
- Use unique passwords and secrets; never reuse the placeholder values from
  `.env.example`.
- Keep the app runtime role non-superuser and non-`BYPASSRLS`. The app refuses
  database access with an unsafe role, and health checks fail.
- Keep `MIGRATE_DATABASE_URL` out of the `app` environment. Compose enforces
  this by passing it only to `migrate`.
- Rotate `INSTANCE_SETUP_TOKEN` after setup; the setup route is closed either
  way.
- Leave `AGENT_KEYS_ALLOWED` closed unless you have reviewed the agent surface
  and enabled the database half.
- Keep the Caddy certificate volumes private; Caddy renews certificates while
  running.
- Restrict host access to 80/443 and SSH from trusted addresses.
