drop index if exists public.items_published_category_idx;
drop policy if exists items_select on public.items;
create policy items_select on public.items
  for select to anon, authenticated
  using (
    public.app_can_read_item(id)
    or (public.app_agent_is_valid()
        and created_by_agent = public.app_agent_key_id())
    or (public.app_is_member() and created_by = public.app_uid())
  );
