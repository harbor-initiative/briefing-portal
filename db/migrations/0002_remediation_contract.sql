-- ============================================================================
--  brief-portal — remediation contract (additive to 0001_init.sql)
--
--  requirement key revocation cascade and own-item agent shares
--  requirement agent-key gate (default closed) and setup completion
--  requirement rate limits for login, bearer failures and per-key budgets
--  requirement explicit share open, published-only metadata, 10-minute refresh
--  requirement atomic idempotency reservation, replay and 24-hour cleanup
--  requirement committed-child uniqueness and immutable changeset manifests
--  requirement own-items-plus-grants agent reads
--  requirement policy, grant, auth_runtime and search_path tightening
--  requirement legacy ingester schema guard
--
--  Apply as the migration role after 0001_init.sql. The role must be a member
--  of ingest_runtime so SECURITY DEFINER functions can be reassigned to the
--  BYPASSRLS worker. This file is idempotent where PostgreSQL allows it and
--  never edits 0001.
--
--  Nothing here seeds a live gate: agent_keys_enabled is absent, which
--  app_agent_keys_enabled() reads as false, and setup_completed_at is written
--  only by app_complete_setup().
--
--  Interface summary
--    Gate/auth:    app_setup_completed(); app_agent_keys_enabled();
--                  app_agent_key_live(uuid); app_share_creator_live(uuid);
--                  app_user_owns_agent_key(uuid);
--                  app_agent_can_write_assets(); app_agent_can_publish();
--                  app_can_write_item_assets(uuid);
--                  app_agent_can_share_item(uuid);
--                  app_complete_setup(uuid, jsonb);
--                  app_set_agent_gate(boolean, text);
--                  app_set_user_status(uuid, text).
--    Grants:       table agent_key_grants(agent_key_id, item_id, created_by,
--                  created_at); owner RLS writes; read predicate in
--                  app_can_read_item(uuid).
--    Shares:       app_share_target(text); app_share_files(text);
--                  app_open_share(text, text); app_refresh_content_token(text, text);
--                  app_mint_content_token(uuid, text, uuid) [0001 signature];
--                  app_list_shares(uuid, uuid); existing app_revoke_share(uuid).
--    Idempotency:  app_idempotency_reserve(text, text, interval, interval)
--                  -> state in {reserved,in_progress,replay,mismatch,unauthorized};
--                  app_idempotency_complete(text, text, integer, jsonb);
--                  app_idempotency_fail(text, text).
--    Rate limits:  app_rate_limit_consume(text bucket, text raw_key,
--                  integer limit, interval window)
--                  -> (allowed, remaining, retry_after_seconds, reset_at).
--    Cleanup:      app_cleanup_expired() extended with 24h idempotency and
--                  rate-limit TTL deletion.
--    Legacy:       view legacy_ingest_guard -> legacy_allowed=false on the
--                  portal schema; the retired CLI must refuse when it exists.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- Gate and identity helpers
-- ---------------------------------------------------------------------------
-- requirement/requirement: setup is complete only when the trusted setup path recorded
-- setup completion. Missing rows mean "not set up".
create or replace function public.app_setup_completed() returns boolean
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select exists (
           select 1 from public.instance_settings s
            where s.key = 'setup_complete' and s.value = 'true'::jsonb
         )
      or exists (
           select 1 from public.instance_settings s
            where s.key = 'setup_completed_at' and s.value <> 'null'::jsonb
         )
$$;
comment on function public.app_setup_completed() is
  'requirement/requirement: true only after app_complete_setup() recorded setup. Absence is false.';

-- requirement: the agent gate requires both setup completion and the owner-written
-- instance_settings.agent_keys_enabled = true. An absent row is closed.
create or replace function public.app_agent_keys_enabled() returns boolean
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select public.app_setup_completed()
     and coalesce((
           select case when s.value = 'true'::jsonb then true else false end
             from public.instance_settings s
            where s.key = 'agent_keys_enabled'
         ), false)
$$;
comment on function public.app_agent_keys_enabled() is
  'requirement: closed unless setup completed and agent_keys_enabled is JSON true. Missing setting = false.';

-- requirement: a key is live when it is neither revoked nor expired. The gate is
-- deliberately separate so key state can be inspected while the gate is shut.
create or replace function public.app_agent_key_live(p_agent_key_id uuid) returns boolean
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select p_agent_key_id is not null
     and exists (
           select 1 from public.agent_keys k
            where k.id = p_agent_key_id
              and k.revoked_at is null
              and (k.expires_at is null or k.expires_at > now())
         )
$$;
comment on function public.app_agent_key_live(uuid) is
  'requirement: true when the key exists, is not revoked and has not expired.';

create or replace function public.app_share_creator_live(p_agent_key_id uuid) returns boolean
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select p_agent_key_id is null or public.app_agent_key_live(p_agent_key_id)
$$;
comment on function public.app_share_creator_live(uuid) is
  'requirement: owner-created shares have a null creator key and stay live; agent-created shares die with their key.';

-- requirement: member policies may only reference keys the member created. The
-- definer avoids exposing agent_keys' owner-only RLS to the policy subquery.
create or replace function public.app_user_owns_agent_key(p_agent_key_id uuid) returns boolean
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select p_agent_key_id is not null
     and exists (
           select 1 from public.agent_keys k
            where k.id = p_agent_key_id
              and k.created_by = public.app_uid()
         )
$$;
comment on function public.app_user_owns_agent_key(uuid) is
  'requirement: true when the current user created the key; used to stop member inbox/request injection.';

-- ---------------------------------------------------------------------------
-- requirement: explicit agent grants
--
--  An agent key may read items it created or rows explicitly granted here.
--  Grants confer read only; write stays with the creating key.
-- ---------------------------------------------------------------------------
create table if not exists public.agent_key_grants (
  agent_key_id uuid not null references public.agent_keys (id) on delete cascade,
  item_id uuid not null references public.items (id) on delete cascade,
  created_by uuid default public.app_uid() references public.users (id) on delete set null,
  created_at timestamptz not null default now(),
  primary key (agent_key_id, item_id)
);
comment on table public.agent_key_grants is
  'requirement: explicit per-key read grants; an agent reads own items plus these grants only.';
comment on column public.agent_key_grants.agent_key_id is
  'requirement: granted key; cascades on key deletion.';
comment on column public.agent_key_grants.item_id is
  'requirement: readable item; cascades on item deletion.';
comment on column public.agent_key_grants.created_by is
  'requirement: owner/member that granted read; defaults to the request user.';
comment on column public.agent_key_grants.created_at is
  'requirement: grant creation time.';
create index if not exists agent_key_grants_item_idx
  on public.agent_key_grants (item_id);
comment on index public.agent_key_grants_item_idx is
  'requirement: supports item-delete cascade and per-item grant lookup.';

alter table public.agent_key_grants enable row level security;
alter table public.agent_key_grants force row level security;

drop policy if exists agent_key_grants_owner_all on public.agent_key_grants;
create policy agent_key_grants_owner_all on public.agent_key_grants
  for all to authenticated
  using (public.app_is_owner())
  with check (public.app_is_owner());
comment on policy agent_key_grants_owner_all on public.agent_key_grants is
  'requirement: the owner is the only role that may grant or revoke item reads.';

