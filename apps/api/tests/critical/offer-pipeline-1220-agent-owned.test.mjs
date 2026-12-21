// Offer pipeline 2026-12-20 (item 5): on a thread an AGNTEI agent holds, LeadCommand's autopilot no longer writes
// human-review flags, stage / status / disposition inferences or disposition clears over the agent; the engine's
// inference is recorded separately; contact protections (STOP / DNC / wrong number) always land.
import '../helpers/critical-test-environment.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'

import { splitAgentOwnedStatePatch, agentOwnedReviewFields, engineInferenceEvents, readAgentHolder, AGENT_OWNED_DEFERRED_COLUMNS } from '../../src/lib/domain/lead-state/agent-owned-thread.js'
import { upsertInboxThreadState } from '../../src/lib/supabase/sms-engine.js'

const TK = '+16125550100'

test('the autopilot patch on an agent-held thread: the agent\'s stage / status / disposition stand; contact protections are written', () => {
  // Ronald: the engine wanted asking_price + review; the agent's conversation_stage is offer
  const { write, inference } = splitAgentOwnedStatePatch({ lifecycle_stage: 'asking_price', operational_status: 'needs_review', next_action: 'human_review', lead_temperature: 'warm', disposition: null, follow_up_at: null, is_read: false })
  assert.deepEqual(write, { is_read: false })
  assert.deepEqual(Object.keys(inference).sort(), ['disposition', 'follow_up_at', 'lead_temperature', 'lifecycle_stage', 'next_action', 'operational_status'])
  for (const safety of [{ contactability_status: 'opted_out', contactability_source: 'system' }, { contactability_status: 'dnc' }, { is_suppressed: true, suppressed_at: '2026-12-20T00:00:00Z' }, { disposition: 'wrong_number', disposition_source: 'system' }, { disposition: 'wrong_person' }]) {
    assert.deepEqual(splitAgentOwnedStatePatch({ ...safety, lifecycle_stage: 'ownership_confirmation' }).write, safety, JSON.stringify(safety))
  }
  // a contactable / not-interested reading is an inference, never written over the agent
  assert.deepEqual(splitAgentOwnedStatePatch({ contactability_status: 'contactable', disposition: 'not_interested' }).write, {})
})

test('the engine inference is recorded separately (inferred:<field>, applied false), never as a field change', () => {
  const rows = engineInferenceEvents({ threadKey: TK, propertyId: 'p1', inference: { lifecycle_stage: 'asking_price', operational_status: 'needs_review' }, previous: { lifecycle_stage: 'offer' }, agentId: 'agt_sloane', messageEventId: 'm1', now: '2026-12-20T00:00:00Z' })
  assert.deepEqual(rows.map((r) => [r.field_name, r.previous_value, r.new_value, r.metadata.applied, r.metadata.holder_agent_id]), [['inferred:lifecycle_stage', 'offer', 'asking_price', false, 'agt_sloane'], ['inferred:operational_status', null, 'needs_review', false, 'agt_sloane']])
})

test('the inbound on an agent-held thread is never a human-review item; the engine decision stays as evidence', () => {
  const f = agentOwnedReviewFields({ human_review_required: true, needs_human_review: true, auto_reply_status: 'shadow_only', automation_decision: { reply_mode: 'manual_review', next_action: 'mark_human_review', audit_reason: 'unclear_low_confidence', should_mark_human_review: true } }, { agent_id: 'agt_sloane' })
  assert.deepEqual([f.human_review_required, f.needs_human_review, f.auto_reply_status, f.automation_decision.next_action, f.automation_decision.reply_mode, f.automation_decision.should_mark_human_review, f.automation_decision.audit_reason, f.automation_decision.agent_owned.engine_next_action],
    [false, false, 'agent_owned', 'agent_owned', 'agent', false, 'unclear_low_confidence', 'mark_human_review'])
})

test('the holder read: none without the link; a failed read is HELD (fail closed for these writes)', async () => {
  assert.deepEqual(await readAgentHolder({}, TK), { held: false, agent_id: null })
  assert.deepEqual(await readAgentHolder({ rpc: async () => ({ data: 'agt_sloane', error: null }) }, TK), { held: true, agent_id: 'agt_sloane' })
  assert.deepEqual(await readAgentHolder({ rpc: async () => ({ data: null, error: null }) }, TK), { held: false, agent_id: null })
  assert.equal((await readAgentHolder({ rpc: async () => ({ data: null, error: { code: 'XX000', message: 'boom' } }) }, TK)).held, true)
})

