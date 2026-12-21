/**
 * What OUR last outbound asked, as far as a number in the seller's reply is
 * concerned (7.2). A leaf module (no imports) so the conversation-context
 * builder, the factual-commitment layer and the canonical money path can all
 * read the same answer without an import cycle.
 *
 *   non_price_quantity         "How many square feet is it?" -> a bare "250"
 *                              is a size, never a price
 *   offer_amount_in_thousands  "Would you take $240k?" -> a bare "250" is in
 *                              OUR thousands: $250,000
 *   rent_or_income             "What does it bring in altogether each month?"
 *                              -> a bare "3700" is the monthly rent / income,
 *                              never an asking price (2026-12-20, Ronald: an
 *                              agent's rent question, the seller's "3700" read
 *                              as asking_price_provided)
 *   other / unknown            nothing about the scale of a bare number
 */

const clean = (v) => String(v ?? "").trim();

// A question about a non-price QUANTITY: the answer is a size / count / year.
const NON_PRICE_QUANTITY_QUESTION_RE =
  /\b(?:square\s*f(?:ee|oo)t(?:age)?|sq\.?\s*ft|sqft|how\s+big|how\s+many\s+(?:units|bed(?:room)?s|bath(?:room)?s|doors|floors|stories|acres)|how\s+old|year\s+(?:built|was\s+it\s+built)|what\s+year|lot\s+size|acre(?:s|age)?)\b/i;
// A question about the property's RENT or INCOME (EN + ES): the answer is a
// monthly (or periodic) amount, never the seller's price. Read only from a
// QUESTION sentence of ours, so a statement that merely mentions rent does not
// re-scope a later number. Shared with build-conversation-context.js (the body
// fallback for an outbound whose message_type names no question, e.g. an agent
// text), so the two readers can never disagree.
export const RENT_OR_INCOME_QUESTION_RE =
  /\brents?\b|\brental\s+income\b|\b(?:monthly|gross|total|net)\s+(?:rents?|income)\b|\brent\s+roll\b|\bbring(?:s|ing)?\s+in\b|\b(?:income|cash\s*flow)\b[^.?!]{0,30}\b(?:month|monthly|mo|year|yearly|annually)\b|\bhow\s+much\s+(?:does|do|is|are)\s+(?:it|they|the\s+(?:units?|tenants?|place|house|property))\s+(?:rent|make|gross|collect|pay|bring)\b|\b(?:tenants?|units?)\s+(?:pay(?:ing)?|paying)\b|\b(?:renta|rentas|alquiler(?:es)?|ingresos?)\b|\bcu[aá]nto\s+(?:le\s+|les\s+)?(?:deja|dejan|genera|generan|produce|producen|paga|pagan|cobra|cobran)\b/i;
const RENT_CADENCE_HINT_RE = /\b(?:each|per|a|every|al|por|cada)\s+(?:month|mes)\b|\bmonthly\b|\bmensual(?:es|mente)?\b|\/\s*mo\b/i;
/** The question sentences of a message ("¿…?" and "…?"). */
function questionSentences(body) {
  return clean(body).split(/(?<=[.?!])\s+/).filter((s) => /\?\s*$/.test(s));
}
// Not a rent question even with a monthly word (independent review 2026-12-20): terms / note / carry / payments /
// walk-away wording ("What would you need per month if we did terms?", "…monthly to carry the note…"), the mortgage,
// taxes, insurance — and any price / ownership / offer wording in the same sentence.
export const NOT_RENT_RE = /\b(?:terms|note|carry|carrying|carried|payments?|walk[-\s]?away|financ\w*|seller\s+financ\w*|owner\s+financ\w*|mortgage|loan|hipoteca|taxes|impuestos|insurance|seguro|pay\s+you|we\s+pay|need\s+(?:per|a|each)\s+month|necesita(?:r[ií]a)?\s+al\s+mes)\b/i
const OTHER_QUESTION_RE = /\b(?:price|asking|number\s+in\s+mind|want\s+for|take\s+for|sell(?:ing)?\s+(?:it|for)|offer|owe|own(?:er)?|still\s+own|precio|due[ñn]o|vender|oferta)\b/i
/** Is this question sentence about the property's rent / income (and nothing else)? */
function isRentQuestion(s) {
  if (NOT_RENT_RE.test(s) || OTHER_QUESTION_RE.test(s)) return false
  return RENT_OR_INCOME_QUESTION_RE.test(s) || (/\b(?:what|how\s+much|cu[aá]nto)\b/i.test(s) && RENT_CADENCE_HINT_RE.test(s))
}
/** Does our message ask about the property's rent / income — and ONLY that (independent review 2026-12-20)? */
export function asksRentOrIncome(outboundBody) {
  const qs = questionSentences(outboundBody)
  return qs.length > 0 && qs.every(isRentQuestion)
}

// A question that names a price in thousands shorthand ("$240k", "240K").
const OUR_K_AMOUNT_RE = /\$?\s*(\d{2,4}(?:\.\d+)?)\s*k\b/i;

export const LAST_QUESTION_KIND = Object.freeze({
  UNKNOWN: "unknown",
  NON_PRICE_QUANTITY: "non_price_quantity",
  OFFER_AMOUNT_IN_THOUSANDS: "offer_amount_in_thousands",
  RENT_OR_INCOME: "rent_or_income",
  OTHER: "other",
});

/** @returns {{ kind: string, k_amount: number|null }} */
export function describeLastQuestion(outboundBody) {
  const body = clean(outboundBody);
  if (!body) return { kind: LAST_QUESTION_KIND.UNKNOWN, k_amount: null };
  if (NON_PRICE_QUANTITY_QUESTION_RE.test(body) && /\?/.test(body)) {
    return { kind: LAST_QUESTION_KIND.NON_PRICE_QUANTITY, k_amount: null };
  }
  // rent / income before the k-shorthand: "Is it $2k a month in rent?" names a
  // monthly figure, not a price scale
  if (asksRentOrIncome(body)) {
    return { kind: LAST_QUESTION_KIND.RENT_OR_INCOME, k_amount: null };
  }
  const k = OUR_K_AMOUNT_RE.exec(body);
  if (k && /\?/.test(body)) {
    return { kind: LAST_QUESTION_KIND.OFFER_AMOUNT_IN_THOUSANDS, k_amount: Number(k[1]) * 1000 };
  }
  return { kind: LAST_QUESTION_KIND.OTHER, k_amount: null };
}

/**
 * Accepts either our outbound text or an already-described question (the
 * conversation context carries the description, not the text).
 */
export function resolveLastQuestion({ lastOutboundBody = null, lastQuestion = null } = {}) {
  if (lastQuestion && typeof lastQuestion === "object" && clean(lastQuestion.kind)) {
    return { kind: clean(lastQuestion.kind), k_amount: lastQuestion.k_amount ?? null };
  }
  return describeLastQuestion(lastOutboundBody);
}

/**
 * True when OUR last question stated a price in thousands shorthand, which
 * makes a bare 2-4 digit answer thousands too ("Would you take $240k?" ->
 * "250"). The seller-established convention (RC 7.1) is unchanged; this only
 * adds the one we established ourselves in the same exchange.
 */
export function questionEstablishesThousandsShorthand(outboundBodyOrQuestion) {
  const question =
    outboundBodyOrQuestion && typeof outboundBodyOrQuestion === "object"
      ? resolveLastQuestion({ lastQuestion: outboundBodyOrQuestion })
      : describeLastQuestion(outboundBodyOrQuestion);
  return question.kind === LAST_QUESTION_KIND.OFFER_AMOUNT_IN_THOUSANDS;
}

export default describeLastQuestion;
