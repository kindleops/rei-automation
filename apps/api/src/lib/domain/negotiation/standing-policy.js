// ─── STANDING NEGOTIATION POLICY (founder 2026-12-20, "offer pipeline automation" + standing offer authority) ──
// LeadCommand's 8.5.21 owner rule stands: every priced send needs its OWN distinct send authorization. What changes is
// who issues it: instead of an operator approving each envelope + send authorization by hand (envelope-approval.js /
// send-authorization.js, 0 of each ever in production), the OWNER sets ONE standing policy (this module's shape,
// public.negotiation_standing_policy, PROPOSED_20261220120000) and an AGNTEI decision INSIDE it mints exactly one
// envelope version + one single-use send authorization bound to that thread, property, amount, terms and expiry
// (action-gateway/actions/negotiation/mint.js → public.action_gateway_dw_negotiation_mint). Outside the policy the mint
// is refused with its reason; the database re-checks every rule in the same transaction as the write.
//
// Founder values (verbatim in ~/.agent-command/ops/autonomy-1218/DIRECTIVE.md, "Founder standing offer authority
// 2026-12-20"): no contract-price ceiling, no asset-class limit; ≥ $15,000 projected net assignment profit (the
// decision carries the projection and its basis); cash, seller finance, subject-to, novation, hybrid, development and
// portfolio structures for NONBINDING offers; residential terms 7–45-day closing, as-is, normal closing costs covered,
// 10-business-day inspection, assignable; EMD $1,000 ≤ $250k, $2,500 for $250k–$1M, $5,000 for $1M+; commercial / larger
// transactions may carry extended due diligence, financing contingencies and phased closings. Binding execution,
// signing, capital commitments, debt and guarantees are outside the policy.
//
// Pure: no I/O. The numbers that are not the founder's are the existing tables' own CHECK bounds (envelope ≤ 30 days,
// send authorization ≤ 7 days, closing window ≤ 365 days) and the existing send-authorization default expiry (48 h).
import { RESIDENTIAL_GROUPS, canonicalPropertyGroupOf } from '../templates/template-asset-compatibility.js'

export const STANDING_POLICY_CONTRACT = 'negotiation.standing_policy.v1'
export const MINT_CONTRACT = 'negotiation.standing_mint.v1'
export const STRUCTURES = Object.freeze(['cash', 'seller_finance', 'subject_to', 'novation', 'hybrid', 'development', 'portfolio'])
export const OFFER_KINDS = Object.freeze(['offer', 'counter'])
export const CLOSING_COST_PAYERS = Object.freeze(['buyer', 'seller', 'split'])
export const PROFIT_BASIS_SOURCES = Object.freeze(['buyer_comps', 'dispo_valuation', 'buyer_offer', 'arv_comps', 'income_approach', 'portfolio_model', 'other'])
// the tables' own bounds (negotiation_envelopes / negotiation_send_authorizations CHECKs)
export const TABLE_BOUNDS = Object.freeze({ envelope_days_max: 30, send_hours_max: 168, closing_days_max: 365, price_max: 999_999_999 })
const DEFAULT_SEND_HOURS = 48 // send-authorization.js#buildSendAuthorizationRow's default

/** The founder's 2026-12-20 values (the PROPOSED policy row carries exactly this). */
export const FOUNDER_POLICY_1220 = Object.freeze({
  contract: STANDING_POLICY_CONTRACT,
  max_contract_price: null,
  asset_classes: null,
  min_projected_net_profit: 15000,
  structures: [...STRUCTURES],
  offer_kinds: [...OFFER_KINDS],
  nonbinding_only: true,
  earnest_money_tiers: [{ up_to_price: 250000, max_emd: 1000 }, { up_to_price: 1000000, max_emd: 2500 }, { up_to_price: null, max_emd: 5000 }],
  residential: { closing_days_min: 7, closing_days_max: 45, as_is_required: true, closing_costs_paid_by: ['buyer'], inspection_business_days_max: 10, assignable_allowed: true,
    extended_due_diligence: false, financing_contingency: false, phased_closing: false },
  commercial: { closing_days_min: 1, closing_days_max: 365, as_is_required: false, closing_costs_paid_by: ['buyer', 'seller', 'split'], inspection_business_days_max: null, assignable_allowed: true,
    extended_due_diligence: true, financing_contingency: true, phased_closing: true },
  permit: { max_sends: 1, default_expires_in_hours: DEFAULT_SEND_HOURS },
  envelope: { max_moves: 3 },
})

const num = (v) => { if (v == null || v === '' || typeof v === 'boolean') return null; const n = Number(v); return Number.isFinite(n) ? n : null }
const arr = (v) => (Array.isArray(v) ? v.map((x) => String(x)) : null)