drop policy if exists agent_key_grants_agent_select on public.agent_key_grants;
create policy agent_key_grants_agent_select on public.agent_key_grants
  for select to authenticated
  using (
    public.app_agent_is_valid()
    and agent_key_id = public.app_agent_key_id()
  );
comment on policy agent_key_grants_agent_select on public.agent_key_grants is
  'requirement: a live key sees only its own grant rows; inserts/updates stay owner-only.';

-- ---------------------------------------------------------------------------
-- requirement: fixed-window rate limits
--
--  Direct table access is definer-only. app_rate_limit_consume() hashes the
--  caller-supplied identifier so raw IPs, emails and bearer secrets are never
--  stored. Buckets are caller-defined; recommended values are documented on
--  the function.
-- ---------------------------------------------------------------------------
create table if not exists public.rate_limits (
  bucket text not null check (length(bucket) between 1 and 64),
  key_hash text not null check (length(key_hash) = 64),
  window_start timestamptz not null,
  count integer not null default 0 check (count >= 0),
  expires_at timestamptz not null,
  primary key (bucket, key_hash, window_start)
);
comment on table public.rate_limits is
  'requirement: hashed fixed-window counters for login, bearer-failure and per-key throttles. No raw identifiers.';
comment on column public.rate_limits.key_hash is
  'requirement: SHA-256 of the caller-supplied identifier; raw values are never stored.';
comment on column public.rate_limits.expires_at is
  'requirement: window end; app_cleanup_expired() deletes after this.';
create index if not exists rate_limits_expires_idx on public.rate_limits (expires_at);
comment on index public.rate_limits_expires_idx is
  'requirement: supports app_cleanup_expired() TTL deletion.';

alter table public.rate_limits enable row level security;
alter table public.rate_limits force row level security;

drop policy if exists rate_limits_owner_select on public.rate_limits;
create policy rate_limits_owner_select on public.rate_limits
  for select to authenticated
  using (public.app_is_owner());
comment on policy rate_limits_owner_select on public.rate_limits is
  'requirement: owner may inspect counters; all writes go through the definer consume function.';

-- requirement: the agent gate and setup marker live in instance_settings. Neither is
-- seeded: absence of agent_keys_enabled reads as false, and only
-- app_complete_setup() writes setup_completed_at.
comment on table public.instance_settings is
  'requirement: holds agent_keys_enabled (absent=false) and setup_completed_at; gate is never seeded open.';

-- ---------------------------------------------------------------------------
-- requirement/requirement: idempotency reservation state
-- ---------------------------------------------------------------------------
alter table public.idempotency_keys
  add column if not exists status text not null default 'completed',
  add column if not exists reservation_expires_at timestamptz,
  add column if not exists completed_at timestamptz,
  add column if not exists expires_at timestamptz not null
    default (now() + interval '24 hours');

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'idempotency_keys_status_check'
      and conrelid = 'public.idempotency_keys'::regclass
  ) then
    alter table public.idempotency_keys
      add constraint idempotency_keys_status_check
      check (status in ('reserved', 'completed', 'failed'));
  end if;
end
$$;

create index if not exists idempotency_keys_expires_idx
  on public.idempotency_keys (expires_at);
comment on index public.idempotency_keys_expires_idx is
  'requirement: supports 24-hour cleanup in app_cleanup_expired().';

comment on column public.idempotency_keys.status is
  'requirement: reserved = insert-first lock, completed = replayable, failed = retryable.';
comment on column public.idempotency_keys.reservation_expires_at is
  'requirement: in-progress lease; a later request reclaims the row after this instant.';
comment on column public.idempotency_keys.completed_at is
  'requirement: when the stored response became replayable.';
comment on column public.idempotency_keys.expires_at is
  'requirement: retention deadline (24 hours from reservation/completion). Cleanup deletes after it.';
comment on table public.idempotency_keys is
  'requirement: replay rows. response_body MUST be redacted by the app; never store plaintext share tokens or bearer secrets.';

-- ---------------------------------------------------------------------------
-- requirement: changeset integrity
-- ---------------------------------------------------------------------------
alter table public.changesets
  add column if not exists is_fork boolean not null default false;
comment on column public.changesets.is_fork is
  'requirement: intentional forks set true; otherwise one committed child per parent is allowed.';

create unique index if not exists changesets_one_committed_child_idx
  on public.changesets (parent_id)
  where parent_id is not null
    and git_status = 'committed'
    and not is_fork;
comment on index public.changesets_one_committed_child_idx is
  'requirement: prevents two committed children of one parent unless the child is an explicit fork.';

create or replace function public.changesets_files_immutable() returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.files is distinct from old.files then
    raise exception 'changeset manifests are immutable; create a new changeset'
      using errcode = '42501';
  end if;
  return new;
end
$$;
comment on function public.changesets_files_immutable() is
  'requirement/requirement: blocks manifest rewrites, including on the current changeset.';

drop trigger if exists changesets_files_immutable_trigger on public.changesets;
create trigger changesets_files_immutable_trigger
  before update of files on public.changesets
  for each row execute function public.changesets_files_immutable();
comment on trigger changesets_files_immutable_trigger on public.changesets is
  'requirement: rejects manifest rewrites after insert.';

-- requirement: is_fork is the deliberate escape from committed-child uniqueness, so
-- only the owner (or a definer path) may set or change it. Agents cannot fork
-- their way around the index.
create or replace function public.changesets_agent_fork_pin() returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if public.app_agent_key_id() is null or public.app_is_owner() then
    return new;
  end if;

  if tg_op = 'INSERT' then
    if coalesce(new.is_fork, false) then
      raise exception 'an agent may not create an explicit fork' using errcode = '42501';
    end if;
  elsif new.is_fork is distinct from old.is_fork then
    raise exception 'an agent may not change is_fork' using errcode = '42501';
  end if;

  return new;
end
$$;
comment on function public.changesets_agent_fork_pin() is
  'requirement: only the owner can mark a changeset as an intentional fork.';

drop trigger if exists changesets_agent_fork_pin_trigger on public.changesets;
create trigger changesets_agent_fork_pin_trigger
  before insert or update on public.changesets
  for each row execute function public.changesets_agent_fork_pin();
comment on trigger changesets_agent_fork_pin_trigger on public.changesets is
  'requirement: stops agents marking a fork to bypass committed-child uniqueness.';

-- requirement: agents may not clear tombstones, forge created_by, or move ownership.
create or replace function public.items_agent_pin() returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if public.app_agent_key_id() is null or public.app_is_owner() then
    return new;
  end if;

  if tg_op = 'INSERT' then
    if new.created_by_agent is distinct from public.app_agent_key_id() then
      raise exception 'an agent item must be owned by the acting key' using errcode = '42501';
    end if;
    if new.created_by is not null then
      raise exception 'an agent may not set created_by' using errcode = '42501';
    end if;
    if new.tombstoned_at is not null then
      raise exception 'an agent may not tombstone an item on insert' using errcode = '42501';
    end if;
  else
    if new.created_by is distinct from old.created_by
       or new.created_by_agent is distinct from old.created_by_agent then
      raise exception 'an agent may not change item ownership' using errcode = '42501';
    end if;
    if new.tombstoned_at is distinct from old.tombstoned_at then
      raise exception 'an agent may not change tombstoned_at' using errcode = '42501';
    end if;
  end if;

  return new;
