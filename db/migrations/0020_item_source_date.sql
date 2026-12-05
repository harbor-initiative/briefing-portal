-- ---------------------------------------------------------------------------
-- 0020 — the per-item source-date switch: items.honor_source_date and
--        items.source_date (briefing-portal#20, owner decision 2026-12-05).
--
--  0018 documented the two rules that contradict each other: the insert
--  trigger took the source write time (capped at the clock), while the
--  backfill floored every key at creation. This migration replaces that
--  asymmetry with one per-item switch:
--
--   * switch off (the default): an insert starts at its arrival, `created_at`;
--   * switch on: an insert starts at the source file's own write time,
--     `least(source_mtime, clock_timestamp())`, and the honoured write time is
--     recorded once in `source_date` so a later re-ingest of the same file
--     cannot silently retime the item.
--
--  The switch sets the starting date; it does not pin the item. Every UPDATE
--  branch of the guard trigger is unchanged: a changeset change, a publish
--  from NULL, or a changed `source_sha256` moves the key as it did before.
--  Flipping the switch on later records `source_date` and retimes the key to
--  the source date only while the row is dormant (`activity_at <= created_at`);
--  a row with real activity since creation keeps its key. Flipping the switch
--  off clears `source_date` and never moves the key.
--
--  Additive and re-runnable: both columns are `add column if not exists`, the
--  function is replaced, and no existing `activity_at` value changes — the
--  trigger fires on future writes only. `source_date` is written by this
--  trigger alone; an UPDATE that carries a different value for it is
--  overwritten with the stored one.
-- ---------------------------------------------------------------------------

alter table public.items add column if not exists honor_source_date boolean not null default false;
alter table public.items add column if not exists source_date timestamptz;

comment on column public.items.honor_source_date is
  'Per-item switch (0020): when true an insert with a source write time starts at that time instead of its arrival time.';
comment on column public.items.source_date is
  'Source write time recorded when the switch was honoured (0020); null when the switch is off or no source time exists.';

--  The guard trigger. The INSERT branch reads the switch; the UPDATE branches
--  keep the 0017 rules and add the flip handling. `touched` is the per-row
--  transaction clock 0017 declared, so one ingester batch still stamps one
--  clock value per row; `now()` is the statement-fixed clock the spec names
--  for the recorded `source_date`.
create or replace function public.items_activity_touch() returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
declare
  touched timestamptz := clock_timestamp();
begin
  if tg_op = 'INSERT' then
    if new.honor_source_date and new.source_mtime is not null then
      new.activity_at := least(new.source_mtime, touched);
      new.source_date := least(new.source_mtime, now());
    else
      new.activity_at := new.created_at;
      new.source_date := null;
    end if;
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

  if new.honor_source_date and not old.honor_source_date then
    -- Flip on: record the source write time the switch now honours.
    if new.source_mtime is not null then
      new.source_date := least(new.source_mtime, now());
      -- Retime only a dormant row: the key moves to the earliest of the two
      -- dates while there has been no activity since creation. A row with
      -- real activity keeps its key and only records source_date.
      if new.activity_at <= new.created_at then
        new.activity_at := least(new.source_date, new.activity_at);
      end if;
    end if;
  elsif not new.honor_source_date and old.honor_source_date then
    -- Flip off: clear the recorded source date. The key rules above already
    -- ran, so a pure flip leaves the key where it was.
    new.source_date := null;
  else
    -- Switch unchanged: preserve the recorded source date verbatim. A later
    -- update of any kind — metadata, content, or a re-ingest with a newer
    -- source_mtime — cannot retime an item that already carries one.
    new.source_date := old.source_date;
  end if;

  return new;
end
$$;
