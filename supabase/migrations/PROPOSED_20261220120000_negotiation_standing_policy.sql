-- =============================================================================
-- PROPOSED_20261220120000_negotiation_standing_policy.sql
-- THE OWNER'S STANDING NEGOTIATION POLICY + the standing-policy SEND PERMIT (mint_negotiation_send_authorization, T4).
-- STATUS: PROPOSED. NOT APPLIED. Owner approval required. Additive. Born OFF: the policy table is created EMPTY, and no
-- row = no policy = every mint refused STANDING_POLICY_OFF. The founder's 2026-12-20 values are a SEPARATE file
-- (PROPOSED_20261220120100_negotiation_standing_policy_founder_row.sql): applying that row is the owner's one-time act.
-- Requires links #26 (action_gateway), #27 (the extension registry), #28 (t34: envelopes, send authorizations, their
-- uses, envelope_ref_refusal, authorize_envelope) and the service principals link.
-- Pre-test: PROPOSED_20261220120000_negotiation_standing_policy_pretest.sql
-- Post-test: PROPOSED_20261220120000_negotiation_standing_policy_posttest.sql
-- Rollback: PROPOSED_20261220120000_negotiation_standing_policy_rollback.sql (+ _rollback_posttest.sql)
-- =============================================================================
--
-- WHY (founder 2026-12-20, "offer pipeline automation"; audit ~/.agent-command/ops/offer-pipeline-1220): 100% of priced
-- agent texts are refused because a priced send needs a live envelope + send authorization (8.5.21), both operator-only
-- per envelope, and production has 0 of each. The owner rule stays: EVERY priced send has its OWN distinct send
-- authorization. What changes is the issuer: one STANDING OWNER POLICY, under which an AGNTEI pricing decision for one
-- thread + property mints exactly one envelope version + one single-use send authorization bound to that thread,
-- property, amount, terms and expiry. Outside the policy: refused with the reason. Every mint is recorded.
--
-- WHAT IT CREATES
--   public.negotiation_standing_policy     versioned, append-only (UPDATE / DELETE refused). The LATEST version is the
--                                          policy; enabled = false in a new version turns it off. Owner-written only
--                                          (the set_by must be an org OWNER). The gateway role cannot read it.
--   public.negotiation_standing_mints      one immutable row per mint: the decision (id, kind, amount, max, structure,
--                                          terms, projected net profit + basis), the policy version, the agent and the
--                                          service it came through, the envelope + send authorization it created. One
--                                          mint per AGNTEI decision id (unique) and per intent (unique).
--   public.action_gateway_negotiation_standing_policy()   (definer read, lc_action_gateway) the latest version.
--   action_gateway.standing_mint_refusal(uuid, uuid)       every policy rule, re-judged in the database over the
--                                          intent's stored params (mirror of negotiation/standing-policy.js#evaluateMint).
--   action_gateway.envelope_actions()      + 'mint_negotiation_send_authorization'
--   action_gateway.envelope_ref_refusal()  #28's body EXACTLY, plus ONE leading branch: for the mint action the ref is
--                                          standing_policy:<policy_id> and the refusal is standing_mint_refusal. (For
--                                          execute_authorized_offer nothing changes: human approval records required.)
--   public.action_gateway_dw_negotiation_mint(uuid, uuid)  the ONE lease-bound writer: re-judges, then writes the next
--                                          envelope version (superseding any earlier one: one live permit per scope),
--                                          ONE send authorization (max_sends 1, ceiling = the exact amount, terms = the
--                                          exact decision) and the mint row, in one transaction. Exactly once per intent.
-- The minted rows carry approval_id 'apr_<fresh uuid>' (the tables' CHECK shape; envelope and send authorization each
-- their own, as the insert guard requires) and granted_by 'standing_policy:v<version>': they reference NO
-- agent.approval_request, so they can never authorize execute_authorized_offer (whose envelope_ref_refusal still
-- requires executed human approvals) — only an agent text (queue_agent_text + send_permit_id), whose validator holds the
-- text to exactly the minted amount and terms and whose handoff consumes the ONE use.

set local lock_timeout = '5s';
set local statement_timeout = '120s';

