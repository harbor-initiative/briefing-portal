# Operations

This guide covers the running instance: health checks, scheduled work, Git
projection, storage, logging, and backup expectations. It assumes the instance
is already deployed. Deployment steps are in
[deployment-vercel.md](deployment-vercel.md) and
[self-hosting.md](self-hosting.md); version upgrades are in
[upgrade.md](upgrade.md).

## Health checks

The public probes are:

| Route | Purpose |
|---|---|
| `GET /healthz` | Liveness and database reachability |
| `GET /api/healthz` | Alias of `/healthz` |

Both routes run `select 1` through the app runtime pool after the runtime role
safety check. They return only:

```json
{ "ok": true }
```

with status `200`, or:

```json
{ "ok": false }
```

with status `503`. They never expose pool details, role names, DSNs, or error
text, and responses are marked `Cache-Control: no-store`.

A `503` therefore means either the database is unreachable or the app runtime
role failed its safety check (superuser, `BYPASSRLS`, a `service_role` member,
or the owner of `items`). Check the app logs for the cause rather than probing
for details. The Docker `app` service uses `/healthz` as its container
healthcheck; `web/vercel.json` schedules a public probe every 15 minutes.

For a broader deployed-surface check, use the shipped smoke script:

```bash
deploy/portal/smoke.sh \
  --app-url https://portal.<your-domain> \
  --content-url https://content.<your-other-domain>
```

It checks health, TLS/HSTS where observable, cookie flags, content-host
isolation, and the absence of `MIGRATE_DATABASE_URL` from the app environment.
Checks it cannot observe are reported as `SKIP`, never as a pass. It is a smoke
test, not a monitor.

## Scheduled jobs

The maintenance routes live under `web/app/api/cron/`. They all authenticate
with `Authorization: Bearer $CRON_SECRET`; a missing or wrong secret returns
`404`, not `401`, so the route does not confirm that it exists. The comparison
hashes both sides and uses `timingSafeEqual`.

| Route | Vercel default | Compose sidecar | What it does |
|---|---|---|---|
| `GET /api/cron/cleanup` | Hourly (`0 * * * *`) | Hourly | Expiry cleanup |
| `GET /api/cron/digest` | Not scheduled | Hourly | Queue digest events and optionally email them |
| `GET /api/cron/git` | Not scheduled | Hourly | Project pending changesets to Git |
| `GET /healthz` | Every 15 minutes | Container healthcheck; no cron loop | Public health probe |

`web/vercel.json` schedules only cleanup and health. Add digest or Git entries
only after configuring those features, and edit the file rather than registering
a duplicate schedule with a CLI command. Sub-daily schedules depend on the
Vercel plan. On Compose, the `cron` service calls cleanup, digest, and Git once,
then sleeps for an hour; it logs each result and retries only on the next tick.

All handlers are safe to run twice. A missed or duplicated invocation does not
create a second logical effect.

### Cleanup

`/api/cron/cleanup` calls `app_cleanup_expired()` in an authenticated
transaction. It has no user or agent identity. It:

- deletes expired sessions and verification tokens;
- revokes share links whose `expires_at` has passed;
- revokes content tokens belonging to a revoked share;
- deletes content-token rows more than 24 hours past expiry;
- deletes expired idempotency keys and rate-limit rows;
- prunes `access_log` rows older than 90 days.

The JSON response reports counts for the three headline categories:

```json
{ "ok": true, "cleaned": { "sessions": 0, "tokens": 0, "shares": 0 } }
```

Cleanup does not delete content blobs. Changesets remain readable for their
retention lifetime, so storage growth is a capacity-planning concern, not an
automatic garbage-collection result.

A failure returns `500` with `{ "ok": false }`; the error is logged server-side.
The function is execute-only for the authenticated role, and the route uses the
app runtime role, never the migrator.

### Digest

`/api/cron/digest` queues owner-visible events from the published library into
the stored digest feed and can send an email summary. The handler:

1. Finds the active owner. With no owner it returns an `email` status of
   `no_owner`.
2. Enqueues new events into `instance_settings.digest_feed`; duplicate event ids
   are dropped.
3. Requires a usable `AUTH_RESEND_KEY` and `EMAIL_FROM`. Without them it reports
   `credentials_missing`.
4. Requires `DIGEST_EMAIL_ENABLED` to be truthy (`1`, `true`, `yes`, or `on`).
   Otherwise it reports `disabled`. The event feed is still updated.
5. Sends only events after the previous send time; on the first run the window
   is the last 24 hours. `lastEmailAt` advances only after every recipient
   succeeds, so a retry sees the same window.

Other skipped outcomes are `no_events` and `no_recipients`. Email is sent
through Resend with an idempotency key per batch and recipient. A failed send
returns `500` and the run is retried on the next schedule.

