// AGENT-COMPOSED TEXTS (Action Gateway queue_agent_text, link #32 — owner architecture correction 2026-10-29: "Agntei
// owns the intelligence and conversation. LeadCommand owns messaging infrastructure and compliance enforcement. The
// carrier delivers the SMS."). An Agntei AI employee (Sterling, Nova …) writes EVERY word on its own model session;
// LeadCommand never composes for it. This module holds the deterministic, model-free rules both the gateway's policy
// (lc_action_gateway's client, at request time) and LeadCommand's worker (its backend client, again at execution) apply
// to a text that is about to be queued. Every fact is re-read by the caller; a read that fails is a refusal. Nothing
// here writes or sends.
//
//   purpose rules   an ANSWER (reply / qualification / negotiation / appointment) names the inbound it answers
//                   (in_reply_to_message_id), which must be the thread's LATEST message and inbound; an INITIATED text
//                   (first_touch / followup / reengage / nurture) answers nothing and is refused over an unanswered
//                   seller message; a first touch needs a campaign target (ready, verified, clear) and no prior
//                   outbound; a follow-up / nurture needs the thread quiet since OUR last text for the policy's
//                   follow-up quiet hours, a re-engagement for its re-engage quiet hours.
//   AI send scope   ai_conversation_send_policy.scope, WHEN SET (any thread_keys / market_ids / campaign_ids listed): the
//                   lead must be inside it, or held NOW by the requesting agent (its live lead_assignments hold: the
//                   scope's thread_keys are a 1-minute cron copy of those holds, so the live hold removes the copy's lag;
//                   ops report REPLY-ROUTING-1223 L2). An absent / empty scope does not restrict agent texts (the reply engine's
//                   switch and categories certify LeadCommand's writer, which writes nothing here).
//   send-time guard queue/send-time-contact-guard.js on the row this text would be (suppression / DNC, automation
//                   suppressions, a stop-like latest inbound in any language, thread suppressed / opted out, wrong number,
//                   not owner, the hold registry, the recontact guard, the opener rule for a first touch).
//   pre-send        outbound/presend-eligibility-engine.js (renter-not-owner, identity).
//   window          queue/reply-timing.js: an answer is a conversational reply (the in-session rule, else 08:00–21:00 in
//                   every plausible recipient zone); a first touch a campaign touch; anything else a follow-up. Outside
//                   it the text is REFUSED with the next permitted time — never scheduled silently.
import { loadSendTimeContactFacts, evaluateSendTimeContactGuard } from '@/lib/domain/queue/send-time-contact-guard.js'
import { evaluatePreSendEligibility } from '@/lib/domain/outbound/presend-eligibility-engine.js'
import { evaluateReplyTiming, resolveRecipientZones } from '@/lib/domain/queue/reply-timing.js'

export const AGENT_TEXT_VERSION = 'agent-text.v1'
export const AGENT_TEXT_SWITCH_KEY = 'ai_agent_text_enabled'
export const AGENT_TEXT_POLICY_KEY = 'ai_agent_text_policy'
/** The switch as the database reads it (action_gateway.agent_text_refusal): only the literal 'true' (trimmed, any case) is on. */
export const agentTextSwitchOn = (raw) => String(raw ?? '').trim().toLowerCase() === 'true'
export const AGENT_TEXT_PURPOSES = Object.freeze(['first_touch', 'reply', 'followup', 'reengage', 'nurture', 'qualification', 'negotiation', 'appointment'])
/** The purposes that ANSWER one inbound (in_reply_to_message_id required). */
export const AGENT_TEXT_ANSWER_PURPOSES = Object.freeze(['reply', 'qualification', 'negotiation', 'appointment'])
/** The purposes an agent INITIATES (no inbound): they take the per-lead initiated slot (action_gateway.agent_text_initiated). */
export const AGENT_TEXT_INITIATED_PURPOSES = Object.freeze(['first_touch', 'followup', 'reengage', 'nurture'])
/** The registry capabilities an agent text exercises (mirrors action_gateway.t34_hold_capabilities('queue_agent_text')). */
export const AGENT_TEXT_HOLD_CAPABILITIES = Object.freeze(['ai_action', 'auto_reply', 'campaign', 'follow_up', 'outbound_send'])
export const agentTextQueueKey = (intentId) => `agent_text:${String(intentId ?? '').trim()}`

