// Offer pipeline 2026-12-20 (item 1): the owner's STANDING negotiation policy and mint_negotiation_send_authorization.
// Founder values (standing offer authority 2026-12-20): no price ceiling, no asset-class limit, ≥ $15,000 projected net
// assignment profit, all seven structures for nonbinding offers, residential 7–45-day close / as-is / buyer closing
// costs / 10 business-day inspection / assignable, EMD tiers $1,000 / $2,500 / $5,000; commercial / larger may carry
// extended DD, financing contingencies, phased closings; binding is outside. Pure table + the gateway path (memory store).
import '../helpers/critical-test-environment.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'

import { evaluateMint, normalizeStandingPolicy, FOUNDER_POLICY_1220, maxEarnestMoney, termClassOf, STANDING_POLICY_CONTRACT } from '../../src/lib/domain/negotiation/standing-policy.js'
import { createActionGateway } from '../../src/lib/domain/action-gateway/gateway.js'
import { createActionCatalog } from '../../src/lib/domain/action-gateway/catalog.js'
import { mintAgentCredential } from '../../src/lib/domain/action-gateway/credentials.js'
import { TIERS } from '../../src/lib/domain/action-gateway/constants.js'

const ROW = { policy_id: '5f1d6c2a-0000-4000-8000-000000001220', version: 1, enabled: true, policy: FOUNDER_POLICY_1220 }
const STANDING = normalizeStandingPolicy(ROW)
const SFR = { property_id: '227876842', property_type: 'Single Family Residential', units_count: 1 }
const MF = { property_id: '9001', property_type: 'Apartment', units_count: 24 }
const BASE = { decision_id: 'dec_aurelius_0001', kind: 'offer', amount: 185000, max_price: 195000, structure: 'cash',
  terms: { closing_days: 21, earnest_money: 1000, as_is: true, closing_costs_paid_by: 'buyer', inspection_period_business_days: 10, assignable: true },
  projected_net_profit: 22000, profit_basis: { disposition_value: 212000, source: 'buyer_comps', ref: 'uw_run_77' } }
const with_ = (patch, terms = {}) => ({ ...BASE, ...patch, terms: { ...BASE.terms, ...terms } })

test('the founder policy: OFF without a row; EMD tiers; term classes', () => {
  assert.equal(normalizeStandingPolicy(null).enabled, false)
  assert.equal(normalizeStandingPolicy({ ...ROW, enabled: false }).enabled, false)
  assert.equal(normalizeStandingPolicy({ ...ROW, policy: { ...FOUNDER_POLICY_1220, contract: 'x' } }).enabled, false)
  assert.equal(STANDING.policy.contract, STANDING_POLICY_CONTRACT)
  assert.deepEqual([maxEarnestMoney(FOUNDER_POLICY_1220, 250000), maxEarnestMoney(FOUNDER_POLICY_1220, 250001), maxEarnestMoney(FOUNDER_POLICY_1220, 1000000), maxEarnestMoney(FOUNDER_POLICY_1220, 4500000)], [1000, 2500, 2500, 5000])
  // independent review 2026-12-20: LeadCommand's own record decides; a structure label never does
  assert.deepEqual([termClassOf({ property: SFR }), termClassOf({ property: MF }), termClassOf({ property: SFR, structure: 'portfolio' }), termClassOf({ property: SFR, portfolioCount: 2 }), termClassOf({ property: null })],
    ['residential', 'commercial', 'residential', 'commercial', 'residential'])
  const labelOnly = evaluateMint({ standing: STANDING, property: SFR, decision: with_({ structure: 'development', amount: 185000 }, { closing_days: 120, extended_due_diligence: true }) })
  assert.equal(labelOnly.ok, false, 'a development / portfolio LABEL on an SFR record never unlocks commercial terms')
  assert.equal(labelOnly.term_class, 'residential')
  assert.equal(evaluateMint({ standing: { enabled: false }, decision: BASE }).code, 'STANDING_POLICY_OFF')
})

