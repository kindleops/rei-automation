// Agent-text delivery recovery (founder directive 2026-12-22): taxonomy, allowance release (and its refusals), stale
// allowance self-heal, no re-submission of a not_sent draft, post-brake recovery, uncertain reconcile, wiring + migration shape.
import '../helpers/critical-test-environment.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createGatewayExecution } from '../../src/lib/ai/action-gateway-execution.js'
import {
  classifyAgentTextDelivery, releaseUnsentAgentText, healStaleInboundAllowance, recoveryTextVerdict, supersededDraftHashes,
  recoverBrakeHeldAgentTextRows, reconcileUncertainAgentText, publishAgentTextDelivery, AGENT_TEXT_DELIVERY_STATES, RECOVERY_SEND_PRIORITY,
} from '../../src/lib/domain/outreach/agent-text-delivery.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const read = (rel) => fs.readFileSync(path.resolve(HERE, rel), 'utf8')
const INTENT = '20b8250a-0000-4000-8000-000000000001'
const OTHER = 'c2a65415-0000-4000-8000-000000000002'
const ROW_ID = '11111111-1111-4111-8111-111111111111'
const row = (over = {}) => ({ id: ROW_ID, queue_key: `agent_text:${over.queue_key ? String(over.queue_key).replace('agent_text:', '') : INTENT}`, queue_status: 'cancelled', message_type: 'agent_text', message_origin: 'ai_generated', thread_key: '+10000000000',
  ...over, metadata: { agent_text_intent_id: String(over.queue_key || `agent_text:${INTENT}`).replace('agent_text:', ''), agent_id: 'agent-1', agent_text: { purpose: 'reply' }, ...(over.metadata || {}) } })

/** a tiny table-backed fake of the supabase client (select/eq/neq/in/limit, rpc recording) */
function fake({ tables = {}, rpcs = {} } = {}) {
  const calls = []
  const from = (t) => {
    const f = []
    const q = {
      select() { return q }, eq(c, v) { f.push((r) => String(r[c]) === String(v)); return q }, neq(c, v) { f.push((r) => String(r[c]) !== String(v)); return q },
      in(c, vs) { f.push((r) => vs.map(String).includes(String(r[c]))); return q }, limit() { return q }, order() { return q },
      then(res, rej) { return Promise.resolve({ data: (tables[t] || []).filter((r) => f.every((g) => g(r))), error: null }).then(res, rej) },
    }
    return q
  }
  const rpc = async (fn, args) => { calls.push({ fn, args }); const h = rpcs[fn]; return h ? h(args) : { data: { ok: true }, error: null } }
  return { from, rpc, calls }
}
const releaseOk = (state = 'not_sent') => ({ lc_agent_text_release_unsent: () => ({ data: { ok: true, delivery_state: state, superseded: true, queue_row_id: ROW_ID }, error: null }) })
const released = (c) => c.calls.filter((x) => x.fn === 'lc_agent_text_release_unsent')
const feed = (c) => c.calls.filter((x) => x.fn === 'lc_lead_event_append').map((x) => x.args.p_payload)

test('taxonomy: every state is reachable and unsent-ness is never assumed from missing evidence', () => {
  const c = (r, o = {}) => classifyAgentTextDelivery({ row: r, ...o })
  assert.deepEqual(AGENT_TEXT_DELIVERY_STATES, ['not_sent', 'queued', 'provider_accepted', 'delivered', 'failed', 'cancelled', 'uncertain'])
  assert.equal(c(null).delivery_state, 'not_sent')
  assert.equal(c(row({ queue_status: 'queued' })).delivery_state, 'queued')
  assert.equal(c(row({ queue_status: 'paused_operator_review' })).delivery_state, 'not_sent')
  assert.equal(c(row({ queue_status: 'cancelled' })).delivery_state, 'cancelled')
  assert.equal(c(row({ queue_status: 'cancelled' })).definitively_unsent, true)
  assert.equal(c(row({ queue_status: 'sent', provider_message_id: 'SM1' })).delivery_state, 'provider_accepted')
  assert.equal(c(row({ queue_status: 'delivered', provider_message_id: 'SM1' })).delivery_state, 'delivered')
  assert.equal(c(row({ queue_status: 'failed', provider_message_id: 'SM1' })).delivery_state, 'failed')
  assert.equal(c(row({ queue_status: 'cancelled', provider_message_id: 'SM1' })).definitively_unsent, false) // a SID wins over a cancel
  assert.equal(c(row({ queue_status: 'processing' })).delivery_state, 'uncertain')
  assert.equal(c(row({ queue_status: 'failed', metadata: { no_sid_ambiguous_send: true } })).delivery_state, 'uncertain')
  assert.equal(c(row({ queue_status: 'cancelled' }), { attempts_readable: false }).delivery_state, 'uncertain')
  assert.equal(c(row({ queue_status: 'cancelled' }), { attempts: [{ provider_request_started_at: '2026-12-22T22:00:00Z' }] }).delivery_state, 'uncertain')
  assert.equal(c(row({ queue_status: 'cancelled' }), { attempts: [{ completed_at: 'x', delivery_possibility: 'definitely_not_sent' }] }).definitively_unsent, true)
  assert.equal(c(row({ queue_status: 'cancelled' }), { carrier: { delivered: true } }).delivery_state, 'delivered')
})

