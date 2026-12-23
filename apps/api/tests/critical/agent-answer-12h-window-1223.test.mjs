// Founder decision 2026-12-23 ("Yes build it, 12 hours"): a direct agent_text ANSWER to the thread's latest unanswered
// inbound goes out at any hour while that inbound is <= AGENT_ANSWER_WINDOW_HOURS old and nothing carrier-reached followed
// it. First touches / follow-ups / every other reply keep their windows. Opt-out, suppression, holds are other guards (untouched).
import '../helpers/critical-test-environment.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { agentTextWindow, noOutboundSince } from '../../src/lib/domain/outreach/agent-text.js'
import { evaluateReplyTiming } from '../../src/lib/domain/queue/reply-timing.js'
import { AGENT_ANSWER_WINDOW_HOURS, AGENT_ANSWER_WINDOW_MINUTES, evaluateInSessionReply } from '../../src/lib/domain/queue/conversational-reply-window.js'
import { evaluateAgentTextRowGate } from '../../src/lib/domain/queue/agent-text-row-gate.js'

const H = 3600e3
const iso = (ms) => new Date(ms).toISOString()
const PHONE = '+16125550100' // Minneapolis, America/Chicago
// now = 06:00 Chicago (CST, 12:00Z): outside 08:00-21:00 recipient-local
const NOW = Date.parse('2026-12-23T12:00:00.000Z')
const thread = (hoursAgo, { out = false } = {}) => {
  const inbound = { id: 'in-1', direction: 'inbound', body: 'What can you offer?', at: iso(NOW - hoursAgo * H) }
  return { inbound, messages: out ? [inbound, { id: 'out-1', direction: 'outbound', body: 'Thanks', at: iso(NOW - (hoursAgo - 0.1) * H) }] : [inbound] }
}
const win = (purpose, t, over = {}) => agentTextWindow({ phone: PHONE, purpose, now: iso(NOW), answers: t?.inbound ?? null, messages: t?.messages ?? null, ...over }).timing

test('the constant is 12 hours', () => {
  assert.equal(AGENT_ANSWER_WINDOW_HOURS, 12)
  assert.equal(AGENT_ANSWER_WINDOW_MINUTES, 720)
})

test('overnight: seller wrote 6 h ago (00:00 Chicago), our answer at 06:00 Chicago is allowed', () => {
  const r = win('reply', thread(6))
  assert.equal(r.lawful, true)
  assert.equal(r.basis, 'in_session')
  for (const p of ['qualification', 'negotiation', 'appointment']) assert.equal(win(p, thread(6)).lawful, true, p)
})

test('boundary: 11.9 h allowed, 13 h refused with the next permitted time (existing behavior)', () => {
  assert.equal(win('reply', thread(11.9)).lawful, true)
  const r = win('reply', thread(13))
  assert.equal(r.lawful, false)
  assert.ok(Date.parse(r.next_permitted_at) > NOW)
})

test('a second push after a carrier-reached outbound: the window applies (and without history it fails closed)', () => {
  assert.equal(noOutboundSince(thread(6, { out: true }).messages, thread(6).inbound), false)
  assert.equal(win('reply', thread(6, { out: true })).lawful, false)
  assert.equal(win('reply', { inbound: thread(6).inbound, messages: null }).lawful, false)
  assert.equal(win('reply', { inbound: null, messages: thread(6).messages }).lawful, false)
  assert.equal(win('reply', thread(2, { out: true })).lawful, false, 'after our own answer the old window applies')
})

test('follow-ups, nurture, first touches are unaffected (recipient-local hours only)', () => {
  for (const p of ['followup', 'nurture', 'reengage', 'first_touch']) assert.equal(win(p, thread(6)).lawful, false, p)
  assert.equal(evaluateReplyTiming({ purpose: 'followup', at: iso(NOW), zones: ['America/Chicago'], agentAnswer: true, inboundId: 'in-1', inboundAt: iso(NOW - 6 * H) }).lawful, false)
  // midday stays lawful for them
  const noon = Date.parse('2026-12-23T18:00:00.000Z')
  assert.equal(agentTextWindow({ phone: PHONE, purpose: 'followup', now: iso(noon) }).timing.lawful, true)
})

