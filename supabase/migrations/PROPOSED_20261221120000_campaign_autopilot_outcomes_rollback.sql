-- ROLLBACK of PROPOSED_20261221120000_campaign_autopilot_outcomes.sql: restores the three function bodies of
-- PROPOSED_20261219120000_campaign_autopilot.sql VERBATIM (generated from that file), drops the outcomes read, removes this
-- link's registry rows, revokes the campaigns.request_pause grants and restores the audit action CHECK (NOT VALID when a
-- retire was already audited: the append-only rows stay). Refuses while a request_campaign_pause intent is pending.
-- Pending campaigns.prepare_pause_approval approvals stay for a named operator (decision history is never deleted).
set local lock_timeout = '5s';
set local statement_timeout = '120s';

do $$
begin
  if exists (select 1 from action_gateway.action_intents
              where action = 'request_campaign_pause' and state in ('received', 'awaiting_approval', 'authorized', 'executing')) then
    raise exception 'campaign_autopilot_outcomes rollback: a request_campaign_pause intent is still pending';
  end if;
end $$;

delete from action_gateway.extensions where link = 'PROPOSED_20261221120000_campaign_autopilot_outcomes';
drop function if exists public.action_gateway_autopilot_facts(uuid);

update action_gateway.capability_grants set revoked_at = now(), revoked_by = granted_by
 where capability = 'campaigns.request_pause' and revoked_at is null;

create or replace function public.action_gateway_dw_autopilot_request(p_intent_id uuid, p_lease_token uuid, p_request jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog
as $fn$
declare
  b jsonb; i action_gateway.action_intents%rowtype; p jsonb; ic jsonb; base jsonb; v_cap text; v_display text[]; v_sponsor uuid; v_hex text; v_apr text;
  v_target jsonb; v_secs integer; r jsonb; c record; k text; v jsonb; v_src text;
begin
  b := action_gateway.dw_begin(p_intent_id, p_lease_token, array['request_campaign_launch', 'build_campaign_targets', 'set_campaign_throughput', 'request_campaign_auto_enqueue']);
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
        v_cap := 'campaigns.prepare_launch_approval'; v_display := array['from_status'];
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
        v_cap := 'campaigns.prepare_build_targets_approval'; v_display := array['from_status'];
        v_target := jsonb_build_object('campaign_id', p ->> 'campaign_id');
        base := jsonb_build_object('action', 'build_targets', 'campaign_id', p ->> 'campaign_id', 'reason', p ->> 'reason', 'agent_id', i.agent_id, 'source', v_src);
        select id, lower(btrim(coalesce(status, ''))) status into c from public.campaigns where id = (p ->> 'campaign_id')::uuid;
        if c.id is null then return action_gateway.finish_intent(i.intent_id, 'failed', 'CAMPAIGN_NOT_FOUND', '{}'::jsonb); end if;
        if c.status not in ('draft', 'built', 'active', 'activating', 'live_limited') then
          return action_gateway.finish_intent(i.intent_id, 'refused', 'CAMPAIGN_NOT_BUILDABLE', jsonb_build_object('from_status', c.status));
        end if;
      when 'set_campaign_throughput' then
        v_cap := 'campaigns.prepare_throughput_approval'; v_display := array['from_status', 'before'];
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
          else
            return action_gateway.finish_intent(i.intent_id, 'refused', 'THROUGHPUT_FIELD_NOT_ALLOWED', jsonb_build_object('field', k));
          end if;
        end loop;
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
comment on function public.action_gateway_dw_autopilot_request(uuid, uuid, jsonb) is 'Action Gateway: the lease-bound writer of the four campaign autopilot REQUEST actions (one pending approval of a fixed capability; the intent''s own agent is stamped as the requester). Decided by the owner''s campaign autopilot policy or a named operator.';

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
  caps text[] := array['campaigns.request_launch', 'campaigns.build_targets', 'campaigns.set_throughput', 'campaigns.request_auto_enqueue'];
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
  -- revoke the four request grants of every agent the policy in force does not name (all of them when it is off)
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
comment on function public.campaign_autopilot_sync_grants(uuid) is 'Campaign autopilot: keep the four autopilot request grants of exactly the org''s latest owner policy''s registered allowed agents (all revoked when it is off), a markets-scoped campaigns.read for an agent without one, and the system actor''s membership; granted / revoked by the policy''s owner. service_role only.';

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
       and i.action in ('request_campaign_launch', 'build_campaign_targets', 'set_campaign_throughput', 'request_campaign_auto_enqueue')
       -- the approval id the writer derives from THIS intent (a deduped re-filing points at the first intent's approval)
       and p_approval_id = 'apr_' || substr(md5('action_gateway_request:' || i.intent_id::text), 1, 8) || '-' || substr(md5('action_gateway_request:' || i.intent_id::text), 9, 4) || '-'
                           || substr(md5('action_gateway_request:' || i.intent_id::text), 13, 4) || '-' || substr(md5('action_gateway_request:' || i.intent_id::text), 17, 4) || '-'
                           || substr(md5('action_gateway_request:' || i.intent_id::text), 21, 12)
     order by o.recorded_at
     limit 1), 'null'::jsonb)
$fn$;


alter table public.campaign_autopilot_audit drop constraint if exists campaign_autopilot_audit_action_check;
do $$
begin
  if exists (select 1 from public.campaign_autopilot_audit where action = 'pause') then
    alter table public.campaign_autopilot_audit add constraint campaign_autopilot_audit_action_check
      check (action in ('launch', 'build_targets', 'throughput', 'auto_enqueue', 'policy_saved', 'policy_disabled', 'grants_synced', 'run')) not valid;
  else
    alter table public.campaign_autopilot_audit add constraint campaign_autopilot_audit_action_check
      check (action in ('launch', 'build_targets', 'throughput', 'auto_enqueue', 'policy_saved', 'policy_disabled', 'grants_synced', 'run'));
  end if;
end $$;

notify pgrst, 'reload schema';
