-- POSTTEST of the rollback of PROPOSED_20261219120000_campaign_autopilot.sql (run with
-- campaign_autopilot.rollback_drop_history = 'yes'). DISPOSABLE DATABASE ONLY. Read-only, ends in ROLLBACK.
-- With the runner's fingerprint comparison it proves the rollback removed exactly this link's objects.
begin;
do $$
declare problems text[] := '{}'; v jsonb;
begin
  if to_regprocedure('public.action_gateway_dw_autopilot_request(uuid,uuid,jsonb)') is not null then problems := problems || 'the autopilot request writer remains'::text; end if;
  if to_regprocedure('public.campaign_autopilot_sync_grants(uuid)') is not null or to_regprocedure('public.campaign_autopilot_request_origin(text)') is not null
     or to_regprocedure('public.campaign_autopilot_try_lease(text,integer)') is not null or to_regclass('public.campaign_autopilot_run_lease') is not null then
    problems := problems || 'a service_role autopilot function / the lease remains'::text;
  end if;
  if to_regclass('public.campaign_autopilot_policy') is not null or to_regclass('public.campaign_autopilot_audit') is not null then problems := problems || 'an autopilot table remains'::text; end if;
  if exists (select 1 from action_gateway.extensions where link = 'PROPOSED_20261219120000_campaign_autopilot') then problems := problems || 'registry rows remain'::text; end if;
  if 'set_campaign_throughput' = any (action_gateway.standing_t2_actions()) then problems := problems || 'an autopilot action is still standing'::text; end if;
  if not ('adjust_campaign_plan' = any (action_gateway.standing_t2_actions())) then problems := problems || '#27''s standing actions were touched'::text; end if;
  v := action_gateway.self_check('lc_action_gateway');
  if not coalesce((v ->> 'ok')::boolean, false) then problems := problems || ('the gateway self-check is not ok: ' || (v -> 'findings')::text); end if;
  if to_regprocedure('public.action_gateway_dw_human_request(uuid,uuid,jsonb)') is null then problems := problems || 'a #27 function was dropped'::text; end if;
  if array_length(problems, 1) > 0 then raise exception 'rollback posttest: %', array_to_string(problems, '; '); end if;
  raise notice 'rollback posttest: only the campaign autopilot objects are gone; the gateway is intact';
end $$;
rollback;
