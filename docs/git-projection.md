# Changeset Git projection

Briefing Portal stores every content write as an immutable changeset: a full
manifest of content-addressed blobs plus the parent changeset and optional
actor, run, model and prompt provenance.

Git projection is an optional worker that turns those changesets into Git
commits. Git becomes the durable, reviewable record of what the portal stored.
It is **not** the live read path: readers never wait for Git, and a projection
failure does not make an item unreadable.

The implementation lives in:

| Path | Purpose |
|---|---|
| `web/lib/git-projection.ts` | Manifest materialisation, local/GitHub providers, database status transitions, diff and rollback previews |
| `web/scripts/project-git.ts` | Operator CLI for a scheduler or a manual run |
| `web/app/api/cron/git/route.ts` | HTTP cron entry point, protected by `CRON_SECRET` |

## What it does

1. Selects changesets with `git_status` in `pending` or `failed`, joined to the
   owning item for its slug.
2. Takes a PostgreSQL advisory lock per changeset so two workers cannot project
   the same row concurrently.
3. Checks the target branch for a commit whose message already contains
   `Changeset: <id>`. If found, it records that commit as the changeset's
   `git_commit` and moves on without committing again.
4. Reads every manifest blob from storage, verifies its SHA-256 and byte length
   against the immutable manifest, rejects unsafe or duplicate paths, and
   enforces the per-changeset byte budget.
5. Materialises the bundle under the repository path
   `<GIT_CONTENT_ROOT>/<slug>/<manifest path>`.
6. Commits through the configured provider.
7. Writes `git_commit` and `git_status = 'committed'` only after the remote
   accepts the commit.

One bad changeset does not stop the batch. It is marked `failed` and retried on
a later run.

Repository layout example:

```text
briefings/
  quarterly-review/
    index.html
    assets/chart.svg
  another-briefing/
    index.html
```

The item directory is replaced from the manifest on projection. Files removed
from the current changeset are removed from that item's Git tree. Other item
directories are untouched.

## Commit contract

Each commit subject is prefixed with the briefing slug; when the changeset has
no custom message, the subject also names the changeset. The body ends with six
trailers:

```text
Briefing: <slug>
Agent: <agent-key-id or none>
Run: <run-id or none>
Model: <model or none>
Prompt-SHA: <prompt-hash or none>
Changeset: <changeset-uuid>
```

The `Changeset:` trailer is the idempotency key. Its exact line is looked up
before committing, so a database update that failed after a successful push is
repaired on the next run without creating a duplicate commit.

## Configuration

Projection is disabled when neither `GIT_PROVIDER` nor `GIT_REPO` is set. A
half-configured install is an error, not a silent no-op: setting one without the
other, or selecting `github` without a token, fails configuration validation.

| Variable | Scope | Notes |
|---|---|---|
| `GIT_PROVIDER` | Required with `GIT_REPO` | `local` or `github`. |
| `GIT_REPO` | Required with `GIT_PROVIDER` | Filesystem path to a bare repository for `local` (absolute recommended); `owner/name` or a GitHub repository URL for `github`. Must not embed credentials. |
| `GIT_BRANCH` | Projection | Default `main`. Must already exist unless the repository is empty. |
| `GIT_CONTENT_ROOT` | Projection | Repository directory for briefing bundles. Default `briefings`. Must be a safe relative path. |
| `GIT_AUTHOR_NAME` | Local provider | Commit identity. Default `Brief Portal`. The GitHub provider uses the token identity. |
| `GIT_AUTHOR_EMAIL` | Local provider | Commit identity. Default `brief-portal@noreply.harborgovcon.com`. The GitHub provider uses the token identity. |
| `GIT_CREATE_REPO` | Local provider | Default enabled. Set `0`, `false`, `no` or `off` to refuse creating a missing bare repository. |
| `GIT_MAX_PER_RUN` | Projection | Default 5, clamped 1–50. Keep one invocation inside the function or timer timeout. |
| `GIT_MAX_BYTES` | Projection | Total manifest bytes per changeset. Default 32 MiB, clamped 1–512 MiB. |
| `GITHUB_TOKEN` | GitHub provider | Fine-grained token with repository **Contents: read and write**. Server-only. |
| `GITHUB_API_URL` | GitHub provider | Optional API base. Defaults to `https://api.github.com`, or the GitHub Enterprise API path for a GitHub URL. |
| `GIT_DATABASE_URL` | Worker | Dedicated worker DSN. Preferred. Use a direct, non-pooled connection. |
| `INGEST_DATABASE_URL` | Worker | Existing worker DSN, used when `GIT_DATABASE_URL` is absent. Also direct. |
| `CRON_SECRET` | Cron route | Bearer secret for `/api/cron/git`. The route returns `404` when it does not match. |
| `STORAGE_DRIVER` | Projection | `local` or `vercel-blob`, matching the app's storage. |
| `STORAGE_LOCAL_ROOT` | Local storage | Shared with the app; the projection worker must read the same blobs. |
| `BLOB_READ_WRITE_TOKEN` | Vercel Blob storage | Read access to the private changeset blobs. |