/** The policy row (public.action_gateway_negotiation_standing_policy) → { enabled, policy_id, version, policy } or OFF. */
export function normalizeStandingPolicy(row) {
  if (!row || typeof row !== 'object' || row.enabled !== true || !row.policy_id || !(num(row.version) >= 1)) return { enabled: false }
  const p = row.policy && typeof row.policy === 'object' ? row.policy : {}
  if (p.contract !== STANDING_POLICY_CONTRACT) return { enabled: false, invalid: 'contract' }
  return { enabled: true, policy_id: String(row.policy_id), version: num(row.version), policy: p }
}

/**
 * Which term class a deal is under, from LeadCommand's OWN records only (independent review 2026-12-20: a caller's
 * structure label never unlocks commercial terms): commercial when the property record is commercial, 5+ units or land
 * (development), or the deal is a portfolio of ≥ 2 RECORDED properties; residential otherwise.
 */
export function termClassOf({ property = null, portfolioCount = 0 } = {}) {
  if (Number(portfolioCount) >= 2) return 'commercial'
  const g = property ? canonicalPropertyGroupOf(property) : null
  if (!g || g === 'residential' || g === 'unknown') return 'residential'
  if (g === 'multifamily_5_plus') return 'commercial'
  return RESIDENTIAL_GROUPS.includes(g) ? 'residential' : 'commercial'
}

/** The most earnest money the policy allows at this price (null = no tier configured ⇒ none allowed). */
export function maxEarnestMoney(policy, price) {
  const tiers = Array.isArray(policy?.earnest_money_tiers) ? policy.earnest_money_tiers : []
  for (const t of tiers) if (num(t?.up_to_price) == null || price <= num(t.up_to_price)) return num(t?.max_emd)
  return null
}

/**
 * Judge ONE AGNTEI decision against the standing policy.
 * @param {{ standing: ReturnType<typeof normalizeStandingPolicy>, decision: object, property?: object|null, engineMao?: number|null, now?: number }} a
 * @returns {{ ok: boolean, code: string|null, reasons: string[], term_class?: string, envelope?: object, permit?: object }}
 */
