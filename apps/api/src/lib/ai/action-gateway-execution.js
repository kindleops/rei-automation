// LEADCOMMAND EXECUTES: the worker half of the Action Gateway's handed-off actions (docs/ACTION-MCP.md §9).
// The gateway (lc_action_gateway; it writes no business table) authorizes an intent and hands it off: ONE runtime
// job per intent of the ONE executor kind `action_gateway.execute` (agent.runtime_enqueue, accountable to the agent's
// human sponsor). The handler loads the intent, dispatches by its ACTION to the executor registered for it, runs the
// CANONICAL service with LeadCommand's own backend client and records a receipt (public.lc_seller_action_receipt_record:
// a hold / failure / unknown outcome raises ONE operator work item):
//
//   queue_authorized_reply      createCanonicalTurnDecider (decideAndCompose + the shadow record + aiSendAuthorizedFor)
//                               → the ONE R3 dispatcher module (conversation-turn-dispatch.js) → insertSupabaseSendQueueRow
//                               → the queue runner. A STOP / newer inbound arriving while the reply is prepared refuses it.
//   execute_authorized_offer    negotiation/negotiation-send#sendAuthorizedOffer (composer, R4 persistence, ledger,
//                               canonical queue writer) — only with system_control negotiation_send_enabled AND
//                               NEGOTIATION_COMPOSER_ENABLED=1 in this process.
//   record_seller_counteroffer  negotiation/negotiation-send#recordAgentCounter (recordSellerCounter; never accepts).
//   queue_agent_text            (link #32) the EXACT text an Agntei AI employee composed: every gate re-run on fresh reads
//                               (activation, the lead's holder, scope, holds, suppression, the purpose rules, the send-time
//                               guard, pre-send eligibility, the window, the deterministic content validator), the caps
//                               reserved → ONE immutable agent_text ledger record (author + attribution; NO model call) →
//                               ONE ai_generated queue row → the runner (agent-text row gate). No model client exists here.
//   queue_agent_message         RETIRED (owner architecture correction 2026-10-29): refused AGENT_COMPOSES_TEXT.
//   input { sweep: 'receipts' } follows enqueued rows to their dispatch outcome: sent / failed / held, and an ambiguous
//                               provider accept ⇒ outcome_unknown + a critical operator item (NEVER a resend).
// The T2 executor (link #27's `action_gateway.execute` actions) registers its actions in the SAME dispatch table
// (ACTION_EXECUTORS) — one kind, one pattern, never a second executor kind.
//
// BORN OFF: actionGatewayExecutionHandlers() → {} unless LC_ACTION_GATEWAY_EXECUTION=1 (and the runtime gate); the
// database claims the kind only when an operator arms + enables it in agent.runtime_limits.kind_limits.
import { runtimeGate } from '@/lib/agent/runtime/runtime-service.js'
import { getSystemValueFresh } from '@/lib/system-control.js'
import { isStopRequest } from '@/lib/domain/conversation-ai/stop-request.js'
import { parseAgentOptOut, settleAgentOptOut } from '@/lib/domain/compliance/agent-opt-out.js'
import { reconcileUncertainAgentText, sweepUncertainAgentTextRows, healStaleInboundAllowance, releaseUnsentAgentText, releaseStrandedAgentTextAllowances, publishAgentTextDelivery, supersededDraftHashes, recoveryTextVerdict } from '@/lib/domain/outreach/agent-text-delivery.js'

export const ACTION_EXECUTION_VERSION = 'lc.action-gateway-execution.v1'
export const ACTION_GATEWAY_EXECUTE_KIND = 'action_gateway.execute'
/** The actions this module executes under the one kind (T2 adds its own to the same table). */
export const ACTION_EXECUTORS = Object.freeze({ queue_authorized_reply: 'sellerReply', execute_authorized_offer: 'offerSend', record_seller_counteroffer: 'recordCounter',
  // Operation Hidden Gold (link #29): certified reversible pipeline writes under a STANDING grant, executed through the canonical lead-state registry
  set_lead_temperature: 'leadState', update_lead_status: 'leadState',
  // link #32: the agent-initiated message — RETIRED (AGENT_COMPOSES_TEXT) — and the agent-COMPOSED text
  queue_agent_message: 'agentMessage', queue_agent_text: 'agentText' })
/** OHG actions a standing grant authorizes alone (mirrors action_gateway.standing_t2_actions() after link #29). */
export const OHG_STANDING_ACTIONS = Object.freeze(['set_lead_temperature', 'update_lead_status'])
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const clean = (v) => String(v ?? '').trim()
const code = (v, n = 80) => clean(v).replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, n) || null
/** An error message as receipt detail: letters, digits (short runs), punctuation — never a phone-like run, never long. */
const brief = (v, n = 120) => clean(v).replace(/[^A-Za-z0-9 _.:()-]/g, ' ').replace(/[0-9]{5,}/g, '#').replace(/\s+/g, ' ').slice(0, n) || 'error'
const decodeRef = (r) => (/^pid_[g-p]{1,30}$/.test(String(r)) ? String(r).slice(4).split('').map((c) => 'ghijklmnop'.indexOf(c)).join('') : String(r ?? ''))

async function rpc(supabase, fn, args) {
  const r = await supabase.rpc(fn, args)
  if (r?.error) throw Object.assign(new Error(`${fn} failed`), { code: 'RECEIPT_STORE_UNAVAILABLE', detail: String(r.error.message || '').slice(0, 200) })
  return r?.data ?? null
}
async function rows(q) { const r = await q; if (r?.error) throw Object.assign(new Error('READ_FAILED'), { code: 'READ_FAILED' }); return Array.isArray(r?.data) ? r.data : r?.data ? [r.data] : [] }

/**
 * @param {{ supabase: object, env?: object, provider?: object, trackerFor?: Function, r3deps?: object, readSwitch?: Function,
 *           now?: () => number, offerSendDeps?: object }} o
 */
