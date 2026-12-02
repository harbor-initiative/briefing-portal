-- 0006: closing the agent gate revokes every content token minted by an agent,
-- not only tokens tied to an agent-created share. A token without a share could
-- otherwise keep serving bytes for its remaining ten-minute lifetime after the
-- owner closed the gate.

create or replace function public.app_set_agent_gate(
  p_enabled boolean,
  p_gate_commit text default null
) returns boolean
language plpgsql volatile security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_enabled boolean := coalesce(p_enabled, false);
  v_shares integer := 0;
  v_tokens integer := 0;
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

  if not v_enabled then
    update public.share_links
       set revoked_at = now()
     where revoked_at is null
       and created_by_agent is not null;
    get diagnostics v_shares = row_count;

    -- Every bearer token minted by an agent key dies with the closed gate,
    -- including tokens that are not attached to a share.
    update public.content_tokens
       set revoked_at = now()
     where revoked_at is null
       and created_by_agent is not null;
    get diagnostics v_tokens = row_count;
  end if;

  insert into public.access_log (actor_id, action, via, detail)
  values (
    public.app_uid(),
    case when v_enabled then 'agent_gate_open' else 'agent_gate_close' end,
    'app',
    jsonb_build_object(
      'gate_commit', p_gate_commit,
      'revoked_shares', v_shares,
      'revoked_tokens', v_tokens
    )
  );

  return v_enabled;
end
$$;
comment on function public.app_set_agent_gate(boolean, text) is
  'F5/0006: owner-only gate open/close; closing revokes every agent-created share and every content token minted by an agent key in the same transaction.';
