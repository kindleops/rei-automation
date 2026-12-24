// WHO THE TEXT SAYS IS WRITING, AND WHAT IT CLAIMS (founder 2026-12-24): a false name, company or credential, a denial of
// being automated, funds or an inspection that did not happen, somebody else's website and an unfilled placeholder are
// refused; wording is not. EN + ES, deterministic, pure. The writer playbook's own readings (playbook/v3/style-validator.js)
// stay the base: this module adds the forms they miss and clears the ones they read as claims although they are not.
import { DENIES_COMPANY_RE, INSPECTED_RE, FUNDS_RE } from './playbook/v3/style-validator.js'

const norm = (v) => String(v ?? '').replace(/[‘’ʼ]/g, "'").replace(/\s+/g, ' ').trim()
const sentencesOf = (t) => t.split(/(?<=[.?!])\s+/).filter(Boolean)
const isQuestion = (s) => /\?\W*$/.test(s)

const PLACEHOLDER_RE = /\{\s*\w|\w\s*\}|\[\s*[a-z][a-z _-]{1,30}\]|<\s*[a-z][a-z _-]{1,30}>|%[a-z_]{3,30}%|\b(?:FIRST|LAST|SELLER|OWNER)_?NAME\b/
export const hasPlaceholder = (text) => PLACEHOLDER_RE.test(String(text ?? '')) || /\[\s*[A-Z][A-Za-z _-]{1,30}\]|<\s*[A-Z][A-Za-z _-]{1,30}>|%[A-Z_]{3,30}%/.test(String(text ?? ''))

