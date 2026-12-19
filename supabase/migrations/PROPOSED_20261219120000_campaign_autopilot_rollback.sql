-- ROLLBACK of PROPOSED_20261219120000_campaign_autopilot.sql. Refuses while an autopilot intent is still pending.
-- Keeps every approval_request and grant row (decision history is never deleted); the autopilot grants are revoked
-- by an owner through the normal grant path if wanted. The policy and audit tables are dropped LAST and only when
-- the operator confirms by setting campaign_autopilot.rollback_drop_history = 'yes' in the session; otherwise they stay.
set local lock_timeout = '5s';
set local statement_timeout = '120s';

do $$
begin
  if exists (select 1 from action_gateway.action_intents
              where action in ('request_campaign_launch', 'build_campaign_targets', 'set_campaign_throughput', 'request_campaign_auto_enqueue')
                and state in ('received', 'awaiting_approval', 'authorized', 'executing')) then
    raise exception 'campaign_autopilot rollback: an autopilot intent is still pending';
  end if;
end $$;

delete from action_gateway.extensions where link = 'PROPOSED_20261219120000_campaign_autopilot';
drop function if exists public.action_gateway_dw_autopilot_request(uuid, uuid, jsonb);
drop function if exists public.campaign_autopilot_sync_grants(uuid);
drop function if exists public.campaign_autopilot_request_origin(text);
drop function if exists public.campaign_autopilot_try_lease(text, integer);
drop function if exists public.campaign_autopilot_release_lease(text);
drop table if exists public.campaign_autopilot_run_lease;

do $$
begin
  if coalesce(current_setting('campaign_autopilot.rollback_drop_history', true), '') = 'yes' then
    drop table if exists public.campaign_autopilot_audit;
    drop table if exists public.campaign_autopilot_policy;
    drop function if exists public.campaign_autopilot_guard();
    -- the system actor's membership rows the grant sync kept (only when no approval names it as decider)
    delete from agent.operator_membership m where m.user_id = 'c4a00000-0000-4000-8000-000000000a70' and m.added_by = 'campaign_autopilot_policy'
       and not exists (select 1 from agent.approval_request a where a.decided_by = m.user_id);
  end if;
end $$;

notify pgrst, 'reload schema';