-- ───────────────────────────────────────────── 1. prerequisites ─────────────
do $$
declare t text;
begin
  if md5(pg_get_functiondef('public.negotiation_send_authorization_consume(uuid,text,numeric)'::regprocedure)) <> '99580da0440e3322761b88a99575f4ea' then
    raise exception 'precondition: negotiation_send_authorization_consume is not #28''s body of 2026-12-20 (re-derive this link)';
  end if;
  foreach t in array array['action_gateway.dw_begin(uuid,uuid,text[])', 'action_gateway.finish_intent(uuid,text,text,jsonb)', 'action_gateway.envelope_ref_refusal(uuid,text)',
                           'action_gateway.envelope_actions()', 'action_gateway.decode_property_ref(text)', 'action_gateway.scope_key_of(text,text)', 'action_gateway.thread_ref_of(text)',
                           'action_gateway.request_org()', 'action_gateway.self_check(name)', 'public.action_gateway_authorize_envelope(uuid,text,jsonb)'] loop
    if to_regprocedure(t) is null then raise exception 'precondition: % is missing (links #26 / #28)', t; end if;
  end loop;
  foreach t in array array['public.negotiation_envelopes', 'public.negotiation_send_authorizations', 'public.negotiation_send_authorization_uses', 'action_gateway.extensions',
                           'action_gateway.action_intents', 'action_gateway.action_authorizations', 'action_gateway.service_principals', 'public.inbox_thread_state', 'public.properties'] loop
    if to_regclass(t) is null then raise exception 'precondition: % is missing', t; end if;
  end loop;
  if to_regclass('public.negotiation_standing_policy') is not null or to_regclass('public.negotiation_standing_mints') is not null
     or to_regprocedure('public.action_gateway_dw_negotiation_mint(uuid,uuid)') is not null then
    raise exception 'precondition: this link is already applied';
  end if;
  if 'mint_negotiation_send_authorization' = any (action_gateway.envelope_actions()) then raise exception 'precondition: envelope_actions already lists the mint'; end if;
  if pg_get_functiondef('action_gateway.envelope_ref_refusal(uuid,text)'::regprocedure) !~ 'ENVELOPE_SEND_AUTHORIZATION_APPROVAL_INVALID' then
    raise exception 'precondition: envelope_ref_refusal is not #28''s body (re-derive this link against the live definition)';
  end if;
end $$;

-- ───────────────────────────────────────────── 2. the policy (owner-written, versioned) ──
create table public.negotiation_standing_policy (
  policy_id            uuid primary key default gen_random_uuid(),
  org_id               uuid not null,
  version              integer not null check (version between 1 and 100000),
  enabled              boolean not null,
  policy               jsonb not null check (jsonb_typeof(policy) = 'object' and policy ->> 'contract' = 'negotiation.standing_policy.v1' and octet_length(policy::text) <= 16000),
  basis                text not null check (length(basis) between 3 and 2000),
  set_by               uuid not null,
  set_at               timestamptz not null default now(),
  supersedes_policy_id uuid references public.negotiation_standing_policy(policy_id),
  unique (org_id, version),
  check ((version = 1) = (supersedes_policy_id is null))
);
comment on table public.negotiation_standing_policy is 'The owner''s standing negotiation policy (founder 2026-12-20). Versioned, append-only; the latest version per org is the policy; no row = OFF.';

create function public.negotiation_standing_policy_guard()
returns trigger language plpgsql security definer set search_path = pg_catalog as $fn$
declare prev record;
begin
  if tg_op <> 'INSERT' then raise exception using errcode = 'P0001', message = 'NEGOTIATION_POLICY_APPEND_ONLY: a policy changes by a new version, never in place'; end if;
  if not exists (select 1 from agent.operator_membership m where m.org_id = new.org_id and m.user_id = new.set_by and m.role = 'owner') then
    raise exception using errcode = 'P0001', message = 'NEGOTIATION_POLICY_OWNER_ONLY: the standing negotiation policy is set by an org owner';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('negotiation_standing_policy:' || new.org_id::text, 23));
  select policy_id, version into prev from public.negotiation_standing_policy where org_id = new.org_id order by version desc limit 1;
  if prev.policy_id is null and new.version <> 1 then raise exception using errcode = 'P0001', message = 'NEGOTIATION_POLICY_VERSION: the first version is 1'; end if;
  if prev.policy_id is not null and (new.version <> prev.version + 1 or new.supersedes_policy_id is distinct from prev.policy_id) then
    raise exception using errcode = 'P0001', message = 'NEGOTIATION_POLICY_VERSION: a version supersedes exactly the latest';
  end if;
  return new;
end $fn$;
create trigger aa_negotiation_standing_policy_guard before insert or update or delete on public.negotiation_standing_policy for each row execute function public.negotiation_standing_policy_guard();
create trigger aa_no_truncate before truncate on public.negotiation_standing_policy for each statement execute function action_gateway.append_only_guard();
revoke all on public.negotiation_standing_policy from public, anon, authenticated, service_role;
alter table public.negotiation_standing_policy enable row level security;