### Git projection

`/api/cron/git` is optional and is covered in detail below and in
[git-projection.md](git-projection.md). When neither `GIT_PROVIDER` nor
`GIT_REPO` is configured, it returns `200` with `configured: false` and does no
work. A configured run projects at most `GIT_MAX_PER_RUN` changesets and returns
`500` if any attempted changeset ends `failed`; the row is retried next run.
The route exports a 300-second maximum duration.

## Git projection status

Every content write is an immutable changeset. Git projection is a worker that
materialises each committed changeset into a Git commit. Git is a durable
record and rollback source, not the live read path: readers never wait for it,
and a projection failure does not make an item unreadable.

The status lives on `changesets`:

| Column | Meaning |
|---|---|
| `git_status` | `pending`, `committed`, or `failed` |
| `git_commit` | The remote commit SHA; set only after the remote accepts the commit |

The Workbench and Operations page show pending, committed, and failed counts
and the most recent failed changesets. A failed changeset is still readable and
is selected again on the next run.

Worker behaviour:

- Selects `pending` rows first, then `failed`, oldest first within each group.
- Takes a per-changeset advisory lock, so a second worker skips a row instead of
  racing it.
- Looks for a `Changeset: <id>` trailer before committing. If the remote already
  accepted the commit but the database update was lost, the next run repairs the
  row without a duplicate commit.
- Writes `git_commit` only after the remote accepts the commit. It never reports
  a false success.
- Refuses to project a changeset whose parent already has a different committed
  child unless the changeset is marked as a fork.
- Bounds each changeset by `GIT_MAX_BYTES` and each run by `GIT_MAX_PER_RUN`.
- Redacts repository URLs, worker DSNs, GitHub tokens, Blob tokens, and
  credentialed URLs before logging or returning an error.

The commit contract contains trailers for the briefing slug, agent key, run,
model, prompt hash, and changeset id. Projection never rewrites history.
Application rollback creates a new changeset, which is projected as a normal
forward commit; earlier commits remain.

### Configuration

Projection is disabled when both `GIT_PROVIDER` and `GIT_REPO` are absent.
Required and common values:

| Variable | Notes |
|---|---|
| `GIT_PROVIDER` | `local` or `github` |
| `GIT_REPO` | Bare repository path (`local`) or `owner/name` / GitHub URL (`github`) |
| `GIT_BRANCH` | Default `main`; it must already exist unless the repository is empty |
| `GIT_CONTENT_ROOT` | Repository directory; default `briefings` |
| `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL` | Local commit identity; GitHub uses the token identity |
| `GIT_CREATE_REPO` | Local provider; default enabled. `0` refuses a missing bare repository |
| `GIT_MAX_PER_RUN` | Default 5, clamped 1–50 |
| `GIT_MAX_BYTES` | Default 32 MiB, clamped 1–512 MiB |
| `GITHUB_TOKEN` | Fine-grained token with Contents read and write; GitHub provider only |
| `GIT_DATABASE_URL` | Preferred direct, non-pooled worker DSN |
| `INGEST_DATABASE_URL` | Fallback worker DSN |
| `CRON_SECRET` | Bearer secret for the cron route |

The worker needs a database role that can update another actor's changeset
status. `app_runtime` is subject to RLS and is not sufficient; the migrator DSN
must never be used. Use a direct connection: the advisory lock is
session-scoped, and a transaction pooler can move a session between backends.
With the local provider, the worker also needs read access to the content store
and write access to the bare repository.

`STORAGE_DRIVER` and the matching storage settings must let the worker read the
changeset blobs. On Vercel that is private Blob with `BLOB_READ_WRITE_TOKEN`; on
a VPS it is the same local root the app uses.

### Manual runs and inspection

From a checkout with the worker environment exported:

```bash
cd web

# Project a batch.
pnpm exec tsx scripts/project-git.ts --limit 5

# Verify storage manifests without committing or updating status.
pnpm exec tsx scripts/project-git.ts --dry-run --limit 5

# Project one changeset regardless of its current status.
pnpm exec tsx scripts/project-git.ts --changeset <changeset-uuid>

# Read-only previews.
pnpm exec tsx scripts/project-git.ts --diff <changeset-uuid>
pnpm exec tsx scripts/project-git.ts --rollback <changeset-uuid>
```

`--diff` prints the manifest change against the parent changeset. `--rollback`
prints what restoring that changeset would change against the current tree; it
does not modify Git or the database. The actual rollback is an API operation.

The cron response reports counts and sanitized reasons:

```json
{ "ok": true, "attempted": 3, "committed": 3, "failed": 0, "skipped": 0 }
```

