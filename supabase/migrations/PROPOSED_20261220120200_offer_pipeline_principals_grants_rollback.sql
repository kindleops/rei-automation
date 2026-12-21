-- PROPOSED_20261220120200_offer_pipeline_principals_grants_rollback.sql — owner SQL. Revokes (never deletes: the
-- registries are append-only) what the grants file created and puts the service ceiling back to 3.
do $$
declare v_owner uuid := (select user_id from agent.operator_membership where role = 'owner' limit 1);
begin
  update action_gateway.capability_grants set revoked_at = now(), revoked_by = v_owner where agent_id = 'agt_aurelius' and revoked_at is null;
  update action_gateway.service_delegates set enabled = false, disabled_at = now(), disabled_by = v_owner where service_principal_id = 'svc_agntei' and agent_principal_id = 'agt_aurelius';
  update action_gateway.agent_principals set status = 'revoked', revoked_at = now(), revoked_by = v_owner where agent_id = 'agt_aurelius' and status <> 'revoked';
  update action_gateway.service_principals set tier_ceiling = 3 where service_id = 'svc_agntei' and tier_ceiling = 4;
end $$;
select 'aurelius revoked' as check, exists (select 1 from action_gateway.agent_principals where agent_id = 'agt_aurelius' and status = 'revoked') as ok
union all select 'no live aurelius grant', not exists (select 1 from action_gateway.capability_grants where agent_id = 'agt_aurelius' and revoked_at is null)
union all select 'service ceiling 3', exists (select 1 from action_gateway.service_principals where service_id = 'svc_agntei' and tier_ceiling = 3);