-- ───────────────────────────────────────────── 3. the mint record (every mint audited) ──
create table public.negotiation_standing_mints (
  mint_id                 uuid primary key default gen_random_uuid(),
  org_id                  uuid not null,
  intent_id               uuid not null unique references action_gateway.action_intents(intent_id),
  agent_id                text not null,
  via_service_id          text,
  policy_id               uuid not null references public.negotiation_standing_policy(policy_id),
  policy_version          integer not null,
  decision_id             text not null check (decision_id ~ '^[A-Za-z0-9_.:-]{3,120}$'),
  scope_key               text not null check (scope_key ~ '^nscope_[0-9a-f]{64}$'),
  thread_ref              text not null check (thread_ref ~ '^thr_[a-p]{12}$'),
  property_id             text not null check (length(property_id) between 1 and 80),
  kind                    text not null check (kind in ('offer', 'counter')),
  structure               text not null check (structure in ('cash', 'seller_finance', 'subject_to', 'novation', 'hybrid', 'development', 'portfolio')),
  term_class              text not null check (term_class in ('residential', 'commercial')),
  amount                  numeric(14,2) not null check (amount > 0 and amount < 1000000000),
  max_price               numeric(14,2) not null check (max_price >= amount and max_price < 1000000000),
  terms                   jsonb not null check (jsonb_typeof(terms) = 'object' and octet_length(terms::text) <= 2000),
  projected_net_profit    numeric(14,2) not null check (projected_net_profit >= 0),
  profit_basis            jsonb not null check (jsonb_typeof(profit_basis) = 'object' and octet_length(profit_basis::text) <= 2000),
  disposition_value       numeric(14,2),
  disposition_source      text not null check (disposition_source in ('buyer_comps', 'dispo_valuation', 'buyer_offer', 'arv_comps', 'income_approach', 'portfolio_model', 'other')),
  disposition_ref         text not null check (length(disposition_ref) between 1 and 160),
  portfolio_property_ids  text[],
  envelope_id             uuid not null references public.negotiation_envelopes(envelope_id),
  envelope_version        integer not null,
  send_authorization_id   uuid not null unique references public.negotiation_send_authorizations(send_authorization_id),
  expires_at              timestamptz not null,
  created_at              timestamptz not null default now(),
  unique (org_id, decision_id)
);
comment on table public.negotiation_standing_mints is 'Every send permit minted under the standing negotiation policy: the AGNTEI decision, the policy version, the envelope + single-use send authorization it created.';
create trigger negotiation_standing_mints_immutable before update or delete on public.negotiation_standing_mints for each row execute function public.negotiation_immutable_guard();
create trigger aa_no_truncate before truncate on public.negotiation_standing_mints for each statement execute function action_gateway.append_only_guard();
revoke all on public.negotiation_standing_mints from public, anon, authenticated, service_role;
-- the Inbox composer's read-only agent context reads mints with the service client (founder F5); it never writes them
grant select on public.negotiation_standing_mints to service_role;
alter table public.negotiation_standing_mints enable row level security;
create index negotiation_standing_mints_scope_idx on public.negotiation_standing_mints (scope_key, created_at desc);

-- ───────────────────────────────────────────── 4. the gateway's read of the policy ──
create function public.action_gateway_negotiation_standing_policy()
returns jsonb language plpgsql stable security definer set search_path = pg_catalog as $fn$
declare p public.negotiation_standing_policy%rowtype;
begin
  if action_gateway.request_org() is null then return null; end if;
  select * into p from public.negotiation_standing_policy where org_id = action_gateway.request_org() order by version desc limit 1;
  if p.policy_id is null then return null; end if;
  return jsonb_build_object('policy_id', p.policy_id, 'version', p.version, 'enabled', p.enabled, 'policy', p.policy, 'set_at', p.set_at);
end $fn$;

-- ───────────────────────────────────────────── 5. the policy, re-judged in the database ──
-- Mirror of apps/api/src/lib/domain/negotiation/standing-policy.js#evaluateMint over the intent's STORED params
-- (params.decision, params.policy_id / policy_version). Returns a refusal code or null.
create function action_gateway.standing_mint_refusal(p_intent_id uuid, p_policy_id uuid)
returns text language plpgsql stable security definer set search_path = pg_catalog as $fn$
declare
  i action_gateway.action_intents%rowtype; p public.negotiation_standing_policy%rowtype; pol jsonb; d jsonb; t jsonb; c jsonb; b jsonb;
  v_amount numeric; v_max numeric; v_profit numeric; v_dispo numeric; v_days integer; v_insp integer; v_emd numeric; v_emd_max numeric; v_tier jsonb;
  v_class text; v_tk text; v_pid text; v_units numeric; v_type text; v_hours integer; v_pf_total integer; v_pf_found integer; v_pf_same integer; v_owner text;
