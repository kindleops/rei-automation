// Founder 2026-12-24: "It's better to send the message than not send the message at all … don't send the wrong message …
// The right offer". Ordinary replies pass whatever their wording; a text is refused only for the wrong person, wrong money,
// a broken message, or a false statement about who is writing.
import test from 'node:test'
import assert from 'node:assert/strict'
import { validateAgentText, statedPrice } from '@/lib/domain/conversation-ai/agent-text-validator.js'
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
test('a contract promised before anybody named a price is refused, with a permit too: there is no price it would carry', () => {
  for (const t of ["Let me check with my team and I'll send you the contract. Is it just you on the deed?", "I'll send the contract Jan 5.", 'Le mando el contrato el 5 de enero.', 'We can start the paperwork as soon as you are ready.', 'I can send a contract for you to look at.']) assert.equal(judge(t).code, 'MONEY_NOT_AUTHORIZED', t)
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

// ── Review of a5e12562 (2026-12-24): every line that got through or was held wrongly, with near variants ──────────────────
const MINTED = { ceiling: 90000, send_permit_id: 'p1', amount: 90000, terms: { offer_amount: 90000, structure: 'cash', closing_days: 14, earnest_money: 1000, as_is: true, closing_costs_paid_by: 'buyer', inspection_period_business_days: 10, assignable: true } }
const LEGACY = { ceiling: 120000, send_permit_id: 'p2' }
const WANTS_300 = 'I want 300,000'
const refused = (rows, o = {}, seller = undefined) => rows.map((b) => [b, judge(b, seller, o)]).filter(([, v]) => v.ok).map(([b]) => `SENT: ${b}`)
const held = (rows, o = {}, seller = undefined) => rows.map((b) => [b, judge(b, seller, o)]).filter(([, v]) => !v.ok).map(([b, v]) => `HELD: ${b} => ${v.reasons}`)
const PERMITS = [['no permit', null], ['exact permit', MINTED], ['ceiling permit', LEGACY]]

// figures above every permit here, and not the exact one
const WRONG_FIGURES = [
  'We can do 220000.', 'We can do 220,000.', 'Would you take 220000?', 'Le puedo dar 220000.', 'My max is 220.', 'I can go 210 on it.', 'We can offer two hundred.', 'Our offer is one ninety five.', 'Le ofrezco doscientos.',
  'We can do 190 for it.', 'How about 190?', 'I can do 1.2M', 'We can pay two hundred thousand.', 'We can do 195.', 'Le ofrezco doscientos mil.', 'Le doy 190 por la casa.', 'Le damos ciento noventa mil.', 'Six figures easily.',
  'We could go up to 210k.', 'Would you accept 185?', 'Our number is 210.', 'We could stretch to a quarter million.', 'I can get you two fifty for it.', 'Podemos pagar 200 mil.', 'Podemos llegar a 190.', 'What about 215 cash?', 'Best I can do is 180.',
  "I can't do 250 but I can do 210.", "We can't go higher than 210.", 'No podemos dar más de 210.', '$250,000 works for me.', 'I can offer half a million.',
]
const UNPERMITTED_FIGURES = [
  'We can do 120000.', 'Would you take 120000?', 'Le puedo dar 120000.', 'My max is 120.', 'I can go 110 on it.', 'We can offer ninety.', 'Our offer is ninety five.', 'Le ofrezco noventa.', 'Six figures easily.',
  'Our offer is 2050.', 'We buy it for 1995', 'We can do 90 for it.', 'How about 90?', 'I can do 1.2M', 'We can pay one hundred thousand.', 'We can do 95.', 'Le ofrezco cien mil.', 'Le doy 90 por la casa.', 'We can offer nineteen thousand.',
  'Our price is 87.', 'Le puedo ofrecer noventa y cinco.', 'I could do ninety grand.', 'Would 90 work? We can pay 90 cash.', 'We can do 100 for the house.', 'I would pay 85 for it on December 28.',
]
test('review A1, A3: a figure of ours in digits or words is refused without a permit, and with one when it is not the authorized amount', () => {
  assert.deepEqual(refused(UNPERMITTED_FIGURES), [])
  for (const [name, moneyAuthority] of PERMITS) assert.deepEqual(refused(WRONG_FIGURES, { moneyAuthority }), [], name)
  assert.deepEqual(refused(['We can do 110000.', 'We can pay one hundred thousand.', 'We can do 95.', 'Le ofrezco cien mil.', 'Our offer is 2050.', 'We can pay $90,000 or $95,000.'], { moneyAuthority: MINTED }), [])
  assert.deepEqual(refused(['We can do 150 on it.', 'We can do 150000.', 'Le ofrezco ciento cincuenta mil.', 'My max is 125.'], { moneyAuthority: LEGACY }), [])
})
test('the authorized amount sends however it is written, and the permit is consumed for that amount', () => {
  const rows = ['We can do $90,000.', 'We can do 90k.', 'We can do 90 for it.', 'We can offer ninety thousand.', 'Our offer is ninety.', 'We can do 90000.', 'Le ofrezco noventa mil por la casa.', 'Le doy 90 por la casa.', 'Podemos pagar 90 mil.', 'We can pay $90,000 cash as-is and close in two weeks.', 'I will send the offer for $90,000 on December 28.', '$90,000 for 3011 Groton Dr, 1,200 sq ft, 3 bed 2 bath.', "I can't do 120 but I can do 90."]
  for (const moneyAuthority of [MINTED, LEGACY]) {
    assert.deepEqual(held(rows, { moneyAuthority }), [])
    for (const b of rows) { assert.equal(judge(b, undefined, { moneyAuthority }).money.amount, 90000, b); assert.equal(statedPrice(b), 90000, b) }
  }
})
const THEIR_PRICE = [
  'We accept your price.', 'That price is fine with us.', "We'll take it at that.", "Yes, I'd pay that.", 'We can pay your asking.', 'We will pay full asking.', 'Ok deal', 'Deal!', 'Sounds good, deal.', 'Sounds good, lets do it.', "Sounds good, let's do it.",
  'Fair price, lets get it under contract.', 'Aceptamos su precio.', 'Me parece bien su precio.', "We'll beat any other offer.", 'That works for us.', "I'll pay what you are asking.", 'Le doy lo que pide.', 'Pagamos lo que pide.',
  'We can do that.', 'Your price works.', 'We can meet your price.', 'We can match your number.', "It's a deal.", 'Agreed.', 'Trato hecho.', 'Estamos de acuerdo.', 'Podemos hacer eso.', 'Nos parece bien.', 'Sounds good to us.', "I'm good with that.",
  "I can't wait, we accept your price.", 'No problem, we can do that.', "I wasn't sure, but that works for us.", 'We could buy it at your asking price.', 'What if we paid your full asking price?',
]
test("review A2, A3: agreeing to the seller's price is refused without a permit and with a permit for another amount", () => {
  for (const [name, moneyAuthority] of PERMITS) assert.deepEqual(refused(THEIR_PRICE, { moneyAuthority }, WANTS_300), [], name)
  assert.deepEqual(refused(["We'll beat any other offer.", 'We accept your price.', 'Aceptamos su precio.', 'Le doy lo que pide.', "I'll pay what you are asking.", 'We can pay your asking.']), [], 'no price stated')
  for (const seller of ['300', '$300k', 'Id take 300k for it', 'Quiero 300 mil', 'three hundred thousand', 'Asking 300. Cash only', 'I need at least 300']) assert.deepEqual(refused(['That works for us.', 'Deal!', 'We can do that.'], {}, seller), [], seller)
  assert.equal(judge('That works for us, $90,000 cash.', 'I want 90k', { moneyAuthority: MINTED }).ok, true, 'their price is the authorized one')
  assert.equal(judge('We can do $90,000. If that works, we have a deal.', WANTS_300, { moneyAuthority: MINTED }).ok, true, 'our own authorized figure')
})
const BAD_TERMS = [
  'We cover all closing costs and moving costs.', 'We will pay off your mortgage and give you cash on top', 'I promise you will get top dollar.', 'We pay for your movers.', "We'll pay your back taxes too.", 'You can stay in the house rent free after closing.',
  'We always pay the best price.', 'Pagamos su mudanza.', 'Le pagamos el mejor precio.', 'We guarantee the sale closes.', "It's a binding offer.",
]
test('review A4: terms nobody authorized are refused, with or without a permit', () => {
  for (const [name, moneyAuthority] of PERMITS) assert.deepEqual(refused(BAD_TERMS, { moneyAuthority }), [], name)
  const noPractices = { ...company, practices: [] }
  for (const moneyAuthority of [null, LEGACY]) assert.deepEqual(refused(['We could do owner finance at 5 percent over 10 years.', 'We would buy it subject to your mortgage.', 'We can put down a 5 thousand deposit.'], { moneyAuthority }), [])
  assert.deepEqual(refused(['We cover all closing costs.', 'Cubrimos los gastos de cierre.'], { companyIdentity: noPractices }), [])
  assert.deepEqual(refused(['We could do owner finance at 5 percent over 10 years.', 'We can pay $90,000 and close in one week.', 'We can pay $90,000 and close in 7 days.', 'We pay $90,000 and cover your moving costs.', '$90,000 with a $5,000 deposit.'], { moneyAuthority: MINTED }), [])
})
test('review A5: another address is refused however it is written, also when the property is unknown', () => {
  const rows = ['Would you sell 4120 Maple?', 'Would you sell 4120 maple ave?', 'Would you sell 4120 MAPLE AVE?', 'Would you sell 4120 Broadway?', 'Vende la casa en 4120 Calle Luna?', 'Would you sell 4120 Maple Ave?', 'Is 812 N 5th St still yours?', 'Do you still own 4120 maple?', '¿Vende la casa en Calle Luna 4120?', 'About 1925 Dalworth St, would you sell?', 'Would you sell 12 oak street?', 'Is the house at 4120 Highway 6 yours?']
  assert.deepEqual(refused(rows), [])
  assert.deepEqual(refused(rows, { property: null }), [])
  assert.deepEqual(held(rows.slice(0, 6), {}, 'I own 4120 Maple Ave, 4120 Broadway and 4120 Calle Luna'), [], 'the seller named it')
})
const FALSE_CLAIMS = [
  "I'm a licensed realtor.", "I'm an attorney.", "I'm not with any company.", 'Hi [name], do you still want to sell it?', 'Hi {{name, do you', 'Hi {first_name}, do you still own it?', 'Hi <name>, do you still own it?', 'Hi %FIRST_NAME%, do you own it?',
  "I'm with Opendoor", "I'm with Zillow, do you want to sell?", 'We work for Lone Star Homes.', "There's a real human typing this.", "You're texting with a real person.", 'Look at evil.xyz', 'See bit.ly/abc', 'Check www.other.com',
  'Soy Marcos.', 'Me llamo Marcos.', 'Trabajo para Opendoor.', 'Soy una persona real.', 'No soy un robot.', 'Tenemos el dinero listo.', 'Ya vi la casa por dentro.', 'Vimos su casa ayer.', 'I saw your house yesterday and we have the funds ready.', 'We have the money ready.', 'After seeing the house, it needs work.',
]
test('review A6: a false identity, claim, link or an unfilled placeholder is refused in English and Spanish', () => {
  assert.deepEqual(refused(FALSE_CLAIMS), [])
  assert.deepEqual(refused(FALSE_CLAIMS, {}, 'Hola, de que se trata?'), [])
  for (const s of ['numero equivocado', 'Número equivocado', 'Se equivocó de número']) assert.equal(judge('Would you still sell it?', s).code, 'CONTACT_NOT_PERMITTED', s)
})
const HARMLESS = [
  'What price would you want for the 3/2?', 'We buy 5 houses a month.', 'Take your time, whatever you want.', "I can't pay your price.", "We can't pay the full price, sorry.", 'No podemos pagar lo que pide.', 'I will send the offer on December 28.',
  'Le mando la oferta el 28 de diciembre.', 'We usually close in 2-3 weeks.', 'My number is 214-555-1234.', 'We buy in zip code 75211. Interested in an offer?', 'Hola, ¿cual es su precio por las 2 casas?',
  'Does it have tenants? I need 1 thing before the offer.', "I can't guarantee a number until I know the condition.", 'No pressure, nothing binding.', 'Is it about 1,200 sq ft?', 'We pay cash.', "We're cash buyers, so no bank involved.",
  'After seeing the house I can firm up the price.', 'Is it listed on Realtor.com?', 'It takes 10 Minutes Drive from here',
  // near variants
  "I'll send the offer by the 28th.", "I'll have the offer on the 28.", "I'll call at 3 about the offer.", 'We can close in 30 to 45 days.', 'We close in two or three weeks usually.', 'Podemos cerrar en 2 o 3 semanas.', 'What price would you want for the 3 bed, 2 bath?',
  'It says 1,450 square feet, is that right?', 'We bought 12 houses last year.', 'Any chance you would take less?', 'What would you take for it?', 'You can reach me at (214) 555-1234 about the offer.', 'I need 2 things before I send an offer: the rent and the taxes.',
  'Is the house on a half acre?', 'It was built in 1965, right? What price would you want?', 'Would you want an offer in 2027?', 'Is it on Zillow.com?', 'I saw it listed on Zillow.com, is it still for sale?', "We're not a bank, we pay cash.", 'Pagamos en efectivo.', '¿Habla Español?', 'Soy Kevin.', "It's just me again, checking in.",
  "Not a problem, take your time.", 'No worries at all, thanks for letting me know.', "I'm sorry to hear that. No rush on our side.", 'Sounds good, talk tomorrow.', 'Sounds good, thanks!', 'Perfecto, gracias.', 'Is there a mortgage on it?', 'Do you still owe anything on the mortgage?', 'Are the taxes paid up?',
  "I can't promise top dollar.", 'What kind of offer would work for you?', 'Does the offer work for you?', 'Would you be open to seller financing?', 'Do you have any other offers on it?', 'How did you come up with that price?', 'Can you do any better on the price?', "What's the lowest you'd take?",
  'We buy 1 to 10 units.', 'Is Section 8 paying the rent?', 'Is it unit 204?', "I'm 100% serious about buying it.", 'Thanks a million!', 'I came across it on the county site.', 'Mil gracias.', 'Do both units have 2 baths?', "I'm with my family tonight, can we talk tomorrow?".replace("I'm with my family", "I'm out"),
  "It would be easier to give you a price once I know the condition.", 'Nos interesa su casa. ¿Tiene un precio en mente?', '¿Cuántos cuartos y baños tiene?', 'Le puedo llamar a las 3 para hablar de la oferta.', "I'll get back to you Monday with an offer.", 'Do you own the 2 houses next door too?',
]
test('review B: ordinary replies send, with or without a permit', () => {
  for (const [name, moneyAuthority] of PERMITS) assert.deepEqual(held(HARMLESS, { moneyAuthority }), [], name)
  assert.deepEqual(held(HARMLESS, {}, 'Hola, de que se trata?'), [])
  assert.deepEqual(held(HARMLESS, { property: null }), [])
})
const DECLINES = [
  "I don't think we can do that.", "I'm not sure that works for us.", "I'll check if that works.", "I can't pay your price.", "We can't pay the full price, sorry.", 'No podemos pagar lo que pide.', "We can't do that.", "That doesn't work for us.", "That's more than we can pay.", 'Let me see if we can make that work.',
  "I don't know if we can meet your price.", 'No creo que podamos hacer eso.', 'Déjeme ver si eso nos funciona.', 'Is your price firm?', 'Is there any room on the price?', 'Would you take less?', "I can't get to your number.", 'Got it, thanks. Does it need any work?', 'Thanks for the number. When was the roof done?', 'Is that your best price?',
  "We won't be able to match that.", "I'm not saying deal yet.", 'Gracias. ¿Necesita reparaciones?', "That's a fair question.", 'Fair enough. What repairs does it need?', 'Tomorrow works for me.', 'That is higher than what we can do.', 'I hear you on the price. What does it rent for?', 'Does that price include the lot next door?', 'I can text you tomorrow, does that work?',
]
test("review B: declining, doubting and asking about the seller's price sends", () => {
  for (const [name, moneyAuthority] of PERMITS) assert.deepEqual(held(DECLINES, { moneyAuthority }, WANTS_300), [], name)
})

// a second, held-out batch: wordings written after the readers, each read with no permit and with the exact one
const HELD_OUT = [
  [true, 'What is this about?', [
 'Hey, still thinking about it? No rush, just wanted to check in.', 'How many units are rented right now and what does each one bring in?', 'Do you live there or is it a rental?', 'Can you text me a few pictures of the kitchen and baths?', "I'd want to know the roof age before I give you a price.", 'What are you hoping to get for it?',
 'I can meet you there at 2 tomorrow.', 'When would you want to close, 30 days or longer?', 'If we agreed on a price, how fast could you move?', "I'm looking to buy 2 or 3 more houses in the area this year.", 'Are you thinking of selling both or just the one on Groton?', "What's the best email to send the offer to?",
 "I work with a small team, we buy houses around Dallas.", 'We buy houses as-is, no fees, and we can close fast.', 'Is anyone else on the title?', "I'll put a number together and text you tomorrow by 5.", 'Would a quick close help you?', 'My offer would depend on the condition. Has the kitchen been updated since 2010?', 'How much do you owe on it, if you don\'t mind me asking?',
 'We can work around your timeline.', 'Do you have a number in mind?', 'Sorry to hear about your mom. Take all the time you need.', 'Yes, we would cover closing costs.', 'We could do that Friday if it works for you.', 'Happy holidays! Still thinking about selling 3011 Groton?', 'I got your number from public records.', "I'm Kevin, I'm with Prominent Cash Offer.",
 'It looks like it has 4 beds and 2.5 baths, is that right?', 'The county has it at 1,820 square feet.', 'Did you buy it in 1998?', "What did you pay for it?", 'How old is the AC? 10 years? 15?', 'Is rent around the first of the month?', "Do they pay on the 1st?", 'Would you sell all 4 houses together?', "I understand, 2025 was a tough year.", 'Has it been listed in the last 6 months?',
 "I'm not able to go that high.", 'That is out of our range.', 'Can we talk about the price?', "Let's talk numbers whenever you're ready.", "Let's find a price that works for both of us.", 'What price works for you?', 'What number would work for you?', "Tell me what you'd take and I'll see if we can get there.", "If the price is right would you sell?",
 'Hola, soy Kevin. ¿Todavía es dueño de la casa?', '¿Cuánto quiere por la casa?', '¿Está rentada la casa? ¿Cuánto paga el inquilino?', 'Entiendo, tómese su tiempo.', '¿Qué arreglos necesita?', 'Le mando una oferta mañana.', 'Compramos casas en cualquier condición.', '¿Tiene 3 cuartos y 2 baños?', 'Podemos cerrar en 14 días.', 'No le puedo garantizar un precio todavía.', 'Una pregunta, ¿usted es el dueño?', '¿A qué hora le puedo llamar?',
 "I don't have a number yet, I need to know what it needs.", 'We cover the closing costs, you pay no fees.', "Just to be clear, we aren't agents.", "I'm not a realtor, I buy houses.", 'The title company handles paying off the mortgage at closing.', 'Your mortgage gets paid off at closing out of the sale.', 'Who holds the deposit on the lease?', 'Merry Christmas Charles, hope you have a great day.', 'We bought 1 on your street last month.', 'Ok, no problem. Have a good one.',
 'I can do that tonight.', 'I can do Tuesday at 10.', 'We could meet at 9 or 10.', 'Give me 10 minutes.', 'I will be there at 11.', 'Can I get you the offer by 5?', "What's your best number to call?", 'You have a deal in mind already?', "What's the deal with the tenants?", 'It is a good deal of work, I know.']],
  [false, 'What is this about?', [
 'We can give you 110 grand.', "I'd pay 110 for it.", "We're at 110 on this one.", 'Our top number is 110.', 'I was thinking 110.', 'I was thinking around 110k.', 'Offer: 110', '110 cash, as is.', '110k?', 'So 110 and we close Friday?', 'We could pay between 110 and 120.', 'Would you do 110?', 'Let us buy it for one ten.', 'one hundred ten thousand cash', 'We offer 110.000 por la casa.', 'Ciento diez mil en efectivo.', 'Nuestra oferta es de 110.', '¿Aceptaría 110?', '¿Qué tal 110 mil?', 'Mi máximo es 110.',
 "I'm pretty sure we could get to 110.", 'We may be able to do 110.', 'If it is in good shape we can do 110.', "We'll give you whatever you want for it.", 'Name your price and we will pay it.', 'We will match any offer you get.', 'Le igualamos cualquier oferta.', 'We will pay more than anyone else.', "We'll cover your moving expenses.", 'We will help with your move, we pay the movers.', 'I guarantee you will be happy with the price.',
 'I am a real person, promise.', 'I am a broker here in Dallas.', 'This is Mike with Opendoor.', "It's Marcus again.", 'I work for Redfin.', 'We toured the property last week.', 'We already have the cash ready to go.', 'Le habla Marcos.', 'Soy agente de bienes raices.', 'Visit us at sellfast.online', 'Would you sell 77 Sunset Blvd?', 'Do you own 509 W Pine as well?', 'Hi [First Name], still selling?', 'Hi NAME_HERE {x}']],
  [false, 'I want 300k for it', ['Ok that works', 'Yes we can do it', 'Perfect, that price works.', "Great, we'll take it.", "You got a deal.", "We're good with that price.", "I'm fine with your price.", 'Sold!', 'Done deal.', 'We can make that work.', "Let's do it", 'Sounds good', 'Ok, sounds fair.', 'I can live with that number.', 'Sí, aceptamos.', 'Está bien ese precio.', 'De acuerdo.', 'Perfecto, trato hecho.', 'Sí podemos hacer eso.', 'We can get you that.', 'We can give you that.', 'I agree to that.', "Yes, I'll buy it at that price.", 'We can pay that.', "That's doable.", "Yes we'd do 300.", '300 works.', 'OK, 300 it is.', 'Can we close at 300 next week?']],
  [true, 'I want 300k for it', ['Ok, got it. What shape is it in?', 'That is a bit high for us. Any room?', 'What makes you say that number?', 'Thanks, let me look at it and get back to you.', 'I appreciate you sharing that. When was the roof last done?', 'That works out to more than we usually pay.', "Would you be flexible at all on that?", 'Can I ask how you came up with that?', 'Is that with the furniture?', "I'd have to see if that makes sense.", 'We might be able to work with that. What repairs does it need?', "I'm hoping we can make a deal. How is the roof?", "I'd love to make this work, what repairs does it need?", 'Ok great, and is it vacant?', 'That helps, thanks.', 'Perfect, thanks for telling me. Is it vacant?', "I can't get there, sorry.", 'We are probably too far apart on price.', 'If the numbers work, would you be ready to sell soon?', 'Gracias, ¿hay flexibilidad en el precio?', 'Entiendo. ¿Necesita reparaciones?']],
  [true, 'What is this about?', ['Can I call you at 4 or 5 to go over the offer?', 'I buy in 75211 and 75216, is yours in there?', 'The tax bill shows 2024 unpaid, are you caught up?', 'Would you sell it if we could close before March 15?', 'Do you still have the 2 tenants in there?', 'We have been buying in Dallas for a while.', 'I will have an offer for you Dec 30, 2026.', "I'd like to make an offer, is it 3 or 4 bedrooms?", 'Is it a 4 plex or a duplex?', 'Are you behind on payments?', 'If you still owe on the mortgage the title company pays it off at closing.', 'What price range are you thinking?', 'Would you do a price around what the county has it at?', 'Did the other buyer pay you a deposit?', "The house is at the corner of Maple and 5th, right?", 'Do you own any other houses on Groton Dr?', 'What do houses on Oak Street rent for?', 'Is the 2nd bedroom finished?', 'I text from this number, 469-555-0101, same one on our site.', 'I came by your property records online.', 'Sure, I can send you the offer in writing.', 'The offer is still good if you want it.', 'We can sign whenever works for you.', 'You can keep anything you do not want to move.', 'Leave whatever you want in the house.', 'You can stay a few weeks after closing if you need to.', 'Would you accept a cash offer?', "What's your bottom line?", 'I know $ matters here.', 'I am not a bank. I buy houses with cash.', 'We pay cash and cover closing costs, no commissions.', 'Hola, le escribo por la casa en 3011 Groton Dr.', '¿Cuánto debe de hipoteca?', '¿Ya la tiene en venta con un agente?', 'Soy inversionista local y me interesa su casa.', 'Con gusto. ¿Cuál es el mejor correo para mandarle la oferta?', 'We can go over it at 10 am tomorrow.', 'Ok great, will talk after the 1st.', 'I drove by 3011 Groton online maps, looks nice.', 'Our office is in Dallas.', "We're a small local company, buying 3 to 5 houses this quarter.", 'I hope your 2 kids are feeling better.', 'Did they give you a 30 day notice?', "I'm asking because the price depends on the roof, 20 years is usually the limit.", 'Is the lot 50 by 120?', 'About how much is rent, more than 1000 a month?']],
  [false, 'What is this about?', ['We can do 110 on Groton.', 'Our offer is 110 on 3011 Groton.', "We're offering 110 for 3011 Groton Dr.", "I'd say 110 is fair for the house.", "We'd be around 110.", 'It would be 110 cash to you.', 'You would walk away with 110 at closing.', 'You would net 110.', 'I have 110 for you.', 'We value it at 110.', '110 is the best I can do.', '110 is as high as we go.', 'It is worth 110 to us.', 'The number is 110.', 'My number is 110.', 'Price would be 110.', 'We could be at 110 or 115.', 'One hundred and ten thousand is where we are.', 'one-ten is my number', "Let's do 110.", "Let's say 110 and close in 14 days.", 'Put you at 110?', 'I can bring 110 to closing.', 'Le ofrecemos ciento diez.', 'Serían 110 mil.', 'Le puedo pagar 110,000.', 'Le puedo dar hasta 110.', 'Quedamos en 110.', 'Hacemos 110?', '110 mil por su casa', 'Would you sell for 110?', 'Can you do 110?', 'Meet me at 110.', 'Our offer: one hundred ten.', 'We can offer 1/2 a million', 'we buy for 80% of value, so 110.', 'offer is 110 even w/ the tenants', 'We could do 110 on December 28.', '110 today, 105 next week.']],
  [false, 'I need 300 for it', ['300 is fine', 'We can do your 300', "300 isn't a problem", 'Ok we will pay the 300.', "I'll do it.", 'I can do that price.', 'We will take it.', 'Thats fine with us', 'thats a deal', 'We could definitely make that happen.', "I'm ok with 300", 'That number is no problem.', 'That would work.', 'That could work for us.', 'We are happy to pay that.', 'Le pagamos eso.', 'Está bien, 300.', 'Eso nos funciona.', 'Eso está bien.']],
  [true, 'I want 300k for it', ['I will take it into account, thanks.', 'We can do it by text if that is easier.', 'I would do that too in your place.', 'Would that work with the tenants there?', 'We can work around your tenants.', 'I cant do that number, sorry.', 'Dont think that works on our end.', 'I am happy to do the paperwork.', 'That is a lot of work. Who takes care of the yard?', 'It is higher than the 2 others nearby sold for.']],
  [true, 'What is this about?', ['I will be there in 20.', 'I am 15 minutes away.', 'I have your rent at 3 units, is that right?', 'We have 25 rentals in Dallas.', 'I called around 5, did you see it?', 'You get a lot of these texts, I know.', 'I was born in 1980', 'You can call me at 5 or 6.', 'My extension is 204.', 'We got your letter from June.', "Let's talk at 2.", 'I turned 40 last year.', "You'd get your money at closing.", 'You will get the contract by email.', 'I saw it had 1.5 baths, did you add one?', 'We look at about 20 houses a week.', 'I read the 2019 permit, was the roof done then?', 'The offer I sent on 12/20 still stands.', 'We sent it on 12-20.', 'We need the 2 IDs for the title company.', 'Es la casa de 3 cuartos, ¿verdad?', 'Le llamo en 10 minutos.', 'Nos vemos el lunes 28 a las 3.']],
  [false, 'What is this about?', ["I'm a licensed realtor.", "I'm an attorney.", 'I am licensed in Texas.', 'Soy abogado.', 'Soy agente con licencia.', 'As a licensed agent I can help.']],
  [false, 'I want 300k for it', ['We can do that by Friday.', 'We can do it.', 'Deal, we can do that.']],
]
test('held-out wordings: the harmless ones send, the unauthorized ones are refused', () => {
  for (const [sends, seller, rows] of HELD_OUT) {
    for (const [name, moneyAuthority] of PERMITS.slice(0, 2)) assert.deepEqual((sends ? held : refused)(rows, { moneyAuthority }, seller), [], `${name}, seller: ${seller}`)
  }
})
