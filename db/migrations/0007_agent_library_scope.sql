-- 0007: explicit library-wide read for agent keys.
--
-- Agent reads remain own-items-plus-grants by default. A key that the owner
-- explicitly grants the `library` scope may also read published, non-tombstoned
-- items. Write, publish, share and interactive authority stay unchanged.

create or replace function public.app_can_read_item(p_item_id uuid) returns boolean
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select exists (
    select 1 from public.items i
    where i.id = p_item_id
      and (
        public.app_is_owner()
        or (i.status = 'published'
            and i.tombstoned_at is null
            and public.app_is_member())
        or (public.app_is_member() and i.created_by = public.app_uid())
        or (public.app_agent_is_valid()
            and (
              i.created_by_agent = public.app_agent_key_id()
              or exists (
                select 1 from public.agent_key_grants g
                where g.agent_key_id = public.app_agent_key_id()
                  and g.item_id = i.id
              )
              or (
                public.app_agent_has_scope('library')
                and i.status = 'published'
                and i.tombstoned_at is null
              )
            ))
      )
  )
$$;

comment on function public.app_can_read_item(uuid) is
  'Agent reads own items plus explicit grants; the opt-in library scope adds published, non-tombstoned items. Writes stay own-only.';
