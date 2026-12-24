// Seller replies silently lost after the agent answered (ops report REPLY-ROUTING-1223, L1 / L2 / L3):
//   L1  an agent answer LeadCommand itself parked for the recipient's quiet hours (resume drain, outside_local_window) was
//       cancelled agent_text_expired the moment it came due: the 2 h freshness was measured from when it was WRITTEN. It is
//       now measured as time spent DUE and not sent (the time LeadCommand parked it is not age); a row that was due and
//       not sent for 2 h (refusal backoffs, a stop, an outage) still expires.
//   L2  the send scope (ai_conversation_send_policy.scope, copied by a 1-minute cron from lead_assignments) refused the
//       first answer on a lead the agent had just taken (LEAD_NOT_IN_AI_SEND_SCOPE): the requesting agent's LIVE hold
//       (action_gateway.lead_owner) now counts as inside the scope. An unset scope, another agent's hold, and every
//       other gate are unchanged.
//   L3  an answer cancelled before any provider attempt kept its inbound_reply reservation `completed`, so the agent's
//       next answer was refused INBOUND_ALREADY_ANSWERED: the runner releases it on its own cancel, and the receipt sweep
//       releases any stranded one (only through lc_agent_text_release_unsent: provider evidence never releases).
import '../helpers/critical-test-environment.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { evaluateAgentTextRowGate, agentTextDueAgeMs, AGENT_TEXT_MAX_AGE_MS } from '../../src/lib/domain/queue/agent-text-row-gate.js'
import { MAX_WINDOW_PARK_MS, maxWindowParkMinutes, planResumeDrain, RESUME_DEFAULTS } from '../../src/lib/domain/queue/resume-drain-policy.js'
import { applyResumeDrain, carriedWindowParks } from '../../src/lib/domain/queue/apply-resume-drain.js'
import { buildAgentTextMessage, sha256Hex } from '../../src/lib/domain/messages/ai-generated-message.js'
import { agentTextScopeVerdict, agentTextPurposeVerdict, answerWaivesScope, AGENT_TEXT_ANSWER_PURPOSES, DEFAULT_AGENT_TEXT_POLICY, cronManagedAgentTextScope, scopeHeldByRequester, AGENT_TEXT_SCOPE_SYNC_JOB } from '../../src/lib/domain/outreach/agent-text.js'
import { AGENT_MESSAGE_FAMILY_LOGIC } from '../../src/lib/domain/action-gateway/actions/agent-message/index.js'
import { QUEUE_AGENT_TEXT_LOGIC } from '../../src/lib/domain/action-gateway/actions/agent-text/index.js'
import { AI_SEND_POLICY_KEY } from '../../src/lib/domain/conversation-ai/send-policy.js'
import { createGatewayExecution } from '../../src/lib/ai/action-gateway-execution.js'
import { releaseStrandedAgentTextAllowances, releaseCancelledAgentTextRow, inboundAnsweredElsewhere } from '../../src/lib/domain/outreach/agent-text-delivery.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const read = (rel) => fs.readFileSync(path.resolve(HERE, rel), 'utf8')
const H = 3600e3
const M = 60e3
const iso = (ms) => new Date(ms).toISOString()
const PHONE = '+16125550100' // a Chicago-zone number (no real seller)

// ─── L1 ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
const BODY = 'Gracias. ¿Cuánto tiempo lleva siendo dueño de la casa?'
function agentRow({ written, drain = null, extra = {} }) {
  const gen = iso(written)
  const row = { id: 'q1', queue_key: 'agent_text:i-1', thread_key: PHONE, created_at: iso(written + 6000), message_body: BODY, to_phone_number: PHONE, message_origin: 'ai_generated', source: 'ai_conversation', type: 'reply',
    scheduled_for: drain ? drain.scheduled_for_utc : gen, scheduled_for_utc: drain ? drain.scheduled_for_utc : gen,
    metadata: { agent_text_intent_id: 'i-1', agent_id: 'agt_sloane', recipient_zones: ['America/Chicago'], ai_message_id: 'rec-1', ai_message_body_sha256: sha256Hex(BODY), message_origin: 'ai_generated', source: 'ai_conversation',
      agent_text: { purpose: 'reply', generated_at: gen, in_reply_to_message_id: 'in-1', inbound_received_at: iso(written - 50 * M) },
      ...(drain ? { resume_drain: drain } : {}), ...extra } }
  const rec = { id: 'rec-1', ...buildAgentTextMessage({ intentId: 'i-1', purpose: 'reply', body: BODY, inReplyTo: 'in-1', attribution: { employee: 'sloane', route: 'agntei.acq' }, threadKey: PHONE, recipientPhone: PHONE, senderPhone: '+14045550199', decisionId: 'action_gateway:i-1', contextVersion: 'agent-text.v1', validation: { status: 'validated' }, ledgerSnapshot: {}, policy: {}, generatedAt: gen }) }
  return { row, rec }
}
const gate = ({ row, rec }, now) => evaluateAgentTextRowGate(row, { now: iso(now), readActivation: async () => ({ available: true }), loadRecord: async () => ({ record: rec }), readHolder: async () => ({ agent_id: 'agt_sloane' }),
  loadInbounds: async () => ({ rows: [{ id: 'in-1' }] }), loadOutbounds: async () => ({ rows: [] }), automationHoldChecker: async () => ({ held: false }) })
const windowDrain = (at, due, prev) => ({ at: iso(at), kind: 'reply', action: 'replan', reason: 'outside_local_window', version: 'resume_drain.v1.2026-10-08', reevaluate: false, scheduled_for_utc: iso(due), previous_scheduled_for_utc: iso(prev) })

// the Memphis Spanish answer of 2026-12-23: written 02:48:16Z (20:48 Chicago), refused-backoff until 03:03:49, parked by the
// resume drain at 03:04:29 for the recipient window (14:42Z = 08:42 Chicago), cancelled agent_text_expired at 14:44:09
const WRITTEN = Date.parse('2026-12-23T02:48:16.454Z')
const DRAIN_AT = Date.parse('2026-12-23T03:04:29.201Z')
const DUE = Date.parse('2026-12-23T14:42:00.000Z')