end
$$;
comment on function public.items_agent_pin() is
  'requirement: pins created_by, created_by_agent and tombstoned_at on agent item writes.';

drop trigger if exists items_agent_pin_trigger on public.items;
create trigger items_agent_pin_trigger
  before insert or update on public.items
  for each row execute function public.items_agent_pin();
comment on trigger items_agent_pin_trigger on public.items is
  'requirement: pins created_by, created_by_agent and tombstoned_at for agent writes.';

-- ---------------------------------------------------------------------------
-- requirement / requirement: share metadata and agent immutability
-- ---------------------------------------------------------------------------
alter table public.share_links
  add column if not exists opened_at timestamptz;
comment on column public.share_links.opened_at is
  'requirement: first explicit open; used_at remains the single-use spend marker.';

-- requirement: revoking a key revokes every share and content token it created.
-- The existing share_links_revoke_tokens trigger cascades shares to tokens.
create or replace function public.agent_keys_revoke_assets() returns trigger
language plpgsql security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.revoked_at is not null
     and (old.revoked_at is null or old.revoked_at is distinct from new.revoked_at) then
    update public.share_links
       set revoked_at = new.revoked_at
     where created_by_agent = new.id
       and revoked_at is null;

    update public.content_tokens
       set revoked_at = new.revoked_at
     where created_by_agent = new.id
       and revoked_at is null;
  end if;
  return new;
end
$$;
comment on function public.agent_keys_revoke_assets() is
  'requirement: revocation cascade from agent_keys to its share_links and content_tokens.';

drop trigger if exists agent_keys_revoke_assets_trigger on public.agent_keys;
create trigger agent_keys_revoke_assets_trigger
  after update of revoked_at on public.agent_keys
  for each row execute function public.agent_keys_revoke_assets();
comment on trigger agent_keys_revoke_assets_trigger on public.agent_keys is
  'requirement: cascades key revocation to the key''s share links and content tokens.';

-- Deleting a key would otherwise null created_by_agent and leave its bearer
-- shares live. Revoke first; the FK then nulls the creator on the dead rows.
create or replace function public.agent_keys_delete_assets() returns trigger
language plpgsql security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  update public.share_links
     set revoked_at = now()
   where created_by_agent = old.id
     and revoked_at is null;

  update public.content_tokens
     set revoked_at = now()
   where created_by_agent = old.id
     and revoked_at is null;

  return old;
end
$$;
comment on function public.agent_keys_delete_assets() is
  'requirement: deletion is revocation; prevents FK SET NULL from reviving a deleted key''s shares.';

drop trigger if exists agent_keys_delete_assets_trigger on public.agent_keys;
create trigger agent_keys_delete_assets_trigger
  before delete on public.agent_keys
  for each row execute function public.agent_keys_delete_assets();
comment on trigger agent_keys_delete_assets_trigger on public.agent_keys is
  'requirement: revokes bearer assets before a key row is deleted.';

-- requirement: key rows cannot be created while the gate is closed. The owner may
-- open the gate only after setup via app_set_agent_gate().
create or replace function public.agent_keys_gate_insert() returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if not public.app_agent_keys_enabled() then
    raise exception 'agent keys are disabled until the owner opens the agent gate'
      using errcode = '42501';
  end if;
  return new;
end
$$;
comment on function public.agent_keys_gate_insert() is
  'requirement: refuses key creation while agent_keys_enabled is absent/false.';

drop trigger if exists agent_keys_gate_insert_trigger on public.agent_keys;
create trigger agent_keys_gate_insert_trigger
  before insert on public.agent_keys
  for each row execute function public.agent_keys_gate_insert();
comment on trigger agent_keys_gate_insert_trigger on public.agent_keys is
  'requirement: refuses key creation while the owner gate is closed.';

-- requirement/requirement: agents cannot edit the security-relevant share columns, and
-- cannot un-revoke a share. Owners and the BYPASSRLS definer path may.
create or replace function public.share_links_agent_guard() returns trigger
language plpgsql
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if current_user = 'ingest_runtime' or public.app_is_owner() then
    return new;
  end if;

  if new.token_hash is distinct from old.token_hash
     or new.item_id is distinct from old.item_id
     or new.scope is distinct from old.scope
     or new.expires_at is distinct from old.expires_at
     or new.single_use is distinct from old.single_use
     or new.used_at is distinct from old.used_at
     or new.opened_at is distinct from old.opened_at
     or new.access_count is distinct from old.access_count
     or new.last_access_at is distinct from old.last_access_at
     or new.revoked_at is distinct from old.revoked_at
     or new.created_by is distinct from old.created_by
     or new.created_by_agent is distinct from old.created_by_agent
     or new.created_at is distinct from old.created_at then
    raise exception 'share links are immutable; use owner revocation'
      using errcode = '42501';
  end if;

  return new;
end
$$;
comment on function public.share_links_agent_guard() is
  'requirement/requirement: stops agents updating revoked_at/used_at/expires_at/access_count or un-revoking.';

drop trigger if exists share_links_agent_guard_trigger on public.share_links;
create trigger share_links_agent_guard_trigger
  before update on public.share_links
  for each row execute function public.share_links_agent_guard();
comment on trigger share_links_agent_guard_trigger on public.share_links is
  'requirement/requirement: blocks agent edits to revocation, spend, expiry, counters and un-revocation.';

-- ---------------------------------------------------------------------------
-- requirement/requirement: key validity now depends on the gate
-- ---------------------------------------------------------------------------
create or replace function public.app_agent_is_valid() returns boolean
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select public.app_agent_keys_enabled()
     and exists (
           select 1 from public.agent_keys k
            where k.id = public.app_agent_key_id()
              and k.revoked_at is null
              and (k.expires_at is null or k.expires_at > now())
         )
$$;

create or replace function public.app_agent_has_scope(p_scope text) returns boolean
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select public.app_agent_keys_enabled()
     and exists (
           select 1 from public.agent_keys k
            where k.id = public.app_agent_key_id()
              and k.revoked_at is null
              and (k.expires_at is null or k.expires_at > now())
              and p_scope = any (k.scopes)
         )
$$;

create or replace function public.app_agent_can_write_assets() returns boolean
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select public.app_agent_has_scope('content')
      or public.app_agent_has_scope('assets')
$$;
comment on function public.app_agent_can_write_assets() is
  'requirement: content or assets scope may write changesets/assets without needing both.';

create or replace function public.app_agent_can_publish() returns boolean
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select public.app_agent_has_scope('publish')
$$;
comment on function public.app_agent_can_publish() is
  'requirement: standalone publish predicate; publish-only keys do not need content scope.';

create or replace function public.app_can_write_item_assets(p_item_id uuid) returns boolean
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select exists (
    select 1 from public.items i
    where i.id = p_item_id
      and (
        public.app_is_owner()
        or (public.app_is_member() and i.created_by = public.app_uid())
        or (public.app_agent_can_write_assets()
            and i.created_by_agent = public.app_agent_key_id())
      )
  )
$$;
comment on function public.app_can_write_item_assets(uuid) is
  'requirement: item write predicate for content-or-assets keys; ownership still required.';

