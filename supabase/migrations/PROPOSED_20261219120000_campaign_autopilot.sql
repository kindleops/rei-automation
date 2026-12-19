-- =============================================================================
-- LeadCommand CAMPAIGN AUTOPILOT: the owner's standing campaign policy, its audit trail, the Action Gateway's
-- autopilot request writer and the owner-policy grant sync.
-- STATUS: PROPOSED. NOT APPLIED. ADDITIVE ONLY: it creates two tables, two functions and registry rows; it drops,
-- alters or replaces nothing that exists (no existing function body is touched; the gateway's reviewed lists are
-- extended by rows in action_gateway.extensions, exactly as links #27 to #32 do).
-- Prerequisites (the apply aborts without them): action_gateway (#26) + the extension registry (#27), agent
-- capabilities (agent.approval_request, agent.capability_approval_insert, agent.operator_membership).
-- Rollback: PROPOSED_20261219120000_campaign_autopilot_rollback.sql (deletes this link's registry rows, drops what this
-- creates; REFUSES while an autopilot intent is still pending).
-- Design: apps/api/src/lib/domain/campaigns/campaign-autopilot-policy.js (the pure rules) and
--         apps/api/src/lib/domain/campaigns/campaign-autopilot-runner.js (the policy decider).
-- =============================================================================
--
-- WHAT IT CREATES (everything is born OFF: no policy row, no grant, no control key change)
--   public.campaign_autopilot_policy   append-only, versioned: the LATEST row is the policy in force. Written only by the
--                                      LeadCommand API (service role) on a verified OWNER session (the owner screen);
--                                      a disable is a new row with enabled = false. granted_by must be an org owner
--                                      (trigger). daily_ceiling <= 10,000 (the existing global daily limit).
--   public.campaign_autopilot_audit    append-only: every autopilot decision / execution / refusal / policy change
--                                      (who, policy id, before / after, the checks that ran).
--   public.action_gateway_dw_autopilot_request(uuid, uuid, jsonb)
--                                      the lease-bound writer of the four autopilot REQUEST actions
--                                      (request_campaign_launch, build_campaign_targets, set_campaign_throughput,
--                                      request_campaign_auto_enqueue). Like action_gateway_dw_human_request it files ONE
--                                      agent.approval_request of the action's FIXED capability and verifies every
--                                      authority field against the intent; it also stamps the intent's OWN agent_id
--                                      into the intended change (the autopilot reads the requester from there, never
--                                      from anything the caller sent). Nothing executes here.
--   public.campaign_autopilot_sync_grants()
--                                      takes NO argument: reads the latest policy row and keeps the four autopilot
--                                      request grants (+ campaigns.read) of exactly the policy's allowed agents that are
--                                      registered principals; revokes the four request grants of an agent no longer
--                                      allowed. granted_by / revoked_by = the policy's owner. Executable by service_role
--                                      only (never by lc_action_gateway, anon or authenticated).
--
-- STANDING T2 (request_only): the four autopilot actions. Their own effect is ONE pending decision; the change runs
-- only on the owner's policy (decided by the LeadCommand autopilot runner, every existing check re-run by the same
-- service a human approval runs) or on a named operator's approval.

set local lock_timeout = '5s';
set local statement_timeout = '120s';

-- ───────────────────────────────────────────── 1. prerequisites ─────────────
do $$
begin
  if to_regclass('action_gateway.extensions') is null or to_regprocedure('action_gateway.dw_begin(uuid,uuid,text[])') is null
     or to_regprocedure('action_gateway.finish_intent(uuid,text,text,jsonb)') is null then
    raise exception 'campaign_autopilot: the action gateway (#26) and its extension registry (#27) must be applied first';
  end if;
  if to_regprocedure('agent.capability_approval_insert(jsonb)') is null or to_regclass('agent.operator_membership') is null
     or to_regclass('action_gateway.capability_grants') is null or to_regclass('action_gateway.agent_principals') is null then
    raise exception 'campaign_autopilot: agent capabilities / gateway grants missing';
  end if;
  if to_regclass('public.campaign_autopilot_policy') is not null or to_regclass('public.campaign_autopilot_audit') is not null
     or to_regprocedure('public.action_gateway_dw_autopilot_request(uuid,uuid,jsonb)') is not null
     or to_regprocedure('public.campaign_autopilot_sync_grants()') is not null then
    raise exception 'campaign_autopilot: already applied';
  end if;
  if exists (select 1 from action_gateway.extensions where link = 'PROPOSED_20261219120000_campaign_autopilot') then
    raise exception 'campaign_autopilot: this link is already registered';
  end if;
end $$;

-- ───────────────────────────────────────────── 2. the owner's policy ────────
create table public.campaign_autopilot_policy (
  id                    uuid primary key default gen_random_uuid(),
  org_id                uuid not null,
  enabled               boolean not null,
  allowed_agents        text[] not null default '{}' check (cardinality(allowed_agents) <= 20 and array_to_string(allowed_agents, ',') ~ '^(agt_[a-z0-9][a-z0-9_]{2,40}(,agt_[a-z0-9][a-z0-9_]{2,40})*)?$'),
  allowed_markets       text[] not null default '{}' check (cardinality(allowed_markets) <= 60),
  allowed_strategies    text[] not null default '{}' check (allowed_strategies <@ array['ownership_check', 'consider_selling', 'seller_asking_price']::text[]),
  min_acquisition_score numeric check (min_acquisition_score is null or (min_acquisition_score >= 0 and min_acquisition_score <= 100)),
  excluded_campaign_ids uuid[] not null default '{}' check (cardinality(excluded_campaign_ids) <= 200),
  excluded_flags        text[] not null default '{}' check (cardinality(excluded_flags) <= 40),
  daily_ceiling         integer not null check (daily_ceiling between 0 and 10000),
  max_daily_step_up     integer not null check (max_daily_step_up between 0 and 10000),
  allow_auto_enqueue    boolean not null default false,
  expires_at            timestamptz not null,
  granted_by            uuid not null,
  note                  text check (note is null or length(note) <= 300),
  created_at            timestamptz not null default now(),
  check (expires_at > created_at and expires_at <= created_at + interval '366 days'),
  check (not enabled or (cardinality(allowed_agents) > 0 and cardinality(allowed_markets) > 0 and cardinality(allowed_strategies) > 0))
);
create index campaign_autopilot_policy_latest on public.campaign_autopilot_policy (org_id, created_at desc);
comment on table public.campaign_autopilot_policy is 'Campaign autopilot: the OWNER''s standing campaign policy (append-only versions; the latest row is in force; a disable is a new row). Written only by the LeadCommand API on a verified owner session.';

create table public.campaign_autopilot_audit (
  id           bigint generated always as identity primary key,
  at           timestamptz not null default now(),
  actor        text not null check (length(actor) between 3 and 120),
  policy_id    uuid,
  action       text not null check (action in ('launch', 'build_targets', 'throughput', 'auto_enqueue', 'policy_saved', 'policy_disabled', 'grants_synced', 'run')),
  outcome      text not null check (outcome in ('executed', 'failed', 'refused_drift', 'human_required', 'skipped_stop', 'skipped_policy', 'saved', 'synced', 'error')),
  code         text check (code is null or length(code) <= 80),
  campaign_id  uuid,
  approval_id  text check (approval_id is null or approval_id ~ '^apr_[0-9a-f-]{36}$'),
  before       jsonb check (before is null or octet_length(before::text) <= 4000),
  after        jsonb check (after is null or octet_length(after::text) <= 4000),
  checks       jsonb check (checks is null or octet_length(checks::text) <= 8000)
);
create index campaign_autopilot_audit_campaign on public.campaign_autopilot_audit (campaign_id, at desc);
create index campaign_autopilot_audit_at on public.campaign_autopilot_audit (at desc);
comment on table public.campaign_autopilot_audit is 'Campaign autopilot: append-only audit of every autopilot decision, execution, refusal and policy change.';

create function public.campaign_autopilot_guard()
returns trigger language plpgsql set search_path = pg_catalog
as $fn$
begin
  if tg_op in ('UPDATE', 'DELETE') then
    raise exception using errcode = 'P0001', message = 'CAMPAIGN_AUTOPILOT_APPEND_ONLY: ' || tg_table_name || ' rows are never changed or deleted';
  end if;
  if tg_table_name = 'campaign_autopilot_policy'
     and not exists (select 1 from agent.operator_membership m where m.org_id = new.org_id and m.user_id = new.granted_by and m.role = 'owner') then
    raise exception using errcode = 'P0001', message = 'CAMPAIGN_AUTOPILOT_OWNER_ONLY: the policy is granted by an org owner';
  end if;
  return new;
end
$fn$;
create trigger aa_campaign_autopilot_policy_guard before insert or update or delete on public.campaign_autopilot_policy for each row execute function public.campaign_autopilot_guard();
create trigger aa_campaign_autopilot_audit_guard before update or delete on public.campaign_autopilot_audit for each row execute function public.campaign_autopilot_guard();

alter table public.campaign_autopilot_policy enable row level security;
alter table public.campaign_autopilot_audit enable row level security;
revoke all on public.campaign_autopilot_policy, public.campaign_autopilot_audit from public, anon, authenticated;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'lc_action_gateway') then
    execute 'revoke all on public.campaign_autopilot_policy, public.campaign_autopilot_audit from lc_action_gateway';
  end if;
  if exists (select 1 from pg_roles where rolname = 'lc_mcp_reader') then
    execute 'revoke all on public.campaign_autopilot_policy, public.campaign_autopilot_audit from lc_mcp_reader';
  end if;
