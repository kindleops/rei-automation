// A hostile refusal is a stop in Spanish as in English (2026-12-24): "Que chingas le importa deja de estar chingando".
// A broad table, read by every layer that decides a stop: the shared isStopRequest (gateway and website gates), the
// inbound classifier (it writes the stop list), and readStop. The owner's rules it must keep: a plain no is nurture, an
// insult alone never suppresses, haggling is a negotiation, somebody else's nuisance is a story.
import test from 'node:test'
import assert from 'node:assert/strict'
import { classify } from '@/lib/domain/classification/classify.js'
import { isStopRequest } from '@/lib/domain/conversation-ai/stop-request.js'
import { readStop } from '@/lib/domain/conversation-ai/stop-reading.js'
import { hasHostilePhrase, matchHostileRefusal } from '@/lib/domain/conversation-ai/stop-request-class.js'

const intentOf = async (text) => classify(text, null, { heuristicOnly: true })
const SUPPRESSES = new Set(['opt_out'])

const STOPS = {
  'es: stop + annoyance verb': [
    'Que chingas le importa deja de estar chingando',
    'Qué chingados le importa, dejen de estar chingando',
    'Deja de chingar', 'Dejen de chingar', 'Ya deja de joder', 'Ya dejen de joder', 'Dejen de fregar', 'Deja de fregar',
    'Deje de estar molestando', 'Dejen de estar molestando por favor', 'Deja de andar jodiendo', 'Ya deja de hostigar',
    'Dejen de hostigarme', 'Deja de insistir', 'Ya deje de insistir', 'Deje de fastidiar', 'Paren de chingar',
    'Déjate de chingar', 'Dejen ya de molestar', 'Deja de chingarme', 'Pinche estafador deja de joder',
    'Cabrones dejen de estar mandando mensajes', 'Deja de estar escribiendo', 'Dejen de estar llamando y mandando mensajes',
    'Deja de chingar a la gente', 'Deja de estar chingando la madre', 'Deja de dar lata', 'Dejen de estar dando lata',
  ],
  'es: do not keep annoying': [
    'No estés chingando', 'No estén chingando', 'No esté chingando', 'Ya no estés chingando', 'No andes chingando',
    'No anden molestando', 'No ande molestando', 'Ya no me anden molestando', 'No me estés jodiendo', 'No sigas chingando',
    'No sigan jodiendo', 'No siga insistiendo', 'No me anden escribiendo', 'Ya no me esté mandando mensajes',
    'No quiero que me estén chingando', 'No quiero que me chinguen', 'No quiero que me anden molestando', 'No quiero que me estén escribiendo',
  ],
  'es: a prohibition alone in its clause': [
    'No molestes', 'No moleste', 'No molesten', 'Ya no molestes', 'No molestes más', 'No moleste mas', 'No me molestes', 'Ya no chinguen',
    'Ya no chingues', 'No chinguen', 'No me chinguen', 'No jodan', 'Ya no jodan', 'No me jodan más', 'Ya no insista', 'Ya no insistan', 'No me fastidien',
    'No, no molesten cabrones', 'No jodas mas', 'No me chinguen pinches rateros', 'Ya no frieguen', 'No esta en venta, ya no molesten',
  ],
  'es: go away': [
    'Lárgate', 'Largate de aqui', 'Lárguese', 'Lárguense', 'Ya lárguense', 'Lárguense de aquí', 'Váyase', 'Vete de aquí', 'Piérdanse', 'Piérdete',
    'Vayan a chingar a otro lado', 'Vete a molestar a otra persona', 'Vaya a molestar a otro', 'Molesten a otro',
  ],
  'es: an insult WITH a request': [
    'Chinga tu madre no me vuelvas a escribir', 'Vete a la verga y no me escribas mas', 'Hijo de puta no me escribas', 'Chinga tu madre, deja de chingar',
  ],
  'en: stop + annoyance verb': [
    'Quit bugging me', 'Quit harassing me', 'Quit messing with me', 'Quit fucking with me', 'Quit blowing up my phone', 'Quit hitting me up',
    'Please quit bothering me', 'Quit fucking texting me', 'You guys quit bothering people', 'Stop fucking with me', 'Quit texting my wife',
    'Quit pestering us', 'Can you quit texting me', 'Quit sending me shit', 'Seriously quit annoying me',
  ],
  'en: do not + annoyance verb or intensifier': [
    'Dont fucking text me', "Don't fucking text me", 'Do not fucking contact me', "Don't you ever text me again", "Don't bug me", "Don't ever fucking call or text me again",
    "Don't harass me", "Don't fuckin message me", "Never fucking text this number", "Don't you fucking text me again", "Don't hit me up again",
  ],
  'en: go away': [
    'Get lost', 'Get the fuck lost', 'Buzz off', 'Go away', 'Go the hell away', 'Beat it', 'Kick rocks', 'Bug off', 'Get the fuck off my phone', 'Stay off my phone',
    'Stay out of my inbox', 'Leave me the hell alone', 'Leave me tf alone', 'Leave us the fuck alone', 'Go bother someone else', 'Get lost scammer', 'Not interested, get lost',
  ],
}

for (const [name, texts] of Object.entries(STOPS)) {
  test(`STOP ${name}`, async () => {
    const missed = []
    for (const t of texts) {
      const c = await intentOf(t)
      if (!isStopRequest(t)) missed.push(`isStopRequest: ${t}`)
      if (!readStop({ text: t }).confirmed) missed.push(`readStop: ${t}`)
      if (!SUPPRESSES.has(c.primary_intent) || c.compliance_flag !== 'stop_texting') missed.push(`classify=${c.primary_intent}/${c.compliance_flag}: ${t}`)
    }
    assert.deepEqual(missed, [])
  })
}

