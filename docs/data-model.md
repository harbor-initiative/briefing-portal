# Data model

The database is the source of truth for authorization, item state and version
history. The schema is defined by `db/migrations/0001_init.sql` and the additive
migrations that follow it. `db/bootstrap.sql` creates the local development
roles; production roles are created by the operator with real passwords.

The model has three properties that matter more than any individual column:

1. Every table that holds tenant data has row-level security enabled and
   forced, including for the table owner.
2. An item's readable bytes are a versioned, immutable changeset manifest, not a
   mutable folder on disk.
3. Share and content access is a database decision. The web layer supplies an
   identity and a token hash; SQL decides whether the row exists.

## Roles

| Role | Login | Attributes | Used by |
|---|---|---|---|
| `anon` | No | Request role | Transactions without a user or agent key |
| `authenticated` | No | Request role | Transactions with a user or agent key |
| `app_runtime` | Yes | `NOINHERIT`; member of `anon` and `authenticated` | The web app's `DATABASE_URL` |
| `auth_runtime` | Yes | Auth tables plus setup settings | Auth.js adapter and the setup path (`AUTH_DATABASE_URL`) |
| `ingest_runtime` | Yes | `BYPASSRLS` | Reserved worker role and owner of `SECURITY DEFINER` functions |
| `migrator` | Yes | Member of `ingest_runtime` and `schema_owner` | One-shot migrations only (`MIGRATE_DATABASE_URL`) |
| `service_role` | No | Reserved, no login | Not used by the app |
| `schema_owner` | No | Reserved, no login | Membership support for migration ownership |

`app_runtime` is deliberately not a superuser, not `BYPASSRLS`, not a member of
`service_role`, and not the owner of `items`. `web/lib/db.ts` checks the live
session for those conditions before serving a query and refuses to run
otherwise. It then opens a transaction, sets `app.user_id` and/or
`app.agent_key_id` with `set_config(..., true)`, and executes `set local role
anon` or `set local role authenticated`. The role change is what activates RLS;
the session settings identify the principal.

`SECURITY DEFINER` helpers are owned by `ingest_runtime` so they can read
through forced RLS. They are the only path by which anonymous callers reach
shares and content tokens. Execute privileges are granted narrowly and revoked
from `PUBLIC`.

## Identity and request context

| Object | Purpose |
|---|---|
| `app_uid()` | Returns `app.user_id` as a UUID, or null |
| `app_agent_key_id()` | Returns `app.agent_key_id` as a UUID, or null |
| `app_is_owner()` | True for an active user with `is_owner` |
| `app_is_member()` | True for any active user |
| `app_agent_is_valid()` | True when the agent gate is open and the key is live, unexpired and unrevoked |
| `app_agent_has_scope(text)` | True when the agent gate is open, the key is live, and the scope is present |
| `app_can_read_item(uuid)` | Item-level read predicate |
| `app_can_write_item(uuid)` | Item-level write predicate |

A suspended user is treated as anonymous. An expired or revoked agent key is
not a principal. Neither identity is trusted from a request header; both are set
by the application only after session or bearer authentication.

## Content catalogue

### `items`

An item is a catalogue entry and a pointer to its current version.

Key columns and constraints:

- `id uuid` primary key; `slug text not null unique`; optional `rel_path`
  unique for mirrored sources.
- `title`, `summary`, `type`, `category`, `tags jsonb` (array constraint),
  `theme`, `interactive`.
- `status text` constrained to `draft`, `published`, `archived`.
- `current_changeset_id uuid` with a foreign key to `changesets` and a trigger
  requiring that changeset to belong to the same item.
- `tombstoned_at timestamptz` and `published_at timestamptz` for lifecycle.
- `activity_at timestamptz not null default clock_timestamp()` is the stored
  recency key: the newest of creation, publish, current-changeset creation and
  source write time, capped at the write clock. One `before insert or update`
  trigger (`items_activity_touch`) owns it, so the app, the agent API, MCP and
  an ingester all follow one rule without changing each other. A new current
  changeset, a publish, or a changed `source_sha256` raises the key; an ordinary
  metadata edit keeps the previous value. The trigger uses `clock_timestamp()`,
  because `now()` is fixed for a transaction and would make one ingester batch a
  single tie group, and one switch (below) selects the insert starting date.
- `honor_source_date boolean not null default false` is the per-item
  source-date switch; `source_date timestamptz` is the source write time it
  records (migration `0020_item_source_date.sql`). The switch off — the default
  for every existing row — starts an insert at its arrival, `created_at`. The
  switch on starts an insert at `least(source_mtime, clock_timestamp())` when a
  source write time exists, and records `least(source_mtime, now())` once in
  `source_date`; without a source write time it starts at arrival and records
  nothing. The trigger owns `source_date`: with the switch unchanged, an update
  that writes a different value gets the stored value back.
