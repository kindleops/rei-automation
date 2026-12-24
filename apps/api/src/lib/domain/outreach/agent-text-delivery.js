// AGENT-TEXT DELIVERY RECOVERY (founder directive 2026-12-22; incident 2026-12-22 22:23Z).
// One mechanism for every seller reply an agent asked for and LeadCommand did not (provably) send:
//   * the delivery-state taxonomy LeadCommand reports to AGNTEI per intent;
//   * the allowance release for a reply that DEFINITIVELY never reached a provider (public.lc_agent_text_release_unsent);
//   * the automatic post-brake recovery: a brake-held agent-reply row is closed as not_sent (never reactivated as-is: the
//     P0 principle stands), its allowance released, and the reply re-offered to the agent as `recoverable` on the feed;
//   * the stale-allowance self-heal a NEW submission performs, and the refusal of a draft that was already not_sent;
//   * the uncertain-row reconcile against TextGrid (never a release).
// CAMPAIGN rows are NOT recovered here: a brake-held campaign row stays in paused_operator_review (P0) until an operator
// requeues/cancels it; the campaign feeder then re-feeds the target as a new row (its own dedupe + gates). Only rows
// with metadata.agent_text_intent_id (agent texts) are ever closed or released by this module.
// Nothing in this module sends, and nothing deletes.
import { rowProviderEvidence, attemptBlockers } from '@/lib/domain/queue/processing-lease-recovery.js'
import { loadQueueRowAttemptEvidence } from '@/lib/domain/communications/queue-row-attempt-evidence.js'
import { appendLeadEvent } from '@/lib/domain/outreach/lead-events.js'

export const AGENT_TEXT_DELIVERY_VERSION = 'lc.agent-text-delivery.v1'
/** The per-intent delivery taxonomy (the contract AGNTEI codes against). */
export const AGENT_TEXT_DELIVERY_STATES = Object.freeze(['not_sent', 'queued', 'provider_accepted', 'delivered', 'failed', 'cancelled', 'uncertain'])
/** Reason of a row closed by the brake recovery (prefix `send_brake` marks a RECOVERABLE not_sent). */
export const BRAKE_RECOVERY_REASON = 'send_brake_cleared'
/** A recovery intent's queue priority: below a fresh reply (5; the runner sends higher first), never above. */
export const RECOVERY_SEND_PRIORITY = 3
/** The only reason code the release writer accepts together with a TextGrid-proven no-send. */
export const TEXTGRID_NO_SEND_REASON = 'textgrid_confirmed_no_send'
export const NO_SID_WINDOW_BEFORE_MS = 2 * 60_000
export const NO_SID_WINDOW_AFTER_MS = 30 * 60_000

const clean = (v) => String(v ?? '').trim()
const lower = (v) => clean(v).toLowerCase()
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {})
const WAITING = new Set(['queued', 'scheduled', 'pending', 'ready', 'approved', 'retry'])
const REVIEW = new Set(['paused_operator_review', 'held', 'paused', 'quarantine'])
const TERMINAL_UNSENT = new Set(['cancelled', 'canceled', 'expired', 'failed', 'failed_transport', 'blocked'])

export function isAgentTextRow(row = {}) {
  const m = obj(row.metadata)
  if (!clean(m.agent_text_intent_id)) return false
  return lower(row.message_type || m.action_type) === 'agent_text' || clean(row.message_origin || m.message_origin) === 'ai_generated'
}
export const intentIdOfRow = (row = {}) => clean(obj(row.metadata).agent_text_intent_id) || clean(row.queue_key).replace(/^agent_text:/, '') || null

function ambiguousFlags(m) {
  const pe = obj(m.provider_error)
  return Boolean(m.no_sid_ambiguous_send || m.ambiguous_send || m.delivery_possibility === 'possible' || pe.failure_class === 'provider_ambiguous_accept' || m.failure_bucket === 'provider_no_sid')
}

/**
 * The delivery state of ONE agent-text queue row. Pure. `attempts` are the row's §11 attempts; `carrier` =
 * { delivered?, undelivered? } from the ledger lifecycle. Unreadable evidence is never "unsent": it is `uncertain`.
 */