create or replace function public.app_agent_can_share_item(p_item_id uuid) returns boolean
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select exists (
    select 1 from public.items i
    where i.id = p_item_id
      and public.app_agent_has_scope('share')
      and public.app_agent_is_valid()
      and i.created_by_agent = public.app_agent_key_id()
  )
$$;
comment on function public.app_agent_can_share_item(uuid) is
  'requirement/requirement: share scope plus own item; grants do not confer sharing.';

create or replace function public.app_authenticate_agent(p_key_hash text)
returns table (id uuid, scopes text[])
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  return query
    update public.agent_keys k
       set last_used_at = now()
     where k.key_hash = p_key_hash
       and public.app_agent_keys_enabled()
       and k.revoked_at is null
       and (k.expires_at is null or k.expires_at > now())
    returning k.id, k.scopes;
end
$$;

create or replace function public.app_touch_agent_key(p_id uuid) returns boolean
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if p_id is null or (p_id is distinct from public.app_agent_key_id()
                      and not public.app_is_owner()) then
    return false;
  end if;

  update public.agent_keys
     set last_used_at = now()
   where id = p_id
     and public.app_agent_keys_enabled()
     and revoked_at is null
     and (expires_at is null or expires_at > now());
  return found;
end
$$;

-- ---------------------------------------------------------------------------
-- requirement: own items plus explicit grants
--
--  Owner: all items.
--  Active member: published, non-tombstoned library plus own items.
--  Live agent key: items it created plus explicit agent_key_grants rows.
--  No library-wide agent read remains.
-- ---------------------------------------------------------------------------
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
            ))
      )
  )
$$;
comment on function public.app_can_read_item(uuid) is
  'requirement: owner all; member published library plus own; agent own items plus grants. No library-wide agent read.';

-- ---------------------------------------------------------------------------
-- requirement: share metadata, explicit open, and refresh
-- ---------------------------------------------------------------------------
-- Published-only, non-tombstoned metadata. Inert: no spend, no counters.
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
set search_path = pg_catalog, public, pg_temp
as $$
  select s.id, i.id, i.slug, i.title, i.summary, i.type, i.category, i.tags,
         i.theme, i.interactive, i.entry_path, i.mime, i.status
    from public.share_links s
    join public.items i on i.id = s.item_id
   where s.token_hash = p_token_hash
     and s.revoked_at is null
     and (s.expires_at is null or s.expires_at > now())
     and (s.created_by_agent is null or public.app_agent_key_live(s.created_by_agent))
     and i.tombstoned_at is null
     and i.status = 'published'
$$;
comment on function public.app_share_target(text) is
  'requirement/requirement: live published-only share metadata; refuses revoked/expired keys; metadata survives spend for same-browser reload; never spends.';

create or replace function public.app_share_files(p_token_hash text) returns jsonb
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select c.files
    from public.share_links s
    join public.items i on i.id = s.item_id
    join public.changesets c
      on c.id = i.current_changeset_id and c.item_id = i.id
   where s.token_hash = p_token_hash
     and s.revoked_at is null
     and (s.expires_at is null or s.expires_at > now())
     and (s.created_by_agent is null or public.app_agent_key_live(s.created_by_agent))
     and i.tombstoned_at is null
     and i.status = 'published'
$$;
comment on function public.app_share_files(text) is
  'requirement/requirement: published-only manifest for a live share; survives spend for reload; content tokens remain spend-gated.';

-- Internal: mint a 10-minute token for an already-validated share without
-- spending it. Deliberately ungranted; public entry points are app_open_share,
-- app_refresh_content_token and app_mint_content_token.
create or replace function public.app_mint_token_for_share(
  p_share_id uuid,
  p_mode text
) returns text
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_share public.share_links%rowtype;
  v_item public.items%rowtype;
  v_token text;
begin
  if p_share_id is null
     or p_mode is null
     or p_mode not in ('static', 'interactive') then
    return null;
  end if;

  select s.* into v_share from public.share_links s where s.id = p_share_id;
  if not found then
    return null;
  end if;
  if v_share.revoked_at is not null then
    return null;
  end if;
  if v_share.expires_at is not null and v_share.expires_at <= now() then
    return null;
  end if;
  if not public.app_share_creator_live(v_share.created_by_agent) then
    return null;
  end if;

  select i.* into v_item from public.items i where i.id = v_share.item_id;
  if not found
     or v_item.tombstoned_at is not null
     or v_item.status <> 'published'
     or v_item.current_changeset_id is null then
    return null;
  end if;
  if v_item.interactive <> (p_mode = 'interactive') then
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
    v_item.id, v_item.current_changeset_id, v_share.id, p_mode,
    now() + interval '10 minutes', public.app_uid(), public.app_agent_key_id()
  );

  return v_token;
end
$$;
comment on function public.app_mint_token_for_share(uuid, text) is
  'requirement: internal 10-minute token mint for a validated share; never spends. Not granted to request roles.';

-- requirement: explicit POST open. Spends a single-use share exactly once and
-- records opened_at. A second open of a spent single-use link returns no row;
-- the same browser uses app_refresh_content_token().
create or replace function public.app_open_share(
  p_token_hash text,
  p_mode text default null
) returns table (
  share_id uuid,
  item_id uuid,
  item_slug text,
  token text,
  token_mode text,
  expires_at timestamptz,
  opened_at timestamptz
)
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_share public.share_links%rowtype;
  v_item public.items%rowtype;
  v_mode text;
  v_token text;
  v_opened timestamptz;
  v_expires timestamptz;
begin
  if p_token_hash is null or p_token_hash = '' then
    return;
  end if;

  select s.* into v_share
    from public.share_links s
   where s.token_hash = p_token_hash
   for update;

  if not found
     or v_share.revoked_at is not null
     or (v_share.expires_at is not null and v_share.expires_at <= now())
     or not public.app_share_creator_live(v_share.created_by_agent) then
    return;
  end if;

  select i.* into v_item from public.items i where i.id = v_share.item_id;
  if not found
     or v_item.tombstoned_at is not null
     or v_item.status <> 'published'
     or v_item.current_changeset_id is null then
    return;
  end if;

  v_mode := coalesce(
    p_mode,
    case when v_item.interactive then 'interactive' else 'static' end
  );
  if v_mode not in ('static', 'interactive')
     or v_item.interactive <> (v_mode = 'interactive') then
    return;
  end if;

  if v_share.single_use and v_share.used_at is not null then
    return;
  end if;

  update public.share_links
     set used_at = case when share_links.single_use then now() else share_links.used_at end,
         opened_at = coalesce(share_links.opened_at, now()),
         access_count = share_links.access_count + 1,
         last_access_at = now()
   where id = v_share.id
   returning share_links.opened_at into v_opened;

  v_token := public.app_mint_token_for_share(v_share.id, v_mode);
  if v_token is null then
    return;
  end if;

  select ct.expires_at into v_expires
    from public.content_tokens ct
   where ct.token_hash = encode(digest(v_token, 'sha256'), 'hex');

  insert into public.access_log (item_id, share_id, action, via)
  values (v_item.id, v_share.id, 'open', 'share');

  return query
    select v_share.id, v_item.id, v_item.slug, v_token, v_mode, v_expires, v_opened;
end
$$;
comment on function public.app_open_share(text, text) is
  'requirement: explicit POST open; spends single-use once, sets opened_at, returns a 10-minute token. Caller must use POST, not GET.';

