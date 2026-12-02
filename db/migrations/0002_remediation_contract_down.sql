-- ============================================================================
--  brief-portal — rollback for 0002_remediation_contract.sql
--
--  Apply explicitly after 0001 + 0002 to return to the 0001 contract. This is
--  NOT a forward migration: harnesses and migrate scripts must skip filenames
--  ending in `_down.sql`.
--
--  Irreversible data effects (documented, not undone):
--    * Shares and content tokens revoked by the key-revocation cascade stay
--      revoked; the down migration does not resurrect bearer capability.
--    * idempotency_keys rows keep the 24-hour default/backfilled expires_at
--      while the columns exist; dropping them discards reservation/cleanup
--      state (status, leases, retention).
--    * rate_limits counters and agent_key_grants rows are discarded.
--    * share_links.opened_at and changesets.is_fork histories are discarded.
--    * setup_completed_at / setup_completed_by / setup_metadata settings rows
--      are left in place (generic instance_settings data) so setup stays
--      complete; the down migration only restores the 0001 privilege surface.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. Drop 0002 triggers (functions are dropped below)
-- ---------------------------------------------------------------------------
drop trigger if exists agent_keys_gate_insert_trigger on public.agent_keys;
drop trigger if exists agent_keys_revoke_assets_trigger on public.agent_keys;
drop trigger if exists agent_keys_delete_assets_trigger on public.agent_keys;
drop trigger if exists share_links_agent_guard_trigger on public.share_links;
drop trigger if exists changesets_files_immutable_trigger on public.changesets;
drop trigger if exists changesets_agent_fork_pin_trigger on public.changesets;
drop trigger if exists items_agent_pin_trigger on public.items;

-- ---------------------------------------------------------------------------
-- 2. Restore 0001 function bodies
-- ---------------------------------------------------------------------------
create or replace function public.app_agent_is_valid() returns boolean
language sql stable security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1 from public.agent_keys k
    where k.id = public.app_agent_key_id()
      and k.revoked_at is null
      and (k.expires_at is null or k.expires_at > now())
  )
$$;

create or replace function public.app_agent_has_scope(p_scope text) returns boolean
language sql stable security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1 from public.agent_keys k
    where k.id = public.app_agent_key_id()
      and k.revoked_at is null
      and (k.expires_at is null or k.expires_at > now())
      and p_scope = any (k.scopes)
  )
$$;

create or replace function public.app_can_read_item(p_item_id uuid) returns boolean
language sql stable security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1 from public.items i
    where i.id = p_item_id
      and (
        public.app_is_owner()
        or (i.status = 'published'
            and i.tombstoned_at is null
            and (public.app_is_member() or public.app_agent_is_valid()))
        or (public.app_is_member() and i.created_by = public.app_uid())
        or (public.app_agent_is_valid()
            and i.created_by_agent = public.app_agent_key_id())
      )
  )
$$;

create or replace function public.app_authenticate_agent(p_key_hash text)
returns table (id uuid, scopes text[])
language plpgsql volatile security definer
set search_path = public, pg_temp
as $$
begin
  return query
    update public.agent_keys k
       set last_used_at = now()
     where k.key_hash = p_key_hash
       and k.revoked_at is null
       and (k.expires_at is null or k.expires_at > now())
    returning k.id, k.scopes;
end
$$;

create or replace function public.app_touch_agent_key(p_id uuid) returns boolean
language plpgsql volatile security definer
set search_path = public, pg_temp
as $$
begin
  if p_id is null or (p_id is distinct from public.app_agent_key_id()
                      and not public.app_is_owner()) then
    return false;
  end if;

  update public.agent_keys
     set last_used_at = now()
   where id = p_id
     and revoked_at is null
     and (expires_at is null or expires_at > now());
  return found;
end
$$;

create or replace function public.app_share_target(p_token_hash text)
returns table (
  share_id uuid,
  item_id uuid,
  slug text,
  title text,
  summary text,
  type text,
  category text,
  tags jsonb,
  theme text,
  interactive boolean,
  entry_path text,
  mime text,
  status text
)
language sql stable security definer
set search_path = public, pg_temp
as $$
  select s.id, i.id, i.slug, i.title, i.summary, i.type, i.category, i.tags,
         i.theme, i.interactive, i.entry_path, i.mime, i.status
    from public.share_links s
    join public.items i on i.id = s.item_id
   where s.token_hash = p_token_hash
     and s.revoked_at is null
     and (s.expires_at is null or s.expires_at > now())
     and (not s.single_use or s.used_at is null)
     and i.tombstoned_at is null
