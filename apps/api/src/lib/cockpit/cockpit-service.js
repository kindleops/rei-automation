import { supabase as defaultSupabase } from '@/lib/supabase/client.js'
import { getSystemFlags, getSystemValue } from '@/lib/system-control.js'
import { evaluateCanonicalContactability } from '@/lib/domain/compliance/evaluate-canonical-contactability.js'
import { runSendTimeContactGuard } from '@/lib/domain/queue/send-time-contact-guard.js'
import { createInboxSendNowQueueRow, executeManualInboxSendNow } from '@/lib/domain/inbox/send-now-service.js'
import { child } from '@/lib/logging/logger.js'
import { resolveInboxSchedule } from '@/lib/domain/inbox/resolve-inbox-schedule.js'
import {
  evaluateReleaseGate,
  finalGateFactsApply,
  isHistoricalRow,
  isPausedReviewRow,
  loadRowHistoryFacts,
} from '@/lib/domain/queue/final-dispatch-gate.js'
import { signOwnerRelease } from '@/lib/domain/queue/owner-release-signature.js'
import { isAmbiguousSendRow } from '@/lib/domain/messaging/ambiguous-send-evidence.js'

const logger = child({ module: 'cockpit.cockpit_service' })

function clean(value) {
  return String(value ?? '').trim()
}

function asBoolean(value, fallback = false) {
  if (typeof value === 'boolean') return value
  const v = clean(value).toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(v)) return true
  if (['0', 'false', 'no', 'off'].includes(v)) return false
  return fallback
}

function toStatus(value) {
  return clean(value).toLowerCase()
}

const CANONICAL_ACTIVE_QUEUE_STATUSES = ['queued', 'pending', 'approval', 'scheduled', 'processing']
const CANONICAL_TERMINAL_QUEUE_STATUSES = ['sent', 'delivered', 'failed', 'blocked', 'cancelled', 'expired', 'duplicate_blocked']

export function isCanonicalThreadKey(threadKey) {
  // Canonical thread_key is strictly E.164: +1 followed by 10 digits.
  // Previous regex allowed colons and other chars, permitting composite legacy keys.
  return /^\+1\d{10}$/.test(clean(threadKey))
}

export function isNegativeOrWrongNumberIntent(intentValue) {
  const intent = toStatus(intentValue)
  return new Set([
    'not_interested',
    'wrong_number',
    'wrong_person',
    'not_owner',
    'opt_out',
    'hostile_or_legal',
    'hostile',
    'legal_threat',
    'already_sold',
  ]).has(intent)
}

// Recognises the canonical containment status paused_operator_review (and the
// other review spellings) through the shared final-gate predicate. It used to
// match only 'paused_review', so Cockpit approve / retry could release a
// paused_operator_review row straight back to 'queued'.
function isPausedReview(row) {
  const status = toStatus(row?.queue_status)
  const pausedReason = toStatus(row?.paused_reason)
  return status === 'paused_review' || pausedReason === 'paused_review' || isPausedReviewRow(row)
}

function isIncidentQuarantine(row) {
  const status = toStatus(row?.queue_status)
  const blockedReason = toStatus(row?.blocked_reason)
  const metadata = row?.metadata || {}
  return (
    status === 'incident_quarantine' ||
    blockedReason === 'incident_quarantine' ||
    metadata.incident_quarantine === true ||
    metadata.quarantine === true
  )
}

function hasValidPhone(phone) {
  const normalized = clean(phone).replace(/\D/g, '')
  return normalized.length >= 10
}

/**
 * Recipient timezone + contact window for a thread.
 *
 * Sourced from the thread's own outbound history: the most recent send_queue
 * row already carries the timezone we previously contacted this seller in, so
 * scheduling agrees with every prior send instead of inventing a new answer.
 * Falls back to an explicit payload value, then to the Central default that
 * `evaluateContactWindow` itself uses.
 */
async function loadThreadRecipientWindow(threadKey, payload = {}, deps = {}) {
  const explicit = clean(payload.timezone)
  const explicitWindow = clean(payload.contact_window)
  if (explicit && explicitWindow) {
    return { timezone: explicit, contact_window: explicitWindow, source: 'payload' }
  }

  const supabase = deps.supabase || defaultSupabase
  try {
    const { data, error } = await supabase
      .from('send_queue')
      .select('timezone,contact_window,created_at')
      .eq('thread_key', threadKey)
      .not('timezone', 'is', null)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    if (!error && data) {
      return {
        timezone: explicit || clean(data.timezone) || null,
        contact_window: explicitWindow || clean(data.contact_window) || null,
        source: 'send_queue_history',
      }
    }
  } catch {
    /* non-fatal: fall through to the default below */
  }

  return {
    timezone: explicit || null,
    contact_window: explicitWindow || null,
    source: explicit ? 'payload' : 'default',
  }
}

function okResponse(action, extras = {}) {
  return { ok: true, action, ...extras }
}

function blockedResponse(action, reason, extras = {}) {
  return { ok: false, action, blocked: true, reason, ...extras }
}

function buildInboxActionLogMeta(action, payload = {}, threadKey, flags = null) {
  const meta = {
    action,
    thread_key: threadKey || null,
    to_phone_number: clean(payload.to_phone_number || payload.phone) || null,
    from_phone_number: clean(payload.from_phone_number || payload.our_number) || null,
    message_body_length: clean(payload.message_body || payload.message_text).length,
    operator_override: asBoolean(payload.operator_override, false) || asBoolean(payload.force, false),
  }

  if (flags && typeof flags === 'object') meta.flags = flags
  return meta
}

