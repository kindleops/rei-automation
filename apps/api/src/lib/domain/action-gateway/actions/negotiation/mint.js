// mint_negotiation_send_authorization (T4, internal financial write; founder 2026-12-20 "offer pipeline automation").
//
// An AGNTEI pricing decision (Aurelius records it; the decision id is AGNTEI's) for ONE thread + property, with the
// exact amount and terms, is judged against the OWNER's standing negotiation policy (negotiation/standing-policy.js;
// public.negotiation_standing_policy, set once by the owner). Inside it, LeadCommand mints ONE new envelope version and
// ONE single-use send authorization bound to that thread, property, amount, terms and expiry, and answers its
// send_permit_id; the certified acquisitions agent who holds the lead then states exactly that decision with
// queue_agent_text (send_permit_id): the validator holds the text to the minted amount and terms, and the handoff consumes
// the permit's one use. Outside the policy: refused with its reason. Nothing is sent here.
//
// 8.5.21 is preserved: each priced send still has its OWN distinct send authorization (minted per decision, max_sends 1);
// what changed is that a standing OWNER policy, not a per-envelope manual approval, is the authority it is minted under.
// The per-use authority marker is `standing_policy:<policy_id>` (the gateway's envelope_ref path): the database
// re-verifies the policy row, its version and every rule (action_gateway.envelope_ref_refusal → standing_mint_refusal)
// and the domain write (public.action_gateway_dw_negotiation_mint) re-checks again in the transaction that writes the
// envelope, the send authorization and the mint record (the audit of every mint).
import { UUID, obj, str, int, bool, enumOf, list } from '../../../../agent/capabilities/defs/_schema.js'
import { evaluateMint, normalizeStandingPolicy, termClassOf, STRUCTURES, OFFER_KINDS, CLOSING_COST_PAYERS, PROFIT_BASIS_SOURCES, TABLE_BOUNDS } from '../../../negotiation/standing-policy.js'
import { gwErr } from '../../errors.js'
import { TIERS } from '../../constants.js'
import { mustThread, mustProperty, threadResource, holdDeny, pref, PROPERTY_ID, num } from '../t34/shared.js'
import { loadOfferAuthority } from '../t34/offer-authority.js'

export const MINT_DOMAIN_WRITE = 'action_gateway_dw_negotiation_mint'
export const MINT_HOLD_CAPABILITIES = Object.freeze(['offer_write', 'negotiation.compose'])
const CLIENT_KEY = str(80, { minLength: 8, pattern: '^[A-Za-z0-9_.:-]{8,80}$' })
const DECISION_ID = str(120, { minLength: 3, pattern: '^[A-Za-z0-9_.:-]{3,120}$' })
const REF = str(160, { minLength: 1, pattern: '^[A-Za-z0-9_.:/#-]{1,160}$' })
const MONEY = int(1000, TABLE_BOUNDS.price_max)