$$;

create or replace function public.app_share_files(p_token_hash text) returns jsonb
language sql stable security definer
set search_path = public, pg_temp
as $$
  select c.files
    from public.share_links s
    join public.items i on i.id = s.item_id
    join public.changesets c
      on c.id = i.current_changeset_id and c.item_id = i.id
   where s.token_hash = p_token_hash
     and s.revoked_at is null
     and (s.expires_at is null or s.expires_at > now())
     and (not s.single_use or s.used_at is null)
     and i.tombstoned_at is null
$$;

create or replace function public.app_mint_content_token(
  p_item_id uuid,
  p_mode text,
  p_share_id uuid default null
) returns text
language plpgsql volatile security definer
set search_path = public, pg_temp
as $$
declare
  v_item public.items%rowtype;
  v_share public.share_links%rowtype;
  v_token text;
  v_changeset_id uuid;
begin
  if p_mode is null or p_mode not in ('static', 'interactive') then
    return null;
  end if;

  select i.* into v_item from public.items i where i.id = p_item_id;
  if not found or v_item.tombstoned_at is not null then
    return null;
  end if;
  if v_item.current_changeset_id is null then
    return null;
  end if;
  v_changeset_id := v_item.current_changeset_id;

  if v_item.interactive <> (p_mode = 'interactive') then
    return null;
  end if;

  if v_item.status <> 'published'
     and not (public.app_is_owner() or public.app_can_write_item(p_item_id)) then
    return null;
  end if;

  if p_share_id is not null then
    select s.* into v_share
      from public.share_links s
     where s.id = p_share_id
     for update;

    if not found then
      return null;
    end if;
    if v_share.item_id is distinct from p_item_id then
      return null;
    end if;
    if v_share.revoked_at is not null then
      return null;
    end if;
    if v_share.expires_at is not null and v_share.expires_at <= now() then
      return null;
    end if;
    if v_share.single_use then
      if v_share.used_at is not null then
        return null;
      end if;
      update public.share_links
         set used_at = now()
       where id = v_share.id and used_at is null;
      if not found then
        return null;
      end if;
    end if;
  elsif not (public.app_is_owner()
             or public.app_can_read_item(p_item_id)
             or public.app_can_write_item(p_item_id)) then
    return null;
  end if;

  v_token := rtrim(
    replace(
      replace(encode(gen_random_bytes(32), 'base64'), '+', '-'),
      '/', '_'
    ),
    '='
  );

  if p_share_id is not null then
    update public.share_links
       set access_count = access_count + 1,
           last_access_at = now()
     where id = p_share_id;
    insert into public.access_log (item_id, share_id, action, via)
    values (p_item_id, p_share_id, 'read', 'share');
  end if;

  insert into public.content_tokens (
    token_hash, item_id, changeset_id, share_id, mode, expires_at,
    created_by, created_by_agent
  ) values (
    encode(digest(v_token, 'sha256'), 'hex'),
    p_item_id, v_changeset_id, p_share_id, p_mode,
    now() + interval '10 minutes', public.app_uid(), public.app_agent_key_id()
  );

  return v_token;
end
$$;

create or replace function public.app_resolve_content_token(
  p_token_hash text,
  p_item_path text
) returns table (
  storage_key text,
  content_type text,
  size bigint,
  mode text,
  item_id uuid,
  changeset_id uuid
)
language sql stable security definer
set search_path = public, pg_temp
as $$
  select f->>'blob_key' as storage_key,
         nullif(f->>'contentType', '') as content_type,
         case when f->>'bytes' ~ '^[0-9]+$'
              then (f->>'bytes')::bigint
              else null end as size,
         ct.mode as mode,
         i.id as item_id,
         c.id as changeset_id
    from public.content_tokens ct
    join public.items i on i.id = ct.item_id
    join public.changesets c
      on c.id = ct.changeset_id and c.item_id = i.id
    left join public.share_links s on s.id = ct.share_id
    cross join lateral jsonb_array_elements(c.files) f
   where ct.token_hash = p_token_hash
     and ct.revoked_at is null
     and ct.expires_at > now()
     and (i.status = 'published'
          or (i.status = 'draft'
              and (ct.created_by is not null or ct.created_by_agent is not null)))
     and i.tombstoned_at is null
     and i.current_changeset_id = ct.changeset_id
     and ct.mode = case when i.interactive then 'interactive' else 'static' end
     and (
       ct.share_id is null
       or (s.id is not null
           and s.revoked_at is null
           and (s.expires_at is null or s.expires_at > now()))
     )
     and p_item_path is not null
     and p_item_path <> ''
     and p_item_path !~ '^/'
     and p_item_path !~ '(^|/)\.\.(/|$)'
     and p_item_path !~ '//'
     and f->>'path' = p_item_path
     and nullif(f->>'blob_key', '') is not null
   limit 1