| Status | Meaning |
|---|---|
| `200` | Nothing pending, or every attempted changeset committed |
| `200` with `configured: false` | Projection is not configured |
| `500` | At least one changeset is now `failed`, or the run itself failed |
| `503` `configuration_invalid` | Provider, repository, token, or author configuration is invalid |
| `503` `database_not_configured` | Neither worker DSN is set |

### Recovering failed projections

Fix the cause, then let the next run retry; rows are not marked committed until
the remote accepts the commit. Common causes:

| Symptom | Action |
|---|---|
| `configuration_invalid` | Make `GIT_PROVIDER`, `GIT_REPO`, token, and author values consistent |
| `database_not_configured` | Set `GIT_DATABASE_URL` or `INGEST_DATABASE_URL` |
| Branch does not exist | Create the configured branch or correct `GIT_BRANCH` |
| Repository is not bare | Point `GIT_REPO` at a bare repository, or allow creation |
| Blob missing or hash mismatch | Investigate storage before retrying; do not bypass the check |
| Sibling already committed | Mark an intentional fork, or roll back the sibling |
| Repeated failure | Read the sanitized reason, fix configuration or permissions, re-run |

Do not edit `git_status` or `git_commit` by hand to make a failure disappear.
The trailer lookup is what makes a retry safe.

## Storage

`web/lib/storage.ts` exposes one interface with two drivers:

| Driver | Configuration | Behaviour |
|---|---|---|
| `local` | `STORAGE_DRIVER=local`, `STORAGE_LOCAL_ROOT` | Writes under the configured root; rejects keys that are absolute or escape the root |
| `vercel-blob` | `STORAGE_DRIVER=vercel-blob`, `BLOB_READ_WRITE_TOKEN` | Private Blob objects; reads happen server-side after access checks |

The Compose stack mounts `brief_content` at `/data/content`; the app and the
cron sidecar share it. On Vercel, the Blob store must be private; no public URL
is handed to a reader.

Blob keys are derived from the changeset, not from a mutable folder:

```text
items/<slug>/<changeset-id>/index.html
items/<slug>/<changeset-id>/assets/...
snapshots/<sha256>.<ext>
```

The changeset manifest records each file's key, SHA-256, byte length, and
content type. The content route resolves
`token → item → changeset → manifest entry → blob key`; a raw key in a request
has no meaning. Files are immutable per changeset, so an old changeset stays
readable after an update.

Operational expectations:

- Keep the content store private. Do not put it behind a public bucket or a
  directory listing.
- Monitor free space on local storage and object-store quota on Blob. Cleanup
  does not remove content blobs, and every retained changeset needs its bytes.
- Back up the content store and the database as one matched set.
- A missing blob produces a visible download or content error, not a silent
  blank. Check storage before assuming a database problem.
- Rotate the Blob token through the platform and restart the app; the token is
  server-only and must never appear in client code or logs.

## Logging

The app writes operational messages to stdout/stderr using plain text lines;
the hosting platform or container runtime captures them. There is no separate
log shipper in the repository and no application log database. Git projection
emits one sanitized line per event (message, level, and changeset or slug where
applicable).

Logging rules the code follows:

- Request bodies, note text, magic-link tokens, share URLs, agent keys, DSNs,
  and storage credentials are never logged.
- API failures return a stable client-safe body. Unexpected failures become a
  generic `500`; the detail stays in the server log.
- Cron routes log outcomes and sanitized reasons, not payloads or secrets.
- Health checks log the failure server-side but return only `{"ok":false}`.
- Git projection scrubs DSNs, tokens, credentialed URLs, and repository URLs
  before a log line or response is produced.

The durable audit trail is the `access_log` table, not stdout. It records the
action, actor or agent key, item, access path (`app`, `share`, `agent`, `ingest`,
`content`), and a bounded, redacted detail object; route audits also put the
response status in that detail. The table is readable by the owner in Operations
and is pruned by cleanup at 90 days. Sensitive keys and share paths are redacted
before insert.

What to monitor:

- `/healthz` returning `503`.
- Cron calls that log `cron failed` (Compose) or `ok: false` (Vercel).
- A rising `failed` Git-projection count or a repeated failure reason.
- Storage errors and local volume capacity.
- TLS certificate expiry on the Compose path.
- Recent content activity in Operations; the page shows the latest catalogue
  write and audit event.

Log retention and alert delivery are operator choices. The repository does not
include an alerting integration.

## Backup and restore expectations

> The repository does **not** ship backup, restore, or restore-drill scripts.
> Backup is an operator responsibility. Build a runbook for your platform,
> schedule it, and prove the restore path before you depend on it.

A recoverable instance needs one consistent set:

