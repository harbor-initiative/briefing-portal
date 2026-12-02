-- ---------------------------------------------------------------------------
-- 0003 — post-0002 security corrections
--
--  The Auth.js adapter only updates name, email, "emailVerified" and image.
--  0001 granted table-level UPDATE on users to auth_runtime; 0002 tightened
--  the policy but did not remove that table-level grant, so the adapter could
--  still attempt an owner/status update. Replace the table grant with a
--  column grant matching the adapter's actual UPDATE statement.
-- ---------------------------------------------------------------------------

revoke update on public.users from auth_runtime;
grant update (name, email, "emailVerified", image, updated_at) on public.users to auth_runtime;

-- The ingester must honor owner metadata overrides. BYPASSRLS makes the rows
-- visible, but the worker still needs the object privilege.
grant select on public.item_overrides to ingest_runtime;

-- A publish-only agent may update an item but must not edit content metadata
-- or ownership through the same UPDATE. Pin the mutable surface to the
-- lifecycle fields when the key has publish but neither content nor assets.
create or replace function public.items_publish_only_guard() returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if public.app_agent_key_id() is not null
     and public.app_agent_can_publish()
     and not public.app_agent_can_write_assets()
     and not public.app_agent_has_scope('content')
  then
    if new.slug is distinct from old.slug
       or new.rel_path is distinct from old.rel_path
       or new.title is distinct from old.title
       or new.summary is distinct from old.summary
       or new.type is distinct from old.type
       or new.category is distinct from old.category
       or new.tags is distinct from old.tags
       or new.theme is distinct from old.theme
       or new.interactive is distinct from old.interactive
       or new.current_changeset_id is distinct from old.current_changeset_id
       or new.created_by is distinct from old.created_by
       or new.created_by_agent is distinct from old.created_by_agent
       or new.tombstoned_at is distinct from old.tombstoned_at
       or new.source_sha256 is distinct from old.source_sha256
       or new.source_bytes is distinct from old.source_bytes
       or new.source_mtime is distinct from old.source_mtime
       or new.provenance is distinct from old.provenance
    then
      raise exception 'publish-only keys may change only lifecycle fields'
        using errcode = '42501';
    end if;
  end if;
  return new;
end
$$;

drop trigger if exists items_publish_only_guard_trigger on public.items;
create trigger items_publish_only_guard_trigger
  before update on public.items
  for each row execute function public.items_publish_only_guard();

revoke all on function public.items_publish_only_guard() from public;