function fakeSupabase(prior) {
  const upserts = []
  const builder = (table) => {
    const b = { select: () => b, eq: () => b, limit: () => b, order: () => b, in: () => b,
      maybeSingle: async () => ({ data: table === 'inbox_thread_state' ? prior : null, error: null }),
      upsert: (row) => { upserts.push(row); return { select: () => ({ maybeSingle: async () => ({ data: row, error: null }) }) } } }
    return b
  }
  return { client: { from: builder, rpc: async () => ({ data: null, error: null }) }, upserts }
}
const PRIOR = { inbound_count: 3, outbound_count: 4, is_suppressed: false, status: 'active', next_action: 'agent_negotiating', automation_state: 'running', disposition: 'interested', our_number: '+16125550199' }

test('a generic projection never clears an agent-held thread\'s stage / status / next action / automation / disposition; a non-held thread is unchanged; a suppression always lands', async () => {
  const held = fakeSupabase(PRIOR)
  await upsertInboxThreadState({ thread_key: TK, seller_phone: TK, our_number: '+16125550199', stage: '', status: 'active', next_action: '', automation_state: 'running', disposition: null, increment_direction: 'outbound' },
    { supabase: held.client, readAgentHolder: async () => ({ held: true, agent_id: 'agt_sloane' }) })
  for (const k of AGENT_OWNED_DEFERRED_COLUMNS) assert.ok(!(k in held.upserts[0]), `${k} withheld on an agent-held thread`)
  const free = fakeSupabase(PRIOR)
  await upsertInboxThreadState({ thread_key: TK, seller_phone: TK, our_number: '+16125550199', stage: '', status: 'active', next_action: '', automation_state: 'running', disposition: null, increment_direction: 'outbound' },
    { supabase: free.client, readAgentHolder: async () => ({ held: false, agent_id: null }) })
  assert.ok('disposition' in free.upserts[0] && 'stage' in free.upserts[0], 'a thread nobody holds projects exactly as before')
  const stop = fakeSupabase(PRIOR)
  await upsertInboxThreadState({ thread_key: TK, seller_phone: TK, our_number: '+16125550199', status: 'suppressed', is_suppressed: true, disposition: null, increment_direction: 'inbound' },
    { supabase: stop.client, readAgentHolder: async () => ({ held: true, agent_id: 'agt_sloane' }) })
  assert.equal(stop.upserts[0].is_suppressed, true)
  assert.equal(stop.upserts[0].status, 'suppressed', 'a suppression keeps the full projection on any thread')
})

// ── founder F5 2026-12-21: the manual composer on an agent-held thread (context only, never a gate) ─────────────
import { recordManualSendForAgent, loadAgentThreadContext } from '../../src/lib/domain/inbox/agent-thread-context.js'
import { LEAD_EVENT_KINDS } from '../../src/lib/domain/outreach/lead-events.js'

function rpcClient(holder, tables = {}) {
  const calls = []
  const from = (t) => {
    const rows = tables[t] || []
    const b = { select: () => b, eq: () => b, is: () => b, order: () => b, limit: async () => ({ data: rows, error: null }) }
    return b
  }
  return { calls, client: { from, rpc: async (fn, args) => { calls.push({ fn, args }); return fn === 'lc_agent_lead_holder' ? { data: holder, error: null } : { data: { appended: true, cursor: 7 }, error: null } } } }
}

test('a person\'s manual send on an agent-held thread is a manual_send event (ids, codes, stated amounts; never the text or a number)', async () => {
  assert.ok(LEAD_EVENT_KINDS.includes('manual_send'))
  const w = rpcClient('agt_sloane')
  const r = await recordManualSendForAgent(w.client, { threadKey: TK, queueRowId: 'q-185', messageBody: 'Ronald, we can do $185,000 cash. Does that work?', operatorId: '11111111-1111-4111-8111-111111111111' })
  assert.equal(r.ok, true, JSON.stringify(r))
  const ev = w.calls.find((c) => c.fn === 'lc_lead_event_append')
  assert.equal(ev.args.p_kind, 'manual_send')
  assert.deepEqual(ev.args.p_payload, { queue_row_id: 'q-185', origin: 'inbox_manual_composer', message_type: 'manual_reply', holder_agent_id: 'agt_sloane', priced: true, stated_amounts: [185000], operator_id: '11111111-1111-4111-8111-111111111111' })
  assert.ok(!JSON.stringify(ev.args.p_payload).includes('Ronald'), 'never the text')
  // not agent-held: nothing is recorded
  const free = rpcClient(null)
  assert.equal((await recordManualSendForAgent(free.client, { threadKey: TK, queueRowId: 'q-1', messageBody: 'hi' })).reason, 'not_agent_held')
  assert.ok(!free.calls.some((c) => c.fn === 'lc_lead_event_append'))
})