begin
  select * into i from action_gateway.action_intents where intent_id = p_intent_id;
  if i.intent_id is null then return 'INTENT_NOT_FOUND'; end if;
  if i.action <> 'mint_negotiation_send_authorization' or i.tier <> 4 or i.resource_type <> 'thread' then return 'ENVELOPE_NOT_ALLOWED_FOR_ACTION'; end if;
  select * into p from public.negotiation_standing_policy where org_id = i.org_id order by version desc limit 1;
  if p.policy_id is null or not p.enabled then return 'STANDING_POLICY_OFF'; end if;
  if p.policy_id <> p_policy_id or (i.params ->> 'policy_id') is distinct from p.policy_id::text or (i.params ->> 'policy_version') is distinct from p.version::text then return 'STANDING_POLICY_CHANGED'; end if;
  select t2.thread_key into v_tk from public.inbox_thread_state t2 where t2.id::text = i.params ->> 'thread_id';
  v_pid := action_gateway.decode_property_ref(i.params ->> 'property_ref');
  if v_tk is null or v_pid is null or i.resource_id is distinct from (i.params ->> 'thread_id') then return 'SCOPE_UNRESOLVED'; end if;
  if substr(action_gateway.scope_key_of(v_tk, v_pid), 8) is distinct from i.params ->> 'scope_hash' then return 'SCOPE_DRIFTED'; end if;
  pol := p.policy; d := i.params -> 'decision'; t := coalesce(d -> 'terms', '{}'::jsonb); b := coalesce(d -> 'profit_basis', '{}'::jsonb);
  if jsonb_typeof(d) <> 'object' or nullif(d ->> 'decision_id', '') is null then return 'DECISION_INVALID'; end if;
  if exists (select 1 from public.negotiation_standing_mints m where m.org_id = i.org_id and m.decision_id = d ->> 'decision_id' and m.intent_id <> i.intent_id) then return 'DECISION_ALREADY_MINTED'; end if;
  v_amount := (d ->> 'amount')::numeric; v_max := coalesce((d ->> 'max_price')::numeric, v_amount);
  if v_amount is null or v_amount <= 0 or v_amount >= 1000000000 or v_max < v_amount or v_max >= 1000000000 then return 'DECISION_INVALID'; end if;
  if not (coalesce(pol -> 'offer_kinds', '[]'::jsonb) ? (d ->> 'kind')) then return 'KIND_OUTSIDE_POLICY'; end if;
  if not (coalesce(pol -> 'structures', '[]'::jsonb) ? (d ->> 'structure')) then return 'STRUCTURE_OUTSIDE_POLICY'; end if;
  if coalesce((pol ->> 'nonbinding_only')::boolean, true) and (coalesce((d ->> 'binding')::boolean, false) or coalesce((t ->> 'binding')::boolean, false) or coalesce((t ->> 'guarantee')::boolean, false)) then return 'BINDING_OUTSIDE_POLICY'; end if;
  if jsonb_typeof(pol -> 'max_contract_price') = 'number' and v_max > (pol ->> 'max_contract_price')::numeric then return 'PRICE_OUTSIDE_POLICY'; end if;
  -- margin: the decision's projected NET assignment profit and its basis
  v_profit := (d ->> 'projected_net_profit')::numeric; v_dispo := (b ->> 'disposition_value')::numeric;
  if v_profit is null then return 'PROFIT_BASIS_INVALID'; end if;
  if jsonb_typeof(pol -> 'min_projected_net_profit') = 'number' and v_profit < (pol ->> 'min_projected_net_profit')::numeric then return 'PROFIT_BELOW_POLICY_MINIMUM'; end if;
  if nullif(btrim(coalesce(b ->> 'ref', '')), '') is null or coalesce(b ->> 'source', '') not in ('buyer_comps', 'dispo_valuation', 'buyer_offer', 'arv_comps', 'income_approach', 'portfolio_model', 'other')
     or v_dispo is null or v_dispo <= 0 or v_dispo - v_amount < v_profit then return 'PROFIT_BASIS_INVALID'; end if;
  -- term class: the params' class, never looser than the property record says (commercial terms need a commercial / 5+ / land
  -- record or a development / portfolio structure)
  select pr.units_count::numeric, lower(coalesce(pr.property_type, '')) into v_units, v_type from public.properties pr where pr.property_id = v_pid;
  -- LeadCommand's OWN records decide (independent review 2026-12-20): the property record (commercial / 5+ units / land)
  -- or a portfolio of >= 2 RECORDED properties; a caller's structure label never does
  -- a portfolio (re-review 2026-12-20): every other property RECORDED and owned by the deal property's owner
  -- (properties.master_owner_id, non-null): two unrelated properties never make a portfolio
  select nullif(btrim(coalesce(pr.master_owner_id::text, '')), '') into v_owner from public.properties pr where pr.property_id = v_pid;
  select count(*), count(pr.property_id), count(pr.property_id) filter (where v_owner is not null and btrim(coalesce(pr.master_owner_id::text, '')) = v_owner)
    into v_pf_total, v_pf_found, v_pf_same
    from jsonb_array_elements_text(coalesce(i.params -> 'portfolio_property_refs', '[]'::jsonb)) x(ref)
    left join public.properties pr on pr.property_id = action_gateway.decode_property_ref(x.ref);
  if v_pf_total <> v_pf_found then return 'PORTFOLIO_PROPERTY_NOT_FOUND'; end if;
  if v_pf_found <> v_pf_same then return 'PORTFOLIO_PROPERTY_NOT_SAME_OWNER'; end if;
  v_class := case when coalesce(v_units, 0) >= 5 or v_pf_found >= 1
                       or v_type ~ '(commercial|office|retail|industrial|storage|hotel|motel|mobile home park|apartment|land|vacant|lot|mixed)' then 'commercial' else 'residential' end;
  if coalesce(i.params ->> 'term_class', 'residential') = 'commercial' and v_class = 'residential' then return 'TERMS_OUTSIDE_POLICY'; end if;
  v_class := coalesce(i.params ->> 'term_class', 'residential');
  if v_class not in ('residential', 'commercial') then return 'TERMS_OUTSIDE_POLICY'; end if;
  if jsonb_typeof(pol -> 'asset_classes') = 'array' and not (pol -> 'asset_classes' ? v_class) then return 'ASSET_CLASS_OUTSIDE_POLICY'; end if;
  c := coalesce(pol -> v_class, '{}'::jsonb);
  v_days := (t ->> 'closing_days')::integer; v_insp := (t ->> 'inspection_period_business_days')::integer; v_emd := (t ->> 'earnest_money')::numeric;
  if v_days is null or v_days < coalesce((c ->> 'closing_days_min')::integer, 1) or v_days > least(coalesce((c ->> 'closing_days_max')::integer, 365), 365) then return 'TERMS_OUTSIDE_POLICY'; end if;
  if coalesce((c ->> 'as_is_required')::boolean, false) and coalesce((t ->> 'as_is')::boolean, false) is not true then return 'TERMS_OUTSIDE_POLICY'; end if;
  if not (coalesce(c -> 'closing_costs_paid_by', '[]'::jsonb) ? coalesce(t ->> 'closing_costs_paid_by', '')) then return 'TERMS_OUTSIDE_POLICY'; end if;
  if v_insp is null or v_insp < 0 or v_insp > 365 or (jsonb_typeof(c -> 'inspection_business_days_max') = 'number' and v_insp > (c ->> 'inspection_business_days_max')::integer) then return 'TERMS_OUTSIDE_POLICY'; end if;
  if coalesce((t ->> 'assignable')::boolean, false) and coalesce((c ->> 'assignable_allowed')::boolean, false) is not true then return 'TERMS_OUTSIDE_POLICY'; end if;
  if (coalesce((t ->> 'extended_due_diligence')::boolean, false) and coalesce((c ->> 'extended_due_diligence')::boolean, false) is not true)
     or (coalesce((t ->> 'financing_contingency')::boolean, false) and coalesce((c ->> 'financing_contingency')::boolean, false) is not true)
     or (coalesce((t ->> 'phased_closing')::boolean, false) and coalesce((c ->> 'phased_closing')::boolean, false) is not true) then return 'TERMS_OUTSIDE_POLICY'; end if;
  -- earnest money: at most the tier of this price
  v_emd_max := null;
  for v_tier in select x from jsonb_array_elements(coalesce(pol -> 'earnest_money_tiers', '[]'::jsonb)) x loop
    if jsonb_typeof(v_tier -> 'up_to_price') <> 'number' or v_amount <= (v_tier ->> 'up_to_price')::numeric then v_emd_max := (v_tier ->> 'max_emd')::numeric; exit; end if;
  end loop;
  if v_emd is null or v_emd < 0 or v_emd_max is null or v_emd > v_emd_max then return 'TERMS_OUTSIDE_POLICY'; end if;
  v_hours := coalesce((d ->> 'expires_in_hours')::integer, 48);
  if v_hours < 1 or v_hours > 168 then return 'DECISION_INVALID'; end if;
  return null;
