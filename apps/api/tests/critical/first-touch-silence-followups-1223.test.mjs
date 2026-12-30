// FIRST-TOUCH SILENCE FOLLOW-UPS (founder 2026-12-23 "Yes, turn them on"): sellers who never answered the campaign's
// touch 1 get the approved S1F follow-up, on the ownership-stage cadence of the ONE policy registry, through the
// follow-up lifecycle. Table tests over every exclusion, the planner pass in each mode, the lifecycle writer
// contract (kind, use case, due, language, anchor identity), the kill switch at materialization and at dispatch,
// and the no-repeat rule of the stage resolver.
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  evaluateFirstTouchCandidate, buildFirstTouchScheduleContext, runFirstTouchSilencePass, resolveFirstTouchMode, resolveHeldStates,
  resolveBackfillSince, firstTouchCadence, heldJurisdictionOf, campaignExclusionOf, firstTouchLive, recheckFirstTouchIntent, firstTouchAnchorOf,
  FIRST_TOUCH_KIND, FIRST_TOUCH_SILENCE_VERSION, resolveAnchorRenderContext, fillableTemplates, templatePlaceholders, renderPlanFor, greetingNameOf, greetingOf, touchAddressOf, personFirstName, ENTITY_WORD_RE, FIRST_TOUCH_MODE_KEY, FIRST_TOUCH_REPORT_KEY, FIRST_TOUCH_CURSOR_KEY, FIRST_TOUCH_FOLLOWUP_USE_CASE, CANDIDATES_RPC,
} from '../../src/lib/domain/followups/first-touch-silence.js'
import { materializeClaimedIntent, evaluateFollowUpIntentRowGate, createFollowUpLifecycleDeps, MATERIALIZE_CODES as M } from '../../src/lib/domain/followups/followup-lifecycle.js'
import { resolveFollowUpPlan, scheduleFollowUp, STAGE_NO_REPLY_FOLLOWUP_INTENT } from '../../src/lib/domain/seller-flow/seller-followup-scheduler.js'
import { resolveDeferredQueueMessage } from '../../src/lib/domain/queue/resolve-deferred-queue-message.js'
import { NEVER_AUTOPILOT_CAMPAIGN_IDS } from '../../src/lib/domain/campaigns/campaign-autopilot-policy.js'
import { isSilenceOnlyUseCase } from '../../src/lib/domain/seller-flow/followup-policy-registry.js'
import { selectSafeAutoReplyTemplate } from '../../src/lib/domain/seller-flow/apply-inbound-automation-decision.js'

const NOW = new Date('2026-12-23T18:00:00.000Z')
const SINCE = '2026-10-02T00:00:00.000Z'
const POLICY = { excluded_campaign_ids: ['a99fe089-6fe5-4123-a78b-5f7319fee690'], excluded_flags: ['vacant'] }
const LANGS = ['English', 'Spanish']
const cand = (o = {}) => ({
  anchor_id: '22222222-2222-4222-8222-222222222222', thread_key: '+13125550101', anchor_kind: 'touch_1', anchor_type: 'outbound', anchor_use_case: 'ownership_check',
  delivered_at: '2026-12-10T16:00:00.000Z', sent_at: '2026-12-10T15:59:50.000Z', provider_message_id: 'SM1', campaign_id: 'cbc2a5d3-b4d4-4297-a168-1ac69e643ee0',
  campaign_name: 'SFR - Minneapolis, Houston', campaign_status: 'completed', campaign_metadata: {}, language: 'English', property_state: 'IL', mailing_state: 'IL',
  from_phone_number: '+13125550199', textgrid_number_id: 'tg1', property_id: 'p1', master_owner_id: 'm1', seller_first_name: 'Dana', property_address: '12 Oak St',
  agent_name: 'Helen', timezone: 'America/Chicago', market: 'Chicago, IL', prior_followups: 0, any_inbound: false, newer_outbound: false, on_suppression_list: false,
  automation_suppressed: false, thread_found: true, is_suppressed: false, contactability_status: '', disposition: '', lifecycle_stage: '', thread_status: '',
  archived: false, legal_hold: false, automation_hold: false, agent_assigned: false, supervisor_locked: false, sender_status: 'active', sender_health: 'unverified',
  sender_found: true, planned_for_anchor: false, closed_for_anchor: 0, property_sold: false, thread_campaigns: [], ...o,
})
// the approved S1F copy as production holds it (EN 511101–511104, ES es-1..es-3)
const S1F = [
  ['511101', 'English', '{{seller_first_name}}, just following up on my earlier text about {{property_address}} in {{property_city}}, are you the owner there?'],
  ['511102', 'English', '{{seller_first_name}}, just circling back on {{property_address}}, are you the owner there?'],
  ['511103', 'English', "Hey {{seller_first_name}}, it's {{agent_name}} checking back on {{property_address}}. Do you still own it?"],
  ['511104', 'English', 'Hey {{seller_first_name}}, this is {{agent_name}} again. Following up on {{property_address}}, are you the owner?'],
  ['lc-ownership-check-follow-up-es-1', 'Spanish', 'Hola {{seller_first_name}}, soy {{agent_name}} otra vez. ¿Es usted el dueño de {{property_address}}?'],
  ['lc-ownership-check-follow-up-es-2', 'Spanish', 'Hola {{seller_first_name}}, soy {{agent_name}}. Solo le doy seguimiento a mi mensaje sobre {{property_address}}. ¿Sigue siendo usted el dueño?'],
  ['lc-ownership-check-follow-up-es-3', 'Spanish', 'Hola {{seller_first_name}}, le escribo otra vez sobre {{property_address}}. ¿Es usted el propietario?'],
].map(([template_id, language, template_body]) => ({ template_id, language, template_body, use_case: 'ownership_check_follow_up', is_active: true, safe_for_auto_reply: true, quarantine_state: 'active', property_type_scope: 'Follow-Up' }))
const evalOf = (o = {}, opts = {}) => evaluateFirstTouchCandidate(cand(o), { now: NOW, policy: POLICY, approvedLanguages: LANGS, backfillSince: SINCE, ...opts })

test('switches fail closed: mode off unless dry_run | live; held states default FL; [] lifts; backfill instant parsed or null', () => {
  for (const raw of [undefined, null, '', 'on', 'true', 'LIVE!']) assert.equal(resolveFirstTouchMode(raw), 'off')
  assert.equal(resolveFirstTouchMode(' Live '), 'live')
  assert.equal(resolveFirstTouchMode('dry-run'), 'dry_run')
  for (const raw of [undefined, null, '', 'garbage', '{"a":1}', '["FL","Florida"]']) assert.deepEqual(resolveHeldStates(raw), ['FL'])
  assert.deepEqual(resolveHeldStates('[]'), [])
  assert.deepEqual(resolveHeldStates('["fl","tx"]'), ['FL', 'TX'])
  assert.equal(resolveBackfillSince('nope'), null)
  assert.equal(resolveBackfillSince('2026-10-02'), '2026-10-02T00:00:00.000Z')
})

test('cadence comes from THE registry (ownership_confirmation): 72 h after the delivered touch, at most 3 follow-ups', () => {
  const c = firstTouchCadence()
  assert.deepEqual(c, { enabled: true, delay_hours: 72, max_followups: 3 })
  const v = evalOf()
  assert.equal(v.eligible, true)
  assert.equal(v.plan.due_at, '2026-12-13T16:00:00.000Z')
  assert.equal(v.plan.due_now, true)
  assert.equal(v.plan.step_label, 'fu1')
  const fresh = evalOf({ delivered_at: '2026-12-22T16:00:00.000Z' })
  assert.equal(fresh.eligible, true)
  assert.equal(fresh.plan.due_now, false, 'a touch delivered < 72 h ago is planned for later, never sent early')
  assert.equal(evalOf({ prior_followups: 2, anchor_kind: 'first_touch_followup' }).plan.step_label, 'fu3')
  assert.equal(evalOf({ prior_followups: 3, anchor_kind: 'first_touch_followup' }).reason, 'chain_complete')
})

