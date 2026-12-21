// AGENT-OWNED THREADS: LeadCommand's autopilot stops writing over the agent (founder 2026-12-20, offer pipeline audit:
// "AGNTEI conversation_stage=offer (Sloane 12-17) vs LC seller/lifecycle_stage=asking_price (autopilot); 4,591 of 4,761
// agent-assigned threads split; LC autopilot sets shadow_only / human_review review_required / needs_review on
// agent-run threads and cleared disposition").
//
// When an AGNTEI agent holds the lead (action_gateway.lead_assignments, read through public.lc_agent_lead_holder), the
// conversation and its stage are THAT agent's:
//   - review flags     the inbound is never marked human_review_required / needs_human_review and the automation
//                      decision's mark_human_review becomes agent_owned (the agent answers; nobody's review queue fills)
//   - stage / status   the deterministic stage engine's inference (lifecycle / seller stage, operational status,
//                      temperature, next action, follow-up, disposition) is NOT written over the thread: the agent's own
//                      conversation_stage (apply_record_change) is authoritative. The engine's inference is recorded
//                      SEPARATELY (universal_lead_state_events rows whose field_name is `inferred:<field>`, applied false)
//   - generic syncs    the classification / delivery projection never clears the thread's stage, status, next action,
//                      automation state or disposition
// Contact protections are untouched: a STOP / opt-out / DNC / wrong-number suppression (contactability, is_suppressed,
// suppressed_at, a wrong-number / wrong-person disposition) is always written, on any thread.
//
// Only a KNOWN holding agent changes anything (independent review 2026-12-20): an unreadable holder read changes
// nothing (an outage must never silence review, or freeze stage writes, on every thread). And a person's review is
// never cleared for hostile / legal language, a suppression candidate (owner rule 2026-10-08: a person confirms a
// suppression) or a stop-like reason (mustKeepHumanReview).
import { readLeadHolder } from '@/lib/domain/queue/agent-text-row-gate.js'
import { BLOCKING_CONTACTABILITY } from '@/lib/domain/lead-state/universal-lead-state-registry.js'

const clean = (v) => String(v ?? '').trim()

/** Does an AGNTEI agent hold this thread's lead? { held, agent_id, unreadable } (no rpc surface ⇒ nobody holds it). */
export async function readAgentHolder(supabase, threadKey) {
  if (!clean(threadKey) || !supabase?.rpc) return { held: false, agent_id: null }
  const h = await readLeadHolder(supabase, clean(threadKey), { strict: false }).catch(() => ({ read_failed: true }))
  if (!h || h.read_failed) return { held: true, agent_id: null, unreadable: true }
  return { held: Boolean(h.agent_id), agent_id: h.agent_id || null }
}

// Contact protections: always written, whoever holds the lead
const SAFETY_DISPOSITIONS = new Set(['wrong_number', 'wrong_person'])
const PRESENTATION_FIELDS = new Set(['is_read', 'is_pinned', 'is_starred'])

/**
 * Split an autopilot universal-lead-state patch for an agent-held thread.
 * @returns {{ write: object, inference: object }} write = safety + presentation fields only; inference = the rest
 */
export function splitAgentOwnedStatePatch(patch = {}) {
  const write = {}
  const inference = {}
  for (const [k, v] of Object.entries(patch || {})) {
    if (PRESENTATION_FIELDS.has(k)) { write[k] = v; continue }
    if (k === 'contactability_status' && BLOCKING_CONTACTABILITY.has(clean(v))) { write[k] = v; if ('contactability_source' in patch) write.contactability_source = patch.contactability_source; continue }
    if (k === 'contactability_source') continue
    if ((k === 'is_suppressed' && v === true) || (k === 'suppressed_at' && v)) { write[k] = v; continue }
    if (k === 'disposition' && SAFETY_DISPOSITIONS.has(clean(v))) { write[k] = v; if ('disposition_source' in patch) write.disposition_source = patch.disposition_source; continue }
    if (k === 'disposition_source' && SAFETY_DISPOSITIONS.has(clean(patch.disposition))) continue
    inference[k] = v
  }
  return { write, inference }
}

