// ─── extract-seller-facts.js ─────────────────────────────────────────────────
// Deterministic, evidence-backed structured-fact extraction for seller
// conversations. This is NOT a classifier — classify.js remains the only
// production intent classifier. This module converts explicit message
// evidence into typed facts with provenance so downstream consumers (the
// stage-transition resolver, deal persistence, Workflow Studio) never act on
// a fact that cannot be traced to the exact words that produced it.
//
// Design rules (activation-readiness spec):
//   • Facts come from explicit evidence only — weak evidence extracts nothing.
//     "The house has a roof" is a feature, not a defect. "I work nights" is a
//     schedule, not property work. "That offer could work" is not a repair.
//   • Every fact carries: normalized value, confidence, source message id,
//     exact evidence text, evidence position, timestamp, extractor version,
//     needs_review flag and (where applicable) a conflict flag.
//   • Authority is claim-tracking, never verification: authority_verified is
//     false unless an external authoritative event says otherwise. "I own it"
//     confirms an ownership claim, not sole signing authority.
//   • Monetary understanding is delegated to monetary-understanding.js (the
//     existing production module) — no second price parser.

import {
  MONETARY_KINDS,
  extractMonetaryMentions,
  resolveAskingPriceSignal,
} from "@/lib/domain/seller-flow/monetary-understanding.js";
// Projection detection is shared with the V2 discovery extractor so "should
// rent for 1800" is recognised as a future claim in exactly one place.
import { extractProjectedRent } from "@/lib/domain/seller-flow/discovery-facts.js";
// Estate/probate/heirship patterns come from the canonical production contract
// engine so there is exactly ONE probate taxonomy in the codebase.
import {
  AUTHORITY_TYPE,
  OWNERSHIP_STRUCTURE,
  detectAuthority,
  detectHeirship,
  detectProbate,
} from "@/lib/domain/seller-flow/stage6-seller-contract-engine.js";

export const SELLER_FACT_EXTRACTOR_VERSION = "seller_fact_extractor_v1";

function clean(value) {
  return String(value ?? "").trim();
}

function lower(value) {
  return clean(value).toLowerCase();
}

/**
 * Find the first regex match and return {text, index} evidence, scanning the
 * original (case-preserved) message so evidence_text is the seller's words.
 */
function findEvidence(message, regex) {
  const match = regex.exec(message);
  if (!match) return null;
  return { text: match[0].trim(), index: match.index };
}

function fact(value, { confidence, evidence, sourceMessageId, now, needsReview = false, conflict = false }) {
  return {
    value,
    confidence,
    source_message_id: sourceMessageId || null,
    evidence_text: evidence?.text || null,
    evidence_index: Number.isInteger(evidence?.index) ? evidence.index : null,
    extracted_at: now,
    extractor_version: SELLER_FACT_EXTRACTOR_VERSION,
    needs_review: Boolean(needsReview),
    conflict: Boolean(conflict),
  };
}

// ── Repairs / condition ──────────────────────────────────────────────────────
// A repair item extracts only when a component co-occurs with defect language
// in the same clause. Component mention alone ("has a roof and two bathrooms")
// must extract nothing.

const REPAIR_COMPONENTS = [
  { key: "roof", re: /\broof|techo\b/i },
  { key: "hvac", re: /\bhvac|furnace|a\/?c\b|air condition|heater|heating|calefacci[oó]n|aire acondicionado/i },
  { key: "plumbing", re: /\bplumbing|pipes?|water heater|plomer[ií]a|tuber[ií]a/i },
  { key: "electrical", re: /\belectric(al|ity)?|wiring|panel|el[eé]ctric/i },
  { key: "foundation", re: /\bfoundation|cimientos?|slab\b/i },
  { key: "water_damage_mold", re: /\bmold|mildew|water damage|flood(ed|ing)?|moho|inundaci[oó]n/i },
  { key: "windows", re: /\bwindows?|ventanas?\b/i },
  { key: "flooring", re: /\bfloor(s|ing)?|carpet|pisos?\b/i },
  { key: "kitchen_bath", re: /\bkitchen|bathrooms?|ba[nñ]os?|cocina\b/i },
  { key: "fire_damage", re: /\bfire damage|burned|quemad/i },
  { key: "termites", re: /\btermites?|termitas?\b/i },
  { key: "sewer_septic", re: /\bsewer|septic|drenaje\b/i },
];

const DEFECT_CUE_RE =
  /\bleak(s|ing|y|ed)?|broken?|busted|fail(s|ed|ing)?|doesn'?t work|not working|needs? (a |to be |some )?(repair|replac|fix|work|updat|remodel)|needs? new|cracked|crack(s|ing)?|damaged?|rotted|rotten|outdated|falling apart|caving|hole in|issues? with|problems? with|bad shape|rough shape|old and|gotea(ndo)?|da[nñ]ad[oa]|rot[oa]\b|necesita (reparaci|arreglo|cambi)|fugas?\b|se est[aá] cayendo/i;

const MAJOR_SEVERITY_COMPONENTS = new Set([
  "foundation",
  "fire_damage",
  "water_damage_mold",
  "sewer_septic",
  "termites",
]);

const MAJOR_SEVERITY_CUE_RE =
  /\bneeds? (a )?new roof|roof.{0,24}replac|replac.{0,18}roof|full (rehab|remodel|gut)|gut(ted)?\b|complete remodel|down to the studs|condemned|uninhabitable|no habitable/i;

const NO_REPAIRS_RE =
  /\bno repairs?( needed| necessary)?\b|doesn'?t need (any )?(repairs?|work|anything)|nothing (needs|wrong)|move[- ]?in ready|turn[- ]?key\b|(great|good|excellent|perfect|mint) (shape|condition)|well maintained|fully (renovated|remodeled|updated)|recently (renovated|remodeled|updated)|no necesita (reparaciones|arreglos|nada)|(buenas?|excelentes?) condiciones|todo est[aá] bien|reci[eé]n remodelad/i;

