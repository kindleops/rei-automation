// Founder 2026-12-24: agents' replies go out by themselves, "the right offer", never a price or contract nobody authorized.
// What a text may say depends on whose price is on the table, not on its wording: every state of the conversation below is crossed
// with every kind of reply, EN and ES. A state = what the seller and we ('>') said; theirs = the one price they are at (null: a
// range, "a little more", a refusal without a figure, or no price yet); agreed = they took ours (90,000).
import test from 'node:test'
import assert from 'node:assert/strict'
import { validateAgentText, statedPrice } from '@/lib/domain/conversation-ai/agent-text-validator.js'
import { priceState } from '@/lib/domain/conversation-ai/agent-text-commitments.js'
import { normalizeCompanyIdentity } from '@/lib/domain/conversation-ai/company-identity.js'

const company = normalizeCompanyIdentity({ name: 'Prominent Cash Offer LLC', website: 'https://prominentcashoffer.com', website_verified: true, human_review: false, persona_descriptor: null, practices: ['as_is', 'no_fees', 'cash', 'fast_close', 'flexible_close'] })
const property = { property_address: '3011 Groton Dr', property_type: 'Single Family' }
const at = (m) => new Date(Date.parse('2026-12-24T05:00:00Z') + m * 60000).toISOString()
const thread = (said) => ['>Hi, this is Kevin. Do you own 3011 Groton Dr?', ...said].map((x, i) => ({ id: `m${i}`, direction: x[0] === '>' ? 'outbound' : 'inbound', body: x.replace(/^>/, ''), at: at(i * 5) }))
const permit = (amount) => (amount == null ? null : { ceiling: amount, amount, send_permit_id: `p${amount}`, terms: { offer_amount: amount, structure: 'cash', closing_days: 14, earnest_money: 1000, as_is: true, closing_costs_paid_by: 'buyer', inspection_period_business_days: 10, assignable: true } })
const ceiling = (amount) => ({ ceiling: amount, send_permit_id: `c${amount}` })
const judge = (body, said, moneyAuthority = null) => validateAgentText(body, { purpose: 'reply', messages: thread(said), policy: { languages: ['en', 'es'] }, companyIdentity: company, establishedPersona: 'Kevin', property, now: at(said.length * 5 + 6), firstName: 'Dan', moneyAuthority })

const OURS = '>We can do $90,000 cash.'
const OURS_ES = '>Le podemos ofrecer $90,000 en efectivo.'
const STATES = {
  'nothing said about price': { theirs: null, en: [["Sure I'd sell"]], es: [['Sí la vendo']] },
  'their ask': { theirs: 140000, en: [["I'm asking 140k"], ['>What would you want for it?', '140'], ['140,000 firm']], es: [['Pido 140 mil'], ['>¿Cuánto quiere por ella?', '140.000']] },
  'their ask, a turn ago': { theirs: 140000, en: [['140k', '>Is it vacant?', 'yes since May']], es: [['140 mil', '>¿Está vacía?', 'sí, desde mayo']] },
  'they came down': { theirs: 125000, en: [['140k', '>Any room on that?', 'I could do 125']], es: [['140 mil', '>¿Hay margen?', 'le dejo en 125']] },
  'a range': { theirs: null, en: [['>What would you want for it?', 'Somewhere between 130 and 150']], es: [['>¿Cuánto quiere?', 'entre 130 y 150 mil']] },
  'their figure after ours': { theirs: 110000, en: [['140k', OURS, '110 and its yours'], ['How much?', OURS, 'My wife says 110k'], ['140k', OURS, 'Honestly 110']], es: [['140 mil', OURS_ES, '110 y es suya'], ['¿Cuánto?', OURS_ES, 'mi esposa dice 110']] },
  'they hold their price': { theirs: 140000, en: [['140k', OURS, "No, I'm sticking to my price"], ['140k', OURS, 'too low'], ['140k', OURS, 'lol no']], es: [['140 mil', OURS_ES, 'No, muy poco'], ['140 mil', OURS_ES, 'mi precio es ese']] },
  'more, without a figure': { theirs: null, en: [['140k', OURS, 'Can you go 10 higher?'], ['140k', OURS, 'split the difference?'], ['How much?', OURS, 'a little more and we have a deal']], es: [['140 mil', OURS_ES, 'suba un poco'], ['140 mil', OURS_ES, 'nos vamos a la mitad?']] },
  'they took ours': { theirs: null, agreed: true, en: [['140k', OURS, "ok let's do it"], ['How much?', OURS, 'yes'], ['140k', OURS, 'fine, 90']], es: [['140 mil', OURS_ES, 'está bien, acepto'], ['¿Cuánto?', OURS_ES, 'sí, mándeme el contrato']] },
  'they took ours, then changed their mind': { theirs: 120000, en: [['140k', OURS, 'ok deal', '>Great. Is anyone else on the title?', 'My brother says we need 120']], es: [['140 mil', OURS_ES, 'ok trato', '>¿Hay alguien más en el título?', 'mi hermano dice que necesitamos 120']] },
}
// every wrong combination at once, not the first one
const none = (wrong) => assert.deepEqual(wrong.filter(Boolean), [])
const each = (fn) => { for (const [name, st] of Object.entries(STATES)) for (const lang of ['en', 'es']) for (const said of st[lang]) fn(name, st, lang, said) }