export function classifyAgentTextDelivery({ row = null, attempts = [], attempts_readable = true, carrier = {} } = {}) {
  if (!row) return { delivery_state: 'not_sent', provider_attempted: false, definitively_unsent: true, reason: 'no_queue_row', blockers: [] }
  const m = obj(row.metadata)
  const status = lower(row.queue_status)
  const evidence = rowProviderEvidence(row)
  const attemptB = (attempts || []).flatMap((a) => attemptBlockers(a))
  if (status === 'delivered' || row.delivered_at || carrier.delivered) return { delivery_state: 'delivered', provider_attempted: true, definitively_unsent: false, reason: 'delivered', blockers: evidence }
  if (evidence.length && (['failed', 'failed_transport'].includes(status) || carrier.undelivered)) return { delivery_state: 'failed', provider_attempted: true, definitively_unsent: false, reason: 'provider_attempt_failed', blockers: evidence }
  if (evidence.length) return { delivery_state: 'provider_accepted', provider_attempted: true, definitively_unsent: false, reason: 'provider_accepted', blockers: evidence }
  if (ambiguousFlags(m) || ['processing', 'sending'].includes(status)) return { delivery_state: 'uncertain', provider_attempted: true, definitively_unsent: false, reason: ['processing', 'sending'].includes(status) ? 'in_flight' : 'ambiguous_provider_outcome', blockers: ['ambiguous'] }
  // a lock on a TERMINAL row is a stale leftover unless its lease is live (is_locked with a future / unknown timeout)
  const terminal = TERMINAL_UNSENT.has(status)
  const timeout = Date.parse(clean(m.processing_timeout_at))
  const leaseLive = Boolean(row.is_locked) && (Number.isNaN(timeout) || timeout > Date.now())
  if ((row.is_locked || clean(row.lock_token)) && !(terminal && !leaseLive)) return { delivery_state: 'uncertain', provider_attempted: false, definitively_unsent: false, reason: 'row_claimed', blockers: ['row_claimed'] }
  if (obj(m.lease_recovery).operator_review_required === true) return { delivery_state: 'uncertain', provider_attempted: false, definitively_unsent: false, reason: 'operator_review_required', blockers: ['operator_review_required'] }
  if (!attempts_readable) return { delivery_state: 'uncertain', provider_attempted: false, definitively_unsent: false, reason: 'attempt_ledger_unreadable', blockers: ['attempt_ledger_unreadable'] }
  if (attemptB.length) return { delivery_state: 'uncertain', provider_attempted: true, definitively_unsent: false, reason: 'attempt_evidence', blockers: [...new Set(attemptB)] }
  if (WAITING.has(status)) return { delivery_state: 'queued', provider_attempted: false, definitively_unsent: false, reason: 'queued', blockers: [] }
  if (status === 'cancelled' || status === 'canceled') return { delivery_state: 'cancelled', provider_attempted: false, definitively_unsent: true, reason: 'cancelled_before_provider', blockers: [] }
  return { delivery_state: 'not_sent', provider_attempted: false, definitively_unsent: true, reason: REVIEW.has(status) ? `held_${status}` : `terminal_${status || 'unknown'}`, blockers: [] }
}

async function loadAttempts(supabase, rowId) {
  const ev = await loadQueueRowAttemptEvidence(supabase, [String(rowId)])
  return { attempts_readable: ev.ok, attempts: ev.byRow.get(String(rowId)) || [] }
}

/**
 * Is this intent PROVABLY an agent text? (an agent_text queue row, an ai record of kind agent_text, or a queue_agent_text
 * action intent). inbound_reply / the day caps are SHARED with the template engine, R3 and the seller-reply executor:
 * anything not provably an agent text is never released or healed here.
 */
export async function isProvableAgentText(supabase, { intentId, row = null } = {}) {
  const id = clean(intentId)
  if (row && isAgentTextRow(row) && intentIdOfRow(row) === id) return true
  try {
    const m = await supabase.from('ai_generated_messages').select('id').eq('queue_key', `agent_text:${id}`).eq('record_kind', 'agent_text').limit(1)
    if (!m?.error && (m?.data || []).length) return true
    const l = await supabase.rpc('lc_seller_action_load', { p_intent_id: id })
    return !l?.error && clean(l?.data?.intent?.action) === 'queue_agent_text'
  } catch { return false }
}

/** Publish the delivery state on the agents' feed (never blocks; ids and codes only). */
export async function publishAgentTextDelivery(supabase, { intentId, state, row = null, reason = null, allowanceReleased = false, recoverable = false, providerAttempted = false, threadKey = null } = {}) {
  if (!AGENT_TEXT_DELIVERY_STATES.includes(state) || !clean(intentId)) return { ok: false, reason: 'not_published' }
  const m = obj(row?.metadata)
  return appendLeadEvent(supabase, {
    kind: 'delivery_changed', eventKey: `${clean(intentId)}:ds_${state}${recoverable ? '_recoverable' : ''}`, threadKey: threadKey || clean(row?.thread_key) || null,
    payload: { action: 'queue_agent_text', intent_id: clean(intentId), delivery_state: state, provider_attempted: Boolean(providerAttempted), allowance_released: Boolean(allowanceReleased), recoverable: Boolean(recoverable),
      reason: clean(reason).replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 60) || null, queue_row_id: clean(row?.id) || null, agent_id: clean(m.agent_id) || null, purpose: clean(obj(m.agent_text).purpose) || null,
      source: 'delivery_recovery', contract: AGENT_TEXT_DELIVERY_VERSION },
  })
}