const clean = (v) => String(v ?? '').trim()
const lower = (v) => clean(v).toLowerCase()
const deny = (code, evidence = {}) => ({ ok: false, code, evidence })

/**
 * The normalized agent-text policy as the database computes it (action_gateway.agent_text_policy), for pure callers.
 * languages: English AND Spanish are both approved (owner decision 2026-10-18; founder 2026-12-24), so a policy that names
 * no languages refuses neither. A policy that lists languages is used as written.
 */
export const DEFAULT_AGENT_TEXT_POLICY = Object.freeze({ max_per_day_global: 200, max_per_lead_per_day: 6, max_initiated_per_lead_per_day: 1, followup_min_quiet_hours: 24, reengage_min_quiet_hours: 72, allow_links: false, languages: ['en', 'es'], policy_version: 'v1' })

/**
 * The purpose rules on the thread's history (chronological, canonical shape {id, direction, body, at}).
 * @returns {{ ok: true, answers: object|null } | { ok: false, code: string, evidence: object }}
 */
/** The seller message still waiting for an answer: the latest inbound, followed by nothing or only non-answer touches. */
export function pendingSellerMessage(messages = []) {
  let i = messages.length - 1
  while (i >= 0 && messages[i].direction === 'outbound' && messages[i].non_answer === true) i--
  return i >= 0 && messages[i].direction === 'inbound' ? messages[i] : null
}

export function agentTextPurposeVerdict({ purpose, inReplyTo = null, messages = [], target = null, policy = DEFAULT_AGENT_TEXT_POLICY, now }) {
  if (!AGENT_TEXT_PURPOSES.includes(purpose)) return deny('PURPOSE_INVALID', { purposes: AGENT_TEXT_PURPOSES })
  const latest = messages[messages.length - 1] || null
  // the seller message still waiting: the latest inbound, or one followed only by our own initiated touches (a follow-up
  // that crossed with the reply is not an answer to it)
  const pending = pendingSellerMessage(messages)
  const answer = AGENT_TEXT_ANSWER_PURPOSES.includes(purpose)
  if (answer) {
    if (!clean(inReplyTo)) return deny('IN_REPLY_TO_REQUIRED', { purpose, rule: 'an answer names the inbound it answers (the latest unanswered seller message)' })
    if (!pending || clean(pending.id) !== clean(inReplyTo)) {
      return deny('IN_REPLY_TO_NOT_LATEST_INBOUND', { latest_direction: latest?.direction || null, rule: 'only the thread\'s latest unanswered seller message can be answered' })
    }
    return { ok: true, answers: pending }
  }
  if (clean(inReplyTo)) return deny('IN_REPLY_TO_NOT_ALLOWED', { purpose, rule: 'an initiated text answers no inbound; use purpose reply' })
  if (pending) return deny('UNANSWERED_SELLER_MESSAGE', { use: 'purpose reply with in_reply_to_message_id', in_reply_to_message_id: clean(pending.id) || null })
  if (purpose === 'first_touch') {
    if (!target) return deny('FIRST_TOUCH_REQUIRES_CAMPAIGN_TARGET')
    if (lower(target.target_status) !== 'ready' || lower(target.routing_status) !== 'ready' || lower(target.identity_status) !== 'verified' || lower(target.suppression_status) !== 'clear') {
      return deny('CAMPAIGN_TARGET_NOT_READY', { target_status: target.target_status || null, routing_status: target.routing_status || null, identity_status: target.identity_status || null, suppression_status: target.suppression_status || null })
    }
    if (messages.some((m) => m.direction === 'outbound')) return deny('ALREADY_CONTACTED', { rule: 'first_touch_opener', source: 'thread_history' })
    return { ok: true, answers: null }
  }
  if (!messages.length) return deny('NO_CONVERSATION_TO_CONTINUE', { hint: 'a lead with no conversation gets a first_touch' })
  const lastOut = [...messages].reverse().find((m) => m.direction === 'outbound') || null
  const quietMs = Date.parse(now) - (Date.parse(lastOut?.at || latest?.at || 0) || 0)
  const minH = purpose === 'reengage' ? Number(policy?.reengage_min_quiet_hours) || 72 : Number(policy?.followup_min_quiet_hours) || 24
  if (quietMs < minH * 3600_000) return deny(purpose === 'reengage' ? 'THREAD_NOT_QUIET' : 'FOLLOWUP_QUIET_HOURS', { min_quiet_hours: minH, quiet_hours: Math.floor(Math.max(quietMs, 0) / 3600_000) })
  return { ok: true, answers: null }
}

