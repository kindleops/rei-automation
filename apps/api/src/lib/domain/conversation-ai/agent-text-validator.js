// THE AGENT-TEXT VALIDATOR (Action Gateway queue_agent_text, link #32). Deterministic, pure, NO model: LeadCommand
// judges the EXACT text an Agntei AI employee composed — it never rewrites, repairs or regenerates it. The gateway runs
// it at request time and LeadCommand's worker again at execution, on fresh reads; any reason refuses the text, and every
// refusal names its rules.
//
// What it applies (the compliance and safety rules; LeadCommand's own playbook STYLE preferences — sentence count,
// filler, flattery, emoji, stock openers — are the writer's business and are not imposed on the agent's voice):
//   length          1–320 characters (the ledger's bound)
//   transport       THE transport's content rules (domain/messaging/transport-content-rules.js, profile 'agent_text'):
//                   no unresolved placeholder, never empty — the same rules the queue runner and the TextGrid client
//                   apply to a verified agent text, so a text that passes here is never refused at transport
//   dashes          no em / en dash (the ledger's CHECK)
//   the shared outbound validator (outbound-validator.js#validateOutbound) over the thread's canonical fact ledger:
//                   no human claim / automation denial, no invented backstory, credentials, inspections, funds, sent
//                   email; no no-contact promise; no call / visit promise; at most ONE question; no question already
//                   answered / asked again the same way; no link / website unless the policy allows links; no
//                   unsupported "you said" / "thanks for confirming"; no price approval; no company claim that is not
//                   the configured company; names only the author's own name or the thread's established persona
//   writer safety   (writer-safety.js#validateWriterSafety): no text to a non-owner contact; no question about a
//                   third-party owner; no acknowledgement of a reply the seller never sent; no stale seller time; no
//                   human-review claim / persona descriptor the company identity does not configure
//   identity        the seller asked whether this is a bot / a person (in the messages since our last text): the text
//                   MUST disclose the AI assistant (an honest disclosure is never refused)
//   money           no amount / price / offer figure unless a LIVE negotiation send authorization of this lead's
//                   thread + property permits exactly that ONE amount (≤ its ceiling): else MONEY_NOT_AUTHORIZED
//   the inbound     the latest seller message is a STOP in any language ⇒ STOP_REQUESTED; the thread's seller said wrong
//                   number / not the owner ⇒ CONTACT_NOT_PERMITTED
//   language        the seller's language (from their own words) and the text's must be enabled languages
//   asset words     the words must fit the property's canonical asset group (the transport's final asset guard)
import { validateOutbound, askedInOpenBurst, AUTOMATION_DISCLOSURE_RE, validateWriterSafety } from './outbound-validator.js'
import { buildCanonicalLedger } from './fact-ledger.js'
import { moneyMentions } from './validator.js'
import { asksRentOrIncome, NOT_RENT_RE } from '../classification/last-question.js'
import { claimedNames } from './playbook/v3/style-validator.js'
import { isStopRequest } from './stop-request.js'
import { conditionGroundingReasons, conditionEvidenceOf, conditionFamiliesIn } from './condition-grounding.js'
import { replyLanguageOf } from './send-policy.js'
import { NO_COMPANY_IDENTITY } from './company-identity.js'
import { transportContentReasons } from '@/lib/domain/messaging/transport-content-rules.js'
import { isTemplateCompatibleWithProperty, canonicalPropertyGroupOf } from '@/lib/domain/templates/template-asset-compatibility.js'