test('every exclusion is a named reason (EN / ES alike); nothing excluded is ever eligible', () => {
  const table = [
    [{ any_inbound: true }, 'seller_replied'],
    [{ newer_outbound: true }, 'newer_outbound'],
    [{ on_suppression_list: true }, 'phone_suppressed'],
    [{ automation_suppressed: true }, 'automation_suppressed'],
    [{ is_suppressed: true }, 'thread_suppressed'],
    [{ contactability_status: 'opted_out' }, 'contact_blocked:opted_out'],
    [{ contactability_status: 'invalid_number' }, 'contact_blocked:invalid_number'],
    [{ contactability_status: 'wrong_number' }, 'contact_blocked:wrong_number'],
    [{ disposition: 'wrong_number' }, 'disposition_closed:wrong_number'],
    [{ disposition: 'opt_out' }, 'disposition_closed:opt_out'],
    [{ disposition: 'not_owner' }, 'disposition_closed:not_owner'],
    [{ disposition: 'sold' }, 'disposition_closed:sold'],
    [{ disposition: 'declined_unverified' }, 'disposition_closed:declined_unverified'],
    [{ lifecycle_stage: 'dead' }, 'terminal_stage:dead'],
    [{ thread_status: 'dnc' }, 'thread_terminal:dnc'],
    [{ legal_hold: true }, 'legal_hold'],
    [{ property_sold: true }, 'property_sold'],
    [{ thread_campaigns: [{ id: 'a99fe089-6fe5-4123-a78b-5f7319fee690', name: 'x', metadata: {} }] }, 'thread_campaign_excluded'],
    [{ thread_campaigns: [{ id: 'cbc2a5d3-b4d4-4297-a168-1ac69e643ee0', name: 'SFR' }, { id: '8852771a-7738-4be3-bac8-abfb3846089b', name: 'Entity Graph · flags: Vacant Home' }] }, 'thread_campaign_excluded_flag:vacant'],
    [{ archived: true }, 'thread_archived'],
    [{ automation_hold: true }, 'automation_hold'],
    [{ agent_assigned: true }, 'agntei_agent_owned'],
    [{ supervisor_locked: true }, 'supervisor_locked'],
    [{ campaign_id: 'a99fe089-6fe5-4123-a78b-5f7319fee690' }, 'campaign_excluded'],
    [{ campaign_id: '8852771a-7738-4be3-bac8-abfb3846089b', campaign_name: 'Entity Graph · Properties · flags: Vacant Home · sms_eligible +1' }, 'campaign_excluded_flag:vacant'],
    [{ property_state: 'FL' }, 'held_jurisdiction:FL'],
    [{ mailing_state: 'FL' }, 'held_jurisdiction:FL'],
    [{ thread_key: '+13055550101' }, 'held_jurisdiction:FL'],
    [{ thread_key: '+19045550101' }, 'held_jurisdiction:FL'],
    [{ planned_for_anchor: true }, 'already_planned'],
    [{ delivered_at: null, sent_at: null }, 'anchor_delivered_at_missing'],
    [{ delivered_at: '2026-09-30T16:00:00.000Z' }, 'before_backfill_since'],
    [{ language: '' }, 'language_unknown'],
    [{ language: 'Vietnamese' }, 'language_no_approved_copy:Vietnamese'],
    [{ sender_found: false }, 'sender_unknown'],
    [{ sender_health: 'cooling' }, 'sender_unhealthy:cooling'],
    [{ sender_status: 'paused' }, 'sender_unhealthy:paused'],
    [{ anchor_kind: 'manual_reply' }, 'anchor_not_first_touch'],
  ]
  for (const [o, reason] of table) {
    for (const language of ['English', 'Spanish']) {
      const v = evalOf({ language, ...o })
      assert.equal(v.eligible, false, JSON.stringify(o))
      assert.equal(v.reason, reason, JSON.stringify(o))
    }
  }
  assert.equal(evalOf({ language: 'Spanish' }).eligible, true)
  assert.equal(evalOf({ language: 'Spanish' }, { approvedLanguages: ['English'] }).reason, 'language_no_approved_copy:Spanish', 'Spanish waits for approved Spanish S1F copy')
  assert.equal(evalOf({}, { backfillSince: null }).reason, 'backfill_since_missing')
  assert.equal(evalOf({ property_state: 'FL' }, { heldStates: [] }).eligible, true, 'an explicit [] lifts the hold')
  assert.equal(evalOf({ delivered_at: '2026-09-30T16:00:00.000Z', anchor_kind: 'first_touch_followup', prior_followups: 1 }).eligible, true, 'the backfill instant bounds touch-1 anchors, never a chain already started')
  assert.equal(evalOf({ campaign_id: NEVER_AUTOPILOT_CAMPAIGN_IDS[0] }, { policy: { excluded_campaign_ids: [], excluded_flags: [] } }).reason, 'campaign_excluded', 'the never-autopilot list holds even with an empty policy')
  assert.equal(heldJurisdictionOf(cand({ thread_key: '+16125550101' })), null)
  assert.equal(campaignExclusionOf(cand({ campaign_id: null }), POLICY), null)
})

test('the writer contract: one lifecycle intent per anchor, kind first_touch_silence, S1F use case, due = delivered + 72 h, the anchor language and render context', async () => {
  const v = evalOf({ language: 'Spanish' })
  const RENDER = { context: { seller_first_name: 'Dana', agent_name: 'Helen', property_address: '12 Oak St', property_city: null }, templates: [{ template_id: 'lc-ownership-check-follow-up-es-1' }] }
  const ctx = buildFirstTouchScheduleContext(cand({ language: 'Spanish' }), v.plan, RENDER)
  assert.equal(ctx.followup_kind, FIRST_TOUCH_KIND)
  assert.equal(ctx.followup_use_case, FIRST_TOUCH_FOLLOWUP_USE_CASE)
  assert.equal(ctx.followup_dedupe_scope, 'first_touch:22222222-2222-4222-8222-222222222222')
  assert.equal(ctx.language, 'Spanish')
  const plan = resolveFollowUpPlan(STAGE_NO_REPLY_FOLLOWUP_INTENT, { stage: ctx.stage, stage_no_reply_hours: ctx.stage_no_reply_hours, anchor_at: ctx.followup_anchor_at })
  assert.equal(plan.scheduled_for, '2026-12-13T16:00:00.000Z')

  const rpcs = []
  const sb = chainSupabase({ system_control: { followup_execution_mode: 'live' } }, { onRpc: (fn, args) => { rpcs.push({ fn, args }); return { ok: true, replay: false, intent: { id: 'i1', state: 'planned', due_at: args.p.due_at } } } })
  const r = await scheduleFollowUp(STAGE_NO_REPLY_FOLLOWUP_INTENT, '+13125550101', ctx, sb)
  assert.equal(r.ok, true)
  assert.equal(r.lifecycle, true)
  const p = rpcs.find((x) => x.fn === 'followup_intent_plan').args.p
  assert.equal(p.kind, FIRST_TOUCH_KIND)
  assert.equal(p.intent, 'stage_no_reply')
  assert.equal(p.use_case, FIRST_TOUCH_FOLLOWUP_USE_CASE)
  assert.equal(p.due_at, '2026-12-13T16:00:00.000Z')
  assert.equal(p.row_spec.language, 'Spanish')
  assert.equal(p.row_spec.seller_first_name, 'Dana')
  assert.equal(p.row_spec.from_phone_number, '+13125550199')
  assert.equal(p.row_spec.metadata.first_touch_silence.anchor_queue_row_id, '22222222-2222-4222-8222-222222222222')
  assert.equal(p.row_spec.touch_number, undefined, 'never a campaign touch')
  assert.equal(p.row_spec.campaign_id, undefined, 'never bound to the (completed) campaign')
  const again = buildFirstTouchScheduleContext(cand({ language: 'Spanish' }), v.plan, RENDER)
  assert.equal(again.followup_dedupe_scope, ctx.followup_dedupe_scope, 'a replayed pass is the same intent key')
  assert.equal(buildFirstTouchScheduleContext(cand({ closed_for_anchor: 1 }), v.plan).followup_dedupe_scope, 'first_touch:22222222-2222-4222-8222-222222222222:r1', 'after an intent closed unsent, a new plan is a new key')
  assert.equal(firstTouchAnchorOf({ row_spec: p.row_spec }), '22222222-2222-4222-8222-222222222222')
})

test('planner pass: off reads nothing else; dry_run counts and never plans; live needs the lifecycle; live plans only the eligible; a completed pass writes the report', async () => {
  const rows = [cand(), cand({ thread_key: '+13125550102', anchor_id: 'a2', any_inbound: true }), cand({ thread_key: '+13125550103', anchor_id: 'a3', agent_assigned: true }), cand({ thread_key: '+13125550104', anchor_id: 'a4', language: 'Spanish' })]
  const off = chainSupabase({ system_control: {} }, { onRpc: () => { throw new Error('must not read candidates') } })
  assert.equal((await runFirstTouchSilencePass({ supabase: off, now: NOW })).code, 'FIRST_TOUCH_OFF')

  const scheduled = []
  const scheduleImpl = async (thread_key, ctx) => { scheduled.push({ thread_key, ctx }); return { ok: true, followup_created: true } }
  const writes = []
  const writeValues = async (pairs) => { writes.push(pairs) }
  const base = { followup_first_touch_backfill_since: SINCE }
  const anchorRows = rows.map((r) => ({ id: r.anchor_id, seller_first_name: 'Dana', agent_name: 'Helen', property_address: '12 Oak St', message_body: 'Hi Dana, this is Helen. Do you still own 12 Oak St?', metadata: {} }))
  const dry = chainSupabase({ system_control: { ...base, [FIRST_TOUCH_MODE_KEY]: 'dry_run' }, sms_templates: S1F, campaign_autopilot_policy: [POLICY], send_queue: anchorRows }, { onRpc: (fn) => { assert.equal(fn, CANDIDATES_RPC); return rows } })
  const d = await runFirstTouchSilencePass({ supabase: dry, now: NOW, scheduleImpl, writeValues })
  assert.equal(d.code, 'FIRST_TOUCH_PASS_COMPLETE')
  assert.equal(scheduled.length, 0, 'dry_run never plans')
  const report = writes.at(-1)[FIRST_TOUCH_REPORT_KEY]
  assert.equal(report.mode, 'dry_run')
  assert.equal(report.examined, 4)
  assert.equal(report.eligible, 2)
  assert.deepEqual(report.eligible_by_language, { English: 1, Spanish: 1 })
  assert.equal(report.reasons.seller_replied, 1)
  assert.equal(report.reasons.agntei_agent_owned, 1)
  assert.deepEqual(writes.at(-1)[FIRST_TOUCH_CURSOR_KEY], { mode: 'dry_run', after: '', pass_started_at: '' })

  const missing = chainSupabase({ system_control: { [FIRST_TOUCH_MODE_KEY]: 'live' } }, { onRpc: () => rows })
  assert.equal((await runFirstTouchSilencePass({ supabase: missing, now: NOW, scheduleImpl, writeValues })).code, 'FIRST_TOUCH_BACKFILL_SINCE_MISSING')

  const live = chainSupabase({ system_control: { ...base, [FIRST_TOUCH_MODE_KEY]: 'live' }, sms_templates: S1F, campaign_autopilot_policy: [POLICY], send_queue: anchorRows }, { onRpc: () => rows })
  assert.equal((await runFirstTouchSilencePass({ supabase: live, now: NOW, scheduleImpl, writeValues, lifecycleLiveImpl: async () => false })).code, 'FIRST_TOUCH_LIFECYCLE_NOT_LIVE')
  assert.equal(scheduled.length, 0)
  const l = await runFirstTouchSilencePass({ supabase: live, now: NOW, scheduleImpl, writeValues, lifecycleLiveImpl: async () => true })
  assert.equal(l.code, 'FIRST_TOUCH_PASS_COMPLETE')
  assert.deepEqual(scheduled.map((s) => s.thread_key).sort(), ['+13125550101', '+13125550104'])
  assert.equal(writes.at(-1)[FIRST_TOUCH_REPORT_KEY].planned, 2)

  // a full page is a partial pass: the cursor advances to the page's last thread, nothing is reported yet
  writes.length = 0
  const p = await runFirstTouchSilencePass({ supabase: dry, now: NOW, scheduleImpl, writeValues, pageSize: 4 })
  assert.equal(p.code, 'FIRST_TOUCH_PAGE_DONE')
  assert.equal(writes.at(-1)[FIRST_TOUCH_CURSOR_KEY].after, '+13125550104')
  assert.equal(writes.at(-1)[FIRST_TOUCH_REPORT_KEY], undefined)

  // unreadable exclusions fail closed
  const broken = chainSupabase({ system_control: { ...base, [FIRST_TOUCH_MODE_KEY]: 'live' }, sms_templates: S1F }, { onRpc: () => rows, failTables: ['campaign_autopilot_policy'] })
  assert.equal((await runFirstTouchSilencePass({ supabase: broken, now: NOW, scheduleImpl, writeValues, lifecycleLiveImpl: async () => true })).code, 'FIRST_TOUCH_CONFIG_UNREADABLE')
})