### Required database role

Projection needs a **worker** role, not the application role and not the
migrator:

- `GIT_DATABASE_URL` is preferred, so the deployment can grant a dedicated role
  only the changeset/status access projection needs.
- `INGEST_DATABASE_URL` is the existing worker contract and is used as the
  fallback.
- The worker role must be able to update `public.changesets.git_status` and
  `git_commit` for changesets created by agents and the owner. `app_runtime` is
  subject to row-level security and cannot do that outside the owning session.
- Never give the projection worker the migrator DSN.
- Use a **direct** (non-transaction-pooled) connection. The per-changeset
  advisory lock is session-scoped; a transaction pooler can move a session
  between backends. The `Changeset:` trailer lookup still prevents duplicate
  commits, but the serialization guarantee is strongest on a direct connection.

Keep worker credentials server-only. Do not expose them through `NEXT_PUBLIC_*`,
client bundles or logs.

### Local provider

`GIT_PROVIDER=local` points at a bare Git repository on a filesystem the worker
can write:

```bash
export GIT_PROVIDER=local
export GIT_REPO=/srv/briefing-portal/content.git
export GIT_BRANCH=main
export GIT_CONTENT_ROOT=briefings
export GIT_DATABASE_URL='postgresql://<worker-role>:<password>@<db-host>:5432/<database>'
export STORAGE_DRIVER=local
export STORAGE_LOCAL_ROOT=/srv/briefing-portal/content
```

The worker creates the bare repository when it is missing, unless
`GIT_CREATE_REPO` is disabled. It clones to a temporary worktree, writes the
manifest, commits with the trailers, pushes, and removes the worktree. The bare
repository is the durable history; include it in backups. Hooks are disabled and
the worker refuses to create a new root history when the repository already has
commits.

### GitHub provider

`GIT_PROVIDER=github` uses the GitHub Git Data API, so no durable working tree
is required:

```bash
export GIT_PROVIDER=github
export GIT_REPO=<owner>/<content-repository>
export GIT_BRANCH=main
export GIT_CONTENT_ROOT=briefings
export GITHUB_TOKEN=<fine-grained-token>
export GIT_DATABASE_URL='postgresql://<worker-role>:<password>@<db-host>:5432/<database>'
export STORAGE_DRIVER=vercel-blob
export BLOB_READ_WRITE_TOKEN=<blob-read-write-token>
export CRON_SECRET=<cron-bearer-secret>
```

The token needs repository Contents read and write. The provider updates the
configured branch with `force: false`; it never force-pushes.

## Status and retry semantics

| From | Event | To |
|---|---|---|
| `pending` | Remote accepts the commit and the database update succeeds | `committed` with `git_commit` |
| `pending` | Materialisation, storage, provider or database error | `failed` |
| `failed` | Remote accepts the commit, or the trailer already exists | `committed` with `git_commit` |
| `failed` | Error again | `failed` |
| `committed` | Any later projection error | `committed`; never downgraded |

`pending` rows are selected before `failed` rows, oldest first within each
group. A failed row is retried automatically on the next run. No operator
intervention is needed after a transient storage or provider error.

Additional rules:

- **Visible failure.** A failed projection sets `git_status='failed'`. The item
  remains readable and the portal shows the failed changeset. The failure reason
  is sanitized before it reaches a log or response.
- **Never a false committed.** `git_commit` is written only after the remote
  accepts the commit. If the database update fails after a push, the next run
  finds the `Changeset:` trailer and repairs the row.