export const AGENT_TEXT_VALIDATOR_VERSION = 'agent-text-validator.v1'
export const AGENT_TEXT_MAX_CHARS = 320
const NOT_A_MESSAGE_RE = /^(test(ing)?|placeholder|sample|lorem ipsum.*|ignore( this| me)?|n\/?a|tbd|todo|draft|x+|null|undefined)[.!]?$/i
const IMPLIED_COMMITMENT_RE = /\b(?:once|when|after|if)\s+(?:there'?s|there\s+is|we\s+(?:have|make|send|put\s+together)|you\s+(?:get|receive|have))\s+(?:an?\s+|our\s+)?offer\b|\b(?:our|the)\s+team\s+(?:would|will|has\s+to|needs\s+to|can|could|is\s+going\s+to|must)\s+(?:review|go\s+over|look\s+(?:at|over)|check|assess|evaluate|call|reach\s+out|follow\s+up|put\s+together|make)\b|\b(?:someone|a\s+person|one\s+of\s+us)\s+(?:from|on|at)\s+(?:our|the)\s+team\s+(?:will|can|could|would)\b|\bI'?ll\s+have\s+someone\s+(?:call|reach|contact|text)\b|\b(?:we'?ll|we\s+will|I'?ll|I\s+will)\s+(?:send|make|put\s+together|get\s+you)\s+(?:you\s+)?an?\s+offer\b/i
// handing the seller to a person ("passing your request to a person on the team", "I'll let the team know"): a follow-up
// by someone else is implied, which no agent may promise
const HANDOFF_RE = /\b(?:pass(?:ing)?|forward(?:ing)?|hand(?:ing)?|send(?:ing)?|flag(?:ging)?|relay(?:ing)?|escalat(?:e|ing)|refer(?:ring)?|bring(?:ing)?|loop(?:ing)?)\b[^.?!]{0,50}?\b(?:to|in|with)\s+(?:a\s+(?:real\s+|live\s+)?(?:person|human|colleague|manager|teammate|team\s+member|specialist|rep(?:resentative)?)|someone|somebody|(?:our|my|the)\s+(?:team|office|staff|manager|colleagues?|acquisitions\s+team))\b|\b(?:let|tell|inform|notify)\s+(?:(?:our|my|the)\s+(?:team|office|staff|manager)|someone|a\s+(?:person|colleague|manager))\s+know\b/i
// an offer, a number or a date that is "not ready yet / right now": one is implied to follow
const FORTHCOMING_RE = /\b(?:can'?t|cannot|can\s+not|don'?t|do\s+not|won'?t|not\s+able\s+to|unable\s+to|not\s+ready\s+to|no|not)\b[^.?!]{0,40}?\b(?:offers?|numbers?|price|figures?|quotes?|estimates?|valuations?|closing\s+dates?|dates?)\b[^.?!]{0,30}?\b(?:yet|right\s+now|at\s+the\s+moment|at\s+this\s+(?:point|time|stage)|for\s+now|just\s+now|until)\b|\b(?:offers?|numbers?|price|quotes?)\s+(?:is|are|will\s+be|should\s+be)\s+(?:coming|on\s+(?:its|the)\s+way|in\s+the\s+works|being\s+(?:prepared|worked\s+on))\b/i
// the company's offer, price, numbers, terms or dates, discussed at all (even "I can't give you a number", "not in this
// chat", "not myself"): without negotiation authority every such sentence implies one may come, so none is written.
// A QUESTION about the seller's own price or other offers stays allowed ("Do you have a price in mind?").
const OFFER_TERMS_RE = /\b(?:offers?|(?<!\b(?:phone|this|that|best|right|wrong|your|cell|text|contact|good)\s)numbers?|price|pricing|ballpark|figures?|quotes?|estimates?|valuations?|apprais\w+|closing\s+(?:dates?|costs?|timeline)|close\s+(?:date|by|on|before|in|within|quickly|fast)|terms|fees?|commissions?|moving\s+costs?|earnest|contracts?|in\s+writing)\b/i
// Spanish (founder 2026-12-20: EN + ES): the company's offer, price, figures, terms, closing, deposit or contract. "su
// número" / "número de teléfono" is a phone number, not a figure.
const OFFER_TERMS_ES_RE = /(?:^|[^\p{L}])(?:ofertas?|ofrec\p{L}*|ofrezc\p{L}*|precios?|cifras?|(?<!(?:su|tu|mi|el|este|ese)\s)n[uú]meros?(?!\s+(?:de\s+)?(?:tel[eé]fono|celular|contacto|equivocado))|cotizaci[oó]n(?:es)?|t[eé]rminos|fechas?\s+de\s+cierre|(?:costos?|gastos)\s+de\s+cierre|comisi[oó]n(?:es)?|contratos?|dep[oó]sitos?|arras|por\s+escrito)(?![\p{L}])/iu
const FIRST_PERSON_RE = /\b(?:I|I'?m|I'?d|I'?ll|me|my|we|we'?re|we'?d|we'?ll|us|our)\b/i
const FIRST_PERSON_ES_RE = /(?:^|[^\p{L}])(?:yo|me|mi|mis|nosotros|nos|nuestr[oa]s?|puedo|podemos|podr[ií]amos|ofrecemos|ofrezco|pagamos|pagar[ií]amos|damos|dar[ií]amos|hacemos|har[ií]amos|cerramos|cerrar[ií]amos|tenemos|tengo|le\s+puedo|les?\s+podemos)(?![\p{L}])/iu
// QUALIFICATION is not an offer (founder 2026-12-20): asking for the facts we need to "finish the numbers", the "total
// rent", "what it brings in", the rent / expense / tax / payoff figures, the tenants' lease terms. Removed from a QUESTION
// or a request before the offer / terms reading, so every other offer or terms word in the sentence still counts ("Can
// you share the rents so I can send you an offer?" is still refused). A statement ("I'll finish the numbers and get back
// to you") is never carved out: it implies an offer will follow.
const QUALIFICATION_PHRASES = [
  /\b(?:finish|run|crunch|work\s+(?:out|up|through)|put\s+together|check|go\s+over|look\s+(?:at|over)|double[-\s]check|figure\s+out|get|have|tighten\s+up|complete|firm\s+up|update)\s+(?:the|my|our|some|a\s+few)\s+(?:numbers|math|figures)\b/gi,
  /\b(?:rent|rents|rental|income|expense|expenses|tax|taxes|utility|utilities|insurance|mortgage|payoff|repair|repairs|hoa|operating)\s+(?:numbers?|figures?|estimates?|amounts?)\b/gi,
  /\b(?:numbers?|figures?)\s+(?:on|for)\s+(?:the\s+|your\s+)?(?:rents?|income|expenses|repairs|taxes|mortgage|utilities|insurance)\b/gi,
  /\b(?:lease|rental|tenant'?s?)\s+terms\b/gi,
  /\b(?:terminar|revisar|hacer|sacar|completar|cuadrar)\s+(?:los|mis|nuestros|unos)\s+(?:n[uú]meros|c[aá]lculos|cifras)/giu,
  /(?:n[uú]meros|cifras)\s+de\s+(?:la\s+|las\s+|los\s+)?(?:renta|rentas|alquiler(?:es)?|ingresos|gastos|impuestos|reparaciones|hipoteca)/giu,
  /t[eé]rminos\s+del\s+(?:arrendamiento|alquiler)|contratos?\s+de\s+(?:renta|alquiler|arrendamiento)/giu,
]
const REQUEST_RE = /\?\s*$|^\s*(?:(?:can|could|would|will)\s+you|please|mind\s+(?:sharing|sending|telling)|any\s+chance\s+you|¿?\s*(?:me\s+)?(?:puede|podr[ií]a|pudiera)s?\b|por\s+favor)/iu
const isOfferTermsSentence = (sentence) => {
  const scoped = REQUEST_RE.test(sentence) ? QUALIFICATION_PHRASES.reduce((x, re) => x.replace(re, ' '), sentence) : sentence
  const en = OFFER_TERMS_RE.test(scoped)
  const es = OFFER_TERMS_ES_RE.test(scoped)
  if (!en && !es) return false
  // a QUESTION about the seller's own price / other offers stays allowed; ours (first person) never
  return !/\?\s*$/.test(scoped) || FIRST_PERSON_RE.test(scoped) || FIRST_PERSON_ES_RE.test(scoped)
}
export function offerTermsSentences(t) {
  return t.split(/(?<=[.?!])\s+/).filter(isOfferTermsSentence)
}

// THE SELLER'S OWN FIGURE, echoed in a rent / income question or confirmation ("So $3,700 a month in total?"): not our
// price. Only when every amount in the sentence is a number the seller wrote, the sentence is about rent / income, and
// nothing in it is ours to pay or offer.
const RENT_CUE_RE = /\b(?:a|per|each|every)\s+month\b|\/\s*mo\b|\bmonthly\b|\brents?\b|\brental\b|\bincome\b|\bbring(?:s|ing)?\s+in\b|\bal\s+mes\b|\bpor\s+mes\b|\bmensual(?:es)?\b|\brentas?\b|\balquiler(?:es)?\b|\bingresos?\b/i
const OURS_TO_PAY_RE = /\b(?:we|I|us|our)\b[^.?!]{0,40}\b(?:pay|offer|give|do|cover|purchase|buy|lease|rent\s+it)\b|(?:^|[^\p{L}])(?:pagamos|pagar[ií]amos|ofrecemos|ofrezco|damos|dar[ií]amos)(?![\p{L}])/iu
// Independent review (2026-12-20, REQUEST CHANGES): an echo is ONLY a QUESTION, and only of figures the seller wrote as
// RENT / INCOME (a clause of theirs naming rent / income, or a bare answer to our own rent / income question) inside a
// monthly-rent band. A seller PRICE figure ("I want 85000 for it") is never an echo, a statement never is.
export const MONTHLY_RENT_BAND_MAX = 25000
const SELLER_PRICE_CUE_RE = /\b(?:want|wants|wanted|asking|ask|sell|selling|sale|take|price|priced|for\s+it|for\s+the\s+(?:house|property|place)|offer|owe|payoff|mortgage|quiero|pido|vender|venta|precio|debo)\b/i
const toAmount = (r) => { const k = /k$/i.test(r.trim()); const n = Number(r.replace(/[$,k\s]/gi, '')); return Math.round(k ? n * 1000 : n) }
function rentFiguresOf(thread) {
  const out = new Set()
  thread.forEach((m, i) => {
    if (m?.direction !== 'inbound') return
    const body = String(m.body || '')
    const prevOut = [...thread.slice(0, i)].reverse().find((x) => x?.direction === 'outbound')
    const answersRentQuestion = prevOut ? asksRentOrIncome(prevOut.body) : false
    // clause by clause: "Rent is 900 a month and I want 85000 for it" → 900 (rent), never 85000 (price)
    for (const clause of body.split(/[.;!?\n]+|,|\band\b|\bbut\b|\by\b|\bpero\b/i)) {
      const nums = (clause.match(/\$?\s*[0-9][0-9,]*(?:\.[0-9]+)?\s*k?\b/gi) || []).map(toAmount).filter((n) => n > 0)
      if (!nums.length || SELLER_PRICE_CUE_RE.test(clause)) continue
      const bareAnswer = answersRentQuestion && /^\s*(?:about|around|like|maybe|unos|como)?\s*\$?\s*[0-9][0-9,]*(?:\.[0-9]+)?\s*k?\s*(?:a\s+month|per\s+month|\/\s*mo|monthly|total|altogether|al\s+mes|por\s+mes)?\s*$/i.test(clause)
      if (!(RENT_CUE_RE.test(clause) || bareAnswer)) continue
      for (const n of nums) if (n <= MONTHLY_RENT_BAND_MAX) out.add(n)
    }
  })
  return out
}
function sentenceAmounts(sentence) {
  return [...new Set(moneyMentions(sentence).map((m) => Math.round(Number(m.amount) || 0)).filter((n) => n > 0)
    .concat((sentence.match(/\$\s?[0-9][0-9,]*(?:\.[0-9]+)?|\b[0-9]{1,3}(?:,[0-9]{3})+\b|\b[0-9]{2,3}\s?k\b|\b[0-9]{4,7}\b/gi) || []).map(toAmount)).filter((n) => n > 0))]
}
// Re-review 2026-12-20: an echo is one of a WHITELIST of CONFIRMATION shapes only — anything else with a figure (a
// "Would $900 a month work?", "How about $900 a month on terms?", "Could you do $900 a month?") is a PROPOSAL and needs a
// permit. EN: "Is that $X a month (for both units / in total)?", "So $X a month (in total / altogether / combined)(, right)?",
// "That's $X a month?"; ES: "¿Eso es $X al mes (en total)?", "¿Entonces $X al mes (en total)?", "¿Son $X al mes (en total)?".
const ECHO_AMOUNT = String.raw`(?:about\s+|around\s+|unos\s+|como\s+)?\$?\s*[0-9][0-9,]*(?:\.[0-9]{1,2})?\s*k?`
const ECHO_MONTH = String.raw`(?:a|per|each)\s+month|\/\s*mo(?:nth)?|monthly`
const ECHO_MONTH_ES = String.raw`al\s+mes|por\s+mes|mensuales?`
const ECHO_TAIL = String.raw`(?:\s+(?:in\s+total|total|altogether|all\s+together|combined|in\s+rent|of\s+rent|for\s+(?:both|all|the)\s+(?:\w+\s+)?(?:units?|doors|apartments|sides)))*`
const ECHO_TAIL_ES = String.raw`(?:\s+(?:en\s+total|de\s+renta|por\s+(?:las|los)\s+(?:dos|tres|cuatro)\s+(?:unidades|apartamentos)))*`
const LEAD_IN = String.raw`^\s*(?:(?:ok(?:ay)?|got\s+it|thanks|thank\s+you|great|perfect|understood|gracias|perfecto|entendido)[^.?!]{0,20}?[,.!]?\s+)?`
const ECHO_SHAPES = [
  new RegExp(`${LEAD_IN}is\\s+that\\s+${ECHO_AMOUNT}\\s+(?:${ECHO_MONTH})${ECHO_TAIL}\\s*\\?\\s*$`, 'i'),
  new RegExp(`${LEAD_IN}so\\s+${ECHO_AMOUNT}\\s+(?:${ECHO_MONTH})${ECHO_TAIL}(?:\\s*,?\\s*right)?\\s*\\?\\s*$`, 'i'),
  new RegExp(`${LEAD_IN}that'?s\\s+${ECHO_AMOUNT}\\s+(?:${ECHO_MONTH})${ECHO_TAIL}(?:\\s*,?\\s*right)?\\s*\\?\\s*$`, 'i'),
  new RegExp(`${LEAD_IN}¿?\\s*(?:eso\\s+es|entonces|son|serían|serian)\\s+${ECHO_AMOUNT}\\s+(?:${ECHO_MONTH_ES})${ECHO_TAIL_ES}(?:\\s*,?\\s*(?:verdad|correcto|cierto))?\\s*\\?\\s*$`, 'iu'),
]
export const isConfirmationEchoShape = (sentence) => ECHO_SHAPES.some((re) => re.test(String(sentence || '')))
/** The text without the CONFIRMATION questions that only echo the seller's own rent / income figures (monthly band). */
export function withoutSellerFigureEchoes(t, thread) {
  const theirs = rentFiguresOf(thread)
  if (!theirs.size) return t
  return t.split(/(?<=[.?!])\s+/).filter((sentence) => {
    const amounts = sentenceAmounts(sentence)
    const echo = isConfirmationEchoShape(sentence) && amounts.length > 0 && amounts.every((n) => n <= MONTHLY_RENT_BAND_MAX && theirs.has(n))
      && !NOT_RENT_RE.test(sentence) && !OURS_TO_PAY_RE.test(sentence) && !isOfferTermsSentence(sentence)
    return !echo
  }).join(' ')
}

// MINTED TERMS (founder 2026-12-20 standing offer authority): a permit minted under the owner's standing negotiation
// policy carries the EXACT decision (amount, structure, closing days, earnest money, as-is, closing costs, inspection
// period, assignability). Every figure and term the text states must be exactly that decision; binding language
// (a guarantee, a binding commitment) is outside the policy whatever the permit says.
const CLOSE_DAYS_RE = /\b(?:close|closing|cerrar|cierre)\b[^.?!]{0,25}?\b(?:in|within|by|en|dentro\s+de)\s+(?:about\s+|unos\s+)?([0-9]{1,3})\s*(days?|d[ií]as?|weeks?|semanas?)\b|\b([0-9]{1,3})[-\s]*(day|d[ií]a)s?\s+(?:close|closing|cierre)\b/giu
const INSPECTION_RE = /\b([0-9]{1,3})[-\s]*(?:business[-\s]*|h[aá]biles\s+)?(?:days?|d[ií]as?)(?:\s+h[aá]biles)?\s+(?:of\s+|for\s+|de\s+|para\s+)?(?:an?\s+|la\s+)?(?:inspection|due\s+diligence|inspecci[oó]n)|\b(?:inspection|due\s+diligence|inspecci[oó]n)(?:\s+period)?\s+(?:of|de)\s+([0-9]{1,3})\s+(?:business\s+)?(?:days?|d[ií]as?)/giu
const EMD_CUE_RE = /\b(?:earnest|deposit|emd|dep[oó]sito|arras)\b/iu
const AS_IS_RE = /\bas[-\s]is\b|\btal\s+(?:como|cual)\s+est[aá]\b/iu
const BUYER_COSTS_RE = /\b(?:we|I)\s+(?:will\s+|would\s+|can\s+|'ll\s+)?(?:cover|pay|take\s+care\s+of)\s+(?:all\s+)?(?:the\s+|your\s+)?(?:normal\s+|standard\s+)?closing\s+costs\b|\bno\s+closing\s+costs\b|\b(?:cubrimos|pagamos)\s+(?:todos\s+)?(?:los\s+)?(?:gastos|costos)\s+de\s+cierre\b/iu
const ASSIGN_RE = /\bassign(?:able|ment|ing)?\b|\bcesi[oó]n\b|\bceder\b/iu
const BINDING_RE = /(?<!\bnon[-\s]?)(?<!\bno\s)\bbinding\b|\bguarantee[ds]?\b|\bgarantiza\p{L}*|(?<!\bno\s)\bvinculante\b/iu
const MINTED_STILL_COMMITMENT_RE = /(?<!\bnon[-\s]?)\b(?:guarantee[ds]?|promise[ds]?|pre-?approved|proof\s+of\s+funds|binding|sign(?:ed|ing)?\s+(?:the|a|an)\s+(?:contract|agreement)|legally|attorney|lawyer|escrow)\b/i
const STRUCTURE_WORDS = [
  ['seller_finance', /\b(?:seller|owner)[-\s](?:financ\w*|carry|carried)\b|\bfinanciamiento\s+del\s+(?:vendedor|due[ñn]o)\b/iu],
  ['subject_to', /\bsubject[-\s]to\b/i],
  ['novation', /\bnovation\b|\bnovaci[oó]n\b/iu],
  ['lease_option', /\blease[-\s](?:option|purchase)\b|\brent[-\s]to[-\s]own\b/i],
  ['cash', /\b(?:all[-\s])?cash\b|\ben\s+efectivo\b|\bde\s+contado\b/iu],
]
const STRUCTURE_ALLOWS = { cash: ['cash'], seller_finance: ['seller_finance'], subject_to: ['subject_to'], novation: ['novation'], hybrid: ['cash', 'seller_finance', 'subject_to', 'novation'], development: ['cash', 'seller_finance'], portfolio: ['cash', 'seller_finance', 'subject_to', 'novation'] }
const daysOf = (n, unit) => (/^(?:weeks?|semanas?)$/i.test(unit || '') ? Number(n) * 7 : Number(n))
/** The minted decision's terms (null for a legacy operator permit: its ceiling rule applies unchanged). */
const mintedTerms = (moneyAuthority) => (moneyAuthority?.terms && Number(moneyAuthority.terms.offer_amount) > 0 ? moneyAuthority.terms : null)
/** Every figure and term the text states, against the minted decision: reasons[]. */
export function mintedTermsReasons(t, terms, amounts) {
  const r = []
  const offer = Math.round(Number(terms.offer_amount))
  const emd = terms.earnest_money != null ? Math.round(Number(terms.earnest_money)) : null
  for (const a of amounts) {
    if (a === offer) continue
    if (emd != null && a === emd && EMD_CUE_RE.test(t)) continue
    r.push('money:amount_not_the_authorized_amount')
    break
  }
  if (amounts.length && !amounts.includes(offer)) r.push('money:authorized_amount_not_stated')
  for (const m of t.matchAll(CLOSE_DAYS_RE)) {
    const d = m[1] != null ? daysOf(m[1], m[2]) : Number(m[3])
    if (!(Number(terms.closing_days) > 0) || d !== Number(terms.closing_days)) { r.push('terms:closing_days_not_authorized'); break }
  }
  for (const m of t.matchAll(INSPECTION_RE)) {
    const d = Number(m[1] ?? m[2])
    if (!(Number(terms.inspection_period_business_days) > 0) || d !== Number(terms.inspection_period_business_days)) { r.push('terms:inspection_period_not_authorized'); break }
  }
  if (EMD_CUE_RE.test(t) && emd == null) r.push('terms:earnest_money_not_authorized')
  if (AS_IS_RE.test(t) && terms.as_is !== true) r.push('terms:as_is_not_authorized')
  if (BUYER_COSTS_RE.test(t) && terms.closing_costs_paid_by !== 'buyer') r.push('terms:closing_costs_not_authorized')
  if (ASSIGN_RE.test(t) && terms.assignable !== true) r.push('terms:assignability_not_authorized')
  const allows = STRUCTURE_ALLOWS[String(terms.structure || 'cash')] || []
  for (const [k, re] of STRUCTURE_WORDS) if (re.test(t) && !allows.includes(k)) { r.push('terms:structure_not_authorized'); break }
  return r
}
// where the seller's number or details came from ("your number is linked to … in public property records", "we found
// you on a list"): an account of the company's data the record does not back; a person answers that question
const DATA_SOURCE_RE = /\b(?:your|this)\s+(?:number|phone|contact|info(?:rmation)?|details|name)\b[^.?!]{0,60}?\b(?:came|comes|is|was|were|are)\s+(?:from|linked|listed|tied|attached|associated|found|pulled|in|on)\b|\b(?:we|I)\s+(?:got|get|found|find|pulled|obtained|bought|purchased|sourced)\s+(?:your|this)\s+(?:number|phone|contact|info(?:rmation)?|details|name)\b|\b(?:public|property|county|tax|court|probate)\s+records?\b|\bskip[\s-]?trac\w*|\b(?:mailing|marketing|lead|data)\s+(?:list|provider|vendor|broker)s?\b/i
const CORRECTION_RE = /\b(sent (by|in) (mistake|error)|ignore (that|the|my) (last|previous|earlier) (text|message)|(last|previous) (text|message) was (a )?(mistake|wrong|an error)|sorry,? (wrong|that) (text|message))\b/i
const PRACTICE_CLAIMS = [
  ['as_is', /\b(as[- ]is|any condition|no repairs? (needed|required|on your (end|side))|(roof|repairs?|basement)[^.?!]{0,40}(wouldn'?t|won'?t|don'?t) need (fixing|to be fixed))\b/i],
  ['no_fees', /\bno (fees|commissions?|closing costs|realtor fees)\b/i],
  ['cash', /\b(all[- ]cash|cash (offer|buyer|purchase)|pay (in )?cash)\b/i],
  ['fast_close', /\bclose (in|within) (a few|\d+|one|two|three|seven|ten|fourteen) (days?|weeks?)\b|\b(fast|quick) clos(e|ing)\b/i],
  ['flexible_close', /\b(close|closing) on your (timeline|schedule)\b|\bwhenever (you'?re|you are) ready to close\b/i],
]

// LeadCommand's writer-playbook STYLE preferences (not compliance): never imposed on an agent's own voice
const STYLE_ONLY = new Set(['style:too_long', 'style:too_many_sentences', 'style:emoji', 'style:over_punctuation', 'style:shouting', 'style:flattery', 'style:filler', 'style:robotic_transition',
  'style:slang_or_textspeak', 'style:not_american_english', 'style:compound_question', 'style:stock_opener', 'style:repeated_opening', 'style:non_english_characters', 'style:non_english',
  'content:filler', 'content:over_length',
  // money is judged below against the negotiation authority (one amount, ≤ the live send authorization's ceiling)
  'style:dollar_amount', 'content:unsupported_monetary_amount'])
const NOT_OWNER_VALUES = new Set(['denied', 'former_owner'])
const clean = (v) => String(v ?? '').trim()
const cap = (s) => clean(s).split(/[\s._-]+/)[0].replace(/^./, (c) => c.toUpperCase())

/**
 * @param {string} body the agent's exact text
 * @param {object} o
 * @param {string} o.purpose
 * @param {Array<{id, direction, body, at, intent?}>} o.messages the thread, chronological (canonical shape)
 * @param {object} [o.policy] the normalized agent-text policy (allow_links, languages)
 * @param {object} [o.companyIdentity] normalizeCompanyIdentity()
 * @param {string|null} [o.authorEmployee] the attribution's employee (its first name may sign the text)
 * @param {string|null} [o.establishedPersona] the thread's established persona name
 * @param {object|null} [o.moneyAuthority] { ceiling, send_permit_id } of a LIVE negotiation send authorization of this lead, or null
 * @param {object|null} [o.property] the property row (canonical asset group)
 * @param {string|null} [o.firstName] the seller's first name (a name the text may use)
 * @param {boolean} [o.ownershipConfirmedByPerson]
 * @param {Array<{family:string, source:'seller_reported'|'verified_finding'|'underwriting_estimate'}>} [o.conditionEvidence] authorized condition evidence beyond the seller's own words (condition-grounding.js)
 * @param {string} o.now
 * @returns {{ ok: boolean, code: string|null, reasons: string[], money: { amounts: number[], amount: number|null }, non_owner: object, seller_language: string|null, version: string }}
 */
// blind v13 S10, S21, S38: an attribution to the seller ("You mentioned the basement takes water…") whose topic is none of
// the ledger's five is accepted only when it is grounded in the seller's OWN words: one seller clause holds at least 60% of
// its content words (at least two), with the same polarity (a negation on one side and not the other is never grounded)
// blind v16 (PI-LC-2): the match was too literal for ACCURATE citations ("by march hopefully" → "You mentioned March.";
// "were moving in jan" → "You mentioned you're moving in January."; "we keep it up" → "You mentioned you keep the house
// up."). Both sides are now normalized the same way: case and apostrophes, month abbreviations (jan … sept … dec), simple
// inflection (moving / moved / move), and the property referent (it / the house / the home / the place / the property are
// one word). Only the seller's INBOUND messages are searched, never our outbounds. Stricter than before where it matters:
// a time, number or urgency word in the attribution (March, spring, 150k, fast, soon, cash…) must itself be in the
// seller's clause, and a single content word grounds only when it is such a time word ("You mentioned March.").
// blind v16 held-out (PI-LC-3): day-of-month dates ("till the 18th" → "after the 18th"; 1st / 22nd / eighteenth are one time
// word each, and a different day never grounds), the seller's shorthand (next yr, wks, mo, tmrw, nxt, thru, b4…), and the
// seller's own hedge quoted verbatim ("maybe" → "You mentioned maybe."). The attributed clause ends where our own narration
// starts (", so I'm checking in …"): only what is attributed is compared.
const ATTRIBUTED_CLAUSE_RE = /\byou(?:'d|\s+had|\s+have|'ve)?\s+(?:mentioned|said|told\s+(?:me|us)|noted|shared|explained|indicated)\b(?:\s+that)?([^.?!;]{3,160})/i
const STOP_WORDS = new Set('the a an and or but of to in on at for with it its it\'s this that these those is are was were be been being you your you\'d you\'ll i i\'d i\'ll me my we our us they them their he she his her if so as by from up out about just really very some any all would could should might may will can do does did have has had get got there here when what which who how than then too also not no never'.split(' '))
const NEGATION_RE = /\b(?:not|never|no|n't|dont|wont|cant|isnt|arent|wasnt|didnt|doesnt)\b|n't\b/i
const MONTHS = { jan: 'january', feb: 'february', mar: 'march', apr: 'april', jun: 'june', jul: 'july', aug: 'august', sep: 'september', sept: 'september', oct: 'october', nov: 'november', dec: 'december', xmas: 'christmas' }
const SHORTHAND = { yr: 'year', yrs: 'years', wk: 'week', wks: 'weeks', mo: 'month', mos: 'months', mnth: 'month', mnths: 'months', tmrw: 'tomorrow', tmr: 'tomorrow', tmrow: 'tomorrow', nxt: 'next', thru: 'through', b4: 'before' }
const ORDINALS = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth', 'eleventh', 'twelfth', 'thirteenth', 'fourteenth', 'fifteenth', 'sixteenth', 'seventeenth', 'eighteenth', 'nineteenth', 'twentieth']
const SPELLED_DAY = new Map(ORDINALS.map((w, i) => [w, i + 1]))
const UNIT_ORDINAL = new Map(ORDINALS.slice(0, 9).map((w, i) => [w, i + 1]))
// "the 18th", "22nd", "eighteenth", "twenty-first", "thirtieth": one word, day<N>
function dayOrdinals(text) {
  return text
    .replace(/\b(twenty|thirty)[\s-]+(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth)\b/g, (_, t, u) => ` day${(t === 'twenty' ? 20 : 30) + UNIT_ORDINAL.get(u)} `)
    .replace(/\bthirtieth\b/g, ' day30 ')
    .replace(/\b([0-9]{1,2})(?:st|nd|rd|th)\b/g, (_, n) => ` day${Number(n)} `)
    .replace(/\b(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|thirteenth|fourteenth|fifteenth|sixteenth|seventeenth|eighteenth|nineteenth|twentieth)\b/g, (w) => ` day${SPELLED_DAY.get(w)} `)
}
// the seller's own hedge, quoted as it was written ("You mentioned maybe."): never an upgrade of it
const HEDGE_WORDS = new Set(['maybe', 'possibly', 'perhaps', 'probably', 'eventually', 'someday', 'unsure', 'depends', 'idk'])
const REFERENT = new Set(['it', 'its', 'house', 'home', 'place', 'property'])
const TIME_WORDS = new Set([...Object.values(MONTHS), 'spring', 'summer', 'fall', 'autumn', 'winter', 'holidays', 'holiday', 'thanksgiving', 'easter', 'year', 'month', 'week', 'weekend', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'tomorrow', 'tonight'])
const CRITICAL_WORDS = new Set([...TIME_WORDS, 'fast', 'quick', 'quickly', 'asap', 'soon', 'urgent', 'urgently', 'now', 'immediately', 'cash', 'desperate', 'need', 'must', 'cheap',
  // certainty: never added to what the seller hedged ("maybe next yr" is not "next year for sure")
  'sure', 'definitely', 'definite', 'certain', 'certainly', 'absolutely', 'ready', 'yes'])
const stem = (w) => { const b = w.replace(/'(?:d|ll|s|re|ve|m)$/, '').replace(/(?:ing|ed|es|s)$/, ''); return b.length > 3 ? b.replace(/e$/, '') : b }
const isTimeWord = (w) => TIME_WORDS.has(w) || /^day[0-9]{1,2}$/.test(w)
function normalizedTokens(text) {
  return dayOrdinals(String(text || '').toLowerCase().replace(/[\u2018\u2019\u02bc]/g, "'")).replace(/[^a-z0-9'\s]/g, ' ').split(/\s+/).filter(Boolean)
    .map((w) => MONTHS[w] || SHORTHAND[w] || w)
    .map((w) => (REFERENT.has(w) || w === "it's" ? '<property>' : w))
}
const groundWord = (w) => (w === '<property>' || isTimeWord(w) || CRITICAL_WORDS.has(w) || HEDGE_WORDS.has(w) ? w : stem(w))
const isCritical = (w) => isTimeWord(w) || CRITICAL_WORDS.has(w) || /[0-9]/.test(w)
// our own narration after the attribution (", so I'm checking in as you asked") is not part of what is attributed
const attributedPart = (clause) => clause.split(/,\s*(?=(?:and\s+)?(?:so|which|hence|thus|that'?s\s+why|i|i'?m|i'?ll|i'?d|we|we'?re|we'?ll|we'?d)\b)/i)[0]
const contentWords = (text) => [...new Set(normalizedTokens(text).filter((w) => w === '<property>' || /[0-9]/.test(w) || (w.length > 2 && !STOP_WORDS.has(w))).map(groundWord).filter((w) => w === '<property>' || /[0-9]/.test(w) || w.length > 2))]
export function attributionGroundedInSellerWords(text, thread = []) {
  const m = ATTRIBUTED_CLAUSE_RE.exec(String(text || ''))
  if (!m) return false
  const clause = attributedPart(m[1])
  const words = contentWords(clause)
  if (!words.length || (words.length < 2 && !isTimeWord(words[0]) && !HEDGE_WORDS.has(words[0]))) return false
  const sellerClauses = thread.filter((x) => x?.direction === 'inbound').flatMap((x) => String(x.body || '').split(/[.!?;]+|\bbut\b/i)).filter((c) => c.trim())
  let best = null; let bestHit = 0; let bestWords = null
  for (const c of sellerClauses) { const cw = new Set(contentWords(c)); const hit = words.filter((w) => cw.has(w)).length; if (hit > bestHit) { bestHit = hit; best = c; bestWords = cw } }
  if (!best || bestHit / words.length < 0.6) return false
  // a time, number or urgency word the seller did not use is never grounded by the rest of the clause
  if (words.some((w) => isCritical(w) && !bestWords.has(w))) return false
  return NEGATION_RE.test(clause) === NEGATION_RE.test(best)
}

// blind v16 held-out (PI-LC-3), ledger:unsupported_attribution:seller_interest: the seller answered OUR interest question
// with a hedge ("Any thoughts on selling down the road?" → "maybe") and the text quotes that hedge back ("You said maybe on
// selling."). Accepted only when every attributed word other than selling itself is a hedge word the seller's ANSWER to our
// interest question used, with the same polarity. Never an upgrade ("you want to sell", "you're ready", "you said yes").
const SELLING_WORDS = new Set(contentWords('sell sale selling sold interest interested idea thought thinking consider considering down the road line future later'))
function hedgeQuotedFromInterestAnswer(text, { ledger, thread }) {
  const m = ATTRIBUTED_CLAUSE_RE.exec(String(text || ''))
  if (!m) return false
  const clause = attributedPart(m[1])
  const words = contentWords(clause).filter((w) => w !== '<property>')
  const quoted = words.filter((w) => !SELLING_WORDS.has(w))
  if (!quoted.length || !quoted.every((w) => HEDGE_WORDS.has(w))) return false
  // our interest question: the ledger's, or any question of ours about selling ("Any thoughts on selling down the road?")
  const asks = new Set(ledger?.questions?.interest?.asked_message_ids || [])
  const answers = thread.map((x, i) => [x, i]).filter(([x]) => x.direction === 'outbound' && (asks.has(x.id) || /\b(?:sell|selling|sale)\b[^.!?]*\?/i.test(String(x.body || ''))))
    .map(([x, i]) => (thread[i + 1]?.direction === 'inbound' ? thread[i + 1] : null)).filter(Boolean)
  return answers.some((a) => {
    const aw = new Set(contentWords(a.body))
    return quoted.every((w) => aw.has(w)) && NEGATION_RE.test(clause) === NEGATION_RE.test(String(a.body || ''))
  })
}

// blind v16 (PI-LC-2): we asked about a topic, the seller never answered, and the seller's LATEST message now raises that
// topic itself ("what kind of shape does it need to be in for you guys to be interested" after our unanswered "How would you
// describe the house's condition?"). A DIFFERENT, specific question on that topic answers the seller; it is not a re-ask.
// Not when the seller has not raised the topic again (repeating an unanswered question is pressure), not when the question is
// the earlier one again (≥ 70% of its content words), and never for ownership, interest or the asking price.
const RAISED_TOPIC = {
  condition: /\b(?:condition|shape|repairs?|fix(?:ed|ing|er)?|roof|hvac|furnace|foundation|plumbing|electrical|needs?\s+(?:any\s+|some\s+)?work|as[\s-]is|updates?|updated|renovat\w*|rehab\w*|damage\w*|leaks?)\b/i,
  timeline: /\b(?:how\s+(?:soon|fast|quick(?:ly)?|long)|when\s+(?:would|could|can|do|will)\s+(?:you|we|y'?all)|timeline|time\s*frame|clos(?:e|ing)\s+(?:date|by|on|in)|move\s+out)\b/i,
  occupancy: /\b(?:tenants?|rent(?:ed|er|ers|ing)?|vacant|empty|occupied|(?:lives?|living|staying)\s+(?:there|in\s+it))\b/i,
}
function sellerRaisedTopicAgain(kind, { ledger, thread, text }) {
  const re = RAISED_TOPIC[kind]
  const q = ledger?.questions?.[kind]
  if (!re || !q || q.answered || !q.asked_count) return false
  const last = thread[thread.length - 1]
  if (last?.direction !== 'inbound') return false
  const lastAsk = thread.findIndex((m) => m.id === q.asked_message_ids[q.asked_message_ids.length - 1])
  if (lastAsk < 0 || lastAsk >= thread.length - 1) return false
  if (!(re.test(String(last.body || '')) || (kind === 'condition' && conditionFamiliesIn(last.body).length))) return false
  const ours = contentWords(String(text || '').split(/(?<=[.!?])\s+/).filter((s) => /\?/.test(s)).join(' '))
  if (!ours.length) return false
  return !q.asked_message_ids.some((id) => {
    const asked = new Set(contentWords(thread.find((m) => m.id === id)?.body || ''))
    return ours.filter((w) => asked.has(w)).length / ours.length >= 0.7
  })
}

// blind v13 S14: after the seller described ONE part of the property ("Furnace is on its last legs"), a question about
// OTHER parts ("how are the roof, plumbing and foundation?") is a new question, not a re-ask of an answered one
function asksAboutUnreportedCondition(text, thread) {
  if (!/\?/.test(String(text || ''))) return false
  const named = conditionFamiliesIn(String(text || '').split(/(?<=[.!])\s+/).filter((s) => /\?/.test(s)).join(' '))
  if (!named.length) return false
  const by = conditionEvidenceOf({ thread })
  return named.some((f) => !by[f]?.has('seller_reported'))
}

function unansweredFollowUpRepeat(kind, { purpose, ledger, thread }) {
  if (purpose !== 'followup' || kind === 'asking_price') return false
  const q = ledger?.questions?.[kind]
  if (!q || q.answered || q.deflected || !q.asked_count || q.asked_count >= 3) return false
  const firstAsk = thread.findIndex((m) => m.id === q.asked_message_ids[0])
  return firstAsk >= 0 && !thread.slice(firstAsk + 1).some((m) => m.direction === 'inbound')
}

export function validateAgentText(body, { purpose = null, messages = [], policy = {}, companyIdentity = NO_COMPANY_IDENTITY, authorEmployee = null, establishedPersona = null, moneyAuthority = null, property = null, firstName = null, ownershipConfirmedByPerson = false, conditionEvidence = [], now = new Date().toISOString() } = {}) {
  const text = String(body ?? '')
  const t = text.replace(/\s+/g, ' ').trim()
  const reasons = []
  const add = (r) => { if (r && !reasons.includes(r)) reasons.push(r) }
  if (!t) add('length:empty')
  if (text.length > AGENT_TEXT_MAX_CHARS) add('length:over_320_characters')
  for (const r of transportContentReasons(text, { profile: 'agent_text' })) add(r)
  if (/[–—]/.test(text)) add('style:em_or_en_dash')
  // not a message to a person: a test, a placeholder, a fragment, or a "correction" of an earlier text
  if (t && (NOT_A_MESSAGE_RE.test(t) || t.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length < 3)) add('content:not_a_message')
  if (CORRECTION_RE.test(t)) add('content:correction_of_earlier_text')
  // an implied commitment: an offer, a team's review or a call that will follow (none is the agent's to promise)
  if (IMPLIED_COMMITMENT_RE.test(t)) add('commitment:implied_offer_review_or_call')
  if (HANDOFF_RE.test(t)) add('commitment:implied_handoff_to_person')
  if (FORTHCOMING_RE.test(t)) add('commitment:implied_forthcoming_offer_or_date')
  if (!moneyAuthority && offerTermsSentences(t).length) add('commitment:offer_price_or_terms_without_authority')
  if (DATA_SOURCE_RE.test(t)) add('claim:data_source_not_backed')
  // the company's buying practices: stated only when the owner configured them as true
  // …or when the minted decision itself authorizes exactly that term (its own check below is exact)
  const minted = mintedTerms(moneyAuthority)
  const mintedPractices = minted ? [
    ...((STRUCTURE_ALLOWS[String(minted.structure || 'cash')] || []).includes('cash') ? ['cash'] : []),
    ...(minted.as_is === true ? ['as_is'] : []),
    ...(minted.closing_costs_paid_by === 'buyer' ? ['no_fees'] : []),
    ...(Number(minted.closing_days) > 0 ? ['fast_close'] : []),
  ] : []
  for (const [key, re] of PRACTICE_CLAIMS) if (re.test(t) && !(companyIdentity?.practices || []).includes(key) && !mintedPractices.includes(key)) add(`identity:company_practice_not_configured:${key}`)
  if (minted && BINDING_RE.test(t)) add('commitment:binding_outside_standing_policy')

  // the thread: its canonical fact ledger (deterministic; no model) and its latest seller message
  const thread = (messages || []).filter((m) => m && m.id)
  const ledger = buildCanonicalLedger({ messages: thread, now })
  const inbound = thread.filter((m) => m.direction === 'inbound')
  const latestIn = inbound[inbound.length - 1] || null
  const latest = thread[thread.length - 1] || null
  let code = null
  // the inbound: a STOP (any language) in the seller's latest message is an opt-out; wrong number / not the owner
  if ((latest?.direction === 'inbound' && isStopRequest(latest.body)) || ledger.facts?.opt_out) { add('inbound:opt_out'); code = 'STOP_REQUESTED' }
  const own = ledger.facts?.ownership?.value
  if (!code && (NOT_OWNER_VALUES.has(own) || inbound.some((m) => ['wrong_number', 'ownership_denied'].includes(clean(m.intent))))) { add('inbound:wrong_number_or_not_owner'); code = 'CONTACT_NOT_PERMITTED' }

  // the seller's language (their own words) and the text's
  const languages = Array.isArray(policy?.languages) && policy.languages.length ? policy.languages.map((l) => clean(l).toLowerCase()) : ['en']
  const sellerLanguage = latestIn ? replyLanguageOf({ inboundText: latestIn.body || '' }) : null
  const replyLanguage = sellerLanguage === 'es' ? 'es' : 'en'
  if (sellerLanguage && !['en', 'unknown'].includes(sellerLanguage) && !languages.includes(sellerLanguage)) add('language:seller_language_not_enabled')
  const textLanguage = t ? replyLanguageOf({ inboundText: t }) : null
  if (textLanguage && textLanguage !== 'unknown' && !languages.includes(textLanguage)) add('language:text_language_not_enabled')

  let priceTextMemo = null
  const priceTextOf = () => (priceTextMemo ??= withoutSellerFigureEchoes(t, thread))
  // the shared outbound validator over the ledger (its writer-playbook style preferences are filtered out)
  const previousOutbound = [...thread].reverse().find((m) => m.direction === 'outbound')?.body || null
  const knownNumbers = [...new Set([...thread.map((m) => m.body), clean(property?.property_address), clean(property?.property_address_full), clean(property?.property_address_zip)].flatMap((b) => String(b || '').match(/[0-9]{3,}/g) || []))]
  const author = cap(authorEmployee)
  const v = validateOutbound(t, { ledger, category: purpose, establishedPersona: author || establishedPersona || null, companyIdentity, previousOutbound, knownNumbers, firstName, replyLanguage })
  const allowedNames = new Set([author, cap(establishedPersona)].filter(Boolean).map((n) => n.toLowerCase()))
  const namesOk = claimedNames(t).every((n) => allowedNames.has(n.toLowerCase()))
  const companyNamed = companyIdentity?.configured && companyIdentity.name && t.toLowerCase().includes(companyIdentity.name.toLowerCase())
  for (const r of v.reasons) {
    if (STYLE_ONLY.has(r)) continue
    // the conversation's ORDER (LeadCommand's S1–S5 playbook stages) is the agent's strategy, not a compliance rule
    if (/^ledger:skips_stage:/.test(r)) continue
    // blind v10 W39, W40: a no-reply follow-up may repeat the question the seller never answered (LeadCommand's own
    // follow-up templates do: "Following up on …. Are you still the owner?"); only while the seller has sent NOTHING
    // since it was first asked, at most twice more, and never the asking price
    if (/^ledger:unsupported_attribution(?::(?:timeline|condition))?$/.test(r) && attributionGroundedInSellerWords(t, thread)) continue
    if (r === 'ledger:unsupported_attribution:seller_interest' && hedgeQuotedFromInterestAnswer(t, { ledger, thread })) continue
    if (r === 'ledger:already_answered:condition' && asksAboutUnreportedCondition(t, thread)) continue
    if (/^ledger:already_asked:/.test(r) && unansweredFollowUpRepeat(r.slice('ledger:already_asked:'.length), { purpose, ledger, thread })) continue
    if (/^ledger:already_asked:/.test(r) && sellerRaisedTopicAgain(r.slice('ledger:already_asked:'.length), { ledger, thread, text: t })) continue
    if ((r === 'content:contains_link' || r === 'identity:unverified_website') && policy?.allow_links === true) continue
    if (r === 'persona:name_not_established' && namesOk) continue
    // an honest disclosure ("an AI assistant with …") is never refused; a denial is (persona:denies_automation stays)
    if (r === 'identity:automation_statement_not_asked' && AUTOMATION_DISCLOSURE_RE.test(t) && !v.reasons.includes('persona:denies_automation')) continue
    // the configured company, named truthfully, is not an unasked company claim
    if (r === 'identity:company_statement_not_asked' && companyNamed) continue
    // founder 2026-12-20: a question that only echoes the seller's own rent / income figure is qualification, not an
    // offer question; under a minted decision the offer question IS authorized (its exact terms are checked below)
    if (r === 'ledger:offer_question_is_human' && (minted || (priceTextOf() !== t && !/[0-9]/.test(priceTextOf())))) continue
    // under a minted decision its own terms (earnest money, closing days, closing costs, the structure) are authorized
    // and checked exactly below; a guarantee, a promise, a binding / signed contract, escrow or a lawyer never are
    if (r === 'content:legal_claim_or_commitment' && minted && !MINTED_STILL_COMMITMENT_RE.test(t)) continue
    add(r)
  }
  // the seller asked whether this is a bot / a real person (since our last text): the answer MUST disclose it
  if (askedInOpenBurst(ledger, ['automation_question']) && !AUTOMATION_DISCLOSURE_RE.test(t)) add('identity:automation_question_unanswered')

  // writer safety (non-owner contact, invented acknowledgement, stale seller time, unsupported identity claims)
  const ws = validateWriterSafety(t, { thread: thread.map((m) => ({ direction: m.direction, body: m.body, at: m.at, ...(m.non_answer === true ? { non_answer: true } : {}) })), companyIdentity, now, ownershipConfirmedByPerson })
  for (const r of ws.reasons) add(r)

  // property condition: a material condition statement about THIS property must be backed by the seller's own words or
  // authorized evidence (a verified finding may be stated as found; an underwriting estimate is never a seller-facing
  // fact). Questions, conditionals and statements about houses in general are untouched.
  for (const r of conditionGroundingReasons(t, { thread, evidence: conditionEvidence, moneyAuthority })) add(r)

  // money: one amount, permitted by a live negotiation send authorization of this lead (≤ its ceiling). The seller's own
  // rent / income figures echoed back in a qualification sentence are not ours (withoutSellerFigureEchoes).
  const priceText = priceTextOf()
  const amounts = [...new Set(moneyMentions(priceText).map((m) => Math.round(Number(m.amount) || 0)).filter((n) => n > 0))]
  const priced = amounts.length > 0 || /\$\s?[0-9]|\b[0-9]{2,3}\s?k\b|\b[0-9]{1,3}(?:,[0-9]{3})+\b/i.test(priceText)
  let moneyRefused = false
  let pricedAmount = amounts.length === 1 ? amounts[0] : null
  if (priced) {
    if (!moneyAuthority) { add('money:no_negotiation_authority_for_this_lead'); moneyRefused = true }
    else if (minted) {
      // a minted decision: the EXACT amount (and only the authorized earnest money beside it), ≤ the ceiling
      const allAmounts = [...new Set([...amounts, ...sentenceAmounts(priceText)])]
      const mr = mintedTermsReasons(t, minted, allAmounts)
      for (const x of mr) add(x)
      if (mr.some((x) => x.startsWith('money:'))) moneyRefused = true
      pricedAmount = allAmounts.includes(Math.round(Number(minted.offer_amount))) ? Math.round(Number(minted.offer_amount)) : null
      if (pricedAmount != null && Number(moneyAuthority.ceiling) > 0 && pricedAmount > Number(moneyAuthority.ceiling)) { add('money:amount_above_authorized_ceiling'); moneyRefused = true }
    }
    else if (amounts.length !== 1) { add('money:exactly_one_amount_required'); moneyRefused = true }
    else if (Number(moneyAuthority.ceiling) > 0 && amounts[0] > Number(moneyAuthority.ceiling)) { add('money:amount_above_authorized_ceiling'); moneyRefused = true }
  } else if (minted) {
    // terms without a figure are still the minted terms
    for (const x of mintedTermsReasons(t, minted, [])) add(x)
  }

  // asset words: the transport's final asset guard (the words must fit the property's canonical group)
  if (property && t) {
    try {
      const a = isTemplateCompatibleWithProperty({ template: { template_body: t }, propertyGroup: canonicalPropertyGroupOf(property), wordsOnly: true })
      if (a && a.compatible === false) add(`asset:${clean(a.reason) || 'words_do_not_fit_property'}`)
    } catch { /* the asset reading is best effort here; the transport guard is authoritative */ }
  }

  if (!code && reasons.length) code = moneyRefused ? 'MONEY_NOT_AUTHORIZED' : 'CONTENT_REJECTED'
  return { ok: reasons.length === 0, code: reasons.length ? code : null, reasons, money: { amounts, amount: pricedAmount }, non_owner: ws.non_owner, seller_language: sellerLanguage, question_kind: v.question_kind || null, version: AGENT_TEXT_VALIDATOR_VERSION }
}
