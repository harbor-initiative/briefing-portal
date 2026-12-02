-- ============================================================================
-- 0009: modernization data contracts
--
--  Additive and re-runnable. Existing tables and rows keep their current
--  behaviour: every item is classified `legacy` until a validated semantic
--  document says otherwise, and every existing changeset reports an empty
--  block inventory.
--
--  New surfaces:
--    * collections / collection_items  — saved query plus ordered pins.
--    * annotations                     — block-level highlights and notes.
--    * user_preferences                — material, theme, motion, index,
--                                        reader settings (one row per user).
--    * agent_key_action_policies       — per-key approval matrix.
--    * approval_requests               — idempotent, single-consumer asks.
--    * items.content_kind / schema_version and changesets.blocks.
--
--  The approval matrix never widens an agent key: a policy of `auto` still
--  requires the scope the pre-0009 gate required. A missing policy row keeps
--  the exact old scope-derived behaviour.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- Item content classification
--
--  Existing rows are legacy by default. A semantic document must carry a
--  positive schema version and cannot be interactive; interactive artifacts
--  stay on the isolated path and are never semantic.
-- ---------------------------------------------------------------------------
alter table public.items
  add column if not exists content_kind text not null default 'legacy';
alter table public.items
  add column if not exists schema_version integer;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'items_content_kind_check'
      and conrelid = 'public.items'::regclass
  ) then
    alter table public.items
      add constraint items_content_kind_check
      check (content_kind in ('legacy', 'semantic', 'interactive'));
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'items_schema_version_check'
      and conrelid = 'public.items'::regclass
  ) then
    alter table public.items
      add constraint items_schema_version_check
      check (schema_version is null or schema_version > 0);
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'items_semantic_content_check'
      and conrelid = 'public.items'::regclass
  ) then
    alter table public.items
      add constraint items_semantic_content_check
      check (
        content_kind <> 'semantic'
        or (interactive = false and schema_version is not null)
      );
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'items_interactive_content_check'
      and conrelid = 'public.items'::regclass
  ) then
    alter table public.items
      add constraint items_interactive_content_check
      check (content_kind <> 'interactive' or interactive = true);
  end if;
end
$$;

comment on column public.items.content_kind is
  '0009: legacy | semantic | interactive. Existing and imported HTML defaults to legacy.';
comment on column public.items.schema_version is
  '0009: validated semantic document schema version; null on the legacy path.';

create index if not exists items_content_kind_idx
  on public.items (content_kind, published_at desc)
  where content_kind <> 'legacy';

-- ---------------------------------------------------------------------------
-- Block inventory for orphan detection
--
--  An annotation anchors to the changeset it was written against. The current
--  block IDs live on that changeset as a JSON array of strings, so an
--  annotation is orphaned when its block_id is absent from the item's current
--  changeset.blocks. Existing changesets safely report [].
-- ---------------------------------------------------------------------------
alter table public.changesets
  add column if not exists blocks jsonb not null default '[]'::jsonb;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'changesets_blocks_check'
      and conrelid = 'public.changesets'::regclass
  ) then
    alter table public.changesets
      add constraint changesets_blocks_check
      check (jsonb_typeof(blocks) = 'array');
  end if;
end
$$;

comment on column public.changesets.blocks is
  '0009: array of block-ID strings for this version; used for annotation orphan detection.';

create index if not exists changesets_blocks_idx
  on public.changesets using gin (blocks);

