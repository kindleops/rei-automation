// ─── agent-opt-out.js ───────────────────────────────────────────────────────
// A seller stop reported by an AGENT (AGNTEI's `update_lead_status` → paused, reason "agntei opt out: …") must end on
// the stop list. Until 2026-12-24 it only paused the thread's operational status, which campaign enqueue, the campaign
// graph and the send-time guard do not read.
//
// THE AGENT'S WORD IS A CLAIM, NOT EVIDENCE. Agents have reported a friendly reply about a Friday appointment, internal
// legal notes and "do not contact, confirmed by local-operator" on a seller asking for the contract. So the block is
// decided HERE, from the seller's own messages on the thread:
//
//   suppress     the seller's own message is a stop (the same readStop every other layer uses), or, together with the
//                agent's report, the seller's latest message is a dismissal ("fuck off", "vete a la verga"). LeadCommand
//                alone never suppresses on that (owner rule 2026-10-06: an insult is not a stop); two independent
//                readings do. → sms_suppression_list through recordPhoneSuppression.
//   hold         something stop-like that is not proof: an uncertain reading, an opt-out label with no stop words, an insult without a request, a stop the
//                agent quotes that is not among the thread's messages, or a person's confirmation given through an agent
//                (a name typed by an agent cannot be verified here). → the precautionary no-contact hold: blocks every
//                send now, a person decides. Not permanent.
//   unconfirmed  nothing in the seller's words supports it (a plain no, a friendly reply, an internal note). No block;
//                the caller must NOT report success.
//   released     every stop found was already reviewed and cleared by an operator. Never re-blocked by an agent.
//
// A WRONG NUMBER ("agntei wrong number: …") is not an opt-out: the person did not ask for anything, and LeadCommand
// already blocks the number at send time through the phone's contact status and the thread's terminal intent
// (canonical-no-contact-states.js, send-time-contact-guard.js). It reaches the stop list only when that person also
// said stop.
//
// Runs in the WEBSITE worker (ai/action-gateway-execution.js, leadState). parseAgentOptOut also runs in the local
// Action Gateway (action-gateway/actions/ohg/index.js).

import { englishOptOut, spanishOptOut } from "../conversation-ai/stop-request-class.js";
import { isChannelPreferenceOnly } from "../classification/multilingual-contact-revocation.js";

export const AGENT_OPT_OUT_SOURCE = "agntei_opt_out";
export const AGENT_OPT_OUT_BASES = Object.freeze(["seller_words", "person_confirmed"]);
/** Inbound messages read per thread: far above any real conversation, bounded for the worker. */
export const AGENT_OPT_OUT_MESSAGE_LIMIT = 200;

const clean = (v) => String(v ?? "").trim();
const fold = (v) => clean(v).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const letters = (v) => fold(v).replace(/[^a-z0-9]+/g, " ").trim();

const OPT_OUT_REASON = /^\s*agntei\s+opt[\s-]*out\b\s*:?\s*/i;
const WRONG_NUMBER_REASON = /^\s*agntei\s+wrong\s+number\b/i;
/** AGNTEI's own wording inside the quotes: never the seller's words. */
const NOT_SELLER_WORDS = /\bconfirmed\s+by\b|\bno\s+seller\s+(?:message|words)\b|\bleadcommand\b|\blc\s+thread\b|\bseller\s+msg\b|\bescalation\b|\b(?:legal|compliance)\s+(?:ruling|question|decision)\b|\bfiled\s+by\b/i;

/**
 * The stop an agent reports in an update_lead_status call: the structured `opt_out` when the gateway passed one, else the
 * reason text AGNTEI has always sent (so either side may be deployed first).
 * @returns {{ kind: 'opt_out'|'wrong_number', basis: string|null, message_id: string|null, quote: string|null } | null}
 */
export function parseAgentOptOut({ status = null, reason = null, opt_out = null } = {}) {
  if (clean(status).toLowerCase() !== "paused") return null;
  const text = clean(reason);
  const legacy = OPT_OUT_REASON.test(text);
  if (!legacy && !opt_out) return WRONG_NUMBER_REASON.test(text) ? { kind: "wrong_number", basis: null, message_id: null, quote: null } : null;
  const said = legacy ? /["“](.+?)["”]?\s*$/s.exec(text.replace(OPT_OUT_REASON, ""))?.[1] : null;
  return {
    kind: "opt_out",
    basis: AGENT_OPT_OUT_BASES.includes(opt_out?.basis) ? opt_out.basis : null,
    message_id: clean(opt_out?.message_id).toLowerCase() || null,
    quote: said && !NOT_SELLER_WORDS.test(said) ? clean(said) : null,
  };
}

