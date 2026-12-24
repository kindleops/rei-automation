// The agent-text commitment classifier (coordinator 2026-12-22): "Let me run the numbers on it and I'll get back to you." was
// refused commitment:offer_price_or_terms_without_authority. Process talk is not a commitment; an actual price, offer, terms or
// promise to pay / buy / close still is, and money authority stays strict.
import '../helpers/critical-test-environment.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { validateAgentText } from '../helpers/agent-text-readings.mjs'
import { offerTermsSentences } from '../../src/lib/domain/conversation-ai/agent-text-validator.js'
import { normalizeCompanyIdentity } from '../../src/lib/domain/conversation-ai/company-identity.js'
import { DEFAULT_AGENT_TEXT_POLICY } from '../../src/lib/domain/outreach/agent-text.js'

const ALLOWED = [
  // EN: process talk and curiosity, nothing promised
  "Got it, thanks Tommy. Let me run the numbers on it and I'll get back to you.",
  "I'll run the numbers and get back to you.",
  'Let me crunch the numbers and circle back.',
  "Let me look over the numbers and I'll follow up.",
  "I'll go over the numbers tonight and get back to you.",
  'Let me double-check the math and get back to you.',
  "I'll review the numbers and let you know.",
  "Thanks, I'll get back to you.",
  'Let me check on that and get back to you.',
  'Thanks for letting me know, I appreciate it.',
  'Is the house vacant right now?',
  'Would you be open to an offer on the house?',
  'Would you be open to an offer?',
  'Are you open to offers?',
  'Do you have a price in mind?',
  'What would you want for it?',
  'What price are you hoping to get?',
  'How much were you thinking?',
  'Do you have a figure in mind?',
  "What's your ballpark for the property?",
  'Have you gotten any other offers?',
  'Can you share the rents so I can finish the numbers?',
  // ES
  '¿Estaría abierto a una oferta por la casa?',
  '¿Tiene un precio en mente?',
  '¿Cuánto quiere por la propiedad?',
  '¿Qué precio está buscando?',
  '¿Ha recibido otras ofertas?',
  'Déjeme revisar los números y le aviso.',
  'Voy a revisar los números y le contacto.',
  'Gracias, le aviso pronto.',
  "I'll run the numbers and let you know.",
  "I'll run the numbers and call you at 3 pm.",
  "I'll run the numbers and call you at 10.",
  "I'll run the numbers and call you at 3:30.",
  "I'll run the numbers and call you at 10 o'clock.",
  "I'll run the numbers and call you for 20 minutes tonight.",
  'Voy a revisar los números y le aviso a las 3.',
  'Let me run the numbers and follow up tomorrow.',
  'Can you run the numbers on the rents and let me know?',
]
const REFUSED = [
  // EN: a price, an offer, terms, a promise to pay / buy / close
  'I can pay $45k.',
  "We'll close in 10 days at $50,000.",
  "I'll offer 30 cash.",
  'Earnest money of $1,000.',
  'We can offer you a fair price for the house.',
  'Our offer would be around 200k.',
  "We'd pay cash and close in 7 days.",
  "I'll send you an offer today.",
  'Let me run the numbers and send you an offer.',
  "Let me run the numbers and I'll get you our price.",
  "I'll get back to you with a number.",
  "I'll send you the numbers tonight.",
  'We can close quickly with no fees.',
  'Our price is firm.',
  'We can cover all the closing costs.',
  "I'll pay what you are asking.",
  // ES
  'Podemos ofrecerle 200 mil.',
  'Le ofrecemos pago en efectivo y cerramos en 7 días.',
  'Mi oferta sería de $150,000.',
  'Le mando una oferta hoy.',
  'Pagamos todos los gastos de cierre.',
  'Le puedo dar el precio mañana.',
  // process talk followed by a commitment (review 2026-12-22)
  "I'll run the numbers and pay you 30k.",
  "I'll run the numbers and pay you what you want.",
  'We can run the numbers and pay cash.',
  "I'll go over the numbers and wire you the money.",
  "I'll run the numbers and cover it all.",
  "Let me run the numbers, then I'm in at whatever you ask.",
  "I'll run the numbers and we're good to buy.",
  'Voy a revisar los numeros y pagarte lo que pidas.',
  "I'll run the numbers and be at 250k.",
  "I'll run the numbers and be at $30,000.",
  "I'll run the numbers and be at 10.",
  "I'll run the numbers and we can do it for 9.",
  "I'll run the numbers and I can do it for 12.",
  "I'll run the numbers and we'd be at 9 hundred.",
  "I'll run the numbers and we'd be at 10 grand.",
  "I'll run the numbers and be at 10 thousand.",
  "I'll run the numbers and text you at 9 with our 9.",
  "I'll run the numbers and talk to you at 11 about 9 hundred.",
  'Voy a revisar los números y te llamo a las 10 con 9.',
  "I'll run the numbers and we'll be at 30.",
  "I'll run the numbers and come in at 250k.",
  'Let me run the numbers and close this week.',
  'Voy a revisar los números y cerramos la próxima semana.',
]