export function createGatewayExecution({ supabase, env = process.env, textgridLookup = null, textgridList = null, provider = null, trackerFor = null, r3deps = {}, readSwitch = null, now = () => Date.now(), offerSendDeps = {}, agentMessageDeps = {}, optOutDeps = {},
  // the certified reply composes with LeadCommand's writer: RETIRED for agents (AGENT_COMPOSES_TEXT). Only a test that
  // exercises the retained code (links #28 / #31 without #32) turns it on.
  legacyComposerForTests = false } = {}) {
  const read = readSwitch || ((k) => getSystemValueFresh(k, { supabase }))
  const record = (intent_id, job_id, state, c, detail = {}, queue_row_id = null) =>
    rpc(supabase, 'lc_seller_action_receipt_record', { p_intent_id: intent_id, p_job_id: job_id, p_state: state, p_code: code(c), p_detail: detail, p_queue_row_id: queue_row_id ? String(queue_row_id) : null })

  /** The handed-off intent, verified: handed off, this action's kind, this job, receipt not final. */
  async function prologue(action, job, { requireThread = true } = {}) {
    const id = clean(job?.input?.action_intent_id)
    if (!UUID_RE.test(id)) return { stop: { code: 'ACTION_INPUT_INVALID' } }
    const l = await rpc(supabase, 'lc_seller_action_load', { p_intent_id: id })
    const i = l?.intent
    if (!i || i.state !== 'succeeded' || i.result_code !== 'HANDOFF_QUEUED' || i.action !== action) return { stop: { code: 'INTENT_NOT_HANDED_OFF' } }
    const r = l.receipt
    if (!r || r.job_id !== job.job_id) return { stop: { code: 'RECEIPT_JOB_MISMATCH' } }
    if (!['requested', 'executing'].includes(r.state)) return { stop: { code: 'RECEIPT_FINAL', state: r.state } }
    // per-use authority: a human approval or a verified envelope — or, for an OHG standing T2 action, the standing
    // grant the gateway's domain write already admitted (recorded on the authorization; re-read here, never asserted)
    // (lc_seller_action_load exposes the authorization row, not the grant id: the database's domain write already
    // refused the handoff unless a standing grant or an approval backed the authorization, so its presence is the proof)
    // Agntei 5.4: the certified seller reply on an owner-minted standing seller-facing grant — the database derived
    // `standing` when authorizing and re-verifies the grant now (`standing_live`); a revoked grant stops it here
    const standing = (OHG_STANDING_ACTIONS.includes(action) && Number(l.authorization?.tier) === 2 && Boolean(l.authorization?.authorization_id))
      || (['queue_authorized_reply', 'queue_agent_message', 'queue_agent_text'].includes(action) && Number(l.authorization?.tier) === 3 && l.authorization?.standing === true && l.authorization?.standing_live === true)
    if (!(l.authorization?.approval_id || l.authorization?.envelope_ref || standing)) {
      await record(id, job.job_id, 'refused', 'NO_PER_USE_AUTHORITY')
      return { stop: { code: 'NO_PER_USE_AUTHORITY' } }
    }
    await record(id, job.job_id, 'executing', 'EXECUTING')
    // link #32: an agent message may address a lead with no thread (a first touch); its lead is resolved by its executor
    if (!requireThread) return { intent: i, auth: l.authorization, thread: null, id, job_id: job.job_id }
    const [t] = await rows(supabase.from('inbox_thread_state').select('id,thread_key,property_id').eq('id', clean(i.params?.thread_id)).limit(1))
    if (!t?.thread_key) { await record(id, job.job_id, 'failed', 'THREAD_NOT_FOUND'); return { stop: { code: 'THREAD_NOT_FOUND' } } }
    return { intent: i, auth: l.authorization, thread: t, id, job_id: job.job_id }
  }

  async function latestInbound(thread_key) {
    const [m] = await rows(supabase.from('message_events').select('id,message_body,direction,created_at').eq('thread_key', thread_key).eq('direction', 'inbound').order('created_at', { ascending: false }).limit(1))
    return m || null
  }
  async function suppressed(thread_key) {
    const s = await rows(supabase.from('sms_suppression_list').select('is_active').eq('phone_e164', thread_key).limit(5))
    return s.some((x) => x.is_active !== false)
  }

  /**
   * The inbound_reply reservation (THE one-reply-per-inbound scope, shared with the template engine and the turn
   * engine) held under THIS intent's token, so a crashed attempt's retry resumes R3 (the D2 resume path) instead of
   * finding its own reservation taken. 'mine' | 'answered' | 'taken'.
   */
  async function holdInbound(inboundId, token) {
    const ins = await supabase.from('idempotency_ledger').insert({ scope: 'inbound_reply', key: inboundId, claim_token: token, status: 'processing', summary: 'action_gateway_seller_reply', metadata: { engine: 'action_gateway', action_intent_id: token } })
    if (ins?.error && String(ins.error.code) !== '23505' && !/duplicate key/i.test(String(ins.error.message || ''))) throw Object.assign(new Error('RESERVATION_UNAVAILABLE'), { code: 'RESERVATION_UNAVAILABLE' })
    const [r] = await rows(supabase.from('idempotency_ledger').select('status,claim_token').eq('scope', 'inbound_reply').eq('key', inboundId).limit(1))
    if (r?.claim_token && clean(r.claim_token) === clean(token)) return r.status === 'processing' ? 'mine' : 'answered'
    return r?.status === 'completed' ? 'answered' : 'taken'
  }
  async function releaseInbound(inboundId, token, outcome) {
    await supabase.from('idempotency_ledger').update({ status: 'completed', completed_at: new Date(now()).toISOString(), metadata: { engine: 'action_gateway', action_intent_id: token, outcome } }).eq('scope', 'inbound_reply').eq('key', inboundId).eq('claim_token', token)
  }

  async function sellerReply(job, ctx = {}) {
    const p = await prologue('queue_authorized_reply', job)
    if (p.stop) return p.stop
    const { intent, thread, id, job_id } = p
    // owner architecture correction 2026-10-29: LeadCommand never composes a reply for an agent (no model client here)
    if (legacyComposerForTests !== true) { await record(id, job_id, 'refused', 'AGENT_COMPOSES_TEXT', { use: 'sms_send_agent_text' }); return { code: 'AGENT_COMPOSES_TEXT' } }
    const inboundId = clean(intent.params.inbound_message_id)
    const before = await latestInbound(thread.thread_key)
    if (clean(before?.id) !== inboundId) {
      const c = isStopRequest(before?.message_body) ? 'STOP_RECEIVED_BEFORE_SEND' : 'NEWER_INBOUND_BEFORE_SEND'
      await record(id, job_id, 'refused', c); return { code: c }
    }
    const hold = await holdInbound(inboundId, id)
    if (hold !== 'mine') { const c = hold === 'answered' ? 'INBOUND_ALREADY_ANSWERED' : 'INBOUND_RESERVED_BY_ANOTHER_REPLY'; await record(id, job_id, 'held', c); return { code: c } }
    const { createCanonicalTurnDecider } = await import('./conversation-turn-wiring.js')
    const { createR3TurnDispatcher } = await import('./conversation-turn-dispatch.js')
    const tracker = trackerFor ? trackerFor(ctx) : (await import('@/lib/domain/conversation-ai/model-client.js')).createSpendTracker({ capUsd: 0.02 })
    const decide = createCanonicalTurnDecider({ supabase, env, tracker, provider, readSwitch: read })
    const decision = await decide({ latest_inbound_id: inboundId, persona_name: null })
    // STOP / suppression / a newer inbound that arrived WHILE the reply was prepared: refused, nothing queued
    const after = await latestInbound(thread.thread_key)
    if (clean(after?.id) !== inboundId) {
      const c = isStopRequest(after?.message_body) ? 'STOP_RECEIVED_DURING_PREPARATION' : 'NEWER_INBOUND_DURING_PREPARATION'
      // a STOP consumes the inbound's automated turn; a newer inbound frees it for the next decision
      if (isStopRequest(after?.message_body)) await releaseInbound(inboundId, id, 'stop_during_preparation')
      else await supabase.from('idempotency_ledger').update({ status: 'failed', failed_at: new Date(now()).toISOString(), last_error: 'newer_inbound' }).eq('scope', 'inbound_reply').eq('key', inboundId).eq('claim_token', id)
      await record(id, job_id, 'refused', c, { stage: 'post_compose', discarded: true }); return { code: c }
    }
    if (await suppressed(thread.thread_key)) { await releaseInbound(inboundId, id, 'suppressed'); await record(id, job_id, 'refused', 'SUPPRESSED_DURING_PREPARATION', { stage: 'post_compose', discarded: true }); return { code: 'SUPPRESSED_DURING_PREPARATION' } }
    if (!decision?.reply) { await releaseInbound(inboundId, id, 'no_authorized_reply'); await record(id, job_id, 'held', `NO_AUTHORIZED_REPLY:${code(decision?.send_authorization || decision?.code, 40)}`, { terminal: code(decision?.code, 40) }); return { code: 'NO_AUTHORIZED_REPLY' } }
    const dispatch = createR3TurnDispatcher({ supabase, jobId: job_id, deps: r3deps })
    // the reservation THIS intent holds is the "turn" R3 verifies (token = the intent id): a retry after a crash resumes
    const r3 = await dispatch({ turn_id: `gw-${id}`, version: 1, claim: { token: id, inbound_ids: [inboundId] }, decision, decisionId: `action_gateway:${id}` })
    const reasons = (r3?.reasons || []).map((x) => code(x, 60)).slice(0, 6)
    if (r3?.status === 'enqueued' || r3?.status === 'already_enqueued') {
      // an already-enqueued row is THIS intent's only when it carries this intent's decision id
      const [q] = r3.queue_row_id ? await rows(supabase.from('send_queue').select('id,metadata').eq('id', String(r3.queue_row_id)).limit(1)) : []
      if (q && clean(q.metadata?.decision_id) !== `action_gateway:${id}`) { await record(id, job_id, 'held', 'ANSWERED_BY_ANOTHER_REQUEST', { reasons }); return { code: 'ANSWERED_BY_ANOTHER_REQUEST' } }
      await record(id, job_id, 'enqueued', r3.status.toUpperCase(), { reasons }, r3.queue_row_id); return { code: 'REPLY_ENQUEUED', queue_row_id: r3.queue_row_id }
    }
    if (r3?.status === 'retry') throw Object.assign(new Error('R3_RETRY'), { code: 'R3_RETRY' })
    if (r3?.status === 'deferred') { await record(id, job_id, 'deferred', 'OUTSIDE_RECIPIENT_WINDOW', { next_permitted_at: r3.next_permitted_at || null }); return { code: 'DEFERRED' } }
    const st = r3?.status === 'refused' || r3?.status === 'stale_inbound' || r3?.status === 'suppressed' ? 'refused' : 'held'
    await record(id, job_id, st, `R3_${code(r3?.status, 30)}`.toUpperCase(), { reasons })
    return { code: `R3_${clean(r3?.status).toUpperCase()}` }
  }

  async function offerSend(job, ctx = {}) {
    void ctx
    const p = await prologue('execute_authorized_offer', job)
    if (p.stop) return p.stop
    const { intent, auth, thread, id, job_id } = p
    // the production negotiation capability, re-read at execution, in THIS process too
    if (clean(await read('negotiation_send_enabled').catch(() => null)).toLowerCase() !== 'true' || clean(env?.NEGOTIATION_COMPOSER_ENABLED) !== '1') {
      await record(id, job_id, 'held', 'NEGOTIATION_CAPABILITY_OFF_AT_EXECUTION'); return { code: 'NEGOTIATION_CAPABILITY_OFF_AT_EXECUTION' }
    }
    if (clean(auth?.envelope_ref) !== `send_authorization:${clean(intent.params.send_permit_id)}`) { await record(id, job_id, 'refused', 'ENVELOPE_REF_MISMATCH'); return { code: 'ENVELOPE_REF_MISMATCH' } }
    const inbound = await latestInbound(thread.thread_key)
    if (isStopRequest(inbound?.message_body) || (await suppressed(thread.thread_key))) { await record(id, job_id, 'refused', 'CONTACT_NOT_PERMITTED_AT_EXECUTION'); return { code: 'CONTACT_NOT_PERMITTED_AT_EXECUTION' } }
    const property_id = decodeRef(intent.params.property_ref)
    const [opp] = await rows(supabase.from('acquisition_opportunities').select('id').eq('primary_thread_key', thread.thread_key).eq('primary_property_id', property_id).limit(1))
    if (!opp?.id) { await record(id, job_id, 'held', 'NO_OPPORTUNITY'); return { code: 'NO_OPPORTUNITY' } }
    const { sendAuthorizedOffer } = await import('@/lib/domain/negotiation/negotiation-send.js')
    const r = await sendAuthorizedOffer({ intent_id: id, thread_key: thread.thread_key, property_id, opportunity_id: String(opp.id), amount: Number(intent.params.amount),
      send_authorization_id: clean(intent.params.send_permit_id), supabase, env, now: now(), ...offerSendDeps })
    await record(id, job_id, r.status, r.code, r.detail || {}, r.queue_row_id || null)
    return { code: r.code, queue_row_id: r.queue_row_id || null }
  }

  async function recordCounter(job) {
    const p = await prologue('record_seller_counteroffer', job)
    if (p.stop) return p.stop
    const { intent, thread, id, job_id } = p
    const { recordAgentCounter } = await import('@/lib/domain/negotiation/negotiation-send.js')
    const r = await recordAgentCounter({ intent_id: id, thread_key: thread.thread_key, property_id: decodeRef(intent.params.property_ref), opportunity_id: clean(intent.params.opportunity_id),
      counter_price: Number(intent.params.counter_price), inbound_message_id: clean(intent.params.inbound_message_id), supabase, now: now() })
    await record(id, job_id, r.status, r.code, r.detail || {})
    return { code: r.code }
  }

  /**
   * OHG: set_lead_temperature / update_lead_status through the ONE lead-state registry (patchUniversalLeadState) as an
   * AI change: dry run first (the registry's own rules: lock, enums, stage/opportunity guards), then the write; the
   * receipt records the field, the change and the registry's verdict. Never a stage, never contactability on the
   * agent's word.
   *
   * A status write that reports a seller STOP (compliance/agent-opt-out.js) settles the stop FIRST: the seller's own
   * messages decide whether the number goes on the stop list, is held for a person, or neither. The receipt then says
   * what happened to the STOP; the status is a detail of it, and a list write that failed is never "recorded".
   */
  async function leadState(job) {
    const action = clean(job?.input?.action_intent_id) ? (await rpc(supabase, 'lc_seller_action_load', { p_intent_id: clean(job.input.action_intent_id) }))?.intent?.action : null
    const p = await prologue(action === 'update_lead_status' ? 'update_lead_status' : 'set_lead_temperature', job)
    if (p.stop) return p.stop
    const { intent, thread, id, job_id } = p
    const field = intent.action === 'update_lead_status' ? 'operational_status' : 'lead_temperature'
    const to = clean(intent.params?.[field])
    if (!to) { await record(id, job_id, 'failed', 'PARAMS_INVALID'); return { code: 'PARAMS_INVALID' } }
    const claim = field === 'operational_status' ? parseAgentOptOut({ status: to, reason: intent.params?.reason, opt_out: intent.params?.opt_out }) : null
    let stop = null
    if (claim) {
      try { stop = await settleAgentOptOut({ supabase, threadKey: thread.thread_key, claim }, optOutDeps) } catch (e) {
        // evidence unreadable, or neither the list nor a fallback could be written: retry, and say so when it is the last try
        if (!(Number(job?.attempt) >= Number(job?.max_attempts))) throw e
        stop = { state: 'failed', code: code(e?.code) || 'OPT_OUT_NOT_WRITTEN', detail: { suppressed: false } }
      }
    }
    const finish = async (state, c, detail = {}) => {
      if (!stop) { await record(id, job_id, state, c, detail); return c }
      await record(id, job_id, stop.state, stop.code, { ...stop.detail, field, status_applied: state === 'recorded', status_code: c })
      return stop.code
    }
    const [row] = await rows(supabase.from('inbox_thread_state').select('id,lead_temperature,operational_status,manual_temperature_lock,manual_stage_lock').eq('id', thread.id).limit(1))
    if (field === 'lead_temperature' && row?.manual_temperature_lock === true) { await record(id, job_id, 'refused', 'TEMPERATURE_LOCKED'); return { code: 'TEMPERATURE_LOCKED' } }
    // the gateway lets a stop through an already-paused or operator-locked thread; the status itself stays as it is there
    if (stop && clean(row?.operational_status).toLowerCase() === to.toLowerCase()) return { code: await finish('recorded', 'ALREADY_SET'), field, to }
    if (claim && row?.manual_stage_lock === true) return { code: await finish('refused', 'STAGE_LOCKED') }
    const { patchUniversalLeadState } = await import('@/lib/domain/lead-state/patch-universal-lead-state.js')
    const meta = { change_source: 'ai', reason: clean(intent.params?.reason).slice(0, 240), source_view: 'action_gateway', actor: `action_gateway:${intent.agent_id}`, requested_by_agent: intent.agent_id, intent_id: id,
      ...(field === 'lead_temperature' ? { temperature_reason: `agent_standing:${clean(intent.params?.basis) || 'unstated'}`, manual_temperature_lock: false } : {}) }
    const args = { threadKey: thread.thread_key, patch: { [field]: to }, meta, supabase }
    let dry
    try { dry = await patchUniversalLeadState({ ...args, dryRun: true }) } catch (e) { if (process.env.T34_DEBUG) console.error('LEADSTATE_DRY', e); return { code: await finish('failed', 'REGISTRY_DRY_RUN_FAILED', { error: brief(e?.message) }) } }
    if (dry && dry.ok === false) { const c = code(dry.reason || dry.code || 'REGISTRY_REFUSED', 60).toUpperCase(); return { code: await finish('refused', c, { registry: dry.reason || dry.code || null }) } }
    let res
    try { res = await patchUniversalLeadState(args) } catch (e) { if (process.env.T34_DEBUG) console.error('LEADSTATE_WRITE', e); return { code: await finish('failed', 'REGISTRY_WRITE_FAILED', { error: brief(e?.message) }) } }
    if (res && res.ok === false) { const c = code(res.reason || res.code || 'REGISTRY_REFUSED', 60).toUpperCase(); return { code: await finish('refused', c, { registry: res.reason || res.code || null }) } }
    const [after] = await rows(supabase.from('inbox_thread_state').select('lead_temperature,operational_status').eq('id', thread.id).limit(1))
    const applied = clean(after?.[field]).toLowerCase() === to.toLowerCase()
    const c = await finish(applied ? 'recorded' : 'failed', applied ? 'LEAD_STATE_RECORDED' : 'LEAD_STATE_NOT_APPLIED', { field, from: row?.[field] ?? null, to, changed: Boolean(res?.changed ?? applied) })
    return { code: c, field, to }
  }

  /**
   * link #32 — RETIRED (owner architecture correction 2026-10-29): queue_agent_message had LeadCommand WRITE an agent's
   * message from a brief (composeAgentOutbound, a model call). Agntei's employees compose every SMS themselves; an
   * intent of this action is refused AGENT_COMPOSES_TEXT here (the gateway and the database's handoff refuse it first).
   * No model client is constructed.
   */
  async function agentMessage(job) {
    const p = await prologue('queue_agent_message', job, { requireThread: false })
    if (p.stop) return p.stop
    await rpc(supabase, 'lc_agent_message_settle', { p_intent_id: p.id, p_outcome: 'released' }).catch(() => null)
    await record(p.id, p.job_id, 'refused', 'AGENT_COMPOSES_TEXT', { use: 'sms_send_agent_text' })
    return { code: 'AGENT_COMPOSES_TEXT' }
  }

  /**
   * link #32: an AGENT-COMPOSED text (queue_agent_text). The agent's EXACT words, never touched: every gate re-run on
   * fresh reads with LeadCommand's own client (activation, the lead's holder, the AI send scope when set, holds, the
   * thread's permission, the purpose rules, the send-time guard, pre-send eligibility, the window, the deterministic
   * content validator), the day caps (+ the inbound's one-reply reservation for an answer) reserved, then ONE immutable
   * agent_text ledger record (author + attribution, NO model call) and ONE ai_generated queue row (queue_key
   * agent_text:<intent>, unique: a retry never adds a second) carrying metadata.agent_text_intent_id. Nothing is sent
   * here: the queue runner sends it (its agent-text row gate re-checks at dispatch). NO model client exists on this path.
   */
  async function agentText(job) {
    const p = await prologue('queue_agent_text', job, { requireThread: false })
    if (p.stop) return p.stop
    const { intent, id, job_id } = p
    const at = new Date(now()).toISOString()
    const purpose = clean(intent.params?.purpose)
    const inReplyTo = clean(intent.params?.in_reply_to_message_id) || null
    const queueKey = `agent_text:${id}`
    const settle = (outcome) => rpc(supabase, 'lc_agent_text_settle', { p_intent_id: id, p_outcome: outcome }).catch(() => null)
    let feedPhone = null
    // delivery taxonomy (2026-12-22): anything refused / held before a queue row existed is NOT SENT (no provider attempt is possible)
    const refuse = async (state, c, detail = {}, { release = true } = {}) => {
      if (release) await settle('released'); await record(id, job_id, state, c, detail)
      await publishAgentTextDelivery(supabase, { intentId: id, state: 'not_sent', reason: code(c, 60), allowanceReleased: release, threadKey: feedPhone }).catch(() => null)
      return { code: c }
    }
    // a retry after the row was written: the row IS the outcome (never a second row)
    const [existing] = await rows(supabase.from('send_queue').select('id,metadata').eq('queue_key', queueKey).limit(1))
    if (existing?.id) {
      if (clean(existing.metadata?.agent_text_intent_id) !== id) return refuse('held', 'QUEUE_KEY_TAKEN_BY_ANOTHER_ROW', {}, { release: false })
      await settle('completed'); await record(id, job_id, 'enqueued', 'ALREADY_ENQUEUED', {}, existing.id); return { code: 'AGENT_TEXT_ENQUEUED', queue_row_id: existing.id }
    }
    // 1. the activation (both emergency stops, ai_agent_text_enabled + its policy), re-read NOW
    const act = await rpc(supabase, 'lc_agent_text_activation', {}).catch(() => null)
    if (!act?.available) return refuse('refused', code(act?.code || 'AGENT_TEXT_STATE_UNREADABLE', 60))
    const { DEFAULT_AGENT_TEXT_POLICY, AGENT_TEXT_HOLD_CAPABILITIES, AGENT_TEXT_VERSION, agentTextPurposeVerdict, agentTextScopeVerdict, evaluateAgentTextContactGuards, noOutboundSince, scopeHeldByRequester, answerMayWaiveScope, answerWaivesScope } = await import('@/lib/domain/outreach/agent-text.js')
    const policy = { ...DEFAULT_AGENT_TEXT_POLICY, ...(act.policy || {}) }
    // 2. the lead, its ONE holder (the sending agent), the agent's exact text + attribution
    const lead = await rpc(supabase, 'lc_agent_text_load', { p_intent_id: id }).catch(() => null)
    if (!lead?.phone) return refuse('failed', 'LEAD_NOT_FOUND')
    feedPhone = lead.phone
    if (clean(lead.owner_agent_id) !== clean(lead.agent_id)) return refuse('refused', 'NOT_LEAD_OWNER')
    const sub = lead.submission
    if (!sub?.body || !clean(sub?.attribution?.employee)) return refuse('refused', 'TEXT_NOT_SUBMITTED')
    const { normalizeSendPolicy, AI_SEND_POLICY_KEY, AI_SEND_POLICY_VERSION } = await import('@/lib/domain/conversation-ai/send-policy.js')
    const rawAiPolicy = await read(AI_SEND_POLICY_KEY).catch(() => null)
    const aiPolicy = normalizeSendPolicy(rawAiPolicy)
    // 3. the lead's facts (fresh) and every gate, in the gateway's order
    const one = async (q) => (await rows(q))[0] || null
    const target = clean(intent.params?.campaign_target_id) ? await one(supabase.from('campaign_targets').select('*').eq('id', clean(intent.params.campaign_target_id)).limit(1)) : null
    // the sending agent holds the lead NOW (lc_agent_text_load's owner = the intent's agent, checked above): that live hold
    // is inside the scope when the scope is the cron's copy of those holds (ops report REPLY-ROUTING-1223 L2); a
    // hand-narrowed scope stays strict
    const holdsLead = Boolean(clean(lead.agent_id)) && clean(lead.owner_agent_id) === clean(lead.agent_id)
    const heldByRequester = scopeHeldByRequester(rawAiPolicy, holdsLead, now())
    const sc = agentTextScopeVerdict(aiPolicy, { thread_key: lead.phone, market: target?.market || null, campaign_id: lead.campaign_id || null, heldByRequester })
    // the gateway's rule again: the scope never holds back an answer to the latest unanswered seller message
    const answer = { purpose, inReplyTo, holdsLead }
    if (sc && !answerMayWaiveScope(sc, answer)) return refuse('refused', sc.code)
    const { checkAutomationHold } = await import('@/lib/domain/holds/automation-hold.js')
    const holdChecker = (a) => checkAutomationHold(a, { supabase })
    for (const capability of AGENT_TEXT_HOLD_CAPABILITIES) {
      let h
      try { h = await holdChecker({ threadKey: lead.phone, threadId: lead.thread_id || null, propertyId: lead.property_id || null, masterOwnerId: lead.master_owner_id || null, capability }) } catch { h = { held: true, fail_closed: true } }
      if (h?.held !== false) return refuse('refused', h?.fail_closed ? 'AUTOMATION_HOLD_LOOKUP_FAILED' : 'AUTOMATION_HOLD', { capability })
    }
    if (await suppressed(lead.phone)) return refuse('refused', 'CONTACT_SUPPRESSED')
    const property = lead.property_id ? await one(supabase.from('properties').select('*').eq('property_id', String(lead.property_id)).limit(1)) : null
    const prospect = lead.prospect_id ? await one(supabase.from('prospects').select('*').eq('prospect_id', String(lead.prospect_id)).limit(1)) : null
    const thread = lead.thread_id ? await one(supabase.from('inbox_thread_state').select('*').eq('id', String(lead.thread_id)).limit(1)) : null
    const { loadThreadHistory } = await import('@/lib/domain/outreach/agent-message.js')
    const messages = await loadThreadHistory(supabase, lead.phone)
    const pv = agentTextPurposeVerdict({ purpose, inReplyTo, messages, target, policy, now: at })
    if (!pv.ok) return refuse('refused', pv.code, { rule: code(pv.evidence?.rule, 60) })
    if (sc && !answerWaivesScope(sc, { ...answer, purposeVerdict: pv })) return refuse('refused', sc.code)
    const g = await evaluateAgentTextContactGuards({ supabase, lead, target, purpose, prospect, property, now: at, holdChecker, answers: pv.answers, messages })
    // outside the window: refused with the next permitted time (nothing is scheduled; the agent asks again then)
    if (!g.ok) return refuse('refused', g.code, { reason: code(g.evidence?.reason, 60), next_permitted_at: g.evidence?.next_permitted_at || null })
    // 4. the content, judged again on the thread as it is NOW (deterministic; the exact body, never changed)
    const { loadCompanyIdentity } = await import('@/lib/domain/conversation-ai/company-identity.js')
    const companyIdentity = await loadCompanyIdentity({ readSwitch: read })
    let moneyAuthority = null
    if (intent.params?.money_amount != null && clean(intent.params?.send_permit_id)) {
      // the handoff consumed ONE use of this authorization for exactly this amount; it must still be live
      const [a] = await rows(supabase.from('negotiation_send_authorizations').select('send_authorization_id,ceiling,expires_at,valid_from,terms').eq('send_authorization_id', clean(intent.params.send_permit_id)).limit(1)).catch(() => [])
      const [rv] = a ? await rows(supabase.from('negotiation_send_authorization_revocations').select('send_authorization_id').eq('send_authorization_id', clean(intent.params.send_permit_id)).limit(1)).catch(() => [{ revoked: true }]) : []
      // a minted permit's EXACT decision (amount + terms) is re-applied to the text here, on the row as it is now
      const minted = a?.terms && typeof a.terms === 'object' && Number(a.terms.offer_amount) > 0 ? a.terms : null
      if (a && !rv && Date.parse(a.expires_at) > now()) moneyAuthority = { ceiling: Number(a.ceiling), send_permit_id: clean(a.send_authorization_id), ...(minted ? { terms: minted, amount: Number(minted.offer_amount) } : {}) }
    }
    // founder 2026-12-17: the conversation's established seller-facing alias, never the internal agent's name
    const { establishedSellerAlias } = await import('@/lib/domain/action-gateway/actions/agent-text/index.js')
    let alias
    try { alias = await establishedSellerAlias(supabase, lead.phone) } catch { return refuse('held', 'PERSONA_CONTINUITY_UNREADABLE') }
    if (!alias.ok) return refuse('refused', 'PERSONA_CONFLICT', { reasons: alias.reasons.slice(0, 6).map((x) => code(x, 60)) })
    const { validateAgentText } = await import('@/lib/domain/conversation-ai/agent-text-validator.js')
    const v = validateAgentText(sub.body, { purpose, messages, policy, companyIdentity, authorEmployee: null, establishedPersona: alias.persona, moneyAuthority, property,
      firstName: clean(target?.metadata?.candidate_snapshot?.seller_first_name) || clean(prospect?.first_name) || null, now: at })
    if (!v.ok) return refuse('refused', v.code, { reasons: v.reasons.slice(0, 12).map((x) => code(x, 60)), ...(v.non_owner?.non_owner ? { ownership: v.non_owner.ownership } : {}) })
    if (intent.params?.money_amount != null && Number(intent.params.money_amount) !== v.money.amount) return refuse('refused', 'MONEY_NOT_AUTHORIZED', { reason: 'amount_not_the_authorized_one' })
    // 5. the day caps (+ the inbound's ONE reply for an answer): reserved now, completed with the row or released
    // a not_sent draft is never re-submitted as-is (recovery is a FRESH composition after the agent re-read the thread)
    const { sha256Hex: bodyHash } = await import('@/lib/domain/messages/ai-generated-message.js')
    let recoveryOf = false
    if (inReplyTo) {
      const prior = await supersededDraftHashes(supabase, inReplyTo)
      const rv = recoveryTextVerdict({ bodySha256: bodyHash(String(sub.body ?? '')), body: sub.body, priorHashes: prior.hashes, priorBodies: prior.bodies || [], hashesReadable: prior.ok })
      if (!rv.ok) return refuse('refused', rv.code, { rule: 'a draft that was not sent is never re-submitted as-is; compose a fresh reply' })
      recoveryOf = rv.is_recovery
    }
    let cap = await rpc(supabase, 'lc_agent_text_reserve', { p_intent_id: id }).catch(() => null)
    // the inbound's allowance held by an intent whose text DEFINITIVELY never reached a provider is released (never a live / attempted / uncertain one)
    if (!cap?.ok && cap?.code === 'INBOUND_ALREADY_ANSWERED' && inReplyTo) {
      const healed = await healStaleInboundAllowance(supabase, { inboundId: inReplyTo, intentId: id })
      if (healed.healed) { recoveryOf = true; cap = await rpc(supabase, 'lc_agent_text_reserve', { p_intent_id: id }).catch(() => null) }
    }
    if (!cap?.ok) return refuse('refused', code(cap?.code || 'CAP_RESERVATION_UNAVAILABLE', 60), { cap: cap?.cap ?? null }, { release: false })
    // 6. the sender: the thread's established (sticky) number; a first touch gets the market pool's routing
    let sender = clean(thread?.our_number) || null
    if (!sender && purpose === 'first_touch') {
      const { resolveSender } = await import('@/lib/domain/campaigns/enqueue-campaign-target-one.js')
      const s = await resolveSender(supabase, { market: clean(target?.market), recipient: lead.phone }).catch((e) => { if (process.env.T34_DEBUG) console.error('RESOLVE_SENDER', e); return null })
      sender = s?.blocked_by_dispatch ? null : clean(s?.phone_number) || null
    }
    if (!sender || sender === lead.phone) return refuse('held', 'SENDER_UNRESOLVED')
    // 7. ONE immutable ledger record of the agent's exact words (its author, its attribution) — no model ran
    const { buildAgentTextMessage, insertAiGeneratedMessage, lookupAiGeneratedMessageByQueueKey, recordAiGeneratedMessageEvent } = await import('@/lib/domain/messages/ai-generated-message.js')
    const author = clean(sub.attribution.employee)
    const prior = await lookupAiGeneratedMessageByQueueKey(supabase, queueKey)
    let rec = prior.record
    if (!rec) {
      const aiRecord = buildAgentTextMessage({ intentId: id, purpose, body: sub.body, inReplyTo, attribution: sub.attribution, threadKey: lead.phone, propertyId: lead.property_id, contactId: lead.prospect_id,
        recipientPhone: lead.phone, senderPhone: sender, decisionId: `action_gateway:${id}`, jobId: job_id, contextVersion: AGENT_TEXT_VERSION,
        validation: { status: 'validated', validators: [v.version, 'writer-safety', 'agent-text-guards'], reasons: [] }, ledgerSnapshot: { messages: messages.map((m) => m.id) }, policy: aiPolicy,
        approvalState: 'policy_authorized', generatedAt: at,
        authorizationScope: { policy_key: 'ai_agent_text_policy', policy_version: policy.policy_version || null, scope_match: 'agent_text', agent_text_switch: 'ai_agent_text_enabled' },
        auditRefs: { action_intent_id: id, agent_id: intent.agent_id, purpose, in_reply_to_message_id: inReplyTo, text_hash: clean(sub.text_hash), reservations: { lead_slot: cap.lead_slot ?? null, initiated_slot: cap.initiated_slot ?? null, global_slot: cap.global_slot ?? null, day: cap.day },
          ...(v.non_owner ? { ownership_reading: v.non_owner.ownership } : {}), ...(intent.params?.money_amount != null ? { money_amount: Number(intent.params.money_amount), send_permit_id: clean(intent.params.send_permit_id) } : {}) } })
      let ins = await insertAiGeneratedMessage(supabase, aiRecord)
      if (!ins.ok && ins.reason === 'ai_generated_record_exists' && inReplyTo) {
        // a prior record for this inbound whose text never reached a provider is superseded (kept), then ONE retry
        const old = await supabase.from('ai_generated_messages').select('queue_key').eq('inbound_message_id', inReplyTo).eq('record_kind', 'agent_text').neq('queue_key', queueKey).limit(10)
        let freed = !old?.error
        for (const o of (old?.data || [])) {
          const rel = await releaseUnsentAgentText(supabase, { intentId: String(o.queue_key).replace(/^agent_text:/, ''), reason: 'stale_record_unsent' })
          if (!rel.ok && rel.code !== 'NOT_DEFINITIVELY_UNSENT') freed = false
          if (!rel.ok && rel.code === 'NOT_DEFINITIVELY_UNSENT' && rel.delivery_state !== 'queued') freed = false
        }
        if (freed) { recoveryOf = true; ins = await insertAiGeneratedMessage(supabase, aiRecord) }
      }
      if (!ins.ok) {
        const again = await lookupAiGeneratedMessageByQueueKey(supabase, queueKey)
        if (!again.record) return refuse('refused', ins.reason === 'ai_generated_record_exists' ? 'INBOUND_ALREADY_ANSWERED' : 'AI_RECORD_INSERT_FAILED')
        rec = again.record
      } else rec = { ...aiRecord, id: ins.id }
    }
    // 8. ONE ai_generated queue row (the runner sends it; agent rows are never retried after a provider attempt: max_retries 1)
    const insertQueue = agentMessageDeps.insertQueueRow || r3deps.insertQueueRow || (async (payload) => (await import('@/lib/supabase/sms-engine.js')).insertSupabaseSendQueueRow(payload, { supabase }))
    const answered = pv.answers
    const firstName = clean(target?.metadata?.candidate_snapshot?.seller_first_name) || clean(prospect?.first_name) || null
    const payload = {
      queue_key: queueKey, queue_id: queueKey, dedupe_key: queueKey, queue_status: 'queued', scheduled_for: at, scheduled_for_utc: at, scheduled_for_local: at,
      timezone: (g.timing?.zones || []).length === 1 ? g.timing.zones[0] : null, send_priority: recoveryOf ? 3 : 5, retry_count: 0, max_retries: 1, // a recovery never jumps ahead of a fresh reply (RECOVERY_SEND_PRIORITY)
      message_body: rec.message_body, message_text: rec.message_body, seller_first_name: firstName, to_phone_number: lead.phone, from_phone_number: sender, agent_name: alias.persona || null, // the seller-facing alias shown (founder 2026-12-17); the internal author stays in the ai_generated record
      master_owner_id: lead.master_owner_id || null, prospect_id: lead.prospect_id || null, property_id: lead.property_id || null, property_address: clean(target?.property_address) || clean(property?.property_address) || null,
      message_origin: 'ai_generated', template_id: null, selected_template_id: null, template_source: 'ai_generated',
      // an ANSWER is a reply-shaped row bound to its inbound (the runner's in-session rule judges it like any reply); an
      // initiated text is an outreach touch (the recipient window applies)
      message_type: 'agent_text', type: answered ? 'reply' : 'ai_conversation', use_case_template: `agent_text_${purpose}`, character_count: rec.message_body.length, thread_key: lead.phone, source: 'ai_conversation',
      language: v.seller_language === 'es' ? 'Spanish' : 'English', sms_eligible: true, routing_allowed: true,
      metadata: { agent_text_intent_id: id, agent_id: intent.agent_id, source: 'ai_conversation', action_type: 'agent_text', decision_id: `action_gateway:${id}`, message_origin: 'ai_generated',
        ai_message_id: rec.id, ai_message_body_sha256: rec.body_sha256, ai_message_record_version: rec.record_version, ai_scope_category: purpose, send_policy_version: AI_SEND_POLICY_VERSION,
        agent_text: { purpose, use_case: clean(intent.params?.use_case) || null, generated_at: at, version: AGENT_TEXT_VERSION, author_employee: author, in_reply_to_message_id: inReplyTo, inbound_received_at: answered?.at || null },
        ...(answered
          ? { type: 'reply', send_kind: 'agent_text_answer', inbound_message_event_id: clean(answered.id), inbound_received_at: answered.at || null }
          : { is_first_touch: purpose === 'first_touch', type: purpose === 'first_touch' ? 'campaign' : 'followup', send_kind: `agent_text_${purpose}`, ...(target?.id ? { campaign_target_id: target.id } : {}) }),
        ...(recoveryOf ? { delivery_recovery: { is_recovery: true, rule: 'fresh_submission_after_not_sent' } } : {}),
        recipient_zones: g.timing?.zones || [], recipient_jurisdictions: g.zones?.jurisdictions || [],
        // founder 2026-12-23: the 12 h answer window is proven HERE (answers the latest inbound, nothing carrier-reached after it) and required at dispatch
        ...(answered && noOutboundSince(messages, answered) ? { agent_answer_window_12h: true } : {}), no_direct_provider_send: true },
    }
    let res
    try { res = await insertQueue(payload) } catch (e) { res = { ok: false, reason: e?.message || 'insert_threw' } }
    const qid = res?.queue_row_id || res?.item_id || res?.id || null
    if (!res?.ok || !qid) { await recordAiGeneratedMessageEvent(supabase, { aiMessageId: rec.id, eventType: 'held', detail: { reason: 'queue_insert_failed' } }).catch(() => null); return refuse('held', `QUEUE_INSERT_REFUSED:${code(res?.reason, 40)}`) }
    await recordAiGeneratedMessageEvent(supabase, { aiMessageId: rec.id, eventType: 'queued', queueRowId: qid, detail: { queue_key: queueKey } }).catch(() => null)
    await settle('completed')
    await publishAgentTextDelivery(supabase, { intentId: id, state: 'queued', row: { id: qid, thread_key: lead.phone, metadata: { agent_id: intent.agent_id, agent_text: { purpose } } }, reason: 'enqueued' }).catch(() => null)
    await record(id, job_id, 'enqueued', 'AGENT_TEXT_ENQUEUED', { origin: 'agent_composed', purpose, author: code(author, 40) }, qid)
    return { code: 'AGENT_TEXT_ENQUEUED', queue_row_id: qid, origin: 'agent_composed' }
  }

  /** Follow enqueued rows to their dispatch outcome. An ambiguous accept is recorded, escalated, NEVER resent. */
  async function reconcileReceipts({ limit = 50 } = {}) {
    const open = (await rpc(supabase, 'lc_seller_action_open_receipts', { p_limit: limit })) || []
    const out = []
    for (const r of open) {
      if (!r.queue_row_id) continue
      const [q] = await rows(supabase.from('send_queue').select('id,queue_status,provider_message_id,failed_reason,paused_reason,metadata').eq('id', r.queue_row_id).limit(1))
      const st = clean(q?.queue_status).toLowerCase()
      const md = q?.metadata || {}
      const pe = md.provider_error || {}
      const ambiguous = Boolean(md.no_sid_ambiguous_send || md.ambiguous_send || md.delivery_possibility === 'possible' || pe.failure_class === 'provider_ambiguous_accept' || md.failure_bucket === 'provider_no_sid'
        || /ambiguous|no_sid/i.test(`${q?.failed_reason || ''} ${md.failure_class || ''} ${md.provider_outcome_class || ''} ${pe.normalized_reason || ''}`))
      let next = null
      if (!q) next = ['failed', 'QUEUE_ROW_MISSING']
      else if (['sent', 'delivered'].includes(st)) next = ['sent', `QUEUE_${st.toUpperCase()}`]
      else if (ambiguous) next = ['outcome_unknown', 'PROVIDER_ACCEPT_AMBIGUOUS_NOT_RETRIED']
      else if (['failed', 'cancelled', 'canceled', 'expired'].includes(st) || st.startsWith('failed')) next = ['failed', `QUEUE_${code(st, 30).toUpperCase()}`]
      else if (st.startsWith('paused') || st.startsWith('blocked') || st === 'held' || st === 'deferred') next = ['held', `QUEUE_${code(st, 40).toUpperCase()}`]
      if (!next) continue
      await record(r.intent_id, r.job_id, next[0], next[1], { queue_status: code(st, 40) }, r.queue_row_id)
      // delivery taxonomy: a terminal row with no provider evidence is NOT SENT / cancelled and releases its allowance (verified fresh by the writer);
      // an ambiguous accept is `uncertain` (never released, never retried); a provider-evidenced outcome is published as it is
      if (next[0] === 'failed' || next[0] === 'sent' || next[0] === 'outcome_unknown') {
        // outcome_unknown: settled by the uncertain sweep below (SID lookup / no-SID TextGrid list), never retried here
        if (next[0] === 'outcome_unknown') { /* see sweepUncertainAgentTextRows */ }
        else if (next[0] === 'sent') await publishAgentTextDelivery(supabase, { intentId: r.intent_id, state: st === 'delivered' ? 'delivered' : 'provider_accepted', row: q, reason: next[1], providerAttempted: true }).catch(() => null)
        else if (q && ['failed', 'cancelled', 'canceled', 'expired'].includes(st)) {
          const rel = await releaseUnsentAgentText(supabase, { intentId: r.intent_id, reason: `queue_${code(st, 30)}`, row: q })
          if (!rel.ok && rel.code === 'NOT_DEFINITIVELY_UNSENT') await publishAgentTextDelivery(supabase, { intentId: r.intent_id, state: rel.delivery_state, row: q, reason: rel.reason, providerAttempted: rel.provider_attempted }).catch(() => null)
        }
      }
      out.push({ intent_id: r.intent_id, state: next[0], code: next[1] })
    }
    // uncertain agent texts (attempt evidence, no definitive outcome): SID rows by status lookup, no-SID rows by the TextGrid message list; only a proven no-send releases
    const uncertain = await sweepUncertainAgentTextRows(supabase, { lookup: textgridLookup, list: textgridList }).catch(() => ({ skipped: 'sweep_threw' }))
    // an answer's reservation left `completed` by a row cancelled after its receipt stopped being followed (no provider
    // attempt): released through the writer so the agent may answer again (ops report REPLY-ROUTING-1223 L3)
    const stranded = await releaseStrandedAgentTextAllowances(supabase, { now: now() }).catch(() => ({ skipped: 'stranded_threw' }))
    return { scanned: open.length, recorded: out, uncertain, stranded }
  }

  /** THE handler body of action_gateway.execute: dispatch by the handed-off intent's action. */
  async function execute(job, ctx = {}) {
    if (job?.input?.sweep === 'receipts') return reconcileReceipts({})
    const id = clean(job?.input?.action_intent_id)
    if (!UUID_RE.test(id)) return { code: 'ACTION_INPUT_INVALID' }
    const l = await rpc(supabase, 'lc_seller_action_load', { p_intent_id: id })
    const fn = { sellerReply, offerSend, recordCounter, leadState, agentMessage, agentText }[ACTION_EXECUTORS[l?.intent?.action]]
    if (!fn) return { code: 'ACTION_NOT_EXECUTED_HERE' }
    return fn(job, ctx)
  }

  return Object.freeze({ execute, sellerReply, offerSend, recordCounter, leadState, agentMessage, agentText, reconcileReceipts, version: ACTION_EXECUTION_VERSION })
}

