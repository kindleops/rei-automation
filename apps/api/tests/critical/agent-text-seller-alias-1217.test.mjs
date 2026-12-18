// Founder 2026-12-17: preserve each conversation's established seller-facing alias; the internal agent name is never a
// seller-facing name; two aliases shown => held; an agent_text row counts only by the name its text signs.
import '../helpers/critical-test-environment.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { establishedSellerAlias } from '../../src/lib/domain/action-gateway/actions/agent-text/index.js'
import { validateAgentText } from '../../src/lib/domain/conversation-ai/agent-text-validator.js'
import { normalizeCompanyIdentity } from '../../src/lib/domain/conversation-ai/company-identity.js'
import { DEFAULT_AGENT_TEXT_POLICY } from '../../src/lib/domain/outreach/agent-text.js'

const client = (rows, error = null) => ({ from: () => { const q = { select: () => q, eq: () => q, order: () => q, limit: async () => ({ data: rows, error }) }; return q } })
const row = (o) => ({ queue_status: 'delivered', created_at: '2026-10-01T15:00:00Z', message_body: 'Hi, are you still the owner?', ...o })

test('the alias the seller was shown on the thread (campaign row agent_name) is the established alias', async () => {
  assert.deepEqual(await establishedSellerAlias(client([row({ agent_name: 'Jake' })]), '+1'), { ok: true, persona: 'Jake', reasons: [] })
})
test('an agent_text row stamped with the internal agent name does not establish or conflict', async () => {
  const a = await establishedSellerAlias(client([row({ agent_name: 'Sloane', message_type: 'agent_text', created_at: '2026-12-17T12:10:00Z', message_body: 'Hi Robby, mostly single family houses.' }), row({ agent_name: 'Jake' })]), '+1')
  assert.deepEqual(a, { ok: true, persona: 'Jake', reasons: [] })
})
test('two different aliases shown to the seller => not ok (held, never switched)', async () => {
  const a = await establishedSellerAlias(client([row({ agent_name: 'Tyler', created_at: '2026-11-01T15:00:00Z' }), row({ agent_name: 'Jake' })]), '+1')
  assert.equal(a.ok, false); assert.equal(a.persona, null)
})
test('nothing shown => no alias; queued/failed rows never establish one', async () => {
  assert.deepEqual(await establishedSellerAlias(client([]), '+1'), { ok: true, persona: null, reasons: [] })
  assert.deepEqual(await establishedSellerAlias(client([row({ agent_name: 'Jake', queue_status: 'failed' })]), '+1'), { ok: true, persona: null, reasons: [] })
})
test('an unreadable send_queue throws (the caller fails closed)', async () => {
  await assert.rejects(establishedSellerAlias(client(null, { message: 'x' }), '+1'))
})
test('validator: the established alias may sign; another name, or the internal agent name, is refused', () => {
  const CI = normalizeCompanyIdentity({ name: 'Prominent Cash Offer LLC', website: 'https://prominentcashoffer.com', website_verified: true, human_review: false, persona_descriptor: null, practices: ['as_is'] })
  const v = (t, persona) => validateAgentText(t, { purpose: 'follow-up', companyIdentity: CI, policy: { ...DEFAULT_AGENT_TEXT_POLICY }, authorEmployee: null, establishedPersona: persona, now: '2026-12-17T18:00:00Z',
    messages: [{ id: 'o1', direction: 'outbound', body: 'Hi Lewellyn, this is Jake. Are you still the owner of the house on Oak?', at: '2026-10-01T15:00:00Z' }, { id: 'i1', direction: 'inbound', body: 'yes', at: '2026-10-01T16:00:00Z' }] })
  const named = (r) => r.reasons.includes('persona:name_not_established')
  assert.equal(named(v("Hi Lewellyn, it's Jake. Is the house on Oak still something you'd sell?", 'Jake')), false)
  assert.equal(named(v("Hi Lewellyn, it's Sloane. Is the house on Oak still something you'd sell?", 'Jake')), true)
  assert.equal(named(v("Hi Lewellyn, it's Tyler. Is the house on Oak still something you'd sell?", 'Jake')), true)
  assert.equal(named(v("Hi Lewellyn, it's Jake. Is the house on Oak still something you'd sell?", null)), true)
  assert.equal(named(v("Hi Lewellyn, is the house on Oak still something you'd sell?", null)), false)
})

