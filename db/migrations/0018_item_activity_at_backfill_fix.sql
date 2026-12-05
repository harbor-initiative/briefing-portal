-- ---------------------------------------------------------------------------
-- 0018 — repair the 0017 backfill: keep created_at in the greatest.
--
--  0017 was applied before its backfill was corrected. The first build let a
--  source file written before the row existed win the greatest, backfilling
--  the item to an instant before it was created. A migration file cannot be
--  edited after application — the runner records a checksum per file and
--  refuses a changed one — so the correction lives here as a new file.
--
--  The statement is raise-only: it lifts a key older than the corrected
--  expression and never lowers one. Re-running it on a database that already
--  holds the corrected values changes nothing, and a row whose source write
--  time is in the future stays capped by the outer least(…, now()).
--
--  Two rules the two paths follow, stated together because they differ at the
--  boundary (see also docs/data-model.md):
--   * the backfill never dates a row before its creation. `created_at` is
--     always a `greatest` term, so a source file written before the row
--     existed cannot pull the key below the creation.
--   * the insert trigger takes the source write time (capped at the clock),
--     which can precede the row's creation. A row inserted with an old
--     `source_mtime` therefore stores that older instant through the trigger
--     and the creation floor through the backfill. Changing the trigger is an
--     operator decision with ordering consequences; this file documents the
--     asymmetry instead of resolving it.
--
--  The F4 rationale from the corrected 0017 backfill, carried here:
--   * All four times are `greatest` terms, and `created_at` is one of them
--     always. A source file can be written before the row that records it
--     exists, so a `case` that swapped `created_at` for the source term would
--     backfill an item to an instant before it was created. `created_at` is
--     NOT NULL, so the `greatest` is never NULL.
--   * The source term keeps a bare `case` with no `else`, because PostgreSQL
--     `least` and `greatest` ignore NULL arguments: `least(source_mtime, now())`
--     on a NULL `source_mtime` returns `now()`, which would then win the
--     `greatest` and stamp every source-less item with the migration clock.
--     The no-`else` `case` yields NULL there, so `greatest` skips the term.
-- ---------------------------------------------------------------------------

--  public.items and public.changesets are both FORCE ROW LEVEL SECURITY (0001).
--  The migration runs as `migrator`, which owns both tables, so FORCE ROW LEVEL
--  SECURITY applies the policies to it; no policy grants `migrator` a row.
--  Lift it on both for the backfill and restore it afterwards, exactly as 0017
--  does. Without the changesets lift the correlated read finds no row and the
--  repair silently changes nothing while the migration reports success.
alter table public.items no force row level security;
alter table public.changesets no force row level security;

--  Drop the guard trigger before the backfill. Its else-branch copies
--  `old.activity_at` over the new value, which would undo the recompute below.
--  It is recreated at the end of this file.
drop trigger if exists items_activity_touch_trigger on public.items;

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

alter table public.items force row level security;
alter table public.changesets force row level security;

--  The trigger was dropped before the backfill; recreate it here.
create trigger items_activity_touch_trigger
  before insert or update on public.items
  for each row execute function public.items_activity_touch();

revoke all on function public.items_activity_touch() from public;