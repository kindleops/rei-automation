-- Post-test (review: it must EXECUTE the function; plpgsql binds columns only at run time, which is how the 42703 hid).
-- Read only: sets a transaction-local JWT claim and calls the STABLE function once.
do $$
declare
  f regprocedure := 'public.action_gateway_agent_lead_pool(text,integer,text)'::regprocedure;  -- raises if missing
  p record; v_market text; r jsonb;
begin
  select prosecdef, provolatile, proconfig, pg_get_userbyid(proowner) as owner, pg_get_functiondef(oid) as def into p from pg_proc where oid = f;
  if not p.prosecdef then raise exception 'lead pool: SECURITY DEFINER lost'; end if;
  if p.provolatile <> 's' then raise exception 'lead pool: not STABLE'; end if;
  if p.proconfig is distinct from array['search_path=pg_catalog'] then raise exception 'lead pool: search_path changed: %', p.proconfig; end if;
  if p.owner <> 'postgres' then raise exception 'lead pool: owner %', p.owner; end if;
  if position('canonical_e164' in p.def) > 0 then raise exception 'lead pool: still references canonical_e164'; end if;
  if not has_function_privilege('lc_action_gateway', f, 'EXECUTE') then raise exception 'lead pool: lc_action_gateway lost EXECUTE'; end if;
  if has_function_privilege('anon', f, 'EXECUTE') or has_function_privilege('authenticated', f, 'EXECUTE') then raise exception 'lead pool: anon/authenticated can EXECUTE'; end if;
  select market into v_market from public.campaign_targets where to_phone_number is not null and coalesce(market, '') <> '' limit 1;
  perform set_config('request.jwt.claims', '{"lc_org":"00000000-0000-0000-0000-000000000001"}', true);
  r := public.action_gateway_agent_lead_pool(v_market, 2, null);
  if r is null then raise exception 'lead pool: returned null for %', v_market; end if;
  if jsonb_typeof(r->'rows') <> 'array' or jsonb_array_length(r->'rows') < 1 then raise exception 'lead pool: no rows for %', v_market; end if;
  if jsonb_typeof(r->'has_more') <> 'boolean' then raise exception 'lead pool: has_more not boolean'; end if;
end $$;
