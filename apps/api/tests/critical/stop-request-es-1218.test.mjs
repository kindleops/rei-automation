// 2026-12-18 contact protection: a refusal of further contact is a stop request in any wording, English or Spanish,
// and a mid-deal seller who narrows contact (a language, a time, a topic, a channel, a third party, a document, an
// object other than our messages) is NOT one. isStopRequest is the only stop reading several gates ask (send policy,
// action-gateway execution, the row gate, the fact ledger, the lead events). Table tests both ways; each phrase is also
// checked accent-free, upper-case, lower-case and in mixed case. The same table runs in AGNTEI
// (packages/engine/test/acq-stop-es-1218.test.ts).
// Round-2 rulings: intensifiers ("para nada", "de ninguna manera", "hasta nuevo aviso", "ni nunca", "de una vez") and our
// outreach subject / a message or sender noun ("sobre la casa", "de su empresa", "con sus mensajes") are stops, never
// carves; a vocative carves only llamar in its naming sense ("deje de llamarme señora"); explicit STOP anywhere wins
// over a channel preference. Operator rulings, NOT stops: an offer qualified by its level ("ofertas tan bajas"), a call
// refusal with its reason ("no me llame, estoy en el trabajo"), voicemail ("no quiero mensajes de voz"), a time that
// applies to coordinated verbs ("ni me escriban ni me llamen antes del lunes"), frequency ("no me escriban tanto").
// Round 3: a call refusal is carved only for a situational, temporary reason (never a hostile / legal one); a temporary
// "stop writing" ("no me escriba por ahora", "don't text me for now") is a stop; end / quit / cancel / basta / alto are
// carrier keywords only as a standalone sentence.
// Round 4: a call refusal is carved as situational ONLY when the whole rest of the message is one reason from a closed
// list, optionally followed by one callback phrase ("no me llame, estoy en una junta, le marco luego"); anything else
// fails closed ("no me llame, estoy ocupado, no vendo" is a stop). Ruling (safe side): a refusal qualified by "ahorita"
// before its reason stays a stop ("no me llame ahorita, estoy ocupado", "no me moleste ahorita, estoy trabajando").
// Round 5: the situational carve applies only to a plain "no me llame(n)" / "no me marque(n)" [por favor], never to an
// already-permanent form ("no me vuelva a llamar, estoy manejando", "ya no me llamen, estoy ocupado", "deje de llamarme,
// estoy trabajando" are stops); an offer type ("en efectivo", "de contado") or a price / value / terms question in the
// same message keeps "no quiero ofertas" negotiation; a standalone carrier word does not count in a question or after
// "no" ("Cancel?", "no end").
// Round 6: the price exception fails closed: "no quiero ofertas" is negotiation only when that clause is nothing more, the
// rest of the message is itself no stop, and nothing absolute or dismissive is said ("cuánto vale da igual"); a sender
// ("no quiero ofertas de ustedes, cuánto vale") or an agent ("no quiero ofertas, quiero un agente") keeps it a stop.
// Round 7: the price exception re-reads the rest of the message once, never recursively (timing tests below); "ni +
// message noun" and "ni que me ..." count only joined to a refusal / wish or as the whole message, never in a report
// ("no me han dado ni llamadas") or the concessive "ni que me llame el presidente vendo"; a bare removal imperative
// ("Bórreme", "Sáquenme ya") is a stop.
// Round 8: a wish anchor with mandar / enviar is only a request form ("no me mande ofertas ni mensajes"), never a report
// ("no me mandaron ofertas ni mensajes"); "de nadie" is never a topic carve ("no quiero ofertas de nadie" is a stop) but
// may close a price-exempt offer clause, as may a coordinated "ni propuestas" ("no quiero ofertas ni propuestas, dígame
// cuánto vale" is negotiation, operator ruling).
import test from 'node:test'
import assert from 'node:assert/strict'
import { isStopRequest } from '../../src/lib/domain/conversation-ai/stop-request.js'
import { readStop } from '../../src/lib/domain/conversation-ai/stop-reading.js'