test('inside the policy: the decision mints an envelope + a single-use permit carrying EXACTLY the decision', () => {
  const v = evaluateMint({ standing: STANDING, decision: BASE, property: SFR, now: Date.parse('2026-12-20T23:00:00Z') })
  assert.equal(v.ok, true, JSON.stringify(v))
  assert.deepEqual([v.permit.ceiling, v.permit.max_sends, v.permit.expires_in_hours], [185000, 1, 48])
  assert.deepEqual([v.permit.terms.offer_amount, v.permit.terms.closing_days, v.permit.terms.earnest_money, v.permit.terms.inspection_period_business_days, v.permit.terms.nonbinding, v.permit.terms.decision_id, v.permit.terms.policy_version],
    [185000, 21, 1000, 10, true, 'dec_aurelius_0001', 1])
  assert.deepEqual([v.envelope.max_price, v.envelope.opening_price, v.envelope.closing_window_min_days, v.envelope.closing_window_max_days, v.envelope.earnest_money_max, v.envelope.expires_in_days], [195000, 185000, 7, 45, 1000, 2])
  // no price ceiling: a $4.5M portfolio inside the margin and commercial terms mints
  const big = evaluateMint({ standing: STANDING, property: MF, decision: with_({ amount: 4500000, max_price: 4800000, structure: 'portfolio', projected_net_profit: 310000, profit_basis: { disposition_value: 4900000, source: 'income_approach', ref: 'uw_mf_9' } },
    { closing_days: 120, earnest_money: 5000, as_is: false, closing_costs_paid_by: 'split', inspection_period_business_days: 30, extended_due_diligence: true, financing_contingency: true, phased_closing: true }) })
  assert.equal(big.ok, true, JSON.stringify(big))
  // every structure the founder named, for nonbinding offers (counter too)
  for (const structure of ['cash', 'seller_finance', 'subject_to', 'novation', 'hybrid']) assert.equal(evaluateMint({ standing: STANDING, property: SFR, decision: with_({ structure, kind: 'counter' }) }).ok, true, structure)
})

test('outside the policy: refused with its reason (margin, basis, terms, EMD, binding, engine MAO)', () => {
  const cases = [
    [with_({ projected_net_profit: 14999 }), 'PROFIT_BELOW_POLICY_MINIMUM', 'profit:below_policy_minimum'],
    [with_({ projected_net_profit: 30000 }), 'PROFIT_BASIS_INVALID', 'profit:exceeds_gross_spread'],
    [with_({ profit_basis: { disposition_value: 212000, source: 'buyer_comps', ref: '' } }), 'PROFIT_BASIS_INVALID', 'profit:basis_missing'],
    [with_({}, { closing_days: 6 }), 'TERMS_OUTSIDE_POLICY', 'terms:closing_days_outside_policy'],
    [with_({}, { closing_days: 46 }), 'TERMS_OUTSIDE_POLICY', 'terms:closing_days_outside_policy'],
    [with_({}, { as_is: false }), 'TERMS_OUTSIDE_POLICY', 'terms:as_is_required'],
    [with_({}, { closing_costs_paid_by: 'seller' }), 'TERMS_OUTSIDE_POLICY', 'terms:closing_costs_outside_policy'],
    [with_({}, { inspection_period_business_days: 11 }), 'TERMS_OUTSIDE_POLICY', 'terms:inspection_outside_policy'],
    [with_({}, { earnest_money: 2500 }), 'TERMS_OUTSIDE_POLICY', 'terms:earnest_money_outside_policy'],
    [with_({}, { financing_contingency: true }), 'TERMS_OUTSIDE_POLICY', 'terms:financing_contingency_outside_policy'],
    [with_({}, { extended_due_diligence: true }), 'TERMS_OUTSIDE_POLICY', 'terms:extended_due_diligence_outside_policy'],
    [with_({ structure: 'lease_option' }), 'STRUCTURE_OUTSIDE_POLICY', 'structure:outside_policy'],
    [with_({ kind: 'binding_offer' }), 'KIND_OUTSIDE_POLICY', 'kind:outside_policy'],
    [with_({ binding: true }), 'BINDING_OUTSIDE_POLICY', 'binding:outside_policy'],
    [with_({ max_price: 180000 }), 'DECISION_INVALID', 'max_price:below_amount_or_invalid'],
  ]
  for (const [decision, code, reason] of cases) {
    const v = evaluateMint({ standing: STANDING, decision, property: SFR })
    assert.equal(v.ok, false, reason)
    assert.equal(v.code, code, `${reason}: ${JSON.stringify(v)}`)
    assert.ok(v.reasons.includes(reason), `${reason}: ${JSON.stringify(v.reasons)}`)
  }
  assert.equal(evaluateMint({ standing: STANDING, decision: BASE, property: SFR, engineMao: 180000 }).code, 'AMOUNT_ABOVE_ENGINE_MAO')
  // an owner-set price / asset ceiling binds when one is set (the founder set none)
  const capped = normalizeStandingPolicy({ ...ROW, policy: { ...FOUNDER_POLICY_1220, max_contract_price: 150000, asset_classes: ['commercial'] } })
  const r = evaluateMint({ standing: capped, decision: BASE, property: SFR })
  assert.ok(r.reasons.includes('price:above_policy_max') && r.reasons.includes('asset_class:outside_policy'), JSON.stringify(r.reasons))
})

