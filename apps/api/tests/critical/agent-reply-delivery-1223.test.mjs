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
import { buildAgentTextMessage, sha256Hex } from '../../src/lib/domain/messages/ai-generated-message.js'
import { agentTextScopeVerdict } from '../../src/lib/domain/outreach/agent-text.js'
import { QUEUE_AGENT_TEXT_LOGIC } from '../../src/lib/domain/action-gateway/actions/agent-text/index.js'
import { AI_SEND_POLICY_KEY } from '../../src/lib/domain/conversation-ai/send-policy.js'
import { createGatewayExecution } from '../../src/lib/ai/action-gateway-execution.js'
import { releaseStrandedAgentTextAllowances } from '../../src/lib/domain/outreach/agent-text-delivery.js'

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

// ─── L2 ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
const SCOPE = { scope: { thread_keys: ['+13125550111'], market_ids: ['Atlanta, GA'], campaign_ids: [] } }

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

function gatewayCtx({ owner, scope = SCOPE.scope }) {
  const st = { available: true, policy: {}, lead: { phone: PHONE, thread_id: null, property_id: null, master_owner_id: null, campaign_id: null }, target: { market: 'Memphis, TN' }, owner_agent_id: owner, usage: {} }
  const reads = { client: { rpc: async (fn) => (fn === 'action_gateway_agent_text_state' ? { data: st, error: null } : { data: null, error: null }) }, switches: async () => ({ [AI_SEND_POLICY_KEY]: { enabled: false, scope } }) }
  // the hold registry answers "held" so the policy stops at the NEXT gate after scope + owner (deterministic)
  const services = { holdCheck: async () => ({ held: true, hold_type: 'manual' }) }
  return { input: { purpose: 'reply', in_reply_to_message_id: 'in-1', body: BODY }, principal: { agent_id: 'agt_sloane' }, grant: null, reads, services, store: {}, now: () => DUE }
}

test('L2 gateway policy: the holder\'s first answer is not refused for the scope cron\'s lag; another agent / an unheld lead still is', async () => {
  const mine = await QUEUE_AGENT_TEXT_LOGIC.policy(gatewayCtx({ owner: 'agt_sloane' }))
  assert.notEqual(mine.code, 'LEAD_NOT_IN_AI_SEND_SCOPE')
  assert.equal(mine.code, 'AUTOMATION_HOLD', 'the next gate (holds) still runs and still refuses')
  assert.equal((await QUEUE_AGENT_TEXT_LOGIC.policy(gatewayCtx({ owner: 'agt_other' }))).code, 'LEAD_NOT_IN_AI_SEND_SCOPE')
  assert.equal((await QUEUE_AGENT_TEXT_LOGIC.policy(gatewayCtx({ owner: null }))).code, 'LEAD_NOT_IN_AI_SEND_SCOPE')
  assert.equal((await QUEUE_AGENT_TEXT_LOGIC.policy(gatewayCtx({ owner: 'agt_sloane', scope: { thread_keys: [], market_ids: [], campaign_ids: [] } }))).code, 'AGENT_TEXT_SCOPE_NOT_SET')
})