test('planner time budget (incident 2026-12-23): it stops inside a page, saves the last thread it examined, and the next pass goes on from there until all are planned', async () => {
  const all = Array.from({ length: 9 }, (_, i) => cand({ thread_key: `+1312555010${i}`, anchor_id: `a${i}` }))
  const anchorRows = all.map((r) => ({ id: r.anchor_id, seller_first_name: 'Dana', agent_name: 'Helen', property_address: '12 Oak St', message_body: 'Hi Dana, this is Helen. Do you still own 12 Oak St?', metadata: {} }))
  const control = { followup_first_touch_backfill_since: SINCE, [FIRST_TOUCH_MODE_KEY]: 'live' }
  const db = chainSupabase({ system_control: control, sms_templates: S1F, campaign_autopilot_policy: [POLICY], send_queue: anchorRows }, { onRpc: (fn, args) => all.filter((r) => r.thread_key > (args.p_after_thread_key || '')) })
  let clock = 0
  const planned = []
  const pass = () => runFirstTouchSilencePass({
    supabase: db, now: NOW, nowMs: () => clock, time_budget_ms: 4000, lifecycleLiveImpl: async () => true,
    scheduleImpl: async (thread_key) => { clock += 1000; planned.push(thread_key); return { ok: true, followup_created: true } },
    writeValues: async (pairs) => { Object.assign(control, pairs) },
  })
  assert.equal((await pass()).code, 'FIRST_TOUCH_PAGE_PARTIAL')
  assert.equal(control[FIRST_TOUCH_CURSOR_KEY].after, '+13125550103')
  assert.equal(control[FIRST_TOUCH_REPORT_KEY], undefined)
  assert.equal((await pass()).code, 'FIRST_TOUCH_PAGE_PARTIAL')
  assert.equal((await pass()).code, 'FIRST_TOUCH_PASS_COMPLETE')
  assert.deepEqual(planned, all.map((r) => r.thread_key), 'each thread once, none skipped')
  assert.equal(control[FIRST_TOUCH_REPORT_KEY].examined, 9)
})

test('lifecycle switched off in the middle of a page (production 2026-12-24 01:36Z): nothing goes into send_queue directly, planning stops, the cursor stays', async () => {
  const rows = [cand(), cand({ thread_key: '+13125550102', anchor_id: 'a2' })]
  const anchorRows = rows.map((r) => ({ id: r.anchor_id, seller_first_name: 'Dana', agent_name: 'Helen', property_address: '12 Oak St', message_body: 'Hi Dana, this is Helen. Do you still own 12 Oak St?', metadata: {} }))
  const db = chainSupabase({ system_control: { followup_first_touch_backfill_since: SINCE, [FIRST_TOUCH_MODE_KEY]: 'live', followup_execution_mode: 'off' }, sms_templates: S1F, campaign_autopilot_policy: [POLICY], send_queue: anchorRows }, { onRpc: () => rows })
  const inserted = []
  const client = { ...db, from: (table) => {
    const c = db.from(table)
    c.or = () => ({ ...c, then: (res, rej) => Promise.resolve({ data: [], error: null }).then(res, rej) }) // no opt-out history for these phones
    for (const op of ['insert', 'upsert']) c[op] = (values) => { inserted.push({ table, values }); const done = { data: { id: 'new-row' }, error: null }; const q = { select: () => q, maybeSingle: async () => done, single: async () => done, then: (res, rej) => Promise.resolve(done).then(res, rej) }; return q }
    return c
  } }
  const writes = []
  // the page starts while the lifecycle is live; the scheduler's own read (the real one) says off
  const r = await runFirstTouchSilencePass({ supabase: client, now: NOW, lifecycleLiveImpl: async () => true, writeValues: async (pairs) => { writes.push(pairs) } })
  assert.equal(r.code, 'FIRST_TOUCH_LIFECYCLE_NOT_LIVE')
  assert.equal(r.page.examined, 1)
  assert.equal(r.page.planned, 0)
  assert.deepEqual(inserted, [])
  assert.deepEqual(writes, [])
})

test('kill switch: with followup_first_touch_mode off a first-touch intent is never materialized (no attempt spent) and its row is cancelled at dispatch; other kinds are untouched', async () => {
  const transitions = []
  const enqueued = []
  const mk = (ftMode) => ({
    now: () => '2026-12-23T18:00:00.000Z',
    readSwitch: async (k) => (k === 'followup_execution_mode' ? 'live' : k === FIRST_TOUCH_MODE_KEY ? ftMode : null),
    transition: async (t) => { transitions.push(t); return { ok: true } },
    loadThread: async () => ({ is_suppressed: false, last_inbound_at: null }),
    holdCheck: async () => ({ held: false }), guard: async () => ({ blocked: false }), alreadySent: async () => false, languageFor: async () => 'English',
    enqueue: async (row) => { enqueued.push(row); return { ok: true } },
  })
  const intent = { id: '33333333-3333-4333-8333-333333333333', kind: FIRST_TOUCH_KIND, thread_key: '+13125550101', state: 'materializing', lease_token: 't', attempts: 1, due_at: '2026-12-13T16:00:00.000Z', created_at: '2026-12-23T17:00:00.000Z', row_spec: { to_phone_number: '+13125550101', language: 'English', metadata: { intent: 'stage_no_reply', followup_use_case: FIRST_TOUCH_FOLLOWUP_USE_CASE } } }
  for (const ftMode of [null, 'off', 'dry_run']) {
    transitions.length = 0
    const r = await materializeClaimedIntent(intent, mk(ftMode))
    assert.equal(r.code, M.RETRY)
    assert.equal(transitions[0].reason, 'deferred:first_touch_off')
    assert.equal(transitions[0].refund, true)
  }
  assert.equal(enqueued.length, 0)
  assert.equal(await firstTouchLive({ readSwitch: async () => { throw new Error('unreadable') } }), false)

  const gateDeps = (ftMode, kind = FIRST_TOUCH_KIND) => ({
    now: () => '2026-12-23T18:00:00.000Z',
    firstTouchRecheck: async () => ({ ok: true }),
    readSwitch: async (k) => (k === FIRST_TOUCH_MODE_KEY ? ftMode : null),
    loadIntent: async () => ({ id: 'i1', kind, state: 'ready', send_queue_id: 'q1', thread_key: '+13125550101', created_at: '2026-12-23T17:00:00.000Z' }),
    loadThread: async () => ({ last_inbound_at: null }),
    sentTexts: async () => [],
  })
  const row = { id: 'q1', message_body: 'Hey Dana, this is Helen again. Following up on 12 Oak St, are you the owner?', to_phone_number: '+13125550101', metadata: { followup_intent_id: 'i1' } }
  const off = await evaluateFollowUpIntentRowGate(row, gateDeps('off'))
  assert.equal(off.action, 'cancel', 'off cancels the unsent row (the intent closes): nothing waits past the 24 h re-authorization')
  assert.equal(off.reason, 'first_touch_off')
  assert.equal((await evaluateFollowUpIntentRowGate(row, gateDeps('live'))).action, 'proceed')
  assert.equal((await evaluateFollowUpIntentRowGate(row, gateDeps('off', 'not_interested_nurture'))).action, 'proceed', 'other follow-up kinds ignore this switch')
})

test('stage no-reply copy never repeats a template this seller already received (FU2 / FU3 use a different S1F template)', async () => {
  const templates = [
    { template_id: '511103', use_case: FIRST_TOUCH_FOLLOWUP_USE_CASE, language: 'English', is_active: true, safe_for_auto_reply: true, template_body: "Hey {{seller_first_name}}, it's {{agent_name}} checking back on {{property_address}}. Do you still own it?" },
    { template_id: '511104', use_case: FIRST_TOUCH_FOLLOWUP_USE_CASE, language: 'English', is_active: true, safe_for_auto_reply: true, template_body: 'Hey {{seller_first_name}}, this is {{agent_name}} again. Following up on {{property_address}}, are you the owner?' },
  ]
  const sb = (sent) => ({
    from(table) {
      const rows = table === 'sms_templates' ? templates : table === 'send_queue' ? sent.map((template_id) => ({ template_id, queue_status: 'delivered' })) : []
      const chain = { select: () => chain, eq: () => chain, in: () => chain, order: () => chain, maybeSingle: async () => ({ data: null, error: null }), limit: async () => ({ data: rows, error: null }) }
      return chain
    },
  })
  const row = { id: null, thread_key: '+13125550101', to_phone_number: '+13125550101', use_case_template: FIRST_TOUCH_FOLLOWUP_USE_CASE, language: 'English', seller_first_name: 'Dana', property_address: '12 Oak St', agent_name: 'Helen', message_body: '', metadata: { deferred_message_resolution: true, intent: 'stage_no_reply', followup_use_case: FIRST_TOUCH_FOLLOWUP_USE_CASE } }
  const first = await resolveDeferredQueueMessage(row, { supabase: sb([]) })
  assert.equal(first.resolved, true)
  const second = await resolveDeferredQueueMessage(row, { supabase: sb([first.template_id]) })
  assert.equal(second.resolved, true)
  assert.notEqual(second.template_id, first.template_id)
  const none = await resolveDeferredQueueMessage(row, { supabase: sb(['511103', '511104']) })
  assert.equal(none.resolved, false, 'every approved variant already sent: no follow-up rather than a repeat')
})

