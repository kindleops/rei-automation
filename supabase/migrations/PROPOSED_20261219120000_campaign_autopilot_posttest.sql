-- POSTTEST for PROPOSED_20261219120000_campaign_autopilot.sql. DISPOSABLE DATABASE ONLY:
-- run by scripts/db/run-migration-test.mjs, never against production.
-- One transaction, ends in ROLLBACK. Every probe of the gateway role runs AS lc_action_gateway with the tenant claim.
-- It proves:
--   A. the registry: the four autopilot actions are standing request_only + domain-write actions; complete() refuses
--      them; the self-check stays ok; the gateway role cannot reach the grant sync, the policy or the audit tables;
--   B. the owner's policy: only an org OWNER can grant a row; the ceiling is capped at 10,000; rows are append-only
--      (update / delete refused); the audit is append-only;
--   C. the grant sync: the latest policy's registered allowed agents get the four request grants + campaigns.read,
--      granted by the owner; an unregistered agent is reported; an agent dropped from the policy loses the four
--      request grants (campaigns.read stays);
--   D. the request writer, end to end (open → standing grant → claim → writer): a matching throughput request files
--      ONE pending approval with the INTENT's agent stamped as requester (requested_by = the sponsor); a request that
--      names another agent, an out-of-bounds cap, a pace under the 15 s floor, Vacant Home (the code floor), a launch of a
--      running campaign, a build of a paused campaign are refused and file nothing; the campaign row is never changed;
--   E. the request origin read finds the filing intent (agent + action) and nothing for an unknown approval; the run
--      lease admits one holder at a time; the system actor is a member after a sync; a disabled policy revokes all.
begin;

do $$
declare
  org_a uuid := '00000000-0000-4000-8000-00000000ac01';
  owner_a uuid := '1a2ee0ff-0000-4000-8000-0000000000f1';
  op_a uuid := '1a2ee0ff-0000-4000-8000-0000000000f2';
  dig text := repeat('d4', 32);
  camp uuid := gen_random_uuid(); camp_p uuid := gen_random_uuid();
  g jsonb := '{}'::jsonb; cap text; gid uuid; pol uuid;
  ii uuid; tok uuid; j jsonb; v text; n bigint;
  fails text[] := '{}';