// Guard: "I work nights", "that could work", "work with you" must never read
// as property work. Defect matching runs per-clause against property context.
function splitClauses(message) {
  return String(message || "")
    .split(/(?<=[.!?;])\s+|,\s+(?=\w)/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function extractRepairs(message, base) {
  const items = [];
  for (const clause of splitClauses(message)) {
    if (!DEFECT_CUE_RE.test(clause)) continue;
    for (const component of REPAIR_COMPONENTS) {
      if (!component.re.test(clause)) continue;
      const severity =
        MAJOR_SEVERITY_COMPONENTS.has(component.key) || MAJOR_SEVERITY_CUE_RE.test(clause)
          ? "major"
          : "standard";
      items.push({
        item: component.key,
        severity,
        evidence_text: clause,
      });
    }
    // Defect language with no named component ("needs a lot of work") is a
    // general condition disclosure, not an itemized repair.
    if (!items.length && /\bneeds? (a lot of |some |major |mucho )?(work|repairs?|trabajo|reparaciones)\b/i.test(clause) && !/\bi work|we work|trabajo (en|de) (noche|d[ií]a)/i.test(clause)) {
      items.push({ item: "general", severity: "standard", evidence_text: clause });
    }
  }
  if (!items.length) return null;
  const severity = items.some((i) => i.severity === "major") ? "major" : "standard";
  const evidence = { text: items[0].evidence_text, index: message.indexOf(items[0].evidence_text) };
  return fact(
    { repairs_needed: true, items, severity },
    { ...base, confidence: 0.85, evidence }
  );
}

function extractCondition(message, base) {
  const noRepairs = findEvidence(message, new RegExp(NO_REPAIRS_RE.source, "i"));
  if (noRepairs) {
    return fact(
      { condition_level: "good", repairs_needed: false, seller_words: noRepairs.text },
      { ...base, confidence: 0.85, evidence: noRepairs }
    );
  }
  return null;
}

// ── Timeline ─────────────────────────────────────────────────────────────────

const TIMELINE_RULES = [
  { urgency: "immediate", re: /\basap\b|right away|immediately|as soon as possible|this week|yesterday if|lo antes posible|inmediatamente|cuanto antes|esta semana/i },
  { urgency: "soon", re: /\bthis month|within (a|one|two|\d+) (month|months|weeks?)|next month|(30|60|90) days|in a (few|couple) (of )?(weeks?|months?)|este mes|pr[oó]ximo mes|en unos meses/i },
  { urgency: "flexible", re: /\bno (rush|hurry)|whenever|not in a hurry|flexible on timing|sin prisa|no hay prisa/i },
  { urgency: "long_term", re: /\bnext year|in a year|not (until|for) (a year|next)|maybe (next|in the) (year|spring|summer|fall|winter)|after the holidays|after the first of the year|later (this|in the) year|next (spring|summer|fall|winter)|el pr[oó]ximo a[nñ]o|despu[eé]s de las fiestas/i },
];

function extractTimeline(message, base) {
  for (const rule of TIMELINE_RULES) {
    const evidence = findEvidence(message, new RegExp(rule.re.source, "i"));
    if (evidence) {
      return fact({ urgency: rule.urgency, raw: evidence.text }, { ...base, confidence: 0.8, evidence });
    }
  }
  return null;
}

// ── Occupancy ────────────────────────────────────────────────────────────────

const OCCUPANCY_RULES = [
  // "tenanted" / "both units are occupied" were absent: the intent classifier
  // read them but the FACT never got set, so the multifamily flow could not
  // advance to rents. Live case 2026-09-10, +13058426269, "Both units are
  // tenanted", which produced no occupancy fact at all.
  { status: "tenant_occupied", re: /\btenants? (live|living|there|in it|occup)|renters? (live|living|in it)|it'?s rented|i rent it out|rented out|(?:fully|currently|all) occupied|occupied with|active lease|under lease|\btenant(?:ed|ted)\b|(?:both|all|the two|two|three|four)\s+(?:units?|sides?|apartments?|doors?)\s+(?:are|is)?\s*(?:currently\s+)?(?:occupied|rented|tenanted|leased)|inquilinos?\b|est[aá] rentad|arrendatario/i },
  { status: "vacant", re: /\bvacant|empty|no one (lives|living)|nobody (lives|living)|sitting empty|boarded( |-)?up|desocupad|vac[ií]a|nadie vive/i },
  { status: "owner_occupied", re: /\b(i|we) live (in|there|here)|my primary (home|residence)|owner[- ]occupied|vivo (aqu[ií]|ah[ií]|en la casa)|vivimos (aqu[ií]|ah[ií])/i },
];

function extractOccupancy(message, base) {
  for (const rule of OCCUPANCY_RULES) {
    const evidence = findEvidence(message, new RegExp(rule.re.source, "i"));
    if (evidence) {
      return fact({ occupancy_status: rule.status }, { ...base, confidence: 0.85, evidence });
    }
  }
  return null;
}

// ── Rents and unit count (multifamily) ──────────────────────────────────────
//
// The parsing already existed (extractRentSignals, monetary-understanding) but
// nothing carried the result into the flat fact store that
// evaluateUnderwritingSufficiency reads, so a seller could answer "they bring
// in 3200" and the number had no durable consequence. These extractors close
// that gap. They record what the SELLER SAID, with seller_reported provenance;
// the canonical property record remains authoritative for unit_count.
//
// TOTAL vs PER-UNIT is preserved as two different facts and never collapsed:
// "1500 each" on a triplex is not the same statement as "1500 total", and
// throwing away which one was said would make the derived total unfalsifiable.

const UNIT_WORD_NUMBERS = Object.freeze({
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8,
  nine: 9, ten: 10, eleven: 11, twelve: 12,
  dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8,
});

const PLEX_UNIT_COUNTS = Object.freeze({
  duplex: 2, triplex: 3, fourplex: 4, quadplex: 4, quad: 4, "4plex": 4, "3plex": 3, "2plex": 2,
});

function parseUnitWord(token) {
  const key = String(token ?? "").trim().toLowerCase();
  if (!key) return null;
  if (UNIT_WORD_NUMBERS[key] !== undefined) return UNIT_WORD_NUMBERS[key];
  const n = Number(key);
  return Number.isFinite(n) ? n : null;
}

/**
 * The seller stating how many units the building has. Recorded as
 * `reported_units_count` -- deliberately NOT `unit_count`, which belongs to the
 * property record. A conflict between the two is resolved downstream, never by
 * silently overwriting canonical data here.
 */
/**
 * NEGATION GUARD (2026-09-10). The plex detector matched anywhere in a message,
 * so real production sellers writing "This is not a duplex. It is a house." had
 * two units recorded against their property. At least six such messages already
 * exist in message_events. A count stated in order to DENY it is not a count.
 */
const UNIT_NEGATION_RE =
  /\b(?:not|isn'?t|is not|ain'?t|no|never)\b[^.!?]{0,24}\b(?:duplex|triplex|fourplex|quadplex|quad|[234]plex|units?)\b|\b(?:duplex|triplex|fourplex|quadplex|[234]plex)\b[^.!?]{0,12}\b(?:no|not)\b/i;

function messageNegatesUnits(message) {
  return UNIT_NEGATION_RE.test(String(message ?? ""));
}

function extractReportedUnitCount(message, base) {
  // A denied unit count must never be recorded as an observation.
  if (messageNegatesUnits(message)) return null;
  const plexEvidence = findEvidence(
    message,
    /\b(duplex|triplex|fourplex|quadplex|quad|[234]plex)\b/i
  );
  if (plexEvidence) {
    const word = String(plexEvidence.text || "").trim().toLowerCase();
    const units = PLEX_UNIT_COUNTS[word] ?? null;
    if (units) {
      return fact(
        { reported_units_count: units },
        { ...base, confidence: 0.85, evidence: plexEvidence }
      );
    }
  }

  // "both units are tenanted" states a unit count of exactly 2. It was scoring
  // no unit count at all, so a duplex owner answering the occupancy question
  // never confirmed the unit count the underwriting needs.
  // Live case 2026-09-10, +13058426269, 2005 NW 93rd Ter Miami.
  const bothEvidence = findEvidence(
    message,
    /\b(?:both|the\s+two|los\s+dos|ambas?)\s+(?:units?|apartments?|apts?|doors?|sides?|unidades?)\b/i
  );
  if (bothEvidence) {
    return fact(
      { reported_units_count: 2 },
      { ...base, confidence: 0.8, evidence: bothEvidence }
    );
  }

  const countEvidence = findEvidence(
    message,
    /\b(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|dos|tres|cuatro|cinco|seis|siete|ocho)\s*(?:total\s+)?(?:units?|apartments?|apts?|doors?|unidades?)\b/i
  );
  if (countEvidence) {
    const match = /\b(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|dos|tres|cuatro|cinco|seis|siete|ocho)\b/i.exec(
      countEvidence.text
    );
    const units = match ? parseUnitWord(match[1]) : null;
    // A "unit" count above 50 from free text is far more likely a misread than
    // a real building on this list; refuse rather than record a wild number.
    if (units !== null && units >= 1 && units <= 50) {
      return fact(
        { reported_units_count: units },
        { ...base, confidence: 0.8, evidence: countEvidence }
      );
    }
  }
  return null;
}

const RENT_TOTAL_RE =
  /(?:gross rents?|rent roll|total rents?|rents? total|bringing in|brings in|bring in|collect(?:ing|s)?|in total|total)[^\d$]{0,20}\$?\s*([\d,]{3,8})|\$?\s*([\d,]{3,8})\s*(?:a month |per month |monthly )?(?:total|in total|all together|altogether|combined)/i;

// A BARE AMOUNT WITH A MONTHLY CADENCE IS A RENT. RENT_TOTAL_RE requires a
// keyword ("gross rents", "bringing in", "total"), so the single most natural
// answer to "what are the current monthly rents?" -- "$4100.00 per Month" --
// matched nothing at all and the seller's answer to our own question was lost.
// Live case 2026-09-10, +19549807015, 935 NW 20th St #1-2 Fort Lauderdale.
// The amount is also allowed a cents suffix, which "$4100.00" has and the
// keyword patterns silently truncated.
const RENT_MONTHLY_CADENCE_RE =
  /\$?\s*([\d,]{3,8})(?:\.\d{2})?\s*(?:\/\s*mo\b|per\s*mo\b|per\s+month|a\s+month|each\s+month|monthly|al\s+mes|por\s+mes)/i;

// "monthly rent is 1450", "the rent is $1,450"
const RENT_IS_RE =
  /\b(?:monthly\s+)?rents?\s*(?:is|are|of|:|=|runs?|comes?\s+to)\s*\$?\s*([\d,]{3,8})(?:\.\d{2})?/i;

const RENT_PER_UNIT_RE =
  /(?:each|apiece|a piece|per unit|a unit|per door|a door|each unit|every unit|por unidad|cada uno|cada una)[^\d$]{0,20}\$?\s*([\d,]{3,6})|\$?\s*([\d,]{3,6})\s*(?:a month |per month |monthly )?(?:each|apiece|a piece|per unit|a unit|per door|por unidad|cada uno)/i;

function firstNumberFromMatch(match) {
  if (!match) return null;
  const raw = match[1] ?? match[2] ?? null;
  if (raw === null) return null;
  const n = Number(String(raw).replace(/,/g, ""));
  // Monthly residential rent outside this band is a parse error, not a rent.
  return Number.isFinite(n) && n >= 100 && n <= 100000 ? n : null;
}

/**
 * Seller-stated rent. Emits the TOTAL and the PER-UNIT figure as separate
 * facts, plus the individual per-unit amounts when the seller enumerates them
 * ("unit 1 is 1200, unit 2 is 1350"). Never fabricates a figure for a unit the
 * seller did not price -- a vacant third unit stays absent, and completeness is
 * reported rather than guessed.
 */
/**
 * Human-readable rent summary. This is the key `evaluateUnderwritingSufficiency`
 * already reads (`facts.rents_summary`) to decide whether a 5-plus property
 * still owes us a rent roll, so it must be a non-empty scalar whenever any rent
 * fact was captured -- and empty when none was, so the requirement still binds.
 * Completeness is stated, never implied: a partially-priced building says so.
 */
function summarizeRentFacts(value = {}) {
  const parts = [];
  if (value.monthly_gross_rent !== undefined) {
    parts.push(`total ${value.monthly_gross_rent}/mo`);
  }
  if (value.average_monthly_unit_rent !== undefined) {
    parts.push(`${value.average_monthly_unit_rent}/mo per unit`);
  }
  if (Array.isArray(value.reported_unit_rents) && value.reported_unit_rents.length) {
    parts.push(`units: ${value.reported_unit_rents.join(", ")}`);
  }
  if (!parts.length) return null;
  return `seller reported ${parts.join("; ")}`;
}

function extractRents(message, base) {
  const totalEvidence = findEvidence(message, RENT_TOTAL_RE);
  const perUnitEvidence = findEvidence(message, RENT_PER_UNIT_RE);

  // Per-unit phrasing wins over a bare monthly cadence: "1500 each per month"
  // is a per-unit rent, not a gross. Checked first so the cadence pattern cannot
  // claim the same number as a total.
  const average_monthly_unit_rent = firstNumberFromMatch(RENT_PER_UNIT_RE.exec(message));
  let monthly_gross_rent = firstNumberFromMatch(RENT_TOTAL_RE.exec(message));
  if (monthly_gross_rent === null && average_monthly_unit_rent === null) {
    monthly_gross_rent =
      firstNumberFromMatch(RENT_IS_RE.exec(message)) ??
      firstNumberFromMatch(RENT_MONTHLY_CADENCE_RE.exec(message));
  }

  // Enumerated per-unit rents, two shapes:
  //   (a) explicitly labelled -- "unit 1 is 1200, unit 2 is 1350"
  //   (b) a bare list inside a sentence that already names rent -- "rents are
  //       1200 and 1350"
  // Shape (a) needs no rent keyword, because "unit N is <amount>" is already
  // unambiguous. Shape (b) requires one, so a list of unrelated numbers is
  // never mistaken for a rent roll. Neither shape invents a figure for a unit
  // the seller did not price: "the third one is vacant" contributes nothing.
  let reported_unit_rents = [];
  const labelled = [
    ...String(message).matchAll(
      // Unit labels are numeric OR alphabetic in the field ("Unit 1", "Unit
      // A", "Apt B"), and the connector may be a payment verb ("Unit A pays
      // 1200"). Restricting to `unit \d` silently dropped the entire rent roll
      // of any duplex whose seller labels units by letter.
      /\b(?:unit|apt|apartment)\s*#?\s*(?:\d{1,2}|[a-z])\b\s*(?:is|at|pays?|paying|rents?\s+for|rented\s+at|=|\-|:)?\s*\$?\s*([\d,]{3,6})/gi
    ),
  ]
    .map((m) => Number(String(m[1]).replace(/,/g, "")))
    .filter((n) => Number.isFinite(n) && n >= 100 && n <= 100000);

  if (labelled.length >= 1) {
    reported_unit_rents = labelled;
  } else if (
    /\brent|renting|tenant|lease|bring(?:s|ing)? in|collect/i.test(message) ||
    /\bper\s+month|a\s+month|monthly|\/\s*mo\b/i.test(message)
  ) {
    // The bare list used to be `message.match(/\$?\s*\b\d{3,5}\b/g)`, which
    // took EVERY 3-5 digit run once any rent word appeared anywhere in the
    // sentence. Two defects followed, both of which put a wrong number into
    // underwriting rather than merely missing one:
    //
    //   "It's rented for 1800 and I want 250"  -> rents [1800, 250]
    //   "$1,400 month-to-month and I'd take 220" -> rents [400, 220]
    //
    // The asking price was absorbed into the rent roll, and `\b\d{3,5}\b`
    // matched the "400" inside "1,400" because the comma is a word boundary.
    //
    // Both are already solved one layer down: extractMonetaryMentions()
    // tokenizes with separators intact and classifies each amount. So the list
    // is now built from CLASSIFIED mentions, keeping only kinds that can
    // actually be rent. That is a reuse of the canonical parser, not a second
    // one, and it means a new price phrasing improves this automatically.
    const PRICE_KINDS = new Set([
      MONETARY_KINDS.ASKING_PRICE,
      MONETARY_KINDS.COUNTER_OFFER,
      MONETARY_KINDS.MINIMUM_PRICE,
      MONETARY_KINDS.MAXIMUM_PRICE,
      MONETARY_KINDS.NET_REQUIREMENT,
      MONETARY_KINDS.MORTGAGE_PAYOFF,
      MONETARY_KINDS.PER_UNIT_PRICE,
      MONETARY_KINDS.PACKAGE_PRICE,
      MONETARY_KINDS.REPAIR_AMOUNT,
      MONETARY_KINDS.TAX_AMOUNT,
      MONETARY_KINDS.EARNEST_MONEY,
      MONETARY_KINDS.CLOSING_COST_TERM,
    ]);

    // A projected figure ("should rent for 1800") is a claim about a future
    // state. It is captured separately by the discovery extractor and must
    // never enter the current rent roll, or speculation reaches NOI.
    const projected = extractProjectedRent(message);
    const projectedValue = projected?.seller_projected_rent ?? null;

    let mentions = [];
    try {
      const parsed = extractMonetaryMentions(message);
      mentions = Array.isArray(parsed) ? parsed : (parsed?.mentions ?? []);
    } catch {
      // A parser failure must not silently produce a WRONG rent roll; it
      // produces none, and the rent objective simply stays unresolved.
      mentions = [];
    }

    reported_unit_rents = mentions
      .filter((m) => !PRICE_KINDS.has(m?.kind))
      .map((m) => Number(m?.value))
      .filter((n) => Number.isFinite(n) && n >= 100 && n <= 100000)
      .filter((n) => projectedValue === null || n !== projectedValue);

    if (reported_unit_rents.length < 2) reported_unit_rents = [];
  }

  if (
    monthly_gross_rent === null &&
    average_monthly_unit_rent === null &&
    reported_unit_rents.length === 0
  ) {
    return null;
  }

  const value = {};
  if (monthly_gross_rent !== null) value.monthly_gross_rent = monthly_gross_rent;
  if (average_monthly_unit_rent !== null) {
    value.average_monthly_unit_rent = average_monthly_unit_rent;
  }
  if (reported_unit_rents.length > 0) value.reported_unit_rents = reported_unit_rents;
  value.rent_basis =
    monthly_gross_rent !== null && average_monthly_unit_rent === null
      ? "total"
      : average_monthly_unit_rent !== null && monthly_gross_rent === null
        ? "per_unit"
        : monthly_gross_rent !== null && average_monthly_unit_rent !== null
          ? "mixed"
          : "enumerated";

  return fact(value, {
    ...base,
    confidence: 0.8,
    evidence: totalEvidence || perUnitEvidence || findEvidence(message, /\brents?\b/i),
  });
}

// ── Listing / agent involvement ──────────────────────────────────────────────

const LISTING_RULES = [
  {
    status: "listed_with_agent",
    re: /\blisted with (an? |my |our )?(agent|realtor|broker)|(?:it'?s|it is|i have it|we have it|already)\s+listed\b|on the (mls|market)|my (realtor|agent|broker) (has|is|listed)|est[aá] listada|con un agente/i,
  },
  { status: "agent_involved", re: /\btalk to my (agent|realtor|broker)|my (agent|realtor|broker) (handles|will)|through my (agent|realtor)|habla con mi agente/i },
  { status: "fsbo", re: /\bfor sale by owner|selling it (myself|ourselves)|no agent|sin agente|la vendo yo/i },
];

function extractListingStatus(message, base) {
  for (const rule of LISTING_RULES) {
    const evidence = findEvidence(message, new RegExp(rule.re.source, "i"));
    if (evidence) {
      return fact({ listing_status: rule.status }, { ...base, confidence: 0.85, evidence });
    }
  }
  return null;
}

// ── Offer interest ───────────────────────────────────────────────────────────

const OFFER_INTEREST_RE =
  /\bmake (me|us) an offer|what('?s| is) your offer|send (me |us )?(an|the|your) offer|what (would|will|can) you (pay|offer|give)|how much (would|will|can) you (pay|offer|give)|i'?d (listen to|consider|entertain) an offer|open to (an offer|offers|hearing)|h[aá]game una oferta|cu[aá]nto (me )?(ofrece|dar[ií]a|pagar[ií]a)/i;

function extractOfferInterest(message, base) {
  const evidence = findEvidence(message, new RegExp(OFFER_INTEREST_RE.source, "i"));
  if (!evidence) return null;
  return fact({ wants_offer: true }, { ...base, confidence: 0.9, evidence });
}

// ── Seller interest (explicit / conditional sale language) ───────────────────
// Evidence layer only. Bare hedges ("maybe", "possibly") without a sell/offer
// frame are intentionally not interest — they stay unknown.
// Explicit negation always wins: never project durable positive interest from
// "I don't want to sell" / "never want to sell" / "wouldn't consider selling".

const NEGATED_SELL_INTEREST_RE =
  /\b(?:(?:do\s*n'?t|don'?t|do not|never|not)\s+(?:want|looking|willing)\s+to\s+sell|(?:do\s*n'?t|don'?t|do not|never|not)\s+(?:want\s+to\s+)?(?:consider|considering)\s+selling|wouldn'?t\s+(?:want\s+to\s+sell|consider\s+selling)|(?:i'?m|i\s+am|we\s+are|we'?re)\s+not\s+(?:looking\s+to\s+sell|considering\s+selling|interested\s+in\s+selling)|not\s+interested\s+in\s+selling|never\s+(?:want\s+to\s+sell|consider\s+selling)|am\s+not\s+considering\s+selling)\b/i;

const SELLER_INTEREST_RULES = [
  {
    interest: "interested",
    re: /\b(?<!not\s+|no\s+)(?:want to sell|looking to sell|ready to sell|willing to sell|interested in selling|considering selling|would consider selling|i would sell|i'?d sell|i'?m interested|im interested)\b/i,
  },
  {
    // Conditional / latent interest — requires sell, offer, or price frame.
    interest: "conditional",
    re: /\b(?:(?:i|we)\s+)?(?:might|may|could)\s+(?:sell|be\s+interested)|(?:i'?d|i\s+would|we\s+would|i'?ll|i\s+will)\s+consider\s+(?:selling|it)|(?:maybe|possibly)\s+(?:i|we|i'?d)\s+(?:would\s+)?(?:sell|consider)|for\s+the\s+right\s+price|if\s+the\s+(?:price|offer)\s+is\s+right|depends\s+on\s+(?:the\s+)?(?:price|offer|how\s+much)|open\s+to\s+(?:selling|an\s+offer|offers)|could\s+be\s+interested\b/i,
  },
];

function extractSellerInterest(message, base) {
  // Deterministic negation guard — rule order beats lookbehind edge cases
  // ("don't" / "never" / "wouldn't" before sell-frame phrases).
  if (NEGATED_SELL_INTEREST_RE.test(String(message || ""))) return null;
  for (const rule of SELLER_INTEREST_RULES) {
    const evidence = findEvidence(message, new RegExp(rule.re.source, "i"));
    if (evidence) {
      return fact({ interest: rule.interest }, { ...base, confidence: 0.85, evidence });
    }
  }
  return null;
}

// ── Objections (explicit only) ──────────────────────────────────────────────

const OBJECTION_RULES = [
  { objection: "price_too_low", re: /\btoo low|lowball|low[- ]?ball|insulting|that'?s (way )?(too )?low|not (selling|going) (it )?(that|for that) (cheap|low)|worth (way |much )?more|muy (bajo|poco)|demasiado bajo/i },
  { objection: "trust_concern", re: /\bis this a scam|sounds like a scam|how do i know (this is|you'?re) (real|legit)|proof of funds|are you (real|legit|a real)|es una estafa|c[oó]mo s[eé] que/i },
  { objection: "not_ready", re: /\bnot ready (yet|to sell)|need (more )?time|thinking about it|haven'?t decided|todav[ií]a no|necesito (m[aá]s )?tiempo|lo estoy pensando/i },
  { objection: "family_signoff", re: /\b(ask|talk to|check with|discuss with) my (wife|husband|spouse|family|kids|son|daughter|brother|sister)|we need to (talk|discuss)|consultar(lo)? con mi/i },
];

function extractObjections(message, base) {
  const found = [];
  let firstEvidence = null;
  for (const rule of OBJECTION_RULES) {
    const evidence = findEvidence(message, new RegExp(rule.re.source, "i"));
    if (evidence) {
      found.push({ objection: rule.objection, evidence_text: evidence.text });
      if (!firstEvidence) firstEvidence = evidence;
    }
  }
  if (!found.length) return null;
  return fact({ objections: found.map((f) => f.objection), detail: found }, { ...base, confidence: 0.8, evidence: firstEvidence });
}

// ── Ownership claims (evidence layer — routing stays in classify.js and
//    resolve-inbound-relationship.js) ─────────────────────────────────────────

const OWNERSHIP_POSITIVE_RE =
  /\b(yes,? )?(i|we) own (it|that|this|the (house|property|place|home))|it'?s (my|our) (house|property|place|home)|i'?m the owner|that'?s (my|our) (house|property)|(?<!\bnot )\b(that|this|it)'?s mine\b|(soy|somos) (el|la|los) due[nñ][oa]s?|es (mi|nuestra) (casa|propiedad)/i;

// a renter is not the owner; a LANDLORD ("I rent it out", "we rent it to a family", "I'm renting it out") is one
// (blind evaluation v7, Z09: an owner-landlord was read as a non-owner and a compliant reply was stopped)
const OWNERSHIP_NEGATIVE_RE =
  /\b(i|we) (don'?t|do not|never) own(ed)?|not (my|the owner'?s?|mine)|it'?s not mine|wrong (number|person)|(i|we) sold (it|that|the)|no longer (own|mine)|i('?m| am) (just )?(the |a )?(tenant|renter)|i('?m| am) renting(?!\s+(?:it|the (?:house|place|property))\s+(?:out|to)\b)|\b(i|we) (just )?rent (here|it|this place|the (house|place))\b(?!\s+(?:out|to|for)\b)|no soy (el|la) due[nñ][oa]|ya (la|lo) vend[ií]/i;

// Attribution of the property to a living third party ("it's my brother's").
// Spouse relations are deliberately excluded: those are authority/co-decision
// cases, never non-owner suppression. Suppressed entirely when estate context
// exists — a relative speaking about a deceased owner's house is an
// authority question, not a wrong-party question.
const THIRD_PARTY_OWNER_RE =
  /\b(it'?s|that'?s|this is|belongs to|it belongs to)\s+(my|our)\s+(brother|sister|mother|father|mom|dad|son|daughter|aunt|uncle|cousin|friend|neighbou?r|ex|in-?laws?|grandmother|grandfather|grandma|grandpa)('?s)?\b/i;

function extractOwnership(message, base, { estateContext = false } = {}) {
  const positive = findEvidence(message, new RegExp(OWNERSHIP_POSITIVE_RE.source, "i"));
  let negative = findEvidence(message, new RegExp(OWNERSHIP_NEGATIVE_RE.source, "i"));
  if (!negative && !estateContext) {
    negative = findEvidence(message, new RegExp(THIRD_PARTY_OWNER_RE.source, "i"));
  }
  if (positive && negative) {
    return fact(
      { ownership_claim: "contradictory" },
      { ...base, confidence: 0.4, evidence: positive, needsReview: true, conflict: true }
    );
  }
  if (positive) {
    // An ownership claim is a claim: it does not prove sole signing authority.
    return fact({ ownership_claim: "confirmed" }, { ...base, confidence: 0.9, evidence: positive });
  }
  if (negative) {
    return fact({ ownership_claim: "denied" }, { ...base, confidence: 0.9, evidence: negative });
  }
  return null;
}

// ── Authority / signer claims ────────────────────────────────────────────────
// Claims only. authority_verified is ALWAYS false here; verification comes
// from external authoritative events (title/contract engine), never from text.

const AUTHORITY_RULES = [
  {
    type: "executor",
    re: /\bi('?m| am) the (executor|executrix)|executor of (the|my|her|his)|soy (el|la) albacea/i,
  },
  {
    type: "trustee",
    re: /\bi('?m| am) the trustee|as trustee|it'?s in a trust and i|soy (el|la) fideicomisari/i,
  },
  {
    type: "poa",
    re: /\bpower of attorney|i have poa|hold(s)? poa|poder notarial/i,
  },
  {
    type: "heir",
    re: /\b(i|we) inherited|left (it )?to (me|us)|my (late|deceased) (mother|father|husband|wife|parents?)('s)? (house|property|home)|lo hered/i,
  },
  {
    type: "entity_representative",
    re: /\b(my|our|the) (llc|company|business|corporation) owns|owned by (my|our|an?) (llc|company|corporation)|es de (mi|la) empresa/i,
  },
];

const SPOUSE_ON_TITLE_RE =
  /\b(my )?(wife|husband|spouse|esposa?|esposo)('s name)? (is )?(also )?on (the )?(title|deed|escritura)|both (of us|our names) (are )?on (the )?(title|deed)|(wife|husband|spouse).{0,40}(has to|must|needs to|will have to) sign|(los dos|ambos) (estamos|firmamos)/i;

const CO_OWNER_RE =
  /\b(my|our) (brother|sister|siblings?|partner|son|daughter|mother|father|family) (and i )?(own|co-?own)|\b(my|our) (brother|sister|siblings?|partner|son|daughter) owns? (half|part)|we own it together|co-?owner|due[nñ]os? junto/i;

// Decision-maker / signoff language: "my wife would have to agree".
// This is a SIGNOFF claim, never a title claim — it records that another
// person must approve, and asserts nothing about who is on the deed.
const SPOUSE_RELATIONS = "wife|husband|spouse|esposa?|esposo";
const CO_OWNER_RELATIONS = "partner|brother|sister|son|daughter|siblings?";
const FAMILY_RELATIONS = "mother|father|mom|dad|kids|children|family|parents?";
const SIGNOFF_VERB_RE =
  "(has|have|would have|will have|needs?|need|must|got|gotta)\\s*(to\\s+)?(agree|approve|sign off|sign|say yes|be on board|okay it|ok it|decide|weigh in)";
const SIGNOFF_ASK_RE =
  "(ask|talk to|check with|run (it|this) by|discuss (it|this) with|clear (it|this) with|consultar(lo)? con)";

function signoffPattern(relations) {
  return new RegExp(
    `\\b(my|our)\\s+(${relations})\\b[^.!?;]{0,40}?\\b${SIGNOFF_VERB_RE}` +
      `|\\b${SIGNOFF_ASK_RE}\\s+(my|our)\\s+(${relations})\\b` +
      `|\\b(${relations})\\b[^.!?;]{0,20}?\\bhas to (agree|approve|sign)`,
    "i"
  );
}

const SIGNOFF_RULES = [
  { relationship: "spouse", re: signoffPattern(SPOUSE_RELATIONS) },
  { relationship: "co_owner", re: signoffPattern(CO_OWNER_RELATIONS) },
  { relationship: "family", re: signoffPattern(FAMILY_RELATIONS) },
];

function extractAuthority(message, ownershipFact, base) {
  const claims = [];
  const additional_signers = [];
  let firstEvidence = null;

  for (const rule of AUTHORITY_RULES) {
    const evidence = findEvidence(message, new RegExp(rule.re.source, "i"));
    if (evidence) {
      claims.push(rule.type);
      if (!firstEvidence) firstEvidence = evidence;
    }
  }

  const spouseEvidence = findEvidence(message, new RegExp(SPOUSE_ON_TITLE_RE.source, "i"));
  if (spouseEvidence) {
    additional_signers.push({ relationship: "spouse", basis: "claimed_on_title_or_must_sign" });
    if (!firstEvidence) firstEvidence = spouseEvidence;
  }

  const coOwnerEvidence = findEvidence(message, new RegExp(CO_OWNER_RE.source, "i"));
  if (coOwnerEvidence) {
    claims.push("co_owner");
    additional_signers.push({ relationship: "co_owner", basis: "claimed_co_ownership" });
    if (!firstEvidence) firstEvidence = coOwnerEvidence;
  }

  // Decision-maker approval requirements. Recorded only when no stronger
  // title/co-ownership evidence for the same relationship already exists, so
  // "my wife is on the deed" is never downgraded to a bare signoff claim.
  for (const rule of SIGNOFF_RULES) {
    if (additional_signers.some((s) => s.relationship === rule.relationship)) continue;
    const evidence = findEvidence(message, new RegExp(rule.re.source, "i"));
    if (!evidence) continue;
    additional_signers.push({
      relationship: rule.relationship,
      // Explicitly NOT a title assertion.
      basis: "claimed_decision_maker_approval",
    });
    if (!firstEvidence) firstEvidence = evidence;
  }

  if (!claims.length && !additional_signers.length) return null;

  // Canonical AUTHORITY_TYPE vocabulary (stage6-seller-contract-engine.js).
  const SIGNER_AUTHORITY_TYPE = {
    spouse: AUTHORITY_TYPE.SPOUSE,
    co_owner: AUTHORITY_TYPE.CO_OWNER,
    family: AUTHORITY_TYPE.CO_OWNER,
  };
  const authority_type =
    claims[0] ||
    SIGNER_AUTHORITY_TYPE[additional_signers[0]?.relationship] ||
    (additional_signers.length ? AUTHORITY_TYPE.CO_OWNER : "unknown");
  return fact(
    {
      authority_type,
      authority_claimed: true,
      authority_verified: false,
      can_execute_alone: additional_signers.length ? false : null,
      additional_signers_claimed: additional_signers,
      requires_authority_review: true,
    },
    { ...base, confidence: 0.85, evidence: firstEvidence, needsReview: true }
  );
}

// ── Estate / probate / deceased-owner context ────────────────────────────────
// Delegated entirely to the canonical Stage 6 contract engine detectors so
// there is one probate/heirship taxonomy. Captured as a DURABLE fact because
// the next inbound message will not repeat the words "probate" or "passed
// away", and authority must stay unresolved across the whole conversation.

const DECEASED_OWNER_RE =
  /\b(passed away|passed on|died|deceased|late (mother|father|mom|dad|husband|wife|parents?))\b|\bfalleci[oó]\b|\bmuri[oó]\b/i;

function extractEstateContext(message, base) {
  const structure = detectAuthority({ message }).ownership_structure;
  const probate_detected = detectProbate({ message, ownership_structure: structure });
  const heirship_detected = detectHeirship({ message, ownership_structure: structure });
  const deceasedEvidence = findEvidence(message, new RegExp(DECEASED_OWNER_RE.source, "i"));
  const estate_structure =
    structure === OWNERSHIP_STRUCTURE.ESTATE || structure === OWNERSHIP_STRUCTURE.HEIRS;

  if (!probate_detected && !heirship_detected && !deceasedEvidence && !estate_structure) {
    return null;
  }

  return fact(
    {
      probate_detected,
      heirship_detected,
      deceased_owner: Boolean(deceasedEvidence) || probate_detected || heirship_detected,
      ownership_structure: structure,
      // A living heir/executor speaking for an estate is a legitimate
      // counterparty — this is an authority signal, never a suppression one.
      suppression_implied: false,
    },
    { ...base, confidence: 0.85, evidence: deceasedEvidence, needsReview: true }
  );
}

// ── Reason for selling (explicit only) ───────────────────────────────────────

const REASON_RULES = [
  { reason: "divorce", re: /\bdivorce|divorcio|separat(ed|ing|ion)/i },
  { reason: "inherited_probate", re: /\binherit(ed|ance)|probate|estate sale|herencia|sucesi[oó]n/i },
  { reason: "relocating", re: /\b(re)?locat(ing|e|ed)( out| to)?|moving (to|out of|away)|got a job in|me mudo|nos mudamos/i },
  { reason: "financial_pressure", re: /\bbehind on (payments|the mortgage|taxes)|foreclosure|can'?t afford|back taxes|atrasado en los pagos|ejecuci[oó]n hipotecaria/i },
  { reason: "tired_landlord", re: /\btired of (tenants|renting|being a landlord)|tenants? (trashed|destroyed)|done being a landlord|cansado de (los inquilinos|rentar)/i },
  { reason: "health", re: /\bhealth (issues|problems|reasons)|too (old|sick) to|assisted living|nursing home|problemas de salud/i },
];

function extractReasonForSelling(message, base) {
  for (const rule of REASON_RULES) {
    const evidence = findEvidence(message, new RegExp(rule.re.source, "i"));
    if (evidence) {
      return fact({ reason: rule.reason }, { ...base, confidence: 0.75, evidence });
    }
  }
  return null;
}

// ── Preferred contact instructions (explicit only) ──────────────────────────

const CONTACT_RULES = [
  { instruction: "call_only", re: /\b(just |please )?call me|prefer (a )?(phone )?call|don'?t text,? call|ll[aá]m[ae]me|prefiero (una )?llamada/i },
  { instruction: "no_calls", re: /\bdon'?t call|text only|no (phone )?calls|no me llames?|solo mensajes/i },
  { instruction: "email", re: /\bemail me|send (it )?(by|via|to my) email|correo electr[oó]nico|env[ií]ame un correo/i },
  { instruction: "time_window", re: /\b(call|text|reach) (me )?(only )?(after|before|between) [0-9]|after (work|5|6|7)pm?|evenings? (only|are best)|weekends? only|despu[eé]s de las \d/i },
];

function extractContactInstructions(message, base) {
  const found = [];
  let firstEvidence = null;
  for (const rule of CONTACT_RULES) {
    const evidence = findEvidence(message, new RegExp(rule.re.source, "i"));
    if (evidence) {
      found.push({ instruction: rule.instruction, evidence_text: evidence.text });
      if (!firstEvidence) firstEvidence = evidence;
    }
  }
  if (!found.length) return null;
  return fact({ instructions: found }, { ...base, confidence: 0.8, evidence: firstEvidence });
}

// ── Explicit language requests ───────────────────────────────────────────────
// A lightweight evidence record only. Thread language continuity is resolved
// by resolve-thread-language.js — this never overwrites canonical language.

const LANGUAGE_CLAIM_RULES = [
  { language: "Spanish", re: /\ben espa[nñ]ol( por favor)?|hablo espa[nñ]ol|no (hablo|entiendo) ingl[eé]s|spanish please|in spanish/i },
  { language: "English", re: /\bin english( please)?|english only|no spanish/i },
];

function extractLanguageClaim(message, base) {
  for (const rule of LANGUAGE_CLAIM_RULES) {
    const evidence = findEvidence(message, new RegExp(rule.re.source, "i"));
    if (evidence) {
      return fact({ language: rule.language, explicit_request: true }, { ...base, confidence: 0.95, evidence });
    }
  }
  return null;
}

// ── Entry point ──────────────────────────────────────────────────────────────

/**
 * Extract evidence-backed structured facts from one inbound seller message.
 *
 * @param {object} args
 * @param {string} args.message - Raw inbound message body.
 * @param {string|number} [args.sourceMessageId] - message_events id / provider sid.
 * @param {object} [args.priceSignal] - Precomputed resolveAskingPriceSignal result
 *   (the orchestrator already computes it with negotiation context; passing it
 *   avoids double-parsing and keeps one monetary authority).
 * @param {object} [args.priceSignalOptions] - Options when priceSignal is absent.
 * @param {string} [args.now] - Injectable ISO timestamp for deterministic tests.
 */
export function extractSellerFacts({
  message = "",
  sourceMessageId = null,
  priceSignal = null,
  priceSignalOptions = {},
  now = new Date().toISOString(),
} = {}) {
  const text = clean(message);
  const base = { sourceMessageId, now };

  const result = {
    extractor_version: SELLER_FACT_EXTRACTOR_VERSION,
    extracted_at: now,
    source_message_id: sourceMessageId || null,
    facts: {},
    conflicts: [],
    needs_review: false,
    asking_price_needs_clarification: false,
  };

  if (!text) return result;

  // Asking price — delegated to the existing monetary authority.
  const price = priceSignal || resolveAskingPriceSignal(text, { ...priceSignalOptions, sourceMessageId });
  if (price?.asking_price?.value > 0) {
    result.facts.asking_price = fact(
      {
        amount: price.asking_price.value,
        price_type: price.asking_price.price_type || "exact",
        range: price.asking_price.range || null,
        // Inferred magnitude ("400" -> $400,000) must stay distinguishable
        // from a stated one all the way to persistence.
        scaled_from_reference: price.asking_price.scaled_from_reference === true,
        is_counter: Boolean(price.is_counter),
      },
      {
        ...base,
        confidence: price.asking_price.confidence ?? 0.7,
        evidence: price.asking_price.extracted_text
          ? { text: price.asking_price.extracted_text, index: text.indexOf(price.asking_price.extracted_text) }
          : null,
      }
    );
  } else if (price?.needs_clarification) {
    result.asking_price_needs_clarification = true;
    result.needs_review = true;
    result.conflicts.push({
      field: "asking_price",
      reason: price.clarification_reason || "ambiguous_monetary_statement",
    });
    // Keep the seller's raw words as EVIDENCE only. This must never be
    // promoted into a canonical asking price — the monetary resolver already
    // refused it, and no "assume thousands" rule exists anywhere.
    const mention = clean((price.all_mentions || [])[0]?.raw || "");
    result.facts.asking_price_mention = fact(
      {
        raw_text: mention || null,
        canonical_asking_price: false,
        clarification_reason: price.clarification_reason || "ambiguous_monetary_statement",
      },
      {
        ...base,
        confidence: 0.3,
        evidence: mention ? { text: mention, index: text.indexOf(mention) } : null,
        needsReview: true,
      }
    );
  }

  const repairs = extractRepairs(text, base);
  if (repairs) result.facts.repairs = repairs;

  const condition = extractCondition(text, base);
  if (condition) {
    if (repairs) {
      // "Good condition but the roof leaks" — keep both, flag the conflict.
      condition.conflict = true;
      repairs.conflict = true;
      result.conflicts.push({ field: "condition", reason: "no_repairs_claim_with_repair_evidence" });
      result.needs_review = true;
    }
    result.facts.condition = condition;
  }

  const timeline = extractTimeline(text, base);
  if (timeline) result.facts.timeline = timeline;

  const occupancy = extractOccupancy(text, base);
  if (occupancy) result.facts.occupancy = occupancy;

  const reportedUnits = extractReportedUnitCount(text, base);
  if (reportedUnits) result.facts.reported_units = reportedUnits;

  const rents = extractRents(text, base);
  if (rents) result.facts.rents = rents;
  // 2026-12-20 (Ronald): a bare amount answering OUR rent / income question
  // (factual-commitment.js rent_answer) is the seller's monthly gross rent. Only
  // when the message itself named no rent figure: what the seller wrote wins.
  else if (price?.rent_answer?.monthly_amount > 0) {
    const monthly = Number(price.rent_answer.monthly_amount);
    result.facts.rents = fact(
      { monthly_gross_rent: monthly, rent_basis: "total", answered_question: "rent_or_income" },
      { ...base, confidence: 0.8, evidence: { text, index: 0 } }
    );
  }

  const listing = extractListingStatus(text, base);
  if (listing) result.facts.listing_status = listing;

  const offerInterest = extractOfferInterest(text, base);
  if (offerInterest) result.facts.offer_interest = offerInterest;

  const sellerInterest = extractSellerInterest(text, base);
  if (sellerInterest) result.facts.seller_interest = sellerInterest;

  const objections = extractObjections(text, base);
  if (objections) result.facts.objections = objections;

  // Estate context is resolved BEFORE ownership so that third-party
  // attribution to a deceased owner is read as an authority question rather
  // than a non-owner denial.
  const estate = extractEstateContext(text, base);
  if (estate) {
    result.facts.estate_context = estate;
    result.needs_review = true; // estate/probate authority always needs review
  }

  const ownership = extractOwnership(text, base, { estateContext: Boolean(estate) });
  if (ownership) {
    result.facts.ownership = ownership;
    if (ownership.conflict) {
      result.conflicts.push({ field: "ownership", reason: "contradictory_ownership_statements" });
      result.needs_review = true;
    }
  }

  const authority = extractAuthority(text, ownership, base);
  if (authority) {
    result.facts.authority = authority;
    result.needs_review = true; // authority claims always require review
  }

  const reason = extractReasonForSelling(text, base);
  if (reason) result.facts.reason_for_selling = reason;

  const contact = extractContactInstructions(text, base);
  if (contact) result.facts.contact_instructions = contact;

  const languageClaim = extractLanguageClaim(text, base);
  if (languageClaim) result.facts.language_claim = languageClaim;

  return result;
}

/**
 * Project extraction output into the flat fact keys the stage-transition
 * resolver understands (mergeSellerFacts). Only resolver-relevant scalars —
 * the full evidence payload stays on the extraction record itself.
 */
export function extractionToResolverFacts(extraction = null) {
  if (!extraction || typeof extraction !== "object") return {};
  const facts = extraction.facts || {};
  const out = { extractor_version: extraction.extractor_version || SELLER_FACT_EXTRACTOR_VERSION };

  if (facts.repairs?.value?.repairs_needed) {
    out.repairs_summary = (facts.repairs.value.items || [])
      .map((item) => `${item.item}:${item.severity}`)
      .join(", ") || "repairs_disclosed";
    out.condition_disclosed = true;
  }
  if (facts.condition?.value?.repairs_needed === false && !facts.repairs) {
    out.repairs_needed = false;
    out.condition_level = facts.condition.value.condition_level || "good";
    out.condition_disclosed = true;
  }
  if (facts.occupancy?.value?.occupancy_status) {
    out.occupancy_status = facts.occupancy.value.occupancy_status;
  }
  if (facts.timeline?.value?.urgency) {
    out.timeline = facts.timeline.value.urgency;
  }
  // FLAT KEYS ONLY. mergeSellerFacts -> facts_patch -> metadata.seller_facts
  // carries scalars; a nested object here would persist but never be read by
  // evaluateUnderwritingSufficiency. Provenance is explicit because a
  // seller-stated rent must never be mistaken for a verified one.
  if (facts.reported_units?.value?.reported_units_count) {
    out.reported_units_count = facts.reported_units.value.reported_units_count;
    out.reported_units_count_source = "seller_reported";
  }
  if (facts.rents?.value) {
    const rentValue = facts.rents.value;
    if (rentValue.monthly_gross_rent !== undefined) {
      out.monthly_gross_rent = rentValue.monthly_gross_rent;
    }
    if (rentValue.average_monthly_unit_rent !== undefined) {
      out.average_monthly_unit_rent = rentValue.average_monthly_unit_rent;
    }
    if (Array.isArray(rentValue.reported_unit_rents) && rentValue.reported_unit_rents.length) {
      // Stored as a delimited scalar to respect the flat-key constraint while
      // keeping every individually quoted rent recoverable.
      out.reported_unit_rents = rentValue.reported_unit_rents.join(",");
      out.reported_unit_rent_count = rentValue.reported_unit_rents.length;
    }
    out.rent_basis = rentValue.rent_basis || null;
    // GROSS FROM COMPLETENESS. "3 units, 1500 each" states everything needed for
    // a 4500 gross, and "2000 and 650" enumerates it outright, but neither
    // produced a total, so downstream underwriting saw a per-unit figure with no
    // gross and could not use either. Derived only when the inputs are actually
    // present; never invented, and never overwrites a stated total.
    if (out.monthly_gross_rent === undefined) {
      const enumerated = Array.isArray(rentValue.reported_unit_rents)
        ? rentValue.reported_unit_rents
        : [];
      // COMPLETENESS, not merely "two or more". "unit 1 is 1200, unit 2 is 1350,
      // third one is vacant" enumerates 2 rents for a 3 unit building; summing
      // them would publish 2550 as the gross and silently price the vacant unit
      // at zero without saying so. Sum ONLY when the enumeration covers every
      // unit we know about.
      const knownUnits = out.reported_units_count;
      if (enumerated.length >= 2 && knownUnits !== undefined && enumerated.length === knownUnits) {
        const sum = enumerated.reduce((a, b) => a + b, 0);
        if (Number.isFinite(sum) && sum > 0 && sum <= 2000000) {
          out.monthly_gross_rent = sum;
          out.monthly_gross_rent_basis = "summed_enumerated_unit_rents";
        }
      } else if (
        out.average_monthly_unit_rent !== undefined &&
        out.reported_units_count !== undefined
      ) {
        const product = out.average_monthly_unit_rent * out.reported_units_count;
        if (Number.isFinite(product) && product > 0 && product <= 2000000) {
          out.monthly_gross_rent = product;
          out.monthly_gross_rent_basis = "per_unit_times_unit_count";
        }
      }
    }
    out.rents_summary = summarizeRentFacts(rentValue);
    out.rents_source = "seller_reported";
  }
  if (facts.offer_interest?.value?.wants_offer) {
    out.wants_offer = true;
  }
  // Durable seller interest — projected even when primary intent is elsewhere
  // (e.g. ownership + "might sell" in one turn, or latent conditional phrasing).
  if (facts.seller_interest?.value?.interest) {
    out.interest = facts.seller_interest.value.interest;
  }
  if (facts.listing_status?.value?.listing_status) {
    out.listing_status = facts.listing_status.value.listing_status;
  }
  if (facts.authority?.value) {
    out.authority_claims = facts.authority.value;
  }
  if (facts.ownership?.value?.ownership_claim === "confirmed") {
    // A claim, not verified sole authority — the resolver's ownership predicate
    // treats "confirmed" as the S1 milestone exactly as classify.js does today.
    out.ownership_claim_evidence = facts.ownership.evidence_text || null;
    // Durable structured form so ownership evidence survives even when another
    // signal (e.g. not_interested) becomes the primary intent.
    out.ownership_claim = "confirmed";
  }
  if (facts.ownership?.value?.ownership_claim === "denied") {
    // Renter / former owner / "not mine". Uses the canonical NEGATIVE_OWNERSHIP
    // value already written by the blocking-intent paths in the resolver.
    out.ownership_claim = "denied";
    out.ownership_status = "not_owner";
    out.ownership_denied_evidence = facts.ownership.evidence_text || null;
  }
  if (
    facts.ownership?.value?.ownership_claim === "contradictory" ||
    facts.ownership?.conflict === true ||
    (extraction.conflicts || []).some((c) => c?.field === "ownership")
  ) {
    // Contradictory ownership in one message is never settled truth — the
    // resolver's conflict guard holds the stage and routes to human review.
    out.ownership_conflict = true;
  }
  if (facts.reason_for_selling?.value?.reason) {
    out.reason_for_selling = facts.reason_for_selling.value.reason;
  }

  // ── Durable estate/probate authority context ─────────────────────────────
  // Must persist: the next message will not repeat "probate", but authority
  // stays unresolved for the whole conversation.
  if (facts.estate_context?.value) {
    const estate = facts.estate_context.value;
    if (estate.probate_detected) out.probate_detected = true;
    if (estate.heirship_detected) out.heirship_detected = true;
    if (estate.deceased_owner) out.deceased_owner = true;
  }

  // ── CANONICAL ASKING PRICE ────────────────────────────────────────────────
  // This seam mapped the AMBIGUOUS `asking_price_mention` (below) but never the
  // CONFIDENT `facts.asking_price`. So a clean, unambiguous price was the one
  // kind that never reached the resolver:
  //
  //   "150k" -> facts.asking_price.value.amount = 150000   (confidence 0.9)
  //          -> new_facts: {}                              (dropped here)
  //          -> facts_patch: {}                            (nothing to persist)
  //          -> transitionQualifiesForOpportunity(): false (no opportunity)
  //          -> economics never learn the seller named a price
  //
  // A real seller said "150k" three times across 2.5 months. Each time the
  // classifier reported asking_price_provided and each time the number died at
  // this line, so the system kept asking whether he was open to discussing
  // numbers.
  //
  // Emitted FLAT per the constraint above. normalizeAskingPriceFact() accepts a
  // bare number and rebuilds the canonical fact, so the resolver stays the one
  // authority on price shape.
  if (facts.asking_price?.value?.amount > 0) {
    out.asking_price = facts.asking_price.value.amount;
    out.asking_price_type = facts.asking_price.value.price_type || "exact";
    out.asking_price_source = "seller_stated";
    out.asking_price_confidence = facts.asking_price.confidence ?? null;
    // Provenance for the counter-vs-first-ask distinction, which the resolver
    // decides from negotiation state rather than from this flag alone.
    out.asking_price_is_counter = facts.asking_price.value.is_counter === true;
  }

  // ── Ambiguous money: evidence only, never a canonical price ──────────────
  if (facts.asking_price_mention?.value) {
    out.asking_price_needs_clarification = true;
    out.asking_price_mention_raw = facts.asking_price_mention.value.raw_text || null;
  }
  if (extraction.asking_price_needs_clarification === true) {
    out.asking_price_needs_clarification = true;
  }

  // ── Objections: ONLY those that change future deterministic behaviour and
  // have no existing canonical home. `family_signoff` is already represented
  // by authority_claims, `already_listed` by listing_status, and `not_ready`
  // by timeline/nurture — none of those are duplicated here.
  const objections = facts.objections?.value?.objections || [];
  if (objections.includes("price_too_low")) out.price_objection = true;
  if (objections.includes("trust_concern")) out.trust_concern = true;

  return out;
}

export default extractSellerFacts;