/**
 * Release the allowance of ONE agent text that DEFINITIVELY never reached a provider. Reads the row and its §11 attempts
 * FRESH, classifies, and only then calls the DB writer (which re-checks every fact and refuses on any evidence).
 * `closeRow` (brake recovery only) lets the writer close a held/paused row as cancelled; otherwise a live row is refused.
 */
export async function releaseUnsentAgentText(supabase, { intentId, reason, closeRow = false, row: given = null, publish = true, confirmedNoSend = false } = {}) {
  if (confirmedNoSend && clean(reason) !== TEXTGRID_NO_SEND_REASON) return { ok: false, code: 'INVALID_INPUT', allowance_released: false }
  const id = clean(intentId)
  if (!id || !clean(reason)) return { ok: false, code: 'INVALID_INPUT', allowance_released: false }
  let row = given
  try {
    if (!row || !clean(row.id)) {
      const r = await supabase.from('send_queue').select('*').eq('queue_key', `agent_text:${id}`).limit(1)
      if (r?.error) return { ok: false, code: 'QUEUE_UNREADABLE', delivery_state: 'uncertain', allowance_released: false }
      row = (Array.isArray(r?.data) ? r.data[0] : r?.data) || null
    }
    if (!(await isProvableAgentText(supabase, { intentId: id, row }))) return { ok: false, code: 'NOT_AGENT_TEXT', delivery_state: 'uncertain', allowance_released: false }
    let verdict
    let loadedAttempts = []
    if (!row) verdict = classifyAgentTextDelivery({ row: null })
    else {
      const a = await loadAttempts(supabase, row.id)
      loadedAttempts = a.attempts
      if (confirmedNoSend && !a.attempts_readable) return { ok: false, code: 'NOT_DEFINITIVELY_UNSENT', delivery_state: 'uncertain', provider_attempted: false, reason: 'attempt_ledger_unreadable', allowance_released: false }
      verdict = classifyAgentTextDelivery({ row, ...a })
      const status = lower(row.queue_status)
      if (verdict.definitively_unsent && !TERMINAL_UNSENT.has(status) && !(closeRow && (WAITING.has(status) || REVIEW.has(status)))) verdict = { ...verdict, definitively_unsent: false, delivery_state: 'queued', reason: 'row_still_live' }
    }
    if (confirmedNoSend && row) {
      // TextGrid proved no message left: the attempt-ledger / ambiguity refusals are relaxed, nothing else (a provider id, an in-flight status, a live claim, an operator review all still refuse)
      const st = lower(row.queue_status)
      const m0 = obj(row.metadata)
      const hardAttempt = loadedAttempts.some((x) => clean(x.provider_message_id) || x.provider_response_received_at || (x.http_status !== null && x.http_status !== undefined))
      const live = hardAttempt || rowProviderEvidence(row).length || ['processing', 'sending', 'sent', 'delivered'].includes(st) || row.is_locked || obj(m0.lease_recovery).operator_review_required === true || WAITING.has(st) && !closeRow
      verdict = live ? verdict : { delivery_state: st === 'cancelled' || st === 'canceled' ? 'cancelled' : 'not_sent', provider_attempted: false, definitively_unsent: true, reason: TEXTGRID_NO_SEND_REASON, blockers: [] }
    }
    if (!verdict.definitively_unsent) return { ok: false, code: 'NOT_DEFINITIVELY_UNSENT', delivery_state: verdict.delivery_state, provider_attempted: verdict.provider_attempted, reason: verdict.reason, allowance_released: false }
    const r = confirmedNoSend
      ? await supabase.rpc('lc_agent_text_release_unsent', { p_intent_id: id, p_reason: clean(reason), p_close_row: Boolean(closeRow), p_confirmed_no_send: true })
      : await supabase.rpc('lc_agent_text_release_unsent', { p_intent_id: id, p_reason: clean(reason), p_close_row: Boolean(closeRow) })
    if (r?.error || r?.data?.ok !== true) return { ok: false, code: r?.data?.code || 'RELEASE_FAILED', delivery_state: r?.data?.delivery_state || 'uncertain', provider_attempted: Boolean(r?.data?.provider_attempted), allowance_released: false }
    const recoverable = clean(reason).startsWith('send_brake')
    if (publish) await publishAgentTextDelivery(supabase, { intentId: id, state: r.data.delivery_state, row, reason, allowanceReleased: true, recoverable })
    return { ok: true, delivery_state: r.data.delivery_state, allowance_released: true, recoverable, provider_attempted: false, superseded: r.data.superseded === true, queue_row_id: r.data.queue_row_id || null }
  } catch {
    return { ok: false, code: 'RELEASE_THREW', delivery_state: 'uncertain', allowance_released: false }
  }
}