export function evaluateMint({ standing, decision = {}, property = null, portfolioCount = 0, engineMao = null, now = Date.now() } = {}) {
  if (!standing?.enabled) return { ok: false, code: 'STANDING_POLICY_OFF', reasons: ['policy:off'] }
  const p = standing.policy
  const r = []
  const d = decision || {}
  const t = d.terms || {}
  const amount = num(d.amount)
  const max = num(d.max_price) ?? amount
  const structure = String(d.structure || '')
  const kind = String(d.kind || '')
  if (!(amount > 0 && amount <= TABLE_BOUNDS.price_max)) r.push('amount:invalid')
  if (!(max >= amount && max <= TABLE_BOUNDS.price_max)) r.push('max_price:below_amount_or_invalid')
  if (!(arr(p.offer_kinds) || []).includes(kind)) r.push('kind:outside_policy')
  if (!(arr(p.structures) || []).includes(structure)) r.push('structure:outside_policy')
  if (num(p.max_contract_price) != null && max > num(p.max_contract_price)) r.push('price:above_policy_max')
  const termClass = termClassOf({ property, portfolioCount })
  const assetGroup = property ? canonicalPropertyGroupOf(property) : null
  if (arr(p.asset_classes) && !(arr(p.asset_classes).includes(termClass) || (assetGroup && arr(p.asset_classes).includes(assetGroup)))) r.push('asset_class:outside_policy')
  // margin: the decision's projected NET assignment profit and its basis (AGNTEI's underwriting)
  const profit = num(d.projected_net_profit)
  const basis = d.profit_basis || {}
  if (!(profit != null)) r.push('profit:projection_missing')
  else if (num(p.min_projected_net_profit) != null && profit < num(p.min_projected_net_profit)) r.push('profit:below_policy_minimum')
  if (!PROFIT_BASIS_SOURCES.includes(String(basis.source || '')) || !String(basis.ref || '').trim()) r.push('profit:basis_missing')
  const dispo = num(basis.disposition_value)
  if (dispo == null || !(dispo > 0)) r.push('profit:disposition_value_missing')
  else if (profit != null && dispo - amount < profit) r.push('profit:exceeds_gross_spread')
  // LeadCommand's own valuation rule (envelope-approval.js, BINDING): never above the engine MAO when the engine has one
  if (num(engineMao) > 0 && amount > num(engineMao)) r.push('price:above_engine_mao')
  // terms by class
  const c = p[termClass] || {}
  const days = num(t.closing_days)
  if (!(Number.isInteger(days) && days >= (num(c.closing_days_min) ?? 1) && days <= Math.min(num(c.closing_days_max) ?? TABLE_BOUNDS.closing_days_max, TABLE_BOUNDS.closing_days_max))) r.push('terms:closing_days_outside_policy')
  if (c.as_is_required === true && t.as_is !== true) r.push('terms:as_is_required')
  if (!(arr(c.closing_costs_paid_by) || []).includes(String(t.closing_costs_paid_by || ''))) r.push('terms:closing_costs_outside_policy')
  const insp = num(t.inspection_period_business_days)
  if (!(Number.isInteger(insp) && insp >= 0 && insp <= TABLE_BOUNDS.closing_days_max) || (num(c.inspection_business_days_max) != null && insp > num(c.inspection_business_days_max))) r.push('terms:inspection_outside_policy')
  if (t.assignable === true && c.assignable_allowed !== true) r.push('terms:assignability_outside_policy')
  for (const k of ['extended_due_diligence', 'financing_contingency', 'phased_closing']) if (t[k] === true && c[k] !== true) r.push(`terms:${k}_outside_policy`)
  const emd = num(t.earnest_money)
  const emdMax = amount > 0 ? maxEarnestMoney(p, amount) : null
  if (!(emd != null && emd >= 0) || emdMax == null || emd > emdMax) r.push('terms:earnest_money_outside_policy')
  // binding execution, signing, capital commitments, debt and guarantees are never a standing-policy decision
  if (p.nonbinding_only !== false && (d.binding === true || t.binding === true || t.guarantee === true)) r.push('binding:outside_policy')
  const hours = Math.min(Math.max(Math.trunc(num(d.expires_in_hours) ?? num(p.permit?.default_expires_in_hours) ?? DEFAULT_SEND_HOURS), 1), TABLE_BOUNDS.send_hours_max)
  if (r.length) return { ok: false, code: mintRefusalCode(r), reasons: r, term_class: termClass }
  const nowMs = typeof now === 'number' ? now : Date.parse(now)
  const permitTerms = {
    contract: MINT_CONTRACT, decision_id: String(d.decision_id), kind, offer_amount: amount, structure, closing_days: days, earnest_money: emd, as_is: t.as_is === true,
    closing_costs_paid_by: String(t.closing_costs_paid_by), inspection_period_business_days: insp, assignable: t.assignable === true,
    ...(t.extended_due_diligence === true ? { extended_due_diligence: true } : {}), ...(t.financing_contingency === true ? { financing_contingency: true } : {}), ...(t.phased_closing === true ? { phased_closing: true } : {}),
    nonbinding: true, term_class: termClass, policy_id: standing.policy_id, policy_version: standing.version,
  }
  return {
    ok: true, code: null, reasons: [], term_class: termClass,
    envelope: { max_price: max, opening_price: kind === 'offer' ? amount : null, max_moves: num(p.envelope?.max_moves) ?? 3,
      closing_window_min_days: num(c.closing_days_min) ?? 1, closing_window_max_days: Math.min(num(c.closing_days_max) ?? TABLE_BOUNDS.closing_days_max, TABLE_BOUNDS.closing_days_max),
      earnest_money_min: 0, earnest_money_max: emdMax, as_is: t.as_is === true, closing_costs_paid_by: String(t.closing_costs_paid_by),
      expires_in_days: Math.min(Math.max(Math.ceil(hours / 24), 1), TABLE_BOUNDS.envelope_days_max) },
    permit: { ceiling: amount, max_sends: Math.max(1, Math.trunc(num(p.permit?.max_sends) ?? 1)), expires_in_hours: hours, terms: permitTerms, valid_from: new Date(nowMs).toISOString() },
  }
}

const CODE_BY_PREFIX = [['profit:below_policy_minimum', 'PROFIT_BELOW_POLICY_MINIMUM'], ['profit:', 'PROFIT_BASIS_INVALID'], ['price:above_engine_mao', 'AMOUNT_ABOVE_ENGINE_MAO'], ['price:', 'PRICE_OUTSIDE_POLICY'],
  ['structure:', 'STRUCTURE_OUTSIDE_POLICY'], ['kind:', 'KIND_OUTSIDE_POLICY'], ['asset_class:', 'ASSET_CLASS_OUTSIDE_POLICY'], ['binding:', 'BINDING_OUTSIDE_POLICY'], ['terms:', 'TERMS_OUTSIDE_POLICY'], ['amount:', 'DECISION_INVALID'], ['max_price:', 'DECISION_INVALID']]
function mintRefusalCode(reasons) {
  for (const [p, code] of CODE_BY_PREFIX) if (reasons.some((x) => x.startsWith(p))) return code
  return 'OUTSIDE_STANDING_POLICY'
}
