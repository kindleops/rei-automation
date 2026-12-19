-- PRETEST for PROPOSED_20261219120000_campaign_autopilot.sql. DISPOSABLE DATABASE ONLY:
-- run by scripts/db/run-migration-test.mjs, never against production.
-- It is read-only and ends in ROLLBACK. The runner proves it leaves no trace.
-- Asserts the prerequisites the apply relies on: the action gateway (#26) with its extension registry (#27) and a
-- clean self-check, the agent capability tables, and that none of this link's objects exist yet.
begin;
do $$
declare problems text[] := '{}'; v jsonb;
begin
  if to_regclass('action_gateway.extensions') is null or to_regprocedure('action_gateway.dw_begin(uuid,uuid,text[])') is null then
    problems := problems || 'the action gateway (#26) + extension registry (#27) are not applied'::text;
  else
    v := action_gateway.self_check('lc_action_gateway');
    if not coalesce((v ->> 'ok')::boolean, false) then problems := problems || ('the gateway self-check is not ok: ' || (v -> 'findings')::text); end if;
  end if;
  if to_regprocedure('agent.capability_approval_insert(jsonb)') is null or to_regclass('agent.operator_membership') is null then problems := problems || 'agent capabilities missing'::text; end if;
  if to_regclass('public.campaigns') is null then problems := problems || 'public.campaigns missing'::text; end if;
  if to_regclass('public.campaign_autopilot_policy') is not null or to_regclass('public.campaign_autopilot_audit') is not null
     or to_regprocedure('public.action_gateway_dw_autopilot_request(uuid,uuid,jsonb)') is not null or to_regprocedure('public.campaign_autopilot_sync_grants(uuid)') is not null
     or to_regclass('public.campaign_autopilot_run_lease') is not null or to_regprocedure('public.campaign_autopilot_request_origin(text)') is not null then
    problems := problems || 'a campaign autopilot object already exists'::text;
  end if;
  if exists (select 1 from action_gateway.extensions where link = 'PROPOSED_20261219120000_campaign_autopilot') then problems := problems || 'this link is already registered'::text; end if;
  if array_length(problems, 1) > 0 then raise exception 'pretest: %', array_to_string(problems, '; '); end if;
  raise notice 'pretest: prerequisites present; no campaign autopilot object yet';
end $$;
rollback;