export async function getCockpitHealth({ getFlags = getSystemFlags } = {}) {
  const flags = await getFlags([
    'dashboard_live_enabled',
    'outbound_sms_enabled',
    'queue_runner_enabled',
    'auto_reply_enabled',
    'followup_enabled',
  ])

  return okResponse('health', { diagnostics: { flags } })
}

export async function getCockpitQueueStatus({ supabase = defaultSupabase } = {}) {
  const canonical_statuses = [
    ...CANONICAL_ACTIVE_QUEUE_STATUSES,
    ...CANONICAL_TERMINAL_QUEUE_STATUSES,
    'sending',
    'ready',
    'approved',
    'paused_invalid_queue_row',
    'paused_max_retries',
    'paused_name_missing',
    'incident_quarantine',
    'unknown',
  ]

  const count_queries = canonical_statuses.map((status) =>
    supabase
      .from('send_queue')
      .select('id', { count: 'exact', head: true })
      .eq('queue_status', status)
  )

  const total_query = supabase
    .from('send_queue')
    .select('id', { count: 'exact', head: true })

  const settled = await Promise.all([...count_queries, total_query])
  const counts = {}
  canonical_statuses.forEach((status, idx) => {
    counts[status] = settled[idx]?.count ?? 0
  })
  counts.total = settled[settled.length - 1]?.count ?? 0
  counts.active_total = CANONICAL_ACTIVE_QUEUE_STATUSES.reduce((sum, s) => sum + (counts[s] || 0), 0)
  counts.terminal_total = CANONICAL_TERMINAL_QUEUE_STATUSES.reduce((sum, s) => sum + (counts[s] || 0), 0)

  return okResponse('queue_status', {
    diagnostics: {
      counts,
      canonical_active_statuses: CANONICAL_ACTIVE_QUEUE_STATUSES,
      canonical_terminal_statuses: CANONICAL_TERMINAL_QUEUE_STATUSES,
    },
  })
}

// ── Held-row protection (P1, owner 2026-10-08) ──────────────────────────────
// A row in queue_status 'held' (or carrying metadata.dispatch_hold) is
// released ONLY by an explicit owner release: action 'owner-release' with
// confirm 'OWNER_RELEASE', an id list naming the row, an actor and a reason,
// written to the audit log BEFORE the row moves. Every other action except
// 'cancel' is refused on a held row. Every releasing action (approve / retry /
// retry-routing / reschedule / owner-release) also needs outbound + runner on,
// queue_processor_mode not 'off' (unreadable = off), and the final-dispatch
// gate (canonical contactability + the send-time contact guard) to pass.
export const OWNER_RELEASE_CONFIRM = 'OWNER_RELEASE'
const RELEASING_ACTIONS = new Set(['approve', 'retry', 'retry-routing', 'reschedule', 'owner-release'])

export function isDispatchHeld(row = {}) {
  const meta = row?.metadata && typeof row.metadata === 'object' ? row.metadata : {}
  return toStatus(row?.queue_status) === 'held' || (meta.dispatch_hold !== undefined && meta.dispatch_hold !== null && meta.dispatch_hold !== false)
}

/** The thread's latest seller inbound, or a sentinel that marks the row historical when unreadable. */
async function loadThreadLastInboundAt(row, supabase) {
  const key = clean(row?.thread_key || row?.to_phone_number)
  if (!key) return null
  try {
    const { data, error } = await supabase
      .from('inbox_thread_state')
      .select('*')
      .eq('thread_key', key)
      .limit(1)
    if (error) return new Date().toISOString()
    const thread = Array.isArray(data) ? data[0] : data
    return thread?.last_inbound_at || null
  } catch {
    // Unreadable: treat as "the seller may have replied" (fail closed).
    return new Date().toISOString()
  }
}

// The audit event IS half of the release: the final dispatch gate refuses a
// signed release whose matching QUEUE_OWNER_RELEASE event (same dedupe key,
// row, actor, time and signature) it cannot read.
async function defaultReleaseAudit(entry, { supabase }) {
  const { error } = await supabase.from('automation_events').insert({
    event_type: 'QUEUE_OWNER_RELEASE',
    dedupe_key: entry.audit_key || `queue_owner_release:${entry.queue_item_id}:${entry.at}`,
    queue_item_id: entry.queue_item_id,
    status: 'completed',
    source: 'cockpit_owner_release',
    payload: entry,
  })
  return { ok: !error, error: error?.message || null }
}

/**
 * The marker-independent history (send_queue_status_history,
 * send_authority_events) in production; null in the legacy test runtime with
 * a fake client (the same precedent as the final gate's live reads).
 */
async function loadReleaseHistory(row, supabase) {
  try {
    if (!(await finalGateFactsApply(supabase))) return null
    return await loadRowHistoryFacts(row, { supabase })
  } catch {
    return { history_error: 'history_read_failed' }
  }
}

async function defaultDispatchGate(row, { supabase }) {
  // The SHARED final-gate facts first (archive, suppression fail-closed,
  // terminal / legal / repair / review / quarantine, automation holds), then the
  // existing contactability and send-time guard. Same rules as dispatch.
  const shared = await evaluateReleaseGate(row, { supabase })
  if (shared?.blocked) return { blocked: true, reason: shared.reason || 'final_gate_blocked', thread: shared.thread || null }
  const canonical = await evaluateCanonicalContactability(
    {
      thread_key: row.thread_key,
      to_phone_number: row.to_phone_number,
      from_phone_number: row.from_phone_number,
      phone_id: row.phone_number_id || row.metadata?.phone_id,
      prospect_id: row.prospect_id,
      master_owner_id: row.master_owner_id,
      queue_row_id: null,
      queue_status: null,
      manual_operator_send: false,
      fail_closed_for_automated: true,
    },
    { supabase }
  )
  if (canonical?.blocked) return { blocked: true, reason: canonical.reason || 'canonical_contactability_blocked' }
  const guard = await runSendTimeContactGuard(row, { supabase })
  if (guard?.blocked) return { blocked: true, reason: guard.reason }
  return { blocked: false, thread: shared?.thread || null }
}