end $$;
revoke all on public.campaign_autopilot_policy, public.campaign_autopilot_audit from service_role;
grant select, insert on public.campaign_autopilot_policy, public.campaign_autopilot_audit to service_role;
revoke all on function public.campaign_autopilot_guard() from public, anon, authenticated, service_role;

-- ───────────────────────────────────────────── 3. the autopilot request writer ──
create function public.action_gateway_dw_autopilot_request(p_intent_id uuid, p_lease_token uuid, p_request jsonb)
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
            if jsonb_typeof(v) <> 'number' or (v #>> '{}')::numeric <> trunc((v #>> '{}')::numeric) or (v #>> '{}')::numeric < 2 or (v #>> '{}')::numeric > 3600 then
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

-- ───────────────────────────────────────────── 4. the owner-policy grant sync ──
create function public.campaign_autopilot_sync_grants()
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog
as $fn$
declare
  pol public.campaign_autopilot_policy%rowtype; a text; cap text; g action_gateway.capability_grants%rowtype; v_exp timestamptz;
  minted text[] := '{}'; revoked text[] := '{}'; unregistered text[] := '{}'; kept text[] := '{}';
  caps text[] := array['campaigns.request_launch', 'campaigns.build_targets', 'campaigns.set_throughput', 'campaigns.request_auto_enqueue'];
begin
  select * into pol from public.campaign_autopilot_policy order by created_at desc, id desc limit 1;
  if pol.id is null then return jsonb_build_object('ok', false, 'code', 'POLICY_ABSENT'); end if;
  if not exists (select 1 from agent.operator_membership m where m.org_id = pol.org_id and m.user_id = pol.granted_by and m.role = 'owner') then
    return jsonb_build_object('ok', false, 'code', 'POLICY_GRANTOR_NOT_OWNER');
  end if;
  v_exp := least(pol.expires_at, now() + interval '365 days');
  -- revoke the four request grants of an agent the policy no longer names
  for g in select * from action_gateway.capability_grants x
            where x.org_id = pol.org_id and x.revoked_at is null and x.capability = any (caps) and not (x.agent_id = any (pol.allowed_agents)) loop
    update action_gateway.capability_grants set revoked_at = now(), revoked_by = pol.granted_by where grant_id = g.grant_id;
    revoked := revoked || (g.agent_id || ':' || g.capability);
  end loop;
  foreach a in array pol.allowed_agents loop
    if not exists (select 1 from action_gateway.agent_principals p where p.agent_id = a and p.org_id = pol.org_id) then
      unregistered := unregistered || a; continue;
    end if;
    foreach cap in array caps || array['campaigns.read'] loop
      select * into g from action_gateway.capability_grants x
       where x.org_id = pol.org_id and x.agent_id = a and x.capability = cap and x.revoked_at is null and x.scope = '{}'::jsonb
       order by x.grant_version desc limit 1;
      if g.grant_id is not null and (cap = 'campaigns.read' or g.expires_at >= v_exp - interval '1 day') then kept := kept || (a || ':' || cap); continue; end if;
      if g.grant_id is not null then
        update action_gateway.capability_grants set revoked_at = now(), revoked_by = pol.granted_by where grant_id = g.grant_id;
      end if;
      insert into action_gateway.capability_grants (org_id, agent_id, capability, grant_version, supersedes_grant_id, max_tier, scope, envelope,
                                                    max_uses_per_hour, max_uses_per_day, max_spend_usd_per_day, max_failures_per_hour, max_cap_hits_per_hour,
                                                    granted_by, valid_from, expires_at)
      values (pol.org_id, a, cap, coalesce(g.grant_version, 0) + 1, g.grant_id, case when cap = 'campaigns.read' then 1 else 2 end, '{}'::jsonb, '{}'::jsonb,
              10000, 100000, 0, 1000, 1000, pol.granted_by, now(), v_exp);
      minted := minted || (a || ':' || cap);
    end loop;
  end loop;
  return jsonb_build_object('ok', true, 'policy_id', pol.id, 'minted', to_jsonb(minted), 'revoked', to_jsonb(revoked), 'kept', to_jsonb(kept), 'unregistered', to_jsonb(unregistered));
end
$fn$;
comment on function public.campaign_autopilot_sync_grants() is 'Campaign autopilot: keep the four autopilot request grants (+ campaigns.read) of exactly the latest owner policy''s registered allowed agents; granted / revoked by that owner. No arguments; service_role only.';

-- ───────────────────────────────────────────── 5. privileges + registration ──
revoke all on function public.action_gateway_dw_autopilot_request(uuid, uuid, jsonb) from public, anon, authenticated, service_role;
revoke all on function public.campaign_autopilot_sync_grants() from public, anon, authenticated;
grant execute on function public.action_gateway_dw_autopilot_request(uuid, uuid, jsonb) to lc_action_gateway;
grant execute on function public.campaign_autopilot_sync_grants() to service_role;

insert into action_gateway.extensions (kind, name, link, basis) values
  ('definer_function', 'public.action_gateway_dw_autopilot_request(uuid,uuid,jsonb)', 'PROPOSED_20261219120000_campaign_autopilot', null),
  ('domain_write_action', 'request_campaign_launch', 'PROPOSED_20261219120000_campaign_autopilot', null),
  ('domain_write_action', 'build_campaign_targets', 'PROPOSED_20261219120000_campaign_autopilot', null),
  ('domain_write_action', 'set_campaign_throughput', 'PROPOSED_20261219120000_campaign_autopilot', null),
  ('domain_write_action', 'request_campaign_auto_enqueue', 'PROPOSED_20261219120000_campaign_autopilot', null),
  ('standing_t2_action', 'request_campaign_launch', 'PROPOSED_20261219120000_campaign_autopilot', 'request_only'),
  ('standing_t2_action', 'build_campaign_targets', 'PROPOSED_20261219120000_campaign_autopilot', 'request_only'),
  ('standing_t2_action', 'set_campaign_throughput', 'PROPOSED_20261219120000_campaign_autopilot', 'request_only'),
  ('standing_t2_action', 'request_campaign_auto_enqueue', 'PROPOSED_20261219120000_campaign_autopilot', 'request_only');

-- ───────────────────────────────────────────── 6. the apply refuses unless the role is exactly this ──
do $$
declare v jsonb;
begin
  v := action_gateway.self_check('lc_action_gateway');
  if not coalesce((v ->> 'ok')::boolean, false) then
    raise exception 'campaign_autopilot: self-check refused the role: %', v -> 'findings';
  end if;
  if not ('set_campaign_throughput' = any (action_gateway.standing_t2_actions())) then
    raise exception 'postcondition: standing_t2_actions() does not list the autopilot actions';
  end if;
  if has_function_privilege('lc_action_gateway', 'public.campaign_autopilot_sync_grants()', 'EXECUTE') then
    raise exception 'postcondition: the gateway role can reach the grant sync';
  end if;
end $$;

notify pgrst, 'reload schema';