/** The engine's inference, recorded separately (never applied): rows for universal_lead_state_events. */
export function engineInferenceEvents({ threadKey, propertyId = null, inference = {}, previous = {}, agentId = null, messageEventId = null, reason = null, now = new Date().toISOString() }) {
  return Object.entries(inference).filter(([, v]) => v !== undefined).map(([field, v]) => ({
    thread_key: threadKey, property_id: propertyId || previous?.property_id || null, field_name: `inferred:${field}`,
    previous_value: previous?.[field] != null ? String(previous[field]) : null, new_value: v != null ? String(v) : null,
    operator_id: null, source_view: 'seller_inbound_orchestrator:engine_inference', reason: reason || 'agent_owned_thread', change_source: 'autopilot',
    executed_next_action: false, created_at: now,
    metadata: { engine_inference: true, applied: false, agent_authoritative: true, holder_agent_id: agentId || null, message_event_id: messageEventId || null },
  }))
}

// intents / reasons whose human review stays whoever holds the lead (hostile / legal, stop-like, suppression candidates)
const KEEP_REVIEW_INTENTS = new Set(['hostile_or_legal', 'hostile', 'legal', 'attorney', 'harassment', 'legal_threat', 'hostile_legal', 'hostile_or_troll',
  'opt_out', 'stop_texting', 'stop', 'do_not_contact', 'dnc', 'wrong_number', 'wrong_person', 'not_owner', 'ownership_denied', 'deceased', 'property_specific_non_owner', 'non_owner_referral'])
const KEEP_REVIEW_REASON_RE = /hostile|legal|attorney|lawyer|harass|threat|stop|opt[_\s-]?out|unsubscribe|suppress|dnc|do[_\s-]?not[_\s-]?(?:contact|text|call)|wrong[_\s-]?(?:number|person)|non[_\s-]?owner|deceased|compliance/i
/** Must this inbound keep its human review even on an agent-held thread? */
export function mustKeepHumanReview({ intent = null, automation_decision = null } = {}) {
  if (KEEP_REVIEW_INTENTS.has(clean(intent).toLowerCase())) return true
  const ad = automation_decision && typeof automation_decision === 'object' ? automation_decision : {}
  if (KEEP_REVIEW_INTENTS.has(clean(ad.canonical_intent).toLowerCase())) return true
  if (clean(ad.suppression_action) && clean(ad.suppression_action).toLowerCase() !== 'none') return true
  if (ad.should_suppress_contact === true || clean(ad.safety_status).toLowerCase() === 'suppress') return true
  // re-review hardening: a suppression candidate, or sends held pending a person, keep the review directly
  if (ad.suppression_candidate === true || ad.hold_pending_sends === true) return true
  return [ad.audit_reason, ad.review_reason, ad.human_review_reason, ad.route_hint].some((x) => KEEP_REVIEW_REASON_RE.test(clean(x)))
}

/** The inbound's review / automation fields on a thread a KNOWN agent holds: never a human-review item (unless the review
 *  must stay: mustKeepHumanReview); the decision is kept as evidence. */
export function agentOwnedReviewFields(fields = {}, { agent_id = null, intent = null } = {}) {
  const ad = fields.automation_decision && typeof fields.automation_decision === 'object' ? fields.automation_decision : null
  if (!clean(agent_id) || mustKeepHumanReview({ intent: intent ?? fields.detected_intent ?? null, automation_decision: ad })) return fields
  return {
    ...fields,
    human_review_required: false,
    needs_human_review: false,
    auto_reply_status: 'agent_owned',
    ...(ad ? { automation_decision: { ...ad, next_action: ad.next_action === 'mark_human_review' ? 'agent_owned' : ad.next_action, should_mark_human_review: false,
      reply_mode: ad.reply_mode === 'manual_review' ? 'agent' : ad.reply_mode, agent_owned: { agent_id: agent_id || null, engine_next_action: ad.next_action || null } } } : {}),
  }
}

/** The decision-owned columns a generic projection must not clear on an agent-held thread (upsertInboxThreadState). */
export const AGENT_OWNED_DEFERRED_COLUMNS = Object.freeze(['stage', 'status', 'next_action', 'automation_state', 'disposition'])
