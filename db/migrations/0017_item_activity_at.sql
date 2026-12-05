-- ---------------------------------------------------------------------------
-- 0017 — items.activity_at: one stored recency key for the Library.
--
--  The Library sorts on the newest of an item's creation, its publish time,
--  the creation time of its current content changeset and the write time of an
--  ingested source file. One BEFORE trigger owns that rule, so the app, the
--  agent API, MCP and the Python ingester all follow it without changing each
--  writer. `clock_timestamp()` is deliberate: `now()` is fixed for a whole
--  transaction and is what makes one ingester batch one large tie group.
--
--  The backfill uses the same rule for existing rows, capped at `now()` so a
--  future `source_mtime` from clock skew cannot put an item in the future.
-- ---------------------------------------------------------------------------

alter table public.items add column if not exists activity_at timestamptz;

--  public.items and public.changesets are both FORCE ROW LEVEL SECURITY (0001).
--  The migration runs as `migrator`, which owns both tables, so FORCE ROW LEVEL
--  SECURITY applies the policies to it; no policy grants `migrator` a row.
--  Lift it on both for the backfill and restore it before the column becomes
--  NOT NULL. Without the changesets lift the correlated subquery finds no row,
--  `greatest()` ignores the NULL, and every revised item keeps a stale key while
--  the migration reports success.
--
--  Under web/scripts/migrate.ts no request can observe the gap: that runner
--  wraps each file in begin/commit, so the table locks are held to commit. A
--  hand-run `psql -f` is the only path that can persist the failure state: it
--  applies statement by statement, so a raise exits before the restore and
--  leaves both tables with the force off, `activity_at` nullable with no
--  default, and `items_activity_touch_trigger` absent, because this file drops
--  the trigger before the backfill and recreates it at the end. AGENTS.md
--  forbids that path. web/scripts/test-db.sh and CI feed the file to psql the
--  same way, but both run with ON_ERROR_STOP=1 and discard the database, so
--  neither can persist it. No request role owns either table, so the exposure
--  is nil, but the guarantee belongs to the runner, not to this file.
alter table public.items no force row level security;
alter table public.changesets no force row level security;

--  Drop the guard trigger before the backfill. On a re-apply it already exists,
--  and its else-branch copies `old.activity_at` over the new value, which would
--  undo the recompute below. It is recreated at the end of this file.
drop trigger if exists items_activity_touch_trigger on public.items;

-- backfill:start
--  Recompute, do not only fill NULLs. An earlier build of this file wrote a key
--  without the current-changeset term, and `where activity_at is null` leaves
--  those rows stale forever. Raising only, never lowering, repairs exactly those
--  rows and leaves alone a key the trigger already moved to a later instant.
--  Re-running the statement is harmless.
--
--  All four times are `greatest` terms, and `created_at` is one of them always.
--  A source file can be written before the row that records it exists, so a
--  `case` that swapped `created_at` for the source term would backfill an item
--  to an instant before it was created. `created_at` is NOT NULL, so the
--  `greatest` is never NULL and the self-check below cannot see a null row.
--
--  The source term keeps a bare `case` with no `else`, because PostgreSQL
--  `least` and `greatest` ignore NULL arguments: `least(source_mtime, now())`
--  on a NULL `source_mtime` returns `now()`, which would then win the
--  `greatest` and stamp every source-less item with the migration clock. The
--  no-`else` `case` yields NULL there, so `greatest` skips the term.
with computed as (
  select i.id,
         least(
           greatest(
             i.created_at,
             case
               when i.source_mtime is not null then least(i.source_mtime, now())
             end,
             i.published_at,
             c.created_at
           ),
           now()
         ) as activity_at
    from public.items i
    left join public.changesets c on c.id = i.current_changeset_id
)
update public.items i
   set activity_at = computed.activity_at
  from computed
 where computed.id = i.id
   and (i.activity_at is null or i.activity_at < computed.activity_at);
-- backfill:end

--  Self-check. A backfill that cannot see a table must fail, not write a
--  plausible value. Every probe reads what the backfill read, while the force is
--  still off.
do $$
declare
  null_rows bigint;
  blind_refs bigint;
  stale_rows bigint;
begin
  select count(*) into null_rows from public.items where activity_at is null;
  if null_rows > 0 then
    raise exception '0017: % item(s) still have a NULL activity_at', null_rows;
  end if;

  --  The FK guarantees that every current_changeset_id has a changeset row. A
  --  reference the migration cannot see means RLS is still hiding the table.
  select count(*) into blind_refs
    from public.items i
   where i.current_changeset_id is not null
     and not exists (
       select 1 from public.changesets c where c.id = i.current_changeset_id
     );
  if blind_refs > 0 then
    raise exception
      '0017: % item(s) reference a changeset the backfill cannot read; FORCE ROW LEVEL SECURITY still hides public.changesets',
      blind_refs;
  end if;

  select count(*) into stale_rows
    from public.items i
    join public.changesets c on c.id = i.current_changeset_id
   where i.activity_at < least(c.created_at, now());
  if stale_rows > 0 then
    raise exception '0017: % item(s) are older than their current changeset', stale_rows;
  end if;
end
$$;

alter table public.items force row level security;
alter table public.changesets force row level security;

alter table public.items alter column activity_at set not null;
alter table public.items alter column activity_at set default clock_timestamp();

-- The trigger fires for every writer. A tracked change moves the key:
--   * a new current changeset (revise, rollback or an owner publish through a
--     changeset) sets it to the transaction clock;
--   * a publish (published_at goes from null to a value) sets it to the clock;
--   * an ingested source whose bytes changed takes the file write time, capped
--     at the clock;
--   * everything else, including a metadata-only edit, a read, an annotation,
--     an unpublish, an archive and an unchanged ingester re-scan, keeps the
--     previous value.
create or replace function public.items_activity_touch() returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
declare
  touched timestamptz := clock_timestamp();
begin
  if tg_op = 'INSERT' then
    new.activity_at := least(coalesce(new.source_mtime, touched), touched);
    return new;
  end if;

  if new.current_changeset_id is distinct from old.current_changeset_id
     or (new.published_at is not null and old.published_at is null)
  then
    new.activity_at := touched;
  elsif new.source_sha256 is distinct from old.source_sha256
  then
    new.activity_at := least(coalesce(new.source_mtime, touched), touched);
  else
    new.activity_at := old.activity_at;
  end if;
  return new;
end
$$;

--  The trigger was dropped before the backfill; recreate it here.
create trigger items_activity_touch_trigger
  before insert or update on public.items
  for each row execute function public.items_activity_touch();

revoke all on function public.items_activity_touch() from public;

-- The Library reads only live, non-archived rows. Both indexes carry that
-- predicate so the two recency page sorts are answered by an index walk, not a
-- sort; the exact total still scans the filtered set once.
create index if not exists items_activity_idx
  on public.items (activity_at desc, id)
  where tombstoned_at is null and status <> 'archived';

-- "Date added" orders by first entry time and uses the source write time to
-- order one ingester batch, whose rows share a `created_at` value.
create index if not exists items_added_idx
  on public.items (created_at desc, source_mtime desc nulls last, id)
  where tombstoned_at is null and status <> 'archived';

-- The preference is pinned by a CHECK constraint (0009). Add the new value.
alter table public.user_preferences
  drop constraint if exists user_preferences_index_sort_check;
alter table public.user_preferences
  add constraint user_preferences_index_sort_check
  check (index_sort in ('newest', 'oldest', 'title', 'recently-read', 'added'));
