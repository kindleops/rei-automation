// A seller stop reported by an agent ends on the stop list (2026-12-24). AGNTEI's opt-out paused the thread and left the
// number textable; and some of its opt-out reports were not stops at all. LeadCommand decides from the seller's words.
import '../helpers/critical-test-environment.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseAgentOptOut, decideAgentOptOut, settleAgentOptOut } from '@/lib/domain/compliance/agent-opt-out.js'
import { readStop } from '@/lib/domain/conversation-ai/stop-reading.js'
import { OHG_LOGIC } from '@/lib/domain/action-gateway/actions/ohg/index.js'

const PHONE = '+18135550142'
const at = (n) => new Date(Date.UTC(2026, 11, 20, 12, 0, n)).toISOString()
/** newest LAST in the call, newest FIRST as the query returns them */
const msgs = (...bodies) => bodies.map((b, i) => ({ id: `00000000-0000-4000-8000-00000000000${i}`, created_at: at(i), metadata: {}, is_opt_out: false, detected_intent: null, ...(typeof b === 'string' ? { message_body: b } : b) })).reverse()
const legacy = (quote) => parseAgentOptOut({ status: 'paused', reason: `agntei opt out: "${quote}"` })
const decide = (claim, inbound, releasedAt = null) => decideAgentOptOut({ claim, inbound, releasedAt, readStop }).action

test('the claim: structured, legacy text, wrong number, anything else', () => {
  assert.equal(parseAgentOptOut({ status: 'paused', reason: 'agntei opt out: "STOP"' }).quote, 'STOP')
  assert.equal(parseAgentOptOut({ status: 'paused', reason: 'agntei opt out: seller wrote "leave me alone"' }).quote, 'leave me alone')
  assert.equal(parseAgentOptOut({ status: 'paused', reason: 'agntei opt out: "please stop texting me, I alrea' }).quote, 'please stop texting me, I alrea', 'cut at 240 characters')
  assert.equal(parseAgentOptOut({ status: 'paused', reason: 'agntei opt out: "do not contact, confirmed by local-operator (no seller message on record)"' }).quote, null)
  assert.equal(parseAgentOptOut({ status: 'paused', reason: 'agntei wrong number: "No"' }).kind, 'wrong_number')
  assert.deepEqual(parseAgentOptOut({ status: 'paused', reason: 'x', opt_out: { basis: 'seller_words', message_id: 'ABC' } }), { kind: 'opt_out', basis: 'seller_words', message_id: 'abc', quote: null })
  assert.equal(parseAgentOptOut({ status: 'paused', reason: 'Seller asked for time' }), null)
  assert.equal(parseAgentOptOut({ status: 'follow_up_due', reason: 'agntei opt out: "STOP"' }), null)
})

test('real stops and dismissals reported by the agent go on the stop list, English and Spanish', () => {
  for (const s of ['STOP', 'Stop texting me', 'Take me off your list', 'Leave me alone', 'Do not contact me again', 'Quit messaging this number', 'Remove my number please', 'Lose my number', 'Stop harassing me',
    'Fuck off', 'fuck off!!', 'Piss off', 'Get lost', 'Go away',
    'No me escriban más', 'Deje de mandarme mensajes', 'Déjeme en paz', 'Quíteme de su lista', 'Ya no me moleste', 'Que chingas le importa deja de estar chingando', 'Que chingas le importa dega de estar chingado la la madre', 'Borre mi número',
    'Vete a la verga', 'Váyase al carajo', 'Vete mucho a la chingada', 'Lárgate']) assert.equal(decide(legacy(s), msgs('Who is this?', s)), 'suppress', s)
})

test('what is not a stop is never a block, whatever the agent says', () => {
  for (const s of ['No', 'No 👎', 'Not for sale', 'No thank you', 'Not interested', 'Not trying to sale', 'No it is not.', "No thank you and I don't read Spanish", 'Send the contract on over', 'How did you get my personal information?',
    'Hi Ryan, yes Friday works. Thursday would be better but Friday also works.', 'Can you call me tomorrow?', 'Who is this?', 'I need to stop the foreclosure', 'You can text me after 5',
    'No me interesa', 'No está en venta', 'No, gracias', 'No vendo', 'Sí, el viernes está bien', '¿Quién es?', 'Mándeme el contrato', 'Ya la vendí']) {
    assert.equal(decide(legacy(s), msgs(s)), 'unconfirmed', s)
    assert.equal(decide(parseAgentOptOut({ status: 'paused', reason: 'x', opt_out: { basis: 'seller_words' } }), msgs(s)), 'unconfirmed', `structured: ${s}`)
  }
})