const arr = (v) => (Array.isArray(v) ? v.map((x) => clean(x)).filter(Boolean) : [])

/** The cron that keeps ai_conversation_send_policy.scope = the leads Agntei agents hold (founder directive 2026-11-14). */
export const AGENT_TEXT_SCOPE_SYNC_JOB = 'agntei_agent_text_scope_sync'
/** How recent its stamp must be: the cron runs every minute; past this the stored scope is no longer the cron's. */
export const AGENT_TEXT_SCOPE_SYNC_FRESH_MS = 5 * 60_000
/**
 * Is the STORED send policy the cron-managed one (thread_keys = a copy of the live agent holds)? Only then may a live
 * hold of the requesting agent stand in for the copy (agentTextScopeVerdict heldByRequester). The marker is written by
 * the cron itself (PROPOSED_20261223200000_agent_text_scope_sync_marker.sql): managed_by = the job name AND synced_at
 * within AGENT_TEXT_SCOPE_SYNC_FRESH_MS of now. A scope anyone narrows by hand (a canary market, a thread list) is
 * written without the marker, or the cron is stopped and its stamp ages out: either way the strict check applies.
 * `raw` is the stored value (text or object) BEFORE normalizeSendPolicy, which drops unknown keys.
 */
export function cronManagedAgentTextScope(raw, nowMs = Date.now()) {
  let row = raw
  if (typeof raw === 'string') { try { row = JSON.parse(raw) } catch { return false } }
  if (!row || typeof row !== 'object' || Array.isArray(row)) return false
  if (clean(row.managed_by) !== AGENT_TEXT_SCOPE_SYNC_JOB) return false
  const synced = Date.parse(clean(row.synced_at))
  return Number.isFinite(synced) && Number.isFinite(nowMs) && synced <= nowMs + 60_000 && nowMs - synced <= AGENT_TEXT_SCOPE_SYNC_FRESH_MS
}
/** The one rule every caller applies: a VERIFIED live hold of the requester counts only inside the cron-managed scope. */
export const scopeHeldByRequester = (raw, verifiedHold, nowMs = Date.now()) => verifiedHold === true && cronManagedAgentTextScope(raw, nowMs)
/**
 * The scope an agent text must fall inside: ai_conversation_send_policy.scope (thread keys, markets, campaigns). It is
 * REQUIRED: with no scope configured nothing is in scope (AGENT_TEXT_SCOPE_NOT_SET; independent review 2026-10-30 — an
 * unset scope used to mean "every lead the grant allows"). A canary lists its contacts or market here explicitly.
 * `heldByRequester` (literal true only; callers compute it with scopeHeldByRequester) = the lead is held NOW by the agent
 * asking to send (a live, unreleased, unexpired action_gateway.lead_assignments row read by the caller:
 * action_gateway.lead_owner) AND the stored scope is the cron-managed one (cronManagedAgentTextScope), whose thread_keys
 * are agntei_agent_text_scope_sync's minute-by-minute copy of exactly those holds: a first answer right after the hold
 * was refused for the copy's lag (ops report REPLY-ROUTING-1223 L2). A hand-narrowed scope keeps the strict check. It
 * never makes an unset scope set, and every later gate (holds, opt-out / suppression, archive, content, caps) still runs.
 */
export function agentTextScopeVerdict(aiPolicy, { thread_key = null, market = null, campaign_id = null, heldByRequester = false } = {}) {
  const s = aiPolicy?.scope || {}
  const set = arr(s.thread_keys).length + arr(s.market_ids).length + arr(s.campaign_ids).length > 0
  if (!set) return deny('AGENT_TEXT_SCOPE_NOT_SET', { scope: 'ai_conversation_send_policy.scope' })
  const inside = (thread_key && arr(s.thread_keys).includes(clean(thread_key))) || (market && arr(s.market_ids).includes(clean(market))) || (campaign_id && arr(s.campaign_ids).includes(clean(campaign_id)))
    || heldByRequester === true
  return inside ? null : deny('LEAD_NOT_IN_AI_SEND_SCOPE', { scope: 'ai_conversation_send_policy.scope' })
}

