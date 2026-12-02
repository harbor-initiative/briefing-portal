-- ============================================================================
--  LOCAL / DEV BOOTSTRAP ONLY
--
--  Creates the scratch-instance roles and fixed passwords used by the local
--  Docker/Postgres harness and .env.example. Production creates roles manually
--  with real passwords (see docs/deployment-vercel.md) and applies only
--  db/migrations/*.sql.
--
--  Run once as a superuser against an empty database:
--    psql "$POSTGRES_URL" -f db/bootstrap.sql
-- ============================================================================

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'schema_owner') then
    create role schema_owner nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'app_runtime') then
    create role app_runtime login noinherit password 'app';
  end if;
  if not exists (select 1 from pg_roles where rolname = 'auth_runtime') then
    create role auth_runtime login password 'auth';
  end if;
  if not exists (select 1 from pg_roles where rolname = 'ingest_runtime') then
    create role ingest_runtime login bypassrls password 'ingest';
  end if;
  if not exists (select 1 from pg_roles where rolname = 'migrator') then
    create role migrator login password 'migrate';
  end if;
end
$$;

-- Fixed local-only passwords, and exact attributes on re-run.
alter role anon nologin noinherit;
alter role authenticated nologin noinherit;
alter role service_role nologin noinherit;
alter role schema_owner nologin noinherit;
alter role app_runtime login noinherit password 'app';
alter role auth_runtime login password 'auth';
alter role ingest_runtime login bypassrls password 'ingest';
alter role migrator login password 'migrate';

-- app_runtime never inherits; it becomes anon/authenticated per transaction.
grant anon, authenticated to app_runtime;

-- The migration role reassigns SECURITY DEFINER functions to the BYPASSRLS
-- worker, which requires membership. app_runtime is never a member.
grant ingest_runtime to migrator;
grant schema_owner to migrator;

grant usage, create on schema public to migrator, ingest_runtime, schema_owner;
grant usage on schema public to anon, authenticated, app_runtime, auth_runtime;

-- Trusted extensions (pgcrypto, pg_trgm) are installed by the migration role.
do $$
begin
  execute format('grant create on database %I to migrator', current_database());
  execute format(
    'grant connect on database %I to anon, authenticated, app_runtime, auth_runtime, ingest_runtime, migrator',
    current_database()
  );
end
$$;