test('stop-like but not proof is held for a person: insults, an earlier dismissal, a quote that is not on the thread, a relayed confirmation', () => {
  for (const s of ['FU!', 'Fuck you', 'Chinga tu madre', 'hijo de puta']) assert.equal(decide(legacy(s), msgs(s)), 'hold', s)
  assert.equal(decide(legacy('Fuck off'), msgs('Fuck off', 'Sorry, bad day. What is your offer?')), 'hold')
  assert.equal(decide(legacy('stop texting me'), msgs('Who is this?')), 'hold')
  for (const s of ['Stop lowballing me', 'You can stop asking, 200k is my price', 'Ya basta de chingaderas']) assert.equal(decide(legacy(s), msgs(s)), 'hold', s)
  assert.equal(decide(parseAgentOptOut({ status: 'paused', reason: 'told us by phone', opt_out: { basis: 'person_confirmed' } }), msgs('Not for sale')), 'hold')
  assert.equal(decide(legacy('do not contact, confirmed by local-operator (no seller message on record)'), msgs('Send the contract on over')), 'unconfirmed', 'a name typed into the reason is not a confirmation')
})

test('a stored opt-out label with no stop words is held, never listed; a released one is left alone', () => {
  const lead = { message_body: 'Tengo una para vender, 5 bed 2 ba', detected_intent: 'opt_out', is_opt_out: true }
  const claim = parseAgentOptOut({ status: 'paused', reason: 'agntei opt out: LeadCommand refused contact by its eligibility rule (no reason stated; no seller words on record)' })
  assert.equal(decide(claim, msgs(lead)), 'hold')
  assert.equal(decide(legacy('Fuck off'), msgs({ message_body: 'Fuck off', detected_intent: 'opt_out' })), 'suppress', 'the label never weakens the words')
  assert.equal(decide(claim, msgs({ ...lead, metadata: { suppression_clearance: { type: 'operator' } } })), 'released')
})

test('the thread decides, not the quote: a stop the agent did not quote counts; a wrong number is blocked only when that person also said stop', () => {
  assert.equal(decide(legacy('No'), msgs('Stop texting me', 'No')), 'suppress')
  const wrong = parseAgentOptOut({ status: 'paused', reason: 'agntei wrong number: "wrong person"' })
  assert.equal(decide(wrong, msgs('Wrong number')), 'unconfirmed')
  assert.equal(decide(wrong, msgs('Número equivocado')), 'unconfirmed')
  assert.equal(decide(wrong, msgs('Fuck off')), 'unconfirmed')
  assert.equal(decide(wrong, msgs('Wrong number, stop texting me')), 'suppress')
})

test('an operator release stands: the released stop never blocks again, a later one does', () => {
  const clear = { message_body: 'STOP', metadata: { suppression_clearance: { type: 'operator' } } }
  assert.equal(decide(legacy('STOP'), msgs(clear, 'I do want an offer')), 'released')
  assert.equal(decide(legacy('STOP'), msgs('STOP', 'I do want an offer'), at(0)), 'released')
  assert.equal(decide(legacy('Stop texting me'), msgs(clear, 'I do want an offer', 'Stop texting me')), 'suppress')
})

// ── the write ───────────────────────────────────────────────────────────────
/** A small table store: filters are applied, writes are recorded, chosen tables can fail. */
function store({ inbound = [], list = [], holds = [], fail = {} } = {}) {
  const t = { sms_suppression_list: list, automation_suppressions: holds, message_events: inbound.map((m) => ({ thread_key: PHONE, direction: 'inbound', ...m })) }
  const writes = []
  const client = {
    from(name) {
      let filters = []; let out = null
      const done = () => {
        if (out) return out
        if (fail[name] === true || fail[name] === 'read') return { data: null, error: { message: 'connection reset' } }
        return { data: (t[name] || []).filter((r) => filters.every(([k, v]) => String(r[k]) === String(v))), error: null }
      }
      const q = { select: () => q, eq: (k, v) => { filters.push([k, v]); return q }, order: () => q, limit: () => q, in: () => q, is: () => q,
        maybeSingle: async () => { const r = done(); return { data: Array.isArray(r.data) ? r.data[0] ?? null : r.data, error: r.error } }, single: () => q.maybeSingle(),
        upsert: (row) => write(row), insert: (row) => write(row), then: (ok, no) => Promise.resolve(done()).then(ok, no) }
      const write = (row) => {
        writes.push({ name, row })
        if (fail[name] === true || fail[name] === 'write') out = { data: null, error: { message: 'fetch failed' } }
        else if (row.dedupe_key && (t[name] || []).some((r) => r.dedupe_key === row.dedupe_key)) out = { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } }
        else { (t[name] ||= []).push(row); out = { data: { id: 'w1' }, error: null } }
        return q
      }
      return q
    },
  }
  return { client, t, writes }
}
const deps = { write: { sleep: async () => {}, alert: async () => ({ ok: true }), appendLeadEvent: async () => ({ ok: true }) } }
const settle = (s, claim) => settleAgentOptOut({ supabase: s.client, threadKey: PHONE, claim }, deps)