/** The runtime handler of the ONE executor kind (the tick route registers it). */
export function buildActionGatewayHandlers({ execution }) {
  return {
    [ACTION_GATEWAY_EXECUTE_KIND]: Object.freeze({ kind: ACTION_GATEWAY_EXECUTE_KIND, async run(ctx) {
      await ctx.step?.('execute', { progress: { step: 'execute', steps_done: 0, steps_total: 1, pct: 0 } })
      return { result: await execution.execute(ctx.job, ctx) }
    } }),
  }
}

/** Born OFF: {} unless LC_ACTION_GATEWAY_EXECUTION=1 and the runtime gate. */
export function actionGatewayExecutionHandlers(env = process.env) {
  if (clean(env?.LC_ACTION_GATEWAY_EXECUTION) !== '1' || !runtimeGate(env)?.enabled) return {}
  let execution = null
  const lazy = async () => execution || (execution = createGatewayExecution({ supabase: (await import('@/lib/supabase/default-client.js')).getDefaultSupabaseClient(), env }))
  return {
    [ACTION_GATEWAY_EXECUTE_KIND]: Object.freeze({ kind: ACTION_GATEWAY_EXECUTE_KIND, async run(ctx) { const e = await lazy(); return { result: await e.execute(ctx.job, ctx) } } }),
  }
}

