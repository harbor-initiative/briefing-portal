# Public demo operations runbook

This runbook is for operating the hosted read-only public demo described in
[demo.md](demo.md). It covers the in-place rebuild, verification, rollback,
monitoring, secret rotation, and the evidence to record for each release.

Use placeholders in commands and records; never paste credentials, connection
strings, tokens, or production hostnames into this file, a ticket, or a public
log.

## Operating rule

The hosted demo must run on a **dedicated demo database** and a **dedicated
demo Blob store**. It must never read or write a production database, a
production Blob store, or a production token.

If you cannot prove the target from the environment and the database marker,
stop. Do not seed, do not deploy, and do not "fix" it by pointing the demo at a
database that already serves anything else.

The deployment fails closed rather than widening access:

- the app compares `PUBLIC_DEMO_INSTANCE_ID` with the
  `instance_settings.public_demo_instance` row byte for byte;
- the fixed synthetic reader must exist, be active, and be a non-owner;
- if either check fails, the read pages get no principal and serve no demo
  content anonymously;
- changing only the deployment marker takes the demo down; it does not grant
  access.

The seeder has its own guardrails: it requires both `PUBLIC_DEMO=1` and
`PUBLIC_DEMO_SEED=1`, refuses production-looking host or database names,
refuses a remote production DSN reused through the normal variables, refuses a
different existing marker or owner, and refuses a non-empty database that has
no demo marker. These checks reduce operator error; they do not prove a
database contains only synthetic content. Seed only an empty database you
created for this demo.

## 1. Target separation

Record the intended targets before the release.

| Item | Required value | Never |
|---|---|---|
| Database | Dedicated demo PostgreSQL database; empty at first seed | A production or shared database |
| Database marker | `public_demo_instance` equals the deployment's `PUBLIC_DEMO_INSTANCE_ID` | A marker copied from another demo |
| Blob store | Dedicated private demo store; seeder objects under `demo/` | A production store or production token |
| Runtime roles | `DATABASE_URL` as `app_runtime`, `AUTH_DATABASE_URL` as `auth_runtime` | Migrator or superuser as the app role |
| Seeder roles | `PUBLIC_DEMO_AUTH_DATABASE_URL` as `auth_runtime`, `PUBLIC_DEMO_MIGRATE_DATABASE_URL` as `migrator` | Reusing production DSNs |
| Origins | HTTPS app and content hosts on different registrable domains | One host serving both roles |

`PUBLIC_DEMO_MIGRATE_DATABASE_URL` and `MIGRATE_DATABASE_URL` are shell-only
seeder and migration inputs. Do not put the migrator DSN in the Vercel runtime
environment. Do not point a Vercel preview deployment at the hosted demo's
database or Blob store; a preview needs its own demo targets.

Before any release, confirm:

```sql
-- Run as the demo migrator against the demo database only.
select value
  from public.instance_settings
 where key = 'public_demo_instance';

select id, email, is_owner, status
  from public.users
 where id = '00000000-0000-4000-8000-000000000001';

select count(*) as items,
       count(*) filter (where provenance->>'demo' = 'true') as demo_items
  from public.items;
```

Expected after a good seed: one marker string, one active non-owner reader, 37
items, and 37 demo-owned items. A first-time database has no items, users, or
marker before the seed; the schema tables themselves exist after `pnpm
migrate`.

## 2. In-place rebuild

An in-place rebuild writes the current catalogue into the existing demo
database and the existing demo Blob store. It does not migrate the demo to a
different database and does not change the marker.

### 2.1 Preflight

1. Confirm the Vercel project and the shell both point at the demo-only
   database and Blob store. Compare hosts, database names, and marker; do not
   print passwords.
2. Confirm a recent demo-specific database snapshot or point-in-time restore
   point and a matching Blob backup exist. Record both identifiers.
3. Confirm no other release or seed is running. The seeder takes an advisory
   lock; a second concurrent run waits or fails rather than interleaving.
4. Confirm the deployment's runtime environment has the marker the database
   will carry. A rebuild does not change `PUBLIC_DEMO_INSTANCE_ID`.