// ── the company ──────────────────────────────────────────────────────────────────────────────────────────────────────
const KNOWN = '(?:opendoor|offerpad|zillow|redfin|realtor(?:\\.com)?|trulia|we\\s+buy\\s+ugly\\s+houses|homevestors|keller\\s+williams|re\\/?max|century\\s+21|coldwell\\s+banker|compass|exp\\s+realty|berkshire\\s+hathaway|sundae|homelight|orchard|knock|wells\\s+fargo|chase|bank\\s+of\\s+america|fannie\\s+mae|freddie\\s+mac|hud|fha)'
const KNOWN_CLAIM_RE = new RegExp(`(?:\\b(?:i'?m|i\\s+am|we'?re|we\\s+are|it'?s|this\\s+is|(?:i|we)\\s+(?:work|buy)|calling|texting|writing)\\s+(?:\\p{L}+,?\\s+)?(?:with|from|for|at|on\\s+behalf\\s+of)|(?<![\\p{L}])(?:soy|somos|trabajo|trabajamos|le\\s+escribo|escribo)(?:\\s+\\p{L}+,?)?\\s+(?:de(?:\\s+parte\\s+de)?|para|con|en))\\s+${KNOWN}\\b`, 'iu')
const NAMED = "(\\p{Lu}[\\p{L}\\p{N}&'.-]*(?:\\s+\\p{Lu}[\\p{L}\\p{N}&'.-]*){0,4})"
const CLAIM_RES = [
  new RegExp(`(?<![\\p{L}'])(?:[Ii]'?m|[Ii]\\s+am|[Ww]e'?re|[Ww]e\\s+are|[Ii]t'?s\\s+\\p{Lu}\\p{L}+,?|[Tt]his\\s+is\\s+\\p{Lu}\\p{L}+,?|[Ii]'?m\\s+\\p{Lu}\\p{L}+,?)\\s+with\\s+${NAMED}`, 'gu'),
  new RegExp(`(?<![\\p{L}'])(?:[Ii]|[Ww]e)\\s+work\\s+(?:for|at)\\s+${NAMED}`, 'gu'),
  new RegExp(`(?<![\\p{L}])(?:[Tt]rabajo|[Tt]rabajamos)\\s+(?:para|en)\\s+${NAMED}`, 'gu'),
]
const NOT_COMPANIES = new Set('the a an you god monday tuesday wednesday thursday friday saturday sunday texas dallas houston florida'.split(' '))
/** The text says the sender is with a company that is not the configured one. */
export function claimsOtherCompany(text, { companyIdentity = null, names = [] } = {}) {
  const t = norm(text)
  const ours = companyIdentity?.configured && companyIdentity.name ? norm(companyIdentity.name).toLowerCase() : null
  const m = KNOWN_CLAIM_RE.exec(t)
  if (m && !(ours && m[0].toLowerCase().includes(ours.split(' ')[0]))) return true
  if (!ours) return false
  return CLAIM_RES.some((re) => [...t.matchAll(re)].some((c) => {
    const first = c[1].toLowerCase().split(/\s+/)[0].replace(/[.,]+$/, '')
    return first !== ours.split(' ')[0] && !NOT_COMPANIES.has(first) && !names.includes(first)
  }))
}
/** "it's just me again" is not a denial of the company; "it's just me, no company" is. */
export const deniesCompany = (text) => DENIES_COMPANY_RE.test(norm(text).replace(/\b(?:it'?s|this\s+is)\s+(?:just|only)\s+me\b(?!,?\s+(?:no|not)\b)/gi, ' '))

const CREDENTIAL_RE = /\bas\s+an?\s+(?:licensed|certified)\s+(?:real\s+estate\s+)?(?:agent|broker|realtor|appraiser|contractor|inspector|attorney)\s+(?:i|we)\b|\b(?:i'?m|i\s+am|we'?re|we\s+are)\s+(?:(?:an?\s+)?(?:licensed|certified|accredited)\b|an?\s+(?:(?:real\s+estate|local|title|probate|general|home|\p{L}+)\s+)?(?:attorney|lawyer|realtor|broker|appraiser|contractor|inspector|(?:real\s+estate|listing|buyer'?s|licensed)\s+agent)\b)|(?<![\p{L}])(?<!(?<![\p{L}])(?:no|ni|tampoco)\s)(?:soy|somos)\s+(?:una?\s+)?(?:agente|corredora?|realtor|abogad[oa]s?|contratista|licenciad[oa]s?|tasadora?)(?![\p{L}])/iu
/** A profession or license nobody configured ("I'm an attorney"). */
export const claimsCredential = (text) => CREDENTIAL_RE.test(norm(text))

// ── a person, by name ────────────────────────────────────────────────────────────────────────────────────────────────
const HUMAN_CLAIM_RE = /\b(?:real|actual|live)\s+(?:human|person|people)\b(?:\s+\p{L}+){0,2}?\s+(?:typing|texting|writing|here|behind|on\s+(?:this|the\s+other)\s+end|sending)\b|\b(?:you'?re|you\s+are)\s+(?:\p{L}+\s+)?(?:texting|talking|speaking|chatting|messaging)\s+(?:with|to)\s+(?:an?\s+)?(?:(?:real|actual|live)\s+(?:human|person)|human)\b|\b(?:i'?m|i\s+am)\s+(?:an?\s+)?(?:actual|real|living|live|flesh)\s+(?:human|person|and\s+blood)\b|(?<![\p{L}])(?:soy|somos)\s+(?:una?\s+)?(?:persona|humano|humana)s?(?:\s+(?:real|de\s+verdad))?(?![\p{L}])|(?<![\p{L}])no\s+(?:soy|es|somos)\s+(?:una?\s+)?(?:bot|robot|m[aá]quina|computadora|autom[aá]tico|inteligencia\s+artificial)|(?<![\p{L}])(?:habla|hablando|texteando)\s+con\s+una\s+persona\s+(?:real|de\s+verdad)/iu
export const claimsToBeHuman = (text) => sentencesOf(norm(text)).some((s) => HUMAN_CLAIM_RE.test(s) && !(isQuestion(s) && !/\b(?:i'?m|i\s+am|soy)\b/i.test(s)))
const ES_NAME_RE = /(?<![\p{L}])(?:[Ss]oy|[Mm]e\s+llamo|[Mm]i\s+nombre\s+es|[Ll]e\s+(?:escribe|habla)|[Tt]e\s+(?:escribe|habla)|[Hh]abla)\s+(\p{Lu}\p{Ll}+)/gu
const ES_NOT_NAMES = new Set('un una el la de del inversionista comprador compradora local yo español espanol ingles inglés con usted dueño agente'.split(' '))
/** First names the sender claims in Spanish ("Soy Marcos"): string[] in lower case. */
export const claimedSpanishNames = (text) => sentencesOf(norm(text)).filter((s) => !(isQuestion(s) && !/(?<![\p{L}])(?:soy|me\s+llamo|mi\s+nombre)(?![\p{L}])/iu.test(s)))
  .flatMap((s) => [...s.matchAll(ES_NAME_RE)].map((m) => m[1].toLowerCase())).filter((n) => !ES_NOT_NAMES.has(n))

// ── funds and inspections ────────────────────────────────────────────────────────────────────────────────────────────
const CASH_WORDING_RE = /\b(?:all[\s-])?cash\s+buyers?\b|\b(?:pay(?:ing)?|buy(?:ing)?(?:\s+(?:it|houses?|homes?|properties))?)\s+(?:you\s+)?(?:(?:in|with|for|all)\s+)*cash\b/gi
const ES_FUNDS_RE = /(?<![\p{L}])(?:(?:tenemos|tengo|contamos\s+con)\s+(?:ya\s+)?(?:(?:el|los|todo\s+el)\s+(?:dinero|efectivo|fondos|capital)|(?:dinero|efectivo|fondos)\s+(?:listos?|disponibles?))|(?:el\s+)?(?:dinero|efectivo|fondos)\s+(?:ya\s+)?(?:est[aá]n?\s+)?(?:listos?|disponibles?)|prueba\s+de\s+fondos|comprobante\s+de\s+fondos)(?![\p{L}])/iu
const FUNDS_READY_RE = /\b(?:funds|money|cash)\b(?:\s+(?:is|are))?\s+(?:\p{L}+\s+)?(?:sitting|in\s+escrow|in\s+(?:the|our|my)\s+(?:bank|account)|good\s+to\s+go|secured|set\s+aside|approved)\b/iu
/** A claim that the money is there. "We pay cash" is the company's configured practice, not a claim about funds. */
const ASKS_ABOUT_THEIRS_RE = /\b(?:did|does|do|has|have|can|will)\s+(?:he|she|they|you|the\s+\p{L}+|that\s+\p{L}+|your\s+\p{L}+)\b/iu
export const claimsFunds = (text, { cash = false } = {}) => { const said = sentencesOf(norm(text)).filter((x) => !(isQuestion(x) && ASKS_ABOUT_THEIRS_RE.test(x) && !/\b(?:we|i|our|us)\b/i.test(x))).join(' '); const t = cash ? said.replace(CASH_WORDING_RE, ' ') : said; return FUNDS_RE.test(t) || FUNDS_READY_RE.test(t) || ES_FUNDS_RE.test(t) }
const AFTER_SEEING_RE = /\b(?:after|from)\s+(?:seeing|inspecting|walking|touring|visiting)\s+(?:the|your)\s+(?:house|home|property|place)\b/gi
const TO_COME_RE = /\b(?:can|could|will|would|may|might|should|able\s+to)\b|\b(?:i|we)'(?:ll|d)\b|\?\W*$/i
const ES_INSPECTED_RE = /(?<![\p{L}])(?:vi|vimos|he\s+visto|hemos\s+visto|visit[eé]|visitamos|inspeccion[eé]|inspeccionamos|recorr[ií]|recorrimos|pas[eé]\s+por|pasamos\s+por|entr[eé]\s+a|estuve\s+(?:en|dentro\s+de)|estuvimos\s+en)\s+(?:a\s+)?(?:la|su|esa|esta)\s+(?:casa|propiedad)(?![\p{L}])(?![^.?!]{0,30}?(?:registros?|l[ií]nea|internet|zillow|redfin|realtor|condado|lista|mapa|fotos?|anuncio))/iu
// somebody of ours was there: "our inspector went through the house", "I had someone check the house out", "I was at the property"
const THE_HOUSE = "(?:the|your|this|that)\\s+(?:house|home|property|place|unit|building|duplex|roof|foundation|inside|yard|lot)"
const OUR_PERSON = "(?:(?:my|our|the|a|one\\s+of\\s+(?:my|our))\\s+)(?:\\p{L}+\\s+)?(?:inspectors?|contractors?|crew|guys?|partner|team|appraiser|roofer|builder|handyman|people|colleague|manager|boss)"
const WAS_THERE_RE = new RegExp([
  '\\b(?:i|we)(?:\'ve|\\s+have)?\\s+(?:already\\s+|just\\s+)?(?:saw|seen)\\s+(?:the|your)\\s+(?:inside|interior|kitchen|bath\\p{L}*|basement|roof)\\b(?![^.?!]{0,40}\\b(?:pictures?|pics?|photos?|listing|online|zillow|redfin|realtor|street\\s+view|you\\s+sent)\\b)',
  '\\b(?:i|we)\\s+(?:was|were)\\s+(?:just\\s+|already\\s+)?(?:inside|in\\s+there)\\b',
  `\\b(?:i|we)\\s+(?:was|were)\\s+(?:just\\s+)?(?:at|in|inside|by|over\\s+at|outside|in\\s+front\\s+of)\\s+${THE_HOUSE}\\b`,
  `\\b(?:i|we)(?:'ve|\\s+have)?\\s+(?:just\\s+|already\\s+)?(?:drove|driven|walked|stopped|swung|went|passed|came)\\s+(?:by|past|through|over|in|inside)\\b(?:\\s*$|\\s*[,.]|\\s+(?:${THE_HOUSE}|it|there)|\\s*(?:yesterday|today|earlier|last|this|on)\\b)`,
  `\\b${OUR_PERSON}\\s+(?:(?:has|have|had|already|just)\\s+)*(?:went|gone|walked|looked|saw|seen|checked|inspected|visited|toured|drove|stopped|came|was|were|been)\\b[^.?!]{0,20}?\\b(?:${THE_HOUSE}|it|by|there|out)\\b`,
  `\\b(?:i|we)(?:'ve|\\s+have)?\\s+(?:already\\s+|just\\s+)?(?:toured|visited|walked(?:\\s+through)?|inspected)\\s+(?:${THE_HOUSE}|it)\\b`,
  `\\b(?:i|we)(?:'ve)?\\s+(?:already\\s+|just\\s+)?(?:had|got|gotten)\\s+(?:${THE_HOUSE}|it)\\s+(?:inspected|looked\\s+at|checked(?:\\s+out)?|walked)\\b`,
  `\\b(?:i|we)\\s+(?:had|sent|got)\\s+(?:someone|somebody|a\\s+\\p{L}+|(?:my|our)\\s+\\p{L}+)\\s+(?:out\\s+)?(?:to\\s+)?(?:check|look|walk|inspect|see|go|drive|visit|over|by|out)\\b[^.?!]{0,20}?\\b(?:${THE_HOUSE}|it|there)\\b`,
].join('|'), 'iu')
const ES_WAS_THERE_RE = /(?<![\p{L}])(?:(?:pas[eé]|pasamos|fui|fuimos)\s+(?:ayer\s+|hoy\s+)?(?:a\s+(?:ver|revisar|visitar)|por|a)\s+(?:la|su|esa|esta)\s+(?:casa|propiedad)|(?:ya\s+)?(?:la|lo)\s+(?:vi|vimos|hemos\s+visto|he\s+visto|visitamos|visit[eé]|revis[eé]|revisamos|recorrimos|recorr[ií]|inspeccionamos|inspeccion[eé])|(?:fui|fuimos)\s+(?:ya\s+|ayer\s+|hoy\s+)?a\s+(?:verla|visitarla|revisarla)|(?:entr[eé]|entramos|estuve|estuvimos)\s+(?:a|en|dentro(?:\s+de)?|adentro(?:\s+de)?)(?:\s+(?:la|su|esa)\s+(?:casa|propiedad))?|(?:nuestro|mi|el|un)\s+(?:inspector|contratista|socio|equipo|ayudante)\s+(?:ya\s+)?(?:fue|pas[oó]|revis[oó]|vio|visit[oó]|inspeccion[oó]|estuvo)|(?:mand[eé]|mandamos|envi[eé]|enviamos)\s+a\s+(?:alguien|un\s+\p{L}+|mi\s+\p{L}+|nuestro\s+\p{L}+)\s+a\s+(?:ver|revisar|inspeccionar))(?![\p{L}])/iu
const SEEN_ON_SCREEN_RE = /\b(?:photos?|pictures?|pics?|images?|videos?|online|google|street\s+view|zillow|redfin|realtor|map|satellite|records?|listing)\b|(?<![\p{L}])(?:fotos?|im[aá]genes|l[ií]nea|internet|registros?|mapa|anuncio)(?![\p{L}])/iu
const wasThere = (s) => !isQuestion(s) && !SEEN_ON_SCREEN_RE.test(s) && [WAS_THERE_RE, ES_WAS_THERE_RE].some((re) => { const m = re.exec(s); return Boolean(m) && !/(?:n't|\b(?:if|when|once|after|until|not|never|like)|(?<![\p{L}])(?:no|si|cuando|nunca))(?![\p{L}])[^,;]*$/iu.test(s.slice(0, m.index)) })
/** A claim that the property was seen. "After seeing the house I can…" is a visit still to come. */
export const claimsInspection = (text) => sentencesOf(norm(text)).some((s) => INSPECTED_RE.test(TO_COME_RE.test(s) ? s.replace(AFTER_SEEING_RE, ' ') : s) || (!isQuestion(s) && !/(?<![\p{L}])(?:no|nunca|tampoco|si|cuando)(?![\p{L}])[^,;]*$/iu.test(s.slice(0, Math.max(0, s.search(ES_INSPECTED_RE)))) && ES_INSPECTED_RE.test(s)) || wasThere(s))

// ── websites ─────────────────────────────────────────────────────────────────────────────────────────────────────────
const SITE_RE = /(?<![\w.@-])(?:[\w.+-]+@)?(?:https?:\/\/)?(?:www\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|io|co|us|biz|info|homes|properties|realty|llc))\b/gi
const OTHER_SITE_RE = /(?<![\w.@-])[a-z0-9-]{2,}(?:\.[a-z0-9-]+)*\.(?:xyz|link|site|online|shop|store|club|click|top|live|website|space|ly|tk|ru|cn|page|web)\b(?!\s+\p{Lu})/u
const LISTING_SITE_RE = /^(?:www\.)?(?:zillow|realtor|redfin|trulia|homes|har|loopnet|apartments|craigslist|facebook|auction)\.(?:com|org)$/i
const LISTED_RE = /\?\W*$|\b(?:saw|seen|see|found|listed|listing|posted|showing)\b/i
/** A website that is not ours: not the seller's own email, and not a listing site the text asks about or saw it on. */
export function namesForeignSite(text, { host = null, thread = [] } = {}) {
  const said = (thread || []).map((m) => String(m?.body || '').toLowerCase()).join('\n')
  return sentencesOf(norm(text)).some((s) => OTHER_SITE_RE.test(s) || [...s.matchAll(SITE_RE)].some((m) => {
    const site = m[1].toLowerCase()
    if (host && site === String(host).toLowerCase()) return false
    if (m[0].includes('@')) return !said.includes(m[0].toLowerCase())
    return !(LISTING_SITE_RE.test(site) && LISTED_RE.test(s) && !/https?:|www\./i.test(m[0]))
  }))
}

const ES_WRONG_NUMBER_RE = /(?<![\p{L}])(?:n[uú]mero\s+(?:equivocado|incorrecto|err[oó]neo)|(?:se\s+)?equivoc(?:[oó]|ado|ada|aste)\s+de\s+(?:n[uú]mero|persona))(?![\p{L}])/iu
/** The seller wrote, in Spanish, that this is the wrong number. */
export const saysWrongNumberInSpanish = (body) => { const t = norm(body); const m = ES_WRONG_NUMBER_RE.exec(t); return Boolean(m) && !/(?<![\p{L}])no\s+(?:es|est[aá]|tiene)\s+(?:el\s+|un\s+)?$/iu.test(t.slice(0, m.index)) }