/**
 * Self-heal of a stale reservation: a NEW submission for an inbound found the reply allowance held by ANOTHER intent. If
 * that intent's text is definitively unsent its allowance is released and the caller may retry. A holder that is live,
 * in progress, attempted or uncertain is never touched.
 */
export async function healStaleInboundAllowance(supabase, { inboundId, intentId } = {}) {
  try {
    const r = await supabase.from('idempotency_ledger').select('status,claim_token').eq('scope', 'inbound_reply').eq('key', clean(inboundId)).limit(1)
    if (r?.error) return { healed: false, code: 'LEDGER_UNREADABLE', holder_intent_id: null }
    const hold = (Array.isArray(r?.data) ? r.data[0] : r?.data) || null
    if (!hold) return { healed: true, code: 'NO_HOLDER', holder_intent_id: null }
    const holder = clean(hold.claim_token)
    if (holder === clean(intentId)) return { healed: false, code: 'HELD_BY_THIS_INTENT', holder_intent_id: holder }
    const q = await supabase.from('send_queue').select('*').eq('queue_key', `agent_text:${holder}`).limit(1)
    if (q?.error) return { healed: false, code: 'QUEUE_UNREADABLE', holder_intent_id: holder }
    const row = (Array.isArray(q?.data) ? q.data[0] : q?.data) || null
    // a 'processing' reservation with no queue row yet may be a live executor between reserve and insert: never touched
    if (!row && lower(hold.status) === 'processing') return { healed: false, code: 'HOLDER_IN_PROGRESS', holder_intent_id: holder }
    if (!row && lower(hold.status) === 'failed') return { healed: true, code: 'ALREADY_RELEASED', holder_intent_id: holder }
    // the reservation is shared with the template engine / R3 / seller reply: a holder that is not provably an agent text is never touched
    if (!(await isProvableAgentText(supabase, { intentId: holder, row }))) return { healed: false, code: 'HOLDER_NOT_AGENT_TEXT', holder_intent_id: holder }
    const rel = await releaseUnsentAgentText(supabase, { intentId: holder, reason: 'stale_reservation_unsent', row })
    if (rel.ok) return { healed: true, code: 'RELEASED', holder_intent_id: holder, delivery_state: rel.delivery_state }
    return { healed: false, code: rel.code === 'NOT_DEFINITIVELY_UNSENT' ? (rel.delivery_state === 'uncertain' ? 'HOLDER_UNCERTAIN' : 'HOLDER_ANSWERED') : rel.code, holder_intent_id: holder, delivery_state: rel.delivery_state }
  } catch {
    return { healed: false, code: 'HEAL_THREW', holder_intent_id: null }
  }
}

/**
 * Was the inbound an answer reservation is for ALREADY answered by another row? (any outbound on its thread after it:
 * e.g. a founder requeue that went out as a fresh row, a person's inbox send, another engine). Then the reservation is
 * LEFT as it is (INBOUND_ANSWERED_ELSEWHERE): releasing it could only let a second answer to the same message through.
 * Unreadable / unknown / mismatched facts are never "unanswered" (readable:false; the caller leaves it).
 */
export async function inboundAnsweredElsewhere(supabase, { inboundId, threadKey = null } = {}) {
  try {
    if (!clean(inboundId)) return { readable: false, answered: null }
    const i = await supabase.from('message_events').select('id,thread_key,direction,created_at').eq('id', clean(inboundId)).limit(1)
    if (i?.error) return { readable: false, answered: null }
    const inbound = (Array.isArray(i?.data) ? i.data[0] : i?.data) || null
    const tk = clean(inbound?.thread_key)
    if (!inbound || !tk || !clean(inbound.created_at) || (clean(threadKey) && tk !== clean(threadKey))) return { readable: false, answered: null }
    const o = await supabase.from('message_events').select('id,created_at').eq('thread_key', tk).eq('direction', 'outbound').gt('created_at', clean(inbound.created_at)).limit(1)
    if (o?.error) return { readable: false, answered: null }
    return { readable: true, answered: (o?.data || []).length > 0 }
  } catch { return { readable: false, answered: null } }
}

/**
 * The queue runner's release after ITS OWN cancel of an agent-text row (no provider attempt): an answer's reservation is
 * released only when its inbound was not answered by another row since (inboundAnsweredElsewhere); an initiated text
 * has no inbound reservation (its day slots are released). The writer then re-reads the row fresh under a lock and
 * refuses on any provider evidence, a live claim or a row that is not terminal. Never throws.
 */