test('a confirmed stop writes ONE active list row; again writes nothing; an active row is success', async () => {
  const s = store({ inbound: msgs('Stop texting me') })
  const r = await settle(s, legacy('Stop texting me'))
  assert.deepEqual([r.state, r.code, r.detail.suppressed], ['recorded', 'OPT_OUT_SUPPRESSED', true])
  const row = s.t.sms_suppression_list[0]
  assert.deepEqual([row.phone_e164, row.suppression_type, row.sender_phone_e164, row.is_active, row.source], [PHONE, 'opt_out', null, true, 'agntei_opt_out'])
  const n = s.writes.length
  assert.equal((await settle(s, legacy('Stop texting me'))).code, 'OPT_OUT_ALREADY_SUPPRESSED')
  assert.equal(s.writes.length, n)
})

test('a row for one of our numbers does not count as the whole stop', async () => {
  const s = store({ inbound: msgs('STOP'), list: [{ phone_e164: PHONE, sender_phone_e164: '+18135550199', is_active: true, suppression_type: 'opt_out' }] })
  assert.equal((await settle(s, legacy('STOP'))).code, 'OPT_OUT_SUPPRESSED')
})

test('a failed list write is never success: failed with the fallback block, thrown when nothing could be written or read', async () => {
  const a = store({ inbound: msgs('STOP'), fail: { sms_suppression_list: 'write' } })
  const r = await settle(a, legacy('STOP'))
  assert.deepEqual([r.state, r.code, r.detail.suppressed, r.detail.fallback_block], ['failed', 'OPT_OUT_LIST_WRITE_FAILED', false, true])
  assert.equal(a.t.automation_suppressions[0].status, 'active')
  await assert.rejects(settle(store({ inbound: msgs('STOP'), fail: { sms_suppression_list: 'write', automation_suppressions: true } }), legacy('STOP')), { code: 'OPT_OUT_NOT_WRITTEN' })
  await assert.rejects(settle(store({ fail: { message_events: true } }), legacy('STOP')), { code: 'OPT_OUT_READ_FAILED' })
  await assert.rejects(settle(store({ inbound: msgs('FU!'), fail: { automation_suppressions: true } }), legacy('FU!')), { code: 'OPT_OUT_NOT_WRITTEN' })
})

test('the hold: written, idempotent, and not re-applied after a person released it; an unconfirmed claim writes nothing', async () => {
  const s = store({ inbound: msgs('FU!') })
  const r = await settle(s, legacy('FU!'))
  assert.deepEqual([r.state, r.code, r.detail.suppressed], ['held', 'OPT_OUT_PRECAUTIONARY_HOLD', false])
  assert.equal(s.t.sms_suppression_list.length, 0)
  assert.equal((await settle(s, legacy('FU!'))).code, 'OPT_OUT_PRECAUTIONARY_HOLD')
  s.t.automation_suppressions[0].status = 'released'
  assert.equal((await settle(s, legacy('FU!'))).code, 'OPT_OUT_PREVIOUSLY_RELEASED')
  assert.equal(s.t.automation_suppressions.length, 1)
  const u = store({ inbound: msgs('Hi Ryan, yes Friday works.') })
  const x = await settle(u, legacy('Hi Ryan, yes Friday works.'))
  assert.deepEqual([x.state, x.code, x.detail.suppressed, u.writes.length], ['held', 'OPT_OUT_NOT_CONFIRMED', false, 0])
})

// ── the gateway half ────────────────────────────────────────────────────────
const policy = (input, row, held = null) => OHG_LOGIC.update_lead_status.policy({ input: { thread_id: 'thr', ...input }, resource: { id: 'thr', refs: { thread_key: PHONE, property_id: null } }, services: { t2: { thread: async () => row }, holdCheck: async () => held || { held: false } }, reads: {} })

test('the gateway hands off a stop on a thread that is already paused or stage-locked; everything else is refused as before', async () => {
  const stop = { status: 'paused', reason: 'agntei opt out: "STOP"' }
  for (const row of [{ operational_status: 'paused' }, { operational_status: 'paused', manual_stage_lock: true }]) {
    assert.equal((await policy(stop, row)).decision, 'allow', JSON.stringify(row))
    assert.equal((await policy({ status: 'paused', reason: 'x', opt_out: { basis: 'seller_words' } }, row)).decision, 'allow')
  }
  assert.equal((await policy({ status: 'paused', reason: 'waiting' }, { operational_status: 'paused' })).code, 'ALREADY_SET')
  assert.equal((await policy({ status: 'paused', reason: 'agntei wrong number: "No"' }, { operational_status: 'paused' })).code, 'ALREADY_SET')
  assert.equal((await policy({ status: 'paused', reason: 'waiting' }, { operational_status: null, manual_stage_lock: true })).code, 'STAGE_LOCKED')
  assert.equal((await policy({ status: 'snoozed', reason: 'x', opt_out: { basis: 'seller_words' } }, {})).code, 'OPT_OUT_REQUIRES_PAUSED')
  assert.match((await policy(stop, { operational_status: 'paused' }, { held: true, hold_type: 'operator_hold' })).code, /HOLD/, 'a hold still refuses')
})