| Item | Why |
|---|---|
| PostgreSQL database | Items, changesets, users, sessions, settings, agent keys, shares, audit |
| Content store | The blobs referenced by every retained changeset |
| Git repository | Optional second copy of content and commit history; not the live read path |
| Environment and secrets | Database DSNs, `AUTH_SECRET`, `CRON_SECRET`, Resend key, Blob token, setup state is in the database |
| Release identity | Image tag or commit, plus the applied migration ledger |

Capture the database and content store at the same logical point. Blobs are
immutable, which makes a point-in-time copy practical, but metadata and bytes
must still match: a database-only restore points at missing blobs, and blobs
without the database are not addressable.

### Database

Use `pg_dump -Fc` (or a physical/filesystem backup with the database stopped).
Row-level security is forced on the catalog tables, so dump with a superuser or
a role with `BYPASSRLS`; the `migrator` and `app_runtime` roles are not
sufficient to read every row. Store the dump off the host and encrypt it if the
backup destination is not trusted.

On managed PostgreSQL, confirm the provider's point-in-time-restore window and
whether it meets your recovery point objective. A provider default is not a
tested backup.

### Content

For local storage, archive `STORAGE_LOCAL_ROOT` preserving relative paths. For
Vercel Blob, enumerate the private store and copy the objects to a destination
outside Vercel; private Blob has no snapshot feature in this application. Keep a
SHA-256 inventory next to the database dump. The authoritative keys and hashes
are in `changesets.files`.

The bare Git repository, if used, belongs in the same backup set. Git projection
does not automatically repopulate a lost repository for changesets already
marked `committed`; the database status and the repository must be recovered
together, or specific changesets can be re-projected deliberately with
`--changeset`.

### Restore

Restore into a scratch database and scratch content directory first whenever
possible:

1. Stop the app or put it in maintenance so no new changesets are written.
2. Restore the database dump into the target PostgreSQL 17 instance.
3. Restore the content objects under the configured root or Blob store, keeping
   the same keys.
4. Restore the environment and secrets for the matching release.
5. Verify every `changesets.files` entry: the `blob_key` exists and its SHA-256
   and byte length match the manifest. Report missing and mismatched keys; do
   not start serving until they are resolved or deliberately accepted.
6. Restore the Git repository if you use projection.
7. Start the same application version that matches the backup, or follow the
   upgrade path if you intentionally move forward.
8. Check `/healthz`, sign in, read an item through the content origin, and run
   the smoke script. Verify that a cron route returns `404` without the bearer
   secret and succeeds with it.

If the restore is being used to recover from a bad schema change, restore the
database and content from before that change and deploy the matching previous
release. Do not point an older app at a newer database and hope the schema is
compatible. See [upgrade.md](upgrade.md) for the rollback contract.

### What not to back up

- `node_modules`, `.next`, `.next-content`, test artifacts, and build caches.
- Temporary Git worktrees created by the projection worker.
- Local-only example secrets that were never used by the instance.
- Anything that is already a derived copy when a better source exists (the Git
  repository is a useful second copy, not the primary source of truth).

Record your recovery point and recovery time objectives, the backup
destination, the retention policy, and the last successful restore drill. A
backup you have never restored is an assumption, not a recovery plan.

## Upgrade and rollback

The migration runner is forward-only and checksummed. It refuses a migration
file that changed after it was applied, so schema fixes are new numbered files,
not edits to history. There is no automatic down-migration command.

- Back up the database and content store as one set before any migration.
- Apply migrations with the unpooled migrator DSN before the application release
  that needs them.
- For an application-only rollback, redeploy the previous image tag or Vercel
  deployment. This is safe only while the older code understands the current
  schema and content.
- For a bad migration or an incompatible downgrade, stop writes, restore the
  database and content from the matching backup set, and deploy the release that
  matches them. Do not edit `schema_migrations` or point an older app at a newer
  database.
- Content rollback is an application operation that creates a new changeset; it
  is not a database rollback and does not rewrite Git history.

The full procedure, verification list, and content-compatibility rules are in
[upgrade.md](upgrade.md).

## Routine checks

Daily or per alert:

- [ ] `/healthz` is `200` and the database is reachable.
- [ ] Cleanup ran; no rising error count in cron logs.
- [ ] Git projection failures are zero, or the reason is understood and the row
      will retry.
- [ ] Storage has headroom for the next retention period.
- [ ] TLS certificates are valid on the Compose path.
- [ ] Backup completed and its result was recorded.

Periodically:

- [ ] Run a restore drill into a scratch database and content root.
- [ ] Review owner access, agent keys, and pending approvals in Operations.
- [ ] Confirm `MIGRATE_DATABASE_URL` is absent from the app environment.
- [ ] Rotate the Blob token or other provider credentials on your schedule.
- [ ] Review [upgrade.md](upgrade.md) before applying a release.