-- requirement: mint a fresh 10-minute token for a still-valid share without
-- re-spending. A single-use link must have been opened once already. The
-- application must require its same-browser reopen marker before calling this;
-- SQL cannot distinguish browsers and therefore cannot enforce that alone.
create or replace function public.app_refresh_content_token(
  p_token_hash text,
  p_mode text default null
) returns text
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_share public.share_links%rowtype;
  v_item public.items%rowtype;
  v_mode text;
begin
  if p_token_hash is null or p_token_hash = '' then
    return null;
  end if;

  select s.* into v_share from public.share_links s where s.token_hash = p_token_hash;
  if not found
     or v_share.revoked_at is not null
     or (v_share.expires_at is not null and v_share.expires_at <= now())
     or not public.app_share_creator_live(v_share.created_by_agent) then
    return null;
  end if;

  if v_share.single_use and v_share.used_at is null then
    return null;
  end if;

  select i.* into v_item from public.items i where i.id = v_share.item_id;
  if not found
     or v_item.tombstoned_at is not null
     or v_item.status <> 'published'
     or v_item.current_changeset_id is null then
    return null;
  end if;

  v_mode := coalesce(
    p_mode,
    case when v_item.interactive then 'interactive' else 'static' end
  );

  return public.app_mint_token_for_share(v_share.id, v_mode);
end
$$;
comment on function public.app_refresh_content_token(text, text) is
  'requirement: fresh 10-minute token for a still-valid, already-opened share; never re-spends.';

-- Mint keeps its 0001 signature for the application. Share validation now also
-- refuses revoked/expired creator keys and records opened_at on spend.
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
set search_path = pg_catalog, public, pg_temp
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
     and (ct.created_by_agent is null
          or public.app_agent_key_live(ct.created_by_agent))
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
           and (s.expires_at is null or s.expires_at > now())
           and (s.created_by_agent is null
                or public.app_agent_key_live(s.created_by_agent)))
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
comment on function public.app_resolve_content_token(text, text) is
  'requirement: refuses tokens whose creator key is revoked/expired and tokens tied to a share whose creator key is dead.';

-- requirement: owner share listing for the UI. Token hashes are deliberately not
-- returned; the owner only needs metadata to revoke.
create or replace function public.app_list_shares(
  p_item_id uuid default null,
  p_agent_key_id uuid default null
) returns table (
  share_id uuid,
  item_id uuid,
  item_slug text,
  item_title text,
  creator_agent_key_id uuid,
  creator_agent_key_name text,
  created_by uuid,
  created_at timestamptz,
  expires_at timestamptz,
  single_use boolean,
  used_at timestamptz,
  opened_at timestamptz,
  access_count integer,
  last_access_at timestamptz,
  revoked_at timestamptz
)
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select s.id, s.item_id, i.slug, i.title, s.created_by_agent, k.name,
         s.created_by, s.created_at, s.expires_at, s.single_use,
         s.used_at, s.opened_at, s.access_count, s.last_access_at, s.revoked_at
    from public.share_links s
    join public.items i on i.id = s.item_id
    left join public.agent_keys k on k.id = s.created_by_agent
   where public.app_is_owner()
     and (p_item_id is null or s.item_id = p_item_id)
     and (p_agent_key_id is null or s.created_by_agent = p_agent_key_id)
   order by s.created_at desc
$$;
comment on function public.app_list_shares(uuid, uuid) is
  'requirement: owner-only share metadata listing (no token hashes) for list/revoke UI.';

-- ---------------------------------------------------------------------------
-- requirement: atomic idempotency reservation
--
--  Lifecycle:
--    reserve -> reserved | in_progress | replay | mismatch | unauthorized
--    complete -> completed (replayable for 24 hours)
--    fail     -> failed (retryable; reserve reclaims it)
--
--  response_body must be redacted by the application before storage. Never
--  store a plaintext share token or bearer secret. Recommended shape:
--    {"share_id": "...", "url": "/a/<id>", "expires_at": "..."}
--
--  Caller contract: reserve, perform the domain write and call complete in the
--  SAME transaction. A separate transaction commits the work without a
--  replayable response and can duplicate after the 2-minute lease expires.
-- ---------------------------------------------------------------------------
create or replace function public.app_idempotency_reserve(
  p_key text,
  p_request_hash text,
  p_reservation_ttl interval default interval '2 minutes',
  p_retention interval default interval '24 hours'
) returns table (
  state text,
  response_status integer,
  response_body jsonb,
  reservation_expires_at timestamptz,
  expires_at timestamptz
)
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_agent uuid := public.app_agent_key_id();
  v_row public.idempotency_keys%rowtype;
  v_inserted integer;
  v_attempt integer;
  v_now timestamptz := now();
begin
  v_row := null;

  if v_agent is null or not public.app_agent_is_valid() then
    return query select 'unauthorized'::text, null::integer, null::jsonb,
                        null::timestamptz, null::timestamptz;
    return;
  end if;

  if p_key is null or p_key = '' or length(p_key) > 200
     or p_request_hash is null or p_request_hash = '' then
    raise exception 'invalid idempotency key or request hash' using errcode = '22023';
  end if;
  if p_reservation_ttl is null or p_reservation_ttl <= interval '0' then
    raise exception 'reservation ttl must be positive' using errcode = '22023';
  end if;
  if p_retention is null or p_retention <= interval '0' then
    raise exception 'retention must be positive' using errcode = '22023';
  end if;

  for v_attempt in 1..3 loop
    insert into public.idempotency_keys (
      agent_key_id, key, request_hash, response_status, response_body,
      status, reservation_expires_at, completed_at, expires_at
    ) values (
      v_agent, p_key, p_request_hash, null, null,
      'reserved', v_now + p_reservation_ttl, null, v_now + p_retention
    )
    on conflict (agent_key_id, key) do nothing;

    get diagnostics v_inserted = row_count;
    if v_inserted = 1 then
      return query select 'reserved'::text, null::integer, null::jsonb,
                          v_now + p_reservation_ttl, v_now + p_retention;
      return;
    end if;

    select k.* into v_row
      from public.idempotency_keys k
     where k.agent_key_id = v_agent and k.key = p_key
     for update;

    if not found then
      continue;
    end if;
    exit;
  end loop;

  if v_row.id is null then
    return query select 'in_progress'::text, null::integer, null::jsonb,
                        null::timestamptz, null::timestamptz;
    return;
  end if;

  if v_row.request_hash is distinct from p_request_hash then
    return query select 'mismatch'::text, v_row.response_status, v_row.response_body,
                        v_row.reservation_expires_at, v_row.expires_at;
    return;
  end if;

  if v_row.expires_at <= v_now then
    delete from public.idempotency_keys where id = v_row.id;
    insert into public.idempotency_keys (
      agent_key_id, key, request_hash, response_status, response_body,
      status, reservation_expires_at, completed_at, expires_at
    ) values (
      v_agent, p_key, p_request_hash, null, null,
      'reserved', v_now + p_reservation_ttl, null, v_now + p_retention
    )
    on conflict (agent_key_id, key) do nothing;
    get diagnostics v_inserted = row_count;
    if v_inserted = 1 then
      return query select 'reserved'::text, null::integer, null::jsonb,
                          v_now + p_reservation_ttl, v_now + p_retention;
    else
      return query select 'in_progress'::text, null::integer, null::jsonb,
                          null::timestamptz, null::timestamptz;
    end if;
    return;
  end if;

  if v_row.status = 'completed' then
    return query select 'replay'::text, v_row.response_status, v_row.response_body,
                        v_row.reservation_expires_at, v_row.expires_at;
    return;
  end if;

  if v_row.status = 'reserved'
     and v_row.reservation_expires_at is not null
     and v_row.reservation_expires_at > v_now then
    return query select 'in_progress'::text, v_row.response_status, v_row.response_body,
                        v_row.reservation_expires_at, v_row.expires_at;
    return;
  end if;

  update public.idempotency_keys
     set status = 'reserved',
         reservation_expires_at = v_now + p_reservation_ttl,
         response_status = null,
         response_body = null,
         completed_at = null
   where id = v_row.id;

  return query select 'reserved'::text, null::integer, null::jsonb,
                      v_now + p_reservation_ttl, v_row.expires_at;