export async function runQueueAction({
  action,
  payload = {},
  supabase = defaultSupabase,
  getFlags = getSystemFlags,
  getValue = getSystemValue,
  releaseAudit = defaultReleaseAudit,
  dispatchGate = defaultDispatchGate,
  // The authenticated operator principal (cockpit/_shared.js
  // resolveOperatorPrincipal), built from the verified session by the route.
  // An owner release is attributed ONLY to operator.id, never to request text.
  operator = null,
  env = process.env,
} = {}) {
  const queueItemId = clean(payload.queue_item_id || payload.queue_id || payload.id)
  const dryRun = asBoolean(payload.dry_run, true)
  if (!queueItemId) return blockedResponse(action, 'missing_queue_item_id')

  const flags = await getFlags([
    'outbound_sms_enabled',
    'queue_runner_enabled',
    'followup_enabled',
  ])

  const { data: row, error } = await supabase
    .from('send_queue')
    .select('*')
    .eq('id', queueItemId)
    .maybeSingle()

  if (error) throw error
  if (!row) return blockedResponse(action, 'queue_item_not_found', { queue_item_id: queueItemId, dry_run: dryRun })

  if (isIncidentQuarantine(row)) return blockedResponse(action, 'incident_quarantine', { queue_item_id: queueItemId, dry_run: dryRun })
  // The carrier may already have delivered this row: sending it again could text the seller twice.
  if (RELEASING_ACTIONS.has(action) && action !== 'owner-release' && !clean(row.provider_message_id) && isAmbiguousSendRow(row)) {
    return blockedResponse(action, 'send_outcome_unknown', { queue_item_id: queueItemId, dry_run: dryRun })
  }
  // A review hold (paused_review / paused_operator_review) is released ONLY by
  // the explicit, audited, per-row owner release below; approve / retry /
  // retry-routing / reschedule can never move it back to sendable.
  const paused_review = isPausedReview(row)
  if (paused_review && action !== 'owner-release') return blockedResponse(action, 'paused_review', { queue_item_id: queueItemId, dry_run: dryRun })

  const held = isDispatchHeld(row) || paused_review
  if (held && action !== 'cancel' && action !== 'owner-release') {
    return blockedResponse(action, 'held_row_requires_owner_release', { queue_item_id: queueItemId, dry_run: dryRun })
  }
  // FOUNDER P0 2026-11-23 (stale approval): an approve / retry / reschedule is
  // not a fresh authorization for a HISTORICAL row: one with hold history, one
  // the seller has replied past, or one older than the reauthorization window.
  // Such a row needs the explicit owner release (actor + reason + confirm),
  // which is what the final dispatch gate accepts as a per-row reauthorization.
  // Round 2: the trigger-written status / freeze history decides as well as the
  // markers, so a row whose status was flipped back by hand is still historical.
  const release_history = RELEASING_ACTIONS.has(action) ? await loadReleaseHistory(row, supabase) : null
  const historical = RELEASING_ACTIONS.has(action) && action !== 'owner-release'
    ? isHistoricalRow(row, { now: Date.now(), last_inbound_at: await loadThreadLastInboundAt(row, supabase), history: release_history })
    : { historical: false }
  if (historical.historical) {
    return blockedResponse(action, 'historical_row_requires_owner_release', {
      queue_item_id: queueItemId,
      dry_run: dryRun,
      historical_reason: historical.reason,
      hold_markers: historical.markers,
    })
  }
  let release_entry = null
  if (action === 'owner-release') {
    const releasable = held || isHistoricalRow(row, { now: Date.now(), last_inbound_at: await loadThreadLastInboundAt(row, supabase), history: release_history }).historical
    if (!releasable) return blockedResponse(action, 'owner_release_row_not_held', { queue_item_id: queueItemId, dry_run: dryRun })
    const ids = Array.isArray(payload.release_ids) ? payload.release_ids.map(clean) : []
    // THE ACTOR IS THE LOGGED-IN USER. payload.actor (request text) is ignored.
    const actor_user_id = operator && operator.authenticated === true ? clean(operator.id) : ''
    const reason = clean(payload.reason)
    if (clean(payload.confirm) !== OWNER_RELEASE_CONFIRM) return blockedResponse(action, 'owner_release_confirmation_missing', { queue_item_id: queueItemId, dry_run: dryRun })
    if (!ids.includes(queueItemId)) return blockedResponse(action, 'owner_release_id_not_listed', { queue_item_id: queueItemId, dry_run: dryRun })
    if (!actor_user_id) return blockedResponse(action, 'owner_release_actor_missing', { queue_item_id: queueItemId, dry_run: dryRun })
    if (!reason) return blockedResponse(action, 'owner_release_reason_missing', { queue_item_id: queueItemId, dry_run: dryRun })
    const at = new Date().toISOString()
    // Signed with the server secret over row id, actor, time, reason,
    // destination and body hash. No key = no release (fail closed).
    const signed = signOwnerRelease({ row, actor_user_id, reason, at }, env)
    if (!signed) return blockedResponse(action, 'owner_release_signing_key_unavailable', { queue_item_id: queueItemId, dry_run: dryRun })
    release_entry = {
      ...signed,
      queue_item_id: queueItemId,
      release_ids: ids,
      // Kept for the existing audit readers; the same value as actor_user_id.
      actor: actor_user_id,
      actor_kind: clean(operator?.kind) || 'ops_dashboard_operator',
      previous_status: row.queue_status,
    }
  }

  if (RELEASING_ACTIONS.has(action)) {
    let mode = null
    try {
      mode = clean(await getValue('queue_processor_mode')).toLowerCase()
    } catch {
      mode = null
    }
    if (!mode || mode === 'off') {
      return blockedResponse(action, 'queue_processor_mode_off', { queue_item_id: queueItemId, dry_run: dryRun, queue_processor_mode: mode || null })
    }
    let gate
    try {
      gate = await dispatchGate(row, { supabase })
    } catch (gate_error) {
      gate = { blocked: true, reason: 'final_dispatch_gate_read_failed' }
    }
    if (gate?.blocked) {
      return blockedResponse(action, `final_dispatch_gate:${gate.reason || 'blocked'}`, { queue_item_id: queueItemId, dry_run: dryRun })
    }
  }

  const requiresOutbound = RELEASING_ACTIONS.has(action)
  if (requiresOutbound && !flags.outbound_sms_enabled) {
    return blockedResponse(action, 'outbound_sms_disabled', { queue_item_id: queueItemId, dry_run: dryRun })
  }
  if (requiresOutbound && !flags.queue_runner_enabled) {
    return blockedResponse(action, 'queue_runner_disabled', { queue_item_id: queueItemId, dry_run: dryRun })
  }
  if (action === 'retry-routing' && !flags.followup_enabled) {
    return blockedResponse(action, 'followup_disabled', { queue_item_id: queueItemId, dry_run: dryRun })
  }

  if (['retry', 'retry-routing'].includes(action)) {
    const statuses = ['queued', 'scheduled', 'sending', 'sent', 'delivered']
    const dupQuery = supabase
      .from('send_queue')
      .select('id', { head: true, count: 'exact' })
      .neq('id', queueItemId)
      .eq('thread_key', row.thread_key || '')
      .eq('to_phone_number', row.to_phone_number || '')
      .in('queue_status', statuses)
      .limit(1)

    const { count: dupCount, error: dupErr } = await dupQuery
    if (dupErr) throw dupErr
    if ((dupCount || 0) > 0) {
      return blockedResponse(action, 'duplicate_active_or_sent_queue_row', {
        queue_item_id: queueItemId,
        dry_run: dryRun,
      })
    }
  }

  if (dryRun) {
    return okResponse(action, {
      dry_run: true,
      queue_item_id: queueItemId,
      diagnostics: {
        queue_status: row.queue_status,
        thread_key: row.thread_key || null,
      },
    })
  }

  if (release_entry) {
    const audit = await releaseAudit(release_entry, { supabase })
    if (!audit || audit.ok !== true) {
      return blockedResponse(action, 'owner_release_audit_write_failed', { queue_item_id: queueItemId })
    }
  }

  const statusMap = {
    'owner-release': 'scheduled',
    approve: 'queued',
    cancel: 'cancelled',
    retry: 'queued',
    hold: 'held',
    reschedule: 'scheduled',
    'retry-routing': 'queued',
  }

  const patch = {
    queue_status: statusMap[action] || row.queue_status,
    updated_at: new Date().toISOString(),
    metadata: {
      ...(row.metadata || {}),
      cockpit_action: action,
      cockpit_action_at: new Date().toISOString(),
      ...(release_entry
        ? {
            owner_release: release_entry,
            dispatch_hold: null,
            // THE per-row fresh authorization the final dispatch gate accepts
            // for a row with hold history (final-dispatch-gate.js
            // evaluateReauthorization): bound to this row id, named actor and
            // reason, and stale after 24 h or a later hold or seller reply.
            // Unforgeable: the gate verifies the HMAC against the row as it is
            // at dispatch AND reads the matching audit event. A bulk SQL write
            // of this object cannot produce either.
            reauthorization: {
              queue_row_id: release_entry.queue_row_id,
              actor_user_id: release_entry.actor_user_id,
              actor: release_entry.actor_user_id,
              reason: release_entry.reason,
              at: release_entry.at,
              to_phone_number: release_entry.to_phone_number,
              body_sha256: release_entry.body_sha256,
              signature: release_entry.signature,
              signature_version: release_entry.signature_version,
              key_id: release_entry.key_id,
              audit_key: release_entry.audit_key,
              via: 'cockpit_owner_release',
            },
          }
        : {}),
    },
    // An owner release ends the review / guard hold it releases; the evidence
    // of the hold stays in metadata (reauthorization_required, owner_release).
    ...(release_entry ? { paused_reason: null, guard_status: null, guard_reason: null } : {}),
  }

  if (action === 'reschedule') {
    const scheduledFor = clean(payload.scheduled_for)
    if (!scheduledFor) return blockedResponse(action, 'missing_scheduled_for', { queue_item_id: queueItemId })

    /**
     * RESCHEDULE MUST MOVE THE COLUMN THE DISPATCHER ACTUALLY READS.
     *
     * This wrote only `scheduled_for`. The preclaim gate resolves a row's due
     * time as `scheduled_for_utc || scheduled_for || created_at` — so
     * `scheduled_for_utc` WINS, and leaving it stale meant rescheduling a
     * queue row had no effect on when it dispatched. The operator moved a
     * message, the Queue showed the new time, and the dispatcher kept using
     * the old one.
     *
     * Reproduced exactly: after a reschedule to a past instant the row held
     * `scheduled_for` = due and `scheduled_for_utc` = four hours out, and the
     * claim refused it as `scheduled_for_in_future`.
     *
     * All three are written together so a row cannot hold two different
     * answers to "when does this send".
     */
    patch.scheduled_for = scheduledFor
    patch.scheduled_for_utc = scheduledFor
    patch.scheduled_for_local = scheduledFor
  }

  const { data: updated, error: updateErr } = await supabase
    .from('send_queue')
    .update(patch)
    .eq('id', queueItemId)
    .eq('queue_status', row.queue_status)
    .select('id,queue_status,thread_key')
    .maybeSingle()

  if (updateErr) throw updateErr
  if (!updated) {
    return blockedResponse(action, 'queue_row_changed_concurrently', { queue_item_id: queueItemId, dry_run: false })
  }

  return okResponse(action, {
    dry_run: false,
    queue_item_id: queueItemId,
    thread_key: updated?.thread_key || row.thread_key || null,
  })
}