test('release: a cancelled row with no provider evidence releases the allowance and is published; the row is only referenced, never rewritten here', async () => {
  const sb = fake({ tables: { send_queue: [row()], seller_communication_attempts: [] }, rpcs: releaseOk('cancelled') })
  const r = await releaseUnsentAgentText(sb, { intentId: INTENT, reason: 'queue_cancelled' })
  assert.equal(r.ok, true); assert.equal(r.allowance_released, true); assert.equal(r.provider_attempted, false)
  assert.equal(released(sb).length, 1); assert.equal(released(sb)[0].args.p_close_row, false)
  const [p] = feed(sb); assert.equal(p.delivery_state, 'cancelled'); assert.equal(p.allowance_released, true); assert.equal(p.provider_attempted, false)
  assert.ok(!/\+\d{10}|(?<![0-9a-f-])\d{10}(?![0-9a-f-])/.test(JSON.stringify(p)))
})
test('release: NEVER when a provider id exists, the outcome is uncertain, an attempt started, or the ledger is unreadable', async () => {
  for (const [name, r, tables] of [
    ['sid', row({ queue_status: 'cancelled', provider_message_id: 'SM9' }), {}],
    ['sent', row({ queue_status: 'sent', sent_at: '2026-12-22T22:30:00Z' }), {}],
    ['in flight', row({ queue_status: 'processing' }), {}],
    ['ambiguous', row({ queue_status: 'failed', metadata: { ambiguous_send: true } }), {}],
    ['attempt', row({ queue_status: 'cancelled' }), { seller_communication_attempts: [{ queue_row_id: ROW_ID, provider_request_started_at: '2026-12-22T22:00:00Z' }] }],
    ['live row, no close', row({ queue_status: 'queued' }), {}],
    ['paused row, no close', row({ queue_status: 'paused_operator_review' }), {}],
  ]) {
    const sb = fake({ tables: { send_queue: [r], ...tables }, rpcs: releaseOk() })
    const out = await releaseUnsentAgentText(sb, { intentId: INTENT, reason: 'x_reason' })
    assert.equal(out.ok, false, name); assert.equal(out.allowance_released, false, name); assert.equal(released(sb).length, 0, name)
  }
  const sb = fake({ tables: { send_queue: [row()] }, rpcs: releaseOk() })
  sb.from = ((orig) => (t) => (t === 'seller_communication_attempts' ? { select() { return this }, in() { return Promise.resolve({ data: null, error: { message: 'x' } }) } } : orig(t)))(sb.from)
  assert.equal((await releaseUnsentAgentText(sb, { intentId: INTENT, reason: 'x' })).ok, false)
  assert.equal(released(sb).length, 0)
})
test('release: the database writer can still refuse (defence in depth) and nothing is reported released', async () => {
  const sb = fake({ tables: { send_queue: [row()] }, rpcs: { lc_agent_text_release_unsent: () => ({ data: { ok: false, code: 'PROVIDER_EVIDENCE', delivery_state: 'provider_accepted', provider_attempted: true }, error: null }) } })
  const out = await releaseUnsentAgentText(sb, { intentId: INTENT, reason: 'x' })
  assert.equal(out.ok, false); assert.equal(out.allowance_released, false); assert.equal(out.provider_attempted, true); assert.equal(feed(sb).length, 0)
})
test('release: an intent that never produced a queue row (held / refused at the gateway) is not_sent and releases', async () => {
  const sb = fake({ tables: { send_queue: [] }, rpcs: { ...releaseOk(), lc_seller_action_load: () => ({ data: { intent: { action: 'queue_agent_text' } }, error: null }) } })
  const out = await releaseUnsentAgentText(sb, { intentId: INTENT, reason: 'gateway_held' })
  assert.equal(out.ok, true); assert.equal(out.delivery_state, 'not_sent')
})