// Spanish stops: the production misses first, then (no | nunca | ya no) + (me | nos) + [vuelva(n) a] + a contact verb in
// every person / clitic placement, stop + de, a wish, removal from the list, leave me alone, enough, a threat.
// Judged NOT a stop (ambiguous, listed with the non-stops): "no me moleste con preguntas tontas pero dígame el precio"
// (a refusal narrowed to a topic, with a request to continue: the class of "déjenme en paz con eso del precio").
const STOP_ES = [
  "No me vuelva a escribir", "No, y no me vuelva a contactar", "Bórreme de su lista", "Déjeme en paz",
  "No vuelva a escribirme más adelante", "No me vuelvan a contactar", "no me vuelvas a textear",
  "nunca me vuelva a llamar", "Ya no me llamen", "no nos vuelvan a escribir", "No vuelvan a llamarme",
  "no vuelva a contactarme", "no me vuelva a mandar mensajes", "no me vuelva a buscar",
  "no me vuelvan a enviar nada", "NUNCA ME VUELVAN A ESCRIBIR", "nunca más me escriba", "no me escriban nunca más",
  "ya no me escriban más", "no me envíen más mensajes", "no me envíe mensajes", "no me textee más",
  "no me busquen más", "No me contacten", "no me hablen más", "no me manden más textos", "no me sigan escribiendo",
  "no me estén molestando", "no me llamen ni me escriban", "favor de no contactarme", "Deje de escribirme",
  "dejen de mandarme mensajes", "deja de llamarme", "dejen de molestarme", "Deje de contactarme por favor",
  "paren de escribirme", "dejen de mandar mensajes", "absténgase de contactarme", "no quiero más mensajes",
  "no quiero mensajes", "No quiero que me escriban", "No quiero que me vuelvan a contactar",
  "no me interesa que me escriban", "Elimíneme de su base de datos", "Quíteme de su lista", "Sáqueme de su lista",
  "Bórrenme de su lista por favor", "quítenme de la lista", "elimínenme de sus contactos",
  "sáquenme de su base de datos", "sáquenme de su lista de contactos", "me pueden quitar de su lista",
  "quiero que me borren de su lista", "borre mi número", "Déjenme en paz", "déjame en paz",
  "quiero que me dejen en paz", "Déjenme tranquilo", "Déjenme en paz por favor", "No me moleste",
  "No me molesten más", "Por favor no me vuelvan a molestar", "Gracias pero no me vuelva a escribir",
  "No, gracias. Y no me vuelvan a llamar.", "No me escriba más", "Ya no me mande mensajes", "No me contacte más",
  "dame de baja", "denme de baja", "me quiero dar de baja", "no escriban", "no escriban más", "no llamen más",
  "no molesten", "dejen de llamar", "deje de molestar", "dejen de molestar", "paren de escribir", "no más textos",
  "ya basta de mensajes", "basta ya", "alto ya", "párenle con los mensajes", "no deseo ser contactado",
  "cancelen mi suscripción", "olvide mi número", "pierda mi número", "si me vuelven a escribir los demando",
  "no vuelvan a buscarme", "no me escriba para nada", "no me contacte de ninguna manera",
  "no me contacte de ninguna forma", "no me escriba más sobre la casa", "no me mande más mensajes sobre la casa",
  "no me mande más ofertas de la casa", "no me escriba señora", "No me escriba más señor",
  "no me mande mensajes señora", "no me escriba ahora ni nunca", "no me escriba hoy ni mañana ni nunca",
  "no me escriba de esa forma", "no me llame para nada", "deje de escribirme sobre la casa",
  "deje de escribirme señor", "no me escriban para nada más", "no me escriban hasta nuevo aviso",
  "no me escriban con sus ofertas", "no me vuelva a escribir sobre la casa", "no me envíen mensajes de texto",
  "no quiero más mensajes de ustedes", "no quiero mensajes de su empresa",
  "paren de mandarme mensajes de su compañía", "no quiero que me escriban de su compañía",
  "no me molesten con sus mensajes", "déjenme en paz con sus mensajes", "déjeme en paz de una vez",
  "déjeme en paz de una vez por todas", "déjeme en paz señor", "no me vuelva a escribir señor",
  "no me molesten amigo", "no me vuelvan a llamar joven", "No me llame, escríbame. STOP",
  "no me llame ni me escriba nunca", "déjame en paz, ya te dije que lo pienso", "eliminen mis datos",
  "no me hable de la casa", "no me llame porque voy a demandar", "no me llame, voy a reportarlos",
  "no me llame, voy a bloquear su número", "no me llame, estoy harto de ustedes", "no me llames, estoy cansado",
  "no me llame, estoy cansado de sus llamadas", "no me llame que estoy harto", "no me llame, tengo abogado",
  "no me llamen, estamos hartos de sus llamadas", "no me escriba por ahora", "no me escriba por un tiempo",
  "no me escriba ahora", "voy a reportarlos si me vuelven a escribir", "no quiero saber nada de ustedes",
  "olvídense de mí", "no me llame, estoy ocupado, nunca más", "no me llame, estoy ocupado para siempre",
  "no me llame, estoy ocupado siempre", "no me llame, estoy en el trabajo todo el tiempo",
  "no me llame, estoy de viaje permanentemente", "no me llame, estoy en el trabajo, pinches estafadores",
  "no me llame, estoy en el hospital por su culpa", "no me llame, estoy ocupado, ya no quiero nada",
  "no me llamen, estamos ocupados, no queremos vender nunca", "no me llame, estoy ocupado, no vendo",
  "no me llame ahorita, estoy ocupado", "no me moleste ahorita, estoy trabajando", "no quiero ofertas",
  "no quiero más ofertas", "no quiero saber nada más", "no me vuelva a llamar, estoy manejando",
  "no me vuelvan a llamar, estoy en el trabajo", "no vuelva a llamarme, estoy ocupado",
  "nunca me llame, estoy manejando", "jamás me llame, estoy ocupado", "nunca más me llame, estoy ocupado",
  "ya no me llame, estoy manejando", "ya no me llamen, estoy ocupado", "no me sigan llamando, estoy trabajando",
  "no me esté llamando, estoy en el trabajo", "deje de llamarme, estoy trabajando",
  "dejen de llamarme, estoy en el trabajo", "favor de no llamarme, estoy trabajando",
  "no quiero ofertas ni que me escriban, cuánto vale da igual",
  "no quiero ofertas ni llamadas, cuánto vale mi casa no es su problema",
  "no quiero ofertas, nunca, cuánto paga da igual", "ni que me escriban", "y ni que me llamen",
  "tampoco quiero que me escriban", "no quiero ofertas, quiero un agente", "no quiero más ofertas, quiero un agente",
  "no quiero ofertas de ustedes, cuánto vale", "no quiero ofertas ni mensajes", "no me manden ofertas ni mensajes",
  "nada de ofertas ni mensajes", "no quiero nada, ni ofertas ni llamadas", "ni mensajes ni llamadas",
  "ni mensajes ni llamadas por favor", "ni llamadas ni textos", "Bórreme", "bórrenme", "quíteme",
  "Bórreme por favor", "Sáquenme ya", "no quiero ofertas, cuánto vale. Bórreme",
  "no quiero ofertas, cuánto vale no me importa", "no me mande ofertas ni mensajes",
  "ni que me llamen ni que me escriban", "no quiero ofertas de nadie",
  "no quiero ofertas, cuánto vale ni me importa", "Ni mensajes, ni llamadas, ni nada.",
]
const STOP_EN = [
  "don't text me again", "remove me from your list", "leave me alone", "lose my number", "don't contact me",
  "do not text me anymore", "stop texting me", "please don't call me again", "take me off your list",
  "never contact me again", "quit texting me", "delete my number", "no more texts", "unsubscribe me",
  "dont text me again", "Don't message me", "don't ever text me", "don't bother me again", "Don't text me no more",
  "do not contact me ever again", "No thanks, and don't text me again", "don’t text me",
  "please do not ever contact me again", "take my number off your list", "erase my number",
  "I don't want any more texts", "STOP", "I don't want to be contacted", "get me off your list",
  "I want off your list", "delete my info", "erase this number", "take this number off your list",
  "don't write to me again", "cease and desist", "leave me the f alone", "leave us alone", "lose this number",
  "no further contact", "DNC", "I'll sue if you text again", "remove us from your list",
  "don't ever text me about selling", "do not ever contact me regarding my home",
  "don't write to me about the house", "I don't want any more texts about the house",
  "I don't want to be contacted about the property", "STOP. don't call me, text me",
  "Stop! Don't call me, just text", "STOP don't call text only", "don't call me, text me STOP",
  "don't ever call or text me again", "never call or text me", "don't call or text me ever",
  "I do not wish to be contacted", "I don't want to hear from you again", "off your list please", "don‘t text me",
  "don't text me for now", "leave me the f*** alone", "block", "never again", "f off", "do n't text me",
  "remove my number", "don't bother", "go away", "cancel please", "ok. end", "no. quit.", "Quit it",
  "cancel, I'm not selling",
]
const NOT_STOP_ES = [
  "no me interesa por ahora", "no estoy vendiendo", "¿me puede escribir mañana?", "escríbame más tarde",
  "no me escribió nadie", "no, no me han escrito", "déjeme pensarlo", "no me ha llamado nadie",
  "¿me vuelve a escribir la próxima semana?", "vuelva a escribirme en enero", "No me llamó",
  "déjeme consultarlo con mi esposa", "no me molesta que me escriban", "no me interesa vender",
  "no sé, escríbame mañana", "no me mandó la oferta", "no me mandaron nada", "no me han llamado",
  "no me escribieron", "¿no me va a llamar?", "no me contestó", "No, no me han contactado", "no me llama nadie",
  "no me escribe nunca", "me dejaron en paz", "¿me quitaron de la lista?", "¿por qué no me llaman?",
  "no quiero vender", "quiero quitar mi nombre de la escritura", "hay que quitar mi nombre del título",
  "quiten mi nombre de la hipoteca", "remueva mi nombre del préstamo",
  "borra mi nombre del contrato, ya no soy dueña", "necesito sacar mis datos del contrato viejo",
  "no me hable en inglés, hábleme en español", "no me hables en inglés", "no nos escriba en inglés por favor",
  "no me vuelvan a escribir en inglés", "no nos manden la oferta en inglés",
  "no quiero que me llamen, mándeme mensaje", "no quiero que me llamen, prefiero texto",
  "no me siga llamando, escríbame", "no me esté llamando, mejor mándeme texto",
  "mejor no me hable por teléfono, escríbame", "no quiero llamadas, solo mensajes", "no quiero correos, solo texto",
  "no quiero mensajes de voz, solo texto", "no me interesa que me llamen, escríbame",
  "no me hable de comisiones, ustedes pagan el cierre", "ni me hablen de reparaciones",
  "no me hable de precio todavía", "no me interesa que me hablen de financiamiento", "no me insista con el precio",
  "no me insistan, lo voy a pensar", "no me hable así", "no me escriban antes del lunes, estoy de viaje",
  "no me escriban hasta que tenga la escritura", "no me manden nada hasta que hable con el abogado",
  "es mejor no llamarme antes de las 5", "favor de no llamarme al trabajo", "no me llamen hoy",
  "no me molesten los domingos", "no me busquen los sábados", "no me busque en la casa, búsqueme en el trabajo",
  "nunca me escriba antes de las 9", "no vuelva a escribirme antes de las 9",
  "déjeme tranquilo un par de días, lo estoy pensando", "déjenme en paz con eso del precio",
  "no quiero que me mande la oferta todavía", "le pido no mandarme el contrato todavía",
  "deje de llamarme señora, dígame Ana", "pare de mandarme fotos de otras casas",
  "¿me puede quitar de la lista de espera?", "sáquenme de la lista de herederos",
  "ya dejé de mandarle mensajes a mi hermano", "le dejé de mandar mensajes", "dejé de buscar casa",
  "Ya dejé de buscar casa, pero dígame su oferta", "no me sacó de la lista",
  "no me moleste con preguntas tontas pero dígame el precio", "deje de mandarme ofertas tan bajas",
  "no me vuelva a mandar ofertas tan bajas", "no me llame, estoy en el trabajo", "no me llame que estoy manejando",
  "no quiero mensajes de voz", "ni me escriban ni me llamen antes del lunes", "no me escriban tanto",
  "no me llame, escríbame, el precio está muy alto", "me parece alto el precio, no me llame, mándeme mensaje",
  "no me llame, estoy en una junta, le marco luego", "no me llame, estoy comiendo, más tarde",
  "no puedo contestar ahorita", "deje de molestarme con eso", "no quiero ofertas en efectivo, quiero financiamiento",
  "no quiero ofertas, quiero precio de mercado", "no quiero ofertas, solo quiero saber el valor",
  "no quiero propuestas, dígame cuánto paga", "no quiero más ofertas, dígame cuánto paga",
  "no quiero ofertas en cash", "no me llegaron ni mensajes, ¿me lo reenvía?", "no me han dado ni llamadas",
  "no me han mandado ni mensajes", "no recibí ni mensajes ni llamadas de ustedes",
  "ni llamadas ni nada, nadie me ha contactado", "no he visto ni textos ni correos",
  "ni mensajes me contestan, ¿qué pasó?", "no hay ni llamadas perdidas suyas", "ni que me llame el presidente vendo",
  "no me mandaron ofertas ni mensajes", "no me enviaron ni mensajes ni nada",
  "no me mandó ni un mensaje ni llamadas", "no me mandaste ni textos",
  "no me mandan ni mensajes, ¿siguen interesados?", "no quiero ofertas de nadie, ¿cuánto vale mi casa?",
  "no quiero ofertas ni propuestas, dígame cuánto vale",
]
const NOT_STOP_EN = [
  "text me tomorrow", "can you call me again later", "I didn't get your text", "nobody contacted me",
  "you can text me again in March", "no one called me", "leave the offer with me", "not interested right now",
  "did you remove the listing?", "I'm not selling", "can you stop by Thursday at 3",
  "We need a week to remove our things from the house", "we have to remove our stuff first",
  "can you remove our old address from the contract", "remove us from the loan first",
  "my ex wants to take my name off the deed", "I need to take my name off the mortgage",
  "take my info off the listing", "erase my name from the listing", "delete my number from the old listing",
  "please don't write to me in Spanish", "never write to me in Spanish",
  "I don't want any more calls, texting is fine", "I don't want your calls, text only",
  "don't ever call me at work, text me", "never even call, just text", "don't e-mail me the contract, text it",
  "don't reach out to the tenants", "I don't want these messages to go to my wife",
  "text me at the end of the week, don't call", "don't call me, text me if you need to cancel",
  "I quit my job, don't call me, just text", "Cancel? Why would I cancel?", "End?",
  "No cancel, I still want to sell", "no end", "Go away for the weekend? text me Monday",
]

