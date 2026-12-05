-- ---------------------------------------------------------------------------
-- 0019 — agent_identities: a durable agent identity behind every key.
--
--  Story harbor-initiative/briefing-portal#17. A key is a credential; an identity is the
--  durable agent the credential belongs to. Attribution hangs on the identity,
--  so rotating or deleting a key no longer erases who made a row.
--
--  Shape:
--    * agent_identities: one row per durable agent; the name is unique per
--      owner on lower(btrim(name)).
--    * agent_keys.agent_identity_id: NOT NULL, ON DELETE CASCADE. Deleting an
--      identity deletes its keys ("let key rows cascade"); deleting a key
--      leaves the identity alive, which is what rotation needs.
--    * items and collections carry agent_identity_id plus
--      agent_identity_deleted. The BEFORE DELETE trigger on agent_identities
--      nulls both references and raises the deleted flag in the same
--      transaction. The two FKs are ON DELETE SET NULL, so a delete can never
--      be blocked by a dangling reference even if the trigger is lifted.
--    * A key reads identities through RLS, never through the owner's session:
--      the agent-key policy calls one SECURITY DEFINER function. The definer
--      functions below run as ingest_runtime, the bounded BYPASSRLS worker
--      every SECURITY DEFINER function in this schema already belongs to —
--      not the table owner, not a superuser.
--
--  Backfill, one identity per pre-existing key:
--    * owner_user_id is the key's created_by, or the active owner when
--      created_by is null. Those fallback rows are listed for review; the
--      migration never invents an identity for a key it cannot attribute.
--    * A key whose owner can be resolved but has no identity yet gets one
--      named after the key. On a name collision the suffix grows until the
--      name is free; the suffixed rows are for owner review.
--    * items map through their key (items.created_by_agent is kept for
--      key-level audit). A hard-deleted key leaves items.agent_identity_id
--      null, and its created_by_agent goes null with it (0001 declares that
--      FK on delete set null), so those rows are already excluded from the
--      items_unmapped count by construction. The migration does not invent
--      an identity for them.
--    * collections map only when every agent-pinned item resolves to one
--      single identity; mixed or pinless collections stay null.
--
--  FORCE ROW LEVEL SECURITY (same trap as 0017): agent_keys, items and
--  collections are FORCE RLS, and the migration runs as `migrator`, the table
--  owner, so the force filter would hide every row from the backfill. The
--  force is lifted on those tables — plus public.users (the active-owner
--  lookup) and public.collection_items (the collection mapping) — for the
--  backfill and restored before the column becomes NOT NULL.
--  agent_identities is created with RLS enabled but not forced until after
--  its backfill. Under web/scripts/migrate.ts each file is one transaction, so
--  no request can observe the window; the psql path (web/scripts/test-db.sh
--  and CI) applies statement by statement, and no request role owns these
--  tables, so the exposure is nil either way.
-- ---------------------------------------------------------------------------

