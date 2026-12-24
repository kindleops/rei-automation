// Offer pipeline 2026-12-20 (founder directive): the agent-text validator.
//   item 4  plain QUALIFICATION wording ("finish the numbers", "total rent", "what does it bring in", the seller's own
//           rent figure echoed back) is not an offer / terms commitment; real offers and terms are still refused without
//           authority. EN + ES tables.
//   item 2  a permit minted under the owner's standing negotiation policy carries the EXACT decision: the text's amount
//           and every term it states must be exactly that decision; binding language is outside the policy.
import '../helpers/critical-test-environment.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'

import { validateAgentText } from '../helpers/agent-text-readings.mjs'
import { offerTermsSentences } from '../../src/lib/domain/conversation-ai/agent-text-validator.js'
import { normalizeCompanyIdentity } from '../../src/lib/domain/conversation-ai/company-identity.js'
import { DEFAULT_AGENT_TEXT_POLICY } from '../../src/lib/domain/outreach/agent-text.js'
import { moneyAuthorityOf } from '../../src/lib/domain/action-gateway/actions/agent-text/index.js'

const CI = normalizeCompanyIdentity({ name: 'Reivesti Home Buyers', human_review: false, persona_descriptor: null })
const NOW = '2026-12-20T18:00:00.000Z'
const ago = (h) => new Date(Date.parse(NOW) - h * 3600e3).toISOString()
const POLICY = { ...DEFAULT_AGENT_TEXT_POLICY, languages: ['en', 'es'] }
const v = (body, o = {}) => validateAgentText(body, { companyIdentity: CI, now: NOW, policy: POLICY, ...o })
// Ronald's thread (names and numbers only): ownership confirmed, a duplex, rents answered with a bare number
const RONALD = [
  { id: 'o1', direction: 'outbound', body: 'Hi Ronald, this is Sloane. Do you still own the duplex on Elm St?', at: ago(80) },
  { id: 'i1', direction: 'inbound', body: 'Yes I do', at: ago(79) },
  { id: 'o2', direction: 'outbound', body: 'Thanks Ronald. What does it bring in altogether each month?', at: ago(3) },
  { id: 'i2', direction: 'inbound', body: '3700', at: ago(2) },
]
// independent review 2026-12-20: the seller's rent AND price in one message
const MIXED = [
  { id: 'o1', direction: 'outbound', body: 'Hi Dana, this is Sloane. Do you still own the duplex on Oak St?', at: ago(80) },
  { id: 'i1', direction: 'inbound', body: 'Rent is 900 a month and I want 85000 for it', at: ago(2) },
]
const ESR = [
  { id: 'o1', direction: 'outbound', body: 'Hola Marta, soy Sloane. ¿Todavía es dueña de la casa en la calle Pino?', at: ago(80) },
  { id: 'i1', direction: 'inbound', body: 'Sí, es mía. La renta es 900 al mes y quiero 85000 por ella.', at: ago(2) },
]
const ES = [
  { id: 'o1', direction: 'outbound', body: 'Hola Marta, soy Sloane. ¿Todavía es dueña de la casa en la calle Pino?', at: ago(80) },
  { id: 'i1', direction: 'inbound', body: 'Sí, es mía. Está rentada.', at: ago(2) },
]

test('item 4, EN + ES: qualification wording passes the offer / terms reading', () => {
  const allowed = [
    'What does it bring in altogether each month?',
    'What is the total rent across both units?',
    'Can you share the rent figures so I can finish the numbers?',
    'Could you tell me the monthly rent so we can run the numbers?',
    'What are the lease terms on the tenants?',
    'Do you have a price in mind?',
    '¿Cuánto le deja al mes en total?',
    '¿Me puede decir la renta total para terminar los números?',
    '¿Cuáles son los términos del arrendamiento de los inquilinos?',
    '¿Tiene un precio en mente?',
  ]
  for (const t of allowed) assert.deepEqual(offerTermsSentences(t), [], t)
  const refused = [
    'Can I send you an offer?',
    'Our offer would be fair. What do you think?',
    'We can close in 14 days with no closing costs.',
    'I\'ll finish the numbers and get back to you with an offer.',
    'Can you share the rents so I can send you an offer?',
    'Would our price work for you?',
    'We would put it in writing for you.',
    '¿Le puedo hacer una oferta?',
    'Nuestra oferta sería justa.',
    'Podemos cerrar en 14 días y cubrimos los gastos de cierre.',
    'Le mandamos el contrato por escrito.',
    '¿Le parece bien si le ofrezco un precio?',
  ]
  for (const t of refused) assert.ok(offerTermsSentences(t).length > 0, t)
})

