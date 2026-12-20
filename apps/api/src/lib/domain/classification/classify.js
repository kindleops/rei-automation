// ─── classify.js ──────────────────────────────────────────────────────────
import { isDirectNo } from "./ownership-answer-forms.js";
import { acceptsOurProposal } from "@/lib/domain/conversation-ai/acceptance.js";
import { ai } from "@/lib/providers/ai.js";
import {
  getCategoryValue,
  normalizeLanguage,
  normalizeStage,
} from "@/lib/providers/podio.js";
import {
  validateConversationContext,
  applyContextualShortReply,
  CONTEXT_VERSION,
} from "@/lib/domain/classification/conversation-context.js";
import {
  extractAddressCandidates,
  findHighConfidenceAddressSpans,
  isIndexInsideAddressSpan,
} from "@/lib/domain/classification/extract-address-signals.js";
import {
  interpretEmojiReply,
  carriesLaughter,
  FACTUAL_COMMITMENT,
} from "@/lib/domain/classification/emoji-interpretation.js";
import { detectReplyDispositionSignals, foldReplyLines } from "@/lib/domain/classification/reply-disposition-signals.js";
import { resolveSellerReplyLanguage } from "@/lib/domain/classification/seller-reply-language.js";
import { canonicalizeMultilingualReply } from "@/lib/domain/classification/multilingual-short-replies.js";
import { assessAskingPricePlausibility } from "@/lib/domain/classification/price-plausibility.js";
import { assessDealEconomics, isPriceFarAboveValue, PRICE_GAP_REASON_CODE } from "@/lib/domain/inbox/deal-economics-gate.js";
import { matchMultilingualOptOut } from "@/lib/domain/classification/multilingual-opt-out.js";
import { analyzeContactRevocation, isChannelPreferenceOnly } from "@/lib/domain/classification/multilingual-contact-revocation.js";
import { stopWordTargetsUs, FIRST_PERSON_STOP_RE, NEGATED_CONTINUATION_RE, COMM_OBJECT_RE } from "@/lib/domain/classification/revocation-morphology.js";
import { applyRound11CounterpartyRule, applyRound11UnclearRules, matchRound11OptOut } from "@/lib/domain/classification/round11-unclear-rules.js";
import { classifyStopScope, matchesOutreachStop, STOP_SCOPE } from "@/lib/domain/classification/stop-scope.js";
import {
  resolveCanonicalAskingPrice,
  isCommittedAskingPrice,
  CANONICAL_ASKING_PRICE_VERSION,
} from "@/lib/domain/seller-flow/canonical-asking-price.js";

/**
 * Provenance identifier recorded on every state mutation this classifier's
 * output produces. Bump when classification semantics change materially.
 */
// v3 (2026-10-01, New Replies 7.2): emoji/reaction interpretation layer,
// multilingual wrong-person / sold / not-for-sale / hostile / auto-reply
// detectors, explicit denials no longer held by ownership context, factual
// commitment and the language triple on every result.
import { canonicalizeAffirmativeSlang } from "@/lib/domain/classification/affirmative-slang.js";
import { matchConditionalInterest, matchIdentityQuestion, matchKeeper, matchPreparingToSell } from "@/lib/domain/classification/seller-reply-families.js";
export const CLASSIFY_VERSION = "classify_js_context_v3_reply_disposition";
export { CONTEXT_VERSION, validateConversationContext };

// ══════════════════════════════════════════════════════════════════════════
// UTILITIES
// ══════════════════════════════════════════════════════════════════════════

function cleanMessage(value) {
  return String(value ?? "").trim();
}

function lower(value) {
  // Internal whitespace is collapsed (2026-09-09). Every phrase list in this
  // file is written with single spaces, and includesAny does literal substring
  // matching, so a seller typing "Wrong  #" (double space) missed the
  // wrong-number list entirely and fell through to unclear/0.60 -- a real
  // production miss that left a wrong number sitting in the active
  // conversation lane instead of suppressed. Collapsing here fixes every
  // phrase list at once rather than duplicating spaced variants.
  return cleanMessage(value).toLowerCase().replace(/\s+/g, " ");
}

function includesAny(text, phrases = []) {
  return phrases.some((p) => {
    const escaped = p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // Use custom boundaries to handle multilingual characters better than \b
    // Matches start of string or non-alphanumeric before, and end of string or non-alphanumeric after.
    const regex = new RegExp(`(?:^|[^a-zA-Z0-9\\u00C0-\\u017F])${escaped}(?:$|[^a-zA-Z0-9\\u00C0-\\u017F])`, "i");
    return regex.test(text);
  });
}

function wordCount(text) {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function sanitizeForPrompt(message) {
  return message
    .replace(/`/g, "'")
    .replace(/\$/g, "")
    .replace(/[<>]/g, "")
    .replace(/\{\{/g, "")
    .replace(/\}\}/g, "")
    .slice(0, 800);
}

// ══════════════════════════════════════════════════════════════════════════
// LANGUAGE DETECTION
// ══════════════════════════════════════════════════════════════════════════

/**
 * IMPORTANT: Script-based detection runs first (no false positives).
 * Keyword-based detection runs second (Latin-script languages only).
 * Fall through to brain preference → "English" as final default.
 *
 * Per-language keywords cover:
 *   greetings, ownership, sale intent, disinterest, tenant situations,
 *   wrong-number, price curiosity, compliance opt-outs, and common replies.
 */
const LANGUAGE_PATTERNS = [
  // ── Script-detected (non-Latin) ─────────────────────────────────────────
  { language: "Hebrew",    script: /[\u0590-\u05FF]/, keywords: [] },
  // Kana and Hangul are checked BEFORE Han: Japanese is written with kanji, so
  // "売りません" matched Mandarin first.
  { language: "Japanese",  script: /[\u3040-\u30FF]/, keywords: [] },
  { language: "Korean",    script: /[\uAC00-\uD7AF\u1100-\u11FF]/, keywords: [] },
  { language: "Mandarin",  script: /[\u4E00-\u9FFF\u3400-\u4DBF\uF900-\uFAFF]/, keywords: [] },
  { language: "Arabic",    script: /[\u0600-\u06FF]/, keywords: [] },
  { language: "Russian",   script: /[\u0400-\u04FF]/, keywords: [] },
  { language: "Thai",      script: /[\u0E00-\u0E7F]/, keywords: [] },
  { language: "Hindi",     script: /[\u0900-\u097F]/, keywords: [] },
  { language: "Greek",     script: /[\u0370-\u03FF]/, keywords: [] },

  // ── Keyword-detected (Latin-script) ─────────────────────────────────────
  {
    language: "Spanish",
    script: null,
    keywords: [
      // Greetings & general
      "hola", "buenas", "buenos días", "buenas tardes", "buenas noches",
      "buen día", "qué tal", "cómo estás",
      // Ownership / property
      "propiedad", "propiedades", "el dueño", "la dueña", "soy el dueño",
      "soy dueño", "soy la dueña", "soy dueña", "el propietario",
      "la propietaria", "soy el propietario", "soy propietario",
      // Sale intent
      "quiero vender", "vender", "vendo", "podría vender", "puedo vender",
      "estoy interesado", "me interesa", "precio", "cuánto ofrecen",
      "cuánto me dan", "cuánto pagan", "cuánto paga", "cuánto es",
      "me llamo", "necesito vender", "interesa vender",
      // Disinterest
      "no me interesa", "no quiero vender", "no está en venta",
      "no lo voy a vender", "no estoy interesado",
      // Tenant / property status
      "está rentada", "está ocupada", "tengo inquilinos", "inquilino",
      "arrendatario", "rentada", "rentado",
      // Wrong number / already sold
      "número equivocado", "no soy el dueño", "ya lo vendí",
      "ya lo vendi", "no tengo esa propiedad", "no es mía",
      "no es mia", "no soy el propietario",
      // Time / family
      "necesito tiempo", "no estoy listo", "hablar con mi",
      "consultar con mi", "necesito consultar",
      // Compliance
      "no me escribas", "no me contactes", "quítame de tu lista",
      "quitame de tu lista", "no me mandes mensajes",
      "para de escribirme", "no quiero mensajes",
      "no me llames", "para de contactarme", "párate",
      "detente", "basta", "ya no me llames",
      // "Stop bothering" family (2026-10-05): "Si. Dejé de molestar" was
      // detected as English, so the reply that should never have been queued
      // was queued in English too.
      "molestar", "molestarme", "molesten", "me moleste", "me molestes",
      "no me escriba", "no me escriban", "ya no me escriba",
      // 2026-10-05 reply-quality: short Spanish detected as English.
      "bloqueo", "blokeo", "bloquear", "mi número", "mi numero", "tus contactos",
      "tal vez", "propuesta", "podría", "podria", "considerar", "nunca tuve",
      "ninguna propiedad", "dirección", "chinga", "tu madre", "te puedo", "ayudar",
      "alludar", "alludes", "ya la vendí", "ya la vendi", "la vendí", "la vendi",
      "en venta", "en banta", "señor", "senor", "por qué", "por que", "porque",
      "no vendo", "quien te dijo", "wuien",
      // round 9: "La casa esta ocupada ahora mismo" was detected as English.
      "la casa", "ocupada", "ahora mismo",
      // Misc affirmations
      "gracias", "por favor", "sí señor", "sí señora",
      "entendido", "de acuerdo", "está bien", "claro",
      // "sale" (Mexican slang for "ok") was removed 2026-09-30: it is the
      // ENGLISH word in "Not for sale" / "Yes it's for sale", so those replies
      // were detected as Spanish, and keyword detections are trusted by
      // resolveThreadLanguage -- an English seller could be answered with a
      // Spanish template. Real Spanish carries other words on this list.
      "por supuesto", "órale", "ándale",
    ],
  },
  {
    language: "Portuguese",
    script: null,
    keywords: [
      // Greetings
      "olá", "oi tudo", "oi", "bom dia", "boa tarde", "boa noite",
      "tudo bem", "tudo bom",
      // Ownership / property
      "imóvel", "imovel", "proprietário", "proprietario", "sou o proprietário",
      "sou proprietário", "sou a proprietária",
      // Sale intent
      "quero vender", "valor", "você", "quanto você paga",
      "quanto paga", "quanto oferecem", "me chamo",
      "tenho interesse", "estou interessado",
      // Disinterest
      "não tenho interesse", "nao tenho interesse", "não quero vender",
      "nao quero vender", "não está à venda", "nao esta a venda",
      "não vou vender", "vou manter",
      // Tenant
      "está alugado", "esta alugado", "inquilino", "locatário",
      "locatario", "alugado",
      // Wrong number / sold
      "número errado", "numero errado", "não sou o proprietário",
      "nao sou o proprietario", "já vendi", "ja vendi",
      "não tenho esse imóvel", "nao tenho esse imovel",
      // Time / family
      "preciso de tempo", "não estou pronto", "nao estou pronto",
      "mais para frente", "falar com minha", "falar com meu",
      "preciso consultar",
      // Compliance
      "pare de me mandar mensagem", "não me contate", "nao me contate",
      "me remove da lista", "não me mande mensagem",
      "nao me mande mensagem", "pare de me ligar",
      "não me contate mais", "nao me contate mais",
      // Affirmations
      "obrigado", "obrigada", "pode ser", "entendido",
      "tudo certo", "beleza", "com certeza", "sim senhor",
    ],
  },
  {
    language: "Italian",
    script: null,
    keywords: [
      // Greetings
      "ciao", "salve", "buongiorno", "buonasera", "buona sera",
      "buon giorno",
      // Ownership / property
      "immobile", "proprietario", "proprietaria",
      "sono il proprietario", "sono la proprietaria",
      "sono proprietario",
      // Sale intent
      "vendere", "quanto offri", "quanto paghi",
      "prezzo", "offerta", "mi chiamo",
      "sono interessato", "sono interessata",
      // Disinterest
      "non sono interessato", "non sono interessata",
      "non voglio vendere", "non è in vendita",
      "non la venderò",
      // Tenant
      "affittato", "affittata", "locatario", "inquilino",
      "inquilina", "in affitto",
      // Wrong number / sold
      "numero sbagliato", "non sono il proprietario",
      "non sono la proprietaria", "l'ho già venduto",
      "l'ho gia venduto", "non è mia", "non e mia",
      // Time / family
      "ho bisogno di tempo", "non sono pronto", "non sono pronta",
      "più avanti", "piu avanti", "parlare con mia moglie",
      "parlare con mio marito", "parlare con la famiglia",
      "devo consultare",
      // Compliance
      "non contattarmi più", "non contattarmi piu",
      "smettila di scrivermi", "toglimi dalla lista",
      "non mandarmi messaggi", "smettila di chiamarmi",
      "basta messaggi",
      // Affirmations. "ok" was removed 2026-09-30: it is not Italian evidence,
      // and because Italian is checked before any English default, every
      // English reply containing "ok" was detected as Italian. The template
      // layer then failed closed (language_template_missing -- there are no
      // Italian templates), so "Ok I am ready to sell." got no reply
      // (+16122756497, 2026-09-30).
      "grazie", "capito", "va bene", "certo",
      "certamente", "d'accordo", "sì",
    ],
  },
  {
    language: "French",
    script: null,
    keywords: [
      // Greetings
      "bonjour", "bonsoir", "salut", "allô", "allo",
      "bonne journée", "bonne soirée",
      // Ownership / property
      "propriété", "propriete", "propriétaire", "proprietaire",
      "je suis le propriétaire", "je suis propriétaire",
      // Sale intent
      "vendre", "combien", "vous payez combien", "offre", "prix",
      "je suis intéressé", "je suis interessé",
      // Disinterest
      "pas intéressé", "pas interesse", "je ne veux pas vendre",
      "pas à vendre", "pas a vendre", "je vais garder",
      // Tenant
      "loué", "loue", "locataire", "en location",
      // Wrong number / sold
      "mauvais numéro", "mauvais numero", "je ne suis pas le propriétaire",
      "je l'ai déjà vendu", "je l'ai deja vendu",
      // Time / family
      "j'ai besoin de temps", "pas encore prêt",
      "parler avec ma femme", "parler avec mon mari",
      "consulter ma famille",
      // Compliance
      "arrête de m'écrire", "arrete de m'ecrire",
      "ne me contacte plus", "retire-moi de ta liste",
      "retirez-moi de votre liste", "arrêtez de m'envoyer",
      "ne m'écrivez plus", "cessez de me contacter",
      // Affirmations
      "merci", "d'accord", "bien sûr", "bien sur",
      "entendu", "compris", "oui",
    ],
  },
  {
    language: "German",
    script: null,
    keywords: [
      // Greetings
      "hallo", "guten tag", "guten morgen", "guten abend",
      "gute nacht", "servus", "moin",
      // Ownership / property
      "immobilie", "eigentümer", "eigentuemer", "ich bin der eigentümer",
      "ich bin eigentümer",
      // Sale intent
      "verkaufen", "wie viel", "wieviel", "was zahlen sie",
      "ich bin interessiert", "angebot",
      // Disinterest
      "nicht interessiert", "ich möchte nicht verkaufen",
      "nicht zu verkaufen", "ich behalte es",
      // Tenant
      "vermietet", "mieter", "in miete",
      // Wrong number / sold
      "falsche nummer", "ich bin nicht der eigentümer",
      "schon verkauft", "habe es verkauft",
      // Time / family
      "brauche zeit", "noch nicht bereit",
      "mit meiner frau besprechen", "mit meinem mann besprechen",
      "mit der familie besprechen",
      // Compliance
      "hör auf mir zu schreiben", "kontaktiere mich nicht mehr",
      "entferne mich von deiner liste",
      "schreib mir nicht mehr", "ruf mich nicht an",
      "keine nachrichten mehr", "aufhören",
      // Affirmations ("ok" removed 2026-09-30 -- not German evidence; see the
      // Italian list above).
      "danke", "verstanden", "gut", "in ordnung",
      "natürlich", "ja",
    ],
  },
  {
    language: "Vietnamese",
    script: null,
    keywords: [
      // Greetings
      "xin chào", "chào bạn", "chào anh", "chào chị",
      "kính chào",
      // Ownership / property
      "chủ nhà", "chủ sở hữu", "tôi là chủ", "tôi là chủ nhà",
      "tôi là chủ sở hữu",
      // Sale intent
      "bán nhà", "tôi muốn bán", "muốn bán",
      "giá bao nhiêu", "bao nhiêu tiền",
      "trả bao nhiêu", "tôi quan tâm",
      // Disinterest
      "không quan tâm", "không muốn bán",
      "không bán", "giữ lại",
      // Tenant
      "đang cho thuê", "thuê nhà", "người thuê",
      // Wrong number / sold
      "số sai", "nhầm số", "không phải chủ",
      "đã bán rồi", "đã bán",
      // Time / family
      "cần thêm thời gian", "chưa sẵn sàng",
      "hỏi ý kiến vợ", "hỏi ý kiến chồng",
      "bàn với gia đình",
      // Compliance
      "đừng nhắn tin", "dừng nhắn tin",
      "xóa số của tôi", "không liên lạc nữa",
      // Affirmations
      "cảm ơn", "được rồi", "hiểu rồi",
      "vâng", "đúng rồi",
    ],
  },
  {
    language: "Polish",
    script: null,
    keywords: [
      // Greetings
      "dzień dobry", "dobry wieczór", "cześć", "hej", "siema",
      // Ownership / property
      "nieruchomość", "właściciel", "właścicielka",
      "jestem właścicielem", "jestem właścicielką",
      // Sale intent
      "chcę sprzedać", "sprzedać", "ile płacicie",
      "ile oferujecie", "oferta", "cena", "jestem zainteresowany",
      // Disinterest
      "nie jestem zainteresowany", "nie chcę sprzedawać",
      "nie na sprzedaż", "zatrzymam to",
      // Tenant
      "wynajmowane", "lokator", "lokatorka", "w wynajmie",
      // Wrong number / sold
      "zły numer", "nie jestem właścicielem",
      "już sprzedałem", "już sprzedałam",
      // Time / family
      "potrzebuję czasu", "nie jestem gotowy",
      "porozmawiać z żoną", "porozmawiać z mężem",
      "skonsultować z rodziną",
      // Compliance
      "przestań pisać", "nie kontaktuj się ze mną",
      "usuń mnie z listy", "nie chcę wiadomości",
      // Affirmations
      "dziękuję", "rozumiem", "okej", "dobrze",
      "jasne", "tak",
    ],
  },
];

function detectLanguageHeuristic(message, brain_item = null) {
  const text = lower(message);
  const brain_language = normalizeLanguage(
    getCategoryValue(brain_item, "language-preference", "English")
  );

  for (const pattern of LANGUAGE_PATTERNS) {
    if (pattern.script?.test(message)) return pattern.language;
    if (pattern.keywords.length > 0 && includesAny(text, pattern.keywords)) {
      return pattern.language;
    }
  }

  return brain_language || "English";
}

/**
 * Do two texts say the same thing? Token overlap (Jaccard >= 0.5) so a quoted
 * copy of our message still matches when a name / address differs.
 */
function textsLookAlike(a, b) {
  const tokens = (t) => new Set(lower(t).normalize("NFD").replace(/[\u0300-\u036f]/g, "").split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1));
  const A = tokens(a);
  const B = tokens(b);
  if (!A.size || !B.size) return false;
  let inter = 0;
  for (const w of A) if (B.has(w)) inter += 1;
  return inter / (A.size + B.size - inter) >= 0.5;
}

const POSITIVE_SENTIMENT_INTENTS = new Set([
  "ownership_confirmed", "seller_interested", "latent_interest", "asks_offer", "asking_price_provided",
  "asking_price_absent", "condition_disclosed", "tenant_occupied", "callback_requested", "contract_requested",
  "going_to_market",
]);
const NEGATIVE_SENTIMENT_INTENTS = new Set([
  "opt_out", "wrong_number", "not_interested", "hostile_or_legal", "sold_property", "need_time",
  "property_specific_non_owner", "former_owner_respondent", "ownership_declined_unverified",
]);
const SARCASM_RULE_RE = /^(?:sarcasm_not_interest|non_literal_laughter|asking_price_implausible_|troll_after_implausible_ask|profanity_in_reply)/;

/** positive | negative | neutral | sarcastic -- from the resolved intents and rules. */
export function deriveReplySentiment(intents = {}) {
  const rules = [...(intents.matched_rule_ids || [])];
  const primary = intents.primary_intent || "unclear";
  if (
    primary === "hostile_or_troll" ||
    primary === "asking_price_implausible" ||
    intents.price_parse?.non_literal === true ||
    intents.price_parse?.implausibility?.implausible === true ||
    rules.some((r) => SARCASM_RULE_RE.test(String(r)))
  ) {
    return "sarcastic";
  }
  if (POSITIVE_SENTIMENT_INTENTS.has(primary)) return "positive";
  if (NEGATIVE_SENTIMENT_INTENTS.has(primary)) return "negative";
  return "neutral";
}

// ── Misspelling tolerance (round 8) ─────────────────────────────────────────
// Key real-estate words, corrected only when one edit (insert / delete /
// substitute / adjacent swap) away, same first letter, and the typed word is
// not itself a common word. Everything else is left exactly as typed.
const KEY_WORDS = [
  "interested", "interesting", "property", "properties", "proposal", "selling", "number", "owner", "offer",
  "price", "house", "wrong", "realtor", "investor", "wholesaler", "message", "texting",
  // the opt-out keyword itself, one letter off ("unsubscibe pls"): blind evaluation v7, Z05
  "unsubscribe",
];
const COMMON_WORDS = new Set([
  "power", "other", "offers", "offered", "offset", "prices", "priced", "pricey", "prize", "pride", "owned", "owners",
  "owing", "ownes", "order", "older", "horse", "hours", "houses", "housed", "rouse", "mouse", "spouse", "dumber", "lumber",
  "numbers", "numbed", "wronged", "wrongs", "realty", "realtors", "invest", "investors", "messages", "messaged",
  "texted", "texter", "texts", "propose", "proposed", "proposals", "selling", "seller", "sellers",
  "interests", "interest",
]);
function oneEditApart(a, b) {
  if (a === b) return false;
  const la = a.length, lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  if (la === lb) {
    const diff = [];
    for (let i = 0; i < la; i += 1) if (a[i] !== b[i]) diff.push(i);
    if (diff.length === 1) return true;
    return diff.length === 2 && diff[1] === diff[0] + 1 && a[diff[0]] === b[diff[1]] && a[diff[1]] === b[diff[0]];
  }
  const [s1, s2] = la < lb ? [a, b] : [b, a];
  let i = 0, j = 0, skipped = false;
  while (i < s1.length && j < s2.length) {
    if (s1[i] === s2[j]) { i += 1; j += 1; continue; }
    if (skipped) return false;
    skipped = true; j += 1;
  }
  return true;
}
// SMS shorthand read as the words it stands for ("pls dont txt this # agian" is "don't text this number again"):
// an opt-out written in shorthand is still an opt-out
const SMS_SHORTHAND = [
  [/\btxt(s|ing|ed)?\b/gi, "text$1"],
  [/\btxtin\b/gi, "texting"],
  [/\b(this|that|my|the|ur|your)\s+#(?!\s*\d)/gi, "$1 number"],
  [/\bag(?:ian|ain?n|n)\b/gi, "again"],
]
export function correctKeyMisspellings(message) {
  let text = String(message ?? "");
  if (!/[a-z]/i.test(text)) return text;
  for (const [re, to] of SMS_SHORTHAND) text = text.replace(re, to);
  return text.replace(/[A-Za-z]{5,}/g, (word) => {
    const w = word.toLowerCase();
    if (COMMON_WORDS.has(w) || KEY_WORDS.includes(w)) return word;
    for (const key of KEY_WORDS) {
      if (key[0] === w[0] && Math.abs(key.length - w.length) <= 1 && oneEditApart(w, key)) return key;
    }
    return word;
  });
}

/** True when a language pattern (script or keyword) actually matched. */
function hasExplicitLanguageEvidence(message) {
  const text = lower(message);
  return LANGUAGE_PATTERNS.some(
    (pattern) =>
      pattern.script?.test(message) ||
      (pattern.keywords.length > 0 && includesAny(text, pattern.keywords))
  );
}

// ══════════════════════════════════════════════════════════════════════════
// COMPLIANCE DETECTION
// ══════════════════════════════════════════════════════════════════════════

/**
 * TCPA 2025/2026: "any reasonable means" standard — keyword-exact AND
 * phrase-intent must both be covered. Multilingual opt-outs are legally
 * binding and must be honored immediately.
 *
 * Carrier standard keywords: STOP, END, CANCEL, QUIT, UNSUBSCRIBE, STOPALL.
 * These must be recognized as an exact message or at the start of a message.
 */
const COMPLIANCE_EXACT = new Set([
  "stop", "end", "cancel", "quit", "unsubscribe", "stopall",
  "opt out", "optout", "opt-out",
  // Spanish
  // "pare" is the usted imperative and the word on Spanish stop signs — the
  // most direct equivalent of STOP, and it was missing while "para" (tú form)
  // was present. Exact-match only, like the others, so ordinary sentence use
  // cannot trip it.
  "para", "pare", "paren", "detente", "deténgase", "detengase", "basta", "cancela",
  // Portuguese
  "parar", "cancelar", "sair",
  // Italian
  "ferma", "fermati", "cancella",
  // French
  "arrêt", "arret", "annuler",
  // German
  "stopp", "aufhören", "abmelden",
  // Vietnamese
  "dừng", "dung",
  // Polish
  "zatrzymaj", "odpisz",
  // Hebrew
  "עצור", "הפסק", "ביטול",
  // Mandarin
  "停止", "取消", "停",
  // Korean
  "중지", "그만", "취소", "멈춰",
  // Japanese
  "止めて", "停止", "やめて", "やめろ",
  // Arabic
  "توقف", "قف", "الغاء", "أوقف",
  // Russian
  "стоп", "остановить", "отмена", "хватит",
  // Thai
  "หยุด", "ยกเลิก",
  // Hindi
  "बंद", "रोको", "रुको",
  // Greek
  "σταμάτα", "στοπ", "ακύρωση",
]);

const COMPLIANCE_PHRASES = [
  // ── English ──────────────────────────────────────────────────────────────
  "stop texting", "stop texting me", "stop messaging", "stop messaging me",
  "stop contacting", "stop contacting me", "stop calling me",
  "stop calling", "stop all messages", "stop all texts",
  "quit texting", "quit texting me", "quit messaging",
  "quit messaging me", "quit contacting me",
  "quit calling me",
  "remove me", "remove my number", "remove me from your list",
  "remove me from your database", "remove my number from your list",
  "remove my name", "remove my info", "remove my contact info",
  "stop communication", "stop all communication", "stop the messages",
  "take me off", "take me off your list", "take me off this list",
  "take my number off", "take my number off your list",
  "delete my number", "delete me from your list",
  // "lose my number" family (added 2026-09-09). The rest of the cessation
  // vocabulary was already complete -- "remove me", "remove me from your list",
  // "take me off your list" and "stop texting me" all match today -- but this
  // idiom had no entry. Deliberately narrow: three surface forms, no typo
  // tolerance. The live miss that prompted this audit ("rwmove me from all you
  // lists") was a MISSPELLING of a phrase already on the list; fuzzy matching
  // would be a far wider semantic change than the problem warrants.
  "lose my number", "loose my number", "forget my number",
  // round 9 (2026-10-07 live misses, held as unclear in New Replies):
  // "Remove this number from your contacts", "NOT TYREN!!!!!!!!!! Lose this
  // number.", "Owner of EraseMyNumber.com". "this number" is the phone the
  // seller is texting from: a removal verb bound to it is a revocation.
  "remove this number", "remove this phone number", "remove this #",
  "delete this number", "delete this phone number", "erase this number",
  "erase my number", "erasemynumber", "erase me", "lose this number",
  "loose this number", "forget this number", "take this number off",
  "remove me from your contacts", "remove from your contacts",
  "delete me from your contacts", "delete my contact", "remove my contact",
  "do not text", "do not text me", "do not contact",
  "do not contact me", "do not message", "do not message me",
  "do not call", "do not call me", "do not reach out",
  "don't text me", "dont text me", "don't message me",
  "dont message me", "don't contact me", "dont contact me",
  "don't call me", "dont call me",
  // Combined-channel prohibitions ("don't call or text me") previously matched
  // no phrase and fell through to callback_requested — an explicit
  // do-not-contact read as engagement.
  "don't call or text", "dont call or text", "do not call or text",
  "don't text or call", "dont text or call", "do not text or call",
  "no calls or texts", "no texts or calls",
  "never text me", "never call me", "never contact me",
  "never message me", "never reach out",
  "please don't contact me", "please do not contact me",
  "please stop texting", "please stop messaging",
  "please remove me", "please take me off",
  "opt out", "opt me out", "i want to opt out",
  "i said stop", "i already said stop",
  "told you to stop", "told you not to text",
  "asked you to stop", "asked you not to text",
  "leave me alone", "leave me the hell alone",
  "leave me the f*** alone", "just leave me alone",
  "report you", "report this number", "report as spam",
  "i'll report you", "going to report you", "going to report this",
  "reporting this number",
  "go away", "get lost", "get out of here",
  "this is harassment", "stop harassing me",
  "you're harassing me", "this is spam",
  "how dare you", "this is illegal",
  "add me to your dnc", "add me to do not call",
  "put me on your dnc", "add me to the do not call list",
  "not interested stop", "no interest stop",
  "i don't want your texts", "i dont want your texts",
  "i don't want to hear from you", "dont want to hear from you",
  "i don't want messages from you",

  // ── Spanish ───────────────────────────────────────────────────────────────
  "no me escribas", "no me escribas más", "no me escribas mas",
  "no me contactes", "no me contactes más", "no me contactes mas",
  "no me mandes mensajes", "no me mandes más mensajes",
  "para de escribirme", "para de contactarme",
  "deja de escribirme", "deja de contactarme",
  "deja de mandarme mensajes", "deja de llamarme",
  "quítame de tu lista", "quitame de tu lista",
  "bórrame de tu lista", "borrame de tu lista",
  "elimina mi número", "elimina mi numero",
  "no quiero mensajes", "no quiero más mensajes",
  "no me llames", "no vuelvas a llamarme",
  "me tienes harto", "me tienes harta",
  // Common usted-form and idiomatic refusals that were absent. The list
  // already carried the tú-form ("no me escribas") but not the formal
  // register, which is what an older owner is more likely to use.
  "no me escriba", "no me contacte", "no me moleste", "no me molestes",
  "dejame en paz", "déjame en paz", "dejeme en paz", "déjeme en paz",
  "no me mande mensajes", "deje de escribirme", "deje de contactarme",
  "esto es acoso", "me estás acosando",
  "voy a reportarte", "te voy a reportar",
  "agrégame al no llamar", "ponme en la lista de no llamar",
  "ya te dije que pares", "ya te dije que no me contactes",
  "párate", "ya basta", "suficiente",
  // "Don't talk to me" family (2026-10-01 New Replies corpus: "Tu no nesesitas
  // saver nada ni te conozco ya ni me ables" sat in New Replies as who_is_this).
  // Misspelled "ables" for "hables" is how it is actually typed.
  "no me hables", "ni me hables", "ya no me hables", "ya ni me hables",
  "no me ables", "ni me ables", "ya no me ables", "ya ni me ables",
  "no me vuelvas a escribir", "no me vuelva a escribir", "no me vuelvas a hablar",
  // "Stop bothering [me]" family. 2026-10-05 Dallas (+18174434754): "Si. Dejé
  // de molestar" ("Yes. Stop bothering") was read as ownership_confirmed and an
  // ENGLISH S2 auto-reply was queued (it failed transport). Sellers type the
  // usted imperative "deje" with a stray accent ("dejé"), so both spellings are
  // listed. "no molesta" ("it doesn't bother") is deliberately NOT here.
  "deje de molestar", "dejé de molestar", "dejen de molestar", "deja de molestar",
  "dejes de molestar", "dejar de molestar", "dejan de molestar",
  "deje de molestarme", "dejé de molestarme", "dejen de molestarme", "deja de molestarme",
  "deje de molestarnos", "dejen de molestarnos",
  "no molesten", "no me molesten", "no nos molesten", "no molestar",
  "ya no molesten", "ya no me molesten", "ya no moleste", "ya no me moleste",
  "ya no me escriba", "ya no me escriban", "ya no me escribas", "no me escriban",
  "dejen de escribirme", "dejen de escribir", "dejen de mandarme mensajes",
  "deje de mandarme mensajes", "deja de mandarme mensajes",
  // round 10 (owner 2026-10-08: any phrasing that demands we stop contacting
  // is an opt-out): plural / usted "leave me alone" and "send me no more
  // messages" sat as unclear ("Ya les dije, déjenme en paz").
  "déjenme en paz", "dejenme en paz", "déjennos en paz", "dejennos en paz",
  "déjanos en paz", "dejanos en paz", "leave me be", "leave us alone", "leave us be",
  "no me manden mensajes", "no me manden más mensajes", "no me manden mas mensajes",
  "ya no me manden mensajes", "ya no me manden", "no me mande más mensajes",
  "no me mande mas mensajes", "no me envíen mensajes", "no me envien mensajes",
  "no me envíes mensajes", "no me envies mensajes", "no me mandes mas mensajes",
  // Remove / delete my number, and blocking (2026-10-05 reply-quality: "Ya
  // quita mi número de tus contactos", "Mejor te blokeo..." were held for
  // review, not suppressed). "blokeo" is how "bloqueo" is actually typed.
  "quita mi número", "quita mi numero", "quitar mi número", "quitar mi numero",
  "quiten mi número", "quiten mi numero", "quite mi número", "quite mi numero",
  "borra mi número", "borra mi numero", "borrar mi número", "borrar mi numero",
  "borren mi número", "borren mi numero", "borre mi número", "borre mi numero",
  "elimina mi número", "elimina mi numero", "eliminen mi número", "eliminen mi numero",
  "te voy a bloquear", "te voy a blokear", "voy a bloquearte", "voy a blokearte",
  "te bloqueo", "te blokeo", "te bloqueé", "te bloquee", "los bloqueo", "los voy a bloquear",
  "te bloquearé", "te bloqueare", "bloquearte", "blokearte",
  // 2026-10-06 round 6: "Error number no more texting", "No please remove from
  // outreach list".
  "no more texting", "no more texts", "no more text messages", "no more messages",
  // round 8: "Don't ever text me again" was hostile_or_legal, not an opt-out.
  "don't ever text", "dont ever text", "do not ever text", "never text me", "don't text me again",
  "dont text me again", "do not text me again", "don't ever contact", "dont ever contact",
  "don't ever message", "dont ever message", "stop contacting me", "lose my number",
  "remove from outreach", "remove from your list", "remove from the list", "remove from list",
  "remove me from", "remove my number", "please remove me", "please remove from",
  "no me vuelvan a escribir", "no me vuelvas a mandar", "no me vuelva a mandar",
  "no me vuelvan a mandar", "no me vuelvas a contactar", "no me vuelva a contactar",

  // ── Portuguese ────────────────────────────────────────────────────────────
  "pare de me mandar mensagem", "pare de me mandar mensagens",
  "não me contate", "nao me contate",
  "não me contate mais", "nao me contate mais",
  "me remove da lista", "remova meu número da lista",
  "remova meu numero da lista",
  "não me mande mensagem", "nao me mande mensagem",
  "não me mande mais mensagens", "nao me mande mais mensagens",
  "pare de me ligar", "não me ligue",
  "não me ligue mais", "nao me ligue mais",
  "não me contate de novo", "nao me contate de novo",
  "deixe-me em paz", "me deixa em paz",
  "isso é assédio", "isso e assedio",
  "vou te denunciar", "vou reportar esse número",
  "me adiciona ao não ligue", "adicione ao não perturbe",

  // ── Italian ───────────────────────────────────────────────────────────────
  "non contattarmi più", "non contattarmi piu",
  "non contattarmi più mai", "smettila di scrivermi",
  "smettila di mandarmi messaggi", "smettila di chiamarmi",
  "toglimi dalla lista", "rimuovi il mio numero",
  "rimuovi il mio numero dalla lista",
  "non mandarmi messaggi", "non mandarmi più messaggi",
  "non chiamarmi", "non chiamarmi più",
  "lasciami in pace", "questo è stalking",
  "questo è molestia", "ti denuncio",
  "non voglio essere contattato", "non voglio essere contattata",
  "basta messaggi", "non voglio più sentirti",

  // ── French ────────────────────────────────────────────────────────────────
  "arrête de m'écrire", "arrete de m'ecrire",
  "arrêtez de m'écrire", "arretez de m'ecrire",
  "ne me contacte plus", "ne me contactez plus",
  "retire-moi de ta liste", "retirez-moi de votre liste",
  "supprime mon numéro", "supprimez mon numéro",
  "ne m'écrivez plus", "ne m'ecrivez plus",
  "ne m'envoie plus de messages", "n'essaie plus de me contacter",
  "laisse-moi tranquille", "laissez-moi tranquille",
  "c'est du harcèlement", "c'est du harcelement",
  "je vais vous signaler", "je vais vous dénoncer",
  "ajoutez-moi à la liste ne pas appeler",
  "arrêtez de m'appeler", "ne m'appelez plus",

  // ── German ────────────────────────────────────────────────────────────────
  "hör auf mir zu schreiben", "horen sie auf mir zu schreiben",
  "kontaktiere mich nicht mehr", "kontaktieren sie mich nicht mehr",
  "entferne mich von deiner liste", "entfernen sie mich von ihrer liste",
  "lösch meine nummer", "löschen sie meine nummer",
  "schreib mir nicht mehr", "schreiben sie mir nicht mehr",
  "ruf mich nicht an", "rufen sie mich nicht an",
  "keine nachrichten mehr", "keine sms mehr",
  "lass mich in ruhe", "lassen sie mich in ruhe",
  "das ist belästigung", "das ist harassment",
  "ich werde sie melden", "ich melde diese nummer",
  "auf die sperrliste", "zu meiner do-not-call-liste",

  // ── Vietnamese ────────────────────────────────────────────────────────────
  "đừng nhắn tin", "dừng nhắn tin",
  "không liên lạc nữa", "xóa số của tôi",
  "xóa số tôi khỏi danh sách", "đừng gọi cho tôi",
  "đừng nhắn tin cho tôi nữa", "tôi không muốn nghe",
  "để tôi yên", "thôi đi", "bỏ số tôi ra",

  // ── Polish ────────────────────────────────────────────────────────────────
  "przestań pisać", "przestań się kontaktować",
  "usuń mnie z listy", "usuń mój numer",
  "nie kontaktuj się ze mną", "nie piszę mi",
  "nie dzwoń do mnie", "zostaw mnie w spokoju",
  "to jest nękanie", "zgłoszę ten numer",
  "nie chcę wiadomości", "nie chcę być kontaktowany",

  // ── Hebrew ──────────────────────────────────────────────────────────────
  "תפסיק לשלוח הודעות", "אל תשלח לי הודעות",
  "תוריד אותי מהרשימה", "אל תתקשר אלי",
  "עזוב אותי בשקט", "זה הטרדה",
  "אל תשלח לי יותר", "תמחק את המספר שלי",
  "לא רוצה הודעות", "אל תיצור איתי קשר",

  // ── Mandarin ────────────────────────────────────────────────────────────
  "不要发短信给我", "不要联系我", "把我从名单上删除",
  "不要打电话给我", "别再发了", "这是骚扰",
  "删除我的号码", "不要再联系", "别发信息了",
  "不想收到信息", "停止发送", "别再打来",

  // ── Korean ──────────────────────────────────────────────────────────────
  "문자 보내지 마세요", "연락하지 마세요",
  "목록에서 삭제해주세요", "전화하지 마세요",
  "그만 보내세요", "이것은 괴롭힘입니다",
  "제 번호를 삭제해주세요", "연락 안 받겠습니다",
  "더 이상 보내지 마세요", "관심 없으니 그만하세요",

  // ── Japanese ────────────────────────────────────────────────────────────
  "メッセージを送らないでください", "連絡しないでください",
  "リストから削除してください", "電話しないでください",
  "もう送らないで", "迷惑です", "やめてください",
  "番号を消してください", "もう連絡しないで",
  "しつこいです", "迷惑行為です",

  // ── Arabic ──────────────────────────────────────────────────────────────
  "لا ترسل رسائل", "لا تتواصل معي",
  "احذفني من القائمة", "لا تتصل بي",
  "اتركني وشأني", "هذا تحرش",
  "لا أريد رسائل", "احذف رقمي",
  "توقف عن الإرسال", "لا تراسلني",

  // ── Russian ─────────────────────────────────────────────────────────────
  "не пишите мне", "не связывайтесь со мной",
  "удалите меня из списка", "не звоните мне",
  "оставьте меня в покое", "это домогательство",
  "удалите мой номер", "прекратите писать",
  "больше не пишите", "не беспокойте меня",

  // ── Thai ────────────────────────────────────────────────────────────────
  "อย่าส่งข้อความ", "อย่าติดต่อฉัน",
  "ลบฉันออกจากรายชื่อ", "อย่าโทรหาฉัน",
  "ปล่อยฉันไว้", "นี่คือการคุกคาม",
  "ไม่ต้องส่งมาอีก", "ลบเบอร์ฉัน",

  // ── Hindi ───────────────────────────────────────────────────────────────
  "मुझे मैसेज मत करो", "मुझसे संपर्क मत करो",
  "मुझे लिस्ट से हटाओ", "मुझे फोन मत करो",
  "मुझे अकेला छोड़ दो", "यह उत्पीड़न है",
  "मेरा नंबर डिलीट करो", "और मैसेज मत भेजो",

  // ── Greek ───────────────────────────────────────────────────────────────
  "μην μου στέλνεις μηνύματα", "μη με ενοχλείς",
  "βγάλε με από τη λίστα", "μη μου τηλεφωνείς",
  "άφησέ με ήσυχο", "αυτό είναι παρενόχληση",
  "μην μου ξαναστείλεις", "σβήσε τον αριθμό μου",
];

// ── Channel-preference guard (audit misroute #4) ───────────────────────────
// "Text me, just don't call me" is a TEXT-channel preference from an engaged
// seller, not an opt-out. The guard applies ONLY when the message contains an
// explicit text-channel affirmative AND no text/contact prohibition — so
// "don't text me", "stop calling and texting", "don't call or text" all remain
// full opt-outs. Call-only prohibitions are then ignored for compliance.
const TEXT_CHANNEL_AFFIRMATIVES = [
  "text me", "text only", "text is fine", "just text", "prefer text",
  "rather text", "text instead", "texting is fine", "text works",
  "you can text", "text is better", "texts are fine",
  // Spanish
  "por texto", "solo texto", "mejor texto", "mandame texto", "mándame texto",
];
const TEXT_OR_CONTACT_PROHIBITIONS = [
  "don't text", "dont text", "do not text", "stop texting", "quit texting",
  "never text", "don't message", "dont message", "do not message",
  "stop messaging", "quit messaging", "never message",
  "don't contact", "dont contact", "do not contact", "never contact",
  "stop contacting", "remove me", "take me off", "opt out", "opt-out",
  "unsubscribe", "leave me alone",
  "don't call or text", "dont call or text", "do not call or text",
  "don't text or call", "dont text or call", "do not text or call",
  "no calls or texts", "no texts or calls",
  // P0 2026-10-19: "Don't call me or text me" prohibits both channels — never a channel preference
  "call me or text", "call or text me", "call me nor text", "call or message", "call me or message",
];
const CALL_ONLY_PROHIBITIONS = [
  "do not call", "do not call me", "don't call me", "dont call me",
  "don't call", "dont call", "stop calling", "stop calling me",
  "quit calling me", "quit calling", "never call me", "never call",
  "no calls", "no phone calls",
];
// blind-eval v2 IDN-10: "Yes. I don't text much, can someone call me?" describes the SELLER's habit
// and asks for a call — a channel preference (a human callback), never an opt-out. Only a statement
// about the seller ("I don't text (much)") WITH a call request and NO directive at us ("don't text
// me", stop, remove, don't contact) qualifies; STOP stays absolute.
export function matchesVoiceChannelPreference(text) {
  const t = String(text || "").toLowerCase();
  const habit = /\b(?:i|we)\s+(?:don'?t|dont|do\s+not)\s+(?:really\s+|usually\s+)?text(?:\s+(?:much|often|a\s+lot|very\s+much|well|that\s+much))?\b(?!\s+(?:me|us)\b)|\bnot\s+(?:much\s+of\s+)?a\s+texter\b/.test(t);
  const call = /\b(?:call\s+me|give\s+me\s+a\s+(?:call|ring)|can\s+(?:someone|somebody|you|u|anyone)\s+(?:please\s+)?call|please\s+call|rather\s+(?:talk|speak)|prefer\s+(?:a\s+)?(?:call|phone)|phone\s+call)\b/.test(t);
  const directive = /\b(?:stop|unsubscribe|remove|take\s+me\s+off|opt[\s-]?out|don'?t\s+(?:text|contact|message)\s+(?:me|us)|dont\s+(?:text|contact|message)\s+(?:me|us)|leave\s+me\s+alone|no\s+more\s+(?:texts|messages))\b/.test(t);
  return habit && call && !directive;
}

function matchesTextChannelPreference(text) {
  return (
    includesAny(text, TEXT_CHANNEL_AFFIRMATIVES) &&
    !includesAny(text, TEXT_OR_CONTACT_PROHIBITIONS)
  );
}

// rc-8.5.21 v4: the carrier keywords keep their absolute leading-word reading; every other stop WORD
// ("para", "basta", "alto", "arrêt", "cancela", "suficiente") is read with its target (revocation-morphology.js).
const CARRIER_STOP_KEYWORDS = new Set(["stop", "stopall", "unsubscribe", "opt out", "optout", "opt-out", "quit"]);
const TARGETED_STOP_WORD_PHRASES = new Set(["párate", "parate", "ya basta", "basta", "suficiente", "detente", "deténgase", "detengase", "alto", "cancela", "ya párale", "ya parale"]);
// a NEGATED stop ("no dejen de llamarme si suben la oferta" = keep calling) and a LANGUAGE preference ("no me
// escriba en inglés") are not revocations
const NEGATABLE_STOP_PHRASE_RE = /^(?:dej|par|deten|cancel)/;
const LANGUAGE_PREFERENCE_SPAN_RE = /(?<![\p{L}])no\s+(?:me\s+|nos\s+)?(?:escrib\w*|mand\w*|envi\w*|habl\w*|contest\w*|textee\w*)\s+(?:(?:los\s+)?mensajes\s+)?(?:en|in)\s+(?:ingl[eé]s|english|espa[nñ]ol|spanish|otro\s+idioma)(?![\p{L}])/giu;
/** Every matched phrase is a bare stop WORD whose target is not us ("Basta ya con ese inquilino", "No es suficiente"), a negated stop, or a language preference. */
function onlyUntargetedStopWords(text, phrases) {
  const t = String(text || "").replace(LANGUAGE_PREFERENCE_SPAN_RE, " ");
  const hits = phrases.filter((p) => includesAny(t, [p]));
  if (!hits.length) return true;
  return hits.every((p) => (TARGETED_STOP_WORD_PHRASES.has(p) && !stopWordTargetsUs(t, p.split(" ").pop()))
    || (NEGATABLE_STOP_PHRASE_RE.test(p) && new RegExp(`(?<![\\p{L}])(?:no|nunca|jam[aá]s)\\s+${p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "iu").test(t) && !includesAny(t.replace(new RegExp(`(?<![\\p{L}])(?:no|nunca|jam[aá]s)\\s+${p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "giu"), " "), [p])));
}
/** "I need to stop the foreclosure" / "can't stop thinking about it": a stop not addressed to us (no communication object). */
function stopNotAddressedToUs(text) {
  const t = String(text || "");
  if (NEGATED_CONTINUATION_RE.test(t)) return true;
  const m = FIRST_PERSON_STOP_RE.exec(t);
  return Boolean(m && !COMM_OBJECT_RE.test(String(m.groups?.obj || "")));
}

function detectComplianceFlag(message) {
  const text  = lower(message);
  const trimmed = text.trim();

  // Strip surrounding punctuation before keyword comparison.
  //
  // Only TRAILING punctuation was handled (see the final-token logic below), so
  // a message OPENING with a mark never matched: "¡stop!" stayed "¡stop" and
  // fell through to "unclear". Spanish keyboards emit the inverted opening mark
  // by default, which makes "¡PARE!" the normal shape of a Spanish opt-out
  // rather than an edge case — measured: "¡STOP!", "!STOP" and "¡PARE!" all
  // classified as unclear, i.e. a Spanish speaker asking to stop was not
  // opted out.
  //
  // Applied only to the keyword comparisons. Phrase matching below still runs
  // against the original text so internal punctuation is preserved.
  const bare = trimmed.replace(/^[^\p{L}\p{N}]+/u, "").replace(/[^\p{L}\p{N}]+$/u, "");

  // Exact keyword match (entire message is the keyword)
  if (COMPLIANCE_EXACT.has(trimmed) || COMPLIANCE_EXACT.has(bare)) return "stop_texting";

  // Message starts with a carrier keyword (e.g., "STOP please"). The
  // channel-preference carve applies here too: "Stop calling me, text me
  // instead" starts with "stop" but is a TEXT preference, not an opt-out.
  // The guard requires an explicit text affirmative with no text/contact
  // prohibition, so "stop calling and texting" stays a full opt-out.
  // Sentence punctuation counts as a separator too: "STOP. Also I own 456
  // Oak Ave" is a leading standalone STOP sentence — a true opt-out whose
  // extra content routes to review via the compound lanes, never a reason to
  // skip compliance.
  const KEYWORD_SEPARATORS = [" ", ",", ".", "!", ";", ":", "\n"];
  for (const kw of COMPLIANCE_EXACT) {
    if (
      KEYWORD_SEPARATORS.some(
        (sep) => trimmed.startsWith(kw + sep) || bare.startsWith(kw + sep)
      )
    ) {
      if (matchesTextChannelPreference(text)) break;
      // rc-8.5.21 v4 OBJECT / TARGET analysis: a leading stop WORD other than the carrier STOP keywords
      // stops something only when it stands alone or names communication / us ("Basta.", "Para ya",
      // "Basta de mensajes"); "Para mí está bien", "Basta ya con ese inquilino", "End of the month works",
      // "Cancela la cita" are not revocations.
      if (!CARRIER_STOP_KEYWORDS.has(kw) && !stopWordTargetsUs(bare, kw)) continue;
      return "stop_texting";
    }
  }

  // Sentence-final standalone STOP ("NFS. Stop", "NOT for sale. STOP !!!",
  // "please stop!!!!"): carriers only honor the bare keyword message, so an
  // embedded trailing directive must be caught here or it degrades to a soft
  // decline that a later re-engagement could reopen. Restricted to the
  // unambiguous English keywords (Spanish "para" etc. are common words in
  // final position) and guarded against "...bus stop" / "don't stop"
  // non-directives.
  const final_tokens = trimmed.replace(/[^a-z'\s-]+$/g, "").trim().split(/\s+/);
  const last_token = final_tokens[final_tokens.length - 1] || "";
  const prev_token = final_tokens[final_tokens.length - 2] || "";
  const TRAILING_STOP_KEYWORDS = new Set(["stop", "unsubscribe", "stopall", "optout", "opt-out"]);
  const TRAILING_STOP_BLOCKERS = new Set([
    "bus", "pit", "dont", "don't", "never", "wont", "won't", "cant", "can't",
    "doesnt", "doesn't", "didnt", "didn't",
  ]);
  if (
    (TRAILING_STOP_KEYWORDS.has(last_token) && !TRAILING_STOP_BLOCKERS.has(prev_token)) ||
    (last_token === "out" && prev_token === "opt")
  ) {
    return "stop_texting";
  }

  // Phrase-intent match. Channel-preference carve: when the seller explicitly
  // affirms the text channel and prohibits only CALLS, the call-only phrases
  // must not read as a texting opt-out.
  if (includesAny(text, COMPLIANCE_PHRASES) && !onlyUntargetedStopWords(text, COMPLIANCE_PHRASES)) {
    if (matchesTextChannelPreference(text)) {
      const non_call_only_hit = COMPLIANCE_PHRASES.some(
        (p) => !CALL_ONLY_PROHIBITIONS.includes(p) && includesAny(text, [p])
      );
      if (!non_call_only_hit) return null;
    }
    return "stop_texting";
  }

  return null;
}

// ══════════════════════════════════════════════════════════════════════════
// OBJECTION DETECTION
// ══════════════════════════════════════════════════════════════════════════

const OBJECTION_MAP = [
  {
    key: "wrong_number",
    phrases: [
      // English
      "wrong number", "you have the wrong number", "wrong person",
      "never been the owner", "never was the owner",
      "not the owner", "not the property owner", "not the homeowner",
      "doesn't own", "don't own", "no longer own", "i no longer own",
      "i sold it", "already sold", "sold that property", "sold that house",
      "sold years ago", "sold it years ago", "sold long ago",
      "don't know this person", "not associated with",
      "no longer my number", "this isn't my property",
      "not mine", "not my property", "i don't own", "i don't own that",
      "i don't own this", "that's not my property",
      "that is not my property", "incorrect number",
      // English slang / misspellings
      "wrong #", "wrng number", "rong number",
      "aint the owner", "ain't the owner", "im not the owner",
      "thats not mine", "that aint mine", "that ain't mine",
      "dont own it", "dont own that", "i dont own",
      "doesnt belong to me", "dont belong to me",
      "allready sold", "alredy sold", "i sold it already",
      "sold it awhile ago", "been sold", "that was sold",
      "sold it", "it sold", "no it sold", "sold last week",
      "sold yrs ago", "sold years ago", "sold 10 yrs",
      "this is not shirley", "not shirley",
      "la mía es", "la mia es", "no la mía", "no la mia",
      "llanoesmia",
      "esa casa no es", "esa casa no es mía", "esa casa no es mia",
      // Spanish
      "número equivocado", "equivocado de número",
      "no soy el dueño", "no soy la dueña",
      "no soy el propietario", "no soy la propietaria",
      "ya lo vendí", "ya lo vendi", "no tengo esa propiedad",
      "no es mía", "no es mia", "no es mi propiedad",
      // 2026-10-05 reply-quality (Spanish non-owner sat as unclear).
      "nunca tuve esa propiedad", "nunca tuve esa casa", "nunca he tenido esa propiedad",
      "no tengo ninguna propiedad", "yo no tengo ninguna propiedad", "no tengo ninguna casa",
      "no tengo ninguna propiedad en esa dirección", "no tengo ninguna propiedad en esa direccion",
      "no tengo propiedades", "yo no tengo esa propiedad",
      // Portuguese
      "número errado", "numero errado", "não sou o proprietário",
      "nao sou o proprietario", "não sou a proprietária",
      "já vendi", "ja vendi", "não tenho esse imóvel",
      "nao tenho esse imovel", "não é meu", "nao e meu",
      "não é minha propriedade",
      // Italian
      "numero sbagliato", "non sono il proprietario",
      "non sono la proprietaria", "l'ho già venduto",
      "l'ho gia venduto", "non è mia", "non e mia",
      "non è di mia proprietà",
      // French
      "mauvais numéro", "mauvais numero", "je ne suis pas le propriétaire",
      "je ne suis pas la propriétaire", "je l'ai déjà vendu",
      "ce n'est pas ma propriété", "ce n'est pas le bon numéro",
      // German
      "falsche nummer", "ich bin nicht der eigentümer",
      "ich bin nicht die eigentümerin", "habe es schon verkauft",
      "schon verkauft", "das gehört mir nicht",
      // Vietnamese
      "số sai", "nhầm số", "không phải chủ",
      "đã bán rồi", "đây không phải nhà tôi",
      // Polish
      "zły numer", "nie jestem właścicielem",
      "nie jestem właścicielką", "już sprzedałem",
      "już sprzedałam", "to nie moja nieruchomość",
      // Hebrew
      "מספר לא נכון", "לא הבעלים", "כבר מכרתי",
      "זה לא שלי", "לא שלי הנכס", "מכרתי את זה",
      // Mandarin
      "打错了", "号码错了", "不是业主", "已经卖了",
      "不是我的房子", "我不是房主", "卖掉了",
      // Korean
      "번호 틀렸어요", "잘못된 번호", "주인이 아닙니다",
      "이미 팔았습니다", "제 집이 아닙니다", "소유자가 아닙니다",
      // Japanese
      "番号が違います", "オーナーではありません", "もう売りました",
      "私の物件ではありません", "所有者ではありません", "売却済みです",
      // Arabic
      "رقم خاطئ", "لست المالك", "بعتها بالفعل",
      "ليست ملكي", "لست صاحب العقار", "تم البيع",
      // Russian
      "неправильный номер", "не владелец", "уже продал",
      "это не моя собственность", "не мой дом", "давно продано",
      // Thai
      "เบอร์ผิด", "ไม่ใช่เจ้าของ", "ขายไปแล้ว",
      "ไม่ใช่ของฉัน", "ไม่ใช่บ้านฉัน",
      // Hindi
      "गलत नंबर", "मालिक नहीं हूं", "पहले ही बेच दिया",
      "यह मेरी संपत्ति नहीं है", "मेरा घर नहीं है",
      // Greek
      "λάθος αριθμός", "δεν είμαι ο ιδιοκτήτης",
      "το πούλησα ήδη", "δεν είναι δικό μου",
    ],
  },
  {
    key: "property_correction",
    phrases: [
      "not a duplex", "not a multi", "is a house", "not a house",
      "wrong address", "incorrect address",
      "this is not a", "this isn't a",
      "property type is wrong", "incorrect property",
      "not a condo", "not a triplex", "not commercial",
    ],
  },
  {
    key: "who_is_this",
    phrases: [
      // English
      "who is this", "whos this", "who's this", "who are you",
      "who am i speaking to", "what company is this",
      "how did you get my number", "where did you get my number",
      "how did you find my number", "how you got my number",
      "why are you texting me", "why are you contacting me",
      "what is this about", "what's this about", "what's this",
      "are you legit", "is this legit", "is this real",
      "is this a scam", "what is this", "not sure who this is",
      "identify yourself", "who gave you my number",
      "i don't know you", "i don't recognize this number",
      "i don't recognize this", "not a number i know",
      "who sent this", "who's messaging me",
      // English slang / misspellings
      "tf is this", "bruh who dis", "who dis", "whos texting me",
      "who tf is this", "who da f is this",
      "idk who this is", "idk u", "idk you",
      "how u get my number", "how u get my #",
      "how'd you get my info", "how yall get my number",
      "this a scam", "is this spam", "u a scammer",
      "are u real", "r u real", "u legit",
      "dont know u", "dont kno u", "never heard of u",
      // Spanish
      "quién eres", "quién es usted", "cómo tienes mi número",
      "de dónde sacaste mi número", "de donde sacaste mi numero",
      "qué es esto", "que es esto", "quién me escribe",
      "quién me está escribiendo", "no reconozco este número",
      "de qué empresa son",
      // Portuguese
      "quem é você", "quem e voce", "como conseguiu meu número",
      "como conseguiu meu numero", "o que é isso", "o que e isso",
      "não reconheço esse número", "nao reconheco esse numero",
      "de qual empresa é", "quem está me enviando",
      // Italian
      "chi sei", "chi è lei", "come hai avuto il mio numero",
      "come ha avuto il mio numero",
      "cos'è questo", "non conosco questo numero",
      "di quale azienda sei", "chi mi sta scrivendo",
      // French
      "qui êtes-vous", "qui etes-vous", "comment avez-vous eu mon numéro",
      "d'où vient ce numéro", "je ne connais pas ce numéro",
      "de quelle entreprise êtes-vous",
      // German
      "wer sind sie", "woher haben sie meine nummer",
      "was ist das", "ich kenne diese nummer nicht",
      "welche firma sind sie",
      // Vietnamese
      "ai vậy", "bạn là ai", "sao có số tôi",
      "đây là ai", "số này của ai",
      // Polish
      "kim jesteś", "skąd masz mój numer",
      "co to jest", "nie znam tego numeru",
      // Hebrew
      "מי זה", "מי את", "מי אתה", "איך השגת את המספר שלי",
      "מה זה", "מי שולח לי", "לא מכיר את המספר",
      // Mandarin
      "你是谁", "这是谁", "你怎么有我的号码",
      "什么意思", "哪个公司", "不认识你",
      // Korean
      "누구세요", "이게 뭐예요", "제 번호를 어떻게",
      "어떤 회사예요", "모르는 번호예요",
      // Japanese
      "誰ですか", "どちら様", "なぜ私の番号を知っていますか",
      "何のことですか", "知らない番号です",
      // Arabic
      "من أنت", "من هذا", "كيف حصلت على رقمي",
      "ما هذا", "لا أعرفك", "من أي شركة",
      // Russian
      "кто это", "кто вы", "откуда у вас мой номер",
      "что это", "не знаю этот номер", "какая компания",
      // Thai
      "คุณเป็นใคร", "นี่ใคร", "ได้เบอร์ฉันมาจากไหน",
      "อะไรนี่", "ไม่รู้จักเบอร์นี้",
      // Hindi
      "कौन हो आप", "यह कौन है", "मेरा नंबर कैसे मिला",
      "यह क्या है", "नहीं जानता आपको",
      // Greek
      "ποιος είσαι", "ποιος είναι", "πώς βρήκες τον αριθμό μου",
      "τι είναι αυτό", "δεν ξέρω αυτόν τον αριθμό",
    ],
  },
  {
    key: "not_interested",
    phrases: [
      // English
      "not interested", "no interest", "pass", "no thanks",
      "no thank you", "not selling", "not for sale",
      "won't sell", "will not sell", "not going to sell",
      "don't want to sell", "dont want to sell",
      "not looking to sell", "not considering selling",
      // Contraction forms. "We are not looking to sell" matched; "We aren't
      // looking to sell" did not, and fell through to seller_interested.
      "aren't looking to sell", "arent looking to sell",
      "isn't looking to sell", "isnt looking to sell",
      "ain't looking to sell", "aint looking to sell",
      "aren't interested in selling", "arent interested in selling",
      "ain't interested in selling", "aint interested in selling",
      "aren't selling", "arent selling", "isn't selling", "isnt selling",
      "not considering it", "keeping it", "going to keep it",
      "going to keep the property", "holding onto it",
      "not ready to part with it", "plan to keep",
      "keeping the property", "not planning to sell",
      "please don't contact me again", "no need to follow up",
      "don't bother", "don't bother me",
      "don't waste my time", "waste of time",
      "no need to reach out again",
      // English slang / misspellings
      "nah", "nahh", "nahhh", "naw", "naww", "nope", "nopee",
      "hell no", "h*ll no", "heck no", "foh", "fk no",
      "aint selling", "ain't selling", "not sellin",
      "dont wanna sell", "dnt wanna sell",
      "im good", "i'm good", "all good",
      "hard pass", "big pass", "no way", "no wayy",
      "not intrested", "not intersted", "not intressted",
      "leave me alone", "leav me alone", "go away",
      "kick rocks", "pound sand", "beat it",
      // Spanish
      "no estoy interesado", "no estoy interesada",
      "no me interesa", "no quiero vender",
      "no está en venta", "no lo voy a vender",
      "no la voy a vender", "voy a conservarlo",
      "voy a conservarla", "no gracias",
      "no se vende", "no pienso vender",
      "no tiene precio", "no me llames más",
      "no nos interesa",
      // Portuguese
      "não tenho interesse", "nao tenho interesse",
      "não quero vender", "nao quero vender",
      "não está à venda", "nao esta a venda",
      "não vou vender", "nao vou vender",
      "vou manter", "não obrigado",
      "não é para vender", "não pense em vender",
      // Italian
      "non sono interessato", "non sono interessata",
      "non voglio vendere", "non è in vendita",
      "non la venderò", "me la tengo", "me lo tengo",
      "non ci penso a vendere", "nessun interesse",
      "no grazie",
      // French
      "pas intéressé", "pas interesse", "pas intéressée",
      "je ne veux pas vendre", "pas à vendre",
      "je vais garder", "aucun intérêt", "non merci",
      "je ne compte pas vendre",
      // German
      "nicht interessiert", "ich möchte nicht verkaufen",
      "ich mochte nicht verkaufen", "nicht zu verkaufen",
      "ich behalte es", "kein interesse", "nein danke",
      "kommt nicht in frage",
      // Vietnamese
      "không quan tâm", "không bán",
      "không muốn bán", "giữ lại", "không cần",
      // Polish
      "nie jestem zainteresowany", "nie jestem zainteresowana",
      "nie chcę sprzedawać", "nie na sprzedaż",
      "zatrzymam to", "nie dziękuję", "brak zainteresowania",
      // Hebrew
      "לא מעוניין", "לא מעוניינת", "לא למכירה",
      "לא רוצה למכור", "לא מוכן למכור", "שומר על זה",
      // Mandarin
      "不感兴趣", "不卖", "不出售", "不想卖",
      "没兴趣", "不考虑卖", "留着",
      // Korean
      "관심 없습니다", "팔지 않습니다", "매매 안 합니다",
      "관심 없어요", "안 팔아요", "팔 생각 없어요",
      // Japanese
      "興味ありません", "売りません", "売る気はありません",
      "結構です", "売るつもりはない", "興味がない",
      // Arabic
      "غير مهتم", "غير مهتمة", "ليست للبيع",
      "لا أريد البيع", "لا أبيع", "سأحتفظ بها",
      // Russian
      "не заинтересован", "не заинтересована", "не продаю",
      "не хочу продавать", "не продается", "не интересно",
      // Thai
      "ไม่สนใจ", "ไม่ขาย", "ไม่ต้องการขาย",
      "ไม่อยากขาย", "เก็บไว้เอง",
      // Hindi
      "रुचि नहीं है", "बेचना नहीं है", "नहीं बेचूंगा",
      "दिलचस्पी नहीं", "बिक्री के लिए नहीं है",
      // Greek
      "δεν ενδιαφέρομαι", "δεν πωλείται", "δεν θέλω να πουλήσω",
      "θα το κρατήσω", "δεν πρόκειται να πουλήσω",
    ],
  },
  {
    key: "already_listed",
    phrases: [
      // English
      "listed", "listing it", "listing the property",
      "put it on the market", "on the market",
      "working with a realtor", "working with an agent",
      "working with a broker", "have an agent", "have a realtor",
      "listed with an agent", "listed with a realtor",
      "mls", "zillow", "redfin", "trulia", "realtor.com",
      "already on the market", "under contract", "in escrow",
      "pending sale", "sale pending", "have a buyer",
      "already have a buyer", "currently listed",
      "accepting offers", "offer accepted",
      // Spanish
      "ya está listada", "ya está en el mercado",
      "está publicada", "esta publicada", "publicada en el mercado",
      "está listada", "esta listada",
      "tengo agente", "trabajo con un agente",
      "ya tiene comprador", "está en el mercado",
      "con un agente", "ya acepté una oferta",
      "en trámite", "bajo contrato",
      // Portuguese
      "já está listado", "já está no mercado",
      "tenho um agente", "trabalho com um agente",
      "já tem comprador", "está no mercado",
      "com uma imobiliária", "já aceitei uma oferta",
      "em processo", "sob contrato",
      // Italian
      "già in vendita", "già sul mercato",
      "ho un agente", "lavoro con un agente",
      "ho già un acquirente", "è sul mercato",
      "con un agente immobiliare", "offerta accettata",
      "in trattativa",
      // French
      "déjà mis en vente", "déjà sur le marché",
      "j'ai un agent", "je travaille avec un agent",
      "j'ai déjà un acheteur", "sur le marché",
      "offre acceptée", "sous contrat",
      // German
      "schon gelistet", "schon auf dem markt",
      "habe einen makler", "arbeite mit einem makler",
      "habe schon einen käufer", "auf dem markt",
      "angebot angenommen", "unter vertrag",
      // Vietnamese
      "đã đăng bán", "đang trên thị trường",
      "có môi giới rồi", "đã có người mua",
      "đã chấp nhận đề nghị",
      // Polish
      "już wystawiony", "już na rynku",
      "mam agenta", "pracuję z agentem",
      "mam już kupca", "na rynku",
      "oferta przyjęta", "pod umową",
      // Hebrew
      "כבר ברשימה", "כבר בשוק", "יש לי סוכן",
      "כבר יש קונה", "תחת חוזה",
      // Mandarin
      "已经挂牌", "在市场上", "有经纪人",
      "已经有买家", "在合同中",
      // Korean
      "이미 매물로 나왔어요", "시장에 나와 있어요",
      "중개사가 있어요", "이미 매수자가 있어요", "계약 중이에요",
      // Japanese
      "すでに掲載中", "市場に出ています", "エージェントがいます",
      "すでに買い手がいます", "契約中です",
      // Arabic
      "معروض بالفعل", "في السوق", "لدي وكيل",
      "لدي مشتري بالفعل", "تحت العقد",
      // Russian
      "уже выставлено", "на рынке", "у меня есть агент",
      "уже есть покупатель", "под контрактом",
      // Thai
      "ลงขายแล้ว", "อยู่ในตลาด", "มีนายหน้าแล้ว",
      "มีผู้ซื้อแล้ว", "อยู่ในสัญญา",
      // Hindi
      "पहले से लिस्ट है", "बाजार में है", "एजेंट है मेरे पास",
      "खरीदार मिल गया", "कॉन्ट्रैक्ट में है",
      // Greek
      "ήδη καταχωρημένο", "στην αγορά", "έχω μεσίτη",
      "ήδη έχω αγοραστή", "υπό συμβόλαιο",
    ],
  },
  {
    key: "need_more_money",
    phrases: [
      // English
      "too low", "way too low", "that's low", "thats low", "too cheap",
      "need more", "need more money", "want more", "need higher",
      "higher offer", "can you do better", "best price", "best offer",
      "lowball", "low ball", "lowballing me", "not enough",
      "not even close", "nowhere near", "way off", "way under",
      "come up on the price", "raise your offer",
      "worth more than that", "more than that",
      "that won't work for me", "that doesn't work",
      "i need more than that", "expecting more",
      "was hoping for more", "is that the best you can do",
      "i expected more", "that's insulting", "thats insulting",
      "need at least", "minimum is", "my floor is",
      // English slang / misspellings
      "lowballin", "lowballin me", "lo ball", "lo-ball",
      "thats cap", "that's cap", "nah thats too low",
      "cmon", "c'mon", "come on bruh", "u can do better",
      "do better", "step it up", "bring more to the table",
      "to low", "2 low", "wayyy to low", "wayy too low",
      "ridiculously low", "rediculous", "rediculus offer",
      "thats a joke", "thats a slap in the face",
      "not enuff", "not enuf", "aint enough", "ain't enough",
      // Spanish
      "es muy bajo", "muy bajo", "necesito más", "necesito mas",
      "suba la oferta", "no es suficiente",
      "esperaba más", "esperaba mas", "no alcanza",
      "es una oferta ridícula", "necesito al menos",
      "mi mínimo es",
      // Portuguese
      "muito baixo", "preciso de mais", "aumente a oferta",
      "não é suficiente", "nao e suficiente",
      "esperava mais", "não chega", "é uma oferta ridícula",
      "preciso de pelo menos",
      // Italian
      "troppo basso", "ho bisogno di più",
      "aumenta l'offerta", "non è abbastanza",
      "mi aspettavo di più", "è un'offerta ridicola",
      "ho bisogno di almeno",
      // French
      "trop bas", "j'ai besoin de plus",
      "augmentez votre offre", "ce n'est pas assez",
      "je m'attendais à plus", "c'est ridicule comme offre",
      // German
      "zu niedrig", "ich brauche mehr",
      "erhöhen sie ihr angebot", "nicht genug",
      "ich habe mehr erwartet", "lächerliches angebot",
      // Vietnamese
      "thấp quá", "cần nhiều hơn",
      "tăng đề nghị lên", "không đủ",
      "mong nhiều hơn",
      // Polish
      "za mało", "potrzebuję więcej",
      "zwiększ ofertę", "to nie wystarczy",
      "spodziewałem się więcej",
      // Hebrew
      "זה נמוך מדי", "צריך יותר", "תעלה את ההצעה",
      "לא מספיק", "ציפיתי ליותר",
      // Mandarin
      "太低了", "需要更多", "提高报价",
      "不够", "出价太低",
      // Korean
      "너무 낮아요", "더 필요합니다", "제안을 올려주세요",
      "충분하지 않아요", "더 높은 가격이 필요해요",
      // Japanese
      "低すぎます", "もっと必要です", "オファーを上げてください",
      "足りません", "期待していた金額より低い",
      // Arabic
      "قليل جدا", "أحتاج أكثر", "ارفع العرض",
      "غير كافي", "كنت أتوقع أكثر",
      // Russian
      "слишком мало", "нужно больше", "повысьте предложение",
      "недостаточно", "ожидал больше",
      // Thai
      "ต่ำเกินไป", "ต้องการมากกว่า", "เพิ่มราคา",
      "ไม่พอ", "คาดหวังมากกว่านี้",
      // Hindi
      "बहुत कम है", "ज्यादा चाहिए", "ऑफर बढ़ाओ",
      "काफी नहीं है", "उम्मीद ज्यादा थी",
      // Greek
      "πολύ χαμηλά", "χρειάζομαι περισσότερα", "ανεβάστε την προσφορά",
      "δεν αρκεί", "περίμενα περισσότερα",
    ],
  },
  {
    key: "need_time",
    phrases: [
      // English
      "need time", "need more time", "not ready yet", "not ready",
      "later", "maybe later", "sometime later", "not right now",
      "not at this time", "not yet", "check back", "check back later",
      "circle back", "circle back later", "follow up later",
      "not in a rush", "no rush on my end",
      "thinking about it", "still deciding", "still thinking",
      "need to think", "need to think about it",
      "not sure yet", "give me some time", "give me time",
      "next year", "few months", "down the road", "eventually",
      "not today", "not this week", "not this month",
      "maybe in a few", "will reach out when ready",
      "touch base later", "not the right time",
      "timing isn't right", "bad timing",
      // English slang / misspellings
      "gimme time", "gimme some time", "gimmie time",
      "not rn", "not rn bro", "maybe l8r", "l8r",
      "hmu later", "hit me up later", "hit me later",
      "lmk later", "lemmie think", "lemme think",
      "idk yet", "idk rn", "stil thinking", "stil deciding",
      "not redy", "not redy yet", "eventualy",
      "down the line", "sometime down the line",
      // Spanish
      "necesito tiempo", "no estoy listo", "no estoy lista",
      "más adelante", "mas adelante",
      "lo estoy pensando", "todavía no", "todavia no",
      "no es el momento", "más tarde",
      "vuelve a llamar después", "cuando esté listo",
      // Portuguese
      "preciso de tempo", "não estou pronto", "nao estou pronto",
      "não estou pronta", "mais para frente",
      "ainda estou pensando", "ainda não", "ainda nao",
      "não é o momento certo", "mais tarde",
      "quando estiver pronto",
      // Italian
      "ho bisogno di tempo", "non sono pronto",
      "non sono pronta", "più avanti",
      "ci sto ancora pensando", "non ancora",
      "non è il momento giusto", "più tardi",
      "quando sarò pronto",
      // French
      "j'ai besoin de temps", "pas encore prêt", "pas encore pret",
      "plus tard", "j'y réfléchis encore",
      "pas encore", "ce n'est pas le bon moment",
      "quand je serai prêt",
      // German
      "brauche zeit", "noch nicht bereit",
      "später", "ich denke noch darüber nach",
      "noch nicht", "der zeitpunkt ist nicht gut",
      "wenn ich bereit bin",
      // Vietnamese
      "cần thêm thời gian", "chưa sẵn sàng",
      "sau này", "đang suy nghĩ",
      "chưa phải lúc", "khi nào sẵn sàng",
      // Polish
      "potrzebuję czasu", "nie jestem gotowy",
      "nie jestem gotowa", "później",
      "jeszcze myślę", "jeszcze nie",
      "to nie jest dobry moment",
      // Hebrew
      "צריך זמן", "לא מוכן עדיין", "אולי אחר כך",
      "אני חושב על זה", "לא עכשיו", "עוד לא",
      // Mandarin
      "需要时间", "还没准备好", "以后再说",
      "我在考虑", "现在不行", "还没决定",
      // Korean
      "시간이 필요합니다", "아직 준비 안 됐어요", "나중에요",
      "생각 중입니다", "지금은 아니에요",
      // Japanese
      "時間が必要です", "まだ準備ができていません", "後で",
      "考え中です", "今はだめです", "まだです",
      // Arabic
      "أحتاج وقت", "لست مستعدا بعد", "لاحقا",
      "أفكر في الأمر", "ليس الآن", "لم أقرر بعد",
      // Russian
      "нужно время", "ещё не готов", "позже",
      "я думаю об этом", "не сейчас", "ещё не решил",
      // Thai
      "ต้องการเวลา", "ยังไม่พร้อม", "ไว้ทีหลัง",
      "กำลังคิดอยู่", "ไม่ใช่ตอนนี้",
      // Hindi
      "समय चाहिए", "अभी तैयार नहीं", "बाद में",
      "सोच रहा हूं", "अभी नहीं",
      // Greek
      "χρειάζομαι χρόνο", "δεν είμαι έτοιμος ακόμα", "αργότερα",
      "το σκέφτομαι", "όχι τώρα",
    ],
  },
  {
    key: "need_family_ok",
    phrases: [
      // English
      "need to talk to my wife", "need to ask my wife",
      "check with my wife", "need to talk to my husband",
      "need to ask my husband", "check with my husband",
      "need to talk to my spouse", "check with my spouse",
      "need to talk to my partner", "check with my partner",
      "need to discuss with family", "need to talk to my family",
      "need family approval", "family needs to agree",
      "need to check with my", "need to ask my",
      "waiting on my partner", "waiting on my spouse",
      "have to run it by", "run it by my",
      "my kids need to decide", "my children need to decide",
      "co-owner needs to agree", "multiple owners need to agree",
      "need to talk to my brother", "need to talk to my sister",
      "need to talk to my mom", "need to talk to my dad",
      "need to talk to my parents", "need my family's blessing",
      "family has to agree", "all owners need to agree",
      // English slang / misspellings
      "gotta talk to my wife", "gotta ask my wife",
      "gotta talk to the mrs", "gotta run it by the wife",
      "gotta run it by the hubby", "gotta ask the hubby",
      "lemme talk to my fam", "gotta check with fam",
      "wifey gotta approve", "hubby gotta approve",
      "need to talk to my ol lady",
      // Spanish
      "hablar con mi esposa", "hablar con mi esposo",
      "hablar con mi familia", "necesito consultarlo",
      "mi esposa tiene que decidir", "mi esposo tiene que decidir",
      "todos los dueños tienen que estar de acuerdo",
      "mis hijos tienen que decidir",
      "consultar con mi hermano", "consultar con mi hermana",
      "necesito la aprobación de mi familia",
      // Portuguese
      "falar com minha esposa", "falar com meu marido",
      "falar com a família", "preciso consultar",
      "minha esposa precisa decidir", "meu marido precisa decidir",
      "todos os proprietários precisam concordar",
      "meus filhos precisam decidir",
      // Italian
      "parlare con mia moglie", "parlare con mio marito",
      "parlare con la famiglia", "devo consultare",
      "mia moglie deve decidere", "mio marito deve decidere",
      "tutti i proprietari devono essere d'accordo",
      // French
      "parler avec ma femme", "parler avec mon mari",
      "consulter ma famille", "ma femme doit décider",
      "mon mari doit décider", "tous les propriétaires doivent être d'accord",
      // German
      "mit meiner frau besprechen", "mit meinem mann besprechen",
      "mit der familie besprechen", "meine frau muss entscheiden",
      "mein mann muss entscheiden",
      // Vietnamese
      "hỏi ý kiến vợ", "hỏi ý kiến chồng",
      "bàn với gia đình", "vợ tôi phải đồng ý",
      "chồng tôi phải đồng ý",
      // Polish
      "porozmawiać z żoną", "porozmawiać z mężem",
      "skonsultować z rodziną", "żona musi zdecydować",
      "mąż musi zdecydować",
      // Hebrew
      "צריך לדבר עם אשתי", "צריך לדבר עם בעלי",
      "המשפחה צריכה להסכים",
      // Mandarin
      "需要和老婆商量", "需要和老公商量",
      "需要和家人商量", "家人需要同意",
      // Korean
      "아내와 상의해야 해요", "남편과 상의해야 해요",
      "가족과 상의해야 해요",
      // Japanese
      "妻と相談しなければ", "夫と相談しなければ",
      "家族と相談が必要です",
      // Arabic
      "أحتاج أتكلم مع زوجتي", "أحتاج أتكلم مع زوجي",
      "العائلة لازم توافق",
      // Russian
      "нужно поговорить с женой", "нужно поговорить с мужем",
      "семья должна согласиться",
      // Thai
      "ต้องคุยกับภรรยา", "ต้องคุยกับสามี",
      "ครอบครัวต้องเห็นด้วย",
      // Hindi
      "पत्नी से बात करनी होगी", "पति से बात करनी होगी",
      "परिवार की सहमति चाहिए",
      // Greek
      "πρέπει να μιλήσω με τη γυναίκα μου",
      "πρέπει να μιλήσω με τον άντρα μου",
      "η οικογένεια πρέπει να συμφωνήσει",
    ],
  },
  {
    key: "send_offer_first",
    phrases: [
      // English
      "what's your offer", "what is your offer", "what's the offer",
      "what's the proposal", "what is the proposal", "what's your proposal",
      "what is your proposal", "send proposal", "send me a proposal",
      "send me the proposal", "send a proposal", "the proposal",
      "send offer", "send me an offer", "send me the offer",
      "send me a number", "send me the number", "what's the number",
      "how much can you pay", "what can you pay", "what will you pay",
      "how much will you give", "make me an offer", "give me an offer",
      "what are you offering", "what's your number", "your number first",
      "give me a number", "give me a price", "tell me the price",
      "what do you pay for properties like this",
      "send first", "offer first", "show me the number",
      "what's it worth to you", "how much is it worth to you",
      "what would you offer", "ballpark figure",
      // English slang / misspellings
      "wats ur offer", "wat u offerin", "whats the #",
      "gimme a number", "gimme a #", "give me a #",
      "how much u willin to pay", "how much u gonna give",
      "throw me a number", "shoot me a number",
      "whatcha offering", "whatchu offerin",
      "jus send the offer", "just send it",
      // Spanish
      "cuánto ofrecen", "cuanto ofrecen",
      "mándame una oferta", "mandame una oferta",
      "dime el precio", "cuál es tu oferta", "cual es tu oferta",
      "cuánto me das", "cuanto me das",
      "primero la oferta", "dime un número",
      "cuánto pagas por propiedades así",
      // Portuguese
      "quanto você paga", "quanto voce paga",
      "me manda uma proposta", "qual é sua oferta",
      "qual e sua oferta", "me diz o valor",
      "quanto me oferece", "a proposta primeiro",
      "me dá um número",
      // Italian
      "quanto offri", "mandami un'offerta",
      "qual è la tua offerta", "dimmi il prezzo",
      "quanto mi dai", "prima l'offerta",
      "dammi un numero",
      // French
      "combien offrez-vous", "envoyez-moi une offre",
      "quelle est votre offre", "dites-moi le prix",
      "combien me donnez-vous", "l'offre d'abord",
      // German
      "wie viel bieten sie", "schicken sie mir ein angebot",
      "was ist ihr angebot", "sagen sie mir den preis",
      "wie viel geben sie mir", "angebot zuerst",
      // Vietnamese
      "đề nghị bao nhiêu", "gửi đề nghị cho tôi",
      "đề nghị của bạn là gì", "giá bao nhiêu",
      // Polish
      "ile oferujecie", "prześlijcie ofertę",
      "jaka jest wasza oferta", "powiedzcie mi cenę",
      // Hebrew
      "מה ההצעה שלך", "שלח לי הצעה", "כמה אתה מציע",
      "תשלח מספר", "מה אתה נותן",
      // Mandarin
      "你出多少钱", "给我个报价", "你的出价是多少",
      "先出价", "价格多少",
      // Korean
      "얼마 제안하세요", "제안서를 보내주세요", "가격이 얼마예요",
      "먼저 제안해 주세요",
      // Japanese
      "いくらですか", "オファーを送ってください",
      "価格を教えてください", "まずオファーを",
      // Arabic
      "كم تعرض", "أرسل لي عرض", "ما هو عرضك",
      "العرض أولا", "كم السعر",
      // Russian
      "сколько предлагаете", "отправьте мне предложение",
      "какое ваше предложение", "сначала предложение",
      // Thai
      "เสนอเท่าไหร่", "ส่งข้อเสนอมา", "ราคาเท่าไหร่",
      // Hindi
      "कितना देंगे", "ऑफर भेजो", "आपकी पेशकश क्या है",
      "पहले ऑफर दो",
      // Greek
      "πόσα προσφέρετε", "στείλτε μου μια προσφορά",
      "ποια είναι η προσφορά σας",
    ],
  },
  {
    key: "tenant_issue",
    phrases: [
      // English
      "tenant", "tenants", "renter", "renters", "occupied",
      // "tenanted" is standard landlord phrasing and was absent entirely:
      // "Both units are occupied" classified tenant_occupied while "Both units
      // are tenanted" fell to unclear. Live case 2026-09-10, +13058426269.
      "tenanted", "tenented", "is tenanted", "are tenanted",
      "lease", "renting it out", "has tenants", "people living there",
      "someone living there", "can't kick them out",
      "eviction", "evicting", "need to evict",
      "section 8", "housing voucher", "hud tenant",
      "problem tenant", "bad tenant", "tenant won't leave",
      "lease ends", "lease doesn't end", "month to month",
      "long-term tenant", "tenant in place", "currently rented",
      "tenant has rights", "tenant protections",
      // English slang / misspellings
      "tennant", "tennants", "tenet", "tenent",
      "ppl living there", "someone livin there",
      "cant get em out", "cant kick em out",
      "squatter", "squatters", "squater",
      "they wont leave", "wont move out",
      "got renters in it", "rented out rn",
      // Spanish
      "inquilino", "inquilinos", "arrendatario", "arrendatarios",
      "está ocupada", "está rentada", "rentada", "rentado",
      "no puedo sacar al inquilino", "está alquilada",
      "tiene inquilinos", "desalojo", "sección 8",
      "el inquilino no se quiere ir",
      // Portuguese
      "está alugado", "está alugada",
      "locatário", "locatária", "locatários",
      "não posso despejar", "tem inquilinos",
      "despejo", "alugado",
      // Italian
      "affittato", "affittata", "locatario", "locataria",
      "locatari", "non riesco a sfrattare",
      "ha degli inquilini", "sfratto",
      // French
      "loué", "louée", "locataire", "locataires",
      "ne peut pas expulser", "a des locataires",
      "expulsion",
      // German
      "vermietet", "mieter", "mieterin",
      "kann nicht rauswerfen", "hat mieter",
      "räumung",
      // Vietnamese
      "đang cho thuê", "có người thuê",
      "người thuê", "không thể đuổi",
      // Polish
      "wynajmowane", "lokator", "lokatorka",
      "nie mogę wyeksmitować", "ma lokatorów",
      // Hebrew
      "שוכר", "שוכרים", "מושכר",
      "יש דיירים", "לא יכול לפנות אותם",
      // Mandarin
      "租客", "有租客", "已租出",
      "无法赶走租客", "有人住",
      // Korean
      "세입자", "세입자가 있어요", "임대 중이에요",
      "내보낼 수 없어요",
      // Japanese
      "テナント", "入居者がいます", "賃貸中です",
      "退去できません",
      // Arabic
      "مستأجر", "يوجد مستأجرين", "مؤجر",
      "لا أستطيع إخراجهم",
      // Russian
      "арендатор", "есть арендаторы", "сдано в аренду",
      "не могу выселить",
      // Thai
      "ผู้เช่า", "มีผู้เช่าอยู่", "ให้เช่าอยู่",
      "ไล่ผู้เช่าไม่ได้",
      // Hindi
      "किरायेदार", "किरायेदार है", "भाड़े पर है",
      "निकाल नहीं सकता",
      // Greek
      "ενοικιαστής", "έχει ενοικιαστές", "ενοικιάζεται",
      "δεν μπορώ να τους βγάλω",
    ],
  },
  {
    key: "condition_bad",
    phrases: [
      // English
      "needs work", "needs a lot of work", "bad shape", "bad condition",
      "poor condition", "rough shape", "rough condition",
      "foundation issues", "foundation problems", "cracked foundation",
      "roof damage", "roof needs replacing", "bad roof",
      "fire damage", "fire damaged", "burned", "burnt",
      "flood damage", "water damage", "mold", "mold issues",
      "major repairs needed", "major issues",
      "fixer", "fixer upper", "as is", "as-is",
      "code violations", "code violation", "condemned",
      "uninhabitable", "falling apart",
      "structural issues", "structural damage", "structural problems",
      "needs everything", "gut job", "tear down", "teardown",
      "hoarder", "hoarder house", "hoarder situation",
      "needs total renovation", "major renovation needed",
      "hazardous", "environmental issues", "asbestos",
      // English slang / misspellings
      "fixer uper", "fixr upper", "fixer-upper",
      "fallin apart", "fallin down", "falling down",
      "trashed", "its trashed", "place is trashed",
      "its a dump", "its a wreck", "total wreck",
      "beat up", "beat down", "ran down", "run down",
      "needs alot of work", "needs alotta work",
      "moldy", "moldey", "got mold",
      "roofs leaking", "roof is leakin",
      "condemed", "uninhabitable", "unlivable",
      "needs everyting", "needs everthing",
      // Spanish
      "necesita reparaciones", "está en mal estado",
      "muchos daños", "necesita mucho trabajo",
      "problemas estructurales", "daños por agua",
      "moho", "necesita todo", "está deteriorada",
      // Portuguese
      "precisa de reparos", "está em mau estado",
      "muitos danos", "precisa de muito trabalho",
      "problemas estruturais", "danos de água",
      "mofo", "precisa de tudo",
      // Italian
      "ha bisogno di riparazioni", "in cattive condizioni",
      "molti danni", "ha bisogno di molto lavoro",
      "problemi strutturali", "danni d'acqua",
      "muffa", "ha bisogno di tutto",
      // French
      "besoin de réparations", "mauvais état",
      "beaucoup de dégâts", "besoin de beaucoup de travail",
      "problèmes structurels", "dégâts des eaux",
      // German
      "renovierungsbedürftig", "schlechter zustand",
      "viele schäden", "viel arbeit nötig",
      "strukturelle probleme", "wasserschäden",
      // Vietnamese
      "cần sửa chữa", "tình trạng xấu",
      "nhiều hư hỏng", "cần nhiều việc",
      // Polish
      "wymaga remontu", "zły stan",
      "dużo uszkodzeń", "potrzeba dużo pracy",
      // Hebrew
      "צריך שיפוץ", "מצב רע", "נזקי מים",
      "בעיות מבניות", "גג דולף", "עובש",
      // Mandarin
      "需要修理", "状况很差", "漏水",
      "结构问题", "屋顶损坏", "发霉",
      // Korean
      "수리가 필요해요", "상태가 안 좋아요", "누수",
      "구조적 문제", "지붕 손상", "곰팡이",
      // Japanese
      "修理が必要", "状態が悪い", "雨漏り",
      "構造的な問題", "屋根の損傷", "カビ",
      // Arabic
      "يحتاج إصلاح", "حالة سيئة", "تسرب مياه",
      "مشاكل هيكلية", "السقف تالف",
      // Russian
      "нужен ремонт", "плохое состояние", "протечка",
      "структурные проблемы", "крыша повреждена", "плесень",
      // Thai
      "ต้องซ่อม", "สภาพไม่ดี", "น้ำรั่ว",
      "ปัญหาโครงสร้าง", "หลังคาเสียหาย",
      // Hindi
      "मरम्मत चाहिए", "खराब हालत", "पानी रिसाव",
      "नींव की समस्या", "छत की समस्या",
      // Greek
      "χρειάζεται επισκευή", "κακή κατάσταση", "υγρασία",
      "δομικά προβλήματα", "ζημιά στη στέγη",
    ],
  },
  {
    key: "probate",
    phrases: [
      // English
      "probate", "in probate", "going through probate",
      "estate", "family estate", "inherited", "inheritance",
      "inherited the property", "just inherited", "recently inherited",
      "deceased owner", "owner passed away", "owner died",
      "passed away", "recently passed", "just passed",
      "executor of the estate", "administrator of the estate",
      "estate attorney", "estate lawyer", "trust",
      "living trust", "revocable trust", "irrevocable trust",
      "heir", "heirs", "beneficiary",
      // Spanish
      "herencia", "sucesión", "sucesion",
      "heredé la propiedad", "herede la propiedad",
      "el dueño falleció", "el propietario falleció",
      "en sucesión", "albacea",
      // Portuguese
      "herança", "espólio", "espolio",
      "herdei o imóvel", "herdei o imovel",
      "o proprietário faleceu", "em inventário",
      "inventario", "executor",
      // Italian
      "eredità", "successione",
      "ho ereditato la proprietà", "il proprietario è morto",
      "in successione", "esecutore testamentario",
      // French
      "héritage", "succession",
      "j'ai hérité la propriété", "le propriétaire est décédé",
      "en succession", "exécuteur testamentaire",
      // German
      "erbschaft", "nachlassgericht",
      "ich habe das grundstück geerbt", "der eigentümer ist gestorben",
      "im nachlassverfahren", "testamentsvollstrecker",
      // Vietnamese
      "thừa kế", "di sản",
      "thừa hưởng bất động sản", "chủ nhà đã mất",
      // Polish
      "spadek", "postępowanie spadkowe",
      "odziedziczyłem nieruchomość", "właściciel zmarł",
      // Hebrew
      "צוואה", "ירושה", "עיזבון",
      "הבעלים נפטר", "יורשים",
      // Mandarin
      "遗产继承", "继承了房产", "业主去世了",
      "遗嘱", "继承人",
      // Korean
      "상속", "유산", "상속받았어요",
      "소유자가 돌아가셨어요", "상속인",
      // Japanese
      "相続", "遺産", "相続しました",
      "オーナーが亡くなりました", "相続人",
      // Arabic
      "ميراث", "تركة", "ورثت العقار",
      "المالك توفي", "ورثة",
      // Russian
      "наследство", "наследовал имущество",
      "владелец умер", "наследник",
      // Thai
      "มรดก", "มรดกที่ดิน", "สืบทอดมา",
      "เจ้าของเสียชีวิตแล้ว", "ทายาท",
      // Hindi
      "विरासत", "विरासत में मिली", "मालिक गुजर गया",
      "वारिस",
      // Greek
      "κληρονομιά", "κληρονόμησα το ακίνητο",
      "ο ιδιοκτήτης πέθανε", "κληρονόμος",
    ],
  },
  {
    key: "divorce",
    phrases: [
      // English
      "going through divorce", "in the middle of a divorce",
      "divorce", "divorcing my",
      "my ex-wife", "my ex-husband", "my ex-spouse", "my ex",
      "separation", "separating from", "divorce settlement",
      "divorce proceedings", "court order to sell",
      "judge has to approve", "divorce decree",
      "ex won't agree", "ex has to sign",
      "marital dispute", "marriage dissolution",
      // Spanish
      "divorciándome", "divorciandome", "divorcio",
      "mi ex", "mi ex esposa", "mi ex esposo",
      "separación", "separacion",
      "orden judicial para vender", "decreto de divorcio",
      // Portuguese
      "divorciando", "divórcio", "divorcio",
      "meu ex", "minha ex-esposa", "meu ex-marido",
      "separação", "separacao",
      "ordem judicial para vender",
      // Italian
      "divorziando", "divorzio",
      "mia ex", "mia ex moglie", "mio ex marito",
      "separazione", "decreto di divorzio",
      // French
      "en train de divorcer", "divorce",
      "mon ex", "ma femme et moi divorçons",
      "séparation", "décision de justice de vendre",
      // German
      "scheidung", "in scheidung",
      "mein ex", "meine ex-frau", "mein ex-mann",
      "trennung", "gerichtliche anordnung zu verkaufen",
      // Vietnamese
      "đang ly hôn", "ly hôn",
      "vợ cũ", "chồng cũ",
      "phân ly", "tòa án yêu cầu bán",
      // Polish
      "w trakcie rozwodu", "rozwód",
      "moja była żona", "mój były mąż",
      "separacja", "nakaz sądowy sprzedaży",
      // Hebrew
      "גירושין", "בהליך גירושין", "האקס שלי",
      "האקסית שלי", "פירוד",
      // Mandarin
      "离婚", "正在离婚", "前妻",
      "前夫", "分居",
      // Korean
      "이혼", "이혼 중이에요", "전 아내",
      "전 남편", "별거",
      // Japanese
      "離婚", "離婚中です", "元妻",
      "元夫", "別居",
      // Arabic
      "طلاق", "في طلاق", "طليقتي",
      "طليقي", "انفصال",
      // Russian
      "развод", "в процессе развода", "бывшая жена",
      "бывший муж", "раздельное проживание",
      // Thai
      "หย่าร้าง", "กำลังหย่า", "อดีตสามี",
      "อดีตภรรยา", "แยกกันอยู่",
      // Hindi
      "तलाक", "तलाक की प्रक्रिया में", "पूर्व पत्नी",
      "पूर्व पति", "अलगाव",
      // Greek
      "διαζύγιο", "σε διαδικασία διαζυγίου",
      "πρώην σύζυγος", "χωρισμός",
    ],
  },
  {
    key: "financial_distress",
    phrases: [
      // English
      "behind on payments", "behind on mortgage", "missed payments",
      "can't make payments", "can't afford the mortgage",
      "foreclosure", "pre-foreclosure", "facing foreclosure",
      "notice of default", "default notice", "nod",
      "owe back taxes", "back taxes", "tax lien",
      "liens on the property", "judgement lien",
      "can't afford", "underwater on the mortgage",
      "owe more than it's worth", "upside down on it",
      "bankruptcy", "filing bankruptcy", "in bankruptcy",
      "chapter 7", "chapter 13", "chapter 11",
      "sheriff sale", "tax sale", "auction",
      "losing the property", "about to lose it",
      // Spanish
      "atrasado en pagos", "atrasada en pagos",
      "ejecución hipotecaria", "embargo",
      "deudas de impuestos", "no puedo pagar",
      "debo más de lo que vale",
      "declaración de quiebra", "en quiebra",
      "lien de impuestos", "por embargar",
      // Portuguese
      "atrasado nos pagamentos", "atrasada nos pagamentos",
      "execução hipotecária",
      "impostos atrasados", "não consigo pagar",
      "devo mais do que vale",
      "falência", "em falência",
      // Italian
      "in ritardo sui pagamenti",
      "preclusione", "pignoramento",
      "tasse arretrate", "non riesco a pagare",
      "devo più di quanto vale",
      "fallimento", "in bancarotta",
      // French
      "en retard sur les paiements",
      "saisie immobilière",
      "impôts impayés", "je n'arrive pas à payer",
      "je dois plus que ça vaut",
      "faillite",
      // German
      "mit zahlungen im rückstand",
      "zwangsvollstreckung",
      "rückständige steuern", "ich kann nicht zahlen",
      "ich schulde mehr als es wert ist",
      "insolvenz", "konkurs",
      // Vietnamese
      "trễ thanh toán", "tịch biên",
      "thuế chưa trả", "không thể trả",
      "nợ nhiều hơn giá trị",
      // Polish
      "zalegam z płatnościami",
      "egzekucja hipoteczna",
      "zaległe podatki", "nie mogę zapłacić",
      "jestem pod wodą",
      // Hebrew
      "פיגורים בתשלומים", "עיקול", "חובות על הנכס",
      "לא יכול לשלם", "פשיטת רגל",
      // Mandarin
      "拖欠贷款", "止赎", "欠税",
      "付不起", "负债超过房价", "破产",
      // Korean
      "대출 납부 연체", "압류", "체납 세금",
      "납부할 수 없어요", "매각이 대출보다 낮아요", "파산",
      // Japanese
      "ローン滋納", "差し押さえ", "滋納税",
      "支払えません", "ローンが価値を超えています", "破産",
      // Arabic
      "متأخر في الدفع", "حجز عقاري", "ضرائب متأخرة",
      "لا أستطيع الدفع", "إفلاس",
      // Russian
      "задолженность по кредиту", "взыскание", "налоговая задолженность",
      "не могу платить", "банкротство",
      // Thai
      "ค้างชำระ", "ยึดทรัพย์สิน", "ภาษีค้างจ่าย",
      "จ่ายไม่ไหว", "ล้มละลาย",
      // Hindi
      "लोन की किस्त बकाया", "जब्ती", "टैक्स बकाया",
      "भुगतान नहीं कर सकता", "दिवालिया",
      // Greek
      "καθυστέρηση πληρωμής", "κατάσχεση", "καθυστερούμενοι φόροι",
      "δεν μπορώ να πληρώσω", "πτώχευση",
    ],
  },
  {
    key: "has_other_buyer",
    phrases: [
      // English
      "have another offer", "got another offer", "received another offer",
      "someone else offered", "already have a buyer",
      "working with someone else", "another investor interested",
      "another buyer", "other interested parties",
      "competing offer", "better offer on the table",
      "considering other offers", "multiple offers",
      "another company offered", "someone offered more",
      // Spanish
      "tengo otra oferta", "ya tengo comprador",
      "otro comprador interesado",
      "alguien más ofreció", "otras ofertas",
      "ya me ofrecieron más",
      // Portuguese
      "tenho outra proposta", "já tenho comprador",
      "outro comprador interessado",
      "alguém mais ofereceu", "outras propostas",
      // Italian
      "ho un'altra offerta", "ho già un acquirente",
      "un altro acquirente interessato",
      "qualcun altro ha offerto",
      // French
      "j'ai une autre offre", "j'ai déjà un acheteur",
      "un autre acheteur intéressé",
      // German
      "ich habe ein anderes angebot", "ich habe schon einen käufer",
      "ein anderer interessent",
      // Vietnamese
      "có đề nghị khác rồi", "đã có người mua rồi",
      // Polish
      "mam inną ofertę", "mam już kupca",
      "inny kupiec jest zainteresowany",
      // Hebrew
      "יש לי הצעה אחרת", "כבר יש קונה", "מישהו אחר הציע",
      // Mandarin
      "有其他报价", "已经有买家了", "别人出价更高",
      // Korean
      "다른 제안이 있어요", "이미 매수자가 있어요",
      // Japanese
      "他にオファーがあります", "すでに買い手がいます",
      // Arabic
      "لدي عرض آخر", "لدي مشتري بالفعل",
      // Russian
      "есть другое предложение", "уже есть покупатель",
      // Thai
      "มีข้อเสนออื่นแล้ว", "มีผู้ซื้อแล้ว",
      // Hindi
      "दूसरी पेशकश है", "पहले से खरीदार है",
      // Greek
      "έχω άλλη προσφορά", "ήδη έχω αγοραστή",
    ],
  },
  {
    key: "wants_retail",
    phrases: [
      // English
      "want full price", "want full market value",
      "looking for market value", "looking for market price",
      "need retail", "not doing below market",
      "my asking price", "i know what it's worth",
      "i know the value", "worth more on the open market",
      "get more on the market", "list it for more",
      "won't take below asking", "retail price",
      "i'll get more with an agent",
      // Spanish
      "quiero precio de mercado", "quiero precio completo",
      "sé lo que vale", "se lo que vale",
      "no haré menos del mercado",
      "precio justo de mercado",
      // Portuguese
      "quero preço de mercado", "quero o valor cheio",
      "sei o que vale", "não vou aceitar menos",
      // Italian
      "voglio il prezzo di mercato", "voglio il pieno valore",
      "so quanto vale", "non accetto meno",
      // French
      "je veux le prix du marché", "je veux la valeur complète",
      "je sais ce que ça vaut", "je n'accepte pas moins",
      // German
      "ich will marktpreis", "ich will den vollen wert",
      "ich weiß was es wert ist", "nicht unter marktpreis",
      // Vietnamese
      "muốn giá thị trường", "biết giá trị",
      "không bán dưới giá thị trường",
      // Polish
      "chcę ceny rynkowej", "wiem ile to warte",
      "nie poniżej ceny rynkowej",
      // Hebrew
      "רוצה מחיר שוק", "אני יודע מה זה שווה",
      "לא מתחת למחיר השוק",
      // Mandarin
      "要市场价", "我知道值多少", "不会低于市场价",
      // Korean
      "시장 가격을 원해요", "얼마인지 알아요", "시세 이하로는 안 팔아요",
      // Japanese
      "市場価格が欲しいです", "価値を知っています", "市場価格以下は受けません",
      // Arabic
      "أريد سعر السوق", "أعرف قيمته", "لن أبيع بأقل من السوق",
      // Russian
      "хочу рыночную цену", "я знаю сколько это стоит",
      "не ниже рыночной цены",
      // Thai
      "ต้องการราคาตลาด", "รู้ว่ามันคุ้มเท่าไหร่",
      // Hindi
      "बाजार मूल्य चाहिए", "मुझे पता है कितना है",
      // Greek
      "θέλω τιμή αγοράς", "ξέρω πόσο αξίζει",
    ],
  },
  {
    key: "needs_call",
    phrases: [
      // English
      "call me", "give me a call", "can you call me",
      "prefer to talk", "rather talk on the phone",
      "let's talk", "phone call", "call me back",
      "call me at", "you can reach me at",
      "give me a ring", "prefer a call",
      "better to talk", "easier to explain over the phone",
      // English slang / misspellings
      // Round 11 (owner P0 2026-10-09): "hit me up" / "hmu" is a text, not a
      // phone-call request.
      "hit my line", "ring me", "ring me up",
      "call my cell", "jus call me", "just call",
      "rather talk than text", "lets talk on the phone",
      "can u call", "can u call me", "plz call", "pls call",
      // Spanish
      "llámame", "puedes llamarme", "me llamas",
      "prefiero hablar por teléfono",
      "mejor hablamos", "llama a este número",
      // Portuguese
      "me liga", "pode me ligar", "me ligue",
      "prefiro falar por telefone",
      "melhor falar", "ligue para este número",
      // Italian
      "chiamami", "puoi chiamarmi", "mi chiama",
      "preferisco parlare per telefono",
      "meglio parlare",
      // French
      "appelez-moi", "pouvez-vous m'appeler",
      "préfère parler", "parler par téléphone",
      "appelez ce numéro",
      // German
      "ruf mich an", "können sie mich anrufen",
      "lieber telefonieren", "mich anrufen",
      // Vietnamese
      "gọi cho tôi", "bạn có thể gọi tôi",
      "muốn nói chuyện điện thoại",
      // Polish
      "zadzwoń do mnie", "czy możesz zadzwonić",
      "wolę rozmawiać przez telefon",
      // Hebrew
      "תתקשר אלי", "אני מעדיף טלפון", "תרים לי טלפון",
      // Mandarin
      "给我打电话", "我喜欢打电话", "打电话给我",
      // Korean
      "전화해 주세요", "전화 통화가 좋겠어요", "전화주세요",
      // Japanese
      "電話してください", "電話の方がいいです", "電話ください",
      // Arabic
      "اتصل بي", "أفضل الهاتف", "كلمني تليفون",
      // Russian
      "позвоните мне", "предпочитаю по телефону", "перезвоните",
      // Thai
      "โทรหาฉัน", "ชอบคุยทางโทรศัพท์มากกว่า", "โทรมานะ",
      // Hindi
      "मुझे कॉल करो", "फोन पर बात करना चाहूंगा", "फोन करो",
      // Greek
      "τηλεφώνησέ μου", "προτιμώ τηλέφωνο", "πάρε με τηλέφωνο",
    ],
  },
  {
    key: "needs_email",
    phrases: [
      // English
      "email me", "send me an email", "send to my email",
      "prefer email", "contact me by email", "reach me by email",
      "send it to my email", "use my email",
      "shoot me an email",
      // Spanish
      "mándame un correo", "envíame un email",
      "enviame un email", "prefiero correo",
      "contáctame por correo",
      // Portuguese
      "me manda um e-mail", "manda um e-mail",
      "prefiro e-mail", "contate por e-mail",
      // Italian
      "mandami un'email", "preferisco l'email",
      "contattami via email",
      // French
      "envoyez-moi un email", "préfère l'email",
      "contactez-moi par email",
      // German
      "schicken sie mir eine email", "lieber per email",
      "kontaktieren sie mich per email",
      // Vietnamese
      "gửi email cho tôi", "thích liên lạc qua email",
      // Polish
      "wyślij mi email", "wolę kontakt przez email",
      // Hebrew
      "שלח לי מייל", "מעדיף אימייל",
      // Mandarin
      "给我发邮件", "我喜欢邮件",
      // Korean
      "이메일로 보내주세요", "이메일이 좋겠어요",
      // Japanese
      "メールで送ってください", "メールがいいです",
      // Arabic
      "أرسل لي إيميل", "أفضل الإيميل",
      // Russian
      "отправьте на почту", "предпочитаю почту",
      // Thai
      "ส่งอีเมลให้ฉัน", "ชอบอีเมลมากกว่า",
      // Hindi
      "ईमेल भेजो", "ईमेल पसंद करूंगा",
      // Greek
      "στείλε μου email", "προτιμώ email",
    ],
  },
  {
    key: "wants_written_offer",
    phrases: [
      // English
      "send it in writing", "put it in writing", "written offer",
      "send me something in writing", "want to see it in writing",
      "write it up", "send a written proposal",
      "send me the details in writing",
      "formal offer in writing",
      // Spanish
      "mándame algo por escrito", "quiero verlo por escrito",
      "envíame una propuesta escrita",
      "oferta formal por escrito",
      // Portuguese
      "me manda por escrito", "quero ver por escrito",
      "manda uma proposta escrita",
      // Italian
      "mandamelo per iscritto", "voglio vederlo per scritto",
      "proposta scritta",
      // French
      "envoyez-moi quelque chose par écrit",
      "je veux voir ça par écrit",
      "proposition écrite formelle",
      // German
      "schicken sie es schriftlich", "ich möchte es schriftlich sehen",
      "schriftliches angebot",
      // Vietnamese
      "gửi bằng văn bản", "muốn xem bằng văn bản",
      // Polish
      "prześlij na piśmie", "chcę to zobaczyć na piśmie",
      // Hebrew
      "שלח בכתב", "רוצה לראות בכתב",
      // Mandarin
      "发个书面的", "我要看书面的",
      // Korean
      "서면으로 보내주세요", "서면으로 보고 싶어요",
      // Japanese
      "書面で送ってください", "書面で見たいです",
      // Arabic
      "أرسل كتابيا", "أريد أشوفه مكتوب",
      // Russian
      "отправьте письменно", "хочу видеть письменно",
      // Thai
      "ส่งเป็นลายลักษณ์อักษร", "อยากเห็นเป็นลายลักษณ์อักษร",
      // Hindi
      "लिखित में भेजो", "लिखित में देखना चाहूंगा",
      // Greek
      "στείλτε γραπτά", "θέλω να το δω γραπτά",
    ],
  },
  {
    key: "wants_proof_of_funds",
    phrases: [
      // English
      "proof of funds", "show me proof of funds", "pof",
      "can you prove you have the money",
      "are you a real buyer", "do you actually have the money",
      "show me you can close", "verify funds",
      "are you serious", "how do i know you can close",
      // Spanish
      "prueba de fondos", "demuestra que tienes el dinero",
      "eres comprador real", "cómo sé que puedes cerrar",
      // Portuguese
      "comprovante de fundos", "prova de fundos",
      "comprova que tem o dinheiro", "como sei que pode fechar",
      // Italian
      "prova dei fondi", "dimostrazione dei fondi",
      "dimostra che hai i soldi", "come so che puoi chiudere",
      // French
      "preuve de fonds", "démonstration de fonds",
      "prouvez que vous avez l'argent",
      // German
      "nachweis der finanzmittel", "beweise dass du das geld hast",
      "wie weiß ich dass du abschließen kannst",
      // Vietnamese
      "chứng minh tài chính", "bạn có đủ tiền không",
      // Polish
      "dowód posiadania środków", "udowodnij że masz pieniądze",
      // Hebrew
      "הוכחת יכולת קנייה", "אתה קונה אמיתי",
      // Mandarin
      "资金证明", "你是真正的买家吗",
      // Korean
      "자금 증명", "진짜 구매자마요",
      // Japanese
      "資金証明", "本当の買い手ですか",
      // Arabic
      "إثبات الأموال", "هل أنت مشتري حقيقي",
      // Russian
      "подтверждение средств", "вы реальный покупатель",
      // Thai
      "หลักฐานทางการเงิน", "คุณเป็นผู้ซื้อจริงหรือ",
      // Hindi
      "फंड का सबूत", "क्या आप असली खरीदार हो",
      // Greek
      "απόδειξη κεφαλαίων", "είστε αληθινός αγοραστής",
    ],
  },
];

// ── GOING TO MARKET (future) vs ALREADY LISTED (present) ────────────────────
// Operator rule, 2026-09-10: "If they say coming on MLS or going on market or
// listing with an agent, that's different than [already] listed."
//
// A seller who has not listed yet is the BEST lead we get: they have decided to
// sell, named a timeline, and no agent is involved yet. Before this, "$399,000
// coming on MLS spring 2027" matched the already_listed phrase "mls", scored as
// a dead lead, and fell through to a break-up clarifier. That seller opted out
// 96 seconds later.
//
// Present-tense listing (already on market, under contract, has an agent) is
// unchanged and still routes to already_listed.
const GOING_TO_MARKET_PATTERNS = [
  /\b(coming|going)\s+(on|onto|to)\s+(the\s+)?(mls|market)\b/,
  /\bcoming\s+soon\b[^.!?]{0,24}\b(mls|market)\b/,
  /\b(mls|market)\b[^.!?]{0,24}\bcoming\s+soon\b/,
  /\bwill\s+be\s+(listed|listing|going\s+on)\b/,
  /\b(about|plan|planning|going|intend|intending|looking)\s+to\s+list\b/,
  /\bgonna\s+list\b/,
  /\b(we|i)(?:'re|'m| are| am)?\s+listing\s+(it|the|this)\b/,
  /\blisting\s+it\s+(in|next|this|with|come|around)\b/,
  /\b(putting|put|puttin)\s+it\s+on\s+the\s+market\b/,
  /\blist(ing)?\s+it\s+(in|next|this)\s+(the\s+)?(spring|summer|fall|autumn|winter|month|year|week)\b/,
];

// Terminal states that outrank a future-listing signal: if it is already under
// contract or sold, the sale is not ours to compete for.
const MARKET_TERMINAL_PATTERNS = [
  /\bunder\s+contract\b/,
  /\bin\s+escrow\b/,
  /\b(sale\s+pending|pending\s+sale)\b/,
  /\boffer\s+accepted\b/,
  /\balready\s+sold\b/,
];

export function matchesGoingToMarket(text = "") {
  const t = lower(text);
  if (!t) return false;
  if (MARKET_TERMINAL_PATTERNS.some((re) => re.test(t))) return false;
  return GOING_TO_MARKET_PATTERNS.some((re) => re.test(t));
}

function detectObjection(message, { notRightNumber = false } = {}) {
  const text = lower(message);
  if (matchesPropertyTypeCorrection(text)) return "property_correction";
  // Sold/transferred outranks the wrong_number objection fold: the sold
  // phrases inside OBJECTION_MAP.wrong_number would otherwise stamp a
  // phone-scope objection onto a property-scoped disposition.
  if (matchesSoldTransfer(text) && !matchesTrueWrongNumber(text, { notRightNumber })) {
    return "already_sold";
  }
  // Future listing beats the already_listed phrase fold, which contains bare
  // "mls" and "on the market" and would otherwise swallow it.
  if (matchesGoingToMarket(text)) return "going_to_market";
  // "Sorry it's not the right number" (2026-10-22): the same objection as
  // "wrong number", outside a money conversation (see matchesNotTheRightNumber).
  if (notRightNumber && matchesNotTheRightNumber(text)) return "wrong_number";
  for (const obj of OBJECTION_MAP) {
    if (obj.key === "property_correction") continue;
    if (includesAny(text, obj.phrases)) return obj.key;
  }
  return null;
}

// ══════════════════════════════════════════════════════════════════════════
// EMOTION DETECTION
// ══════════════════════════════════════════════════════════════════════════

const EMOTION_MAP = [
  {
    key: "motivated",
    phrases: [
      // English
      "need to sell", "need to sell fast", "ready to sell",
      "want to sell now", "want to sell quickly",
      "want to move fast", "as soon as possible", "asap",
      "quick close", "fast close", "need a quick close",
      "i'm ready", "im ready", "ready to move forward",
      "need this gone", "want it sold", "need to get out",
      "want to get out from under it", "need to liquidate",
      "want to get rid of it", "just want it gone",
      "done with it", "ready to move on",
      "let's do it", "lets do it", "let's move forward",
      "let's get this done", "i'm in", "im in",
      "how quickly can you close", "how fast can you close",
      "need to close quickly", "need to close fast",
      "willing to sell as is", "sell it as is",
      "motivated to sell", "very motivated",
      "need the cash", "need money fast",
      "need to close soon", "close in days",
      // English slang / misspellings
      "lets gooo", "let's gooo", "lessgo", "lesgo",
      "lets get it", "let's get it", "lets get this bread",
      "im ready to go", "im rdy", "rdy to sell",
      "jus wanna get rid of it", "get it outta my hands",
      "need it gone asap", "need it gone rn",
      "asap plz", "asap pls", "motavated", "motivaed",
      "wanna sell", "wana sell", "tryna sell",
      // Spanish
      "necesito vender", "necesito vender ya",
      "listo para vender", "lista para vender",
      "quiero vender ya", "necesito vender rápido",
      "quiero cerrar rápido", "listo para firmar",
      "necesito el dinero", "qué rápido pueden cerrar",
      // Portuguese
      "preciso vender", "preciso vender já",
      "pronto para vender", "pronta para vender",
      "quero vender já", "preciso vender rápido",
      "quero fechar rápido", "pronto para assinar",
      "preciso do dinheiro",
      // Italian
      "devo vendere", "devo vendere subito",
      "sono pronto a vendere", "sono pronta a vendere",
      "voglio vendere adesso", "ho bisogno di vendere presto",
      "voglio chiudere in fretta",
      // French
      "je dois vendre", "prêt à vendre", "prête à vendre",
      "je veux vendre maintenant", "besoin de vendre vite",
      "je veux conclure rapidement",
      // German
      "muss verkaufen", "bereit zu verkaufen",
      "will jetzt verkaufen", "muss schnell verkaufen",
      "will schnell abschließen",
      // Vietnamese
      "cần bán", "sẵn sàng bán", "muốn bán ngay",
      "cần bán nhanh", "muốn đóng giao dịch nhanh",
      // Polish
      "muszę sprzedać", "gotowy do sprzedaży",
      "chcę sprzedać teraz", "muszę sprzedać szybko",
      // Hebrew
      "צריך למכור", "מוכן למכור", "רוצה למכור עכשיו",
      "צריך כסף", "בדחיפות", "מונע למכור",
      // Mandarin
      "需要卖", "准备好卖了", "想快点卖",
      "急需卖", "越快越好", "需要钱",
      // Korean
      "팔아야 합니다", "매도할 준비됐어요", "빨리 팔고 싶어요",
      "급합니다", "돈이 필요해요",
      // Japanese
      "売らなければなりません", "売る準備ができています", "すぐ売りたい",
      "急いでいます", "お金が必要です",
      // Arabic
      "أحتاج أبيع", "جاهز للبيع", "أريد أبيع بسرعة",
      "محتاج فلوس", "عاجل",
      // Russian
      "нужно продать", "готов продать", "хочу продать быстро",
      "срочно", "нужны деньги",
      // Thai
      "ต้องขาย", "พร้อมขาย", "อยากขายเร็วๆ",
      "เร่งด่วน", "ต้องการเงิน",
      // Hindi
      "बेचना है", "बेचने को तैयार", "जल्दी बेचना चाहता हूं",
      "जरूरी है", "पैसों की जरूरत है",
      // Greek
      "πρέπει να πουλήσω", "είμαι έτοιμος να πουλήσω",
      "θέλω να πουλήσω γρήγορα", "επείγον",
    ],
  },
  {
    key: "curious",
    phrases: [
      // English
      "how does it work", "tell me more", "what's the process",
      "what are the steps", "can you explain", "how soon can you close",
      "what happens next", "more information", "more info",
      "how long does it take", "walk me through",
      "explain the process", "how does this work",
      "what do i need to do", "what's involved", "what's next",
      "is there a contract", "what kind of contract",
      "are there any fees", "any fees", "any costs",
      "do i need a lawyer", "do i need a realtor",
      "is this all cash", "how do you pay",
      "how do closings work", "what is escrow",
      "how much do you typically pay",
      "what makes you different", "why should i use you",
      "how are you different from a realtor",
      "tell me about the process", "curious about this",
      // English slang / misspellings
      "how dis work", "how does dis work", "how it work",
      "whats the process", "wats the process",
      "tell me bout it", "tell me bout this",
      "more deets", "gimme deets", "gimme details",
      "whats next", "wats next", "wat do i do",
      "any hidden fees", "hidden costs",
      "how u guys pay", "how yall pay",
      "intrested to know more", "wanna know more",
      // Spanish
      "cómo funciona", "como funciona",
      "explícame más", "explicame mas",
      "qué sigue", "cuánto tiempo tarda",
      "qué necesito hacer", "hay costos",
      "necesito abogado", "qué tipo de contrato",
      "cómo pagan", "qué es un cierre",
      "cuánto suelen pagar",
      // Portuguese
      "como funciona", "me explica mais",
      "o que acontece depois", "quanto tempo leva",
      "o que preciso fazer", "tem custos",
      "preciso de advogado", "que tipo de contrato",
      "como pagam", "o que é escrow",
      // Italian
      "come funziona", "spiegami di più",
      "cosa succede dopo", "quanto tempo ci vuole",
      "cosa devo fare", "ci sono costi",
      "ho bisogno di un avvocato", "che tipo di contratto",
      "come pagate",
      // French
      "comment ça marche", "dites-m'en plus",
      "que se passe-t-il ensuite", "combien de temps",
      "qu'est-ce que je dois faire", "y a-t-il des frais",
      "comment payez-vous",
      // German
      "wie funktioniert das", "erzähl mir mehr",
      "was passiert als nächstes", "wie lange dauert es",
      "was muss ich tun", "gibt es kosten",
      "wie zahlen sie",
      // Vietnamese
      "cách hoạt động như thế nào", "cho tôi biết thêm",
      "điều gì xảy ra tiếp theo", "mất bao lâu",
      "tôi cần làm gì",
      // Polish
      "jak to działa", "powiedz mi więcej",
      "co się dzieje dalej", "jak długo to trwa",
      "co muszę zrobić",
      // Hebrew
      "איך זה עובד", "ספר לי עוד", "מה התהליך",
      "כמה זמן זה לוקח", "מה צריך לעשות",
      // Mandarin
      "怎么操作", "告诉我更多", "什么流程",
      "需要多久", "我需要做什么",
      // Korean
      "어떻게 진행되나요", "더 알려주세요", "과정이 어떻게 되나요",
      "얼마나 걸리나요", "제가 뭐 해야 하나요",
      // Japanese
      "どういう仕組みですか", "もっと教えてください", "プロセスは何ですか",
      "どのくらいかかりますか", "何をすればいいですか",
      // Arabic
      "كيف يعمل هذا", "أخبرني المزيد", "ما هي العملية",
      "كم يستغرق", "ماذا علي أن أفعل",
      // Russian
      "как это работает", "расскажите подробнее", "какой процесс",
      "сколько времени займет", "что мне делать",
      // Thai
      "มันทำงานอย่างไร", "บอกฉันเพิ่มเติม",
      "กระบวนการเป็นอย่างไร", "ใช้เวลานานแค่ไหน",
      // Hindi
      "यह कैसे काम करता है", "और बताओ", "प्रक्रिया क्या है",
      "कितना समय लगता है", "मुझे क्या करना होगा",
      // Greek
      "πώς λειτουργεί", "πες μου περισσότερα",
      "ποια είναι η διαδικασία", "πόσο διαρκεί",
    ],
  },
  {
    key: "skeptical",
    phrases: [
      // English
      "sounds fake", "seems fake", "feels fake",
      "are you legit", "is this legit",
      "this sounds like a scam", "sounds like a scam",
      "is this a scam", "scam", "sounds shady",
      "prove it", "prove yourself", "prove you're real",
      "not sure about this", "not convinced",
      "why should i trust you", "why should i believe you",
      "can you prove", "show me proof", "sounds too good",
      "too good to be true", "what's the catch",
      "what are you really", "something feels off",
      "i've heard this before", "i've been burned before",
      "done this before and got burned",
      "researching you", "looking you up",
      "taking my time", "doing my research",
      "not falling for this", "seen this before",
      // English slang / misspellings
      "cap", "thats cap", "sus", "hella sus", "sketchy",
      "sketch", "sketchey", "shady af",
      "sus af", "this is sus", "u legit",
      "seems fishy", "somethin aint right",
      "bet this is a scam", "prolly a scam", "probably a scam",
      "yall legit", "r u legit", "for real tho",
      "idk bout this", "idk about this",
      "not buyin it", "not buying it",
      // Spanish
      "parece fraude", "suena a estafa",
      "es una estafa", "qué trampa tiene",
      "no me convence", "parece sospechoso",
      "demuestren que son reales",
      "he sido engañado antes",
      // Portuguese
      "parece golpe", "parece fraude",
      "é golpe", "qual é a pegadinha",
      "não me convence", "parece suspeito",
      "provem que são reais",
      // Italian
      "sembra una truffa", "troppo bello per essere vero",
      "qual è la fregatura", "non mi convince",
      "sembra strano",
      // French
      "ça ressemble à une arnaque", "trop beau pour être vrai",
      "quel est le piège", "je ne suis pas convaincu",
      "ça semble louche",
      // German
      "klingt nach betrug", "zu gut um wahr zu sein",
      "was ist der haken", "ich bin nicht überzeugt",
      "klingt dubios",
      // Vietnamese
      "nghe như lừa đảo", "quá tốt để tin",
      "có gì đó không ổn", "không tin",
      // Polish
      "brzmi jak oszustwo", "zbyt piękne żeby prawdziwe",
      "co jest haczykiem", "nie jestem przekonany",
      // Hebrew
      "נשמע כמו הונאה", "זה אמיתי", "למה לסמוך עליך",
      "מה הקאצ'", "לא משכנע",
      // Mandarin
      "听起来像骗局", "这是真的吗", "为什么要信你",
      "有什么陷阱", "不确定",
      // Korean
      "사기 같아요", "이게 진짜예요", "왜 당신을 믿어야 하나요",
      "뭔가 수상해요",
      // Japanese
      "詐欺みたいです", "これは本物ですか", "なぜ信じるべきですか",
      "何かおかしいです",
      // Arabic
      "يبدو كاحتيال", "هل هذا حقيقي", "لماذا أثق بك",
      "ما الخدعة",
      // Russian
      "похоже на мошенничество", "это реально", "почему я должен вам верить",
      "в чём подвох",
      // Thai
      "ดูเหมือนหลอกลวง", "นี่ของจริงหรือ", "ทำไมต้องเชื่อ",
      "มีอะไรไม่ชอบ",
      // Hindi
      "धोखा लगता है", "क्या यह असली है", "आप पर भरोसा क्यों करूं",
      "क्या चाल है",
      // Greek
      "μοιάζει με απάτη", "είναι αληθινό", "γιατί να σε εμπιστευτώ",
      "ποιο είναι το κόλπο",
    ],
  },
  {
    key: "frustrated",
    phrases: [
      // English
      "leave me alone", "stop bothering me", "stop harassing me",
      "you're annoying", "this is annoying", "very annoying",
      "tired of this", "sick of these texts", "sick of this",
      "wasting my time", "stop wasting my time",
      "quit texting me", "quit calling me",
      "how many times do i have to say",
      "i've told you", "told you already", "already told you",
      "keep texting me", "keep calling me", "won't stop",
      "harassment", "harassing me", "this is harassment",
      "get off my back", "back off",
      // English slang / misspellings
      "bruh", "bruhh", "smh", "smdh", "wtf", "wth",
      "omg stop", "ffs", "jfc", "stfu",
      "leave me tf alone", "tf is wrong with you",
      "quit it", "knock it off", "cut it out",
      "for real stop", "fr stop", "fr tho stop",
      "ugh", "ughhh", "so annoying", "sooo annoying",
      "stop textin me", "stop txting me", "quit txting",
      "how many times i gotta tell u",
      "alredy told u", "already told u",
      // Spanish
      "déjame en paz", "dejame en paz",
      "deja de molestarme", "me tienes harto",
      "me tienes harta", "ya te dije", "qué pesado",
      "qué pesada", "me estás acosando",
      "dejen de llamarme",
      // Portuguese
      "me deixa em paz", "para de me incomodar",
      "você está me incomodando", "já te disse",
      "que chato", "que chata", "me estás assediando",
      // Italian
      "lasciami in pace", "smettila di disturbarmi",
      "mi stai dando fastidio", "te l'ho già detto",
      "che seccatura", "mi stai molestando",
      // French
      "laissez-moi tranquille", "arrêtez de me déranger",
      "vous m'ennuyez", "je vous l'ai déjà dit",
      "quelle nuisance", "vous me harcelez",
      // German
      "lass mich in ruhe", "hör auf mich zu belästigen",
      "du nervst mich", "ich habe es dir bereits gesagt",
      "du belästigst mich",
      // Vietnamese
      "để tôi yên", "thôi làm phiền tôi",
      "bạn làm tôi khó chịu", "đã nói rồi",
      // Polish
      "zostaw mnie w spokoju", "przestań mi przeszkadzać",
      "irytujące", "już ci mówiłem",
      // Hebrew
      "עזוב אותי", "תפסיק להטריד", "מטריד אותי",
      "כבר אמרתי לך", "נמאס מזה",
      // Mandarin
      "别烦我", "别打扰我", "烦死了",
      "已经告诉你了", "太烦人了",
      // Korean
      "귀찮게 하지 마세요", "나를 내버려 두세요", "짜증나요",
      "이미 말했잖아요",
      // Japanese
      "邪魔しないでください", "もうやめてください", "迷惑です",
      "もう言いました",
      // Arabic
      "اتركني وشأني", "توقف عن إزعاجي", "مزعج",
      "قلت لك بالفعل",
      // Russian
      "оставьте меня в покое", "перестаньте беспокоить", "надоели",
      "я уже говорил",
      // Thai
      "อย่ายุ่งกับฉัน", "หยุดรบกวน", "น่ารำคาญ",
      "บอกแล้ว",
      // Hindi
      "मुझे अकेला छोड़ दो", "परेशान करना बंद करो", "तंग मत करो",
      "पहले भी बोल चुका हूं",
      // Greek
      "αφήστε με ήσυχο", "σταμάτα να με ενοχλείς",
      "είναι ενοχλητικό", "σου το είπα ήδη",
    ],
  },
  {
    key: "tired_landlord",
    phrases: [
      // English
      "tenant headache", "tenant problems", "problem tenants",
      "done with tenants", "tired of tenants", "tired landlord",
      "over being a landlord", "sick of being a landlord",
      "sick of dealing with it", "just want out",
      "tired of the property", "headache property",
      "management nightmare", "property management headache",
      "eviction nightmare", "eviction process is exhausting",
      "can't take it anymore", "too much trouble",
      "not worth the hassle", "not worth it anymore",
      "dealing with tenants is exhausting",
      "rental is a nightmare", "no longer want to be a landlord",
      "done with rentals", "don't want to manage it anymore",
      // Spanish
      "cansado de los inquilinos", "cansada de los inquilinos",
      "ya no quiero ser arrendador",
      "ya no quiero ser arrendadora",
      "los inquilinos me tienen harto",
      "los inquilinos me tienen harta",
      "harto de ser casero", "harta de ser casera",
      // Spanish (continued)
      "ya no quiero rentas", "no quiero seguir rentando",
      "harto de administrar", "cansado de administrar",
      // Portuguese
      "cansado dos inquilinos", "cansada dos inquilinos",
      "não quero mais ser proprietário",
      "não quero mais ser proprietária",
      "os inquilinos estão me deixando louco",
      "os inquilinos estão me deixando louca",
      "farto de ser senhorio", "farta de ser senhoria",
      "não quero mais alugar", "cansado de administrar",
      // Italian
      "stanco degli inquilini", "stanca degli inquilini",
      "non voglio più fare il padrone di casa",
      "gli inquilini mi fanno impazzire",
      "stufo di essere proprietario",
      "non voglio più gestirlo",
      // French
      "fatigué des locataires", "fatiguée des locataires",
      "je ne veux plus être propriétaire",
      "les locataires me rendent fou",
      "marre d'être bailleur", "en avoir assez de gérer ça",
      // German
      "müde von den mietern", "ich will kein vermieter mehr sein",
      "die mieter machen mich wahnsinnig",
      "genug von der vermietung",
      "will es nicht mehr verwalten",
      // Vietnamese
      "chán người thuê", "không muốn làm chủ nhà nữa",
      "người thuê làm tôi điên", "mệt mỏi với việc cho thuê",
      // Polish
      "zmęczony lokatorami", "zmęczona lokatorami",
      "nie chcę już być właścicielem",
      "lokatorzy mnie wykańczają",
      "dość wynajmowania",
    ],
  },
  {
    key: "overwhelmed",
    phrases: [
      // English
      "a lot going on", "overwhelmed", "too much going on",
      "dealing with a lot", "in over my head",
      "very stressful", "extremely stressful", "so stressful",
      "too much right now", "too much on my plate",
      "going through divorce", "divorce is messy",
      "family issues", "family problems", "family conflict",
      "health issues", "dealing with illness", "health scare",
      "probate is complicated", "estate is a mess",
      "don't know where to start", "don't know what to do",
      "everything is happening at once",
      "life is complicated right now", "really complicated situation",
      "hard to think straight", "hard to focus",
      // Spanish
      "mucho pasando", "muy estresante",
      "no sé qué hacer", "no se que hacer",
      "muchas cosas al mismo tiempo",
      "situación complicada", "muy complicado ahora",
      "no sé por dónde empezar",
      "la vida está complicada",
      // Portuguese
      "muita coisa acontecendo", "muito estressante",
      "não sei o que fazer", "nao sei o que fazer",
      "muitas coisas ao mesmo tempo",
      "situação complicada", "muito complicado agora",
      "não sei por onde começar",
      // Italian
      "tanto da fare", "molto stressante",
      "non so cosa fare", "tante cose allo stesso tempo",
      "situazione complicata", "molto complicato adesso",
      "non so da dove cominciare",
      // French
      "beaucoup à gérer", "très stressant",
      "je ne sais pas quoi faire",
      "trop de choses en même temps",
      "situation compliquée", "je ne sais pas par où commencer",
      // German
      "viel los gerade", "sehr stressig",
      "ich weiß nicht was ich tun soll",
      "zu viele dinge gleichzeitig",
      "komplizierte situation", "weiß nicht wo ich anfangen soll",
      // Vietnamese
      "nhiều chuyện đang xảy ra", "rất căng thẳng",
      "không biết phải làm gì",
      "quá nhiều thứ cùng lúc",
      "tình huống phức tạp",
      // Polish
      "dużo się dzieje", "bardzo stresujące",
      "nie wiem co zrobić",
      "za dużo rzeczy naraz",
      "skomplikowana sytuacja",
      // Hebrew
      "הרבה קורה", "מאוד לחוץ", "לא יודע מה לעשות",
      "יותר מדי בבת אחת", "מצב מסובך",
      // Mandarin
      "很多事情", "压力很大", "不知道怎么办",
      "太多事情同时发生", "情况复杂",
      // Korean
      "많은 일이 있어요", "매우 스트레스받아요", "어떻게 해야 할지 모르겠어요",
      "복잡한 상황이에요",
      // Japanese
      "いろいろあります", "とてもストレスです", "どうしたらいいかわかりません",
      "複雑な状況です",
      // Arabic
      "كثير يحصل", "ضغط كبير", "لا أعرف ماذا أفعل",
      "وضع معقد",
      // Russian
      "много происходит", "очень стрессово", "не знаю что делать",
      "сложная ситуация",
      // Thai
      "หลายเรื่องเกิดขึ้น", "เครียดมาก", "ไม่รู้จะทำอย่างไร",
      "สถานการณ์ซับซ้อน",
      // Hindi
      "बहुत कुछ चल रहा है", "बहुत तनाव", "क्या करूं समझ नहीं आ रहा",
      "मुश्किल हालात",
      // Greek
      "πολλά συμβαίνουν", "πολύ στρεσαρισμένος",
      "δεν ξέρω τι να κάνω", "περίπλοκη κατάσταση",
    ],
  },
  {
    key: "grieving",
    phrases: [
      // English
      "my mother passed", "my father passed", "my parent passed",
      "my husband passed", "my wife passed", "my spouse passed",
      "my sibling passed", "my brother passed", "my sister passed",
      "my grandmother passed", "my grandfather passed",
      "my uncle passed", "my aunt passed",
      "lost my mother", "lost my father", "lost my husband",
      "lost my wife", "lost my spouse", "lost my parent",
      "he passed away", "she passed away", "they passed away",
      "recently passed away", "just passed away",
      "after the funeral", "after they passed", "after she passed",
      "after he passed", "dealing with a loss", "dealing with grief",
      "estate of my", "just lost", "we lost",
      "gone too soon", "in mourning", "still grieving",
      "haven't recovered from the loss",
      // Spanish
      "mi madre falleció", "mi padre falleció",
      "mi esposa falleció", "mi esposo falleció",
      "mi hermano falleció", "mi hermana falleció",
      "mi abuela falleció", "mi abuelo falleció",
      "perdí a mi", "acaba de fallecer",
      "recién falleció", "estamos de luto",
      "todavía en duelo", "después del funeral",
      "después de que falleció",
      // Portuguese
      "minha mãe faleceu", "meu pai faleceu",
      "minha esposa faleceu", "meu marido faleceu",
      "meu irmão faleceu", "minha irmã faleceu",
      "minha avó faleceu", "meu avô faleceu",
      "perdi meu", "perdi minha",
      "acabou de falecer", "recentemente faleceu",
      "estamos de luto", "ainda de luto",
      "depois do funeral",
      // Italian
      "mia madre è morta", "mio padre è morto",
      "mia moglie è morta", "mio marito è morto",
      "mio fratello è morto", "mia sorella è morta",
      "mia nonna è morta", "mio nonno è morto",
      "ho perso", "è appena morto", "è appena morta",
      "siamo in lutto", "ancora in lutto",
      "dopo il funerale",
      // French
      "ma mère est décédée", "mon père est décédé",
      "ma femme est décédée", "mon mari est décédé",
      "mon frère est décédé", "ma sœur est décédée",
      "j'ai perdu", "vient de décéder",
      "nous sommes en deuil", "encore en deuil",
      "après les funérailles",
      // German
      "meine mutter ist gestorben", "mein vater ist gestorben",
      "meine frau ist gestorben", "mein mann ist gestorben",
      "mein bruder ist gestorben", "meine schwester ist gestorben",
      "ich habe verloren", "gerade gestorben",
      "wir trauern", "noch in trauer",
      "nach der beerdigung",
      // Vietnamese
      "mẹ tôi mất", "bố tôi mất",
      "vợ tôi mất", "chồng tôi mất",
      "anh tôi mất", "chị tôi mất",
      "tôi mất đi", "vừa mới mất",
      "đang để tang", "sau đám tang",
      // Polish
      "moja matka zmarła", "mój ojciec zmarł",
      "moja żona zmarła", "mój mąż zmarł",
      "mój brat zmarł", "moja siostra zmarła",
      "straciłem", "straciłam",
      "właśnie zmarł", "właśnie zmarła",
      "jesteśmy w żałobie", "po pogrzebie",
      // Hebrew
      "אמא שלי נפטרה", "אבא שלי נפטר",
      "בעלי נפטר", "אשתי נפטרה",
      "איבדנו מישהו", "עדיין באבל",
      // Mandarin
      "我妈去世了", "我爸去世了",
      "我丈夫去世了", "我妻子去世了",
      "刚去世", "在哀悼中",
      // Korean
      "어머니가 돌아가셨어요", "아버지가 돌아가셨어요",
      "남편이 돌아가셨어요", "아내가 돌아가셨어요",
      "방금 돌아가셨어요", "애도 중이에요",
      // Japanese
      "母が亡くなりました", "父が亡くなりました",
      "夫が亡くなりました", "妻が亡くなりました",
      "最近亡くなりました", "喪中です",
      // Arabic
      "أمي توفت", "أبي توفي",
      "زوجي توفي", "زوجتي توفت",
      "توفي مؤخرا", "نحن في حداد",
      // Russian
      "моя мать умерла", "мой отец умер",
      "мой муж умер", "моя жена умерла",
      "недавно умер", "мы в трауре",
      // Thai
      "แม่เสียชีวิต", "พ่อเสียชีวิต",
      "สามีเสียชีวิต", "ภรรยาเสียชีวิต",
      "เพิ่งเสียชีวิต", "กำลังไว้อาลัย",
      // Hindi
      "मेरी माँ गुजर गई", "मेरे पिताजी गुजर गए",
      "मेरे पति गुजर गए", "मेरी पत्नी गुजर गई",
      "हाल ही में गुजरे", "शोक में हैं",
      // Greek
      "η μητέρα μου πέθανε", "ο πατέρας μου πέθανε",
      "ο σύζυγός μου πέθανε",
      "πρόσφατα πέθανε", "είμαστε σε πένθος",
    ],
  },
];

function detectEmotion(message) {
  const text = lower(message);
  for (const emotion of EMOTION_MAP) {
    if (includesAny(text, emotion.phrases)) return emotion.key;
  }
  return wordCount(text) <= 2 ? "guarded" : "calm";
}

// ══════════════════════════════════════════════════════════════════════════
// POSITIVE SIGNAL DETECTION
// ══════════════════════════════════════════════════════════════════════════

const POSITIVE_SIGNAL_MAP = [
  {
    key: "affirmative",
    phrases: [
      // English
      "yes", "yeah", "yep", "yup", "sure", "ok", "okay",
      "sounds good", "interested", "tell me more", "go ahead",
      "let's talk", "i'm open", "open to it",
      "open to hearing", "willing to listen",
      "could work", "might work", "worth discussing",
      "absolutely", "definitely", "for sure", "roger that",
      // English slang / misspellings
      "ya", "yea", "yah", "yess", "yesss", "yasss",
      "bet", "fo sho", "fasho", "fa sho", "ight", "aight",
      "say less", "less go", "lessgo", "lets goo",
      "im down", "i'm down", "down for it", "im in",
      "hmu", "hit me up", "lmk", "let me kno",
      "suree", "surre", "yeahh", "yeahhh", "okk", "okie",
      "intrested", "interesed", "intersted",
      "def", "defintely", "definately", "definetly",
      "absoutely", "absolutley", "forsure", "4sure",
      "kk", "k", "cool", "coo", "coool", "sounds great",
      "no cap", "fax", "facts", "word", "word up", "true",
      "send it", "shoot", "do it", "pull up",
      // Spanish
      "sí", "si", "claro", "por supuesto", "de acuerdo",
      "está bien", "sale", "órale", "ándale",
      "me interesa", "adelante", "cuéntame más",
      // Portuguese
      "sim", "claro", "com certeza", "tudo certo",
      "me interessa", "pode falar", "conte mais",
      "beleza", "tá bom",
      // Italian
      "sì", "certo", "certamente", "va bene",
      "mi interessa", "dimmi di più", "assolutamente",
      // French
      "oui", "bien sûr", "d'accord", "absolument",
      "ça m'intéresse", "dites-moi plus",
      // German
      "ja", "natürlich", "gut", "in ordnung",
      "interessiert mich", "erzähl mir mehr",
      // Vietnamese
      "vâng", "được", "có", "đồng ý",
      "quan tâm", "cho tôi biết thêm",
      // Polish
      "tak", "oczywiście", "dobrze", "zgadzam się",
      "interesuje mnie", "powiedz mi więcej",
      // Hebrew
      "כן", "בטח", "בסדר", "מעוניין", "ספר לי עוד",
      // Mandarin
      "是的", "好的", "可以", "感兴趣", "告诉我更多",
      // Korean
      "네", "좋아요", "관심 있어요", "더 알려주세요",
      // Japanese
      "はい", "いいですよ", "興味あります", "もっと教えてください",
      // Arabic
      "نعم", "أكيد", "موافق", "مهتم", "أخبرني المزيد",
      // Russian
      "да", "конечно", "хорошо", "заинтересован", "расскажите больше",
      // Thai
      "ใช่", "ได้", "ตกลง", "สนใจ", "บอกฉันเพิ่มเติม",
      // Hindi
      "हाँ", "ठीक है", "जरूर", "दिलचस्पी है", "और बताओ",
      // Greek
      "ναι", "βέβαια", "εντάξει", "ενδιαφέρομαι",
    ],
  },
  {
    key: "vacant_property",
    phrases: [
      // English
      "vacant", "empty", "nobody living there", "no one lives there",
      "nobody lives there", "nobody lives in it", "no one living",
      "no one there", "unoccupied", "sitting empty", "been empty",
      "vacant for", "no tenants", "no one in it",
      "abandoned", "sitting vacant",
      // English slang / misspellings
      "vacent", "vaccant", "emty", "abondoned",
      "aint nobody there", "ain't nobody there",
      "nobody there", "no ones there", "no one there rn",
      "nobody in it", "been sitting", "just sitting there",
      // Spanish
      "vacía", "vacia", "desocupada", "nadie vive ahí",
      "nadie vive alli", "sin inquilinos", "está vacía",
      "abandonada",
      // Portuguese
      "vazia", "desocupada", "ninguém mora lá",
      "sem inquilinos", "está vazia", "abandonada",
      // Italian
      "vuota", "disabitata", "nessuno ci abita",
      "senza inquilini", "è vuota", "abbandonata",
      // French
      "vide", "inoccupée", "personne n'y habite",
      "sans locataires", "abandonnée",
      // German
      "leer", "unbesetzt", "niemand wohnt dort",
      "keine mieter", "verlassen",
      // Vietnamese
      "trống không", "không có người ở",
      "không có người thuê", "bỏ hoang",
      // Polish
      "pusta", "niezamieszkała", "nikt tam nie mieszka",
      "bez lokatorów", "opuszczona",
      // Hebrew
      "ריק", "אף אחד לא גר שם", "ללא דיירים", "נטוש",
      // Mandarin
      "空的", "没人住", "没有租客", "废弃的",
      // Korean
      "비어 있어요", "아무도 안 살아요", "세입자 없어요",
      // Japanese
      "空いています", "誰も住んでいません", "空き家です",
      // Arabic
      "فارغ", "لا أحد يسكن", "لا مستأجرين", "مهجور",
      // Russian
      "пустой", "никто не живёт", "нет арендаторов", "заброшенный",
      // Thai
      "ว่างเปล่า", "ไม่มีคนอยู่", "ไม่มีผู้เช่า",
      // Hindi
      "खाली है", "कोई नहीं रहता", "किरायेदार नहीं है",
      // Greek
      "κενό", "κανείς δεν ζει εκεί", "χωρίς ενοικιαστές",
    ],
  },
  {
    key: "urgency",
    phrases: [
      // English
      "asap", "fast", "quickly", "soon", "this week",
      "this month", "immediately", "urgent", "right away",
      "as soon as possible", "need to move fast",
      "need to close fast", "no time to waste",
      "in a hurry", "time sensitive",
      // English slang / misspellings
      "a.s.a.p", "a s a p", "rn", "right now",
      "quickley", "imediately", "immediatly", "immedietly",
      "urgant", "urgnt", "rite away", "need this done asap",
      "hurry", "hurry up", "real quick", "hella fast",
      "yesterday", "need this done yesterday",
      // Spanish
      "pronto", "urgente", "lo antes posible",
      "esta semana", "este mes", "de inmediato",
      "necesito cerrar rápido", "sin tiempo que perder",
      // Portuguese
      "rápido", "urgente", "o mais rápido possível",
      "esta semana", "este mês", "imediatamente",
      "preciso fechar rápido",
      // Italian
      "presto", "urgente", "il prima possibile",
      "questa settimana", "questo mese", "immediatamente",
      "ho bisogno di chiudere velocemente",
      // French
      "vite", "urgent", "le plus tôt possible",
      "cette semaine", "ce mois", "immédiatement",
      // German
      "schnell", "dringend", "so bald wie möglich",
      "diese woche", "diesen monat", "sofort",
      // Vietnamese
      "nhanh", "gấp", "càng sớm càng tốt",
      "tuần này", "tháng này", "ngay lập tức",
      // Polish
      "szybko", "pilne", "jak najszybciej",
      "w tym tygodniu", "w tym miesiącu", "natychmiast",
      // Hebrew
      "בדחיפות", "מהר", "בהקדם", "מיד",
      // Mandarin
      "尽快", "快", "马上", "立刻", "紧急",
      // Korean
      "빨리요", "급해요", "이번 주에", "바로요",
      // Japanese
      "至急", "すぐに", "急いでいます", "今すぐ",
      // Arabic
      "عاجل", "بسرعة", "في أقرب وقت", "فوراً",
      // Russian
      "срочно", "быстро", "как можно скорее", "немедленно",
      // Thai
      "เร็ว", "ด่วน", "เร็วที่สุด", "ทันที",
      // Hindi
      "जल्दी", "तुरंत", "जितनी जल्दी हो सके",
      // Greek
      "επειγόντως", "γρήγορα", "αμέσως", "το συντομότερο",
    ],
  },
  {
    key: "cash_aware",
    phrases: [
      // English
      "cash", "all cash", "cash offer", "cash buyer",
      "cash sale", "pay cash", "buying with cash",
      "no financing", "no mortgage needed",
      // English slang / misspellings
      "cah", "ca$h", "strait cash", "straight cash",
      // Spanish
      "efectivo", "pago en efectivo", "oferta en efectivo",
      "comprador de efectivo", "sin financiamiento",
      // Portuguese
      "dinheiro", "à vista", "oferta à vista",
      "comprador à vista", "sem financiamento",
      // Italian
      "contanti", "pagamento in contanti",
      "offerta in contanti", "senza finanziamento",
      // French
      "comptant", "paiement comptant",
      "offre comptant", "sans financement",
      // German
      "bar", "barzahlung", "barangebot",
      "ohne finanzierung",
      // Vietnamese
      "tiền mặt", "trả tiền mặt",
      "đề nghị tiền mặt", "không vay",
      // Polish
      "gotówka", "płatność gotówką",
      "oferta gotówkowa", "bez finansowania",
      // Hebrew
      "מזומן", "תשלום במזומן", "ללא מימון",
      // Mandarin
      "现金", "全款", "现金报价", "不需要贷款",
      // Korean
      "현금", "현금 거래", "현금 제안",
      // Japanese
      "現金", "キャッシュ", "融資不要",
      // Arabic
      "نقداً", "دفع نقدي", "عرض نقدي",
      // Russian
      "наличные", "за наличные", "без ипотеки",
      // Thai
      "เงินสด", "จ่ายเงินสด",
      // Hindi
      "नकद", "कैश", "बिना लोन",
      // Greek
      "μετρητά", "πληρωμή μετρητοίς",
    ],
  },
  {
    key: "as_is_willing",
    phrases: [
      // English
      "as is", "as-is", "no repairs", "sell as is",
      "willing to sell as is", "don't want to fix anything",
      "don't want to do repairs", "sell it the way it is",
      "won't fix anything",
      // English slang / misspellings
      "asis", "as-is condition", "dont wanna fix",
      "aint fixing nothing", "ain't fixing nothing",
      "not fixin it", "not fixin anything", "sell it like it is",
      // Spanish
      "como está", "tal como está", "sin reparaciones",
      "vender como está", "no quiero arreglar nada",
      // Portuguese
      "como está", "tal como está", "sem reparos",
      "vender como está", "não quero consertar nada",
      // Italian
      "così com'è", "senza riparazioni",
      "vendere così com'è", "non voglio aggiustare nulla",
      // French
      "tel quel", "sans réparations",
      "vendre tel quel", "je ne veux rien réparer",
      // German
      "so wie es ist", "ohne reparaturen",
      "verkaufen wie es ist", "will nichts reparieren",
      // Vietnamese
      "nguyên trạng", "không sửa chữa",
      "bán nguyên trạng",
      // Polish
      "w stanie jakim jest", "bez napraw",
      "sprzedać w stanie jakim jest",
      // Hebrew
      "כמו שזה", "בלי תיקונים", "למכור כמו שזה",
      // Mandarin
      "现状出售", "不修理", "按现状卖",
      // Korean
      "현 상태로", "수리 없이", "그대로 팔겠어요",
      // Japanese
      "現状のまま", "修理なしで", "そのまま売りたい",
      // Arabic
      "كما هو", "بدون إصلاحات", "بيعها كما هي",
      // Russian
      "как есть", "без ремонта", "продать как есть",
      // Thai
      "ตามสภาพ", "ไม่ซ่อม", "ขายตามสภาพ",
      // Hindi
      "जैसा है वैसा", "मरम्मत नहीं", "जैसा है वैसा बेचना",
      // Greek
      "ως έχει", "χωρίς επισκευές", "πούλησε το ως έχει",
    ],
  },
  {
    key: "financial_pressure",
    phrases: [
      // English
      "owe", "behind", "foreclosure", "liens on",
      "tax lien", "back taxes", "can't afford",
      "under water", "need the money", "financial pressure",
      "desperate", "losing the house", "about to lose",
      // English slang / misspellings
      "cant afford", "cant pay", "cant make payments",
      "foreclousure", "forclosure", "foeclosure",
      "bankrupcy", "bankrupt", "bankruptsy",
      "upside down", "lis pendens", "deed in lieu",
      "short sale", "heloc", "arm loan",
      "drowning in debt", "bout to lose it",
      // Spanish
      "debo", "atrasado", "ejecución", "gravámenes",
      "impuestos atrasados", "no puedo pagar",
      "necesito el dinero", "presión financiera",
      "desesperado", "perdiendo la casa",
      // Portuguese
      "devo", "atrasado", "execução", "ônus",
      "impostos atrasados", "não posso pagar",
      "preciso do dinheiro", "pressão financeira",
      "desesperado", "perdendo a casa",
      // Italian
      "devo", "in ritardo", "preclusione", "gravami",
      "tasse arretrate", "non posso pagare",
      "ho bisogno di soldi", "pressione finanziaria",
      // French
      "je dois", "en retard", "saisie", "hypothèque",
      "impôts impayés", "je ne peux pas payer",
      "j'ai besoin d'argent", "pression financière",
      // German
      "ich schulde", "rückstand", "zwangsvollstreckung",
      "steuerschulden", "kann nicht zahlen",
      "brauche geld", "finanzieller druck",
      // Vietnamese
      "nợ", "trễ hạn", "tịch thu", "thuế nợ",
      "không trả được", "cần tiền",
      // Polish
      "jestem winien", "zalegam", "egzekucja",
      "zaległe podatki", "nie mogę zapłacić",
      "potrzebuję pieniędzy",
      // Hebrew
      "חובות", "עיקול", "צריך כסף", "לא יכול לשלם",
      // Mandarin
      "欠债", "止赎", "税务问题", "付不起", "需要钱",
      // Korean
      "뺚", "압류", "세금 연체", "납부할 수 없어요",
      // Japanese
      "借金", "差し押さえ", "税金滋納", "支払えません",
      // Arabic
      "ديون", "حجز", "ضرائب", "لا أستطيع الدفع",
      // Russian
      "долги", "взыскание", "налоговый долг", "не могу платить",
      // Thai
      "หนี้", "ยึด", "ภาษีค้าง", "จ่ายไม่ไหว",
      // Hindi
      "कर्ज", "जब्ती", "टैक्स बकाया", "भुगतान नहीं",
      // Greek
      "χρέη", "κατάσχεση", "φορολογικά χρέη", "δεν μπορώ να πληρώσω",
    ],
  },
  {
    key: "absentee_owner",
    phrases: [
      // English
      "out of state", "moved away", "don't live there",
      "live far", "relocated", "don't live at the property",
      "not local", "live in another state",
      "inherited and don't live there",
      "managing from a distance",
      // English slang / misspellings
      "outta state", "dont live there", "dont live at the property",
      "moved out", "moved out of state", "long distance owner",
      // Spanish
      "fuera del estado", "me mudé", "no vivo ahí",
      "vivo lejos", "me reubiqué", "no soy local",
      "vivo en otro estado", "lo administro desde lejos",
      // Portuguese
      "fora do estado", "me mudei", "não moro lá",
      "moro longe", "me mudei para outro lugar",
      "não sou local", "moro em outro estado",
      // Italian
      "fuori stato", "mi sono trasferito",
      "non ci abito", "vivo lontano",
      "non sono del posto", "vivo in un altro stato",
      // French
      "hors état", "j'ai déménagé", "je n'y habite pas",
      "j'habite loin", "je ne suis pas local",
      // German
      "außerhalb des bundesstaates", "ich bin umgezogen",
      "ich wohne nicht dort", "ich wohne weit weg",
      "ich bin nicht von hier",
      // Vietnamese
      "ở tiểu bang khác", "đã chuyển đi",
      "không sống ở đó", "sống xa",
      // Polish
      "poza stanem", "przeprowadziłem się",
      "nie mieszkam tam", "mieszkam daleko",
      // Hebrew
      "גר מחוץ למדינה", "עברתי דירה", "לא גר שם",
      // Mandarin
      "外州", "搬走了", "不住在那里",
      // Korean
      "古州에 살아요", "이사했어요", "거기 안 살아요",
      // Japanese
      "他州に住んでいます", "引っ越しました", "そこに住んでいません",
      // Arabic
      "خارج الولاية", "انتقلت", "لا أسكن هناك",
      // Russian
      "за пределами штата", "переехал", "не живу там",
      // Thai
      "อยู่ต่างรัฐ", "ย้ายไปแล้ว", "ไม่ได้อยู่ที่นั่น",
      // Hindi
      "दूसरे राज्य में", "शिफ्ट हो गया", "वहां नहीं रहता",
      // Greek
      "εκτός πολιτείας", "μετακόμισα", "δεν μένω εκεί",
    ],
  },
  {
    key: "price_curious",
    phrases: [
      // English
      "how much", "what's your offer", "what do you offer",
      "curious about the price", "what are you paying",
      "what would you pay", "ballpark", "rough estimate",
      "give me a range",
      // English slang / misspellings
      "howmuch", "how much u pay", "how much you pay",
      "wuts your offer", "whats ur offer", "wat u pay",
      "what u payin", "how much yall pay", "how much y'all pay",
      "whatll you give me", "what'll you give me",
      // Spanish
      "cuánto", "cuanto", "qué ofrecen",
      "curioso sobre el precio", "cuánto pagan",
      "cuánto pagarían", "un estimado",
      // Portuguese
      "quanto", "qual é a oferta", "curioso sobre o preço",
      "quanto pagam", "quanto pagariam", "uma estimativa",
      // Italian
      "quanto", "qual è l'offerta",
      "curioso sul prezzo", "quanto pagate",
      "quanto paghereste",
      // French
      "combien", "quelle est l'offre",
      "curieux sur le prix", "combien payez-vous",
      // German
      "wie viel", "was ist ihr angebot",
      "neugierig auf den preis", "wie viel zahlen sie",
      // Vietnamese
      "bao nhiêu", "đề nghị bao nhiêu",
      "tò mò về giá", "trả bao nhiêu",
      // Polish
      "ile", "jaka jest oferta",
      "ciekaw ceny", "ile płacicie",
      // Hebrew
      "כמה", "מה ההצעה", "מה אתה משלם",
      // Mandarin
      "多少钱", "你的报价是多少", "估计多少",
      // Korean
      "얼마예요", "제안이 얼마예요", "대충 얼마예요",
      // Japanese
      "いくらですか", "オファーはいくらですか", "目安は",
      // Arabic
      "كم", "ما هو عرضك", "كم تدفعون",
      // Russian
      "сколько", "какое предложение", "приблизительно",
      // Thai
      "เท่าไหร่", "ข้อเสนอเท่าไหร่",
      // Hindi
      "कितना", "आपकी पेशकश क्या है",
      // Greek
      "πόσα", "ποια είναι η προσφορά σας",
    ],
  },
  {
    key: "inherited",
    phrases: [
      // English
      "inherited", "just inherited", "recently inherited",
      "inherited the property", "left to me", "left it to me",
      "was left to me", "family left me",
      // English slang / misspellings
      "inhereted", "inheritd", "inhertied",
      "got it from my parents", "parents left it to me",
      "grandma left it", "grandpa left it", "mama left it",
      // Spanish
      "heredé", "recién heredé", "recientemente heredé",
      "me dejaron", "me lo dejaron",
      // Portuguese
      "herdei", "acabei de herdar", "recentemente herdei",
      "me deixaram",
      // Italian
      "ho ereditato", "ho appena ereditato",
      "mi hanno lasciato",
      // French
      "j'ai hérité", "je viens d'hériter",
      "on me l'a laissé",
      // German
      "ich habe geerbt", "ich habe gerade geerbt",
      "man hat es mir hinterlassen",
      // Vietnamese
      "thừa kế", "vừa thừa kế", "mới thừa kế",
      "được để lại",
      // Polish
      "odziedziczyłem", "właśnie odziedziczyłem",
      "mi to zostawiono",
      // Hebrew
      "ירשתי", "זה עבר אלי בירושה", "הורישו לי",
      // Mandarin
      "继承的", "刚继承", "父母留给我的",
      // Korean
      "상속받았어요", "부모님이 남겨주셨어요",
      // Japanese
      "相続しました", "親からもらいました",
      // Arabic
      "ورثتها", "تركها لي أهلي",
      // Russian
      "унаследовал", "родители оставили",
      // Thai
      "สืบทอดมา", "พ่อแม่ทิ้งไว้ให้",
      // Hindi
      "विरासत में मिली", "माता-पिता ने दी",
      // Greek
      "κληρονόμησα", "μου το άφησαν",
    ],
  },
  {
    key: "multiple_properties",
    phrases: [
      // English
      "multiple properties", "several properties", "portfolio",
      "i have others", "other properties", "more than one property",
      "few properties", "a few properties", "handful of properties",
      // English slang / misspellings
      "got a couple properties", "couple properties", "bunch of properties",
      "got a few", "i got others", "got other houses",
      "multipel properties", "mutliple properties",
      // Spanish
      "varias propiedades", "múltiples propiedades",
      "tengo otras", "otras propiedades",
      "más de una propiedad", "cartera de propiedades",
      // Portuguese
      "várias propriedades", "múltiplas propriedades",
      "tenho outras", "outras propriedades",
      "mais de uma propriedade", "portfólio",
      // Italian
      "più proprietà", "diverse proprietà",
      "ne ho altre", "più di una proprietà", "portafoglio",
      // French
      "plusieurs propriétés", "d'autres propriétés",
      "plus d'une propriété", "portefeuille",
      // German
      "mehrere immobilien", "andere immobilien",
      "mehr als eine immobilie", "portfolio",
      // Vietnamese
      "nhiều bất động sản", "vài bất động sản",
      "có những cái khác",
      // Polish
      "kilka nieruchomości", "inne nieruchomości",
      "więcej niż jedna nieruchomość", "portfel",
      // Hebrew
      "כמה נכסים", "יש לי עוד", "תיק נכסים",
      // Mandarin
      "多套房产", "还有其他的", "几套房子",
      // Korean
      "여러 부동산", "다른 부동산도 있어요",
      // Japanese
      "複数の物件", "他にもあります",
      // Arabic
      "عدة عقارات", "عندي عقارات أخرى",
      // Russian
      "несколько объектов", "есть другие",
      // Thai
      "หลายทรัพย์สิน", "มีอีกหลายแห่ง",
      // Hindi
      "कई संपत्तियां", "और भी हैं मेरे पास",
      // Greek
      "πολλά ακίνητα", "έχω κι άλλα",
    ],
  },
];

function detectPositiveSignals(message) {
  const text = lower(message);
  const signals = [];
  for (const signal of POSITIVE_SIGNAL_MAP) {
    if (includesAny(text, signal.phrases)) signals.push(signal.key);
  }
  return signals;
}

// ══════════════════════════════════════════════════════════════════════════
// DETERMINISTIC INBOUND INTENT
// ══════════════════════════════════════════════════════════════════════════

// ══════════════════════════════════════════════════════════════════════════
// INTENT RESOLUTION (LAYERED)
// ══════════════════════════════════════════════════════════════════════════

const ASKING_PRICE_PATTERNS = [
  // Split from the cue list below: "at", "around" and "about" are also the way
  // a seller states a TIME ("call at 3"), so a bare digit after them was read
  // as an asking price — "Please call at 3" became an offer to sell for $3,
  // with auto-reply allowed. Those three cues now require the number to look
  // like money: an explicit $, a scale suffix, thousands separators, or 4+
  // digits. The intent cues ("i want", "asking", "least"...) are unambiguous on
  // their own and keep accepting a bare number.
  /\b(?:i\s+want|want|asking|ask(?:ing)?\s+for|least|min|minimum)\s+\$?\s*\d[\d,.]*(?:\.\d+)?\s*(?:k|thousand|m|mil|million|hundred|kilo)?\b/i,
  /\b(?:at|around|about)\s+(?:\$\s*\d[\d,.]*(?:\.\d+)?\s*(?:k|thousand|m|mil|million|hundred|kilo)?|\d[\d,.]*(?:\.\d+)?\s*(?:k|thousand|m|mil|million|hundred|kilo)\b|\d{1,3}(?:,\d{3})+\b|\d{4,})/i,
  /^\s*(?:\$?\s*)?\d[\d,.]*(?:\.\d+)?\s*(?:k|thousand|m|mil|million|hundred|kilo)?\s*(?:as\s+is|as-is|firm|obo|neg|negotiable)?\s*\$?\s*$/i,
  /\b\d[\d,.]*(?:\.\d+)?\s*(?:k|thousand|m|mil|million)\b/i,
  /\b\d{2,3}k\b/i,
  /\b\d{1,3}\s+million\b/i,
  /\b\d{1,3}\s+mil\b/i,
  /\b(?:half|quarter|three\s+quarter)s?\s+(?:mil|million)\b/i,
  /\bno\s+less\s+than\s+\$?\s*\d[\d,.]*/i,
  /\b(?:can'?t|cant|cannot|won'?t|wont)\s+(?:do|take|go|accept)?\s*(?:less|lower)\s+than\s+\$?\s*\d[\d,.]*/i,
  // Negation-guarded: "not worth 200k" / "isn't worth 50k" are refusals, not
  // asking prices.
  /\b(?<!\b(?:not|isn't|isnt|ain't|aint|never|wasn't|wasnt)\s)worth\s+\$?\s*\d[\d,.]*/i,
  // At least one side must be more than a bare one-or-two-digit number, so
  // "between 3 and 4" (a time window) is not a price while
  // "between $90,000 and $100,000", "between 90k and 100k" and
  // "between 240 and 260" (REI shorthand for 240k-260k) all still are.
  /\bbetween\s+(?:\$?\s*(?:\$\s*\d[\d,.]*|\d[\d,.]*\s*(?:k|thousand|m|mil|million|hundred|kilo)\b|\d{1,3}(?:,\d{3})+\b|\d{3,})\s+and\s+\$?\s*[\d,.]+|\$?\s*[\d,.]+\s+and\s+\$?\s*(?:\$\s*\d[\d,.]*|\d[\d,.]*\s*(?:k|thousand|m|mil|million|hundred|kilo)\b|\d{1,3}(?:,\d{3})+\b|\d{3,}))/i,
  /\blooking\s+for\s+\$?\s*\d[\d,.]*/i,
  /\bbottom\s+line\s+(?:for\s+me\s+)?is\s+\$?\s*\d[\d,.]*/i,
  // "I'd take 250,000" / "we would take 250k" — a stated acceptance price.
  // The number must look like money ($, scale suffix, thousands separator or
  // 4+ digits) so "take 5" (minutes) can never qualify.
  /\b(?:i'?d|i\s+would|we'?d|we\s+would|will|would)\s+take\s+(?:\$\s*\d[\d,.]*|\d[\d,.]*\s*(?:k|thousand|m|mil|million)\b|\d{1,3}(?:,\d{3})+\b|\d{4,})/i,
  /\bmi\s+precio\s+es\b/i,
  /\balrededor\s+de\s+\$?\s*\d/i,
];

function matchesAnyPattern(text, patterns = []) {
  return patterns.some((pattern) => pattern.test(text));
}

/**
 * The classifier's price output, decided by the canonical money path
 * (seller-flow/canonical-asking-price.js). The classifier's own parse is kept
 * as evidence (`classifier_parse_*`); `qualifies_as_seller_asking_price`,
 * `value` and `confidence` are the canonical verdict. A price the canonical
 * path did not commit to carries no value, so no reader can mistake the old
 * parse for a decision.
 */
function toCanonicalPriceParse(classifierParse, canonical) {
  const committed = isCommittedAskingPrice(canonical);
  const ask = committed ? canonical.asking_price : null;
  return {
    ...classifierParse,
    value: ask ? Math.round(Number(ask.value)) : null,
    range: committed ? classifierParse.range ?? null : null,
    confidence: ask ? Number(ask.confidence) || classifierParse.confidence : 0,
    evidence_span: ask ? ask.extracted_text ?? classifierParse.evidence_span : classifierParse.evidence_span,
    semantic_role: committed ? "seller_asking_price" : classifierParse.semantic_role,
    qualifies_as_seller_asking_price: committed,
    classifier_parse_value: classifierParse.value,
    classifier_parse_qualified: classifierParse.qualifies_as_seller_asking_price === true,
    commitment: canonical?.commitment ?? null,
    needs_clarification: canonical?.needs_clarification === true,
    clarification_reason: canonical?.clarification_reason ?? null,
    non_literal: canonical?.commitment === "NON_LITERAL",
    // The seller STATED a price whose scale the canonical path cannot commit
    // to ("I'd want 285.", "No less than 250"): still a price answer, so the
    // turn asks for the scale (RC 7.1 clarify) instead of going to review --
    // but with NO value, so nothing downstream can mistake 285 for $285.
    scale_ambiguous_statement:
      !committed &&
      canonical?.needs_clarification === true &&
      ["ambiguous_price_scale", "low_confidence_monetary_extraction"].includes(canonical?.clarification_reason) &&
      classifierParse.qualifies_as_seller_asking_price === true,
    canonical_version: CANONICAL_ASKING_PRICE_VERSION,
  };
}

/**
 * Structured seller asking-price parse. Only semantic_role = seller_asking_price
 * may qualify for future authority (never assigned here without blind v3).
 */
export function parseSellerAskingPrice(message) {
  const raw = cleanMessage(message);
  const text = lower(raw);
  const empty = {
    value: null,
    range: null,
    qualifier: null,
    currency: null,
    evidence_span: null,
    semantic_role: null,
    confidence: 0,
    price_rule_id: null,
    qualifies_as_seller_asking_price: false,
  };

  if (!text) return empty;

  // Explicit non-asking / non-seller-price roles
  if (/\bnot\s+asking\b/i.test(text) || /\bno\s+estoy\s+pidiendo\b/i.test(text)) {
    return {
      ...empty,
      evidence_span: raw,
      semantic_role: "explicit_negation",
      confidence: 0.9,
      price_rule_id: "price_reject_not_asking",
    };
  }
  if (/^\s*\d{5}(-\d{4})?\s*$/.test(text.trim())) {
    return {
      ...empty,
      evidence_span: raw,
      semantic_role: "zip_code",
      confidence: 0.95,
      price_rule_id: "price_reject_zip",
    };
  }
  if (/^\s*(19|20)\d{2}\s*$/.test(text.trim())) {
    return {
      ...empty,
      evidence_span: raw,
      semantic_role: "year",
      confidence: 0.95,
      price_rule_id: "price_reject_year",
    };
  }
  if (/\b(sq\.?\s*ft|sqft|square\s+feet|pies\s+cuadrados)\b/i.test(text)) {
    return {
      ...empty,
      evidence_span: raw,
      semantic_role: "square_footage",
      confidence: 0.9,
      price_rule_id: "price_reject_sqft",
    };
  }
  if (/\b(call|text|reach)\s+me\s+at\b|\bmy\s+(?:cell|phone|number)\s+is\b|\b\d{10,11}\b/.test(text)
    && !/\b(k|thousand|million|\$)\b/i.test(text)) {
    return {
      ...empty,
      evidence_span: raw,
      semantic_role: "phone",
      confidence: 0.9,
      price_rule_id: "price_reject_phone",
    };
  }
  if (/\brent\s+is\b|\brents?\s+for\b|\balquiler\b|\brenta\b/i.test(text)) {
    return {
      ...empty,
      evidence_span: raw,
      semantic_role: "rent",
      confidence: 0.9,
      price_rule_id: "price_reject_rent",
    };
  }
  if (/\b(taxes?|property\s+tax|impuestos)\b/i.test(text) && /\d/.test(text)) {
    return {
      ...empty,
      evidence_span: raw,
      semantic_role: "taxes",
      confidence: 0.85,
      price_rule_id: "price_reject_taxes",
    };
  }
  if (/\b(owe|owed|mortgage|balance|loan)\b/i.test(text)) {
    return {
      ...empty,
      evidence_span: raw,
      semantic_role: "mortgage_balance",
      confidence: 0.9,
      price_rule_id: "price_reject_mortgage",
    };
  }
  if (/\b(roof|hvac|foundation|repair|repairs)\b/i.test(text)
    && /\b(cost|costs|quote|estimate|to\s+fix|to\s+replace)\b/i.test(text)) {
    return {
      ...empty,
      evidence_span: raw,
      semantic_role: "repair_estimate",
      confidence: 0.9,
      price_rule_id: "price_reject_repair",
    };
  }
  if (/\b(bought|paid|purchase[d]?)\s+(it\s+)?for\b/i.test(text)) {
    return {
      ...empty,
      evidence_span: raw,
      semantic_role: "purchase_history",
      confidence: 0.9,
      price_rule_id: "price_reject_purchase_history",
    };
  }
  if (/\b(arv|after\s+repair\s+value)\b/i.test(text)) {
    return {
      ...empty,
      evidence_span: raw,
      semantic_role: "arv",
      confidence: 0.85,
      price_rule_id: "price_reject_arv",
    };
  }
  if (/\b(would\s+you\s+pay|what\s+would\s+you\s+pay|can\s+you\s+pay)\b/i.test(text)) {
    return {
      ...empty,
      evidence_span: raw,
      semantic_role: "buyer_proposal_or_hypothetical",
      confidence: 0.85,
      price_rule_id: "price_reject_hypothetical",
    };
  }

  // Street addresses are the loudest non-price number source in seller SMS:
  // "123 Main is not for sale" read the street number as $123M, and
  // "I live at 1503 Maple Drive" satisfied the "at <4+ digits>" money cue.
  // When every digit in the message sits inside a high-confidence address
  // span and no dollar sign appears outside one, the number is an address.
  const address_spans = findHighConfidenceAddressSpans(raw);
  if (address_spans.length > 0) {
    let has_number_outside_address = false;
    const digit_re = /\$?\d/g;
    let digit_match;
    while ((digit_match = digit_re.exec(text)) !== null) {
      if (!isIndexInsideAddressSpan(address_spans, digit_match.index)) {
        has_number_outside_address = true;
        break;
      }
    }
    if (!has_number_outside_address) {
      return {
        ...empty,
        evidence_span: raw,
        semantic_role: "street_address",
        confidence: 0.9,
        price_rule_id: "price_reject_address",
      };
    }
  }

  // Seller asking-price positives
  let ruleId = null;
  let qualifier = null;
  let range = null;
  let value = null;
  let evidence = null;

  // Spanish "entre X y Y" is the same range construction (closure pass
  // 2026-08-26 — without it the multi-price ambiguity guard read a Spanish
  // range's two numbers as two distinct asking prices).
  const between = text.match(/\b(?:between|entre)\s+\$?\s*([\d,.]+)\s*(k|thousand|m|mil|million)?\s+(?:and|y)\s+\$?\s*([\d,.]+)\s*(k|thousand|m|mil|million)?/i);
  // This parser is a THIRD, independent consumer of the price signal: it sets
  // price_parse without consulting ASKING_PRICE_PATTERNS, so "between 3 and 4"
  // — a time window — was still read as a $3 asking price after that gate was
  // repaired.
  //
  // The test is what makes a range a CLOCK, not what makes it money. Requiring
  // a money shape was too strict and rejected "Between 240 and 260", which in
  // REI SMS is a 240k-260k range — the same convention the bare-"250" comment
  // in scalePriceToken notes. A range is a clock only when BOTH sides are bare
  // one-or-two-digit numbers with no currency marker, suffix or separator;
  // anything larger or qualified is a price.
  const looks_like_clock_side = (num, suffix) =>
    !suffix && !/[.,]/.test(String(num)) && String(num).replace(/\D/g, "").length <= 2;
  const between_is_clock_range = Boolean(
    between &&
      !/\$/.test(between[0]) &&
      looks_like_clock_side(between[1], between[2]) &&
      looks_like_clock_side(between[3], between[4])
  );
  if (between && !between_is_clock_range) {
    // One-sided scale suffix distributes across the range: "between 240 and
    // 260k" and "entre 240 y 260 mil" both mean 240k-260k.
    const shared_suffix = between[2] || between[4] || null;
    const lo = scalePriceToken(between[1], between[2] || shared_suffix);
    const hi = scalePriceToken(between[3], between[4] || shared_suffix);
    if (lo != null && hi != null) {
      range = { low: lo, high: hi };
      value = lo;
      qualifier = "range";
      ruleId = "price_between_range";
      evidence = between[0];
    }
  }

  const noLess = text.match(/\bno\s+less\s+than\s+\$?\s*([\d,.]+)\s*(k|thousand|m|mil|million)?/i);
  if (!ruleId && noLess) {
    value = scalePriceToken(noLess[1], noLess[2]);
    qualifier = "floor";
    ruleId = "price_no_less_than";
    evidence = noLess[0];
  }

  // "cant do less than 380" / "won't take lower than 200k" — floor counter
  const cantLess = text.match(
    /\b(?:can'?t|cant|cannot|won'?t|wont)\s+(?:do|take|go|accept)?\s*(?:less|lower)\s+than\s+\$?\s*([\d,.]+)\s*(k|thousand|m|mil|million)?/i
  );
  if (!ruleId && cantLess) {
    value = scalePriceToken(cantLess[1], cantLess[2]);
    qualifier = "floor";
    ruleId = "price_cant_do_less_than";
    evidence = cantLess[0];
  }

  const bottom = text.match(/\bbottom\s+line\s+(?:for\s+me\s+)?is\s+\$?\s*([\d,.]+)\s*(k|thousand|m|mil|million)?/i);
  if (!ruleId && bottom) {
    value = scalePriceToken(bottom[1], bottom[2]);
    qualifier = "bottom_line";
    ruleId = "price_bottom_line";
    evidence = bottom[0];
  }

  // Fractional millions (half mil / quarter million)
  const half = text.match(/\b(half|quarter|three\s+quarters?)\s+(mil|million)\b/i);
  if (!ruleId && half) {
    const frac = /half/i.test(half[1]) ? 0.5 : /three/i.test(half[1]) ? 0.75 : 0.25;
    value = frac * 1000000;
    qualifier = "stated";
    ruleId = "price_fractional_million";
    evidence = half[0];
  }

  if (!ruleId && matchesAnyPattern(text, ASKING_PRICE_PATTERNS)) {
    // Require at least one digit in the amount token (avoid matching bare ".")
    // and skip amounts that are street numbers inside an address span, so
    // "I want 150k for 123 Main St" reads 150k and never 123.
    //
    // Closure pass 2026-08-26 (multi-price attribution safety):
    //  * a token attached to a NON-ask referent (paid/bought/owe/balance) is
    //    never a candidate — "I paid 100k but I'd sell for 190" must not bind
    //    the purchase price as the ask;
    //  * TWO OR MORE distinct candidate amounts (outside address spans) make
    //    the message price-ambiguous — "180k for Oak and 250k for Maple" must
    //    never fabricate one global seller price. Candidates survive as
    //    evidence; the message routes to clarification/review.
    const NON_ASK_PRECEDING_RE = /\b(paid|bought|purchased|owe|owed|owing|balance|mortgage)\s*(it\s+|about\s+|around\s+)?$/i;
    const candidates = [];
    const amount_re = /\$?\s*(\d[\d,.]*)\s*(k|thousand|m|mil|million)?\b/gi;
    let amount_match;
    while ((amount_match = amount_re.exec(text)) !== null) {
      const digit_index = amount_match.index + amount_match[0].indexOf(amount_match[1]);
      if (isIndexInsideAddressSpan(address_spans, digit_index)) continue;
      if (NON_ASK_PRECEDING_RE.test(text.slice(Math.max(0, digit_index - 16), digit_index))) continue;
      candidates.push(amount_match);
    }
    const distinct_values = new Set(
      candidates.map((c) => scalePriceToken(c[1], c[2] || (/\d{2,3}k/i.test(c[0]) ? "k" : null)))
    );
    if (distinct_values.size > 1) {
      return {
        ...empty,
        evidence_span: raw,
        semantic_role: "multi_price_ambiguous",
        confidence: 0.85,
        price_rule_id: "price_reject_multi_price",
      };
    }
    let m = candidates[0] || null;
    if (!m) {
      const short_k = text.match(/\b(\d{2,3})\s*k\b/i);
      if (short_k && !isIndexInsideAddressSpan(address_spans, short_k.index)) {
        m = short_k;
      }
    }
    if (m) {
      value = scalePriceToken(m[1], m[2] || (/\d{2,3}k/i.test(m[0]) ? "k" : null));
      evidence = m[0];
      if (/\bfirm\b/i.test(text)) qualifier = "firm";
      else if (/\bminimum|min\b/i.test(text)) qualifier = "floor";
      else if (/\baround|about|alrededor\b/i.test(text)) qualifier = "approx";
      else if (/\basking\b/i.test(text)) qualifier = "asking";
      else qualifier = "stated";
      ruleId = "price_pattern_match";
    }
  }

  // Bare multi-digit without seller cues and without $ / k — not eligible
  if (!ruleId && /^\s*\$?\s*\d[\d,.]+\s*$/.test(text.trim()) && !/\$/.test(text) && text.replace(/\D/g, "").length >= 5) {
    const digits = text.replace(/\D/g, "");
    if (digits.length === 5) {
      return {
        ...empty,
        evidence_span: raw,
        semantic_role: "zip_or_ambiguous_number",
        confidence: 0.7,
        price_rule_id: "price_reject_ambiguous_number",
      };
    }
  }

  if (ruleId && value != null && !Number.isNaN(value)) {
    const hasCurrency = /\$|usd|k|thousand|million|mil\b/i.test(text) || value >= 1000;
    return {
      value,
      range,
      qualifier,
      currency: hasCurrency ? "USD" : null,
      evidence_span: evidence || raw,
      semantic_role: "seller_asking_price",
      confidence: qualifier === "asking" || qualifier === "bottom_line" ? 0.9 : 0.82,
      price_rule_id: ruleId,
      qualifies_as_seller_asking_price: true,
    };
  }

  return empty;
}

function scalePriceToken(numStr, suffix) {
  if (numStr == null) return null;
  let val = parseFloat(String(numStr).replace(/,/g, ""));
  if (Number.isNaN(val)) return null;
  const s = (suffix || "").toLowerCase();
  if (s.startsWith("k") || s.startsWith("thou")) val *= 1000;
  // Spanish "mil" is a THOUSAND, not a million: "150 mil" is $150,000, and
  // scaling it as a million produced a $150,000,000 asking price on the single
  // most common way a Spanish-speaking seller states a price. The exact token
  // must be checked BEFORE the generic million branch, which it prefixes.
  // monetary-understanding.js already had this right (mil: 1_000).
  else if (s === "mil") {
    // "150,000 mil" is a Spanish speaker writing the magnitude twice — it means
    // 150 thousand, and multiplying gave $150,000,000. The arithmetic was right
    // on a redundant input; the reading was wrong. Declining to multiply when
    // the base ALREADY carries thousands magnitude needs no guess about which
    // magnitude was meant, so it stays a rule rather than a disambiguation:
    // "mil" after a thousands-scale number is redundant, not multiplicative.
    const base_is_already_thousands = /[.,]\d{3}\b/.test(String(numStr)) || val >= 1000;
    if (!base_is_already_thousands) val *= 1000;
  }
  else if (s.startsWith("m")) val *= 1000000;
  // bare "250" in "no less than 250" often means 250k in REI SMS — leave as-is if < 1000 without suffix
  return val;
}

/**
 * The classifier's REAL output vocabulary, in precedence order. Every
 * primary_intent this module can emit appears here. Exported so downstream
 * registries (inbound-intent-ontology.js) validate coverage against the live
 * list instead of a hand-copied mirror that can drift.
 */
export const INTENT_PRIORITY = Object.freeze([
  "opt_out",
  "wrong_number",
  // Property transfer — "already sold" is a property-scoped disposition, not
  // a phone-identity disconnect. It must never route to wrong_number's
  // contact-scope suppression (ontology: sold_property suppresses the
  // seller×property PAIRING only).
  "sold_property",
  "who_is_this",
  "hostile_or_legal",
  // Trolling / profanity (round 7): review, never an auto-reply.
  "hostile_or_troll",
  "not_interested",
  // A seller who has decided to sell but not listed yet outranks a bare wait:
  // "going on the market next month" is a timeline, not a brush-off.
  "going_to_market",
  "need_time",
  // Legal/authority tier: these outrank engagement and pricing because the
  // ontology routes them to a human lane BEFORE any offer conversation —
  // "interested but there's an IRS lien" must resolve to the legal lane with
  // the interest preserved as a secondary intent, never to an auto price ask.
  // They stay strictly below opt_out/wrong_number/hostility and below an
  // explicit decline (a "not interested + lien" message is still a decline).
  "title_issue",
  "lien_tax_issue",
  "bankruptcy_disclosed",
  "trust_ownership",
  "llc_corporation",
  "seller_interested",
  "asking_price_provided",
  // A price far above any realistic value (price-plausibility.js): ranked
  // where the real price would have been.
  "asking_price_implausible",
  // Absent value, seller still active. Ranked with the pricing tier because it
  // IS a price answer, just an empty one.
  "asking_price_absent",
  // A seller asking for the paperwork is a transaction-readiness signal and
  // must outrank acknowledgement. "Ok send over the contract and we will sign
  // it" was classified `acknowledgement` purely because it contains "ok",
  // which put the strongest message a seller can send at the bottom of the
  // operator queue. Canonical key - already known to the lead-state registry
  // as contract_requested -> FORMAL_CONTRACT; not a new taxonomy.
  //
  // This is INTENT, never accepted economics. It does not set terms_accepted,
  // an accepted price, or the formal-contract stage; those still come only
  // from the acceptance resolver reading real seller evidence.
  "contract_requested",
  "asks_offer",

  "callback_requested",
  // Contact-modality tier: voicemail/email preferences route like callbacks
  // (acknowledge by SMS, human follows up on the requested channel).
  "voicemail_call_request",
  "requests_email",
  "property_correction",
  "ownership_confirmed",
  "latent_interest",
  "tenant_occupied",
  "condition_disclosed",
  // Explicit language-switch request: only primary when no substantive
  // content intent fired — "en español por favor" alone. Combined with real
  // content ("sí es mi casa, en español por favor") the content wins and the
  // switch is preserved as a secondary intent + the language field.
  "language_switch",
  "info_request",
  "reaction_only",
  "acknowledgement",
  "unclear",
]);

/**
 * "Sorry it's not the right number" / "this isn't the correct number" / "not
 * the right #" (prod 2026-10-22: held unclear@0.60). The phone is wrong,
 * said without the word "wrong". A price or offer anywhere in the message
 * ("that's not the right number for the house", "$90k is not the right
 * number") is a NEGOTIATION statement about money, never a wrong number.
 */
const NOT_RIGHT_NUMBER_RE =
  /\b(?:not|isn'?t|is not|ain'?t|aint)\s+(?:the\s+|a\s+)?(?:right|correct)\s+(?:phone\s+|cell\s+)?(?:number|#)(?![a-z0-9])/i;
const MONEY_OR_DEAL_CONTEXT_RE =
  /[$\d]|\b(?:offer|offers|price|priced|pricing|ask|asking|amount|deal|proposal|counter|money|worth|value|figure|cash|k|grand|thousand|million|low|high|enough|lowball|house|home|property)\b/i;
export const NOT_RIGHT_NUMBER_RULE_ID = "wrong_number_not_right_number_to_ownership_question";
function matchesNotTheRightNumber(text = "") {
  const normalized = lower(text).replace(/[’]/g, "'");
  return NOT_RIGHT_NUMBER_RE.test(normalized) && !MONEY_OR_DEAL_CONTEXT_RE.test(normalized);
}

/**
 * The not-the-right-number family binds ONLY to a reply to OUR ownership
 * question ("are you still the owner of …?" -> "Sorry it's not the right
 * number"). Anywhere else the same words can answer a number WE said (an
 * offer, a price), and offer / manual rows often carry no question context at
 * all -- so missing or other context leaves the reply to the existing rules
 * (unclear -> a human). Never inferred, never guessed.
 */
function notRightNumberBindsToContext(conversation_context = null) {
  const raw = conversation_context && typeof conversation_context === "object" ? conversation_context : null;
  if (!raw) return false;
  const use_case = lower(raw.last_outbound_use_case);
  const question_type = lower(raw.last_outbound_question_type);
  if (use_case !== "ownership_check" && question_type !== "ownership") return false;
  // An ownership opener that quotes a price is still a money conversation.
  return !/\$|\b\d[\d,.]*\s*k\b|\b\d{1,3},\d{3}\b|\boffer\b|\bprice\b/.test(lower(raw.last_outbound_body));
}

/** True wrong-number / wrong-person at this phone (not sold/never-owned identity). */
/** Phone-IDENTITY statements (the number / the person is wrong): contact-wide wrong_number. */
const PHONE_IDENTITY_PHRASES = Object.freeze([
  "wrong number", "wrong #", "wrng number", "rong number", "incorrect number", "wrong nbr", "error number",
  "no longer my number", "not my number", "new number", "don't know this person", "dont know this person",
  "not associated with", "not this person", "wrong person",
  "número equivocado", "numero equivocado", "numero incorrecto", "número incorrecto",
]);

// rc-8.5.21 v3: a wrong-person statement SCOPED to one property ("wrong person for Garnet St") and a
// claim of owning another ("I own Opal", "but I do own the one on Opal")
const WRONG_FOR_PROPERTY_RE = /\bwrong\s+(?:person|guy|owner|one|house|home|property|address)\s+(?:for|on|about|regarding|with)\s+(?:the\s+)?(?:\d{1,6}\s+)?[a-z][\w.]*(?:\s+(?:st|street|ave|avenue|rd|road|dr|drive|ln|lane|ct|court|blvd|way|pl|place)\b\.?)?/i;
const OWNS_ANOTHER_RE = /\b(?:i|we)\s+(?:do\s+|still\s+|actually\s+|only\s+)?(?:own|have|got)\s+(?!no\b|nothing\b|none\b)(?:the\s+(?:one|house|property)\s+(?:on|at)\s+)?\S|\bmine\s+is\b|\bi'?m\s+the\s+owner\s+of\b|\b(?:this|it)\s+is\s+(?:my|the\s+right)\s+number\s+for\b|\bthis'?s\s+my\s+number\s+for\b|\b(?:is|'s)\s+(?:mine|ours)\b|\bi'?m\s+(?:the\s+)?(?:owner|one)\s+(?:for|on)\b/i;
// rc-8.5.21 v4 (owner rule 10-17, "a property denial is never global"): a wrong-person statement whose
// target is a PROPERTY (a street suffix, a house number, or a property noun: "wrong guy for the main st
// house", "wrong person on 412 Oak", "wrong owner for that property") is scoped to that property on its
// own — with or without a same-message claim of another property. "Wrong person for this number" names
// the PHONE and stays a phone-identity wrong number.
const WRONG_FOR_PROPERTY_SCOPED_RE = /\bwrong\s+(?:person|guy|gal|lady|man|owner|one|people|folks)\s+(?:for|on|about|regarding|with)\s+(?:the\s+|that\s+|this\s+)?(?!(?:number|phone|cell|line|#)\b)(?:\d{1,6}\s+[a-z][\w.]*|[a-z][\w.]*(?:\s+[a-z][\w.]*)?\s+(?:st|street|ave|avenue|rd|road|dr|drive|ln|lane|ct|court|blvd|way|pl|place|cir|circle|ter|terrace|pkwy|hwy)\b\.?|(?:[a-z][\w.]*\s+)?(?:house|home|property|place|lot|land|duplex|condo|building|rental|address)\b)/i;

function matchesTrueWrongNumber(text = "", { notRightNumber = true } = {}) {
  const normalized = lower(text);
  if (notRightNumber && matchesNotTheRightNumber(normalized)) return true;
  return includesAny(normalized, [
    "wrong number",
    "wrong #",
    "wrong person",
    "incorrect number",
    "not this person",
    "this is not shirley",
    "número equivocado",
    "numero equivocado",
    "equivocado",
    // 2026-10-06 round 6
    "numero incorrecto",
    "número incorrecto",
    "error number",
    "wrong nbr",
  ]) || (/\bthis is not\b/.test(normalized) && !/\bthis is not a\b/.test(normalized));
}

/**
 * Negated-ownership scope — "that's not my house", "this isn't my property",
 * "I do not own that house", "esa no es mi casa", "la vendí", "nah not my
 * crib". MUST be evaluated before any positive ownership phrase can match:
 * matchesOwnershipDisconnect() consumes this in resolveIntents §2 (which runs
 * before the §11 ownership_confirmed block), and §11 additionally gates its
 * positive phrase list on ownership_negated, which includes this detector.
 * Typo'd property nouns ("hosue", "propery") are folded in so misspellings
 * cannot slip past negation into a positive "my house" match.
 */
const NEGATED_OWNERSHIP_NOUN =
  "(?:house|hosue|huose|hous|home|hme|property|propery|proprty|propertey|properti|place|plce|crib|casa|condo|apartment|apt|land|lot|building|address|addres)";

// "years ago" counts as an ownership disconnect ONLY with a transfer verb
// nearby ("sold it years ago", "moved out 5 years ago", "lost the house
// years ago"). A bare time reference is common in owner anecdotes ("we
// painted it three years ago") and must never suppress a real owner.
const OWNERSHIP_TRANSFER_YEARS_AGO_RE =
  /\b(?:sold|moved|left|lost|foreclosed|gave\s+up|got\s+rid\s+of|deeded|signed\s+(?:it\s+)?over)\b[^.!?\n]{0,50}?\b(?:yrs?|years?)\s+ago\b|\b(?:yrs?|years?)\s+ago\b[^.!?\n]{0,30}?\b(?:sold|moved(?:\s+out)?|lost)\b/i;

const NEGATED_OWNERSHIP_PATTERNS = [
  // "that's not my house" / "this isn't our property" / "ain't my crib" /
  // "thats not my hosue" / "no longer my home"
  new RegExp(
    `\\b(?:not|isn'?t|isnt|ain'?t|aint|never\\s+been|no\\s+longer)\\s+(?:my|mine|our)\\s+${NEGATED_OWNERSHIP_NOUN}\\b`,
    "i"
  ),
  // "I do not own (that house)" / "we don't own it" / "never owned it"
  /\b(?:do\s+not|don'?t|dont|never|didn'?t|didnt|doesn'?t|doesnt)\s+own\b/i,
  // Spanish: "esa no es mi casa" / "no es nuestra propiedad"
  /\bno\s+es\s+(?:mi|nuestra|nuestro)\s+(?:casa|propiedad|hogar|terreno|departamento|apartamento|condominio|domicilio|direcci[oó]n)\b/i,
  // Spanish: "no soy dueño" / "no soy la propietaria" (article optional)
  /\bno\s+soy\s+(?:el\s+|la\s+)?(?:due[ñn][oa]|propietari[oa]|owner)\b/i,
  // Spanish sold: "la vendí" / "ya lo vendi" / "la vendimos"
  // (custom trailing boundary — "\b" is ASCII-only and fails after "í")
  /\b(?:ya\s+)?(?:la|lo)\s+vend(?:[íi]|imos)(?![a-z0-9À-ſ])/i,
  // Spanish sold: "vendí esa casa" / "vendimos la propiedad"
  /\bvend(?:[íi]|imos)\s+(?:esa|esta|la|mi)\s+(?:casa|propiedad)\b/i,
];

function matchesNegatedOwnership(text = "") {
  const normalized = lower(text);
  return NEGATED_OWNERSHIP_PATTERNS.some((re) => re.test(normalized));
}

/** Sold / never owned / not owner — still routed as wrong_number for production suppression. */
function matchesOwnershipDisconnect(text = "") {
  const normalized = lower(text);
  if (matchesNegatedOwnership(normalized)) return true;
  if (
    includesAny(normalized, [
      "not the owner",
      "not the property owner",
      "not the homeowner",
      "don't own that",
      "dont own that",
      "i don't own",
      "i dont own",
      "don't own this",
      "dont own this",
      "no longer own",
      "not mine",
      "aint mine",
      "ain't mine",
      "isnt mine",
      "isn't mine",
      "not ours",
      "not my property",
      "never owned",
      "never been the owner",
      "sold it",
      "it sold",
      "no it sold",
      "already sold",
      "been sold",
      "sold last week",
      "sold yrs ago",
      "sold years ago",
      "i sold it",
      "we sold it",
      "sold that property",
      "sold that house",
      "sold the property",
      "sold the house",
      "sold my house",
      "sold my property",
      "do not own",
      "doesn't belong to me",
      "doesnt belong to me",
      "does not belong to me",
      "belongs to someone else",
      "no soy el dueño",
      "no soy el dueno",
      "no soy el propietario",
      "no soy la propietaria",
      "la mía es",
      "la mia es",
      "no la mía",
      "no la mia",
      "llanoesmia",
      "ya lo vendí",
      "ya lo vendi",
      "no es mía",
      "no es mia",
      "no es de mi",
      "no tengo esa propiedad",
      "nunca tuve esa propiedad",
      "nunca tuve esa casa",
      "nunca he tenido esa propiedad",
      "no tengo ninguna propiedad",
      "no tengo ninguna casa",
      "nunca fui el dueño",
      "nunca fui el dueno",
      "nunca he sido el dueño",
      "nunca he sido el dueno",
      "not me",
      "owns it not me",
      "brother owns it not me",
      "es de mi hermano no mía",
      "es de mi hermano no mia",
    ])
  ) {
    return true;
  }

  // Spanish "esa casa" only with explicit disown / garble (not "propietario de esa casa")
  // rc-8.5.21 v4: the negation must scope the OWNERSHIP ("esa casa no es mía", "nunca fue mía", "la
  // vendí") — never any "no" in the message ("Ya no aguanto, quiero salir de esa casa" is a seller who
  // wants OUT of the house) and never a bare "mía" ("esa casa es mía" confirms ownership)
  if (
    /\besa\s+casa\b/i.test(normalized) &&
    ESA_CASA_DISOWN_RE.test(normalized) &&
    !/\b(soy|propietario|dueño|dueno|owner)\b/i.test(normalized) &&
    !expressesDesireToDispose(normalized)
  ) {
    return true;
  }

  if (/\bsold\b/.test(normalized) && /\b(ago|yrs|years|week|month|last)\b/.test(normalized)) {
    return true;
  }

  if (/\b(no|nah|nope)\b[\s\S]{0,24}\bsold\b/.test(normalized)) {
    return true;
  }

  return false;
}

// rc-8.5.21 v4 (ownership-ambiguity): the disown forms of the "esa casa" heuristic — a negation bound to
// the ownership verb (es / era / fue / ha sido / tuve), a sale, a garble or a "wrong" — never a bare "no".
const ESA_CASA_DISOWN_RE = /(?<![\p{L}])(?:no\s+(?:es|era|fue|ha\s+sido|son|me\s+pertenece|tengo)|nunca\s+(?:fue|ha\s+sido|tuve|he\s+tenido)|ya\s+no\s+es)(?![\p{L}])|llano|equivoc|(?<![\p{L}])(?:la|lo)?\s*vend(?:[íi]|imos|ieron|i[óo])(?![\p{L}])/iu;

// rc-8.5.21 v4: a seller who wants OUT of a property ("quiero salir de esa casa", "I need to get rid of
// it", "I'm done with this house") is announcing a reason to SELL — interest, never an ownership denial.
// Generative: a desire / need / obligation frame + a leave / dispose / sell verb (+ clitic), English and
// Spanish, negation-guarded ("I don't want to get rid of it" is not interest).
const DISPOSE_DESIRE_ES_RE = /(?<![\p{L}])(?<!no\s)(?:quiero|queremos|quisiera|quisieramos|quisiéramos|necesito|necesitamos|me\s+urge|nos\s+urge|tengo\s+que|tenemos\s+que|deseo|deseamos|me\s+gustar[ií]a|ojal[aá]\s+(?:pudiera|pueda))\s+(?:ya\s+|pronto\s+|r[aá]pido\s+)?(?:salir(?:me|nos)?\s+de|deshacer(?:me|nos)\s+de|irme\s+de|irnos\s+de|mudarme\s+de|mudarnos\s+de|librarme\s+de|librarnos\s+de|quitarme\s+de\s+encima|vender(?:la|lo|las|los)?(?![\p{L}]))/iu;
const DISPOSE_DESIRE_EN_RE = /\b(?<!(?:not|don'?t|dont|do\s+not|never|doesn'?t|didn'?t|wouldn'?t|won'?t)\s)(?:want|wanna|need|have|got|gotta|would\s+like|'d\s+like|trying|looking|ready|dying)\s+(?:to\s+)?(?:just\s+)?(?:get\s+out\s+of|get\s+rid\s+of|move\s+out\s+of|unload|offload|dump|be\s+done\s+with|be\s+rid\s+of|walk\s+away\s+from)\b|\b(?:i'?m|im|i\s+am|we'?re|we\s+are)\s+(?:so\s+|just\s+|really\s+)?(?:done|finished|over\s+it|sick\s+of\s+it|tired)\s+(?:with|of)\s+(?:this|that|the|my)\s+(?:house|home|place|property|rental|duplex|building|lot)\b/i;
export function expressesDesireToDispose(text = "") {
  const t = String(text || "");
  return DISPOSE_DESIRE_ES_RE.test(t) || DISPOSE_DESIRE_EN_RE.test(t);
}

function matchesWrongNumberDisconnect(text = "") {
  return matchesTrueWrongNumber(text) || matchesOwnershipDisconnect(text);
}

/**
 * Does this message carry a DISPOSITION-RELEVANT disclosure -- the property was
 * sold or transferred, or this is the wrong person / a non-owner -- even though
 * the primary intent came out `unclear`?
 *
 * Added 2026-09-09 for the safe clarifier. The clarifier used to be capped at 4
 * words on the theory that anything longer might hide exactly this kind of
 * disclosure. That cap traded a real defect (silence for ordinary sentences)
 * against a real risk (a chatty question answering "we closed on it in March").
 * This predicate replaces the proxy with the actual test, reusing the SAME
 * canonical matchers the intent resolver uses rather than a second keyword list,
 * so the clarifier can cover ordinary messages while these still route to a
 * human.
 */
export function carriesDispositionDisclosure(text = "") {
  const normalized = lower(text);
  if (!normalized) return false;
  if (matchesWrongNumberDisconnect(normalized) || matchesSoldTransfer(normalized)) {
    return true;
  }
  // Transaction language the intent resolver deliberately does NOT treat as a
  // sale (it is too weak to drive sold_property on its own, and "we closed on
  // the refinance" exists) but which is far too disposition-shaped to answer
  // with a clarifying question. "We closed on it in March" is the live corpus
  // case: it parses as `unclear`, and the only safe destination is a human.
  // Deliberately clarifier-local -- this widens nothing about how intent is
  // classified, only what the clarifier refuses to touch, and refusing sends
  // the message to review rather than to silence.
  return /\b(?:closed\s+on|closing\s+on|we\s+closed|already\s+closed|under\s+contract|in\s+escrow|quit\s*claim(?:ed)?|deeded(?:\s+it)?|transferred\s+(?:it|the\s+(?:property|title|deed))|no\s+longer\s+(?:own|the\s+owner)|foreclos(?:ed|ure)|bank\s+took\s+it)\b/i.test(
    normalized
  );
}

/**
 * Sold / transferred — a PROPERTY-scoped disposition, distinct from a
 * phone-identity disconnect. "I already sold that house" ends the
 * seller×property pairing; the person remains a legitimate contact who may
 * own (and sell) other properties. Routing this into wrong_number was the
 * root of contact-scope suppression for former owners.
 */
const SOLD_TRANSFER_PHRASES = [
  "i sold it", "we sold it", "already sold", "allready sold", "alredy sold",
  "been sold", "sold that property", "sold that house", "sold the property",
  "sold the house", "sold my house", "sold my property", "it sold",
  "no it sold", "sold it", "sold last week", "sold yrs ago",
  "sold years ago", "sold it already", "sold it awhile ago", "that was sold",
  "sold long ago", "that sold",
  // Spanish sold
  "ya lo vendí", "ya lo vendi", "ya la vendí", "ya la vendi",
  "vendí esa casa", "vendi esa casa", "vendimos la propiedad",
];

const SOLD_NEGATION_RE =
  /\b(?:haven'?t|havent|hasn'?t|hasnt|never|not|didn'?t|didnt|won'?t|wont|isn'?t|isnt)\b[^.!?\n]{0,16}\bsold\b/i;

function matchesSoldTransfer(text = "") {
  const normalized = lower(text);
  // "No ya tiene Nuevo dueño" / "It has a new owner" (2026-10-06): a transfer
  // with no "sold" word.
  // round 8: "I have the house to my son and that's the only house I own".
  if (/\b(?:gave|have\s+given|have|left|transferred|deeded|signed)\s+(?:over\s+)?(?:the|my|that)\s+(?:house|home|property)\s+(?:over\s+)?to\s+my\s+(?:son|daughter|kids|children|grandson|granddaughter|brother|sister|wife|husband)\b/i.test(normalized)) return true;
  if (/(?:tiene|hay)\s+(?:un\s+)?nuevo\s+due[ñn]o|\bnuevos?\s+due[ñn]os?\b|\b(?:has|have|got)\s+(?:a\s+)?new\s+owners?\b|\bnew\s+owners?\s+now\b/i.test(normalized)) return true;
  if (!/\bsold\b|vend(?:[íi]|imos)/i.test(normalized)) return false;
  if (SOLD_NEGATION_RE.test(normalized)) return false;
  // round 9: "Sold 💯" -- the whole message is "sold" (emoji / punctuation aside).
  // A question ("Sold?") is not an answer.
  if (!normalized.includes("?") && /^(?:it'?s\s+|it\s+is\s+|it\s+was\s+|been\s+|already\s+|house\s+|home\s+|property\s+)?sold(?:\s+(?:it|already|out))?$/.test(normalized.replace(/[^a-z'\s]+/g, " ").replace(/\s+/g, " ").trim())) return true;
  if (includesAny(normalized, SOLD_TRANSFER_PHRASES)) return true;
  if (/\b(?:i|we)\s+sold\b/.test(normalized)) return true;
  if (/\bsold\b[^.!?\n]{0,50}?\b(?:yrs?|years?|months?|weeks?|days?)\s+ago\b/.test(normalized)) return true;
  if (/\b(no|nah|nope)\b[\s\S]{0,24}\bsold\b/.test(normalized)) return true;
  if (/\b(?:ya\s+)?(?:la|lo)\s+vend(?:[íi]|imos)(?![a-z0-9À-ſ])/i.test(normalized)) return true;
  return false;
}

function matchesPropertyTypeCorrection(text = "") {
  return includesAny(lower(text), [
    "not a duplex", "not a multi", "is a house", "not a house",
    "not a condo", "not a triplex", "not commercial",
    "wrong address", "incorrect address",
    "this is not a", "this isn't a",
    "property type is wrong", "incorrect property",
    // Property mismatch: we referenced the wrong property entirely
    // ("Wrong house." / "You have the wrong property.").
    "wrong house", "wrong property", "wrong home",
    "casa equivocada", "propiedad equivocada",
  ]);
}

// ─── Legal / authority / logistics detectors (launch-critical ontology
// coverage). Every matcher here is negation-guarded: assurances ("no liens",
// "clear title", "not in foreclosure") and unrelated senses ("trust me",
// "corporate job") must never fire. ───────────────────────────────────────────

const TITLE_ISSUE_IDIOMS = [
  "cloud on title",
  "cloud on the title",
  "clouded title",
  "quiet title",
  "no clear title",
  "title is not clear",
  "title isn't clear",
  "title isnt clear",
  "not on the deed",
  "name is not on the deed",
  "name isn't on the deed",
  "problema con el título",
  "problema con el titulo",
  "problemas de título",
  "problemas de titulo",
];

const TITLE_PROBLEM_NEARBY_RE =
  /\btitle\b[^.?!]{0,40}\b(?:problem|problems|issue|issues|dispute|disputes|messed|mess|lost|missing|complicated by a lien)\b|\b(?:problem|problems|issue|issues|dispute|disputes)\b[^.?!]{0,40}\btitle\b/i;

function matchesTitleIssue(text = "") {
  const normalized = lower(text);
  // "job title" is a different sense entirely.
  if (/\bjob title\b/.test(normalized)) return false;
  if (includesAny(normalized, TITLE_ISSUE_IDIOMS)) return true;
  return TITLE_PROBLEM_NEARBY_RE.test(normalized);
}

// Assurance guard shared by the lien/tax matcher: "no liens", "free of liens",
// "taxes are paid/current" are the opposite of a lien/tax problem.
const LIEN_TAX_ASSURANCE_RE =
  /\b(?:no|without|free of|clear of|paid(?:\s+off)?|current on|up to date on|caught up on|sin|no hay)\b[^.?!]{0,30}\b(?:liens?|back taxes|taxes|impuestos)\b|\blien[- ]free\b/i;

const LIEN_TAX_PHRASES = [
  "tax lien",
  "irs lien",
  "hoa lien",
  "code enforcement lien",
  "mechanic's lien",
  "mechanics lien",
  "lien on",
  "has a lien",
  "there's a lien",
  "theres a lien",
  "judgment against",
  "back taxes",
  "behind on taxes",
  "behind on property taxes",
  "owe taxes",
  "owe back taxes",
  "tax delinquent",
  "delinquent taxes",
  "delinquent on taxes",
  "impuestos atrasados",
  "debo impuestos",
  "gravamen",
  "embargo fiscal",
];

function matchesLienTaxIssue(text = "") {
  const normalized = lower(text);
  if (LIEN_TAX_ASSURANCE_RE.test(normalized)) return false;
  if (includesAny(normalized, LIEN_TAX_PHRASES)) return true;
  // Bare "lien(s)" with no assurance frame is still a disclosure.
  return /\bliens?\b/.test(normalized);
}

function matchesBankruptcy(text = "") {
  const normalized = lower(text);
  if (/\b(?:not|no|never|wasn'?t|wasnt)\b[^.?!]{0,20}\bbankrupt/.test(normalized)) {
    return false;
  }
  return /\bbankruptc?y?\b|\bchapter\s*(?:7|11|13)\b|\bbancarrota\b|\bquiebra\b/.test(
    normalized
  );
}

// Trust OWNERSHIP (the property is held in a trust / speaker is trustee) —
// never the conversational sense ("trust me", "don't trust texts").
const TRUST_OWNERSHIP_PHRASES = [
  "in a trust",
  "in the trust",
  "held in trust",
  "held in a trust",
  "living trust",
  "revocable trust",
  "irrevocable trust",
  "family trust",
  "the trust owns",
  "trust owns",
  "i'm the trustee",
  "im the trustee",
  "i am the trustee",
  "trustee of",
  "as trustee",
  "en un fideicomiso",
  "fideicomiso",
];

function matchesTrustOwnership(text = "") {
  return includesAny(lower(text), TRUST_OWNERSHIP_PHRASES);
}

// Entity (LLC/corporation) ownership or signing authority. Word-boundary
// anchored so "corporate job" / "incredible" can never fire.
const ENTITY_OWNERSHIP_RE =
  /\b(?:an?|the|our|my)\s+(?:llc|corp\.?|corporation|inc\.?)\b|\b(?:llc|corporation|company|corp)\s+owns\b|\bowned\s+by\s+(?:an?\s+|the\s+)?(?:llc|corp\.?|corporation|company|inc\.?)\b|\bllc[- ]to[- ]llc\b|\bs[- ]corp\b|\bc[- ]corp\b|\bon\s+behalf\s+of\s+the\s+(?:company|llc|corporation)\b/i;

const AUTHORIZED_SIGNER_PHRASES = [
  "authorized signer",
  "authorized to sign",
  "signing authority",
  "signer on the account",
  "i can sign for",
  "autorizado para firmar",
  "autorizada para firmar",
];

function matchesEntityOwnership(text = "") {
  const normalized = lower(text);
  return (
    ENTITY_OWNERSHIP_RE.test(normalized) ||
    includesAny(normalized, AUTHORIZED_SIGNER_PHRASES)
  );
}

const VOICEMAIL_REQUEST_PHRASES = [
  "voicemail",
  "voice mail",
  "buzón de voz",
  "buzon de voz",
  "correo de voz",
];

function matchesVoicemailRequest(text = "") {
  const normalized = lower(text);
  // Contact-preference refusals are not requests. Three refusal shapes:
  //   * strong negator anywhere in the clause before "voicemail"
  //     ("don't want a voicemail", "do not ever leave voicemails");
  //   * adjacent "no voicemail(s)" / "no more voicemails" — bare "no" is only
  //     a refusal when directly bound, so "if no answer, leave a voicemail"
  //     still counts as a request;
  //   * the original leave/call form, kept for the generic "message" noun.
  if (
    /\b(?:don'?t|dont|do not|never|stop)\b[^.?!]{0,30}\b(?:voicemail|voice mail)\b/.test(normalized) ||
    /\bno\s+(?:more\s+)?voice\s?mails?\b/.test(normalized) ||
    /\b(?:don'?t|dont|do not|never|no)\s+(?:leave|call)\b[^.?!]{0,30}\b(?:voicemail|voice mail|message)\b/.test(normalized)
  ) {
    return false;
  }
  return includesAny(normalized, VOICEMAIL_REQUEST_PHRASES);
}

const EMAIL_REQUEST_REFUSAL_RE =
  /\b(?:don'?t|dont|do not|stop|never|no)\s+(?:email|e-?mail)/i;

function matchesEmailRequest(text = "") {
  const normalized = lower(text);
  if (EMAIL_REQUEST_REFUSAL_RE.test(normalized)) return false;
  return includesAny(normalized, [
    "email me",
    "e-mail me",
    "send me an email",
    "send an email",
    "send to my email",
    "send it to my email",
    "prefer email",
    "by email",
    "via email",
    "over email",
    "my email is",
    "here's my email",
    "heres my email",
    "mándame un correo",
    "mandame un correo",
    "envíame un email",
    "enviame un email",
    "prefiero correo",
    "por correo electrónico",
    "por correo electronico",
  ]);
}

// Explicit language-switch REQUEST (not merely writing in another language —
// language detection handles that; this label marks the ask itself).
const LANGUAGE_SWITCH_PHRASES = [
  "en español por favor",
  "en espanol por favor",
  "español por favor",
  "espanol por favor",
  "hablas español",
  "habla español",
  "hablas espanol",
  "no hablo inglés",
  "no hablo ingles",
  "no english",
  "spanish please",
  "in spanish please",
  "can you text in spanish",
  "do you speak spanish",
  "prefiero español",
  "prefiero espanol",
  "solo español",
  "solo espanol",
];

function matchesLanguageSwitchRequest(text = "") {
  return includesAny(lower(text), LANGUAGE_SWITCH_PHRASES);
}

// Spanish-target subset: every switch phrase that unambiguously requests
// Spanish ("no english" alone names no target language and is excluded).
const SPANISH_TARGET_SWITCH_PHRASES = LANGUAGE_SWITCH_PHRASES.filter(
  (phrase) => phrase !== "no english"
);

function matchesSpanishTargetSwitch(text = "") {
  return includesAny(lower(text), SPANISH_TARGET_SWITCH_PHRASES);
}

// PURPOSE / IDENTITY QUESTIONS (2026-09-30 autopilot audit).
//
// Replies to a first-touch ownership text that ask who we are or what we want
// fell through every list to unclear@0.60, and the classifier's own
// human_review_required verdict then (correctly) forbade even the safe
// clarifier -- so the seller got silence. Production, verbatim:
//   "What can I do for you?"            (+12143662400, 2026-09-30)
//   "Which company r u with"            (+16125886543, 2026-09-28)
//   "Alex from where"                   (+16124233864, 2026-09-28)
//   "You have been investing in what?"  (+16122756497, 2026-09-30)
//   "You have been doing what 3635 Emerson ave n?"
// Each is the same question as "who is this?", which already routes to the
// approved identity template.
//
// EVERY PATTERN IS ANCHORED TO THE WHOLE MESSAGE (only a greeting/"yes"/"ok"
// lead-in is tolerated). A question riding alongside anything else -- a
// decline, profanity, a price, an opt-out -- does not match, so this can never
// hide a second clause behind the identity route. "What do you want for it?"
// (an offer ask) and "What do you want from me generally" (a frozen
// calibration negative) are deliberately NOT matched. Classifying the
// question authorizes nothing by itself: the reply still has to clear the
// executor's mode/scope, suppression, duplicate, approved-template, property
// compatibility, V2 safety, runtime-brake and queue-time guards exactly like
// any other who_is_this turn.
const PURPOSE_OR_IDENTITY_QUESTION_PATTERNS = [
  // "What can I do for you?" / "How can I help you?" / "Yes, what can I help u with"
  /^(?:(?:hi|hello|hey|yes|yeah|yep|ok|okay|sure)\b[\s,.!]*)?(?:what|how)\s+(?:can|may|could)\s+i\s+(?:do\s+for|help)\s+(?:you|u|ya)(?:\s+with)?(?:\s+today)?[\s?.!]*$/,
  // "What do you want?" / "What do you want with me?" — the whole message only.
  /^(?:(?:ok|okay|yes|yeah|so)\b[\s,.!]*)?what\s+(?:do|did)\s+(?:you|u|ya)\s+want(?:\s+(?:with|from)\s+me)?[\s?.!]*$/,
  // "Which company are you with?" / "What company r u with" / "What company do you work for?"
  /^(?:(?:hi|hello|hey|yes|yeah|ok|okay|and|so)\b[\s,.!]*)?(?:which|what)\s+(?:company|business|firm|agency|group)\s+(?:are|r|do|is)?\s*(?:you|u|ya|y'?all|this)(?:\s+(?:with|from|work\s+for|working\s+for|representing|part\s+of))?[\s?.!]*$/,
  // "Alex from where" / "From where?"
  /^(?:[a-z]+\s+)?from\s+where[\s?.!]*$/,
  // "Where are you from?" / "Where r u located?" / "Where you at?"
  /^where\s+(?:are\s+|r\s+)?(?:you|u|ya)\s+(?:from|located|based|at)[\s?.!]*$/,
  // "You have been investing in what?" / "Investing in what?" /
  // "You have been doing what 3635 Emerson ave n?" (echoing our own intro).
  /^(?:(?:you|u)(?:\s+have|'ve)?\s+been\s+|(?:you|u)(?:\s+are|'re|\s+r)?\s+)?(?:investing\s+in|invest\s+in|doing)\s+what(?:\s+[^.!?]{1,60}\?)?[\s?.!]*$/,
  // "Regarding what?" / "About what?" / "In reference to what?"
  /^(?:regarding|about|re|in\s+reference\s+to|in\s+regards?\s+to)\s+what[\s?.!]*$/,
  // "What's it about?" / "What is it regarding?" / "What is this for?"
  /^what(?:'s|s|\s+is)\s+(?:it|this|that)\s+(?:about|regarding|in\s+reference\s+to|for)[\s?.!]*$/,
  // round 9: "Are you saying is this for rent" -- what is this about?
  /^(?:are\s+(?:you|u)\s+saying\s+|so\s+)?(?:is\s+(?:this|it|that)|are\s+(?:you|u))\s+(?:for\s+(?:a\s+)?rent(?:al)?|about\s+(?:a\s+)?rent(?:al|ing)?|looking\s+to\s+rent|wanting\s+to\s+rent)[\s?.!]*$/,
];

// An affirmative head with more after it (see 14b in resolveIntents).
const OWNERSHIP_YES_WITH_MORE_RE =
  /^(?:(?:lol|lmao|haha+|ha|well|um+|uh+|oh)[\s,.!]+)*(?:yes|yeah|yea|yep|yup|si|sim|correct|i\s+do|it\s+is|that'?s\s+(?:me|right|correct))\b(?=[\s,.!]*\S)/;

// round 9: "Joseph Casassa". Two or three Capitalized words and nothing else,
// none of them an ordinary word ("Of Course Not", "Move In Ready", "La Casa").
const BARE_NAME_STOPWORDS = new Set([
  "of", "course", "not", "no", "yes", "ok", "okay", "thank", "thanks", "you", "sure", "maybe",
  "never", "please", "stop", "sold", "the", "a", "an", "in", "is", "it", "my", "me", "ready",
  "move", "good", "great", "fine", "hello", "hi", "hey", "who", "what", "why", "wrong", "number",
  "house", "home", "call", "text", "later", "nope", "yeah", "yep", "absolutely", "definitely",
  "correct", "right", "sorry", "la", "el", "casa", "si", "sí", "gracias", "hola", "bueno", "and",
  "or", "for", "sale", "rent", "lol", "god", "bless", "have", "nice", "day", "deal", "done",
  "all", "set", "got", "it's", "this", "that", "there", "here", "dear", "mr", "mrs", "ms",
  "sir", "maam", "ma'am", "go", "away", "leave", "alone", "busy", "wait", "soon", "now",
]);
function matchesBareNameReply(raw = "") {
  const t = String(raw ?? "").trim().replace(/[.!]+$/, "");
  if (!/^[A-Z][a-z'’-]+(?:\s+[A-Z][a-z'’-]+){1,2}$/.test(t)) return false;
  return t.split(/\s+/).every((w) => w.length >= 2 && !BARE_NAME_STOPWORDS.has(w.toLowerCase()));
}

// round 10 (owner 2026-10-08, policy correction): a REPEATED demand to stop
// CONTACTING. NOT INTERESTED IS NOT AN OPT-OUT: a repeated no about selling
// ("I said no", "I told you I'm not selling", "Ya te dije que no", "how many
// times do I have to tell you no") keeps its ordinary meaning (nurture).
// A candidate needs CONTACT language with the repetition:
//  1. the complaint is the contact itself: "you always/keep text(ing) me",
//     "why do you keep texting me", "siguen escribiendo", "por qué me siguen
//     mandando mensajes";
//  2. a repeat marker ("I (already) told you", "how many times", "ya te
//     dije", "cuántas veces") together with a contact word (text / message /
//     call / contact / bother / escribir / molestar / llamar).
// Explicit revocations ("stop texting me", "leave me alone") never reach here
// (compliance ran first -> opt_out).
const REPEAT_CONTACT_STRONG_RES = [
  /\b(?:you|u|y'?all|you\s+guys|you\s+people|ya'?ll)\s+(?:always|keep|kept|constantly|still|continue\s+to|won'?t\s+stop|never\s+stop)\s+(?:on\s+)?(?:text|texting|txt|txting|messag(?:e|ing)|msg|call|calling|contact|contacting|hitting\s+me\s+up|hit\s+me\s+up|bother|bothering|sending|reaching\s+out)\b/i,
  /\bwhy\s+(?:do|are|does|would|is)\s+(?:you|u|y'?all|you\s+guys|you\s+people|this\s+number|someone)\s+(?:keep|kept|still|continue|continuing|always)\s+(?:to\s+)?(?:on\s+)?(?:text|texting|messag(?:e|ing)|call|calling|contact|contacting|sending|bothering|hitting\s+me\s+up)\b/i,
  /\b(?:siempre|todav[ií]a|siguen|sigues|sigue|otra\s+vez)\s+(?:me\s+)?(?:escribiendo|mandando|llamando|molestando|texteando|textiando|enviando)\b/i,
  /\bpor\s*qu[eé]\s+(?:me\s+)?(?:siguen|sigues|sigue)\s+(?:escribiendo|mandando|llamando|molestando|texteando|enviando)\b/i,
];
const REPEAT_MARKER_RE =
  /\bi\s+(?:already\s+|just\s+|have\s+|'?ve\s+)?(?:told|tld)\s+(?:you|u|y'?all|ya|you\s+guys|you\s+people|ur\s+company|your\s+company)\b|\bi\s+already\s+(?:said|answered|replied|responded)\b|\bhow\s+many\s+(?:more\s+)?times\b|\b(?:ya\s+)?te\s+(?:lo\s+)?dije\b|\bya\s+(?:le|les|se)\s+(?:lo\s+)?(?:dije|hab[ií]a\s+dicho)\b|\bc(?:u[aá])ntas\s+veces\b/i;
const REPEAT_CONTACT_WORD_RE =
  /\b(?:text\w*|txt\w*|messag\w*|msg\w*|call\w*|contact\w*|bother\w*|harass\w*|pester\w*|reach(?:ing)?\s+out|hit(?:ting)?\s+me\s+up|escrib\w*|mensaj\w*|molest\w*|llam\w*|textea\w*)\b/i;
export function matchesRepeatNoContactFrustration(raw = "") {
  const text = String(raw ?? "").replace(/[’‘`]/g, "'").trim();
  if (!text || text.length > 280) return false;
  if (REPEAT_CONTACT_STRONG_RES.some((re) => re.test(text))) return true;
  const marker = REPEAT_MARKER_RE.exec(text);
  if (!marker) return false;
  return REPEAT_CONTACT_WORD_RE.test(text.replace(marker[0], " "));
}

export function matchesPurposeOrIdentityQuestion(text = "") {
  const t = lower(text).replace(/[’‘`]/g, "'").trim();
  if (!t || wordCount(t) > 12) return false;
  return PURPOSE_OR_IDENTITY_QUESTION_PATTERNS.some((re) => re.test(t));
}

// Intent families for the compound_intent meta-marker: a message whose
// components span ≥2 of these families is a compound message whose full
// component set must be preserved (never flattened to the primary alone).
const COMPOUND_INTENT_FAMILIES = Object.freeze({
  compliance: ["opt_out", "wrong_number", "hostile_or_legal"],
  identity: ["who_is_this"],
  authority_legal: [
    "title_issue",
    "lien_tax_issue",
    "bankruptcy_disclosed",
    "trust_ownership",
    "llc_corporation",
  ],
  engagement: [
    "not_interested",
    "need_time",
    "seller_interested",
    "latent_interest",
    "ownership_confirmed",
  ],
  pricing: ["asking_price_provided", "asks_offer"],
  logistics: [
    "callback_requested",
    "voicemail_call_request",
    "requests_email",
    "language_switch",
  ],
  property_facts: [
    "tenant_occupied",
    "condition_disclosed",
    "property_correction",
    "sold_property",
  ],
});

function countCompoundFamilies(unique_intents = []) {
  let families = 0;
  for (const members of Object.values(COMPOUND_INTENT_FAMILIES)) {
    if (members.some((intent) => unique_intents.includes(intent))) families += 1;
  }
  return families;
}

function pickPrimaryIntent(unique_intents = []) {
  for (const intent of INTENT_PRIORITY) {
    if (unique_intents.includes(intent)) return intent;
  }
  return unique_intents[0] ?? "unclear";
}

function finalizeIntentResult({
  primary_intent,
  secondary_intent = null,
  secondary_intents = null,
  matched_intents = null,
  matched_rule_ids = [],
  suppressed_rule_ids = [],
  context_status = "unavailable",
  context_source_id = null,
  context_use_case = null,
  context_age_ms = null,
  calibrated_rule_family_id = null,
  evidence_spans = [],
  precedence_result = "intent_priority",
  ambiguity_flags = [],
  confidence_rationale = null,
  price_parse = null,
  contextual_override = null,
  contextual_confidence = null,
} = {}) {
  const matched = matched_intents || (primary_intent ? [primary_intent] : ["unclear"]);
  const secondaryList =
    secondary_intents ||
    (secondary_intent ? [secondary_intent] : matched.filter((i) => i !== primary_intent));
  return {
    primary_intent: primary_intent || "unclear",
    secondary_intent: secondary_intent ?? secondaryList[0] ?? null,
    secondary_intents: secondaryList,
    matched_intents: matched,
    matched_rule_ids,
    suppressed_rule_ids,
    precedence_result,
    evidence_spans,
    context_status,
    context_source_id,
    context_use_case,
    context_age_ms,
    ambiguity_flags,
    calibrated_rule_family_id,
    confidence_rationale,
    price_parse,
    contextual_override,
    contextual_confidence,
    classifier_version: CLASSIFY_VERSION,
  };
}

/**
 * resolveIntents(message, signals)
 *
 * Returns { primary_intent, secondary_intent }
 * Aggressively clusters previously "unclear" patterns into meaningful intents.
 */
const URL_RE = /(?:\bhttps?:\/\/|\bwww\.)\S+|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|io|app|ly|co|us|gov|edu|me|info|biz)(?:\/\S*)?/gi;

/** The message with every link removed (whitespace-collapsed). */
export function stripUrls(message) {
  return String(message ?? "").replace(URL_RE, " ").replace(/\s+/g, " ").trim();
}

// Whole-message polite closes (folded: lower case, accents stripped).
const THANKS_ONLY_RE =
  /^(?:ok(?:ay)?[\s,]+)?(?:thanks?|thank\s*you|thx|ty|tysm|thank\s*u|muchas\s+gracias|gracias|grasias|gracia|mil\s+gracias|obrigad[oa]|merci|cam\s+on)(?:[\s,]+(?:so\s+much|very\s+much|a\s+lot|you|u|sir|maam|senor|senora|amigo|bye|anyway|anyways|for\s+the\s+(?:update|info|information|message|text|heads\s+up)|for\s+reaching\s+out|for\s+letting\s+me\s+know|por\s+la\s+informacion|por\s+avisar))*[\s.!🙏👍😊]*$/u;

function resolveIntents(
  message,
  {
    compliance_flag = null,
    objection = null,
    positive_signals = [],
    conversation_context = null,
    // 7.2 layers, computed once in classifyHeuristic and passed in.
    emoji_interpretation = null,
    reply_signals = null,
    // CONTEXTUAL STOP: the original words stop something other than communication.
    stop_other_action = false,
    // true only for a reply to our ownership question (notRightNumberBindsToContext).
    not_right_number_allowed = false,
  } = {}
) {
  const text = lower(message);
  const rawMessage = cleanMessage(message);
  const normalized_objection = cleanMessage(objection);
  const matched_rule_ids = [];
  const suppressed_rule_ids = [];
  // Rule ids of the 7.2 reply-disposition detectors, kept apart so a message
  // the legacy rules already explained keeps its calibrated rule family.
  const reply_rule_ids = [];
  // Descriptive tags on legacy matches (which hostility lane). Never used as a
  // calibrated rule family.
  const rule_tags = [];
  let price_parse = null;
  let calibrated_rule_family_id = null;

  const intents = [];
  const ctxValidation = validateConversationContext(conversation_context);
  // ── LAYER 3 (7.2): emoji-only replies and platform reactions ─────────────
  // Read against the question they answer (validated context, or the
  // reaction's own quoted target). An emoji is never a fact: a likely yes/no
  // becomes ONE confirmation question, a hostile emoji the hostile lane, a
  // thumbs-up on "I'll follow up next month" an acknowledgement that leaves
  // nothing open. Compliance has already run -- classify() returns on a STOP
  // compliance flag before this -- and an emoji-only message has no words that
  // could opt out. This runs BEFORE short-reply binding so 👍 can never bind to
  // ownership_confirmed.
  if (
    !compliance_flag &&
    emoji_interpretation &&
    (emoji_interpretation.emoji_only || emoji_interpretation.reaction_type === "platform_reaction")
  ) {
    const signal = emoji_interpretation.semantic_signal;
    const emoji_primary =
      signal === "hostile"
        ? "hostile_or_troll" // owner 2026-10-06: an insult (incl. a hostile emoji) never suppresses
        : signal === "acknowledgement" && !emoji_interpretation.needs_review
          ? "acknowledgement"
          : "unclear";
    const emoji_label = signal && signal !== emoji_primary ? signal : null;
    return finalizeIntentResult({
      primary_intent: emoji_primary,
      secondary_intents: emoji_label ? [emoji_label] : [],
      matched_intents: [emoji_primary],
      matched_rule_ids: [emoji_interpretation.rule_id || "emoji_interpretation"],
      context_status: ctxValidation.context_status,
      evidence_spans: [rawMessage],
      precedence_result: "emoji_interpretation",
      ambiguity_flags: emoji_interpretation.requires_clarification
        ? ["needs_clarification"]
        : emoji_interpretation.needs_review
          ? ["needs_review"]
          : [],
      calibrated_rule_family_id: emoji_interpretation.rule_id || null,
      confidence_rationale: emoji_interpretation.rule_id || null,
      contextual_confidence: emoji_interpretation.confidence,
    });
  }

  // THANKS-ONLY (2026-10-05 reply-quality: "Gracias" after the seller had
  // already answered went to review). A polite close needs no reply and no
  // review -- unless OUR question is still open (validated, unanswered
  // context), in which case a person decides what the thanks means.
  // Owner rule 2026-10-06 (round 6): a thanks-only reply is a polite close
  // even right after our question ("OK, thank you very much for the update.").
  if (
    !compliance_flag &&
    THANKS_ONLY_RE.test(foldReplyLines(rawMessage).join(" ").trim())
  ) {
    return finalizeIntentResult({
      primary_intent: "acknowledgement",
      secondary_intents: [],
      matched_intents: ["acknowledgement"],
      matched_rule_ids: ["thanks_only_close"],
      context_status: ctxValidation.context_status,
      evidence_spans: [rawMessage],
      precedence_result: "thanks_only_close",
      ambiguity_flags: [],
      calibrated_rule_family_id: "thanks_only_close",
      confidence_rationale: "thanks_only_close",
      contextual_confidence: 0.9,
    });
  }

  // REPEATED DEMAND TO STOP CONTACTING (owner, round 10 2026-10-08): "You
  // always text me I told you…", "how many times do I have to tell you", "I
  // told you already", "Ya te dije que no". A repeat of a no-contact demand
  // with an explicit revocation phrase never reaches here (compliance ran
  // first -> opt_out). Without one it is a SUPPRESSION CANDIDATE: no outbound,
  // pending sends held, a person confirms -- never an apology / re-ask, never a
  // nurture, never quiet-archived as merely hostile.
  if (!compliance_flag && matchesRepeatNoContactFrustration(rawMessage)) {
    return finalizeIntentResult({
      primary_intent: "unclear",
      secondary_intents: ["suppression_candidate", "seller_frustration"],
      matched_intents: ["unclear"],
      matched_rule_ids: ["repeat_no_contact_frustration"],
      context_status: ctxValidation.context_status,
      evidence_spans: [rawMessage],
      precedence_result: "repeat_no_contact_frustration",
      ambiguity_flags: ["suppression_candidate"],
      calibrated_rule_family_id: "repeat_no_contact_frustration",
      confidence_rationale: "repeat_no_contact_frustration",
      contextual_confidence: 0.85,
    });
  }

  // FRUSTRATION AFTER A MISREAD (2026-10-06 round 7, +18137277602): "Did you
  // read my text?" after we asked an interest question the seller had already
  // declined. Never re-ask: ONE apology + nurture (sms_templates use_case
  // seller_frustration_apology) or review until that template is active.
  if (
    !compliance_flag &&
    /\b(?:did|do|can)\s+(?:you|u)\s+(?:even\s+)?read\s+(?:my|the)\s+(?:text|message|msg|reply|response)s?\b|\bread\s+my\s+(?:text|message|reply)\b|\bi\s+(?:already\s+)?(?:told|said\s+(?:to\s+)?)\s*(?:you|u)\b|\bi\s+(?:already\s+)?said\s+no\b|\bi\s+already\s+(?:said|answered|replied)\b|\bya\s+(?:te|le|les)\s+dije\b|\bya\s+(?:te|le)\s+(?:conteste|contesté|respondi|respondí)\b|\bno\s+(?:lee|leyó|leyo|leíste|leiste)\b/i.test(rawMessage)
  ) {
    return finalizeIntentResult({
      primary_intent: "unclear",
      secondary_intents: ["seller_frustration"],
      matched_intents: ["unclear"],
      matched_rule_ids: ["seller_frustration_after_misread"],
      context_status: ctxValidation.context_status,
      evidence_spans: [rawMessage],
      precedence_result: "seller_frustration_after_misread",
      ambiguity_flags: ["seller_frustration"],
      calibrated_rule_family_id: "seller_frustration_after_misread",
      confidence_rationale: "seller_frustration_after_misread",
      contextual_confidence: 0.8,
    });
  }

  // "Si.por que" / "Yes why?" (2026-10-06): the seller is asking who we are
  // and why we ask -- the who_is_this reply answers both. Bare "What" / "Huh?"
  // to our first touch is the same question.
  if (
    !compliance_flag &&
    (/^(?:yes|yeah|yep|si|sí|yea)[\s.,!¿?]*(?:why|por\s*qu[eé]|porque|pq)\s*[?!.]*$/i.test(rawMessage.trim()) ||
      /^¿?\s*(?:what|wut|wat|huh|que|qué|eh|como|cómo|y\s+tu|y\s+tú|y\s+usted)\s*[?!.]*$/i.test(rawMessage.trim()) ||
      /^[?¿]{1,6}$/.test(rawMessage.trim()) ||
      // round 8: "Why , are you a corporation?", "if your a wholesaler",
      // "Are you in a real state?", "This is Alex, right", "Do you have any
      // problem with the building?", "You just ask a random person ..."
      /\b(?:are|r)\s+(?:you|u)\s+(?:a|an|in\s+a)\s+(?:wholesaler|realtor|real\s*-?\s*(?:estate|state)|agent|broker|corporation|company|investor|bot|robot|scam(?:mer)?|business)\b|\bif\s+(?:you'?re|your|ur|you\s+are)\s+a\s+(?:wholesaler|realtor|agent|broker|investor)\b|\bwhat'?s\s+the\s+name\s+of\s+(?:the|your)\s+(?:company|real\s*-?\s*(?:estate|state)|business)\b|^this\s+is\s+\w+\s*,?\s+right\s*\??$|\bdo\s+you\s+have\s+(?:any\s+)?(?:a\s+)?problem\s+with\s+the\s+(?:building|house|property)\b|\b(?:just|randomly)\s+(?:ask|text|message)\s+a\s+random\s+person\b/i.test(rawMessage) ||
      // 2026-10-13: "Sorry I dont know who this is", "Que nesesitas", "Why do
      // you want it", "...cual es el nombre de tu compañia?" (seller-reply-families.js).
      matchIdentityQuestion(rawMessage))
  ) {
    return finalizeIntentResult({
      primary_intent: "who_is_this",
      secondary_intents: [],
      matched_intents: ["who_is_this"],
      matched_rule_ids: ["identity_purpose_short_question"],
      context_status: ctxValidation.context_status,
      evidence_spans: [rawMessage],
      precedence_result: "identity_purpose_short_question",
      ambiguity_flags: [],
      calibrated_rule_family_id: "identity_purpose_short_question",
      confidence_rationale: "identity_purpose_short_question",
      contextual_confidence: 0.85,
    });
  }

  const shortCtx = applyContextualShortReply(rawMessage, ctxValidation);
  if (shortCtx.applied) {
    matched_rule_ids.push(shortCtx.rule_id);
    calibrated_rule_family_id = shortCtx.rule_id;
    if (shortCtx.force_unclear) {
      return {
        primary_intent: "unclear",
        secondary_intent: null,
        secondary_intents: shortCtx.labels || [],
        matched_intents: ["unclear"],
        matched_rule_ids,
        suppressed_rule_ids: ["bare_yes_ownership_fallback"],
        precedence_result: "contextual_short_reply_override",
        evidence_spans: shortCtx.evidence_span ? [shortCtx.evidence_span] : [rawMessage],
        context_status: ctxValidation.context_status,
        context_source_id: shortCtx.context_message_id || null,
        context_use_case: shortCtx.context_use_case || null,
        context_age_ms: shortCtx.context_age_ms ?? null,
        ambiguity_flags: shortCtx.human_review ? ["needs_clarification"] : [],
        calibrated_rule_family_id,
        confidence_rationale: shortCtx.rationale,
        contextual_override: shortCtx,
        price_parse: null,
      };
    }
    // Map contextual primary to production intents
    const ctxPrimary =
      shortCtx.primary_intent === "ownership_confirmed"
        ? "ownership_confirmed"
        : shortCtx.primary_intent === "not_interested"
          ? "not_interested"
          : shortCtx.primary_intent === "interested"
            ? "seller_interested"
            : shortCtx.primary_intent;
    return {
      primary_intent: ctxPrimary,
      secondary_intent: null,
      secondary_intents: shortCtx.labels || [],
      matched_intents: [ctxPrimary],
      matched_rule_ids,
      suppressed_rule_ids: ["message_text_only_ownership"],
      precedence_result: "contextual_short_reply_override",
      evidence_spans: shortCtx.evidence_span ? [shortCtx.evidence_span] : [rawMessage],
      context_status: ctxValidation.context_status,
      context_source_id: shortCtx.context_message_id || null,
      context_use_case: shortCtx.context_use_case || null,
      context_age_ms: shortCtx.context_age_ms ?? null,
      ambiguity_flags: [],
      calibrated_rule_family_id,
      confidence_rationale: shortCtx.rationale,
      contextual_override: shortCtx,
      price_parse: null,
      contextual_confidence: shortCtx.confidence,
    };
  }

  // 1. OPT-OUT / COMPLIANCE (Highest Priority)
  // Prefer wrong_number when message is primarily a wrong-number disconnect
  // (e.g. "wrong number stop calling") over generic opt_out from "stop".
  const is_true_wrong = matchesTrueWrongNumber(text, { notRightNumber: not_right_number_allowed });
  const is_ownership_disconnect = matchesOwnershipDisconnect(text);
  // IDN-10: a voice-channel preference ("I don't text much, call me") is never an opt-out
  const is_opt_out = !matchesVoiceChannelPreference(text) && (
    compliance_flag === "stop_texting" ||
    (!stop_other_action && includesAny(String(text).replace(LANGUAGE_PREFERENCE_SPAN_RE, " "), [
      "unsubscribe",
      "opt out",
      "opt-out",
      "optout",
      "stop texting",
      "stop messaging",
      "don't text",
      "dont text",
      "don't contact",
      "dont contact",
      "remove me",
      "take me off",
      "get me off",
      "off your list",
      "off this list",
      "off that list",
      "stopall",
      "don't bother",
      "dont bother",
      "stop bothering",
      "buzz off",
      "get lost",
      "go away",
      "spam",
      "harassing",
      "harassment",
      // Spanish opt-out (avoid bare "para" which is common in other phrases); the bare stop WORDS
      // ("detente", "basta", "cancela", "alto") are read with their target below (rc-8.5.21 v4)
      "elimíname",
      "eliminame",
      "no me escribas",
      "no me contactes",
      "no más mensajes",
      "no mas mensajes",
      "dejen de enviarme",
      "no me escriba más",
      "no me escriba mas",
      "no me escribas más",
      "no me escribas mas",
      "no me escriba",
      "no me escribas",
      "deje de escribirme",
      "dejen de escribirme",
    ]) ||
    /^(stop|stop\.|quit|end|cancel|remove)[\s!.]*$/i.test(text.trim())) ||
    (!stop_other_action && ["detente", "basta", "cancela", "alto"].some((w) => includesAny(text, [w]) && stopWordTargetsUs(text, w))) ||
    (/\bstop\b/i.test(text) && !stopNotAddressedToUs(text) &&
      includesAny(text, ["text", "message", "messaging", "list", "contact", "call", "harass"]) &&
      // "Stop calling me, text me instead" is a channel preference, not an
      // opt-out (see matchesTextChannelPreference — text prohibitions never
      // pass the guard, so real opt-outs are unaffected).
      !matchesTextChannelPreference(text)));

  if (is_opt_out && !is_true_wrong && !is_ownership_disconnect) {
    matched_rule_ids.push("opt_out_terminal");
    return finalizeIntentResult({
      primary_intent: "opt_out",
      secondary_intent: null,
      matched_rule_ids,
      suppressed_rule_ids,
      context_status: ctxValidation.context_status,
      context_source_id: null,
      calibrated_rule_family_id: "opt_out_terminal",
      evidence_spans: [rawMessage],
      precedence_result: "terminal_opt_out",
    });
  }
  // Opt-out + ownership in same message: opt_out terminal wins
  if (is_opt_out && !is_true_wrong && includesAny(text, ["never contact", "stop harassing"])) {
    return finalizeIntentResult({
      primary_intent: "opt_out",
      matched_rule_ids: [...matched_rule_ids, "opt_out_terminal"],
      context_status: ctxValidation.context_status,
      calibrated_rule_family_id: "opt_out_terminal",
      evidence_spans: [rawMessage],
      precedence_result: "terminal_opt_out",
    });
  }
  if (is_opt_out && is_true_wrong) {
    // wrong number stop calling → wrong_number (recipient invalid)
    intents.push("wrong_number");
    matched_rule_ids.push("wrong_number_with_stop");
  } else if (is_opt_out) {
    return finalizeIntentResult({
      primary_intent: "opt_out",
      matched_rule_ids: [...matched_rule_ids, "opt_out_terminal"],
      context_status: ctxValidation.context_status,
      calibrated_rule_family_id: "opt_out_terminal",
      evidence_spans: [rawMessage],
      precedence_result: "terminal_opt_out",
    });
  }

  // 1b. LAYER 2 (7.2): provider / system auto-responses and stray noise.
  // "I'm Driving - Sent from My Car", vacation and business auto-replies,
  // carrier notices, a single stray letter. Not engagement: the event and this
  // classification are kept, no New Replies item is created.
  if (reply_signals?.non_engagement) {
    return finalizeIntentResult({
      primary_intent: "reaction_only",
      matched_rule_ids: [...matched_rule_ids, reply_signals.non_engagement_rule],
      context_status: ctxValidation.context_status,
      calibrated_rule_family_id: reply_signals.non_engagement_rule,
      evidence_spans: [rawMessage],
      precedence_result: "non_engagement_auto_response",
      contextual_confidence: 0.9,
    });
  }

  // 2. SOLD / TRANSFERRED — property-scoped disposition, checked BEFORE the
  // wrong-number fold so "already sold" can never become a contact-scope
  // suppression. A true wrong-person claim at this phone still outranks.
  //
  // 7.2: a bare "Sold" / "Vendida" / "Đã bán" and a named wrong person
  // ("Not James", "Sorry, this isn't Derik", "Disculpa no soy Dan",
  // "I am not on Vincent Ave") are explicit -- see reply-disposition-signals.js.
  const legacy_sold_transfer = matchesSoldTransfer(text);
  const is_sold_transfer = legacy_sold_transfer || reply_signals?.sold === true;
  if (!legacy_sold_transfer && reply_signals?.sold === true) reply_rule_ids.push("sold_short_multilingual");
  const is_wrong_person_claim = reply_signals?.wrong_person?.matched === true;
  // OWNER RULE 2026-10-17 (rc-8.5.21): a PROPERTY-specific ownership denial ("never owned it", "not
  // the owner", "I don't own that", "Never have" to our ownership question, "you're misinformed")
  // must NEVER become a phone-level wrong-number suppression (archive_wrong_number marks the phone
  // wrong for the owner's EVERY property). Only a PHONE-IDENTITY statement (wrong number, wrong
  // person / a named non-addressee, "no longer my number", "don't know this person") is a
  // contact-wide wrong_number; an ownership denial is the property-scoped property_specific_non_owner
  // lane (no phone suppression; the contact x property pair is recorded by contact resolution).
  const wrong_person_rule = is_wrong_person_claim ? reply_signals?.wrong_person?.rule_id || null : null;
  // "Never have" to our ownership question = never the owner (property-scoped). A denied PREMISE
  // ("you're misinformed") keeps its wrong_number + human-review route (no suppression is written).
  const wrong_person_is_ownership_denial = wrong_person_rule === "wrong_person_never_owned";
  // rc-8.5.21 v3 (owner rule 10-17, "a property denial is never global"): "Wrong person for <A>, I own
  // <B>" scopes the wrong-person statement to property A and claims ownership of another property: it
  // is a PROPERTY denial for A (B is confirmed by the clause-level reading), never a phone-identity
  // wrong number. Only when nothing ELSE in the message is a phone-identity statement.
  const property_scoped_wrong_person = (() => {
    const scopedToAProperty = WRONG_FOR_PROPERTY_SCOPED_RE.test(text);
    if (!scopedToAProperty && !(WRONG_FOR_PROPERTY_RE.test(text) && OWNS_ANOTHER_RE.test(text))) return false;
    const rest = lower(text).replace(new RegExp(WRONG_FOR_PROPERTY_SCOPED_RE.source, "gi"), " ").replace(new RegExp(WRONG_FOR_PROPERTY_RE.source, "gi"), " ")
      // "this is my number for the elm one" CLAIMS the phone for another property: never a phone-identity denial
      .replace(/\b(?:this|it)\s+is\s+(?:my|the\s+right)\s+number\s+for\b|\bthis'?s\s+my\s+number\s+for\b/gi, " ");
    // reconciliation: "not the right number" binds only where production's context rule allows it
    return !matchesTrueWrongNumber(rest, { notRightNumber: not_right_number_allowed }) && !PHONE_IDENTITY_PHRASES.some((p) => rest.includes(p));
  })();
  if (property_scoped_wrong_person) matched_rule_ids.push("wrong_person_scoped_to_property");
  const is_phone_identity_claim = !property_scoped_wrong_person && (
    is_true_wrong ||
    (is_wrong_person_claim && !wrong_person_is_ownership_denial) ||
    PHONE_IDENTITY_PHRASES.some((p) => text.includes(p)));
  const is_property_ownership_denial =
    !is_phone_identity_claim && (property_scoped_wrong_person || is_ownership_disconnect || wrong_person_is_ownership_denial || normalized_objection === "wrong_number");
  if (is_sold_transfer && !is_true_wrong && !is_wrong_person_claim) {
    intents.push("sold_property");
  } else if (is_property_ownership_denial) {
    // pushed as wrong_number so intent PRECEDENCE is unchanged (it outranks a bare "Nope" decline and a
    // trust frame); the marker makes rescopeWrittenOwnershipDenial re-scope the final result to the
    // property-scoped property_specific_non_owner lane — never archive_wrong_number
    intents.push("wrong_number");
    matched_rule_ids.push("ownership_denial_property_scoped");
    if (wrong_person_rule) reply_rule_ids.push(wrong_person_rule);
  } else if (normalized_objection === "wrong_number" || is_true_wrong || is_ownership_disconnect || is_wrong_person_claim) {
    // WRONG NUMBER / WRONG PERSON / DISCONNECTED CONTACT (phone identity: contact-wide).
    intents.push("wrong_number");
    if (is_wrong_person_claim && !(normalized_objection === "wrong_number" || is_true_wrong || is_ownership_disconnect)) {
      reply_rule_ids.push(reply_signals.wrong_person.rule_id);
    }
    // Named, so the relationship resolver binds the same phone-scoped wrong
    // number it binds for "wrong number" (resolve-inbound-relationship.js).
    if (not_right_number_allowed && matchesNotTheRightNumber(text) && !matchesTrueWrongNumber(text, { notRightNumber: false })) {
      matched_rule_ids.push(NOT_RIGHT_NUMBER_RULE_ID);
    }
  }

  // 2.4 UNDER CONTRACT / PENDING SALE (closure pass 2026-08-26): a
  // DECLARATIVE listing-status disclosure routes to the not_interested
  // nurture lane (ontology: under_contract → not_interested). Interrogative
  // process questions ("how long until we're under contract?") are excluded.
  if (
    /\b(under\s+contract|in\s+escrow|sale\s+pending|pending\s+sale|accepted\s+an?\s+offer|offer\s+accepted|bajo\s+contrato)\b/i.test(text) &&
    !/\b(how|when|what|until|before)\b[^.!?]{0,24}\b(under\s+contract|escrow|contract)\b/i.test(text) &&
    !intents.includes("wrong_number") &&
    !intents.includes("sold_property")
  ) {
    if (!intents.includes("not_interested")) intents.push("not_interested");
    matched_rule_ids.push("under_contract_disclosure");
  }

  // 2.5 PROPERTY CORRECTION (type/address only — not sold/disownership)
  if (
    normalized_objection === "property_correction" ||
    matchesPropertyTypeCorrection(text)
  ) {
    intents.push("property_correction");
  }

  // 2.6 AMBIGUOUS SHORT UTTERANCES — insufficient evidence for routing.
  // Bare hedges without sell/offer context must NOT become seller interest.
  if (/^(maybe|possibly|perhaps|huh|hmm|idk|dunno|eh)[\s?!.]*$/i.test(text.trim())) {
    return finalizeIntentResult({
      primary_intent: "unclear",
      matched_rule_ids: ["ambiguous_short"],
      context_status: ctxValidation.context_status,
      evidence_spans: [rawMessage],
      ambiguity_flags: ["short_ambiguous"],
      precedence_result: "ambiguous_short",
    });
  }

  // 3. HOSTILE OR LEGAL
  // The rule id records WHICH: a legal threat keeps the human lane; hostility
  // without opt-out language (7.2, owner decision) is archived/cooled with no
  // automatic nurture and no DNC. Opt-out language never reaches here.
  const hostile_legal_threat = includesAny(text, [
    "sue", "attorney", "lawyer", "legal", "court", "harassment", "fcc", "report",
    "lawsuit", "police", "sheriff",
    "stop harassing", "don't ever text", "dont ever text", "never contact",
  ]);
  const hostile_profanity = includesAny(text, [
    "fuck", "shit", "bitch", "asshole", "f***",
    "damn business", "drop dead", "vete a", "chingaos", "mames",
    // round 9 (2026-10-07: "Suck a dick", "FU!" sat as unclear in New Replies).
    "suck a dick", "suck my dick", "suck dick", "eat a dick", "eat shit",
    "screw you", "screw off", "go to hell", "piss off", "kiss my ass",
    "stfu", "gtfo", "eff you", "eff off",
    // Spanish profanity (2026-10-05: "Chinga tu madre" sat as unclear).
    "chinga tu madre", "chingas tu madre", "chinga a tu madre", "chingate", "chíngate",
    "tu puta madre", "hijo de puta", "hija de puta", "pendejo", "pendeja", "cabrón",
    "vete a la verga", "a la verga", "pinche",
  ]);
  // round 9: a whole-message "FU!" / "F you" / "F off".
  const hostile_bare_fu = /^[^\p{L}\p{N}]*(?:f+u+|f\s+u|f\s+you|f\s+off)[^\p{L}\p{N}]*$/iu.test(text);
  const hostile_insult = reply_signals?.hostile?.matched === true;
  const hostile_emoji = emoji_interpretation?.semantic_signal === "hostile";
  // TROLL (2026-10-06 round 7, +14692307043): "There are shitstains all over
  // the walls and dead rats scattered throughout the rooms" after "Yes. $5
  // million". Profanity inside a word ("shitstains") or gross / absurd
  // claims right after an implausible ask in the same cycle is trolling, not a
  // condition disclosure: review, never an auto-reply. Gross claims with no
  // profanity and no prior implausible ask stay a condition disclosure.
  const profanity_stem = /\b(?:shit\w*|\w*fuck\w*|bullshit|crap\w*|piss\w*|motherf\w*|asshole\w*|dumbass)\b/i.test(text);
  const gross_claim = /\b(?:dead\s+(?:rats?|bodies|body|animals?|mice|cats?|dogs?)|rats?|roach(?:es)?|cockroach(?:es)?|maggots?|feces|poop|vomit|corpses?|bodies\s+(?:in|buried)|haunted|ghosts?|meth\s+lab)\b/i.test(text);
  let prior_implausible_ask = false;
  if (gross_claim || profanity_stem) {
    const raw_context = conversation_context && typeof conversation_context === "object" ? conversation_context : null;
    const valuation = raw_context?.property_valuation || null;
    for (const body of Array.isArray(raw_context?.recent_seller_messages) ? raw_context.recent_seller_messages.slice(0, 5) : []) {
      const ask = resolveCanonicalAskingPrice(stripUrls(body), {})?.asking_price?.value ?? null;
      if (ask && assessAskingPricePlausibility({ amount: ask, valuation, message: body }).implausible) {
        prior_implausible_ask = true;
        break;
      }
    }
  }
  const troll = !hostile_legal_threat && (profanity_stem || (gross_claim && prior_implausible_ask));
  if (troll) {
    intents.push("hostile_or_troll");
    reply_rule_ids.push(prior_implausible_ask ? "troll_after_implausible_ask" : "profanity_in_reply");
  } else if (gross_claim && !intents.includes("condition_disclosed")) {
    intents.push("condition_disclosed");
    reply_rule_ids.push("condition_gross_disclosure");
  }
  // OWNER RULE (2026-10-06, locked): an insult NEVER suppresses — no reply plus a quiet archive,
  // nurture eligibility unchanged. Only a genuine legal threat or a stop-type demand ("stop
  // harassing me", "don't ever text me") is hostile_or_legal (suppression + review, as today); an
  // insult, profanity, a bare "FU" or a hostile emoji WITHOUT one is hostile_or_troll (blind-eval
  // REAL-117 / SCONV-27 / SYN-48: they were labelled hostile_or_legal and the phone suppressed).
  if (hostile_legal_threat) {
    intents.push("hostile_or_legal");
    rule_tags.push("hostile_legal_threat");
  } else if (hostile_profanity || hostile_bare_fu || hostile_insult || hostile_emoji) {
    if (!intents.includes("hostile_or_troll")) intents.push("hostile_or_troll");
    if (hostile_profanity || hostile_bare_fu) rule_tags.push("hostile_profanity");
    reply_rule_ids.push(hostile_insult ? reply_signals.hostile.rule_id : hostile_emoji && !(hostile_profanity || hostile_bare_fu) ? "emoji_hostile_with_text" : "insult_quiet_archive");
  }

  // 4. NOT INTERESTED / SOFT OBJECTIONS (Capture negations before positive keywords)
  // blind-eval v2 RUN-18: "My husband wants to keep it" is selling disinterest (the 30-day nurture);
  // WHO decides is never a pricing input (marital / family status is never priced)
  const keep_it_disinterest = /\b(?:my|our)\s+(?:husband|wife|spouse|partner|family|kids|children|son|daughter|mom|mother|dad|father|parents)\s+(?:wants?|would\s+(?:like|rather)|prefers?|decided|wishes)(?:\s+to)?\s+(?:keep|hold\s+on\s+to|hang\s+on\s+to)\s+(?:it|the\s+(?:house|home|property|place))\b|\b(?:we|i)(?:'?re|\s+are|\s+am|'?m)?\s+(?:going\s+to\s+|gonna\s+)?(?:want\s+to\s+)?keep(?:ing)?\s+(?:it|the\s+(?:house|home|property|place))\b/i.test(text);
  const legacy_not_interested_match =
    keep_it_disinterest ||
    normalized_objection === "not_interested" ||
    includesAny(text, [
      "not interested", "no interest", "no thanks", "no thank you",
      "not for sale", "not selling", "won't sell", "wont sell",
      "keeping it", "holding onto it", "answer is no", "real estate agent",
      "real estate broker", "realtor", "nfs", "is not on sale", "nopienso",
      "not looking to sell", "not considering selling",
      // Contraction forms. "We are not looking to sell" matched; "We aren't
      // looking to sell" did not, and fell through to seller_interested.
      "aren't looking to sell", "arent looking to sell",
      "isn't looking to sell", "isnt looking to sell",
      "ain't looking to sell", "aint looking to sell",
      "aren't interested in selling", "arent interested in selling",
      "ain't interested in selling", "aint interested in selling",
      "aren't selling", "arent selling", "isn't selling", "isnt selling",
      "not interested in selling", "dont want to sell", "don't want to sell",
      // round 9: "Yes, and I do not want to sell it" was ownership_confirmed.
      "do not want to sell", "dont wanna sell", "don't wanna sell", "do not wish to sell",
      "not for rent", "no esta d vents",
      // Spanish

      "no me interesa", "no quiero vender", "no está en venta", "no esta en venta",
      // 2026-10-06 round 7: "Yes, and nothing's for sale." got the interest probe.
      "nothing's for sale", "nothings for sale", "nothing is for sale", "nothing for sale",
      "nothing's for sell", "nothing is for sell", "not for sell",
      // 2026-10-06 round 6
      "i don't care", "i dont care", "i do not care", "not if it involves",
      // round 8
      "almost certainly no", "certainly not", "definitely not", "absolutely not", "no way", "no thank u",
      "no gracias", "no grasias", "not intrested", "not intersted", "not interseted", "no intereste",
      "para venderla no", "venderla no", "no para vender", "no para venderla",
      "no for now", "no por ahora", "por ahora no",
    ]) ||
    // Non-native English: "No i am not  sell the house of 3521 south adams st"
    // (2026-10-05, +18178417079) matched none of the fixed phrases and sat as
    // unclear. A negator directly before "sell" + an object is a decline;
    // price floors ("won't sell for less than 300k") are still decided by the
    // structured price parse below.
    /\b(?:not|never|won'?t|will\s+not|no\s+(?:voy|vamos)\s+a)\s+(?:going\s+to\s+|gonna\s+)?(?:sell(?:ing)?|vender(?:la|lo)?)\s+(?:the|my|this|that|it|our|la|el|mi|esta|esa)\b/i.test(text) ||
    // Spanish not-for-sale as typed (2026-10-05): "No esta en banta" (venta),
    // "Y wuien te dijo que esta en venta" ("who told you it's for sale").
    /\bno\s+(?:est[aá]|ta|esta)\s+(?:en|de)\s+[bv]+[ea]n?ta\b/i.test(text) ||
    /\b(?:qui[eé]n|wuien|kien|quien)\s+te\s+dijo\s+que\s+(?:(?:est[aá]|esta)\s+(?:en|de)\s+[bv]+[ea]n?ta|la\s+vendo|lo\s+vendo|vendo)\b/i.test(text);
  const not_for_sale_signal = !legacy_not_interested_match && reply_signals?.not_for_sale?.matched === true;
  if (not_for_sale_signal) reply_rule_ids.push(reply_signals.not_for_sale.rule_id);
  // "Tengo otra propiedad de venta": a DIFFERENT property is for sale. Never
  // an intent of its own (no new label); the rule id sends it to a person
  // (deriveAutomationDecision) whatever this property's answer was.
  if (reply_signals?.other_property?.matched === true) reply_rule_ids.push(reply_signals.other_property.rule_id);
  if (legacy_not_interested_match || not_for_sale_signal) {
    // Check for "unless" or "but" which might indicate price or latent interest.
    // The structured parse (not the raw pattern list) decides whether a number
    // is really a price, so "not for sale but I'm at 1503 Maple Drive" cannot
    // become an asking price.
    // A price FLOOR ("I won't sell for less than 300k", "no menos de 200 mil")
    // is a number, not a decline: the structured parse decides.
    if (includesAny(text, ["unless", "but", "except", "if you", "pero", "less than", "at least", "no less", "minimum", "below", "por menos de", "menos de", "no menos de"])) {
       if (reply_signals?.other_property?.matched === true) {
         // The number belongs to the OTHER property on offer, not this one.
         intents.push("not_interested");
       } else if (isCommittedAskingPrice(resolveCanonicalAskingPrice(text))) {
         intents.push("asking_price_provided");
       } else {
         intents.push("not_interested");
         intents.push("latent_interest");
       }
    } else {
       intents.push("not_interested");
    }
  }

  // 5. NEED TIME / MAYBE LATER (family-approval gates are a deferred decision,
  // not a decline — route them as need_time so the follow-up lane applies)
  if (
    normalized_objection === "need_time" ||
    normalized_objection === "need_family_ok" ||
    includesAny(text, [
      "maybe later",
      "sometime later",
      "check back",
      "next week",
      "next month",
      "next year",
      "in a few months",
      "not ready yet",
      "thinking about it",
      "still deciding",
      "not at this time",
      "maybe someday",
      "down the road",
      "no sell right now",
      // round 8
      "not now", "not at this point", "not yet", "not right now", "not at the moment",
      "trying to get a loan", "getting a loan", "refinancing", "ahorita no", "todavia no", "todavía no",
      "próximo mes",
      "proximo mes",
      "más adelante",
      "mas adelante",
      "tal vez más adelante",
      "llámenme el próximo",
      "llamenme el proximo",
    ])
  ) {
    intents.push("need_time");
  }

  // 5b. GOING TO MARKET (future listing). Placed AFTER need_time so it can
  // supersede it in the precedence list: "going on the market next month"
  // scored need_time before, which parked a decided seller in a wait lane
  // instead of pitching an off-market close.
  if (matchesGoingToMarket(text)) {
    intents.push("going_to_market");
    matched_rule_ids.push("going_to_market");
  }

  // 6. SELLER INTERESTED (Explicit)
  // Use regex to ensure "not" or "no" doesn't precede the interest phrase
  if (
    includesAny(text, [
      "what address",
      "which address",
      "what property",
      "which property",
      "property address",
      "address is this",
      "address are you",
      "where is the property",
      "where is this property",
      "what house",
      "which house",
    ])
  ) {
    intents.push("info_request");
  }

  // INBOUND LEAD PHRASINGS. "I want to sell my house" scored seller_interested
  // at 0.90 while "I have a house to sell" -- the same statement -- scored
  // unclear at 0.60 and got silence. Likewise "do you buy houses?", which is how
  // a seller who was referred to us opens the conversation. Both arrived on a
  // live Miami thread on 2026-09-10 (+13055376631) six minutes apart and both
  // were answered with nothing. These are POSSESSION + SALE INTENT and inbound
  // solicitation, the two most basic ways a motivated seller announces himself.
  // Negation-guarded: "I don't have a house to sell" must not match.
  const has_property_to_sell_regex =
    /\b(?<!don'?t\s)(?<!do not\s)(?<!never\s)(?:i\s+)?(?:have|got|own)\s+(?:a|an|another|two|three|\d+|some)?\s*(?:house|home|property|properties|houses|duplex|condo|land|lot)\b[^.!?]{0,40}\bto\s+sell\b/i;
  // "I have a house but not to sell" is a decline wearing the same words.
  const declines_to_sell_regex = /\bnot\s+(?:to\s+)?sell/i;
  // "do you buy" is only a lead when the object is a property or absent;
  // "do you buy stolen cars" is a troll, not a seller.
  const asks_if_we_buy_regex =
    /\b(?:do|does|are)\s+(?:you|u|yall|y'all|they)\s+(?:guys\s+)?(?:still\s+)?(?:buy|buying|purchase|purchasing)\b\s*([^.!?]*)/i;
  const PROPERTY_OBJECT_RE =
    /\b(?:house|home|propert|land|lot|duplex|triplex|fourplex|plex|condo|apartment|real\s+estate|place|building|rental)\w*|\b(?:mine|it|them|these|those|in|anything|any)\b/i;
  const buy_match = asks_if_we_buy_regex.exec(text);
  const asks_if_we_buy =
    Boolean(buy_match) &&
    (!String(buy_match[1] || "").trim() || PROPERTY_OBJECT_RE.test(buy_match[1]));
  const has_property_to_sell =
    has_property_to_sell_regex.test(text) && !declines_to_sell_regex.test(text);
  if (
    (has_property_to_sell || asks_if_we_buy) &&
    !intents.includes("not_interested") &&
    !intents.includes("need_time")
  ) {
    intents.push("seller_interested");
    matched_rule_ids.push(asks_if_we_buy ? "asks_if_we_buy" : "has_property_to_sell");
  }

  // A CONTRACTION IS STILL A NEGATION.
  //
  // The lookbehind covered only "not " and "no ", so "We aren't looking to
  // sell" matched `looking to sell` and classified as seller_interested - an
  // explicit refusal read as interest, which put the seller back in the active
  // outbound pool. Found in production: a real S1 candidate whose only reply
  // was "Yes we do, but It's not a duplex, and we aren't looking to sell".
  //
  // "We are not looking to sell" worked; "We aren't looking to sell" did not.
  // The apostrophe was the entire difference.
  const NEG_LOOKBEHIND =
    "(?<!not\\s+|no\\s+|never\\s+|aren'?t\\s+|isn'?t\\s+|ain'?t\\s+|wasn'?t\\s+|weren'?t\\s+|won'?t\\s+|wouldn'?t\\s+|don'?t\\s+|doesn'?t\\s+|didn'?t\\s+|can'?t\\s+|cannot\\s+|couldn'?t\\s+|shouldn'?t\\s+)";
  const positive_interest_regex = new RegExp(
    "\\b" + NEG_LOOKBEHIND +
      "(want to sell|interested in selling|looking to sell|ready to sell|let's talk|lets talk|i'm open|im open|i'm interested|im interested|interested in an offer|willing to sell|considering selling|would consider selling)\\b",
    "i"
  );
  if (positive_interest_regex.test(text)) {
    if (!intents.includes("not_interested") && !intents.includes("need_time")) {
      intents.push("seller_interested");
    }
  }
  // rc-8.5.21 v4: wanting OUT of the property is a reason to sell (interest), never a denial
  if (expressesDesireToDispose(text) && !intents.includes("not_interested") && !intents.includes("need_time") && !intents.includes("seller_interested")) {
    intents.push("seller_interested");
    matched_rule_ids.push("wants_out_of_property");
  }
  // 7.2: "It's for sale right now" is the seller announcing it is for sale.
  if (
    reply_signals?.engagement?.seller_interested &&
    !intents.includes("not_interested") &&
    !intents.includes("need_time") &&
    !intents.includes("seller_interested")
  ) {
    intents.push("seller_interested");
    reply_rule_ids.push("for_sale_now");
  }

  // 7. PRICE PROVIDED — the ONE money path decides (RC 7.2 B).
  // parseSellerAskingPrice still finds the mention and its semantic role
  // (evidence, address / rent / time guards for the audit trail), but it no
  // longer DECIDES: "65" was asking_price_provided @0.88 with auto-reply
  // allowed while the orchestrator's canonical parser called it ambiguous.
  // The canonical resolver (monetary understanding + factual commitment, with
  // the question we asked when the context is valid) is the only verdict.
  // A URL is never a price. 2026-10-05 (+18322033367) the seller pasted
  // "https://apps.apple.com/app/id336698281" and the app id became
  // asking_price_provided with an auto-reply allowed. Links are removed before
  // the money path reads the message; a bare link is left with no intent
  // (unclear -> review).
  const price_text = stripUrls(rawMessage);
  const canonical_price_signal = resolveCanonicalAskingPrice(price_text, {
    lastQuestion:
      ctxValidation.context_status === "valid"
        ? ctxValidation.context?.last_outbound_question || null
        : null,
  });
  price_parse = toCanonicalPriceParse(parseSellerAskingPrice(price_text), canonical_price_signal);
  // 2026-12-20 (Ronald): a bare amount answering OUR rent / income question
  // ("What does it bring in altogether each month?" -> "3700") is that monthly
  // rent: a property fact (the same class a stated rent such as "$4100.00 per
  // Month" already gets), never asking_price_provided.
  const rent_answer = canonical_price_signal?.rent_answer || null;
  if (rent_answer?.monthly_amount > 0) {
    price_parse = { ...price_parse, semantic_role: "rent", rent_answer, qualifies_as_seller_asking_price: false, scale_ambiguous_statement: false };
  }
  // 7.2 NON-LITERAL: laughter beside a number ("Sure, I'll take a million
  // dollars 😂", "lol 5 bucks") is ridicule or disbelief, never an asking
  // price. The parse is kept for audit, flagged non-literal, and does not
  // become an intent.
  const laughter_present = carriesLaughter(rawMessage);
  if (price_parse.non_literal || (price_parse.classifier_parse_qualified && laughter_present)) {
    price_parse = { ...price_parse, qualifies_as_seller_asking_price: false, non_literal: true };
    suppressed_rule_ids.push("price_non_literal_laughter");
    reply_rule_ids.push("non_literal_laughter");
  } else if (
    price_parse.qualifies_as_seller_asking_price &&
    !(reply_signals?.other_property?.matched === true && intents.includes("not_interested"))
  ) {
    intents.push("asking_price_provided");
    matched_rule_ids.push(price_parse.price_rule_id || "canonical_asking_price");
  } else if (price_parse.scale_ambiguous_statement) {
    intents.push("asking_price_provided");
    matched_rule_ids.push("asking_price_scale_ambiguous");
  } else if (rent_answer?.monthly_amount > 0) {
    if (!intents.includes("condition_disclosed")) intents.push("condition_disclosed");
    matched_rule_ids.push("ctx_bare_amount_answers_rent_question");
  } else if (price_parse.price_rule_id) {
    suppressed_rule_ids.push(price_parse.price_rule_id);
  }

  // 8. ASKS FOR OFFER / PROPOSAL REQUEST
  const agent_handles_proposal =
    includesAny(text, [
      "my agent handles",
      "agent handles proposals",
      "realtor handles",
      "talk to my agent",
      "contact my agent",
      "through my agent",
    ]);
  const proposal_rejected =
    includesAny(text, [
      "don't want a proposal",
      "dont want a proposal",
      "no proposal",
      "not interested in a proposal",
      "under contract",
      "already under contract",
    ]);
  // proposal_request recall: explicit offer/price/pay SOLICITATION phrasings the
  // enumerated list + verb-gated regex miss. Deliberately narrow — every branch
  // requires a second-person ask directed at us (superlative "best offer/price",
  // "can you offer", interrogative-quantity "what/how much/the most ... you ...
  // pay|offer|give", or "you willing to pay") — so statements ABOUT price/pay/
  // offer ("the price is too high", "I already paid", "your offer was too low",
  // "what price did it sell for", "will you pay for repairs") do NOT match.
  // TERSE OFFER REQUEST. A seller whose entire reply is "Offer" is asking for
  // one. The verb-gated regex below requires a verb ("send me an offer"), so a
  // one-word answer scored `unclear` at 0.6 and fell through to the coverage-net
  // clarifier -- which, before 2026-09-10, answered it with a break-up line about
  // an offer that had never been made. WHOLE-STRING match only, so statements
  // ABOUT an offer ("your offer was too low", "no offer", "I already have an
  // offer") cannot reach it.
  const terse_offer_request =
    /^(?:yes[\s,]+)?(?:ok(?:ay)?[\s,]+)?(?:please[\s,]+)?(?:just[\s,]+)?(?:(?:make|send|give|shoot)\s+(?:me\s+)?)?(?:an?\s+|the\s+|your\s+)?(?:cash\s+|best\s+|written\s+|firm\s+)?(?:offer|offers|proposal|oferta|ofertas)(?:\s+please)?[.!?\s]*$/i
      .test(String(text).trim());
  const offer_price_solicitation =
    /\b(your|the)\s+best\s+(cash\s+)?(offer|price)\b/i.test(text) ||
    /\b(can|could|will|would)\s+you\s+offer\b/i.test(text) ||
    /\b(how much|the most|what)\b[^.?!]{0,20}\byou\b[^.?!]{0,10}\b(pay|offer|give)\b/i.test(text) ||
    /\byou\b[^.?!]{0,4}willing\s+to\s+(pay|offer)\b/i.test(text) ||
    // 2026-10-05 reply-quality: "Send a bid", "What your price", "You like to
    // buy it", "Go ahead take look and offer me" all sat as unclear. Each is
    // the seller asking US for a number / whether we want to buy.
    /\bsend\s+(?:me\s+|us\s+)?(?:a\s+|an\s+|your\s+|the\s+)?(?:bid|offer|number|price)\b/i.test(text) ||
    /\bwhat(?:'?s|\s+is|\s+are)?\s+(?:your|ur|you)\s+(?:price|offer|bid|number)\b/i.test(text) ||
    /^(?:do\s+|would\s+|did\s+)?(?:you|u)\s+(?:like|want|wanna|wanting|looking)\s+(?:to\s+)?buy\b/i.test(String(text).trim()) ||
    /\b(?:take\s+(?:a\s+)?look|look\s+at\s+it)\b[^.?!]{0,30}\boffer\b/i.test(text) ||
    /(?:^|\b(?:and|then|just|please|pls|go\s+ahead)\s+)offer\s+me\b/i.test(String(text).trim()) ||
    /\bmake\s+(?:me\s+)?(?:a\s+|an\s+|your\s+)?(?:bid|offer)\b/i.test(text) ||
    // 2026-10-06 round 6: "What are u offering", "De cuanto estamos hablando $"
    /\bwhat\s+(?:are|r|would)\s+(?:you|u|ya)\s+(?:be\s+)?offer(?:ing)?\b/i.test(text) ||
    /\bde\s+cu[aá]nto\s+(?:estamos\s+hablando|hablamos|seria|sería)\b/i.test(text) ||
    /\bcu[aá]nto\s+(?:me\s+)?(?:ofrece|ofreces|ofrecen|darian|darían|pagarian|pagarían|me\s+das|me\s+da)\b/i.test(text);
  if (
    !agent_handles_proposal &&
    !proposal_rejected &&
    (normalized_objection === "send_offer_first" ||
    reply_signals?.engagement?.asks_offer === true ||
    includesAny(text, [
      "how much",
      "what are you offering",
      "what's your offer",
      "what is your offer",
      "what's the proposal",
      "what is the proposal",
      "what's your proposal",
      "what is your proposal",
      "what proposal can you",
      "what offer can you",
      "what would you propose",
      "what would you pay",
      "what you would pay",
      "what you have in mind",
      "what do you have in mind",
      "purchase terms",
      "what kind of terms",
      "written proposal",
      "written offer",
      "send me the numbers",
      "send the numbers",
      "send numbers",
      "send over an offer",
      "send over a proposal",
      "go ahead and send numbers",
      "sure go ahead and send",
      "i'll look at a proposal",
      "ill look at a proposal",
      "look at a proposal",
      "give me your best number",
      "your best number",
      "offer range",
      "price range",
      "ballpark",
      "would you pay",
      "what could you pay",
      "could you pay",
      "still on the table",
      "offer still stand",
      "offer still good",
      "is the offer still",
      "is that offer still",
      "send me a proposal",
      "send me the proposal",
      "send a proposal",
      "send me an offer",
      "send me offer",
      "make an offer",
      "give me an offer",
      "what's your number",
      "what is your number",
      "best offer take it",
      "accepting ofers",
      "want a proposal",
      "want an offer",
      "send the paperwork",
      "send paperwork",
      "send the contract",
      "email me the contract",
      "send offr",
      "send offer",
      "pls send offr",
      // Spanish proposal / offer
      "cuál es la propuesta",
      "cual es la propuesta",
      "que propuesta",
      "qué propuesta",
      "la propuesta",
      "propuesta tienen",
      "envíenme una oferta",
      "envienme una oferta",
      "mándeme una oferta",
      "mandeme una oferta",
      "envíe una oferta",
      "envie una oferta",
      "quiero oferta",
      "quiero una oferta",
      "cuánto ofrecen",
      "cuanto ofrecen",
      "cuánto me dan",
      "cuanto me dan",
      "cuánto me das",
      "cuanto me das",
      "cuánto pagan",
      "cuanto pagan",
      "mándeme los números",
      "mandeme los numeros",
      "envíen el contrato",
      "envien el contrato",
    ]) ||
      terse_offer_request ||
      offer_price_solicitation ||
      // round 9: "Do you have an offer? Do you know its just land, no house?"
      /\b(?:do|did|would|will)\s+(?:you|u|y'?all)\s+(?:have|got|make|give)\s+(?:me\s+)?(?:an?\s+)?(?:offer|number|price)\b|\bwhat(?:'s|\s+is)\s+(?:your|ur|the)\s+offer\b/i.test(text) ||
      /\b(proposal|offer|numbers|terms)\b/i.test(text) &&
        /\b(send|put together|look at|want|need|see|give|mánd|mand|envi)/i.test(text))
  ) {
    intents.push("asks_offer");
    matched_rule_ids.push("proposal_request");
  }
  if (agent_handles_proposal) {
    intents.push("not_interested");
    matched_rule_ids.push("agent_handles_proposal");
    suppressed_rule_ids.push("proposal_request");
  }

  // 9. CALLBACK / TEXT REQUESTS
  //
  // Two classes of trigger. The phrase list below is unconditional: each entry
  // is a request on its own terms. Two former entries were NOT — the bare
  // "have a call" and the bare "call at" both matched
  // "I have a call at 3pm today", which reports an existing appointment and
  // does not request contact. Both now require a request or
  // mutual-availability subject, so the noun phrase ("a call at 3") is
  // distinguished from the verb ("call at 3").
  //
  // Removing "have a call" alone was not sufficient: the same message still
  // matched "call at", so the false positive survived. Both had to be gated.
  //
  // "have a call" preceded by a request / mutual-availability subject:
  // "can we have a call", "could we have a short call", "lets have a call",
  // "we can have a call", "I would like to have a call". The bounded word gap
  // admits an adjective ("a quick call"), which plain substring matching could
  // not span — those forms previously fell through to `unclear`. Negation
  // words are excluded from the gap so "can not have a call" does not qualify.
  const have_a_call_request_re =
    /\b(?:can|could|should|shall|may|might|let'?s|lets|let\s+us|want(?:ed)?\s+to|wanna|would\s+like\s+to|like\s+to|love\s+to|happy\s+to|glad\s+to|willing\s+to|down\s+to|ready\s+to|able\s+to|need\s+to|we\s+(?:can|could|should)|i\s+(?:can|could|should))\s+(?:(?!not\b|never\b|don'?t\b|doesn'?t\b|won'?t\b|cannot\b)\w+\s+){0,3}?have\s+(?:a|an|another)\s+(?:\w+\s+){0,2}call\b/i;
  // "call at" as a VERB ("call at 5pm", "call at 2145551212"), never as the
  // object of a noun phrase ("a call at 3", "my call at 4") — that is the
  // seller describing an appointment they already have.
  //
  // This REQUIRES a positive subject rather than excluding determiners. The
  // earlier determiner lookbehind was defeated by any adjective sitting between
  // the determiner and the noun: in "I have a scheduled call at 3pm" the token
  // immediately before "call" is "scheduled", so the lookbehind did not apply
  // and an appointment report classified as a request for contact. Enumerating
  // the ways a noun phrase can be padded is open-ended; enumerating the ways a
  // request is introduced is not.
  const call_at_request_re = new RegExp(
    [
      // Imperative, at the start of the message or after a clause boundary:
      // "call at 2145551212", "Sure, call at 3", "I'm busy. Please call at 5".
      String.raw`(?:^|[.!?;,]\s*|\b(?:and|so|then|but|ok|okay|sure|yes|yeah|yep)\s*,?\s+)(?:please\s+|pls\s+|kindly\s+|just\s+)*call\s+at\b`,
      // Request: "can you call at 3", "could we call at 3".
      String.raw`\b(?:can|could|may|would|will|should|shall)\s+(?:you|we|u|i)\s+(?:please\s+|just\s+)*call\s+at\b`,
      // Permission / invitation: "you can call at 3", "we could call at 3".
      String.raw`\b(?:you|u|we)\s+(?:can|could|may|might|should)\s+(?:please\s+|just\s+)*call\s+at\b`,
      // Politeness-led imperative anywhere: "…, please call at 3".
      String.raw`\bplease\s+call\s+at\b`,
      // Availability / invitation frames: "feel free to call at", "best to call at 5".
      String.raw`\b(?:feel\s+free\s+to|free\s+to|ok(?:ay)?\s+to|fine\s+to|welcome\s+to|try\s+to|best\s+to|better\s+to|good\s+to|happy\s+to)\s+call\s+at\b`,
      String.raw`\b(?:best|good|great|fine)\s+time\s+to\s+call\s+at\b`,
    ].join("|"),
    "i"
  );

  // The seller reporting that THEY called US (2026-09-09). Every pattern above
  // models a request directed at us ("call me", "give me a call"); none matched
  // a seller saying they already tried. Live miss: "I call u but u not
  // answering di phone" classified unclear/0.60 and got silence from a real
  // owner who was actively dialling. These are the same conversational move --
  // the seller wants voice contact -- so they route to callback_requested and
  // get its text-first reply. Opt-out precedence is unaffected: "don't call me"
  // and "stop calling" terminate at the opt-out early return ~400 lines above,
  // long before this block is reachable.
  // Bounded gap so contractions and aspect markers ride along ("I'm trying to
  // call you", "I been trying to call u") without letting the subject drift to
  // a third party -- the object must still be US ("you"/"u"/"back"), so
  // "I called my agent about the roof" stays out. The gap forbids negation so
  // "I never called you" is not read as a call attempt.
  const called_us_report_re =
    /\b(?:i|we)\b(?:(?!\b(?:not|never|didn'?t|don'?t|won'?t|cannot|can'?t)\b)[\s\S]){0,24}?\b(?:call|called|calling|phoned|rang|ring)\b\s*(?:you|u|ya|yall|y'all|back|the\s+number)\b/i;
  const no_answer_complaint_re =
    /\b(?:no(?:body|\s+one)?\s+(?:answer|answered|answers|picked\s+up|picking\s+up)|(?:you|u|ya)\s+(?:never|not|don'?t|didn'?t|dont|didnt)\s+(?:answer|answered|answering|pick(?:ed|ing)?\s+up)|not\s+answering|never\s+answer(?:ed|ing)?|went\s+to\s+voicemail|straight\s+to\s+voicemail)\b/i;
  const pickup_imperative_re = /\b(?:pick\s+up\s+(?:the|your|ur)\s+phone|answer\s+(?:the|your|ur)\s+phone|answer\s+my\s+call)\b/i;
  const spanish_call_report_re =
    /\b(?:te\s+llam(?:e|é|amos)|le\s+llam(?:e|é)|te\s+he\s+llamado|no\s+contest(?:as|a|aste|an)|no\s+me\s+contest(?:as|a|aste)|llamame|llámame|llameme|llámeme)\b/i;

  if (
    called_us_report_re.test(text) ||
    no_answer_complaint_re.test(text) ||
    pickup_imperative_re.test(text) ||
    spanish_call_report_re.test(text) ||
    includesAny(text, [
      "call me", "phone me", "talk on phone", "give me a call",
      // Round 11 (owner P0 2026-10-09): "text me" / "send me a text" /
      // "message me" are a TEXT, never a phone-call request. "Yes, message me
      // if you are interested in rentals - I have off market units ..." was
      // callback_requested and got "Sorry I missed you, texting is the fastest
      // way to reach me" with no call ever placed.
      "whatsapp",
      "my number is", "reach me at",
      // Scheduling / mutual-availability forms. "We can schedule a call and talk"
      // classified as `unclear` (0.6) and went to review — an explicit
      // willingness to talk is call readiness, not ambiguity. Each form requires
      // an explicit call/scheduling token, so a bare "we can talk later" stays
      // out and keeps its own need_time meaning.
      "schedule a call", "schedule a time", "set up a call", "set up a time",
      "setup a call", "we can schedule", "lets schedule", "let's schedule",
      "hop on a call", "jump on a call", "get on a call",
      "call whenever", "call anytime", "call any time",
      "when can you call", "when can we talk", "good time to call",
      "programar una llamada", "agendar una llamada",
      // "¿En qué te puedo ayudar?" ("how can I help you?") is a purpose
      // question, not a call request: reply-disposition-signals.js
      // IDENTITY_QUESTION_PATTERNS (2026-10-01 active-deal review).
    ]) ||
    have_a_call_request_re.test(text) ||
    call_at_request_re.test(text) ||
    reply_signals?.call_request?.matched === true
  ) {
    intents.push("callback_requested");
  }

  // 10. LATENT INTEREST / VAGUE NEGOTIATION
  // Conditional-sale language requires a sell/offer/price frame so bare hedges
  // ("maybe", "possibly") stay unclear via the short-utterance guard above.
  const conditional_sale_interest_re =
    /\b(?:(?:i|we)\s+)?(?:might|may|could|mite)\s+(?:sell|be\s+interested)|(?:i'?d|i\s+would|we\s+would|i'?ll|i\s+will)\s+consider\s+(?:selling|it)|(?:maybe|possibly)\s+(?:i|we|i'?d)\s+(?:would\s+)?(?:sell|consider)|for\s+the\s+right\s+price|if\s+the\s+(?:price|offer)\s+is\s+right|depends\s+on\s+(?:the\s+)?(?:price|offer)|open\s+to\s+(?:selling|an\s+offer|offers)|could\s+be\s+interested\b/i;
  if (
    includesAny(text, [
      // Phrase-anchored conditional-sale interest only. Bare hedges ("maybe",
      // "possibly", "depends", "depending") are intentionally excluded so they
      // stay unclear -> clarifier rather than triggering an autonomous
      // ask-price. The regex catches phrase and slang forms ("might/mite sell",
      // "depends on the offer").
      "interested",
      "if the price is right", "enough money", "make it worth it",
      "me interesa", "si el precio", "if the price",
      "might sell", "mite sell", "may sell", "could sell", "consider selling",
      "let go of", "let it go", "willing to let go",
      // Re-engagement toward SELLING (sell-framed only): a warm reopen of the
      // seller's own interest. Buyer-directed meta-questions ("you still
      // buying?") are deliberately NOT here — they are a different intent and
      // must not inflate into seller latent_interest. Bare direction-less
      // "changed my mind" / "reconsidering" stay unclear -> clarifier (which
      // way did they change?).
      "reconsidering selling", "reconsider selling", "still open to selling",
      "changed my mind about selling", "thinking about selling now",
      "for the right price", "depends on the offer", "depends on price",
    ]) ||
    conditional_sale_interest_re.test(text) ||
    // 2026-10-13: "Only if it's market value", "if the money is right" -- a
    // condition on the number is an S2 yes (seller-reply-families.js).
    matchConditionalInterest(rawMessage)
  ) {
    if (!intents.includes("seller_interested") && !intents.includes("not_interested") && !intents.includes("need_time")) {
      intents.push("latent_interest");
    }
  }

  // 11. OWNERSHIP CONFIRMED (skip when seller is correcting property type/address
  // or when identity is family/agent/tenant — those are not verified sole owner)
  const is_property_correction = matchesPropertyTypeCorrection(text);
  const is_non_owner_role = includesAny(text, [
    "property manager",
    "listing agent",
    "real estate agent",
    "realtor",
    "i'm the agent",
    "im the agent",
    "i am the agent",
    "just a tenant",
    "i am a tenant",
    "i'm a tenant",
    "im a tenant",
    "my brother owns",
    "my sister owns",
    "my wife owns",
    "my husband owns",
    "my mother owns",
    "my mom owns",
    "my father owns",
    "my dad owns",
    "my son owns",
    "my daughter owns",
    "mother owns it",
    "mom owns it",
    "father owns it",
    "dad owns it",
    "brother owns it",
    "wife owns it",
    "es de mi hermano",
    "es de mi madre",
    "es de mi mamá",
    "es de mi mama",
    "es de mi papá",
    "es de mi papa",
    "mi esposa",
    "soy inquilino",
    "soy el administrador",
    "soy el agente",
    "soy la agente",
  ]);
  // Negation scope is evaluated BEFORE the positive ownership phrase list
  // below: a negated claim ("that's not my house") must never fall through to
  // a positive fragment match ("my house").
  const ownership_negated =
    matchesNegatedOwnership(text) ||
    includesAny(text, [
      "not selling",
      "don't own",
      "dont own",
      "do not want",
      "don't want",
      "dont want",
      "not mine",
      "never owned",
      "no i don't",
      "no i dont",
      "was mine",
    ]) ||
    // "years ago" negates ownership only when bound to a transfer verb —
    // "sold it years ago", "moved out years ago". A bare "years ago" also
    // appears in owner anecdotes ("we painted it three years ago") and was
    // falsely suppressing real owners (verified against the historical
    // corpus: an owner describing renovations replayed as wrong_number).
    OWNERSHIP_TRANSFER_YEARS_AGO_RE.test(text) ||
    /\bi do not\b/.test(text) ||
    /\bi don't\b/.test(text) ||
    /\bi dont\b/.test(text);

  // Former owner / "was mine years ago" → ownership disconnect. The
  // years-ago branch requires transfer context (sold/moved/left/lost/
  // used-to-own), never a bare time reference.
  if (
    (/\b(was\s+mine|used\s+to\s+own)\b/i.test(text) ||
      OWNERSHIP_TRANSFER_YEARS_AGO_RE.test(text)) &&
    !/\bstill\b/i.test(text)
  ) {
    // A SOLD transfer is the property-scoped sold_property lane. OWNER RULE 2026-10-17: the other
    // former-owner disconnects (moved out, lost it, was mine, used to own) are ALSO about THIS
    // property: property_specific_non_owner (property-scoped), never the phone-level wrong_number fold.
    const former_owner_intent = matchesSoldTransfer(text) ? "sold_property" : "property_specific_non_owner";
    if (!intents.includes(former_owner_intent)) intents.push(former_owner_intent);
    matched_rule_ids.push("former_owner_disconnect");
  }

  // Sarcastic transfer framing ("sure, I'll just GIVE you my house lol") is
  // not an ownership affirmation; without other signals it stays unclear.
  const ownership_sarcastic_transfer =
    /\bgiv(?:e|ing)\s+(?:you|u|ya)\s+(?:my|the)\s+/i.test(text);

  if (is_non_owner_role) {
    // Agent / manager / tenant / family — never ownership_confirmed
    suppressed_rule_ids.push("ownership_confirmed");
    matched_rule_ids.push("non_owner_role");
    if (
      includesAny(text, [
        "tenant",
        "inquilino",
        "property manager",
        "administrador",
        "i manage it",
        "i manage the",
      ])
    ) {
      if (!intents.includes("tenant_occupied")) intents.push("tenant_occupied");
    } else if (
      includesAny(text, [
        "i'm the agent",
        "im the agent",
        "i am the agent",
        "listing agent",
        "real estate agent",
        "realtor",
        "soy el agente",
        "soy la agente",
      ])
    ) {
      if (!intents.includes("not_interested")) intents.push("not_interested");
    }
    // Family / spouse-only language: leave unclear (do not false-owner, do not force not_interested)
  }

  if (
    !is_property_correction &&
    !is_non_owner_role &&
    !is_ownership_disconnect &&
    !ownership_negated &&
    !ownership_sarcastic_transfer &&
    !intents.includes("wrong_number") &&
    (includesAny(text, [
      "yes i own it",
      "yes i do",
      "i own it",
      "i am the owner",
      "i'm the owner",
      "im the owner",
      "yes this is the owner",
      "i am the homeowner",
      "i'm the homeowner",
      "im the homeowner",
      "still own it",
      "still own the place",
      "still own the",
      "still the owner",
      "still hold title",
      "hold title",
      "owner of record",
      "that's me",
      "thats me",
      "that's mine",
      "thats mine",
      "it's mine",
      "its mine",
      "it is mine",
      "yep mine",
      "yeah mine",
      "mine lol",
      "my house",
      "my property",
      "i own tht",
      "i own that",
      "yess i own",
      "yes i own",
      "right owner",
      "correct owner",
      "the right owner",
      "i own this",
      "we own it",
      "we own this",
      "we own that",
      "owned this house",
      "have owned",
      "yes still own",
      "yeah that'?s my house",
      "soy el dueño",
      "soy el dueno",
      "sí, soy el dueño",
      "si soy el dueno",
      "si, soy el dueño",
      "sí soy el propietario",
      "si soy el propietario",
      "soy el propietario",
      "es mía",
      "es mia",
      "es mi casa",
      "todavía soy el dueño",
      "todavia soy el dueno",
      "todavía la tengo",
      "todavia la tengo",
      "a mi nombre",
      "está a mi nombre",
      "esta a mi nombre",
      "sii soy el dueno",
      "sip mía",
      "sip mia",
      "so y siempre lo seré",
      "a si es",
      "si cual",
      "soy el owner",
      "yes soy el owner",
    ]) ||
      // Bare ownership affirmatives (context may refine separately)
      /^(yes|si|sí|yea|yeah|yep|yup|i do|it is|we do|correct|affirmative|that's me|thats me)[\s?!.]*$/i.test(
        text.trim()
      ) ||
      // Spanish short "si ..." affirmatives (not "si no" negation / opt-out)
      (/^\s*s[ií]\b/i.test(text.trim()) &&
        !/\bs[ií]\s+no\b/i.test(text) &&
        !includesAny(text, ["no me interesa", "no quiero", "no me escriba", "no me escribas"])))
  ) {
    intents.push("ownership_confirmed");
    matched_rule_ids.push("ownership_affirmation");
  }

  // "No I don't" short denial without relation evidence → not_interested (safe)
  if (
    /^(no\s+i\s+don'?t|no\s+i\s+do\s+not)[\s!.]*$/i.test(text.trim()) ||
    /^no\s+i\s+don'?t\b/i.test(text.trim())
  ) {
    if (!intents.includes("ownership_confirmed")) {
      intents.push("not_interested");
      matched_rule_ids.push("short_ownership_denial");
    }
  }

  // LLC / entity ownership claim still ownership-related
  if (
    !is_ownership_disconnect &&
    includesAny(text, ["llc owns", "the llc owns", "trust owns", "company owns"])
  ) {
    intents.push("ownership_confirmed");
  }

  // Probate / estate language — identity complexity; keep as ownership_confirmed
  // only when speaker affirms connection without denying ownership outright
  if (
    !is_ownership_disconnect &&
    includesAny(text, ["probate", "he passed away", "she passed away", "passed away", "estate"])
  ) {
    if (!intents.includes("ownership_confirmed") && !intents.includes("wrong_number")) {
      intents.push("ownership_confirmed");
    }
  }

  // 12. MISC SIGNAL DRIVEN
  if (
    normalized_objection === "tenant_issue" ||
    includesAny(text, [
      "tenant",
      "tenants",
      "rented",
      "occupied",
      "renting",
      "lease",
      "inquilino",
      "property manager",
      "i manage it",
      "i manage the",
      "administrador",
      // round 9: "La casa esta ocupada ahora mismo".
      "inquilinos", "hay inquilinos", "tiene inquilinos", "está rentada", "esta rentada",
      "está alquilada", "esta alquilada",
    ]) ||
    /\b(?:la\s+)?(?:casa|propiedad|vivienda)\s+(?:est[aá]|sigue)\s+(?:ocupada|habitada|rentada|alquilada)\b/i.test(text)
  ) {
    intents.push("tenant_occupied");
  }

  if (
    includesAny(text, [
      "listing agent",
      "i am the agent",
      "i'm the listing",
      "im the listing",
      "soy el agente",
    ])
  ) {
    // Listing agent is not an owner; route as not interested in selling as owner
    if (!intents.includes("not_interested")) intents.push("not_interested");
  }

  if (
    normalized_objection === "condition_bad" ||
    includesAny(text, [
      "needs work",
      "bad condition",
      "bad shape",
      "rough shape",
      "as is",
      "as-is",
      "needs everything",
      "needs a new roof",
      "needs a roof",
      "new roof",
      "roof is",
      "roof costs",
      "roof cost",
      "hvac",
      "foundation",
      "plumbing",
      "electrical",
      "needs replacement",
      "need work",
      "renovated",
      // Financial/legal distress disclosures (liens, foreclosure clock) feed
      // underwriting the same way physical-condition facts do.
      "tax lien",
      "lien on it",
      "lien on the",
      "back taxes",
      "foreclosure",
      "foreclose",
      "bank is about to take",
      "bank is taking",
      "techo",
      "aire acondicionado",
      "techo malo",
      "techo nuevo",
    ]) ||
    (/\broof\b/i.test(text) && /\b(cost|costs|quote|estimate)\b/i.test(text)) ||
    // round 8: condition answers that matched nothing ("move in ready", "Good..it
    // does not need any repair.", "Central air and heat", "4 car garage and lot",
    // "up to date with LA county and section8 code", "It's ready to move")
    // round 9: "Bigger repairs as the home was impacted by tornado last May",
    // "It's going to be need roof soon".
    /\b(?:tornado|hurricane|hail\s+damage|storm\s+damage|flood(?:ed|ing|\s+damage)|fire\s+damage|water\s+damage|smoke\s+damage|termites?|mold|mildew)\b|\b(?:big(?:ger)?|major|minor|some|lots?\s+of|a\s+lot\s+of|many|serious|costly|expensive)\s+repairs?\b|\bneed(?:s|ing)?\s+(?:a\s+)?(?:new\s+)?roof\b|\broof\s+(?:soon|leaks?|leaking|is\s+old|is\s+bad)\b/i.test(text) ||
    /\bmove\s*-?\s*in\s+ready\b|\bready\s+to\s+move\b|\b(?:does\s*n[o']?t|doesn'?t|dont|don'?t|no)\s+need\s+(?:any\s+)?(?:repairs?|work|fixing)\b|\bno\s+repairs?\b|\bcentral\s+(?:air|heat|a\s*\/?\s*c)\b|\b\d+\s*(?:car\s+)?garage\b|\bup\s+to\s+(?:date|code)\b|\bsection\s*8\b|\b(?:fully\s+)?(?:remodel(?:l)?ed|renovated|updated|upgraded)\b|\bnew\s+(?:roof|hvac|ac|a\/c|water\s+heater|floors?|kitchen|windows)\b|\b(?:good|great|excellent|fair|decent|rough|bad|poor)\s+(?:condition|shape)\b|\bneeds?\s+(?:some\s+|a\s+lot\s+of\s+)?(?:work|repairs?|updating|tlc)\b|\bbuen(?:as)?\s+condici[oó]n(?:es)?\b|\bnecesita\s+(?:reparaciones|arreglos|trabajo)\b/i.test(text)
  ) {
    intents.push("condition_disclosed");
  }

  // 12.4b OCCUPANCY: VACANT / ABSENTEE disclosure. A disclosed vacancy is a
  // property fact that advances underwriting the same way tenancy and condition
  // do (tenant_occupied already covers the OCCUPIED case). It is a strong buy
  // signal, so route it to the autonomous condition/next-fact path instead of
  // letting it fall to unclear -> review. Signal-anchored (vacant/empty/abandoned
  // /absentee), and only wins as primary when no stronger intent is present.
  if (
    positive_signals.includes("vacant_property") ||
    positive_signals.includes("absentee_owner")
  ) {
    intents.push("condition_disclosed");
  }

  // 12.5 LEGAL / AUTHORITY DISCLOSURES (launch-critical ontology coverage).
  // These are negation-guarded (see the matchers) and sit in the legal tier
  // of INTENT_PRIORITY: above engagement/pricing, below compliance and
  // explicit declines. Components are preserved — a lien disclosed alongside
  // interest keeps the interest as a secondary intent.
  if (matchesTitleIssue(text)) {
    intents.push("title_issue");
    matched_rule_ids.push("title_issue_disclosure");
  }
  if (matchesLienTaxIssue(text)) {
    intents.push("lien_tax_issue");
    matched_rule_ids.push("lien_tax_disclosure");
  }
  if (matchesBankruptcy(text)) {
    intents.push("bankruptcy_disclosed");
    matched_rule_ids.push("bankruptcy_disclosure");
  }
  if (matchesTrustOwnership(text)) {
    intents.push("trust_ownership");
    matched_rule_ids.push("trust_ownership_disclosure");
  }
  if (matchesEntityOwnership(text)) {
    intents.push("llc_corporation");
    matched_rule_ids.push("entity_ownership_disclosure");
  }

  // 12.6 CONTACT-MODALITY / LANGUAGE LOGISTICS
  if (matchesVoicemailRequest(text)) {
    intents.push("voicemail_call_request");
    matched_rule_ids.push("voicemail_call_request");
  }
  if (
    (normalized_objection === "needs_email" && !EMAIL_REQUEST_REFUSAL_RE.test(text)) ||
    matchesEmailRequest(text)
  ) {
    // The needs_email OBJECTION matcher has no refusal guard ("do not email
    // me" contains "email me"), so the refusal regex gates both paths here.
    intents.push("requests_email");
    matched_rule_ids.push("requests_email");
  }
  if (matchesLanguageSwitchRequest(text) || reply_signals?.language?.matched === true) {
    intents.push("language_switch");
    if (matchesLanguageSwitchRequest(text)) matched_rule_ids.push("language_switch_request");
    else reply_rule_ids.push(reply_signals.language.rule_id);
  }

  // 12.7 "IS THE BUYER STILL INTERESTED" — the ask_offer detector already
  // routes these; the finer ontology label rides along as a component so the
  // re-engagement layer and audit can see the exact ask.
  if (
    intents.includes("asks_offer") &&
    includesAny(text, [
      "still interested in buying",
      "still want to buy",
      "still buying",
      "offer still stand",
      "still on the table",
      "is the offer still",
      "sigues interesado",
      "siguen interesados",
      "todavía les interesa",
      "todavia les interesa",
    ])
  ) {
    intents.push("asks_buyer_still_interested");
    matched_rule_ids.push("asks_buyer_still_interested");
  }

  // 13. REACTION / EMOJI ONLY / SYSTEM REACTION
  // Pure digit tokens (ZIP/year/phone) are NOT reactions — Unicode digit emoji props can false-match.
  const is_pure_digit_token = /^\s*[\d\s\-()]+\s*$/.test(text);
  const is_emoji_only =
    !is_pure_digit_token &&
    /^[\p{Emoji}\p{Emoji_Modifier}\p{Emoji_Component}\p{Emoji_Presentation}\p{Extended_Pictographic}\s?]+$/u.test(
      text
    );
  const is_system_reaction = text.includes("to \u201c");
  if (is_emoji_only || is_system_reaction) {
     intents.push("reaction_only");
  }

  // 13b. CONTRACT REQUESTED — the seller is asking to paper the deal.
  //
  // Deliberately phrase-level, not word-level: "contract" alone appears in
  // "under contract with another buyer" and "my contract with the realtor",
  // neither of which is a request. The verb matters.
  if (
    /\b(?:send|shoot|email|text|get|bring|forward|draw\s*up|draft|prepare)\s+(?:me\s+|us\s+|it\s+|over\s+|through\s+)*(?:the\s+|a\s+|your\s+)?(?:contract|agreement|paperwork|papers|docs?|documents?|purchase\s+agreement|psa)\b/i.test(text) ||
    /\b(?:contract|agreement|paperwork|papers)\b[^.?!]{0,40}\b(?:send|over)\b/i.test(text) ||
    /\bwhere\s+(?:do|can)\s+i\s+sign\b/i.test(text) ||
    /\b(?:ready|happy|willing)\s+to\s+sign\b/i.test(text) ||
    /\blet'?s\s+(?:get\s+)?(?:the\s+)?(?:contract|paperwork|agreement|deal)\s+(?:done|going|started|moving)\b/i.test(text) ||
    /\b(?:manda|env[ií]a|mandame|env[ií]ame)\s+(?:el\s+)?(?:contrato|papeleo|acuerdo)\b/i.test(text) ||
    // round 9 (2026-10-07: "what's up with the contract?" sat as unclear):
    // a seller chasing OUR paperwork.
    /\b(?:what'?s\s+(?:up|going\s+on|happening)\s+with|where'?s|where\s+is|any\s+(?:update|news)\s+on|status\s+(?:of|on)|did\s+(?:you|u)\s+send)\s+(?:the|my|our|that|your)\s+(?:contract|agreement|paperwork|papers)\b/i.test(text)
  ) {
    intents.push("contract_requested");
  }

  // 14. ACKNOWLEDGEMENT (avoid "bien"/"bueno" substring traps inside longer Spanish interest)
  if (
    /^(ok|okay|understood|got it|gotcha|cool|fine|bueno|bien|vale|good)[\s!.]*$/i.test(text.trim()) ||
    includesAny(text, ["ok", "okay", "understood", "got it", "gotcha"])
  ) {
     intents.push("acknowledgement");
  }

  // 14b. OWNERSHIP ANSWERED, MORE TO SAY (7.2, 2026-10-01 active-deal review).
  // Under an OWNERSHIP question an affirmative head answers it even when more
  // follows: "Lol yes, why?", "Yes but I've owned it 20 years and am a
  // lifer!!". The rest of the message still decides the primary intent (a
  // decline, an explicit who-is-this); a bare "yes" is the contextual
  // short-reply rule's job. "ya" is left out on purpose ("ya la vendí").
  if (
    reply_signals?.ownership_question === true &&
    !intents.some((i) => ["opt_out", "wrong_number", "sold_property", "ownership_confirmed"].includes(i)) &&
    OWNERSHIP_YES_WITH_MORE_RE.test(foldReplyLines(rawMessage)[0] || "")
  ) {
    intents.push("ownership_confirmed");
    reply_rule_ids.push("ownership_yes_with_more");
  }

  // 15. WHO IS THIS
  if (normalized_objection === "who_is_this" || includesAny(text, [
    "who is this", "who's this", "whos this", "who be this", "how do you know my name",
    "who are you", "do i know you", "conozco", "quien es", "quien habla",
    "how did you get my number", "where did you get my number",
    "identification", "identify",
    // "Why are you asking?" (2026-10-05, +12148080732, right after "Yes, I do")
    // is the same purpose / identity challenge and sat as unclear.
    "why are you asking", "why are you asking me", "why do you ask", "why you asking",
    "why u asking", "why do you want to know", "why you want to know",
    "por que pregunta", "por qué pregunta", "porque pregunta",
    "por que preguntas", "por qué preguntas", "porque preguntas",
    "howd you get my number", "how'd you get my number", "how d you get my number",
    // 2026-10-06 round 6
    "how did you get my nbr", "how'd you get my nbr", "howd you get my nbr", "how you get my nbr",
    "how did you get this number", "where did you get this number",
    "are you from", "are you local", "where are you from", "where are you located", "where are you based",
    "changed your number", "you changed your number", "new number?",
    "may i ask why", "can i ask why", "mind if i ask why",
    "do you know the property", "just looking for buys", "just looking for buyers", "are you just looking",
    "queen es", "qien es", "qien eres", "quien eres", "quién eres", "quien es usted", "quién es usted",
    "how you get my number", "how u get my number", "how did u get my number",
    "howd u get my number", "how'd u get my number",
  ]) ||
    // "En qué te puedo ayudar" ("what can I do for you?"), typed "alludes" /
    // "alludar"; a lone "Ayudar?" in the same thread is the same question.
    /\ben\s+qu[eé]\s+(?:te|le|les)\s+(?:puedo|podemos)\s+a[yl]{1,2}u?d(?:ar|o|es|e)?\b/i.test(text) ||
    /^\s*¿?\s*a[yl]{1,2}u?dar\s*[?.!]*\s*$/i.test(text) || matchesPurposeOrIdentityQuestion(rawMessage) || reply_signals?.engagement?.identity_question === true) {
    // matchesPurposeOrIdentityQuestion: whole-message purpose questions
    // ("What can I do for you?", "Which company r u with") -- see its
    // definition for the 2026-09-30 production cases.
    intents.push("who_is_this");
  } else if (
    // Bare interrogative ("Why?" / "Porque?") is an identity challenge — but a
    // longer why-question riding alongside a stronger business intent
    // ("Why do you want to buy it? Yes it's mine") is not: who_is_this sits at
    // priority #3 and would hijack the ownership confirmation (audit
    // misroute #7). Only infer identity-challenge from "why" when the message
    // is short and no other intent matched.
    includesAny(text, ["why", "porque", "por que"]) &&
    wordCount(text) <= 3 &&
    intents.length === 0
  ) {
    intents.push("who_is_this");
  }

  // round 9 (2026-10-07: "Joseph Casassa" to "Are you still the owner of
  // ...?"): a bare personal name, nothing else, is an identity exchange --
  // the who-is-this answer, never an ownership confirmation or a review item.
  if (intents.length === 0 && matchesBareNameReply(rawMessage)) {
    intents.push("who_is_this");
    matched_rule_ids.push("bare_name_reply");
  }

  // 14. SHORT NEGATIVE FALLBACK
  if (includesAny(text, ["no", "nope", "nah", "naw", "negative"]) && wordCount(text) <= 2) {
    if (intents.length === 0) intents.push("not_interested");
  }

  // 15. SHORT AFFIRMATIVE FALLBACK
  if (includesAny(text, ["yes", "si", "sí", "yeah", "yep", "yup"]) && wordCount(text) <= 2) {
    if (intents.length === 0) intents.push("ownership_confirmed");
  }

  // 16. INFO / COMPANY / TIMELINE / PRICE REFUSAL
  if (
    includesAny(text, [
      "company name",
      "what company",
      "seller finance",
      "owner finance",
      "close in 30",
      "close in 60",
      "how does this work",
      "how does this actually work",
      "how does it work",
      "how do you work",
      "do you charge",
      "any fees",
      "fees or commissions",
      "how fast can you close",
      "how fast could you close",
      "how quickly can you close",
      // "under contract"/"bajo contrato" removed (closure pass 2026-08-26):
      // a declarative "it's under contract already" is a listing-status
      // disclosure (not_interested nurture lane), not a process question.
      "say a price",
      "giving a price",
      "not giving a price",
      "don't have a number",
      "dont have a number",
      "no tengo precio",
      "no voy a dar precio",
      "not giving a price",
      "won't give a price",
      "wont give a price",
    ])
  ) {
    intents.push("info_request");
  }

  // 16b. PROOF OF FUNDS (7.2, 2026-10-01): "Ok. What's the easiest way for you
  // to send proof of funds" is a seller doing diligence on us -- engagement,
  // not an "ok" acknowledgement (it left New Replies as one).
  if (normalized_objection === "wants_proof_of_funds" && !intents.includes("info_request")) {
    intents.push("info_request");
    reply_rule_ids.push("asks_proof_of_funds");
  }

  // 17. COMPETITOR / FELLOW INVESTOR (7.2). "We're in the same business, I
  // buy houses too" is not a seller conversation today: not-interested lane
  // (30-day nurture, never suppression) unless the same message also shows
  // sale interest, a price, an offer ask, a call request or a contract ask.
  if (
    reply_signals?.competitor === true &&
    !intents.some((intent) =>
      ["seller_interested", "asking_price_provided", "asks_offer", "callback_requested", "contract_requested", "latent_interest"].includes(intent)
    )
  ) {
    if (!intents.includes("not_interested")) intents.push("not_interested");
    reply_rule_ids.push("competitor_investor");
  }

  // 18. NON-LITERAL laughter with no other content stays unclear (a human
  // reads tone) -- it is never an acceptance or a price.
  if (laughter_present && reply_rule_ids.includes("non_literal_laughter") && intents.length === 0) {
    intents.push("unclear");
  }

  // Final dedupe and resolve with explicit priority (wrong_number beats property_correction)
  // CONDITIONAL / OPEN INTEREST (2026-10-06 round 6). "Only for absurdly high
  // amount of money!", "No pero si es buena?", "It's up to you not accepting
  // low ball offer": a door left open on price -> latent_interest (the price
  // question). "Soy todo oídos", "the property is available for inspection":
  // engagement -> seller_interested. A leading "Sure, ..." to OUR proposal
  // question with no negation is a yes. Compliance and any explicit decline
  // or disposition already matched win (only fires when nothing stronger did).
  if (!compliance_flag && !intents.some((i) => ["opt_out", "wrong_number", "sold_property", "hostile_or_legal"].includes(i))) {
    const conditional_interest =
      /\bonly\s+(?:for|if|at)\b[^.?!]{0,40}\b(?:money|price|amount|offer|number|dollars?)\b/i.test(text) ||
      /\b(?:for|at)\s+the\s+right\s+(?:price|number|offer)\b|\bif\s+the\s+(?:price|offer|number)\s+(?:is|was)\s+right\b|\bif\s+(?:the\s+offer\s+is|it'?s)\s+(?:good|right|fair)\b/i.test(text) ||
      /\bnot\s+accepting\s+(?:a\s+)?low\s*-?\s*ball|\bno\s+low\s*-?\s*ball|\bwould\s+only\s+consider\b/i.test(text) ||
      /\bsi\s+(?:es|está|esta)\s+(?:una?\s+)?buen[ao]\b|\bno\s+but\s+(?:at\s+)?(?:market|fair|full)\s+(?:value|price)\b|\b(?:at|for)\s+(?:market|fair|full)\s+(?:value|price)\b|\bsi\s+la\s+oferta\s+es\s+buena\b|\bdepende\s+(?:del|de\s+la)\s+(?:precio|oferta)\b|\bsi\s+el\s+precio\s+es\s+(?:bueno|justo)\b/i.test(text);
    if (conditional_interest && !intents.includes("latent_interest") && !intents.includes("asking_price_provided")) {
      intents.push("latent_interest");
      reply_rule_ids.push("conditional_interest_open_on_price");
    }
    const engaged =
      /\bsoy\s+todo\s+o[ií]dos\b|\b(?:i'?m|i\s+am|im)\s+all\s+ears\b|\btodo\s+o[ií]dos\b/i.test(text) ||
      /\bavailable\s+(?:for|to)\s+(?:an?\s+)?(?:inspection|inspect|showing|walk\s*-?\s*through|viewing)\b|\bcan\s+come\s+(?:see|look\s+at)\s+it\b/i.test(text);
    if (engaged && !intents.includes("seller_interested")) {
      intents.push("seller_interested");
      reply_rule_ids.push("engagement_open_to_talk");
    }
    const proposal_question =
      ctxValidation.context_status === "valid" &&
      ["proposal_interest", "proposal_request"].includes(ctxValidation.context?.last_outbound_use_case);
    if (
      intents.length === 0 &&
      proposal_question &&
      /^(?:sure|yes|yeah|yep|yup|absolutely|definitely|of\s+course|claro|si|sí|ok(?:ay)?)\b[\s,.!]/i.test(rawMessage.trim() + " ") &&
      !/\b(?:not|no|never|don'?t|doesn'?t|won'?t|isn'?t|nunca|nada)\b|n'?t\b/i.test(text)
    ) {
      intents.push("seller_interested");
      reply_rule_ids.push("affirmative_with_tail_to_proposal_question");
    }
  }

  // SARCASM (round 8, owner): "yeah right", "sure buddy", "nice try", "in your
  // dreams", "a gift lol" -- never positive, never hot, never a price. Every
  // positive reading is dropped; what remains (a decline, an identity
  // question) still answers, otherwise a person reads it.
  if (
    !compliance_flag &&
    /\b(?:yeah|ya|yea|sure|oh)\s+right\b|\bsure\s+(?:buddy|pal|bud|jan|thing\s+buddy|you\s+are)\b|\bnice\s+try\b|\bgood\s+one\b|\bin\s+your\s+dreams\b|\bdream\s+on\b|\bkeep\s+dreaming\b|\bwhat\s+a\s+joke\b|\b(?:sending|send)\s+me\s+a\s+gift\b|\bgift\s+(?:lol|lmao|haha)\b|\bclaro\s+que\s+no\b|\bni\s+so[ñn]ando\b/i.test(rawMessage)
  ) {
    const POSITIVE = new Set(["seller_interested", "latent_interest", "asking_price_provided", "asks_offer", "ownership_confirmed", "condition_disclosed"]);
    for (let i = intents.length - 1; i >= 0; i -= 1) if (POSITIVE.has(intents[i])) intents.splice(i, 1);
    reply_rule_ids.push("sarcasm_not_interest");
  }

  // IMPLAUSIBLE ASK (2026-10-06, +17276319579): "1 million dollars" on a
  // $182K house is not an asking price. It does not advance the stage, does not
  // imply ownership, and earns one light reality-check question instead.
  let implausible_price_confidence = null;
  // DEAL ECONOMICS (owner P0 2026-10-10: "$3M on a $174K property should never
  // be in Priority"). The ask against the AUTHORITATIVE value
  // (property_acquisition_scores, then the AVM), per asset lane. Evidence for
  // the bucket gate; a far-above ask is read exactly like an implausible one.
  let deal_economics = null;
  if (intents.includes("asking_price_provided")) {
    const raw_context = conversation_context && typeof conversation_context === "object" ? conversation_context : null;
    const amount = price_parse?.value ?? price_parse?.classifier_parse_value ?? null;
    const pv = raw_context?.property_valuation || null;
    deal_economics = assessDealEconomics({ ask: amount, valuation: pv?.acquisition_score || null, property: pv });
    const plausibility = assessAskingPricePlausibility({
      amount,
      valuation: pv,
      message: rawMessage,
    });
    // Carried on price_parse (which every result layer passes through) so the
    // inbox writer can read it: classification.price_parse.deal_economics.
    if (price_parse && deal_economics) price_parse = { ...price_parse, deal_economics };
    if (!plausibility.implausible && isPriceFarAboveValue(deal_economics)) {
      plausibility.implausible = true;
      plausibility.rule = PRICE_GAP_REASON_CODE;
      plausibility.reference = deal_economics.reference;
      plausibility.ratio = deal_economics.ratio;
    }
    if (plausibility.implausible) {
      for (let i = 0; i < intents.length; i += 1) {
        if (intents[i] === "asking_price_provided") intents[i] = "asking_price_implausible";
      }
      price_parse = {
        ...(price_parse || {}),
        qualifies_as_seller_asking_price: false,
        implausibility: plausibility,
      };
      reply_rule_ids.push(`asking_price_implausible_${plausibility.rule}`);
      implausible_price_confidence = 0.85;
    }
  }
  const unique_intents = [...new Set(intents)];
  let primary = pickPrimaryIntent(unique_intents);
  // Explicit ownership + proposal request (no price): identity stage wins; offer is secondary.
  // When seller also states asking price, price remains primary via INTENT_PRIORITY.
  if (
    unique_intents.includes("ownership_confirmed") &&
    unique_intents.includes("asks_offer") &&
    !unique_intents.includes("asking_price_provided") &&
    !unique_intents.includes("opt_out") &&
    !unique_intents.includes("wrong_number")
  ) {
    primary = "ownership_confirmed";
  }
  // NOTE — a burst-aggregate rescue was built here and deliberately removed.
  // A multi-fragment burst is newline-joined, so isShortContextualReply (which
  // tests the whole body) is false for all of them and the contextual override
  // above is unreachable: "Yeah" binds at 0.88 but "Yeah\nits a 3br" falls to
  // unclear/0.64 and goes to human review. Two attempts to rescue that were
  // measured and reverted; see burst-aggregate-short-reply.test.mjs for the
  // evidence, and do not re-add one without reading it.
  //
  // The short version: any such rescue can only fire when the extra fragment is
  // UNCLASSIFIABLE, because a fragment the classifier understands makes the
  // whole aggregate resolve and the rescue is never reached. Inside that set,
  // "its a 3br" and "im blocking this number" are the same to this classifier —
  // both unclear at 0.6. So the rescue's entire domain is exactly the region
  // where benign detail cannot be told from a demand to stop, and no phrase
  // list closes that: a blocklist must enumerate an open set, and an allowlist
  // fires only where the classifier already succeeded. Closing this properly
  // needs a disengagement model, not more vocabulary.

  const secondary =
    unique_intents.find((intent) => intent !== primary) ?? null;
  const secondary_intents = unique_intents.filter((intent) => intent !== primary);

  // Compound preservation: when the components span ≥2 distinct intent
  // families (e.g. probate/authority + asking price + interest), append the
  // ontology's compound_intent meta-marker so downstream consumers know the
  // message must not be treated as its primary label alone. Never primary.
  const compound_families = countCompoundFamilies(unique_intents);
  if (compound_families >= 2 && !secondary_intents.includes("compound_intent")) {
    secondary_intents.push("compound_intent");
  }

  const ambiguous = [];
  if (primary === "unclear") ambiguous.push("no_confident_intent");
  if (reply_rule_ids.includes("non_literal_laughter")) ambiguous.push("non_literal");
  if (
    ctxValidation.context_status !== "valid" &&
    /^(yes|yep|yeah|yup|si|sí|no|nope)[\s.!?]*$/i.test(text.trim())
  ) {
    ambiguous.push("short_reply_without_validated_context");
  }

  return finalizeIntentResult({
    primary_intent: primary,
    secondary_intent: secondary,
    secondary_intents,
    matched_intents: unique_intents.length ? unique_intents : ["unclear"],
    matched_rule_ids: [...matched_rule_ids, ...reply_rule_ids, ...rule_tags],
    suppressed_rule_ids,
    context_status: ctxValidation.context_status,
    context_source_id:
      ctxValidation.context_status === "valid"
        ? ctxValidation.context?.last_outbound_message_id ?? null
        : null,
    context_use_case:
      ctxValidation.context_status === "valid"
        ? ctxValidation.context?.last_outbound_use_case ?? null
        : null,
    context_age_ms:
      ctxValidation.context_status === "valid"
        ? ctxValidation.context?.context_age_ms ?? null
        : null,
    calibrated_rule_family_id:
      calibrated_rule_family_id ||
      matched_rule_ids[0] ||
      reply_rule_ids[0] ||
      (primary === "unclear" ? "unclear_fallback" : primary),
    evidence_spans: price_parse?.evidence_span
      ? [price_parse.evidence_span]
      : rawMessage
        ? [rawMessage]
        : [],
    precedence_result: "intent_priority",
    ambiguity_flags: ambiguous,
    confidence_rationale:
      primary === "unclear"
        ? "no_deterministic_rule_with_sufficient_evidence"
        : matched_rule_ids.length || reply_rule_ids.length
          ? `matched_rules:${[...matched_rule_ids, ...reply_rule_ids].join(",")}`
          : "intent_priority_without_named_rule",
    price_parse,
    ...(implausible_price_confidence != null && primary === "asking_price_implausible"
      ? { contextual_confidence: implausible_price_confidence }
      : {}),
  });
}

// ══════════════════════════════════════════════════════════════════════════
// STAGE HINT DETECTION
// ══════════════════════════════════════════════════════════════════════════

function detectStageHint(message, brain_item = null, objection = null) {
  // Objection-driven overrides — highest priority
  if (objection === "who_is_this" || objection === "wrong_number") return "Ownership";
  if (
    objection === "send_offer_first"  ||
    objection === "need_more_money"   ||
    objection === "wants_proof_of_funds"
  ) return "Offer";
  if (
    objection === "needs_call"        ||
    objection === "needs_email"       ||
    objection === "probate"           ||
    objection === "divorce"           ||
    objection === "wants_written_offer"
  ) return "Q/A";

  const existing_stage = normalizeStage(
    getCategoryValue(brain_item, "conversation-stage", "Ownership Confirmation")
  );
  const text = lower(message);

  if (includesAny(text, [
    "contract", "agreement", "sign", "docusign", "docu sign",
    "send paperwork", "email the docs", "purchase agreement",
    "psa", "send the contract", "sign the contract",
    "send over the contract", "ready to sign",
    "title", "title company", "escrow", "closing",
    "close on", "closing date", "when can we close",
    "set a closing date", "open escrow",
    // Spanish
    "contrato", "firmar", "papeles", "título",
    "cierre", "fecha de cierre",
    // Portuguese
    "contrato", "assinar", "papéis", "título",
    "fechamento", "data de fechamento",
    // Italian
    "contratto", "firmare", "documenti", "titolo",
    "chiusura", "data di chiusura",
    // French
    "contrat", "signer", "documents", "titre",
    "clôture", "date de clôture",
    // German
    "vertrag", "unterzeichnen", "dokumente", "titel",
    "abschluss", "abschlussdatum",
  ])) return "Contract";

  if (includesAny(text, [
    "offer", "price", "number", "how much", "cash offer",
    "what will you pay", "what can you pay",
    "give me a number", "show me a number",
    // Spanish
    "oferta", "precio", "número", "cuánto",
    // Portuguese
    "oferta", "preço", "número", "quanto",
    // Italian
    "offerta", "prezzo", "numero", "quanto",
    // French
    "offre", "prix", "numéro", "combien",
    // German
    "angebot", "preis", "nummer", "wie viel",
  ])) return "Offer";

  if (includesAny(text, [
    "how does it work", "tell me more", "what's the process",
    "how long", "any fees", "explain", "questions",
    "want to understand", "walk me through",
    "what address", "which address", "what property", "which property",
    "property address", "where is the property", "where is this property",
    // Spanish
    "cómo funciona", "explícame", "preguntas", "tarifas",
    // Portuguese
    "como funciona", "me explica", "perguntas", "taxas",
    // Italian
    "come funziona", "spiegami", "domande", "costi",
    // French
    "comment ça marche", "expliquez", "questions", "frais",
    // German
    "wie funktioniert", "erklären", "fragen", "kosten",
  ])) return "Q/A";

  if (includesAny(text, [
    "follow up", "check back", "later", "not now",
    "next week", "next month", "in a few months",
    "circle back", "not ready yet", "reach back out",
    "i'm reconsidering", "changed my mind", "thought about it more",
    // Spanish
    "más adelante", "no ahora", "la próxima semana",
    "lo estoy reconsiderando", "cambié de opinión",
    // Portuguese
    "mais tarde", "não agora", "na próxima semana",
    "estou reconsiderando", "mudei de ideia",
    // Italian
    "più tardi", "non ora", "la settimana prossima",
    "sto riconsiderando", "ho cambiato idea",
    // French
    "plus tard", "pas maintenant", "la semaine prochaine",
    "je reconsidère", "j'ai changé d'avis",
    // German
    "später", "nicht jetzt", "nächste woche",
    "ich überlege es mir nochmal", "ich habe meine meinung geändert",
  ])) return "Follow-Up";

  return existing_stage || "Ownership";
}

// ══════════════════════════════════════════════════════════════════════════
// HEURISTIC CONFIDENCE SCORING
// ══════════════════════════════════════════════════════════════════════════

function computeHeuristicConfidence({
  objection,
  primary_intent,
  emotion,
  compliance_flag,
  language,
  positive_signals,
}) {
  if (compliance_flag !== null) return 0.99;

  // High-certainty signals get a fixed ceiling
  const FIXED_CONFIDENCE = {
    // Objections
    wrong_number:       0.97,
    sold_property:      0.95,
    not_interested:     0.92,
    already_listed:     0.92,
    going_to_market:    0.92,
    financial_distress: 0.91,
    divorce:            0.91,
    probate:            0.91,
    // Intents
    ownership_confirmed: 0.90,
    seller_interested:  0.90,
    // Conditional-sale interest is phrase-anchored (see the LATENT INTEREST
    // detector: regex + explicit phrases; bare hedges excluded). Analogous to
    // condition_disclosed / tenant_occupied so it clears the 0.82 autonomy gate
    // and advances to ask-price instead of falling to human review. Safe to
    // raise now that the staleness invariant is chronology-driven (a stale
    // positive can no longer reopen automation regardless of confidence).
    latent_interest:    0.85,
    asking_price_provided: 0.88,
    asking_price_absent:   0.86,
    asks_offer:         0.88,
    info_request:       0.86,
    who_is_this:        0.85,
    callback_requested: 0.85,
    need_time:          0.85,
    condition_disclosed: 0.85,
    tenant_occupied:    0.85,
    opt_out:            0.99,
    // Legal/authority disclosures — phrase-anchored, negation-guarded
    title_issue:            0.88,
    lien_tax_issue:         0.88,
    bankruptcy_disclosed:   0.90,
    trust_ownership:        0.87,
    llc_corporation:        0.87,
    // Contact-modality / language logistics
    voicemail_call_request: 0.85,
    requests_email:         0.85,
    language_switch:        0.90,
  };

  let confidence = FIXED_CONFIDENCE[objection] ?? FIXED_CONFIDENCE[primary_intent] ?? 0.60;

  // Only apply additive scoring if we didn't fix a ceiling above
  if (!(objection in FIXED_CONFIDENCE)) {
    if (objection !== null) confidence += 0.18;

    if (emotion === "motivated")     confidence += 0.15;
    if (emotion === "frustrated")    confidence += 0.12;
    if (emotion === "tired_landlord") confidence += 0.12;
    if (emotion === "grieving")      confidence += 0.10;
    if (emotion === "curious")       confidence += 0.08;
    if (emotion === "overwhelmed")   confidence += 0.06;

    confidence += 0.04 * Math.min(positive_signals.length, 3);
  }

  // Script-detected languages — only boost confidence when the heuristic
  // actually matched meaningful signals. Without AI, a blind boost hides
  // the fact that no objection/emotion/signal was detected.
  const SCRIPT_LANGUAGES = new Set([
    "Hebrew", "Mandarin", "Korean", "Arabic",
    "Russian", "Hindi", "Thai", "Japanese", "Greek",
  ]);
  if (SCRIPT_LANGUAGES.has(language)) {
    const has_meaningful_signal =
      objection !== null ||
      (emotion !== "calm" && emotion !== "guarded") ||
      positive_signals.length > 0;
    if (has_meaningful_signal) {
      confidence = Math.max(confidence, 0.95);
    }
    // Without signals, keep base confidence — no blind boost
  }

  return Math.min(0.98, confidence);
}

// ══════════════════════════════════════════════════════════════════════════
// MOTIVATION SCORE
// ══════════════════════════════════════════════════════════════════════════

function estimateMotivationScore({ objection, emotion, positive_signals = [] }) {
  if (objection === "wrong_number") return 0;

  let score = 50;

  // Emotion deltas
  const EMOTION_DELTA = {
    motivated:     +30,
    curious:       +12,
    tired_landlord: +20,
    overwhelmed:   +12,
    grieving:      +8,
    frustrated:    -15,
    skeptical:     -10,
    guarded:       -5,
  };
  score += EMOTION_DELTA[emotion] ?? 0;

  // Objection deltas
  const OBJECTION_DELTA = {
    need_more_money:      -5,
    not_interested:       -30,
    already_listed:       -15,
    need_time:            -10,
    wants_retail:         -20,
    has_other_buyer:      -12,
    need_family_ok:       -5,
    financial_distress:   +25,
    tenant_issue:         +15,
    condition_bad:        +10,
    probate:              +10,
    divorce:              +15,
    send_offer_first:     +8,
    needs_call:           +5,
    wants_written_offer:  +5,
    wants_proof_of_funds: +5,
  };
  score += OBJECTION_DELTA[objection] ?? 0;

  // Positive signal deltas
  const SIGNAL_DELTA = {
    urgency:           +15,
    vacant_property:   +12,
    financial_pressure: +20,
    absentee_owner:    +10,
    as_is_willing:     +8,
    price_curious:     +6,
    affirmative:       +10,
    inherited:         +8,
    multiple_properties: +5,
    cash_aware:        +4,
  };
  for (const signal of positive_signals) {
    score += SIGNAL_DELTA[signal] ?? 0;
  }

  return Math.max(0, Math.min(100, score));
}

// ══════════════════════════════════════════════════════════════════════════
// HEURISTIC CLASSIFICATION
// ══════════════════════════════════════════════════════════════════════════

function classifyHeuristic(original_message, brain_item = null, options = {}) {
  // MULTILINGUAL (2026-10-06): a reply in one of the other templated languages
  // ("是", "Tak", "Стоп", "50万") is mapped onto the canonical English phrase
  // the rules below already understand. Language is always read from what the
  // seller actually wrote; everything else reads the canonical phrase.
  const early_context = options.conversation_context ?? options.context ?? null;
  const multilingual = canonicalizeMultilingualReply(original_message, {
    thread_language:
      early_context && typeof early_context === "object" ? early_context.last_outbound_language || null : null,
  });
  // CONTEXTUAL STOP (owner 2026-10-07): "stop crying", "Pare de llorar",
  // "Хватит", "रुको" stop something other than communication — never an opt-out,
  // and never canonicalized to a bare "stop".
  const stop_other_action = classifyStopScope(original_message) === STOP_SCOPE.OTHER_ACTION;
  // P0 2026-10-19: a call-only prohibition with a text affirmative ("Don't call, text is fine",
  // "No me llames, mándame un mensaje", "لا تتصل بي، راسلني") is a CHANNEL PREFERENCE in every
  // language — never an SMS opt-out, never canonicalized to "stop"; any text / contact
  // prohibition keeps the opt-out (isChannelPreferenceOnly).
  const channel_preference_only = !matchRound11OptOut(original_message).matched && isChannelPreferenceOnly(original_message);
  let message = multilingual && !(channel_preference_only && multilingual.category === "opt_out") && !(stop_other_action && /^stop\b/i.test(String(multilingual.canonical_text || "")))
    ? multilingual.canonical_text
    : correctKeyMisspellings(original_message);
  // A bare "?" / "???" to our message is the who-are-you question (round 8).
  if (/^\s*[?¿]{1,6}\s*$/.test(message)) message = "huh?";
  // COMPLIANCE in every registry language (owner 2026-10-07): a confident
  // contact-revocation phrase or whole-message STOP keyword in the ORIGINAL
  // words is an opt-out — independent of any conversation flag.
  // Round 11 (owner P0 2026-10-09): "YOU BETTER NOT CONTACT THIS NUMBER EVER
  // AGAIN", "I'm blocking you", "sued ... if you ask again" are opt-outs and
  // override every ordinary intent -- read from the ORIGINAL words.
  const round11_opt_out = matchRound11OptOut(original_message);
  const compliance_flag  = channel_preference_only ? null : (stop_other_action
    ? (matchMultilingualOptOut(original_message) ? "stop_texting" : null)
    : detectComplianceFlag(message) || (matchMultilingualOptOut(original_message) ? "stop_texting" : null)
      // round 9: a stop aimed at our outreach ("Stop looking up properties to buy").
      || (matchesOutreachStop(original_message) ? "stop_texting" : null))
    || (round11_opt_out.matched ? "stop_texting" : null);
  let language           = detectLanguageHeuristic(original_message, brain_item);
  // An explicit Spanish-switch request ("no hablo inglés", "en español por
  // favor") is deterministic evidence of language preference even when the
  // message is too short for script/pattern detection to flag Spanish.
  if (language === "English" && matchesSpanishTargetSwitch(original_message)) {
    language = "Spanish";
  }
  // 7.2 layers 2-4: computed once against the VALIDATED context only (a stale
  // or conflicting context contributes nothing -- no guessed question).
  const conversation_context = options.conversation_context ?? options.context ?? null;
  const validated_context = validateConversationContext(conversation_context);
  const signal_context = validated_context.context_status === "valid" ? validated_context.context : null;
  // The names / language of OUR last outbound are facts about what we sent,
  // not about an open question: a reply to an older or already-answered
  // question can still say "Not James" or "who is Chris?". A STALE context
  // lends only those fields; an invalid or conflicting one lends nothing.
  const names_context = signal_context || (
    validated_context.context_status === "stale" && conversation_context && typeof conversation_context === "object"
      ? {
          last_outbound_addressee: conversation_context.last_outbound_addressee || null,
          last_outbound_agent: conversation_context.last_outbound_agent || null,
          last_outbound_language: conversation_context.last_outbound_language || null,
        }
      : null
  );
  // Was OUR last outbound an ownership question? Read from what we sent, so a
  // stale context still answers it ("Never have" hours later); an invalid or
  // conflicting context does not.
  const ownership_question = Boolean(
    conversation_context &&
      typeof conversation_context === "object" &&
      (validated_context.context_status === "valid" || validated_context.context_status === "stale") &&
      (conversation_context.last_outbound_use_case === "ownership_check" ||
        conversation_context.last_outbound_question_type === "ownership")
  );
  let emoji_interpretation = /^\s*[?¿]{1,6}\s*$/.test(original_message)
    ? null
    : interpretEmojiReply(original_message, signal_context);
  // OWNER RULE 2026-10-06 (round 6): a typed "👍" alone after OUR ownership or
  // sale question answers THAT question: it is read as "yes" and gets the
  // same reply the affirmative gets (no confirmation question, no review).
  // Platform tapbacks keep their own handling.
  if (
    emoji_interpretation?.emoji_only === true &&
    emoji_interpretation.reaction_type !== "platform_reaction" &&
    emoji_interpretation.family === "affirmative" &&
    signal_context &&
    ["ownership_check", "proposal_interest", "proposal_request"].includes(signal_context.last_outbound_use_case)
  ) {
    message = "yes";
    emoji_interpretation = null;
  }
  // An iMessage "Questioned/Emphasized “…”" whose quoted text is NOT our last
  // outbound quotes the SELLER's own words ("Questioned “What's Your
  // Proposal”", "Questioned “No estoy interesada”"): read those words.
  // A 👍 / "Liked" tapback ON our ownership or sale question answers it like
  // "Yes" (owner rule 2026-10-06, round 8: every reply gets a set response).
  if (emoji_interpretation?.reaction_type === "platform_reaction" && emoji_interpretation.reaction?.target_text) {
    const raw_ctx = conversation_context && typeof conversation_context === "object" ? conversation_context : null;
    const ours = raw_ctx?.last_outbound_body || "";
    const target = emoji_interpretation.reaction.target_text;
    const on_our_message = ours && target ? textsLookAlike(ours, target) : null;
    if (on_our_message === false) {
      message = emoji_interpretation.reaction.target_text;
      emoji_interpretation = interpretEmojiReply(message, signal_context);
    } else if (
      on_our_message === true &&
      emoji_interpretation.family === "affirmative" &&
      signal_context &&
      ["ownership_check", "proposal_interest", "proposal_request"].includes(signal_context.last_outbound_use_case)
    ) {
      message = "yes";
      emoji_interpretation = null;
    }
  }
  // OWNER RULE (2026-10-05): reply in the language the SELLER replied in --
  // this message if it identifies one ("Yes" English, "Sí" Spanish), else the
  // seller's most recent identifiable reply, else our thread / opener
  // language. A tapback never counts (it quotes OUR words). An explicit switch
  // request ("en español por favor") was already decided above.
  let reply_language_source = "detected";
  if (!matchesSpanishTargetSwitch(original_message)) {
    const raw_context = conversation_context && typeof conversation_context === "object" ? conversation_context : null;
    const resolved_language = resolveSellerReplyLanguage({
      message: original_message,
      detected_language: multilingual?.language || language,
      explicit: Boolean(multilingual?.language) || hasExplicitLanguageEvidence(original_message),
      seller_history_language: raw_context?.seller_reply_language || null,
      thread_language: names_context?.last_outbound_language || null,
    });
    if (resolved_language.language) {
      language = resolved_language.language;
      reply_language_source = resolved_language.source;
    }
  } else {
    reply_language_source = "language_switch_request";
  }
  const reply_signals    = detectReplyDispositionSignals(
    message,
    names_context || ownership_question ? { ...(names_context || {}), ownership_question } : null
  );
  // A platform reaction quotes OUR message ("👍 to “… real estate investor …”").
  // Objection / emotion / signal detectors must read only what the seller
  // wrote, or our own words become a probate objection or an interest signal.
  const authored         = emoji_interpretation?.reaction_type === "platform_reaction" ? "" : message;
  const not_right_number_allowed = notRightNumberBindsToContext(conversation_context);
  const objection        = compliance_flag ? null : detectObjection(authored, { notRightNumber: not_right_number_allowed });
  const emotion          = detectEmotion(authored);
  const positive_signals = detectPositiveSignals(authored);
  const stage_hint       = detectStageHint(authored, brain_item, objection);
  const intents_base     = resolveIntents(message, {
    compliance_flag,
    stop_other_action,
    objection,
    positive_signals,
    conversation_context,
    emoji_interpretation,
    reply_signals,
    not_right_number_allowed,
  });
  // Round 11 (owner P0 2026-10-09): a reply a person can read never stays
  // `unclear`. Only a still-unclear, non-compliance, non-policy-hold primary is
  // read against what WE asked last; see round11-unclear-rules.js.
  const authored_text = emoji_interpretation?.reaction_type === "platform_reaction" ? "" : message;
  const raw_context_for_r11 = conversation_context && typeof conversation_context === "object" ? conversation_context : null;
  const context_usable_for_r11 =
    validated_context.context_status === "valid" || validated_context.context_status === "stale";
  // Round 11: a respondent pitching THEIR inventory / investor business is a
  // counterparty (Needs Review, no auto-reply); ownership stays a fact. A
  // tapback quotes OUR words, so it is never read as the respondent's pitch.
  const { intents: intents_cp } = applyRound11CounterpartyRule(intents_base, {
    message: authored_text,
    compliance_flag,
    ownership_question,
  });
  const { intents, facts: round11 } = applyRound11UnclearRules(intents_cp, {
    message: authored_text,
    original_message: emoji_interpretation?.reaction_type === "platform_reaction" ? original_message : authored_text,
    compliance_flag,
    ownership_question,
    context_status: validated_context.context_status,
    last_outbound_body: context_usable_for_r11 ? raw_context_for_r11?.last_outbound_body || null : null,
    last_outbound_use_case: context_usable_for_r11 ? raw_context_for_r11?.last_outbound_use_case || null : null,
    last_outbound_addressee: names_context?.last_outbound_addressee || null,
    emoji_interpretation,
  });

  let confidence = computeHeuristicConfidence({
    objection,
    primary_intent: intents.primary_intent,
    emotion,
    compliance_flag,
    language,
    positive_signals,
  });

  // Context-bound short replies may carry explicit confidence; never high merely for regex
  if (typeof intents.contextual_confidence === "number") {
    confidence = intents.contextual_confidence;
  } else if (
    intents.ambiguity_flags?.includes("short_reply_without_validated_context")
  ) {
    confidence = Math.min(confidence, 0.72);
  }
  // "Estás mal informado" denies our premise; it does not SAY "not the owner".
  // LIKELY at best, and a person confirms it (deriveAutomationDecision).
  if (intents.matched_rule_ids?.includes("wrong_person_premise_denied")) {
    confidence = Math.min(confidence, 0.75);
  }
  // Confidence remains uncalibrated for authority until blind v3
  const confidence_calibrated = false;

  const motivation_score = estimateMotivationScore({
    objection,
    emotion,
    positive_signals,
  });

  return {
    language,
    objection,
    emotion,
    stage_hint,
    compliance_flag,
    primary_intent: intents.primary_intent,
    secondary_intent: intents.secondary_intent,
    secondary_intents: intents.secondary_intents || [],
    // Full component set (compound preservation): previously dropped at this
    // boundary, which flattened multi-intent messages for every consumer.
    matched_intents: intents.matched_intents || [],
    detected_intent: intents.primary_intent, // Backward compatibility
    positive_signals,
    confidence,
    confidence_calibrated,
    motivation_score,
    matched_rule_ids: intents.matched_rule_ids || [],
    suppressed_rule_ids: intents.suppressed_rule_ids || [],
    precedence_result: intents.precedence_result || "intent_priority",
    evidence_spans: intents.evidence_spans || [],
    context_status: intents.context_status || "unavailable",
    context_source_id: intents.context_source_id || null,
    context_use_case: intents.context_use_case || null,
    context_age_ms: intents.context_age_ms ?? null,
    ambiguity_flags: intents.ambiguity_flags || [],
    calibrated_rule_family_id: intents.calibrated_rule_family_id || null,
    confidence_rationale: intents.confidence_rationale || null,
    price_parse: intents.price_parse || null,
    // Street-address candidates (deterministic). The decision layer uses these
    // to preserve the second clause of compound messages — a new-property
    // signal must survive a leading negative intent.
    address_signals: extractAddressCandidates(message),
    // 7.2: interpretation kept SEPARATE from facts. emoji_interpretation is
    // null when the message carries no emoji/reaction.
    emoji_interpretation,
    factual_commitment: deriveFactualCommitment({
      message,
      primary_intent: intents.primary_intent,
      matched_intents: intents.matched_intents || [],
      matched_rule_ids: intents.matched_rule_ids || [],
      secondary_intents: intents.secondary_intents || [],
      confidence,
      price_parse: intents.price_parse || null,
      emoji_interpretation,
    }),
    language_preference: deriveLanguagePreference({ message: original_message, language, reply_signals }),
    // Round 8: sentiment of the reply, for the inbox / hot-flag owner to map.
    // sarcastic beats everything; it is never positive.
    reply_sentiment: deriveReplySentiment(intents),
    // Audit: the canonical phrase a non-English/Spanish reply was read as.
    multilingual_canonicalization: multilingual
      ? { category: multilingual.category, language: multilingual.language, canonical_text: multilingual.canonical_text, amount: multilingual.amount, version: multilingual.version }
      : null,
    // Where `language` came from: seller_reply | seller_history | thread |
    // detected | language_switch_request. The auto-reply template selector
    // honours a seller-derived language over the stored thread language.
    reply_language_source,
    call_request: reply_signals.call_request?.matched
      ? {
          state: reply_signals.call_request.state,
          requested_time_text: reply_signals.call_request.requested_time_text,
          // Never invented: an operator schedules the call.
          scheduled_at: null,
        }
      : null,
    reply_signals: summarizeReplySignals(reply_signals),
    round11_rules: round11.rule_ids.length ? round11 : null,
    classifier_version: CLASSIFY_VERSION,
  };
}

/**
 * FACTUAL COMMITMENT (7.2) -- how strongly this message commits the seller to
 * a fact. Only CONFIRMED may become a canonical fact downstream; an emoji is
 * LIKELY at most, laughter beside a number is NON_LITERAL.
 */
// An amount in words or digits ("a million", "5k", "300000").
const AMOUNT_TOKEN_RE = /\d|\b(?:million|thousand|grand|hundred|mil|millones|mil\s+d[oó]lares|k)\b/i;

function deriveFactualCommitment({
  message = "",
  primary_intent,
  matched_intents = [],
  matched_rule_ids = [],
  secondary_intents = [],
  confidence = 0,
  price_parse = null,
  emoji_interpretation = null,
} = {}) {
  if (
    matched_rule_ids.includes("non_literal_laughter") ||
    price_parse?.non_literal === true ||
    (carriesLaughter(message) && AMOUNT_TOKEN_RE.test(String(message || "")))
  ) {
    return FACTUAL_COMMITMENT.NON_LITERAL;
  }
  if (emoji_interpretation && (emoji_interpretation.emoji_only || emoji_interpretation.reaction_type === "platform_reaction")) {
    return emoji_interpretation.factual_commitment || FACTUAL_COMMITMENT.UNKNOWN;
  }
  if (matched_intents.includes("ownership_confirmed") && matched_intents.includes("wrong_number")) {
    return FACTUAL_COMMITMENT.CONTRADICTED;
  }
  if (secondary_intents.includes("ownership_denial_needs_clarification")) return FACTUAL_COMMITMENT.AMBIGUOUS;
  if (matched_rule_ids.includes("wrong_person_premise_denied")) return FACTUAL_COMMITMENT.LIKELY;
  if (primary_intent === "asking_price_provided") {
    // The ONE money path decides (RC 7.2 B): its commitment is the answer.
    if (price_parse?.commitment) return price_parse.commitment;
    // A bare "65" / "250" has no stated scale (RC 7.1): ambiguous, never a fact.
    const value = Number(price_parse?.value);
    if (Number.isFinite(value) && value > 0 && value < 1000) return FACTUAL_COMMITMENT.AMBIGUOUS;
    return Number(price_parse?.confidence) >= 0.82 ? FACTUAL_COMMITMENT.CONFIRMED : FACTUAL_COMMITMENT.AMBIGUOUS;
  }
  if (["unclear", "reaction_only", "acknowledgement", "who_is_this", "info_request"].includes(primary_intent)) {
    return FACTUAL_COMMITMENT.UNKNOWN;
  }
  return Number(confidence) >= 0.82 ? FACTUAL_COMMITMENT.CONFIRMED : FACTUAL_COMMITMENT.LIKELY;
}

/**
 * LANGUAGE (7.2) -- three things, separately: the language this message is
 * written in, the language the seller asked for, and a language they told us
 * to stop using. "I don't speak Spanish" sets avoid=Spanish and leaves the
 * preference empty; it does not mean English by itself.
 */
function deriveLanguagePreference({ message = "", language = null, reply_signals = null } = {}) {
  const signal = reply_signals?.language || {};
  if (signal.matched) {
    return {
      detected_language: signal.detected_language || language || null,
      preferred_language: signal.preferred_language || null,
      avoid_language: signal.avoid_language || null,
      candidate_language: signal.candidate_language || null,
      preference_confidence: signal.preference_confidence || "low",
      rule_id: signal.rule_id || null,
    };
  }
  if (matchesSpanishTargetSwitch(message)) {
    return {
      detected_language: language || null,
      preferred_language: "Spanish",
      avoid_language: null,
      candidate_language: "Spanish",
      preference_confidence: "high",
      rule_id: "language_switch_request_spanish",
    };
  }
  return {
    detected_language: language || null,
    preferred_language: null,
    avoid_language: null,
    candidate_language: null,
    // One message in a language is never a preference.
    preference_confidence: "none",
    rule_id: null,
  };
}

/** Compact, audit-friendly view of the reply-disposition detectors. */
function summarizeReplySignals(signals = null) {
  if (!signals) return null;
  return {
    non_engagement_rule: signals.non_engagement_rule || null,
    wrong_person_rule: signals.wrong_person?.matched ? signals.wrong_person.rule_id : null,
    sold: signals.sold === true,
    not_for_sale: signals.not_for_sale?.matched === true,
    hostile_without_opt_out: signals.hostile?.matched === true,
    competitor_investor: signals.competitor === true,
    language_rule: signals.language?.matched ? signals.language.rule_id : null,
    call_request: signals.call_request?.matched === true,
  };
}

/**
 * detectInboundIntent(message, brain_item)
 *
 * Backward compatibility wrapper for old callers.
 */
export function detectInboundIntent(message, brain_item = null) {
  const heuristic = classifyHeuristic(message, brain_item);
  return {
    detected_intent: heuristic.primary_intent,
    primary_intent:  heuristic.primary_intent,
    secondary_intent: heuristic.secondary_intent,
    objection:       heuristic.objection,
    confidence:      heuristic.confidence,
  };
}

// ══════════════════════════════════════════════════════════════════════════
// SELLER STATE ENGINE
// ══════════════════════════════════════════════════════════════════════════

// extractPrice() was removed: it matched any bare number with a boundary-free
// suffix guess ("123 Main" → $123M, "call at 5:30" → $5) and fed
// seller_state.price_mentioned in contradiction of the structured
// parseSellerAskingPrice parse. price_mentioned now derives from the
// qualified parse only (see computeSellerState).

function computeSellerState({
  message,
  primary_intent,
  secondary_intent,
  objection,
  emotion,
  motivation_score,
  positive_signals,
  confidence,
  price_parse = null,
}) {
  const text = lower(message);

  // Interest Level
  let seller_interest = "low";
  if (
    primary_intent === "seller_interested" ||
    primary_intent === "latent_interest" ||
    primary_intent === "asking_price_provided" ||
    primary_intent === "asks_offer" ||
    positive_signals.includes("affirmative")
  ) {
    seller_interest = "medium";
    if (motivation_score > 75 || emotion === "motivated") {
      seller_interest = "high";
    }
  }

  // Motivation Level
  let motivation_level = "low";
  if (motivation_score > 40) motivation_level = "medium";
  if (motivation_score > 75 || emotion === "motivated") motivation_level = "high";

  // Timeline
  let timeline = null;
  if (includesAny(text, ["now", "asap", "immediately", "today", "this week"])) timeline = "immediate";
  if (includesAny(text, ["30 days", "month", "next month"])) timeline = "30_days";
  if (includesAny(text, ["flexible", "not in a rush", "whenever"])) timeline = "flexible";

  // Creative Finance
  const creative_finance_open = includesAny(text, ["terms", "payments", "owner carry", "financing", "monthly"]);

  // Next Best Action
  let next_best_action = "await_human";
  if (primary_intent === "opt_out") next_best_action = "stop_all_outreach";
  if (primary_intent === "wrong_number") next_best_action = "update_contact_and_archive";
  if (primary_intent === "sold_property") next_best_action = "close_property_pairing";
  if (seller_interest === "high") next_best_action = "immediate_call_back";
  if (primary_intent === "asks_offer" || primary_intent === "asking_price_provided") next_best_action = "generate_offer_and_send";
  if (primary_intent === "callback_requested") next_best_action = "schedule_call";

  return {
    ownership_confirmed: primary_intent === "ownership_confirmed" || secondary_intent === "ownership_confirmed",
    seller_interest,
    motivation_level,
    emotional_state: emotion,
    // Single price truth: only a qualified seller asking-price parse may set
    // a monetary value. The old naive extractPrice() read street numbers,
    // clock times, years and phone fragments as prices ("123 Main" → $123M).
    price_mentioned:
      price_parse && price_parse.qualifies_as_seller_asking_price
        ? price_parse.value ?? null
        : null,
    tenant_occupied: primary_intent === "tenant_occupied" || secondary_intent === "tenant_occupied" || objection === "tenant_issue",
    timeline,
    creative_finance_open,
    confidence,
    next_best_action,
  };
}

// Hostility WITHOUT a legal threat or opt-out language (owner decisions
// 2026-10-01 + round 9): quiet archive, never a review item. Mirrors
// HOSTILE_COOL_RULE_IDS in inbox/resolve-inbox-state-from-classification.js.
const HOSTILE_QUIET_RULE_IDS = new Set([
  "hostile_insult_no_opt_out",
  "hostile_profanity",
  "emoji_hostile",
  "emoji_hostile_with_text",
]);

function deriveAutomationDecision({
  primary_intent,
  objection = null,
  compliance_flag = null,
  confidence = 0,
  emoji_interpretation = null,
  matched_rule_ids = [],
} = {}) {
  const intent = cleanMessage(primary_intent) || "unclear";
  const normalized_objection = cleanMessage(objection);
  const confident = Number(confidence) >= 0.82;

  // A seller offering a DIFFERENT property for sale is a person's lead: no
  // template about this property answers it. Compliance still wins below.
  if (
    !compliance_flag &&
    intent !== "opt_out" &&
    Array.isArray(matched_rule_ids) &&
    matched_rule_ids.includes("other_property_for_sale")
  ) {
    return {
      auto_reply_allowed: false,
      queue_action: "none",
      suppression_action: "none",
      human_review_required: true,
      risk_level: "medium",
    };
  }

  // Round 11 (owner P0 2026-10-09): the respondent is an investor / wholesaler
  // pitching their own inventory. A person reads it (Needs Review); never an
  // auto-reply, never a suppression. Compliance still wins below.
  if (
    !compliance_flag &&
    intent !== "opt_out" &&
    Array.isArray(matched_rule_ids) &&
    matched_rule_ids.includes("r11_counterparty_investor_pitch")
  ) {
    return {
      auto_reply_allowed: false,
      queue_action: "none",
      suppression_action: "none",
      human_review_required: true,
      operator_escalation: true,
      escalation_policy: "operator_exception",
      review_reason: "counterparty_is_investor",
      risk_level: "medium",
    };
  }

  // 7.2 LAYER 7: an emoji-only likely yes/no to a known question earns ONE
  // confirmation question in the SAME stage (sms_templates use case named by
  // the interpretation) -- never an advance, never a fact. Compliance first.
  if (
    !compliance_flag &&
    intent === "unclear" &&
    emoji_interpretation?.requires_clarification === true &&
    cleanMessage(emoji_interpretation?.clarification?.template_use_case)
  ) {
    return {
      auto_reply_allowed: true,
      queue_action: "queue_clarification",
      suppression_action: "none",
      human_review_required: false,
      risk_level: "low",
      reply_kind: "clarification",
      clarification_use_case: emoji_interpretation.clarification.template_use_case,
    };
  }

  if (compliance_flag === "stop_texting" || intent === "opt_out") {
    return {
      auto_reply_allowed: false,
      queue_action: "none",
      suppression_action: "opt_out",
      human_review_required: false,
      risk_level: "high",
    };
  }

  // Round 10 (owner 2026-10-08): a repeated demand to stop contacting WITHOUT
  // an explicit revocation phrase is a SUPPRESSION CANDIDATE. No outbound;
  // every pending send for the thread is held; a person confirms the
  // suppression (operator lane, never the alerting New Replies, never a quiet
  // hostile archive, never a nurture). Explicit revocations are opt-outs above.
  if (
    Array.isArray(matched_rule_ids) &&
    matched_rule_ids.includes("repeat_no_contact_frustration")
  ) {
    return {
      auto_reply_allowed: false,
      queue_action: "hold_pending_sends",
      suppression_action: "suppression_candidate",
      suppression_candidate: true,
      human_review_required: true,
      operator_escalation: true,
      escalation_policy: "operator_exception",
      review_reason: "suppression_candidate",
      risk_level: "high",
    };
  }

  // Trolling / profanity (owner, round 9 2026-10-07: "Suck a dick", "FU!",
  // "👹" are not work): no reply, nothing suppressed, NO human review -- the
  // thread rests quietly in Dead (resolve-inbox-state CLOSED_FOR_PROPERTY /
  // HOSTILE_COOL_RULE_IDS). Opt-out language never reaches here (compliance
  // ran above); a legal threat keeps the human lane below.
  if (intent === "hostile_or_troll") {
    return {
      auto_reply_allowed: false,
      queue_action: "none",
      suppression_action: "none",
      human_review_required: false,
      quiet_archive: true,
      risk_level: "high",
    };
  }
  if (
    intent === "hostile_or_legal" &&
    Array.isArray(matched_rule_ids) &&
    !matched_rule_ids.includes("hostile_legal_threat") &&
    matched_rule_ids.some((id) => HOSTILE_QUIET_RULE_IDS.has(id))
  ) {
    return {
      auto_reply_allowed: false,
      queue_action: "none",
      suppression_action: "none",
      human_review_required: false,
      quiet_archive: true,
      risk_level: "high",
    };
  }

  // Frustration after a misread ("Did you read my text?"): ONE apology +
  // nurture from sms_templates (seller_frustration_apology), never a re-ask;
  // review while no safe row exists.
  if (
    !compliance_flag &&
    intent === "unclear" &&
    Array.isArray(matched_rule_ids) &&
    matched_rule_ids.includes("seller_frustration_after_misread")
  ) {
    return {
      auto_reply_allowed: true,
      queue_action: "queue_clarification",
      suppression_action: "none",
      human_review_required: false,
      risk_level: "medium",
      reply_kind: "clarification",
      clarification_use_case: "seller_frustration_apology",
    };
  }

  // OWNER DECISION 2026-10-06: a bare "No" to the ownership question earns ONE
  // clarifier ("Got it. Are you connected to the property, or do I have the
  // wrong number?"). Same mechanism as the emoji confirmation: the executor
  // sends the named sms_templates use case, or holds for review when the
  // seller's language has no safe row. The repeat-intent guard makes it ONE.
  if (
    !compliance_flag &&
    intent === "unclear" &&
    Array.isArray(matched_rule_ids) &&
    matched_rule_ids.includes("ctx_no_after_ownership_check")
  ) {
    return {
      auto_reply_allowed: true,
      queue_action: "queue_clarification",
      suppression_action: "none",
      human_review_required: false,
      risk_level: "low",
      reply_kind: "clarification",
      clarification_use_case: "ownership_connection_clarifier",
    };
  }

  // An implausible ask ("1 million" on a $182K house) earns ONE light
  // reality-check question in the same stage; it never advances the deal.
  // Compliance ran above.
  if (!compliance_flag && intent === "asking_price_implausible") {
    return {
      auto_reply_allowed: true,
      queue_action: "queue_auto_reply",
      suppression_action: "none",
      human_review_required: false,
      risk_level: "low",
      reply_kind: "price_reality_check",
    };
  }

  // A polite close ("Gracias", "Thanks") when nothing of ours is open: no
  // reply, no review, nothing suppressed (resolveIntents only emits this rule
  // when the context is not a valid, unanswered question).
  if (
    !compliance_flag &&
    intent === "acknowledgement" &&
    Array.isArray(matched_rule_ids) &&
    matched_rule_ids.includes("thanks_only_close")
  ) {
    return {
      auto_reply_allowed: false,
      queue_action: "none",
      suppression_action: "none",
      human_review_required: false,
      risk_level: "low",
      reply_kind: "polite_close",
    };
  }

  // A RETRACTED tapback ("Removed 👍 from “…”") says nothing new: no reply,
  // no review card, nothing suppressed. It must not surface as an unclear
  // seller turn (+18177347618, 2026-10-05). Compliance ran above.
  if (
    !compliance_flag &&
    intent === "acknowledgement" &&
    emoji_interpretation?.reaction_type === "platform_reaction" &&
    emoji_interpretation?.rule_id === "reaction_removed"
  ) {
    return {
      auto_reply_allowed: false,
      queue_action: "none",
      suppression_action: "none",
      human_review_required: false,
      risk_level: "low",
      reply_kind: "reaction_removed",
    };
  }

  // Property sold: terminal for the seller×property pairing only. No reply
  // required, NO suppression action — the contact remains reachable for
  // other properties and future opportunities (ontology: sold_property).
  if (intent === "sold_property") {
    return {
      auto_reply_allowed: false,
      queue_action: "none",
      suppression_action: "none",
      human_review_required: false,
      risk_level: "medium",
    };
  }

  // RC 8.5.15 (owner 2026-10-14): ownership denied / unverified for THIS
  // property -- a deterministic property-scoped stop: no reply, no suppression,
  // no review item.
  if (intent === "property_specific_non_owner") {
    return {
      auto_reply_allowed: false,
      queue_action: "none",
      suppression_action: "none",
      human_review_required: false,
      risk_level: "medium",
    };
  }

  // OWNER DECISION 2026-10-17: a polite decline to the ownership question — declined engagement,
  // ownership UNVERIFIED. No reply, no suppression, no nurture; a property × contact hold (recorded by
  // contact resolution as role ownership_declined_unverified, never not_owner).
  if (intent === "ownership_declined_unverified") {
    return {
      auto_reply_allowed: false,
      queue_action: "none",
      suppression_action: "none",
      human_review_required: false,
      risk_level: "medium",
    };
  }

  // A denied premise ("you're misinformed") is a LIKELY wrong person: a person
  // confirms before any wrong-number mark is written.
  if (
    intent === "wrong_number" &&
    Array.isArray(matched_rule_ids) &&
    matched_rule_ids.includes("wrong_person_premise_denied")
  ) {
    return {
      auto_reply_allowed: false,
      queue_action: "none",
      suppression_action: "none",
      human_review_required: true,
      risk_level: "high",
    };
  }

  if (intent === "wrong_number" || normalized_objection === "wrong_number") {
    return {
      auto_reply_allowed: false,
      queue_action: "none",
      suppression_action: "archive_wrong_number",
      human_review_required: false,
      risk_level: "high",
    };
  }

  if (intent === "hostile_or_legal") {
    return {
      auto_reply_allowed: false,
      queue_action: "none",
      suppression_action: "none",
      human_review_required: true,
      risk_level: "high",
    };
  }

  // Legal/authority disclosures: the ontology routes every one of these to a
  // human lane BEFORE any offer conversation (authority/payoff verification
  // is not automatable). Never auto-reply, never suppress.
  if (
    [
      "title_issue",
      "lien_tax_issue",
      "bankruptcy_disclosed",
      "trust_ownership",
      "llc_corporation",
    ].includes(intent)
  ) {
    return {
      auto_reply_allowed: false,
      queue_action: "none",
      suppression_action: "none",
      human_review_required: true,
      risk_level: "high",
    };
  }

  // Sensitive-circumstance objections (audit misroutes #2/#3): probate /
  // deceased-owner language and foreclosure-clock financial distress must reach
  // the empathetic / time-critical HUMAN lane — never a templated auto-reply,
  // never suppression. The ontology (probate_estate, foreclosure_urgency)
  // declares these human-only; previously the ownership/condition intents they
  // ride on landed them in the auto-reply lane.
  if (["probate", "financial_distress"].includes(normalized_objection)) {
    return {
      auto_reply_allowed: false,
      queue_action: "none",
      suppression_action: "none",
      human_review_required: true,
      risk_level: "high",
    };
  }

  if (intent === "not_interested") {
    return {
      auto_reply_allowed: false,
      queue_action: "none",
      suppression_action: "none",
      human_review_required: false,
      risk_level: "medium",
    };
  }

  if (intent === "need_time") {
    return {
      auto_reply_allowed: confident,
      queue_action: confident ? "queue_followup" : "none",
      suppression_action: "none",
      human_review_required: !confident,
      risk_level: confident ? "low" : "medium",
    };
  }

  if (
    [
      "ownership_confirmed",
      "seller_interested",
      "latent_interest",
      "asks_offer",
      "asking_price_provided",
      "tenant_occupied",
      "condition_disclosed",
      "callback_requested",
      "voicemail_call_request",
      "requests_email",
      "language_switch",
      "who_is_this",
      "info_request",
    ].includes(intent)
  ) {
    return {
      auto_reply_allowed: confident,
      queue_action: confident ? "queue_auto_reply" : "none",
      suppression_action: "none",
      human_review_required: !confident,
      risk_level: confident ? "low" : "medium",
    };
  }

  return {
    auto_reply_allowed: false,
    queue_action: "none",
    suppression_action: "none",
    human_review_required: true,
    risk_level: "medium",
  };
}

// ══════════════════════════════════════════════════════════════════════════
// AI ASSIST CLASSIFICATION
// ══════════════════════════════════════════════════════════════════════════

const VALID_LANGUAGES   = new Set(["English","Spanish","Portuguese","Italian","Hebrew","Mandarin","Korean","Vietnamese","Polish","Arabic","Hindi","French","Russian","Japanese","Farsi","German","Greek","Thai","Pashto"]);
const VALID_OBJECTIONS  = new Set(["wrong_number","already_sold","who_is_this","not_interested","already_listed","need_more_money","need_time","need_family_ok","send_offer_first","tenant_issue","condition_bad","probate","divorce","financial_distress","going_to_market","has_other_buyer","wants_retail","needs_call","needs_email","wants_written_offer","wants_proof_of_funds","null",null]);
const VALID_EMOTIONS    = new Set(["calm","skeptical","guarded","frustrated","curious","motivated","tired_landlord","overwhelmed","grieving"]);
const VALID_STAGES      = new Set(["Ownership","Offer","Q/A","Contract","Follow-Up"]);
const VALID_COMPLIANCE  = new Set(["stop_texting","null",null]);
const VALID_SIGNALS     = new Set(["affirmative","vacant_property","urgency","cash_aware","as_is_willing","financial_pressure","absentee_owner","price_curious","inherited","multiple_properties"]);

function sanitizeAiResult(raw, heuristic) {
  const language  = VALID_LANGUAGES.has(raw?.language)  ? raw.language  : heuristic.language;
  const objection = VALID_OBJECTIONS.has(raw?.objection) ? (raw.objection === "null" ? null : raw.objection) : heuristic.objection;
  const emotion   = VALID_EMOTIONS.has(raw?.emotion)    ? raw.emotion   : heuristic.emotion;
  const stage_hint = VALID_STAGES.has(raw?.stage_hint)  ? raw.stage_hint : heuristic.stage_hint;
  const compliance_flag = VALID_COMPLIANCE.has(raw?.compliance_flag)
    ? (raw.compliance_flag === "null" ? null : raw.compliance_flag)
    : heuristic.compliance_flag;

  const positive_signals = Array.isArray(raw?.positive_signals)
    ? raw.positive_signals.filter((s) => VALID_SIGNALS.has(s))
    : heuristic.positive_signals;

  const confidence = typeof raw?.confidence === "number"
    ? Math.max(0, Math.min(1, raw.confidence))
    : heuristic.confidence;

  const notes = typeof raw?.notes === "string" ? raw.notes.slice(0, 200) : "";

  return { language, objection, emotion, stage_hint, compliance_flag, positive_signals, confidence, notes };
}

// rc-8.5.21 v3: test seam for the legacy OpenAI assist (a stub model proves the deterministic opt-out
// precedence on the AI path without a network call). null = the real provider.
let AI_ASSIST_IMPL = null;
export function __setClassifierAiForTests(fn = null) { AI_ASSIST_IMPL = typeof fn === "function" ? fn : null; }

async function aiAssistClassification({ message, heuristic_result }) {
  const safe_message = sanitizeForPrompt(message);

  const prompt = `You are classifying an inbound SMS from a real-estate property owner or contact.

<message>${safe_message}</message>

<heuristic_baseline>
${JSON.stringify(heuristic_result, null, 2)}
</heuristic_baseline>

Return ONLY valid JSON. No markdown. No explanation outside the JSON object.

{
  "language": "English|Spanish|Portuguese|...|Thai",
  "primary_intent": "opt_out|wrong_number|sold_property|hostile_or_legal|asking_price_provided|asks_offer|callback_requested|not_interested|need_time|ownership_confirmed|latent_interest|tenant_occupied|condition_disclosed|who_is_this|info_request|unclear",
  "secondary_intent": "opt_out|...|null",
  "objection": "wrong_number|...|null",
  "emotion": "calm|skeptical|guarded|frustrated|curious|motivated|tired_landlord|overwhelmed|grieving",
  "stage_hint": "Ownership|Offer|Q/A|Contract|Follow-Up",
  "compliance_flag": "stop_texting|null",
  "positive_signals": [],
  "confidence": 0.0,
  "notes": "one sentence explanation max"
}

Rules:
1. Trust the heuristic baseline unless the message clearly suggests a better classification.
2. If message is short, ambiguous, or a single word, lower confidence below 0.75.
3. Always preserve the detected language. If message uses non-English, keep that language.
4. compliance_flag takes absolute priority — when in any doubt, flag stop_texting.
5. Return "null" for null fields.
6. Never invent fields.`;

  try {
    const response = await (AI_ASSIST_IMPL || ai)({
      model:       "gpt-4o-mini",
      temperature: 0,
      max_tokens:  400,
      messages:    [{ role: "user", content: prompt }],
    });

    const text = (typeof response === "string" ? response : response?.choices?.[0]?.message?.content)?.trim() ?? "";

    // Strip markdown code fences if model wraps in them
    const json_text = text.startsWith("```")
      ? text.replace(/^```(?:json)?\n?/, "").replace(/\n?```$/, "").trim()
      : text;

    const parsed = JSON.parse(json_text);
    return sanitizeAiResult(parsed, heuristic_result);
  } catch {
    // AI failed or returned malformed JSON — fall back to heuristic silently
    return null;
  }
}

// ══════════════════════════════════════════════════════════════════════════
// MAIN EXPORT
// ══════════════════════════════════════════════════════════════════════════

/**
 * classify(message, brain_item)
 *
 * Returns a fully-resolved classification result. Strategy:
 *   1. Always run heuristic synchronously — fast, zero-cost, no latency.
 *   2. If heuristic confidence < AI_CONFIDENCE_THRESHOLD, run AI assist.
 *   3. If AI returns a valid result, merge it; otherwise keep heuristic.
 *   4. Re-compute motivation_score on the final merged result.
 *   5. Build normalized seller state.
 */

const AI_CONFIDENCE_THRESHOLD = 0.82;

/**
 * RC 8.5.15 (owner rule 2026-10-14): a WRITTEN ownership denial ("not mine",
 * "I don't own it", "never owned it", "no soy el dueño") says this person is
 * not the owner of THIS property. It is not a wrong number: the phone stays
 * contactable for every other property and nothing is suppressed (suppression
 * is a permission state; only an explicit stop/opt-out sets it). It joins the
 * S1 ownership-denied / unverified lane (decline-followup-policy.js). An
 * explicit "wrong number" / "wrong person" / "this is not <name>", a sale, and
 * any compliance signal keep their own classification.
 */
/**
 * RC 8.5.15 (eval #55, owner rule "not selling" = the 30-day follow-up): "Si
 * pero no estoy vendiéndola" / "Yes but I'm not selling" confirms ownership AND
 * declines. The decline decides the turn (never the S2 interest question again).
 */
const OWNER_BUT_NOT_SELLING_RE = /\b(?:pero|but)\s+(?:no\s+(?:estoy|esta|está|la\s+estoy|lo\s+estoy)\s+(?:vendi\w*|a\s+la\s+venta|en\s+venta)|no\s+(?:la|lo)\s+(?:vendo|voy\s+a\s+vender)|no\s+(?:quiero|pienso|planeo)\s+vender\w*|no\s+(?:est[aá]|es)\s+(?:a\s+la|en)\s+venta|(?:i'?m|i\s+am|we'?re|we\s+are|im)\s+not\s+(?:selling|interested|looking\s+to\s+sell)|not\s+(?:selling|for\s+sale|interested)|(?:i|we)\s+(?:do\s*n[o']?t|dont)\s+(?:want|plan|intend)\s+to\s+sell)/i;
export function rescopeOwnerButNotSelling(text, result) {
  if (!result || typeof result !== "object") return result;
  if (result.compliance_flag === "stop_texting") return result;
  if (result.primary_intent !== "ownership_confirmed") return result;
  if (!OWNER_BUT_NOT_SELLING_RE.test(String(text ?? ""))) return result;
  return {
    ...result,
    primary_intent: "not_interested",
    secondary_intents: [...new Set([...(Array.isArray(result.secondary_intents) ? result.secondary_intents : []), "ownership_confirmed"])],
    matched_intents: [...new Set(["not_interested", ...(Array.isArray(result.matched_intents) ? result.matched_intents : [])])],
    matched_rule_ids: [...(Array.isArray(result.matched_rule_ids) ? result.matched_rule_ids : []), "owner_but_not_selling"],
  };
}

/**
 * OWNER DECISION LOCKED 2026-10-17: a direct no ("Answer is no") answers a QUESTION. With no validated
 * question context it answers nothing we know: never invent certainty (no nurture, no denial) — a
 * contextual-review hold (unclear ⇒ human review).
 */
export function rescopeDirectNoWithoutContext(text, result, conversation_context = null) {
  if (!result || typeof result !== "object") return result;
  if (result.compliance_flag === "stop_texting") return result;
  if (!isDirectNo(text)) return result;
  if (result.precedence_result === "contextual_short_reply_override" || result.contextual_override) return result;
  // an ESTABLISHED question (a valid context: e.g. "Answer is no" to the selling question = that decline)
  let established = false;
  try { established = validateConversationContext(conversation_context)?.context_status === "valid"; } catch { established = false; }
  if (established) return result;
  return {
    ...result,
    primary_intent: "unclear",
    matched_intents: ["unclear"],
    secondary_intents: [...new Set([...(Array.isArray(result.secondary_intents) ? result.secondary_intents : []), "question_context_unknown"])],
    matched_rule_ids: [...(Array.isArray(result.matched_rule_ids) ? result.matched_rule_ids : []), "direct_no_without_question_context"],
    ambiguity_flags: [...new Set([...(Array.isArray(result.ambiguity_flags) ? result.ambiguity_flags : []), "needs_question_context"])],
    automation_decision: { auto_reply_allowed: false, queue_action: "none", suppression_action: "none", human_review_required: true, risk_level: "medium" },
  };
}

export function rescopeWrittenOwnershipDenial(text, result) {
  if (!result || typeof result !== "object") return result;
  if (result.compliance_flag === "stop_texting") return result;
  const ids = Array.isArray(result.matched_rule_ids) ? result.matched_rule_ids : [];
  // owner rule 2026-10-17: resolveIntents marks a PROPERTY ownership denial (never a phone-identity
  // statement) with ownership_denial_property_scoped; that result is always the property-scoped lane
  if ((result.primary_intent === "property_specific_non_owner" || result.primary_intent === "wrong_number") && ids.includes("ownership_denial_property_scoped") && !ids.includes("wrong_person_premise_denied")) {
    const matched = (Array.isArray(result.matched_intents) ? result.matched_intents : []).map((i) => (i === "wrong_number" ? "property_specific_non_owner" : i));
    return {
      ...result,
      primary_intent: "property_specific_non_owner",
      objection: result.objection === "wrong_number" ? null : result.objection,
      matched_intents: matched.length ? [...new Set(matched)] : ["property_specific_non_owner"],
      secondary_intents: [...new Set([...(Array.isArray(result.secondary_intents) ? result.secondary_intents : []), "ownership_denied", "ownership_unverified", "written_ownership_denial"])],
      matched_rule_ids: ids.includes("written_ownership_denial_property_scoped") ? ids : [...ids, "written_ownership_denial_property_scoped"],
    };
  }
  if (result.primary_intent !== "wrong_number") return result;
  if (ids.includes("wrong_person_premise_denied")) return result;
  const t = String(text ?? "");
  if (matchesTrueWrongNumber(t) || matchesSoldTransfer(t)) return result;
  if (!matchesOwnershipDisconnect(t)) return result;
  if (/\b(?:sold|vend[ií]|vendimos|vendid[ao])\b/i.test(t)) return result;
  const matched = (Array.isArray(result.matched_intents) ? result.matched_intents : []).map((i) => (i === "wrong_number" ? "property_specific_non_owner" : i));
  return {
    ...result,
    primary_intent: "property_specific_non_owner",
    objection: result.objection === "wrong_number" ? null : result.objection,
    matched_intents: matched.length ? [...new Set(matched)] : ["property_specific_non_owner"],
    secondary_intents: [...new Set([...(Array.isArray(result.secondary_intents) ? result.secondary_intents : []), "ownership_denied", "ownership_unverified", "written_ownership_denial"])],
    matched_rule_ids: [...ids, "written_ownership_denial_property_scoped"],
  };
}

// ── MULTILINGUAL CONTACT-REVOCATION SAFETY (P0 2026-10-19) ──────────────────
// Applied to EVERY classify() result (heuristic, high-confidence, AI-merged):
//   • an explicit revocation in any language is an opt-out (it already reaches
//     compliance_flag through matchMultilingualOptOut; re-asserted here so the
//     AI-merge path can never lose it);
//   • a phone-IDENTITY wrong number in another language ("número equivocado",
//     "move nimewo", "打错了") takes the EXISTING wrong-number route when the
//     classifier had nothing stronger (never an opt-out, never global);
//   • FAIL-SAFE: a stop / remove / contact-negation family token in a
//     non-English message with no confident family is a PRECAUTIONARY HOLD —
//     no reply, every pending send held, a contact-wide
//     automation_suppressions precautionary_no_contact row written by the
//     inbound path, and the operator lane (suppression candidate) until a
//     person decides. Never "unclear and contactable".
// A stop of something that is not communication ("pare de llorar") vetoes the
// fail-safe; insults stay insults (only revocation language is read here).
const WRONG_NUMBER_OVERRIDABLE_INTENTS = new Set(["unclear", "not_interested", "acknowledgement", "reaction_only", "who_is_this"]);
const PRECAUTION_EXEMPT_INTENTS = new Set(["opt_out", "wrong_number"]);

export const PRECAUTIONARY_HOLD_DECISION = Object.freeze({
  auto_reply_allowed: false,
  queue_action: "hold_pending_sends",
  suppression_action: "suppression_candidate",
  suppression_candidate: true,
  precautionary_hold: true,
  precautionary_hold_type: "precautionary_no_contact",
  human_review_required: true,
  operator_escalation: true,
  escalation_policy: "operator_exception",
  review_reason: "possible_opt_out_unconfirmed",
  risk_level: "high",
});

const uniqStrings = (values = []) => [...new Set(values.filter(Boolean))];

export function applyContactRevocationSafety(result, text) {
  if (!result || typeof result !== "object") return result;
  const body = cleanMessage(text);
  if (!body) return result;
  if (result.compliance_flag === "stop_texting" || result.primary_intent === "opt_out") return result;
  const analysis = analyzeContactRevocation(body);
  const other_action = classifyStopScope(body) === STOP_SCOPE.OTHER_ACTION;
  const audit = (hit) => ({ family: hit.family, language: hit.language, rule_id: hit.rule_id, version: hit.version });

  if (analysis.opt_out) {
    const next = {
      ...result,
      primary_intent: "opt_out",
      detected_intent: "opt_out",
      compliance_flag: "stop_texting",
      objection: null,
      confidence: 0.99,
      matched_rule_ids: uniqStrings([...(result.matched_rule_ids || []), analysis.opt_out.rule_id]),
      multilingual_contact_revocation: audit(analysis.opt_out),
    };
    next.automation_decision = deriveAutomationDecision(next);
    if (next.seller_state) next.seller_state = { ...next.seller_state, next_best_action: "stop_all_outreach" };
    return next;
  }

  if (analysis.wrong_number && WRONG_NUMBER_OVERRIDABLE_INTENTS.has(String(result.primary_intent || "unclear"))) {
    const next = {
      ...result,
      primary_intent: "wrong_number",
      detected_intent: "wrong_number",
      secondary_intent: result.primary_intent && result.primary_intent !== "unclear" ? result.primary_intent : result.secondary_intent ?? null,
      confidence: Math.max(Number(result.confidence) || 0, 0.9),
      matched_rule_ids: uniqStrings([...(result.matched_rule_ids || []), analysis.wrong_number.rule_id]),
      multilingual_contact_revocation: audit(analysis.wrong_number),
    };
    next.automation_decision = deriveAutomationDecision(next);
    if (next.seller_state) next.seller_state = { ...next.seller_state, next_best_action: "update_contact_and_archive" };
    return next;
  }

  if (analysis.possible_opt_out && !other_action && !PRECAUTION_EXEMPT_INTENTS.has(String(result.primary_intent || ""))) {
    return {
      ...result,
      matched_rule_ids: uniqStrings([...(result.matched_rule_ids || []), analysis.possible_opt_out.rule_id]),
      ambiguity_flags: uniqStrings([...(result.ambiguity_flags || []), "possible_opt_out_unconfirmed"]),
      possible_opt_out: { ...audit(analysis.possible_opt_out), token: analysis.possible_opt_out.token },
      multilingual_contact_revocation: audit(analysis.possible_opt_out),
      automation_decision: { ...PRECAUTIONARY_HOLD_DECISION },
    };
  }
  return result;
}

/**
 * rc-8.5.21 v3: "No, I'm good with the amount you proposed" ACCEPTS our proposal (conversation-ai/acceptance.js);
 * it is never the "I'm good" decline. Recognized as positive engagement routed to a PERSON (verify the actual
 * offer, the property and the authority; no automatic acceptance, no contract). A stop / opt-out is untouched.
 */
export function rescopeAcceptanceOfProposal(text, result) {
  if (!result || typeof result !== "object") return result;
  if (result.compliance_flag === "stop_texting" || result.primary_intent === "opt_out") return result;
  if (!acceptsOurProposal(text)) return result;
  const next = {
    ...result,
    primary_intent: "seller_interested",
    detected_intent: "seller_interested",
    secondary_intent: result.primary_intent && result.primary_intent !== "seller_interested" ? result.primary_intent : result.secondary_intent ?? null,
    objection: result.objection === "not_interested" ? null : result.objection,
    acceptance_candidate: true,
    matched_rule_ids: uniqStrings([...(result.matched_rule_ids || []), "acceptance_of_our_proposal"]),
  };
  next.automation_decision = { ...(deriveAutomationDecision(next) || {}), auto_reply_allowed: false, queue_action: "none", suppression_action: "none", human_review_required: true, review_reason: "acceptance_of_our_proposal_verify_offer_property_authority", risk_level: "high" };
  return next;
}

export async function classify(message, brain_item = null, options = {}) {
  const result = rescopeAcceptanceOfProposal(cleanMessage(message), await classifyCore(message, brain_item, options));
  return applyContactRevocationSafety(result, message);
}

async function classifyCore(message, brain_item = null, options = {}) {
  // A whole-message slang yes ("Yeppers", "yessir!", "Yuppers 👍") is
  // classified as "yes" (affirmative-slang.js); every other text is unchanged.
  const text = canonicalizeAffirmativeSlang(cleanMessage(message));
  const heuristicOnly = options?.heuristicOnly === true;
  const conversation_context =
    options?.conversation_context ?? options?.context ?? null;

  if (!text) {
    const automation_decision = deriveAutomationDecision({
      primary_intent: "unclear",
      confidence: 0.50,
    });
    return {
      language:        "English",
      reply_sentiment: "neutral",
      primary_intent:  "unclear",
      secondary_intent: null,
      objection:       null,
      emotion:         "guarded",
      stage_hint:      "Ownership",
      compliance_flag: null,
      positive_signals: [],
      confidence:      0.50,
      confidence_calibrated: false,
      motivation_score: 50,
      seller_state:    null,
      source:          "heuristic",
      notes:           "",
      detected_intent: "unclear",
      automation_decision,
      context_status: conversation_context
        ? validateConversationContext(conversation_context).context_status
        : "unavailable",
      matched_rule_ids: [],
      suppressed_rule_ids: [],
      classifier_version: CLASSIFY_VERSION,
    };
  }

  const heuristic = rescopeDirectNoWithoutContext(text, rescopeOwnerButNotSelling(text, rescopeWrittenOwnershipDenial(text, classifyHeuristic(text, brain_item, {
    conversation_context,
  }))), conversation_context);

  if (heuristicOnly) {
    const final_motivation = estimateMotivationScore(heuristic);
    const automation_decision = deriveAutomationDecision(heuristic);
    return {
      ...heuristic,
      motivation_score: final_motivation,
      seller_state: computeSellerState({ message: text, ...heuristic, motivation_score: final_motivation }),
      source: "heuristic",
      notes: "",
      detected_intent: heuristic.primary_intent,
      automation_decision,
    };
  }

  // Compliance is absolute: a deterministic opt-out (the compliance flag OR the terminal opt-out intent)
  // is final — the model is never consulted, so it can never re-label it (rc-8.5.21 v3)
  if (heuristic.compliance_flag === "stop_texting" || heuristic.primary_intent === "opt_out") {
    const final_motivation = estimateMotivationScore(heuristic);
    const automation_decision = deriveAutomationDecision(heuristic);
    return {
      ...heuristic,
      motivation_score: final_motivation,
      seller_state: computeSellerState({ message: text, ...heuristic, motivation_score: final_motivation }),
      source: "heuristic",
      notes:  "",
      detected_intent: heuristic.primary_intent,
      automation_decision,
    };
  }

  // High-confidence heuristic
  if (heuristic.confidence >= AI_CONFIDENCE_THRESHOLD) {
    const final_motivation = estimateMotivationScore(heuristic);
    const automation_decision = deriveAutomationDecision(heuristic);
    return {
      ...heuristic,
      motivation_score: final_motivation,
      seller_state: computeSellerState({ message: text, ...heuristic, motivation_score: final_motivation }),
      source: "heuristic",
      notes:  "",
      detected_intent: heuristic.primary_intent,
      automation_decision,
    };
  }

  // AI assist
  const ai_result = await aiAssistClassification({
    message:          text,
    heuristic_result: heuristic,
  });

  if (!ai_result) {
    const final_motivation = estimateMotivationScore(heuristic);
    const automation_decision = deriveAutomationDecision(heuristic);
    return {
      ...heuristic,
      motivation_score: final_motivation,
      seller_state: computeSellerState({ message: text, ...heuristic, motivation_score: final_motivation }),
      source: "heuristic",
      notes:  "ai_assist_failed",
      detected_intent: heuristic.primary_intent,
      automation_decision,
    };
  }

  // Deterministic rules run BEFORE and REGARDLESS of the model: an explicit opt-out returned above
  // (and is re-asserted by applyContactRevocationSafety). The model may only ADD a stop, never clear
  // one or set any other compliance flag (rc-8.5.21-v3fix P0-C), and it can never turn a deterministic
  // channel preference into a suppression (rc-8.5.21-optout 38d808c2).
  const final_compliance = heuristic.compliance_flag ?? (isChannelPreferenceOnly(text) ? null : (ai_result.compliance_flag === "stop_texting" ? "stop_texting" : null));
  const final_intents = resolveIntents(text, {
    compliance_flag: final_compliance,
    stop_other_action: classifyStopScope(text) === STOP_SCOPE.OTHER_ACTION,
    objection: ai_result.objection,
    positive_signals: ai_result.positive_signals,
  });

  const merged = {
    language:         ai_result.language,
    primary_intent:   final_intents.primary_intent,
    secondary_intent: final_intents.secondary_intent,
    objection:        ai_result.objection,
    emotion:          ai_result.emotion,
    stage_hint:       ai_result.stage_hint,
    compliance_flag:  final_compliance,
    positive_signals: ai_result.positive_signals,
    confidence:       ai_result.confidence,
  };

  const final_motivation = estimateMotivationScore(merged);
  const automation_decision = deriveAutomationDecision(merged);

  return {
    ...merged,
    motivation_score: final_motivation,
    seller_state: computeSellerState({ message: text, ...merged, motivation_score: final_motivation }),
    source: "ai",
    notes:  ai_result.notes ?? "",
    detected_intent: merged.primary_intent,
    automation_decision,
  };
}

export default classify;
