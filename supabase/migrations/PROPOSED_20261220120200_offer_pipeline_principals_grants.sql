-- =============================================================================
-- PROPOSED_20261220120200_offer_pipeline_principals_grants.sql
-- OWNER SQL (one time): Aurelius as an Action Gateway principal acting through the AGNTEI service, and the capability
-- to mint standing-policy send permits. STATUS: PROPOSED. NOT APPLIED. Run in the SQL editor as the org owner.
-- Requires PROPOSED_20261220120000_negotiation_standing_policy.sql (the mint action) and the service principals link.
-- Rollback: PROPOSED_20261220120200_offer_pipeline_principals_grants_rollback.sql
-- =============================================================================
-- WHAT IT DOES
--   1. agt_aurelius: a new agent principal like agt_rowan (no credential of its own: it acts only through svc_agntei),
--      tier ceiling 4 (T4 = financial: the mint), the same sponsor / creator / expiry / read scopes as agt_rowan.
--   2. svc_agntei -> agt_aurelius delegate, with AURELIUS'S Ed25519 PUBLIC key (the acting-assertion key AGNTEI signs
--      Aurelius's calls with; a public key, not a secret). REPLACE the placeholder below before running; the block refuses
--      the placeholder.
--   3. svc_agntei tier ceiling 3 -> 4: the effective ceiling of a delegated call is min(agent, service), so a T4 mint
--      through the service needs both at 4. No other agent gains anything: every agent's own ceiling and grants still
--      bind (all other delegates stay at ceiling 3; no other agent holds a T4 grant).
--   4. Aurelius's grants (owner-granted, 30 days like the existing grants, the same caps as the acquisitions agents):
--        negotiation.mint_send_authorization  T4  the standing-policy send permit (the founder's standing authority)
--        offers.prepare                       T4  read: the engine's valuation / MAO / opening (prepare_acquisition_offer)
--        conversation.read_context            T1  read: the thread
--        records.read                         T1  read: the synchronized record
--        events.read / controls.read / leads.read_assignment  T1  reads
--      The pipeline.* capabilities (pipeline.grant_negotiation_envelope / pipeline.prepare_negotiation_send_authorization)
--      are NOT needed and NOT granted: they are the operator-only per-envelope path the standing policy replaces.
--   The certified acquisitions agents (agt_sloane …) need NOTHING new: they already hold conversation.queue_agent_text
--   (standing) and name Aurelius's send_permit_id in their text.
set local lock_timeout = '5s';

do $$
declare
  v_key text := 'yiu5xSPnrKo86qHHViqfN-FXt9g_JkzG2cK7nZ7539M';   -- ← REPLACE with Aurelius's registered public key (same format as the other delegates' assertion_key)
  r action_gateway.agent_principals%rowtype;
  v_owner uuid;
  v_cap text;
  v_tier smallint;
begin
  if v_key like '<%' then raise exception 'replace the placeholder with Aurelius''s Ed25519 public key first'; end if;
  select * into r from action_gateway.agent_principals where agent_id = 'agt_rowan';
  if r.agent_id is null then raise exception 'precondition: agt_rowan (the template principal) is missing'; end if;
  if exists (select 1 from action_gateway.agent_principals where agent_id = 'agt_aurelius') then raise exception 'precondition: agt_aurelius already exists'; end if;
  if to_regprocedure('public.action_gateway_dw_negotiation_mint(uuid,uuid)') is null then raise exception 'precondition: PROPOSED_20261220120000 is not applied'; end if;
  select user_id into v_owner from agent.operator_membership where org_id = r.org_id and role = 'owner' limit 1;

  -- 1. the principal
  insert into action_gateway.agent_principals (agent_id, org_id, display_name, sponsor_user_id, credential_digest, credential_rotated_at, credential_expires_at, tier_ceiling, read_scopes, status, created_by)
  values ('agt_aurelius', r.org_id, 'aurelius', r.sponsor_user_id, null, now(), r.credential_expires_at, 4, r.read_scopes, 'active', v_owner);

  -- 2. the delegate
  insert into action_gateway.service_delegates (service_principal_id, agent_principal_id, org_id, enabled, created_by, assertion_key)
  values ('svc_agntei', 'agt_aurelius', r.org_id, true, v_owner, v_key);

  -- 3. the service ceiling
  update action_gateway.service_principals set tier_ceiling = 4 where service_id = 'svc_agntei' and tier_ceiling = 3;

  -- 4. the grants
  for v_cap, v_tier in select * from (values ('negotiation.mint_send_authorization', 4::smallint), ('offers.prepare', 4::smallint), ('conversation.read_context', 1::smallint),
                                             ('records.read', 1::smallint), ('events.read', 1::smallint), ('controls.read', 1::smallint), ('leads.read_assignment', 1::smallint)) g(c, t) loop
    insert into action_gateway.capability_grants (org_id, agent_id, capability, grant_version, max_tier, scope, envelope, max_uses_per_hour, max_uses_per_day, max_spend_usd_per_day,
                                                  max_failures_per_hour, max_cap_hits_per_hour, granted_by, valid_from, expires_at, standing_seller_facing, standing_basis)
    values (r.org_id, 'agt_aurelius', v_cap, 1, v_tier, '{}'::jsonb, '{}'::jsonb, 1000, 10000, 0, 50, 50, v_owner, now(), now() + interval '30 days', false,
            case when v_cap = 'negotiation.mint_send_authorization' then 'Founder standing offer authority 2026-12-20 + F2 2026-12-21 (standing negotiation policy v1)' end);
  end loop;
end $$;

-- post-checks
select 'aurelius active at T4, no own credential' as check, exists (select 1 from action_gateway.agent_principals where agent_id = 'agt_aurelius' and status = 'active' and tier_ceiling = 4 and credential_digest is null) as ok
union all select 'delegate enabled', exists (select 1 from action_gateway.service_delegates where service_principal_id = 'svc_agntei' and agent_principal_id = 'agt_aurelius' and enabled)
union all select 'service ceiling 4', exists (select 1 from action_gateway.service_principals where service_id = 'svc_agntei' and tier_ceiling = 4 and status = 'active')
union all select 'mint granted at T4', exists (select 1 from action_gateway.capability_grants where agent_id = 'agt_aurelius' and capability = 'negotiation.mint_send_authorization' and max_tier = 4 and revoked_at is null)
union all select 'no other agent holds a T4 grant', not exists (select 1 from action_gateway.capability_grants where agent_id <> 'agt_aurelius' and max_tier = 4 and revoked_at is null and expires_at > now())
union all select 'no pipeline.* grant', not exists (select 1 from action_gateway.capability_grants where capability like 'pipeline.%' and revoked_at is null);
