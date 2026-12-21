-- PROPOSED_20261220120000_negotiation_standing_policy_rollback.sql
-- Restores links #28's envelope_actions / envelope_ref_refusal EXACTLY (the live definitions of 2026-12-20) and drops
-- what PROPOSED_20261220120000 created. REFUSES while any minted send authorization is still live (revoke them first:
-- insert into public.negotiation_send_authorization_revocations ...), so a rollback never strands a permit an agent holds.
-- The minted envelopes / send authorizations / uses rows themselves are KEPT (immutable negotiation history).
set local lock_timeout = '5s';
set local statement_timeout = '120s';

do $$
begin
  if exists (select 1 from public.negotiation_standing_mints m join public.negotiation_send_authorizations a on a.send_authorization_id = m.send_authorization_id
              where a.expires_at > now() and not exists (select 1 from public.negotiation_send_authorization_revocations r where r.send_authorization_id = a.send_authorization_id)) then
    raise exception 'rollback refused: a minted send permit is still live; revoke it first';
  end if;
  if exists (select 1 from action_gateway.action_intents where action = 'mint_negotiation_send_authorization' and state in ('received', 'authorized', 'executing')) then
    raise exception 'rollback refused: a mint intent is in flight';
  end if;
end $$;

create or replace function action_gateway.envelope_actions()
returns text[] language sql immutable parallel safe set search_path to 'pg_catalog'
as $function$ select array['execute_authorized_offer']::text[] $function$;

CREATE OR REPLACE FUNCTION action_gateway.envelope_ref_refusal(p_intent_id uuid, p_ref text)
 RETURNS text
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
declare
  i action_gateway.action_intents%rowtype;
  a public.negotiation_send_authorizations%rowtype;
  e public.negotiation_envelopes%rowtype;
  v_tk text; v_pid text; v_amount numeric; v_sa uuid;
begin
  select * into i from action_gateway.action_intents where intent_id = p_intent_id;
  if i.intent_id is null then return 'INTENT_NOT_FOUND'; end if;
  if not (i.action = any (action_gateway.envelope_actions())) then return 'ENVELOPE_NOT_ALLOWED_FOR_ACTION'; end if;
  if p_ref is null or p_ref !~ '^send_authorization:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then return 'ENVELOPE_REF_INVALID'; end if;
  v_sa := substr(p_ref, 20)::uuid;
  if (i.params ->> 'send_permit_id') is distinct from v_sa::text then return 'ENVELOPE_REF_NOT_BOUND_TO_INTENT'; end if;
  select t.thread_key into v_tk from public.inbox_thread_state t where t.id::text = i.params ->> 'thread_id';
  v_pid := action_gateway.decode_property_ref(i.params ->> 'property_ref');
  if v_tk is null or v_pid is null or i.resource_type <> 'thread' or i.resource_id is distinct from (i.params ->> 'thread_id') then return 'ENVELOPE_SCOPE_UNRESOLVED'; end if;
  v_amount := case when jsonb_typeof(i.params -> 'amount') = 'number' then (i.params ->> 'amount')::numeric end;
  if v_amount is null or v_amount <= 0 then return 'ENVELOPE_AMOUNT_INVALID'; end if;
  select * into a from public.negotiation_send_authorizations where send_authorization_id = v_sa;
  if a.send_authorization_id is null then return 'ENVELOPE_SEND_AUTHORIZATION_NOT_FOUND'; end if;
  if a.scope_key <> action_gateway.scope_key_of(v_tk, v_pid) or a.property_id <> v_pid or a.thread_ref <> action_gateway.thread_ref_of(v_tk) then return 'ENVELOPE_SCOPE_MISMATCH'; end if;
  if exists (select 1 from public.negotiation_send_authorization_revocations r where r.send_authorization_id = a.send_authorization_id) then return 'ENVELOPE_SEND_AUTHORIZATION_REVOKED'; end if;
  if clock_timestamp() < a.valid_from or clock_timestamp() >= a.expires_at then return 'ENVELOPE_SEND_AUTHORIZATION_EXPIRED'; end if;
  select * into e from public.negotiation_envelopes where envelope_id = a.envelope_id;
  if e.envelope_id is null or e.version <> a.envelope_version or e.scope_key <> a.scope_key then return 'ENVELOPE_MISMATCH'; end if;
  if exists (select 1 from public.negotiation_envelope_revocations r where r.envelope_id = e.envelope_id) then return 'ENVELOPE_REVOKED'; end if;
  if exists (select 1 from public.negotiation_envelopes n where n.scope_key = e.scope_key and n.version > e.version) then return 'ENVELOPE_SUPERSEDED'; end if;
  if clock_timestamp() < e.valid_from or clock_timestamp() >= e.expires_at then return 'ENVELOPE_EXPIRED'; end if;
  if v_amount > a.ceiling or v_amount > e.max_price then return 'ENVELOPE_AMOUNT_ABOVE_CEILING'; end if;
  if (select count(*) from public.negotiation_send_authorization_uses u where u.send_authorization_id = a.send_authorization_id and u.use_key <> 'gw:' || i.intent_id::text) >= a.max_sends then
    return 'ENVELOPE_SEND_BUDGET_EXHAUSTED';
  end if;
  -- the HUMAN approval records behind both grants (executed, approved, decided by an org member)
  if not exists (select 1 from agent.approval_request ap where ap.approval_id = a.approval_id and ap.org_id = i.org_id
                   and ap.capability_id = 'pipeline.prepare_negotiation_send_authorization' and ap.state = 'executed' and ap.decision = 'approve'
                   and exists (select 1 from agent.operator_membership m where m.org_id = ap.org_id and m.user_id = ap.decided_by)) then
    return 'ENVELOPE_SEND_AUTHORIZATION_APPROVAL_INVALID';
  end if;
  if not exists (select 1 from agent.approval_request ap where ap.approval_id = e.approval_id and ap.org_id = i.org_id
                   and ap.capability_id in ('pipeline.grant_negotiation_envelope', 'agent_actions.authorize_action') and ap.state = 'executed' and ap.decision = 'approve'
                   and exists (select 1 from agent.operator_membership m where m.org_id = ap.org_id and m.user_id = ap.decided_by)) then
    return 'ENVELOPE_APPROVAL_INVALID';
  end if;
  return null;
end
$function$;

delete from action_gateway.extensions where link = 'PROPOSED_20261220120000_negotiation_standing_policy';
drop function public.action_gateway_dw_negotiation_mint(uuid, uuid);
drop function public.action_gateway_negotiation_standing_policy();
drop function action_gateway.standing_mint_refusal(uuid, uuid);
-- the mint ledger and the policy history are evidence: renamed, never dropped
alter table public.negotiation_standing_mints rename to negotiation_standing_mints_rolled_back_20261220;
alter table public.negotiation_standing_policy rename to negotiation_standing_policy_rolled_back_20261220;
notify pgrst, 'reload schema';
