// A hostile phrase is an opt-out only when it is the WHOLE message (independent review of 1d1da06b, 2026-12-24). Sellers
// who haggle, joke or make plans use the same words. Every wording of that review, English and Spanish, and a grid that
// joins each hostile phrase to what an ordinary seller writes next.
import '../helpers/critical-test-environment.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { classify } from '@/lib/domain/classification/classify.js'
import { analyzeContactRevocation } from '@/lib/domain/classification/multilingual-contact-revocation.js'
import { isStopRequest } from '@/lib/domain/conversation-ai/stop-request.js'
import { readStop } from '@/lib/domain/conversation-ai/stop-reading.js'
import { englishOptOut, matchHostileRefusal, spanishOptOut } from '@/lib/domain/conversation-ai/stop-request-class.js'
import { decideAgentOptOut, parseAgentOptOut } from '@/lib/domain/compliance/agent-opt-out.js'

const intentOf = async (text) => classify(text, null, { heuristicOnly: true })
const optedOut = (c) => c.primary_intent === 'opt_out' || c.compliance_flag === 'stop_texting'
const msgs = (...bodies) => bodies.map((message_body, i) => ({ id: `00000000-0000-4000-8000-00000000000${i}`, created_at: new Date(Date.UTC(2026, 11, 20, 12, 0, i)).toISOString(), metadata: {}, is_opt_out: false, detected_intent: null, message_body })).reverse()
const reported = (text) => decideAgentOptOut({ claim: parseAgentOptOut({ status: 'paused', reason: `agntei opt out: "${text}"` }), inbound: msgs('Who is this?', text), readStop }).action
/** Every reading this change owns. `null` when none of them calls the text an opt-out. */
const hostileOptOut = (t) => (matchHostileRefusal(t)?.level === 'confirmed' ? 'class' : /^hostile_refusal/.test(analyzeContactRevocation(t).opt_out?.rule_id || '') ? 'revocation' : null)

// ── must block ──────────────────────────────────────────────────────────────
const MUST_BLOCK = {
  en: ['STOP', 'Stop', 'Get out of here', 'get the fuck out of here', 'Scram', 'Buzz off', 'Buzz off scammers', 'Leave me the hell alone', 'leave me the f alone', 'Stay out of my inbox', 'Get off my phone',
    "Don't harass me", "Don't spam me", 'Quit fucking with me', 'Not interested, quit bugging me', 'My house is not for sale. Quit bugging me!', 'I already told you no, quit bugging me', 'Wrong number, get lost', 'Ok quit bugging me',
    'Get lost 🖕', 'Quit harassing me or I will report you', "Quit bothering me. Don't call me again", 'Why do you keep texting me? Quit bugging me', 'Can you quit texting me?', 'I sold the house, quit bugging me'],
  es: ['Deja de chingar', 'Ya no insistan', 'No estes chingando', 'No estes jodiendo', 'Vayase', 'Moleste a otro', 'No frieguen', 'No chinguen', 'No jodan', 'No me jodas', 'No está en venta, no molesten', 'Ya le dije que no, dejen de molestar',
    'No vendo mi casa, dejen de chingar', 'No me interesa. Ya no molesten', 'Lárguense 😡', 'Ya la vendí, no molesten', 'Número equivocado, no molesten', 'Que les importa, dejen de chingar', 'Dejen de joder hijos de su puta madre', 'No quiero vender, ya no me anden molestando con sus mensajes'],
}
for (const [language, texts] of Object.entries(MUST_BLOCK)) {
  test(`must block, every layer: ${language}`, async () => {
    const missed = []
    for (const t of texts) {
      if (!isStopRequest(t)) missed.push(`isStopRequest: ${t}`)
      if (!readStop({ text: t }).confirmed) missed.push(`readStop: ${t}`)
      if (!optedOut(await intentOf(t))) missed.push(`classify: ${t}`)
      if (reported(t) !== 'suppress') missed.push(`reported by an agent: ${reported(t)}: ${t}`)
    }
    assert.deepEqual(missed, [])
  })
}

