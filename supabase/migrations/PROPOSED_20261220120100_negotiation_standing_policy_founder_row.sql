-- =============================================================================
-- PROPOSED_20261220120100_negotiation_standing_policy_founder_row.sql
-- THE OWNER'S ONE-TIME ACT: the standing negotiation policy, version 1, ENABLED, with the founder's 2026-12-20 values.
-- STATUS: PROPOSED. NOT APPLIED. Requires PROPOSED_20261220120000_negotiation_standing_policy.sql.
-- Run in the SQL editor as the org owner's session (set_by is the org's single owner; the table guard refuses anyone else).
-- Values (verbatim source: ~/.agent-command/ops/autonomy-1218/DIRECTIVE.md, "Founder standing offer authority
-- 2026-12-20"; founder decision F2 2026-12-21 "proceed, no value ceiling"):
--   no maximum contract price, no asset-class limit; minimum $15,000 projected net assignment profit (the AGNTEI decision
--   carries the projection and its basis); structures cash, seller finance, subject-to, novation, hybrid, development,
--   portfolio — NONBINDING offers and counters only; residential: 7–45-day closing, as-is, normal closing costs covered
--   (buyer), 10-business-day inspection, assignable; EMD at most $1,000 (price ≤ $250k), $2,500 ($250k–$1M), $5,000
--   ($1M+); commercial / larger (5+ units, commercial, land, development, portfolio): extended due diligence, financing
--   contingencies, phased closings, any closing-cost split, closing up to the table bound (365 days). Binding execution,
--   signing, capital commitments, debt and guarantees are outside the policy. Permit: single use, 48 h default expiry
--   (the existing send-authorization default; ≤ 7 days, the table bound).
-- The JSON below is byte-identical to apps/api/src/lib/domain/negotiation/standing-policy.js#FOUNDER_POLICY_1220
-- (pinned by tests/critical/offer-pipeline-1220-sql.test.mjs).
-- To turn it OFF later: insert version n+1 with enabled = false (same columns, supersedes_policy_id = the latest).
-- Rollback of this row alone: insert the next version with enabled = false (the table is append-only by design).
-- =============================================================================
set local lock_timeout = '5s';

insert into public.negotiation_standing_policy (org_id, version, enabled, policy, basis, set_by)
select m.org_id, 1, true,
       '{"contract":"negotiation.standing_policy.v1","max_contract_price":null,"asset_classes":null,"min_projected_net_profit":15000,"structures":["cash","seller_finance","subject_to","novation","hybrid","development","portfolio"],"offer_kinds":["offer","counter"],"nonbinding_only":true,"earnest_money_tiers":[{"up_to_price":250000,"max_emd":1000},{"up_to_price":1000000,"max_emd":2500},{"up_to_price":null,"max_emd":5000}],"residential":{"closing_days_min":7,"closing_days_max":45,"as_is_required":true,"closing_costs_paid_by":["buyer"],"inspection_business_days_max":10,"assignable_allowed":true,"extended_due_diligence":false,"financing_contingency":false,"phased_closing":false},"commercial":{"closing_days_min":1,"closing_days_max":365,"as_is_required":false,"closing_costs_paid_by":["buyer","seller","split"],"inspection_business_days_max":null,"assignable_allowed":true,"extended_due_diligence":true,"financing_contingency":true,"phased_closing":true},"permit":{"max_sends":1,"default_expires_in_hours":48},"envelope":{"max_moves":3}}'::jsonb,
       'Founder standing offer authority 2026-12-20 (DIRECTIVE.md) + decision F2 2026-12-21: no value ceiling; >= $15k projected net assignment profit; nonbinding only.',
       m.user_id
  from agent.operator_membership m
 where m.role = 'owner'
 limit 1;

-- post-check
do $$
begin
  if (select count(*) from public.negotiation_standing_policy where enabled and version = 1) <> 1 then raise exception 'founder row: version 1 was not written'; end if;
  if (select policy ->> 'min_projected_net_profit' from public.negotiation_standing_policy where version = 1) <> '15000' then raise exception 'founder row: margin mismatch'; end if;
end $$;