end $fn$;

-- ───────────────────────────────────────────── 6. the envelope-ref path learns the standing policy ──
create or replace function action_gateway.envelope_actions()
returns text[] language sql immutable parallel safe set search_path to 'pg_catalog'
as $function$ select array['execute_authorized_offer', 'mint_negotiation_send_authorization']::text[] $function$;

-- #28's body EXACTLY (live definition 2026-12-20), plus the ONE leading branch for the mint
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
  -- founder 2026-12-20: the standing-policy send permit. Its per-use authority is the OWNER's standing negotiation
  -- policy (standing_policy:<policy_id>), every rule re-judged here; it never reaches the human-approval branch below.
  if i.action = 'mint_negotiation_send_authorization' then
    if p_ref is null or p_ref !~ '^standing_policy:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then return 'ENVELOPE_REF_INVALID'; end if;
    return action_gateway.standing_mint_refusal(i.intent_id, substr(p_ref, 17)::uuid);
  end if;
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

-- ───────────────────────────────────────────── 7. the ONE writer of a mint ──
create function public.action_gateway_dw_negotiation_mint(p_intent_id uuid, p_lease_token uuid)
returns jsonb language plpgsql security definer set search_path = pg_catalog as $fn$
declare
  b jsonb; i action_gateway.action_intents%rowtype; v_auth action_gateway.action_authorizations%rowtype; v_code text; v_policy public.negotiation_standing_policy%rowtype;
  d jsonb; t jsonb; v_tk text; v_pid text; v_scope text; v_tref text; v_prev public.negotiation_envelopes%rowtype; v_env public.negotiation_envelopes%rowtype;
  v_sa public.negotiation_send_authorizations%rowtype; v_m public.negotiation_standing_mints%rowtype; v_amount numeric; v_max numeric; v_hours integer; v_days integer;
  v_from timestamptz; v_env_exp timestamptz; v_sa_exp timestamptz; v_terms jsonb; v_c jsonb; v_emd_max numeric; v_tier jsonb; v_class text; v_granted text;