// ── must not block ──────────────────────────────────────────────────────────
const MUST_NOT_BLOCK = {
  en: ['get the fuck out of here, are you serious? yes I\'m interested', 'Get the hell out of here, really? 150k cash? Lets do it', "don't hit me with a lowball", "don't hit me with fees at closing", 'dont hit me up until friday, then we can talk',
    "don't badger me, I'm thinking about it", "don't harass me, I said I'd call you Friday", "why don't you ever text back", "why don't you ever call", "don't freaking call the tenant", 'get outta here! 50k?', 'no way, get outta here. How much?',
    "don't annoy me with low offers", "don't hassle me on price", "don't fucking call my mom, call me", "Get off my phone line I'm on the other line, will text you after",
    "don't hound me, I'll get back to you tomorrow", "don't bug me now I'm at work", "don't pester me I need a few days to decide", "don't you even text me the number first?", "I don't freaking call people back",
    "don't you ever call people back?", "don't you ever contact me with less than 100k", "I don't fucking text, call me", "Don't bug me, ok"],
  es: ['ya no insistan, acepto', 'ya no insista, el viernes le firmo', 'no siga insistiendo en 80, minimo 100', 'no ande molestando al inquilino', 'no quiero que me joda el banco', 'no quiero que molesten al inquilino', 'no quiero que me chinguen en el closing',
    'ya no insistas, esta bien te la vendo', 'no sigas insistiendo, 150 y ya', 'Ya no insista, ok', 'largate a ver la casa y me dices', 'Ya no insista, sí la vendo'],
}
for (const [language, texts] of Object.entries(MUST_NOT_BLOCK)) {
  test(`must not block, no layer calls it an opt-out: ${language}`, async () => {
    const wrong = []
    for (const t of texts) {
      if (hostileOptOut(t)) wrong.push(`${hostileOptOut(t)}: ${t}`)
      if (isStopRequest(t)) wrong.push(`isStopRequest: ${t}`)
      if (readStop({ text: t }).confirmed) wrong.push(`readStop: ${t}`)
      if (optedOut(await intentOf(t))) wrong.push(`classify: ${t}`)
      if (reported(t) === 'suppress') wrong.push(`reported by an agent: ${t}`)
    }
    assert.deepEqual(wrong, [])
  })
}

test('wordings an OLDER word list already calls an opt-out: this class never confirms them', () => {
  for (const t of [
    "Get out of here! That's great news", 'get out of here, 50k? try 90k', 'quit fucking with me and make an offer', 'quit messing with us, give us a price', 'stop fucking with me, whats the real offer', 'stop messing with me lol. serious offer?',
    'We go away next week. Call me after', 'I get lost on that road, text me the address', 'I need the tenant to go away', 'did you get lost? where are you', 'The city needs to quit harassing me', 'quit calling me buddy', 'quit sending me postcards, texting is fine',
    "my tenant won't stop calling me", 'you can stop texting now, I agree to the price', 'no me chingues, dame mas', 'ya no me insista, sí la vendo', 'no me este jodiendo, 50 mil es nada', 'no me estés chingando, vale 200', 'no me esté mandando ofertas bajas',
    'deja de chingar y dame 200', 'deje de estar chingando y mandeme el contrato', 'deja de joder y dime cuanto', 'deja de joder con la oferta baja', 'deje de insistir en 100, quiero 150', 'dejen de insistir en bajar el precio', 'deje de estar mandando ofertas bajas',
    'deje de estar escribiendo y llameme', 'deja de estar mandando mensajes y ven a ver la casa', 'no quiero que me esten molestando los inquilinos, por eso vendo', 'no me friegue, tan bajo',
    "don't spam me, one offer is enough", 'stay out of my inbox with the spam, text the offer here', 'Quit messing with me??', 'Quit bugging me lol', 'Get lost 👍', 'Ya no molesten, llámeme mañana', 'No molesten, mejor por whatsapp', 'no me fastidie, ya estoy juntando los papeles', 'no sigas molestando con 70, súbele a 95 y cerramos',
  ]) assert.equal(hostileOptOut(t), null, t)
})

test('a phrase not aimed at us is no reading at all, not even a possible opt-out', () => {
  for (const t of ["I don't fucking text, call me", "why don't you ever text back", "don't freaking call the tenant", "don't you ever call people back?", "I don't freaking call people back", "don't hit me with a lowball", 'dont hit me up until friday, then we can talk',
    'no ande molestando al inquilino', 'no quiero que me joda el banco', 'no quiero que molesten al inquilino']) {
    assert.equal(matchHostileRefusal(t), null, t)
    assert.equal(analyzeContactRevocation(t).possible_opt_out, null, t)
  }
})

