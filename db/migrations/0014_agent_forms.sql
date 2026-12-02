-- 0014: schema-driven agent clarification forms.
--
-- An agent can ask the owner one structured question at a time. The form is
-- append-created by the key, read/answered only by the owner, and never
-- mutates an item. The owner answer is stored as JSON validated against the
-- form's field contract; the agent polls GET /api/v1/forms/{id} for it.

create table if not exists public.agent_forms (
  id uuid primary key default gen_random_uuid(),
  agent_key_id uuid not null references public.agent_keys (id) on delete cascade,
  run_id text,
  title text not null check (length(btrim(title)) between 1 and 200),
  prompt text not null check (length(btrim(prompt)) between 1 and 4000),
  fields jsonb not null default '[]'::jsonb
    check (jsonb_typeof(fields) = 'array' and jsonb_array_length(fields) between 1 and 8),
  status text not null default 'pending'
    check (status in ('pending', 'answered', 'cancelled')),
  response jsonb
    check (response is null or jsonb_typeof(response) = 'object'),
  created_at timestamptz not null default clock_timestamp(),
  answered_at timestamptz,
  answered_by uuid references public.users (id) on delete set null,
  check (run_id is null or length(btrim(run_id)) between 1 and 200)
);

create index if not exists agent_forms_owner_pending_idx
  on public.agent_forms (status, created_at desc, id);
create index if not exists agent_forms_key_created_idx
  on public.agent_forms (agent_key_id, created_at desc, id);

alter table public.agent_forms enable row level security;
alter table public.agent_forms force row level security;

drop policy if exists agent_forms_owner_select on public.agent_forms;
create policy agent_forms_owner_select on public.agent_forms
  for select to authenticated
  using (public.app_is_owner());

drop policy if exists agent_forms_owner_update on public.agent_forms;
create policy agent_forms_owner_update on public.agent_forms
  for update to authenticated
  using (public.app_is_owner())
  with check (public.app_is_owner());

drop policy if exists agent_forms_agent_select on public.agent_forms;
create policy agent_forms_agent_select on public.agent_forms
  for select to authenticated
  using (public.app_agent_is_valid() and agent_key_id = public.app_agent_key_id());

drop policy if exists agent_forms_agent_insert on public.agent_forms;
create policy agent_forms_agent_insert on public.agent_forms
  for insert to authenticated
  with check (public.app_agent_is_valid() and agent_key_id = public.app_agent_key_id());

grant select, insert, update on public.agent_forms to authenticated;
grant select on public.agent_forms to ingest_runtime;

comment on table public.agent_forms is
  '0014: append-created clarification form; owner answers under the owner RLS policy.';