5. Record the current `/healthz` response and, if the demo is already serving
   content, the item and collection counts from section 3.3. These are the
   preflight baseline, not expected postflight values.
6. Have the previous Vercel deployment id ready for an application-only
   rollback.

### 2.2 Environment

Use a shell that is not the deployed runtime. Load secrets from your secret
manager or an untracked env file; never commit the file.

| Variable | Scope | Purpose |
|---|---|---|
| `PUBLIC_DEMO=1` | Runtime and seed shell | Enables the read-only contract |
| `PUBLIC_DEMO_INSTANCE_ID=<demo-instance-id>` | Runtime and seed shell | Must equal the database marker |
| `PUBLIC_DEMO_SEED=1` | Seed shell only | One-shot seeder opt-in; remove afterwards |
| `PUBLIC_DEMO_AUTH_DATABASE_URL=<demo-auth-dsn>` | Seed shell only | Auth-role target for the seeder |
| `PUBLIC_DEMO_MIGRATE_DATABASE_URL=<demo-migrator-dsn>` | Seed shell only | Migrator-role target for the seeder |
| `MIGRATE_DATABASE_URL=<demo-migrator-dsn>` | Migration shell only | Used by `pnpm migrate`; do not deploy it |
| `DATABASE_URL=<demo-app-dsn>` | Runtime | App-role reads |
| `AUTH_DATABASE_URL=<demo-auth-dsn>` | Runtime | Marker and synthetic-reader lookup |
| `CONTENT_ORIGIN=https://<demo-content-host>` | Runtime and seed shell | Bare content origin used by the reader and seeder |
| `STORAGE_DRIVER=vercel-blob` | Runtime and seed shell | Hosted demo storage |
| `BLOB_READ_WRITE_TOKEN=<demo-runtime-blob-token>` | Runtime | Reads the dedicated demo store |
| `PUBLIC_DEMO_BLOB_READ_WRITE_TOKEN=<demo-seed-blob-token>` | Seed shell only | Writes the same dedicated store; no fallback |
| `CRON_SECRET=<random-secret>` | Runtime | Authorizes the cleanup cron |

The following must be empty in the runtime when `PUBLIC_DEMO=1`; startup
rejects the combination instead of ignoring them:

```text
DEMO_MODE
AUTH_RESEND_KEY
EMAIL_FROM
INSTANCE_SETUP_TOKEN
AGENT_KEYS_ALLOWED
```

For local verification use `STORAGE_DRIVER=local` and
`STORAGE_LOCAL_ROOT=./.data/content` instead of the Blob variables. A hosted
deployment needs storage that survives restarts.

### 2.3 Migrate, then seed twice

Run from `web/`. The migration runner does not read `.env.local` itself; export
or source the values first.

```bash
cd web
set -a && . <path-to-demo-env> && set +a

# The seeder and migration must both target the demo database.
export PUBLIC_DEMO=1
export PUBLIC_DEMO_SEED=1
export MIGRATE_DATABASE_URL="$PUBLIC_DEMO_MIGRATE_DATABASE_URL"

pnpm migrate
pnpm seed:public-demo
pnpm seed:public-demo

unset PUBLIC_DEMO_SEED
unset MIGRATE_DATABASE_URL
```

`pnpm seed:demo` is the local/dev seeder and is not a substitute for this
release step: it requires local storage and an owner created by setup, and it
seeds one collection.

The second seed run is deliberate. It checks idempotency: fixed item ids,
slugs, collection ids, user ids, storage keys, and the marker mean a rerun
updates the same rows instead of duplicating them.

Expected seed output (record the actual counts and investigate any difference):

```text
Seeded 37 demo items (5 semantic, 26 interactive, 6 legacy) and 37 files, owned by the synthetic demo owner.
Pruned demo-owned items that are not part of the current content; non-demo items were left untouched.
Reader 00000000-0000-4000-8000-000000000001 is active and non-owner; 2 collections are members-visible: "Demo library" (37 members), "HTML effectiveness" (31 members).
The public demo is read-only: no session, mail, agent key or write path was created.
```

The seeder also prints a redacted target summary (instance, database hosts and
storage driver). Record that output, not the raw DSNs.

### 2.4 Prune behavior

