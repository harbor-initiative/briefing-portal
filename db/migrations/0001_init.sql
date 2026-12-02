-- ============================================================================
--  brief-portal — initial target schema
--
--  Apply with a role that can create in schema public and is a member of
--  ingest_runtime (the SECURITY DEFINER functions are owned by that role so
--  they can read through FORCE ROW LEVEL SECURITY; ingest_runtime is the
--  designated BYPASSRLS worker). Production roles are created manually; local
--  scratch instances use db/bootstrap.sql.
--
--  This file is idempotent: every object is created with IF NOT EXISTS /
--  CREATE OR REPLACE / DROP ... IF EXISTS, and every policy or trigger is
--  recreated. It does not seed content.
-- ============================================================================

create extension if not exists pgcrypto;
create extension if not exists pg_trgm;

-- ---------------------------------------------------------------------------
-- Request identity
-- ---------------------------------------------------------------------------
create or replace function public.app_uid() returns uuid
language sql stable
set search_path = pg_catalog, pg_temp
as $$
  select nullif(current_setting('app.user_id', true), '')::uuid
$$;

create or replace function public.app_agent_key_id() returns uuid
language sql stable
set search_path = pg_catalog, pg_temp
as $$
  select nullif(current_setting('app.agent_key_id', true), '')::uuid
$$;

