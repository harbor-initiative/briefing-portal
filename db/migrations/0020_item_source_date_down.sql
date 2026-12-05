-- ---------------------------------------------------------------------------
-- 0020 down — remove the per-item source-date switch.
--
--  Restore the 0017 guard trigger body first, while the columns still exist
--  the trigger does not reference them, then drop both columns. The stored
--  activity_at values are whatever the 0020 trigger last wrote; this reversal
--  does not rewrite them.
-- ---------------------------------------------------------------------------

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

alter table public.items drop column if exists source_date;
alter table public.items drop column if exists honor_source_date;