// ── a chainable in-memory Supabase (tables: arrays or { key: value } for system_control) ──
function chainSupabase(tables = {}, { onRpc = () => null, failTables = [] } = {}) {
  return {
    rpc: async (fn, args) => {
      try { return { data: await onRpc(fn, args), error: null } } catch (error) { throw error }
    },
    from(table) {
      const filters = {}
      const rowsOf = () => {
        if (failTables.includes(table)) return { data: null, error: { message: `${table} unreadable` } }
        if (table === 'system_control') {
          const kv = tables.system_control || {}
          const key = filters.key
          return { data: key in kv ? { value: kv[key] } : null, error: null }
        }
        const t = tables[table]
        return { data: Array.isArray(t) ? t : [], error: null }
      }
      const chain = {
        select: () => chain, eq: (c, v) => { filters[c] = v; return chain }, in: () => chain, or: () => chain, gte: () => chain, lte: () => chain, gt: () => chain,
        order: () => chain, limit: async () => rowsOf(), maybeSingle: async () => {
          const r = rowsOf()
          return { data: Array.isArray(r.data) ? r.data[0] || null : r.data, error: r.error }
        },
        upsert: async () => ({ error: null }), insert: async () => ({ error: null }), update: () => chain,
        then: (res, rej) => Promise.resolve(rowsOf()).then(res, rej),
      }
      return chain
    },
  }
}

// ── review round 1 (11aeaf5f): the re-check on the intent's own anchor, the claim exclusion ──
const ANCHOR = '22222222-2222-4222-8222-222222222222'
const ftIntent = (o = {}) => ({ id: '44444444-4444-4444-8444-444444444444', kind: FIRST_TOUCH_KIND, thread_key: '+13125550101', property_id: 'p1', master_owner_id: 'm1', state: 'materializing', lease_token: 't', attempts: 1, materialize_seq: 1,
  due_at: '2026-12-13T16:00:00.000Z', created_at: '2026-12-23T17:00:00.000Z',
  row_spec: { to_phone_number: '+13125550101', from_phone_number: '+13125550199', language: 'English', seller_first_name: 'Dana', use_case_template: FIRST_TOUCH_FOLLOWUP_USE_CASE, metadata: { intent: 'stage_no_reply', followup_use_case: FIRST_TOUCH_FOLLOWUP_USE_CASE, first_touch_silence: { anchor_queue_row_id: ANCHOR, version: FIRST_TOUCH_SILENCE_VERSION } } }, ...o })
// the DB as the re-check sees it: config rows + the reader's ONE row for the thread (after planning: o changes it)
const recheckDb = (o = {}, { rpcError = false, rows = null, held = undefined } = {}) => chainSupabase({
  system_control: { [FIRST_TOUCH_MODE_KEY]: 'live', followup_execution_mode: 'live', followup_first_touch_backfill_since: SINCE, ...(held === undefined ? {} : { followup_first_touch_held_states: held }) },
  sms_templates: S1F, campaign_autopilot_policy: [POLICY],
}, { onRpc: (fn, args) => {
  if (rpcError) throw new Error('reader down')
  assert.equal(fn, CANDIDATES_RPC)
  assert.equal(args.p_thread_key, '+13125550101', 'the re-check reads the intent\'s own thread')
  return rows || [cand({ planned_for_anchor: true, prior_followups: 0, ...o })]
} })

test('re-check: the planner\'s reader + evaluator on the intent\'s own anchor (planned marker / chain step ignored); everything that appeared after planning stops it', async () => {
  assert.deepEqual(await recheckFirstTouchIntent(ftIntent(), { supabase: recheckDb(), now: NOW }), { ok: true }, 'its own planned marker never blocks it')
  assert.deepEqual(await recheckFirstTouchIntent(ftIntent(), { supabase: recheckDb({ prior_followups: 3, anchor_kind: 'first_touch_followup' }), now: NOW }), { ok: true }, 'the chain step is the intent\'s own')
  const cases = [
    [{ agent_assigned: true }, 'agntei_agent_owned', false],
    [{ newer_outbound: true }, 'newer_outbound', true],
    [{ any_inbound: true }, 'seller_replied', true],
    [{ supervisor_locked: true }, 'supervisor_locked', false],
    [{ automation_hold: true }, 'automation_hold', false],
    [{ property_state: 'FL' }, 'held_jurisdiction:FL', false],
    [{ campaign_id: 'a99fe089-6fe5-4123-a78b-5f7319fee690' }, 'campaign_excluded', false],
    [{ property_sold: true }, 'property_sold', false],
    [{ on_suppression_list: true }, 'phone_suppressed', false],
  ]
  for (const [o, reason, superseded] of cases) {
    const r = await recheckFirstTouchIntent(ftIntent(), { supabase: recheckDb(o), now: NOW })
    assert.equal(r.ok, false, reason)
    assert.equal(r.reason, reason)
    assert.equal(r.superseded === true, superseded, reason)
  }
  const tx = await recheckFirstTouchIntent(ftIntent(), { supabase: recheckDb({ thread_key: '+13125550101' }, { held: '["TX"]' }), now: NOW })
  assert.equal(tx.ok, true, 'the held-state list is re-read')
  assert.equal((await recheckFirstTouchIntent(ftIntent(), { supabase: recheckDb({}, { held: '["IL"]' }), now: NOW })).reason, 'held_jurisdiction:IL', 'a state held after planning stops it')
  const changed = await recheckFirstTouchIntent(ftIntent(), { supabase: recheckDb({ anchor_id: '55555555-5555-4555-8555-555555555555' }), now: NOW })
  assert.deepEqual([changed.ok, changed.reason, changed.superseded], [false, 'first_touch_anchor_changed', true])
  assert.equal((await recheckFirstTouchIntent(ftIntent(), { supabase: recheckDb({}, { rows: [] }), now: NOW })).reason, 'first_touch_anchor_missing')
  const down = await recheckFirstTouchIntent(ftIntent(), { supabase: recheckDb({}, { rpcError: true }), now: NOW })
  assert.deepEqual([down.ok, down.transient], [false, true])
  assert.equal((await recheckFirstTouchIntent(ftIntent({ row_spec: {} }), { supabase: recheckDb(), now: NOW })).reason, 'first_touch_anchor_unknown')
})

const liveMatDeps = (supabase, calls) => ({
  supabase,
  now: () => '2026-12-23T18:00:00.000Z',
  readSwitch: async (k) => (k === 'followup_execution_mode' || k === FIRST_TOUCH_MODE_KEY ? 'live' : null),
  transition: async (t) => { calls.transitions.push(t); return { ok: true } },
  loadThread: async () => ({ is_suppressed: false, last_inbound_at: null }),
  holdCheck: async () => ({ held: false }), guard: async () => ({ blocked: false }), alreadySent: async () => false, languageFor: async () => 'English',
  templateCandidates: () => [FIRST_TOUCH_FOLLOWUP_USE_CASE], templatesAvailable: async () => true,
  render: async () => ({ ok: true, resolved: true, message_body: 'Hey Dana, this is Helen again. Following up on 12 Oak St, are you the owner?', template_id: '511104', use_case: FIRST_TOUCH_FOLLOWUP_USE_CASE, language: 'English' }),
  threadSentRows: async () => [], senderStatus: async () => 'active', propertyGeography: async () => ({ state: 'IL', zip: '60601' }), recipientZones: () => ['America/Chicago'],
  lawful: () => ({ lawful: true, next_permitted_at: null }), otherTexts: async () => [], validate: () => ({ ok: true }),
  enqueue: async (row) => { calls.enqueued.push(row); return { ok: true, queue_row_id: 'q1' } },
})

test('materializer: an AGNTEI assignment, an agent / manual text, a held state or a campaign exclusion after planning ⇒ no row (not executable / superseded); a read error retries; clean ⇒ the row', async () => {
  for (const [o, to] of [[{ agent_assigned: true }, 'not_executable'], [{ newer_outbound: true }, 'superseded'], [{ property_state: 'FL' }, 'not_executable'], [{ thread_campaigns: [{ id: 'a99fe089-6fe5-4123-a78b-5f7319fee690', name: 'x' }] }, 'not_executable']]) {
    const calls = { transitions: [], enqueued: [] }
    const r = await materializeClaimedIntent(ftIntent(), liveMatDeps(recheckDb(o), calls))
    assert.equal(calls.enqueued.length, 0, JSON.stringify(o))
    assert.equal(calls.transitions[0].to, to, JSON.stringify(o))
    assert.match(calls.transitions[0].reason, /^first_touch:/)
    assert.equal(r.code, to === 'superseded' ? M.SUPERSEDED : M.NOT_EXECUTABLE)
  }
  const down = { transitions: [], enqueued: [] }
  assert.equal((await materializeClaimedIntent(ftIntent(), liveMatDeps(recheckDb({}, { rpcError: true }), down))).code, M.RETRY)
  assert.equal(down.enqueued.length, 0)
  const ok = { transitions: [], enqueued: [] }
  const r = await materializeClaimedIntent(ftIntent(), liveMatDeps(recheckDb(), ok))
  assert.equal(r.code, M.MATERIALIZED)
  assert.equal(ok.enqueued.length, 1)
})