export const MINT_SPEC = Object.freeze({
  name: 'mint_negotiation_send_authorization',
  title: 'Mint a send permit for an authorized pricing decision (standing policy)',
  description: 'Record ONE pricing decision for a thread + property (decision_id = your AGNTEI decision id): kind offer | counter, the exact amount, your max for this negotiation, the structure, the exact terms (closing_days, earnest_money, as_is, closing_costs_paid_by, inspection_period_business_days, assignable; commercial / larger deals may add extended_due_diligence, financing_contingency, phased_closing) and the projected NET assignment profit with its basis (disposition_value, source, ref). Inside the owner\'s standing negotiation policy LeadCommand mints a single-use send authorization bound to exactly this thread, property, amount, terms and expiry and answers send_permit_id: name it in sms_send_agent_text and state exactly these figures and terms (nothing else). Outside the policy: refused with the reasons (STANDING_POLICY_OFF, PROFIT_BELOW_POLICY_MINIMUM, PROFIT_BASIS_INVALID, TERMS_OUTSIDE_POLICY, STRUCTURE_OUTSIDE_POLICY, AMOUNT_ABOVE_ENGINE_MAO, AUTOMATION_HOLD …). Nonbinding offers only: binding execution, signing, capital commitments, debt and guarantees are never minted. Nothing is sent.',
  capability: 'negotiation.mint_send_authorization', tier: TIERS.T4, resource: 'thread',
  // the per-use authority is the owner's standing policy (envelope_ref standing_policy:<id>), re-verified by the database
  envelope_authorized: true,
  // an unavailable policy answers its own code (STANDING_POLICY_OFF / STANDING_POLICY_UNREADABLE), never a generic one
  unavailable_reason_is_code: true,
  input: obj({
    client_request_id: CLIENT_KEY, thread_id: UUID, property_id: PROPERTY_ID, decision_id: DECISION_ID,
    kind: enumOf([...OFFER_KINDS]), amount: MONEY, max_price: MONEY, structure: enumOf([...STRUCTURES]),
    terms: obj({ closing_days: int(1, TABLE_BOUNDS.closing_days_max), earnest_money: int(0, 9_999_999), as_is: bool(), closing_costs_paid_by: enumOf([...CLOSING_COST_PAYERS]),
      inspection_period_business_days: int(0, TABLE_BOUNDS.closing_days_max), assignable: bool(), extended_due_diligence: bool(), financing_contingency: bool(), phased_closing: bool() },
    ['closing_days', 'earnest_money', 'as_is', 'closing_costs_paid_by', 'inspection_period_business_days', 'assignable']),
    projected_net_profit: int(0, TABLE_BOUNDS.price_max),
    profit_basis: obj({ disposition_value: MONEY, source: enumOf([...PROFIT_BASIS_SOURCES]), ref: REF }, ['disposition_value', 'source', 'ref']),
    expires_in_hours: int(1, TABLE_BOUNDS.send_hours_max),
    // a portfolio: the OTHER recorded properties in the deal (commercial terms need ≥ 2 recorded properties in all)
    portfolio_property_ids: list(PROPERTY_ID, 50),
  }, ['client_request_id', 'thread_id', 'property_id', 'decision_id', 'kind', 'amount', 'structure', 'terms', 'projected_net_profit', 'profit_basis']),
  executor: { kind: 'domain_write', fn: MINT_DOMAIN_WRITE },
  recovery: 'reexecute',
  limits: { per_min: 12 },
  wraps: { service: 'negotiation/standing-policy#evaluateMint → public.action_gateway_dw_negotiation_mint (negotiation_envelopes + negotiation_send_authorizations + negotiation_standing_mints, one transaction)', module: 'supabase/migrations/PROPOSED_20261220120000_negotiation_standing_policy.sql' },
  touches: ['negotiation_envelope', 'negotiation_send_authorization', 'negotiation_standing_mint'],
})

const deny = (code, evidence = {}) => ({ decision: 'deny', code, evidence })
const decisionOf = (input) => ({ decision_id: input.decision_id, kind: input.kind, amount: input.amount, max_price: input.max_price ?? input.amount, structure: input.structure, terms: input.terms,
  projected_net_profit: input.projected_net_profit, profit_basis: input.profit_basis, expires_in_hours: input.expires_in_hours })

// LeadCommand's own property record (type, units, class, owner): the term class and the portfolio's owner come from it
const PROPERTY_RECORD_FIELDS = 'property_id,property_type,units_count,master_owner_id,asset_subclass,normalized_asset_subclass,property_group,original_property_type,asset_type,commercial_property_type,property_class,asset_class,normalized_asset_class,is_self_storage,is_commercial_retail,market'
async function propertyRecord(reads, id) {
  try {
    const r = await reads.client.from('properties').select(PROPERTY_RECORD_FIELDS).eq('property_id', String(id)).limit(1)
    if (!r?.error && r?.data?.[0]) return r.data[0]
  } catch { /* the narrow read below */ }
  try { return await reads.property(id) } catch { return null }
}

/**
 * The portfolio as LeadCommand RECORDS it (re-review 2026-12-20): every other property must exist AND share the deal
 * property's owner (properties.master_owner_id, non-null) — two unrelated properties never make a portfolio.
 */
async function recordedPortfolio(reads, input, dealProperty = null) {
  const others = [...new Set((input.portfolio_property_ids || []).map(String).filter((x) => x !== String(input.property_id)))]
  if (!others.length) return { count: 0, refs: [], missing: 0, other_owner: 0 }
  const owner = String(dealProperty?.master_owner_id ?? '').trim()
  let missing = 0
  let otherOwner = 0
  for (const id of others) {
    const p = await propertyRecord(reads, id)
    if (!p) { missing += 1; continue }
    if (!owner || String(p.master_owner_id ?? '').trim() !== owner) otherOwner += 1
  }
  return { count: missing || otherOwner ? 0 : others.length + 1, refs: others.map((id) => pref(id)), missing, other_owner: otherOwner }
}

async function standingOf(store) {
  if (typeof store.standingPolicy !== 'function') return { enabled: false }
  return normalizeStandingPolicy(await store.standingPolicy())
}