end
$$;
comment on function public.app_idempotency_reserve(text, text, interval, interval) is
  'requirement: insert-first reservation. App maps replay->stored response, in_progress/mismatch->409, unauthorized->401.';

create or replace function public.app_idempotency_complete(
  p_key text,
  p_request_hash text,
  p_response_status integer,
  p_response_body jsonb
) returns boolean
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_agent uuid := public.app_agent_key_id();
begin
  if v_agent is null or p_key is null or p_request_hash is null then
    return false;
  end if;

  update public.idempotency_keys
     set status = 'completed',
         response_status = p_response_status,
         response_body = p_response_body,
         completed_at = now(),
         reservation_expires_at = null,
         expires_at = now() + interval '24 hours'
   where agent_key_id = v_agent
     and key = p_key
     and request_hash = p_request_hash
     and status = 'reserved';
  return found;
end
$$;
comment on function public.app_idempotency_complete(text, text, integer, jsonb) is
  'requirement: stores the response and arms 24-hour retention. The app must pass a redacted body; never store plaintext tokens.';

create or replace function public.app_idempotency_fail(
  p_key text,
  p_request_hash text
) returns boolean
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_agent uuid := public.app_agent_key_id();
begin
  if v_agent is null or p_key is null or p_request_hash is null then
    return false;
  end if;

  update public.idempotency_keys
     set status = 'failed',
         reservation_expires_at = null,
         response_status = null,
         response_body = null
   where agent_key_id = v_agent
     and key = p_key
     and request_hash = p_request_hash
     and status = 'reserved';
  return found;
end
$$;
comment on function public.app_idempotency_fail(text, text) is
  'requirement: releases a reservation as retryable after a failed request.';

-- ---------------------------------------------------------------------------
-- requirement: atomic rate-limit consume
--
--  app_rate_limit_consume(bucket, raw_key, limit, window)
--    bucket examples: 'login_address' 5/hour, 'login_ip' 20/hour,
--                     'bearer_fail_ip' 20/15 min, 'agent_key' 60/min,
--                     'agent_key_write' 20/min.
--  raw_key is SHA-256 hashed inside SQL; callers pass the email/IP/key id.
-- ---------------------------------------------------------------------------
create or replace function public.app_rate_limit_consume(
  p_bucket text,
  p_key text,
  p_limit integer,
  p_window interval
) returns table (
  allowed boolean,
  remaining integer,
  retry_after_seconds integer,
  reset_at timestamptz
)
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_window_start timestamptz;
  v_reset timestamptz;
  v_count integer;
  v_hash text;
begin
  if p_bucket is null or length(p_bucket) not between 1 and 64 then
    raise exception 'invalid rate-limit bucket' using errcode = '22023';
  end if;
  if p_key is null or p_key = '' then
    raise exception 'rate-limit key is required' using errcode = '22023';
  end if;
  if p_limit is null or p_limit < 1 then
    raise exception 'rate-limit limit must be positive' using errcode = '22023';
  end if;
  if p_window is null or p_window < interval '1 second' then
    raise exception 'rate-limit window must be at least one second' using errcode = '22023';
  end if;

  v_hash := encode(digest(p_key, 'sha256'), 'hex');
  v_window_start := date_bin(p_window, now(), '1970-01-01 00:00:00+00'::timestamptz);
  v_reset := v_window_start + p_window;

  insert into public.rate_limits (bucket, key_hash, window_start, count, expires_at)
  values (p_bucket, v_hash, v_window_start, 1, v_reset)
  on conflict (bucket, key_hash, window_start)
  do update set count = rate_limits.count + 1
  returning rate_limits.count into v_count;

  allowed := v_count <= p_limit;
  remaining := greatest(p_limit - v_count, 0);
  retry_after_seconds := greatest(
    1,
    ceil(extract(epoch from (v_reset - now())))::integer
  );
  reset_at := v_reset;
  return next;
end
$$;
comment on function public.app_rate_limit_consume(text, text, integer, interval) is
  'requirement: atomic fixed-window consume. Hash the raw key inside SQL. Returns 429 data: allowed=false, retry_after_seconds.';

-- ---------------------------------------------------------------------------
-- requirement/requirement/requirement: setup-only owner promotion and owner actions
-- ---------------------------------------------------------------------------
-- The Auth.js pool may call this before setup. Once an owner or setup marker
-- exists it refuses, so auth_runtime cannot promote an owner after setup.
create or replace function public.app_complete_setup(
  p_user_id uuid,
  p_metadata jsonb default '{}'::jsonb
) returns boolean
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if p_user_id is null then
    raise exception 'setup user is required' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('brief_portal_setup', 0));

  if public.app_setup_completed()
     or exists (select 1 from public.users u where u.is_owner) then
    raise exception 'setup is already complete' using errcode = '42501';
  end if;

  update public.users
     set is_owner = true,
         updated_at = now()
   where id = p_user_id
     and status = 'active';
  if not found then
    raise exception 'setup user is missing or inactive' using errcode = '23514';
  end if;

  insert into public.instance_settings (key, value, updated_by)
  values
    ('setup_complete', 'true'::jsonb, p_user_id),
    ('setup_completed_at', to_jsonb(now()), p_user_id),
    ('setup_completed_by', to_jsonb(p_user_id), p_user_id),
    ('setup_metadata', coalesce(p_metadata, '{}'::jsonb), p_user_id)
  on conflict (key) do update
    set value = excluded.value,
        updated_by = excluded.updated_by,
        updated_at = now();

  insert into public.access_log (actor_id, action, via, detail)
  values (
    p_user_id, 'setup_complete', 'app',
    jsonb_build_object('metadata', coalesce(p_metadata, '{}'::jsonb))
  );

  return true;
end
$$;
comment on function public.app_complete_setup(uuid, jsonb) is
  'requirement/requirement: one-shot owner promotion plus setup_completed_at; refuses once setup or an owner exists.';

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

create or replace function public.app_set_user_status(
  p_user_id uuid,
  p_status text
) returns boolean
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if not public.app_is_owner() then
    raise exception 'not permitted' using errcode = '42501';
  end if;
  if p_status is null or p_status not in ('active', 'suspended') then
    raise exception 'invalid user status' using errcode = '22023';
  end if;

  update public.users
     set status = p_status,
         updated_at = now()
   where id = p_user_id;
  if not found then
    return false;
  end if;

  if p_status = 'suspended' then
    delete from public.sessions where "userId" = p_user_id;
  end if;

  insert into public.access_log (actor_id, action, via, detail)
  values (
    public.app_uid(), 'user_status', 'app',
    jsonb_build_object('user_id', p_user_id, 'status', p_status)
  );

  return true;