/**
 * THE PRODUCTION RECEIPT SWEEP (link #32): a runtime-tick maintenance task that follows every enqueued agent row to its
 * dispatch outcome (sent / failed / held; an ambiguous provider accept ⇒ outcome_unknown + a critical operator item,
 * NEVER a resend) and so writes the agents' delivery_changed events. Born OFF with the executor: [] unless
 * LC_ACTION_GATEWAY_EXECUTION=1 (and the runtime gate). Throttled per process; idempotent (the receipt writer refuses a
 * replayed transition). The carrier's delivered / undelivered verdict arrives through the delivery webhook
 * (supabase/sms-engine.js#syncDeliveryEvent → lead-events.js#recordAgentDeliveryVerdict).
 */
export const RECEIPT_SWEEP_INTERVAL_MS = 30_000
const SWEEP_LAST = Symbol.for('lc.action_gateway.receipt_sweep.last_at')
export function actionGatewayRuntimeMaintenance(env = process.env, { execution = null, intervalMs = RECEIPT_SWEEP_INTERVAL_MS } = {}) {
  if (clean(env?.LC_ACTION_GATEWAY_EXECUTION) !== '1' || (!execution && !runtimeGate(env)?.enabled)) return []
  let lazy = execution
  return [Object.freeze({
    name: 'action_gateway_receipt_sweep',
    async run({ now = new Date().toISOString() } = {}) {
      const t = Date.parse(now) || Date.now()
      const last = Number(globalThis[SWEEP_LAST] || 0)
      if (intervalMs > 0 && last && t - last < intervalMs) return { skipped: 'throttled' }
      globalThis[SWEEP_LAST] = t
      lazy ||= createGatewayExecution({ supabase: (await import('@/lib/supabase/default-client.js')).getDefaultSupabaseClient(), env })
      const r = await lazy.reconcileReceipts({})
      return { scanned: r.scanned || 0, recorded: (r.recorded || []).length }
    },
  })]
}
/** test seam: forget the per-process throttle */
export function __resetReceiptSweepThrottleForTests() { delete globalThis[SWEEP_LAST] }