/**
 * Founder 2026-12-24: a seller who wrote to us is answerable at once. The scope above limits whom we START writing to and
 * is a copy made once a minute from leads and markets; it must never hold back an ANSWER. So LEAD_NOT_IN_AI_SEND_SCOPE is
 * waived for an answer when both facts are proven by the caller: the requesting agent holds the lead NOW, and the text
 * answers the thread's latest unanswered seller message (agentTextPurposeVerdict ok with `answers`). Until the second is
 * read the refusal is only pending: answerMayWaiveScope says whether to go on and read it, answerWaivesScope decides.
 * Nothing else changes: AGENT_TEXT_SCOPE_NOT_SET always refuses, an initiated text (first_touch, followup, reengage,
 * nurture) keeps the scope as written, and the holds, STOP / suppression, wrong number, archive, content, money and cap
 * gates all still run.
 */
export function answerMayWaiveScope(scopeDeny, { purpose, inReplyTo = null, holdsLead = false } = {}) {
  return scopeDeny?.code === 'LEAD_NOT_IN_AI_SEND_SCOPE' && AGENT_TEXT_ANSWER_PURPOSES.includes(purpose) && Boolean(clean(inReplyTo)) && holdsLead === true
}
export function answerWaivesScope(scopeDeny, { purpose, inReplyTo = null, holdsLead = false, purposeVerdict = null } = {}) {
  return answerMayWaiveScope(scopeDeny, { purpose, inReplyTo, holdsLead }) && purposeVerdict?.ok === true && Boolean(clean(purposeVerdict.answers?.id)) && clean(purposeVerdict.answers.id) === clean(inReplyTo)
}

/** The send_queue-shaped row the send-time guard judges (the text as it would be queued). */
export function agentTextGuardRow({ lead, target = null, purpose }) {
  const first = purpose === 'first_touch'
  const answer = AGENT_TEXT_ANSWER_PURPOSES.includes(purpose)
  return {
    id: null, to_phone_number: lead.phone, thread_key: lead.phone, property_id: lead.property_id || target?.property_id || null,
    prospect_id: lead.prospect_id || target?.prospect_id || null, master_owner_id: lead.master_owner_id || target?.master_owner_id || null, phone_id: target?.phone_id || null,
    message_type: first ? 'campaign_opener' : answer ? 'reply' : 'followup', type: first ? 'outbound' : answer ? 'reply' : 'followup', is_first_touch: first, touch_number: first ? 1 : null,
    created_at: new Date().toISOString(), metadata: { send_kind: `agent_text_${purpose}`, is_first_touch: first },
  }
}

/** The recipient-local window for this text NOW (answer: the conversational reply rule; first touch: campaign; else follow-up). */
/** Nothing carrier-reached (any outbound row in the thread history) after the inbound `answers`. Unknown ⇒ false (fail closed). */
export function noOutboundSince(messages, answers) {
  if (!Array.isArray(messages) || !answers) return false
  const i = messages.findIndex((m) => clean(m?.id) === clean(answers.id))
  return i >= 0 && !messages.slice(i + 1).some((m) => m?.direction === 'outbound')
}

export function agentTextWindow({ phone, property = null, purpose, now, answers = null, messages = null }) {
  const zr = resolveRecipientZones({ recipientPhone: phone, propertyGeography: property ? { state: property.property_address_state || null, zip: property.property_address_zip || null } : null })
  const answer = AGENT_TEXT_ANSWER_PURPOSES.includes(purpose)
  // founder 2026-12-23: an answer to the latest unanswered inbound with no carrier-reached outbound after it has the 12 h window
  const agentAnswer = answer && Boolean(answers) && noOutboundSince(messages, answers)
  const timing = evaluateReplyTiming({ purpose: answer ? 'reply' : purpose === 'first_touch' ? 'campaign' : 'followup', at: now, zones: zr.zones, jurisdictions: zr.jurisdictions, agentAnswer,
    ...(answer && answers ? { inboundId: clean(answers.id), inboundAt: answers.at || null, queuedAt: now } : {}) })
  return { timing, zones: zr }
}