The catalogue upsert and prune share one transaction. After every current item
and collection membership is written, the seeder deletes rows whose
`provenance->>'demo'` is `true` and whose id is not in the current catalogue.
Dependent rows (changesets, collection memberships, content tokens,
annotations, read state) follow through `ON DELETE CASCADE`. Rows that are not
marked as demo content are never deleted.

Consequences:

- a failed transaction rolls back the catalogue and the prune together; the
  previous content remains in the database;
- collection membership for the two seeded collections is reconciled to the
  current member lists;
- the prune removes stale demo **items**, not arbitrary stale collections. An
  unexpected extra collection is a finding to investigate, not something this
  seed cleans up;
- storage is written before the database transaction and is not transactional.
  A failed run can leave new bytes at the fixed `demo/<slug>/...` keys while
  the database still references the previous changesets.

### 2.5 Remove the one-shot flag

After both seed runs:

1. Remove `PUBLIC_DEMO_SEED` from the seed shell.
2. If it was ever added to the Vercel environment, remove it there and redeploy.
   It must not remain in the runtime environment.
3. Keep `PUBLIC_DEMO=1` and `PUBLIC_DEMO_INSTANCE_ID`; the app needs both.
4. Confirm no `MIGRATE_DATABASE_URL` is present in the deployment environment.

## 3. Postflight checks

Run these against the deployed demo. Replace `<demo-app-host>` and
`<demo-content-host>` with the deployment's hosts.

### 3.1 Health

```bash
APP=https://<demo-app-host>
curl -sS -i "$APP/healthz"
curl -sS -i "$APP/api/healthz"
```

Expected: `200` and `{"ok":true}` from both. A `503` with `{"ok":false}` means
the database is unreachable or the app runtime role failed its safety check.
The response never includes pool details, role names, or error text; read the
deployment logs for the cause.

The content host has no health endpoint. `/healthz` and `/` there must return
the uniform `404`, not an app page.

### 3.2 Demo read pages

Open, or fetch with `curl`:

| Route | Check |
|---|---|
| `/` | Library renders; no sign-in page; 37 demo items across the listing |
| `/search?q=checkout` | Search returns synthetic demo items |
| `/api/search?q=checkout` | JSON search result from the same corpus |
| `/collections` | Both members-visible collections appear |
| `/collections/<id>` | Each collection opens with its pinned items |
| `/b/demo-reliability-review` | A synthetic semantic document renders |
| `/b/demo-legacy-debounce-exploration` | The legacy synthetic page renders |
| `/b/html-effectiveness-01-exploration-code-approaches` | An adapted corpus page renders |

Open at least one corpus item's **Original** view. It must load inside the
sandboxed frame from `CONTENT_ORIGIN`, not from the app host. Switch the reader
between light, dark, and system appearance; the original page must follow the
reader's appearance without a script bridge.

### 3.3 Collection and item counts

Run as the demo migrator (read-only statements):

```sql
select c.name, c.visibility, count(ci.item_id) as members
  from public.collections c
  left join public.collection_items ci on ci.collection_id = c.id
 group by c.id, c.name, c.visibility
 order by c.name;

select count(*) as items,
       count(*) filter (where provenance->>'demo' = 'true') as demo_items,
       count(*) filter (where content_kind = 'semantic') as semantic,
       count(*) filter (where content_kind = 'interactive') as interactive,
       count(*) filter (where content_kind = 'legacy') as legacy
  from public.items;
```

Expected:

- `Demo library` — visibility `members`, 37 members;
- `HTML effectiveness` — visibility `members`, 31 members;
- 37 items, all 37 demo-owned: 5 semantic, 26 interactive, 6 legacy;
- the marker row still equals `PUBLIC_DEMO_INSTANCE_ID`.

If the totals match the seed output but the collection counts do not, the
collection membership write or a stale collection is the problem. Do not call
the release complete until both collections have the expected pinned members.

### 3.4 Security contract

Check response headers on an allowed page:

```bash
curl -sS -D - -o /dev/null "$APP/" | tr -d '\r' \
  | grep -Ei '^(HTTP/|set-cookie:|x-robots-tag:|content-security-policy:)'
```

