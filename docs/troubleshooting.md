# Troubleshooting

Start with the deployed surfaces, then narrow to configuration:

```bash
curl -i https://portal.<your-domain>/healthz
curl -i https://portal.<your-domain>/api/healthz
```

Both routes run a database query as the app runtime role. A 200 with
`{"ok":true}` means the app process and database path are alive. A 503 with
`{"ok":false}` means the query failed or the runtime role failed its safety
check. The body intentionally carries no error text; check the app or function
logs for the cause.

For a broader probe that checks TLS, cookie flags, content-host isolation, and
the app environment, use [`deploy/portal/smoke.sh`](../deploy/portal/smoke.sh).
It reports unobservable checks as `SKIP` rather than `PASS`.

## The app exits or returns 500 at startup

In production the server asserts its environment once at startup. A failure
looks like `invalid production environment:` followed by a list. Common
messages and fixes:

| Message | Fix |
|---|---|
| `APP_ORIGIN is required` / `CONTENT_ORIGIN is required` / `AUTH_URL is required` | Set all three; there are no production localhost fallbacks |
| `must use https` | Use `https://` origins in production, including behind a TLS proxy |
| `must be an origin without a path, query or fragment` | Use a bare origin such as `https://portal.<your-domain>`, no trailing path |
| `contains a placeholder value` | Replace reserved documentation domains and `replace-with`-style values |
| `APP_ORIGIN and CONTENT_ORIGIN must use different registrable domains` | Move the content origin to a second registrable domain, not another subdomain |
| `AUTH_URL must equal APP_ORIGIN` | Set them to the identical origin string |
| `AUTH_SECRET must be at least 32 characters and not a placeholder` | Generate a random secret; avoid repeated single characters |
| `INSTANCE_SETUP_TOKEN must not contain the shipped 'replace-with' placeholder` | Generate a real token while setup is open |

`APP_ORIGIN` and `CONTENT_ORIGIN` sharing a hostname is also rejected. A
different port is not enough; cookies are host-scoped, not port-scoped.

If the app runs but every route returns 500 while `/healthz` also fails, check
whether the database role is safe before changing the app:

- `DATABASE_URL` must be a non-superuser, non-`BYPASSRLS` role that is **not** a
  member of `service_role` and does not own `items`.
- `AUTH_DATABASE_URL` should be the dedicated auth role.
- The live session is checked, not the DSN text. A pooled connection that
  authenticates as the wrong role still fails.

## Setup token problems

| Symptom | Cause and fix |
|---|---|
| Setup rejects a correct-looking token | The value must match `INSTANCE_SETUP_TOKEN` exactly after trimming; tokens are hashed and compared in constant time. Regenerate and restart the app after changing it |
| Submitting setup fails with a token or configuration error | `INSTANCE_SETUP_TOKEN` is missing from the process environment; the form verifies against an absent expected value. Set it and restart |
| Setup accepted data but `/setup` now redirects or refuses | Setup is complete and the route is closed. Do not re-run it to change normal settings; use the admin surfaces |
| The setup token is still in the environment after setup | Remove it on Vercel, or rotate it on Compose (the Compose file requires the variable). The route is closed, but the old capability should not remain configured |

Setup is a one-time capability, not an admin password. It does not create an
agent key.

## Email and Resend

Setup's email check fails with:

> Set a non-placeholder AUTH_RESEND_KEY and a real, non-example EMAIL_FROM
> sender.

Checklist:

- `AUTH_RESEND_KEY` is present and is not a placeholder value.
- `EMAIL_FROM` is a syntactically valid address or `Name <address>` on a domain
  you verified in Resend. Reserved documentation domains and their subdomains
  (including `example.com`, `example.test`, and `mail.example.com`) are
  rejected as placeholders.
- SPF, DKIM, and DMARC records are published and have propagated. Resend shows
  the required records for the domain.
- The Resend API key has permission to send from that domain.

Setup does not prove delivery; it proves configuration. Delivery is exercised
by the first sign-in. Check the Resend dashboard for accepted, bounced, or
suppressed messages, and check spam before changing code.

### Magic link never arrives

1. Confirm the address is admitted. Existing active users are always allowed.
   New addresses must match the instance allowed email domain or the exact
   allowlist. Consumer mailbox domains are refused outside demo mode.
2. Confirm the address is not suspended. A suspended user is refused with the
   same neutral response as an unknown address.
3. Confirm the sender domain still verifies in Resend.
4. For an existing active owner after setup, the development checkout can mint
   a one-time link with `pnpm mint-link <email>` when Resend is not wired. This
   requires an active user and the checkout's environment; it is not available
   as a bootstrap action in the deployed app.

