/**
 * Refusals of further contact, read BY CLASS in Spanish and English (2026-12-18). Pure, no I/O. The same rules live in
 * AGNTEI (packages/engine/src/comms/optout-class.ts) so both systems read a stop the same way.
 *
 * A REQUEST is a refusal of further contact: a negated request form of a contact verb ("no me escriba(n)", "nunca me
 * vuelva a llamar", "no me sigan escribiendo", "no vuelvan a buscarme", "favor de no contactarme", "deje(n) de
 * escribirme", "paren de escribir"), a wish ("no quiero (más) mensajes", "no quiero que me escriban", "no deseo ser
 * contactado"), a removal ("bórreme de su lista", "me pueden quitar de su base de datos", "borre / olvide mi número",
 * "dame de baja", "cancelen mi suscripción"), "déjeme en paz", "basta de mensajes", a threat if contacted again; and in
 * English "don't ever text me", "don't write to me again", "I don't want to be contacted", "get me off your list",
 * "delete my info", "cease and desist", "leave us alone", "DNC", "I'll sue if you text again".
 *
 * A request is NOT a stop when the rest of its clause narrows it to something other than contact itself (the CARVES):
 *   language   "no me escriba en inglés", "never write to me in Spanish"
 *   time       "no me escriban antes del lunes", "no me llamen hoy", "no me molesten los domingos", "todavía",
 *              "déjeme tranquilo un par de días", "don't call me at work"
 *   topic/tone "no me hable de comisiones", "déjenme en paz con eso del precio", "deje de llamarme señora"
 *   a third party   "dejen de mandar mensajes a mi hermano", "I don't want these messages to go to my wife"
 *   an object  mandar / enviar / e-mail name contact only with no object or a message object: "no me mande la oferta
 *              todavía", "pare de mandarme fotos", "don't e-mail me the contract" are not stops; "no me mande nada",
 *              "no me mande más mensajes" are
 *   channel    a call / e-mail / voicemail-only refusal next to a text affirmative ("no me siga llamando, escríbame",
 *              "no quiero llamadas, solo mensajes", "never even call, just text") is a channel preference
 *   a non-contact list or document ("la lista de espera", "la lista de herederos", "mi nombre de la escritura",
 *              "my number from the old listing")
 * hablar / buscar are contact verbs only with más / nunca / otra vez or "vuelva a" and nothing else in the clause ("no me
 * hablen más", "no vuelvan a buscarme"; never "no me hable así", "no me busque en la casa"). Preterites are marked
 * before accents are folded, so "ya dejé de mandarle mensajes" or "no me llamó" (reports) never read as a request.
 */