Expected: `200`, `X-Robots-Tag: noindex`, a CSP whose `default-src` is
`'none'`, and **no `Set-Cookie`**.

Check blocked paths and methods. Every one must return the same uniform `404`
body, with no route-specific message:

```bash
for path in /login /setup /api/auth/session /api/v1/briefings /workbench /c/example; do
  printf '%s -> ' "$path"
  curl -sS -o /dev/null -w '%{http_code}\n' "$APP$path"
done

printf 'POST / -> '
curl -sS -o /dev/null -w '%{http_code}\n' -X POST "$APP/"
```

Expected: `404` for every line. Also confirm a blocked response carries
`X-Robots-Tag: noindex` and no `Set-Cookie`.

Check the content host containment:

```bash
curl -sS -D - -o /dev/null "https://<demo-content-host>/" | tr -d '\r' \
  | grep -Ei '^(HTTP/|set-cookie:|x-robots-tag:)'
curl -sS -o /dev/null -w '%{http_code}\n' "https://<demo-content-host>/healthz"
```

Expected: `404` for both, no `Set-Cookie`, and no app content. Then verify a
real bundle: the Original view from step 3.2 must load from
`https://<demo-content-host>/c/<token>/...`. The content host serves only
token-scoped bundle paths; every other path is a uniform 404 by design.

Check cron authorization:

```bash
curl -sS -o /dev/null -w '%{http_code}\n' "$APP/api/cron/cleanup"          # 404
curl -sS -H "Authorization: Bearer $CRON_SECRET" "$APP/api/cron/cleanup"   # 200
```

Without `CRON_SECRET`, the first call is still `404`; that also means the cron
cannot run, so confirm the runtime has a secret before relying on cleanup.

### 3.5 Content integrity and theme

- Open one interactive corpus example. Its script must run only inside the
  sandboxed frame; the app shell must not execute it.
- Confirm the adapted page carries its Harbor/Briefing Portal demo branding and
  keeps its line-1 SPDX and copyright notice.
- Confirm the semantic examples render as host-rendered HTML and the legacy
  page renders through the content origin.
- Confirm no visible text shows customer names, real email addresses, or
  private URLs. Do not copy bundle tokens or iframe URLs into evidence.

## 4. Rollback and recovery

### 4.1 The seed failed

Each seed stage has its own transaction. A failure rolls back that stage, but
earlier stages may already be committed, and storage writes are not
transactional.

1. Read the error. Common causes are a wrong marker, a different owner, a
   non-empty database, a missing Blob token, or a rejected production-looking
   host.
2. Do not change the target to "make it work". Fix the environment or create a
   fresh dedicated demo target.
3. If the catalogue transaction rolled back, the previous database content is
   still present. Rerun the same seed after fixing the cause; fixed keys and
   upserts make the rerun safe.
4. If the failure happened after storage writes but before the catalogue commit,
   the old database metadata may reference newly overwritten `demo/` objects.
   Rerun the seed, or restore both the demo database and the demo Blob store
   from the matching demo-specific backup. Do not restore only one.
5. If the marker transaction failed after an earlier stage committed, the
   database may contain the fixed demo users and/or items without the marker.
   A rerun is then refused as non-empty. Treat this as a first-seed failure:
   recreate the dedicated demo database and rerun from an empty migrated
   database, or restore the matching demo-specific snapshot. Do not point the
   seeder at a shared database to work around the guard.

### 4.2 The deployment is bad, but the data is good

Promote the previous Vercel deployment. This is an application-only rollback.

- Keep the database and Blob store as they are only if the previous build can
  read that marker and schema. If the marker changed, the previous build will
  fail closed until the matching database is restored.
- Never roll back by pointing an older site at a different database.
- Never point the demo at a production database or Blob store to recover.

### 4.3 The data is bad

Restore the demo database and Blob store from the **same** demo-specific
backup set and timestamp.

- A database-only restore leaves content metadata pointing at missing or newer
  bytes.
- A Blob-only restore leaves the database pointing at older changesets.
- Do not restore production backups into the demo, and do not restore demo
  backups into production.
- After restoring, verify the marker, reader, item count, both collections, and
  the security contract again. Restoring an older snapshot may reintroduce
  stale demo items; rerun the current seed if the content should be current.

