-- 0015: cited agent answers, with an optional isolated interactive artifact.
--
-- An answer is text plus zero or more source citations. When the answer needs
-- scripted UI, the agent creates an interactive item through the existing
-- content path and the answer stores that item id. The answer row is the
-- durable citation attachment; the content origin remains the only place
-- script-capable HTML is served.

create table if not exists public.agent_answers (
  id uuid primary key default gen_random_uuid(),
  agent_key_id uuid not null references public.agent_keys (id) on delete cascade,
  run_id text,
  model text,
  question text not null check (length(btrim(question)) between 1 and 4000),
  answer text not null check (length(btrim(answer)) between 1 and 20000),
  citations jsonb not null default '[]'::jsonb
    check (jsonb_typeof(citations) = 'array' and jsonb_array_length(citations) <= 20),
  item_id uuid references public.items (id) on delete set null,
  created_at timestamptz not null default clock_timestamp(),
  check (run_id is null or length(btrim(run_id)) between 1 and 200),
  check (model is null or length(btrim(model)) between 1 and 120)
);

create index if not exists agent_answers_key_created_idx
  on public.agent_answers (agent_key_id, created_at desc, id);
create index if not exists agent_answers_created_idx
  on public.agent_answers (created_at desc, id);

alter table public.agent_answers enable row level security;
alter table public.agent_answers force row level security;

drop policy if exists agent_answers_owner_select on public.agent_answers;
create policy agent_answers_owner_select on public.agent_answers
  for select to authenticated
  using (public.app_is_owner());

drop policy if exists agent_answers_agent_select on public.agent_answers;
create policy agent_answers_agent_select on public.agent_answers
  for select to authenticated
  using (public.app_agent_is_valid() and agent_key_id = public.app_agent_key_id());

drop policy if exists agent_answers_agent_insert on public.agent_answers;
create policy agent_answers_agent_insert on public.agent_answers
  for insert to authenticated
  with check (public.app_agent_is_valid() and agent_key_id = public.app_agent_key_id());

grant select, insert on public.agent_answers to authenticated;
grant select on public.agent_answers to ingest_runtime;

comment on table public.agent_answers is
  '0015: cited answer envelope; optional interactive item remains on the content origin.';