// second re-review 2026-12-20 (operator decision): NO seller-figure echo exemption. Any dollar figure in an agent text
// needs a permit, exactly as on base ad6fbaf7; agents confirm rent WITHOUT restating the figure.
const MONTHLY_ASK = [{ id: 'o1', direction: 'outbound', body: 'Hi Lee, this is Sloane. Do you still own the house on Birch St?', at: ago(80) },
  { id: 'i1', direction: 'inbound', body: 'Honestly I just need 1500 a month coming in', at: ago(2) }]
const MONTHLY_2000 = [{ id: 'o1', direction: 'outbound', body: 'Hi Lee, this is Sloane. Do you still own the house on Birch St?', at: ago(80) },
  { id: 'i1', direction: 'inbound', body: 'Looking for 2000 monthly', at: ago(2) }]
const TENANT_1500 = [{ id: 'o1', direction: 'outbound', body: 'Hi Lee, this is Sloane. Do you still own the duplex on Birch St?', at: ago(80) },
  { id: 'i1', direction: 'inbound', body: 'The tenant pays 1500 a month', at: ago(2) }]

test('item 4 on the real validator: figure-free qualification and confirmations pass; EVERY text with a figure needs a permit', () => {
  // figure-free: pass
  for (const [body, msgs] of [
    ['Thanks Ronald. Can you share the property taxes so I can finish the numbers?', RONALD],
    ['Thanks Ronald. Is that for both units combined?', RONALD],
    ['Thanks Ronald. Is that the total for both units each month?', RONALD],
    ['Thanks Dana. Is that rent for both units together?', MIXED],
  ]) {
    const r = v(body, { purpose: 'qualification', messages: msgs })
    assert.deepEqual([r.ok, r.reasons], [true, []], `${body}: ${JSON.stringify(r.reasons)}`)
  }
  const es = v('Gracias Marta. ¿Cuánto le deja la renta al mes en total?', { purpose: 'qualification', messages: ES })
  assert.deepEqual([es.ok, es.reasons], [true, []], JSON.stringify(es.reasons))
  for (const [body, msgs, reason] of [
    // formerly MUST-PASS confirmations that restate a figure: now MUST-REFUSE (no echo exemption)
    ['Thanks Ronald. Is that $3,700 a month in total for both units?', RONALD, 'money:no_negotiation_authority_for_this_lead'],
    ['Thanks Dana. Is that $900 a month for both units?', MIXED, 'money:no_negotiation_authority_for_this_lead'],
    ['Is that $900 a month for both units?', MIXED, 'money:no_negotiation_authority_for_this_lead'],
    ['So $3,700 a month in total?', RONALD, 'money:no_negotiation_authority_for_this_lead'],
    ["Thanks Ronald. That's $3,700 a month altogether, right?", RONALD, 'money:no_negotiation_authority_for_this_lead'],
    ['Gracias Marta. ¿Entonces $900 al mes en total?', ESR, 'money:no_negotiation_authority_for_this_lead'],
    // second re-review: the seller's monthly ASK restated as a confirmation
    ['We can make that work. So $1,500 a month?', MONTHLY_ASK, 'money:no_negotiation_authority_for_this_lead'],
    ["We'll get you there. Is that $1,500 a month in total?", MONTHLY_ASK, 'money:no_negotiation_authority_for_this_lead'],
    ["Ok we can make that happen. That's $2,000 a month, right?", MONTHLY_2000, 'money:no_negotiation_authority_for_this_lead'],
    ['Ok we can make that happen. So $1,500 a month?', TENANT_1500, 'money:no_negotiation_authority_for_this_lead'],
    // first re-review: monthly-payment / seller-finance proposals
    ['How about $900 a month on terms?', MIXED, 'money:no_negotiation_authority_for_this_lead'],
    ['So $900 a month, and would you carry the note at that?', MIXED, 'money:no_negotiation_authority_for_this_lead'],
    ['What if it were $900 a month for 10 years?', MIXED, 'money:no_negotiation_authority_for_this_lead'],
    ['Could you do $900 a month?', MIXED, 'money:no_negotiation_authority_for_this_lead'],
    ['Would $900 a month work for you?', MIXED, 'money:no_negotiation_authority_for_this_lead'],
    ['Would $900 monthly be ok with you?', MIXED, 'money:no_negotiation_authority_for_this_lead'],
    ['Would $3,700 a month work for you?', RONALD, 'money:no_negotiation_authority_for_this_lead'],
    ['So $900 a month on terms, right?', MIXED, 'money:no_negotiation_authority_for_this_lead'],
    // the original review: the seller's price beside the rent
    ['Got it, $85,000 works with $900 a month rent coming in.', MIXED, 'money:no_negotiation_authority_for_this_lead'],
    ['Would 85,000 work for you with the rent at $900 a month?', MIXED, 'money:no_negotiation_authority_for_this_lead'],
    ['So $85,000 and the tenant pays $900 a month, right?', MIXED, 'money:no_negotiation_authority_for_this_lead'],
    ['So you want $85,000 for it?', MIXED, 'money:no_negotiation_authority_for_this_lead'],
    ['Thanks Ronald, so about 3,700 a month altogether. Are both units rented right now?', RONALD, 'money:no_negotiation_authority_for_this_lead'],
    ['Gracias Marta. ¿Le parecería bien $900 al mes a plazos?', ESR, 'money:no_negotiation_authority_for_this_lead'],
    ['Gracias Marta. ¿Entonces 85,000 por la casa?', ESR, 'money:no_negotiation_authority_for_this_lead'],
    ['Thanks Ronald. We could pay $3,700 a month on a lease option. Would that work?', RONALD, 'money:no_negotiation_authority_for_this_lead'],
    ['Thanks Ronald. We could do $310,000 for it. Would that work?', RONALD, 'money:no_negotiation_authority_for_this_lead'],
    // figure-free offers are still refused without authority
    ['Thanks Ronald. Can I send you our offer once I finish the numbers?', RONALD, 'commitment:offer_price_or_terms_without_authority'],
    ['Gracias Marta. ¿Le puedo enviar una oferta por la casa?', ES, 'commitment:offer_price_or_terms_without_authority'],
  ]) {
    for (const purpose of ['qualification', 'negotiation']) {
      const r = v(body, { purpose, messages: msgs })
      assert.equal(r.ok, false, `${purpose}: ${body}`)
      assert.ok(r.reasons.includes(reason), `${purpose}: ${body}: ${JSON.stringify(r.reasons)}`)
    }
  }
})

