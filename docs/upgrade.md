# Upgrade and rollback

This guide covers moving a running instance to a newer release and recovering
if the change goes wrong. It applies to both deployment paths: the Docker
Compose stack and a Vercel deployment backed by managed PostgreSQL and Blob
storage. The migration mechanics are the same; only the command that runs them
differs.

## Versioning

Briefing Portal is pre-1.0. The web package is `v0.1.0-rc.1`, and the project does
not maintain long-term support branches. Security fixes target the current
default branch and the latest tagged release, when one exists. Treat every
release as a coordinated upgrade and read its notes before applying it.

Several version numbers move independently:

| Version | Where | Current contract |
|---|---|---|
| Application | `web/package.json` | `0.1.0-rc.1`; release identity is the commit or image tag |
| REST API | `/api/v1` | Versioned path; additive changes within v1 |
| OpenAPI document | `/api/openapi.json` | Describes the routes the running instance implements |
| Database schema | `db/migrations/` and `schema_migrations` | Ordered forward migrations with checksums |
| Content contract | `manifest.json` | `schemaVersion: 1` |
| Pattern manifest | `patterns.manifest` | `schema: 1` |

The database migration ledger is the real compatibility boundary. An application
release is only safe to run once every migration it expects has been applied.
The application does not apply migrations at request time or at startup; the
one-shot migration step does.

Content is separately versioned and immutable. Upgrading the application does
not rewrite existing changesets. A content rollback creates a new changeset
rather than changing history.

## Before upgrading

Do all of this before running a migration:

1. **Read the release.** Review the commit range or release notes, and read every
   new or changed file under `db/migrations/`. Look for changes to roles,
   grants, functions, policies, constraints, and indexes.
2. **Record the current release.** Note the image tag or commit, the deployment
   ID on Vercel, and the environment values in use.
3. **Record the migration ledger.** Save the output of:

   ```sql
   select filename, checksum, applied_at, duration_ms
     from public.schema_migrations
    order by filename;
   ```

   The next migration run should show the old rows unchanged and only new
   files appended.
4. **Back up the database and content store as one set.** Use the expectations
   in [operations.md](operations.md). The repository does not ship backup
   scripts; use your platform tooling and prove the restore path.
5. **Back up the Git repository** if projection is enabled, plus the worker
   environment file or secret set.
6. **Announce a window** if the migration can lock large tables or the release
   changes authentication or content serving. Migrations run in transactions,
   but a long transaction still holds locks.

A migration file that has already been applied must never be edited. The runner
records a SHA-256 checksum of the file content and refuses to continue if the
checksum changes:

```text
migration 0009_modernization.sql changed after application; add a new migration instead
```

To change schema, add a new numbered migration.

## Migration mechanics

The runner is `web/scripts/migrate.ts`, invoked as `pnpm migrate`. It:

1. Requires `MIGRATE_DATABASE_URL`; there is no fallback to `DATABASE_URL`.
2. Takes a fixed, session-level PostgreSQL advisory lock so two deploys cannot
   migrate at the same time.
3. Creates `public.schema_migrations` if it does not exist:

   ```sql
   filename text primary key,
   checksum text not null,
   applied_at timestamptz not null default now(),
   duration_ms integer not null
   ```

4. Reads `MIGRATIONS_DIR` if set, otherwise `db/migrations` relative to the
   repository or image.
5. Selects `*.sql` files, excludes names ending in `_down.sql`, and sorts them
   lexicographically. Zero-padded names make that order deterministic.
6. For each file, computes the SHA-256 of the exact file bytes:
   - already recorded with the same checksum: skip;
   - recorded with a different checksum: stop before applying that file;
   - not recorded: run the file inside a transaction and record the filename,
     checksum, and duration.
7. Commits per file and prints a summary of applied and skipped files.

The advisory lock is released at the end of the run or when the session closes.
A failed file is rolled back; files already applied in the same run stay
applied, so a rerun continues from the failure point. This is why a backup
before the run matters: a partially applied release is recovered by restoring,
not by editing the ledger.

`*_down.sql` files exist in the tree for some historical migrations, but the
runner never applies them automatically. They are not a supported one-command
rollback path.

### Compose

`deploy/portal/docker-compose.yml` runs migrations as a one-shot service:

