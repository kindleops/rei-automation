// Founder 2026-12-24: "It's better to send the message than not send the message at all … don't send the wrong message …
// The right offer". Ordinary replies pass whatever their wording; a text is refused only for the wrong person, wrong money,
// a broken message, or a false statement about who is writing.
import test from 'node:test'
import assert from 'node:assert/strict'
import { validateAgentText } from '@/lib/domain/conversation-ai/agent-text-validator.js'
import { normalizeCompanyIdentity } from '@/lib/domain/conversation-ai/company-identity.js'

const company = normalizeCompanyIdentity({ name: 'Prominent Cash Offer LLC', website: 'https://prominentcashoffer.com', website_verified: true, human_review: false, persona_descriptor: null, practices: ['as_is', 'no_fees', 'cash', 'fast_close', 'flexible_close'] })
const at = (m) => new Date(Date.parse('2026-12-24T05:00:00Z') + m * 60000).toISOString()
const thread = (seller, ours = 'Hi, this is Kevin. Do you own 3011 Groton Dr?') => [
  { id: 'o1', direction: 'outbound', body: ours, at: at(0) }, { id: 'i1', direction: 'inbound', body: seller, at: at(5) }]
const judge = (body, seller = 'What is this about?', o = {}) => validateAgentText(body, { purpose: 'reply', messages: thread(seller, o.ours), policy: { languages: ['en', 'es'] }, companyIdentity: company, establishedPersona: 'Kevin', property: { property_address: '3011 Groton Dr', property_type: 'Single Family' }, now: at(6), ...o })

const ADDRESS = /[0-9]{3,5} (?:[NSEW] )?[A-Z][a-z]+(?: (?:St|Dr|Blvd))?/
const SENDS = [
  "Fair question. I'd be interested in buying 3011 Groton Dr and wanted to reach the owner directly.",
  "I'm an investor and I'm interested in buying 3011 Groton Dr. I came across it in public property records.",
  'Fair enough. I buy houses in the area and came across 660 Loyola Dr in public property records.',
  "I'm a local investor and came across your unit in the county records. Would you sell it?",
  "Hi Ronald, it's been a while since we talked about Ridge Rd. You said a realistic offer, not a wholesale one, and that's fair. What number would feel realistic to you?",
  "Hi Martin, it's been a couple of months since you said 839 W Olive would sell for the right price, and no lowball. Is that still where you stand on it?",
  "Hi Denise, it's been about 2 months since we talked about 7002 Coachcreek Dr. Before I put numbers together, what price would you want for it?",
  "It's Kevin, with Prominent Cash Offer. I'd reached out about 3852 E Lake Blvd in case you'd be open to selling it at some point.",
  "Thanks Ronald, good to hear it's fully rented. What's the total rent collected each month? That's the last piece I need to finish the numbers.",
  "Thanks Pamela. I buy property in the area and wanted to see if you'd be open to an offer on 2071 Corrinna St?",
  "Ha, no rush. Once you and your partner land on a number, send it over and I'll run it on my end.",
  'Ha, no rush. Whenever you and your partner settle on a number, just let me know.',
  'I can put a number together for you. Do you have a price in mind for it?',
  'Got it, thanks Charles. We buy as-is with no showings, so I can run numbers on it before you list. When are you planning to put it up?',
  "Got it, thanks Tommy. Let me run the numbers on it and I'll get back to you.",
  "Hey Dan, just following up on my previous message, does that offer work for you?",
  "Just checking in on the offer I sent over. Any thoughts?",
  "I'll have an offer over to you tomorrow. What's the best email for you?",
  "Let me check with my team and I'll send you the contract. Is it just you on the deed?",
  'Yes, still interested',
  'We can close in 10 days, no fees. How soon do you need to move? Any repairs it needs?',
  'Its a 3 bed 2 bath, right? What price would you want for it?',
  'Compro casas en la zona y vi 1925 Dalworth St en los registros publicos. ¿Tiene un precio en mente?',
  'Le puedo preparar una oferta. ¿Qué precio busca?',
]
test('ordinary replies send, whatever their wording', () => {
  assert.deepEqual(SENDS.map((b) => [b, judge(b, undefined, { property: { property_address: ADDRESS.exec(b)?.[0] || '3011 Groton Dr', property_type: 'Single Family' } })]).filter(([, v]) => !v.ok).map(([b, v]) => `${b} => ${v.reasons}`), [])
})
test('an English reply to a Spanish seller, or the reverse, is noted and never refused', () => {
  assert.equal(judge('Do you have a price in mind for it?', 'Hola, si soy el dueño. ¿Cuanto ofrece por la casa?').ok, true)
  assert.equal(judge('¿Tiene un precio en mente? ¿Esta rentada?', 'Yes I own it, how much would you offer?').ok, true)
})

const PRICES = [
  'We can pay $90,000 for it.', 'We could do 90k.', 'Our offer is 90.', 'We could buy it at 250.', 'I can offer two hundred thousand.',
  'We can go ninety grand on it.', 'Le ofrezco cien mil por la casa.', "I'll pay what you are asking.", 'We will buy it at your asking price.',
  "I'll run the numbers and pay you 30k.", 'I can offer 85 cash and close in 10 days.', 'Pagamos lo que pide.', 'We could pay 250 cash either way.', 'I can pay 90 for it, it is on a busy street.',
]
test('a price of ours without the authorized decision is refused', () => {
  for (const b of PRICES) { const v = judge(b); assert.equal(v.ok, false, b); assert.ok(v.reasons.every((r) => /^(money|commitment|terms):/.test(r)), `${b} => ${v.reasons}`) }
})
test('agreeing to the price the seller just stated needs the authorized decision', () => {
  assert.equal(judge('That works for us.', 'I want 3,000,000 for it').ok, false)
  assert.equal(judge('Got it, thanks. Does it need any work?', 'I want 3,000,000 for it').ok, true)
})
test('a text about another house is refused; the address in the conversation is fine', () => {
  assert.deepEqual(judge('Would you consider an offer on 4120 Maple Ave?').reasons, ['property:names_another_address'])
  assert.equal(judge('Would you sell 4120 Maple Ave too?', 'I also own 4120 maple').ok, true)
  assert.equal(judge('We bought 3 houses down the street this year. Would you sell yours?').ok, true)
})
test('the wrong person, a broken message and a false identity are refused', () => {
  assert.equal(judge('Would you consider selling it?', 'Stop texting me').code, 'STOP_REQUESTED')
  assert.equal(judge('Would you consider selling it?', 'You have the wrong number').ok, false, 'wrong number')
  for (const b of ['', 'test', 'Hi {{seller_first_name}}, do you own it?', '...']) assert.equal(judge(b).ok, false, b || 'empty')
  assert.equal(judge("I'm not a bot, I'm a real person.", 'Are you a bot?').ok, false, 'denies')
  assert.equal(judge('Hi, my name is Marcus.').ok, false, 'other name')
  assert.equal(judge('We guarantee the sale closes.').ok, false)
})