- The switch sets the starting date; it does not pin the item. Flipping it on
  records `source_date` and retimes the key to the earlier date only while the
  row is dormant (`activity_at <= created_at`); a row with activity since
  creation keeps its key. Flipping it off clears `source_date` and never moves
  the key. While the switch is unchanged, the trigger preserves `source_date`
  verbatim, so a later re-ingest with a newer `source_mtime` cannot retime an
  item that already carries one. The migration is additive, re-runnable and
  changes no existing `activity_at`. `0020_item_source_date_down.sql` restores
  the 0017 trigger body and drops both columns.
- The 0018 backfill statement is raise-only and safe to re-apply: it lifts a key older than the
  corrected expression and never lowers one, and a value it caps at `now()` is re-capped to each
  re-run's clock. The backfill and the insert path differ at one boundary: the backfill
  never dates a row before its creation, while an insert with the switch on
  takes the source write time, which can precede creation — a row inserted with
  an old `source_mtime` and the switch on stores that older instant.
- Two partial indexes over the Library's visible set serve its recency sorts:
  `items_activity_idx (activity_at desc, id)` and `items_added_idx
  (created_at desc, source_mtime desc nulls last, id)`, both restricted to
  `tombstoned_at is null and status <> 'archived'`.
- `entry_path`, `mime`, source hash/size/mtime and `provenance jsonb` for
  imported content.
- `content_kind` constrained to `legacy`, `semantic`, `interactive`.
- `schema_version` positive when present. Semantic content cannot be
  interactive and must carry a version; interactive content must have
  `interactive = true`.
- `created_by` (user) and `created_by_agent` (key) identify ownership.
- `search tsvector` and `search_text` maintain the full-text index through a
  trigger.

### `changesets`

A changeset is an immutable version.

- `id`, `item_id`, optional `parent_id`, optional `actor_id` and
  `agent_key_id`.
- Provenance fields: `run_id`, `model`, `prompt_hash`, `message`,
  `pattern_slug`, `pattern_version`.
- `files jsonb not null` with an array constraint. Each entry is
  `{path, blob_key, sha256, bytes, contentType, change}`.
- `blocks jsonb` with an array constraint for block IDs used by annotations.
- `content_kind` and `schema_version` capture the classification at this
  version.
- `git_commit` and `git_status` (`pending`, `committed`, `failed`).

Triggers enforce that `files` cannot be updated after insert; a new version
requires a new row. A unique partial index permits at most one committed child
per parent unless the child is explicitly marked `is_fork`. Only the owner can
set `is_fork`; agents cannot fork around the rule. Agent writes are pinned to the
acting key and cannot change item ownership or tombstone state.

### `share_links`

A share link is an app-origin bearer credential.

- `token_hash text not null unique`; only the SHA-256 of the token is stored.
- `item_id` with cascade on item deletion.
- `scope text` constrained to `item` (a share covers one item, not a folder).
- `expires_at`, `single_use`, `used_at`, `opened_at`, `access_count`,
  `last_access_at`, `revoked_at`.
- `created_by` (user) and `created_by_agent` (key).

Shares are created with a bounded expiry and may be single-use. Metadata reads
do not spend a single-use share or increment counters. The explicit open path
spends it exactly once, records `opened_at`, and mints a content token. Revoking
a share revokes every content token minted from it. Revoking or deleting the
creating agent key revokes its shares and tokens.

### `content_tokens`

A content token is a short-lived capability for exactly one item version and
mode.

- `token_hash text not null unique`; the plaintext is never stored.
- `item_id` and `changeset_id` with cascade deletes.
- `share_id uuid` referencing `share_links` with cascade delete. It is null for
  owner/member/agent reads and set for share reads, which is what lets share
  revocation cascade.
- `mode text` constrained to `static` or `interactive`.
- `expires_at not null` (the mint functions use ten minutes).
- `created_by`, `created_by_agent`, `created_at`, `revoked_at`.

The mint function enforces that the token mode matches `items.interactive`,
that the item is published or the caller may read/write it for a draft preview,
and that an agent key has the `interactive` scope before minting interactive
content. The resolve function re-checks expiry, revocation, item status,
tombstone state, the current changeset, share liveness and the exact manifest
path.

### Content helpers and audit

| Table | Purpose |
|---|---|
| `item_refs` | Attachment/link references from an item to another path |
| `access_log` | Audit rows: item, share, actor, agent key, action, channel (`app`, `share`, `agent`, `ingest`, `content`), hashed IP, user agent, detail |
| `inbox_events` | Owner/agent notifications and request events |
| `agent_requests` | Human request queue with `open`, `accepted`, `done`, `declined` |
| `patterns` | Reusable public or owner-managed content patterns |
| `idempotency_keys` | Per-key reservation and replay record for API writes |

`access_log` is readable by the owner and written through definer helpers.
Cleanup prunes rows older than 90 days. Raw IP addresses are not stored; callers
supply a hash where an address is needed.

## Reader state and collaboration