begin
  insert into agent.org (org_id, name) values (org_a, 'autopilot posttest org') on conflict do nothing;
  insert into agent.operator_membership (org_id, user_id, role, added_by) values (org_a, owner_a, 'owner', 'posttest'), (org_a, op_a, 'operator', 'posttest');
  insert into action_gateway.agent_principals (agent_id, org_id, display_name, sponsor_user_id, credential_digest, credential_expires_at, tier_ceiling, created_by)
  values ('agt_cyrus', org_a, 'Cyrus (posttest)', op_a, dig, now() + interval '30 days', 2, owner_a);
  insert into public.campaigns (id, name, status) values (camp, 'autopilot posttest running', 'active'), (camp_p, 'autopilot posttest paused', 'paused');
  insert into public.system_control (key, value) values ('action_gateway_enabled', 'true'), ('action_gateway_tiers', 'T1,T2') on conflict (key) do update set value = excluded.value;
  perform set_config('request.jwt.claim.lc_org', org_a::text, true);

  -- ── A. registry + reach ─────────────────────────────────────────────────────
  foreach v in array array['request_campaign_launch', 'build_campaign_targets', 'set_campaign_throughput', 'request_campaign_auto_enqueue'] loop
    if not (v = any (action_gateway.standing_t2_actions())) then fails := fails || ('A: not standing: ' || v); end if;
    if not (v = any (action_gateway.extension_names('domain_write_action'))) then fails := fails || ('A: not a domain write: ' || v); end if;
  end loop;
  j := action_gateway.self_check('lc_action_gateway');
  if not (j ->> 'ok')::boolean then fails := fails || ('A: self-check ' || (j -> 'findings')::text); end if;
  foreach v in array array['public.campaign_autopilot_sync_grants(uuid)', 'public.campaign_autopilot_request_origin(text)', 'public.campaign_autopilot_try_lease(text,integer)', 'public.campaign_autopilot_release_lease(text)'] loop
    if has_function_privilege('lc_action_gateway', v, 'EXECUTE') or has_function_privilege('anon', v, 'EXECUTE') or has_function_privilege('authenticated', v, 'EXECUTE') then fails := fails || ('A: reachable beyond service_role: ' || v); end if;
    if not has_function_privilege('service_role', v, 'EXECUTE') then fails := fails || ('A: service_role cannot run ' || v); end if;
  end loop;
  if not has_function_privilege('lc_action_gateway', 'public.action_gateway_dw_autopilot_request(uuid,uuid,jsonb)', 'EXECUTE') then fails := fails || 'A: gateway cannot reach its writer'::text; end if;
  if has_function_privilege('anon', 'public.action_gateway_dw_autopilot_request(uuid,uuid,jsonb)', 'EXECUTE') then fails := fails || 'A: anon reaches the writer'::text; end if;
  foreach v in array array['select count(*) from public.campaign_autopilot_policy', 'select count(*) from public.campaign_autopilot_audit',
                           'select count(*) from public.campaign_autopilot_run_lease',
                           'select public.campaign_autopilot_sync_grants(''00000000-0000-4000-8000-00000000ac01'')'] loop
    begin
      execute 'set local role lc_action_gateway';
      execute v;
      execute 'reset role';
      fails := fails || ('A: not refused to the gateway: ' || v);
    exception when others then
      execute 'reset role';
      if sqlstate <> '42501' then fails := fails || format('A: %s refused with %s', v, sqlstate); end if;
    end;
  end loop;
  foreach v in array array['select count(*) from public.campaign_autopilot_policy', 'insert into public.campaign_autopilot_audit (actor, action, outcome) values (''anon'', ''run'', ''error'')'] loop
    begin
      execute 'set local role anon';
      execute v;
      execute 'reset role';
      fails := fails || ('A: not refused to anon: ' || v);
    exception when others then
      execute 'reset role';
      if sqlstate <> '42501' then fails := fails || format('A: anon %s refused with %s', v, sqlstate); end if;
    end;
  end loop;

  -- ── B. the owner's policy ───────────────────────────────────────────────────
  begin
    insert into public.campaign_autopilot_policy (org_id, enabled, allowed_agents, allowed_markets, allowed_strategies, daily_ceiling, max_daily_step_up, expires_at, granted_by)
    values (org_a, true, array['agt_cyrus'], array['*'], array['ownership_check'], 2500, 500, now() + interval '30 days', op_a);
    fails := fails || 'B: an operator (not the owner) granted a policy'::text;
  exception when others then
    if sqlerrm !~ 'CAMPAIGN_AUTOPILOT_OWNER_ONLY' then fails := fails || ('B: non-owner refused with ' || sqlerrm); end if;
  end;
  begin
    insert into public.campaign_autopilot_policy (org_id, enabled, allowed_agents, allowed_markets, allowed_strategies, daily_ceiling, max_daily_step_up, expires_at, granted_by)
    values (org_a, true, array['agt_cyrus'], array['*'], array['ownership_check'], 10001, 500, now() + interval '30 days', owner_a);
    fails := fails || 'B: a ceiling above 10,000 was accepted'::text;
  exception when check_violation then null;
  end;
  begin
    insert into public.campaign_autopilot_policy (org_id, enabled, allowed_agents, allowed_markets, allowed_strategies, excluded_campaign_ids, daily_ceiling, max_daily_step_up, expires_at, granted_by)
    values (org_a, true, array['agt_cyrus'], array['*'], array['ownership_check'], '{}', 2500, 500, now() + interval '30 days', owner_a);
    fails := fails || 'B: a policy without the Vacant Home floor was accepted'::text;
  exception when check_violation then null;
  end;
  begin
    insert into public.campaign_autopilot_policy (org_id, enabled, allowed_agents, allowed_markets, allowed_strategies, daily_ceiling, max_daily_step_up, expires_at, granted_by)
    values (org_a, true, '{}', array['*'], array['ownership_check'], 2500, 500, now() + interval '30 days', owner_a);
    fails := fails || 'B: an enabled policy without agents was accepted'::text;
  exception when check_violation then null;
  end;
  insert into public.campaign_autopilot_policy (org_id, enabled, allowed_agents, allowed_markets, allowed_strategies, daily_ceiling, max_daily_step_up, allow_auto_enqueue, expires_at, granted_by)
  values (org_a, true, array['agt_cyrus', 'agt_ghost'], array['*'], array['ownership_check'], 2500, 500, true, now() + interval '30 days', owner_a) returning id into pol;
  foreach v in array array['update public.campaign_autopilot_policy set daily_ceiling = 9000', 'delete from public.campaign_autopilot_policy'] loop
    begin
      execute v;
      fails := fails || ('B: not append-only: ' || v);
    exception when others then
      if sqlerrm !~ 'CAMPAIGN_AUTOPILOT_APPEND_ONLY' then fails := fails || ('B: ' || v || ' refused with ' || sqlerrm); end if;
    end;
  end loop;
  -- the API writes as service_role: insert (policy + audit) and read work; identity columns need no sequence grant
  execute 'set local role service_role';
  insert into public.campaign_autopilot_audit (actor, policy_id, action, outcome, code) values ('owner:posttest', pol, 'policy_saved', 'saved', 'ENABLED');
  if (select count(*) from public.campaign_autopilot_policy) <> 1 then fails := fails || 'B: service_role cannot read the policy'::text; end if;
  execute 'reset role';
  begin
    update public.campaign_autopilot_audit set code = 'X';
    fails := fails || 'B: the audit is not append-only'::text;
  exception when others then null;
  end;

  -- ── C. the grant sync ───────────────────────────────────────────────────────
  execute 'set local role service_role';
  j := public.campaign_autopilot_sync_grants(org_a);
  execute 'reset role';
  if not coalesce((j ->> 'ok')::boolean, false) or jsonb_array_length(j -> 'minted') <> 5 or j -> 'unregistered' <> '["agt_ghost"]'::jsonb then fails := fails || ('C: first sync ' || j::text); end if;
  if (select count(*) from action_gateway.capability_grants where agent_id = 'agt_cyrus' and revoked_at is null and granted_by = owner_a
        and capability in ('campaigns.request_launch', 'campaigns.build_targets', 'campaigns.set_throughput', 'campaigns.request_auto_enqueue') and max_tier = 2) <> 4 then fails := fails || 'C: request grants'::text; end if;
  if not exists (select 1 from agent.operator_membership where org_id = org_a and user_id = 'c4a00000-0000-4000-8000-000000000a70' and added_by = 'campaign_autopilot_policy') then fails := fails || 'C: the system actor is not a member'::text; end if;
  if (select scope from action_gateway.capability_grants where agent_id = 'agt_cyrus' and capability = 'campaigns.read' and revoked_at is null) <> '{}'::jsonb then fails := fails || 'C: campaigns.read scope (policy markets *)'::text; end if;
  j := public.campaign_autopilot_sync_grants(org_a);
  if jsonb_array_length(j -> 'minted') <> 0 then fails := fails || ('C: a second sync minted again ' || j::text); end if;
  select grant_id into gid from action_gateway.capability_grants where agent_id = 'agt_cyrus' and capability = 'campaigns.set_throughput' and revoked_at is null;
  g := jsonb_build_object('campaigns.set_throughput', gid);
  foreach cap in array array['campaigns.request_launch', 'campaigns.build_targets'] loop
    select grant_id into gid from action_gateway.capability_grants where agent_id = 'agt_cyrus' and capability = cap and revoked_at is null;
    g := g || jsonb_build_object(cap, gid);
  end loop;

  -- ── D. the request writer ───────────────────────────────────────────────────
  foreach v in array array['ok', 'forged_agent', 'out_of_bounds', 'slow_floor', 'vacant', 'launch_running', 'build_paused'] loop
    execute 'set local role lc_action_gateway';
    ii := (public.action_gateway_intent_open(jsonb_build_object('agent_id', 'agt_cyrus',
            'action', case v when 'launch_running' then 'request_campaign_launch' when 'build_paused' then 'build_campaign_targets' else 'set_campaign_throughput' end,
            'capability', case v when 'launch_running' then 'campaigns.request_launch' when 'build_paused' then 'campaigns.build_targets' else 'campaigns.set_throughput' end, 'tier', 2,
            'resource_type', 'campaign', 'resource_id', (case v when 'build_paused' then camp_p when 'vacant' then 'a99fe089-6fe5-4123-a78b-5f7319fee690'::uuid else camp end)::text, 'client_key', 'ap-' || replace(v, '_', '-') || '-01', 'idempotency_key', md5('ap' || v) || md5('ap2' || v),
            'params', case v
              when 'launch_running' then jsonb_build_object('campaign_id', camp, 'start', jsonb_build_object('mode', 'now', 'at', null), 'expected_eligible', null, 'reason', 'launch it', 'agent_id', 'agt_cyrus', 'source', 'action_gateway:agt_cyrus')
              when 'build_paused' then jsonb_build_object('campaign_id', camp_p, 'reason', 'rebuild', 'agent_id', 'agt_cyrus', 'source', 'action_gateway:agt_cyrus')
              else jsonb_build_object('campaign_id', case v when 'vacant' then 'a99fe089-6fe5-4123-a78b-5f7319fee690'::uuid else camp end,
                                      'changes', jsonb_build_object('daily_cap', case v when 'out_of_bounds' then 20000 else 1250 end, 'send_interval_seconds', case v when 'slow_floor' then 5 else 18 end),
                                      'reason', 'scale toward 2,500', 'agent_id', 'agt_cyrus', 'source', 'action_gateway:agt_cyrus') end,
            'params_hash', repeat('f', 64), 'correlation_id', gen_random_uuid())) -> 'intent' ->> 'intent_id')::uuid;
    j := public.action_gateway_authorize(ii, dig, jsonb_build_object('grant_id', g ->> case v when 'launch_running' then 'campaigns.request_launch' when 'build_paused' then 'campaigns.build_targets' else 'campaigns.set_throughput' end,
            'policy_id', 'autopilot.policy', 'policy_version', 'v1'));
    if not coalesce((j ->> 'ok')::boolean, false) then fails := fails || ('D: the standing grant did not authorize ' || v || ': ' || j::text); execute 'reset role'; continue; end if;
    tok := (public.action_gateway_claim(ii, 'pt-worker', 30) ->> 'lease_token')::uuid;
    if v = 'ok' then
      n := (select count(*) from agent.approval_request);
      j := public.action_gateway_complete(ii, tok, 'succeeded', 'FAKE', '{}'::jsonb);
      if j ->> 'reason' is distinct from 'domain_write_action' then fails := fails || ('A: complete() accepted an autopilot action: ' || j::text); end if;
    end if;
    j := public.action_gateway_dw_autopilot_request(ii, tok, jsonb_build_object(
           'capability_id', case v when 'launch_running' then 'campaigns.prepare_launch_approval' when 'build_paused' then 'campaigns.prepare_build_targets_approval' else 'campaigns.prepare_throughput_approval' end,
           'capability_version', 1, 'target', jsonb_build_object('campaign_id', case v when 'build_paused' then camp_p else camp end),
           'intended_change', case v
              when 'launch_running' then jsonb_build_object('action', 'launch', 'campaign_id', camp, 'from_status', 'active', 'start', jsonb_build_object('mode', 'now', 'at', null), 'expected_eligible', null, 'reason', 'launch it', 'agent_id', 'agt_cyrus', 'source', 'action_gateway:agt_cyrus')
              when 'build_paused' then jsonb_build_object('action', 'build_targets', 'campaign_id', camp_p, 'from_status', 'paused', 'reason', 'rebuild', 'agent_id', 'agt_cyrus', 'source', 'action_gateway:agt_cyrus')
              else jsonb_build_object('action', 'throughput', 'campaign_id', camp, 'changes', jsonb_build_object('daily_cap', case v when 'out_of_bounds' then 20000 else 1250 end, 'send_interval_seconds', case v when 'slow_floor' then 5 else 18 end),
                                      'reason', 'scale toward 2,500', 'agent_id', case v when 'forged_agent' then 'agt_sloane' else 'agt_cyrus' end, 'source', 'action_gateway:agt_cyrus',
                                      'from_status', 'active', 'before', jsonb_build_object('daily_cap', 750, 'send_interval_seconds', 45)) end,
           'snapshot_hash', repeat('1', 64), 'payload_hash', repeat('2', 64), 'idempotency_key', md5(v || 'k') || md5(v || 'k2'), 'summary', jsonb_build_array('Set throughput'), 'ttl_seconds', 3600));
    execute 'reset role';
    if v = 'ok' then
      if j ->> 'code' is distinct from 'AUTOPILOT_REQUEST_FILED'
         or not exists (select 1 from agent.approval_request a where a.approval_id = j -> 'result' ->> 'approval_id' and a.state = 'pending' and a.requested_by = op_a
                         and a.capability_id = 'campaigns.prepare_throughput_approval' and a.intended_change ->> 'agent_id' = 'agt_cyrus'
                         and a.intended_change ->> 'source' = 'action_gateway:agt_cyrus' and a.provenance = 'model') then
        fails := fails || ('D: request ' || j::text);
      end if;
      if (select count(*) from agent.approval_request) <> n + 1 then fails := fails || 'D: not exactly one approval'::text; end if;
    end if;
    if v = 'forged_agent' and j ->> 'code' is distinct from 'REQUEST_DOES_NOT_MATCH_INTENT' then fails := fails || ('D: forged requester ' || j::text); end if;
    if v in ('out_of_bounds', 'slow_floor') and j ->> 'code' is distinct from 'THROUGHPUT_OUT_OF_BOUNDS' then fails := fails || ('D: bounds ' || v || ' ' || j::text); end if;
    if v = 'vacant' and j ->> 'code' is distinct from 'CAMPAIGN_NEVER_AUTOPILOT' then fails := fails || ('D: Vacant Home ' || j::text); end if;
    if v = 'ok' then
      -- E. the request origin: the filing intent, from the gateway's own records
      execute 'set local role service_role';
      j := public.campaign_autopilot_request_origin(j -> 'result' ->> 'approval_id');
      if j ->> 'agent_id' is distinct from 'agt_cyrus' or j ->> 'action' is distinct from 'set_campaign_throughput' or j ->> 'intent_id' is distinct from ii::text then fails := fails || ('E: origin ' || coalesce(j::text, 'null')); end if;
      if public.campaign_autopilot_request_origin('apr_00000000-0000-4000-8000-000000000000') <> 'null'::jsonb then fails := fails || 'E: origin of an unknown approval'::text; end if;
      execute 'reset role';
    end if;
    if v = 'launch_running' and j ->> 'code' is distinct from 'CAMPAIGN_NOT_LAUNCHABLE' then fails := fails || ('D: launch of a running campaign ' || j::text); end if;
    if v = 'build_paused' and j ->> 'code' is distinct from 'CAMPAIGN_NOT_BUILDABLE' then fails := fails || ('D: build of a paused campaign ' || j::text); end if;
  end loop;
  if (select count(*) from agent.approval_request where capability_id like 'campaigns.prepare_%') <> 1 then fails := fails || 'D: a refused request filed an approval'::text; end if;
  if (select status from public.campaigns where id = camp) <> 'active' or (select status from public.campaigns where id = camp_p) <> 'paused' then fails := fails || 'D: the writer changed a campaign'::text; end if;
  -- the gateway role can never decide the approval it filed
  begin
    execute 'set local role lc_action_gateway';
    perform agent.capability_approval_transition(org_a, (select approval_id from agent.approval_request where capability_id = 'campaigns.prepare_throughput_approval' limit 1), array['pending'], 'executing', '{}'::jsonb);
    execute 'reset role';
    fails := fails || 'D: the gateway role decided an approval'::text;
  exception when others then
    execute 'reset role';
  end;

  -- ── C (continued). an agent dropped from the policy loses the four request grants ─
  insert into public.campaign_autopilot_policy (org_id, enabled, allowed_agents, allowed_markets, allowed_strategies, daily_ceiling, max_daily_step_up, expires_at, granted_by)
  values (org_a, false, '{}', '{}', '{}', 2500, 500, now() + interval '30 days', owner_a);
  j := public.campaign_autopilot_sync_grants(org_a);
  if jsonb_array_length(j -> 'revoked') <> 4 then fails := fails || ('C: revoke ' || j::text); end if;
  if exists (select 1 from action_gateway.capability_grants where agent_id = 'agt_cyrus' and revoked_at is null and capability <> 'campaigns.read') then fails := fails || 'C: a request grant survived'::text; end if;
  if not exists (select 1 from action_gateway.capability_grants where agent_id = 'agt_cyrus' and revoked_at is null and capability = 'campaigns.read') then fails := fails || 'C: campaigns.read was revoked'::text; end if;

  -- E. the system actor must never be a login: an auth user with its id refuses the sync (probe rolled back by the savepoint)
  begin
    if to_regclass('auth.users') is null then execute 'create table auth.users (id uuid primary key)'; end if;
    execute 'insert into auth.users (id) values ($1)' using 'c4a00000-0000-4000-8000-000000000a70'::uuid;
    j := public.campaign_autopilot_sync_grants(org_a);
    if j ->> 'code' is distinct from 'SYSTEM_ACTOR_IS_A_LOGIN' then fails := fails || ('E: a login with the actor id did not refuse the sync ' || j::text); end if;
    raise exception 'posttest_probe_rollback';
  exception when others then
    if sqlerrm <> 'posttest_probe_rollback' then fails := fails || ('E: actor-login probe ' || sqlerrm); end if;
  end;

  -- E. the run lease: one holder at a time; the holder renews; released, another takes it
  execute 'set local role service_role';
  if not public.campaign_autopilot_try_lease('run-a', 60) then fails := fails || 'E: lease a'::text; end if;
  if public.campaign_autopilot_try_lease('run-b', 60) then fails := fails || 'E: two holders'::text; end if;
  if not public.campaign_autopilot_try_lease('run-a', 60) then fails := fails || 'E: the holder cannot renew'::text; end if;
  perform public.campaign_autopilot_release_lease('run-a');
  if not public.campaign_autopilot_try_lease('run-b', 60) then fails := fails || 'E: released lease not taken'::text; end if;
  execute 'reset role';

  if array_length(fails, 1) > 0 then raise exception 'campaign_autopilot posttest failures: %', array_to_string(fails, ' | '); end if;
  raise notice 'campaign_autopilot posttest: registry, reach, owner-only append-only policy, grant sync, request writer ok';
end $$;

rollback;