export const MINT_LOGIC = Object.freeze({
  async available({ store }) {
    let s
    try { s = await standingOf(store) } catch { return { available: false, code: 'STANDING_POLICY_UNREADABLE' } }
    return s.enabled ? { available: true } : { available: false, code: 'STANDING_POLICY_OFF' }
  },
  async resolve(input, { reads }) {
    const p = await mustProperty(reads, input.property_id)
    return threadResource(await mustThread(reads, input.thread_id), { property_id: String(input.property_id), market: p.market || null })
  },
  async params(input, resource, { store, reads }) {
    const s = await standingOf(store)
    if (!s.enabled) throw gwErr('unavailable', 'STANDING_POLICY_OFF', 'the owner\'s standing negotiation policy is not set (or is off)')
    const state = await store.negotiationState(resource.id, input.property_id)
    if (!state?.scope_hash || !state?.thread_ref) throw gwErr('refused', 'SCOPE_UNRESOLVED', 'the thread / property scope could not be resolved')
    const d = decisionOf(input)
    // the term class from LeadCommand's own property record (the database re-derives it and never accepts a looser one)
    const property = await propertyRecord(reads, input.property_id)
    const portfolio = await recordedPortfolio(reads, input, property)
    return { thread_id: resource.id, property_ref: pref(input.property_id), scope_hash: state.scope_hash, thread_ref: state.thread_ref,
      policy_id: s.policy_id, policy_version: s.version, term_class: termClassOf({ property, portfolioCount: portfolio.count }),
      ...(portfolio.refs.length ? { portfolio_property_refs: portfolio.refs } : {}), decision: d }
  },
  async policy({ input, resource, params, reads, store, services, now }) {
    let s
    try { s = await standingOf(store) } catch { return deny('STANDING_POLICY_UNREADABLE') }
    if (!s.enabled) return deny('STANDING_POLICY_OFF')
    if (s.policy_id !== params.policy_id || s.version !== params.policy_version) return deny('STANDING_POLICY_CHANGED', { hint: 'the policy changed since this request: decide again with a new client_request_id' })
    // a hold on the thread / property for offers (a person's pricing hold) stops the mint
    const h = await holdDeny(services, { threadKey: resource.refs.thread_key, threadId: resource.id, propertyId: String(input.property_id) }, MINT_HOLD_CAPABILITIES)
    if (h) return h
    let property = null
    let engineMao = null
    try {
      const a = await (services.loadOfferAuthority || loadOfferAuthority)({ reads, store, services, property_id: input.property_id, thread: { id: resource.id, thread_key: resource.refs.thread_key }, now: now() })
      property = a?.property || null
      engineMao = a?.plan?.available ? num(a.plan.mao?.amount) : null
    } catch { return deny('UNDERWRITING_UNREADABLE') }
    const dealRecord = await propertyRecord(reads, input.property_id)
    if (dealRecord) property = { ...(property || {}), ...dealRecord }
    const portfolio = await recordedPortfolio(reads, input, dealRecord)
    if (portfolio.missing) return deny('PORTFOLIO_PROPERTY_NOT_FOUND', { missing: portfolio.missing })
    if (portfolio.other_owner) return deny('PORTFOLIO_PROPERTY_NOT_SAME_OWNER', { not_same_owner: portfolio.other_owner })
    const v = evaluateMint({ standing: s, decision: decisionOf(input), property, portfolioCount: portfolio.count, engineMao, now: now() })
    if (!v.ok) return deny(v.code, { reasons: v.reasons.slice(0, 16), term_class: v.term_class || null })
    return { decision: 'allow', envelope_ref: `standing_policy:${s.policy_id}`,
      evidence: { policy_version: s.version, term_class: v.term_class, amount: input.amount, kind: input.kind, structure: input.structure, projected_net_profit: input.projected_net_profit, engine_mao: engineMao } }
  },
  summary: (p) => [`Mint a single-use send permit under the standing negotiation policy v${p.policy_version}: ${p.decision.kind} $${Number(p.decision.amount).toLocaleString('en-US')} (${p.decision.structure}), decision ${p.decision.decision_id}.`],
})

export const NEGOTIATION_ACTIONS = Object.freeze([MINT_SPEC])
export const NEGOTIATION_READS = Object.freeze([])
export const NEGOTIATION_NAMES = Object.freeze([MINT_SPEC.name])
export const NEGOTIATION_LOGIC = Object.freeze({ [MINT_SPEC.name]: MINT_LOGIC })