test('dispatch gate: the same re-check at the last second (exclusion ⇒ cancel, read error ⇒ defer, clean ⇒ proceed)', async () => {
  const row = { id: 'q1', message_body: 'Hey Dana, this is Helen again. Following up on 12 Oak St, are you the owner?', to_phone_number: '+13125550101', template_id: null, metadata: { followup_intent_id: 'i1' } }
  const deps = (supabase) => ({
    supabase, now: () => '2026-12-23T18:00:00.000Z', readSwitch: async (k) => (k === FIRST_TOUCH_MODE_KEY ? 'live' : null),
    loadIntent: async () => ({ ...ftIntent(), id: 'i1', state: 'ready', send_queue_id: 'q1' }),
    loadThread: async () => ({ last_inbound_at: null }), sentTexts: async () => [],
  })
  for (const o of [{ agent_assigned: true }, { newer_outbound: true }, { held_state: true, property_state: 'FL' }, { campaign_id: '8852771a-7738-4be3-bac8-abfb3846089b', campaign_name: 'flags: Vacant Home' }]) {
    const g = await evaluateFollowUpIntentRowGate(row, deps(recheckDb(o)))
    assert.equal(g.action, 'cancel', JSON.stringify(o))
    assert.match(g.reason, /^first_touch:/)
  }
  assert.equal((await evaluateFollowUpIntentRowGate(row, deps(recheckDb({}, { rpcError: true })))).action, 'defer')
  assert.equal((await evaluateFollowUpIntentRowGate(row, deps(recheckDb()))).action, 'proceed')
})

// in-memory followup_intent_claim / _except (kind filters, due_at order, limit)
function claimDb(intents, { mode = 'live', exceptError = null } = {}) {
  const calls = []
  const pool = intents.map((i) => ({ ...i }))
  const sb = chainSupabase({ system_control: { [FIRST_TOUCH_MODE_KEY]: mode } }, { onRpc: (fn, args) => {
    calls.push({ fn, args })
    if (fn === 'followup_intent_claim_except' && exceptError) throw exceptError
    const due = pool.filter((i) => i.state === 'planned' && (!args.p_exclude_kinds || !args.p_exclude_kinds.includes(i.kind)) && (!args.p_only_kinds || args.p_only_kinds.includes(i.kind)))
      .sort((a, b) => a.due_at.localeCompare(b.due_at) || a.id.localeCompare(b.id)).slice(0, args.p_limit)
    for (const i of due) i.state = 'materializing'
    return due
  } })
  return { sb, calls }
}
const backlog = () => [
  ...Array.from({ length: 100 }, (_, n) => ({ id: `ft${String(n).padStart(3, '0')}`, kind: FIRST_TOUCH_KIND, state: 'planned', due_at: `2026-10-${String(1 + (n % 28)).padStart(2, '0')}T12:00:00Z` })),
  { id: 'cb1', kind: 'seller_requested_callback', state: 'planned', due_at: '2026-12-23T17:00:00Z' },
  { id: 'nu1', kind: 'not_interested_nurture', state: 'planned', due_at: '2026-12-23T17:05:00Z' },
  { id: 'nu2', kind: 'not_interested_nurture', state: 'planned', due_at: '2026-12-23T17:10:00Z' },
]

test('claim order (fresh replies and live conversations first): 100 overdue first-touch intents never hold back 3 due callbacks / nurtures; first-touch only fills the remaining slots', async () => {
  const { sb, calls } = claimDb(backlog(), { mode: 'live' })
  const claimed = await createFollowUpLifecycleDeps({ supabase: sb }).claim({ worker: 'w', limit: 25, lead_seconds: 1800, lease_seconds: 300 })
  assert.deepEqual(claimed.slice(0, 3).map((i) => i.id), ['cb1', 'nu1', 'nu2'], 'the 3 are claimed in the first run, ahead of older first-touch due dates')
  assert.equal(claimed.length, 25, 'ordering, not a cap: the run is still filled')
  assert.equal(claimed.filter((i) => i.kind === FIRST_TOUCH_KIND).length, 22)
  assert.deepEqual(calls.map((c) => [c.fn, c.args.p_exclude_kinds, c.args.p_only_kinds, c.args.p_limit]), [
    ['followup_intent_claim_except', [FIRST_TOUCH_KIND], null, 25],
    ['followup_intent_claim_except', null, [FIRST_TOUCH_KIND], 22],
  ])
  // a full run of other kinds leaves no slot: first-touch waits for the next run
  const many = claimDb([...backlog(), ...Array.from({ length: 30 }, (_, n) => ({ id: `nx${n}`, kind: 'not_interested_nurture', state: 'planned', due_at: '2026-12-23T16:00:00Z' }))], { mode: 'live' })
  const full = await createFollowUpLifecycleDeps({ supabase: many.sb }).claim({ worker: 'w', limit: 25, lead_seconds: 1800, lease_seconds: 300 })
  assert.equal(full.filter((i) => i.kind === FIRST_TOUCH_KIND).length, 0)
  assert.equal(many.calls.length, 1)
})

test('claim while the planner is not live: first-touch intents are never claimed (no budget used); off / dry_run alike', async () => {
  for (const mode of [null, 'off', 'dry_run']) {
    const { sb, calls } = claimDb(backlog(), { mode })
    const claimed = await createFollowUpLifecycleDeps({ supabase: sb }).claim({ worker: 'w', limit: 25, lead_seconds: 1800, lease_seconds: 300 })
    assert.deepEqual(claimed.map((i) => i.id), ['cb1', 'nu1', 'nu2'], String(mode))
    assert.equal(calls.length, 1)
  }
})

test('claim fallback only when the kind-filtered claim is MISSING (PGRST202 / 42883); any other error defers the run (throws)', async () => {
  for (const exceptError of [Object.assign(new Error('Could not find the function public.followup_intent_claim_except'), { code: 'PGRST202' }), Object.assign(new Error('function does not exist'), { code: '42883' })]) {
    const { sb, calls } = claimDb(backlog(), { mode: 'live', exceptError })
    await createFollowUpLifecycleDeps({ supabase: sb }).claim({ worker: 'w', limit: 25, lead_seconds: 1800, lease_seconds: 300 })
    assert.deepEqual(calls.map((c) => c.fn), ['followup_intent_claim_except', 'followup_intent_claim'], exceptError.code)
  }
  for (const exceptError of [Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }), new Error('fetch failed')]) {
    const { sb, calls } = claimDb(backlog(), { mode: 'live', exceptError })
    await assert.rejects(createFollowUpLifecycleDeps({ supabase: sb }).claim({ worker: 'w', limit: 25, lead_seconds: 1800, lease_seconds: 300 }))
    assert.deepEqual(calls.map((c) => c.fn), ['followup_intent_claim_except'], 'never the unfiltered claim on a transient error')
  }
})

test('A3: approved S1F copy (safe_for_auto_reply) is never an inbound auto-reply, in either auto-reply pool', async () => {
  assert.equal(isSilenceOnlyUseCase('ownership_check_follow_up'), true)
  assert.equal(isSilenceOnlyUseCase(' Ownership_Check_Follow_Up '), true)
  assert.equal(isSilenceOnlyUseCase('ownership_check'), false)
  assert.equal(isSilenceOnlyUseCase('consider_selling_follow_up'), false)
  const s1f = { template_id: '511104', id: 'u-511104', use_case: FIRST_TOUCH_FOLLOWUP_USE_CASE, stage_code: 'S1F', stage_label: 'Stage 1 Follow-Up', template_name: 'ownership_check_follow_up_S1F_English_511104',
    language: 'English', reply_mode: 'auto', property_type_scope: 'Follow-Up', allowed_property_groups: null, prohibited_property_groups: null, is_active: true, safe_for_auto_reply: true,
    template_body: 'Hey {{seller_first_name}}, this is {{agent_name}} again. Following up on {{property_address}}, are you the owner?' }
  const db = chainSupabase({ sms_templates: [s1f] })
  const r = await selectSafeAutoReplyTemplate({
    supabaseClient: db,
    classification: { primary_intent: 'unclear', language: 'English' },
    decision: { route_hint: FIRST_TOUCH_FOLLOWUP_USE_CASE, allowed_template_stages: [FIRST_TOUCH_FOLLOWUP_USE_CASE, 'S1F'] },
    context: { summary: { language_preference: 'English' } },
  })
  assert.equal(r.template, null, 'even when a route names it, the S1F row is not a candidate')
  // the source of both pools applies the predicate (the legacy plan pool reads by exact use case)
  const fs = await import('node:fs')
  const src = (f) => fs.readFileSync(new URL(`../../src/lib/domain/seller-flow/${f}`, import.meta.url), 'utf8')
  assert.match(src('apply-inbound-automation-decision.js'), /filter\(\(row\) => !isSilenceOnlyUseCase\(row\.use_case\)\)/)
  assert.match(src('resolve-seller-auto-reply-plan.js'), /!isSilenceOnlyUseCase\(t\.use_case\)/)
})

// ── live incident 2026-12-23 10:37Z: 50 of 50 materialized April intents 'unfillable_placeholder' ──
const aprilAnchor = (o = {}) => ({ id: ANCHOR, seller_first_name: null, agent_name: null, property_address: null,
  message_body: 'Hi Maria, this is Helen. I invest in Tulsa. Are you still the owner of 41 Elm St?',
  metadata: { seller_name: 'MARIA LOPEZ', agent_persona: 'Helen Carter', agent_first_name: 'Helen', property_address: '41 Elm St' }, ...o })

