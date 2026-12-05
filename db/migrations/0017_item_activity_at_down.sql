-- ---------------------------------------------------------------------------
-- 0017 down — remove items.activity_at and its guard trigger.
--
--  Map any "Date added" preference back to the default before the old CHECK is
--  restored, so the constraint can be added without a cleanup pass.
-- ---------------------------------------------------------------------------

--  user_preferences is FORCE ROW LEVEL SECURITY (0009). The migration runs as
--  the schema owner; lift the force so the mapping sees every row, then
--  restore it before the old CHECK returns.
alter table public.user_preferences no force row level security;

update public.user_preferences
   set index_sort = 'newest'
 where index_sort = 'added';

alter table public.user_preferences force row level security;

alter table public.user_preferences
  drop constraint if exists user_preferences_index_sort_check;
alter table public.user_preferences
  add constraint user_preferences_index_sort_check
  check (index_sort in ('newest', 'oldest', 'title', 'recently-read'));

drop index if exists public.items_added_idx;
drop index if exists public.items_activity_idx;

drop trigger if exists items_activity_touch_trigger on public.items;
drop function if exists public.items_activity_touch();

alter table public.items drop column if exists activity_at;