// ── the gateway path (memory store; the PG suite owns the database half) ─────────────────────────────────────────
const PEPPER = 'p'.repeat(40)
const ORG = '00000000-0000-4000-8000-0000000000c1'
const THREAD = '11111111-1111-4111-8111-111111111111'
const future = () => new Date(Date.now() + 86_400_000).toISOString()
const past = () => new Date(Date.now() - 1000).toISOString()
function world({ policyRow = ROW, held = false, grants = ['negotiation.mint_send_authorization'], ceiling = 4, records = null } = {}) {
  const own = mintAgentCredential(PEPPER)
  const calls = { authorizeEnvelope: [], domainWrite: [], refused: [] }
  let intent = null
  const principal = { agent_id: 'agt_aurelius', org_id: ORG, display_name: 'Aurelius', sponsor_user_id: 'u', tier_ceiling: ceiling, read_scopes: [], status: 'active', credential_expires_at: future(), sponsor_is_member: true,
    grants: grants.map((capability) => ({ grant_id: `g-${capability}`, capability, grant_version: 1, max_tier: 4, scope: {}, envelope: {}, valid_from: past(), expires_at: future(), suspended_reason: null })) }
  const store = {
    async controls() { return { enabled: true, tiers: new Set(['T1', 'T2', 'T3', 'T4']), killed: new Set(), org: ORG } },
    async principal() { return { ...principal } },
    async audit() { return true },
    async standingPolicy() { return policyRow },
    async negotiationState() { return { scope_hash: 'a'.repeat(64), thread_ref: 'thr_abcdefghijkl', envelope: null, send_authorization: null } },
    async openIntent(row) { intent = { intent_id: 'i-1', ...row, state: 'received' }; return { inserted: true, intent } },
    async getIntent() { return { intent: { ...intent }, outcome: intent.outcome || null } },
    async refuse(id, code, detail) { calls.refused.push({ code, detail }); intent = { ...intent, state: 'refused', outcome: { code, result: detail } }; return { ok: true } },
    async authorizeEnvelope(id, digest, p) { calls.authorizeEnvelope.push(p); intent = { ...intent, state: 'authorized' }; return { ok: true, intent } },
    async claim() { return { ok: true, lease_token: 'lease-1', attempt: 1 } },
    async domainWrite(fn, id) { calls.domainWrite.push(fn); return { status: 'succeeded', code: 'SEND_PERMIT_MINTED', result: { send_permit_id: '00000000-0000-4000-9000-000000000001', envelope_version: 1 } } },
  }
  const reads = {
    async thread(id) { return id === THREAD ? { id, thread_key: '+15555550123', property_id: '227876842', market: 'Minneapolis' } : null },
    async property(id) { return records ? (records[id] || null) : id === '227876842' ? { ...SFR, market: 'Minneapolis' } : null },
    ...(records ? { client: { from: () => { let id = null; const b = { select: () => b, eq: (_c, v) => { id = v; return b }, limit: async () => ({ data: records[id] ? [records[id]] : [], error: null }) }; return b } } } : {}),
  }
  const services = { holdCheck: async () => ({ held }), loadOfferAuthority: async () => ({ property: SFR, plan: { available: false } }) }
  const gateway = createActionGateway({ store, reads, services, pepper: PEPPER, dataOrgId: ORG })
  return { gateway, token: own.token, calls }
}
const MINT = (patch = {}) => ({ tool: 'mint_negotiation_send_authorization', args: { client_request_id: 'mint-0000001', thread_id: THREAD, property_id: '227876842', ...BASE, ...patch } })

test('gateway: the spec is T4, envelope-authorized by the standing policy, in the catalog; never seller-facing text', () => {
  const s = createActionCatalog().get('mint_negotiation_send_authorization')
  assert.deepEqual([s.tier, s.capability, s.envelope_authorized, s.executor.fn], [TIERS.T4, 'negotiation.mint_send_authorization', true, 'action_gateway_dw_negotiation_mint'])
  assert.ok(!Object.keys(s.input.properties).some((k) => /(body|text|message|phone|binding|guarantee)/i.test(k)))
})

