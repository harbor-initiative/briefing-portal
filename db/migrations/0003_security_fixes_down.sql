-- Rollback for 0003_security_fixes.sql.

drop trigger if exists items_publish_only_guard_trigger on public.items;
drop function if exists public.items_publish_only_guard();

revoke update (name, email, "emailVerified", image, updated_at) on public.users from auth_runtime;
grant update on public.users to auth_runtime;
revoke select on public.item_overrides from ingest_runtime;
