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
drop function if exists public.campaign_autopilot_sync_grants();

do $$
begin
  if coalesce(current_setting('campaign_autopilot.rollback_drop_history', true), '') = 'yes' then
    drop table if exists public.campaign_autopilot_audit;
    drop table if exists public.campaign_autopilot_policy;
    drop function if exists public.campaign_autopilot_guard();
  end if;
end $$;

notify pgrst, 'reload schema';