$$;

create or replace function public.app_cleanup_expired()
returns table (sessions integer, tokens integer, shares integer)
language plpgsql volatile security definer
set search_path = public, pg_temp
as $$
declare
  v_sessions integer;
  v_tokens integer;
  v_shares integer;
begin
  delete from public.sessions where expires < now();
  get diagnostics v_sessions = row_count;

  delete from public."verificationToken" where expires < now();
  get diagnostics v_tokens = row_count;

  update public.share_links
     set revoked_at = now()
   where revoked_at is null
     and ((expires_at is not null and expires_at < now())
          or (single_use and used_at is not null));
  get diagnostics v_shares = row_count;

  update public.content_tokens ct
     set revoked_at = now()
    from public.share_links s
   where ct.share_id = s.id
     and ct.revoked_at is null
     and s.revoked_at is not null;

  return query select v_sessions, v_tokens, v_shares;
end
$$;

-- ---------------------------------------------------------------------------
-- 3. Restore 0001 policies
-- ---------------------------------------------------------------------------
drop policy if exists share_links_agent_insert on public.share_links;
create policy share_links_agent_insert on public.share_links
  for insert to authenticated
  with check (
    public.app_agent_has_scope('share')
    and created_by_agent = public.app_agent_key_id()
    and public.app_can_read_item(item_id)
  );

drop policy if exists share_links_agent_update on public.share_links;
create policy share_links_agent_update on public.share_links
  for update to authenticated
  using (
    public.app_agent_has_scope('share')
    and created_by_agent = public.app_agent_key_id()
  )
  with check (
    public.app_agent_has_scope('share')
    and created_by_agent = public.app_agent_key_id()
    and public.app_can_read_item(item_id)
  );

drop policy if exists items_agent_update on public.items;
create policy items_agent_update on public.items
  for update to authenticated
  using (
    public.app_agent_can_write()
    and created_by_agent = public.app_agent_key_id()
  )
  with check (
    public.app_agent_can_write()
    and created_by_agent = public.app_agent_key_id()
    and (not interactive or public.app_agent_has_scope('interactive'))
    and (status <> 'published' or public.app_agent_has_scope('publish'))
  );

drop policy if exists changesets_agent_insert on public.changesets;
create policy changesets_agent_insert on public.changesets
  for insert to authenticated
  with check (
    public.app_agent_can_write()
    and agent_key_id = public.app_agent_key_id()
    and public.app_can_write_item(item_id)
  );

drop policy if exists changesets_agent_update on public.changesets;
create policy changesets_agent_update on public.changesets
  for update to authenticated
  using (
    public.app_agent_can_write()
    and agent_key_id = public.app_agent_key_id()
    and public.app_can_write_item(item_id)
  )
  with check (
    public.app_agent_can_write()
    and agent_key_id = public.app_agent_key_id()
    and public.app_can_write_item(item_id)
  );

drop policy if exists content_tokens_agent_insert on public.content_tokens;
create policy content_tokens_agent_insert on public.content_tokens
  for insert to authenticated
  with check (
    public.app_agent_is_valid()
    and public.app_can_read_item(item_id)
  );

drop policy if exists idempotency_keys_agent_select on public.idempotency_keys;
drop policy if exists idempotency_keys_owner_select on public.idempotency_keys;
drop policy if exists idempotency_keys_agent_all on public.idempotency_keys;
create policy idempotency_keys_agent_all on public.idempotency_keys
  for all to authenticated
  using (
    public.app_agent_is_valid()
    and agent_key_id = public.app_agent_key_id()
  )
  with check (
    public.app_agent_is_valid()
    and agent_key_id = public.app_agent_key_id()
  );

drop policy if exists agent_requests_member_insert on public.agent_requests;
create policy agent_requests_member_insert on public.agent_requests
  for insert to authenticated
  with check (
    public.app_is_member()
    and created_by = public.app_uid()
  );

drop policy if exists inbox_events_member_insert on public.inbox_events;
create policy inbox_events_member_insert on public.inbox_events
  for insert to authenticated
  with check (
    public.app_is_member()
    and kind = 'request'
  );