| Table | Key shape and rule |
|---|---|
| `notes` | `(user_id, item_id)` notes with a JSON anchor; own-row RLS |
| `read_state` | `(user_id, item_id)` progress and position; own-row RLS |
| `saved_views` | Per-user named query; unique `(user_id, name)` |
| `item_overrides` | Owner-only metadata overrides for an item |
| `collections` | Member-owned saved query with `private` or `members` visibility |
| `collection_items` | Ordered pins; primary key `(collection_id, item_id)` |
| `annotations` | Block-anchored highlight or note on a semantic document or PDF |
| `user_preferences` | One appearance/reader row per user |

Annotations carry the changeset they were written against and are never
silently moved. The insert trigger requires the item to be non-tombstoned
semantic content or a PDF, and requires the block to exist in that changeset
(a PDF changeset may have an empty block inventory, which permits page anchors).
Members may read their own annotations and annotations explicitly marked
`members`; the owner can read and moderate only `members`-visible annotations,
so a private note stays private from the owner.

## Agent and approval tables

| Table | Purpose |
|---|---|
| `agent_keys` | Key metadata, SHA-256 hash, scopes, expiry, revocation, last use |
| `agent_key_grants` | Explicit per-key read grants for individual items |
| `agent_key_action_policies` | Per-key `auto`, `ask` or `blocked` policy for create, update, publish, share, interactive and external effects |
| `approval_requests` | Pending/decided approval for an action, with payload hash and single-consumer claim |
| `agent_run_events` | Append-only run provenance emitted by one key |
| `agent_forms` | Structured owner clarification form created by a key |
| `agent_answers` | Cited answer envelope with an optional interactive item reference |
| `rate_limits` | Hashed fixed-window counters; raw emails, IPs and keys are never stored |

An agent key's scope array defaults to `read`, `content`, `assets` and `inbox`
in the schema, and key creation normalizes selections to include `read`. The
scope vocabulary is defined in `web/lib/scopes.ts`: `read`, `library`,
`content`, `assets`, `publish`, `share`, `notify`, `inbox`, `interactive`.
Scopes gate routes; item ownership and grants gate the target. A scope miss is
a 403, while a target outside the key's reach is a 404.

Agent-created items are pinned to the creating key. A key can share only its own
items and needs the `share` scope. A publish-only key can move lifecycle fields
on its own item, but content columns are pinned. A key without the
`interactive` scope cannot mint interactive content, even if the item already
exists.

## Auth tables

The Auth.js adapter tables are `users`, `accounts`, `sessions` and
`"verificationToken"` (quoted exactly for the adapter). A
`verification_token` view keeps the snake-case name usable.

`users` adds:

- `is_owner boolean not null default false`, with a unique partial index that
  permits at most one owner.
- `status text` constrained to `active` or `suspended`.
- `created_at` and `updated_at`.

The app runtime sees only its own user row. `auth_runtime` serves the adapter
surface. Passkeys add `passkey_credentials` (credential ID, public key, counter,
transports, device type, backup flag) and `passkey_challenges` (registration or
authentication challenge with a five-minute expiry). Both are auth-runtime-only.

## Instance settings

`instance_settings` is a key/value JSONB table. Values used by the application
include:

- `brand`, `material`, `share_defaults`, `workbench_visibility`
- `allowed_email_domain` and `allowed_emails`
- `import_allow` and `import_deny`
- `content_origin`
- `setup_complete` and setup metadata
- `agent_keys_enabled` (absent means closed)

Public settings have a narrow anonymous read policy (`brand`, `material`,
`content_origin`, `share_defaults`, `setup_complete`, Workbench visibility).
The owner may read and write everything. The auth-runtime setup path may write
only the setup keys it needs. The agent gate is separate from setup and is never
seeded open.

## Lifecycle, retention and cascades

- Deleting an item cascades to its changesets, shares, tokens, notes, reader
  state, collection pins and annotations. Normal product deletion is a
  tombstone/archive, not a cascading hard delete.
- Deleting a user cascades auth sessions and user-owned reader state; foreign
  keys from audit/ownership columns generally use `SET NULL` so history is not
  silently reassigned.
- Deleting an agent key cascades its grants, approvals, forms, answers and run
  events. Its shares and content tokens are revoked before the key row is
  removed.
- Cleanup expires sessions and verification tokens, revokes expired shares,
  revokes tokens for revoked shares, deletes content-token rows more than 24
  hours past expiry, removes expired idempotency and rate-limit rows, and prunes
  audit rows older than 90 days.

## Migration rules

Migrations are written to be additive and idempotent where PostgreSQL allows.
Apply them with the `migrator` role and an unpooled connection; the app runtime
must never receive `MIGRATE_DATABASE_URL`. The runner records a SHA-256 checksum
for each applied file and refuses a changed file, so do not edit a migration
after it has been applied. To change behavior, add a new migration and, when
required, a corresponding down migration. A migration that changes function
ownership must run as a role that is a member of `ingest_runtime`.

Every table that holds tenant data is protected by RLS and forced RLS. A new
table with RLS enabled but no policy exposes no rows, but it is also unusable;
add the policy, the narrow grant and the test for the resulting role behavior in
the same migration.
