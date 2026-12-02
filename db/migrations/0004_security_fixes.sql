-- ---------------------------------------------------------------------------
-- 0004 — second-round security corrections (adversarial schema review)
--
--  Apply as the migration role after 0003_security_fixes.sql.
--
--  F3  Cleanup no longer revokes a single-use share merely because it was
--      opened. Expired shares are revoked; content tokens are deleted after
--      their 24-hour post-expiry proof window; access_log is pruned at 90 days.
--  security  app_refresh_share_token() refreshes a live share only with the exact
--      content-token proof of a prior open. Single-use links stay refreshable
--      until the share itself expires. The older proof-less
--      app_refresh_content_token() loses its request-role execute grant.
--  F5  Closing the agent gate revokes every agent-created share link and its
--      content tokens in the same transaction as the gate update.
--  P3  Agent token reads are restricted to the key that created the token.
--  Contract: an agent key may not mint an interactive content token without
--      the `interactive` scope.
--  Policy: a publish-only key may update lifecycle fields of an interactive
--      own item; items_publish_only_guard still pins content columns.
--  Setup: auth_runtime may update users.updated_at, matching the setup action.
--  Share state: inert helper for the reader to distinguish a spent single-use
--      link with browser proof from one without.
--
--  Nothing here weakens an existing control: app_authorise_share() keeps its
--  anon execute grant because legacy callers still use it, and
--  app_mint_content_token() is retained for its web callers.
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- F3: cleanup semantics
--
--  A spend is not an expiry. Only expired shares are revoked. Tokens remain
--  valid for their fixed TTL and their rows remain for 24 hours after expiry
--  as the browser-possession proof used by app_refresh_share_token(); they are
--  then deleted. Audit rows older than 90 days are pruned.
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

  -- Revoke only shares that have actually expired. A spent single-use share
  -- with expires_at still in the future stays live for its refresh window.
  update public.share_links
     set revoked_at = now()
   where revoked_at is null
     and expires_at is not null
     and expires_at <= now();
  get diagnostics v_shares = row_count;

  -- Revoke content tokens belonging to any revoked share (including the
  -- expired shares just updated above).
  update public.content_tokens ct
     set revoked_at = now()
    from public.share_links s
   where ct.share_id = s.id
     and ct.revoked_at is null
     and s.revoked_at is not null;

  -- After 24 hours an expired token row is no longer a valid browser proof.
  delete from public.content_tokens
   where expires_at < now() - interval '24 hours';

  -- Bound audit retention.
  delete from public.access_log
   where created_at < now() - interval '90 days';

  delete from public.idempotency_keys where expires_at < now();
  delete from public.rate_limits where expires_at < now();

  return query select v_sessions, v_tokens, v_shares;
end
$$;
comment on function public.app_cleanup_expired() is
  'F3: expires-only share revocation, 24-hour content-token proof window, 90-day audit retention, plus session/verification/idempotency/rate-limit cleanup.';

-- ---------------------------------------------------------------------------
-- security: proof-of-possession share refresh
--
--  The caller must already hold the plaintext content token from a prior
--  explicit open. It is hashed before reaching SQL, so the function compares
--  hashes only and never returns a hash. A revoked proof row is rejected; an
--  expired proof row is accepted for 24 hours so a long read can refresh.
--  For a single-use link the share must already have been opened (used_at set)
--  but the share itself still has to be live. Minting never spends and never
--  changes share counters.
-- ---------------------------------------------------------------------------
create or replace function public.app_refresh_share_token(
  p_share_hash text,
  p_content_hash text,
  p_mode text default null
) returns text
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_share public.share_links%rowtype;
  v_item public.items%rowtype;
  v_proof public.content_tokens%rowtype;
  v_mode text;
begin
  if p_share_hash is null or p_share_hash = ''
     or p_content_hash is null or p_content_hash = '' then
    return null;
  end if;

  select s.* into v_share
    from public.share_links s
   where s.token_hash = p_share_hash;

  if not found
     or v_share.revoked_at is not null
     or (v_share.expires_at is not null and v_share.expires_at <= now())
     or not public.app_share_creator_live(v_share.created_by_agent) then
    return null;
  end if;

  select i.* into v_item from public.items i where i.id = v_share.item_id;
  if not found
     or v_item.tombstoned_at is not null
     or v_item.status <> 'published'
     or v_item.current_changeset_id is null then
    return null;
  end if;

  -- Exact proof: same share, same item, matching hash, not revoked. An
  -- expired row is still proof for 24 hours after expiry.
  select ct.* into v_proof
    from public.content_tokens ct
   where ct.token_hash = p_content_hash
     and ct.share_id = v_share.id
     and ct.item_id = v_share.item_id
   for update;

  if not found
     or v_proof.revoked_at is not null
     or v_proof.expires_at <= now() - interval '24 hours' then
    return null;
  end if;

  -- The proof row fixes the mode. p_mode may only confirm it, never elevate.
  if v_proof.mode not in ('static', 'interactive')
     or (v_item.interactive and v_proof.mode <> 'interactive')
     or (not v_item.interactive and v_proof.mode <> 'static') then
    return null;
  end if;
  if p_mode is not null and p_mode <> v_proof.mode then
    return null;
  end if;

  v_mode := v_proof.mode;

  if v_share.single_use and v_share.used_at is null then
    return null;
  end if;

  return public.app_mint_token_for_share(v_share.id, v_mode);
end
$$;
comment on function public.app_refresh_share_token(text, text, text) is
  'security: mint a fresh 10-minute token for a live share only with the exact content-token proof of a prior open; never spends and never discloses a hash.';