test('every other reply keeps the 30 minute window (no agentAnswer flag, template/AI replies)', () => {
  const inboundAt = iso(NOW - 6 * H)
  assert.equal(evaluateReplyTiming({ purpose: 'reply', at: iso(NOW), queuedAt: iso(NOW), inboundId: 'in-1', inboundAt, zones: ['America/Chicago'] }).lawful, false)
  assert.equal(evaluateReplyTiming({ purpose: 'reply', at: iso(NOW), queuedAt: iso(NOW), inboundId: 'in-1', inboundAt, zones: ['America/Chicago'], sessionMinutes: 10_000 }).lawful, false, 'the old 120 minute ceiling still holds')
  const row = { type: 'reply', created_at: iso(NOW), metadata: { source: 'ai_conversation', inbound_message_event_id: 'in-1', inbound_received_at: inboundAt, send_kind: 'agent_text_answer' } }
  assert.equal(evaluateInSessionReply(row, { now: iso(NOW) }).in_session, false, 'no agent_text_intent_id: not an agent answer')
})

test('dispatch: an agent_text answer row is in session for 12 h, not 13 h', () => {
  const mk = (h) => ({ type: 'reply', created_at: iso(NOW - 0.1 * H), thread_key: PHONE, metadata: { agent_text_intent_id: 'i-1', agent_answer_window_12h: true, send_kind: 'agent_text_answer', type: 'reply', source: 'ai_conversation', action_type: 'agent_text', inbound_message_event_id: 'in-1', inbound_received_at: iso(NOW - h * H) } })
  assert.equal(evaluateInSessionReply(mk(6), { now: iso(NOW) }).in_session, true)
  assert.equal(evaluateInSessionReply(mk(13), { now: iso(NOW) }).in_session, false)
  const unmarked = mk(6); delete unmarked.metadata.agent_answer_window_12h
  assert.equal(evaluateInSessionReply(unmarked, { now: iso(NOW) }).in_session, false, 'no enqueue-time proof: the 30 minute window')
})