test('the composer context: the holder, the last agent action, the open pricing decision + underwriting, a pricing hold', async () => {
  const w = rpcClient('agt_sloane', {
    send_queue: [{ id: 'q1', queue_status: 'delivered', created_at: '2026-12-20T22:00:00Z', sent_at: '2026-12-20T22:00:01Z', metadata: { agent_text: { purpose: 'qualification', use_case: 'rent_check', author_employee: 'sloane' } } }],
    negotiation_standing_mints: [{ decision_id: 'dec_1', kind: 'offer', structure: 'cash', amount: '185000.00', max_price: '195000.00', terms: { closing_days: 21, earnest_money: 1000 }, projected_net_profit: '22000', profit_basis: { disposition_value: 212000, source: 'buyer_comps', ref: 'uw_1' }, expires_at: '2026-12-22T00:00:00Z', created_at: '2026-12-20T23:00:00Z', send_authorization_id: 's1', agent_id: 'agt_aurelius' }],
    negotiation_send_authorization_uses: [],
    automation_holds: [{ hold_type: 'operator_hold', reason: 'pricing review', blocked_capabilities: ['offer_write'], set_at: '2026-12-20T00:00:00Z' }],
  })
  const c = await loadAgentThreadContext(w.client, { threadKey: TK, propertyId: 'p1', now: Date.parse('2026-12-21T00:00:00Z') })
  assert.deepEqual([c.held, c.agent_id, c.last_agent_action.use_case, c.pricing.amount, c.pricing.walk_away, c.pricing.state, c.underwriting.projected_net_profit, c.holds[0].pricing],
    [true, 'agt_sloane', 'rent_check', 185000, 195000, 'open', 22000, true])
  assert.deepEqual(await loadAgentThreadContext(rpcClient(null).client, { threadKey: TK }), { held: false, agent_id: null })
})

// ── independent review 2026-12-20 (REQUEST CHANGES) ──────────────────────────────────────────────────────────────
import { mustKeepHumanReview } from '../../src/lib/domain/lead-state/agent-owned-thread.js'

test('review: an unreadable holder (no known agent) never silences review and never withholds thread state', async () => {
  const f = { human_review_required: true, needs_human_review: true, auto_reply_status: 'shadow_only', automation_decision: { next_action: 'mark_human_review' } }
  assert.deepEqual(agentOwnedReviewFields(f, { agent_id: null }), f)
  const s = fakeSupabase(PRIOR)
  await upsertInboxThreadState({ thread_key: TK, seller_phone: TK, our_number: '+16125550199', stage: '', status: 'active', next_action: '', automation_state: 'running', disposition: null, increment_direction: 'outbound' },
    { supabase: s.client, readAgentHolder: async () => ({ held: true, agent_id: null, unreadable: true }) })
  assert.ok('disposition' in s.upserts[0] && 'stage' in s.upserts[0], 'an outage changes nothing')
  const thrown = fakeSupabase(PRIOR)
  await upsertInboxThreadState({ thread_key: TK, seller_phone: TK, our_number: '+16125550199', stage: '', status: 'active', disposition: null, increment_direction: 'outbound' },
    { supabase: thrown.client, readAgentHolder: async () => { throw new Error('down') } })
  assert.ok('disposition' in thrown.upserts[0])
})

test('review: hostile / legal, stop-like and suppression-candidate inbounds keep their human review on an agent-held thread', () => {
  const base = { human_review_required: true, needs_human_review: true, auto_reply_status: 'shadow_only' }
  for (const [fields, intent] of [
    [{ ...base, automation_decision: { next_action: 'mark_human_review', audit_reason: 'unclear_low_confidence' } }, 'hostile_or_legal'],
    [{ ...base, automation_decision: { next_action: 'mark_human_review', audit_reason: 'unclear_low_confidence' } }, 'opt_out'],
    [{ ...base, automation_decision: { next_action: 'mark_human_review', suppression_action: 'suppress_candidate' } }, 'unclear'],
    [{ ...base, automation_decision: { next_action: 'mark_human_review', audit_reason: 'possible_stop_language' } }, 'unclear'],
    [{ ...base, automation_decision: { next_action: 'mark_human_review', audit_reason: 'attorney_mentioned' } }, 'unclear'],
    [{ ...base, automation_decision: { next_action: 'mark_human_review', canonical_intent: 'wrong_number' } }, null],
    [{ ...base, automation_decision: { next_action: 'mark_human_review', suppression_candidate: true } }, 'unclear'],
    [{ ...base, automation_decision: { next_action: 'mark_human_review', hold_pending_sends: true } }, 'unclear'],
  ]) {
    assert.deepEqual(agentOwnedReviewFields(fields, { agent_id: 'agt_sloane', intent }), fields, JSON.stringify([intent, fields.automation_decision]))
  }
  assert.equal(mustKeepHumanReview({ intent: 'asking_price_provided', automation_decision: { audit_reason: 'unclear_low_confidence', suppression_action: 'none' } }), false)
  // an ordinary low-confidence reply on a known agent's thread is the agent's to answer
  assert.equal(agentOwnedReviewFields({ ...base, automation_decision: { next_action: 'mark_human_review', audit_reason: 'unclear_low_confidence', suppression_action: 'none' } }, { agent_id: 'agt_sloane', intent: 'unclear' }).human_review_required, false)
})
