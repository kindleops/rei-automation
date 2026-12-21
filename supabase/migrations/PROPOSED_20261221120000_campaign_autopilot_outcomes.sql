-- =============================================================================
-- LeadCommand CAMPAIGN AUTOPILOT OUTCOMES (lc-drift-1221): truthful outcomes, one request per campaign, the campaign size
-- through set_campaign_throughput, and request_campaign_pause (retire a campaign that is not sending).
-- STATUS: PROPOSED. NOT APPLIED. Applied by the founder, AFTER PROPOSED_20261219120000_campaign_autopilot.sql.
-- Incident 2026-12-21 (campaign ceb554f7, approval apr_78ad11fe): a launch judged DAILY_CAP_REQUIRED stayed pending,
-- the agent's own throughput change executed, the launch then refused STATE_DRIFTED (correctly), and the audit showed
-- the same current state as before and after; the agent could not read any of it.
-- Rollback: PROPOSED_20261221120000_campaign_autopilot_outcomes_rollback.sql (restores the 20261219 bodies verbatim).
-- Design: apps/api/src/lib/domain/campaigns/campaign-autopilot-policy.js (blockingRequest, REQUESTER_FIXABLE,
--         countsTowardCeiling, pauseVerdict), campaign-autopilot-runner.js, actions/campaigns/autopilot.js.
-- =============================================================================
--
-- WHAT IT CHANGES (the JS works before and after it; every new behaviour switches on with it)
--   public.action_gateway_dw_autopilot_request   REPLACED (same signature, same registry row):
--       + request_campaign_pause (campaigns.prepare_pause_approval): a campaign the lifecycle may pause, not paused
--       + set_campaign_throughput accepts campaign_size ('all' | 'custom') and total_cap (1..100,000), the Composer's
--         rule (custom ⇔ total_cap), only for a draft / built campaign; and contact_window_start / contact_window_end
--         (HH:MM, 08:00 to 21:00: a campaign can reach 'built' without a window and its launch then blocks
--         missing_send_window)
--       + intended_change.retry_of_approval_id: a display key naming the ended request a re-filing retries (verified);
--         the JS idempotency dedupes only against LIVE requests, so a failed / cancelled / refused one never blocks a retry
--       + intended_change.bound_snapshot: a display key (an object; the runner trusts it only when it hashes to the
--         approval's snapshot_hash), so a drift is audited field by field
--       + ONE autopilot-decidable request per campaign: refused LAUNCH_PENDING / CAMPAIGN_CHANGE_PENDING while another
--         autopilot request of the same campaign is pending (unexpired) or executing and was not judged human_required;
--         the same request re-filed (same idempotency key) still returns the existing approval
--   public.campaign_autopilot_sync_grants          REPLACED: the policy's allowed agents also hold campaigns.request_pause
--   public.campaign_autopilot_request_origin       REPLACED: request_campaign_pause is a filing action too
--   public.action_gateway_autopilot_facts(uuid)    NEW definer read for lc_action_gateway: the policy's ceiling numbers,
--       the auto-queue campaigns with their feeder facts, one campaign's recent autopilot requests (state, code, changed
--       fields, last check). get_campaign returns it as campaign.autopilot; request_campaign_launch refuses
--       ABOVE_DAILY_CEILING with the occupancy breakdown before anything is filed.
--   public.campaign_autopilot_audit                its action CHECK gains 'pause' (append-only rows untouched)
--   action_gateway.extensions                      + the definer read, + request_campaign_pause (domain write, standing
--                                                  request_only)
-- After applying: run the owner's policy save (or campaign_autopilot_sync_grants(org)) once so the allowed agents get
-- campaigns.request_pause; the next autopilot run picks everything else up.

set local lock_timeout = '5s';
set local statement_timeout = '120s';

-- ───────────────────────────────────────────── 1. prerequisites ─────────────
do $$
begin
  if to_regprocedure('public.action_gateway_dw_autopilot_request(uuid,uuid,jsonb)') is null or to_regclass('public.campaign_autopilot_audit') is null
     or to_regprocedure('public.campaign_autopilot_sync_grants(uuid)') is null or to_regprocedure('public.campaign_autopilot_request_origin(text)') is null
     or to_regprocedure('action_gateway.request_org()') is null then
    raise exception 'campaign_autopilot_outcomes: PROPOSED_20261219120000_campaign_autopilot must be applied first';
  end if;
  if to_regprocedure('public.action_gateway_autopilot_facts(uuid)') is not null
     or exists (select 1 from action_gateway.extensions where link = 'PROPOSED_20261221120000_campaign_autopilot_outcomes') then
    raise exception 'campaign_autopilot_outcomes: already applied';
  end if;