- **Idempotent success.** Re-running a committed changeset creates no duplicate
  commit and keeps the same `git_commit`.
- **Concurrent workers.** A per-changeset advisory lock makes a second worker
  skip the row with status `skipped` rather than racing it.
- **Forks.** A changeset whose parent already has a different committed child is
  not projected unless it is marked as a fork. Two committed children are a
  fork, not something the worker silently rewrites. Mark intentional forks in
  the app.
- **Bounded work.** Each changeset is capped by `GIT_MAX_BYTES`; each run is
  capped by `GIT_MAX_PER_RUN`. Git commands have a timeout and bounded output.

## Rollback semantics

Git projection does not perform `git reset`, `git revert` or any history
rewrite. Rollback is an application operation:

1. `POST /api/v1/briefings/{slug}/rollback` copies a target changeset's manifest
   into a **new** changeset whose parent is the current changeset.
2. The item's `current_changeset_id` moves to the new changeset.
3. Content tokens are revoked.
4. The new changeset is `pending` for Git projection and is committed as a
   normal forward commit.

The previous Git commits remain in history. This makes the rollback itself
auditable and keeps every earlier changeset recoverable.

The CLI provides read-only previews:

```bash
# Manifest diff against the parent changeset.
pnpm exec tsx scripts/project-git.ts --diff <changeset-id>

# What restoring this changeset would change against the current tree.
pnpm exec tsx scripts/project-git.ts --rollback <changeset-id>
```

`--rollback` does not modify Git or the database. The actual rollback goes
through the agent or owner API.

## Scheduled invocation

### HTTP cron route

`GET /api/cron/git` projects one batch:

```bash
curl -fsS -H "Authorization: Bearer $CRON_SECRET" \
  https://portal.example.com/api/cron/git
```

The route authenticates by hashing both the expected `Bearer <secret>` and the
presented header with SHA-256 and comparing them in constant time. A missing or
wrong secret returns `404`, matching the other maintenance routes and avoiding
an authentication oracle.

| Status | Body | Meaning |
|---|---|---|
| `200` | `{ "ok": true, ... }` | Nothing was pending, or every attempted changeset committed |
| `200` | `{ "ok": true, "configured": false, "skipped": "unconfigured" }` | `GIT_PROVIDER` and `GIT_REPO` are both absent |
| `500` | `{ "ok": false, ... }` | At least one changeset is now `failed`; it is retried next tick |
| `500` | `{ "ok": false, "error": "projection_failed" }` | The run itself failed; see the sanitized server log |
| `503` | `{ "ok": false, "error": "configuration_invalid" }` | Provider, repository, token or author configuration is invalid |
| `503` | `{ "ok": false, "error": "database_not_configured" }` | Neither `GIT_DATABASE_URL` nor `INGEST_DATABASE_URL` is set |

The route exports `maxDuration = 300`. Keep `GIT_MAX_PER_RUN` small enough that
one invocation fits that cap.

### Vercel

`web/vercel.json` defines the function duration for `app/api/cron/git/route.ts`
but does not schedule it by default. If the deployment uses Vercel Cron, add the
schedule explicitly, deploy, and do not also register it with a second command
that would duplicate the schedule:

```json
{ "path": "/api/cron/git", "schedule": "*/15 * * * *" }
```

A 15-minute schedule requires a plan that permits sub-daily crons. Projection is
still correct at a slower cadence; it only delays how soon a commit appears.

Provide `GIT_*`, the worker DSN, storage and `CRON_SECRET` to the server function
environment. Do not expose the worker DSN or GitHub token to client code.

### Container or host timer

The repository's Docker Compose stack includes a `cron` sidecar that calls
`/api/cron/git` along with cleanup and digest. For a host timer, invoke the same
route with the secret or run the CLI directly:

```bash
cd web
pnpm exec tsx scripts/project-git.ts --limit 20
```

The CLI reads the same configuration variables and requires a worker DSN. It
exits `0` when no changeset failed, `1` when at least one changeset failed, and
`2` when the run could not complete (for example, missing configuration or a
database error). This makes it suitable for a systemd timer or another
supervisor that alerts on non-zero exit.

## Manual CLI

