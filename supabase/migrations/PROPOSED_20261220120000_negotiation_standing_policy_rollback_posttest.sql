-- PROPOSED_20261220120000_negotiation_standing_policy_rollback_posttest.sql
select 'envelope_actions restored' as check, action_gateway.envelope_actions() = array['execute_authorized_offer']::text[] as ok
union all select 'envelope_ref_refusal restored (#28 body, no standing branch)', pg_get_functiondef('action_gateway.envelope_ref_refusal(uuid,text)'::regprocedure) ~ 'ENVELOPE_SEND_AUTHORIZATION_APPROVAL_INVALID'
                                                                              and pg_get_functiondef('action_gateway.envelope_ref_refusal(uuid,text)'::regprocedure) !~ 'standing'
union all select 'writer + read + refusal dropped', to_regprocedure('public.action_gateway_dw_negotiation_mint(uuid,uuid)') is null and to_regprocedure('public.action_gateway_negotiation_standing_policy()') is null
                                                    and to_regprocedure('action_gateway.standing_mint_refusal(uuid,uuid)') is null
union all select 'registry rows removed', not exists (select 1 from action_gateway.extensions where link = 'PROPOSED_20261220120000_negotiation_standing_policy')
union all select 'history kept (renamed)', to_regclass('public.negotiation_standing_mints_rolled_back_20261220') is not null and to_regclass('public.negotiation_standing_policy_rolled_back_20261220') is not null
union all select 'consume restored (#28 body exactly)', md5(pg_get_functiondef('public.negotiation_send_authorization_consume(uuid,text,numeric)'::regprocedure)) = '99580da0440e3322761b88a99575f4ea';