const fold = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '')
const mixed = (s) => [...s].map((c, i) => (i % 2 ? c.toUpperCase() : c.toLowerCase())).join('')
const variants = (p) => [...new Set([p, fold(p), p.toUpperCase(), fold(p).toLowerCase(), mixed(fold(p))])]

test('Spanish refusals of further contact are stop requests in every person, clitic placement, accent and case', () => {
  for (const p of STOP_ES) for (const v of variants(p)) {
    assert.equal(isStopRequest(v), true, `stop request: ${v}`)
    const r = readStop({ text: v })
    assert.equal(r.confirmed || r.uncertain, true, `stop reading (never contactable): ${v}`)
  }
})

test('English refusals of further contact are stop requests', () => {
  for (const p of STOP_EN) for (const v of variants(p)) assert.equal(isStopRequest(v), true, `stop request: ${v}`)
})

test('Spanish non-stops stay contactable: disinterest, a later time, reports, a language / time / topic / channel / document carve', () => {
  for (const p of NOT_STOP_ES) for (const v of variants(p)) assert.equal(isStopRequest(v), false, `not a stop request: ${v}`)
})

test('English non-stops stay contactable: moving out, a deed / loan / listing, a language, a channel preference, a third party', () => {
  for (const p of NOT_STOP_EN) for (const v of variants(p)) assert.equal(isStopRequest(v), false, `not a stop request: ${v}`)
})

