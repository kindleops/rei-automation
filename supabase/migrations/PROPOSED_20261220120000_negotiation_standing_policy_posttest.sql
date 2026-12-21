-- PROPOSED_20261220120000_negotiation_standing_policy_posttest.sql
-- Run AFTER the migration. One transaction, rolled back (the proof block writes nothing that survives). Every check
-- must return ok = true.
begin;
select 'tables exist' as check, to_regclass('public.negotiation_standing_policy') is not null and to_regclass('public.negotiation_standing_mints') is not null as ok
union all select 'born OFF (no policy row)', not exists (select 1 from public.negotiation_standing_policy)
union all select 'gateway role reads neither table', not has_table_privilege('lc_action_gateway', 'public.negotiation_standing_policy', 'SELECT') and not has_table_privilege('lc_action_gateway', 'public.negotiation_standing_mints', 'SELECT')
union all select 'gateway role executes the read + the writer', has_function_privilege('lc_action_gateway', 'public.action_gateway_negotiation_standing_policy()', 'EXECUTE') and has_function_privilege('lc_action_gateway', 'public.action_gateway_dw_negotiation_mint(uuid,uuid)', 'EXECUTE')
union all select 'anon / authenticated execute neither', not has_function_privilege('anon', 'public.action_gateway_dw_negotiation_mint(uuid,uuid)', 'EXECUTE') and not has_function_privilege('authenticated', 'public.action_gateway_negotiation_standing_policy()', 'EXECUTE')
union all select 'envelope_actions lists the mint', action_gateway.envelope_actions() = array['execute_authorized_offer', 'mint_negotiation_send_authorization']::text[]
union all select 'execute_authorized_offer still needs human approvals', pg_get_functiondef('action_gateway.envelope_ref_refusal(uuid,text)'::regprocedure) ~ 'ENVELOPE_SEND_AUTHORIZATION_APPROVAL_INVALID'
union all select 'registered in the extension registry', (select count(*) from action_gateway.extensions where link = 'PROPOSED_20261220120000_negotiation_standing_policy') = 3
union all select 'standing_mint_refusal not executable by public', not has_function_privilege('public', 'action_gateway.standing_mint_refusal(uuid,uuid)', 'EXECUTE')
union all select 'policy table is append-only (trigger present)', exists (select 1 from pg_trigger where tgrelid = 'public.negotiation_standing_policy'::regclass and tgname = 'aa_negotiation_standing_policy_guard')
union all select 'service_role cannot write the policy', not has_table_privilege('service_role', 'public.negotiation_standing_policy', 'INSERT') and not has_table_privilege('service_role', 'public.negotiation_standing_policy', 'UPDATE') and not has_table_privilege('service_role', 'public.negotiation_standing_policy', 'DELETE') and not has_table_privilege('service_role', 'public.negotiation_standing_policy', 'SELECT')
union all select 'service_role reads (never writes) the mint ledger', has_table_privilege('service_role', 'public.negotiation_standing_mints', 'SELECT') and not has_table_privilege('service_role', 'public.negotiation_standing_mints', 'INSERT') and not has_table_privilege('service_role', 'public.negotiation_standing_mints', 'UPDATE') and not has_table_privilege('service_role', 'public.negotiation_standing_mints', 'DELETE')
union all select 'consume enforces the minted amount exactly', pg_get_functiondef('public.negotiation_send_authorization_consume(uuid,text,numeric)'::regprocedure) ~ 'amount_not_the_minted_amount'
union all select 'mint table is immutable (trigger present)', exists (select 1 from pg_trigger where tgrelid = 'public.negotiation_standing_mints'::regclass and tgname = 'negotiation_standing_mints_immutable');

-- PROOF (rolled back with the whole fixture): a non-owner cannot set the policy. Run as a superuser session.
do $$
declare v_org uuid := (select org_id from agent.operator_membership where role = 'owner' limit 1); v_ok boolean := false;
begin
  begin
    insert into public.negotiation_standing_policy (org_id, version, enabled, policy, basis, set_by)
    values (v_org, 1, true, '{"contract":"negotiation.standing_policy.v1"}', 'posttest', gen_random_uuid());
  exception when others then v_ok := sqlerrm like '%OWNER_ONLY%';
  end;
  if not v_ok then raise exception 'posttest: a non-owner set the policy'; end if;
end $$;
rollback;
