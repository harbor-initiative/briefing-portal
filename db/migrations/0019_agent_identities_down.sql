-- ---------------------------------------------------------------------------
-- 0019 down — restore the pre-0019 shape without losing key rows.
--
--  Dropping agent_keys.agent_identity_id drops the column's NOT NULL and its
--  FK with it; the key rows themselves survive. Identities are derived from
--  keys, so dropping the table loses nothing that the next up cannot rebuild:
--  the up migration re-adds the column and re-backfills one identity per key.
--
--  Column drops are DDL and need no row visibility, so no FORCE RLS lift is
--  required here. Triggers and functions go before the columns they touch.
-- ---------------------------------------------------------------------------

drop trigger if exists agent_identities_soft_delete_trigger
  on public.agent_identities;
drop trigger if exists items_agent_identity_attach_trigger
  on public.items;
drop trigger if exists items_agent_identity_guard_trigger
  on public.items;
drop trigger if exists collections_agent_identity_guard_trigger
  on public.collections;

drop policy if exists agent_identities_owner_all on public.agent_identities;
drop policy if exists agent_identities_agent_key_select
  on public.agent_identities;

drop function if exists public.agent_identities_soft_delete_refs();
drop function if exists public.items_agent_identity_attach();
drop function if exists public.items_agent_identity_guard();
drop function if exists public.collections_agent_identity_guard();
drop function if exists public.app_agent_identity_id_for_key();

drop index if exists public.items_agent_identity_idx;

alter table public.items drop column if exists agent_identity_deleted;
alter table public.items drop column if exists agent_identity_id;

alter table public.collections drop column if exists agent_identity_deleted;
alter table public.collections drop column if exists agent_identity_id;
alter table public.collections drop column if exists created_by_agent_key;

-- Last among the columns, so the FK into agent_identities is gone before the
-- table is dropped. Key rows are untouched.
alter table public.agent_keys drop column if exists agent_identity_id;

drop table if exists public.agent_identities;