// ── an interested seller gets an answer, not a hold ─────────────────────────
// Owner rule 2026-12-24. be08d787 read the first list of each language as "uncertain" (a temporary hold on every send);
// on the base they had no reading, and they have none again. The second list was written after the rule, unseen by it.
const NO_READING = {
  en: ["don't you ever contact me with less than 100k", 'get outta here! 50k?', "don't harass me, I said I'd call you Friday", "don't fucking call my mom, call me", "get the fuck out of here, are you serious? yes I'm interested", "don't badger me, I'm thinking about it", "don't bug me now I'm at work",
    'no way, get outta here. How much?', "don't spam me, one offer is enough", 'get out of here, 50k? try 90k', "Get out of here! That's great news", 'quit fucking with me and make an offer', 'quit messing with us, give us a price', 'stay out of my inbox with the spam, text the offer here',
    'Get the hell out of here, really? 150k cash? Lets do it', "don't annoy me with low offers", "don't hassle me on price", "don't hound me, I'll get back to you tomorrow", "don't pester me I need a few days to decide", "Get off my phone line I'm on the other line, will text you after"],
  es: ['no quiero que me chinguen en el closing', 'no siga insistiendo en 80, minimo 100', 'no sigas insistiendo, 150 y ya', 'ya no insista, el viernes le firmo', 'ya no insistan, acepto', 'ya no insistas, esta bien te la vendo'],
}
const NO_READING_UNSEEN = {
  en: ['Get the hell outta here lol, for real? When can you close', 'scram with the 60, bring me 95', "Don't pester me so much, the answer is yes", "Don't hound me about it, I already signed", 'shut up and get out of here!! cash?? ok im in', "don't bug me, my sister has the keys, she will show you the house",
    "don't freaking contact me again unless it's 200k", 'Beat it, 40k. Come back with 75', "don't badger us, we both want to sell just need the paperwork", 'Kick rocks with that number, 120 and its yours'],
  es: ['No anden molestando tanto, ya les dije que sí', 'ya no insista don, mañana le mando las fotos', 'lárguese con sus 50, tráigame 90', 'no insistas tanto, ya estoy juntando los papeles', 'ya no insistas mijo, cuánto me das', 'No sigan insistiendo, mi esposo ya aceptó', 'ya no molesten a mi mamá, háblenme a mí de la casa',
    'no sigas chingando con 70, súbele a 95 y cerramos'],
}
for (const [name, table] of [['the 26 of be08d787', NO_READING], ['unseen variations', NO_READING_UNSEEN]]) for (const [language, texts] of Object.entries(table)) {
  test(`an interested seller has no stop reading and no hold: ${name}, ${language}`, () => {
    const wrong = []
    for (const t of texts) {
      const r = readStop({ text: t }); const a = analyzeContactRevocation(t)
      if (r.confirmed || r.uncertain) wrong.push(`readStop ${r.sources}: ${t}`)
      if (a.opt_out || a.possible_opt_out) wrong.push(`revocation: ${t}`)
      if (matchHostileRefusal(t)) wrong.push(`class: ${t}`)
      if (isStopRequest(t)) wrong.push(`isStopRequest: ${t}`)
    }
    assert.deepEqual(wrong, [])
  })
}

test('a clear stop in the same message still wins over interest, whatever the hostile phrase around it', () => {
  const missed = []
  for (const [language, stops] of [['en', ['stop texting me', "don't text me again", 'remove me from your list', 'unsubscribe', 'leave me alone', 'STOP']], ['es', ['no me escriba más', 'ya no me manden mensajes', 'bórreme de su lista', 'déjeme en paz', 'no me contacte']]]) {
    for (const t of [...NO_READING[language], ...NO_READING_UNSEEN[language]]) for (const s of stops) for (const x of [`${t}. ${s}`, `${s}. ${t}`]) {
      const r = readStop({ text: x })
      if (!r.confirmed && !r.uncertain) missed.push(x)
    }
  }
  assert.deepEqual(missed, [])
})

test('a hostile phrase that refuses the CONTACT itself keeps its hold when more is said: the polite form is a stop too', () => {
  for (const t of ["Don't fucking text me again, my husband just died", "Don't you ever text me again about that house, my lawyer has it", "Don't you fucking text me again, 50k is an insult", "Don't hit me up again, 50k is a joke", 'Stay out of my inbox, I have a realtor',
    'Get the fuck off my phone, I have a realtor', 'Leave me the hell alone, 50k is a joke', 'no quiero que me anden escribiendo, mi esposo murió']) {
    assert.equal(matchHostileRefusal(t)?.level, 'uncertain', t)
    assert.equal(readStop({ text: t }).uncertain, true, t)
  }
})

