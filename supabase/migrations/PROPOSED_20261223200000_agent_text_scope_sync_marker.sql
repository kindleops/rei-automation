-- PROPOSED (not applied). Ops report REPLY-ROUTING-1223 L2, review of 5cb8bffe item 3.
-- The cron agntei_agent_text_scope_sync (jobid 12, every minute) rewrites public.system_control
-- 'ai_conversation_send_policy' with scope.thread_keys = the leads Agntei agents hold. This adds two keys to what it
-- writes, nothing else: managed_by = 'agntei_agent_text_scope_sync' and synced_at = the run's UTC time (ISO, ms, Z).
-- LeadCommand (apps/api/src/lib/domain/outreach/agent-text.js cronManagedAgentTextScope) lets a requesting agent's
-- LIVE hold count inside the scope ONLY while both are present and synced_at is within 5 minutes. A scope narrowed by
-- hand (a canary market / thread list written without managed_by, or the cron stopped so synced_at ages out) keeps the
-- strict check. Until this is applied, LeadCommand applies the strict check everywhere (the pre-1223 behaviour).
-- normalizeSendPolicy ignores unknown keys, so every other reader of the setting is unaffected.
--
-- PRECONDITION : the job exists, is the expected one (command md5 1c8775ce81724ac235817564f6474e5b), schedule * * * * *.
-- POSTCONDITION: the job's command md5 is 703012e9fbe76f9db61df25d0a70fe4f and it is still active; within ~1 minute the stored value has
--                managed_by + synced_at (verify query at the end, read-only).
-- ROLLBACK     : PROPOSED_20261223200000_agent_text_scope_sync_marker_rollback.sql (restores the exact command).
-- No DROP, no DELETE.

begin;

do $pre$
declare j record;
begin
  select jobid, schedule, active, md5(command) as m into j from cron.job where jobname = 'agntei_agent_text_scope_sync';
  if j.jobid is null then raise exception 'PRECONDITION: cron job agntei_agent_text_scope_sync not found'; end if;
  if j.m <> '1c8775ce81724ac235817564f6474e5b' then raise exception 'PRECONDITION: unexpected command md5 %', j.m; end if;
  if j.schedule <> '* * * * *' then raise exception 'PRECONDITION: unexpected schedule %', j.schedule; end if;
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
  'managed_by', 'agntei_agent_text_scope_sync',
  'synced_at', to_char(clock_timestamp() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'note', 'dynamic: leads held by agntei agents + markets with a sendable number; synced every 5 min by cron agntei_agent_text_scope_sync (founder directive 2026-11-14); enabled=false keeps the LeadCommand AI writer off')::text
where key = 'ai_conversation_send_policy'
$cmd$
);

do $post$
declare j record;
begin
  select active, md5(command) as m into j from cron.job where jobname = 'agntei_agent_text_scope_sync';
  if j.m <> '703012e9fbe76f9db61df25d0a70fe4f' then raise exception 'POSTCONDITION: command md5 %', j.m; end if;
  if not j.active then raise exception 'POSTCONDITION: job inactive'; end if;
end
$post$;

commit;

-- VERIFY (read-only, run a minute or two after applying):
-- select value::jsonb ->> 'managed_by' as managed_by, value::jsonb ->> 'synced_at' as synced_at,
--        jsonb_array_length(value::jsonb -> 'scope' -> 'thread_keys') as thread_keys
--   from public.system_control where key = 'ai_conversation_send_policy';