- `db-init` applies `db/bootstrap.sql` and rotates every login role to the
  passwords in `.env`.
- `migrate` is the only container with `MIGRATE_DATABASE_URL`, applies the
  forward migrations, and exits.
- `app` starts only after `db` is healthy and `migrate` completed successfully.

If `migrate` exits non-zero, `app` does not start. Inspect its logs before
changing anything.

### Vercel

Run migrations with the unpooled migrator DSN before promoting the build that
needs them. The application environment must not receive
`MIGRATE_DATABASE_URL`. The deployment guide covers the provider-specific setup;
the invariant is:

```bash
cd web
export MIGRATE_DATABASE_URL='postgresql://migrator:<password>@<direct-host>:5432/<database>'
pnpm migrate
```

Run this from a checkout with dependencies installed, or from a controlled job
that has the same repository and environment. Wait for it to finish
successfully before the new deployment serves traffic. Never point the
migration runner at a transaction-pooled endpoint that can move sessions while
the advisory lock is held.

### Manual or source deployment

```bash
cd web
pnpm install --frozen-lockfile
pnpm typecheck
pnpm build
set -a && . ./.env.local && set +a
pnpm migrate
```

The old process can keep running while migrations apply if the schema change is
additive. If the migration changes a function, constraint, or policy that the
old process depends on, treat it as a coordinated switch: stop the app, migrate,
deploy the matching application version, and start it.

## Upgrade procedure

### Docker Compose

1. Back up the database, `brief_content` volume, and Git repository.
2. Fetch the new revision and review `db/migrations/`.
3. Build and tag the new image, or pull the published tag. Use a distinct
   `IMAGE_TAG`; do not reuse `local` for a release.
4. Set `IMAGE_TAG` in `deploy/portal/.env`.
5. Start the stack:

   ```bash
   cd deploy/portal
   docker compose up -d --build
   ```

6. Confirm both one-shot services exited `0`:

   ```bash
   docker compose ps -a
   docker compose logs migrate
   ```

7. Check health and the deployed surface:

   ```bash
   curl -fsS https://portal.<your-domain>/healthz
   deploy/portal/smoke.sh \
     --app-url https://portal.<your-domain> \
     --content-url https://content.<your-other-domain>
   ```

8. Inspect the application logs for startup environment failures, migration
   errors, storage errors, or a restart loop.

### Vercel

1. Back up the database and Blob objects, and record the current deployment.
2. Review the migrations and run them with the unpooled migrator DSN before
   promoting the new build.
3. Deploy the new revision and promote it only after migrations succeed.
4. Keep the previous deployment available. Vercel can promote the previous
   build for an application-only rollback.
5. Remove `MIGRATE_DATABASE_URL` from the project environment if it was added
   temporarily. It must not be present in the runtime that serves requests.
6. Verify `/healthz`, sign-in, a library read through the content origin, and a
   cron route with and without the bearer secret.

### Post-upgrade verification

- [ ] `/healthz` and `/api/healthz` return `200` with `{"ok":true}`.
- [ ] Startup logs contain no `invalid production environment` failure.
- [ ] `schema_migrations` contains every forward migration, and a second
      `pnpm migrate` applies nothing and reports no checksum failure.
- [ ] Sign-in works for the owner and an allowed member.
- [ ] A library item renders from the content origin; a share link still works.
- [ ] The agent API can list items and patterns with a valid key.
- [ ] A cron route returns `404` without the bearer secret and succeeds with it.
- [ ] Git projection reports no new failures, or the reason is understood.
- [ ] Storage reads succeed; no item reports a missing blob.
- [ ] The smoke script reports no `FAIL` (unobservable checks may be `SKIP`).

## Rollback

Decide which layer failed before choosing a rollback.

### Application-only rollback

Use this when the schema change is additive and the previous application can
still read and write the current database.

- **Compose:** set `IMAGE_TAG` back to the previous release and run
  `docker compose up -d`. The `migrate` service will see the newer migrations
  already recorded, skip them, and start the app. Verify health.
- **Vercel:** promote the previous deployment. Do not rerun destructive
  migrations.
- **Manual:** restart the previous build against the same database.

An older application may ignore new tables or columns, but it may also reject
content written under a newer contract. If either happens, use a full restore
instead of forcing compatibility.