create table if not exists public.agent_identities (
  id uuid primary key default gen_random_uuid(),
  owner_user_id uuid not null references public.users (id) on delete cascade,
  -- Issue #17 schema: the name check is length(btrim(name)) between 1 and
  -- 200 (the key form and the collision suffix use the same bound) and the
  -- unique index expression is lower(btrim(name)). The two companion
  -- columns, collections.created_by_agent_key and this table's updated_at,
  -- are added here, not deferred.
  name text not null
    check (length(btrim(name)) between 1 and 200),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table public.agent_identities is
  '0019: durable agent identity behind every key. Attribution survives key rotation and key delete; the name is unique per owner.';
comment on column public.agent_identities.owner_user_id is
  '0019: the owner user who holds the identity. Backfill used the key''s created_by, or the active owner when created_by was null.';

create unique index if not exists agent_identities_owner_name_key
  on public.agent_identities (owner_user_id, lower(btrim(name)));

-- RLS is enabled before the backfill so the table is never momentarily
-- unguarded; the FORCE flag waits until after the backfill (see header).
alter table public.agent_identities enable row level security;

-- On a re-run the table already carries the FORCE flag from the previous
-- application, and the backfill's own count queries would read zero rows
-- through it (the same blind-read trap as the pre-existing tables). Lift the
-- flag here; on a fresh database this is a no-op, the table was just created
-- without it.
alter table public.agent_identities no force row level security;

-- 0019 columns. The items FK is ON DELETE SET NULL so the soft-delete trigger
-- is the primary mechanism and the FK is the guarantee it can never leave a
-- dangling reference behind.
alter table public.agent_keys
  add column if not exists agent_identity_id uuid
  references public.agent_identities (id) on delete cascade;

alter table public.items
  add column if not exists agent_identity_id uuid
  references public.agent_identities (id) on delete set null,
  add column if not exists agent_identity_deleted boolean not null default false;

alter table public.collections
  add column if not exists agent_identity_id uuid
  references public.agent_identities (id) on delete set null,
  add column if not exists created_by_agent_key uuid
  references public.agent_keys (id) on delete set null,
  add column if not exists agent_identity_deleted boolean not null default false;

comment on column public.agent_keys.agent_identity_id is
  '0019: the durable identity this key belongs to. NOT NULL from 0019 up; deleting the identity cascades to the key.';
comment on column public.items.agent_identity_id is
  '0019: durable attribution for an agent-written item, mapped from the key at backfill and kept in sync on insert. items.created_by_agent is kept for key-level audit.';
comment on column public.items.agent_identity_deleted is
  '0019: set by the agent_identities delete trigger; the display layer renders "Deleted agent" for these rows.';
comment on column public.collections.agent_identity_id is
  '0019: the single identity every agent-pinned item resolves to, or null when the pins are mixed or pinless.';
comment on column public.collections.agent_identity_deleted is
  '0019: set by the agent_identities delete trigger, same soft-landing rule as items.';
comment on column public.collections.created_by_agent_key is
  '0019: the key that created the collection. Audit only; the subject identity is optional.';

-- ---------------------------------------------------------------------------
-- Attribution guard
--
-- The attribution columns above are durable history, not content. Before this
-- guard, items_agent_pin (0002) pinned created_by, created_by_agent and
-- tombstoned_at but not these columns, so an agent session holding the
-- content scope could repoint or null its own row's agent_identity_id and set
-- agent_identity_deleted — forging attribution or making live work render
-- "Deleted agent" (measured: UPDATE 1 at 55466a4). The guard raises 42501 for
-- an agent session; the owner and the definer delete trigger
-- (agent_identities_soft_delete_refs, which runs without an agent session)
-- pass untouched.
--
-- Placement: the guard exists before the backfill writes these columns, so
-- the columns are guarded from the moment they exist. Both functions are
-- SECURITY DEFINER, so the ownership loop at the end of the file moves them
-- to ingest_runtime with the others, and both are revoked from PUBLIC.
-- ---------------------------------------------------------------------------

create or replace function public.items_agent_identity_guard() returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if public.app_agent_key_id() is null or public.app_is_owner() then
    return new;
  end if;

  if tg_op = 'INSERT' then
    -- Trigger name order puts items_agent_identity_attach_trigger first: it
    -- fills a null value from the acting key, and that value is what this
    -- guard checks. Anything else the insert supplies is forgery, including
    -- a null that skips attribution entirely.
    if new.agent_identity_id is distinct from public.app_agent_identity_id_for_key() then
      raise exception 'an agent may not set the item agent identity'
        using errcode = '42501';
    end if;
    if new.agent_identity_deleted then
      raise exception 'an agent may not mark an item agent-deleted on insert'
        using errcode = '42501';
    end if;
  else
    if new.agent_identity_id is distinct from old.agent_identity_id then
      raise exception 'an agent may not change the item agent identity'
        using errcode = '42501';
    end if;
    if new.agent_identity_deleted is distinct from old.agent_identity_deleted then
      raise exception 'an agent may not change the item agent identity deleted flag'
        using errcode = '42501';
    end if;
  end if;

  return new;
end
$$;

comment on function public.items_agent_identity_guard() is
  '0019: pins items.agent_identity_id and agent_identity_deleted against the acting agent key; owner and definer paths pass.';

-- Same update guard for collections. No agent update policy exists on
-- collections today; the guard is attached so a future policy cannot reopen
-- the hole.
create or replace function public.collections_agent_identity_guard() returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if public.app_agent_key_id() is null or public.app_is_owner() then
    return new;
  end if;

  if new.agent_identity_id is distinct from old.agent_identity_id then
    raise exception 'an agent may not change the collection agent identity'
      using errcode = '42501';
  end if;
  if new.agent_identity_deleted is distinct from old.agent_identity_deleted then
    raise exception 'an agent may not change the collection agent identity deleted flag'
      using errcode = '42501';
  end if;

  return new;
end
$$;

comment on function public.collections_agent_identity_guard() is
  '0019: pins collections.agent_identity_id and agent_identity_deleted against agent sessions; defense in depth until an agent policy exists.';

drop trigger if exists items_agent_identity_guard_trigger on public.items;
create trigger items_agent_identity_guard_trigger
  before insert or update on public.items
  for each row execute function public.items_agent_identity_guard();
comment on trigger items_agent_identity_guard_trigger on public.items is
  '0019: agent sessions may not rewrite the durable attribution; named to fire after items_agent_identity_attach_trigger, so the attach value is what gets checked.';

drop trigger if exists collections_agent_identity_guard_trigger on public.collections;
create trigger collections_agent_identity_guard_trigger
  before update on public.collections
  for each row execute function public.collections_agent_identity_guard();
comment on trigger collections_agent_identity_guard_trigger on public.collections is
  '0019: agent sessions may not rewrite the collection attribution columns.';

-- ---------------------------------------------------------------------------
-- Backfill
--
-- The force filter is lifted on the pre-existing tables the backfill reads or
-- writes (0017 documents why: the migration role owns them, so FORCE RLS hides
-- every row from it). That is agent_keys, items, collections, plus
-- collection_items (the collection mapping reads the pins) and users (the
-- active-owner lookup and the identity FK target).
-- ---------------------------------------------------------------------------
alter table public.agent_keys no force row level security;
alter table public.items no force row level security;
alter table public.collections no force row level security;
alter table public.collection_items no force row level security;
alter table public.users no force row level security;

do $$
declare
  v_owner uuid;
  v_key record;
  v_identity uuid;
  v_name text;
  v_suffix integer;
  v_suffix_text text;
  v_keys bigint;
  v_identities bigint;
  v_items_mapped bigint;
  v_items_unmapped bigint;
  v_collections_mapped bigint;
  v_unmapped_keys bigint;
  v_blind_items bigint;
  v_blind_collections bigint;
  v_fallback_run text[] := '{}';
  v_suffixed text[] := '{}';
begin
  select id into v_owner
    from public.users
   where is_owner
     and status = 'active'
   order by created_at
   limit 1;

  -- One identity per pre-existing key, in key order. The loop only touches
  -- keys that do not have an identity yet, so a re-run inserts nothing.
  -- On a unique-name violation the suffix grows until the name is free; the
  -- suffixed rows are reported for owner review, never merged away.
  for v_key in
    select k.id, k.name, k.created_by,
           coalesce(k.created_by, v_owner) as owner_id
      from public.agent_keys k
     where k.agent_identity_id is null
     order by k.created_at, k.id
  loop
    if v_key.owner_id is null then
      raise exception
        '0019: key % has no created_by and no active owner to fall back to; resolve the owner before migrating',
        v_key.id;
    end if;
    if btrim(v_key.name) = '' then
      raise exception '0019: key % has an empty name; name it before migrating', v_key.id;
    end if;

    v_name := v_key.name;
    v_suffix := 0;
    loop
      begin
        insert into public.agent_identities (owner_user_id, name)
        values (v_key.owner_id, v_name)
        returning id into v_identity;
        exit;
      exception when unique_violation then
        v_suffix := v_suffix + 1;
        -- Truncate the base so base + suffix stays inside the 200-character
        -- column check; a fixed left(name, 194) overshoots once the suffix
        -- reaches five digits and would raise 23514 instead of colliding.
        v_suffix_text := ' (' || v_suffix || ')';
        v_name := left(v_key.name, 200 - length(v_suffix_text)) || v_suffix_text;
      end;
    end loop;

    update public.agent_keys
       set agent_identity_id = v_identity
     where id = v_key.id;

    if v_key.created_by is null then
      v_fallback_run := v_fallback_run || (v_key.name || ' (' || v_key.id || ')');
    end if;

    if v_suffix > 0 then
      v_suffixed := v_suffixed || v_name;
    end if;
  end loop;

  -- Items: map through the key. Only NULLs are filled, so a re-run is a
  -- no-op. created_by_agent stays: it is the key-level audit trail.
  update public.items i
     set agent_identity_id = k.agent_identity_id
    from public.agent_keys k
   where k.id = i.created_by_agent
     and i.agent_identity_id is null;

  -- Collections: map only when every agent-pinned item resolves to one
  -- single identity. Mixed or pinless collections stay null; nothing is
  -- invented for them.
  update public.collections c
     set agent_identity_id = m.agent_identity_id
    from (
      select ci.collection_id,
             (array_agg(i.agent_identity_id))[1] as agent_identity_id
        from public.collection_items ci
        join public.items i on i.id = ci.item_id
       where i.agent_identity_id is not null
       group by ci.collection_id
      having count(distinct i.agent_identity_id) = 1
    ) m
   where m.collection_id = c.id
     and c.agent_identity_id is null;

  -- Reported counts are post-migration totals, stable across re-runs.
  select count(*) into v_keys from public.agent_keys;
  select count(*) into v_identities from public.agent_identities;
  select count(*) into v_items_mapped
    from public.items where agent_identity_id is not null;
  select count(*) into v_items_unmapped
    from public.items
   where created_by_agent is not null
     and agent_identity_id is null;
  select count(*) into v_collections_mapped
    from public.collections where agent_identity_id is not null;

  -- Self-checks (0017 pattern): a backfill that cannot see a table must fail,
  -- not write a plausible value.
  select count(*) into v_unmapped_keys
    from public.agent_keys where agent_identity_id is null;
  if v_unmapped_keys > 0 then
    raise exception
      '0019: % key(s) still have no identity; refusing set not null', v_unmapped_keys;
  end if;

  -- The FK guarantees every created_by_agent has a key row. An item that
  -- points at a mapped key but stayed unmapped means RLS hid a table from
  -- the mapping statement.
  select count(*) into v_blind_items
    from public.items i
   where i.created_by_agent is not null
     and i.agent_identity_id is null
     and exists (
       select 1 from public.agent_keys k
        where k.id = i.created_by_agent
          and k.agent_identity_id is not null
     );
  if v_blind_items > 0 then
    raise exception
      '0019: % item(s) reference a mapped key but stayed unmapped; FORCE ROW LEVEL SECURITY still hides a table',
      v_blind_items;
  end if;

  -- Same blind-read check for the collection mapping: a collection whose
  -- agent pins all resolve to one identity but stayed null means RLS hid
  -- collection_items or items from the mapping statement.
  select count(*) into v_blind_collections
    from public.collections c
   where c.agent_identity_id is null
     and exists (
       select 1
         from public.collection_items ci
         join public.items i on i.id = ci.item_id
        where ci.collection_id = c.id
          and i.agent_identity_id is not null
        group by ci.collection_id
       having count(distinct i.agent_identity_id) = 1
     );
  if v_blind_collections > 0 then
    raise exception
      '0019: % collection(s) have single-identity pins but stayed unmapped; FORCE ROW LEVEL SECURITY still hides a table',
      v_blind_collections;
  end if;

  -- Only the keys this run backfilled: a re-run inserts nothing and must not
  -- re-notice keys that were already backfilled in an earlier run.
  if coalesce(array_length(v_fallback_run, 1), 0) > 0 then
    raise notice
      '0019: % key(s) had no created_by and fell back to the active owner; review: %',
      array_length(v_fallback_run, 1),
      array_to_string(v_fallback_run, ', ');
  end if;

  if coalesce(array_length(v_suffixed, 1), 0) > 0 then
    raise notice
      '0019: identity name(s) suffixed after an owner-name collision; review: %',
      array_to_string(v_suffixed, ', ');
  end if;

  raise notice
    '0019: keys=% identities=% items_mapped=% items_unmapped=% collections_mapped=%',
    v_keys, v_identities, v_items_mapped, v_items_unmapped, v_collections_mapped;
end
$$;

alter table public.agent_keys force row level security;
alter table public.items force row level security;
alter table public.collections force row level security;
alter table public.collection_items force row level security;
alter table public.users force row level security;
-- The new table joins the schema convention: FORCE RLS from here on, so the
-- table owner is filtered too and no role can read the table without a policy.
alter table public.agent_identities force row level security;

-- The backfill left no key without an identity, so the column can be NOT
-- NULL from here up. The app always supplies it (createAgentKey takes an
-- agentIdentityId); the fixture writers in tests supply one too.
alter table public.agent_keys
  alter column agent_identity_id set not null;

create index if not exists items_agent_identity_idx
  on public.items (agent_identity_id)
  where agent_identity_id is not null;

-- ---------------------------------------------------------------------------
-- Functions
-- ---------------------------------------------------------------------------

-- The one definer function the key-side RLS policy calls: the identity of the
-- acting key, or null for a non-key or dead-key session. A key session cannot
-- select agent_keys directly (owner-only RLS, 0001), so the policy resolves
-- the key row through this function instead of the owner's session.
create or replace function public.app_agent_identity_id_for_key() returns uuid
language sql stable
security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select k.agent_identity_id
    from public.agent_keys k
   where k.id = public.app_agent_key_id()
     and k.revoked_at is null
     and (k.expires_at is null or k.expires_at > now())
$$;

comment on function public.app_agent_identity_id_for_key() is
  '0019: the identity of the acting agent key (live, unrevoked, unexpired), or null. Backs the agent-key RLS policy on agent_identities; runs as ingest_runtime.';

-- The soft-landing half of an identity delete, in the same transaction as
-- the DELETE: items and collections keep their rows, lose the reference, and
-- raise the deleted flag so the display layer can render "Deleted agent".
-- The key rows themselves cascade through the agent_keys FK.
create or replace function public.agent_identities_soft_delete_refs() returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  update public.items
     set agent_identity_id = null,
         agent_identity_deleted = true
   where agent_identity_id = old.id;

  update public.collections
     set agent_identity_id = null,
         agent_identity_deleted = true
   where agent_identity_id = old.id;

  return old;
end
$$;

comment on function public.agent_identities_soft_delete_refs() is
  '0019: BEFORE DELETE on agent_identities; nulls items/collections references and raises agent_identity_deleted in the delete''s transaction.';

-- Keeps the durable attribution on rows written after the backfill: an item
-- whose created_by_agent points at a key inherits that key''s identity when
-- its own agent_identity_id is still null. The backfill mapped the past once;
-- this maps the present for every writer (owner, agent API, ingester).
create or replace function public.items_agent_identity_attach() returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.agent_identity_id is null
     and new.created_by_agent is not null then
    select k.agent_identity_id
      into new.agent_identity_id
      from public.agent_keys k
     where k.id = new.created_by_agent;
  end if;
  return new;
end
$$;

comment on function public.items_agent_identity_attach() is
  '0019: BEFORE INSERT on items; attaches the acting key''s identity so new agent rows carry the same durable attribution as backfilled ones.';

-- ---------------------------------------------------------------------------
-- Triggers
-- ---------------------------------------------------------------------------

drop trigger if exists agent_identities_soft_delete_trigger on public.agent_identities;
create trigger agent_identities_soft_delete_trigger
  before delete on public.agent_identities
  for each row execute function public.agent_identities_soft_delete_refs();

drop trigger if exists items_agent_identity_attach_trigger on public.items;
create trigger items_agent_identity_attach_trigger
  before insert on public.items
  for each row execute function public.items_agent_identity_attach();

-- ---------------------------------------------------------------------------
-- Policies: the owner manages their identities; a key reads its own identity
-- through the definer function. No policy grants members or anonymous
-- callers anything — identities are owner-scoped attribution, not public
-- data, and the display layer already showed members no key name (0001).
-- ---------------------------------------------------------------------------

drop policy if exists agent_identities_owner_all on public.agent_identities;
create policy agent_identities_owner_all on public.agent_identities
  for all to authenticated
  using (owner_user_id = public.app_uid())
  with check (
    public.app_is_owner()
    and owner_user_id = public.app_uid()
  );

drop policy if exists agent_identities_agent_key_select on public.agent_identities;
create policy agent_identities_agent_key_select on public.agent_identities
  for select to authenticated
  using (id = public.app_agent_identity_id_for_key());

-- ---------------------------------------------------------------------------
-- Privileges
-- ---------------------------------------------------------------------------

grant select, insert, update, delete on public.agent_identities to authenticated;
-- The fixture commits write identities through the BYPASSRLS worker (a key may
-- belong to a member, and the owner session cannot set another user's
-- owner_user_id), matching the 0009 collections precedent.
grant select, insert, update, delete on public.agent_identities to ingest_runtime;
grant execute on function public.app_agent_identity_id_for_key() to authenticated;

-- Anonymous callers may issue the query; no policy grants them a row, so the
-- row set is always empty (the items/changesets pattern, minus the policy).
-- State it rather than relying on a missing grant that would answer with a
-- permission error instead of an empty set.
grant select on public.agent_identities to anon;

-- Remove implicit PUBLIC execution before granting narrowly.
revoke all on function public.app_agent_identity_id_for_key() from public;
revoke all on function public.agent_identities_soft_delete_refs() from public;
revoke all on function public.items_agent_identity_attach() from public;
revoke all on function public.items_agent_identity_guard() from public;
revoke all on function public.collections_agent_identity_guard() from public;

-- ---------------------------------------------------------------------------
-- Ownership of SECURITY DEFINER functions (0001/0009 pattern)
--
--  FORCE ROW LEVEL SECURITY applies to table owners too, so a definer function
--  owned by the migration role would still be filtered. ingest_runtime is the
--  designated BYPASSRLS worker; move every definer function to it. The
--  migration role must be a member (bootstrap grants this).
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