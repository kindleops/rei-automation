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
import { buildCanonicalLedger, AUTOMATION_QUESTION_RE } from './fact-ledger.js'
import { bareNoAnswer } from './answers.js'
import { claimedNames } from './playbook/v3/style-validator.js'
import { isStopRequest } from './stop-request.js'
import { conditionGroundingReasons, conditionEvidenceOf, conditionFamiliesIn } from './condition-grounding.js'
import { replyLanguageOf, isSignalLessText } from './send-policy.js'
import { NO_COMPANY_IDENTITY } from './company-identity.js'
import { statedFigures, priceCommitment, priceState, unauthorizedTerms, affirmsBinding, namesOtherAddress, durationsInDigits } from './agent-text-commitments.js'
import { hasPlaceholder, claimsOtherCompany, deniesCompany, claimsCredential, claimsToBeHuman, claimedSpanishNames, claimsFunds, claimsInspection, namesForeignSite, saysWrongNumberInSpanish } from './agent-text-identity.js'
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
// PROCESS TALK is not a commitment (founder via coordinator 2026-12-22, refusal of "Let me run the numbers on it and I'll get
// back to you."): the agent saying it will LOOK AT the numbers / the math is work on its own side, not a price, an offer, a
// term or a promise to buy or pay. Only the verb + "the numbers" phrase is carved out of a STATEMENT, and only when no other
// offer / price / terms word and no dollar figure remains in the sentence ("run the numbers and send you an offer" stays refused:
// "offer" remains; "get you the numbers" / "send you a number" are deliveries of a figure and are not carved out).
const PROCESS_NUMBERS_PHRASES = [
  /\b(?:run|crunch|check|go\s+over|look\s+(?:at|over)|review|work\s+(?:through|out|up)|double[-\s]check|go\s+through)\s+(?:all\s+)?(?:the|these|those|my|our)\s+(?:numbers|math|figures)\b/gi,
  /(?:^|[^\p{L}])(?:revisar|checar|ver|repasar|sacar|hacer)\s+(?:los|mis|nuestros)\s+(?:n[uú]meros|c[aá]lculos|cuentas)(?![\p{L}])/giu,
]
// a PROMISE to buy / pay / close (a statement, first person, future or modal): a commitment even with no figure ("I'll pay what you are asking")
const PAY_PROMISE_RE = /\b(?:I|we)(?:'ll|\s+will|\s+can|\s+could|\s+would|'d|\s+are\s+going\s+to|'re\s+going\s+to)\s+(?:definitely\s+|gladly\s+)?(?:pay|buy|purchase|take\s+(?:it|the\s+house|the\s+property))\b|(?:voy\s+a|vamos\s+a|puedo|podemos|podr[ií]amos)\s+(?:pagar|comprar)\b|(?:^|[^\p{L}])(?:pagar[eé]|comprar[eé]|pagaremos|compraremos)(?![\p{L}])/iu
// After the process-talk carve-out, a commitment verb or figure ANYWHERE in the statement keeps the sentence refused ("I'll run the
// numbers and pay you 30k", "...and wire you the money", "...then I'm in at whatever you ask", "...be at 250k"). Applied only to a
// sentence the carve-out actually changed, so ordinary statements elsewhere are untouched. Only pure process talk ("get back to
// you", "let you know", "follow up") survives.
// STRUCTURAL figure rule for a sentence the process-talk carve-out changed: strip ONLY the exempt time / duration phrases (N:MM,
// N am / pm, N o'clock, N minutes / hours / days / weeks, ES "a las N", and ONE "at N" with N <= 12 when the sentence schedules a
// contact: call, text, email, message, reach, ping, talk, meet, get back, follow up, see you), then refuse if ANY digit or magnitude
// word (hundred, thousand, grand, mil, million, mill, k) remains anywhere ("text you at 9 with our 9", "talk to you at 11 about 9
// hundred", "te llamo a las 10 con 9", "be at 10", "do it for 9", "be at 250k").
const SCHEDULING_RE = /\b(?:call|text|email|e-mail|message|reach|ping|talk|meet|get\s+back|follow\s+up|see\s+you)\b/i
const EXEMPT_TIME_RES = [
  /\b[0-9]{1,2}:[0-9]{2}\b(?:\s*(?:am|pm|a\.m\.|p\.m\.))?/gi,
  /\b[0-9]{1,2}\s*(?:am|pm|a\.m\.|p\.m\.)(?![\p{L}])/giu,
  /\b[0-9]{1,2}\s*o'?clock\b/gi,
  /\b[0-9]{1,3}\s*(?:minutes?|mins?|hours?|hrs?|days?|weeks?|minutos?|horas?|d[ií]as?|semanas?)(?![\p{L}])/giu,
  /(?:^|[^\p{L}])a\s+las?\s+[0-9]{1,2}(?::[0-9]{2})?(?![0-9])/giu,
]
function figureAfterPreposition(sentence) {
  let rest = String(sentence)
  for (const re of EXEMPT_TIME_RES) rest = rest.replace(re, ' ')
  if (SCHEDULING_RE.test(rest)) {
    let used = false
    rest = rest.replace(/(\bbe\s+)?\bat\s+([0-9]{1,2})(?![0-9,:])(?!\s?k\b)/gi, (all, be, n) => (!used && !be && Number(n) <= 12 ? ((used = true), ' ') : all))
  }
  return /[0-9]/.test(rest) || /\b(?:hundred|thousand|grand|mil|million|mill)\b/i.test(rest)
}
const COMMIT_ANYWHERE_RE = /\b(?:pay(?:ing)?|buy(?:ing)?|purchas(?:e|es|ing)|wire|wiring|close|closing|cover|take\s+(?:it|the\s+(?:house|property|deal))|good\s+to\s+buy|whatever\s+you\s+(?:ask|want|say|need)|(?:I'?m|I\s+am|we'?re|we\s+are)\s+in(?:\s+(?:at|for|on|if|whatever)\b|\s*[.!,]|\s*$))|\$\s?[0-9]|\b[0-9]{2,3}\s?k\b|\b[0-9]{1,3}(?:,[0-9]{3})+\b|(?:^|[^\p{L}])(?:pag(?:ar|ue|o|aremos|aré|are)\p{L}*|compr(?:ar|o|aré|are|aremos)\p{L}*|cerr(?:ar|aré|are|amos)\p{L}*|me\s+quedo\s+con|lo\s+que\s+(?:pidas|pida|quiera|quieras))(?![\p{L}])/iu
const isOfferTermsSentence = (sentence) => {
  const asked = REQUEST_RE.test(sentence) ? QUALIFICATION_PHRASES.reduce((x, re) => x.replace(re, ' '), sentence) : sentence
  const scoped = PROCESS_NUMBERS_PHRASES.reduce((x, re) => x.replace(re, ' '), asked)
  if (scoped !== asked && !/\?\s*$/.test(sentence) && (COMMIT_ANYWHERE_RE.test(sentence) || figureAfterPreposition(sentence))) return true
  if (PAY_PROMISE_RE.test(sentence) && !/\?\s*$/.test(sentence)) return true
  const en = OFFER_TERMS_RE.test(scoped)
  const es = OFFER_TERMS_ES_RE.test(scoped)
  if (!en && !es) return false
  // a QUESTION about the seller's own price / other offers stays allowed; ours (first person) never
  return !/\?\s*$/.test(scoped) || FIRST_PERSON_RE.test(scoped) || FIRST_PERSON_ES_RE.test(scoped)
}
// "Are you a realtor?" is a question about a license, not about a bot
function asksIfAutomated(ledger, thread) {
  if (!askedInOpenBurst(ledger, ['automation_question'])) return false
  const asked = new Set((ledger?.requests || []).filter((q) => q.kind === 'automation_question').map((q) => String(q.source_message_id)))
  const bodies = thread.filter((m) => asked.has(String(m.id))).map((m) => String(m.body || ''))
  return !bodies.length || bodies.some((b) => AUTOMATION_QUESTION_RE.test(b.replace(/\b(?:a\s+)?(?:realtors?|real\s+estate(?:\s+agents?)?)\b/gi, ' ')))
}
export function offerTermsSentences(t) {
  return t.split(/(?<=[.?!])\s+/).filter(isOfferTermsSentence)
}

// WHOSE FIGURE (founder 2026-12-24, replaces the 2026-12-20 rule that any figure needs a permit): a figure WE give needs the
// permit, with or without a $ ("our offer is 90", "would 200 work for you?"). The seller's own figure asked about, repeated or
// declined ("Is 300,000 firm?", "300k is too high for us") and a rent, tax, debt, repair or market figure are not a price of ours.
const isPriceTalk = (sentence) => OFFER_TERMS_RE.test(sentence) || OFFER_TERMS_ES_RE.test(sentence) || PAY_PROMISE_RE.test(sentence) || COMMIT_ANYWHERE_RE.test(sentence)
const figuresOf = (text, { property = null, messages = null } = {}) => statedFigures(text, { property, messages, priceTalk: isPriceTalk })
/**
 * THE price a text states (the largest explicit figure of ours, else the largest bare one), or null: what a send permit is
 * consumed for. An acceptance or a contract without a figure states the one price on the table (priceCommitment). The property and the thread tell an address and the seller's own figure from ours, as the validator reads them.
 */
export function statedPrice(text, { property = null, messages = null } = {}) {
  const all = figuresOf(text, { property, messages }).filter((f) => f.amount > 0)
  const figures = all.some((f) => !f.deposit) ? all.filter((f) => !f.deposit) : all
  const pick = figures.some((f) => f.explicit) ? figures.filter((f) => f.explicit) : figures
  return pick.length ? Math.max(...pick.map((f) => f.amount)) : priceCommitment(text, { messages: messages || [], property }).amount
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
const BINDING_RE = /(?<!\bnon[-\s]?)(?<!\bno\s)\bbinding\b|\bguarantee[ds]?\b|(?<![\p{L}])garanti[zc]\p{L}*|(?<![\p{L}])(?:promise\s+(?:you\s+)?(?:that\s+)?(?:we|i|to)(?:'ll|\s+will|\s+close|\s+pay|\s+buy)|prometo\s+que|prometemos)(?![\p{L}])|(?<!\bno\s)\bvinculante\b/iu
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
  // asking what the seller is open to, with no figure beside it, offers no structure
  const offered = amounts.length ? t : t.split(/(?<=[.?!])\s+/).filter((x) => !/\?\s*$/.test(x) || FIRST_PERSON_RE.test(x) || FIRST_PERSON_ES_RE.test(x)).join(' ')
  for (const [k, re] of STRUCTURE_WORDS) if (re.test(offered) && !allows.includes(k)) { r.push('terms:structure_not_authorized'); break }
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
// "Do you own it?" / "How much?" / "We can do $90,000 cash." / "nope": that no answers our price, not the first question. The ledger
// still has the ownership question open and reads it as a denial, which would hold every later reply to a seller who is talking price.
function noToOurPrice(thread, fact) {
  const i = thread.findIndex((m) => m.id === fact?.source_message_ids?.at(-1))
  if (i < 1 || !bareNoAnswer(thread[i].body).matched) return false
  const ours = []
  for (let k = i - 1; k >= 0 && thread[k].direction === 'outbound'; k -= 1) ours.push(String(thread[k].body || ''))
  return ours.some((x) => statedFigures(x, { messages: thread.slice(0, i) }).length > 0) && !ours.some((x) => /\bown(?:er|s|ed)?\b|(?<![\p{L}])(?:due[nñ]\p{L}*|propietari\p{L}*|es\s+suya)(?![\p{L}])/iu.test(x))
}
const clean = (v) => String(v ?? '').trim()
const cap = (s) => clean(s).split(/[\s._-]+/)[0].replace(/^./, (c) => c.toUpperCase())

// ── WHAT STOPS A TEXT (founder 2026-12-24: "Remove all the fucking rules … It's better to send the message than not send the
// message at all. … Obviously … don't send the wrong message … The right offer"). Wording, style, stage order, topic, language
// and self-description readings are ADVISORY: reported in `notes`, never a refusal. A text is refused only when it would reach
// the WRONG PERSON (opt-out, wrong number, not the owner), name another PROPERTY, carry WRONG MONEY (a figure, price commitment or term that is not the
// authorized decision), is NOT A MESSAGE (empty, over the length, a placeholder, a test), or states something FALSE about who is
// writing (another name or company, a denial of being automated or no answer to that question, funds or an inspection that did
// not happen, a link that is not ours).
const REFUSES = new Set([
  'length:empty', 'length:over_320_characters', 'content:not_a_message', 'content:contains_link', 'identity:unverified_website',
  'inbound:opt_out', 'inbound:wrong_number_or_not_owner', 'non_owner:reply_to_non_owner_contact',
  'commitment:binding_outside_standing_policy', 'commitment:price_without_authority',
  'persona:denies_automation', 'identity:automation_question_unanswered', 'persona:name_not_established', 'identity:company_name_mismatch',
  'property:names_another_address', 'claim:inspected_property', 'claim:funds_without_evidence',
  'content:placeholder_or_masked_name', 'persona:claims_credential', 'identity:denies_company',
  // English and Spanish always send; a language we do not speak does not
  'language:seller_language_not_enabled', 'language:text_language_not_enabled',
])
// the playbook's readings that agent-text-identity.js decides
const REREAD = new Set(['identity:unverified_website', 'identity:denies_company', 'claim:funds_without_evidence', 'claim:inspected_property'])
export const refusesText = (reason) => REFUSES.has(reason) || /^(?:transport|money|terms):/.test(String(reason))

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

/**
 * The seller's language over the WHOLE conversation: the latest message that shows one. A number, an emoji, a name or "ok" shows
 * none. Another language only when nothing they wrote is English or Spanish; 'unknown' = English and Spanish both send.
 */
function sellerLanguageOf(bodies) {
  if (!bodies.length) return null
  const shown = bodies.map((b) => String(b || '')).filter((b) => !isSignalLessText(b)).map((b) => replyLanguageOf({ inboundText: b })).filter((l) => l !== 'unknown')
  return [...shown].reverse().find((l) => l === 'en' || l === 'es') || shown[shown.length - 1] || 'unknown'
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
  if (t && (NOT_A_MESSAGE_RE.test(t) || !/[\p{L}\p{N}]/u.test(t))) add('content:not_a_message')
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
  const practices = [...(companyIdentity?.practices || []), ...mintedPractices]
  if (affirmsBinding(t, BINDING_RE)) add('commitment:binding_outside_standing_policy')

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
  if (!code && ((NOT_OWNER_VALUES.has(own) && !noToOurPrice(thread, ledger.facts.ownership)) || inbound.some((m) => ['wrong_number', 'ownership_denied'].includes(clean(m.intent)) || saysWrongNumberInSpanish(m.body)))) { add('inbound:wrong_number_or_not_owner'); code = 'CONTACT_NOT_PERMITTED' }

  // the seller's language (their own words) and the text's
  const languages = Array.isArray(policy?.languages) && policy.languages.length ? [...new Set([...policy.languages.map((l) => clean(l).toLowerCase()), 'en', 'es'])] : ['en', 'es']
  const sellerLanguage = sellerLanguageOf(inbound.map((m) => m.body))
  if (sellerLanguage && !['unknown', ...languages].includes(sellerLanguage)) add('language:seller_language_not_enabled')
  const textLanguage = t ? replyLanguageOf({ inboundText: t }) : null
  if (textLanguage && !['unknown', ...languages].includes(textLanguage)) add('language:text_language_not_enabled')
  if (['en', 'es'].includes(sellerLanguage) && ['en', 'es'].includes(textLanguage) && textLanguage !== sellerLanguage) add('language:reply_not_in_seller_language')

  // the shared outbound validator over the ledger (its writer-playbook style preferences are filtered out)
  const previousOutbound = [...thread].reverse().find((m) => m.direction === 'outbound')?.body || null
  const knownNumbers = [...new Set([...thread.map((m) => m.body), clean(property?.property_address), clean(property?.property_address_full), clean(property?.property_address_zip)].flatMap((b) => String(b || '').match(/[0-9]{3,}/g) || []))]
  if (namesOtherAddress(t, { property, messages: thread })) add('property:names_another_address')
  const author = cap(authorEmployee)
  const v = validateOutbound(t, { ledger, category: purpose, establishedPersona: author || establishedPersona || null, companyIdentity, previousOutbound, knownNumbers, firstName, replyLanguage: textLanguage === 'es' ? 'es' : 'en' })
  const allowedNames = new Set([author, cap(establishedPersona)].filter(Boolean).map((n) => n.toLowerCase()))
  const namesOk = [...claimedNames(t), ...claimedSpanishNames(t)].every((n) => allowedNames.has(n.toLowerCase()))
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
    if (r === 'content:contains_link' && policy?.allow_links === true) continue
    // read again below: what the playbook takes for a claim or a link, and the forms it misses
    if (REREAD.has(r)) continue
    if (r === 'persona:name_not_established' && namesOk) continue
    // an honest disclosure ("an AI assistant with …") is never refused; a denial is (persona:denies_automation stays)
    if (r === 'identity:automation_statement_not_asked' && AUTOMATION_DISCLOSURE_RE.test(t) && !v.reasons.includes('persona:denies_automation')) continue
    // the configured company, named truthfully, is not an unasked company claim
    if (r === 'identity:company_statement_not_asked' && companyNamed) continue
    // under a minted decision the offer question IS authorized (its exact amount and terms are checked below)
    if (r === 'ledger:offer_question_is_human' && minted) continue
    // under a minted decision its own terms (earnest money, closing days, closing costs, the structure) are authorized
    // and checked exactly below; a guarantee, a promise, a binding / signed contract, escrow or a lawyer never are
    if (r === 'content:legal_claim_or_commitment' && minted && !MINTED_STILL_COMMITMENT_RE.test(t)) continue
    add(r)
  }
  // who is writing and what they claim (agent-text-identity.js)
  if (hasPlaceholder(text)) add('content:placeholder_or_masked_name')
  if (!namesOk) add('persona:name_not_established')
  if (claimsToBeHuman(t)) add('persona:denies_automation')
  if (claimsCredential(t)) add('persona:claims_credential')
  if (deniesCompany(t)) add('identity:denies_company')
  if (claimsOtherCompany(t, { companyIdentity, names: [...allowedNames] })) add('identity:company_name_mismatch')
  if (claimsFunds(t, { cash: practices.includes('cash') })) add('claim:funds_without_evidence')
  if (claimsInspection(t)) add('claim:inspected_property')
  if (policy?.allow_links !== true && namesForeignSite(t, { host: companyIdentity?.website_host, thread })) add('identity:unverified_website')
  // the seller asked whether this is a bot / a real person (since our last text): the answer MUST disclose it
  if (asksIfAutomated(ledger, thread) && !AUTOMATION_DISCLOSURE_RE.test(t)) add('identity:automation_question_unanswered')

  // writer safety (non-owner contact, invented acknowledgement, stale seller time, unsupported identity claims)
  const ws = validateWriterSafety(t, { thread: thread.map((m) => ({ direction: m.direction, body: m.body, at: m.at, ...(m.non_answer === true ? { non_answer: true } : {}) })), companyIdentity, now, ownershipConfirmedByPerson })
  for (const r of ws.reasons) add(r)

  // property condition: a material condition statement about THIS property must be backed by the seller's own words or
  // authorized evidence (a verified finding may be stated as found; an underwriting estimate is never a seller-facing
  // fact). Questions, conditionals and statements about houses in general are untouched.
  for (const r of conditionGroundingReasons(t, { thread, evidence: conditionEvidence, moneyAuthority })) add(r)

  // money: every figure of ours, in digits or words, needs a live negotiation send authorization of this lead and must be
  // exactly its amount (a minted decision) or one amount within its ceiling (a legacy permit)
  const figures = figuresOf(t, { property, messages: thread })
  const emd = minted?.earnest_money != null ? Math.round(Number(minted.earnest_money)) : null
  const amounts = [...new Set(figures.map((f) => (!f.explicit && emd != null && f.raw === emd ? emd : f.amount)))]
  let moneyRefused = false
  let pricedAmount = amounts.length === 1 ? amounts[0] : null
  const refuseMoney = (r) => { add(r); moneyRefused = true }
  const accepts = priceCommitment(t, { messages: thread, priceMessageIds: ledger.facts?.asking_price?.source_message_ids || [], property })
  // our own offer, still open, said again ("Our best is still the 90,000") offers nothing new
  const standing = priceState(thread, { property }).ours
  const repeatsOurs = amounts.length === 1 && standing.length === 1 && amounts[0] === standing[0]
  if (figures.length && !moneyAuthority && !repeatsOurs) {
    if (figures.some((f) => f.explicit)) refuseMoney('money:no_negotiation_authority_for_this_lead')
    if (figures.some((f) => !f.explicit)) refuseMoney('commitment:price_without_authority')
  } else if (figures.length && moneyAuthority && !minted) {
    if (amounts.length !== 1 || amounts[0] == null) refuseMoney('money:exactly_one_amount_required')
    else if (Number(moneyAuthority.ceiling) > 0 && amounts[0] > Number(moneyAuthority.ceiling)) refuseMoney('money:amount_above_authorized_ceiling')
  }
  if (minted) {
    // the EXACT amount (and only the authorized earnest money beside it), ≤ the ceiling; terms without a figure are still the minted terms
    const offer = Math.round(Number(minted.offer_amount))
    for (const r of mintedTermsReasons(durationsInDigits(t), minted, amounts)) { if (r.startsWith('money:')) refuseMoney(r); else add(r) }
    pricedAmount = amounts.includes(offer) ? offer : null
    if (pricedAmount != null && Number(moneyAuthority.ceiling) > 0 && pricedAmount > Number(moneyAuthority.ceiling)) refuseMoney('money:amount_above_authorized_ceiling')
  }
  // accepting, or going to a contract, needs one of two things: the seller took OUR stated price, or a permit for exactly THEIR
  // price. The price comes from the conversation (priceCommitment), so a plain "Deal." binds it. Beside our own authorized figure, "deal" answers ours.
  const covers = (n) => n != null && Boolean(moneyAuthority) && (minted ? n === Math.round(Number(minted.offer_amount)) : n <= Number(moneyAuthority.ceiling))
  if (accepts.kind && !figures.length) {
    if (moneyAuthority ? covers(accepts.amount) : accepts.agreed && accepts.amount != null) pricedAmount = accepts.amount
    else refuseMoney('commitment:price_without_authority')
  } else if (accepts.kind === 'their_price' && !covers(accepts.amount)) refuseMoney('commitment:price_without_authority')
  else if (accepts.kind && (pricedAmount == null || (!moneyAuthority && !accepts.agreed))) refuseMoney('commitment:price_without_authority')
  for (const r of unauthorizedTerms(t, { minted: Boolean(minted), practices })) add(r)

  // asset words: the transport's final asset guard (the words must fit the property's canonical group)
  if (property && t) {
    try {
      const a = isTemplateCompatibleWithProperty({ template: { template_body: t }, propertyGroup: canonicalPropertyGroupOf(property), wordsOnly: true })
      if (a && a.compatible === false) add(`asset:${clean(a.reason) || 'words_do_not_fit_property'}`)
    } catch { /* the asset reading is best effort here; the transport guard is authoritative */ }
  }

  const notes = reasons.filter((r) => !refusesText(r))
  reasons.splice(0, reasons.length, ...reasons.filter(refusesText))
  if (!code && reasons.length) code = moneyRefused ? 'MONEY_NOT_AUTHORIZED' : 'CONTENT_REJECTED'
  return { ok: reasons.length === 0, code: reasons.length ? code : null, reasons, notes, money: { amounts, amount: pricedAmount }, non_owner: ws.non_owner, seller_language: sellerLanguage, question_kind: v.question_kind || null, version: AGENT_TEXT_VALIDATOR_VERSION }
}