/**
 * The contact guards after the holds and the thread's permission (callers run those first, in the pool read's order):
 * the AI send scope (when a policy is handed in), the send-time contact guard, the pre-send eligibility engine, the window.
 */
export async function evaluateAgentTextContactGuards({ supabase, lead, target = null, purpose, aiPolicy = null, prospect = null, property = null, now, holdChecker = null, answers = null, messages = null, window = true }) {
  if (!lead?.phone) return deny('LEAD_NOT_FOUND')
  // the scope itself is judged by the callers first; here only when a policy is handed in
  if (aiPolicy) {
    const sc = agentTextScopeVerdict(aiPolicy, { thread_key: lead.phone, market: target?.market || null, campaign_id: lead.campaign_id || target?.campaign_id || null })
    if (sc) return sc
  }
  const row = agentTextGuardRow({ lead, target, purpose })
  let g
  try {
    const facts = await loadSendTimeContactFacts(supabase, row, { automationHoldChecker: holdChecker })
    g = evaluateSendTimeContactGuard(row, facts, { now: Date.parse(now) })
  } catch (e) {
    g = { blocked: true, reason: 'send_time_guard_read_failed', detail: { error: clean(e?.message).slice(0, 80) } }
  }
  if (g.blocked) {
    const r = clean(g.reason)
    return deny(/^already_contacted/.test(r) ? 'ALREADY_CONTACTED' : r === 'automation_hold_active' ? 'AUTOMATION_HOLD' : 'CONTACT_NOT_ELIGIBLE', { reason: r, rule: /^already_contacted/.test(r) ? 'first_touch_opener' : null })
  }
  const contact = { ...(prospect || {}), ...(target?.identity_status && lower(target.identity_status) === 'verified' ? { identity_alignment: { status: 'verified' } } : {}) }
  const pe = evaluatePreSendEligibility(contact, purpose === 'first_touch' ? {} : { allow_identity_unknown: true })
  if (!pe.eligible) return deny('PRESEND_INELIGIBLE', { reason: pe.reason, block_reason: pe.block_reason })
  if (!window) return { ok: true, code: null, evidence: { purpose, guard: 'clear', presend: pe.reason } }
  const { timing, zones } = agentTextWindow({ phone: lead.phone, property, purpose, now, answers, messages })
  if (timing.lawful !== true) return deny('OUTSIDE_RECIPIENT_WINDOW', { next_permitted_at: timing.next_permitted_at || null, zones: timing.zones })
  return { ok: true, code: null, evidence: { purpose, guard: 'clear', presend: pe.reason, window: timing.basis || 'lawful', zones: timing.zones }, timing, zones }
}

/** The day caps as the gateway reads them (the worker's reservation is the binding check). */
export function agentTextCapVerdict({ usage = {}, policy = DEFAULT_AGENT_TEXT_POLICY, purpose }) {
  if (Number(usage.lead_today) >= (Number(policy.max_per_lead_per_day) || 0)) return deny('DAILY_LEAD_CAP_REACHED', { cap: Number(policy.max_per_lead_per_day) || 0 })
  if (AGENT_TEXT_INITIATED_PURPOSES.includes(purpose) && Number(usage.initiated_today) >= (Number(policy.max_initiated_per_lead_per_day) || 0)) return deny('DAILY_INITIATED_CAP_REACHED', { cap: Number(policy.max_initiated_per_lead_per_day) || 0 })
  if (Number(usage.global_today) >= (Number(policy.max_per_day_global) || 0)) return deny('DAILY_GLOBAL_CAP_REACHED', { cap: Number(policy.max_per_day_global) || 0 })
  return null
}

/** The attribution as it is stored (the database normalizes the same way): the six keys, strings, trimmed, ≤ 200 chars. */
export function normalizeAttribution(a = {}) {
  const out = {}
  for (const k of ['employee', 'model', 'provider', 'route', 'session_id', 'turn_id']) if (typeof a?.[k] === 'string' && clean(a[k])) out[k] = clean(a[k]).slice(0, 200)
  return out
}