/** a tiny table-backed fake of the supabase client (select/eq/neq/in/gte/limit/order, rpc recording; eq reads `col->>key`) */
const at = (r, c) => (String(c).includes('->>') ? (r[String(c).split('->>')[0]] || {})[String(c).split('->>')[1]] : r[c])
function fake({ tables = {}, rpcs = {} } = {}) {
  const calls = []
  const from = (t) => {
    const f = []
    const q = {
      select() { return q }, eq(c, v) { f.push((r) => String(at(r, c)) === String(v)); return q }, neq(c, v) { f.push((r) => String(r[c]) !== String(v)); return q },
      in(c, vs) { f.push((r) => vs.map(String).includes(String(r[c]))); return q }, gte(c, v) { f.push((r) => String(r[c] ?? '') >= String(v)); return q },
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
  const run = async (scope) => {
    const sb = fake({ rpcs: {
      lc_seller_action_load: () => ({ data: { intent: { intent_id: INTENT, state: 'succeeded', result_code: 'HANDOFF_QUEUED', action: 'queue_agent_text', agent_id: 'agt_sloane', params: { purpose: 'reply', in_reply_to_message_id: 'in-1' } }, receipt: { job_id: 'j1', state: 'requested' }, authorization: { tier: 3, standing: true, standing_live: true, authorization_id: 'a1' } }, error: null }),
      lc_agent_text_activation: () => ({ data: { available: true, policy: {} }, error: null }),
      lc_agent_text_load: () => ({ data: { phone: PHONE, owner_agent_id: 'agt_sloane', agent_id: 'agt_sloane', submission: { body: BODY, attribution: { employee: 'sloane', route: 'agntei.acq' } } }, error: null }),
    } })
    const ex = createGatewayExecution({ supabase: sb, readSwitch: async (k) => (k === AI_SEND_POLICY_KEY ? { enabled: false, scope } : null) })
    const out = await ex.agentText({ job_id: 'j1', input: { action_intent_id: INTENT } })
    const codes = sb.calls.filter((c) => c.fn === 'lc_seller_action_receipt_record').map((c) => c.args.p_code)
    return { out, codes }
  }
  const held = await run(SCOPE.scope)
  assert.ok(!held.codes.includes('LEAD_NOT_IN_AI_SEND_SCOPE'), JSON.stringify(held.codes))
  assert.notEqual(held.out.code, 'LEAD_NOT_IN_AI_SEND_SCOPE')
  const unset = await run({ thread_keys: [], market_ids: [], campaign_ids: [] })
  assert.equal(unset.out.code, 'AGENT_TEXT_SCOPE_NOT_SET')
})

// ─── L3 ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
const A = '6cf5e858-0000-4000-8000-000000000001' // cancelled after the stop, nothing reached a provider
const B = 'c43036c5-0000-4000-8000-000000000002' // delivered (SID)
const C = 'dcd6473d-0000-4000-8000-000000000003' // failed with a may-have-been-sent attempt
const D = '475da0ae-0000-4000-8000-000000000004' // another engine's reservation (template / R3): never touched
const E = 'e164ca48-0000-4000-8000-000000000005' // still queued (live)
const RECENT = '2026-12-23T00:35:07.000Z'
const NOW3 = Date.parse('2026-12-23T19:30:00.000Z')
const L = (claim, engine = 'action_gateway_agent_text', over = {}) => ({ scope: 'inbound_reply', key: `in-${claim.slice(0, 4)}`, claim_token: claim, status: 'completed', updated_at: RECENT, metadata: { engine }, ...over })
const Q = (claim, over = {}) => ({ id: `row-${claim.slice(0, 4)}`, queue_key: `agent_text:${claim}`, queue_status: 'cancelled', message_type: 'agent_text', message_origin: 'ai_generated', thread_key: '+10000000000', is_locked: false, lock_token: null,
  ...over, metadata: { agent_text_intent_id: claim, agent_id: 'agt_sloane', agent_text: { purpose: 'reply' }, ...(over.metadata || {}) } })
const releaseOk = { lc_agent_text_release_unsent: (a) => ({ data: { ok: true, delivery_state: 'cancelled', superseded: true, queue_row_id: `row-${a.p_intent_id.slice(0, 4)}` }, error: null }) }
const releasedIds = (sb) => sb.calls.filter((c) => c.fn === 'lc_agent_text_release_unsent').map((c) => c.args.p_intent_id)
const tables3 = () => ({
  idempotency_ledger: [L(A), L(B), L(C), L(D, 'seller_reply'), L(E, 'action_gateway_agent_text', { status: 'processing' }), L('0ld00000-0000-4000-8000-000000000006', 'action_gateway_agent_text', { updated_at: '2026-12-01T00:00:00.000Z' })],
  send_queue: [Q(A), Q(B, { queue_status: 'delivered', provider_message_id: 'SM1' }), Q(C, { queue_status: 'failed' }), Q(D), Q(E, { queue_status: 'queued' }), Q('0ld00000-0000-4000-8000-000000000006')],
  seller_communication_attempts: [{ queue_row_id: `row-${C.slice(0, 4)}`, provider_request_started_at: '2026-12-22T20:34:20Z', delivery_possibility: 'may_have_been_sent', completed_at: '2026-12-22T20:34:38Z' }],
  ai_generated_messages: [D, A, B, C, E].filter((x) => x !== D).map((x) => ({ id: `rec-${x.slice(0, 4)}`, queue_key: `agent_text:${x}`, record_kind: 'agent_text' })),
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
  assert.match(src, /import \{[^}]*releaseUnsentAgentText[^}]*\} from "@\/lib\/domain\/outreach\/agent-text-delivery\.js"/)
  const i = src.indexOf('agentTextRowCancelPayload(queue_row, { now, reason: agent_text_gate.reason')
  assert.ok(i > 0)
  const after = src.slice(i, i + 900)
  const j = after.indexOf('} else {')
  const cancelBranch = after.slice(0, j)
  // in the CANCEL branch only (a deferred row stays live and keeps its reservation), after the cancel was written
  assert.match(cancelBranch, /\(deps\.releaseUnsentAgentText \|\| releaseUnsentAgentText\)\(getSupabase\(deps\), \{ intentId: intent_id, reason: `row_gate_\$\{agent_text_gate\.reason\}` \}\)/)
  assert.ok(cancelBranch.indexOf('releaseUnsentAgentText') > cancelBranch.indexOf('deps);'))
  // a failure (no client, a refusal, a throw) never escapes the runner
  assert.match(cancelBranch, /Promise\.resolve\(\)\.then\([\s\S]*\.catch\(\(\) => null\)/)
  assert.ok(!after.slice(j, j + 200).includes('releaseUnsentAgentText'))
})
