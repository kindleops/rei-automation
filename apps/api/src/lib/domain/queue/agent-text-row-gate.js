// QUEUE-RUNNER GATE for AGENT-COMPOSED TEXTS (Action Gateway queue_agent_text, link #32) — runs ONLY for rows stamped
// metadata.agent_text_intent_id; every other row is untouched (applies:false, no reads). It REPLACES the AI reply row
// gate for these rows (ai-conversation-row-gate.js returns applies:false for them): that gate certifies LeadCommand's
// own writer behind ai_conversation_send_enabled, and LeadCommand wrote nothing here — an agent text depends on its OWN
// switch (ai_agent_text_enabled), never on the reply engine's.
//
//   the agent-text activation (public.lc_agent_text_activation: BOTH emergency stops — R2 agent.runtime_limits and
//   queue_emergency_stop_at — and ai_agent_text_enabled + its policy) not available           → CANCEL (nothing sent)
//   the activation / the record / the holder / the inbounds unreadable                           → DEFER (fail closed)
//   DUE and not sent for more than AGENT_TEXT_MAX_AGE_MS (2 h): held through a stop, an outage or a hold → CANCEL (expired)
//     (agentTextDueAgeMs: from when it was written, minus the time LeadCommand itself parked it for the recipient's
//     quiet hours — the resume drain's outside_local_window replan, each park at most MAX_WINDOW_PARK_MS;
//     ops report REPLY-ROUTING-1223 L1)
//   the immutable ai_generated_messages record (kind agent_text) missing, not this intent's, or its body / hash not the
//   row's body (verifyAiGeneratedRecordForRow)                                                     → CANCEL
//   the record's author no longer holds the lead (released / transferred: one holder at a time)   → CANCEL
//   the automation-hold registry holds the thread                                                 → DEFER
//   any seller message since the text was written (an answer: since the inbound it answers)       → CANCEL (stale: the
//                                                                                                    agent re-reads and writes again)
//   any OTHER outbound to the seller since the text was written (a person's manual send from the
//   inbox, another path)                                                                           → CANCEL (stale: one
//                                                                                                    voice at a time)
//   the recipient-local window closed (an answer: the in-session rule, else 08:00–21:00)          → CANCEL with the next
//                                                                                                    permitted time (never sent late silently)
//   otherwise → proceed: every existing guard (send-time contact guard, template authority, cadence, duplicate, sender
//   routing, the final sender-continuity check) still runs, unchanged.
import { verifyAiGeneratedRecordForRow, sealedThreadRef } from '@/lib/domain/messages/ai-generated-message.js'
import { evaluateReplyTiming, rowRecipientZones } from '@/lib/domain/queue/reply-timing.js'
import { checkAutomationHoldPort } from '@/lib/domain/holds-port/automation-hold-port.js'
import { MAX_WINDOW_PARK_MS } from '@/lib/domain/queue/resume-drain-policy.js'

export const AGENT_TEXT_ROW_GATE_VERSION = 'agent-text.row-gate.v3'
export const AGENT_TEXT_MAX_AGE_MS = 2 * 60 * 60 * 1000
const clean = (v) => String(v ?? '').trim()
const meta = (row) => (row?.metadata && typeof row.metadata === 'object' ? row.metadata : {})

/**
 * How long an agent text has been DUE and not sent (ms), or null when its write time is unknown. A text is due from when
 * it was written, except while LeadCommand itself parked it for the recipient's quiet hours: a resume-drain replan for
 * the recipient-local window (metadata.resume_drain, action 'replan', reason 'outside_local_window': when it parked the
 * row and the time it scheduled it for; earlier such parks of the same row in resume_drain.prior_parks). Each park is
 * credited (not age) from the time it parked the row to its due time (never later than now; for the current park never
 * later than the row's own scheduled_for_utc), and ONLY when it is a coherent, real quiet-hours park: parked after the
 * text was written, due after it was parked, not overlapping another park, and no longer than MAX_WINDOW_PARK_MS (the
 * longest park the drain can produce, from its window constants). A record claiming more is ignored entirely. Every
 * other deferral (refusal backoff, a stale-reply re-evaluation, a stop, an outage) is age.
 * Founder rule kept: a text is sent promptly once due, or not at all (ops report REPLY-ROUTING-1223 L1, review 5cb8bffe).
 */