test('gateway: inside the policy the mint authorizes on standing_policy:<id> (no human approval) and runs the ONE domain write', async () => {
  const w = world()
  const r = await w.gateway.call({ credential: w.token, ...MINT() })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.result.send_permit_id, '00000000-0000-4000-9000-000000000001')
  assert.equal(w.calls.authorizeEnvelope[0].envelope_ref, `standing_policy:${ROW.policy_id}`)
  assert.deepEqual(w.calls.domainWrite, ['action_gateway_dw_negotiation_mint'])
})

test('gateway: refused — policy off, below the margin, a pricing hold, no grant, a T3 ceiling', async () => {
  let w = world({ policyRow: null })
  let r = await w.gateway.call({ credential: w.token, ...MINT() })
  assert.equal(r.error?.code, 'STANDING_POLICY_OFF', JSON.stringify(r))
  w = world()
  r = await w.gateway.call({ credential: w.token, ...MINT({ projected_net_profit: 9000 }) })
  assert.deepEqual([r.ok, r.code], [false, 'PROFIT_BELOW_POLICY_MINIMUM'], JSON.stringify(r))
  assert.equal(w.calls.domainWrite.length, 0)
  w = world({ held: true })
  r = await w.gateway.call({ credential: w.token, ...MINT() })
  assert.deepEqual([r.ok, r.code], [false, 'AUTOMATION_HOLD'], JSON.stringify(r))
  w = world({ grants: [] })
  r = await w.gateway.call({ credential: w.token, ...MINT() })
  assert.equal(r.error?.code, 'CAPABILITY_NOT_GRANTED')
  w = world({ ceiling: 3 })
  r = await w.gateway.call({ credential: w.token, ...MINT() })
  assert.equal(r.error?.code, 'TIER_ABOVE_CEILING')
})

test('review: commercial terms for a portfolio only when every property is RECORDED; a missing one refuses', async () => {
  const w = world()
  // an SFR + a portfolio id LeadCommand does not record → refused
  let r = await w.gateway.call({ credential: w.token, ...MINT({ client_request_id: 'mint-0000002', structure: 'portfolio', portfolio_property_ids: ['999999'] }) })
  assert.deepEqual([r.ok, r.code], [false, 'PORTFOLIO_PROPERTY_NOT_FOUND'], JSON.stringify(r))
})

test('re-review: a portfolio is the deal owner\'s recorded properties only (master_owner_id); unrelated properties refuse', async () => {
  const records = {
    '227876842': { ...SFR, master_owner_id: 'mo_1' },
    '300001': { property_id: '300001', property_type: 'Single Family Residential', units_count: 1, master_owner_id: 'mo_1' },
    '300002': { property_id: '300002', property_type: 'Single Family Residential', units_count: 1, master_owner_id: 'mo_other' },
  }
  const commercialTerms = { closing_days: 90, earnest_money: 1000, as_is: true, closing_costs_paid_by: 'buyer', inspection_period_business_days: 30, assignable: true, extended_due_diligence: true }
  let w = world({ records })
  let r = await w.gateway.call({ credential: w.token, ...MINT({ client_request_id: 'mint-0000003', structure: 'portfolio', portfolio_property_ids: ['300002'], terms: commercialTerms }) })
  assert.deepEqual([r.ok, r.code], [false, 'PORTFOLIO_PROPERTY_NOT_SAME_OWNER'], JSON.stringify(r))
  w = world({ records })
  r = await w.gateway.call({ credential: w.token, ...MINT({ client_request_id: 'mint-0000004', structure: 'portfolio', portfolio_property_ids: ['300001'], terms: commercialTerms }) })
  assert.equal(r.ok, true, JSON.stringify(r))
  // an owner the deal property does not record never matches
  w = world({ records: { ...records, '227876842': { ...SFR, master_owner_id: null }, '300001': { ...records['300001'], master_owner_id: null } } })
  r = await w.gateway.call({ credential: w.token, ...MINT({ client_request_id: 'mint-0000005', structure: 'portfolio', portfolio_property_ids: ['300001'], terms: commercialTerms }) })
  assert.deepEqual([r.ok, r.code], [false, 'PORTFOLIO_PROPERTY_NOT_SAME_OWNER'], JSON.stringify(r))
})