end $$;

-- ───────────────────────────────────────────── 2. the audit trail records a retire ──
do $$
declare v_name text;
begin
  select conname into v_name from pg_constraint
   where conrelid = 'public.campaign_autopilot_audit'::regclass and contype = 'c' and pg_get_constraintdef(oid) ~ 'policy_saved';
  if v_name is null then raise exception 'campaign_autopilot_outcomes: the audit action CHECK was not found'; end if;
  execute format('alter table public.campaign_autopilot_audit drop constraint %I', v_name);
end $$;
alter table public.campaign_autopilot_audit add constraint campaign_autopilot_audit_action_check
  check (action in ('launch', 'build_targets', 'throughput', 'auto_enqueue', 'pause', 'policy_saved', 'policy_disabled', 'grants_synced', 'run'));

-- ───────────────────────────────────────────── 3. the request writer (v2) ───
create or replace function public.action_gateway_dw_autopilot_request(p_intent_id uuid, p_lease_token uuid, p_request jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog
as $fn$
declare
  b jsonb; i action_gateway.action_intents%rowtype; p jsonb; ic jsonb; base jsonb; v_cap text; v_display text[]; v_sponsor uuid; v_hex text; v_apr text;
  v_target jsonb; v_secs integer; r jsonb; c record; w record; k text; v jsonb; v_src text;
begin
  b := action_gateway.dw_begin(p_intent_id, p_lease_token, array['request_campaign_launch', 'build_campaign_targets', 'set_campaign_throughput', 'request_campaign_auto_enqueue', 'request_campaign_pause']);
  if b ? 'refused' then return b -> 'outcome'; end if;
  i := jsonb_populate_record(null::action_gateway.action_intents, b -> 'intent');
  v_sponsor := (b ->> 'sponsor_user_id')::uuid;
  begin
    p := i.params;
    ic := coalesce(p_request -> 'intended_change', '{}'::jsonb);
    -- the requester is the INTENT's agent (authenticated by the gateway, re-verified at authorization), never a parameter
    v_src := 'action_gateway:' || i.agent_id;
    -- the code floor: never Vacant Home
    if p ->> 'campaign_id' = 'a99fe089-6fe5-4123-a78b-5f7319fee690' then
      return action_gateway.finish_intent(i.intent_id, 'refused', 'CAMPAIGN_NEVER_AUTOPILOT', '{}'::jsonb);
    end if;
    case i.action
      when 'request_campaign_launch' then
        v_cap := 'campaigns.prepare_launch_approval'; v_display := array['from_status', 'bound_snapshot', 'retry_of_approval_id'];
        v_target := jsonb_build_object('campaign_id', p ->> 'campaign_id');
        if coalesce(p #>> '{start,mode}', '') not in ('now', 'at')
           or (p #>> '{start,mode}' = 'at' and coalesce(p #>> '{start,at}', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T')
           or (p #>> '{start,mode}' = 'now' and p #> '{start,at}' is not null and jsonb_typeof(p #> '{start,at}') <> 'null') then
          return action_gateway.finish_intent(i.intent_id, 'refused', 'START_INVALID', '{}'::jsonb);
        end if;
        base := jsonb_build_object('action', 'launch', 'campaign_id', p ->> 'campaign_id', 'start', jsonb_build_object('mode', p #>> '{start,mode}', 'at', p #> '{start,at}'),
                                   'expected_eligible', coalesce(p -> 'expected_eligible', 'null'::jsonb), 'reason', p ->> 'reason', 'agent_id', i.agent_id, 'source', v_src);
        select id, lower(btrim(coalesce(status, ''))) status into c from public.campaigns where id = (p ->> 'campaign_id')::uuid;
        if c.id is null then return action_gateway.finish_intent(i.intent_id, 'failed', 'CAMPAIGN_NOT_FOUND', '{}'::jsonb); end if;
        if c.status not in ('draft', 'built') then return action_gateway.finish_intent(i.intent_id, 'refused', 'CAMPAIGN_NOT_LAUNCHABLE', jsonb_build_object('from_status', c.status)); end if;
      when 'build_campaign_targets' then
        v_cap := 'campaigns.prepare_build_targets_approval'; v_display := array['from_status', 'bound_snapshot', 'retry_of_approval_id'];
        v_target := jsonb_build_object('campaign_id', p ->> 'campaign_id');
        base := jsonb_build_object('action', 'build_targets', 'campaign_id', p ->> 'campaign_id', 'reason', p ->> 'reason', 'agent_id', i.agent_id, 'source', v_src);
        select id, lower(btrim(coalesce(status, ''))) status into c from public.campaigns where id = (p ->> 'campaign_id')::uuid;
        if c.id is null then return action_gateway.finish_intent(i.intent_id, 'failed', 'CAMPAIGN_NOT_FOUND', '{}'::jsonb); end if;
        if c.status not in ('draft', 'built', 'active', 'activating', 'live_limited') then
          return action_gateway.finish_intent(i.intent_id, 'refused', 'CAMPAIGN_NOT_BUILDABLE', jsonb_build_object('from_status', c.status));
        end if;
      when 'set_campaign_throughput' then
        v_cap := 'campaigns.prepare_throughput_approval'; v_display := array['from_status', 'before', 'bound_snapshot', 'retry_of_approval_id'];
        v_target := jsonb_build_object('campaign_id', p ->> 'campaign_id');
        base := jsonb_build_object('action', 'throughput', 'campaign_id', p ->> 'campaign_id', 'changes', p -> 'changes', 'reason', p ->> 'reason', 'agent_id', i.agent_id, 'source', v_src);
        select id, lower(btrim(coalesce(status, ''))) status into c from public.campaigns where id = (p ->> 'campaign_id')::uuid;
        if c.id is null then return action_gateway.finish_intent(i.intent_id, 'failed', 'CAMPAIGN_NOT_FOUND', '{}'::jsonb); end if;
        if c.status in ('archived', 'completed', 'cancelled') then return action_gateway.finish_intent(i.intent_id, 'refused', 'CAMPAIGN_CLOSED', '{}'::jsonb); end if;
        if jsonb_typeof(p -> 'changes') is distinct from 'object' or p -> 'changes' = '{}'::jsonb then return action_gateway.finish_intent(i.intent_id, 'refused', 'NOTHING_TO_ADJUST', '{}'::jsonb); end if;
        -- bounded: the daily cap (<= the 10,000 global limit) and the pace ONLY
        for k, v in select * from jsonb_each(p -> 'changes') loop
          if k = 'daily_cap' then
            if jsonb_typeof(v) <> 'number' or (v #>> '{}')::numeric <> trunc((v #>> '{}')::numeric) or (v #>> '{}')::numeric < 0 or (v #>> '{}')::numeric > 10000 then
              return action_gateway.finish_intent(i.intent_id, 'refused', 'THROUGHPUT_OUT_OF_BOUNDS', jsonb_build_object('field', k));
            end if;
          elsif k = 'send_interval_seconds' then
            if jsonb_typeof(v) <> 'number' or (v #>> '{}')::numeric <> trunc((v #>> '{}')::numeric) or (v #>> '{}')::numeric < 15 or (v #>> '{}')::numeric > 3600 then
              return action_gateway.finish_intent(i.intent_id, 'refused', 'THROUGHPUT_OUT_OF_BOUNDS', jsonb_build_object('field', k));
            end if;
          elsif k = 'campaign_size' then
            if jsonb_typeof(v) <> 'string' or (v #>> '{}') not in ('all', 'custom') then
              return action_gateway.finish_intent(i.intent_id, 'refused', 'THROUGHPUT_OUT_OF_BOUNDS', jsonb_build_object('field', k));
            end if;
          elsif k in ('contact_window_start', 'contact_window_end') then
            if jsonb_typeof(v) <> 'string' or (v #>> '{}') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' or (v #>> '{}') < '08:00' or (v #>> '{}') > '21:00' then
              return action_gateway.finish_intent(i.intent_id, 'refused', 'WINDOW_OUTSIDE_POLICY', jsonb_build_object('field', k));
            end if;
          elsif k = 'total_cap' then
            if jsonb_typeof(v) <> 'number' or (v #>> '{}')::numeric <> trunc((v #>> '{}')::numeric) or (v #>> '{}')::numeric < 1 or (v #>> '{}')::numeric > 100000 then
              return action_gateway.finish_intent(i.intent_id, 'refused', 'THROUGHPUT_OUT_OF_BOUNDS', jsonb_build_object('field', k));
            end if;
          else
            return action_gateway.finish_intent(i.intent_id, 'refused', 'THROUGHPUT_FIELD_NOT_ALLOWED', jsonb_build_object('field', k));
          end if;
        end loop;
        -- the campaign size (lc-drift-1221): the Composer's rule, only while the Composer edits it (draft / built):
        -- all = no total cap; custom = total_cap
        if (p -> 'changes') ? 'campaign_size' or (p -> 'changes') ? 'total_cap' then
          if c.status not in ('draft', 'built') then
            return action_gateway.finish_intent(i.intent_id, 'refused', 'CAMPAIGN_SIZE_NOT_EDITABLE', jsonb_build_object('from_status', c.status));
          end if;
          if (coalesce(p #>> '{changes,campaign_size}', '') = 'custom') is distinct from ((p -> 'changes') ? 'total_cap') then
            return action_gateway.finish_intent(i.intent_id, 'refused', 'CAMPAIGN_SIZE_INVALID', '{}'::jsonb);
          end if;
        end if;
      when 'request_campaign_pause' then
        -- retire a campaign (lc-drift-1221): the lifecycle pause; the policy decides only one that is not sending
        v_cap := 'campaigns.prepare_pause_approval'; v_display := array['from_status', 'bound_snapshot', 'retry_of_approval_id'];
        v_target := jsonb_build_object('campaign_id', p ->> 'campaign_id');
        base := jsonb_build_object('action', 'pause', 'campaign_id', p ->> 'campaign_id', 'reason', p ->> 'reason', 'agent_id', i.agent_id, 'source', v_src);
        select id, lower(btrim(coalesce(status, ''))) status into c from public.campaigns where id = (p ->> 'campaign_id')::uuid;
        if c.id is null then return action_gateway.finish_intent(i.intent_id, 'failed', 'CAMPAIGN_NOT_FOUND', '{}'::jsonb); end if;
        if c.status = 'paused' then return action_gateway.finish_intent(i.intent_id, 'refused', 'ALREADY_PAUSED', '{}'::jsonb); end if;
        -- the lifecycle's pausable states (campaign-state-machine.js, legacy aliases included: live_limited = active,
        -- started = activating, live_scheduled = scheduled)
        if c.status not in ('queued', 'scheduled', 'activating', 'active', 'failed', 'live_limited', 'started', 'live_scheduled') then
          return action_gateway.finish_intent(i.intent_id, 'refused', 'CAMPAIGN_NOT_PAUSABLE', jsonb_build_object('from_status', c.status));
        end if;
      when 'request_campaign_auto_enqueue' then
        v_cap := 'campaigns.prepare_auto_enqueue_approval'; v_display := array[]::text[];
        v_target := jsonb_build_object('control', 'queue_auto_enqueue_enabled');
        base := jsonb_build_object('action', 'auto_enqueue_on', 'reason', p ->> 'reason', 'agent_id', i.agent_id, 'source', v_src);
      else
        return action_gateway.finish_intent(i.intent_id, 'refused', 'WRONG_EXECUTOR', '{}'::jsonb);
    end case;
    -- the request the JS built must be exactly this capability, target and change (display keys excepted)
    if p_request ->> 'capability_id' is distinct from v_cap or (p_request ->> 'capability_version') is distinct from '1'
       or coalesce(p_request -> 'target', 'null'::jsonb) <> v_target
       or (ic - v_display) <> base then
      return action_gateway.finish_intent(i.intent_id, 'refused', 'REQUEST_DOES_NOT_MATCH_INTENT', jsonb_build_object('capability_id', v_cap));
    end if;
    if coalesce(p_request ->> 'snapshot_hash', '') !~ '^[0-9a-f]{64}$' or coalesce(p_request ->> 'payload_hash', '') !~ '^[0-9a-f]{64}$'
       or coalesce(p_request ->> 'idempotency_key', '') !~ '^[0-9a-f]{64}$' or jsonb_typeof(coalesce(p_request -> 'summary', '[]'::jsonb)) <> 'array' then
      return action_gateway.finish_intent(i.intent_id, 'refused', 'REQUEST_MALFORMED', '{}'::jsonb);
    end if;
    -- the bound snapshot is a display key: an object or absent (the runner trusts it only when it hashes to snapshot_hash)
    if ic ? 'bound_snapshot' and jsonb_typeof(ic -> 'bound_snapshot') is distinct from 'object' then
      return action_gateway.finish_intent(i.intent_id, 'refused', 'REQUEST_MALFORMED', jsonb_build_object('field', 'bound_snapshot'));
    end if;
    -- a retry names the request it retries (display key): one of THIS org's autopilot requests of the same capability and
    -- campaign that ended without executing (a terminal request never blocks a new one: the JS key dedupes only live ones)
    if ic ? 'retry_of_approval_id' and not exists (
         select 1 from agent.approval_request x
          where x.approval_id = ic ->> 'retry_of_approval_id' and x.org_id = i.org_id and x.capability_id = v_cap and x.target = v_target
            and (x.state in ('failed', 'refused_drift', 'cancelled', 'expired', 'denied') or (x.state = 'pending' and x.expires_at <= now()))) then
      return action_gateway.finish_intent(i.intent_id, 'refused', 'REQUEST_MALFORMED', jsonb_build_object('field', 'retry_of_approval_id'));
    end if;
    -- ONE autopilot-decidable request per campaign (lc-drift-1221): refused while another autopilot request of the same
    -- campaign is live (pending, unexpired, or executing) and not waiting for a named operator; re-filing the SAME request
    -- (same idempotency key) still returns it. The gateway's per-resource execution lease serializes two filings.
    if v_target ? 'campaign_id' then
      select a.approval_id, a.capability_id, a.state into w
        from agent.approval_request a
       where a.org_id = i.org_id
         and a.capability_id = any (array['campaigns.prepare_launch_approval', 'campaigns.prepare_build_targets_approval', 'campaigns.prepare_throughput_approval',
                                          'campaigns.prepare_auto_enqueue_approval', 'campaigns.prepare_pause_approval'])
         and a.target ->> 'campaign_id' = v_target ->> 'campaign_id'
         and (a.state = 'executing' or (a.state = 'pending' and a.expires_at > now()))
         and a.idempotency_key is distinct from p_request ->> 'idempotency_key'
         and not exists (select 1 from public.campaign_autopilot_audit au where au.approval_id = a.approval_id and au.outcome = 'human_required')
       order by a.created_at
       limit 1;
      if found then
        return action_gateway.finish_intent(i.intent_id, 'refused',
                                            case when w.capability_id = 'campaigns.prepare_launch_approval' then 'LAUNCH_PENDING' else 'CAMPAIGN_CHANGE_PENDING' end,
                                            jsonb_build_object('approval_id', w.approval_id, 'approval_state', w.state, 'pending_capability_id', w.capability_id));
      end if;
    end if;
    v_hex := md5('action_gateway_request:' || i.intent_id::text);
    v_apr := 'apr_' || substr(v_hex, 1, 8) || '-' || substr(v_hex, 9, 4) || '-' || substr(v_hex, 13, 4) || '-' || substr(v_hex, 17, 4) || '-' || substr(v_hex, 21, 12);
    v_secs := least(greatest(coalesce((p_request ->> 'ttl_seconds')::int, 1800), 60), 86400 - 60);
    r := agent.capability_approval_insert(jsonb_build_object(
      'approval_id', v_apr, 'org_id', i.org_id, 'capability_id', v_cap, 'capability_version', 1, 'tier', 'requires_explicit_approval',
      'requested_by', v_sponsor, 'provenance', 'model', 'target', v_target, 'intended_change', ic,
      'summary', coalesce(p_request -> 'summary', '[]'::jsonb), 'snapshot_hash', p_request ->> 'snapshot_hash', 'payload_hash', p_request ->> 'payload_hash',
      'idempotency_key', p_request ->> 'idempotency_key', 'expires_at', now() + make_interval(secs => v_secs), 'created_at', now()));
    if not coalesce((r ->> 'inserted')::boolean, false) and coalesce(r -> 'row' ->> 'state', '') <> 'pending' then
      return action_gateway.finish_intent(i.intent_id, 'refused', 'IDENTICAL_REQUEST_ALREADY_DECIDED',
                                          jsonb_build_object('approval_id', r -> 'row' ->> 'approval_id', 'approval_state', r -> 'row' ->> 'state'));
    end if;
    return action_gateway.finish_intent(i.intent_id, 'succeeded', 'AUTOPILOT_REQUEST_FILED',
                                        jsonb_build_object('approval_id', r -> 'row' ->> 'approval_id', 'capability_id', v_cap, 'deduped', not coalesce((r ->> 'inserted')::boolean, false),
                                                           'expires_at', r -> 'row' ->> 'expires_at', 'decided_by', 'the owner''s campaign autopilot policy, else a named operator (agents never decide)'));
  exception when others then
    return action_gateway.finish_intent(i.intent_id, 'failed', 'DOMAIN_WRITE_FAILED', jsonb_build_object('sqlstate', sqlstate));
  end;
end
$fn$;
comment on function public.action_gateway_dw_autopilot_request(uuid, uuid, jsonb) is 'Action Gateway: the lease-bound writer of the five campaign autopilot REQUEST actions (one pending approval of a fixed capability; one autopilot-decidable request per campaign at a time; the intent''s own agent is stamped as the requester). Decided by the owner''s campaign autopilot policy or a named operator.';

-- ───────────────────────────────────────────── 4. grant sync + request origin (v2) ──
create or replace function public.campaign_autopilot_sync_grants(p_org uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog
as $fn$
declare
  pol public.campaign_autopilot_policy%rowtype; a text; cap text; g action_gateway.capability_grants%rowtype; v_exp timestamptz; v_scope jsonb; v_live boolean;
  minted text[] := '{}'; revoked text[] := '{}'; unregistered text[] := '{}'; kept text[] := '{}';
  caps text[] := array['campaigns.request_launch', 'campaigns.build_targets', 'campaigns.set_throughput', 'campaigns.request_auto_enqueue', 'campaigns.request_pause'];
  v_actor uuid := 'c4a00000-0000-4000-8000-000000000a70';
begin
  select * into pol from public.campaign_autopilot_policy where org_id = p_org order by seq desc limit 1;
  if pol.id is null then return jsonb_build_object('ok', false, 'code', 'POLICY_ABSENT'); end if;
  if not exists (select 1 from agent.operator_membership m where m.org_id = pol.org_id and m.user_id = pol.granted_by and m.role = 'owner') then
    return jsonb_build_object('ok', false, 'code', 'POLICY_GRANTOR_NOT_OWNER');
  end if;
  -- the system actor must never be a login: a real auth user with its id refuses the sync (nothing is granted or kept)
  if to_regclass('auth.users') is not null then
    execute 'select exists (select 1 from auth.users where id = $1)' into v_live using v_actor;
    if v_live then return jsonb_build_object('ok', false, 'code', 'SYSTEM_ACTOR_IS_A_LOGIN'); end if;
  end if;
  -- the decider of record of an auto-approval: a member (the approval trigger requires one), never a login
  insert into agent.operator_membership (org_id, user_id, role, added_by) values (pol.org_id, v_actor, 'operator', 'campaign_autopilot_policy') on conflict do nothing;
  v_live := pol.enabled and pol.expires_at > now();
  v_exp := least(pol.expires_at, now() + interval '365 days');
  -- revoke the five request grants of every agent the policy in force does not name (all of them when it is off)
  for g in select * from action_gateway.capability_grants x
            where x.org_id = pol.org_id and x.revoked_at is null and x.capability = any (caps) and (not v_live or not (x.agent_id = any (pol.allowed_agents))) loop
    update action_gateway.capability_grants set revoked_at = now(), revoked_by = pol.granted_by where grant_id = g.grant_id;
    revoked := revoked || (g.agent_id || ':' || g.capability);
  end loop;
  if v_live then
    v_scope := case when '*' = any (pol.allowed_markets) then '{}'::jsonb else jsonb_build_object('markets', to_jsonb(pol.allowed_markets)) end;
    foreach a in array pol.allowed_agents loop
      if not exists (select 1 from action_gateway.agent_principals p where p.agent_id = a and p.org_id = pol.org_id) then
        unregistered := unregistered || a; continue;
      end if;
      foreach cap in array caps loop
        select * into g from action_gateway.capability_grants x
         where x.org_id = pol.org_id and x.agent_id = a and x.capability = cap and x.revoked_at is null and x.scope = '{}'::jsonb
         order by x.grant_version desc limit 1;
        if g.grant_id is not null and g.expires_at >= v_exp - interval '1 day' then kept := kept || (a || ':' || cap); continue; end if;
        if g.grant_id is not null then
          update action_gateway.capability_grants set revoked_at = now(), revoked_by = pol.granted_by where grant_id = g.grant_id;
        end if;
        insert into action_gateway.capability_grants (org_id, agent_id, capability, grant_version, supersedes_grant_id, max_tier, scope, envelope,
                                                      max_uses_per_hour, max_uses_per_day, max_spend_usd_per_day, max_failures_per_hour, max_cap_hits_per_hour,
                                                      granted_by, valid_from, expires_at)
        values (pol.org_id, a, cap, coalesce(g.grant_version, 0) + 1, g.grant_id, 2, '{}'::jsonb, '{}'::jsonb,
                10000, 100000, 0, 1000, 1000, pol.granted_by, now(), v_exp);
        minted := minted || (a || ':' || cap);
      end loop;
      -- campaigns.read (the read-back): minted only when the agent has none, scoped to the org (the grant's org) and the
      -- policy's markets; an existing owner-minted read is never touched
      if not exists (select 1 from action_gateway.capability_grants x where x.org_id = pol.org_id and x.agent_id = a and x.capability = 'campaigns.read' and x.revoked_at is null) then
        insert into action_gateway.capability_grants (org_id, agent_id, capability, grant_version, max_tier, scope, envelope,
                                                      max_uses_per_hour, max_uses_per_day, max_spend_usd_per_day, max_failures_per_hour, max_cap_hits_per_hour,
                                                      granted_by, valid_from, expires_at)
        values (pol.org_id, a, 'campaigns.read', 1, 1, v_scope, '{}'::jsonb, 10000, 100000, 0, 1000, 1000, pol.granted_by, now(), v_exp);
        minted := minted || (a || ':campaigns.read');
      else
        kept := kept || (a || ':campaigns.read');
      end if;
    end loop;
  end if;
  return jsonb_build_object('ok', true, 'policy_id', pol.id, 'in_force', v_live, 'minted', to_jsonb(minted), 'revoked', to_jsonb(revoked), 'kept', to_jsonb(kept), 'unregistered', to_jsonb(unregistered));
end
$fn$;
comment on function public.campaign_autopilot_sync_grants(uuid) is 'Campaign autopilot: keep the five autopilot request grants of exactly the org''s latest owner policy''s registered allowed agents (all revoked when it is off), a markets-scoped campaigns.read for an agent without one, and the system actor''s membership; granted / revoked by the policy''s owner. service_role only.';

create or replace function public.campaign_autopilot_request_origin(p_approval_id text)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog
as $fn$
  select coalesce((
    select jsonb_build_object('intent_id', i.intent_id, 'org_id', i.org_id, 'agent_id', i.agent_id, 'action', i.action, 'state', i.state)
      from action_gateway.action_outcomes o join action_gateway.action_intents i on i.intent_id = o.intent_id
     where o.status = 'succeeded' and o.code = 'AUTOPILOT_REQUEST_FILED' and o.result ->> 'approval_id' = p_approval_id and i.state = 'succeeded'
       and i.action in ('request_campaign_launch', 'build_campaign_targets', 'set_campaign_throughput', 'request_campaign_auto_enqueue', 'request_campaign_pause')
       -- the approval id the writer derives from THIS intent (a deduped re-filing points at the first intent's approval)
       and p_approval_id = 'apr_' || substr(md5('action_gateway_request:' || i.intent_id::text), 1, 8) || '-' || substr(md5('action_gateway_request:' || i.intent_id::text), 9, 4) || '-'
                           || substr(md5('action_gateway_request:' || i.intent_id::text), 13, 4) || '-' || substr(md5('action_gateway_request:' || i.intent_id::text), 17, 4) || '-'
                           || substr(md5('action_gateway_request:' || i.intent_id::text), 21, 12)
     order by o.recorded_at
     limit 1), 'null'::jsonb)
$fn$;

-- ───────────────────────────────────────────── 5. the outcomes read ────────
create function public.action_gateway_autopilot_facts(p_campaign_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = pg_catalog
as $fn$
  with org as (select action_gateway.request_org() as id),
  pol as (
    select p.* from public.campaign_autopilot_policy p join org on p.org_id = org.id order by p.seq desc limit 1
  ),
  req as (
    select a.* from agent.approval_request a join org on a.org_id = org.id
     where a.capability_id = any (array['campaigns.prepare_launch_approval', 'campaigns.prepare_build_targets_approval', 'campaigns.prepare_throughput_approval',
                                        'campaigns.prepare_auto_enqueue_approval', 'campaigns.prepare_pause_approval'])
       and a.target ->> 'campaign_id' = p_campaign_id::text
     order by a.created_at desc
     limit 10
  )
  select jsonb_build_object(
    'ok', (select id from org) is not null,
    'version', 2,
    -- the owner's policy: in force or not, and its volume numbers only (never its agents or exclusions)
    'policy', (select jsonb_build_object('active', pol.enabled and pol.expires_at > now(), 'daily_ceiling', pol.daily_ceiling,
                                         'max_daily_step_up', pol.max_daily_step_up, 'expires_at', pol.expires_at) from pol),
    -- the auto-queue campaigns that may hold the ceiling, with the feeder's own facts (run-campaign-outbound-feeder.js#
    -- findFeedableCampaigns: a production-launch stamp, or a live (non-proof) queue history); the rule is applied in JS
    -- (campaign-autopilot-policy.js#countsTowardCeiling)
    'campaigns', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', c.id, 'name', left(coalesce(c.name, ''), 80), 'status', lower(btrim(coalesce(c.status, ''))), 'daily_cap', c.daily_cap,
               'auto_queue_enabled', c.auto_queue_enabled, 'auto_send_enabled', c.auto_send_enabled, 'emergency_stop', c.emergency_stop_at is not null,
               'production_launch', coalesce(c.metadata -> 'production_launch', 'null'::jsonb) not in ('null'::jsonb, 'false'::jsonb, '""'::jsonb, '0'::jsonb)
                                    or btrim(coalesce(c.metadata ->> 'converted_to_live_at', '')) <> '',
               'live_queue_history', exists (
                 select 1 from public.send_queue q
                  where q.campaign_id = c.id
                    and lower(coalesce(q.metadata ->> 'no_send', q.metadata ->> 'proof_no_send', 'false')) not in ('true', '1', 'yes', 'on', 'y')
                    and coalesce(q.metadata ->> 'launch_mode', '') <> 'proof_hydration_no_send'))
             order by c.id)
        from public.campaigns c
       where c.auto_queue_enabled is true
         and lower(btrim(coalesce(c.status, ''))) not in ('draft', 'built', 'paused', 'completed', 'archived', 'cancelled', 'failed')), '[]'::jsonb),
    -- this campaign's recent autopilot requests: state, code, changed fields, the last policy check
    'requests', coalesce((
      select jsonb_agg(jsonb_build_object(
               'approval_id', a.approval_id, 'capability_id', a.capability_id,
               'state', case when a.state = 'pending' and a.expires_at <= now() then 'expired' else a.state end,
               'code', case a.state
                         when 'executed' then a.execution_result ->> 'code'
                         when 'failed' then coalesce(a.execution_result ->> 'code', a.execution_result ->> 'error', 'FAILED')
                         when 'refused_drift' then coalesce(a.execution_result ->> 'refused', 'STATE_DRIFTED')
                         when 'cancelled' then coalesce(a.execution_result ->> 'refused', 'CANCELLED')
                         when 'denied' then 'DENIED'
                         when 'expired' then 'EXPIRED'
                         else case when a.expires_at <= now() then 'EXPIRED' end end,
               'changed_fields', a.execution_result -> 'changed_fields',
               'decided_via', a.execution_result ->> 'decided_via',
               'guard_code', a.execution_result ->> 'guard_code', 'blocker_codes', a.execution_result -> 'blocker_codes',
               'launch_ready', a.execution_result -> 'launch_ready', 'readiness_state', a.execution_result ->> 'readiness_state',
               'agent_id', a.intended_change ->> 'agent_id',
               'created_at', a.created_at, 'expires_at', a.expires_at, 'decided_at', a.decided_at,
               'last_check', (select jsonb_build_object('outcome', au.outcome, 'code', au.code, 'at', au.at)
                                from public.campaign_autopilot_audit au where au.approval_id = a.approval_id order by au.at desc, au.id desc limit 1))
             order by a.created_at desc)
        from req a), '[]'::jsonb)
  )
$fn$;
comment on function public.action_gateway_autopilot_facts(uuid) is 'Action Gateway (campaign autopilot outcomes): the policy''s ceiling numbers, the auto-queue campaigns with their feeder facts, and ONE campaign''s recent autopilot requests (state, code, changed fields, last check) for the requesting org. Read only.';

-- ───────────────────────────────────────────── 6. privileges + registration ──
revoke all on function public.action_gateway_autopilot_facts(uuid) from public, anon, authenticated, service_role;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'lc_mcp_reader') then execute 'revoke all on function public.action_gateway_autopilot_facts(uuid) from lc_mcp_reader'; end if;
end $$;
grant execute on function public.action_gateway_autopilot_facts(uuid) to lc_action_gateway;

insert into action_gateway.extensions (kind, name, link, basis) values
  ('definer_function', 'public.action_gateway_autopilot_facts(uuid)', 'PROPOSED_20261221120000_campaign_autopilot_outcomes', null),
  ('domain_write_action', 'request_campaign_pause', 'PROPOSED_20261221120000_campaign_autopilot_outcomes', null),
  ('standing_t2_action', 'request_campaign_pause', 'PROPOSED_20261221120000_campaign_autopilot_outcomes', 'request_only');

-- ───────────────────────────────────────────── 7. the apply refuses unless the role is exactly this ──
do $$
declare v jsonb;
begin
  v := action_gateway.self_check('lc_action_gateway');
  if not coalesce((v ->> 'ok')::boolean, false) then
    raise exception 'campaign_autopilot_outcomes: self-check refused the role: %', v -> 'findings';
  end if;
  if not ('request_campaign_pause' = any (action_gateway.standing_t2_actions())) then
    raise exception 'postcondition: standing_t2_actions() does not list request_campaign_pause';
  end if;
  if has_function_privilege('lc_action_gateway', 'public.campaign_autopilot_sync_grants(uuid)', 'EXECUTE')
     or has_function_privilege('lc_action_gateway', 'public.campaign_autopilot_request_origin(text)', 'EXECUTE') then
    raise exception 'postcondition: the gateway role can reach a service_role autopilot function';
  end if;
  if not has_function_privilege('lc_action_gateway', 'public.action_gateway_autopilot_facts(uuid)', 'EXECUTE')
     or has_function_privilege('anon', 'public.action_gateway_autopilot_facts(uuid)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.action_gateway_autopilot_facts(uuid)', 'EXECUTE') then
    raise exception 'postcondition: the facts read is the gateway''s only';
  end if;
end $$;

notify pgrst, 'reload schema';