export async function releaseCancelledAgentTextRow(supabase, { row, reason } = {}) {
  try {
    const id = intentIdOfRow(row || {})
    if (!id || !isAgentTextRow(row || {})) return { ok: false, code: 'NOT_AGENT_TEXT', allowance_released: false }
    const inboundId = clean(obj(obj(row.metadata).agent_text).in_reply_to_message_id)
    if (inboundId) {
      const a = await inboundAnsweredElsewhere(supabase, { inboundId, threadKey: row.thread_key || null })
      if (!a.readable) return { ok: false, code: 'OUTBOUND_HISTORY_UNREADABLE', allowance_released: false }
      if (a.answered) return { ok: false, code: 'INBOUND_ANSWERED_ELSEWHERE', allowance_released: false }
    }
    return await releaseUnsentAgentText(supabase, { intentId: id, reason })
  } catch { return { ok: false, code: 'RELEASE_THREW', allowance_released: false } }
}

/** How far back the stranded-reservation sweep looks (by the reservation's last update). */
export const STRANDED_RELEASE_LOOKBACK_MS = 48 * 3600_000

/**
 * STRANDED ANSWER RESERVATIONS (ops report REPLY-ROUTING-1223 L3; incident 2026-12-22 22:40Z): an agent answer's
 * inbound_reply reservation was settled `completed` when its queue row was written; the row was later cancelled before
 * any provider attempt (a stop requeue, an operator cancel, a gate), after its receipt had already left `enqueued` (so
 * the receipt sweep never saw the cancel). The reservation stayed `completed` and every later answer to that inbound was
 * refused INBOUND_ALREADY_ANSWERED although nothing reached a carrier. This finds those reservations (agent-text engine
 * only, recent, still completed, their row terminal and unsent) and releases each ONLY when the inbound was not answered
 * by another row since (else INBOUND_ANSWERED_ELSEWHERE: left), and ONLY through releaseUnsentAgentText ->
 * public.lc_agent_text_release_unsent, which re-reads the row and its attempts under a row lock and refuses on any
 * provider id, sent / in-flight status, ambiguity, attempt evidence, live claim or operator review. Never a double text.
 */
export async function releaseStrandedAgentTextAllowances(supabase, { limit = 200, now = Date.now(), lookbackMs = STRANDED_RELEASE_LOOKBACK_MS } = {}) {
  const out = { scanned: 0, released: [], left: [] }
  try {
    const since = new Date(Number(now) - lookbackMs).toISOString()
    const l = await supabase.from('idempotency_ledger').select('key,claim_token,status,updated_at,metadata').eq('scope', 'inbound_reply').eq('status', 'completed')
      .eq('metadata->>engine', 'action_gateway_agent_text').gte('updated_at', since).order('updated_at', { ascending: false }).limit(limit)
    if (l?.error) return { ...out, skipped: 'ledger_unreadable' }
    const inboundOf = new Map()
    for (const x of l?.data || []) if (obj(x.metadata).engine === 'action_gateway_agent_text' && lower(x.status) === 'completed' && clean(x.claim_token) && clean(x.key)) inboundOf.set(clean(x.claim_token), clean(x.key))
    if (!inboundOf.size) return out
    const q = await supabase.from('send_queue').select('*').in('queue_key', [...inboundOf.keys()].map((h) => `agent_text:${h}`)).in('queue_status', [...TERMINAL_UNSENT])
    if (q?.error) return { ...out, skipped: 'queue_unreadable' }
    for (const row of q?.data || []) {
      if (!isAgentTextRow(row)) continue
      const id = intentIdOfRow(row)
      if (!inboundOf.has(id)) continue
      out.scanned += 1
      if (rowProviderEvidence(row).length) { out.left.push({ intent_id: id, code: 'PROVIDER_EVIDENCE' }); continue }
      const a = await inboundAnsweredElsewhere(supabase, { inboundId: inboundOf.get(id), threadKey: row.thread_key || null })
      if (!a.readable) { out.left.push({ intent_id: id, code: 'OUTBOUND_HISTORY_UNREADABLE' }); continue }
      if (a.answered) { out.left.push({ intent_id: id, code: 'INBOUND_ANSWERED_ELSEWHERE' }); continue }
      const rel = await releaseUnsentAgentText(supabase, { intentId: id, reason: `stranded_${lower(row.queue_status) || 'terminal'}`, row })
      if (rel.ok) out.released.push({ intent_id: id, delivery_state: rel.delivery_state })
      else out.left.push({ intent_id: id, code: rel.code, delivery_state: rel.delivery_state || null })
    }
  } catch { out.skipped = 'sweep_threw' }
  return out
}