/** "Go away" said as an insult. A stop only when an agent also reports one (see the header). */
const DISMISSAL = /\b(?:f+u+c*k+|fuk|fck|f|eff|piss|bugger|sod|screw|jerk|bug|buzz)\s+(?:right\s+|the\s+hell\s+)?off\b|\bget\s+(?:the\s+\w+\s+)?lost\b|\bgo\s+(?:the\s+\w+\s+)?away\b|\b(?:vete|vayase|vayanse|ve|vaya|vayan)\s+(?:mucho\s+)?(?:a\s+la\s+(?:verga|chingada|mierda|goma|porra)|al\s+(?:carajo|diablo|demonio))\b|\b(?:largate|larguese|larguense)\b/;
/** An insult with no request in it: hostile, never proof of a stop. */
const INSULT = /\bf+u+c*k+\s+(?:you|u|ya)\b|^\s*f\s*u\b|\bgo\s+to\s+hell\b|\bkiss\s+my\s+ass\b|\bscrew\s+you\b|\bching(?:a|ue|uen)\s+(?:a\s+)?(?:tu|su)\s+madre\b|\bhij[oa]s?\s+de\s+(?:puta|perra|la\s+chingada)\b/;

/** The stop rules by class ("leave me alone", "déjeme en paz"): readStop reports some of them only as uncertain. The loose
 *  reading (the word "stop" anywhere: "stop lowballing me") stays uncertain → held, never the stop list. */
const classStop = (text) => (englishOptOut(text) || spanishOptOut(text)) && !isChannelPreferenceOnly(text);

const STOP_INTENTS = new Set(["opt_out", "stop_texting", "unsubscribe", "do_not_contact"]);

const cleared = (m) => Boolean(m?.metadata && typeof m.metadata === "object" && m.metadata.suppression_clearance);

/**
 * PURE. What the seller's own messages support.
 * @param {object} a
 * @param {object} a.claim        parseAgentOptOut(...)
 * @param {Array}  a.inbound      the thread's inbound messages, newest first: { id, message_body, created_at, metadata, is_opt_out, detected_intent }
 * @param {string|null} [a.releasedAt]  suppressed_at of an opt-out row an operator deactivated: stops up to then were reviewed
 * @param {Function} a.readStop   conversation-ai/stop-reading.js#readStop
 * @returns {{ action: 'suppress'|'hold'|'unconfirmed'|'released', rule: string, message_id: string|null, evidence: object|null }}
 */
export function decideAgentOptOut({ claim, inbound = [], releasedAt = null, readStop }) {
  const releasedMs = releasedAt ? Date.parse(releasedAt) : NaN;
  const wasReleased = (m) => cleared(m) || (Number.isFinite(releasedMs) && Date.parse(m?.created_at) <= releasedMs);
  const said = inbound.filter((m) => clean(m?.message_body));
  let released = false;
  let labelled = null;
  // 1. a real stop, anywhere on the thread
  for (const m of said) {
    const r = readStop({ text: m.message_body });
    if (!r.confirmed && !classStop(m.message_body)) {
      // a stored opt-out label with no stop words is a reading, not the seller's request: "Tengo una para vender" and a
      // lender's pitch both carry one in production (2026-11). It is held for a person, never listed.
      if (m.is_opt_out === true || STOP_INTENTS.has(clean(m.detected_intent))) { if (wasReleased(m)) released = true; else labelled ||= m; }
      continue;
    }
    if (wasReleased(m)) { released = true; continue; }
    return { action: "suppress", rule: "seller_stop", message_id: clean(m.id) || null, evidence: r.evidence };
  }
  if (claim?.kind !== "opt_out") return { action: released ? "released" : "unconfirmed", rule: "no_stop_on_thread", message_id: null, evidence: null };

  // 2. the message the agent points at (its id, else its quoted words), else the latest one
  const quote = letters(claim.quote);
  const matches = (m) => { const b = letters(m.message_body); return b === quote || (quote.length >= 12 && b.startsWith(quote)); };
  const pointed = claim.message_id ? said.find((m) => clean(m.id).toLowerCase() === claim.message_id) : quote ? said.find(matches) : null;
  const about = pointed || said[0] || null;
  if (about) {
    const id = clean(about.id) || null;
    const body = fold(about.message_body);
    const done = (action, rule, evidence = null) => (wasReleased(about) ? { action: "released", rule, message_id: id, evidence } : { action, rule, message_id: id, evidence });
    const r = readStop({ text: about.message_body });
    // a dismissal the seller followed with another message is no longer his last word
    if (DISMISSAL.test(body)) return about === said[0] ? done("suppress", "dismissal_reported_by_agent") : done("hold", "earlier_dismissal");
    if (r.uncertain) return done("hold", "uncertain_stop", r.evidence);
    if (INSULT.test(body) || clean(about.detected_intent) === "hostile_or_troll") return done("hold", "insult_without_request");
  }
  if (labelled) return { action: "hold", rule: "stop_label_without_stop_words", message_id: clean(labelled.id) || null, evidence: null };
  // 3. the agent quotes a stop that is not among the thread's messages
  if (claim.quote && !pointed && (readStop({ text: claim.quote }).confirmed || classStop(claim.quote) || DISMISSAL.test(fold(claim.quote)))) return { action: "hold", rule: "quoted_stop_not_on_thread", message_id: null, evidence: null };
  // 4. a person's confirmation, relayed by the agent
  if (claim.basis === "person_confirmed") return { action: "hold", rule: "person_confirmation_relayed_by_agent", message_id: null, evidence: null };
  return { action: released ? "released" : "unconfirmed", rule: released ? "stop_already_released" : "no_stop_on_thread", message_id: null, evidence: null };
}

