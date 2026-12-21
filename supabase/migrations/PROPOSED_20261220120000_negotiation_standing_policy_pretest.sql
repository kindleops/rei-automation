-- PROPOSED_20261220120000_negotiation_standing_policy_pretest.sql
-- Run BEFORE the migration (read-only). Every check must return ok = true.
select 'links #26/#28 present' as check, (to_regprocedure('action_gateway.dw_begin(uuid,uuid,text[])') is not null and to_regprocedure('action_gateway.envelope_ref_refusal(uuid,text)') is not null
        and to_regprocedure('public.action_gateway_authorize_envelope(uuid,text,jsonb)') is not null and to_regclass('action_gateway.extensions') is not null) as ok
union all select 'not yet applied', to_regclass('public.negotiation_standing_policy') is null and to_regclass('public.negotiation_standing_mints') is null
union all select 'envelope_actions is #28 (execute_authorized_offer only)', action_gateway.envelope_actions() = array['execute_authorized_offer']::text[]
union all select 'envelope_ref_refusal is #28''s body', pg_get_functiondef('action_gateway.envelope_ref_refusal(uuid,text)'::regprocedure) ~ 'ENVELOPE_SEND_AUTHORIZATION_APPROVAL_INVALID'
                                                       and pg_get_functiondef('action_gateway.envelope_ref_refusal(uuid,text)'::regprocedure) !~ 'standing'
union all select 'consume is #28''s body (md5 of 2026-12-20)', md5(pg_get_functiondef('public.negotiation_send_authorization_consume(uuid,text,numeric)'::regprocedure)) = '99580da0440e3322761b88a99575f4ea'
union all select 'exactly one org owner (the policy setter)', (select count(*) from agent.operator_membership where role = 'owner') = 1
union all select 'baseline: no envelopes / send authorizations yet (informational)', true;
select (select count(*) from public.negotiation_envelopes) as envelopes, (select count(*) from public.negotiation_send_authorizations) as send_authorizations;
