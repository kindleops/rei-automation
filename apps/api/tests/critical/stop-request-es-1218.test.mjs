// 2026-12-18 contact protection: a refusal of further contact is a stop request in any wording, English or Spanish.
// isStopRequest is the only stop reading several gates ask (send policy, action-gateway execution, the row gate, the
// fact ledger, the lead events); before this fix it missed common Spanish opt-outs ("No me vuelva a escribir",
// "Bórreme de su lista", "Déjeme en paz"). Table tests, both ways, each phrase also accent-free, upper-case and in
// mixed case.
import test from 'node:test'
import assert from 'node:assert/strict'
import { isStopRequest } from '../../src/lib/domain/conversation-ai/stop-request.js'
import { readStop } from '../../src/lib/domain/conversation-ai/stop-reading.js'

const STOP_ES = [
  // the production misses
  'No me vuelva a escribir', 'No, y no me vuelva a contactar', 'Bórreme de su lista', 'Déjeme en paz', 'No vuelva a escribirme más adelante',
  // (no | nunca | ya no) + (me | nos) + [vuelva(n) a] + a contact verb, any person / clitic placement
  'No me vuelvan a contactar', 'no me vuelvas a textear', 'nunca me vuelva a llamar', 'Ya no me llamen', 'no nos vuelvan a escribir',
  'No vuelvan a llamarme', 'no vuelva a contactarme', 'no me vuelva a mandar mensajes', 'no me vuelva a buscar', 'no me vuelvan a enviar nada',
  'NUNCA ME VUELVAN A ESCRIBIR', 'nunca más me escriba', 'no me escriban nunca más', 'ya no me escriban más', 'no me envíen más mensajes',
  'no me envíe mensajes', 'no me textee más', 'no me busquen más', 'No me contacten', 'no me hablen más', 'no me manden más textos',
  'no me sigan escribiendo', 'no me estén molestando', 'no me llamen ni me escriban', 'favor de no contactarme',
  // stop + de + a contact verb
  'Deje de escribirme', 'dejen de mandarme mensajes', 'deja de llamarme', 'dejen de molestarme', 'Deje de contactarme por favor',
  // no quiero (más) mensajes / no quiero que me escriban / no me interesa que me escriban
  'no quiero más mensajes', 'no quiero mensajes', 'No quiero que me escriban', 'No quiero que me vuelvan a contactar', 'no me interesa que me escriban',
  // removal from the list / database
  'Elimíneme de su base de datos', 'Quíteme de su lista', 'Sáqueme de su lista', 'Bórrenme de su lista por favor', 'quítenme de la lista',
  'elimínenme de sus contactos', 'sáquenme de su base de datos', 'me pueden quitar de su lista', 'borre mi número',
  // leave me alone / don't bother me
  'Déjenme en paz', 'déjame en paz', 'No me moleste', 'No me molesten más', 'Por favor no me vuelvan a molestar',
  // with surrounding words
  'Gracias pero no me vuelva a escribir', 'No, gracias. Y no me vuelvan a llamar.',
  // forms that were already recognised
  'No me escriba más', 'Ya no me mande mensajes', 'No me contacte más',
  // judged a stop (ambiguous): "don't bother me" is a contact refusal even with a price question attached; the
  // conservative reading wins (and LeadCommand's revocation grammar already confirms it)
  'no me moleste con preguntas tontas pero dígame el precio',
]
const STOP_EN = [
  "don't text me again", 'remove me from your list', 'leave me alone', 'lose my number', "don't contact me", 'do not text me anymore',
  'stop texting me', "please don't call me again", 'take me off your list', 'never contact me again', 'quit texting me', 'delete my number',
  'no more texts', 'unsubscribe me', 'dont text me again', "Don't message me", "don't ever text me", "don't bother me again",
  "Don't text me no more", 'do not contact me ever again', "No thanks, and don't text me again", 'don’t text me',
  'please do not ever contact me again', 'take my number off your list', 'erase my number', "I don't want any more texts", 'STOP',
]
const NOT_STOP_ES = [
  'no me interesa por ahora', 'no estoy vendiendo', '¿me puede escribir mañana?', 'escríbame más tarde', 'no me escribió nadie',
  'no, no me han escrito', 'déjeme pensarlo', 'no me ha llamado nadie', '¿me vuelve a escribir la próxima semana?', 'vuelva a escribirme en enero',
  'No me llamó', 'déjeme consultarlo con mi esposa', 'no me molesta que me escriban', 'no me interesa vender', 'no sé, escríbame mañana',
  'no me mandó la oferta', 'no me mandaron nada', 'no me han llamado', 'no me escribieron', '¿no me va a llamar?', 'no me contestó',
  'No, no me han contactado', 'no me llama nadie', 'no me escribe nunca', 'me dejaron en paz', '¿me quitaron de la lista?',
  '¿por qué no me llaman?',
]
// the preterite is told from the usted imperative by its accent ("dejé de buscar" = I stopped looking; "deje de
// buscar" = stop looking): checked as written and upper-case, never accent-folded
const NOT_STOP_ES_ACCENTED = ['dejé de buscar casa', 'Ya dejé de buscar casa, pero dígame su oferta']
const NOT_STOP_EN = [
  'text me tomorrow', 'can you call me again later', "I didn't get your text", 'nobody contacted me', 'you can text me again in March',
  'no one called me', 'leave the offer with me', 'not interested right now', 'did you remove the listing?', "I'm not selling",
  'can you stop by Thursday at 3',
]

const fold = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '')
const mixed = (s) => [...s].map((c, i) => (i % 2 ? c.toUpperCase() : c.toLowerCase())).join('')
const variants = (p) => [...new Set([p, fold(p), p.toUpperCase(), fold(p).toLowerCase(), mixed(fold(p))])]

test('Spanish refusals of further contact are stop requests in every person, clitic placement, accent and case', () => {
  for (const p of STOP_ES) for (const v of variants(p)) {
    assert.equal(isStopRequest(v), true, `stop request: ${v}`)
    assert.equal(readStop({ text: v }).confirmed || readStop({ text: v }).uncertain, true, `stop reading (never contactable): ${v}`)
  }
})

test('English refusals of further contact are stop requests (curly apostrophes, adverbs, removal of the number)', () => {
  for (const p of STOP_EN) for (const v of variants(p)) assert.equal(isStopRequest(v), true, `stop request: ${v}`)
})

test('Spanish non-stops stay contactable: disinterest, a request to write later, past-tense reports, "déjeme pensarlo"', () => {
  for (const p of NOT_STOP_ES) for (const v of variants(p)) assert.equal(isStopRequest(v), false, `not a stop request: ${v}`)
  for (const p of NOT_STOP_ES_ACCENTED) for (const v of [p, p.toUpperCase()]) assert.equal(isStopRequest(v), false, `not a stop request: ${v}`)
})

test('English non-stops stay contactable', () => {
  for (const p of NOT_STOP_EN) for (const v of variants(p)) assert.equal(isStopRequest(v), false, `not a stop request: ${v}`)
})