test('L1: an answer LeadCommand parked for the recipient window is NOT expired when it comes due (incident 2026-12-23 14:44Z)', async () => {
  const r = agentRow({ written: WRITTEN, drain: windowDrain(DRAIN_AT, DUE, Date.parse('2026-12-23T03:03:49.190Z')) })
  const out = await gate(r, Date.parse('2026-12-23T14:44:09.432Z'))
  assert.notEqual(out.reason, 'agent_text_expired')
  assert.deepEqual([out.action, out.reason], ['proceed', 'agent_text_gate_open'])
  // its age is the time it was due and not sent: 16 min before it was parked + 2 min since it came due
  assert.equal(Math.round(agentTextDueAgeMs(r.row, Date.parse('2026-12-23T14:44:09.432Z')) / M), 18)
})

test('L1: the 2 h freshness still holds for a row that was DUE and not sent', async () => {
  // parked, came due at 14:42, still not sent 2 h later (a stop, an outage, repeated refusals) -> expired
  const parked = agentRow({ written: WRITTEN, drain: windowDrain(DRAIN_AT, DUE, DRAIN_AT) })
  assert.deepEqual([(await gate(parked, DUE + 2 * H + M)).action, (await gate(parked, DUE + 2 * H + M)).reason], ['cancel', 'agent_text_expired'])
  // due time before parking counts: 1 h 50 min due before it was parked + 15 min after it came due = 2 h 05 min -> expired
  const late = agentRow({ written: WRITTEN, drain: windowDrain(WRITTEN + 110 * M, DUE, WRITTEN + 100 * M) })
  assert.equal((await gate(late, DUE + 15 * M)).reason, 'agent_text_expired')
  assert.notEqual((await gate(late, DUE + 5 * M)).reason, 'agent_text_expired')
  // never parked: unchanged, measured from when it was written (the 12-17 / 12-19 / 12-23 17:00 refusal-backoff chains)
  const plain = agentRow({ written: Date.parse('2026-12-23T17:00:15.884Z'), extra: { dispatch_refusal_count: 7, dispatch_refusal_first_at: '2026-12-23T17:00:46.057Z' } })
  plain.row.scheduled_for = plain.row.scheduled_for_utc = '2026-12-23T19:05:38.305Z' // backoff moved it: NOT a window deferral
  assert.equal((await gate(plain, Date.parse('2026-12-23T19:06:12.839Z'))).reason, 'agent_text_expired')
  assert.notEqual((await gate(plain, Date.parse('2026-12-23T18:30:00.000Z'))).reason, 'agent_text_expired')
})

test('L1: only a recipient-window deferral parks a row; a stale-reply re-evaluation or an incoherent drain record never extends it', async () => {
  const now = DUE + 5 * M
  const stale = agentRow({ written: WRITTEN, drain: { ...windowDrain(DRAIN_AT, DUE, DRAIN_AT), action: 'reevaluate', reason: 'stale_reply', reevaluate: true } })
  assert.equal((await gate(stale, now)).reason, 'agent_text_expired')
  const before = agentRow({ written: WRITTEN, drain: windowDrain(WRITTEN - H, DUE, WRITTEN - H) }) // "parked" before it was written
  assert.equal((await gate(before, now)).reason, 'agent_text_expired')
  const backwards = agentRow({ written: WRITTEN, drain: windowDrain(DRAIN_AT, DRAIN_AT - M, DRAIN_AT) }) // due before parked
  assert.equal((await gate(backwards, now)).reason, 'agent_text_expired')
  const junk = agentRow({ written: WRITTEN, drain: { ...windowDrain(DRAIN_AT, DUE, DRAIN_AT), scheduled_for_utc: 'not a time' } })
  assert.equal((await gate(junk, now)).reason, 'agent_text_expired')
  assert.equal(AGENT_TEXT_MAX_AGE_MS, 2 * H)
})

test('L1: every later gate still runs on a parked row that came due (new inbound, another outbound, holder, window)', async () => {
  const r = agentRow({ written: WRITTEN, drain: windowDrain(DRAIN_AT, DUE, DRAIN_AT) })
  const now = iso(DUE + 2 * M)
  const base = { now, readActivation: async () => ({ available: true }), loadRecord: async () => ({ record: r.rec }), readHolder: async () => ({ agent_id: 'agt_sloane' }), loadInbounds: async () => ({ rows: [{ id: 'in-1' }] }), loadOutbounds: async () => ({ rows: [] }), automationHoldChecker: async () => ({ held: false }) }
  assert.equal((await evaluateAgentTextRowGate(r.row, { ...base, loadInbounds: async () => ({ rows: [{ id: 'in-1' }, { id: 'in-2' }] }) })).reason, 'agent_text_stale_new_inbound')
  assert.equal((await evaluateAgentTextRowGate(r.row, { ...base, loadOutbounds: async () => ({ rows: [{ id: 'o-9' }] }) })).reason, 'agent_text_stale_new_outbound')
  assert.equal((await evaluateAgentTextRowGate(r.row, { ...base, readHolder: async () => ({ agent_id: 'agt_other' }) })).reason, 'agent_text_author_no_longer_holds_lead')
  assert.equal((await evaluateAgentTextRowGate(r.row, { ...base, readActivation: async () => ({ available: false, code: 'EMERGENCY_STOP_ACTIVE' }) })).action, 'cancel')
  // came due but the drain's time turned out to be outside the window anyway (03:00 Chicago): cancelled with the next time
  const night = agentRow({ written: WRITTEN, drain: windowDrain(DRAIN_AT, Date.parse('2026-12-23T09:00:00.000Z'), DRAIN_AT) })
  const o = await gate(night, Date.parse('2026-12-23T09:01:00.000Z'))
  assert.deepEqual([o.action, o.reason], ['cancel', 'agent_text_outside_recipient_window_at_send'])
})