export function agentTextDueAgeMs(row = {}, nowMs = Date.now()) {
  const writtenAt = Date.parse(clean(meta(row).agent_text?.generated_at) || clean(row.created_at))
  if (!Number.isFinite(writtenAt)) return null
  const d = meta(row).resume_drain
  if (!d || typeof d !== 'object' || Array.isArray(d)) return nowMs - writtenAt
  const isPark = (x) => x && typeof x === 'object' && clean(x.action) === 'replan' && clean(x.reason) === 'outside_local_window'
  const rowDue = Date.parse(clean(row.scheduled_for_utc) || clean(row.scheduled_for))
  const parks = [...(Array.isArray(d.prior_parks) ? d.prior_parks : []).filter(isPark).map((x) => ({ at: Date.parse(clean(x.at)), due: Date.parse(clean(x.scheduled_for_utc)) })),
    ...(isPark(d) ? [{ at: Date.parse(clean(d.at)), due: (() => { const t = Date.parse(clean(d.scheduled_for_utc)); return Number.isFinite(t) && Number.isFinite(rowDue) ? Math.min(t, rowDue) : t })() }] : [])]
    .filter((p) => Number.isFinite(p.at) && Number.isFinite(p.due) && p.at >= writtenAt && p.due > p.at && p.due - p.at <= MAX_WINDOW_PARK_MS)
    .sort((a, b) => a.at - b.at)
  let credited = 0
  let lastEnd = writtenAt
  for (const p of parks) {
    if (p.at < lastEnd) continue // overlaps an earlier park: not credited twice
    credited += Math.max(0, Math.min(p.due, nowMs) - p.at)
    lastEnd = p.due
  }
  return nowMs - writtenAt - credited
}

export function isAgentTextRow(row = {}) {
  return Boolean(clean(meta(row).agent_text_intent_id))
}

/** Default readers (service_role). */
export async function readAgentTextActivation(supabase) {
  if (!supabase?.rpc) return { read_failed: true }
  const r = await supabase.rpc('lc_agent_text_activation', {})
  if (r?.error || !r?.data) return { read_failed: true }
  return r.data
}
/** The agent holding the lead of a thread key NOW (link #32's lc_agent_lead_holder). Without link #32 nobody holds a lead. */
export async function readLeadHolder(supabase, threadKey, { strict = true } = {}) {
  // strict (the agent-text gate): no client ⇒ unreadable. Not strict (the AI reply gate, which runs with or without
  // link #32): a client with no rpc surface cannot carry the link ⇒ nobody holds the lead.
  if (!supabase?.rpc) return strict ? { read_failed: true } : { read_failed: false, agent_id: null, link_absent: true }
  let r
  try { r = await supabase.rpc('lc_agent_lead_holder', { p_thread_key: threadKey }) } catch { return { read_failed: true } }
  if (r?.error) return /PGRST202|42883|does not exist|Could not find the function/i.test(`${r.error.code || ''} ${r.error.message || ''}`) ? { read_failed: false, agent_id: null, link_absent: true } : { read_failed: true }
  return { read_failed: false, agent_id: typeof r?.data === 'string' && r.data ? r.data : null }
}
/** Outbound messages on the thread after `since` (a person's manual send, any other path): ids and times only. */
export async function loadOutboundsSince(supabase, threadKey, since) {
  if (!supabase?.from || !clean(threadKey) || !clean(since)) return { read_failed: true, rows: [] }
  const r = await supabase.from('message_events').select('id,created_at').eq('thread_key', threadKey).eq('direction', 'outbound').gt('created_at', since).order('created_at', { ascending: true }).limit(20)
  if (r?.error) return { read_failed: true, rows: [] }
  return { read_failed: false, rows: r?.data || [] }
}
export async function loadInboundsSince(supabase, threadKey, since) {
  if (!supabase?.from || !clean(threadKey) || !clean(since)) return { read_failed: true, rows: [] }
  const r = await supabase.from('message_events').select('id,created_at').eq('thread_key', threadKey).eq('direction', 'inbound').gt('created_at', since).order('created_at', { ascending: true }).limit(20)
  if (r?.error) return { read_failed: true, rows: [] }
  return { read_failed: false, rows: r?.data || [] }
}

/**
 * @param {object} row send_queue row
 * @param {{ readActivation: Function, loadRecord: (queueKey) => Promise<{record, read_failed}>, readHolder: (threadKey) => Promise<{agent_id, read_failed}>,
 *           loadInbounds: (threadKey, since) => Promise<{rows, read_failed}>, now?: string, automationHoldChecker?: Function|null }} deps
 * @returns {Promise<{ applies: boolean, action?: 'proceed'|'cancel'|'defer', reason?: string, next_permitted_at?: string|null }>}
 */