// ---- Spanish ------------------------------------------------------------------------------------------------------
/** lower-case; a word-final é / ó (a preterite: "dejé", "llamó") is marked before accents are folded; ñ → n */
export function spanishView(text) {
  return String(text ?? '').toLowerCase().replace(/[‘’ʼ`´]/g, "'")
    .replace(/(?<=\p{L}{2})[éó](?![\p{L}\p{N}])/gu, '$&xpret') // linear on long letter runs (CJK / Thai have no spaces)
    .normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim();
}

const STRONG = [
  { subj: 'escrib(?:a|as|an|amos)', inf: 'escribir', ger: 'escribiendo' },
  { subj: 'mand(?:e|es|en)', inf: 'mandar', ger: 'mandando' },
  { subj: 'envi(?:e|es|en)', inf: 'enviar', ger: 'enviando' },
  { subj: 'texte(?:e|es|en)', inf: 'textear', ger: 'texteando' },
  { subj: 'texe(?:e|es|en)', inf: 'texear', ger: 'texeando' },
  { subj: 'mensaje(?:e|es|en)', inf: 'mensajear', ger: 'mensajeando' },
  { subj: 'contact(?:e|es|en)', inf: 'contactar', ger: 'contactando' },
  { subj: 'llam(?:e|es|en)', inf: 'llamar', ger: 'llamando' },
  { subj: 'marqu(?:e|es|en)', inf: 'marcar', ger: 'marcando' },
  { subj: 'molest(?:e|es|en)', inf: 'molestar', ger: 'molestando' },
  { subj: 'acos(?:e|es|en)', inf: 'acosar', ger: 'acosando' },
  { subj: 'fastidi(?:e|es|en)', inf: 'fastidiar', ger: 'fastidiando' },
];
const WEAK = [
  { subj: 'habl(?:e|es|en)', inf: 'hablar', ger: 'hablando' },
  { subj: 'busqu(?:e|es|en)', inf: 'buscar', ger: 'buscando' },
];
const alt = (vs, k) => `(?:${vs.map((v) => v[k]).join('|')})`;
const S_SUBJ = alt(STRONG, 'subj'); const S_INF = alt(STRONG, 'inf'); const S_GER = alt(STRONG, 'ger');
const W_SUBJ = alt(WEAK, 'subj'); const W_INF = alt(WEAK, 'inf'); const W_GER = alt(WEAK, 'ger');
const CL = '(?:me|nos)';
const NEG = String.raw`\b(?:no|nunca|jamas|ni)(?:\s+(?:mas|nunca|jamas))?(?:\s+(?:por favor|porfa))?`;
const AGAIN = String.raw`vuelv(?:a|an|as|amos)\s+a`;
const CONT = String.raw`(?:sig(?:a|an|as)|est(?:e|en|es|expret))`;
const NOUN = String.raw`(?:mensajes\s+de\s+voz|llamadas?|correos?|e-?mails?|mensajes?|mensajitos|textos?|msjs?|sms|whats\w*|contacto|publicidad|spam|ofertas?|propuestas?)`;
const ES_WISH = String.raw`\b(?:no\s+(?:quiero|queremos|deseo|deseamos|necesito|necesitamos)|no\s+(?:me|nos)\s+(?:mand|envi)(?:e|en|es)|nada\s+de|no\s+mas)\b`;
const NI_NOUN = String.raw`(?:mensajes\s+de\s+voz|llamadas|mensajes|mensajitos|textos|msjs|sms|correos|whats\w*)`;
const LIST = String.raw`(?:(?:su|sus|la|las|el|los|tu|tus|esta|este|esa|ese|vuestra)\s+)?(?:listas?|listado|bases?\s+de\s+datos|contactos|registros?|sistema|directorio|agenda|campana|envios)\b(?!\s+de\s+(?!(?:contactos|envios|mensajes|correos?|clientes|llamadas|marketing|difusion|distribucion|prospectos|vendedores|propietarios|duenos|ustedes|la\s+empresa|su\s+empresa)\b))`;
const REMOVE = '(?:borr|elimin|quit|saqu|sac|retir|remuev|remov|tach|baj|excluy|suprim|desapunt)';

const es = (re, kind) => ({ re: new RegExp(re, 'g'), kind });
const ES_RULES = [
  // (no | nunca | ni) [más] (me | nos) + subjunctive / vuelva a + infinitive / siga + gerund
  es(String.raw`${NEG}\s+${CL}\s+(?:${S_SUBJ}|${AGAIN}\s+${S_INF}(?:le|les)?|${CONT}\s+${S_GER})\b`, 'request'),
  es(String.raw`${NEG}\s+${CL}\s+(?:${W_SUBJ}|${AGAIN}\s+${W_INF}|${CONT}\s+${W_GER})\b`, 'weak'),
  // no vuelva(n) a escribirme; favor de no contactarme
  es(String.raw`${NEG}\s+${AGAIN}\s+${S_INF}(?:me|nos|le|les)?\b`, 'request'),
  es(String.raw`${NEG}\s+${AGAIN}\s+${W_INF}(?:me|nos)\b`, 'weak'),
  es(String.raw`\b(?:no|nunca)\s+(?:volver\s+a\s+)?${S_INF}(?:me|nos)\b`, 'request'),
  // stop + de: deje(n) de escribirme / dejen de llamar / paren de escribir / absténgase de contactarme
  es(String.raw`(?<!\b(?:le|les|se|yo|lo|la)\s)\b(?:dej|par)(?:e|en|a|es|ad|ar)\s+(?:ya\s+)?de\s+${S_INF}(?:me|nos)\b`, 'request'),
  es(String.raw`(?<!\b(?:le|les|se|yo|lo|la)\s)\b(?:dej|par)(?:e|en|a|es|ad)\s+(?:ya\s+)?de\s+${S_INF}\b`, 'request'),
  es(String.raw`\b(?:absteng(?:a|an)se|abstente|abstenerse)\s+de\s+${S_INF}(?:me|nos)?\b`, 'request'),
  // no escriban (más), no llamen más, no molesten: a bare plural request, alone in its clause
  es(String.raw`\b(?:no|nunca|ya\s+no)\s+(?:mas\s+)?(?:escrib(?:a|an)|llam(?:e|en)|molest(?:e|en)|texte(?:e|en)|contact(?:e|en)|mensaje(?:e|en)|marqu(?:e|en)|mand(?:e|en)|envi(?:e|en))\b`, 'bare'),
  // a wish: no quiero (más) mensajes / no más textos / no deseo ser contactado / no quiero que me escriban
  es(String.raw`\bno\s+(?:quiero|queremos|deseo|deseamos|necesito|necesitamos)\s+(?:recibir\s+)?(?:(?:mas|ningun\w*|sus|tus|esos|estos|otros)\s+)*${NOUN}\b`, 'noun'),
  es(String.raw`\bno\s+mas\s+${NOUN}\b`, 'noun'),
  es(String.raw`\bno\s+(?:quiero|queremos|deseo|deseamos)\s+(?:ser|seguir\s+siendo)\s+(?:contactad|molestad|llamad)[oa]s?\b`, 'request'),
  es(String.raw`\bno\s+(?:me\s+interesa|nos\s+interesa|quiero|queremos|deseo|deseamos)\s+que\s+${CL}\s+(?:${S_SUBJ}|${AGAIN}\s+${S_INF}|sig(?:a|an)\s+${S_GER})\b`, 'request'),
  es(String.raw`\bno\s+(?:me\s+interesa|nos\s+interesa|quiero|queremos|deseo|deseamos)\s+que\s+${CL}\s+(?:${W_SUBJ}|${AGAIN}\s+${W_INF})\b`, 'weak'),
  // removal from OUR list / database
  es(String.raw`\b${REMOVE}[a-z]*${CL}\s+de\s+${LIST}`, 'none'),
  es(String.raw`\b${CL}\s+(?:puede|pueden|podria|podrian|podra|podran|puedes|podrias)\s+(?:borrar|eliminar|quitar|sacar|retirar|remover|bajar|excluir)\s+de\s+${LIST}`, 'none'),
  es(String.raw`\b${CL}\s+${REMOVE}(?:e|en|es|a|an|as)\s+de\s+${LIST}`, 'none'),
  es(String.raw`\b${REMOVE}\w*\s+(?:mi|mis|nuestro|nuestros)\s+(?:nombre|datos|informacion|numero|telefono|celular|contacto)\s+de\s+${LIST}`, 'none'),
  es(String.raw`\b(?:${REMOVE}|olvid|pierd)(?:e|en|a|ar|ad)\s+(?:mi|este|nuestro)\s+(?:numero|telefono|celular|cel)\b`, 'number'),
  es(String.raw`\b${REMOVE}(?:e|en|a|ad)\s+(?:(?:mis|nuestros)\s+datos|(?:mi|nuestra)\s+informacion)\b`, 'number'),
  es(String.raw`\bd(?:a|e|en|ar)${CL}\s+de\s+baja\b|\b${CL}\s+(?:quiero|queremos|quisiera|deseo)\s+dar\s+de\s+baja\b|\b(?:quiero|queremos|deseo)\s+dar(?:me|nos)\s+de\s+baja\b`, 'none'),
  es(String.raw`\bcancel(?:e|en|a|ar)\s+(?:mi|la|nuestra)\s+suscripcion\b`, 'none'),
  // leave me alone
  es(String.raw`\bdej(?:a|e|en|ad)${CL}\s+(?:en\s+paz|tranquil[oa]s?)\b|\b${CL}\s+dej(?:e|en|es|a|an)\s+(?:en\s+paz|tranquil[oa]s?)\b`, 'request'),
  // enough
  es(String.raw`\bbasta\s+(?:ya\s+)?(?:de|con)\s+(?:(?:los|sus|tus|tanto|tantos|estos|esos)\s+)?(?:mensajes|mensajitos|textos|llamadas|sms|msjs|molestar|escribir\w*|mandar\w*)\b|\bparen(?:le)?\s+(?:ya\s+)?(?:con|de)\s+(?:(?:los|sus|tus|tanto|tantos)\s+)?(?:mensajes|mensajitos|textos|llamadas|msjs)\b|^(?:ya\s+)?(?:basta|alto|parenle)(?:\s+ya)?(?:\s+por\s+favor)?[.!¡ ]*$`, 'none'),
  // nothing more to do with us
  es(String.raw`\bno\s+(?:quiero|queremos)\s+saber\s+(?:nada|mas)\s+de\s+(?:ustedes|usted|ti|su\s+(?:empresa|compania))\b|\bno\s+(?:quiero|queremos)\s+saber\s+(?:nada|mas)(?:\s+mas)?\s*(?=$|[.,;!?])|\bolvid(?:ense|ese|ate|en)\s+de\s+(?:mi|nosotros)\b`, 'none'),
  es(String.raw`\b(?:voy|vamos)\s+a\s+(?:demandar|denunciar|reportar|bloquear)\w*[^.!?]{0,40}\bsi\s+${CL}\s+(?:vuelve|vuelven|vuelves|siguen|sigue|sigues)\b`, 'none'),
  // coordinated refusals, only joined to a refusal / wish or as the whole message: "no quiero ofertas ni mensajes", "no
  // me manden ofertas ni mensajes", "nada de ofertas ni llamadas", "ni mensajes ni llamadas", "tampoco quiero que me
  // escriban", "no quiero ofertas ni que me escriban", "y ni que me llamen"; never a report ("no me han dado ni
  // llamadas", "ni mensajes me contestan") or the concessive "ni que me llame el presidente vendo"
  es(String.raw`\btampoco\s+(?:quiero|queremos|deseo)\s+que\s+${CL}\s+(?:${S_SUBJ}|${AGAIN}\s+${S_INF}|sig(?:a|an)\s+${S_GER})\b`, 'request'),
  es(String.raw`${ES_WISH}[^.!?;]{0,80}?\bni\s+que\s+${CL}\s+(?:${S_SUBJ}|${AGAIN}\s+${S_INF}|sig(?:a|an)\s+${S_GER})\b`, 'request'),
  es(String.raw`^\s*(?:y\s+)?ni\s+que\s+${CL}\s+(?:${S_SUBJ}|${AGAIN}\s+${S_INF})(?:(?:\s*,\s*|\s+)(?:y\s+)?ni\s+que\s+${CL}\s+(?:${S_SUBJ}|${AGAIN}\s+${S_INF}))*(?:\s+(?:mas|nunca|por\s+favor|porfa))*[\s.!]*$`, 'none'),
  es(String.raw`${ES_WISH}[^.!?;]{0,80}?\bni\s+(?:mas\s+)?${NI_NOUN}\b(?!\s+(?:me|nos|le|les|se|te|lo|la)\s)`, 'noun'),
  es(String.raw`^\s*(?:y\s+)?ni\s+${NI_NOUN}(?:(?:\s*,\s*|\s+)ni\s+(?:${NI_NOUN}|nada))*(?:\s+(?:por\s+favor|porfa|gracias))?[\s.!]*$`, 'noun'),
  // a bare removal imperative as its own sentence: "Bórreme", "bórrenme", "quíteme", "Bórreme por favor", "Sáquenme ya"
  es(String.raw`(?:^|[.;!?\n])\s*(?:ya\s+|por\s+favor\s+)?(?:borr|elimin|quit|saqu|retir|remuev|excluy|suprim)\w*${CL}(?:\s+(?:por\s+favor|porfa|ya|ahora|ahorita|de\s+una\s+vez))*\s*(?=$|[.;!?\n])`, 'none'),
  // a threat if contacted again
  es(String.raw`\bsi\s+${CL}\s+(?:vuelve|vuelven|vuelves|siguen|sigue|sigues)\s+(?:a\s+)?(?:escribi|llama|manda|envia|molesta|contacta|textea|busca)\w*[^.!?]{0,60}\b(?:demand|denunci|report|polic|abogad)`, 'none'),
];

const ES_FILLERS = /^\s*(?:(?:mas|ya|nunca|jamas|usted|ustedes|tu|por favor|porfa|otra vez|de nuevo)(?:\s+|$))*/;
const ES_INTENSIFIER = /\b(?:mas|nunca|jamas|otra vez|de nuevo)\b/;
/** Intensifiers make a request absolute: never a carve ("no me escriba para nada", "ahora ni nunca", "hasta nuevo aviso"). */
const ES_ABSOLUTE = /\b(?:para\s+nada|de\s+ninguna\s+(?:manera|forma)|por\s+ningun\s+(?:motivo|medio|lado)|hasta\s+nuevo\s+aviso|de\s+una\s+vez|ni\s+nunca|nunca|jamas|de\s+esa\s+(?:forma|manera)|en\s+(?:la|su)\s+vida)\b/;
const ES_MESSAGE_OBJECT = /^(?:(?:mas|ningun\w*|sus|tus|esos|estos)\s+)*(?:nada|mensajes?\s+de\s+voz|mensajes?|mensajitos|textos?|msjs?|mjs|sms|whats\w*|correos?|e-?mails?|propuestas|ofertas|informacion|info|cosas|publicidad|spam|propaganda|promociones|eso|esto)\b/;
/** An offer qualified by its level is negotiation, not a stop ("deje de mandarme ofertas tan bajas"). */
const ES_OFFER_LEVEL = /^(?:tan\b|asi\b|(?:muy\s+)?(?:bajas?|baratas?|ridiculas?|insultantes?|chiquitas?|pequenas?|menores)\b|por\s+(?:debajo|menos)\b|de\s+(?:ese|este|tan)\s+\w+|con\s+(?:ese|esos|este)\s+precio|en\s+efectivo|de\s+contado|(?:en\s+)?cash\b)/;
/** The same message asks for a price, the value or terms: "no quiero ofertas, dígame cuánto paga" is negotiation. */
/** A dismissive price phrase: the price question is not a real ask ("cuánto vale da igual"). */
const ES_PRICE_DISMISSED = /\b(?:da\s+igual|(?:no|ni)\s+(?:me\s+)?importa|me\s+vale|no\s+es\s+(?:su|tu)\s+problema|me\s+tiene\s+sin\s+cuidado)\b/;
const ES_PRICE_ASK = /\bcuanto\s+(?:paga|pagan|pagaria|pagarian|ofrece|ofrecen|ofreceria|da|dan|daria|me\s+da|me\s+dan|vale)\b|\b(?:quiero|queremos|necesito|deme|digame|dame|denme)\s+(?:\w+\s+){0,3}(?:precio|valor|financiamiento|terminos)\b|\b(?:saber|conocer)\s+(?:el\s+|su\s+)?(?:valor|precio)\b|\bprecio\s+de\s+mercado\b/;
/** Our outreach subject or a message / sender noun: a "topic" that is the outreach itself, never a carve. */
const ES_OUTREACH = String.raw`(?:(?:la|su|sus|mi|mis|esta|esa|nuestra|el|los|las|estos|esos|tus|parte\s+de)\s+)*(?:casa|propiedad|venta|terreno|lote|inmueble|vivienda|ofertas?|propuestas?|vender\w*|compra|comprar\w*|mensajes?|textos?|texto|llamadas?|correos?|whats\w*|empresa|compania|negocio|equipo|oficina|ustedes|usted|numero|tema\s+de\s+la\s+(?:casa|propiedad|venta))\b`;
const ES_CARVE = new RegExp(`^(?:${[
  String.raw`en\s+(?:ingles|espanol|english|spanish|otro\s+idioma)`,
  String.raw`(?:antes|despues)\s+de|hasta\b|hoy\b|manana\b|todavia|aun\b|tan\s+(?:temprano|tarde)|temprano|tarde\b|a\s+estas?\s+horas?`,
  String.raw`de\s+(?:noche|madrugada)|en\s+la\s+(?:noche|manana|tarde|madrugada)|por\s+(?:la|las)\s+(?:noches?|mananas?|tardes?)`,
  String.raw`(?:los|el|este|esta|cada)\s+(?:lunes|martes|miercoles|jueves|viernes|sabados?|domingos?|fines?\s+de\s+semana|semana|mes|noches?|tardes?|mananas?)`,
  String.raw`al\s+trabajo|en\s+el\s+trabajo|en\s+(?:la\s+)?casa|a\s+la\s+casa|un\s+(?:par|rato|ratito|momento)\b|unos\s+(?:dias|meses)`,
  String.raw`tanto\b|tan\s+(?:seguido|frecuente\w*|a\s+menudo)|a\s+cada\s+rato|cada\s+rato|todos\s+los\s+dias|tantas\s+veces`,
  String.raw`(?:de|sobre|con|acerca\s+de|para|respecto\s+(?:a|de))\s+(?!nuevo\b)(?!${ES_OUTREACH})(?!(?:nadie|ningun\w*)\b)`,
  String.raw`a\s+(?:mi|mis|su|sus|la|el|los|las|ese|esa)\s+(?!numero|telefono|celular|cel\b|whats)`,
].map((s) => `(?:${s})`).join('|')})`);
/** llamar in its naming sense ("deje de llamarme señora", "no me llame así"): never escribir, "vuelva a llamar", "déjeme en paz". */
const ES_NAMING = /^(?:asi\b|(?:senor|senora|senorita|don|dona|sr|sra|mami|mija|mijo|amigo|amiga|joven|jefe|jefa|corazon|mi\s+amor|por\s+mi\s+nombre)\b)/;
/**
 * A call refusal with a situational, temporary reason is a channel / time note, not a stop, ONLY when the whole rest of
 * the message is one reason from this closed list, optionally followed by one callback phrase ("no me llame, estoy en una
 * junta, le marco luego"). Anything else after it (a permanence word, an insult, a refusal, "no vendo", "por su culpa")
 * fails closed: a stop, as on base.
 */
const ES_SITUATION = String.raw`(?:(?:estoy|ando|estamos|andamos|voy|vamos)\s+(?:en\s+(?:el\s+|la\s+|una\s+)?(?:trabajo|junta|reunion|clase|iglesia|hospital|camino|carro|escuela|cita|consulta)|manejando|trabajando|ocupad[oa]s?|comiendo|durmiendo|de\s+viaje|afuera|fuera|con\s+(?:clientes|mi\s+familia|los\s+ninos))|(?:ahorita\s+|ahora\s+)?no\s+puedo\s+(?:contestar|hablar)(?:\s+(?:ahorita|ahora|en\s+este\s+momento))?)`;
const ES_CALLBACK = String.raw`(?:(?:yo\s+)?(?:le|te|les)\s+(?:escribo|llamo|marco|hablo|contesto|regreso\s+la\s+llamada)(?:\s+(?:luego|mas\s+tarde|despues|ahorita|en\s+un\s+rato|manana))?|luego|mas\s+tarde|despues|ahorita|en\s+un\s+rato|manana|hoy\s+no)`;
const ES_CALL_REASON = new RegExp(String.raw`^\s*[,.;]?\s*(?:que\s+|porque\s+|pues\s+|ya\s+que\s+)?${ES_SITUATION}(?:\s*[,.;]?\s*(?:y\s+)?${ES_CALLBACK})?\s*[.!]*\s*$`);
/** A coordinated contact request ("ni me escriban ni me llamen antes del lunes"): the qualifier after it applies to both. */
const ES_COORDINATED = new RegExp(String.raw`^(?:(?:ni|y|o)\s+(?:no\s+)?(?:(?:me|nos)\s+)?(?:${S_SUBJ}|${W_SUBJ}|${S_INF}(?:me|nos)?)\b\s*)+`);
const ES_CALLISH = /\b(?:llam|marc|telefone|voz|correo|e-?mail)/;
const ES_TEXTISH = /\b(?:escrib|mand|envi|texte|texe|mensaj(?!es\s+de\s+voz)|contact|molest|acos|fastidi|whats|sms|textos?)/;
const ES_TEXT_OK = /\b(?:mandeme|mandame|mandenme|envieme|enviame|envienme|escribame|escribeme|escribanme|escribime|texteeme|texteame|texteenme|mensajeeme)\b|\b(?:prefiero|mejor|solo|solamente|unicamente|nada\s+mas)\s+(?:por\s+)?(?:un\s+|el\s+)?(?:mensajes?|mensajitos?|textos?|whats\w*|sms|escrito)\b|\b(?:mensajes?|textos?|whats\w*)\s+(?:esta|estan)\s+bien\b/g;
/** A carrier keyword as a word anywhere: explicit STOP is suppression whatever else the message says (owner rule). */
const CARRIER = /\b(?:stop|unsubscribe)\b|(?:^|[.,;!?\n¡¿])\s*(?:ya\s+)?(?:end|quit|cancel|basta|alto)(?:\s+(?:ya|por\s+favor|please|now|already))?\s*(?=$|[.,;!\n])/;

/** A text affirmative that is not itself negated in its clause ("no me llame ni me escriba" has none). */
function affirmative(view, re, neg) {
  re.lastIndex = 0;
  for (let m = re.exec(view); m; m = re.exec(view)) {
    const before = view.slice(0, m.index); const cut = Math.max(before.lastIndexOf(','), before.lastIndexOf('.'), before.lastIndexOf(';'), before.lastIndexOf('!'), before.lastIndexOf('?'));
    if (!neg.test(before.slice(cut + 1))) return true;
  }
  return false;
}
const esTextOk = (view) => !CARRIER.test(view) && affirmative(view, ES_TEXT_OK, /\b(?:no|ni|nunca|jamas)\b/);

function clauseAfter(view, end) {
  const tail = view.slice(end);
  const m = /[.,;!?\n¿¡]|\s(?:pero|sino|porque)\s/.exec(tail);
  return { rest: m ? tail.slice(0, m.index) : tail, question: !!m && m[0] === '?' };
}

/**
 * The price exception's fail-closed check, computed ONCE per message and never recursively: every bare offer refusal
 * ("no quiero (más) ofertas", "no más propuestas" ending its clause) is removed and the rest is read with the price
 * carve disabled; any stop there keeps the offer refusal a stop.
 */
const ES_OFFER_CLAUSE = /\bno\s+(?:(?:quiero|queremos|deseo|deseamos|necesito|necesitamos)\s+(?:recibir\s+)?(?:(?:mas|ningun\w*|sus|tus|esos|estos|otros)\s+)*|mas\s+)(?:ofertas?|propuestas?)(?:\s+ni\s+(?:(?:mas|sus|tus)\s+)?(?:ofertas?|propuestas?))*(?:\s+de\s+(?:nadie|ningun\w*))?\b(?=\s*(?:$|[.,;!?\n¿¡]))/g;
/** What may follow the offer noun inside a price-exempt clause: "ni propuestas", "de nadie" (a coordinated offer refusal). */
const ES_OFFER_TAIL = /^(?:ni\s+(?:(?:mas|sus|tus)\s+)?(?:ofertas?|propuestas?)\s*)*(?:de\s+(?:nadie|ningun\w*))?$/;
function otherClauseIsStop(ctx) {
  if (ctx.otherStop === null) {
    const other = ctx.view.replace(ES_OFFER_CLAUSE, ' ');
    ctx.otherStop = spanishOptOut(other, { noPriceCarve: true }) || englishOptOut(other);
  }
  return ctx.otherStop;
}

/** Is a matched request narrowed by the rest of its clause (or a channel preference)? */
function esCarved(view, m, kind, ctx) {
  const said = m[0]; const idx = m.index ?? 0; const end = idx + said.length;
  const callOnly = ES_CALLISH.test(said) && !ES_TEXTISH.test(said);
  // the situational carve applies ONLY to a plain "no me llame(n)" / "no me marque(n)" [por favor]: never "vuelva a",
  // "nunca", "jamás", "ya no", "siga(n) llamando", "esté(n) llamando", "deje(n) de", "favor de no" or an intensifier
  const plainCall = /^no\s+(?:(?:por favor|porfa)\s+)?(?:me|nos)\s+(?:llam(?:e|en|es)|marqu(?:e|en|es))$/.test(said) && !/\b(?:ya|de)\s*$/.test(view.slice(0, idx));
  // the message-wide text affirmative is computed once per message (ctx), never once per match
  if (callOnly && ((ctx.textOk ??= esTextOk(view)) || (plainCall && ES_CALL_REASON.test(view.slice(end))))) return true;
  if (kind === 'none') return false;
  const { rest, question } = clauseAfter(view, end);
  if (ES_ABSOLUTE.test(rest)) return false;
  const lead = (ES_FILLERS.exec(rest) ?? [''])[0];
  let r = rest.slice(lead.length).trim();
  if (kind === 'weak') return !(((ES_INTENSIFIER.test(lead) || /vuelv/.test(said)) && r === '') || new RegExp(`^(?:de|sobre|acerca\\s+de)\\s+${ES_OUTREACH}`).test(r));
  if (kind === 'bare') return question || r !== '';
  if (kind === 'number') return /^(?:del?|en)\s/.test(r) && !new RegExp(`^de\\s+${LIST}`).test(r);
  if (kind === 'noun' && /voz\b/.test(said)) return true; // voicemail is a channel, never a stop of texting
  if (kind === 'noun' && /(?:ofertas?|propuestas?)$/.test(said)) {
    if (ES_OFFER_LEVEL.test(r)) return true; // an offer level or type: negotiation
    // the price exception fails closed: the offer clause is only that, the rest of the message is itself no stop, and
    // nothing absolute or dismissive is said ("no quiero ofertas ni que me escriban, cuánto vale da igual" is a stop)
    if (!ctx.noPriceCarve && ES_OFFER_TAIL.test(r) && ES_PRICE_ASK.test(view) && !ES_ABSOLUTE.test(view) && !ES_PRICE_DISMISSED.test(view) && !otherClauseIsStop(ctx)) return true;
  }
  // mandar / enviar name contact only with no object or a message object; an offer qualified by its level is negotiation
  if (/\b(?:mand|envi)\w*$/.test(said)) {
    const o = ES_MESSAGE_OBJECT.exec(r);
    if (o) {
      r = r.slice(o[0].length).replace(ES_FILLERS, '').trim();
      if (/(?:ofertas|propuestas)$/.test(o[0]) && ES_OFFER_LEVEL.test(r)) return true;
    } else if (r !== '') return true;
  }
  r = r.replace(ES_COORDINATED, '').trim();
  if (/\bllam/.test(said) && !/vuelv/.test(said) && ES_NAMING.test(r)) return true;
  return ES_CARVE.test(r);
}

// ---- hostile refusals (2026-12-24) ----------------------------------------------------------------------------------
/**
 * A refusal said with an annoyance or a vulgar verb is the same request as one said politely: "deja de estar chingando" =
 * "deje de escribirme", "no anden molestando" = "no me escriban", "lárguense" = "go away", "quit fucking with me" = "stop
 * texting me". Read by class, with the same carves as the polite forms. Never a stop here:
 *   an insult with no request in it          "chinga tu madre", "vete a la verga", "fuck you" (owner rule 2026-10-06: an
 *                                            insult alone never suppresses)
 *   an exclamation about the price or story  "no chingues, tan poquito", "no me jodas, vale más", "no mames"
 *   somebody else's nuisance                 "el inquilino no deja de chingar", "cuando mi hermano deje de molestar"
 *   a refusal to sell                        "no", "no me interesa", "no está en venta", "not for sale"
 *
 * WHAT IS LEFT DECIDES (review of 1d1da06b, 2026-12-24). These are also words people haggle, joke and make plans with ("get outta
 * here! 50k?", "ya no insistan, acepto", "don't badger me, I'm thinking about it"), so the phrase alone proves nothing:
 *   confirmed   the WHOLE message is the refusal: with every hostile phrase taken out, only the closed list of words a
 *               refusal is said with is left (REFUSAL_COMPANY: courtesies, insults, "not for sale", "I told you", another
 *               request to stop). Only this level is an opt-out.
 *   no reading  anything else is left (a price, a question, interest, a time, another channel, any unknown word): the
 *               seller is talking to us and gets an answer, not a hold (owner rule 2026-12-24).
 *   uncertain   anything else is left, but the phrase itself refuses OUR CONTACT and is a clause of its own: "don't
 *               fucking text me again, 50k is an insult", "stay out of my inbox, I have a realtor" (CONTACT_REFUSAL). The
 *               polite form of these is a stop whatever follows it, so the hostile one is not dropped: a possible
 *               opt-out, which a person decides. "ya no insistan", "get outta here", "don't badger me" refuse the
 *               pressure, not the contact, and are never this.
 * There is deliberately no list of friendly continuations: what is not known to be part of a refusal is not one.
 * A phrase that is not aimed at us at all (another subject or object: "I don't fucking text", "don't call the tenant",
 * "no quiero que me joda el banco"), or is narrowed by a carve of the polite form, is no reading.
 */
const ANNOY = [
  { subj: 'ching(?:ue|ues|uen|uemos)', inf: 'chingar', ger: 'chingando' },
  { subj: 'jod(?:a|as|an)', inf: 'joder', ger: 'jodiendo' },
  { subj: '(?:frieg|freg)(?:ue|ues|uen)', inf: 'fregar', ger: 'fregando' },
  { subj: 'jorob(?:e|es|en)', inf: 'jorobar', ger: 'jorobando' },
  { subj: 'hinch(?:e|es|en)', inf: 'hinchar', ger: 'hinchando' },
  { subj: 'hostigu(?:e|es|en)', inf: 'hostigar', ger: 'hostigando' },
  { subj: 'importun(?:e|es|en)', inf: 'importunar', ger: 'importunando' },
  { subj: 'incomod(?:e|es|en)', inf: 'incomodar', ger: 'incomodando' },
  { subj: 'insist(?:a|as|an)', inf: 'insistir', ger: 'insistiendo' },
  { subj: 'molest(?:e|es|en)', inf: 'molestar', ger: 'molestando' },
  { subj: 'acos(?:e|es|en)', inf: 'acosar', ger: 'acosando' },
  { subj: 'fastidi(?:e|es|en)', inf: 'fastidiar', ger: 'fastidiando' },
];
const A_INF = `(?:${alt(ANNOY, 'inf')}|dar\\s+(?:la\\s+)?lata|estorbar)`; const A_SUBJ = alt(ANNOY, 'subj');
const A_GER = `(?:${alt(ANNOY, 'ger')}|dando\\s+(?:la\\s+)?lata|estorbando)`;
const EXCLAIM_SUBJ = '(?:ching(?:ue|ues|uen)|jod(?:a|as|an)|(?:frieg|freg)(?:ue|ues|uen))';
const PLAIN_SUBJ = alt(ANNOY.slice(3), 'subj');
const ES_STOP_VERB = String.raw`(?<!\b(?:le|les|se|yo|lo|la|no|nunca|ni)\s)\b(?:dej|par)(?:e|en|a|es|ad|ate|ese|ense|ale|ele|enle)(?:\s+(?:ya|por\s+favor|porfa|usted|ustedes))*\s+de`;
/** the be / go around / keep on auxiliaries of a continued nuisance: "no estés", "no anden", "no sigan" */
const ES_KEEP = String.raw`(?:sig(?:a|an|as)|est(?:e|en|es|expret)|and(?:e|en|es))`;
/**
 * What a refusal is said with, English and Spanish: after the hostile phrases are taken out, a message made only of these
 * is still only the refusal. A closed list; whole words; each entry linear. Never add a word an interested seller answers
 * with (yes, call, text me, price, a time); "ok" only opens a refusal ("ok quit bugging me"), after one it may be a yes.
 */
const COMPANY_EN = [
  String.raw`(?:do\s*n'?t|dont|do\s+not|never|stop|quit)\s+(?:ever\s+|even\s+)?(?:text|txt|call|contact|messag|bother|writ|e-?mail)(?:e|ing|ting)?(?:\s+(?:to\s+)?(?:me|us|this\s+(?:number|phone)))?(?:\s+(?:or|and|nor)\s+(?:text|call|contact|message|write)(?:ing)?(?:\s+(?:me|us))?)?`,
  String.raw`(?:i|we)(?:'ve|\s+have)?\s+(?:already\s+|just\s+)?(?:told|said|asked)(?:\s+(?:you|u|y'all|you\s+guys|you\s+people))?`,
  String.raw`(?:i'?m|we'?re|i\s+am|we\s+are|it'?s|it\s+is|(?:my|our|the|this)\s+(?:house|home|property|place|land)\s+is)?\s*not\s+(?:interested|selling|for\s+sale)`,
  String.raw`(?:i|we)\s+(?:do\s*n'?t|dont|do\s+not)\s+(?:want\s+to\s+sell|own\s+(?:it|that|this|the|that\s+house|this\s+house|the\s+house|that\s+property|this\s+property|the\s+property)|know\s+(?:you|u|who\s+(?:you\s+are|this\s+is)))`,
  String.raw`(?:(?:i|we)\s+)?(?:already\s+)?sold(?:\s+(?:it|the\s+(?:house|property)|(?:that|this|my|our)\s+(?:house|property)))?(?:\s+already)?`,
  String.raw`(?:(?:you|u)\s+)?(?:have\s+|got\s+)?(?:the\s+)?wrong\s+(?:number|person)`,
  String.raw`(?:this\s+is\s+|it'?s\s+)?(?:harassment|a\s+scam|illegal)`, String.raw`(?:i'?m|i'?ll|i\s+will|i\s+am)\s+(?:gonna\s+|going\s+to\s+)?(?:block|report|su)(?:e|ing)?(?:\s+(?:you|u|this\s+number))?`,
  String.raw`(?:why\s+)?(?:do|are)\s+(?:you|u)\s+(?:still|keep)\s+(?:texting|calling|messaging|contacting|bothering|harassing)(?:\s+(?:me|us))?`,
  String.raw`(?:can|could|will|would)\s+you`, String.raw`(?:you|u)\s+(?:need|have|better|got)(?:\s+to)?`, String.raw`i\s+want\s+you\s+to`, String.raw`all\s+of\s+you`,
  String.raw`(?:son|sons)\s+of\s+(?:a\s+)?bitch(?:es)?`, String.raw`pieces?\s+of\s+(?:shit|crap)`, String.raw`(?:fuck|screw)\s+(?:you|u)`, String.raw`go\s+to\s+hell`, String.raw`the\s+(?:fuck|hell|heck)`,
  String.raw`(?:(?:all\s+)?(?:these|your|ur|those|this)|no\s+more|any\s*more)\s+(?:texts?|messages?|msgs?|calls?|spam|bullshit|crap|shit)`, 'spam', 'bullshit', 'shit', String.raw`any\s*more`, String.raw`no\s+(?:more|thanks?|thank\s+you)`, String.raw`thank\s+you`, String.raw`right\s+now`, String.raw`(?:for|the)\s+(?:last|final)\s+time`,
  'me', 'us', 'you', 'u', 'ur', "y'?all", 'guys?', 'people', 'folks', 'please', 'pls', 'plz', 'just', 'now', 'already', 'and', 'so', 'then', 'or', 'but', String.raw`(?<=^\s*)(?:ok|okay)`, 'yo', 'hey', 'no', 'nope', 'nah', 'again', 'ever', 'never', 'thanks', 'seriously', 'dude', 'bro', 'man', 'lady', 'sir', 'tf', 'wtf',
  'assholes?', 'bitch(?:es)?', 'bastards?', 'scammers?', 'creeps?', 'losers?', 'idiots?', 'morons?', 'pricks?', 'jerks?', 'clowns?', 'weirdos?', 'thieves', 'vultures?', '(?:mother)?fuckers?', String.raw`mf(?:er)?s?`, 'fuckin(?:g)?', 'freaking', 'damn', 'goddamn', 'stupid', 'dumb',
];
const COMPANY_ES = [
  String.raw`(?:no|nunca|ni)\s+(?:(?:me|nos)\s+)?(?:vuelv(?:a|as|an)\s+a\s+(?:escribir|mandar|enviar|llamar|marcar|molestar|contactar|textear|buscar)(?:me|nos)?|(?:escrib|mand|envi|llam|marqu|molest|contact|texte|mensaje|insist)(?:a|as|an|e|es|en))`,
  String.raw`(?:ya\s+)?(?:(?:se\s+los?|te\s+los?|les?|te)\s+)?(?:he\s+dicho|dije)(?:\s+que)?`,
  String.raw`(?:que\s+)?(?:la\s+casa\s+|mi\s+casa\s+|la\s+propiedad\s+)?no\s+(?:(?:me|nos)\s+interesa|esta\s+(?:en\s+venta|a\s+la\s+venta)|la\s+vendo|(?:vendo|vendemos)(?:\s+(?:mi|la|nuestra)\s+(?:casa|propiedad))?|(?:quiero|queremos)\s+vender(?:la)?(?:\s+(?:mi|la|nuestra)\s+(?:casa|propiedad))?|(?:estoy|estamos)\s+(?:interesad[oa]s?|vendiendo)|gracias|soy\s+(?:yo|el\s+duen[oa]|la\s+duen[oa]))`,
  String.raw`(?:ya\s+)?la\s+vendi(?:mos)?`, String.raw`(?:es\s+|tiene\s+(?:el\s+)?)?numero\s+equivocado`,
  String.raw`(?:a\s+(?:ti|usted|ustedes)\s+)?(?:que|k)\s+(?:chingas|chingados|carajos|diablos|mierda|verga|putas)?\s*(?:te|le|les)?\s*(?:importa|quiere[ns]?)`,
  String.raw`por\s*que\s+(?:me|nos)\s+(?:escribe[ns]?|molesta[ns]?|manda[ns]?|llama[ns]?|siguen?|sigues)(?:\s+(?:escribiendo|molestando|mandando|llamando|chingando))?`,
  String.raw`hij[oa]s?\s+de\s+(?:su\s+(?:puta\s+|pinche\s+)?madre|(?:la\s+|su\s+)?(?:puta|perra|chingada|mierda))`, String.raw`ching(?:a|ue|uen)\s+(?:a\s+)?(?:tu|su)\s+(?:puta\s+)?madre`,
  String.raw`(?:vete|ve|vayase|vayanse|vaya|vayan)?\s*(?:mucho\s+)?a\s+la\s+(?:verga|chingada|mierda|goma)`, String.raw`(?:vete|vayase|vayanse)?\s*al\s+(?:carajo|diablo)`, String.raw`que\s+no`,
  String.raw`(?:por\s+favor|de\s+una\s+vez|a\s+la\s+gente|en\s+paz|no\s+mas|de\s+aqui|de\s+aca)`, String.raw`(?:la\s+)+(?:madre|paciencia)`,
  String.raw`(?:con\s+)?(?:(?:sus|tus|estos|esos|estas|esas|tantos)\s+|no\s+mas\s+)(?:pinches\s+)?(?:mensajes|mensajitos|textos|msjs|llamadas|correos|ofertas|propuestas|publicidad|propaganda|chingaderas|mamadas|pendejadas)`,
  'chingaderas', 'mamadas', 'pendejadas', 'me', 'nos', 'ya', 'mas', 'nunca', 'jamas', 'porfa', 'favor', 'gracias', 'no', 'ni', 'y', 'o', 'pues', 'mejor', 'usted', 'ustedes', 'tu', 'gente', 'senor', 'senora', 'oiga', 'oye', 'mire', 'escribiendo', 'mandando', 'enviando', 'llamando', 'marcando', 'molestando',
  String.raw`cabron\w*`, String.raw`pendej\w*`, 'pinches?', 'put[oa]s?', 'idiotas?', String.raw`estafador\w*`, 'ratas?', 'rater[oa]s?', 'imbecil(?:es)?', String.raw`culer[oa]s?`, 'metiches?', 'carajo', 'chingados?', 'chingada', 'verga', 'mierda',
];
/** whole clauses first, then single words: "no vendo" must be read before the "no" in it */
const COMPANY = [...COMPANY_EN, ...COMPANY_ES].sort((a, b) => b.includes('\\s') - a.includes('\\s'));
const REFUSAL_COMPANY = new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${COMPANY.join('|')})(?![\p{L}\p{N}])`, 'gu');
/** Pictures an angry refusal carries. Any other one (a laugh, a thumbs up) says something else. */
const REFUSAL_PICTURE = /[\u{1F595}\u{1F621}\u{1F92C}\u{1F620}\u{1F624}\u{1F6D1}\u{26D4}\u{1F6AB}\u{274C}\u{270B}\u{1F44E}\u{1F644}]/gu;

/** The message with the given spans taken out holds nothing but the words of a refusal. */
function onlyRefusal(view, spans) {
  let rest = ''; let at = 0;
  for (const { start, end } of [...spans].sort((a, b) => a.start - b.start)) { rest += `${view.slice(at, Math.max(at, start))} , `; at = Math.max(at, end); }
  rest = `${rest}${view.slice(at)}`.replace(/xpret/g, '').replace(REFUSAL_COMPANY, ' ').replace(REFUSAL_PICTURE, ' ').replace(/[\u{FE0F}\u{1F3FB}-\u{1F3FF}]/gu, '');
  return !/[\p{L}\p{N}$€£%]|\p{Extended_Pictographic}/u.test(rest);
}

/** Is the WHOLE message this phrase, allowing only the words a refusal is said with? `re` must be global. */
export function isWholeRefusal(text, re) {
  const view = esPhoneSpelling(spanishView(text));
  const spans = [...view.matchAll(re)].map((m) => ({ start: m.index ?? 0, end: (m.index ?? 0) + m[0].length }));
  return spans.length > 0 && !view.includes('?') && onlyRefusal(view, spans);
}

/** The phrase names writing to them, or their inbox / phone: a refusal of contact, not of the pressure or the price. */
const CONTACT_REFUSAL = new RegExp(String.raw`\b(?:text|txt|contact|message|msg|call|hit)(?:t?ing)?\s+(?:(?:me|us)(?:\s+up)?|this\s+(?:number|phone))$|\bleave\s+(?:me|us)\b.*\balone$|\b(?:off|out\s+of|away\s+from)\s+(?:of\s+)?(?:my|our)\s+(?:phone|line|cell|inbox|texts|messages|dms)$|^(?!.*(?:molest|acos|fastidi)).*(?:\b(?:me|nos)\b.*\b(?:${S_GER})|\b(?:${S_GER})(?:me|nos))$`, 'u');
/** ... and nothing narrows it: its clause ends there, or goes on about the outreach itself ("... again about that house"). */
const CONTACT_REFUSAL_TAIL = /^(?:(?:again|ever|any\s*more|no\s+more|please|pls|mas|nunca|jamas|por\s+favor|porfa|(?:mas\s+)?(?:mensajes|mensajitos|textos))(?:\s+|$))*(?:$|(?:about|regarding)\s)/;
const refusesContact = (view, h) => CONTACT_REFUSAL.test(h.said) && CONTACT_REFUSAL_TAIL.test(clauseAfter(view, h.start + h.said.length).rest.trim());

function levelled(view, hits, language) {
  if (!hits.length) return null;
  // "quit messing with me??" is surprise; "can you quit texting me?" is a request
  const asked = hits.some((h) => /^[\s!.]*\?/.test(view.slice(h.end)) && !/\b(?:can|could|will|would)\s+(?:you|u)\b/.test(clauseBefore(view, h.start + 1)) && !/\b(?:can|could|will|would)\s+(?:you|u)\b/.test(view.slice(h.start, h.end)));
  const level = !asked && onlyRefusal(view, hits) ? 'confirmed' : hits.some((h) => refusesContact(view, h)) ? 'uncertain' : 'none';
  return { level, language, rule_id: hits[0].rule_id, span: hits[0].span };
}

const ES_HOSTILE_RULES = [
  // "deja de chingar", "ya dejen de estar chingando", "deje de estar escribiéndome", "paren de andar molestando"
  es(String.raw`${ES_STOP_VERB}\s+(?:(?:me|nos)\s+)?(?:(?:estar|andar|seguir)(?:me|nos)?\s+)?(?:${A_INF}(?:me|nos)?|${A_GER}(?:me|nos)?)\b`, 'request'),
  es(String.raw`${ES_STOP_VERB}\s+(?:(?:me|nos)\s+)?(?:estar|andar|seguir)(?:me|nos)?\s+(?:${S_GER}|${W_GER})(?:me|nos)?\b`, 'request'),
  // "no estés chingando", "ya no me anden molestando", "no me ande escribiendo", "no sigan insistiendo"
  es(String.raw`\b(?:no|nunca|ni)\s+(?:(?:me|nos)\s+)?${ES_KEEP}\s+(?:${A_GER})(?:me|nos)?\b`, 'request'),
  es(String.raw`\b(?:no|nunca|ni)\s+(?:(?:me|nos)\s+${ES_KEEP}\s+(?:${S_GER})|${ES_KEEP}\s+(?:${S_GER})(?:me|nos))\b`, 'request'),
  // "no quiero que me estén molestando / que me chinguen / que me anden escribiendo"
  es(String.raw`\bno\s+(?:quiero|queremos|deseo|deseamos)\s+que\s+(?:(?:me|nos)\s+)?(?:${A_SUBJ}|${ES_KEEP}\s+(?:${A_GER}|${S_GER})(?:me|nos)?)\b`, 'request'),
  // a prohibition with nothing else in its clause: "ya no molestes", "no molestes más", "no me fastidien", "ya no insista"
  es(String.raw`\b(?:no|nunca|ni)\s+(?:(?:me|nos)\s+)?${PLAIN_SUBJ}\b`, 'bare'),
  // the verbs that are also an exclamation ("no chingues!" = "no way") need the plural, "ya", "más" or a me / us
  es(String.raw`\b(?:ya\s+no|nunca)\s+(?:(?:me|nos)\s+)?${EXCLAIM_SUBJ}\b`, 'exclaim'),
  es(String.raw`\b(?:no|ni)\s+(?:(?:me|nos)\s+${EXCLAIM_SUBJ}|(?:chinguen|jodan|frieguen|freguen))\b`, 'exclaim'),
  es(String.raw`\bno\s+${EXCLAIM_SUBJ}(?=\s+mas\b)`, 'exclaim'),
  // go away: "lárgate", "lárguense de aquí", "váyase", "piérdanse", "vete de aquí"
  es(String.raw`\b(?:largate|larguese|larguense|larguen|pierdete|pierdase|pierdanse|esfumate|esfumese|esfumense|vayase|vayanse)\b(?:\s+(?:de\s+(?:aqui|aca)|lejos))?`, 'leave'),
  es(String.raw`\bvete\s+(?:de\s+(?:aqui|aca)|lejos)\b`, 'leave'),
  // "vayan a chingar a otro lado", "vete a molestar a otra persona", "moleste a otro"
  es(String.raw`\b(?:ve|vete|vaya|vayan|vayase|vayanse)\s+(?:a\s+)?(?:${A_INF}|${S_INF})\s+a\s+otr[oa]s?\b(?:\s+(?:lados?|partes?|personas?|gentes?))?`, 'none'),
  es(String.raw`\b(?:moleste|molesten|molesta|chinga|chinguen|chingue|jode|jodan|joda|friega|frieguen|frieguele)\s+a\s+otr[oa]s?\b(?:\s+(?:lados?|partes?|personas?|gentes?))?`, 'none'),
];
/** Whose nuisance it is: the subject right before the verb is somebody else, or the clause is a when / until / so that. */
const ES_OTHER_SUBJECT = /\b(?:cuando|hasta\s+que|para\s+que|ojala|a\s+ver\s+si|dile\s+que|digale\s+que|diganle\s+que)\b|\b(?:inquilin\w*|renter\w*|vecin\w*|herman\w*|hij[oa]s?|espos[oa]|marido|mujer|mama|papa|ti[oa]s?|prim[oa]s?|sobrin[oa]s?|abogad\w*|banco|ciudad|gobierno|perros?|agentes?|clientes?|impuestos|taxes|ex)\s+(?:que\s+)?(?:(?:ya|me|nos|no|tambien)\s+)*$/;
/** "no quiero que me joda EL BANCO": the one who annoys, named after the verb. */
const ES_OTHER_ACTOR = /^(?:el|la|los|las|mi|mis|su|sus|ese|esa|esos|esas)\s+(?!madre|paciencia|verga)/;
/** The message is about money: an exclamation next to it is haggling, not a refusal of contact. */
const ES_DEAL_TALK = /\d|\b(?:mil|millon\w*|precio|oferta\w*|dinero|poc[oa]|poquito|barat\w*|caro|vale|pag(?:a|an|o|ar|ue|uen)|dolares|pesos|trato)\b/;
/** What a dismissal may be said with inside its own clause and still be only that. */
const ES_LEAVE_TAIL = /^(?:(?:ya|por\s+favor|porfa|de\s+una\s+vez|mejor|a\s+la\s+(?:verga|chingada|mierda|goma)|al\s+(?:carajo|diablo)|pues|cabron\w*|pendej\w*|pinche\w*|put[oa]s?|idiotas?|estafador\w*|ratas?|rater[oa]s?|y\s+no\s+(?:me\s+)?\w+)(?:\s+|$))*$/;
const ES_VOCATIVE_TAIL = /^(?:(?:mas|ya|nunca|jamas|por\s+favor|porfa|de\s+una\s+vez|cabron\w*|pendej\w*|pinches?|put[oa]s?|gente|idiotas?|estafador\w*|ratas?|rater[oa]s?|(?:la\s+)+madre|la\s+paciencia|a\s+la\s+gente|gracias|con\s+(?:sus|tus|estos|esos)\s+(?:mensajes|textos|mensajitos|llamadas|chingaderas|mamadas|pendejadas))(?:\s+|$))*$/;
const clauseBefore = (view, idx) => { const b = view.slice(0, idx); return b.slice(Math.max(...[',', '.', ';', '!', '?', '\n', '¿', '¡'].map((c) => b.lastIndexOf(c))) + 1); };

/**
 * How these are really typed on a phone: g for j ("dega de"), z / x for s ("moleztar"), a gerund without its n ("deja de
 * estar chingado": the seller of 2026-12-24 wrote "dega de estar chingado"). Only inside this class's own words, and the
 * gerund only after "de estar / de andar", so nothing else changes meaning.
 */
const esPhoneSpelling = (view) => view
  .replace(/\bdeg(?=(?:a|e|en|as|es|ate|ame|ense|enme)\s+(?:ya\s+)?(?:de|en)\b)/g, 'dej')
  .replace(/\bmole[zx]t(?=[a-z])/g, 'molest')
  .replace(/\b(de\s+(?:estar|andar)(?:me|nos)?\s+(?:ching|molest|freg|hostig|fastidi|acos|mand|llam)a)do\b/g, '$1ndo')
  .replace(/\b(de\s+(?:estar|andar)(?:me|nos)?\s+(?:escrib|jod|insist)i)[ae]?do\b/g, '$1endo');

/** What the refused verb carries along: "(estar mandando) mensajes", "(estar llamando) y mandando mensajes". */
const ES_OBJECT = new RegExp(String.raw`^(?:\s+(?:y|ni|o)\s+(?:${S_GER}|${W_GER})(?:me|nos)?\b)?(?:\s+(?:(?:mas|tantos|sus|tus|esos|estos)\s+)?(?:mensajes|mensajitos|textos|msjs|sms)\b)?`);

function esHostileMatch(typed) {
  const view = esPhoneSpelling(typed);
  const hits = [];
  for (const { re, kind } of ES_HOSTILE_RULES) {
    for (const m of view.matchAll(re)) {
      const said = m[0]; const end = (m.index ?? 0) + said.length;
      const before = clauseBefore(view, m.index ?? 0);
      if (kind !== 'none' && kind !== 'leave' && ES_OTHER_SUBJECT.test(before)) continue;
      const { rest, question } = clauseAfter(view, end);
      let r = rest.replace(/[\p{Extended_Pictographic}\u{FE0F}\u{1F3FB}-\u{1F3FF}]/gu, '').trim(); // a picture is weighed in onlyRefusal
      if (kind === 'request') {
        // a call refusal that asks for a text instead is a channel preference, exactly as in the polite form
        // ("no me siga llamando, escríbame"); "no me ande llamando señora" is about a name
        if (ES_CALLISH.test(said) && !ES_TEXTISH.test(said) && (esTextOk(view) || ES_NAMING.test(r))) continue;
        r = r.replace(/^(?:a\s+(?:la\s+gente|las\s+personas|uno)|(?:la\s+)+(?:madre|paciencia))\b/, '').trim();
        // somebody else is annoyed, or does the annoying: "no ande molestando al inquilino", "no quiero que me joda el banco"
        if (/^al\s+(?!numero|telefono|celular|cel\b|whats)/.test(r) || (/\bque\b/.test(said) && ES_OTHER_ACTOR.test(r))) continue;
        if (!ES_ABSOLUTE.test(r) && ES_CARVE.test(r.replace(ES_FILLERS, '').trim())) continue;
        // "no estés jodiendo, dame 80 mil" is haggling
        if (/^no\s+(?:sig|est|and)\w+\s+(?:chingando|jodiendo|fregando)$/.test(said) && ES_DEAL_TALK.test(view)) continue;
        // sending something else, or talking to somebody else, is not a refusal of contact
        if (/\b(?:mandando|enviando)$/.test(said) && r !== '' && !ES_MESSAGE_OBJECT.test(r.replace(ES_FILLERS, '').trim())) continue;
      } else if (kind === 'bare' || kind === 'exclaim') {
        if (question || !ES_VOCATIVE_TAIL.test(r)) continue;
        if (kind === 'exclaim' && ES_DEAL_TALK.test(view)) continue;
        // "no me insistan, lo voy a pensar" asks for time; "ya no insista", "no insistan más" or nothing else said is a stop
        if (/insist\w+$/.test(said) && !/\bya\s*$/.test(before) && !ES_INTENSIFIER.test(r) && /[a-z0-9]/.test(view.slice(end + rest.length))) continue;
      } else if (kind === 'leave') {
        // the whole clause is the dismissal: "váyase preparando", "mi hijo ... lárguese" are something else
        // "váyase a la verga" is the insult "vete a la verga": never a stop on its own
        if (question || (/^vaya/.test(said) && /^al?\s/.test(r)) || !ES_LEAVE_TAIL.test(r) || !/^\s*(?:(?:ya|por\s+favor|porfa|mejor|pues|y|asi\s+que|cabron\w*|pendej\w*|pinches?)\s+)*$/.test(before)) continue;
      }
      const object = kind === 'request' ? ES_OBJECT.exec(view.slice(end))[0].length : 0;
      hits.push({ rule_id: `hostile_refusal_es_${kind}`, span: said.trim(), said, start: m.index ?? 0, end: end + object });
    }
  }
  return levelled(view, hits, 'Spanish');
}

/** A Spanish refusal of further contact (a stop), read by class with its carves. */
export function spanishOptOut(text, o = {}) {
  const view = spanishView(text);
  if (!view) return false;
  const ctx = { view, noPriceCarve: !!o.noPriceCarve, otherStop: null, textOk: null };
  for (const { re, kind } of ES_RULES) {
    for (const m of view.matchAll(re)) if (!esCarved(view, m, kind, ctx)) return true;
  }
  return esHostileMatch(view)?.level === 'confirmed';
}

// ---- English ------------------------------------------------------------------------------------------------------
const enView = (text) => String(text ?? '').normalize('NFKC').toLowerCase().replace(/[‘’ʼ′`]/g, "'").replace(/\s+/g, ' ').replace(/\bdo n'?t\b/g, "don't").trim();
const DONT = String.raw`\b(?:do\s*n'?t|dont|do\s+not|never)`;
const ADV = String.raw`(?:(?:ever|again|even|please|pls)\s+)`;
const NOT_WANT = String.raw`\b(?:do\s*n'?t|dont|do\s+not)\s+(?:want|wish|need)`;
const en = (re, kind) => ({ re: new RegExp(re, 'gu'), kind });
const EN_RULES = [
  en(String.raw`${DONT}\s+${ADV}+(?:text|contact|message|msg|call|bother)(?:ing)?\b`, 'request'),
  en(String.raw`${DONT}\s+${ADV}*(?:call|text|contact|message|msg)\s+(?:or|nor|and|n|&)\s+(?:me\s+)?(?:text|call|message|msg|contact|e-?mail)\b`, 'request'),
  en(String.raw`${DONT}\s+${ADV}*write\s+(?:to\s+)?(?:me|us)\b`, 'request'),
  en(String.raw`${DONT}\s+${ADV}*e-?mail\s+(?:me|us)\b`, 'transfer'),
  en(String.raw`${DONT}\s+${ADV}*reach\s+out\s+(?:to\s+)?(?:me|us)\b`, 'request'),
  en(String.raw`${DONT}\s+${ADV}*reach\s+out(?:\s+again|\s+anymore)?\s*(?:$|[.,;!])`, 'none'),
  en(String.raw`${NOT_WANT}\s+(?:any\s*more|any|your|these|no\s+more|more)\s+(?:texts?|messages?|calls?|e-?mails?|voicemails?)\b`, 'want'),
  en(String.raw`${NOT_WANT}\s+to\s+be\s+(?:contacted|texted|messaged|called|bothered|reached)\b`, 'request'),
  en(String.raw`${NOT_WANT}\s+to\s+hear\s+from\s+(?:you|u|y'?all|your\s+(?:company|team))\b`, 'request'),
  en(String.raw`\b(?:get|take|remove|delete|drop)\s+(?:me|us|my\s+(?:number|name|info)|this\s+number|our\s+(?:number|names?))\s+(?:off|from|out\s+of)\s+(?:of\s+)?(?:your|the|this|ur|that|all\s+(?:your|ur))\s+(?:list|lists|database|system|records|contacts|mailing\s+list|call\s+list|texting\s+list|marketing\s+list)\b`, 'none'),
  en(String.raw`\bi\s+want\s+(?:off|out\s+of)\s+(?:your|the|this|ur)\s+(?:list|lists|database|system)\b|\bremove\s+us\s*[.!]*$|\boff\s+(?:of\s+)?(?:your|ur|the|this)\s+(?:list|lists|mailing\s+list|call\s+list|texting\s+list|contact\s+list)\b(?!\s+of\s+(?!contacts))`, 'none'),
  en(String.raw`(?:^|[.,;!?]\s*)(?:just\s+|please\s+|now\s+)?go\s+away(?:\s+(?:now|please|already))?\s*(?=$|[.,;!\n])|(?:^|[.,;!?\n])\s*(?:ok\s+|okay\s+)?(?:end|quit(?:\s+it)?|cancel|stop\s+it)(?:\s+(?:please|pls|now|already))?\s*(?=$|[.,;!\n])`, 'none'),
  en(String.raw`^\s*(?:block(?:\s+(?:me|this\s+number|my\s+number))?|never\s+again|(?:please\s+)?(?:do\s*n'?t|dont|do\s+not)\s+bother(?:\s+(?:me|us))?(?:\s+(?:again|anymore|any\s+more))?)\s*[.!]*$|\bf+\s+off\b|\bf[*#@]+(?:k)?\s*off\b`, 'none'),
  en(String.raw`\b(?:delete|erase|lose|forget|remove)\s+(?:my|this|our)\s+(?:number|phone\s+number|cell(?:\s+number)?|info|information|contact(?:\s+info)?)\b`, 'number'),
  en(String.raw`\bcease\s+and\s+desist\b|\bleave\s+(?:me|us)\s+(?:the\s+)?(?:f+|fuck\w*|f[*#@]+(?:k\w*)?|hell|heck|freak\w*|frick\w*|frig\w*)?\s*alone\b|\bno\s+(?:further|more)\s+(?:contact|communication|outreach)\b`, 'none'),
  en(String.raw`^\s*dnc\s*[.!]*$|\b(?:put|add|place)\s+(?:me|us|this\s+number|my\s+number)\s+(?:on|to)\s+(?:your|the|ur)\s+(?:dnc|do\s+not\s+(?:call|contact|text))\s+list\b`, 'none'),
  en(String.raw`\b(?:sue|report|lawyer|attorney|lawsuit|police)\b[^.!?]{0,40}\bif\s+(?:you|u)\s+(?:text|call|contact|message)|\bif\s+(?:you|u)\s+(?:text|call|contact|message)\s+(?:me\s+|us\s+)?again\b[^.!?]{0,40}\b(?:sue|report|lawyer|attorney|police)\b`, 'none'),
];
// ---- hostile refusals in English: the same class ("quit fucking with me", "don't fucking text me", "get lost") -----
const EN_SWEAR = String.raw`(?:the\s+(?:fuck|hell|heck|f)|tf|f+(?:u|\*)?c?k?(?:ing|in'?|n)|f'n|f-ing|effing|freaking|freakin'?|frigging|fricking|damn|goddamn|god\s+damn)`;
const EN_BOTHER_GER = String.raw`(?:bugging|bothering|texting|txting|calling|messaging|contacting|harassing|pestering|spamming|annoying|hounding|hassling|badgering|stalking|(?:messing|fucking|screwing|effing)\s+with|hitting\s+(?:me|us)\s+up|blowing\s+up|writing(?:\s+to)?|sending)`;
const EN_BOTHER = String.raw`(?:text|txt|contact|message|msg|call|bother|bug|harass|pester|spam|hassle|annoy|hound|badger|hit\s+(?:me|us)\s+up|(?:mess|fuck|screw)\s+with)`;
const EN_US = String.raw`(?:me|us|people|folks|everyone|everybody|this\s+(?:number|phone)|(?:my|our)\s+(?:phone|cell|line|number|family|wife|husband|mom|mother|parents)|(?:these|your|ur|those|any\s+more|more)?\s*(?:texts?|messages?|msgs?|spam|crap|shit|bullshit))`;
const EN_LEAD = String.raw`(?:^|[.,;!?\n]\s*|\b(?:please|pls|plz|just|and|so|yo|hey|ok|okay|now|you|guys|y'?all|people|seriously|dude|bro|man|asshole|assholes|bitch|bastards?|scammers?|the\s+hell|need\s+to|can\s+you|would\s+you|better|to)\s+)`;
const EN_HOSTILE_RULES = [
  en(String.raw`${EN_LEAD}(?:quit|stop|cease)\s+(?:${EN_SWEAR}\s+)?${EN_BOTHER_GER}(?:\s+${EN_US}\b|\s*(?=$|[.,;!\n]))`, 'request'),
  en(String.raw`${DONT}\s+(?:you\s+)?${ADV}*${EN_SWEAR}\s+${ADV}*${EN_BOTHER}\b(?:\s+${EN_US}\b)?`, 'request'),
  en(String.raw`${DONT}\s+you\s+(?:${EN_SWEAR}\s+)?${ADV}+${EN_BOTHER}\b(?:\s+${EN_US}\b)?`, 'request'),
  en(String.raw`${DONT}\s+${ADV}*(?:bug|harass|pester|spam|hassle|annoy|hound|badger)\s+(?:me|us)\b`, 'request'),
  en(String.raw`${DONT}\s+${ADV}*hit\s+(?:me|us)\s+up\b`, 'request'),
  en(String.raw`\bleave\s+(?:me|us)\s+${EN_SWEAR}\s+alone\b`, 'none'),
  en(String.raw`\b(?:get|stay)\s+(?:${EN_SWEAR}\s+)?(?:off|out\s+of|away\s+from)\s+(?:of\s+)?(?:my|our)\s+(?:phone|line|cell|inbox|texts|messages|dms)\b`, 'none'),
  en(String.raw`(?:^|[.,;!?\n]\s*)(?:(?:just|please|now|ok|okay|so)\s+)?(?:get\s+(?:${EN_SWEAR}\s+)?lost|buzz\s+off|bug\s+off|beat\s+it|kick\s+rocks|take\s+a\s+hike|scram|get\s+(?:${EN_SWEAR}\s+)?(?:out\s+of|outta)\s+here|go\s+(?:${EN_SWEAR}\s+)?away|go\s+(?:bother|bug|harass|annoy|text|spam)\s+(?:someone|somebody|anyone|some\s*one)\s+else)(?:\s+(?:now|please|already|assholes?|bitch(?:es)?|scammers?|creeps?|losers?|you\s+\w+))?\s*(?=$|[.,;!\n]|\p{Extended_Pictographic})`, 'none'),
];
const EN_OTHER_SUBJECT = /\b(?:told|asked|tell|ask|telling|asking|want|wants|wanted|got|made)\s+(?!(?:you|u|y'?all)\b)(?:\w+\s+){1,4}$|\b(?:he|she|they|it|i|we|who)\s+(?:\w+\s+){0,2}$|\b(?:needs|has|had|wants)\s+to\s+$/;
/** An imperative at us starts its clause, or follows one of these: "I don't text", "why don't you ever text back" do not. */
const EN_IMPERATIVE_LEAD = /(?:^|\b(?:please|pls|plz|just|and|so|then|but|or|yo|hey|ok|okay|now|you|u|guys|y'?all|people|seriously|dude|bro|man|no|nope|said|again|thanks|me|us|alone|off|asshole|assholes|bitch|bastards?|scammers?|(?<!\b(?:needs|has|had|wants|going|trying|able|(?:i|we|he|she|they)\s+\w+)\s)to))\s*$/;
const EN_NOT_IMPERATIVE = /\b(?:if|when|why|how|because|since|unless)\b/;
/** Whom the verb is about: us writing to them, or nothing more in the clause. "don't freaking call the tenant" is neither. */
const EN_AIMED_AT_US = new RegExp(String.raw`^\s*(?:$|[.,;!\n])|^\s+(?:${EN_US}|to\s+(?:me|us)|again|any\s*more|no\s+more|ever|please|pls|and|or|nor|at\s+all)(?![\p{L}\p{N}])`, 'u');
/** The word "stop" of "stop calling" is about the calls, not a carrier STOP: "stop calling me, text me instead". */
const EN_STOP_CALLS = new RegExp(String.raw`\b(?:stop|quit|cease)\s+(?:${EN_SWEAR}\s+)?(?:calling|phoning|ringing)\b`, 'g');
const EN_BARE_TEXT = /(?:^|[.,;!?\n]\s*)(?:just\s+|please\s+)?text\s*[.!]*(?=$|[.,;!\n])/;
/** "stop calling me AND text me": a request to text ("and texting me", "or text me" go on with the refusal). */
const EN_CALLS_AND_TEXT = new RegExp(String.raw`(${EN_STOP_CALLS.source}(?:\s+${EN_US})?)\s+and\s+(?=(?:just\s+|please\s+)?text\s+(?:me|us)\b)`, 'g');
const enHostileTextOk = (view) => { const rest = view.replace(EN_CALLS_AND_TEXT, '$1, ').replace(EN_STOP_CALLS, ' no calls '); return enTextOk(rest) || (EN_BARE_TEXT.test(rest) && !CARRIER.test(rest)); };

/** "(don't fucking call) or text me": the rest of the same refusal. */
const EN_OBJECT = new RegExp(String.raw`^(?:\s+(?:or|nor|and)\s+(?:${EN_BOTHER}|${EN_BOTHER_GER})(?:\s+${EN_US})?(?![\p{L}\p{N}]))?`, 'u');

function enHostileMatch(view) {
  const hits = [];
  let textOk = null;
  for (const { re, kind } of EN_HOSTILE_RULES) {
    for (const m of view.matchAll(re)) {
      const said = m[0]; const idx = m.index ?? 0; const end = idx + said.length;
      if (EN_CALLISH.test(said) && !EN_TEXTISH.test(said) && !/\b(?:bug|harass|pester|spam|hassl|annoy|hound|badger|off|out|away)/.test(said) && (textOk ??= enHostileTextOk(view))) continue;
      const { rest, question } = clauseAfter(view, end);
      const verb = said.search(/\b(?:quit|stop|cease)\b/);
      if (verb >= 0) { if (EN_OTHER_SUBJECT.test(clauseBefore(view, idx + verb))) continue; } else if (!/^[\s.,;!?]/.test(said)) {
        const before = clauseBefore(view, idx);
        if (EN_NOT_IMPERATIVE.test(before) || !EN_IMPERATIVE_LEAD.test(before.trimEnd())) continue;
        if (question && /\byou\b/.test(said)) continue; // "don't you ever call people back?"
      }
      if (kind === 'request') {
        if (verb < 0 && !/\b(?:me|us)(?:\s+up)?$/.test(said) && !EN_AIMED_AT_US.test(view.slice(end))) continue;
        const r = rest.slice((EN_FILLERS.exec(rest) ?? [''])[0].length).trim();
        if (!EN_ABSOLUTE.test(rest) && EN_CARVE.test(r)) continue;
      }
      const object = kind === 'request' ? EN_OBJECT.exec(view.slice(end))[0].length : 0;
      hits.push({ rule_id: `hostile_refusal_en_${kind}`, span: said.replace(/^[\s.,;!?]+/, '').trim(), said, start: idx, end: end + object });
    }
  }
  return levelled(view, hits, 'English');
}

const EN_FILLERS = /^\s*(?:(?:me|us|again|anymore|any\s+more|ever|please|pls|ok|okay|thanks?|thank\s+you)(?:\s+|$))*/;
const EN_ABSOLUTE = /\b(?:at\s+all|for\s+any\s+reason|in\s+any\s+way|until\s+further\s+notice|ever\s+again|never\s+again)\b/;
/** Our outreach subject: "about selling", "regarding my home", "about the house" are the outreach itself, never a carve. */
const EN_OUTREACH = String.raw`(?:(?:the|my|this|that|your|our|a|any)\s+)*(?:sell\w*|sale|house|home|property|properties|land|lot|place|offers?|buy\w*|it|this|that|real\s+estate)\b`;
const EN_CARVE = new RegExp(String.raw`^(?:in\s+(?:spanish|english|another\s+language)|before|after|until|till|at\s+(?:work|night|home|this\s+hour)|on\s+(?:weekends?|sundays?|saturdays?|the\s+weekend|my\s+(?:work|office))|today|tonight|this\s+(?:week|weekend|morning|afternoon|evening)|so\s+(?:early|late|much|often)|yet\b|during|(?:about|regarding|re:?)\s+(?!${EN_OUTREACH})|to\s+(?:the|my|his|her|their)\s+(?!number|phone|cell))`);
const EN_CALLISH = /\b(?:call|phone|e-?mail|voicemail)/;
const EN_TEXTISH = /\b(?:text|message|msg|contact|bother|write|sms|reach)/;
const EN_TEXT_OK = /\btext(?:ing)?\s+(?:is\s+)?(?:fine|ok|okay|better|good|works|only|instead)|\btexts?\s+(?:are|is)\s+(?:fine|ok|okay|better)|\btext\s+(?:me|it|us)\b|\bjust\s+text|\btext\s+only|\bprefer\s+(?:to\s+)?text|\brather\s+text|\byou\s+can\s+text|\bsend\s+(?:me\s+)?a\s+text|\bmessage\s+me\b/g;
/** A text affirmative not negated in its own clause ("text me" in "don't call or text me" is not one), and no STOP. */
const enTextOk = (view) => !CARRIER.test(view) && affirmative(view, EN_TEXT_OK, /\b(?:do\s*n'?t|dont|do\s+not|never|no|not|stop|quit)\b/);

/** An English refusal of further contact beyond the carrier keywords, read by class with its carves. */
export function englishOptOut(text) {
  const view = enView(text);
  if (!view) return false;
  let textOk = null;
  for (const { re, kind } of EN_RULES) {
    for (const m of view.matchAll(re)) {
      const said = m[0];
      if (EN_CALLISH.test(said) && !EN_TEXTISH.test(said) && (textOk ??= enTextOk(view))) continue;
      if (kind === 'none') return true;
      const { rest } = clauseAfter(view, (m.index ?? 0) + said.length);
      const r = rest.slice((EN_FILLERS.exec(rest) ?? [''])[0].length).trim();
      if (kind === 'number') { if (/^(?:from|off|on|in)\s/.test(r) && !/^(?:from|off)\s+(?:your|ur|the|this)\s+(?:list|database|system|records|contacts)\b/.test(r)) continue; return true; }
      if (kind === 'transfer' && /^(?:the|a|an|that|this|it|your|those|these|any\s+(?!more))\b/.test(r)) continue;
      if (kind === 'want' && /^(?:to|going|for|sent|from\s+(?!you|u\b|y'?all))\b/.test(r)) continue;
      if (!EN_ABSOLUTE.test(rest) && EN_CARVE.test(r)) continue;
      return true;
    }
  }
  return enHostileMatch(view)?.level === 'confirmed';
}

/**
 * A hostile refusal of further contact, for the classification-level reading (multilingual-contact-revocation.js), so the
 * inbound webhook that writes the stop list and every isStopRequest gate read one class.
 * `level` 'confirmed' is an opt-out; 'uncertain' is never one (a possible opt-out: a person decides). A phrase said with
 * anything else that does not itself refuse contact is null: no reading.
 * @returns {{ level: 'confirmed'|'uncertain', language: 'Spanish'|'English', rule_id: string, span: string } | null}
 */
export function matchHostileRefusal(text) {
  const found = hostileReadings(text);
  return found.find((h) => h.level === 'confirmed') ?? found.find((h) => h.level === 'uncertain') ?? null;
}

/** Is a hostile phrase said to us at all, whatever else is said? No reading by itself: only next to an agent's report. */
export const hasHostilePhrase = (text) => hostileReadings(text).length > 0;

function hostileReadings(text) {
  const es_view = spanishView(text);
  return es_view ? [esHostileMatch(es_view), enHostileMatch(enView(text))].filter(Boolean) : [];
}