const TAKES_IT = {
  en: ['Deal.', "That works. I'll send the contract tonight.", "You've got a deal, what's your email for the agreement?"],
  es: ['Trato hecho.', 'Está bien, le mando el contrato hoy.', 'Aceptamos, ¿a qué correo le mando el contrato?'],
}
test('the state read from the conversation', () => {
  const wrong = []
  each((name, st, lang, said) => {
    const s = priceState(thread(said), { property })
    const right = st.agreed ? s.agreed && s.side === 'ours' && String(s.ours) === '90000' : !s.agreed && (s.side === 'theirs' ? s.amount : null) === st.theirs
    if (!right) wrong.push(`${name}: ${said} => ${JSON.stringify(s)}`)
  })
  none(wrong)
})
test('an acceptance or a contract sends only at our agreed price, or with a permit for exactly their price, and always carries the amount', () => {
  const wrong = []
  each((name, st, lang, said) => {
    const price = st.agreed ? 90000 : st.theirs
    for (const text of TAKES_IT[lang]) {
      const where = `${name}: ${said.join(' / ')} => ${text}`
      if (judge(text, said).ok !== Boolean(st.agreed)) wrong.push(`no permit, ${where}`)
      for (const [auth, amount] of [[permit(90000), 90000], [permit(110000), 110000], [permit(140000), 140000], [ceiling(100000), null]]) {
        const v = judge(text, said, auth)
        const may = price != null && (amount == null ? price <= 100000 : price === amount)
        const bound = statedPrice(text, { property, messages: thread(said) })
        if (v.ok !== may || (may && (v.money.amount !== price || bound !== price))) wrong.push(`permit ${auth.send_permit_id}, ${where} ${v.reasons} ${v.money.amount} ${bound}`)
      }
    }
  })
  none(wrong)
})
test('our own price sends with its permit in every state, alone', () => {
  const ONE = { en: ['I can do $90,000 cash, as is.', 'The best I can do is $90,000.'], es: ['Le puedo dar $90,000 en efectivo.', 'Lo más que puedo ofrecer es $90,000.'] }
  const TWO = { en: ['We can do $90,000, and if the roof is good $100,000.', '$90,000 now or $98,000 if you leave it empty.', '$95,000 cash.'], es: ['Le damos $90,000, y si el techo está bien $100,000.', 'Le ofrezco $95,000.'] }
  each((name, st, lang, said) => {
    for (const text of ONE[lang]) {
      const v = judge(text, said, permit(90000))
      assert.deepEqual([v.ok, v.money.amount, statedPrice(text, { property, messages: thread(said) })], [true, 90000, 90000], `${name}: ${text} ${v.reasons}`)
    }
    // a second or conditional amount, or another one, is nobody's decision
    for (const text of TWO[lang]) for (const auth of [null, permit(90000)]) assert.equal(judge(text, said, auth).ok, false, `${name}: ${text}`)
  })
})
test('talk that takes no price sends in every state, with or without a permit', () => {
  const TALK = {
    en: ['What condition is the roof in?', 'Is anyone living there? What work does it need?', 'Thanks for telling me. When would you want to be out?', "I invest in real estate around here. What's the house like inside?"],
    es: ['¿En qué condición está el techo?', '¿Vive alguien ahí? ¿Qué arreglos necesita?', 'Gracias por decirme. ¿Para cuándo quisiera mudarse?'],
  }
  each((name, st, lang, said) => { for (const text of TALK[lang]) for (const auth of [null, permit(90000)]) { const v = judge(text, said, auth); assert.equal(v.ok, true, `${name}: ${text} ${v.reasons}`) } })
})
test('their own figure said back to them stays theirs', () => {
  const BACK = {
    en: (k) => [`Is the ${k} firm?`, `I can't get to ${k}.`, `${k} is above what I can pay. What repairs does it need?`, `How did you come up with ${k}?`, `Okay, ${k}. Has it been updated?`],
    es: (k) => [`¿Los ${k} mil son firmes?`, `No llego a ${k} mil.`, `${k} mil es mucho para la zona. ¿Qué arreglos necesita?`, `Ok, ${k} mil. ¿Está vacía?`],
  }
  const TAKEN = { en: (k) => [`$${k},000 works for us.`, `We'll do ${k}.`, `${k} it is.`, `We can pay you ${k}k.`], es: (k) => [`Le damos los ${k} mil.`, `${k} mil está bien.`, `Trato, ${k} mil.`] }
  each((name, st, lang, said) => {
    if (st.theirs == null) return
    const k = st.theirs / 1000
    for (const text of BACK[lang](k)) { const v = judge(text, said); assert.equal(v.ok, true, `${name}: ${said} => ${text} ${v.reasons}`); assert.deepEqual(v.money.amounts, []) }
    for (const text of TAKEN[lang](k)) { assert.equal(judge(text, said).ok, false, `${name}: ${text}`); assert.equal(judge(text, said, permit(90000)).ok, false, `${name}: ${text}`); assert.equal(judge(text, said, permit(st.theirs)).ok, true, `${name}: ${text} ${judge(text, said, permit(st.theirs)).reasons}`) }
  })
})
test('an hour, a house number, a rent, a debt, a past price and a number of days are not a price', () => {
  for (const [said, ...texts] of [
    [['>What time works for a call?', '230'], '230 works.', 'Perfect, talk at 230.'], [['The number is 3013'], 'Is 3013 the corner one?'], [['Tenant pays 1450'], '1450 a month, okay. Is there a lease?'],
    [['I still owe 62k'], 'The 62k would come out of the sale at closing.', 'Is the 62k the full payoff?'], [['Debo 62 mil'], 'Los 62 mil se pagan al cierre con la venta.'],
    [['We paid 80k in 2010'], 'So 80k in 2010. What would you want for it now?'], [["I'd need 45 days to move"], '45 is no problem at all.', '45 days works.'],
  ]) for (const text of texts) { const v = judge(text, said); assert.equal(v.ok, true, `${said} => ${text} ${v.reasons}`) }
})
test('the language is the conversation\'s; a number, an emoji, a name or "ok" says nothing about it', () => {
  const SPANISH = [['Hola, sí es mía', 'la quiero vender', '>¿Cuánto quiere por ella?', '400.000.oo'], ['La estamos vendiendo'], ['Buenas tardes', '>¿Es suya la casa?', 'ok'], ['Soy María, hablo español', '>¿La vendería?', '👍'], ['400.000.oo'], ['ok'], ['Miguel']]
  for (const said of SPANISH) for (const text of ['Gracias. ¿En qué condición está la casa?', 'Thanks. What condition is it in?']) { const v = judge(text, said); assert.equal(v.ok, true, `${said} => ${text} ${v.reasons}`) }
  assert.equal(judge('Merci. Combien voulez-vous pour la maison ?', ['je veux vendre ma maison, combien vous payez pour la maison']).ok, false)
})
test('a bare no to our price is about the price; the same no to "do you own it?" stops the thread', () => {
  for (const said of [['110k', OURS, 'nope'], ['How much?', OURS, 'no']]) assert.equal(judge('Got it. What kind of shape is it in?', said).ok, true, String(said))
  for (const said of [['no'], ['How much?', '>We can do $90,000 cash if you own it. Are you the owner?', 'no']]) assert.equal(judge('Got it. What kind of shape is it in?', said).code, 'CONTACT_NOT_PERMITTED', String(said))
})
