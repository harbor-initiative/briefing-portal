-- 0013: persisted agent-run activity.
--
-- A run is a named stream of explicit events emitted by one agent key. Events
-- are append-only provenance, never a mutable feed; the Workbench reads the
-- same rows through the owner policy and the key reads only its own stream.

create table if not exists public.agent_run_events (
  id uuid primary key default gen_random_uuid(),
  agent_key_id uuid not null references public.agent_keys (id) on delete cascade,
  run_id text not null check (length(btrim(run_id)) between 1 and 200),
  kind text not null check (kind in (
    'started', 'step', 'draft', 'approval', 'completed', 'failed', 'message'
  )),
  item_id uuid references public.items (id) on delete set null,
  message text not null default '' check (length(message) <= 4000),
  payload jsonb not null default '{}'::jsonb
    check (jsonb_typeof(payload) = 'object'),
  created_at timestamptz not null default clock_timestamp()
);

create index if not exists agent_run_events_key_run_idx
  on public.agent_run_events (agent_key_id, run_id, created_at, id);
create index if not exists agent_run_events_created_idx
  on public.agent_run_events (created_at desc, id);

alter table public.agent_run_events enable row level security;
alter table public.agent_run_events force row level security;

drop policy if exists agent_run_events_owner_select on public.agent_run_events;
create policy agent_run_events_owner_select on public.agent_run_events
  for select to authenticated
  using (public.app_is_owner());

drop policy if exists agent_run_events_agent_select on public.agent_run_events;
create policy agent_run_events_agent_select on public.agent_run_events
  for select to authenticated
  using (public.app_agent_is_valid() and agent_key_id = public.app_agent_key_id());

drop policy if exists agent_run_events_agent_insert on public.agent_run_events;
create policy agent_run_events_agent_insert on public.agent_run_events
  for insert to authenticated
  with check (public.app_agent_is_valid() and agent_key_id = public.app_agent_key_id());

grant select, insert on public.agent_run_events to authenticated;
grant select on public.agent_run_events to ingest_runtime;

comment on table public.agent_run_events is
  '0013: append-only agent run provenance. Keys insert/read their own rows; owner reads all.';