drop policy if exists notes_own_all on public.notes;
create policy notes_own_all on public.notes
  for all to authenticated
  using (public.app_is_member() and user_id = public.app_uid())
  with check (public.app_is_member() and user_id = public.app_uid());

drop policy if exists read_state_own_all on public.read_state;
create policy read_state_own_all on public.read_state
  for all to authenticated
  using (public.app_is_member() and user_id = public.app_uid())
  with check (public.app_is_member() and user_id = public.app_uid());

drop policy if exists users_auth_runtime_select on public.users;
drop policy if exists users_auth_runtime_insert on public.users;
drop policy if exists users_auth_runtime_update on public.users;
drop policy if exists users_auth_runtime_delete on public.users;
drop policy if exists users_auth_runtime_all on public.users;
create policy users_auth_runtime_all on public.users
  for all to auth_runtime
  using (true) with check (true);

drop policy if exists settings_auth_runtime_select on public.instance_settings;
drop policy if exists settings_auth_runtime_write on public.instance_settings;
drop policy if exists settings_auth_runtime_all on public.instance_settings;
create policy settings_auth_runtime_all on public.instance_settings
  for all to auth_runtime
  using (true) with check (true);

-- ---------------------------------------------------------------------------
-- 4. Drop 0002 functions
-- ---------------------------------------------------------------------------
drop function if exists public.app_open_share(text, text);
drop function if exists public.app_refresh_content_token(text, text);
drop function if exists public.app_mint_token_for_share(uuid, text);
drop function if exists public.app_list_shares(uuid, uuid);
drop function if exists public.app_idempotency_reserve(text, text, interval, interval);
drop function if exists public.app_idempotency_complete(text, text, integer, jsonb);
drop function if exists public.app_idempotency_fail(text, text);
drop function if exists public.app_rate_limit_consume(text, text, integer, interval);
drop function if exists public.app_complete_setup(uuid, jsonb);
drop function if exists public.app_set_agent_gate(boolean, text);
drop function if exists public.app_set_user_status(uuid, text);
drop function if exists public.app_agent_keys_enabled();
drop function if exists public.app_setup_completed();
drop function if exists public.app_agent_key_live(uuid);
drop function if exists public.app_share_creator_live(uuid);
drop function if exists public.app_user_owns_agent_key(uuid);
drop function if exists public.app_agent_can_write_assets();
drop function if exists public.app_agent_can_publish();
drop function if exists public.app_can_write_item_assets(uuid);
drop function if exists public.app_agent_can_share_item(uuid);
drop function if exists public.changesets_files_immutable();
drop function if exists public.changesets_agent_fork_pin();
drop function if exists public.items_agent_pin();
drop function if exists public.share_links_agent_guard();
drop function if exists public.agent_keys_revoke_assets();
drop function if exists public.agent_keys_delete_assets();
drop function if exists public.agent_keys_gate_insert();

-- ---------------------------------------------------------------------------
-- 5. Drop 0002 tables, view, indexes and columns
-- ---------------------------------------------------------------------------
drop table if exists public.agent_key_grants;
drop table if exists public.rate_limits;
drop view if exists public.legacy_ingest_guard;

drop index if exists public.changesets_one_committed_child_idx;
alter table public.changesets drop column if exists is_fork;

drop index if exists public.idempotency_keys_expires_idx;
alter table public.idempotency_keys
  drop column if exists status,
  drop column if exists reservation_expires_at,
  drop column if exists completed_at,
  drop column if exists expires_at;
comment on table public.idempotency_keys is null;

alter table public.share_links drop column if exists opened_at;
comment on table public.instance_settings is null;

-- ---------------------------------------------------------------------------
-- 6. Restore 0001 grants
-- ---------------------------------------------------------------------------
grant execute on function public.app_log_access(uuid, text, text, jsonb) to anon;
grant execute on function public.app_cleanup_expired() to anon;
grant insert on public.content_tokens to authenticated;
grant insert, update, delete on public.idempotency_keys to authenticated;
grant insert, update on public.users to auth_runtime;
revoke update (is_owner, status, updated_at) on public.users from ingest_runtime;

-- ---------------------------------------------------------------------------
-- 7. Restore 0001 search_path convention and definer ownership
-- ---------------------------------------------------------------------------
do $$
declare
  v_sig text;
begin
  for v_sig in
    select p.oid::regprocedure::text
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.prosecdef
  loop
    execute format('alter function %s set search_path = public, pg_temp', v_sig);
    execute format('alter function %s owner to ingest_runtime', v_sig);
  end loop;
end
$$;