### 4.4 Marker mismatch

Symptom: the deployment is up, health is `200`, but demo pages show no content
or lose the reader.

1. Compare `PUBLIC_DEMO_INSTANCE_ID` with
   `instance_settings.public_demo_instance` without printing either secret
   value into a public channel.
2. If they differ, restore the intended database or redeploy the build whose
   marker matches it. The seeder refuses to repoint a database that carries a
   different marker, so changing the marker on a populated database is not a
   normal seed operation.
3. If the marker matches, check that the reader row is active and non-owner and
   that the runtime `AUTH_DATABASE_URL` reaches the same database.

## 5. Monitoring and alerting

What the repository proves:

- `web/vercel.json` schedules `/healthz` every 15 minutes and
  `/api/cron/cleanup` hourly;
- `/healthz` performs a database-backed check and returns only
  `{"ok":true|false}`;
- cleanup returns `404` without the bearer secret and logs `cleanup failed` on
  a server error;
- the health route logs `healthcheck failed`;
- the demo reader path logs `public demo reader lookup failed` and otherwise
  returns no principal on a missing or mismatched marker. A marker mismatch is
  **not** logged as a distinct event.

What the repository does **not** prove: no alert route, dashboard, uptime
monitor, log drain, notification channel, or paging policy is configured. The
following are operator tasks in the hosting dashboards. Mark each one complete
for the release; do not claim them because this document exists.

| Signal | Where to configure | Suggested check | Owner |
|---|---|---|---|
| App 5xx and function errors | Vercel project observability / logs | Alert on sustained 5xx or error rate above the demo baseline | `<demo-release-owner>` |
| Health probe | External uptime monitor | GET `https://<demo-app-host>/healthz` every 5 minutes; alert on non-200 or body not `{"ok":true}` | `<demo-on-call>` |
| Cron execution | Vercel cron monitoring / logs | Alert when the hourly cleanup or 15-minute health invocation fails or stops | `<demo-on-call>` |
| Demo reader failures | Vercel logs | Search `public demo reader lookup failed` and `healthcheck failed`; investigate marker changes separately by behavioral check | `<demo-on-call>` |
| Cleanup failures | Vercel logs | Search `cleanup failed`; a failing cleanup does not take the read pages down but is still an incident | `<demo-on-call>` |
| Content origin | Vercel logs plus a browser check | Open an Original view after each deploy; content-host app paths must stay `404` | `<demo-release-owner>` |
| Database health | Neon project monitoring | Connection failures, storage, compute suspension, restore-window coverage | `<demo-release-owner>` |
| Blob health | Vercel Blob dashboard / provider logs | Write errors, missing objects, quota, token expiry | `<demo-release-owner>` |

`/healthz` checks the database, not Blob reads. A healthy probe does not prove
the original view can fetch bytes; use the browser check after every deploy.

Monitoring checks should be non-destructive and must not include a token or
credential in the URL. The public demo is read-only; do not add write probes.

## 6. Secret rotation

Rotate on a schedule and immediately after suspected exposure. Changing a
Vercel environment variable requires a redeploy to take effect.

| Secret | Rotation steps | Notes |
|---|---|---|
| `AUTH_SECRET` | Generate a new random value in Vercel; redeploy | The demo mints no sessions, but the app still requires the secret |
| `CRON_SECRET` | Generate a new value in Vercel; redeploy | Old invocations then return `404`; update any operator script |
| Database passwords | Alter the demo roles with the migrator; update `DATABASE_URL`, `AUTH_DATABASE_URL`, `PUBLIC_DEMO_AUTH_DATABASE_URL`, and `PUBLIC_DEMO_MIGRATE_DATABASE_URL`; redeploy | Use the demo database only; never rotate production roles from this runbook |
| Blob token | Create a new token for the dedicated demo store; update `BLOB_READ_WRITE_TOKEN` and `PUBLIC_DEMO_BLOB_READ_WRITE_TOKEN`; redeploy; revoke the old token | Never fall back to a production Blob token |
| `PUBLIC_DEMO_INSTANCE_ID` | Do not treat as a secret and do not rotate casually | Changing it requires a matching database rebuild/restore; the seeder refuses a different existing marker |