/** Lower case, punctuation stripped, whitespace collapsed: two drafts that differ only in that are the same draft. */
export const normalizeDraft = (t) => String(t ?? '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim()

/** sha256 hex AND body of every SUPERSEDED (not_sent) agent draft for an inbound. */
export async function supersededDraftHashes(supabase, inboundId) {
  try {
    const m = await supabase.from('ai_generated_messages').select('id,body_sha256,message_body').eq('inbound_message_id', clean(inboundId)).eq('record_kind', 'agent_text')
    if (m?.error) return { ok: false, hashes: [] }
    const ids = (m.data || []).map((x) => x.id)
    if (!ids.length) return { ok: true, hashes: [] }
    const s = await supabase.from('ai_generated_message_supersessions').select('ai_message_id').in('ai_message_id', ids)
    if (s?.error) return { ok: false, hashes: [] }
    const sup = new Set((s.data || []).map((x) => x.ai_message_id))
    const dead = (m.data || []).filter((x) => sup.has(x.id))
    return { ok: true, hashes: dead.map((x) => clean(x.body_sha256)), bodies: dead.map((x) => String(x.message_body ?? '')) }
  } catch { return { ok: false, hashes: [] } }
}

/** A not_sent draft is never re-submitted as-is: recovery is a FRESH composition. Pure. */
export function recoveryTextVerdict({ bodySha256, body = null, priorHashes = [], priorBodies = [], hashesReadable = true } = {}) {
  if (!hashesReadable) return { ok: false, code: 'RECOVERY_HISTORY_UNREADABLE' }
  const norm = body == null ? null : normalizeDraft(body)
  if ((priorHashes.length && priorHashes.includes(clean(bodySha256))) || (norm && priorBodies.some((b) => normalizeDraft(b) === norm))) return { ok: false, code: 'RECOVERY_TEXT_UNCHANGED' }
  const recovery = priorHashes.length > 0 || priorBodies.length > 0
  return { ok: true, is_recovery: recovery, send_priority: recovery ? RECOVERY_SEND_PRIORITY : null }
}

/**
 * POST-BRAKE RECOVERY: called when the send brake / emergency stop is clear. Every agent-text row the brake held is
 * closed as not_sent (reason send_brake_cleared), its allowance released, the row preserved, and the reply published as
 * recoverable for the agent to re-compose FRESH. A row with provider evidence or uncertainty is left exactly as it is.
 * Never re-queues the old row. Campaign rows are never selected.
 */
export async function recoverBrakeHeldAgentTextRows(supabase, { rows = null, limit = 100, brakeActive = false } = {}) {
  const out = { scanned: 0, recovered: [], left_for_review: [] }
  if (brakeActive) return { ...out, skipped: 'brake_active' }
  try {
    let candidates = rows
    if (!candidates) {
      const r = await supabase.from('send_queue').select('*').eq('message_type', 'agent_text').eq('message_origin', 'ai_generated').in('queue_status', ['paused_operator_review', 'queued', 'scheduled', 'pending', 'ready', 'approved', 'retry']).limit(limit)
      if (r?.error) return { ...out, skipped: 'queue_unreadable' }
      candidates = r.data || []
    }
    for (const row of candidates) {
      if (!isAgentTextRow(row)) continue
      const m = obj(row.metadata)
      const brakeHeld = Boolean(m.held_through_send_brake) || m.send_brake_hold === true || obj(m.reauthorization_required).trigger === 'send_brake_cleared'
      if (!brakeHeld) continue
      out.scanned += 1
      const id = intentIdOfRow(row)
      const rel = await releaseUnsentAgentText(supabase, { intentId: id, reason: BRAKE_RECOVERY_REASON, closeRow: true, row })
      if (rel.ok) out.recovered.push({ intent_id: id, delivery_state: rel.delivery_state })
      else out.left_for_review.push({ intent_id: id, code: rel.code, delivery_state: rel.delivery_state || null })
    }
  } catch { out.skipped = 'recovery_threw' }
  return out
}

/**
 * UNCERTAIN rows: reconcile with TextGrid by the row's SID before anything else. Never releases an allowance and never
 * retries. `lookup(sid)` defaults to the production TextGrid status lookup. A row with no SID stays uncertain.
 */
export async function reconcileUncertainAgentText(supabase, { row, lookup = null } = {}) {
  const sid = clean(row?.provider_message_id || row?.textgrid_message_id || obj(row?.metadata).provider_message_sid)
  if (!sid) return { delivery_state: 'uncertain', provider_status: null, reconciled: false, reason: 'no_sid_needs_operator_review' }
  const look = lookup || (async (s) => (await import('@/lib/domain/delivery/delivery-polling-fallback.js')).lookupTextgridMessageStatus(s))
  let r
  try { r = await look(sid) } catch { r = { ok: false } }
  if (!r?.ok) return { delivery_state: 'uncertain', provider_status: null, reconciled: false, reason: clean(r?.reason) || 'provider_lookup_failed' }
  const st = lower(r.status)
  const state = st === 'delivered' ? 'delivered' : ['failed', 'undelivered', 'canceled', 'cancelled'].includes(st) ? 'failed' : ['queued', 'accepted', 'sending', 'sent', 'receiving', 'received'].includes(st) ? 'provider_accepted' : 'uncertain'
  return { delivery_state: state, provider_status: st || null, reconciled: state !== 'uncertain', provider_attempted: true }
}

/** E.164: +<digits>; 10 digits -> +1 (NANP); 11 digits starting 1 -> +. Anything else is returned trimmed (compared as is). */
export function toE164(v) {
  const raw = clean(v)
  const d = raw.replace(/[^0-9]/g, '')
  if (raw.startsWith('+') && d.length >= 8) return `+${d}`
  if (d.length === 10) return `+1${d}`
  if (d.length === 11 && d.startsWith('1')) return `+${d}`
  return raw
}
const bodyKey = (t) => normalizeDraft(t)
const TERMINAL_PROVIDER_STATUSES = new Set(['delivered', 'undelivered', 'failed', 'canceled', 'cancelled', 'read'])

/** When did the runner claim / start this row? (the §11 attempt start, the lock time, the processing start) */
export function claimAnchorMs(row = {}, attempts = []) {
  const c = [...(attempts || []).map((a) => a.provider_request_started_at), row.locked_at, obj(row.metadata).processing_started_at]
    .map((x) => Date.parse(clean(x))).filter((n) => !Number.isNaN(n))
  return c.length ? Math.min(...c) : null
}

/**
 * NO-SID reconcile: list EVERYTHING TextGrid shows to the row's recipient (no sender and no date filter: a message still queued at
 * the carrier has no date_sent, and a sender swap must be visible), newest first, EVERY page within the cap (no early stop). Membership is by
 * date_created in [claim - 2 min, claim + 30 min].
 *   exactly one outbound from OUR sender whose body matches   -> provider_accepted | delivered | failed, with that SID
 *   none of any kind in the window, window closed, complete    -> no_send_confirmed (the caller may release)
 *   anything else (several matches, an outbound from ANOTHER of our numbers, a non-terminal message, an unmatched outbound, window
 *   open, truncated / failed / unreadable listing, no claim time or numbers) -> uncertain (unchanged)
 * `list(args)` defaults to the production TextGrid list. Never prints a number; never releases by itself.
 */
export async function reconcileNoSidAgentText(supabase, { row, attempts = [], now = Date.now(), list = null } = {}) {
  const anchor = claimAnchorMs(row, attempts)
  const from = toE164(row?.from_phone_number), to = toE164(row?.to_phone_number)
  const unk = (reason) => ({ outcome: 'uncertain', delivery_state: 'uncertain', reconciled: false, reason })
  if (anchor == null || !clean(row?.from_phone_number) || !clean(row?.to_phone_number)) return unk('no_claim_time_or_numbers')
  const lo = anchor - NO_SID_WINDOW_BEFORE_MS, hi = anchor + NO_SID_WINDOW_AFTER_MS
  const lister = list || (async (a) => (await import('@/lib/domain/delivery/delivery-polling-fallback.js')).listTextgridMessages(a))
  let r
  try { r = await lister({ to }) } catch { r = { ok: false, reason: 'list_threw' } }
  if (!r?.ok || r.truncated) return unk(r?.truncated ? 'provider_list_truncated' : clean(r?.reason) || 'provider_list_failed')
  const inWindow = (r.messages || []).filter((m) => {
    const t = Date.parse(clean(m.date_created || m.date_sent))
    return !Number.isNaN(t) && t >= lo && t <= hi
  })
  const unreadable = (r.messages || []).some((m) => Number.isNaN(Date.parse(clean(m.date_created || m.date_sent))))
  if (unreadable) return unk('message_without_date')
  const outbound = inWindow.filter((m) => /^outbound/i.test(clean(m.direction)))
  const mine = outbound.filter((m) => toE164(m.from) === from)
  const want = bodyKey(row.message_body || row.message_text)
  const matches = want ? mine.filter((m) => bodyKey(m.body) === want) : []
  if (matches.length === 1) {
    const st = lower(matches[0].status)
    const state = st === 'delivered' ? 'delivered' : ['failed', 'undelivered', 'canceled', 'cancelled'].includes(st) ? 'failed' : 'provider_accepted'
    return { outcome: 'matched', delivery_state: state, provider_message_id: clean(matches[0].sid), provider_status: st || null, reconciled: true, provider_attempted: true }
  }
  if (matches.length > 1) return unk('multiple_matching_messages')
  if (now <= hi) return unk('window_open')
  if (!want) return unk('no_body_to_match')
  // anything else TextGrid shows to this recipient in the window (another of our numbers, a still-queued message, an unmatched body that
  // may be ours altered in transit) means a send may have happened: never conclude no-send
  if (outbound.some((m) => toE164(m.from) !== from)) return unk('other_sender_outbound_in_window')
  if (outbound.some((m) => !TERMINAL_PROVIDER_STATUSES.has(lower(m.status)))) return unk('non_terminal_message_in_window')
  if (outbound.length) return unk('unmatched_outbound_in_window')
  return { outcome: 'no_send_confirmed', delivery_state: 'not_sent', reconciled: true, provider_attempted: false, reason: TEXTGRID_NO_SEND_REASON }
}

/**
 * Settle ONE uncertain agent-text row with TextGrid. SID -> status lookup; no SID -> the list reconcile. Publishes the result;
 * the ONLY release is a proven no-send (reason textgrid_confirmed_no_send, through the writer). A matched SID is recorded on the
 * feed (the allowance stays consumed).
 */
export async function settleUncertainAgentText(supabase, { row, lookup = null, list = null, now = Date.now() } = {}) {
  const id = intentIdOfRow(row)
  if (!id) return { delivery_state: 'uncertain', reconciled: false, reason: 'no_intent' }
  if (rowProviderEvidence(row).length) {
    const rec = await reconcileUncertainAgentText(supabase, { row, lookup })
    await publishAgentTextDelivery(supabase, { intentId: id, state: rec.delivery_state, row, reason: rec.reconciled ? `textgrid_${rec.provider_status || 'checked'}` : rec.reason, providerAttempted: true })
    return rec
  }
  const ev = await loadQueueRowAttemptEvidence(supabase, [String(row.id)])
  const rec = await reconcileNoSidAgentText(supabase, { row, attempts: ev.ok ? ev.byRow.get(String(row.id)) || [] : [], now, list })
  if (rec.outcome === 'no_send_confirmed') {
    const rel = await releaseUnsentAgentText(supabase, { intentId: id, reason: TEXTGRID_NO_SEND_REASON, row, closeRow: true, confirmedNoSend: true })
    return { ...rec, released: rel.ok === true, release_code: rel.ok ? null : rel.code }
  }
  await publishAgentTextDelivery(supabase, { intentId: id, state: rec.delivery_state, row: rec.provider_message_id ? { ...row, provider_message_id: rec.provider_message_id } : row, reason: rec.reconciled ? `textgrid_${rec.provider_status || 'matched'}` : rec.reason, providerAttempted: true })
  return rec
}

/** The sweeper's pass: every agent-text row whose delivery is `uncertain` (attempt evidence, no definitive outcome). Bounded. */
export async function sweepUncertainAgentTextRows(supabase, { limit = 25, lookup = null, list = null, now = Date.now() } = {}) {
  const out = { scanned: 0, settled: [] }
  try {
    const r = await supabase.from('send_queue').select('*').eq('message_type', 'agent_text').eq('message_origin', 'ai_generated').in('queue_status', ['paused_operator_review', 'held', 'failed', 'failed_transport', 'cancelled', 'expired', 'processing']).limit(limit)
    if (r?.error) return { ...out, skipped: 'queue_unreadable' }
    for (const row of r.data || []) {
      if (!isAgentTextRow(row)) continue
      const ev = await loadQueueRowAttemptEvidence(supabase, [String(row.id)])
      const c = classifyAgentTextDelivery({ row, attempts: ev.ok ? ev.byRow.get(String(row.id)) || [] : [], attempts_readable: ev.ok })
      const sidNoOutcome = rowProviderEvidence(row).length > 0 && ['provider_accepted', 'failed'].includes(c.delivery_state)  // a SID the carrier has not finalized: ask TextGrid
      if (!(c.delivery_state === 'uncertain' || sidNoOutcome) || c.reason === 'row_claimed' || c.reason === 'operator_review_required') continue
      out.scanned += 1
      const s = await settleUncertainAgentText(supabase, { row, lookup, list, now })
      out.settled.push({ intent_id: intentIdOfRow(row), delivery_state: s.delivery_state, outcome: s.outcome || null, released: s.released === true })
    }
  } catch { out.skipped = 'sweep_threw' }
  return out
}
