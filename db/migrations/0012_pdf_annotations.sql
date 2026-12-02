-- 0012: page-level PDF annotations.
--
-- PDF is still legacy content for reading progress and block anchors, but a
-- member may attach notes to a synthetic `pdf-page-N` block. The page block is
-- allowed because the changeset for a PDF has an empty block inventory.

create or replace function public.app_can_annotate_item(p_item_id uuid)
returns boolean
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select exists (
    select 1 from public.items i
    where i.id = p_item_id
      and (i.content_kind = 'semantic' or i.mime = 'application/pdf')
      and i.tombstoned_at is null
      and public.app_is_member()
      and public.app_can_read_item(i.id)
  )
$$;

comment on function public.app_can_annotate_item(uuid) is
  '0009/0012: active member, readable item, semantic or PDF non-tombstoned content.';

create or replace function public.annotations_changeset_check() returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if not exists (
    select 1 from public.items i
    where i.id = new.item_id
      and (i.content_kind = 'semantic' or i.mime = 'application/pdf')
      and i.tombstoned_at is null
  ) then
    raise exception 'annotations require a non-tombstoned semantic or PDF item'
      using errcode = '23514';
  end if;

  if not exists (
    select 1 from public.changesets c
    where c.id = new.changeset_id
      and c.item_id = new.item_id
      and (
        jsonb_array_length(c.blocks) = 0
        or c.blocks ? new.block_id
      )
  ) then
    raise exception 'changeset % has no block % for item %',
      new.changeset_id, new.block_id, new.item_id
      using errcode = '23514';
  end if;

  return new;
end
$$;