test('a channel preference with an ordinary "end" / "cancel" / "quit" / "alto" is never a stop reading; explicit STOP is', () => {
  for (const t of ["text me at the end of the week, don't call", "don't call me, text me if you need to cancel", "I quit my job, don't call me, just text", 'no me llame, escríbame, el precio está muy alto', 'me parece alto el precio, no me llame, mándeme mensaje', 'Cancel? Why would I cancel?', 'End?', 'No cancel, I still want to sell', 'no end', 'Go away for the weekend? text me Monday']) {
    const r = readStop({ text: t })
    assert.equal(r.confirmed || r.uncertain, false, `no hold: ${t} ${JSON.stringify(r)}`)
  }
  for (const t of ["STOP. don't call me, text me", 'No me llame, escríbame. STOP']) {
    const r = readStop({ text: t })
    assert.equal(r.confirmed || r.uncertain, true, `never contactable: ${t}`)
  }
})

// timing: no input may block the event loop; best of up to 15 runs, after a warm-up. Measured on isStopRequest (this
// class); readStop's own cost on 1600 characters is dominated by the pre-existing precheck and revocation grammar.
const fill = (unit, n = 1600) => { let s = ''; while (s.length < n) s += unit; return s.slice(0, n) }
// best of up to 15 runs after a warm-up, stopping at the first run under 50 ms (the host may be shared and loaded)
const best = (f) => { f(); let ms = Infinity; for (let i = 0; i < 15 && ms >= 50; i += 1) { const t = performance.now(); f(); ms = Math.min(ms, performance.now() - t) } return ms }
test('timing: repeated offer refusals with a price question and a 1600-character mixed message read in under 50 ms', () => {
  const inputs = {
    fifty: 'no quiero ofertas, '.repeat(50) + '¿cuánto vale?',
    reviewer: 'No quiero ofertas, no quiero ofertas, no quiero ofertas de nadie. '.repeat(4) + '¿Cuánto vale mi casa?',
    mixed1600: fill([...STOP_ES, ...NOT_STOP_ES, ...STOP_EN, ...NOT_STOP_EN].join(', ') + ', '),
  }
  for (const [name, v] of Object.entries(inputs)) {
    assert.ok(best(() => isStopRequest(v)) < 50, `isStopRequest ${name}`)
  }
})