// TEST SEAM (route-level tests, review task_96738436 F1). The Cockpit routes
// call runInboxAction with no database argument, so a route test can only
// reach a fake through here. Settable ONLY under NODE_ENV=test (throws
// otherwise), so production always runs with the real client. It can never
// supply the operator: the principal is the route's argument, applied last.
let INBOX_ACTION_TEST_DEPS = null
export function __setInboxActionDepsForTests(deps = null) {
  if (process.env.NODE_ENV !== 'test') throw new Error('inbox_action_test_seam_is_test_only')
  INBOX_ACTION_TEST_DEPS = deps && typeof deps === 'object' ? deps : null
}

export async function runInboxAction({
  action,
  payload = {},
  supabase = INBOX_ACTION_TEST_DEPS?.supabase || defaultSupabase,
  getFlags = INBOX_ACTION_TEST_DEPS?.getFlags || getSystemFlags,
  // The authenticated operator principal, minted by the route's auth layer
  // (cockpit/_shared.js resolveOperatorPrincipal). A top-level argument on
  // purpose: `payload.operator` is client data and is never consulted.
  operator = null,
} = {}) {
  const dryRun = asBoolean(payload.dry_run, true)
  const operatorOverride = asBoolean(payload.operator_override, false) || asBoolean(payload.force, false)
  const requestedToPhone = clean(payload.to_phone_number || payload.phone)

  if (action === 'send-now' && !hasValidPhone(requestedToPhone)) {
    return blockedResponse(action, 'invalid_number', { status: 400, dry_run: dryRun, thread_key: null })
  }

  // Resolve thread_key with fallbacks:
  // 1. payload.thread_key (top-level, set by buildQueueRoutingColumns when thread.threadKey is truthy)
  // 2. payload.metadata.thread_key (buried in metadata object)
  // 3. payload.to_phone_number (for inbox sends thread_key == seller E.164 phone)
  const threadKey = clean(payload.thread_key)
    || clean(payload.metadata?.thread_key)
    || clean(payload.to_phone_number)

  if (!isCanonicalThreadKey(threadKey)) {
    return blockedResponse(action, 'invalid_canonical_thread_key', { dry_run: dryRun, thread_key: threadKey || null })
  }

  const flags = await getFlags([
    'automation_enabled',
    'operator_send_enabled',
    'outbound_sms_enabled',
    'queue_runner_enabled',
    'auto_reply_enabled',
    'followup_enabled',
    'feeder_enabled',
    'queue_auto_enqueue_enabled',
  ])

  const isManualOperatorSend = action === 'send-now'
  const overrideAllowed = isManualOperatorSend && operatorOverride === true
  const logMeta = buildInboxActionLogMeta(action, payload, threadKey, flags)

  if (isManualOperatorSend) {
    logger.info('cockpit_send_now.requested', logMeta)
    if (flags.automation_enabled === false) {
      logger.info('cockpit_send_now.gate_bypassed', { ...logMeta, reason: 'automation_disabled' })
    }
    if (flags.feeder_enabled === false) {
      logger.info('cockpit_send_now.gate_bypassed', { ...logMeta, reason: 'feeder_disabled' })
    }
    if (flags.queue_auto_enqueue_enabled === false) {
      logger.info('cockpit_send_now.gate_bypassed', { ...logMeta, reason: 'queue_batch_disabled' })
    }
    if (flags.operator_send_enabled === false) {
      logger.info('cockpit_send_now.gate_bypassed', {
        ...logMeta,
        reason: 'operator_send_disabled',
      })
    }
  }

  if (!isManualOperatorSend && !flags.outbound_sms_enabled && !overrideAllowed) {
    logger.warn('cockpit_inbox_action.early_exit', { ...logMeta, reason: 'outbound_sms_disabled' })
    return blockedResponse(action, 'outbound_sms_disabled', { status: 423, dry_run: dryRun, thread_key: threadKey })
  }
  if (!isManualOperatorSend && !flags.queue_runner_enabled && !overrideAllowed) {
    logger.warn('cockpit_inbox_action.early_exit', { ...logMeta, reason: 'queue_runner_disabled' })
    return blockedResponse(action, 'queue_runner_disabled', { status: 423, dry_run: dryRun, thread_key: threadKey })
  }

  if (action === 'auto-reply' && !flags.auto_reply_enabled) {
    logger.warn('cockpit_inbox_action.early_exit', { ...logMeta, reason: 'auto_reply_disabled' })
    return blockedResponse(action, 'auto_reply_disabled', { status: 423, dry_run: dryRun, thread_key: threadKey })
  }

  if (['queue-reply', 'schedule-reply'].includes(action) && !flags.followup_enabled) {
    logger.warn('cockpit_inbox_action.early_exit', { ...logMeta, reason: 'followup_disabled' })
    return blockedResponse(action, 'followup_disabled', { status: 423, dry_run: dryRun, thread_key: threadKey })
  }

  const intent = clean(payload.intent || payload.last_intent || payload.detected_intent)
  if (action === 'auto-reply' && isNegativeOrWrongNumberIntent(intent)) {
    logger.warn('cockpit_inbox_action.early_exit', { ...logMeta, reason: 'negative_or_wrong_number_intent_blocked', intent })
    return blockedResponse(action, 'negative_or_wrong_number_intent_blocked', {
      status: 423,
      dry_run: dryRun,
      thread_key: threadKey,
      diagnostics: { intent },
    })
  }

  const toPhone = clean(payload.to_phone_number || payload.phone)
  const fromPhone = clean(payload.from_phone_number || payload.our_number)

  if (['send-now', 'queue-reply', 'schedule-reply'].includes(action)) {
    if (!hasValidPhone(toPhone)) {
      const reason = action === 'send-now' ? 'invalid_number' : 'invalid_to_phone_number'
      logger.warn('cockpit_inbox_action.early_exit', { ...logMeta, reason })
      return blockedResponse(action, reason, { status: 400, dry_run: dryRun, thread_key: threadKey })
    }
    if (action !== 'send-now' && !hasValidPhone(fromPhone)) {
      logger.warn('cockpit_inbox_action.early_exit', { ...logMeta, reason: 'invalid_from_phone_number' })
      return blockedResponse(action, 'invalid_from_phone_number', { status: 400, dry_run: dryRun, thread_key: threadKey })
    }
    if (action === 'send-now' && clean(fromPhone) && !hasValidPhone(fromPhone)) {
      logger.warn('cockpit_inbox_action.early_exit', { ...logMeta, reason: 'missing_routing' })
      return blockedResponse(action, 'missing_routing', { status: 400, dry_run: dryRun, thread_key: threadKey })
    }
  }

  // Check thread-level state to enforce pause/quarantine gate.
  const { data: threadState, error: stateErr } = await supabase
    .from('inbox_thread_state')
    .select('thread_key,status,automation_status,is_suppressed,metadata')
    .eq('thread_key', threadKey)
    .maybeSingle()

  if (stateErr) throw stateErr
  if (toStatus(threadState?.status) === 'paused_review') {
    logger.warn('cockpit_inbox_action.early_exit', { ...logMeta, reason: 'paused_review' })
    return blockedResponse(action, 'paused_review', { status: 423, dry_run: dryRun, thread_key: threadKey })
  }
  if ((threadState?.metadata || {}).incident_quarantine === true) {
    logger.warn('cockpit_inbox_action.early_exit', { ...logMeta, reason: 'incident_quarantine' })
    return blockedResponse(action, 'incident_quarantine', { status: 423, dry_run: dryRun, thread_key: threadKey })
  }

  if (dryRun) {
    return okResponse(action, {
      dry_run: true,
      thread_key: threadKey,
      diagnostics: {
        queue_item_id: clean(payload.queue_item_id) || null,
      },
    })
  }

  // ── send-now: create queue row and return result ─────────────────────────
  if (action === 'send-now') {
    const payloadSource = clean(payload.source) || clean(payload.metadata?.source) || ''
    const payloadAction = clean(payload.action) || clean(payload.metadata?.action) || ''
    const isMapOwnershipCheck =
      payloadSource === 'map_command' ||
      payloadAction === 'send_ownership_check' ||
      clean(payload.created_from) === 'leadcommand_map'
    const sendResult = await executeManualInboxSendNow(
      {
        ...payload,
        thread_key: threadKey,
        source: isMapOwnershipCheck ? 'map_command' : (payloadSource || 'manual_inbox'),
        send_source: isMapOwnershipCheck ? 'map_command' : (clean(payload.send_source) || payloadSource || 'manual_inbox'),
        action: isMapOwnershipCheck ? 'send_ownership_check' : (payloadAction || 'send_now'),
        message_type: clean(payload.message_type) || (isMapOwnershipCheck ? 'ownership_check' : undefined),
        use_case_template: clean(payload.use_case_template) || (isMapOwnershipCheck ? 'ownership_check' : undefined),
        created_from: clean(payload.created_from) || (isMapOwnershipCheck ? 'leadcommand_map' : 'leadcommand_inbox'),
        // Server-side identity only: a body-supplied actor is overwritten here.
        // Reconciliation: the hotfix's operator principal (authenticated sessions only) is the actor.
        repeat_ask_override_actor: operator?.authenticated === true ? (clean(operator.id) || null) : null,
      },
      // With a server-side principal the send runs under the manual-send
      // authority (manual_send_mode + global_send_shutdown_at). Without one
      // (agent approvals, workflows, anything that is not an authenticated
      // operator route) it stays under the canonical automation authority.
      { supabase, operator }
    )

    if (!sendResult.ok) {
      logger.warn('cockpit_inbox_action.early_exit', {
        ...logMeta,
        reason: sendResult.reason || sendResult.error || 'queue_insert_failure',
        detail_reason: sendResult.detail_reason || null,
        queue_inserted: sendResult.queue_inserted === true,
        queue_row_id: sendResult.queue_row_id || sendResult.queue_audit_id || null,
        queue_status: sendResult.queue_status || null,
      })
      return blockedResponse(action, sendResult.reason || sendResult.error || 'queue_insert_failure', {
        status: sendResult.status || 423,
        dry_run: false,
        thread_key: threadKey,
        queue_created: sendResult.queue_created === true,
        queue_inserted: sendResult.queue_inserted === true,
        queue_row_id: sendResult.queue_row_id || sendResult.queue_audit_id || null,
        queue_audit_id: sendResult.queue_audit_id || sendResult.queue_row_id || null,
        queue_id: sendResult.queue_id || sendResult.queue_audit_id || null,
        queue_key: sendResult.queue_key || null,
        queue_status: sendResult.queue_status || null,
        message_event_id: sendResult.message_event_id || null,
        provider_message_id: sendResult.provider_message_id || sendResult.provider_message_sid || null,
        delivery_status_display: sendResult.delivery_status_display || null,
        // Who stopped it: false means LeadCommand refused before any carrier
        // call, so the dashboard never shows it as a text that was sent.
        provider_attempted: sendResult.provider_attempted === true,
        idempotent_replay: sendResult.idempotent_replay === true,
        outcome_pending: sendResult.outcome_pending === true,
        hard_block: sendResult.hard_block === true,
        operator_override_allowed: sendResult.operator_override_allowed === true,
        repeat_ask_override_allowed: sendResult.repeat_ask_override_allowed === true,
        diagnostics: {
          send_error: sendResult.error || null,
          detail_reason: sendResult.detail_reason || null,
          send_now_proof: sendResult.proof || null,
          warning_codes: sendResult.warning_codes || [],
        },
      })
    }

      logger.info('cockpit_send_now.completed', {
        ...logMeta,
        queue_created: sendResult.queue_created === true,
        queue_inserted: sendResult.queue_inserted === true,
        queue_row_id: sendResult.queue_row_id || sendResult.queue_audit_id || null,
        queue_id: sendResult.queue_id || sendResult.queue_audit_id || null,
        queue_status: sendResult.queue_status || 'queued',
        warning_codes: sendResult.warning_codes || [],
      })
    return okResponse(action, {
      dry_run: false,
      thread_key: threadKey,
      queue_id: sendResult.queue_id || sendResult.queue_audit_id || null,
      queue_row_id: sendResult.queue_row_id || sendResult.queue_audit_id || null,
      queue_audit_id: sendResult.queue_audit_id || sendResult.queue_row_id || null,
      queue_key: sendResult.queue_key || null,
      queue_created: sendResult.queue_created,
      queue_inserted: sendResult.queue_inserted === true,
      queue_status: sendResult.queue_status || 'sent',
      message_event_id: sendResult.message_event_id || null,
      provider_message_id: sendResult.provider_message_id || sendResult.provider_message_sid || null,
      delivery_status_display: sendResult.delivery_status_display || 'sent',
      idempotent_replay: sendResult.idempotent_replay === true,
      diagnostics: {
        send_now_proof: sendResult.proof || null,
        queue_send_result: sendResult.diagnostics?.queue_send_result || null,
        warning_codes: sendResult.warning_codes || [],
        // "deferred" = the send is durable and the message_events/thread-state
        // projections are finishing after this response (message_event_id null).
        post_send_projection: sendResult.diagnostics?.post_send_projection || null,
      },
    })
  }

  if (action === 'queue-reply' || action === 'schedule-reply' || action === 'auto-reply') {
    const messageType = action === 'auto-reply' ? 'auto_reply' : (action === 'schedule-reply' ? 'manual_scheduled_reply' : 'manual_reply')
    const useCaseTemplate = clean(payload.use_case_template || payload.useCaseTemplate || (action === 'auto-reply' ? 'auto_reply' : 'manual_reply'))
    const scheduledFor = clean(payload.scheduled_for || payload.scheduled_for_utc || payload.scheduledAt)

    // Resolve an operator-chosen schedule through the SAME contact-window
    // authority the dispatcher uses, BEFORE persisting it. This is what keeps
    // the time the Inbox confirms and the time the message actually leaves from
    // diverging: a quiet-hours request is shifted here and reported back, rather
    // than silently deferred later. The dispatch-time gate stays in place.
    let scheduleResolution = null
    if (action === 'schedule-reply' && scheduledFor) {
      const recipientWindow = await loadThreadRecipientWindow(threadKey, payload, { supabase })
      scheduleResolution = resolveInboxSchedule({
        requested_at: scheduledFor,
        timezone: recipientWindow.timezone,
        contact_window: recipientWindow.contact_window,
      })
      if (!scheduleResolution.ok) {
        logger.warn('cockpit_inbox_action.early_exit', { ...logMeta, reason: scheduleResolution.reason })
        return blockedResponse(action, scheduleResolution.reason, {
          status: 400,
          dry_run: dryRun,
          thread_key: threadKey,
          diagnostics: { requested_scheduled_for: scheduledFor, timezone: recipientWindow.timezone },
        })
      }
    }

    const queueResult = await createInboxSendNowQueueRow(
      {
        ...payload,
        // The repeat-asking-price override exists for send-now only.
        repeat_ask_override: false,
        repeat_ask_override_actor: null,
        thread_key: threadKey,
        source: clean(payload.source) || 'inbox',
        action: action === 'auto-reply' ? 'auto_reply' : (action === 'schedule-reply' ? 'schedule_reply' : 'queue_reply'),
        created_from: clean(payload.created_from) || 'leadcommand_inbox',
        message_type: messageType,
        use_case_template: useCaseTemplate,
        type: 'outbound',
        scheduled_for: scheduleResolution?.scheduled_for || scheduledFor || undefined,
        scheduled_for_utc: scheduleResolution?.scheduled_for_utc || undefined,
        scheduled_for_local: scheduleResolution?.scheduled_for_local || undefined,
        timezone: scheduleResolution?.timezone || clean(payload.timezone) || undefined,
      },
      // The server principal (never payload text): it is the operator recorded
      // on the row and the only identity that can clear a content-filter lock
      // from these actions. The content-filter lock and the per-thread attempt
      // cap apply to queue / auto / schedule replies exactly as to send-now
      // (review task_e46cf83a); a refusal comes back as a 423 with its reason.
      { ...(INBOX_ACTION_TEST_DEPS?.queueRowDeps || {}), supabase, operator }
    )

    if (!queueResult.ok || !queueResult.queue_id) {
      return blockedResponse(action, queueResult.error || queueResult.reason || 'send_queue_insert_failed', {
        status: queueResult.status || 423,
        dry_run: false,
        thread_key: threadKey,
        queue_created: false,
        queue_inserted: queueResult.queue_inserted === true,
        hard_block: queueResult.hard_block === true,
        diagnostics: {
          send_error: queueResult.error,
          detail_reason: queueResult.detail_reason || null,
          manual_send_burst: queueResult.manual_send_burst || null,
        },
      })
    }

    if (action === 'schedule-reply' && scheduleResolution?.ok) {
      // All six scheduling columns describe the same effective instant, so the
      // database can answer "when does this seller receive this, their time?"
      // without recomputing it.
      const patch = {
        queue_status: 'scheduled',
        scheduled_for: scheduleResolution.scheduled_for,
        scheduled_for_utc: scheduleResolution.scheduled_for_utc,
        scheduled_for_local: scheduleResolution.scheduled_for_local,
        timezone: scheduleResolution.timezone,
        local_send_date: scheduleResolution.local_send_date,
        local_send_hour: scheduleResolution.local_send_hour,
        updated_at: new Date().toISOString(),
      }
      const { error: scheduleError } = await supabase
        .from('send_queue')
        .update(patch)
        .eq('id', queueResult.queue_row_id || queueResult.queue_id)
      if (scheduleError) throw scheduleError
    }

    return okResponse(action, {
      dry_run: false,
      thread_key: threadKey,
      queue_id: queueResult.queue_id,
      queue_key: queueResult.queue_key || null,
      queue_created: true,
      queue_status: action === 'schedule-reply' ? 'scheduled' : 'queued',
      ...(scheduleResolution?.ok
        ? {
            // The client MUST render these, not the operator's requested time.
            scheduled_for: scheduleResolution.scheduled_for_utc,
            effective_send_at_utc: scheduleResolution.scheduled_for_utc,
            effective_local_label: scheduleResolution.effective_local_label,
            effective_local_wall: scheduleResolution.effective_local_wall,
            local_send_date: scheduleResolution.local_send_date,
            local_send_hour: scheduleResolution.local_send_hour,
            timezone: scheduleResolution.timezone,
            requested_send_at_utc: scheduleResolution.requested_utc,
            requested_local_label: scheduleResolution.requested_local_label,
            schedule_deferred: scheduleResolution.deferred,
            schedule_deferral_reason: scheduleResolution.deferral_reason,
          }
        : {}),
    })
  }

  return blockedResponse(action, 'action_not_implemented', {
    status: 400,
    dry_run: false,
    thread_key: threadKey,
  })
}

