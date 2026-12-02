-- 0008: make the indexed items policy agree with the library read scope.
--
-- 0005 replaced the per-row app_can_read_item() check with direct predicates
-- for search latency. 0007 updated the function but not this policy, so a
-- library-scoped key could authorize a content token yet still get zero rows
-- from the library listing. Keep the indexed shape and add only the explicit
-- published-library branch.

drop policy if exists items_select on public.items;
create policy items_select on public.items
  for select to anon, authenticated
  using (
    public.app_is_owner()
    or (
      public.app_is_member()
      and (
        (status = 'published' and tombstoned_at is null)
        or created_by = public.app_uid()
      )
    )
    or (
      public.app_agent_is_valid()
      and (
        created_by_agent = public.app_agent_key_id()
        or exists (
          select 1
            from public.agent_key_grants g
           where g.agent_key_id = public.app_agent_key_id()
             and g.item_id = items.id
        )
        or (
          public.app_agent_has_scope('library')
          and status = 'published'
          and tombstoned_at is null
        )
      )
    )
  );
comment on policy items_select on public.items is
  'Own items plus grants; the opt-in library scope adds published, non-tombstoned rows. Write policies stay own-only.';