```text
pnpm exec tsx scripts/project-git.ts [options]

  --limit <n>        max changesets this run (default GIT_MAX_PER_RUN or 5)
  --changeset <id>   project one changeset regardless of current status
  --dry-run          verify storage manifests without committing or updating the DB
  --diff <id>        print the manifest diff against the parent
  --rollback <id>    print the rollback plan against the current tree
  --json             machine-readable output
  --help             usage
```

`--changeset`, `--diff` and `--rollback` are mutually exclusive. `--dry-run`
still needs a worker DSN and storage access, but it does not need a configured
Git provider or remote. It reports each changeset as `verified`, `failed` or
`skipped` and performs no commit or status update. A dry run is useful after a
storage migration or before enabling a new remote.

## Security and redaction

- **Cron authentication.** The secret is compared in constant time; a missing or
  incorrect value returns `404`. The response never states which part failed.
- **Role separation.** Projection uses a dedicated worker DSN, not
  `app_runtime` and not the migrator. `GITHUB_TOKEN` is limited to the content
  repository.
- **Path safety.** Slugs, manifest paths, `GIT_CONTENT_ROOT` and `GIT_BRANCH`
  are validated. Writes stay inside the temporary worktree. Absolute paths,
  `..`, backslashes, control characters, empty paths, duplicate or case-folded
  duplicate paths, and Git control files (`.git`, `.gitattributes`,
  `.gitmodules`) are rejected.
- **Content integrity.** Each blob's SHA-256 and byte length must match the
  immutable changeset. A mismatch fails the projection instead of recording
  different bytes in Git.
- **Bounded work.** Per-changeset byte cap, per-run item cap, command timeout and
  bounded output prevent a single bundle or a runaway process from exhausting
  the worker.
- **Minimal child environment.** Local Git commands run with a replacement
  environment containing only `PATH`, `HOME` and deterministic Git settings, so
  worker DSNs, tokens and other portal secrets do not reach a child process.
- **No destructive remote operations.** The local provider requires a bare
  repository, disables hooks, refuses to create an orphan branch when history
  already exists, and never force-pushes. The GitHub provider updates the branch
  with `force: false`.
- **Redaction.** The worker strips control characters and redacts the worker
  DSN, GitHub/Blob tokens, Bearer values, credentialed URLs, repository URLs and
  URL-shaped values before writing a log line or an HTTP response. Messages are
  bounded. Responses contain counts, slugs, commit SHAs and sanitized reasons
  only.

## Troubleshooting

| Symptom | Cause and action |
|---|---|
| `configuration_invalid` | `GIT_PROVIDER` and `GIT_REPO` disagree, or the GitHub token or author email is missing or invalid. |
| `database_not_configured` | Set `GIT_DATABASE_URL` or `INGEST_DATABASE_URL` for the worker. |
| `changeset not found` | The id passed to `--changeset`, `--diff` or `--rollback` does not exist or is not visible to the worker DSN. |
| `GIT_BRANCH ... does not exist` | Create the branch on the remote or fix `GIT_BRANCH`. Projection refuses to start a new root history. |
| `GIT_REPO must be a bare Git repository` | Point `GIT_REPO` at a bare repository, or allow `GIT_CREATE_REPO` to create a missing one. |
| `blob hash mismatch` or `blob size mismatch` | Storage no longer matches the immutable changeset. Investigate storage before retrying. |
| `projection byte limit` | Raise `GIT_MAX_BYTES` deliberately, or split the bundle. |
| `a sibling changeset is already committed` | The parent already has a different committed child. Mark this changeset as a fork if both are intentional, or roll back the sibling. |
| Repeated `failed` row | Read the sanitized reason in the CLI or cron log, fix storage, provider permissions or configuration, then re-run. The row is selected again automatically. |
| `GitHub tree is truncated` | The recursive Git Data API response exceeded its tree limit. Use a smaller content repository or fewer/larger files; do not guess deletions. |

## Related documents

- [Agent API](agent-api.md) — changeset writes and the rollback route.
- [Architecture](architecture.md) — where scheduled work and storage fit.
- [Self-hosting](self-hosting.md) — Compose services, storage and the cron
  sidecar.
- [Deploy on Vercel](deployment-vercel.md) — functions, Blob storage and cron
  configuration.