After rotation, rerun the health, security, and Original-view checks. Record
only the rotation date and the credential's purpose, never the value.

## 7. Incident checklist

Use this when the demo may be serving the wrong data, accepting a write,
missing content, or leaking a secret.

1. **Contain first.** If there is any possibility of real data exposure or a
   write path, take the demo offline (pause the project or remove the public
   domains). Do not keep debugging on a live read surface.
2. **Preserve evidence.** Record the deployment id, UTC timestamps, affected
   paths, response codes and headers, and the redacted target hosts. Do not
   copy private content out of the instance.
3. **Check the boundary.** Confirm `PUBLIC_DEMO=1`, the marker match, the
   dedicated database and Blob targets, and that the proxy allowlist is the
   deployed one. A disabled proxy or a routing change loses the read-only
   guarantee.
4. **Rotate on suspicion.** Rotate `AUTH_SECRET`, `CRON_SECRET`, database
   passwords, and the demo Blob token if any credential may have leaked.
5. **Restore only from demo-specific backups.** If content integrity is in
   doubt, restore the demo database and Blob store together.
6. **Rebuild the demo target if needed.** Create a fresh empty demo database
   and dedicated Blob store, migrate, seed twice, and point the deployment at
   the new marker and credentials. Never repoint the demo at production.
7. **Report.** Follow [SECURITY.md](../SECURITY.md) for a suspected
   vulnerability. Do not open a public issue with private content or tokens.
8. **Record.** Fill in the evidence template below, including the incident
   timeline and the checks rerun after recovery.

## 8. Release evidence record

Copy this template into the release ticket. Use placeholders or redacted
values; no credentials, DSNs, tokens, customer data, or production hosts.

```text
Public demo release evidence

Date/time (UTC):
Operator:
Repository commit:
Vercel deployment id / URL:
App host: https://<demo-app-host>
Content host: https://<demo-content-host>
PUBLIC_DEMO_INSTANCE_ID (non-secret marker):
Database target (redacted): <demo-db-host>/<demo-db-name>
Blob target: dedicated demo store, private, demo/ prefix
Backup reference (database + Blob, same timestamp):
Previous deployment id (for rollback):

Migration:
  command: pnpm migrate (MIGRATE_DATABASE_URL = demo migrator)
  result: <n> applied, <n> already recorded; schema_migrations complete / issues:

Seed run 1:
  result: 37 items (5 semantic, 26 interactive, 6 legacy), 37 files, 2 collections
  full output (redacted):
Seed run 2 (idempotency):
  result: same counts; no duplicates
  full output (redacted):

Postflight counts:
  items: 37
  demo-owned items: 37
  semantic / interactive / legacy: 5 / 26 / 6
  Demo library: members, 37 pinned
  HTML effectiveness: members, 31 pinned
  marker matches deployment: yes/no
  reader active and non-owner: yes/no

Content and theme checks:
  synthetic semantic document: pass/fail
  legacy synthetic page: pass/fail
  adapted corpus page: pass/fail
  Original view loads from content origin: pass/fail
  light / dark / system appearance follows reader: pass/fail
  no customer or private material observed: pass/fail

Security contract:
  /healthz and /api/healthz 200 {"ok":true}: pass/fail
  app page X-Robots-Tag: noindex: pass/fail
  no Set-Cookie on app read pages: pass/fail
  blocked paths and methods return uniform 404: pass/fail
  content host app paths and /healthz return 404, no Set-Cookie: pass/fail
  cron rejects missing bearer secret: pass/fail
  PUBLIC_DEMO_SEED removed: yes/no
  MIGRATE_DATABASE_URL absent from deployment: yes/no

Monitoring (operator tasks):
  Vercel 5xx/error alert: configured/not configured
  uptime check on /healthz: configured/not configured
  cron failure alert: configured/not configured
  log review for healthcheck/reader/cleanup failures: done/not done
  database and Blob monitoring owner assigned: yes/no
  named release owner / on-call: <names or roles>

Rollback readiness:
  previous deployment promotable: yes/no
  demo DB + Blob backup restore point recorded: yes/no

Notes / incidents:
```