const NOBODY = 'Do you still own 41 Elm St? This is Helen, a local investor.' // a touch 1 without a greeting name
test('render context: an April-shaped anchor (values only in metadata) resolves name, agent and address; without a greeting, the fixed precedence; entity names never become a first name', () => {
  const ctx = resolveAnchorRenderContext({ anchor: aprilAnchor(), property: { property_address_city: 'Tulsa' } })
  assert.deepEqual([ctx.seller_first_name, ctx.agent_name, ctx.property_address, ctx.property_city, ctx.greeting_name_used, ctx.address_mismatch], ['Maria', 'Helen', '41 Elm St', 'Tulsa', true, false])
  // without a greeting name: columns → template_variables → personalization → named keys → owner records
  assert.equal(resolveAnchorRenderContext({ anchor: aprilAnchor({ message_body: NOBODY, seller_first_name: 'Rosa', agent_name: 'Sam' }) }).seller_first_name, 'Rosa')
  assert.equal(resolveAnchorRenderContext({ anchor: aprilAnchor({ message_body: NOBODY, seller_first_name: 'Rosa', agent_name: 'Sam' }) }).agent_name, 'Sam')
  assert.equal(resolveAnchorRenderContext({ anchor: aprilAnchor({ message_body: NOBODY, metadata: { template_variables: { seller_first_name: 'Ana' }, personalization: { seller_first_name: 'Eva' }, seller_name: 'Lia Moss', property_address: '41 Elm St' } }) }).seller_first_name, 'Ana')
  assert.equal(resolveAnchorRenderContext({ anchor: aprilAnchor({ message_body: NOBODY, metadata: { personalization: { seller_first_name: 'Eva' }, seller_name: 'Lia Moss', property_address: '41 Elm St' } }) }).seller_first_name, 'Eva')
  const entity = resolveAnchorRenderContext({ anchor: aprilAnchor({ message_body: 'Do you still own 9 Pine Rd?', metadata: { seller_name: 'ACME HOLDINGS LLC' } }), property: { owner_1_firstname: 'RUTH', property_address: '9 Pine Rd' } })
  assert.equal(entity.seller_first_name, 'Ruth', 'an entity is skipped; the owner record last; ALL-CAPS title-cased')
  assert.equal(entity.property_address, '9 Pine Rd')
  assert.equal(entity.greeting_name_used, false)
  // the agent the seller SAW (signed in the touch-1 body) when nothing else names it
  assert.equal(resolveAnchorRenderContext({ anchor: aprilAnchor({ metadata: { seller_name: 'Maria Lopez', property_address: '41 Elm St' } }) }).agent_name, 'Helen')
  assert.deepEqual(templatePlaceholders('{{ seller_first_name }} {{city}} {{first_name}} {{agent_name}}'), ['seller_first_name', 'property_city', 'agent_name'])
})

test('review 55379719 (1): the greeting touch 1 actually used IS the name (May-shaped column rewritten after the send, null column, owner record differs); no greeting ⇒ the chain', () => {
  const may = resolveAnchorRenderContext({ anchor: aprilAnchor({ seller_first_name: 'Robert', message_body: 'Hey MARIA, this is Helen. Do you still own 41 Elm St?' }), owner: { display_name: 'Lopez Carlos' } })
  assert.deepEqual([may.seller_first_name, may.greeting_name_used], ['Maria', true], 'the column says Robert; touch 1 said MARIA')
  const nullCol = resolveAnchorRenderContext({ anchor: aprilAnchor({ seller_first_name: null, metadata: { property_address: '41 Elm St' }, message_body: 'Hola Lucía, soy Helen. ¿Sigue siendo usted el dueño de 41 Elm St?' }) })
  assert.equal(nullCol.seller_first_name, 'Lucía')
  const olá = resolveAnchorRenderContext({ anchor: aprilAnchor({ message_body: 'Olá João, aqui é Helen. Você ainda é o dono de 41 Elm St?' }) })
  assert.equal(olá.seller_first_name, 'João')
  const april = resolveAnchorRenderContext({ anchor: aprilAnchor({ seller_first_name: null, message_body: 'Hi there, this is Helen. Do you still own 41 Elm St?' }), owner: { display_name: 'Carlos Ruiz' } })
  assert.deepEqual([april.seller_first_name, april.greeting_name_used], ['Maria', false], '"Hi there" greets no name: the chain (metadata seller_name) decides')
  assert.equal(greetingNameOf('Hi ACME HOLDINGS LLC, do you still own it?'), null, 'an entity greeting is never cut down to a first name')
  assert.equal(greetingNameOf('Hi Maria this is Helen'), 'Maria')
  assert.equal(greetingNameOf('Hello JOSE, this is Helen'), 'Jose')
  assert.equal(greetingNameOf('Do you still own it?'), null)
  assert.equal(greetingNameOf('Hello 123 Main, …'), null)
})

test('review 55379719 (2)(3): the address is the one touch 1 showed (street part of a full address); none shown ⇒ address_mismatch_touch1; a {{property_city}} template is not fillable when the address already names the city', () => {
  const full = resolveAnchorRenderContext({ anchor: aprilAnchor({ metadata: { seller_name: 'Maria Lopez' } }), property: { property_address_full: '41 Elm St, Tulsa, OK 74101' } })
  assert.equal(full.property_address, '41 Elm St')
  const firstShown = resolveAnchorRenderContext({ anchor: aprilAnchor({ property_address: '41 Elm Street', metadata: { property_address: '41 Elm St' } }) })
  assert.equal(firstShown.property_address, '41 Elm St', 'the column was not what touch 1 showed: the next candidate that appears wins')
  const other = resolveAnchorRenderContext({ anchor: aprilAnchor({ message_body: 'Hi Maria, this is Helen. Do you still own 43 Elm St?' }) })
  assert.deepEqual([other.property_address, other.address_mismatch], [null, true], 'a different house number is never sent')
  const rp = renderPlanFor(cand({ anchor_id: 'x1' }), { language: 'English' }, { facts: { anchors: new Map([['x1', aprilAnchor({ id: 'x1', message_body: 'Hi Maria, this is Helen. Do you still own 43 Elm St?' })]]) }, templates: S1F })
  assert.deepEqual(rp, { ok: false, reason: 'address_mismatch_touch1' })
  const withCity = fillableTemplates(S1F, { language: 'English', context: { seller_first_name: 'Maria', agent_name: 'Helen', property_address: '123 Main St, Tampa, FL 33602', property_city: 'Tampa' } }).map((t) => t.template_id)
  assert.deepEqual(withCity, ['511102', '511103', '511104'], 'never "…Tampa, FL 33602 in Tampa…"')
})

test('review 55379719 (4): the chosen copy is rendered through the REAL chain at plan time; a failure excludes render_failed:<reason> (dry_run and live alike)', async () => {
  const facts = { anchors: new Map([['x1', aprilAnchor({ id: 'x1' })]]) }
  const ok = renderPlanFor(cand({ anchor_id: 'x1' }), { language: 'English' }, { facts, templates: S1F, validateBody: (await import('../../src/lib/domain/followups/followup-lifecycle.js')).validateMaterializedBody })
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.templates.map((t) => t.template_id), ['511102', '511103', '511104'])
  const bad = renderPlanFor(cand({ anchor_id: 'x1' }), { language: 'English' }, { facts, templates: S1F, validateBody: () => ({ ok: false, reason: 'body_too_long' }) })
  assert.deepEqual(bad, { ok: false, reason: 'render_failed:validate:body_too_long' })
  const dashed = [{ ...S1F[1], template_body: '{{seller_first_name}} — just circling back on {{property_address}}?' }]
  const dash = renderPlanFor(cand({ anchor_id: 'x1' }), { language: 'English' }, { facts, templates: dashed, validateBody: (await import('../../src/lib/domain/followups/followup-lifecycle.js')).validateMaterializedBody })
  assert.equal(dash.ok, true, 'the sanitizer normalizes the dash before validation (same chain as the resolver)')
  for (const mode of ['dry_run', 'live']) {
    const rows = [cand({ thread_key: '+13125550101', anchor_id: 'x1', delivered_at: '2026-04-27T16:00:00.000Z' })]
    const sb = chainSupabase({ system_control: { followup_first_touch_backfill_since: '2026-04-22T00:00:00Z', [FIRST_TOUCH_MODE_KEY]: mode }, sms_templates: S1F, campaign_autopilot_policy: [POLICY], send_queue: [aprilAnchor({ id: 'x1' })] }, { onRpc: () => rows })
    const writes = []
    const scheduled = []
    await runFirstTouchSilencePass({ supabase: sb, now: NOW, writeValues: async (p) => writes.push(p), lifecycleLiveImpl: async () => true, validateBodyImpl: () => ({ ok: false, reason: 'body_too_long' }), scheduleImpl: async (...a) => { scheduled.push(a); return { ok: true, followup_created: true } } })
    const report = writes.at(-1)[FIRST_TOUCH_REPORT_KEY]
    assert.equal(report.reasons['render_failed:validate:body_too_long'], 1, mode)
    assert.equal(report.eligible, 0)
    assert.equal(scheduled.length, 0)
  }
})

test('template choice: every placeholder fillable; no agent name ⇒ only templates without {{agent_name}} (EN 511102 / ES es-3); nothing fillable ⇒ none', () => {
  const full = { seller_first_name: 'Maria', agent_name: 'Helen', property_address: '41 Elm St', property_city: 'Tulsa' }
  assert.deepEqual(fillableTemplates(S1F, { language: 'English', context: full }).map((t) => t.template_id), ['511101', '511102', '511103', '511104'])
  const noAgent = { ...full, agent_name: null, property_city: null }
  assert.deepEqual(fillableTemplates(S1F, { language: 'English', context: noAgent }).map((t) => t.template_id), ['511102'])
  assert.deepEqual(fillableTemplates(S1F, { language: 'Spanish', context: noAgent }).map((t) => t.template_id), ['lc-ownership-check-follow-up-es-3'])
  assert.deepEqual(fillableTemplates(S1F, { language: 'English', context: { ...full, seller_first_name: null } }), [], 'no first name: no template (never "Hi ,")')
  assert.deepEqual(fillableTemplates(S1F, { language: 'English', context: { ...full, property_address: null } }), [])
  assert.deepEqual(fillableTemplates(S1F, { language: 'English', context: noAgent, alreadySent: ['511102'] }), [], 'a template already sent on the thread does not count')
})