end
$$;
comment on function public.app_set_user_status(uuid, text) is
  'requirement/requirement: owner-only status change; suspension also deletes sessions. Auth.js cannot set status.';

-- ---------------------------------------------------------------------------
-- requirement/requirement: cleanup includes idempotency and rate-limit TTLs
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

-- ---------------------------------------------------------------------------
-- requirement: legacy ingester guard
--
--  The retired Python CLI must run this before doing any work:
--      select legacy_allowed from public.legacy_ingest_guard;
--  If the view exists, this is the portal schema and legacy_allowed is false.
--  The CLI refuses to run instead of writing to portal tables.
-- ---------------------------------------------------------------------------
create or replace view public.legacy_ingest_guard as
  select false as legacy_allowed,
         'briefing-portal schema detected: the legacy CLI must not write here'::text as reason,
         '0002_remediation_contract'::text as portal_schema_version;
comment on view public.legacy_ingest_guard is
  'requirement: read-only marker. Existence plus legacy_allowed=false tells the legacy CLI to refuse this database.';

-- ---------------------------------------------------------------------------
-- requirement: policy tightening
-- ---------------------------------------------------------------------------
-- Agent un-revocation is already blocked by share_links_agent_guard; the
-- insert/update policies now require write access to the item and a null
-- created_by for agent-created links.
drop policy if exists share_links_agent_insert on public.share_links;
create policy share_links_agent_insert on public.share_links
  for insert to authenticated
  with check (
    created_by_agent = public.app_agent_key_id()
    and created_by is null
    and public.app_agent_can_share_item(item_id)
  );
comment on policy share_links_agent_insert on public.share_links is
  'requirement/requirement: share scope + own item only; grants do not confer sharing.';
drop policy if exists share_links_agent_update on public.share_links;
create policy share_links_agent_update on public.share_links
  for update to authenticated
  using (
    created_by_agent = public.app_agent_key_id()
    and public.app_agent_can_share_item(item_id)
  )
  with check (
    created_by_agent = public.app_agent_key_id()
    and public.app_agent_can_share_item(item_id)
  );
comment on policy share_links_agent_update on public.share_links is
  'requirement/requirement: agent share updates stay own-item; the guard trigger pins sensitive columns.';

-- requirement: content OR assets may write item/changeset rows; publish is a
-- standalone scope so publish-only keys do not need content.
drop policy if exists items_agent_update on public.items;
create policy items_agent_update on public.items
  for update to authenticated
  using (
    created_by_agent = public.app_agent_key_id()
    and (public.app_agent_can_write_assets() or public.app_agent_can_publish())
  )
  with check (
    created_by_agent = public.app_agent_key_id()
    and (public.app_agent_can_write_assets() or public.app_agent_can_publish())
    and (not interactive or public.app_agent_has_scope('interactive'))
    and (status <> 'published' or public.app_agent_can_publish())
  );
comment on policy items_agent_update on public.items is
  'requirement: content/assets write or publish-only update on own items; publish gate preserved.';

drop policy if exists changesets_agent_insert on public.changesets;
create policy changesets_agent_insert on public.changesets
  for insert to authenticated
  with check (
    public.app_agent_can_write_assets()
    and agent_key_id = public.app_agent_key_id()
    and public.app_can_write_item_assets(item_id)
  );

drop policy if exists changesets_agent_update on public.changesets;
create policy changesets_agent_update on public.changesets
  for update to authenticated
  using (
    public.app_agent_can_write_assets()
    and agent_key_id = public.app_agent_key_id()
    and public.app_can_write_item_assets(item_id)
  )
  with check (
    public.app_agent_can_write_assets()
    and agent_key_id = public.app_agent_key_id()
    and public.app_can_write_item_assets(item_id)
  );
comment on policy changesets_agent_insert on public.changesets is
  'requirement: content-or-assets keys may append changesets to own items.';
comment on policy changesets_agent_update on public.changesets is
  'requirement: content-or-assets keys may update own changesets; files remain immutable.';

-- Content tokens are minted only through definer functions now.
drop policy if exists content_tokens_agent_insert on public.content_tokens;

-- Idempotency rows are read by their key but written only by definer functions.
drop policy if exists idempotency_keys_agent_all on public.idempotency_keys;
drop policy if exists idempotency_keys_agent_select on public.idempotency_keys;
drop policy if exists idempotency_keys_owner_select on public.idempotency_keys;
create policy idempotency_keys_agent_select on public.idempotency_keys
  for select to authenticated
  using (
    public.app_agent_is_valid()
    and agent_key_id = public.app_agent_key_id()
  );
comment on policy idempotency_keys_agent_select on public.idempotency_keys is
  'requirement: a live key may read only its own reservation rows; writes are definer-only.';
create policy idempotency_keys_owner_select on public.idempotency_keys
  for select to authenticated
  using (public.app_is_owner());
comment on policy idempotency_keys_owner_select on public.idempotency_keys is
  'requirement: owner read-only inspection of reservations.';

-- Member inserts may only target their own request/key.
drop policy if exists agent_requests_member_insert on public.agent_requests;
create policy agent_requests_member_insert on public.agent_requests
  for insert to authenticated
  with check (
    public.app_is_member()
    and created_by = public.app_uid()
    and (agent_key_id is null or public.app_user_owns_agent_key(agent_key_id))
  );
comment on policy agent_requests_member_insert on public.agent_requests is
  'requirement: a member may only create own requests and tag keys they created.';

drop policy if exists inbox_events_member_insert on public.inbox_events;
create policy inbox_events_member_insert on public.inbox_events
  for insert to authenticated
  with check (
    public.app_is_member()
    and kind = 'request'
    and request_id is not null
    and exists (
      select 1 from public.agent_requests r
      where r.id = inbox_events.request_id
        and r.created_by = public.app_uid()
        and r.agent_key_id is not distinct from inbox_events.agent_key_id
    )
  );
comment on policy inbox_events_member_insert on public.inbox_events is
  'requirement: a member may only add events to their own request and matching key.';

-- Notes and read_state no longer turn item UUIDs into an existence oracle.
drop policy if exists notes_own_all on public.notes;
create policy notes_own_all on public.notes
  for all to authenticated
  using (public.app_is_member() and user_id = public.app_uid())
  with check (
    public.app_is_member()
    and user_id = public.app_uid()
    and public.app_can_read_item(item_id)
  );
comment on policy notes_own_all on public.notes is
  'requirement: own notes only, and writes require read access to the item (no FK oracle).';
drop policy if exists read_state_own_all on public.read_state;
create policy read_state_own_all on public.read_state
  for all to authenticated
  using (public.app_is_member() and user_id = public.app_uid())
  with check (
    public.app_is_member()
    and user_id = public.app_uid()
    and public.app_can_read_item(item_id)
  );
comment on policy read_state_own_all on public.read_state is
  'requirement: own reading state only, and writes require read access to the item (no FK oracle).';