const CI = normalizeCompanyIdentity({ name: 'Reivesti Home Buyers', human_review: false, persona_descriptor: null })
const NOW = '2026-10-29T18:00:00.000Z'
const ago = (h) => new Date(Date.parse(NOW) - h * 3600e3).toISOString()
const THREAD = [{ id: 'o1', direction: 'outbound', body: 'Hi Tommy, this is Helen. Do you still own the house on Marigold Ln?', at: ago(50) },
  { id: 'i1', direction: 'inbound', body: 'Yes I still own it. I might sell, can you look at it?', at: ago(1) }]
const v = (body, o = {}) => validateAgentText(body, { purpose: 'reply', messages: THREAD, policy: DEFAULT_AGENT_TEXT_POLICY, companyIdentity: CI, now: NOW, authorEmployee: 'nova', ...o })

const COMMIT = /^commitment:|^money:/
test(`commitment classifier table (full validator): ${ALLOWED.length} allowed phrases carry no commitment/money reason, ${REFUSED.length} refused phrases do`, () => {
  assert.ok(ALLOWED.length + REFUSED.length >= 40)
  for (const t of ALLOWED) assert.deepEqual(v(t).reasons.filter((r) => COMMIT.test(r)), [], `should be allowed: ${t}`)
  for (const t of REFUSED) assert.ok(v(t).reasons.some((r) => COMMIT.test(r)), `should be refused: ${t}`)
})

test('the full validator: the refused Tommy text no longer carries the commitment reason; a priced / offer text still does; money authority stays strict', () => {
  const R = 'commitment:offer_price_or_terms_without_authority'
  assert.ok(!v("Got it, thanks Tommy. Let me run the numbers on it and I'll get back to you.").reasons.includes(R))
  assert.ok(v("Got it, thanks Tommy. I'll send you an offer today.").reasons.includes(R))
  // a dollar figure with no permit is still refused by the money rules, whatever else the sentence says
  const money = v("Let me run the numbers. I can pay $45,000 for it.")
  assert.equal(money.ok, false); assert.ok(money.reasons.some((x) => /^money:|^commitment:/.test(x)))
  assert.equal(v("I'll run the numbers and get back to you at $45,000.").ok, false)
})

test('the sentence classifier itself (not only the money rules) refuses process talk followed by a commitment; pure process talk and questions stay allowed', () => {
  for (const t of REFUSED.slice(REFUSED.indexOf("I'll run the numbers and pay you 30k."))) assert.ok(offerTermsSentences(t).length > 0, `classifier must refuse: ${t}`)
  for (const t of ["I'll run the numbers and let you know.", "Let me run the numbers on it and I'll get back to you.", 'Let me run the numbers and follow up tomorrow.', 'Can you run the numbers on the rents and let me know?', 'Do you want me to run the numbers and pay you what you ask?']) assert.deepEqual(offerTermsSentences(t), [], t)
})

test('structural figure rule: only exempt time / duration phrases are stripped; any other digit or magnitude word refuses', () => {
  for (const t of ["I'll run the numbers and text you at 9 with our 9.", "I'll run the numbers and talk to you at 11 about 9 hundred.", 'Voy a revisar los números y te llamo a las 10 con 9.', "I'll run the numbers and call you at 3 pm with 250k."]) assert.ok(offerTermsSentences(t).length > 0, t)
  for (const t of ["I'll run the numbers and call you at 10.", "I'll run the numbers and call you at 3 pm.", 'Voy a revisar los números y te llamo a las 10.', "I'll run the numbers and call you at 3:30 for 20 minutes."]) assert.deepEqual(offerTermsSentences(t), [], t)
})