begin
  b := action_gateway.dw_begin(p_intent_id, p_lease_token, array['mint_negotiation_send_authorization']);
  if b ? 'refused' then return b -> 'outcome'; end if;
  i := jsonb_populate_record(null::action_gateway.action_intents, b -> 'intent');
  begin
    -- a re-execution finds the mint this intent already made (exactly once)
    select * into v_m from public.negotiation_standing_mints where intent_id = i.intent_id;
    if v_m.mint_id is not null then
      return action_gateway.finish_intent(i.intent_id, 'succeeded', 'SEND_PERMIT_MINTED', jsonb_build_object('send_permit_id', v_m.send_authorization_id, 'envelope_id', v_m.envelope_id,
        'envelope_version', v_m.envelope_version, 'expires_at', v_m.expires_at, 'amount', v_m.amount, 'decision_id', v_m.decision_id, 'policy_version', v_m.policy_version, 'replayed', true));
    end if;
    select * into v_auth from action_gateway.action_authorizations where intent_id = i.intent_id;
    if v_auth.envelope_ref is null or v_auth.envelope_ref !~ '^standing_policy:' then return action_gateway.finish_intent(i.intent_id, 'refused', 'STANDING_POLICY_REF_REQUIRED', '{}'::jsonb); end if;
    v_code := action_gateway.standing_mint_refusal(i.intent_id, substr(v_auth.envelope_ref, 17)::uuid);
    if v_code is not null then return action_gateway.finish_intent(i.intent_id, 'refused', v_code, jsonb_build_object('stage', 'execution')); end if;
    select * into v_policy from public.negotiation_standing_policy where policy_id = substr(v_auth.envelope_ref, 17)::uuid;
    select t2.thread_key into v_tk from public.inbox_thread_state t2 where t2.id::text = i.params ->> 'thread_id';
    v_pid := action_gateway.decode_property_ref(i.params ->> 'property_ref');
    v_scope := action_gateway.scope_key_of(v_tk, v_pid);
    v_tref := action_gateway.thread_ref_of(v_tk);
    d := i.params -> 'decision'; t := d -> 'terms';
    v_amount := (d ->> 'amount')::numeric; v_max := coalesce((d ->> 'max_price')::numeric, v_amount);
    v_hours := coalesce((d ->> 'expires_in_hours')::integer, coalesce((v_policy.policy #>> '{permit,default_expires_in_hours}')::integer, 48));
    v_days := least(greatest(ceil(v_hours / 24.0)::integer, 1), 30);
    v_class := coalesce(i.params ->> 'term_class', 'residential');
    v_c := coalesce(v_policy.policy -> v_class, '{}'::jsonb);
    for v_tier in select x from jsonb_array_elements(coalesce(v_policy.policy -> 'earnest_money_tiers', '[]'::jsonb)) x loop
      if jsonb_typeof(v_tier -> 'up_to_price') <> 'number' or v_amount <= (v_tier ->> 'up_to_price')::numeric then v_emd_max := (v_tier ->> 'max_emd')::numeric; exit; end if;
    end loop;
    v_granted := 'standing_policy:v' || v_policy.version::text;
    v_from := clock_timestamp();
    v_env_exp := v_from + make_interval(days => v_days);
    v_sa_exp := least(v_from + make_interval(hours => v_hours), v_env_exp);
    -- the exact decision the text must state (agent-text-validator.js#mintedTermsReasons)
    v_terms := jsonb_strip_nulls(jsonb_build_object(
      'contract', 'negotiation.standing_mint.v1', 'decision_id', d ->> 'decision_id', 'kind', d ->> 'kind', 'offer_amount', v_amount, 'structure', d ->> 'structure',
      'closing_days', (t ->> 'closing_days')::integer, 'earnest_money', (t ->> 'earnest_money')::numeric, 'as_is', coalesce((t ->> 'as_is')::boolean, false),
      'closing_costs_paid_by', t ->> 'closing_costs_paid_by', 'inspection_period_business_days', (t ->> 'inspection_period_business_days')::integer,
      'assignable', coalesce((t ->> 'assignable')::boolean, false),
      'extended_due_diligence', case when coalesce((t ->> 'extended_due_diligence')::boolean, false) then true end,
      'financing_contingency', case when coalesce((t ->> 'financing_contingency')::boolean, false) then true end,
      'phased_closing', case when coalesce((t ->> 'phased_closing')::boolean, false) then true end,
      'nonbinding', true, 'term_class', v_class, 'policy_id', v_policy.policy_id, 'policy_version', v_policy.version));
    -- one live permit per scope: the next envelope version supersedes any earlier one (and with it its permits)
    perform pg_advisory_xact_lock(hashtextextended(v_scope, 19));
    select * into v_prev from public.negotiation_envelopes where scope_key = v_scope order by version desc limit 1;
    insert into public.negotiation_envelopes (scope_key, version, thread_ref, property_id, max_price, opening_price, max_moves, closing_window_min_days, closing_window_max_days,
                                              earnest_money_min, earnest_money_max, as_is, closing_costs_paid_by, valid_from, expires_at, granted_by, approval_id,
                                              supersedes_envelope_id, underwriting, underwriting_hash, envelope_hash)
    values (v_scope, coalesce(v_prev.version, 0) + 1, v_tref, v_pid, v_max, case when d ->> 'kind' = 'offer' then v_amount end,
            coalesce((v_policy.policy #>> '{envelope,max_moves}')::integer, 3),
            coalesce((v_c ->> 'closing_days_min')::integer, 1), least(coalesce((v_c ->> 'closing_days_max')::integer, 365), 365),
            0, least(coalesce(v_emd_max, 0), v_max), coalesce((t ->> 'as_is')::boolean, false), t ->> 'closing_costs_paid_by', v_from, v_env_exp, v_granted,
            'apr_' || gen_random_uuid()::text, v_prev.envelope_id,
            jsonb_build_object('source', 'standing_policy', 'decision_id', d ->> 'decision_id', 'projected_net_profit', (d ->> 'projected_net_profit')::numeric, 'profit_basis', d -> 'profit_basis'),
            encode(sha256(convert_to('negotiation.standing_mint.v1|underwriting|' || coalesce((d -> 'profit_basis')::text, '') || '|' || coalesce(d ->> 'projected_net_profit', ''), 'UTF8')), 'hex'),
            encode(sha256(convert_to('negotiation.envelope.v1|standing_policy|' || v_scope || '|' || i.params_hash || '|' || v_from::text || '|' || v_env_exp::text, 'UTF8')), 'hex'))
    returning * into v_env;
    insert into public.negotiation_send_authorizations (scope_key, thread_ref, property_id, envelope_id, envelope_version, ceiling, terms, terms_hash, max_sends, valid_from, expires_at,
                                                        granted_by, approval_id, authorization_hash)
    values (v_scope, v_tref, v_pid, v_env.envelope_id, v_env.version, v_amount, v_terms,
            encode(sha256(convert_to('negotiation.send_authorization.v1|terms|' || v_terms::text, 'UTF8')), 'hex'),
            greatest(coalesce((v_policy.policy #>> '{permit,max_sends}')::integer, 1), 1), v_from, v_sa_exp, v_granted, 'apr_' || gen_random_uuid()::text,
            encode(sha256(convert_to('negotiation.send_authorization.v1|' || v_scope || '|' || v_env.envelope_id::text || '|' || v_amount::text || '|' || v_terms::text || '|' || v_sa_exp::text, 'UTF8')), 'hex'))
    returning * into v_sa;
    insert into public.negotiation_standing_mints (org_id, intent_id, agent_id, via_service_id, policy_id, policy_version, decision_id, scope_key, thread_ref, property_id, kind, structure,
                                                   term_class, amount, max_price, terms, projected_net_profit, profit_basis, disposition_value, disposition_source, disposition_ref,
                                                   portfolio_property_ids, envelope_id, envelope_version, send_authorization_id, expires_at)
    values (i.org_id, i.intent_id, i.agent_id, v_auth.via_service_id, v_policy.policy_id, v_policy.version, d ->> 'decision_id', v_scope, v_tref, v_pid, d ->> 'kind', d ->> 'structure',
            v_class, v_amount, v_max, v_terms, (d ->> 'projected_net_profit')::numeric, d -> 'profit_basis',
            (d #>> '{profit_basis,disposition_value}')::numeric, d #>> '{profit_basis,source}', d #>> '{profit_basis,ref}',
            (select array_agg(action_gateway.decode_property_ref(x)) from jsonb_array_elements_text(i.params -> 'portfolio_property_refs') x),
            v_env.envelope_id, v_env.version, v_sa.send_authorization_id, v_sa_exp)
    returning * into v_m;
    return action_gateway.finish_intent(i.intent_id, 'succeeded', 'SEND_PERMIT_MINTED', jsonb_build_object('send_permit_id', v_sa.send_authorization_id, 'envelope_id', v_env.envelope_id,
      'envelope_version', v_env.version, 'supersedes_version', v_prev.version, 'expires_at', v_sa_exp, 'amount', v_amount, 'decision_id', d ->> 'decision_id', 'policy_version', v_policy.version,
      'max_sends', v_sa.max_sends, 'replayed', false));
  exception when others then
    return action_gateway.finish_intent(i.intent_id, 'failed', 'DOMAIN_WRITE_FAILED', jsonb_build_object('sqlstate', sqlstate));
  end;
end $fn$;
comment on function public.action_gateway_dw_negotiation_mint(uuid, uuid) is 'Action Gateway: the ONE lease-bound writer of mint_negotiation_send_authorization: re-judges the standing policy, then writes one envelope version, one single-use send authorization and the mint record. Never sends.';


-- ───────────────────────────────────────────── 7b. exact amount at consume for minted permits ──
-- #28's body EXACTLY (live definition 2026-12-20), plus ONE branch: a permit whose terms carry offer_amount (minted under
-- the standing policy) is consumed only for exactly that amount (the JS validator's equality, enforced in the database).
CREATE OR REPLACE FUNCTION public.negotiation_send_authorization_consume(p_send_authorization_id uuid, p_use_key text, p_amount numeric)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
declare
  a public.negotiation_send_authorizations%rowtype;
  e public.negotiation_envelopes%rowtype;
  u public.negotiation_send_authorization_uses%rowtype;
  v_used integer;
begin
  if p_use_key is null or p_use_key !~ '^[A-Za-z0-9_.:-]{8,120}$' then return jsonb_build_object('ok', false, 'reason', 'use_key_invalid'); end if;
  if p_amount is null or not (p_amount > 0 and p_amount < 1000000000) then return jsonb_build_object('ok', false, 'reason', 'amount_invalid'); end if;
  -- the authorization row is the lock: concurrent senders on one authorization serialize HERE
  select * into a from public.negotiation_send_authorizations where send_authorization_id = p_send_authorization_id for update;
  if a.send_authorization_id is null then return jsonb_build_object('ok', false, 'reason', 'no_send_authorization'); end if;
  -- a retried send replays its OWN use (same key) instead of taking another
  select * into u from public.negotiation_send_authorization_uses where use_key = p_use_key;
  if u.use_id is not null then
    if u.send_authorization_id <> a.send_authorization_id then return jsonb_build_object('ok', false, 'reason', 'use_key_bound_to_another_authorization'); end if;
    return jsonb_build_object('ok', true, 'replayed', true, 'use_no', u.use_no, 'amount', u.amount);
  end if;
  if exists (select 1 from public.negotiation_send_authorization_revocations r where r.send_authorization_id = a.send_authorization_id) then return jsonb_build_object('ok', false, 'reason', 'revoked'); end if;
  if clock_timestamp() < a.valid_from then return jsonb_build_object('ok', false, 'reason', 'not_yet_valid'); end if;
  if clock_timestamp() >= a.expires_at then return jsonb_build_object('ok', false, 'reason', 'expired'); end if;
  select * into e from public.negotiation_envelopes where envelope_id = a.envelope_id;
  if e.envelope_id is null or e.version <> a.envelope_version then return jsonb_build_object('ok', false, 'reason', 'envelope_mismatch'); end if;
  if exists (select 1 from public.negotiation_envelope_revocations r where r.envelope_id = e.envelope_id) then return jsonb_build_object('ok', false, 'reason', 'envelope_not_live:revoked'); end if;
  if exists (select 1 from public.negotiation_envelopes n where n.scope_key = e.scope_key and n.version > e.version) then return jsonb_build_object('ok', false, 'reason', 'envelope_not_live:superseded'); end if;
  if clock_timestamp() < e.valid_from or clock_timestamp() >= e.expires_at then return jsonb_build_object('ok', false, 'reason', 'envelope_not_live:expired'); end if;
  -- independent review 2026-12-20: a permit MINTED under the standing policy authorizes EXACTLY its decision's amount
  if a.terms ? 'offer_amount' and p_amount <> (a.terms ->> 'offer_amount')::numeric then
    return jsonb_build_object('ok', false, 'reason', 'amount_not_the_minted_amount');
  end if;
  if p_amount > a.ceiling then return jsonb_build_object('ok', false, 'reason', 'amount_above_send_ceiling'); end if;
  if p_amount > e.max_price then return jsonb_build_object('ok', false, 'reason', 'amount_above_envelope_max'); end if;
  select count(*) into v_used from public.negotiation_send_authorization_uses where send_authorization_id = a.send_authorization_id;
  if v_used >= a.max_sends then return jsonb_build_object('ok', false, 'reason', 'send_budget_exhausted', 'used', v_used, 'max_sends', a.max_sends); end if;
  insert into public.negotiation_send_authorization_uses (send_authorization_id, use_no, use_key, amount)
  values (a.send_authorization_id, v_used + 1, p_use_key, p_amount) returning * into u;
  return jsonb_build_object('ok', true, 'replayed', false, 'use_no', u.use_no, 'remaining', a.max_sends - u.use_no);
end
$function$;

-- ───────────────────────────────────────────── 8. privileges + registration ──
revoke all on function public.negotiation_standing_policy_guard(), action_gateway.standing_mint_refusal(uuid, uuid) from public;
revoke all on function public.action_gateway_negotiation_standing_policy(), public.action_gateway_dw_negotiation_mint(uuid, uuid) from public, anon, authenticated, service_role;
grant execute on function public.action_gateway_negotiation_standing_policy(), public.action_gateway_dw_negotiation_mint(uuid, uuid) to lc_action_gateway;

insert into action_gateway.extensions (kind, name, link, basis) values
  ('definer_function', 'public.action_gateway_negotiation_standing_policy()', 'PROPOSED_20261220120000_negotiation_standing_policy', null),
  ('definer_function', 'public.action_gateway_dw_negotiation_mint(uuid,uuid)', 'PROPOSED_20261220120000_negotiation_standing_policy', null),
  ('domain_write_action', 'mint_negotiation_send_authorization', 'PROPOSED_20261220120000_negotiation_standing_policy', null);

-- ───────────────────────────────────────────── 9. postconditions ──
do $$
declare v jsonb;
begin
  v := action_gateway.self_check('lc_action_gateway');
  if not coalesce((v ->> 'ok')::boolean, false) then raise exception 'negotiation_standing_policy: self-check refused the role: %', v -> 'findings'; end if;
  if has_table_privilege('lc_action_gateway', 'public.negotiation_standing_policy', 'SELECT') or has_table_privilege('lc_action_gateway', 'public.negotiation_standing_mints', 'SELECT') then
    raise exception 'postcondition: the gateway role can read the policy / mint tables directly';
  end if;
  if exists (select 1 from public.negotiation_standing_policy) then raise exception 'postcondition: the policy must be born empty (OFF)'; end if;
  if has_table_privilege('service_role', 'public.negotiation_standing_policy', 'INSERT') or has_table_privilege('service_role', 'public.negotiation_standing_policy', 'UPDATE')
     or has_table_privilege('service_role', 'public.negotiation_standing_policy', 'DELETE') or has_table_privilege('service_role', 'public.negotiation_standing_mints', 'INSERT')
     or has_table_privilege('service_role', 'public.negotiation_standing_mints', 'UPDATE') or has_table_privilege('service_role', 'public.negotiation_standing_mints', 'DELETE') then
    raise exception 'postcondition: service_role can write the policy or the mint ledger';
  end if;
  if pg_get_functiondef('public.negotiation_send_authorization_consume(uuid,text,numeric)'::regprocedure) !~ 'amount_not_the_minted_amount' then
    raise exception 'postcondition: consume lost the minted-amount equality';
  end if;
  if pg_get_functiondef('action_gateway.envelope_ref_refusal(uuid,text)'::regprocedure) !~ 'ENVELOPE_SEND_AUTHORIZATION_APPROVAL_INVALID'
     or pg_get_functiondef('action_gateway.envelope_ref_refusal(uuid,text)'::regprocedure) !~ 'standing_mint_refusal' then
    raise exception 'postcondition: envelope_ref_refusal lost a branch';
  end if;
end $$;

notify pgrst, 'reload schema';