// founder 2026-12-17: a request that the seller send something is not our claim to have sent / to send
import { validatePlaybookStyle as v3Style, SENT_OR_WILL_SEND_RE, SELLER_SEND_REQUEST_RE } from '../../src/lib/domain/conversation-ai/playbook/v3/style-validator.js'
test('claim:sent_or_will_send: seller-send requests pass, our own send claims are still refused', () => {
  const claim = (t) => SENT_OR_WILL_SEND_RE.test(t.toLowerCase().replace(SELLER_SEND_REQUEST_RE, ' '))
  for (const ok of ['Hi Lewellyn, your last text about Sheldon came through blank on my end. Mind sending it again?', 'Could you send me the address of the second house?', 'Would you mind sending the addresses?', 'Please resend it when you get a chance.', 'Can you text me the other address?', 'If you could forward the details that would help.'])
    assert.equal(claim(ok), false, ok)
  for (const bad of ["I'm sending it over now.", 'I sent the offer this morning.', "We'll email you the contract.", 'Sending you the details now.', 'I can send you our card.', 'Mind the gap. I just sent it.',
    'Please email me back, I just sent the contract.', 'Mind sending it again, I already sent you mine.', 'Please text me back and we will mail you the offer.', "You can email me back; I've sent the contract.",
    "Feel free to send questions, we'll email you the contract tomorrow.", 'Would you mind sending it again since I just emailed you the agreement?', 'Please send me your email and I will send the contract',
    'Can you text me after you check your email?', 'You could forward this, I sent it to your inbox.', 'Mind texting me your email so we can send the paperwork', 'Please send it again and look in your inbox for mine',
    'Feel free to ignore, I sent it', 'Please know I emailed it', 'Could you confirm? I am sending the offer'])
    assert.equal(claim(bad), true, bad)
  assert.equal(typeof v3Style, 'function')
})

test('commitment:offer_price_or_terms: a question asking the seller for their number passes; our offers and terms (statement or question) are refused', () => {
  const CI = normalizeCompanyIdentity({ name: 'Prominent Cash Offer LLC', website: 'https://prominentcashoffer.com', website_verified: true, human_review: false, persona_descriptor: null, practices: [] })
  const msgs = [{ id: 'o1', direction: 'outbound', body: 'Hi Denise, are you still the owner of 7002 Coachcreek Dr?', at: '2026-10-01T15:00:00Z' }, { id: 'i1', direction: 'inbound', body: 'yes I am', at: '2026-10-01T16:00:00Z' }]
  const offer = (t) => validateAgentText(t, { purpose: 'follow-up', companyIdentity: CI, policy: { ...DEFAULT_AGENT_TEXT_POLICY }, messages: msgs, now: '2026-12-17T18:00:00Z' }).reasons.includes('commitment:offer_price_or_terms_without_authority')
  for (const ok of ['Hi Denise, it has been about 2 months since we talked about 7002 Coachcreek Dr. Before I put numbers together, what price would you want for it?', 'What number would make it worth it for you?', 'Do you have a price in mind?', 'What would you want to get for it, if I may ask?'])
    assert.equal(offer(ok), false, ok)
  for (const bad of ['Would you take 90,000 if we close in two weeks?', 'Could we close by Friday at your price?', 'I can offer $95,000.', 'We will pay your closing costs.', 'How about we meet in the middle on price?', 'Would you accept our offer if I raise it?', 'Our offer stands.', 'Would our offer work for you if it came in fair?', 'Can I send you my numbers?',
    'What if we covered your closing costs?', 'What if I paid the closing costs?', 'Would it help if we paid all your closing costs and fees?', 'Are you OK with us covering the closing costs?', 'What if we paid your moving costs?',
    'Could we waive the fees for you?', 'What if we handled the closing costs and moving costs?', 'Want me to put together an offer for you?', 'Can I send you an offer?', 'Should I send over an offer?', 'Would you like an offer from me?',
    'Would you be open to an offer from us?', 'Do you want me to work up a price for you?', 'Is it ok if I put together some numbers for you?', 'Can I get you numbers soon?', 'Can I get you a ballpark tomorrow?',
    'Could I get you an estimate this week?', 'Can I run some numbers and get back to you with a price?', 'Could we do a closing date of Jan 5?', 'What price would you want if we covered closing?', 'What would you take for it if we can close in 7 days?'])
    assert.equal(offer(bad), true, bad)
})
