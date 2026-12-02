-- ---------------------------------------------------------------------------
-- Rollback for 0004_security_fixes.sql.
--
--  Restores the 0002/0003 function bodies, policies and grants. The following
--  data effects are intentionally irreversible and are NOT undone:
--    * app_cleanup_expired() deletions of content_tokens and access_log rows;
--    * F5 revocation of agent-created share links and their content tokens.
--  Reversing those would resurrect bearer capability or recreate deleted audit
--  rows, so the down migration only restores schema and behaviour.
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- 1. Reader share state helper (new in 0004)
-- ---------------------------------------------------------------------------
drop function if exists public.app_share_state(text);

-- 0004 removed the proof-less refresh entry point from request roles.
grant execute on function public.app_refresh_content_token(text, text)
  to anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. Proof-of-possession refresh (new in 0004)
-- ---------------------------------------------------------------------------
drop function if exists public.app_refresh_share_token(text, text, text);

-- ---------------------------------------------------------------------------
-- 3. Policies and grants
-- ---------------------------------------------------------------------------
drop policy if exists items_agent_publish_update on public.items;

drop policy if exists content_tokens_agent_select on public.content_tokens;
create policy content_tokens_agent_select on public.content_tokens
  for select to authenticated
  using (
    public.app_agent_is_valid()
    and public.app_can_read_item(item_id)
  );

-- 0003 granted the adapter's exact column set; 0004 added updated_at only.
revoke update (updated_at) on public.users from auth_runtime;

-- ---------------------------------------------------------------------------
-- 4. Restore 0002 app_mint_content_token (without the interactive-scope check)
-- ---------------------------------------------------------------------------
create or replace function public.app_mint_content_token(
  p_item_id uuid,
  p_mode text,
  p_share_id uuid default null
) returns text
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_item public.items%rowtype;
  v_share public.share_links%rowtype;
  v_token text;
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
  if v_item.interactive <> (p_mode = 'interactive') then
    return null;
  end if;
  if v_item.status <> 'published'
     and not (public.app_is_owner()
              or public.app_can_write_item(p_item_id)
              or public.app_can_read_item(p_item_id)) then
    return null;
  end if;

  if p_share_id is not null then
    select s.* into v_share
      from public.share_links s
     where s.id = p_share_id
     for update;

    if not found
       or v_share.item_id is distinct from p_item_id
       or v_share.revoked_at is not null
       or (v_share.expires_at is not null and v_share.expires_at <= now())
       or not public.app_share_creator_live(v_share.created_by_agent) then
      return null;
    end if;

    if v_share.single_use then
      if v_share.used_at is not null then
        return null;
      end if;
      update public.share_links
         set used_at = now(),
             opened_at = coalesce(opened_at, now())
       where id = v_share.id and used_at is null;
      if not found then
        return null;
      end if;
    end if;

    v_token := public.app_mint_token_for_share(v_share.id, p_mode);
    if v_token is null then
      return null;
    end if;

    update public.share_links
       set access_count = access_count + 1,
           last_access_at = now()
     where id = p_share_id;
    insert into public.access_log (item_id, share_id, action, via)
    values (p_item_id, p_share_id, 'read', 'share');

    return v_token;
  end if;

  if not (public.app_is_owner() or public.app_can_read_item(p_item_id)) then
    return null;
  end if;

  v_token := rtrim(
    replace(
      replace(encode(gen_random_bytes(32), 'base64'), '+', '-'),
      '/', '_'
    ),
    '='
  );

  insert into public.content_tokens (
    token_hash, item_id, changeset_id, share_id, mode, expires_at,
    created_by, created_by_agent
  ) values (
    encode(digest(v_token, 'sha256'), 'hex'),
    p_item_id, v_item.current_changeset_id, null, p_mode,
    now() + interval '10 minutes', public.app_uid(), public.app_agent_key_id()
  );

  return v_token;
end
$$;
comment on function public.app_mint_content_token(uuid, text, uuid) is
  'requirement/requirement: preserves the 0001 signature; refuses revoked/expired share creators and records opened_at.';

-- ---------------------------------------------------------------------------
-- 5. Restore 0002 app_set_agent_gate (no share revocation on close)
-- ---------------------------------------------------------------------------
create or replace function public.app_set_agent_gate(
  p_enabled boolean,
  p_gate_commit text default null
) returns boolean
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_enabled boolean := coalesce(p_enabled, false);
begin
  if not public.app_is_owner() then
    raise exception 'not permitted' using errcode = '42501';
  end if;
  if v_enabled and not public.app_setup_completed() then
    raise exception 'setup must complete before the agent gate can open' using errcode = '42501';
  end if;

  insert into public.instance_settings (key, value, updated_by)
  values ('agent_keys_enabled', to_jsonb(v_enabled), public.app_uid())
  on conflict (key) do update
    set value = excluded.value,
        updated_by = excluded.updated_by,
        updated_at = now();

  insert into public.access_log (actor_id, action, via, detail)
  values (
    public.app_uid(),
    case when v_enabled then 'agent_gate_open' else 'agent_gate_close' end,
    'app',
    jsonb_build_object('gate_commit', p_gate_commit)
  );

  return v_enabled;
end
$$;
comment on function public.app_set_agent_gate(boolean, text) is
  'requirement: owner-only gate open/close. Never seeded; defaults closed; records the gate commit in access_log.';

-- ---------------------------------------------------------------------------
-- 6. Restore 0002 app_cleanup_expired
-- ---------------------------------------------------------------------------
create or replace function public.app_cleanup_expired()
returns table (sessions integer, tokens integer, shares integer)
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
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

  delete from public.idempotency_keys where expires_at < now();
  delete from public.rate_limits where expires_at < now();

  return query select v_sessions, v_tokens, v_shares;
end
$$;
comment on function public.app_cleanup_expired() is
  'requirement/requirement: existing cleanup plus 24-hour idempotency and rate-limit TTL deletion. Cron/authenticated only.';