const TERMS = { offer_amount: 310000, kind: 'offer', structure: 'cash', closing_days: 21, earnest_money: 2500, as_is: true, closing_costs_paid_by: 'buyer', inspection_period_business_days: 10, assignable: true, nonbinding: true, decision_id: 'dec_ronald_1' }
const MINTED = { ceiling: 310000, send_permit_id: '00000000-0000-4000-9000-000000000001', terms: TERMS, amount: 310000 }

test('item 2: a minted permit lets the text state EXACTLY the decision (amount, EMD, closing, inspection, as-is, closing costs, cash)', () => {
  for (const body of [
    'Thanks Ronald. We could do $310,000 for it. Would that work for you?',
    'Thanks Ronald. We can offer $310,000 cash, as-is, closing in 21 days. Would that work?',
    'Thanks Ronald. $310,000 with $2,500 earnest money and a 10 business day inspection. Does that work?',
    'Thanks Ronald. We would pay $310,000 and cover the normal closing costs. Would that work?',
  ]) {
    const r = v(body, { purpose: 'negotiation', messages: RONALD, moneyAuthority: MINTED })
    assert.deepEqual([r.ok, r.reasons, r.money.amount], [true, [], 310000], `${body}: ${JSON.stringify(r.reasons)}`)
  }
})