revoke all on function public.app_refresh_share_token(text, text, text) from public;
grant execute on function public.app_refresh_share_token(text, text, text)
  to anon, authenticated;

-- Run as the BYPASSRLS definer owner so FORCE RLS cannot filter the reads.
alter function public.app_refresh_share_token(text, text, text)
  owner to ingest_runtime;

-- Retire the pre-proof refresh entry point: it accepted only the share hash,
-- so it let a bare URL refresh a spent single-use link without the browser
-- content-token proof. The function stays for compatibility/rollback but is no
-- longer executable by request roles; app_refresh_share_token is the path.
revoke execute on function public.app_refresh_content_token(text, text)
  from anon, authenticated;

-- ---------------------------------------------------------------------------
-- F5: closing the gate revokes existing agent share URLs
--
--  Owner-only and audited as before. The revocation and token updates happen
--  in the same function transaction as the gate setting.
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
  v_shares integer := 0;
  v_tokens integer := 0;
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

  if not v_enabled then
    -- Every share created by an agent key dies with the closed gate, not just
    -- shares of keys revoked later.
    update public.share_links
       set revoked_at = now()
     where revoked_at is null
       and created_by_agent is not null;
    get diagnostics v_shares = row_count;

    update public.content_tokens ct
       set revoked_at = now()
      from public.share_links s
     where ct.share_id = s.id
       and s.created_by_agent is not null
       and ct.revoked_at is null;
    get diagnostics v_tokens = row_count;
  end if;

  insert into public.access_log (actor_id, action, via, detail)
  values (
    public.app_uid(),
    case when v_enabled then 'agent_gate_open' else 'agent_gate_close' end,
    'app',
    jsonb_build_object(
      'gate_commit', p_gate_commit,
      'revoked_shares', v_shares,
      'revoked_tokens', v_tokens
    )
  );

  return v_enabled;
end
$$;
comment on function public.app_set_agent_gate(boolean, text) is
  'F5: owner-only gate open/close; closing revokes agent-created shares and their tokens in the same transaction and records counts.';

-- ---------------------------------------------------------------------------
-- P3: content-token reads are scoped to the creating key
-- ---------------------------------------------------------------------------
drop policy if exists content_tokens_agent_select on public.content_tokens;
create policy content_tokens_agent_select on public.content_tokens
  for select to authenticated
  using (
    public.app_is_owner()
    or (
      public.app_agent_is_valid()
      and created_by_agent = public.app_agent_key_id()
    )
  );
comment on policy content_tokens_agent_select on public.content_tokens is
  'P3: a live agent key reads only tokens it created; no cross-key token-hash reads. Owner access is the separate owner_all policy.';

-- ---------------------------------------------------------------------------
-- Contract: the interactive scope gates interactive token minting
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

  -- Scope contract: a live agent key needs `interactive` to mint interactive
  -- bytes. Owner and anonymous callers are not key-scoped here.
  if p_mode = 'interactive'
     and public.app_agent_key_id() is not null
     and not public.app_agent_has_scope('interactive') then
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
  'Contract: keeps the 0002 signature and adds the interactive-scope check for agent keys.';

-- ---------------------------------------------------------------------------
-- Publish-only keys on interactive items
--
--  The existing items_agent_update policy requires the `interactive` scope for
--  any interactive row, which also blocks a publish-only key from moving the
--  item through publication lifecycle. This additive policy admits that key;
--  items_publish_only_guard still pins every content and ownership column, so
--  only lifecycle fields can change. The content/assets policy is unchanged.
-- ---------------------------------------------------------------------------
drop policy if exists items_agent_publish_update on public.items;
create policy items_agent_publish_update on public.items
  for update to authenticated
  using (
    public.app_agent_is_valid()
    and public.app_agent_can_publish()
    and not public.app_agent_can_write_assets()
    and created_by_agent = public.app_agent_key_id()
  )
  with check (
    public.app_agent_is_valid()
    and public.app_agent_can_publish()
    and not public.app_agent_can_write_assets()
    and created_by_agent = public.app_agent_key_id()
  );
comment on policy items_agent_publish_update on public.items is
  'Publish-only keys (no content/assets) may update own interactive items; items_publish_only_guard pins content columns. Content/assets keys keep items_agent_update.';

-- ---------------------------------------------------------------------------
-- Setup: auth_runtime may write the timestamp it already sets
-- ---------------------------------------------------------------------------
grant update (updated_at) on public.users to auth_runtime;

-- ---------------------------------------------------------------------------
-- Reader share state (inert)
--
--  No spend, no counters, no audit. Lets the reader tell a live spent
--  single-use link (metadata may render after browser proof) from a dead one.
-- ---------------------------------------------------------------------------
create or replace function public.app_share_state(p_token_hash text)
returns table (
  share_id uuid,
  item_id uuid,
  single_use boolean,
  used_at timestamptz,
  opened_at timestamptz,
  live boolean
)
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select s.id,
         s.item_id,
         s.single_use,
         s.used_at,
         s.opened_at,
         (s.revoked_at is null
          and (s.expires_at is null or s.expires_at > now())
          and public.app_share_creator_live(s.created_by_agent)
          and i.status = 'published'
          and i.tombstoned_at is null)
    from public.share_links s
    join public.items i on i.id = s.item_id
   where s.token_hash = p_token_hash
$$;
comment on function public.app_share_state(text) is
  'Reader helper: live flag plus single_use/used_at/opened_at for a known share hash. Inert: no spend, counters or audit.';

revoke all on function public.app_share_state(text) from public;
grant execute on function public.app_share_state(text) to anon, authenticated;

alter function public.app_share_state(text) owner to ingest_runtime;