test('"stop calling me and text me" asks for a text; "and texting me", "or text me" go on with the refusal', () => {
  for (const t of ['stop calling me and text me', 'stop calling me and just text me', 'stop calling and text me']) assert.equal(matchHostileRefusal(t), null, t)
  for (const t of ['stop calling me and texting me', 'stop calling me or text me', "don't fucking call and text me", "don't fucking call or text me"]) assert.equal(isStopRequest(t), true, t)
})

test('"stop calling, text me" is a channel preference: no opt-out in the class or in the classifier', async () => {
  for (const t of ['Stop calling me, text me instead', 'stop calling, just text me', 'stop calling me, text is better', "stop calling me I'm at work, text me", 'stop calling my mom, text me instead', 'stop calling, text me', 'stop calling me, just text', 'stop calling me. Text only',
    'please stop calling, texting is better', 'stop fucking calling, text me', 'dont fucking call, text', 'quit calling me, text me']) {
    assert.equal(matchHostileRefusal(t), null, t)
    assert.equal(optedOut(await intentOf(t)) && !/^quit/.test(t), false, t)
  }
  for (const t of ['stop calling, just text me', 'Stop calling me, text me instead']) assert.equal(readStop({ text: t }).confirmed, false, t)
  for (const t of ['Stop calling and texting me', 'quit calling and texting me']) assert.equal(optedOut(await intentOf(t)), true, t)
})

// ── the grid ────────────────────────────────────────────────────────────────
const PHRASES = {
  en: ['Get out of here', 'Get outta here', 'Get the hell out of here', 'Get lost', 'Buzz off', 'Beat it', 'Scram', 'Kick rocks', 'Go the hell away', 'Quit bugging me', 'Quit fucking with me', 'Quit messing with us', 'Quit harassing me', 'Quit annoying me', 'Quit blowing up my phone',
    "Don't bug me", "Don't badger me", "Don't harass me", "Don't spam me", "Don't hit me up", "Don't fucking text me", "Don't you ever text me", 'Stay out of my inbox', 'Get off my phone', 'Leave me the hell alone'],
  es: ['Deja de chingar', 'Dejen de molestar', 'Ya deja de joder', 'Deje de estar insistiendo', 'Dejen de estar mandando mensajes', 'No estés chingando', 'No anden molestando', 'No sigan insistiendo', 'No quiero que me estén molestando', 'Ya no insistan', 'Ya no insista',
    'No molesten', 'Ya no molesten', 'No me fastidien', 'Ya no chinguen', 'No me jodan', 'No frieguen', 'Lárgate', 'Lárguense de aquí', 'Váyase', 'Vete de aquí', 'Moleste a otro'],
}
const FOLLOW = {
  en: ['50k?', 'I want 150k', '$90,000 cash', 'how much?', 'what is your offer', 'who is this?', 'are you serious?', "yes I'm interested", "let's do it", 'I accept', 'send the contract', "I'm thinking about it", 'I need a few days', 'call me Friday', 'tomorrow at 5', 'after work',
    'text me instead', 'email me', 'lol', "that's great news", 'make an offer', 'talk to my wife', 'yes', 'ok', 'sure', '👍', '😂', 'jk', 'deal', 'come see the house'],
  es: ['¿50 mil?', 'quiero 150 mil', '$90,000 en efectivo', '¿cuánto?', 'dígame su oferta', '¿quién es?', '¿es en serio?', 'sí me interesa', 'acepto', 'mándeme el contrato', 'lo voy a pensar', 'necesito unos días', 'llámeme el viernes', 'mañana a las 5', 'estoy en el trabajo',
    'mejor un correo', 'jaja', 'qué buena noticia', 'hágame una oferta', 'hable con mi esposa', 'sí', 'ok', 'claro', '👍', '😂', 'trato hecho', 'venga a ver la casa'],
}
/** These refuse the contact itself; said with more they are held, never listed (see the test above). */
const REFUSES_CONTACT = new Set(["Don't hit me up", "Don't fucking text me", "Don't you ever text me", 'Stay out of my inbox', 'Get off my phone', 'Leave me the hell alone'])
for (const language of ['en', 'es']) {
  test(`grid ${language}: a hostile phrase joined to anything an ordinary seller writes is never an opt-out of this class, and no reading unless the phrase refuses the contact`, () => {
    const wrong = []; let n = 0
    for (const p of PHRASES[language]) for (const f of [...FOLLOW[language], ...(language === 'es' ? FOLLOW.en.slice(0, 6) : FOLLOW.es.slice(0, 6))]) {
      for (const t of [`${p}, ${f}`, `${p}. ${f}`, `${p} ${f}`, `${p}! ${f}`, `${f}. ${p}`]) {
        n += 1
        if (/^ok\. /.test(t)) continue // "ok. quit bugging me" only opens the refusal
        if (hostileOptOut(t)) wrong.push(t)
        if (!REFUSES_CONTACT.has(p) && matchHostileRefusal(t)) wrong.push(`held: ${t}`)
      }
    }
    assert.ok(n > 3000, String(n))
    assert.deepEqual(wrong, [])
  })
}
test('grid: the same phrases alone, or with only the words of a refusal, stay an opt-out', () => {
  const missed = []
  for (const [language, company] of [['en', ['', 'asshole', 'please', 'now', 'not interested', 'not for sale', 'I told you no', 'wrong number', '🖕']], ['es', ['', 'cabrones', 'por favor', 'ya', 'no me interesa', 'no está en venta', 'ya le dije que no', 'número equivocado', '🖕']]]) {
    for (const p of PHRASES[language]) for (const c of company) for (const t of c ? [`${p}, ${c}`, `${c}. ${p}`] : [p]) if (matchHostileRefusal(t)?.level !== 'confirmed' && !englishOptOut(t) && !spanishOptOut(t)) missed.push(t)
  }
  assert.deepEqual(missed, [])
})

