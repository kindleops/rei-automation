// Offer pipeline 2026-12-20: the PROPOSED SQL is pinned to the JS it mirrors (static; the files are not applied here).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { FOUNDER_POLICY_1220, STRUCTURES, PROFIT_BASIS_SOURCES } from '../../src/lib/domain/negotiation/standing-policy.js'
import { MINT_SPEC, MINT_DOMAIN_WRITE } from '../../src/lib/domain/action-gateway/actions/negotiation/mint.js'

const MIG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../supabase/migrations')
const read = (f) => fs.readFileSync(path.join(MIG, f), 'utf8')
const MAIN = read('PROPOSED_20261220120000_negotiation_standing_policy.sql')
const ROW = read('PROPOSED_20261220120100_negotiation_standing_policy_founder_row.sql')
const GRANTS = read('PROPOSED_20261220120200_offer_pipeline_principals_grants.sql')
const RB = read('PROPOSED_20261220120000_negotiation_standing_policy_rollback.sql')

test('the founder row carries EXACTLY FOUNDER_POLICY_1220, enabled, version 1, set by the owner', () => {
  const m = /'(\{"contract":"negotiation\.standing_policy\.v1".*?\})'::jsonb/s.exec(ROW)
  assert.ok(m, 'the policy JSON literal')
  assert.deepEqual(JSON.parse(m[1]), JSON.parse(JSON.stringify(FOUNDER_POLICY_1220)))
  assert.match(ROW, /select m\.org_id, 1, true,/)
  assert.match(ROW, /where m\.role = 'owner'/)
  assert.equal(FOUNDER_POLICY_1220.max_contract_price, null)
  assert.equal(FOUNDER_POLICY_1220.asset_classes, null)
  assert.equal(FOUNDER_POLICY_1220.min_projected_net_profit, 15000)
})

test('the migration is born OFF, mirrors the JS rules, and keeps #28 intact for execute_authorized_offer', () => {
  assert.match(MAIN, /if exists \(select 1 from public\.negotiation_standing_policy\) then raise exception 'postcondition: the policy must be born empty \(OFF\)'/)
  assert.ok(MAIN.includes(`array['mint_negotiation_send_authorization']`), 'dw_begin binds the writer to the mint action')
  assert.ok(MAIN.includes(`create function public.${MINT_DOMAIN_WRITE}(`))
  assert.equal(MINT_SPEC.executor.fn, MINT_DOMAIN_WRITE)
  for (const s of STRUCTURES) assert.ok(MAIN.includes(`'${s}'`), s)
  for (const s of PROFIT_BASIS_SOURCES) assert.ok(MAIN.includes(`'${s}'`), s)
  for (const code of ['STANDING_POLICY_OFF', 'STANDING_POLICY_CHANGED', 'PROFIT_BELOW_POLICY_MINIMUM', 'PROFIT_BASIS_INVALID', 'TERMS_OUTSIDE_POLICY', 'STRUCTURE_OUTSIDE_POLICY', 'KIND_OUTSIDE_POLICY',
    'BINDING_OUTSIDE_POLICY', 'PRICE_OUTSIDE_POLICY', 'ASSET_CLASS_OUTSIDE_POLICY', 'DECISION_ALREADY_MINTED']) assert.ok(MAIN.includes(`'${code}'`), code)
  // the human-approval branch for execute_authorized_offer is unchanged and the rollback restores #28 without the mint
  assert.ok(MAIN.includes('ENVELOPE_SEND_AUTHORIZATION_APPROVAL_INVALID') && MAIN.includes('ENVELOPE_APPROVAL_INVALID'))
  assert.ok(RB.includes('ENVELOPE_SEND_AUTHORIZATION_APPROVAL_INVALID') && !/standing_mint_refusal\(i\.intent_id/.test(RB))
  // the permit carries the exact decision the validator reads
  for (const k of ['offer_amount', 'closing_days', 'earnest_money', 'as_is', 'closing_costs_paid_by', 'inspection_period_business_days', 'assignable', 'structure', 'decision_id', 'nonbinding']) assert.ok(MAIN.includes(`'${k}'`), k)
})

test('the owner grants: Aurelius at T4 through the AGNTEI service, the mint capability, no pipeline.* grant, a key placeholder that refuses', () => {
  assert.ok(GRANTS.includes(`('negotiation.mint_send_authorization', 4::smallint)`))
  assert.equal(MINT_SPEC.capability, 'negotiation.mint_send_authorization')
  assert.match(GRANTS, /if v_key like '<%' then raise exception/)
  assert.ok(!/values \('pipeline\./.test(GRANTS))
  assert.match(GRANTS, /update action_gateway\.service_principals set tier_ceiling = 4 where service_id = 'svc_agntei'/)
})

test('review 2026-12-20: service_role never writes the policy or the ledger; consume enforces the minted amount; term class from records only', () => {
  assert.ok(MAIN.includes('revoke all on public.negotiation_standing_policy from public, anon, authenticated, service_role;'))
  assert.ok(MAIN.includes('revoke all on public.negotiation_standing_mints from public, anon, authenticated, service_role;'))
  assert.ok(MAIN.includes('grant select on public.negotiation_standing_mints to service_role;'))
  assert.match(MAIN, /if a\.terms \? 'offer_amount' and p_amount <> \(a\.terms ->> 'offer_amount'\)::numeric then/)
  assert.ok(RB.includes("if p_amount > a.ceiling then return jsonb_build_object('ok', false, 'reason', 'amount_above_send_ceiling'); end if;") && !RB.includes('amount_not_the_minted_amount'))
  assert.ok(!/d ->> 'structure' in \('development', 'portfolio'\)/.test(MAIN), 'no structure label decides the term class')
  assert.ok(MAIN.includes("'PORTFOLIO_PROPERTY_NOT_FOUND'") && MAIN.includes("'PORTFOLIO_PROPERTY_NOT_SAME_OWNER'"))
  assert.match(MAIN, /master_owner_id::text, ''\)\) = v_owner/)
  for (const c of ['disposition_source', 'disposition_ref', 'disposition_value']) assert.ok(MAIN.includes(c), c)
  const POST = read('PROPOSED_20261220120000_negotiation_standing_policy_posttest.sql')
  assert.ok(POST.includes("not has_table_privilege('service_role', 'public.negotiation_standing_mints', 'INSERT')"))
})
