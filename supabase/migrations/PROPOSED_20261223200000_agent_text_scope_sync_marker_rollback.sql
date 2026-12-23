-- ROLLBACK for PROPOSED_20261223200000_agent_text_scope_sync_marker.sql (not applied).
-- Restores the exact previous command of cron job agntei_agent_text_scope_sync (md5 1c8775ce81724ac235817564f6474e5b).
-- Within a minute the stored value loses managed_by / synced_at and LeadCommand applies the strict scope check.
-- PRECONDITION : the job's command md5 is 703012e9fbe76f9db61df25d0a70fe4f (the marker version).
-- POSTCONDITION: the job's command md5 is 1c8775ce81724ac235817564f6474e5b and it is active.

begin;

do $pre$
declare j record;
begin
  select jobid, md5(command) as m into j from cron.job where jobname = 'agntei_agent_text_scope_sync';
  if j.jobid is null then raise exception 'PRECONDITION: cron job agntei_agent_text_scope_sync not found'; end if;
  if j.m <> '703012e9fbe76f9db61df25d0a70fe4f' then raise exception 'PRECONDITION: unexpected command md5 %', j.m; end if;
end
$pre$;

select cron.alter_job(
  job_id := (select jobid from cron.job where jobname = 'agntei_agent_text_scope_sync'),
  command := $cmd$
update public.system_control set updated_at = now(), value = jsonb_build_object(
  'enabled', false,
  'scope', jsonb_build_object(
    'thread_keys', coalesce((select jsonb_agg(distinct q.k) from (select s.thread_key as k from action_gateway.lead_assignments a join public.inbox_thread_state s on s.id = a.thread_id where a.released_at is null and s.thread_key is not null union select t.thread_key from public.inbox_thread_state t where t.id::text = '542f27d2-0271-4ddc-94b3-efee76cf74ae' and t.thread_key is not null and nullif(trim(t.property_id::text), '') is null and nullif(trim(t.master_owner_id::text), '') is null) q), '[]'::jsonb),
    'market_ids', coalesce((select jsonb_agg(distinct n.market) from public.textgrid_numbers n where n.status = 'active' and coalesce(n.health_state, '') not in ('cooling', 'blocked', 'disabled', 'suspended') and n.market is not null), '[]'::jsonb),
    'campaign_ids', '[]'::jsonb),
  'note', 'dynamic: leads held by agntei agents + markets with a sendable number; synced every 5 min by cron agntei_agent_text_scope_sync (founder directive 2026-11-14); enabled=false keeps the LeadCommand AI writer off')::text
where key = 'ai_conversation_send_policy'
$cmd$
);

do $post$
declare j record;
begin
  select active, md5(command) as m into j from cron.job where jobname = 'agntei_agent_text_scope_sync';
  if j.m <> '1c8775ce81724ac235817564f6474e5b' then raise exception 'POSTCONDITION: command md5 %', j.m; end if;
  if not j.active then raise exception 'POSTCONDITION: job inactive'; end if;
end
$post$;

commit;