-- ---------------------------------------------------------------------------
-- Collections: hybrid saved query plus ordered pins
-- ---------------------------------------------------------------------------
create table if not exists public.collections (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default public.app_uid()
    references public.users (id) on delete cascade,
  name text not null
    check (length(btrim(name)) between 1 and 200),
  description text not null default '',
  visibility text not null default 'private'
    check (visibility in ('private', 'members')),
  query jsonb not null default '{}'::jsonb
    check (jsonb_typeof(query) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table public.collections is
  '0009: member-owned saved query plus pins. Private by default; members visibility exposes only the collection, never a public link.';
comment on column public.collections.owner_id is
  '0009: owning active member; defaults to the request user.';
comment on column public.collections.query is
  '0009: saved index query object; pins and ordering live in collection_items.';

create index if not exists collections_owner_idx
  on public.collections (owner_id, created_at desc);
create index if not exists collections_shared_idx
  on public.collections (created_at desc)
  where visibility = 'members';

create table if not exists public.collection_items (
  collection_id uuid not null references public.collections (id) on delete cascade,
  item_id uuid not null references public.items (id) on delete cascade,
  position integer not null default 0 check (position >= 0),
  pinned boolean not null default false,
  created_at timestamptz not null default now(),
  primary key (collection_id, item_id)
);

comment on table public.collection_items is
  '0009: ordered pins in a collection. Deleting a collection or item removes the pin, never the item.';

create index if not exists collection_items_order_idx
  on public.collection_items (collection_id, pinned desc, position, created_at);
create index if not exists collection_items_item_idx
  on public.collection_items (item_id);

-- ---------------------------------------------------------------------------
-- Annotations: block-level highlight or note
-- ---------------------------------------------------------------------------
create table if not exists public.annotations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (id) on delete cascade,
  item_id uuid not null references public.items (id) on delete cascade,
  changeset_id uuid not null references public.changesets (id) on delete cascade,
  block_id text not null
    check (length(btrim(block_id)) between 1 and 255),
  kind text not null default 'highlight'
    check (kind in ('highlight', 'note')),
  body text not null default ''
    check (kind <> 'note' or length(btrim(body)) > 0),
  visibility text not null default 'private'
    check (visibility in ('private', 'members')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table public.annotations is
  '0009: block-anchored highlight/note. Private by default; members visibility is opt-in per annotation and only valid on semantic documents.';
comment on column public.annotations.changeset_id is
  '0009: the document version the block belongs to; never silently moved.';
comment on column public.annotations.block_id is
  '0009: stable data-block-id from the semantic document.';

create index if not exists annotations_user_idx
  on public.annotations (user_id, created_at desc);
create index if not exists annotations_item_block_idx
  on public.annotations (item_id, block_id);
create index if not exists annotations_changeset_idx
  on public.annotations (changeset_id);
create index if not exists annotations_shared_idx
  on public.annotations (item_id, created_at desc)
  where visibility = 'members';

-- ---------------------------------------------------------------------------
-- Per-user preferences
-- ---------------------------------------------------------------------------
create table if not exists public.user_preferences (
  user_id uuid primary key references public.users (id) on delete cascade,
  material text
    check (material is null or length(btrim(material)) between 1 and 64),
  theme text not null default 'system'
    check (theme in ('light', 'dark', 'system')),
  motion text not null default 'system'
    check (motion in ('system', 'reduced', 'full')),
  index_sort text not null default 'newest'
    check (index_sort in ('newest', 'oldest', 'title', 'recently-read')),
  reader_scale real not null default 1.0
    check (reader_scale between 0.75 and 2.5),
  reader_mode text not null default 'original'
    check (reader_mode in ('original', 'reader')),
  default_collection_filter uuid
    references public.collections (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table public.user_preferences is
  '0009: one row per member. The database is the cross-device source of truth; material is nullable so setup remains the instance default.';

-- ---------------------------------------------------------------------------
-- Per-key approval matrix
--
--  One row per key. A missing row means "keep the pre-0009 scope behaviour":
--  create_draft/update need `content`, publish needs `publish`, share and
--  external need `share`, interactive needs `interactive`. A row may narrow
--  that with `ask` or `blocked`; `auto` never removes the scope requirement.
-- ---------------------------------------------------------------------------
create table if not exists public.agent_key_action_policies (
  agent_key_id uuid primary key references public.agent_keys (id) on delete cascade,
  create_draft text not null default 'auto'
    check (create_draft in ('auto', 'ask', 'blocked')),
  "update" text not null default 'auto'
    check ("update" in ('auto', 'ask', 'blocked')),
  publish text not null default 'auto'
    check (publish in ('auto', 'ask', 'blocked')),
  share text not null default 'auto'
    check (share in ('auto', 'ask', 'blocked')),
  interactive text not null default 'auto'
    check (interactive in ('auto', 'ask', 'blocked')),
  external text not null default 'auto'
    check (external in ('auto', 'ask', 'blocked')),
  updated_by uuid default public.app_uid()
    references public.users (id) on delete set null,
  updated_at timestamptz not null default now()
);

comment on table public.agent_key_action_policies is
  '0009: per-key action matrix. Missing row inherits the old scope-derived policy; auto still requires the corresponding scope.';
comment on column public.agent_key_action_policies."update" is
  '0009: updating existing content. Quoted because update is a SQL keyword.';
comment on column public.agent_key_action_policies.external is
  '0009: external/share-link effects; keeps the existing share-scope requirement.';

-- ---------------------------------------------------------------------------
-- Approval requests
-- ---------------------------------------------------------------------------
create table if not exists public.approval_requests (
  id uuid primary key default gen_random_uuid(),
  agent_key_id uuid not null references public.agent_keys (id) on delete cascade,
  action text not null
    check (action in (
      'create_draft', 'update', 'publish', 'share', 'interactive', 'external'
    )),
  resource_type text not null
    check (length(btrim(resource_type)) between 1 and 64),
  resource_id uuid not null,
  payload_hash text not null
    check (payload_hash ~ '^[0-9a-fA-F]{64}$'),
  status text not null default 'pending'
    check (status in ('pending', 'approved', 'denied', 'cancelled', 'expired')),
  requested_at timestamptz not null default now(),
  decided_at timestamptz,
  decided_by uuid references public.users (id) on delete set null,
  reason text,
  expires_at timestamptz,
  consumed_at timestamptz,
  consumed_by uuid references public.agent_keys (id) on delete set null
);

comment on table public.approval_requests is
  '0009: an `ask` action performs no side effect until approved. Pending requests are unique per key/action/resource/payload and are claimed once via consumed_at.';
comment on column public.approval_requests.payload_hash is
  '0009: sha256 of the proposed effect; prevents approving a changed payload.';
comment on column public.approval_requests.consumed_at is
  '0009: set exactly once by the atomic consume helper; approved requests are single-consumer.';
comment on column public.approval_requests.consumed_by is
  '0009: agent key that claimed the approved request.';

create unique index if not exists approval_requests_pending_unique
  on public.approval_requests (
    agent_key_id, action, resource_type, resource_id, payload_hash
  )
  where status = 'pending';

create index if not exists approval_requests_agent_idx
  on public.approval_requests (agent_key_id, requested_at desc);
create index if not exists approval_requests_status_idx
  on public.approval_requests (status, requested_at desc);
create index if not exists approval_requests_resource_idx
  on public.approval_requests (resource_type, resource_id);
create index if not exists approval_requests_pending_expiry_idx
  on public.approval_requests (expires_at)
  where status = 'pending';

-- ---------------------------------------------------------------------------
-- Timestamps and integrity triggers
-- ---------------------------------------------------------------------------
create or replace function public.app_touch_updated_at() returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  new.updated_at := now();
  return new;
end
$$;

drop trigger if exists collections_touch_updated_at on public.collections;
create trigger collections_touch_updated_at
  before update on public.collections
  for each row execute function public.app_touch_updated_at();

drop trigger if exists annotations_touch_updated_at on public.annotations;
create trigger annotations_touch_updated_at
  before update on public.annotations
  for each row execute function public.app_touch_updated_at();

drop trigger if exists user_preferences_touch_updated_at on public.user_preferences;
create trigger user_preferences_touch_updated_at
  before update on public.user_preferences
  for each row execute function public.app_touch_updated_at();

drop trigger if exists agent_key_action_policies_touch_updated_at
  on public.agent_key_action_policies;
create trigger agent_key_action_policies_touch_updated_at
  before update on public.agent_key_action_policies
  for each row execute function public.app_touch_updated_at();

-- An annotation's changeset must belong to the same item, and only validated
-- semantic documents accept annotations. When a block inventory is present,
-- the anchored block must be in it. Error rather than silently dropping.
create or replace function public.annotations_changeset_check() returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if not exists (
    select 1 from public.items i
    where i.id = new.item_id
      and i.content_kind = 'semantic'
      and i.tombstoned_at is null
  ) then
    raise exception 'annotations require a non-tombstoned semantic item'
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

drop trigger if exists annotations_changeset_check_trigger on public.annotations;
create trigger annotations_changeset_check_trigger
  before insert or update of item_id, changeset_id, block_id
  on public.annotations
  for each row execute function public.annotations_changeset_check();

-- Approval identity and consumption are immutable; terminal states do not
-- change. The atomic consume helper sets consumed_at exactly once.
create or replace function public.approval_requests_guard() returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'UPDATE' then
    if new.agent_key_id is distinct from old.agent_key_id
       or new.action is distinct from old.action
       or new.resource_type is distinct from old.resource_type
       or new.resource_id is distinct from old.resource_id
       or new.payload_hash is distinct from old.payload_hash
       or new.requested_at is distinct from old.requested_at then
      raise exception 'approval request identity is immutable'
        using errcode = '23514';
    end if;

    if old.status <> 'pending' and new.status is distinct from old.status then
      raise exception 'approval request status is terminal'
        using errcode = '23514';
    end if;

    if old.consumed_at is not null
       and (new.consumed_at is distinct from old.consumed_at
            or new.consumed_by is distinct from old.consumed_by) then
      raise exception 'approval request was already consumed'
        using errcode = '23514';
    end if;
  end if;

  if new.consumed_at is not null and new.status <> 'approved' then
    raise exception 'only an approved request can be consumed'
      using errcode = '23514';
  end if;

  return new;
end
$$;

drop trigger if exists approval_requests_guard_trigger on public.approval_requests;
create trigger approval_requests_guard_trigger
  before insert or update on public.approval_requests
  for each row execute function public.approval_requests_guard();

-- Owner moderation keeps an audit record even when the author row is removed.
create or replace function public.annotations_audit_delete() returns trigger
language plpgsql security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_actor uuid := public.app_uid();
begin
  insert into public.access_log (item_id, actor_id, action, via, detail)
  values (
    case
      when old.item_id is not null
       and exists (select 1 from public.items i where i.id = old.item_id)
      then old.item_id
      else null
    end,
    case
      when v_actor is not null
       and exists (select 1 from public.users u where u.id = v_actor)
      then v_actor
      else null
    end,
    'annotation_remove',
    'app',
    jsonb_build_object(
      'annotation_id', old.id,
      'author_id', old.user_id,
      'kind', old.kind,
      'visibility', old.visibility,
      'block_id', old.block_id,
      'changeset_id', old.changeset_id,
      'item_id', old.item_id
    )
  );
  return old;
end
$$;

drop trigger if exists annotations_audit_delete_trigger on public.annotations;
create trigger annotations_audit_delete_trigger
  after delete on public.annotations
  for each row execute function public.annotations_audit_delete();

-- ---------------------------------------------------------------------------
-- Access helpers
-- ---------------------------------------------------------------------------
-- Annotations are only for validated semantic documents the caller can read.
create or replace function public.app_can_annotate_item(p_item_id uuid)
returns boolean
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select exists (
    select 1 from public.items i
    where i.id = p_item_id
      and i.content_kind = 'semantic'
      and i.tombstoned_at is null
      and public.app_is_member()
      and public.app_can_read_item(i.id)
  )
$$;

comment on function public.app_can_annotate_item(uuid) is
  '0009: active member, readable item, semantic non-tombstoned content.';

-- Display name for shared attribution without opening the users table. Self is
-- always allowed; another user is only resolvable through a members-visible
-- collection or a members-visible annotation on an item the caller can read.
-- A member without a name gets the stable label 'Member'; emails are never
-- disclosed through shared collections or annotations.
create or replace function public.app_member_display_name(p_user_id uuid)
returns text
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce(nullif(btrim(u.name), ''), 'Member')
    from public.users u
   where u.id = p_user_id
     and u.status = 'active'
     and (
       u.id = public.app_uid()
       or (
         public.app_is_member()
         and (
           exists (
             select 1 from public.collections c
             where c.owner_id = u.id
               and c.visibility = 'members'
           )
           or exists (
             select 1 from public.annotations a
             where a.user_id = u.id
               and a.visibility = 'members'
               and public.app_can_read_item(a.item_id)
           )
         )
       )
     )
$$;

comment on function public.app_member_display_name(uuid) is
  '0009: non-email display attribution for self or a member with visible shared content; never a directory lookup.';

-- Effective policy for a key: scope requirements are applied first, then the
-- optional row. A missing row returns the old scope-derived `auto`/`blocked`.
create or replace function public.app_agent_action_policy(
  p_agent_key_id uuid,
  p_action text
) returns text
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select case
    when not (
      public.app_is_owner()
      or p_agent_key_id = public.app_agent_key_id()
    ) then 'blocked'
    when k.id is null then 'blocked'
    when p_action is null
      or p_action not in (
        'create_draft', 'update', 'publish', 'share', 'interactive', 'external'
      ) then 'blocked'
    when p_action in ('create_draft', 'update')
      and not ('content' = any (k.scopes)) then 'blocked'
    when p_action = 'publish'
      and not ('publish' = any (k.scopes)) then 'blocked'
    when p_action in ('share', 'external')
      and not ('share' = any (k.scopes)) then 'blocked'
    when p_action = 'interactive'
      and not ('interactive' = any (k.scopes)) then 'blocked'
    else coalesce(
      case p_action
        when 'create_draft' then ap.create_draft
        when 'update' then ap."update"
        when 'publish' then ap.publish
        when 'share' then ap.share
        when 'interactive' then ap.interactive
        when 'external' then ap.external
      end,
      'auto'
    )
  end
  from (select 1) as one
  left join (
    select k.id, k.scopes
      from public.agent_keys k
     where k.id = p_agent_key_id
       and k.revoked_at is null
       and (k.expires_at is null or k.expires_at > now())
  ) as k on true
  left join public.agent_key_action_policies ap
    on ap.agent_key_id = k.id
$$;

create or replace function public.app_agent_action_policy(p_action text)
returns text
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select public.app_agent_action_policy(public.app_agent_key_id(), p_action)
$$;

create or replace function public.app_agent_can_act(p_action text)
returns boolean
language sql stable security definer
set search_path = pg_catalog, public, pg_temp
as $$
  select public.app_agent_action_policy(p_action) = 'auto'
$$;

comment on function public.app_agent_action_policy(uuid, text) is
  '0009: effective auto/ask/blocked; scope requirements still apply, so auto never widens a key.';
comment on function public.app_agent_action_policy(text) is
  '0009: effective policy for the current agent key.';

-- ---------------------------------------------------------------------------
-- Approval lifecycle
-- ---------------------------------------------------------------------------
create or replace function public.app_approval_log(
  p_id uuid,
  p_action text,
  p_via text,
  p_reason text
) returns void
language sql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
  insert into public.access_log (
    item_id, actor_id, agent_key_id, action, via, detail
  )
  select
    case
      when r.resource_type = 'item'
       and exists (select 1 from public.items i where i.id = r.resource_id)
      then r.resource_id
      else null
    end,
    public.app_uid(),
    case when p_via = 'agent' then public.app_agent_key_id() else null end,
    p_action,
    p_via,
    jsonb_build_object(
      'approval_request_id', r.id,
      'approval_action', r.action,
      'resource_type', r.resource_type,
      'resource_id', r.resource_id,
      'status', r.status,
      'reason', p_reason
    )
  from public.approval_requests r
  where r.id = p_id
$$;

comment on function public.app_approval_log(uuid, text, text, text) is
  '0009: internal audit writer for approval decisions and consumption.';

create or replace function public.app_create_approval_request(
  p_action text,
  p_resource_type text,
  p_resource_id uuid,
  p_payload_hash text,
  p_expires_at timestamptz default null
) returns public.approval_requests
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_row public.approval_requests%rowtype;
  v_resource_type text := btrim(coalesce(p_resource_type, ''));
  v_payload_hash text := lower(coalesce(p_payload_hash, ''));
begin
  if not public.app_agent_is_valid() then
    raise exception 'agent key is not live' using errcode = '42501';
  end if;
  if p_action is null or p_action not in (
    'create_draft', 'update', 'publish', 'share', 'interactive', 'external'
  ) then
    raise exception 'unknown approval action' using errcode = '22023';
  end if;
  if length(v_resource_type) = 0 or length(v_resource_type) > 64 then
    raise exception 'invalid approval resource type' using errcode = '22023';
  end if;
  if p_resource_id is null then
    raise exception 'approval resource id is required' using errcode = '22023';
  end if;
  if v_payload_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'approval payload hash must be 64 hex characters'
      using errcode = '22023';
  end if;
  if p_expires_at is not null and p_expires_at <= now() then
    raise exception 'approval expiry must be in the future' using errcode = '22023';
  end if;
  if public.app_agent_action_policy(p_action) <> 'ask' then
    raise exception 'action % does not require approval', p_action
      using errcode = '42501';
  end if;

  -- A stale pending request must not block a fresh ask.
  update public.approval_requests
     set status = 'expired',
         decided_at = coalesce(decided_at, now())
   where agent_key_id = public.app_agent_key_id()
     and action = p_action
     and resource_type = v_resource_type
     and resource_id = p_resource_id
     and payload_hash = v_payload_hash
     and status = 'pending'
     and expires_at is not null
     and expires_at <= now();

  insert into public.approval_requests (
    agent_key_id, action, resource_type, resource_id, payload_hash,
    status, expires_at
  )
  values (
    public.app_agent_key_id(), p_action, v_resource_type, p_resource_id,
    v_payload_hash, 'pending', p_expires_at
  )
  on conflict (agent_key_id, action, resource_type, resource_id, payload_hash)
    where status = 'pending'
    do nothing;

  select * into v_row
    from public.approval_requests
   where agent_key_id = public.app_agent_key_id()
     and action = p_action
     and resource_type = v_resource_type
     and resource_id = p_resource_id
     and payload_hash = v_payload_hash
     and status = 'pending'
   order by requested_at desc
   limit 1;

  if v_row.id is null then
    raise exception 'approval request could not be reserved'
      using errcode = '40001';
  end if;

  return v_row;
end
$$;

comment on function public.app_create_approval_request(text, text, uuid, text, timestamptz) is
  '0009: idempotent pending ask; only an `ask` action can create one.';

create or replace function public.app_decide_approval_request(
  p_id uuid,
  p_decision text,
  p_reason text default null
) returns text
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_row public.approval_requests%rowtype;
begin
  if not public.app_is_owner() then
    raise exception 'not permitted' using errcode = '42501';
  end if;
  if p_decision is null or p_decision not in ('approved', 'denied') then
    raise exception 'decision must be approved or denied' using errcode = '22023';
  end if;

  select * into v_row
    from public.approval_requests
   where id = p_id
   for update;

  if not found then
    raise exception 'approval request not found' using errcode = 'P0002';
  end if;

  if v_row.status = 'pending'
     and v_row.expires_at is not null
     and v_row.expires_at <= now() then
    update public.approval_requests
       set status = 'expired',
           decided_at = now(),
           decided_by = public.app_uid(),
           reason = coalesce(p_reason, reason)
     where id = p_id;
    perform public.app_approval_log(p_id, 'approval_expired', 'app', p_reason);
    return 'expired';
  end if;

  -- Idempotent: a terminal request is returned unchanged.
  if v_row.status <> 'pending' then
    return v_row.status;
  end if;

  update public.approval_requests
     set status = p_decision,
         decided_at = now(),
         decided_by = public.app_uid(),
         reason = coalesce(p_reason, reason)
   where id = p_id;

  perform public.app_approval_log(p_id, 'approval_' || p_decision, 'app', p_reason);
  return p_decision;
end
$$;

comment on function public.app_decide_approval_request(uuid, text, text) is
  '0009: owner-only approve/deny. Terminal requests are returned unchanged; members cannot self-approve.';

create or replace function public.app_cancel_approval_request(
  p_id uuid,
  p_reason text default null
) returns text
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_row public.approval_requests%rowtype;
  v_owner boolean := public.app_is_owner();
begin
  select * into v_row
    from public.approval_requests
   where id = p_id
   for update;

  if not found then
    raise exception 'approval request not found' using errcode = 'P0002';
  end if;

  if not (
    v_owner
    or (
      public.app_agent_is_valid()
      and v_row.agent_key_id = public.app_agent_key_id()
    )
  ) then
    raise exception 'not permitted' using errcode = '42501';
  end if;

  if v_row.status <> 'pending' then
    return v_row.status;
  end if;

  update public.approval_requests
     set status = 'cancelled',
         decided_at = now(),
         decided_by = case when v_owner then public.app_uid() else null end,
         reason = coalesce(p_reason, reason)
   where id = p_id;

  perform public.app_approval_log(
    p_id,
    'approval_cancelled',
    case when v_owner then 'app' else 'agent' end,
    p_reason
  );
  return 'cancelled';
end
$$;

comment on function public.app_cancel_approval_request(uuid, text) is
  '0009: requester key may cancel its own pending ask; owner may cancel any pending ask.';

create or replace function public.app_consume_approval_request(p_id uuid)
returns boolean
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_id uuid;
begin
  if not public.app_agent_is_valid() then
    return false;
  end if;

  -- The WHERE clause is the single-consumer claim: only one update can see
  -- consumed_at is null.
  update public.approval_requests
     set consumed_at = now(),
         consumed_by = public.app_agent_key_id()
   where id = p_id
     and agent_key_id = public.app_agent_key_id()
     and status = 'approved'
     and consumed_at is null
     and (expires_at is null or expires_at > now())
  returning id into v_id;

  if v_id is null then
    return false;
  end if;

  perform public.app_approval_log(v_id, 'approval_consumed', 'agent', null);
  return true;
end
$$;

comment on function public.app_consume_approval_request(uuid) is
  '0009: atomic single-consumer claim of an approved request; false when already consumed, expired or not the caller''s.';

create or replace function public.app_expire_approval_requests()
returns integer
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_count integer;
begin
  update public.approval_requests
     set status = 'expired',
         decided_at = coalesce(decided_at, now())
   where status = 'pending'
     and expires_at is not null
     and expires_at <= now();
  get diagnostics v_count = row_count;
  return v_count;
end
$$;

comment on function public.app_expire_approval_requests() is
  '0009: cron-safe pending expiry; approved requests are untouched.';

-- ---------------------------------------------------------------------------
-- Row level security
-- ---------------------------------------------------------------------------
alter table public.collections enable row level security;
alter table public.collections force row level security;
alter table public.collection_items enable row level security;
alter table public.collection_items force row level security;
alter table public.annotations enable row level security;
alter table public.annotations force row level security;
alter table public.user_preferences enable row level security;
alter table public.user_preferences force row level security;
alter table public.agent_key_action_policies enable row level security;
alter table public.agent_key_action_policies force row level security;
alter table public.approval_requests enable row level security;
alter table public.approval_requests force row level security;

-- Collections: own rows plus explicitly members-visible rows. No owner
-- override and no anonymous/public read.
drop policy if exists collections_select on public.collections;
create policy collections_select on public.collections
  for select to authenticated
  using (
    public.app_is_member()
    and (
      owner_id = public.app_uid()
      or visibility = 'members'
    )
  );

drop policy if exists collections_own_insert on public.collections;
create policy collections_own_insert on public.collections
  for insert to authenticated
  with check (
    public.app_is_member()
    and owner_id = public.app_uid()
  );

drop policy if exists collections_own_update on public.collections;
create policy collections_own_update on public.collections
  for update to authenticated
  using (
    public.app_is_member()
    and owner_id = public.app_uid()
  )
  with check (
    public.app_is_member()
    and owner_id = public.app_uid()
  );

drop policy if exists collections_own_delete on public.collections;
create policy collections_own_delete on public.collections
  for delete to authenticated
  using (
    public.app_is_member()
    and owner_id = public.app_uid()
  );

-- Pins: only through a visible collection; a shared collection exposes only
-- pins whose item the viewer can read. Writes belong to the collection owner.
drop policy if exists collection_items_select on public.collection_items;
create policy collection_items_select on public.collection_items
  for select to authenticated
  using (
    exists (
      select 1
        from public.collections c
       where c.id = collection_items.collection_id
         and public.app_is_member()
         and (
           c.owner_id = public.app_uid()
           or (
             c.visibility = 'members'
             and public.app_can_read_item(collection_items.item_id)
           )
         )
    )
  );

drop policy if exists collection_items_own_insert on public.collection_items;
create policy collection_items_own_insert on public.collection_items
  for insert to authenticated
  with check (
    exists (
      select 1
        from public.collections c
       where c.id = collection_items.collection_id
         and c.owner_id = public.app_uid()
         and public.app_is_member()
    )
    and public.app_can_read_item(item_id)
  );

drop policy if exists collection_items_own_update on public.collection_items;
create policy collection_items_own_update on public.collection_items
  for update to authenticated
  using (
    exists (
      select 1
        from public.collections c
       where c.id = collection_items.collection_id
         and c.owner_id = public.app_uid()
         and public.app_is_member()
    )
  )
  with check (
    exists (
      select 1
        from public.collections c
       where c.id = collection_items.collection_id
         and c.owner_id = public.app_uid()
         and public.app_is_member()
    )
    and public.app_can_read_item(item_id)
  );

drop policy if exists collection_items_own_delete on public.collection_items;
create policy collection_items_own_delete on public.collection_items
  for delete to authenticated
  using (
    exists (
      select 1
        from public.collections c
       where c.id = collection_items.collection_id
         and c.owner_id = public.app_uid()
         and public.app_is_member()
    )
  );

-- Annotations: author owns the row; shared rows are readable by active
-- members who can read the item. Owners moderate shared rows only, so private
-- notes stay private from the owner.
drop policy if exists annotations_own_all on public.annotations;
create policy annotations_own_all on public.annotations
  for all to authenticated
  using (
    public.app_is_member()
    and user_id = public.app_uid()
  )
  with check (
    public.app_is_member()
    and user_id = public.app_uid()
    and public.app_can_annotate_item(item_id)
  );

drop policy if exists annotations_shared_select on public.annotations;
create policy annotations_shared_select on public.annotations
  for select to authenticated
  using (
    public.app_is_member()
    and visibility = 'members'
    and public.app_can_read_item(item_id)
  );

drop policy if exists annotations_owner_select on public.annotations;
create policy annotations_owner_select on public.annotations
  for select to authenticated
  using (
    public.app_is_owner()
    and visibility = 'members'
  );

drop policy if exists annotations_owner_update on public.annotations;
create policy annotations_owner_update on public.annotations
  for update to authenticated
  using (
    public.app_is_owner()
    and visibility = 'members'
  )
  with check (
    public.app_is_owner()
    and visibility = 'members'
  );

drop policy if exists annotations_owner_delete on public.annotations;
create policy annotations_owner_delete on public.annotations
  for delete to authenticated
  using (
    public.app_is_owner()
    and visibility = 'members'
  );

-- Preferences: strictly own row, including for the owner.
drop policy if exists user_preferences_own_all on public.user_preferences;
create policy user_preferences_own_all on public.user_preferences
  for all to authenticated
  using (
    public.app_is_member()
    and user_id = public.app_uid()
  )
  with check (
    public.app_is_member()
    and user_id = public.app_uid()
  );

-- Action matrix: owner configures; a key sees only its own row.
drop policy if exists agent_key_action_policies_owner_all
  on public.agent_key_action_policies;
create policy agent_key_action_policies_owner_all
  on public.agent_key_action_policies
  for all to authenticated
  using (public.app_is_owner())
  with check (public.app_is_owner());

drop policy if exists agent_key_action_policies_agent_select
  on public.agent_key_action_policies;
create policy agent_key_action_policies_agent_select
  on public.agent_key_action_policies
  for select to authenticated
  using (
    public.app_agent_is_valid()
    and agent_key_id = public.app_agent_key_id()
  );

-- Approvals: owner decides, a key sees and opens only its own asks. Keys
-- cannot update or delete; decisions and consumption go through the helpers.
drop policy if exists approval_requests_owner_all on public.approval_requests;
create policy approval_requests_owner_all on public.approval_requests
  for all to authenticated
  using (public.app_is_owner())
  with check (public.app_is_owner());

drop policy if exists approval_requests_agent_select on public.approval_requests;
create policy approval_requests_agent_select on public.approval_requests
  for select to authenticated
  using (
    public.app_agent_is_valid()
    and agent_key_id = public.app_agent_key_id()
  );

drop policy if exists approval_requests_agent_insert on public.approval_requests;
create policy approval_requests_agent_insert on public.approval_requests
  for insert to authenticated
  with check (
    public.app_agent_is_valid()
    and agent_key_id = public.app_agent_key_id()
    and status = 'pending'
    and public.app_agent_action_policy(action) = 'ask'
  );

-- ---------------------------------------------------------------------------
-- Privileges
--
--  New tables get request-role privileges only where RLS can scope them. No
--  anonymous grant: none of these surfaces is public.
-- ---------------------------------------------------------------------------
grant select, insert, update, delete on public.collections,
  public.collection_items, public.annotations, public.user_preferences,
  public.agent_key_action_policies, public.approval_requests
  to authenticated;

grant select, insert, update, delete on public.collections,
  public.collection_items, public.annotations, public.user_preferences,
  public.agent_key_action_policies, public.approval_requests
  to ingest_runtime;

-- None of these surfaces is public. State it rather than relying on absence.
revoke all on public.collections, public.collection_items,
  public.annotations, public.user_preferences,
  public.agent_key_action_policies, public.approval_requests
  from anon;

-- Remove implicit PUBLIC execute before granting narrowly.
revoke all on function public.app_touch_updated_at() from public;
revoke all on function public.annotations_changeset_check() from public;
revoke all on function public.approval_requests_guard() from public;
revoke all on function public.annotations_audit_delete() from public;
revoke all on function public.app_can_annotate_item(uuid) from public;
revoke all on function public.app_member_display_name(uuid) from public;
revoke all on function public.app_agent_action_policy(uuid, text) from public;
revoke all on function public.app_agent_action_policy(text) from public;
revoke all on function public.app_agent_can_act(text) from public;
revoke all on function public.app_approval_log(uuid, text, text, text) from public;
revoke all on function public.app_create_approval_request(text, text, uuid, text, timestamptz) from public;
revoke all on function public.app_decide_approval_request(uuid, text, text) from public;
revoke all on function public.app_cancel_approval_request(uuid, text) from public;
revoke all on function public.app_consume_approval_request(uuid) from public;
revoke all on function public.app_expire_approval_requests() from public;

grant execute on function public.app_can_annotate_item(uuid) to authenticated;
grant execute on function public.app_member_display_name(uuid) to authenticated;
grant execute on function public.app_agent_action_policy(uuid, text) to authenticated;
grant execute on function public.app_agent_action_policy(text) to authenticated;
grant execute on function public.app_agent_can_act(text) to authenticated;
grant execute on function public.app_create_approval_request(text, text, uuid, text, timestamptz) to authenticated;
grant execute on function public.app_decide_approval_request(uuid, text, text) to authenticated;
grant execute on function public.app_cancel_approval_request(uuid, text) to authenticated;
grant execute on function public.app_consume_approval_request(uuid) to authenticated;
grant execute on function public.app_expire_approval_requests() to authenticated;

grant execute on function public.app_touch_updated_at() to ingest_runtime;
grant execute on function public.annotations_changeset_check() to ingest_runtime;
grant execute on function public.approval_requests_guard() to ingest_runtime;
grant execute on function public.annotations_audit_delete() to ingest_runtime;
grant execute on function public.app_can_annotate_item(uuid) to ingest_runtime;
grant execute on function public.app_member_display_name(uuid) to ingest_runtime;
grant execute on function public.app_agent_action_policy(uuid, text) to ingest_runtime;
grant execute on function public.app_agent_action_policy(text) to ingest_runtime;
grant execute on function public.app_agent_can_act(text) to ingest_runtime;
grant execute on function public.app_approval_log(uuid, text, text, text) to ingest_runtime;
grant execute on function public.app_create_approval_request(text, text, uuid, text, timestamptz) to ingest_runtime;
grant execute on function public.app_decide_approval_request(uuid, text, text) to ingest_runtime;
grant execute on function public.app_cancel_approval_request(uuid, text) to ingest_runtime;
grant execute on function public.app_consume_approval_request(uuid) to ingest_runtime;
grant execute on function public.app_expire_approval_requests() to ingest_runtime;

-- ---------------------------------------------------------------------------
-- Normalise SECURITY DEFINER search_path and ownership
--
--  Owned by the BYPASSRLS worker so FORCE ROW LEVEL SECURITY does not filter
--  the definer path. Mirrors the 0002 normalisation for the new functions.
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
