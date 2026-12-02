-- 0011: WebAuthn/passkey credentials and short-lived challenges.
--
-- Credentials are server-only auth data: the auth_runtime role reads and writes
-- them, and no app request role can enumerate another member's authenticators.
-- A challenge is single-use by deletion after successful verification and
-- expires after five minutes.

create table if not exists public.passkey_credentials (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (id) on delete cascade,
  credential_id text not null unique,
  public_key bytea not null,
  counter bigint not null default 0 check (counter >= 0),
  transports text[] not null default '{}',
  device_type text not null default 'singleDevice'
    check (device_type in ('singleDevice', 'multiDevice')),
  backed_up boolean not null default false,
  name text not null default 'Passkey'
    check (length(btrim(name)) between 1 and 80),
  created_at timestamptz not null default now(),
  last_used_at timestamptz
);

create index if not exists passkey_credentials_user_idx
  on public.passkey_credentials (user_id, created_at desc);

create table if not exists public.passkey_challenges (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references public.users (id) on delete cascade,
  kind text not null check (kind in ('registration', 'authentication')),
  challenge text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index if not exists passkey_challenges_expiry_idx
  on public.passkey_challenges (expires_at);
create index if not exists passkey_challenges_user_idx
  on public.passkey_challenges (user_id, kind, expires_at);

alter table public.passkey_credentials enable row level security;
alter table public.passkey_credentials force row level security;
alter table public.passkey_challenges enable row level security;
alter table public.passkey_challenges force row level security;

drop policy if exists passkey_credentials_auth_runtime_all on public.passkey_credentials;
create policy passkey_credentials_auth_runtime_all on public.passkey_credentials
  for all to auth_runtime
  using (true) with check (true);

drop policy if exists passkey_challenges_auth_runtime_all on public.passkey_challenges;
create policy passkey_challenges_auth_runtime_all on public.passkey_challenges
  for all to auth_runtime
  using (true) with check (true);

grant select, insert, update, delete on public.passkey_credentials to auth_runtime;
grant select, insert, update, delete on public.passkey_challenges to auth_runtime;

comment on table public.passkey_credentials is
  '0011: WebAuthn credential public keys and replay counters. Auth runtime only.';
comment on table public.passkey_challenges is
  '0011: five-minute registration/authentication challenges; deleted after one successful verification.';