test('L1 review 5cb8bffe: the credited park is bounded — a record parked for 30 days (or longer than the drain can park) still expires', async () => {
  // the bound is derived from the drain's window constants: closed hours + one scan step + full jitter + a DST night + rounding
  assert.equal(maxWindowParkMinutes(), (24 - (RESUME_DEFAULTS.WINDOW_END_H - RESUME_DEFAULTS.WINDOW_START_H)) * 60 + 15 + RESUME_DEFAULTS.JITTER_MIN + 60 + 1)
  assert.equal(MAX_WINDOW_PARK_MS, 826 * M)
  const D30 = DRAIN_AT + 30 * 24 * H
  const far = agentRow({ written: WRITTEN, drain: windowDrain(DRAIN_AT, D30, DRAIN_AT) })
  assert.equal((await gate(far, D30 + M)).reason, 'agent_text_expired')
  assert.equal((await gate(far, DRAIN_AT + 3 * H)).reason, 'agent_text_expired', 'and long before its claimed due time')
  // just past the bound: ignored; just inside: credited
  const over = agentRow({ written: WRITTEN, drain: windowDrain(DRAIN_AT, DRAIN_AT + MAX_WINDOW_PARK_MS + M, DRAIN_AT) })
  assert.equal((await gate(over, DRAIN_AT + MAX_WINDOW_PARK_MS + 2 * M)).reason, 'agent_text_expired')
  const edge = agentRow({ written: WRITTEN, drain: windowDrain(DRAIN_AT, DRAIN_AT + MAX_WINDOW_PARK_MS, DRAIN_AT) })
  assert.equal(Math.round(agentTextDueAgeMs(edge.row, DRAIN_AT + MAX_WINDOW_PARK_MS + 2 * M) / M), 16 + 2)
  // every real park the drain produces (any recipient zone, any hour it is closed, any jitter) is inside the bound
  for (const tz of ['America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'America/Anchorage', 'Pacific/Honolulu']) {
    for (let h = 0; h < 24; h += 1) {
      const now = Date.parse('2026-11-01T00:00:00.000Z') + h * H // a DST-end night included
      const rows = Array.from({ length: 12 }, (_, k) => ({ id: `r-${tz}-${h}-${k}`, thread_key: `t${k}`, type: 'followup', timezone: tz, scheduled_for_utc: new Date(now - 7 * H).toISOString() }))
      for (const d of planResumeDrain(rows, { now })) if (d.action === 'replan') assert.ok(Date.parse(d.scheduled_for_utc) - now <= MAX_WINDOW_PARK_MS, `${tz} ${h}: ${d.scheduled_for_utc}`)
    }
  }
})

test('L1 review 5cb8bffe: the due time is never later than the row\'s own scheduled_for_utc', async () => {
  const r = agentRow({ written: WRITTEN, drain: windowDrain(DRAIN_AT, DUE, DRAIN_AT) })
  r.row.scheduled_for_utc = r.row.scheduled_for = iso(DUE - 3 * H) // the row itself became due 3 h earlier than the drain record says
  assert.equal(Math.round(agentTextDueAgeMs(r.row, DUE) / M), 16 + 180)
  assert.equal((await gate(r, DUE)).reason, 'agent_text_expired')
})

test('L1 review 5cb8bffe: a second park keeps the first park\'s credit (prior_parks), each within the bound, never double-counted', async () => {
  // parked once (16 min after writing, to 14:42), due and claimed late (10 min), parked again for the next window
  const DUE1 = DUE
  const AT2 = DUE1 + 10 * M
  const DUE2 = AT2 + 11 * H
  const twice = agentRow({ written: WRITTEN, drain: { ...windowDrain(AT2, DUE2, DUE1), prior_parks: [{ action: 'replan', reason: 'outside_local_window', at: iso(DRAIN_AT), scheduled_for_utc: iso(DUE1) }] } })
  assert.equal(Math.round(agentTextDueAgeMs(twice.row, DUE2 + 2 * M) / M), 16 + 10 + 2)
  assert.equal((await gate(twice, DUE2 + 2 * M)).action, 'proceed')
  // without the carried park the first night would count as age
  const lost = agentRow({ written: WRITTEN, drain: windowDrain(AT2, DUE2, DUE1) })
  assert.equal((await gate(lost, DUE2 + 2 * M)).reason, 'agent_text_expired')
  // a carried park larger than the bound, or overlapping the current one, is not credited
  const bogus = agentRow({ written: WRITTEN, drain: { ...windowDrain(AT2, DUE2, DUE1), prior_parks: [{ action: 'replan', reason: 'outside_local_window', at: iso(DRAIN_AT), scheduled_for_utc: iso(DRAIN_AT + 30 * 24 * H) }] } })
  assert.equal((await gate(bogus, DUE2 + 2 * M)).reason, 'agent_text_expired')
  const overlap = agentRow({ written: WRITTEN, drain: { ...windowDrain(AT2, DUE2, DUE1), prior_parks: [{ action: 'replan', reason: 'outside_local_window', at: iso(DRAIN_AT), scheduled_for_utc: iso(AT2 + H) }] } })
  assert.equal((await gate(overlap, DUE2 + 2 * M)).reason, 'agent_text_expired')
})

/** a fake for applyResumeDrain: select ... in/lt/order/limit, guarded update recording */
function drainFake(rows) {
  const updates = []
  const q = (patch = null) => {
    const self = { select: () => self, in: () => self, lt: () => self, order: () => self, limit: () => self, eq: (c, v) => { self.id = v; return self },
      update: (p) => q(p),
      then: (res, rej) => Promise.resolve(patch ? (updates.push({ id: self.id, patch }), { error: null }) : { data: rows, error: null }).then(res, rej) }
    return self
  }
  return { client: { from: () => q() }, updates }
}

test('L1 review 5cb8bffe: the drain carries an earlier window park forward when it parks a row again, and a stale-reply re-evaluation rewrites nothing', async () => {
  const first = windowDrain(DRAIN_AT, DUE, DRAIN_AT)
  assert.deepEqual(carriedWindowParks({ ...first, prior_parks: [{ action: 'replan', reason: 'stale_followup', at: 'x', scheduled_for_utc: 'y' }] }),
    [{ action: 'replan', reason: 'outside_local_window', at: first.at, scheduled_for_utc: first.scheduled_for_utc }])
  assert.deepEqual(carriedWindowParks({ action: 'reevaluate', reason: 'stale_reply' }), [])
  // a parked answer due at 20:55 Chicago, overdue 10 min at 21:05 (outside the window): parked again, the first park kept
  const due1 = Date.parse('2026-12-24T02:55:00.000Z')
  const now = due1 + 10 * M
  const row = { id: 'q1', thread_key: PHONE, type: 'reply', message_type: 'agent_text', timezone: 'America/Chicago', scheduled_for_utc: iso(due1), created_at: iso(due1 - 12 * H),
    metadata: { agent_text_intent_id: 'i-1', resume_drain: windowDrain(due1 - 11 * H, due1, due1 - 11 * H) } }
  const f = drainFake([row])
  const res = await applyResumeDrain({ supabase: f.client, now: iso(now), getSystemValue: async () => null })
  assert.equal(res.ok, true)
  assert.equal(f.updates.length, 1)
  const rd = f.updates[0].patch.metadata.resume_drain
  assert.deepEqual([rd.action, rd.reason], ['replan', 'outside_local_window'])
  assert.deepEqual(rd.prior_parks, [{ action: 'replan', reason: 'outside_local_window', at: iso(due1 - 11 * H), scheduled_for_utc: iso(due1) }])
  // overdue 20 min inside the window: reevaluate (stale reply) — the row and its park record are left untouched
  const noon = Date.parse('2026-12-23T18:00:00.000Z')
  const g = drainFake([{ ...row, scheduled_for_utc: iso(noon - 20 * M) }])
  const r2 = await applyResumeDrain({ supabase: g.client, now: iso(noon), getSystemValue: async () => null })
  assert.equal(r2.counts.reevaluate, 1)
  assert.equal(g.updates.length, 0)
})

// ─── L2 ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
const SCOPE = { scope: { thread_keys: ['+13125550111'], market_ids: ['Atlanta, GA'], campaign_ids: [] } }
/** the stored value as the cron writes it (text), with or without its marker */
const stored = (scope, { marker = true, syncedAt = DUE - 30e3 } = {}) => JSON.stringify({ enabled: false, scope, ...(marker ? { managed_by: AGENT_TEXT_SCOPE_SYNC_JOB, synced_at: iso(syncedAt) } : {}), note: 'dynamic: leads held by agntei agents' })

test('L2 review 5cb8bffe: the cron-managed marker — job name AND a fresh stamp; anything else is a hand-set scope', () => {
  assert.equal(cronManagedAgentTextScope(stored(SCOPE.scope), DUE), true)
  assert.equal(cronManagedAgentTextScope(JSON.parse(stored(SCOPE.scope)), DUE), true)
  assert.equal(cronManagedAgentTextScope(stored(SCOPE.scope, { marker: false }), DUE), false, 'a canary scope written by hand')
  assert.equal(cronManagedAgentTextScope(stored(SCOPE.scope, { syncedAt: DUE - 6 * M }), DUE), false, 'the cron stopped: its stamp aged out')
  assert.equal(cronManagedAgentTextScope(stored(SCOPE.scope, { syncedAt: DUE + 10 * M }), DUE), false, 'a stamp from the future')
  assert.equal(cronManagedAgentTextScope(JSON.stringify({ scope: SCOPE.scope, managed_by: 'someone_else', synced_at: iso(DUE) }), DUE), false)
  assert.equal(cronManagedAgentTextScope('not json', DUE), false)
  assert.equal(cronManagedAgentTextScope(null, DUE), false)
  assert.equal(scopeHeldByRequester(stored(SCOPE.scope), true, DUE), true)
  assert.equal(scopeHeldByRequester(stored(SCOPE.scope), false, DUE), false)
  assert.equal(scopeHeldByRequester(stored(SCOPE.scope, { marker: false }), true, DUE), false)
})

test('L2 pure: the requesting agent\'s LIVE hold is inside a configured scope; nothing else widens', () => {
  assert.equal(agentTextScopeVerdict(SCOPE, { thread_key: PHONE, market: 'Memphis, TN', heldByRequester: true }), null)
  assert.equal(agentTextScopeVerdict(SCOPE, { thread_key: PHONE, market: 'Memphis, TN' }).code, 'LEAD_NOT_IN_AI_SEND_SCOPE')
  assert.equal(agentTextScopeVerdict(SCOPE, { thread_key: PHONE, market: 'Memphis, TN', heldByRequester: false }).code, 'LEAD_NOT_IN_AI_SEND_SCOPE')
  // only the literal true counts (a truthy string / object is not a hold)
  assert.equal(agentTextScopeVerdict(SCOPE, { thread_key: PHONE, heldByRequester: 'yes' }).code, 'LEAD_NOT_IN_AI_SEND_SCOPE')
  // an unset scope stays "nothing is in scope" even for a held lead (the program-level switch is unchanged)
  assert.equal(agentTextScopeVerdict({ scope: { thread_keys: [], market_ids: [], campaign_ids: [] } }, { thread_key: PHONE, heldByRequester: true }).code, 'AGENT_TEXT_SCOPE_NOT_SET')
  assert.equal(agentTextScopeVerdict(null, { thread_key: PHONE, heldByRequester: true }).code, 'AGENT_TEXT_SCOPE_NOT_SET')
  // the old paths still pass
  assert.equal(agentTextScopeVerdict(SCOPE, { thread_key: '+13125550111' }), null)
  assert.equal(agentTextScopeVerdict(SCOPE, { thread_key: PHONE, market: 'Atlanta, GA' }), null)
})

function gatewayCtx({ owner, scope = SCOPE.scope, marker = true, purpose = 'reply', inReplyTo = 'in-1' }) {
  const st = { available: true, policy: {}, lead: { phone: PHONE, thread_id: null, property_id: null, master_owner_id: null, campaign_id: null }, target: { market: 'Memphis, TN' }, owner_agent_id: owner, usage: {} }
  const reads = { client: { rpc: async (fn) => (fn === 'action_gateway_agent_text_state' ? { data: st, error: null } : { data: null, error: null }) }, switches: async () => ({ [AI_SEND_POLICY_KEY]: stored(scope, { marker }) }) }
  // the hold registry answers "held" so the policy stops at the NEXT gate after scope + owner (deterministic)
  const services = { holdCheck: async () => ({ held: true, hold_type: 'manual' }) }
  return { input: { purpose, ...(inReplyTo ? { in_reply_to_message_id: inReplyTo } : {}), body: BODY }, principal: { agent_id: 'agt_sloane' }, grant: null, reads, services, store: {}, now: () => DUE }
}

test('L2 gateway policy: the holder\'s first answer is not refused for the scope cron\'s lag; another agent / an unheld lead still is', async () => {
  const mine = await QUEUE_AGENT_TEXT_LOGIC.policy(gatewayCtx({ owner: 'agt_sloane' }))
  assert.notEqual(mine.code, 'LEAD_NOT_IN_AI_SEND_SCOPE')
  assert.equal(mine.code, 'AUTOMATION_HOLD', 'the next gate (holds) still runs and still refuses')
  assert.equal((await QUEUE_AGENT_TEXT_LOGIC.policy(gatewayCtx({ owner: 'agt_other' }))).code, 'LEAD_NOT_IN_AI_SEND_SCOPE')
  assert.equal((await QUEUE_AGENT_TEXT_LOGIC.policy(gatewayCtx({ owner: null }))).code, 'LEAD_NOT_IN_AI_SEND_SCOPE')
  assert.equal((await QUEUE_AGENT_TEXT_LOGIC.policy(gatewayCtx({ owner: 'agt_sloane', scope: { thread_keys: [], market_ids: [], campaign_ids: [] } }))).code, 'AGENT_TEXT_SCOPE_NOT_SET')
})

test('a NARROWED scope (one canary market / a thread list, no cron marker) keeps the strict check for texts WE start, never for an answer by the holder (founder 2026-12-24)', async () => {
  const narrowed = [{ thread_keys: [], market_ids: ['Atlanta, GA'], campaign_ids: [] }, { thread_keys: ['+13125550111'], market_ids: [], campaign_ids: [] }]
  for (const scope of narrowed) {
    const run = async (o) => (await QUEUE_AGENT_TEXT_LOGIC.policy(gatewayCtx({ owner: 'agt_sloane', scope, marker: false, ...o }))).code
    for (const purpose of ['first_touch', 'followup', 'reengage', 'nurture']) assert.equal(await run({ purpose, inReplyTo: null }), 'LEAD_NOT_IN_AI_SEND_SCOPE', `${purpose} ${JSON.stringify(scope)}`)
    assert.equal(await run({}), 'AUTOMATION_HOLD', 'the answer goes on to the next gate, which still refuses')
    assert.equal(await run({ owner: 'agt_other' }), 'LEAD_NOT_IN_AI_SEND_SCOPE', 'another agent\'s lead')
    assert.equal(await run({ owner: null }), 'LEAD_NOT_IN_AI_SEND_SCOPE', 'nobody\'s lead')
    assert.equal(await run({ inReplyTo: null }), 'LEAD_NOT_IN_AI_SEND_SCOPE', 'an answer that names no message')
  }
  assert.equal((await QUEUE_AGENT_TEXT_LOGIC.policy(gatewayCtx({ owner: 'agt_sloane', scope: { thread_keys: [PHONE], market_ids: [], campaign_ids: [] }, marker: false, purpose: 'followup', inReplyTo: null }))).code, 'AUTOMATION_HOLD', 'a started text inside the narrowed scope passes it as before')
})

test('answerWaivesScope: only LEAD_NOT_IN_AI_SEND_SCOPE, only the holder, only the latest unanswered seller message (table)', () => {
  const scopeDeny = { ok: false, code: 'LEAD_NOT_IN_AI_SEND_SCOPE' }
  const inbound = { id: 'in-2', direction: 'inbound', body: 'Yes', at: iso(DUE) }
  const outbound = { id: 'out-1', direction: 'outbound', body: 'Do you own it?', at: iso(DUE - H) }
  const open = [{ ...inbound, id: 'in-1', at: iso(DUE - 2 * H) }, outbound, inbound]
  const answered = [...open, { id: 'out-2', direction: 'outbound', body: 'Thanks', at: iso(DUE + M) }]
  const run = ({ deny = scopeDeny, purpose = 'reply', inReplyTo = 'in-2', holdsLead = true, messages = open }) =>
    answerWaivesScope(deny, { purpose, inReplyTo, holdsLead, purposeVerdict: agentTextPurposeVerdict({ purpose, inReplyTo, messages, now: iso(DUE + H) }) })
  const table = [
    ['the holder answers the latest seller message', {}, true],
    ['negotiation is an answer too', { purpose: 'negotiation' }, AGENT_TEXT_ANSWER_PURPOSES.includes('negotiation')],
    ['not the holder', { holdsLead: false }, false],
    ['a truthy value is not a proven hold', { holdsLead: 'yes' }, false],
    ['an older seller message', { inReplyTo: 'in-1' }, false],
    ['already answered', { messages: answered }, false],
    ['no message named', { inReplyTo: null }, false],
    ['a follow-up', { purpose: 'followup', inReplyTo: null }, false],
    ['a follow-up naming a message', { purpose: 'followup' }, false],
    ['an unset scope', { deny: { ok: false, code: 'AGENT_TEXT_SCOPE_NOT_SET' } }, false],
    ['no scope refusal: nothing to waive', { deny: null }, false],
  ]
  for (const [name, o, want] of table) assert.equal(run(o), want, name)
})

test('agent text languages: English and Spanish by default; a policy row that lists languages wins over the default', () => {
  assert.deepEqual(DEFAULT_AGENT_TEXT_POLICY.languages, ['en', 'es'])
  assert.deepEqual({ ...DEFAULT_AGENT_TEXT_POLICY, languages: ['en'] }.languages, ['en'])
})

/** a tiny table-backed fake of the supabase client (select/eq/neq/in/gte/limit/order, rpc recording; eq reads `col->>key`) */
const at = (r, c) => (String(c).includes('->>') ? (r[String(c).split('->>')[0]] || {})[String(c).split('->>')[1]] : r[c])
function fake({ tables = {}, rpcs = {} } = {}) {
  const calls = []
  const from = (t) => {
    const f = []
    const q = {
      select() { return q }, eq(c, v) { f.push((r) => String(at(r, c)) === String(v)); return q }, neq(c, v) { f.push((r) => String(r[c]) !== String(v)); return q },
      in(c, vs) { f.push((r) => vs.map(String).includes(String(r[c]))); return q }, gte(c, v) { f.push((r) => String(r[c] ?? '') >= String(v)); return q }, gt(c, v) { f.push((r) => String(r[c] ?? '') > String(v)); return q },
      limit() { return q }, order() { return q }, update() { calls.push({ fn: `update:${t}` }); return q }, insert() { calls.push({ fn: `insert:${t}` }); return q },
      then(res, rej) { return Promise.resolve({ data: (tables[t] || []).filter((r) => f.every((g) => g(r))), error: null }).then(res, rej) },
    }
    return q
  }
  const rpc = async (fn, args) => { calls.push({ fn, args }); const h = rpcs[fn]; return h ? h(args) : { data: { ok: true }, error: null } }
  return { from, rpc, calls }
}

test('L2 worker: the execution re-check accepts the sending agent\'s live hold (it already proved owner = agent); an unset scope still refuses', async () => {
  const INTENT = '3efd446f-0000-4000-8000-0000000000aa'
  const run = async (scope, marker = true, params = { purpose: 'reply', in_reply_to_message_id: 'in-1' }) => {
    const sb = fake({ rpcs: {
      lc_seller_action_load: () => ({ data: { intent: { intent_id: INTENT, state: 'succeeded', result_code: 'HANDOFF_QUEUED', action: 'queue_agent_text', agent_id: 'agt_sloane', params }, receipt: { job_id: 'j1', state: 'requested' }, authorization: { tier: 3, standing: true, standing_live: true, authorization_id: 'a1' } }, error: null }),
      lc_agent_text_activation: () => ({ data: { available: true, policy: {} }, error: null }),
      lc_agent_text_load: () => ({ data: { phone: PHONE, owner_agent_id: 'agt_sloane', agent_id: 'agt_sloane', submission: { body: BODY, attribution: { employee: 'sloane', route: 'agntei.acq' } } }, error: null }),
    } })
    const ex = createGatewayExecution({ supabase: sb, now: () => DUE, readSwitch: async (k) => (k === AI_SEND_POLICY_KEY ? stored(scope, { marker }) : null) })
    const out = await ex.agentText({ job_id: 'j1', input: { action_intent_id: INTENT } })
    const codes = sb.calls.filter((c) => c.fn === 'lc_seller_action_receipt_record').map((c) => c.args.p_code)
    return { out, codes }
  }
  const held = await run(SCOPE.scope)
  assert.ok(!held.codes.includes('LEAD_NOT_IN_AI_SEND_SCOPE'), JSON.stringify(held.codes))
  assert.notEqual(held.out.code, 'LEAD_NOT_IN_AI_SEND_SCOPE')
  const handNarrowed = { thread_keys: [], market_ids: ['Atlanta, GA'], campaign_ids: [] }
  assert.equal((await run(handNarrowed, false, { purpose: 'followup' })).out.code, 'LEAD_NOT_IN_AI_SEND_SCOPE', 'a hand-narrowed scope stays strict at execution for a text we start')
  const answer = await run(handNarrowed, false)
  assert.notEqual(answer.out.code, 'LEAD_NOT_IN_AI_SEND_SCOPE', 'and never holds back the holder\'s answer (founder 2026-12-24)')
  const unset = await run({ thread_keys: [], market_ids: [], campaign_ids: [] })
  assert.equal(unset.out.code, 'AGENT_TEXT_SCOPE_NOT_SET')
})

test('L2 review 5cb8bffe: agent_lead_pool applies the same rule as the send — the requester\'s verified hold counts in the cron scope only', async () => {
  const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
  const chain = () => new Proxy({}, { get: (_, k) => (k === 'then' ? (res, rej) => Promise.resolve({ data: [], error: null }).then(res, rej) : () => chain()) })
  const poolRows = [
    { row_key: `ct:${uid(1)}`, campaign_target_id: uid(1), thread_id: null, phone: '+19015550101', property_id: '2124358720', market: 'Memphis, TN' }, // mine
    { row_key: `ct:${uid(2)}`, campaign_target_id: uid(2), thread_id: null, phone: '+19015550102', property_id: '2124358721', market: 'Memphis, TN' }, // another agent's
    { row_key: `ct:${uid(3)}`, campaign_target_id: uid(3), thread_id: null, phone: '+19015550103', property_id: '2124358722', market: 'Memphis, TN' }, // nobody's
  ]
  const owners = { [uid(1)]: 'agt_sloane', [uid(2)]: 'agt_other', [uid(3)]: null }
  const run = async (marker) => {
    const reads = {
      client: { from: () => chain(), rpc: async (fn, a) => (fn === 'action_gateway_agent_lead_pool' ? { data: { rows: poolRows, has_more: false }, error: null }
        : fn === 'action_gateway_lead_assignment_get' ? { data: { found: true, owner_agent_id: owners[a.p_campaign_target_id] }, error: null } : { data: null, error: null }) },
      switches: async () => ({ [AI_SEND_POLICY_KEY]: stored(SCOPE.scope, { marker }) }), property: async () => null, thread: async () => null, permission: async () => ({ blocked: false, reasons: [] }),
    }
    const services = { holdCheck: async () => ({ held: true, hold_type: 'manual', hold_ids: ['h'] }) } // next gate refuses deterministically
    const res = await AGENT_MESSAGE_FAMILY_LOGIC.agent_lead_pool.read({ input: { market: 'Memphis, TN' }, reads, services, principal: { agent_id: 'agt_sloane' }, now: () => DUE })
    return Object.fromEntries(res.rows.map((r) => [r.campaign_target_id, [r.owner, r.ineligible_reason]]))
  }
  const cron = await run(true)
  assert.deepEqual(cron[uid(1)], ['self', 'AUTOMATION_HOLD'], 'mine: past the scope, judged by the next gate exactly as the send would be')
  assert.deepEqual(cron[uid(2)], ['another_agent', 'LEAD_NOT_IN_AI_SEND_SCOPE'])
  assert.deepEqual(cron[uid(3)], [null, 'LEAD_NOT_IN_AI_SEND_SCOPE'])
  const hand = await run(false)
  assert.deepEqual(hand[uid(1)], ['self', 'LEAD_NOT_IN_AI_SEND_SCOPE'], 'a hand-set scope: strict for everyone')
})

// ─── L3 ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
const A = '6cf5e858-0000-4000-8000-000000000001' // cancelled after the stop, nothing reached a provider
const B = 'c43036c5-0000-4000-8000-000000000002' // delivered (SID)
const C = 'dcd6473d-0000-4000-8000-000000000003' // failed with a may-have-been-sent attempt
const D = '475da0ae-0000-4000-8000-000000000004' // another engine's reservation (template / R3): never touched
const E = 'e164ca48-0000-4000-8000-000000000005' // still queued (live)
const F = 'f0und000-0000-4000-8000-000000000007' // cancelled, nothing sent by it, but its inbound was answered by ANOTHER row (founder requeue as fresh)
const RECENT = '2026-12-23T00:35:07.000Z'
const NOW3 = Date.parse('2026-12-23T19:30:00.000Z')
const L = (claim, engine = 'action_gateway_agent_text', over = {}) => ({ scope: 'inbound_reply', key: `in-${claim.slice(0, 4)}`, claim_token: claim, status: 'completed', updated_at: RECENT, metadata: { engine }, ...over })
const Q = (claim, over = {}) => ({ id: `row-${claim.slice(0, 4)}`, queue_key: `agent_text:${claim}`, queue_status: 'cancelled', message_type: 'agent_text', message_origin: 'ai_generated', thread_key: '+10000000000', is_locked: false, lock_token: null,
  ...over, metadata: { agent_text_intent_id: claim, agent_id: 'agt_sloane', agent_text: { purpose: 'reply' }, ...(over.metadata || {}) } })
const releaseOk = { lc_agent_text_release_unsent: (a) => ({ data: { ok: true, delivery_state: 'cancelled', superseded: true, queue_row_id: `row-${a.p_intent_id.slice(0, 4)}` }, error: null }) }
const releasedIds = (sb) => sb.calls.filter((c) => c.fn === 'lc_agent_text_release_unsent').map((c) => c.args.p_intent_id)
const tables3 = () => ({
  idempotency_ledger: [L(A), L(B), L(C), L(D, 'seller_reply'), L(F), L(E, 'action_gateway_agent_text', { status: 'processing' }), L('0ld00000-0000-4000-8000-000000000006', 'action_gateway_agent_text', { updated_at: '2026-12-01T00:00:00.000Z' })],
  send_queue: [Q(A), Q(F, { thread_key: '+10000000007' }), Q(B, { queue_status: 'delivered', provider_message_id: 'SM1' }), Q(C, { queue_status: 'failed' }), Q(D), Q(E, { queue_status: 'queued' }), Q('0ld00000-0000-4000-8000-000000000006')],
  seller_communication_attempts: [{ queue_row_id: `row-${C.slice(0, 4)}`, provider_request_started_at: '2026-12-22T20:34:20Z', delivery_possibility: 'may_have_been_sent', completed_at: '2026-12-22T20:34:38Z' }],
  ai_generated_messages: [A, B, C, E, F].map((x) => ({ id: `rec-${x.slice(0, 4)}`, queue_key: `agent_text:${x}`, record_kind: 'agent_text' })),
  // the inbounds the reservations are for (keyed by message id); F's thread has an outbound after its inbound
  message_events: [
    ...[A, B, C, E].map((x) => ({ id: `in-${x.slice(0, 4)}`, thread_key: '+10000000000', direction: 'inbound', created_at: '2026-12-22T22:16:32.000Z' })),
    { id: `in-${F.slice(0, 4)}`, thread_key: '+10000000007', direction: 'inbound', created_at: '2026-12-22T22:16:32.000Z' },
    { id: 'out-f1', thread_key: '+10000000007', direction: 'outbound', created_at: '2026-12-23T00:40:00.000Z' },
  ],
})

test('L3 sweep: a stranded answer reservation (row cancelled, no provider attempt) is released; evidence, live rows, other engines and old rows are never touched', async () => {
  const sb = fake({ tables: tables3(), rpcs: releaseOk })
  const out = await releaseStrandedAgentTextAllowances(sb, { now: NOW3 })
  assert.deepEqual(releasedIds(sb), [A])
  assert.equal(out.released.length, 1)
  assert.equal(out.released[0].intent_id, A)
  // the release goes through the database writer only (it re-checks every fact under a row lock), never a direct ledger write
  assert.equal(sb.calls.filter((c) => /^update:|^insert:/.test(c.fn)).length, 0)
  // the attempt-evidenced row is reported as left, never released
  assert.ok(out.left.some((x) => x.intent_id === C))
})

test('L3 review 5cb8bffe: a reservation whose inbound was answered by ANOTHER row is left (INBOUND_ANSWERED_ELSEWHERE); unreadable history is left too', async () => {
  const sb = fake({ tables: tables3(), rpcs: releaseOk })
  const out = await releaseStrandedAgentTextAllowances(sb, { now: NOW3 })
  assert.ok(!releasedIds(sb).includes(F))
  assert.deepEqual(out.left.find((x) => x.intent_id === F), { intent_id: F, code: 'INBOUND_ANSWERED_ELSEWHERE' })
  // the inbound unknown / on another thread / unreadable: never "unanswered"
  const t = tables3(); t.message_events = t.message_events.filter((m) => m.id !== `in-${A.slice(0, 4)}`)
  const sb2 = fake({ tables: t, rpcs: releaseOk })
  const out2 = await releaseStrandedAgentTextAllowances(sb2, { now: NOW3 })
  assert.ok(!releasedIds(sb2).includes(A))
  assert.equal(out2.left.find((x) => x.intent_id === A).code, 'OUTBOUND_HISTORY_UNREADABLE')
  assert.deepEqual(await inboundAnsweredElsewhere(fake({ tables: tables3() }), { inboundId: `in-${A.slice(0, 4)}`, threadKey: '+19999999999' }), { readable: false, answered: null })
  assert.deepEqual(await inboundAnsweredElsewhere(fake({ tables: tables3() }), { inboundId: `in-${A.slice(0, 4)}`, threadKey: '+10000000000' }), { readable: true, answered: false })
})

test('L3 review 5cb8bffe: the runner\'s release after its own cancel applies the same check; an initiated text releases its day slots', async () => {
  const answer = (claim, tk) => Q(claim, { thread_key: tk, metadata: { agent_text: { purpose: 'reply', in_reply_to_message_id: `in-${claim.slice(0, 4)}` } } })
  const sb = fake({ tables: tables3(), rpcs: releaseOk })
  assert.equal((await releaseCancelledAgentTextRow(sb, { row: answer(F, '+10000000007'), reason: 'row_gate_agent_text_expired' })).code, 'INBOUND_ANSWERED_ELSEWHERE')
  assert.deepEqual(releasedIds(sb), [])
  const ok = await releaseCancelledAgentTextRow(sb, { row: answer(A, '+10000000000'), reason: 'row_gate_agent_text_expired' })
  assert.equal(ok.ok, true)
  assert.deepEqual(releasedIds(sb), [A])
  // an initiated follow-up answers no inbound: nothing to check, its slots go through the same writer
  const G = '90000000-0000-4000-8000-000000000008'
  const followup = Q(G, { metadata: { agent_text: { purpose: 'followup' } } })
  const t3 = tables3(); t3.send_queue.push(followup); t3.ai_generated_messages.push({ id: 'rec-9000', queue_key: `agent_text:${G}`, record_kind: 'agent_text' })
  const sb3 = fake({ tables: t3, rpcs: releaseOk })
  assert.equal((await releaseCancelledAgentTextRow(sb3, { row: followup, reason: 'row_gate_x' })).ok, true)
  assert.deepEqual(releasedIds(sb3), [G])
  // not an agent text / a throwing client: refused, never thrown
  assert.equal((await releaseCancelledAgentTextRow(sb, { row: { id: 'x', metadata: {} }, reason: 'r' })).code, 'NOT_AGENT_TEXT')
  assert.equal((await releaseCancelledAgentTextRow({ from() { throw new Error('down') }, rpc() { throw new Error('down') } }, { row: answer(A, '+10000000000'), reason: 'r' })).ok, false)
})

test('L3 review 73c3b869: the runner\'s release leaves the reservation when the history is unreadable (OUTBOUND_HISTORY_UNREADABLE), never "unanswered"', async () => {
  const row = Q(A, { thread_key: '+10000000000', metadata: { agent_text: { purpose: 'reply', in_reply_to_message_id: `in-${A.slice(0, 4)}` } } })
  const left = { ok: false, code: 'OUTBOUND_HISTORY_UNREADABLE', allowance_released: false }
  const release = (sb, r = row) => releaseCancelledAgentTextRow(sb, { row: r, reason: 'row_gate_agent_text_expired' })
  // control: with a readable history the same row IS released, so each refusal below is the unreadable history's doing
  const open = fake({ tables: tables3(), rpcs: releaseOk })
  assert.equal((await release(open)).ok, true)
  assert.deepEqual(releasedIds(open), [A])
  // the inbound is unknown
  const t = tables3(); t.message_events = t.message_events.filter((m) => m.id !== `in-${A.slice(0, 4)}`)
  const unknown = fake({ tables: t, rpcs: releaseOk })
  assert.deepEqual(await release(unknown), left)
  assert.deepEqual(releasedIds(unknown), [])
  // the inbound is on another thread than the row
  const other = fake({ tables: tables3(), rpcs: releaseOk })
  assert.deepEqual(await release(other, { ...row, thread_key: '+19999999999' }), left)
  assert.deepEqual(releasedIds(other), [])
  // the database answers an error: on the inbound read (the 1st), then on the outbound-history read (the 2nd)
  for (const failing of [1, 2]) {
    const sb = fake({ tables: tables3(), rpcs: releaseOk })
    let reads = 0
    const failed = { select: () => failed, eq: () => failed, gt: () => failed, limit: async () => ({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }) }
    const client = { rpc: (...a) => sb.rpc(...a), from: (table) => (table === 'message_events' && ++reads === failing ? failed : sb.from(table)) }
    assert.deepEqual(await release(client), left, `read ${failing}`)
    assert.equal(reads, failing, 'the failing read was reached')
    assert.deepEqual(releasedIds(sb), [], `read ${failing}`)
  }
})

test('L3 sweep: the database writer can still refuse; nothing is reported released', async () => {
  const sb = fake({ tables: tables3(), rpcs: { lc_agent_text_release_unsent: () => ({ data: { ok: false, code: 'PROVIDER_ATTEMPT_EVIDENCE', delivery_state: 'uncertain' }, error: null }) } })
  const out = await releaseStrandedAgentTextAllowances(sb, { now: NOW3 })
  assert.equal(out.released.length, 0)
})

test('L3 wiring: the receipt sweep releases stranded reservations (receipts that left `enqueued` before the row was cancelled)', async () => {
  const sb = fake({ tables: tables3(), rpcs: { ...releaseOk, lc_seller_action_open_receipts: () => ({ data: [], error: null }) } })
  const ex = createGatewayExecution({ supabase: sb, now: () => NOW3, textgridLookup: async () => ({ ok: false }), textgridList: async () => ({ ok: false }) })
  const r = await ex.reconcileReceipts({})
  assert.deepEqual(releasedIds(sb), [A])
  assert.equal(r.stranded.released.length, 1)
})

test('L3 wiring: the queue runner releases the answer\'s allowance right after its agent-text gate cancels the row (writer-checked)', () => {
  const src = read('../../src/lib/domain/queue/process-send-queue.js')
  assert.match(src, /import \{[^}]*releaseCancelledAgentTextRow[^}]*\} from "@\/lib\/domain\/outreach\/agent-text-delivery\.js"/)
  const i = src.indexOf('agentTextRowCancelPayload(queue_row, { now, reason: agent_text_gate.reason')
  assert.ok(i > 0)
  const after = src.slice(i, i + 900)
  const j = after.indexOf('} else {')
  const cancelBranch = after.slice(0, j)
  // in the CANCEL branch only (a deferred row stays live and keeps its reservation), after the cancel was written
  assert.match(cancelBranch, /\(deps\.releaseCancelledAgentTextRow \|\| releaseCancelledAgentTextRow\)\(getSupabase\(deps\), \{ row: queue_row, reason: `row_gate_\$\{agent_text_gate\.reason\}` \}\)/)
  assert.ok(cancelBranch.indexOf('releaseCancelledAgentTextRow') > cancelBranch.indexOf('deps);'))
  // a failure (no client, a refusal, a throw) never escapes the runner
  assert.match(cancelBranch, /Promise\.resolve\(\)\.then\([\s\S]*\.catch\(\(\) => null\)/)
  assert.ok(!after.slice(j, j + 200).includes('releaseCancelledAgentTextRow'))
})