-- ---------------------------------------------------------------------------
-- Auth.js standard tables
--
--  The contract requires the exact quoted table name "verificationToken" with
--  columns (identifier, token, expires), plus exact camelCase columns on the
--  other tables ("emailVerified", "providerAccountId", "sessionToken",
--  "userId"). The auto-updatable verification_token view keeps the snake_case
--  name used by the installed @auth/pg-adapter build working.
-- ---------------------------------------------------------------------------
create table if not exists public.users (
  id uuid primary key default gen_random_uuid(),
  name text,
  email text unique,
  "emailVerified" timestamptz,
  image text,
  is_owner boolean not null default false,
  status text not null default 'active'
    check (status in ('active', 'suspended')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists users_single_owner_idx
  on public.users ((is_owner)) where is_owner;

create table if not exists public.accounts (
  id uuid primary key default gen_random_uuid(),
  "userId" uuid not null references public.users (id) on delete cascade,
  type text not null,
  provider text not null,
  "providerAccountId" text not null,
  refresh_token text,
  access_token text,
  expires_at bigint,
  token_type text,
  scope text,
  id_token text,
  session_state text,
  unique (provider, "providerAccountId")
);
create index if not exists accounts_user_idx on public.accounts ("userId");

create table if not exists public.sessions (
  id uuid primary key default gen_random_uuid(),
  "sessionToken" text not null unique,
  "userId" uuid not null references public.users (id) on delete cascade,
  expires timestamptz not null
);
create index if not exists sessions_user_idx on public.sessions ("userId");
create index if not exists sessions_expires_idx on public.sessions (expires);

create table if not exists public."verificationToken" (
  identifier text not null,
  expires timestamptz not null,
  token text not null,
  primary key (identifier, token)
);
create index if not exists "verificationToken_expires_idx"
  on public."verificationToken" (expires);

create or replace view public.verification_token as
  select identifier, expires, token from public."verificationToken";

-- ---------------------------------------------------------------------------
-- Instance configuration, agent identity, catalogue
-- ---------------------------------------------------------------------------
-- Required keys: setup_complete, allowed_email_domain, import_allow,
-- import_deny, brand, material, content_origin, share_defaults.
create table if not exists public.instance_settings (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now(),
  updated_by uuid references public.users (id) on delete set null
);

create table if not exists public.agent_keys (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  key_hash text not null unique,
  scopes text[] not null default '{content,assets,read,inbox}',
  created_by uuid references public.users (id) on delete set null,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  expires_at timestamptz,
  revoked_at timestamptz
);
create index if not exists agent_keys_live_idx
  on public.agent_keys (created_at desc)
  where revoked_at is null;

create table if not exists public.items (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique,
  rel_path text unique,
  title text not null,
  summary text not null default '',
  type text not null default 'report',
  category text not null default '',
  tags jsonb not null default '[]'::jsonb
    check (jsonb_typeof(tags) = 'array'),
  theme text,
  interactive boolean not null default false,
  status text not null default 'draft'
    check (status in ('draft', 'published', 'archived')),
  current_changeset_id uuid,
  published_at timestamptz,
  tombstoned_at timestamptz,
  entry_path text,
  mime text,
  source_sha256 text,
  source_bytes bigint,
  source_mtime timestamptz,
  provenance jsonb not null default '{}'::jsonb
    check (jsonb_typeof(provenance) = 'object'),
  search tsvector,
  search_text text not null default '',
  created_by uuid references public.users (id) on delete set null,
  created_by_agent uuid references public.agent_keys (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.changesets (
  id uuid primary key default gen_random_uuid(),
  item_id uuid not null references public.items (id) on delete cascade,
  parent_id uuid references public.changesets (id) on delete set null,
  agent_key_id uuid references public.agent_keys (id) on delete set null,
  actor_id uuid references public.users (id) on delete set null,
  run_id text,
  model text,
  prompt_hash text,
  message text,
  pattern_slug text,
  pattern_version integer,
  -- [{path, blob_key, sha256, bytes, contentType, change}]
  files jsonb not null
    check (jsonb_typeof(files) = 'array'),
  git_commit text,
  git_status text not null default 'pending'
    check (git_status in ('pending', 'committed', 'failed')),
  created_at timestamptz not null default now()
);

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'items_current_changeset_id_fkey'
      and conrelid = 'public.items'::regclass
  ) then
    alter table public.items
      add constraint items_current_changeset_id_fkey
      foreign key (current_changeset_id)
      references public.changesets (id)
      on delete set null;
  end if;
end
$$;

create table if not exists public.share_links (
  id uuid primary key default gen_random_uuid(),
  item_id uuid not null references public.items (id) on delete cascade,
  token_hash text not null unique,           -- sha256(token); plaintext never stored
  scope text not null default 'item'
    check (scope in ('item')),
  expires_at timestamptz,
  single_use boolean not null default false,
  used_at timestamptz,
  access_count integer not null default 0,
  last_access_at timestamptz,
  revoked_at timestamptz,
  created_by uuid references public.users (id) on delete set null,
  created_by_agent uuid references public.agent_keys (id) on delete set null,
  created_at timestamptz not null default now()
);

create table if not exists public.content_tokens (
  id uuid primary key default gen_random_uuid(),
  token_hash text not null unique,
  item_id uuid not null references public.items (id) on delete cascade,
  changeset_id uuid not null references public.changesets (id) on delete cascade,
  share_id uuid references public.share_links (id) on delete cascade,
  mode text not null check (mode in ('static', 'interactive')),
  expires_at timestamptz not null,
  created_by uuid references public.users (id) on delete set null,
  created_by_agent uuid references public.agent_keys (id) on delete set null,
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);
alter table public.content_tokens
  add column if not exists created_by_agent uuid references public.agent_keys (id) on delete set null;

create table if not exists public.access_log (
  id bigserial primary key,
  item_id uuid references public.items (id) on delete set null,
  share_id uuid references public.share_links (id) on delete set null,
  actor_id uuid references public.users (id) on delete set null,
  agent_key_id uuid references public.agent_keys (id) on delete set null,
  action text not null,
  via text not null default 'app'
    check (via in ('app', 'share', 'agent', 'ingest', 'content')),
  ip_hash text,
  user_agent text,
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create table if not exists public.item_refs (
  id bigserial primary key,
  src_item_id uuid not null references public.items (id) on delete cascade,
  dst_path text not null,
  via text not null default 'attachment'
    check (via in ('attachment', 'link')),
  created_at timestamptz not null default now()
);

create table if not exists public.patterns (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique,
  name text not null,
  type text not null default 'report',
  description text not null default '',
  manifest jsonb not null default '{}'::jsonb,
  files jsonb not null default '{}'::jsonb,
  preview_blob text,
  version integer not null default 1,
  license text,
  attribution text,
  is_public boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists public.agent_requests (
  id uuid primary key default gen_random_uuid(),
  agent_key_id uuid references public.agent_keys (id) on delete set null,
  pattern_id uuid references public.patterns (id) on delete set null,
  theme text,
  prompt text not null,
  status text not null default 'open'
    check (status in ('open', 'accepted', 'done', 'declined')),
  created_by uuid references public.users (id) on delete set null,
  created_at timestamptz not null default now(),
  completed_at timestamptz
);

create table if not exists public.inbox_events (
  id uuid primary key default gen_random_uuid(),
  agent_key_id uuid references public.agent_keys (id) on delete cascade,
  kind text not null,
  item_id uuid references public.items (id) on delete cascade,
  request_id uuid,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  read_at timestamptz,
  handled_at timestamptz
);

-- ---------------------------------------------------------------------------
-- Per-user reading state and owner metadata overrides
-- ---------------------------------------------------------------------------
create table if not exists public.notes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (id) on delete cascade,
  item_id uuid not null references public.items (id) on delete cascade,
  body text not null default '',
  anchor jsonb not null default '{}'::jsonb
    check (jsonb_typeof(anchor) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.read_state (
  user_id uuid not null references public.users (id) on delete cascade,
  item_id uuid not null references public.items (id) on delete cascade,
  progress real not null default 0 check (progress >= 0 and progress <= 1),
  position text,
  last_read_at timestamptz not null default now(),
  primary key (user_id, item_id)
);

create table if not exists public.saved_views (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (id) on delete cascade,
  name text not null,
  query jsonb not null default '{}'::jsonb,
  pinned boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, name)
);

create table if not exists public.item_overrides (
  item_id uuid primary key references public.items (id) on delete cascade,
  title text,
  summary text,
  category text,
  tags jsonb,
  theme text,
  updated_by uuid references public.users (id) on delete set null,
  updated_at timestamptz not null default now()
);

create table if not exists public.idempotency_keys (
  id uuid primary key default gen_random_uuid(),
  agent_key_id uuid not null references public.agent_keys (id) on delete cascade,
  key text not null,
  request_hash text not null,
  response_status integer,
  response_body jsonb,
  created_at timestamptz not null default now(),
  unique (agent_key_id, key)
);

-- ---------------------------------------------------------------------------
-- Indexes
-- ---------------------------------------------------------------------------
create index if not exists items_rel_path_idx on public.items (rel_path);
create index if not exists items_status_idx on public.items (status);
create index if not exists items_published_idx
  on public.items (published_at desc)
  where status = 'published' and tombstoned_at is null;
create index if not exists items_search_idx on public.items using gin (search);
create index if not exists items_title_trgm_idx
  on public.items using gin (title gin_trgm_ops);
create index if not exists items_tags_idx on public.items using gin (tags);
create index if not exists items_category_idx on public.items (category);
create index if not exists items_type_idx on public.items (type);
create index if not exists items_created_by_idx on public.items (created_by);
create index if not exists items_created_by_agent_idx on public.items (created_by_agent);
create index if not exists items_current_changeset_idx on public.items (current_changeset_id);

create index if not exists changesets_item_idx
  on public.changesets (item_id, created_at desc);
create index if not exists changesets_agent_idx
  on public.changesets (agent_key_id, created_at desc);
create index if not exists changesets_git_status_idx
  on public.changesets (git_status)
  where git_status <> 'committed';

create index if not exists share_links_item_idx on public.share_links (item_id);
create index if not exists share_links_live_idx
  on public.share_links (expires_at)
  where revoked_at is null;

create index if not exists content_tokens_item_idx
  on public.content_tokens (item_id, expires_at desc);
create index if not exists content_tokens_share_idx
  on public.content_tokens (share_id)
  where share_id is not null;

create index if not exists access_log_time_idx on public.access_log (created_at desc);
create index if not exists access_log_item_idx on public.access_log (item_id, created_at desc);

create index if not exists item_refs_src_idx on public.item_refs (src_item_id);
create index if not exists item_refs_attachment_idx
  on public.item_refs (dst_path) where via = 'attachment';

create index if not exists patterns_public_idx
  on public.patterns (created_at desc) where is_public;

create index if not exists inbox_events_agent_idx
  on public.inbox_events (agent_key_id, created_at desc);
create index if not exists inbox_events_unread_idx
  on public.inbox_events (agent_key_id, created_at desc)
  where read_at is null;

create index if not exists agent_requests_agent_idx
  on public.agent_requests (agent_key_id, created_at desc);

create index if not exists notes_user_item_idx
  on public.notes (user_id, item_id, created_at desc);
create index if not exists read_state_user_idx on public.read_state (user_id);
create index if not exists saved_views_user_idx on public.saved_views (user_id);
create index if not exists idempotency_keys_created_idx
  on public.idempotency_keys (created_at desc);

-- ---------------------------------------------------------------------------
-- Derived search vector
-- ---------------------------------------------------------------------------
create or replace function public.items_search_update() returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  new.search :=
      setweight(to_tsvector('english', coalesce(new.title, '')), 'A')
   || setweight(to_tsvector('english', coalesce(new.summary, '')), 'B')
   || setweight(to_tsvector('english', coalesce(new.tags::text, '')), 'B')
   || setweight(to_tsvector('english', coalesce(new.category, '')), 'C')
   || setweight(to_tsvector('english', coalesce(new.search_text, '')), 'C');
  return new;
end
$$;

drop trigger if exists items_search_trigger on public.items;
create trigger items_search_trigger
  before insert or update of title, summary, tags, category, search_text
  on public.items
  for each row execute function public.items_search_update();

-- A current changeset must belong to the item that points at it.
create or replace function public.items_current_changeset_check() returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if new.current_changeset_id is not null
     and not exists (
       select 1 from public.changesets c
       where c.id = new.current_changeset_id and c.item_id = new.id
     ) then
    raise exception 'changeset % does not belong to item %',
      new.current_changeset_id, new.id
      using errcode = '23514';
  end if;
  return new;
end
$$;

drop trigger if exists items_current_changeset_trigger on public.items;
create trigger items_current_changeset_trigger
  before insert or update of current_changeset_id
  on public.items
  for each row execute function public.items_current_changeset_check();

-- Revoking a share revokes the content tokens minted from it.
create or replace function public.share_links_revoke_tokens() returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.revoked_at is not null
     and (old.revoked_at is null or old.revoked_at is distinct from new.revoked_at) then
    update public.content_tokens
       set revoked_at = now()
     where share_id = new.id and revoked_at is null;
  end if;
  return new;
end
$$;

drop trigger if exists share_links_revoke_tokens_trigger on public.share_links;
create trigger share_links_revoke_tokens_trigger
  after update of revoked_at on public.share_links
  for each row execute function public.share_links_revoke_tokens();

-- ---------------------------------------------------------------------------
-- Access predicates
-- ---------------------------------------------------------------------------
create or replace function public.app_is_owner() returns boolean
language sql stable security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1 from public.users u
    where u.id = public.app_uid()
      and u.is_owner
      and u.status = 'active'
  )
$$;

create or replace function public.app_is_member() returns boolean
language sql stable security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1 from public.users u
    where u.id = public.app_uid()
      and u.status = 'active'
  )
$$;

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

create or replace function public.app_agent_can_write() returns boolean
language sql stable security definer
set search_path = public, pg_temp
as $$
  select public.app_agent_has_scope('content')
$$;

-- Read access for one item:
--   * owner always;
--   * any active member for published, non-tombstoned items;
--   * the creating active member;
--   * the owning, live agent key.
-- A suspended user is anonymous.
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

create or replace function public.app_can_write_item(p_item_id uuid) returns boolean
language sql stable security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1 from public.items i
    where i.id = p_item_id
      and (
        public.app_is_owner()
        or (public.app_is_member() and i.created_by = public.app_uid())
        or (public.app_agent_can_write()
            and i.created_by_agent = public.app_agent_key_id())
      )
  )
$$;

-- ---------------------------------------------------------------------------
-- Share links
--
--  app_authorise_share() validates and records access but never spends a
--  single-use link. It returns the share id, or null. Listing uses
--  app_share_target(), which neither spends nor records; app_mint_content_token()
--  is the only path that may spend a single-use link.
-- ---------------------------------------------------------------------------
create or replace function public.app_authorise_share(
  p_token_hash text,
  p_item_id uuid
) returns uuid
language plpgsql volatile security definer
set search_path = public, pg_temp
as $$
declare
  v_share public.share_links%rowtype;
  v_item public.items%rowtype;
begin
  if p_token_hash is null or p_token_hash = '' then
    return null;
  end if;

  select s.* into v_share
    from public.share_links s
   where s.token_hash = p_token_hash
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
  if v_share.single_use and v_share.used_at is not null then
    return null;
  end if;

  select i.* into v_item from public.items i where i.id = p_item_id;
  if not found or v_item.tombstoned_at is not null then
    return null;
  end if;

  update public.share_links
     set access_count = access_count + 1,
         last_access_at = now()
   where id = v_share.id;

  insert into public.access_log (item_id, share_id, action, via)
  values (p_item_id, v_share.id, 'share', 'share');

  return v_share.id;
end
$$;

-- Listing metadata for a live share. This does not spend single-use links and
-- does not write access counters or the audit log.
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

-- The current changeset manifest for a live share. Inert like app_share_target;
-- exists because anonymous callers cannot read changesets through RLS.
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

create or replace function public.app_revoke_share_tokens(p_share_id uuid) returns integer
language plpgsql volatile security definer
set search_path = public, pg_temp
as $$
declare
  v_count integer;
begin
  if not exists (
    select 1 from public.share_links s
    where s.id = p_share_id
      and (public.app_is_owner() or s.created_by_agent = public.app_agent_key_id())
  ) then
    raise exception 'not permitted' using errcode = '42501';
  end if;

  update public.content_tokens
     set revoked_at = now()
   where share_id = p_share_id and revoked_at is null;
  get diagnostics v_count = row_count;
  return v_count;
end
$$;

create or replace function public.app_revoke_share(p_share_id uuid) returns integer
language plpgsql volatile security definer
set search_path = public, pg_temp
as $$
declare
  v_count integer;
begin
  if not exists (
    select 1 from public.share_links s
    where s.id = p_share_id
      and (public.app_is_owner() or s.created_by_agent = public.app_agent_key_id())
  ) then
    raise exception 'not permitted' using errcode = '42501';
  end if;

  update public.share_links
     set revoked_at = now()
   where id = p_share_id and revoked_at is null;
  get diagnostics v_count = row_count;

  perform public.app_revoke_share_tokens(p_share_id);
  return v_count;
end
$$;

-- ---------------------------------------------------------------------------
-- Agent authentication and audit helpers
-- ---------------------------------------------------------------------------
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

create or replace function public.app_log_access(
  p_item_id uuid,
  p_action text,
  p_via text default 'app',
  p_detail jsonb default '{}'::jsonb
) returns bigint
language plpgsql volatile security definer
set search_path = public, pg_temp
as $$
declare
  v_id bigint;
begin
  insert into public.access_log (
    item_id, actor_id, agent_key_id, action, via, detail
  ) values (
    p_item_id, public.app_uid(), public.app_agent_key_id(),
    p_action, coalesce(p_via, 'app'), coalesce(p_detail, '{}'::jsonb)
  )
  returning id into v_id;
  return v_id;
end
$$;

-- ---------------------------------------------------------------------------
-- Content capability tokens
-- ---------------------------------------------------------------------------
-- Generates the plaintext token (32 random bytes, base64url), stores only its
-- SHA-256, and scopes it to the item's current changeset and the requested mode.
-- A single-use share is spent here exactly once. Returns null on any failure.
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

  -- The token mode must match the item's declared interactivity.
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

-- Returns exactly one manifest entry, or no row. Callers must still enforce
-- GET/HEAD and the response headers; this is the database half of the contract.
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

create or replace function public.app_revoke_item_tokens(p_item_id uuid) returns integer
language plpgsql volatile security definer
set search_path = public, pg_temp
as $$
declare
  v_count integer;
begin
  if not (public.app_is_owner() or public.app_can_write_item(p_item_id)) then
    raise exception 'not permitted' using errcode = '42501';
  end if;

  update public.content_tokens
     set revoked_at = now()
   where item_id = p_item_id and revoked_at is null;
  get diagnostics v_count = row_count;
  return v_count;
end
$$;

-- ---------------------------------------------------------------------------
-- Row Level Security
-- ---------------------------------------------------------------------------
alter table public.users enable row level security;
alter table public.users force row level security;
alter table public.instance_settings enable row level security;
alter table public.instance_settings force row level security;
alter table public.agent_keys enable row level security;
alter table public.agent_keys force row level security;
alter table public.items enable row level security;
alter table public.items force row level security;
alter table public.changesets enable row level security;
alter table public.changesets force row level security;
alter table public.share_links enable row level security;
alter table public.share_links force row level security;
alter table public.content_tokens enable row level security;
alter table public.content_tokens force row level security;
alter table public.access_log enable row level security;
alter table public.access_log force row level security;
alter table public.item_refs enable row level security;
alter table public.item_refs force row level security;
alter table public.patterns enable row level security;
alter table public.patterns force row level security;
alter table public.agent_requests enable row level security;
alter table public.agent_requests force row level security;
alter table public.inbox_events enable row level security;
alter table public.inbox_events force row level security;
alter table public.notes enable row level security;
alter table public.notes force row level security;
alter table public.read_state enable row level security;
alter table public.read_state force row level security;
alter table public.saved_views enable row level security;
alter table public.saved_views force row level security;
alter table public.item_overrides enable row level security;
alter table public.item_overrides force row level security;
alter table public.idempotency_keys enable row level security;
alter table public.idempotency_keys force row level security;

-- Users: the app runtime sees only its own row; Auth.js (auth_runtime) is the
-- only role allowed to enumerate and write all auth records.
drop policy if exists users_self_select on public.users;
create policy users_self_select on public.users
  for select to anon, authenticated
  using (id = public.app_uid());

drop policy if exists users_auth_runtime_all on public.users;
create policy users_auth_runtime_all on public.users
  for all to auth_runtime
  using (true) with check (true);

-- Settings: public brand/material/setup/content-origin values are readable by
-- anonymous callers; the owner reads and writes everything; the trusted auth
-- pool (server-side settings module) can read and write.
drop policy if exists settings_public_read on public.instance_settings;
create policy settings_public_read on public.instance_settings
  for select to anon, authenticated
  using (key in (
    'brand', 'material', 'content_origin', 'share_defaults', 'setup_complete'
  ));

drop policy if exists settings_owner_all on public.instance_settings;
create policy settings_owner_all on public.instance_settings
  for all to authenticated
  using (public.app_is_owner())
  with check (public.app_is_owner());

drop policy if exists settings_auth_runtime_all on public.instance_settings;
create policy settings_auth_runtime_all on public.instance_settings
  for all to auth_runtime
  using (true) with check (true);

-- Agent keys: owner-only.
drop policy if exists agent_keys_owner_all on public.agent_keys;
create policy agent_keys_owner_all on public.agent_keys
  for all to authenticated
  using (public.app_is_owner())
  with check (public.app_is_owner());

-- Items.
drop policy if exists items_select on public.items;
create policy items_select on public.items
  for select to anon, authenticated
  using (
    public.app_can_read_item(id)
    -- Direct row-column checks so INSERT ... RETURNING sees the new row; the
    -- definer helper reads the pre-statement snapshot.
    or (public.app_agent_is_valid()
        and created_by_agent = public.app_agent_key_id())
    or (public.app_is_member() and created_by = public.app_uid())
  );

drop policy if exists items_owner_all on public.items;
create policy items_owner_all on public.items
  for all to authenticated
  using (public.app_is_owner())
  with check (public.app_is_owner());

drop policy if exists items_agent_insert on public.items;
create policy items_agent_insert on public.items
  for insert to authenticated
  with check (
    public.app_agent_can_write()
    and created_by_agent = public.app_agent_key_id()
    and (not interactive or public.app_agent_has_scope('interactive'))
    and (status <> 'published' or public.app_agent_has_scope('publish'))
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

-- Changesets.
drop policy if exists changesets_select on public.changesets;
create policy changesets_select on public.changesets
  for select to anon, authenticated
  using (public.app_can_read_item(item_id));

drop policy if exists changesets_owner_all on public.changesets;
create policy changesets_owner_all on public.changesets
  for all to authenticated
  using (public.app_is_owner())
  with check (public.app_is_owner());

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

-- Share links: owner, or the agent key that created the link (scope `share`).
-- Anonymous callers reach shares only through the SECURITY DEFINER functions.
drop policy if exists share_links_owner_all on public.share_links;
create policy share_links_owner_all on public.share_links
  for all to authenticated
  using (public.app_is_owner())
  with check (public.app_is_owner());

drop policy if exists share_links_agent_select on public.share_links;
create policy share_links_agent_select on public.share_links
  for select to authenticated
  using (
    public.app_agent_is_valid()
    and created_by_agent = public.app_agent_key_id()
  );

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

-- Content tokens: owner can inspect/revoke; a live agent key may insert for an
-- item it can read. Anonymous only through the definer functions.
drop policy if exists content_tokens_owner_all on public.content_tokens;
create policy content_tokens_owner_all on public.content_tokens
  for all to authenticated
  using (public.app_is_owner())
  with check (public.app_is_owner());

drop policy if exists content_tokens_agent_insert on public.content_tokens;
create policy content_tokens_agent_insert on public.content_tokens
  for insert to authenticated
  with check (
    public.app_agent_is_valid()
    and public.app_can_read_item(item_id)
  );

drop policy if exists content_tokens_agent_select on public.content_tokens;
create policy content_tokens_agent_select on public.content_tokens
  for select to authenticated
  using (
    public.app_agent_is_valid()
    and public.app_can_read_item(item_id)
  );

-- Audit: owner-only read. Writes are definer-only.
drop policy if exists access_log_owner_select on public.access_log;
create policy access_log_owner_select on public.access_log
  for select to authenticated
  using (public.app_is_owner());

-- Item references.
drop policy if exists item_refs_select on public.item_refs;
create policy item_refs_select on public.item_refs
  for select to authenticated
  using (public.app_can_read_item(src_item_id));

drop policy if exists item_refs_owner_all on public.item_refs;
create policy item_refs_owner_all on public.item_refs
  for all to authenticated
  using (public.app_is_owner())
  with check (public.app_is_owner());

drop policy if exists item_refs_agent_all on public.item_refs;
create policy item_refs_agent_all on public.item_refs
  for all to authenticated
  using (
    public.app_agent_can_write()
    and public.app_can_write_item(src_item_id)
  )
  with check (
    public.app_agent_can_write()
    and public.app_can_write_item(src_item_id)
  );

-- Patterns: public patterns are readable by members and live agent keys.
drop policy if exists patterns_read on public.patterns;
create policy patterns_read on public.patterns
  for select to authenticated
  using (
    public.app_is_owner()
    or (is_public and (public.app_is_member() or public.app_agent_is_valid()))
  );

drop policy if exists patterns_owner_all on public.patterns;
create policy patterns_owner_all on public.patterns
  for all to authenticated
  using (public.app_is_owner())
  with check (public.app_is_owner());

-- Agent requests.
drop policy if exists agent_requests_owner_all on public.agent_requests;
create policy agent_requests_owner_all on public.agent_requests
  for all to authenticated
  using (public.app_is_owner())
  with check (public.app_is_owner());

drop policy if exists agent_requests_agent_select on public.agent_requests;
create policy agent_requests_agent_select on public.agent_requests
  for select to authenticated
  using (
    public.app_agent_is_valid()
    and (agent_key_id is null or agent_key_id = public.app_agent_key_id())
  );

drop policy if exists agent_requests_agent_update on public.agent_requests;
create policy agent_requests_agent_update on public.agent_requests
  for update to authenticated
  using (
    public.app_agent_is_valid()
    and (agent_key_id is null or agent_key_id = public.app_agent_key_id())
  )
  with check (
    public.app_agent_is_valid()
    and (agent_key_id is null or agent_key_id = public.app_agent_key_id())
  );

drop policy if exists agent_requests_agent_insert on public.agent_requests;
create policy agent_requests_agent_insert on public.agent_requests
  for insert to authenticated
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

drop policy if exists agent_requests_member_select on public.agent_requests;
create policy agent_requests_member_select on public.agent_requests
  for select to authenticated
  using (
    public.app_is_member()
    and created_by = public.app_uid()
  );

-- Inbox events.
drop policy if exists inbox_events_owner_all on public.inbox_events;
create policy inbox_events_owner_all on public.inbox_events
  for all to authenticated
  using (public.app_is_owner())
  with check (public.app_is_owner());

drop policy if exists inbox_events_agent_select on public.inbox_events;
create policy inbox_events_agent_select on public.inbox_events
  for select to authenticated
  using (
    public.app_agent_is_valid()
    and agent_key_id = public.app_agent_key_id()
  );

drop policy if exists inbox_events_agent_update on public.inbox_events;
create policy inbox_events_agent_update on public.inbox_events
  for update to authenticated
  using (
    public.app_agent_is_valid()
    and agent_key_id = public.app_agent_key_id()
  )
  with check (
    public.app_agent_is_valid()
    and agent_key_id = public.app_agent_key_id()
  );

drop policy if exists inbox_events_agent_insert on public.inbox_events;
create policy inbox_events_agent_insert on public.inbox_events
  for insert to authenticated
  with check (
    public.app_agent_is_valid()
    and agent_key_id = public.app_agent_key_id()
  );

drop policy if exists inbox_events_member_insert on public.inbox_events;
create policy inbox_events_member_insert on public.inbox_events
  for insert to authenticated
  with check (
    public.app_is_member()
    and kind = 'request'
  );

drop policy if exists inbox_events_member_select on public.inbox_events;
create policy inbox_events_member_select on public.inbox_events
  for select to authenticated
  using (
    public.app_is_member()
    and kind = 'request'
    and request_id in (
      select r.id from public.agent_requests r
      where r.created_by = public.app_uid()
    )
  );

-- Own-row reading state.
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

drop policy if exists saved_views_own_all on public.saved_views;
create policy saved_views_own_all on public.saved_views
  for all to authenticated
  using (public.app_is_member() and user_id = public.app_uid())
  with check (public.app_is_member() and user_id = public.app_uid());

-- Metadata overrides are an owner tool.
drop policy if exists item_overrides_owner_all on public.item_overrides;
create policy item_overrides_owner_all on public.item_overrides
  for all to authenticated
  using (public.app_is_owner())
  with check (public.app_is_owner());

-- Idempotency records belong to the agent key that created them; no cross-key
-- reads or writes.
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

-- ---------------------------------------------------------------------------
-- Privileges
--
--  app_runtime is NOINHERIT and becomes anon/authenticated per transaction, so
--  these grants are on the request roles. auth_runtime is the Auth.js adapter.
--  ingest_runtime is the BYPASSRLS worker and owns the definer functions.
-- ---------------------------------------------------------------------------
grant usage on schema public to anon, authenticated, app_runtime, auth_runtime;
grant usage, create on schema public to ingest_runtime;

-- Anonymous request role.
grant select on public.items, public.changesets, public.instance_settings to anon;
grant execute on function public.app_uid() to anon;
grant execute on function public.app_agent_key_id() to anon;
grant execute on function public.app_is_owner() to anon;
grant execute on function public.app_is_member() to anon;
grant execute on function public.app_agent_is_valid() to anon;
grant execute on function public.app_can_read_item(uuid) to anon;
grant execute on function public.app_authorise_share(text, uuid) to anon;
grant execute on function public.app_share_target(text) to anon;
grant execute on function public.app_share_files(text) to anon;
grant execute on function public.app_mint_content_token(uuid, text, uuid) to anon;
grant execute on function public.app_resolve_content_token(text, text) to anon;
grant execute on function public.app_authenticate_agent(text) to anon;
grant execute on function public.app_log_access(uuid, text, text, jsonb) to anon;
grant execute on function public.app_cleanup_expired() to anon;

-- Authenticated request role.
grant select on public.items, public.changesets, public.instance_settings,
  public.patterns, public.item_overrides, public.notes, public.read_state,
  public.saved_views, public.inbox_events, public.agent_requests,
  public.item_refs, public.agent_keys, public.access_log, public.users
  to authenticated;
grant insert, update, delete on public.items to authenticated;
grant insert, update on public.changesets to authenticated;
grant select, insert, update, delete on public.share_links to authenticated;
grant select, insert, update on public.content_tokens to authenticated;
grant insert, update, delete on public.item_refs to authenticated;
grant insert, update, delete on public.patterns to authenticated;
grant insert, update on public.agent_requests to authenticated;
grant insert, update on public.inbox_events to authenticated;
grant insert, update, delete on public.agent_keys to authenticated;
grant insert, update, delete on public.instance_settings to authenticated;
grant insert, update, delete on public.notes, public.read_state, public.saved_views to authenticated;
grant insert, update, delete on public.item_overrides to authenticated;
grant select, insert, update, delete on public.idempotency_keys to authenticated;

grant execute on function public.app_uid() to authenticated;
grant execute on function public.app_agent_key_id() to authenticated;
grant execute on function public.app_is_owner() to authenticated;
grant execute on function public.app_is_member() to authenticated;
grant execute on function public.app_agent_is_valid() to authenticated;
grant execute on function public.app_agent_has_scope(text) to authenticated;
grant execute on function public.app_agent_can_write() to authenticated;
grant execute on function public.app_can_read_item(uuid) to authenticated;
grant execute on function public.app_can_write_item(uuid) to authenticated;
grant execute on function public.app_authorise_share(text, uuid) to authenticated;
grant execute on function public.app_share_target(text) to authenticated;
grant execute on function public.app_share_files(text) to authenticated;
grant execute on function public.app_mint_content_token(uuid, text, uuid) to authenticated;
grant execute on function public.app_resolve_content_token(text, text) to authenticated;
grant execute on function public.app_revoke_item_tokens(uuid) to authenticated;
grant execute on function public.app_revoke_share_tokens(uuid) to authenticated;
grant execute on function public.app_revoke_share(uuid) to authenticated;
grant execute on function public.app_authenticate_agent(text) to authenticated;
grant execute on function public.app_touch_agent_key(uuid) to authenticated;
grant execute on function public.app_log_access(uuid, text, text, jsonb) to authenticated;
grant execute on function public.app_cleanup_expired() to authenticated;

-- Auth.js adapter role: auth tables plus the settings module.
grant select, insert, update, delete on public.users, public.accounts,
  public.sessions, public."verificationToken" to auth_runtime;
grant select, insert, update, delete on public.verification_token to auth_runtime;
grant select, insert, update, delete on public.instance_settings to auth_runtime;

-- Worker role. It bypasses RLS, but still needs object privileges; the
-- SECURITY DEFINER functions run as this role.
grant select on public.users to ingest_runtime;
grant select, delete on public.sessions, public."verificationToken" to ingest_runtime;
grant select, update on public.agent_keys to ingest_runtime;
grant execute on function public.app_uid() to ingest_runtime;
grant execute on function public.app_agent_key_id() to ingest_runtime;
grant select, insert, update, delete on public.items, public.changesets,
  public.share_links, public.content_tokens, public.access_log, public.item_refs,
  public.inbox_events, public.agent_requests, public.patterns,
  public.instance_settings to ingest_runtime;
grant usage, select on all sequences in schema public to authenticated, ingest_runtime;

-- Narrow execute grants: default PUBLIC execution is removed everywhere.
revoke all on function public.app_uid() from public;
revoke all on function public.app_agent_key_id() from public;
revoke all on function public.app_is_owner() from public;
revoke all on function public.app_is_member() from public;
revoke all on function public.app_agent_is_valid() from public;
revoke all on function public.app_agent_has_scope(text) from public;
revoke all on function public.app_agent_can_write() from public;
revoke all on function public.app_can_read_item(uuid) from public;
revoke all on function public.app_can_write_item(uuid) from public;
revoke all on function public.app_authorise_share(text, uuid) from public;
revoke all on function public.app_share_target(text) from public;
revoke all on function public.app_share_files(text) from public;
revoke all on function public.app_mint_content_token(uuid, text, uuid) from public;
revoke all on function public.app_resolve_content_token(text, text) from public;
revoke all on function public.app_revoke_item_tokens(uuid) from public;
revoke all on function public.app_revoke_share_tokens(uuid) from public;
revoke all on function public.app_revoke_share(uuid) from public;
revoke all on function public.app_authenticate_agent(text) from public;
revoke all on function public.app_touch_agent_key(uuid) from public;
revoke all on function public.app_log_access(uuid, text, text, jsonb) from public;
revoke all on function public.app_cleanup_expired() from public;
revoke all on function public.items_search_update() from public;
revoke all on function public.items_current_changeset_check() from public;
revoke all on function public.share_links_revoke_tokens() from public;

-- ---------------------------------------------------------------------------
-- Ownership of SECURITY DEFINER functions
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
    execute format('alter function %s owner to ingest_runtime', v_sig);
  end loop;
exception
  when insufficient_privilege then
    raise exception 'migration role must be a member of ingest_runtime to reassign SECURITY DEFINER ownership'
      using errcode = '42501';
end
$$;