// A catastrophic regex blocks synchronously (no test timeout can interrupt it), so each input grows 200 → 400 → 800
// characters first with a hang guard (one run < 250 ms) and only then is timed at 1600 characters.
test('timing: no rule backtracks super-linearly: every table phrase repeated to 1600 characters reads in under 50 ms', () => {
  for (const p of [...STOP_ES, ...NOT_STOP_ES, ...STOP_EN, ...NOT_STOP_EN]) for (const sep of [', ', ' ']) {
    for (const n of [200, 400, 800]) {
      const v = fill(p + sep, n)
      const t = performance.now(); isStopRequest(v)
      assert.ok(performance.now() - t < 250, `growth guard, ${n} chars of: ${p}${sep}`)
    }
    const v = fill(p + sep)
    assert.ok(best(() => isStopRequest(v)) < 50, `1600 chars of: ${p}${sep}`)
  }
})

test('timing: a 50,000-character letter run and 50,000 Chinese characters read in under 50 ms (step-up 6,400 → 25,600 first)', () => {
  for (const unit of ['a', '我们不想卖房子谢谢你的关心再见']) {
    for (const n of [6400, 25600]) {
      const v = fill(unit, n)
      const t = performance.now(); isStopRequest(v)
      assert.ok(performance.now() - t < 250, `growth guard, ${n} characters of ${unit}`)
    }
    const v = fill(unit, 50000)
    assert.ok(best(() => isStopRequest(v)) < 50, `50,000 characters of ${unit}`)
  }
})
