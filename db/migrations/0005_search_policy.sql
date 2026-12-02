-- ---------------------------------------------------------------------------
-- 0005 — indexable item read policy
--
-- app_can_read_item(uuid) is a per-row SECURITY DEFINER call with a nested
-- lookup. At 5k items it dominates search latency. The policy below has the
-- same semantics but evaluates the no-argument identity predicates once per
-- statement and keeps the only per-row subquery on the agent grant path.
-- ---------------------------------------------------------------------------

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
      )
    )
  );
comment on policy items_select on public.items is
  'requirement/requirement: direct identity predicates for indexable search; no per-row item lookup.';

-- The category facet and the published library scan benefit from this
-- covering index; the GIN search index remains the primary text filter.
create index if not exists items_published_category_idx
  on public.items (category, published_at desc)
  where status = 'published' and tombstoned_at is null;