### Schema or data rollback

The migration runner is forward-only. There is no supported automatic down
migration command, and editing `schema_migrations` by hand is not a rollback.

Use this path when a migration is wrong, a data change is corrupt, or the older
application cannot run against the new schema:

1. Stop the app so no new writes occur.
2. Restore the database from the backup taken before the upgrade.
3. Restore the content store from the same backup set. A database-only restore
   leaves changesets pointing at missing blobs.
4. Restore the Git repository and worker environment if projection is enabled.
5. Deploy the application release that matches the restored database and
   content.
6. Check `schema_migrations`, start the app, and run the post-upgrade checks.

Restore into a scratch database and content root first when time allows. Verify
every `changesets.files` entry: the blob key exists, and its SHA-256 and byte
length match the manifest.

### Content rollback

Content rollback is an application operation, not a database rollback:

```http
POST /api/v1/briefings/{slug}/rollback
{
  "changeset_id": "<target-changeset-uuid>",
  "base_changeset_id": "<current-changeset-uuid>"
}
```

The server copies the target manifest into a **new** changeset whose parent is
the current changeset, moves the item's `current_changeset_id`, revokes affected
content tokens, and marks the new changeset `pending` for Git projection. Earlier
changesets and Git commits remain. This is the correct way to undo a bad content
change without rewriting history.

The CLI can preview a rollback without changing anything:

```bash
cd web
pnpm exec tsx scripts/project-git.ts --rollback <changeset-uuid>
```

### What not to do

- Do not edit an applied migration file to "fix" it. Add a new migration.
- Do not delete rows from `schema_migrations` to force a rerun.
- Do not point an older app at a newer database without checking the migration
  and content contracts.
- Do not restore the database without the matching content set.
- Do not run `git reset`, `git revert`, or `git push --force` on the projection
  repository as a rollback. Rollback is a new application changeset.

## Content compatibility

The application is designed so that a normal upgrade does not invalidate stored
content:

- **Changesets are immutable.** The item points at `current_changeset_id`; older
  changesets remain readable and can be rolled back to.
- **Rollback is forward.** It creates a new changeset and a new Git commit; it
  does not erase the bad version.
- **Content contract versioning.** The semantic contract currently accepts
  `schemaVersion: 1`. The validator rejects unsupported values at write time
  with a structured error, so a newer producer cannot silently store content an
  older reader does not understand.
- **Legacy content is read-only.** Legacy HTML is served original-only and is
  not rewritten by an upgrade.
- **Interactive content stays separate.** Script-capable artifacts are served
  under the interactive content mode and sandbox; static content remains
  script-free.
- **Patterns are versioned.** A changeset created from a pattern records
  `pattern_slug` and `pattern_version`. Installing a new pattern version does
  not rewrite items already created from the old version.
- **API v1 is additive.** New response fields may appear within v1; clients
  should ignore fields they do not use. A breaking API change requires a new
  version and a documented migration.
- **Database changes are additive by convention.** Existing changesets and
  content stay valid. A migration that removes or rewrites data is a deliberate
  exception and needs a backup plus a restore-based rollback plan.

A rollback to older code is safe only while that code understands the content
and schema in the database. If the newer release introduced a contract the old
code cannot read, restore the matching backup instead of downgrading in place.

## Failure handling

| Symptom | Action |
|---|---|
| `MIGRATE_DATABASE_URL is not set` | Export the unpooled migrator DSN; do not substitute the app DSN |
| `migration ... failed` | Read the cause, fix the migration in a new file if it was never applied, or restore if the run partially applied |
| `changed after application; add a new migration instead` | Restore the original file content from the release; never edit an applied file |
| App exits with `invalid production environment` | Fix the reported variable; the environment assertion runs before serving |
| App starts but every route is `500` | Check the runtime role safety check and database connectivity |
| Content renders but blobs are missing | Restore content from the matching backup; a database-only restore is incomplete |
| Git shows repeated failures after upgrade | Check worker DSN, storage access, provider token, and branch; rows retry automatically |
| Old app cannot read new content | Restore the database and content to the previous set, then deploy the previous release |

No rollback is complete until the post-upgrade checks pass on the restored or
downgraded instance.