const THREAD_STATE_FORBIDDEN_FIELDS = new Set([
  'seller_status',
  'seller_state',
  'is_hot_lead',
  'positive_flag',
  'classification',
])

export async function patchThreadStateSafe({ payload = {}, supabase = defaultSupabase } = {}) {
  // Kept as a dynamic import on purpose: patch-universal-lead-state.js imports
  // isCanonicalThreadKey from THIS module, so a top-level import here would
  // close the cycle.
  const { patchUniversalLeadState } = await import('@/lib/domain/lead-state/patch-universal-lead-state.js')
  const { buildOperatorSuppressionEvidence } = await import('@/lib/domain/lead-state/suppression-evidence.js')
  const dryRun = asBoolean(payload.dry_run, false)
  const threadKey = clean(payload.thread_key)
  if (!isCanonicalThreadKey(threadKey)) {
    return blockedResponse('thread-state', 'invalid_canonical_thread_key', { thread_key: threadKey || null, dry_run: dryRun })
  }

  const patch = payload.patch && typeof payload.patch === 'object' ? payload.patch : payload
  const keys = Object.keys(patch || {})

  const forbiddenAttempt = keys.find((k) => THREAD_STATE_FORBIDDEN_FIELDS.has(k))
  if (forbiddenAttempt) {
    return blockedResponse('thread-state', `forbidden_patch_field:${forbiddenAttempt}`, { thread_key: threadKey, dry_run: dryRun })
  }

  // Suppression evidence is built HERE, server-side, from this route's own
  // operator context — never read from the caller's payload. A request body
  // must not be able to mint the authority to silence a seller.
  const changeSource = payload.change_source || 'manual'
  const suppressionActor =
    clean(payload.operator_id) || clean(payload.updated_by) || 'cockpit_thread_state_patch'
  const suppressionEvidence = buildOperatorSuppressionEvidence({
    actor: suppressionActor,
    reason: payload.reason || null,
    source_authority: 'cockpit_thread_state_patch',
  })

  const result = await patchUniversalLeadState({
    threadKey,
    patch,
    dryRun,
    supabase,
    meta: {
      source_view: payload.source_view || payload.sourceView || 'inbox_thread_patch',
      reason: payload.reason || null,
      change_source: changeSource,
      updated_by: payload.updated_by || payload.operator_id || null,
      operator_id: payload.operator_id || payload.updated_by || null,
      executed_next_action: payload.execute_next_action === true,
      resume_automatic_scoring: payload.resume_automatic_scoring === true,
      suppression_evidence: suppressionEvidence,
      // Lifting a binding suppression is operator-only, and only under a
      // manual change_source.
      suppression_clearance:
        clean(changeSource).toLowerCase() === 'manual'
          ? { type: 'operator_release', actor: suppressionActor }
          : null,
    },
  })

  if (!result.ok) {
    return blockedResponse('thread-state', result.reason || 'patch_failed', { thread_key: threadKey, dry_run: dryRun })
  }

  return okResponse('thread-state', {
    dry_run: dryRun,
    thread_key: threadKey,
    diagnostics: {
      row: result.row || null,
      audit_event_ids: result.audit_event_ids || [],
      realtime_event: result.realtime_event || null,
      patch: result.patch || null,
    },
  })
}