test('heal: a stale completed reservation whose holder was cancelled unsent is released so a NEW reply may be recorded (incident 2026-12-22)', async () => {
  const sb = fake({ tables: { idempotency_ledger: [{ scope: 'inbound_reply', key: 'in1', claim_token: OTHER, status: 'completed' }], send_queue: [row({ queue_key: `agent_text:${OTHER}`, queue_status: 'cancelled' })] }, rpcs: releaseOk('cancelled') })
  const h = await healStaleInboundAllowance(sb, { inboundId: 'in1', intentId: INTENT })
  assert.equal(h.healed, true); assert.equal(released(sb)[0].args.p_intent_id, OTHER)
})
test('heal: never frees an allowance held by a live, in-progress, sent or uncertain holder', async () => {
  const L = (status) => [{ scope: 'inbound_reply', key: 'in1', claim_token: OTHER, status }]
  for (const [name, ledger, q] of [
    ['in progress no row', L('processing'), []],
    ['sent', L('completed'), [row({ queue_key: `agent_text:${OTHER}`, queue_status: 'delivered', provider_message_id: 'SM1' })]],
    ['uncertain', L('completed'), [row({ queue_key: `agent_text:${OTHER}`, queue_status: 'failed', metadata: { no_sid_ambiguous_send: true } })]],
    ['still queued', L('processing'), [row({ queue_key: `agent_text:${OTHER}`, queue_status: 'queued' })]],
  ]) {
    const sb = fake({ tables: { idempotency_ledger: ledger, send_queue: q }, rpcs: releaseOk() })
    const h = await healStaleInboundAllowance(sb, { inboundId: 'in1', intentId: INTENT })
    assert.equal(h.healed, false, name); assert.equal(released(sb).length, 0, name)
  }
})

test('a not_sent draft is never re-submitted as-is; a fresh text gets recovery priority below a fresh reply', async () => {
  const sb = fake({ tables: { ai_generated_messages: [{ id: 'm1', inbound_message_id: 'in1', record_kind: 'agent_text', body_sha256: 'aaa' }, { id: 'm2', inbound_message_id: 'in1', record_kind: 'agent_text', body_sha256: 'bbb' }], ai_generated_message_supersessions: [{ ai_message_id: 'm1' }] } })
  const prior = await supersededDraftHashes(sb, 'in1')
  assert.deepEqual(prior.hashes, ['aaa'])   // only the SUPERSEDED draft counts; the live one is not a recovery draft
  assert.equal(recoveryTextVerdict({ bodySha256: 'aaa', priorHashes: prior.hashes, hashesReadable: prior.ok }).code, 'RECOVERY_TEXT_UNCHANGED')
  const fresh = recoveryTextVerdict({ bodySha256: 'ccc', priorHashes: prior.hashes, hashesReadable: true })
  assert.equal(fresh.ok, true); assert.equal(fresh.send_priority, RECOVERY_SEND_PRIORITY); assert.ok(RECOVERY_SEND_PRIORITY < 5)
  assert.equal(recoveryTextVerdict({ bodySha256: 'ccc', priorHashes: [], hashesReadable: true }).send_priority, null)
  assert.equal(recoveryTextVerdict({ bodySha256: 'ccc', hashesReadable: false }).ok, false) // fail closed
})

test('post-brake recovery: brake-held agent replies close as not_sent + recoverable; evidence, non-brake and campaign rows are left alone', async () => {
  const held = (id, over = {}) => row({ id, queue_key: `agent_text:${id}`, queue_status: 'paused_operator_review', ...over, metadata: { agent_text_intent_id: id, agent_id: 'agent-1', held_through_send_brake: { at: 'x' }, ...(over.metadata || {}) } })
  const A = 'aaaaaaaa-0000-4000-8000-00000000000a', B = 'bbbbbbbb-0000-4000-8000-00000000000b', C = 'cccccccc-0000-4000-8000-00000000000c'
  const campaign = { id: 'k', queue_key: 'camp:1', queue_status: 'paused_operator_review', message_type: 'campaign', metadata: { held_through_send_brake: { at: 'x' } } }
  const operatorHold = row({ id: 'o', queue_key: `agent_text:${C}`, queue_status: 'paused_operator_review', metadata: { agent_text_intent_id: C } })
  const rows = [held(A), held(B, { provider_message_id: 'SMB' }), campaign, operatorHold]
  const sb = fake({ tables: { send_queue: rows }, rpcs: releaseOk() })
  const out = await recoverBrakeHeldAgentTextRows(sb, {})
  assert.deepEqual(out.recovered.map((x) => x.intent_id), [A])
  assert.deepEqual(out.left_for_review.map((x) => x.intent_id), [B])
  assert.equal(released(sb).length, 1); assert.equal(released(sb)[0].args.p_close_row, true); assert.equal(released(sb)[0].args.p_reason, 'send_brake_cleared')
  const p = feed(sb)[0]; assert.equal(p.recoverable, true); assert.equal(p.delivery_state, 'not_sent'); assert.equal(p.allowance_released, true)
  const active = await recoverBrakeHeldAgentTextRows(fake({ tables: { send_queue: rows }, rpcs: releaseOk() }), { brakeActive: true })
  assert.equal(active.skipped, 'brake_active'); assert.equal(active.recovered.length, 0)
})