test('agent-text row gate at 06:00 Chicago: an answer to a 6 h old inbound proceeds, to a 13 h old one cancels; a follow-up cancels', async () => {
  const gen = iso(NOW - 0.1 * H)
  const mkRow = (purpose, inboundHours, marker = true) => ({ id: 'q1', queue_key: 'agent_text:i-1', thread_key: PHONE, created_at: gen,
    metadata: { agent_text_intent_id: 'i-1', agent_id: 'agt_nova', agent_answer_window_12h: purpose === 'reply' && marker, recipient_zones: ['America/Chicago'],
      agent_text: { purpose, generated_at: gen, in_reply_to_message_id: purpose === 'reply' ? 'in-1' : null, inbound_received_at: purpose === 'reply' ? iso(NOW - inboundHours * H) : null } } })
  // the ledger record check is covered elsewhere; stub the verifier through a record the real verifier accepts is heavy, so
  // assert on the window step by letting the gate reach it with the ledger stubs the unit suite uses
  const { buildAgentTextMessage, sha256Hex } = await import('../../src/lib/domain/messages/ai-generated-message.js')
  const body = 'Hi, this is Nova. Do you still own it?'
  const build = (purpose, h, marker = true) => {
    const row = { ...mkRow(purpose, h, marker), message_body: body, to_phone_number: PHONE, message_origin: 'ai_generated', source: 'ai_conversation' }
    const rec = { id: 'rec-1', ...buildAgentTextMessage({ intentId: 'i-1', purpose, body, inReplyTo: purpose === 'reply' ? 'in-1' : null, attribution: { employee: 'nova', route: 'agntei.acq' }, threadKey: PHONE, recipientPhone: PHONE, senderPhone: '+13125550199', decisionId: 'action_gateway:i-1', contextVersion: 'agent-text.v1', validation: { status: 'validated' }, ledgerSnapshot: {}, policy: {}, generatedAt: gen }) }
    row.metadata = { ...row.metadata, ai_message_id: 'rec-1', ai_message_body_sha256: sha256Hex(body), message_origin: 'ai_generated', source: 'ai_conversation' }
    return { row, rec }
  }
  const run = ({ row, rec }) => evaluateAgentTextRowGate(row, { now: iso(NOW), readActivation: async () => ({ available: true }), loadRecord: async () => ({ record: rec }), readHolder: async () => ({ agent_id: 'agt_nova' }), loadInbounds: async () => ({ rows: [{ id: 'in-1' }] }), loadOutbounds: async () => ({ rows: [] }), automationHoldChecker: async () => ({ held: false }) })
  assert.equal((await run(build('reply', 6))).action, 'proceed')
  const late = await run(build('reply', 13))
  assert.deepEqual([late.action, late.reason], ['cancel', 'agent_text_outside_recipient_window_at_send'])
  assert.equal((await run(build('followup', 6))).action, 'cancel')
  // not qualifying at enqueue (an outbound already followed the inbound => no marker): out of hours at dispatch it is cancelled
  const unmarked = await run(build('reply', 6, false))
  assert.deepEqual([unmarked.action, unmarked.reason], ['cancel', 'agent_text_outside_recipient_window_at_send'])
  // an unmarked answer with a crossed follow-up after its inbound (before it was written), dispatched in local hours: proceeds
  const noon = Date.parse('2026-12-23T18:00:00.000Z')
  const { row: r3, rec: c3 } = build('reply', 6, false)
  const crossed = []
  const g3 = await evaluateAgentTextRowGate({ ...r3, created_at: iso(noon - 0.1 * H), metadata: { ...r3.metadata, agent_text: { ...r3.metadata.agent_text, generated_at: iso(noon - 0.1 * H), inbound_received_at: iso(noon - 6 * H) } } }, { now: iso(noon), readActivation: async () => ({ available: true }), loadRecord: async () => ({ record: c3 }), readHolder: async () => ({ agent_id: 'agt_nova' }), loadInbounds: async () => ({ rows: [] }), loadOutbounds: async (_t, s) => { crossed.push(s); return { rows: [] } }, automationHoldChecker: async () => ({ held: false }) })
  assert.equal(crossed[0], iso(noon - 0.1 * H), 'unmarked: outbounds read since the text was written')
  assert.deepEqual([g3.action, g3.reason], ['proceed', 'agent_text_gate_open'])
  // an outbound after the INBOUND (before the text was written) cancels the answer even with the marker
  const { row: r2, rec: c2 } = build('reply', 6)
  const since = []
  const o2 = await evaluateAgentTextRowGate(r2, { now: iso(NOW), readActivation: async () => ({ available: true }), loadRecord: async () => ({ record: c2 }), readHolder: async () => ({ agent_id: 'agt_nova' }), loadInbounds: async () => ({ rows: [] }), loadOutbounds: async (_t, s) => { since.push(s); return { rows: [{ id: 'o' }] } }, automationHoldChecker: async () => ({ held: false }) })
  assert.equal(o2.reason, 'agent_text_stale_new_outbound')
  assert.equal(since[0], r2.metadata.agent_text.inbound_received_at, 'outbounds are read since the inbound')
  // a carrier-reached outbound since the text was written still cancels it (one voice)
  const { row, rec } = build('reply', 6)
  const out = await evaluateAgentTextRowGate(row, { now: iso(NOW), readActivation: async () => ({ available: true }), loadRecord: async () => ({ record: rec }), readHolder: async () => ({ agent_id: 'agt_nova' }), loadInbounds: async () => ({ rows: [] }), loadOutbounds: async () => ({ rows: [{ id: 'o' }] }), automationHoldChecker: async () => ({ held: false }) })
  assert.equal(out.reason, 'agent_text_stale_new_outbound')
})