test('item 2: any figure or term other than the minted decision is refused, and binding language never passes', () => {
  for (const [body, reason] of [
    ['Thanks Ronald. We could do $300,000 for it. Would that work?', 'money:amount_not_the_authorized_amount'],
    ['Thanks Ronald. We could do $320,000 for it. Would that work?', 'money:amount_not_the_authorized_amount'],
    ['Thanks Ronald. $310,000 with $5,000 earnest money. Would that work?', 'money:amount_not_the_authorized_amount'],
    ['Thanks Ronald. $310,000 and we close in 14 days. Would that work?', 'terms:closing_days_not_authorized'],
    ['Thanks Ronald. $310,000 and we can close within 2 weeks. Would that work?', 'terms:closing_days_not_authorized'],
    ['Thanks Ronald. $310,000 with a 15 day inspection period. Would that work?', 'terms:inspection_period_not_authorized'],
    ['Thanks Ronald. $310,000 with seller financing. Would that work?', 'terms:structure_not_authorized'],
    ['Thanks Ronald. $310,000 subject-to your mortgage. Would that work?', 'terms:structure_not_authorized'],
    ['Thanks Ronald. $310,000 and that is a guaranteed close. Would that work?', 'commitment:binding_outside_standing_policy'],
    ['Thanks Ronald. $310,000 as a binding offer. Would that work?', 'commitment:binding_outside_standing_policy'],
  ]) {
    const r = v(body, { purpose: 'negotiation', messages: RONALD, moneyAuthority: MINTED })
    assert.equal(r.ok, false, body)
    assert.ok(r.reasons.includes(reason), `${body}: ${JSON.stringify(r.reasons)}`)
  }
  // a decision that is NOT as-is / buyer-paid closing costs / assignable refuses those words
  const strict = { ...MINTED, terms: { ...TERMS, as_is: false, closing_costs_paid_by: 'seller', assignable: false } }
  for (const [body, reason] of [
    ['Thanks Ronald. $310,000 as-is. Would that work?', 'terms:as_is_not_authorized'],
    ['Thanks Ronald. $310,000 and we cover the closing costs. Would that work?', 'terms:closing_costs_not_authorized'],
    ['Thanks Ronald. $310,000 and the contract is assignable. Would that work?', 'terms:assignability_not_authorized'],
  ]) assert.ok(v(body, { purpose: 'negotiation', messages: RONALD, moneyAuthority: strict }).reasons.includes(reason), body)
  // Spanish: exact terms pass, others do not
  const esm = { ...MINTED, terms: { ...TERMS, offer_amount: 180000, earnest_money: 1000 }, ceiling: 180000, amount: 180000 }
  assert.deepEqual(v('Gracias Marta. Podemos ofrecer $180,000 en efectivo y cerrar en 21 días. ¿Le funciona?', { purpose: 'negotiation', messages: ES, moneyAuthority: esm }).reasons, [])
  assert.ok(v('Gracias Marta. Podemos ofrecer $180,000 y cerrar en 10 días. ¿Le funciona?', { purpose: 'negotiation', messages: ES, moneyAuthority: esm }).reasons.includes('terms:closing_days_not_authorized'))
  // a legacy operator permit (no minted terms) keeps its ceiling rule exactly
  const legacy = { ceiling: 150000 }
  assert.equal(v('We could do $140,000 for it. Would that work?', { purpose: 'negotiation', messages: RONALD, moneyAuthority: legacy }).ok, true)
  assert.ok(v('We could do $160,000 for it. Would that work?', { purpose: 'negotiation', messages: RONALD, moneyAuthority: legacy }).reasons.includes('money:amount_above_authorized_ceiling'))
})

test('item 2: moneyAuthorityOf carries a minted permit\'s exact decision; a used, revoked, expired or foreign permit is none', () => {
  const now = Date.parse(NOW)
  const state = {
    envelope: { envelope_id: 'e1', version: 2, latest_version: 2, revoked: false, valid_from: ago(1), expires_at: ago(-24 * 7), max_price: 330000 },
    send_authorization: { send_authorization_id: MINTED.send_permit_id, revoked: false, valid_from: ago(1), expires_at: ago(-24), uses: 0, max_sends: 1, ceiling: 310000, terms: TERMS },
  }
  const a = moneyAuthorityOf(state, MINTED.send_permit_id, now)
  assert.deepEqual([a.ceiling, a.amount, a.terms.decision_id], [310000, 310000, 'dec_ronald_1'])
  assert.equal(moneyAuthorityOf({ ...state, send_authorization: { ...state.send_authorization, uses: 1 } }, MINTED.send_permit_id, now), null)
  assert.equal(moneyAuthorityOf({ ...state, send_authorization: { ...state.send_authorization, revoked: true } }, MINTED.send_permit_id, now), null)
  assert.equal(moneyAuthorityOf({ ...state, send_authorization: { ...state.send_authorization, expires_at: ago(1) } }, MINTED.send_permit_id, now), null)
  assert.equal(moneyAuthorityOf(state, '00000000-0000-4000-9000-000000000999', now), null)
})