A refused address intentionally looks the same as a successful request ("if
that address has an account…"). Do not expect an error message that reveals
whether the address exists.

### Digest email is not sent

`/api/cron/digest` sends only when `DIGEST_EMAIL_ENABLED` is truthy and both
Resend values are usable. If either is absent it skips and returns success. The
in-app digest feed does not depend on email.

## Database roles and row-level security

### The app reports an unsafe role

| Symptom | Cause and fix |
|---|---|
| App logs carry `unsafe DATABASE_URL role <name>: …` while `/healthz` returns `{"ok":false}` | The app pool connected as a role that is a superuser, has `BYPASSRLS`, is a `service_role` member, or owns `items`. The probe body never names the role; the log line does. On Neon with the Vercel Marketplace integration this usually means the integration rewrote `DATABASE_URL` to the project owner. Set `APP_DATABASE_URL` to the `app_runtime` DSN. Never loosen `assertAppRole` |
| `{"ok":false}` on a fresh deployment while older instances keep answering | New instances fail the role check after an integration rewrote `DATABASE_URL`; warm instances keep serving from the role checked at startup. Fix the app pool's connection string (`APP_DATABASE_URL`), not the guard |

The exact refusal names one or more of `superuser`, `bypassrls`,
`service_role`, or `owns_items`. Create a dedicated `app_runtime` role and use
its DSN. Do not reuse the Neon owner, the migrator, or the ingest role for
`DATABASE_URL`.

### `permission denied` during migrations or setup

The migrator needs:

- membership in `ingest_runtime` (later migrations reassign `SECURITY DEFINER`
  functions to it);
- membership in `schema_owner`;
- `usage, create` on schema `public`;
- `create` on the database (for extensions such as `pgcrypto` and `pg_trgm`);
- permission to connect.

A missing `ingest_runtime` or `service_role` also breaks migrations or startup
checks even if you never plan to use ingestion or agent keys. Create the full
role set from the deployment guide.

### Queries return no rows instead of an error

Row-level security filters rows rather than failing. A signed-in user seeing an
empty library usually means the request is running without the expected
identity, not that the data is gone:

- App queries run as `app_runtime`, then `set local role authenticated` or
  `anon` inside a transaction and set `app.user_id` / `app.agent_key_id`.
- Auth.js uses its own pool and role.
- A connection pool that leaks a previous transaction-local identity is a bug,
  not a configuration option; keep `assertAppRole` and transaction scoping in
  place.

### Restores and dumps fail with RLS errors

RLS is forced on catalog tables. Dump with a superuser or a role with
`BYPASSRLS`; `migrator`, `app_runtime`, and `auth_runtime` are not sufficient.
Restoring only the database without the matching content produces documents
whose metadata exists but whose bytes return errors.

## Storage

### Setup storage check fails

The check writes, reads, and deletes a small object under the configured
driver.

Local:

- `STORAGE_LOCAL_ROOT` must be writable by the app user. Relative paths resolve
  against the process working directory. In Compose it is `/data/content`,
  backed by the `brief_content` volume.
- The path must exist or be creatable. A read-only root filesystem without the
  volume mounted fails here.
- Keys may not escape the root; a traversal attempt is an error by design.

Vercel Blob:

- `STORAGE_DRIVER` must be `vercel-blob`.
- `BLOB_READ_WRITE_TOKEN` must be the token for a **private** store.
- The token must be present in the same environment that serves requests, not
  only in a local shell.
- Network egress to Vercel Blob must be allowed.

### Files disappear after a deploy on Vercel

The Vercel function filesystem is ephemeral and per-instance. `local` storage
there is not durable. Use `vercel-blob`; files written to a local path are lost
when the instance recycles.

### Content downloads fail or ranges behave oddly

- A missing object returns an error from the storage layer; the content route
  should surface its uniform 404 rather than a storage stack trace.
- Private Blob range requests currently fall back to a full-object response
  instead of claiming a partial response. A client expecting `206` may receive
  `200`. Test media playback against your store; do not infer range support
  from the local adapter.
- Original HTML is never served from the app origin. It is served only by the
  content origin under `/c/<token>/...`.

## Origins, cookies, and routing

### The content host returns 404 for everything

That is expected outside `/c/*`. The app's content-host branch is deliberately
narrow: app routes, the API, sign-in, and setup do not exist on the content
origin. A 404 for `/` or `/login` on the content host is a **pass**, not a
failure.

If a valid `/c/<token>/...` request also 404s:

- the token is expired, revoked, scoped to another item, or not in the
  changeset manifest;
- the token was minted for a different deployment;
- the request path is not in the manifest, contains traversal, or names a
  directory;
- the content host is routed to the wrong deployment.

All of these intentionally produce the same 404.

### Sign-in succeeds but the session does not stick

- `AUTH_URL` must equal `APP_ORIGIN`; a mismatch produces callbacks on the
  wrong host.
- Behind a proxy, preserve the original `Host` and forwarded protocol headers,
  and set `AUTH_TRUST_HOST=true`. Without it, callback URLs can be built from
  the internal address.
- The session cookie is host-only on the app origin, `HttpOnly`,
  `SameSite=Lax`, `Path=/`, and `Secure` with a `__Host-` name in HTTPS. It has
  no `Domain` attribute. A proxy that rewrites or strips it breaks sign-in.
- Accessing the app and content origins as different hostnames is required;
  cookies set for one must not be sent to the other.
- In local development over plain HTTP, the cookie is not `Secure` and the
  `__Host-` prefix is not used. Test cookie behavior over the HTTPS Compose
  stack if flags matter.

### Local HTTPS shows a certificate warning

Caddy uses its internal CA for `*.localhost`. Trust the root certificate once
per machine:

```bash
cd deploy/portal
docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt ./caddy-root.crt
```

Import it into the system or browser trust store (commands for macOS and
Debian/Ubuntu are in [self-hosting.md](self-hosting.md#tls)). Running `smoke.sh`
with `--insecure` skips verification for a quick check but does not fix the
browser.

## Migrations

### The runner reports a changed checksum

> migration `<file>` changed after application; add a new migration instead

An applied file is immutable. Restore the original file or add a new migration.
Do not delete the `schema_migrations` row to force a re-run; that hides drift
and can replay non-idempotent statements.

### The runner blocks

It holds a session-level advisory lock for the whole run. A second runner waits
until the first session ends. Check for another deploy or a stuck client:

```sql
select pid, state, query from pg_stat_activity
where query like '%pg_advisory_lock%' or state <> 'idle';
```

Do not terminate a migration mid-transaction unless you are prepared to restore
the database.

### Migrations apply to the wrong directory

`MIGRATIONS_DIR` overrides the default. In a source checkout the default is
`../../db/migrations` relative to `web/scripts/migrate.ts`, which resolves to
the repository `db/migrations` directory. In the container image it is set to
`/app/db/migrations`. If the runner says `no migrations found`, print the
resolved path from the log and correct `MIGRATIONS_DIR`.

### Setup fails on a missing function

The database is behind the code. Apply the entire forward migration sequence
with `pnpm migrate`; applying only `0001_init.sql` by hand leaves later
functions, grants, and policy changes absent. Rollback files (`*_down.sql`) are
never applied by the forward runner.

### The app cannot migrate on Vercel

It should not. Run migrations from a shell with the **unpooled** migrator
connection before promoting the deployment, and keep that DSN out of the
project environment. Pooled connections can break session-level advisory
locking.

## Docker Compose

### A service exits during startup

`db-init` and `migrate` are one-shot jobs. `app` waits for `migrate` to complete
successfully, so a failed job leaves the stack without an app.

```bash
cd deploy/portal
docker compose ps -a
docker compose logs db-init
docker compose logs migrate
docker compose logs app
```

Common causes:

- `.env` is missing a value referenced with `${VAR:?…}`.
- `POSTGRES_DB` or `POSTGRES_PASSWORD` changed after the `brief_pgdata` volume
  was initialized. The image does not reinitialize an existing data directory;
  use the original credentials or start from a fresh volume after backing up.
- `db-init` cannot read `db/bootstrap.sql` because the checkout path or mount is
  wrong.
- The migrator lacks role membership or cannot create in schema `public`.
- The app fails its environment assertion even though the jobs succeeded.

### The stack is up but the browser cannot connect

- Check the published ports: `CADDY_HTTP_PORT` and `CADDY_HTTPS_PORT` (8080 and
  8443 in the example file, 80 and 443 in production).
- Origins must include the mapped HTTPS port when it is not 443.
- Port 80 should be reachable for ACME HTTP challenges and redirects. If it is
  blocked, confirm the challenge method Caddy is using and that 443 is
  reachable.
- If another web server owns 80/443, either stop it or move Caddy's published
  ports and put a TLS-terminating proxy in front, preserving the `Host` header.
- `caddy` validates its configuration at startup; an invalid bare hostname or
  ACME address keeps it unhealthy.

### Data looks stale after a restart

The database and content live in named volumes (`brief_pgdata`,
`brief_content`). `docker compose down` keeps them; `docker compose down -v`
deletes them. Do not run `-v` on an instance you care about without a verified
backup.

## Health and monitoring

- `/healthz` and `/api/healthz` return only `{"ok":true|false}`. They are
  suitable for uptime probes, not for diagnosing which dependency failed.
- The Compose app healthcheck calls `/healthz` from inside the container. A
  container marked `unhealthy` after a role or database change will be
  restarted only if you recreate it; investigate logs first.
- The maintenance sidecar logs `cron ok` or `cron failed` per route. A 404
  means `CRON_SECRET` is missing or does not match. A 500 means the route ran
  and failed; inspect app logs for the underlying error.
- Cron delivery is best-effort and can duplicate. Do not alert on a single
  missed run; alert on repeated failures or a persistently unhealthy probe.
- The public health route runs a real query. A database outage, a wrong
  `DATABASE_URL`, or an unsafe role all surface as 503.