export async function evaluateAgentTextRowGate(row = {}, { readActivation, loadRecord, readHolder, loadInbounds, loadOutbounds = null, readLeadArchive = null, now = new Date().toISOString(), automationHoldChecker = null } = {}) {
  if (!isAgentTextRow(row)) return { applies: false }
  const m = meta(row)
  const call = async (fn, ...a) => { try { return typeof fn === 'function' ? await fn(...a) : null } catch { return null } }
  const a = await call(readActivation)
  if (!a || a.read_failed) return { applies: true, action: 'defer', reason: 'agent_text_activation_unreadable' }
  if (a.available !== true) return { applies: true, action: 'cancel', reason: `agent_text_unavailable_at_send:${clean(a.code).toLowerCase() || 'off'}` }
  // a text is sent promptly or not at all: one DUE and not sent for more than AGENT_TEXT_MAX_AGE_MS (held through an
  // emergency stop, an outage or a long hold) is cancelled, and the agent decides again on what is true now. The time
  // LeadCommand parked it for the recipient's quiet hours is not age (agentTextDueAgeMs).
  const dueAge = agentTextDueAgeMs(row, Date.parse(now))
  if (dueAge != null && dueAge > AGENT_TEXT_MAX_AGE_MS) return { applies: true, action: 'cancel', reason: 'agent_text_expired' }
  // the body must equal its IMMUTABLE ledger record (kind agent_text, bound to this intent)
  const lookup = await call(loadRecord, row.queue_key)
  if (!lookup || lookup.read_failed) return { applies: true, action: 'defer', reason: 'agent_text_record_unreadable' }
  const v = verifyAiGeneratedRecordForRow(row, lookup.record)
  if (!v.ok) return { applies: true, action: 'cancel', reason: v.reason }
  if (clean(lookup.record?.record_kind) !== 'agent_text') return { applies: true, action: 'cancel', reason: 'agent_text_record_wrong_kind' }
  if (clean(lookup.record?.thread_ref) !== sealedThreadRef(row.thread_key)) return { applies: true, action: 'cancel', reason: 'agent_text_record_wrong_thread' }
  // ONE holder: the author must still hold the lead (a release / a transfer stops what it queued)
  const h = await call(readHolder, row.thread_key)
  if (!h || h.read_failed) return { applies: true, action: 'defer', reason: 'agent_text_lead_holder_unreadable' }
  if (!clean(h.agent_id) || clean(h.agent_id) !== clean(m.agent_id)) return { applies: true, action: 'cancel', reason: 'agent_text_author_no_longer_holds_lead' }
  // link 10: an archived lead (sold, unavailable, duplicate, dead) is out of active work — nothing more is sent to it
  if (typeof readLeadArchive === 'function') {
    const ar = await call(readLeadArchive, row.thread_key)
    if (!ar || ar.read_failed) return { applies: true, action: 'defer', reason: 'agent_text_lead_archive_unreadable' }
    if (ar.archived === true) return { applies: true, action: 'cancel', reason: 'agent_text_lead_archived' }
  }
  const hold = await checkAutomationHoldPort({ threadKey: row.thread_key, propertyId: row.property_id || null, masterOwnerId: row.master_owner_id || null, capability: 'outbound_send' }, { checker: automationHoldChecker })
  if (hold.held) return { applies: true, action: 'defer', reason: `agent_text_automation_hold:${hold.hold_type}` }
  // anything the seller wrote after the text was written (an answer: after the inbound it answers) makes it stale
  const at = m.agent_text || {}
  const since = clean(at.inbound_received_at) || clean(at.generated_at)
  const newer = await call(loadInbounds, row.thread_key, since)
  if (!newer || newer.read_failed) return { applies: true, action: 'defer', reason: 'agent_text_latest_inbound_unreadable' }
  if ((newer.rows || []).some((x) => clean(x.id) !== clean(at.in_reply_to_message_id))) return { applies: true, action: 'cancel', reason: 'agent_text_stale_new_inbound' }
  // anyone else who texted the seller since (a person from the inbox, another path) makes it stale too (G10)
  if (typeof loadOutbounds === 'function') {
    // a 12 h answer (marker proven at enqueue): anything sent after its inbound makes it stale; an unmarked answer keeps the
    // generated_at boundary (a follow-up that crossed with the seller's reply must not make the seller unanswerable)
    const out = await call(loadOutbounds, row.thread_key, (m.agent_answer_window_12h === true && Boolean(clean(at.in_reply_to_message_id)) && clean(at.inbound_received_at)) || clean(at.generated_at) || since)
    if (!out || out.read_failed) return { applies: true, action: 'defer', reason: 'agent_text_latest_outbound_unreadable' }
    if ((out.rows || []).length) return { applies: true, action: 'cancel', reason: 'agent_text_stale_new_outbound' }
  }
  // the recipient-local window NOW (the zones stamped at enqueue); closed ⇒ cancelled with the next permitted time
  const answer = Boolean(clean(at.in_reply_to_message_id))
  const timing = evaluateReplyTiming({ purpose: answer ? 'reply' : clean(at.purpose) === 'first_touch' ? 'campaign' : 'followup', at: now, zones: rowRecipientZones(row) || [],
    jurisdictions: Array.isArray(m.recipient_jurisdictions) ? m.recipient_jurisdictions : [],
    ...(answer ? { agentAnswer: m.agent_answer_window_12h === true, inboundId: clean(at.in_reply_to_message_id), inboundAt: clean(at.inbound_received_at) || null, queuedAt: clean(row.created_at) || now } : {}) })
  if (timing.lawful !== true) return { applies: true, action: 'cancel', reason: 'agent_text_outside_recipient_window_at_send', next_permitted_at: timing.next_permitted_at || null }
  return { applies: true, action: 'proceed', reason: 'agent_text_gate_open', timing }
}

export function agentTextRowCancelPayload(row = {}, { now = new Date().toISOString(), reason, next_permitted_at = null, by = 'agent_text_row_gate' } = {}) {
  return {
    queue_status: 'cancelled', paused_reason: reason, is_locked: false, locked_at: null, lock_token: null, updated_at: now,
    metadata: { ...(row?.metadata || {}), skip_reason: reason, final_queue_status: 'cancelled', cancelled_by: by, finalized_at: now, ...(next_permitted_at ? { next_permitted_at } : {}) },
  }
}