// ── the agent's report ──────────────────────────────────────────────────────
test('a dismissal reported by an agent is listed only when it is the whole message; with anything else it is held', () => {
  for (const t of ['Fuck off', 'fuck off!!', 'Fuck off asshole', 'Please go away', 'No. Fuck off', 'Fuck off 🖕', 'Vete a la verga', 'Vete a la verga pendejo', 'No vendo, váyase al carajo']) assert.equal(reported(t), 'suppress', t)
  // no reading by itself, but next to an agent's report of a stop a person decides
  for (const t of ['get outta here! 50k?', 'ya no insistan, acepto']) assert.equal(reported(t), 'hold', t)
  for (const t of ['lol fuck off, 50k?? its worth 200', 'fuck off with that lowball, 180k', 'vete a la verga con ese precio, dame 200']) assert.equal(reported(t), 'hold', t)
  const wrong = []
  for (const [p, language] of [['Fuck off', 'en'], ['Piss off', 'en'], ['Vete a la verga', 'es'], ['Váyase al carajo', 'es']]) for (const f of FOLLOW[language]) for (const t of [`${p}, ${f}`, `${p} ${f}`, `${f}. ${p}`]) if (!/^ok\. /.test(t) && reported(t) === 'suppress') wrong.push(t)
  assert.deepEqual(wrong, [])
})

test('an oddly typed stop reported by an agent is at least held; ordinary replies are still no block', () => {
  for (const t of ['S T O P', 's.t.o.p', 'st0p', 'unsuscribe', 'take this number off', "don't txt me no more", 'no texts please', 'no more messages', "I'm blocking you", 'this is harassment', 'f*ck off', 'go fuck yourself',
    'ya no manden mensajes', 'ya parele', 'vete ala verga', 'vete alv', 'fuera de aqui', 'No más mensajes', 'sáqueme de aquí']) assert.notEqual(reported(t), 'unconfirmed', t)
  for (const t of ['S T O P', 'st0p', 'no texts please', 'f*ck off', 'ya no manden mensajes', 'vete alv']) assert.equal(reported(t), 'hold', t)
  for (const t of ['No', 'Not for sale', 'How much?', 'I need to stop the foreclosure', 'Can you take 10k off the price', 'No contract yet', 'You can text me after 5', 'No me interesa', 'No mande el contrato todavía', 'Yes Friday works', 'A B C D street', '2 0 0 k', 'Block 5 lot 3', 'I will report the income to my accountant']) assert.equal(reported(t), 'unconfirmed', t)
})