test('planner: an April-shaped anchor plans with its resolved context + fillable ids and RENDERS (no placeholder, no empty name); no agent ⇒ an agent-free template; nothing fillable ⇒ excluded at plan time (no_fillable_template), never planned', async () => {
  const rows = [
    cand({ thread_key: '+13125550101', anchor_id: 'a1', delivered_at: '2026-04-27T16:00:00.000Z', property_id: 'p1', master_owner_id: 'm1' }),
    cand({ thread_key: '+13125550102', anchor_id: 'a2', delivered_at: '2026-04-27T16:00:00.000Z', property_id: 'p2', master_owner_id: 'm2', language: 'Spanish' }),
    cand({ thread_key: '+13125550103', anchor_id: 'a3', delivered_at: '2026-04-27T16:00:00.000Z', property_id: 'p3', master_owner_id: 'm3' }),
  ]
  const send_queue = [
    aprilAnchor({ id: 'a1' }),
    aprilAnchor({ id: 'a2', message_body: 'Hola Maria, ¿sigue siendo usted el dueño de 41 Elm St?', metadata: { seller_name: 'Maria Lopez', property_address: '41 Elm St' } }),
    aprilAnchor({ id: 'a3', message_body: 'Do you still own the property?', metadata: { seller_name: 'ACME HOLDINGS LLC' } }),
  ]
  const sb = chainSupabase({ system_control: { followup_first_touch_backfill_since: '2026-04-22T00:00:00Z', [FIRST_TOUCH_MODE_KEY]: 'live' }, sms_templates: S1F, campaign_autopilot_policy: [POLICY],
    send_queue, properties: [{ property_id: 'p3', property_address: null }], master_owners: [{ master_owner_id: 'm3', display_name: 'ACME HOLDINGS LLC' }] }, { onRpc: () => rows })
  const scheduled = []
  const writes = []
  const r = await runFirstTouchSilencePass({ supabase: sb, now: NOW, writeValues: async (p) => writes.push(p), lifecycleLiveImpl: async () => true, scheduleImpl: async (thread_key, ctx) => { scheduled.push({ thread_key, ctx }); return { ok: true, followup_created: true } } })
  assert.equal(r.code, 'FIRST_TOUCH_PASS_COMPLETE')
  assert.deepEqual(scheduled.map((x) => x.thread_key), ['+13125550101', '+13125550102'], 'the entity-only thread is never planned')
  const report = writes.at(-1)[FIRST_TOUCH_REPORT_KEY]
  assert.equal(report.reasons.no_fillable_template, 1)
  assert.equal(report.eligible, 2)
  assert.equal(report.eligible_without_agent_name, 1)
  assert.equal(report.eligible_greeting_name_used, 2)
  const en = scheduled[0].ctx
  assert.deepEqual([en.seller_first_name, en.agent_name, en.property_address], ['Maria', 'Helen', '41 Elm St'])
  assert.deepEqual(en.first_touch_silence.fillable_template_ids, ['511102', '511103', '511104'])
  assert.equal(en.first_touch_silence.version, FIRST_TOUCH_SILENCE_VERSION)
  const es = scheduled[1].ctx
  assert.equal(es.agent_name, null)
  assert.deepEqual(es.first_touch_silence.fillable_template_ids, ['lc-ownership-check-follow-up-es-3'])

  // the resolver renders the planned row exactly as the materializer would (row_spec = the scheduler payload)
  const render = async (ctx, language) => {
    const row = { id: null, thread_key: ctx.first_touch_silence ? '+13125550101' : null, to_phone_number: '+13125550101', use_case_template: FIRST_TOUCH_FOLLOWUP_USE_CASE, language,
      seller_first_name: ctx.seller_first_name, property_address: ctx.property_address, agent_name: ctx.agent_name, message_body: '',
      metadata: { deferred_message_resolution: true, intent: 'stage_no_reply', followup_use_case: FIRST_TOUCH_FOLLOWUP_USE_CASE, property_city: ctx.property_city, first_touch_silence: ctx.first_touch_silence } }
    const db = { from(table) { const rows = table === 'sms_templates' ? S1F.filter((t) => t.language === language) : []; const c = { select: () => c, eq: () => c, in: () => c, order: () => c, maybeSingle: async () => ({ data: null, error: null }), limit: async () => ({ data: rows, error: null }) }; return c } }
    return resolveDeferredQueueMessage(row, { supabase: db })
  }
  const enBody = await render(en, 'English')
  assert.equal(enBody.resolved, true)
  assert.equal(enBody.template_id, '511102')
  assert.doesNotMatch(enBody.message_body, /\{\{|,\s*,|^\s*,|Hi ,|Hey ,/)
  assert.match(enBody.message_body, /^Maria, just circling back on 41 Elm St/)
  const esBody = await render(es, 'Spanish')
  assert.equal(esBody.template_id, 'lc-ownership-check-follow-up-es-3', 'no agent name: never a guessed persona')
  assert.match(esBody.message_body, /^Hola Maria, le escribo otra vez sobre 41 Elm St/)
})

test('after the fix: a v1 plan (planned before the render context existed) is superseded at materialization / dispatch and re-planned; a v1 not_executable intent is re-planned under a new key', async () => {
  const v1 = ftIntent({ row_spec: { ...ftIntent().row_spec, metadata: { ...ftIntent().row_spec.metadata, first_touch_silence: { anchor_queue_row_id: ANCHOR, version: 'first-touch-silence.v2' } } } })
  const r = await recheckFirstTouchIntent(v1, { supabase: recheckDb(), now: NOW })
  assert.deepEqual([r.ok, r.superseded, r.reason], [false, true, 'first_touch_plan_stale'])
  const calls = { transitions: [], enqueued: [] }
  const m = await materializeClaimedIntent(v1, liveMatDeps(recheckDb(), calls))
  assert.equal(m.code, M.SUPERSEDED)
  assert.equal(calls.enqueued.length, 0)
  // the reader no longer counts a superseded / not_executable intent as planned; the next plan is a new key
  const v = evalOf({ planned_for_anchor: false, closed_for_anchor: 1 })
  assert.equal(v.eligible, true)
  assert.match(buildFirstTouchScheduleContext(cand({ closed_for_anchor: 1 }), v.plan, { context: {}, templates: [] }).followup_dedupe_scope, /:r1$/)
})

// ── review of 08bfdc54: non-names are never names; addresses on word boundaries, as written ──
test('greeting classifier (EN + ES + PT table): non-name openers and households greet no person (chain); entity greetings are excluded (greeting_not_a_person); real names are names', () => {
  const noPerson = [
    'Hi this is Alex with Lone Star Homes. Do you still own 41 Elm St?', 'Hey, this is Alex. Do you still own 41 Elm St?', 'Hi these are questions about 41 Elm St',
    'Hi that property at 41 Elm St, is it yours?', 'Hola soy Alex. ¿Sigue siendo usted el dueño de 41 Elm St?', 'Hola, soy Alex', 'Hello my name is Alex, do you own 41 Elm St?',
    'Hola mi nombre es Alex', 'Hi I am Alex', "Hi I'm Alex", 'Hi I’m Alex', 'Hey we buy houses', 'Hi our team buys homes', "Hi it's Alex", 'Hi there, this is Alex',
    'Hi hope you are well', 'Hi good morning', 'Hola buenas tardes', 'Hola buenos días', 'Hi Homeowner, do you own 41 Elm St?', 'Hi Homeowners', 'Hi Owner',
    'Hi Neighbor, quick question', 'Hey neighbour', 'Hi friend', 'Hi Sir', 'Hi Madam', "Hi Ma'am", 'Hi Smith Family, do you own 41 Elm St?', 'Hi Lopez household',
    'Hi Residents of 41 Elm St', 'Hi heirs of John Smith', 'Hola familia Lopez', 'Olá, aqui é o Alex', 'Hola amigo', 'Hola vecino',
  ]
  for (const body of noPerson) {
    assert.deepEqual(greetingOf(body), { kind: 'no_person' }, body)
    assert.equal(greetingNameOf(body), null, body)
  }
  for (const body of ['Hi ACME HOLDINGS LLC, do you own 41 Elm St?', 'Hello Smith Family Trust, quick question', 'Hi Oak Properties Group', 'Hola Inversiones Lopez LLC']) {
    assert.deepEqual(greetingOf(body), { kind: 'entity' }, body)
  }
  for (const [body, name] of [['Hi Maria, this is Helen', 'Maria'], ['Hey MARIA, this is Helen', 'Maria'], ['Hello Jose this is Helen', 'Jose'], ['Hola Lucía, soy Helen', 'Lucía'], ['Olá João, aqui é Helen', 'João'], ["Hi D'Andre, quick question", "D'Andre"]]) {
    assert.deepEqual(greetingOf(body), { kind: 'person', name }, body)
  }
  assert.deepEqual(greetingOf('Do you still own 41 Elm St?'), { kind: 'none' })
  // entity words are judged on word boundaries: real names that CONTAIN one are names
  for (const [body, name] of [['Hi Theresa, this is Helen', 'Theresa'], ['Hi THERESE, this is Helen', 'Therese'], ['Hi Banks, quick question', 'Banks'], ['Hola Estella, soy Helen', 'Estella']]) {
    assert.deepEqual(greetingOf(body), { kind: 'person', name }, body)
  }
  assert.equal(resolveAnchorRenderContext({ anchor: aprilAnchor({ message_body: 'Do you still own 41 Elm St?', metadata: { seller_name: 'THERESA SMITH', property_address: '41 Elm St' } }) }).seller_first_name, 'Theresa')
  // the context: no person ⇒ the records chain; entity ⇒ no name and excluded
  const chain = resolveAnchorRenderContext({ anchor: aprilAnchor({ message_body: 'Hi this is Helen. Do you still own 41 Elm St?' }) })
  assert.deepEqual([chain.seller_first_name, chain.greeting_name_used, chain.greeting_kind], ['Maria', false, 'no_person'])
  const ent = resolveAnchorRenderContext({ anchor: aprilAnchor({ message_body: 'Hi ACME HOLDINGS LLC, do you still own 41 Elm St?' }) })
  assert.deepEqual([ent.seller_first_name, ent.greeting_kind], [null, 'entity'], 'never the records name after an entity greeting')
  const rp = renderPlanFor(cand({ anchor_id: 'e1' }), { language: 'English' }, { facts: { anchors: new Map([['e1', aprilAnchor({ id: 'e1', message_body: 'Hi ACME HOLDINGS LLC, do you still own 41 Elm St?' })]]) }, templates: S1F })
  assert.deepEqual(rp, { ok: false, reason: 'greeting_not_a_person' })
})

test('touch-1 address: bounded on both sides (112 Main St never yields 12 Main St; 1422 18th St never yields 422 18th St) and returned exactly as touch 1 wrote it', () => {
  assert.equal(touchAddressOf('Hi Maria, do you still own 112 Main St?', ['12 Main St']), null)
  assert.equal(touchAddressOf('Is 1422 18th St yours?', ['422 18th St']), null)
  assert.equal(touchAddressOf('Is 1422 18th St yours?', ['422 18th St', '1422 18th St']), '1422 18th St')
  assert.equal(touchAddressOf('Hi Maria, do you still own 12 MAIN  ST?', ['12 Main St']), '12 MAIN ST', 'the text\'s own spelling (whitespace folded)')
  assert.equal(touchAddressOf('Do you own 12 Main St, Tampa?', ['12 Main St, Tampa, FL 33602']), '12 Main St', 'the street part of a full address')
  assert.equal(touchAddressOf('12 Main St. Is it yours?', ['12 Main St']), '12 Main St', 'start of text + punctuation boundary')
  assert.equal(touchAddressOf('Do you own 12 Main Street?', ['12 Main St']), null, 'St never matches inside Street')
  const ctx = resolveAnchorRenderContext({ anchor: aprilAnchor({ message_body: 'Hi Maria, this is Helen. Do you still own 112 Main St?', metadata: { property_address: '12 Main St' } }) })
  assert.deepEqual([ctx.property_address, ctx.address_mismatch], [null, true])
})

test('entity words: plural and derived forms are entities, on whole words only (EN + ES table); real names containing them stay names', () => {
  const entities = [
    'Hi Sunrise Estates, do you own 41 Elm St?', 'Hi Doe Trusts', 'Hi Jones Partnership', 'Hi Lee Trustees', 'Hi Oak Groups', 'Hi Maple Holding',
    'Hi Smith Associates', 'Hi Smith Association', 'Hi Blue Ventures', 'Hi Apex Enterprises', 'Hi Sunrise Foundation', 'Hi Grace Church', 'Hi Faith Ministries',
    'Hi Lopez PLLC', 'Hi Lopez LLP', 'Hi Lopez LLLP', 'Hi Elm Rentals', 'Hi Sunny Homes', 'Hi Elm Properties', 'Hi Acme Companies', 'Hi Acme Company',
    'Hola Inversiones Lopez', 'Hola Propiedades Garcia', 'Hola Garcia Sociedad', 'Hola Compañía Garcia', 'Hola Fideicomiso Garcia', 'Hola Iglesia Bautista',
    'Hola Ministerios Garcia', 'Hola Sucesión Garcia', 'Hola Garcia Bienes Raíces',
  ]
  for (const body of entities) assert.deepEqual(greetingOf(body), { kind: 'entity' }, body)
  // a non-name FIRST word still decides first ("Hi hope you are well"): such a greeting is no person, never a name
  assert.deepEqual(greetingOf('Hi Hope Foundation'), { kind: 'no_person' })
  for (const value of ['Sunrise Estates', 'Doe Trusts', 'Jones Partnership', 'Inversiones Lopez', 'Grace Church']) assert.equal(personFirstName(value), null, value)
  const names = [['Hi Theresa, this is Helen', 'Theresa'], ['Hi Therese', 'Therese'], ['Hi Banks, quick question', 'Banks'], ['Hola Estella, soy Helen', 'Estella'],
    ['Hi Trustina', 'Trustina'], ['Hi Homero', 'Homero'], ['Hi Ventura', 'Ventura'], ['Hola Iglesio', 'Iglesio'], ['Hi Cohen', 'Cohen'], ['Hi Grouper', 'Grouper']]
  for (const [body, name] of names) assert.deepEqual(greetingOf(body), { kind: 'person', name }, body)
  for (const w of ['Theresa', 'Banks', 'Estella', 'Homero', 'Cohen']) assert.equal(ENTITY_WORD_RE.test(w), false, w)
})

// ── production 2026-12-26 16:12Z → 12-29: one page with 433 eligible owners asked for all of them in one address of
// 16 KB. The API repeats the address in a response header, Node drops a response with more than 16 KB of headers, so
// the page failed ("fetch failed") and was repeated for three days: no follow-up was planned for anyone. ──
const longAddressSupabase = (candidates, seen, limit = 16000) => {
  const db = chainSupabase({ system_control: { [FIRST_TOUCH_MODE_KEY]: 'live', followup_execution_mode: 'live', followup_first_touch_backfill_since: SINCE }, sms_templates: S1F, campaign_autopilot_policy: [POLICY] }, { onRpc: () => candidates })
  return { ...db, from: (table) => {
    const ask = { ids: null }
    const inner = db.from(table)
    const proxy = new Proxy(inner, { get: (o, k) => {
      if (k === 'in') return (col, ids) => { ask.ids = ids; ask.col = col; return proxy }
      if (k === 'limit' && ask.ids) return () => proxy
      if (k === 'then' && ask.ids) {
        const address = `/rest/v1/${table}?${ask.col}=in.${encodeURIComponent(`(${ask.ids.join(',')})`)}`
        seen.push({ table, n: ask.ids.length, length: address.length })
        const rows = { send_queue: ask.col === 'id' ? ask.ids.map((id) => ({ id, metadata: {}, seller_first_name: 'Dana', agent_name: 'Helen', property_address: '12 Oak St', message_body: 'Hi Dana, this is Helen. Are you the owner of 12 Oak St?' })) : [], properties: ask.ids.map((property_id) => ({ property_id, property_address: '12 Oak St', property_address_city: 'Chicago' })), master_owners: ask.ids.map((master_owner_id) => ({ master_owner_id, display_name: 'Dana Smith' })) }[table] || []
        return (ok, bad) => Promise.resolve(address.length > limit ? { data: null, error: { message: 'TypeError: fetch failed' } } : { data: rows, error: null }).then(ok, bad)
      }
      const v = o[k]
      return typeof v === 'function' ? (...a) => { const r = v.apply(o, a); return r === inner ? proxy : r } : v
    } })
    return proxy
  } }
}

test('a page where every owner is eligible is read in small lookups and planned in full (production 2026-12-26: 433 eligible owners in one lookup stopped every follow-up for three days)', async () => {
  const n = 500
  const id = (i) => `22222222-2222-4222-8222-${String(i).padStart(12, '0')}`
  const page = Array.from({ length: n }, (_, i) => cand({ anchor_id: id(i), thread_key: `+1312555${String(i).padStart(4, '0')}`, property_id: `property-${i}-0000000000`, master_owner_id: `owner-${i}-0000000000000000000000000000`, sent_at: '2026-12-10T15:59:50.000Z' }))
  const seen = []
  const planned = []
  let saved = null
  const r = await runFirstTouchSilencePass({
    supabase: longAddressSupabase(page, seen), now: NOW, lifecycleLiveImpl: async () => true, writeValues: async (v) => { saved = v },
    scheduleImpl: async (thread_key) => { planned.push(thread_key); return { ok: true, followup_created: true } },
  })
  assert.equal(r.code, 'FIRST_TOUCH_PAGE_DONE', JSON.stringify(r))
  assert.equal(r.page.eligible, n)
  assert.equal(planned.length, n)
  assert.equal(new Set(planned).size, n)
  assert.equal(saved[FIRST_TOUCH_CURSOR_KEY].after, page[n - 1].thread_key, 'the pass moves on')
  for (const table of ['send_queue', 'properties', 'master_owners']) assert.ok(seen.some((s) => s.table === table), table)
  assert.ok(Math.max(...seen.map((s) => s.length)) < 8000, `longest lookup ${Math.max(...seen.map((s) => s.length))}`)
})

test('one failed lookup chunk still plans nothing and leaves the page for the next pass', async () => {
  const page = Array.from({ length: 150 }, (_, i) => cand({ anchor_id: `22222222-2222-4222-8222-${String(i).padStart(12, '0')}`, thread_key: `+1312555${String(i).padStart(4, '0')}` }))
  let saved = null
  const r = await runFirstTouchSilencePass({
    supabase: longAddressSupabase(page, [], 3000), now: NOW, lifecycleLiveImpl: async () => true, writeValues: async (v) => { saved = v },
    scheduleImpl: async () => { throw new Error('must not plan') },
  })
  assert.equal(r.code, 'FIRST_TOUCH_RENDER_FACTS_UNREADABLE')
  assert.equal(saved, null)
})

test('a planner page that could not be read is a warning, not an ordinary log line (three silent days, 2026-12-26 to 12-29)', async () => {
  const { runQueueFollowOnWork } = await import('../../src/lib/domain/queue/queue-follow-on-work.js')
  for (const [code, warned] of [['FIRST_TOUCH_RENDER_FACTS_UNREADABLE', true], ['FIRST_TOUCH_CANDIDATES_UNREADABLE', true], ['FIRST_TOUCH_CONFIG_UNREADABLE', true], ['FIRST_TOUCH_PROGRESS_WRITE_FAILED', true], ['FIRST_TOUCH_PAGE_DONE', false], ['FIRST_TOUCH_PASS_COMPLETE', false]]) {
    const warns = []; const infos = []
    await runQueueFollowOnWork({ supabase: {}, run_id: 'r1', deps: {
      followUpMaterialization: false, runFirstTouchSilencePass: async () => ({ code, mode: 'live', error: 'fetch failed' }),
      withRunLock: async ({ fn }) => fn({ refresh: async () => ({ ok: true }) }), info: (name, meta) => infos.push([name, meta]), warn: (name, meta) => warns.push([name, meta]),
    } })
    const hit = (list) => list.some(([name, meta]) => name === 'first_touch_silence.planner_page' && meta.code === code)
    assert.equal(hit(warns), warned, code)
    assert.equal(hit(infos), !warned, code)
  }
})