test('uncertain rows reconcile with TextGrid by SID and are never released or retried', async () => {
  const sb = fake({ rpcs: releaseOk() })
  const mk = (status) => async () => ({ ok: true, status })
  assert.equal((await reconcileUncertainAgentText(sb, { row: row({ provider_message_id: 'SM1' }), lookup: mk('delivered') })).delivery_state, 'delivered')
  assert.equal((await reconcileUncertainAgentText(sb, { row: row({ provider_message_id: 'SM1' }), lookup: mk('undelivered') })).delivery_state, 'failed')
  assert.equal((await reconcileUncertainAgentText(sb, { row: row({ provider_message_id: 'SM1' }), lookup: mk('sent') })).delivery_state, 'provider_accepted')
  assert.equal((await reconcileUncertainAgentText(sb, { row: row({ provider_message_id: 'SM1' }), lookup: async () => ({ ok: false, reason: 'provider_lookup_failed' }) })).delivery_state, 'uncertain')
  assert.equal((await reconcileUncertainAgentText(sb, { row: row(), lookup: mk('delivered') })).delivery_state, 'uncertain') // no SID: cannot be looked up, stays uncertain
  assert.equal(released(sb).length, 0)
})
test('publish: only taxonomy states, ids and codes', async () => {
  const sb = fake()
  assert.equal((await publishAgentTextDelivery(sb, { intentId: INTENT, state: 'bogus' })).ok, false)
  await publishAgentTextDelivery(sb, { intentId: INTENT, state: 'uncertain', row: row(), providerAttempted: true })
  assert.equal(feed(sb)[0].delivery_state, 'uncertain')
})