/** Never a stop in ANY layer (each of these was contactable before this change and must stay so). */
const NOT_STOPS = {
  'a plain no is nurture': [
    'No', 'no', 'No.', 'Nope', 'No gracias', 'No, gracias', 'No thank you', 'No thanks', 'Not interested', 'Not for sale', 'Not selling', 'No me interesa', 'No estoy interesado',
    'No está en venta', 'No vendo', 'No por ahora', 'No quiero vender', 'Ya la vendí', 'Ahorita no', 'No la vendo', "It's not for sale", 'We are not selling', 'No quiero vender mi casa', 'No nos interesa vender',
  ],
  'an insult alone never suppresses': [
    'Fuck you', 'Fuck off', 'Piss off', 'Go to hell', 'Screw you', 'Kiss my ass', 'Chinga tu madre', 'Vete a la verga', 'Vete a la chingada', 'Váyase a la verga', 'Pendejo', 'Que te importa', 'Qué chingados quieres', 'Hijo de puta',
  ],
  'haggling and surprise': [
    'No chingues, tan poquito?', 'No mames, eso es muy poco', 'No estés jodiendo, dame 80 mil', 'No jodas eso vale 200 mil', 'No chingues 30 mil', 'I quit my job, need to sell',
  ],
  "somebody else's nuisance": [
    'El inquilino no deja de chingar', 'Mi hermano me está jodiendo con la herencia', 'Me están chingando los impuestos', 'La ciudad no deja de molestar con las multas',
    'I got lost on the way',
  ],
  'friendly': [
    'Hi Ryan, yes Friday works. Thursday would be better but Friday also works.', 'No molesta para nada', 'No es molestia', 'No, no me molesta', 'Vaya, que buena oferta', 'Váyase preparando porque sí le vendo', 'Mi papá ya se fue, vete mañana a verla',
    'No worries', "Don't worry about it", 'No problem', 'No hay problema', 'Sí, mándeme la oferta', 'Perdón por la molestia', 'Sorry to bother you, what is your offer?', 'It does not bother me', "I don't mind", 'I can beat it to the house by 5',
  ],
}
for (const [name, texts] of Object.entries(NOT_STOPS)) {
  test(`NOT a stop: ${name}`, async () => {
    const wrong = []
    for (const t of texts) {
      const c = await intentOf(t)
      if (matchHostileRefusal(t)) wrong.push(`hostile ${matchHostileRefusal(t).rule_id}: ${t}`)
      if (isStopRequest(t)) wrong.push(`isStopRequest: ${t}`)
      if (SUPPRESSES.has(c.primary_intent) || c.compliance_flag === 'stop_texting') wrong.push(`classify=${c.primary_intent}: ${t}`)
    }
    assert.deepEqual(wrong, [])
  })
}

test('the hostile class adds nothing to a story or a deal (some of these the older word lists already read as a stop)', () => {
  for (const t of [
    'Quit playing, 200k', 'Get lost with that price? I want 90k', 'Quit claim deed is ready', 'Cuando el inquilino deje de molestar la vendo', 'My tenant will not quit calling me',
    'The city wont quit bugging me about the grass', 'He quit bothering me about the rent', 'I told my tenant to quit bothering me', 'They quit texting me back',
  ]) assert.equal(matchHostileRefusal(t), null, t)
})

test('the carves of the polite forms hold for the hostile ones: time, topic, third party, another object', () => {
  for (const t of [
    'No estén molestando tan temprano', 'No me esté molestando los domingos', 'Deja de molestar a mi mamá', 'No me estén mandando fotos', 'Deje de estar mandando la oferta por correo',
    "Don't fucking call me at work", 'Quit bothering me at work',
  ]) assert.equal(matchHostileRefusal(t), null, t)
})

test('linear on a long hostile message', () => {
  const long = `${'no quiero que quit '.repeat(400)}deja de estar chingando`
  const at = Date.now()
  assert.ok(hasHostilePhrase(long))
  matchHostileRefusal(long)
  assert.ok(Date.now() - at < 1000, `took ${Date.now() - at} ms`)
})

test('a call refusal that asks for a text instead stays a channel preference in the hostile class too', () => {
  for (const t of ['no me siga llamando, escríbame', 'no me ande llamando, mejor un mensaje', 'deje de estar llamándome, mándeme texto', 'no me ande llamando señora']) {
    assert.equal(matchHostileRefusal(t), null, t)
    assert.equal(isStopRequest(t), false, t)
  }
  for (const t of ['no me ande llamando', 'no me anden llamando ni escribiendo']) assert.equal(isStopRequest(t), true, t)
})

test('"do not press me" followed by a reason to wait is not a refusal of contact', () => {
  for (const t of ['no me insistan, lo voy a pensar', 'No insista, déjeme pensarlo']) assert.equal(isStopRequest(t), false, t)
  for (const t of ['Ya no insista, no vendo', 'no insistan más', 'No me insista']) assert.equal(isStopRequest(t), true, t)
})

test('phone spelling of the same refusal is the same refusal (the production message of 2026-12-24)', () => {
  for (const s of ['Que chingas le importa dega de estar chingado la la madre', 'deja de estar chingado', 'dega de molestar', 'degen de moleztar', 'dege de estar jodiedo', 'Degen de estar mandado mensajes']) assert.equal(isStopRequest(s), true, s)
  for (const s of ['Mi vecino está bien chingado', 'La casa está fregada', 'Ya no está molestado con ustedes', 'Que tr inporta es muy temprano pa esta mierda', 'Degamos el trato en 90 mil']) assert.equal(isStopRequest(s), false, s)
})