drop policy if exists users_auth_runtime_all on public.users;
drop policy if exists users_auth_runtime_select on public.users;
drop policy if exists users_auth_runtime_insert on public.users;
drop policy if exists users_auth_runtime_update on public.users;
drop policy if exists users_auth_runtime_delete on public.users;
create policy users_auth_runtime_select on public.users
  for select to auth_runtime using (true);
create policy users_auth_runtime_insert on public.users
  for insert to auth_runtime with check (is_owner = false and status = 'active');
comment on policy users_auth_runtime_insert on public.users is
  'requirement: Auth.js may create only non-owner active users; owner promotion is setup-definer-only.';
create policy users_auth_runtime_update on public.users
  for update to auth_runtime using (true) with check (true);
create policy users_auth_runtime_delete on public.users
  for delete to auth_runtime using (true);

-- Settings: auth_runtime reads all but may only write the setup allowlist.
-- agent_keys_enabled and setup_completed_at are owner/definer-only.
drop policy if exists settings_auth_runtime_all on public.instance_settings;
drop policy if exists settings_auth_runtime_select on public.instance_settings;
drop policy if exists settings_auth_runtime_write on public.instance_settings;
create policy settings_auth_runtime_select on public.instance_settings
  for select to auth_runtime using (true);
create policy settings_auth_runtime_write on public.instance_settings
  for all to auth_runtime
  using (key in (
    'allowed_email_domain', 'import_allow', 'import_deny',
    'brand', 'material', 'content_origin', 'share_defaults'
  ))
  with check (key in (
    'allowed_email_domain', 'import_allow', 'import_deny',
    'brand', 'material', 'content_origin', 'share_defaults'
  ));
comment on policy settings_auth_runtime_write on public.instance_settings is
  'requirement/requirement: Auth.js may not write setup_complete, setup_completed_at or agent_keys_enabled.';

-- ---------------------------------------------------------------------------
-- requirement/requirement: privileges
-- ---------------------------------------------------------------------------
grant usage on schema public to anon, authenticated, auth_runtime;

grant select, insert, update, delete on public.agent_key_grants to authenticated;
grant select, insert, update, delete on public.agent_key_grants to ingest_runtime;

-- Rate-limit rows are definer-only for request roles.
grant select, insert, update, delete on public.rate_limits to ingest_runtime;

grant select, insert, update, delete on public.idempotency_keys to ingest_runtime;
revoke insert, update, delete on public.idempotency_keys from authenticated;
grant select on public.idempotency_keys to authenticated;

-- Content tokens are minted through definer functions only.
revoke insert on public.content_tokens from authenticated;

-- Setup/status definers need narrowly-scoped user writes.
grant update (is_owner, status, updated_at) on public.users to ingest_runtime;

-- Remove anonymous audit and cleanup execution.
revoke execute on function public.app_log_access(uuid, text, text, jsonb) from anon;
revoke execute on function public.app_cleanup_expired() from anon;

-- New functions: remove implicit PUBLIC execute first.
revoke all on function public.app_setup_completed() from public;
revoke all on function public.app_agent_keys_enabled() from public;
revoke all on function public.app_agent_key_live(uuid) from public;
revoke all on function public.app_share_creator_live(uuid) from public;
revoke all on function public.app_user_owns_agent_key(uuid) from public;
revoke all on function public.app_agent_can_write_assets() from public;
revoke all on function public.app_agent_can_publish() from public;
revoke all on function public.app_can_write_item_assets(uuid) from public;
revoke all on function public.app_agent_can_share_item(uuid) from public;
revoke all on function public.app_open_share(text, text) from public;
revoke all on function public.app_refresh_content_token(text, text) from public;
revoke all on function public.app_mint_token_for_share(uuid, text) from public;
revoke all on function public.app_list_shares(uuid, uuid) from public;
revoke all on function public.app_idempotency_reserve(text, text, interval, interval) from public;
revoke all on function public.app_idempotency_complete(text, text, integer, jsonb) from public;
revoke all on function public.app_idempotency_fail(text, text) from public;
revoke all on function public.app_rate_limit_consume(text, text, integer, interval) from public;
revoke all on function public.app_complete_setup(uuid, jsonb) from public;
revoke all on function public.app_set_agent_gate(boolean, text) from public;
revoke all on function public.app_set_user_status(uuid, text) from public;
revoke all on function public.changesets_files_immutable() from public;
revoke all on function public.changesets_agent_fork_pin() from public;
revoke all on function public.items_agent_pin() from public;
revoke all on function public.share_links_agent_guard() from public;
revoke all on function public.agent_keys_revoke_assets() from public;
revoke all on function public.agent_keys_delete_assets() from public;
revoke all on function public.agent_keys_gate_insert() from public;

grant execute on function public.app_setup_completed() to anon, authenticated, auth_runtime;
grant execute on function public.app_agent_keys_enabled() to anon, authenticated, auth_runtime;
grant execute on function public.app_agent_key_live(uuid) to authenticated;
grant execute on function public.app_share_creator_live(uuid) to authenticated;
grant execute on function public.app_user_owns_agent_key(uuid) to authenticated;
grant execute on function public.app_agent_can_write_assets() to authenticated;
grant execute on function public.app_agent_can_publish() to authenticated;
grant execute on function public.app_can_write_item_assets(uuid) to authenticated;
grant execute on function public.app_agent_can_share_item(uuid) to authenticated;
grant execute on function public.app_open_share(text, text) to anon, authenticated;
grant execute on function public.app_refresh_content_token(text, text) to anon, authenticated;
grant execute on function public.app_list_shares(uuid, uuid) to authenticated;
grant execute on function public.app_idempotency_reserve(text, text, interval, interval) to authenticated;
grant execute on function public.app_idempotency_complete(text, text, integer, jsonb) to authenticated;
grant execute on function public.app_idempotency_fail(text, text) to authenticated;
grant execute on function public.app_rate_limit_consume(text, text, integer, interval) to anon, authenticated, auth_runtime;
grant execute on function public.app_complete_setup(uuid, jsonb) to auth_runtime;
grant execute on function public.app_set_agent_gate(boolean, text) to authenticated;
grant execute on function public.app_set_user_status(uuid, text) to authenticated;

grant select on public.legacy_ingest_guard to anon, authenticated, ingest_runtime;
grant select on public.legacy_ingest_guard to public;

-- ---------------------------------------------------------------------------
-- Normalise SECURITY DEFINER search_path and ownership
--
--  Owned by the BYPASSRLS worker so FORCE ROW LEVEL SECURITY does not filter
--  the definer path. pg_catalog is explicit before the controlled public
--  schema; pg_temp is last.
-- ---------------------------------------------------------------------------
do $$
declare
  v_sig text;
begin
  if not exists (select 1 from pg_roles where rolname = 'ingest_runtime') then
    raise exception 'role ingest_runtime is required for SECURITY DEFINER ownership';
  end if;

  for v_sig in
    select p.oid::regprocedure::text
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.prosecdef
  loop
    execute format('alter function %s set search_path = pg_catalog, public, pg_temp', v_sig);
    execute format('alter function %s owner to ingest_runtime', v_sig);
  end loop;
exception
  when insufficient_privilege then
    raise exception 'migration role must be a member of ingest_runtime to reassign SECURITY DEFINER ownership'
      using errcode = '42501';
end
$$;