test('wiring: executor heals + refuses unchanged drafts + lowers recovery priority; sms-engine recovers AFTER the P0 hold; migration grants', () => {
  const ex = read('../../src/lib/ai/action-gateway-execution.js')
  assert.match(ex, /healStaleInboundAllowance/); assert.match(ex, /RECOVERY_TEXT_UNCHANGED|recoveryTextVerdict/); assert.match(ex, /send_priority: recoveryOf \? 3 : 5/)
  assert.match(ex, /releaseUnsentAgentText\(supabase, \{ intentId: r\.intent_id/)
  const eng = read('../../src/lib/supabase/sms-engine.js')
  assert.ok(eng.indexOf('buildReauthorizationHoldPatch(row, {') < eng.indexOf('recoverBrakeHeldAgentTextRows'), 'the P0 hold is applied before recovery')
  const mig = read('../../../../supabase/migrations/PROPOSED_20261222140000_agent_text_delivery_recovery.sql')
  assert.match(mig, /grant execute on function public\.lc_agent_text_release_unsent\(uuid, text, boolean\) to service_role/)
  assert.match(mig, /grant execute on function public\.agntei_agent_text_recovery_scan\(timestamptz, int\) to lc_agntei_supervisor/)
  assert.doesNotMatch(mig.replace(/--.*$/gm, ''), /\bdelete\s+from\b|\bdrop\s+table\b/i)
  assert.match(mig, /ai_generated_messages_one_live_answer/)
})

test('cross-engine safety: a holder that is not provably an agent text (template / R3 / seller reply) is NEVER released or healed', async () => {
  const TPL = 'dddddddd-0000-4000-8000-00000000000d', R3 = 'eeeeeeee-0000-4000-8000-00000000000e', SR = 'ffffffff-0000-4000-8000-00000000000f'
  for (const [name, holder, load, queue] of [
    ['template engine', TPL, null, []],
    ['R3 conversation AI (ai_conversation row, no agent_text row)', R3, null, [{ id: 'r3row', queue_key: 'ai_conversation:in1', queue_status: 'sent', provider_message_id: 'SM7', metadata: {} }]],
    ['gateway seller reply (queue_authorized_reply)', SR, { intent: { action: 'queue_authorized_reply' } }, []],
  ]) {
    const sb = fake({ tables: { idempotency_ledger: [{ scope: 'inbound_reply', key: 'in1', claim_token: holder, status: 'completed' }], send_queue: queue, ai_generated_messages: [] },
      rpcs: { ...releaseOk(), lc_seller_action_load: () => ({ data: load, error: null }) } })
    const h = await healStaleInboundAllowance(sb, { inboundId: 'in1', intentId: INTENT })
    assert.equal(h.healed, false, name); assert.equal(h.code, 'HOLDER_NOT_AGENT_TEXT', name)
    assert.equal(released(sb).length, 0, name)
    const direct = await releaseUnsentAgentText(sb, { intentId: holder, reason: 'x' })
    assert.equal(direct.code, 'NOT_AGENT_TEXT', name); assert.equal(released(sb).length, 0, name)
  }
  // an agent-text holder proven only by its action intent (held at the gateway, no row, no record) still heals
  const sb = fake({ tables: { idempotency_ledger: [{ scope: 'inbound_reply', key: 'in1', claim_token: OTHER, status: 'completed' }], send_queue: [], ai_generated_messages: [] },
    rpcs: { ...releaseOk(), lc_seller_action_load: () => ({ data: { intent: { action: 'queue_agent_text' } }, error: null }) } })
  assert.equal((await healStaleInboundAllowance(sb, { inboundId: 'in1', intentId: INTENT })).healed, true)
})

test('race: a runner claiming the row between the read and the release writer refuses it; nothing is released or published', async () => {
  for (const code of ['ROW_CLAIMED', 'ROW_CHANGED', 'EXECUTOR_MID_FLIGHT', 'OPERATOR_REVIEW_REQUIRED']) {
    const sb = fake({ tables: { send_queue: [row({ queue_status: 'paused_operator_review' })] }, rpcs: { lc_agent_text_release_unsent: () => ({ data: { ok: false, code, delivery_state: 'uncertain', provider_attempted: false }, error: null }) } })
    const out = await releaseUnsentAgentText(sb, { intentId: INTENT, reason: 'send_brake_cleared', closeRow: true })
    assert.equal(out.ok, false, code); assert.equal(out.code, code); assert.equal(out.allowance_released, false); assert.equal(feed(sb).length, 0)
  }
  // already claimed at read time: refused in JS, the writer is not even called
  for (const over of [{ is_locked: true }, { lock_token: 'tok' }, { metadata: { lease_recovery: { operator_review_required: true } } }]) {
    const sb = fake({ tables: { send_queue: [row({ queue_status: 'paused_operator_review', ...over })] }, rpcs: releaseOk() })
    assert.equal((await releaseUnsentAgentText(sb, { intentId: INTENT, reason: 'send_brake_cleared', closeRow: true })).ok, false)
    assert.equal(released(sb).length, 0)
  }
})

test('the release writer SQL: row lock, claim refusal, compare-and-set, no-row proof, engine-scoped ledger update, operator-review refusal', () => {
  const sql = read('../../../../supabase/migrations/PROPOSED_20261222140000_agent_text_delivery_recovery.sql').replace(/--.*$/gm, '')
  assert.match(sql, /where queue_key = v_key limit 1 for update/)
  assert.match(sql, /'ROW_CLAIMED'/); assert.match(sql, /'OPERATOR_REVIEW_REQUIRED'/); assert.match(sql, /'ROW_CHANGED'/)
  assert.match(sql, /lower\(coalesce\(queue_status, ''\)\) = v_status/)
  assert.match(sql, /'NOT_AGENT_TEXT'/); assert.match(sql, /'EXECUTOR_MID_FLIGHT'/)
  assert.match(sql, /metadata ->> 'engine' = 'action_gateway_agent_text'/)
  assert.match(sql, /revoke all on public\.ai_generated_message_supersessions from public, anon, authenticated;/)
  assert.doesNotMatch(sql, /drop constraint/i)  // the DROP part is its own file
  const part2 = read('../../../../supabase/migrations/PROPOSED_20261222140100_agent_text_delivery_recovery_drop_constraints.sql')
  assert.match(part2, /drop constraint if exists ai_generated_messages_inbound_message_id_key/)
  assert.match(read('../../../../supabase/migrations/PROPOSED_20261222140000_agent_text_delivery_recovery_rollback.sql'), /event_type in \('not_sent', 'superseded', 'uncertain'\)/)
})

test('recovery text comparison is normalized (case, whitespace, punctuation)', () => {
  const v = (body) => recoveryTextVerdict({ bodySha256: 'zzz', body, priorHashes: ['aaa'], priorBodies: ['Hi Dana, we can close in 10 days!'], hashesReadable: true })
  assert.equal(v('hi dana we can close in 10 days').code, 'RECOVERY_TEXT_UNCHANGED')
  assert.equal(v('  HI   Dana,  we can close in 10 days?? ').code, 'RECOVERY_TEXT_UNCHANGED')
  assert.equal(v('Hi Dana, I read your message about the roof. We can close in 10 days.').ok, true)
})

test('wiring: the receipt sweeper checks an uncertain row with a SID against TextGrid (publish only) and leaves a SID-less row uncertain', async () => {
  const looked = []
  const open = [{ intent_id: INTENT, job_id: 'j1', queue_row_id: ROW_ID }, { intent_id: OTHER, job_id: 'j2', queue_row_id: 'r2' }]
  const q1 = row({ queue_status: 'failed', provider_message_id: 'SMX', metadata: { no_sid_ambiguous_send: true } })
  const q2 = row({ id: 'r2', queue_key: `agent_text:${OTHER}`, queue_status: 'failed', metadata: { no_sid_ambiguous_send: true } })
  const sb = fake({ tables: { send_queue: [q1, q2] }, rpcs: { ...releaseOk(), lc_seller_action_open_receipts: () => ({ data: open, error: null }) } })
  const ex = createGatewayExecution({ supabase: sb, textgridLookup: async (sid) => { looked.push(sid); return { ok: true, status: 'delivered' } } })
  await ex.reconcileReceipts({})
  assert.deepEqual(looked, ['SMX'])
  const states = feed(sb).map((p) => [p.intent_id, p.delivery_state])
  assert.deepEqual(states.sort(), [[INTENT, 'delivered'], [OTHER, 'uncertain']].sort())
  assert.equal(released(sb).length, 0)
})

test('stale lock on a terminal row is not a claim; a live lease or a non-terminal lock still refuses', () => {
  const c = (r) => classifyAgentTextDelivery({ row: r })
  assert.equal(c(row({ queue_status: 'failed', is_locked: false, lock_token: 'stale' })).definitively_unsent, true)
  assert.equal(c(row({ queue_status: 'cancelled', is_locked: true, lock_token: 't', metadata: { processing_timeout_at: '2020-01-01T00:00:00Z' } })).definitively_unsent, true)
  assert.equal(c(row({ queue_status: 'failed', is_locked: true, lock_token: 't', metadata: { processing_timeout_at: '2999-01-01T00:00:00Z' } })).reason, 'row_claimed')
  assert.equal(c(row({ queue_status: 'failed', is_locked: true, lock_token: 't' })).reason, 'row_claimed')
  assert.equal(c(row({ queue_status: 'queued', is_locked: false, lock_token: 't' })).reason, 'row_claimed')
})

test('migration privileges: trigger is SECURITY DEFINER, service_role reads but cannot write supersessions, verify script rolls back', () => {
  const sql = read('../../../../supabase/migrations/PROPOSED_20261222140000_agent_text_delivery_recovery.sql').replace(/--.*$/gm, '')
  assert.match(sql, /function public\.ai_generated_messages_one_live_answer\(\) returns trigger language plpgsql security definer set search_path = pg_catalog, public/)
  assert.match(sql, /revoke insert, update, delete, truncate, references, trigger on public\.ai_generated_message_supersessions from service_role/)
  assert.match(sql, /grant select on public\.ai_generated_message_supersessions to service_role/)
  assert.match(sql, /has_table_privilege\('service_role', 'public\.ai_generated_message_supersessions', 'INSERT'\)/); assert.match(sql, /prosecdef/)
  assert.doesNotMatch(sql, /revoke all on public\.ai_generated_message_supersessions from [^;]*service_role/)
  const v = read('../../../../supabase/migrations/PROPOSED_20261222140200_agent_text_delivery_recovery_verify.sql')
  assert.match(v, /set local role service_role/); assert.match(v, /rollback;\s*$/); assert.doesNotMatch(v.replace(/--.*$/gm, ''), /\bcommit\b/i)
})