async function read(query) {
  const r = await query;
  if (r?.error) throw Object.assign(new Error("OPT_OUT_READ_FAILED"), { code: "OPT_OUT_READ_FAILED" });
  return Array.isArray(r?.data) ? r.data : [];
}

/**
 * Settle a reported stop: read the seller's messages, decide, write. Idempotent (an active list row or hold is success
 * and is not rewritten). Throws when evidence cannot be read or nothing at all could be written, so the job retries.
 * @returns {Promise<{ state: 'recorded'|'held'|'failed', code: string, detail: object } | null>} the receipt; null when a
 *          wrong number carries no stop (nothing to say about the stop list)
 */
export async function settleAgentOptOut({ supabase, threadKey, claim }, deps = {}) {
  const { normalizeUsPhoneToE164 } = await import("@/lib/sms/sanitize.js");
  const phone = normalizeUsPhoneToE164(threadKey);
  const readStop = deps.readStop || (await import("@/lib/domain/conversation-ai/stop-reading.js")).readStop;
  if (!phone) return claim.kind === "opt_out" ? { state: "failed", code: "OPT_OUT_PHONE_UNREADABLE", detail: {} } : null;

  const listed = await read(supabase.from("sms_suppression_list").select("is_active,suppression_type,suppressed_at,sender_phone_e164").eq("phone_e164", phone).limit(20));
  // the block that covers every sender; a row for ONE of our numbers does not stop the others
  const everySender = listed.filter((x) => !x.sender_phone_e164);
  if (everySender.some((x) => x.is_active !== false)) return claim.kind === "opt_out" ? { state: "recorded", code: "OPT_OUT_ALREADY_SUPPRESSED", detail: { suppressed: true } } : null;
  const releasedAt = everySender.filter((x) => x.is_active === false && x.suppression_type === "opt_out").map((x) => x.suppressed_at).filter(Boolean).sort().pop() || null;

  const inbound = await read(supabase.from("message_events").select("id,message_body,created_at,metadata,is_opt_out,detected_intent").eq("thread_key", threadKey).eq("direction", "inbound").order("created_at", { ascending: false }).limit(AGENT_OPT_OUT_MESSAGE_LIMIT));
  const d = decideAgentOptOut({ claim, inbound, releasedAt, readStop });
  const detail = { rule: d.rule, evidence_message_id: d.message_id };

  if (d.action === "suppress") {
    const recordPhoneSuppression = deps.recordPhoneSuppression || (await import("./record-phone-suppression.js")).recordPhoneSuppression;
    const w = await recordPhoneSuppression({ supabase, phone, reason: "opt_out", source: AGENT_OPT_OUT_SOURCE, threadKey }, deps.write || {});
    if (w?.ok === true) return { state: "recorded", code: "OPT_OUT_SUPPRESSED", detail: { ...detail, suppressed: true } };
    if (w?.fallback_block === true) return { state: "failed", code: "OPT_OUT_LIST_WRITE_FAILED", detail: { ...detail, suppressed: false, fallback_block: true } };
    throw Object.assign(new Error("OPT_OUT_NOT_WRITTEN"), { code: "OPT_OUT_NOT_WRITTEN" });
  }
  if (claim.kind !== "opt_out") return null;
  if (d.action === "hold") {
    const recordHold = deps.recordPrecautionaryNoContactHold || (await import("./record-precautionary-hold.js")).recordPrecautionaryNoContactHold;
    const h = await recordHold({ supabase, phone, threadKey, inboundEventId: d.message_id || "agent_opt_out_claim", evidence: { rule_id: `agent_opt_out:${d.rule}`, language: d.evidence?.language ?? null, token: d.evidence?.token ?? null, version: d.evidence?.version ?? null } }, deps.write || {});
    if (h?.ok !== true) throw Object.assign(new Error("OPT_OUT_NOT_WRITTEN"), { code: "OPT_OUT_NOT_WRITTEN" });
    if (h.duplicate) {
      // the same message was held before: a person may have released it since
      const [prior] = await read(supabase.from("automation_suppressions").select("status").eq("dedupe_key", h.dedupe_key).limit(1));
      if (prior && prior.status !== "active") return { state: "held", code: "OPT_OUT_PREVIOUSLY_RELEASED", detail: { ...detail, suppressed: false } };
    }
    return { state: "held", code: "OPT_OUT_PRECAUTIONARY_HOLD", detail: { ...detail, suppressed: false, precautionary_hold: true } };
  }
  return { state: "held", code: d.action === "released" ? "OPT_OUT_PREVIOUSLY_RELEASED" : "OPT_OUT_NOT_CONFIRMED", detail: { ...detail, suppressed: false } };
}
