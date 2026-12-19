// CAMPAIGN AUTOPILOT (founder 2026-12-19: fully hands-off campaigns). Unit + contract proofs, no database:
//   policy OFF → nothing is decided, the human approval path is unchanged
//   policy ON + campaign inside → auto-approved (owner's policy recorded) and the SAME launch / build / edit path runs;
//     a launch blocker (suppression / template / sender coverage) still refuses it
//   outside the policy (market, score, Vacant Home, flag, above ceiling, expired, strategy) → left for a human
//   a non-allowed principal → left for a human; an emergency stop overrides everything
//   the throughput setter clamps to the ceiling and the 24-hour step-up; auto-enqueue only ON, only under the policy
//   every decision is audited (who, policy id, before / after, checks)
//   the gateway side: four T2 request_only actions, registered by the migration, request shape ≡ the SQL writer's base
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  normalizePolicyInput, policyState, emergencyStopCode, evaluateCampaign, clampThroughput, launchCeilingVerdict, baselineFromAudit,
  guaranteedMinScore, guaranteedMarkets, AUTOPILOT_CAPABILITIES, AUTOPILOT_GRANT_CAPABILITIES,
} from '../../src/lib/domain/campaigns/campaign-autopilot-policy.js'
import { runCampaignAutopilot } from '../../src/lib/domain/campaigns/campaign-autopilot-runner.js'
import { handleAutopilotSave, handleAutopilotDisable, handleAutopilotGet, suggestedPolicy, VACANT_HOME_CAMPAIGN_ID } from '../../src/lib/domain/campaigns/campaign-autopilot-routes.js'
import { createCapabilityApprovals } from '../../src/lib/agent/capabilities/approvals.js'
import { createMemoryCapabilityStore } from '../../src/lib/agent/capabilities/stores.js'
import { createDecisionRegistry } from '../../src/lib/agent/capabilities/decision-registry.js'
import { FIRST_CAPABILITIES, createDefaultCapabilityRegistry, capabilityToolDefs } from '../../src/lib/agent/capabilities/index.js'
import { launchSnapshot } from '../../src/lib/agent/capabilities/defs/campaigns.js'
import { AUTOPILOT_ACTIONS, AUTOPILOT_LOGIC, AUTOPILOT_REQUESTS } from '../../src/lib/domain/action-gateway/actions/campaigns/autopilot.js'
import { ACTIONS } from '../../src/lib/domain/action-gateway/catalog.js'
import { classifyProhibited } from '../../src/lib/agent/tools/prohibited.js'
import { hashCanonical } from '../../src/lib/agent/runtime/canonical.js'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
const SQL = fs.readFileSync(path.join(REPO, 'supabase/migrations/PROPOSED_20261219120000_campaign_autopilot.sql'), 'utf8')
const ORG = '00000000-0000-4000-8000-00000000a001'
const OWNER = 'a2ee0ffe-6f27-475b-a795-ee617c9472c6'
const OPERATOR = '11111111-2222-4333-8444-555555555555'
const SPONSOR = OWNER
const T0 = Date.parse('2026-12-19T15:00:00Z')
const DRAFT = '0b5e7e1a-1111-4111-8111-000000000001'
const LIVE = 'dbcfe227-4423-4b74-bb28-2af02c45dde7'
const OTHER = '0b5e7e1a-1111-4111-8111-000000000003'
const STOPS_CLEAR = Object.freeze({ global_send_shutdown_at: '', queue_emergency_stop_at: '', queue_execution_mode: 'normal', queue_processor_mode: 'live', queue_runner_enabled: 'true', outbound_sms_enabled: 'true', queue_auto_enqueue_enabled: 'false' })

const tf = (props) => ({ properties: props })
function campaigns() {
  return new Map([
    [DRAFT, { id: DRAFT, name: 'Dallas 75+ tax delinquent', status: 'draft', market: null, daily_cap: 500, total_cap: 1000, send_interval_seconds: 45, auto_queue_enabled: true, emergency_stop_at: null,
      metadata: { template_use_case: 'ownership_check', stage_code: 'S1', composer_campaign_size: 'custom', target_filters: tf([{ field_key: 'properties.market', operator: 'is_any_of', value: ['Dallas, TX'] }, { field_key: 'properties.final_acquisition_score', operator: 'gte', value: '75' }]) } }],
    [LIVE, { id: LIVE, name: 'Tax Delinquent - Poor and Unsound', status: 'active', market: null, daily_cap: 750, total_cap: 1000, send_interval_seconds: 45, auto_queue_enabled: true, emergency_stop_at: null,
      metadata: { template_use_case: 'ownership_check', composer_campaign_size: 'custom', target_filters: tf([{ field_key: 'properties.tax_delinquent', operator: 'is_true', value: true }, { field_key: 'properties.building_condition', operator: 'is_any_of', value: ['Poor', 'Unsound'] }]) } }],
    [VACANT_HOME_CAMPAIGN_ID, { id: VACANT_HOME_CAMPAIGN_ID, name: 'Entity Graph · Properties · flags: Vacant Home · s', status: 'paused', market: null, daily_cap: 750, auto_queue_enabled: true, emergency_stop_at: null, metadata: { template_use_case: 'ownership_check', target_filters: tf([{ field_key: 'properties.property_id', operator: 'is_any_of', value: ['278618016'] }]) } }],
    [OTHER, { id: OTHER, name: 'Atlanta draft', status: 'draft', market: 'Atlanta, GA', daily_cap: 500, metadata: { template_use_case: 'ownership_check', composer_campaign_size: 'all', target_filters: tf([]) } }],
  ])
}
function policyRow(over = {}) {
  return { id: 'f0f0f0f0-0000-4000-8000-000000000001', org_id: ORG, enabled: true, allowed_agents: ['agt_cyrus'], allowed_markets: ['Dallas, TX', 'Houston, TX'], allowed_strategies: ['ownership_check'],
    min_acquisition_score: 60, excluded_campaign_ids: [VACANT_HOME_CAMPAIGN_ID], excluded_flags: ['vacant'], daily_ceiling: 2500, max_daily_step_up: 500, allow_auto_enqueue: true,
    expires_at: new Date(T0 + 30 * 86_400_000).toISOString(), granted_by: OWNER, created_at: new Date(T0 - 3600_000).toISOString(), ...over }
}

function world({ policy = policyRow(), controls = { ...STOPS_CLEAR }, launch = null, targets = {} } = {}) {
  let t = T0
  const now = () => t
  const rows = campaigns()
  const audit = []
  const calls = { launch: [], update: [], build: [], system: [] }
  const capStore = createMemoryCapabilityStore({ members: [{ org_id: ORG, user_id: OWNER, role: 'owner' }, { org_id: ORG, user_id: OPERATOR, role: 'operator' }], now: () => t })
  const state = { policy, controls }
  const store = {
    loadLatestPolicy: async () => state.policy,
    readControls: async () => ({ ...state.controls }),
    campaignRow: async (_db, id) => (rows.get(id) ? structuredClone(rows.get(id)) : null),
    liveCampaigns: async () => [...rows.values()].filter((c) => ['active', 'activating', 'live_limited'].includes(c.status) && c.auto_queue_enabled).map((c) => structuredClone(c)),
    targetFacts: async (_db, id) => targets[id] || { total: 0, markets: [], null_market: 0, min_score: null, null_score: 0 },
    recentAudit: async (_db, { approvalIds = [], campaignId = null, action = null, sinceIso = null } = {}) => audit.filter((r) => (!approvalIds.length || approvalIds.includes(r.approval_id)) && (!campaignId || r.campaign_id === campaignId) && (!action || r.action === action) && (!sinceIso || r.at >= sinceIso)),
    appendAudit: async (_db, row) => { audit.push({ at: new Date(t).toISOString(), ...structuredClone(row) }); return { ok: true } },
  }
  const services = {
    campaigns: {
      row: async (id) => (rows.get(id) ? structuredClone(rows.get(id)) : null),
      get: async (id) => (rows.get(id) ? { ok: true, campaign: structuredClone(rows.get(id)) } : null),
      launch: async (args) => { calls.launch.push(args); const r = launch ? launch(args) : { ok: true, state: 'active', mode: 'now', eligible: 400, inserted: 400 }; if (r.ok) rows.get(args.campaign_id).status = 'active'; return r },
      update: async (id, patch) => { calls.update.push({ id, patch }); Object.assign(rows.get(id), patch); return { ok: true } },
      buildTargets: async (id, input) => { calls.build.push({ id, input }); return { ok: true, built_count: 350, preview: { ready_to_queue: 350 } } },
    },
  }
  const approvals = createCapabilityApprovals({ store: capStore, registry: createDecisionRegistry(FIRST_CAPABILITIES), services, now })
  const setSystemValues = async (pairs, opts) => { calls.system.push({ pairs, opts }); Object.assign(state.controls, pairs); return { ok: true, blocked_keys: [] } }

  /** The gateway side: the action's JS executor builds the request; this stands in for the SQL writer (same base check). */
  async function agentFiles(action, input, { agent = 'agt_cyrus' } = {}) {
    const logic = AUTOPILOT_LOGIC[action]
    const t2 = { campaign: async (id) => (rows.get(id) ? structuredClone(rows.get(id)) : null) }
    const resource = await logic.resolve(input, { services: { t2 } })
    const params = JSON.parse(JSON.stringify(logic.params(input, resource, { principal: { agent_id: agent } })))
    const pol = await logic.policy({ input, resource, params })
    if (pol.decision !== 'allow') return { refused: pol.code }
    let filed = null
    t2.autopilotRequest = async (intentId, token, request) => {
      sqlWriterMirror(action, params, agent, request)
      const row = { approval_id: `apr_${hashCanonical({ intentId }).slice(0, 8)}-0000-4000-8000-${hashCanonical({ intentId }).slice(0, 12)}`, org_id: ORG, capability_id: request.capability_id, capability_version: 1,
        tier: 'requires_explicit_approval', requested_by: SPONSOR, provenance: 'model', target: request.target, intended_change: request.intended_change, summary: request.summary,
        snapshot_hash: request.snapshot_hash, payload_hash: request.payload_hash, idempotency_key: request.idempotency_key, expires_at: new Date(t + request.ttl_seconds * 1000).toISOString(), created_at: new Date(t).toISOString() }
      filed = (await capStore.insertApproval(row)).row
      return { status: 'succeeded', result: { approval_id: filed.approval_id } }
    }
    await logic.execute({ intent: { intent_id: `${action}-${Math.random()}`, params }, services: { t2 }, lease_token: 'lease', org_id: ORG })
    return filed
  }
  const run = () => runCampaignAutopilot({ db: {}, approvals, capStore, orgId: ORG, now, store, setSystemValues })
  return { rows, audit, calls, capStore, approvals, state, run, agentFiles, advance: (ms) => { t += ms }, now }
}

/** Mirror of public.action_gateway_dw_autopilot_request's authority check: (intended_change − display keys) = the base built from the intent. */
function sqlWriterMirror(action, p, agent, request) {
  const src = `action_gateway:${agent}`
  const spec = {
    request_campaign_launch: () => ({ cap: 'campaigns.prepare_launch_approval', display: ['from_status'], target: { campaign_id: p.campaign_id }, base: { action: 'launch', campaign_id: p.campaign_id, start: { mode: p.start.mode, at: p.start.at ?? null }, expected_eligible: p.expected_eligible ?? null, reason: p.reason, agent_id: agent, source: src } }),
    build_campaign_targets: () => ({ cap: 'campaigns.prepare_build_targets_approval', display: ['from_status'], target: { campaign_id: p.campaign_id }, base: { action: 'build_targets', campaign_id: p.campaign_id, reason: p.reason, agent_id: agent, source: src } }),
    set_campaign_throughput: () => ({ cap: 'campaigns.prepare_throughput_approval', display: ['from_status', 'before'], target: { campaign_id: p.campaign_id }, base: { action: 'throughput', campaign_id: p.campaign_id, changes: p.changes, reason: p.reason, agent_id: agent, source: src } }),
    request_campaign_auto_enqueue: () => ({ cap: 'campaigns.prepare_auto_enqueue_approval', display: [], target: { control: 'queue_auto_enqueue_enabled' }, base: { action: 'auto_enqueue_on', reason: p.reason, agent_id: agent, source: src } }),
  }[action]()
  assert.equal(request.capability_id, spec.cap)
  assert.deepEqual(request.target, spec.target)
  const ic = Object.fromEntries(Object.entries(request.intended_change).filter(([k]) => !spec.display.includes(k)))
  assert.deepEqual(ic, spec.base, `${action}: the request matches the SQL writer's base`)
  for (const k of ['snapshot_hash', 'payload_hash', 'idempotency_key']) assert.match(request[k], /^[0-9a-f]{64}$/)
}

const launchInput = { client_request_id: 'req-launch-0001', campaign_id: DRAFT, start: 'now', reason: 'Dallas 75+ cohort is ready' }
const DALLAS_TARGETS = { [DRAFT]: { total: 300, markets: ['Dallas, TX'], null_market: 0, min_score: 75, null_score: 0 } }

// ── policy OFF ────────────────────────────────────────────────────────────────
test('policy off (absent, disabled, expired): the runner decides nothing; the request waits for a human, whose decide path is unchanged', async () => {
  for (const policy of [null, policyRow({ enabled: false }), policyRow({ expires_at: new Date(T0 - 1000).toISOString() })]) {
    const w = world({ policy, targets: DALLAS_TARGETS })
    const a = await w.agentFiles('request_campaign_launch', launchInput)
    const r = await w.run()
    assert.equal(r.decided, 0)
    assert.ok(['POLICY_ABSENT', 'POLICY_DISABLED', 'POLICY_EXPIRED'].includes(r.skipped))
    assert.equal((await w.capStore.getApproval(ORG, a.approval_id)).state, 'pending')
    assert.equal(w.calls.launch.length, 0)
    // the human approval is exactly as before: a named operator approves, the Composer launch runs as that operator
    const d = await w.approvals.decide({ org_id: ORG, identity: { user_id: OPERATOR, verified: true, named: true }, approval_id: a.approval_id, decision: 'approve', payload_hash: a.payload_hash })
    assert.equal(d.state, 'executed')
    assert.equal(w.calls.launch[0].operator, OPERATOR)
    assert.equal(d.execution_result.authority, undefined, 'a human decision carries no policy authority')
  }
})

// ── policy ON, inside ───────────────────────────────────────────────────────────
test('policy on + campaign inside: auto-approved by the policy (owner + policy id recorded), the Composer launch runs, audited with before / after / checks', async () => {
  const w = world({ targets: DALLAS_TARGETS })
  const a = await w.agentFiles('request_campaign_launch', launchInput)
  const r = await w.run()
  assert.equal(r.decided, 1)
  const after = await w.capStore.getApproval(ORG, a.approval_id)
  assert.equal(after.state, 'executed')
  assert.equal(after.decided_by, OWNER)
  assert.equal(after.decision, 'approve')
  assert.equal(after.execution_result.authority, 'auto_approved')
  assert.equal(after.execution_result.policy_id, policyRow().id)
  assert.equal(w.calls.launch.length, 1)
  assert.equal(w.calls.launch[0].launch_key, `agent-approval:${a.approval_id}`, 'the existing Composer launch path (claim, build, readiness, lifecycle)')
  const row = w.audit.find((x) => x.approval_id === a.approval_id)
  assert.deepEqual([row.action, row.outcome, row.policy_id, row.before.status, row.after.status], ['launch', 'executed', policyRow().id, 'draft', 'active'])
  assert.ok(row.checks.checks.some((c) => c.check === 'requester_allowed' && c.ok), 'the checks that ran are recorded')
  assert.equal(row.checks.requester, 'agt_cyrus')
  // a second run never executes twice
  await w.run()
  assert.equal(w.calls.launch.length, 1)
})

test('policy on: a launch blocker (suppression / template / sender coverage) still refuses; the approval records the failure', async () => {
  for (const blocker of ['sender_coverage_missing', 'template_not_ready', 'audience_fully_suppressed']) {
    const w = world({ targets: DALLAS_TARGETS, launch: () => ({ ok: false, error: blocker }) })
    const a = await w.agentFiles('request_campaign_launch', launchInput)
    await w.run()
    const after = await w.capStore.getApproval(ORG, a.approval_id)
    assert.equal(after.state, 'failed', blocker)
    assert.equal(after.execution_result.code, blocker)
    assert.equal(w.rows.get(DRAFT).status, 'draft')
    assert.equal(w.audit.find((x) => x.approval_id === a.approval_id).outcome, 'failed')
  }
})

// ── outside the policy → human ─────────────────────────────────────────────────
test('outside the policy (market, score, strategy, Vacant Home, excluded flag, above ceiling, expired) the request stays pending for a human, audited once', async () => {
  const cases = [
    { name: 'market', policy: policyRow({ allowed_markets: ['Houston, TX'] }), code: 'MARKET_NOT_ALLOWED' },
    { name: 'score', policy: policyRow({ min_acquisition_score: 80 }), code: 'SCORE_NOT_GUARANTEED', targets: { [DRAFT]: { total: 300, markets: ['Dallas, TX'], null_market: 0, min_score: 75, null_score: 0 } } },
    { name: 'strategy', policy: policyRow({ allowed_strategies: ['consider_selling'] }), code: 'STRATEGY_NOT_ALLOWED' },
    { name: 'excluded id', policy: policyRow({ excluded_campaign_ids: [DRAFT] }), code: 'CAMPAIGN_EXCLUDED' },
    { name: 'flag', policy: policyRow({ excluded_flags: ['tax delinquent'] }), code: 'EXCLUDED_FLAG' },
    { name: 'ceiling', policy: policyRow({ daily_ceiling: 1000 }), code: 'ABOVE_DAILY_CEILING' },
  ]
  for (const c of cases) {
    const w = world({ policy: c.policy, targets: c.targets || DALLAS_TARGETS })
    const a = await w.agentFiles('request_campaign_launch', launchInput)
    await w.run()
    await w.run()
    assert.equal((await w.capStore.getApproval(ORG, a.approval_id)).state, 'pending', c.name)
    assert.equal(w.calls.launch.length, 0, c.name)
    const rows = w.audit.filter((x) => x.approval_id === a.approval_id)
    assert.equal(rows.length, 1, `${c.name}: audited once, not every run`)
    assert.deepEqual([rows[0].outcome, rows[0].code], ['human_required', c.code], c.name)
  }
  // Vacant Home: the gateway itself refuses to file a launch of a paused campaign, and the policy never feeds it
  const w = world()
  assert.equal((await w.agentFiles('request_campaign_launch', { ...launchInput, campaign_id: VACANT_HOME_CAMPAIGN_ID })).refused, 'CAMPAIGN_NOT_LAUNCHABLE')
  const v = evaluateCampaign(policyRow({ excluded_campaign_ids: [] }), w.rows.get(VACANT_HOME_CAMPAIGN_ID))
  assert.equal(v.code, 'EXCLUDED_FLAG', 'the "vacant" flag alone keeps it out')
  assert.equal(evaluateCampaign(policyRow(), w.rows.get(VACANT_HOME_CAMPAIGN_ID)).code, 'CAMPAIGN_EXCLUDED')
})

test('a non-allowed principal (or a request that names no agent) is never auto-approved', async () => {
  const w = world({ targets: DALLAS_TARGETS })
  const a = await w.agentFiles('request_campaign_launch', launchInput, { agent: 'agt_vale' })
  await w.run()
  assert.equal((await w.capStore.getApproval(ORG, a.approval_id)).state, 'pending')
  assert.equal(w.audit.find((x) => x.approval_id === a.approval_id).code, 'AGENT_NOT_ALLOWED')
  // an in-app (capability plane) launch approval carries no agent: human only
  const snap = launchSnapshot({ campaign: w.rows.get(OTHER) })
  const inApp = (await w.capStore.insertApproval({ approval_id: 'apr_00000000-0000-4000-8000-000000000099', org_id: ORG, capability_id: AUTOPILOT_CAPABILITIES.launch, capability_version: 1, tier: 'requires_explicit_approval', requested_by: OPERATOR, provenance: 'model',
    target: { campaign_id: OTHER }, intended_change: { action: 'launch', campaign_id: OTHER, from_status: 'draft', start: { mode: 'now', at: null }, expected_eligible: null }, summary: [], snapshot_hash: hashCanonical({ v: 1, snapshot: snap }), payload_hash: 'a'.repeat(64), idempotency_key: 'b'.repeat(64),
    expires_at: new Date(T0 + 3600_000).toISOString(), created_at: new Date(T0).toISOString() })).row
  await w.run()
  assert.equal((await w.capStore.getApproval(ORG, inApp.approval_id)).state, 'pending')
  assert.equal(w.audit.find((x) => x.approval_id === inApp.approval_id).code, 'NOT_AN_AGENT_REQUEST')
  // a forged source naming another agent is not an allowed requester either
  const forged = { intended_change: { agent_id: 'agt_cyrus', source: 'action_gateway:agt_vale' } }
  const { requesterOf } = await import('../../src/lib/domain/campaigns/campaign-autopilot-policy.js')
  assert.equal(requesterOf(forged), null)
})

test('an emergency stop overrides the policy: nothing is decided or executed while any stop is set', async () => {
  for (const [k, v] of [['global_send_shutdown_at', '2026-12-19T14:00:00Z'], ['queue_emergency_stop_at', '2026-12-19T14:00:00Z'], ['queue_execution_mode', 'stopped'], ['queue_processor_mode', 'paused'], ['queue_runner_enabled', 'false'], ['outbound_sms_enabled', 'false']]) {
    const w = world({ controls: { ...STOPS_CLEAR, [k]: v }, targets: DALLAS_TARGETS })
    const a = await w.agentFiles('request_campaign_launch', launchInput)
    const t = await w.agentFiles('set_campaign_throughput', { client_request_id: 'req-tp-00001', campaign_id: LIVE, changes: { daily_cap: 1000 }, reason: 'scale' })
    const e = await w.agentFiles('request_campaign_auto_enqueue', { client_request_id: 'req-ae-00001', reason: 'feed it' })
    await w.run()
    for (const x of [a, t, e]) assert.equal((await w.capStore.getApproval(ORG, x.approval_id)).state, 'pending', k)
    assert.equal(w.calls.launch.length + w.calls.update.length + w.calls.system.length, 0, k)
    assert.ok(w.audit.filter((x) => x.outcome === 'skipped_stop').length >= 3, k)
  }
  // a campaign's own emergency stop
  const w = world({ targets: DALLAS_TARGETS })
  w.rows.get(LIVE).emergency_stop_at = '2026-12-19T14:00:00Z'
  const t = await w.agentFiles('set_campaign_throughput', { client_request_id: 'req-tp-00002', campaign_id: LIVE, changes: { daily_cap: 1000 }, reason: 'scale' })
  await w.run()
  assert.equal((await w.capStore.getApproval(ORG, t.approval_id)).state, 'pending')
  assert.equal(w.calls.update.length, 0)
  assert.equal(emergencyStopCode(null), 'STOP_STATE_UNREADABLE', 'unreadable controls are a stop')
})

// ── throughput ─────────────────────────────────────────────────────────────────
test('throughput: clamped to the policy ceiling (with every running campaign) and the 24-hour step-up; a decrease is never clamped; audited before / after', async () => {
  const live = world({ policy: policyRow({ allowed_markets: ['*'], min_acquisition_score: null }) })
  // 750 → asks 5,000: the step-up (500) binds first → 1,250
  const t1 = await live.agentFiles('set_campaign_throughput', { client_request_id: 'req-tp-00010', campaign_id: LIVE, changes: { daily_cap: 5000, send_interval_seconds: 18 }, reason: 'scale toward 2,500' })
  await live.run()
  assert.equal((await live.capStore.getApproval(ORG, t1.approval_id)).state, 'executed')
  assert.deepEqual(live.calls.update[0], { id: LIVE, patch: { daily_cap: 1250, send_interval_seconds: 18 } })
  const a1 = live.audit.find((x) => x.approval_id === t1.approval_id)
  assert.deepEqual([a1.before.daily_cap, a1.after.daily_cap, a1.after.send_interval_seconds], [750, 1250, 18])
  assert.equal((await live.capStore.getApproval(ORG, t1.approval_id)).execution_result.clamped, true)
  // later the same day: the baseline stays 750 (the cap before the first change of the last 24 h) → at most 1,250 again
  live.advance(3600_000)
  const t2 = await live.agentFiles('set_campaign_throughput', { client_request_id: 'req-tp-00011', campaign_id: LIVE, changes: { daily_cap: 2000 }, reason: 'scale more' })
  await live.run()
  assert.equal((await live.capStore.getApproval(ORG, t2.approval_id)).state, 'executed')
  assert.equal(live.calls.update[1].patch.daily_cap, 1250)
  // a decrease always goes through as asked
  const t3 = await live.agentFiles('set_campaign_throughput', { client_request_id: 'req-tp-00012', campaign_id: LIVE, changes: { daily_cap: 300 }, reason: 'reply backlog' })
  await live.run()
  assert.equal(live.calls.update[2].patch.daily_cap, 300)
  // pure: the ceiling binds with other running campaigns; an unbounded running campaign leaves no room
  const p = policyRow({ daily_ceiling: 2500, max_daily_step_up: 10_000 })
  assert.equal(clampThroughput(p, { campaign: { id: 'x', daily_cap: 100 }, requested: { daily_cap: 9000 }, liveCampaigns: [{ id: 'y', daily_cap: 2000 }] }).daily_cap, 500)
  assert.equal(clampThroughput(p, { campaign: { id: 'x', daily_cap: 100 }, requested: { daily_cap: 9000 }, liveCampaigns: [{ id: 'y', daily_cap: null }] }).daily_cap, 100)
  assert.equal(clampThroughput(policyRow({ daily_ceiling: 10_000, max_daily_step_up: 10_000 }), { campaign: { id: 'x', daily_cap: 0 }, requested: { daily_cap: 10_000 } }).daily_cap, 10_000)
  assert.equal(clampThroughput(p, { campaign: { id: 'x', daily_cap: 100 }, requested: { send_interval_seconds: 1 } }).code, 'INTERVAL_INVALID')
  assert.equal(baselineFromAudit([{ action: 'throughput', outcome: 'executed', at: new Date(T0 - 1000).toISOString(), before: { daily_cap: 600 } }, { action: 'throughput', outcome: 'executed', at: new Date(T0 - 5000).toISOString(), before: { daily_cap: 400 } }], T0), 400)
  assert.equal(baselineFromAudit([{ action: 'throughput', outcome: 'executed', at: new Date(T0 - 2 * 86_400_000).toISOString(), before: { daily_cap: 400 } }], T0), null)
  // the gateway refuses an out-of-schema request before anything is filed
  assert.equal(AUTOPILOT_ACTIONS.find((s) => s.name === 'set_campaign_throughput').input.properties.changes.properties.daily_cap.maximum, 10_000)
})

test('throughput on a running campaign outside the policy (market not guaranteed) goes to a human', async () => {
  const w = world() // markets Dallas / Houston only; the live campaign's composition names no market and it has no targets
  const t = await w.agentFiles('set_campaign_throughput', { client_request_id: 'req-tp-00020', campaign_id: LIVE, changes: { daily_cap: 1000 }, reason: 'scale' })
  await w.run()
  assert.equal((await w.capStore.getApproval(ORG, t.approval_id)).state, 'pending')
  assert.equal(w.audit.find((x) => x.approval_id === t.approval_id).code, 'MARKET_NOT_GUARANTEED')
})

// ── build targets ──────────────────────────────────────────────────────────────
test('build targets: a running campaign needs its composition inside the policy; a draft defers the audience checks to launch; the build service runs', async () => {
  const any = world({ policy: policyRow({ allowed_markets: ['*'], min_acquisition_score: null }) })
  const b = await any.agentFiles('build_campaign_targets', { client_request_id: 'req-bt-00001', campaign_id: LIVE, reason: 'audience exhausted; rebuild' })
  await any.run()
  assert.equal((await any.capStore.getApproval(ORG, b.approval_id)).state, 'executed')
  assert.deepEqual(any.calls.build[0], { id: LIVE, input: { internal_authorized: false } })
  const strict = world()
  const b2 = await strict.agentFiles('build_campaign_targets', { client_request_id: 'req-bt-00002', campaign_id: LIVE, reason: 'rebuild' })
  const b3 = await strict.agentFiles('build_campaign_targets', { client_request_id: 'req-bt-00003', campaign_id: OTHER, reason: 'build the draft' })
  await strict.run()
  assert.equal((await strict.capStore.getApproval(ORG, b2.approval_id)).state, 'pending', 'running + no market guarantee → human')
  assert.equal((await strict.capStore.getApproval(ORG, b3.approval_id)).state, 'executed', 'a draft never sends from a build')
  assert.equal((await strict.agentFiles('build_campaign_targets', { client_request_id: 'req-bt-00004', campaign_id: VACANT_HOME_CAMPAIGN_ID, reason: 'x y z' })).refused, 'CAMPAIGN_NOT_BUILDABLE', 'paused: never')
})

// ── auto-enqueue ───────────────────────────────────────────────────────────────
test('auto-enqueue: only ON, only under the policy (allow_auto_enqueue), only when every fed campaign is inside it and under the ceiling; paused campaigns stay paused', async () => {
  const ok = world({ policy: policyRow({ allowed_markets: ['*'], min_acquisition_score: null }) })
  const e = await ok.agentFiles('request_campaign_auto_enqueue', { client_request_id: 'req-ae-00010', reason: 'targets built' })
  await ok.run()
  assert.equal((await ok.capStore.getApproval(ORG, e.approval_id)).state, 'executed')
  assert.deepEqual(ok.calls.system.map((c) => c.pairs), [{ queue_auto_enqueue_enabled: 'true' }])
  assert.equal(ok.rows.get(VACANT_HOME_CAMPAIGN_ID).status, 'paused')
  const notAllowed = world({ policy: policyRow({ allowed_markets: ['*'], min_acquisition_score: null, allow_auto_enqueue: false }) })
  const e2 = await notAllowed.agentFiles('request_campaign_auto_enqueue', { client_request_id: 'req-ae-00011', reason: 'please' })
  await notAllowed.run()
  assert.equal((await notAllowed.capStore.getApproval(ORG, e2.approval_id)).state, 'pending')
  assert.equal(notAllowed.calls.system.length, 0)
  const outside = world() // the live campaign is outside (no market guarantee)
  const e3 = await outside.agentFiles('request_campaign_auto_enqueue', { client_request_id: 'req-ae-00012', reason: 'please' })
  await outside.run()
  assert.equal((await outside.capStore.getApproval(ORG, e3.approval_id)).state, 'pending')
  assert.match(outside.audit.find((x) => x.approval_id === e3.approval_id).code, /^FEEDABLE_OUTSIDE_POLICY/)
  // a human can never decide it through the plane (control plane writes are not an agent capability)
  assert.ok(!createDecisionRegistry(FIRST_CAPABILITIES).get(AUTOPILOT_CAPABILITIES.auto_enqueue))
})

// ── the owner's policy: validation, owner-only screen, one-tap off ──────────────
test('policy input: explicit lists, ceiling ≤ 10,000, step-up required, expiry in the future and ≤ 366 days', () => {
  const good = { enabled: true, allowed_agents: ['agt_cyrus'], allowed_markets: ['*'], allowed_strategies: ['ownership_check'], daily_ceiling: 2500, max_daily_step_up: 500, expires_at: new Date(T0 + 30 * 86_400_000).toISOString() }
  assert.equal(normalizePolicyInput(good, { now: T0 }).ok, true)
  const bad = (over) => normalizePolicyInput({ ...good, ...over }, { now: T0 }).errors.map((e) => `${e.field}:${e.code}`)
  assert.deepEqual(bad({ daily_ceiling: 10_001 }), ['daily_ceiling:OUT_OF_RANGE'])
  assert.deepEqual(bad({ max_daily_step_up: null }), ['max_daily_step_up:OUT_OF_RANGE'])
  assert.deepEqual(bad({ expires_at: new Date(T0 - 1).toISOString() }), ['expires_at:IN_THE_PAST'])
  assert.deepEqual(bad({ expires_at: new Date(T0 + 400 * 86_400_000).toISOString() }), ['expires_at:TOO_FAR'])
  assert.deepEqual(bad({ allowed_agents: ['cyrus'] }), ['allowed_agents:AGENT_ID_INVALID'])
  assert.deepEqual(bad({ allowed_agents: [] }), ['allowed_agents:REQUIRED'])
  assert.deepEqual(bad({ allowed_strategies: ['blast_everyone'] }), ['allowed_strategies:STRATEGY_UNKNOWN'])
  assert.equal(policyState(policyRow({ granted_by: null }), T0).code, 'POLICY_GRANTOR_MISSING')
  assert.ok(SQL.includes('daily_ceiling         integer not null check (daily_ceiling between 0 and 10000)'), 'the database also caps the ceiling at 10,000')
  const s = suggestedPolicy(T0)
  assert.deepEqual([s.enabled, s.daily_ceiling, s.excluded_campaign_ids, s.max_daily_step_up], [false, 2500, [VACANT_HOME_CAMPAIGN_ID], null], 'nothing is in force until the owner saves; the step-up is the owner\'s number')
})

test('owner screen: only the org owner reads or saves; save writes a new version + syncs grants + audits; one tap turns it off', async () => {
  const saved = []
  const audit = []
  const store = {
    loadLatestPolicy: async () => saved[saved.length - 1] || null,
    insertPolicy: async (_db, row) => { const r = { id: `f0f0f0f0-0000-4000-8000-00000000000${saved.length + 2}`, created_at: new Date(T0).toISOString(), ...row }; saved.push(r); return { ok: true, row: r } },
    syncGrants: async () => ({ ok: true, minted: ['agt_cyrus:campaigns.request_launch'], revoked: [], unregistered: [] }),
    appendAudit: async (_db, row) => { audit.push(row); return { ok: true } },
    ownerOverview: async () => ({ policy: saved[saved.length - 1] || null, audit: [], live: [], controls: { queue_auto_enqueue_enabled: 'false' } }),
  }
  const deps = (user) => ({ auth: () => ({ ok: true }), identity: { authenticate: async () => ({ ok: true, identity: { user_id: user, verified: true, named: true } }) },
    membership: async (_o, u) => (u === OWNER ? { role: 'owner' } : u === OPERATOR ? { role: 'operator' } : null), db: {}, orgId: ORG, now: () => T0, store })
  const req = (b) => new Request('http://x/api/cockpit/campaign-autopilot', { method: 'PUT', body: JSON.stringify(b), headers: { 'content-type': 'application/json' } })
  const body = { enabled: true, allowed_agents: ['agt_cyrus'], allowed_markets: ['*'], allowed_strategies: ['ownership_check'], daily_ceiling: 2500, max_daily_step_up: 500, allow_auto_enqueue: true, expires_at: new Date(T0 + 30 * 86_400_000).toISOString() }
  assert.equal((await handleAutopilotSave(req(body), deps(OPERATOR))).status, 403, 'an operator who is not the owner cannot set it')
  assert.equal((await handleAutopilotGet(new Request('http://x'), deps(OPERATOR))).status, 403)
  assert.equal(saved.length, 0)
  assert.equal((await handleAutopilotSave(req({ ...body, daily_ceiling: 20_000 }), deps(OWNER))).status, 422)
  const r = await handleAutopilotSave(req(body), deps(OWNER))
  assert.equal(r.status, 200)
  assert.deepEqual([saved[0].enabled, saved[0].granted_by, saved[0].org_id, saved[0].daily_ceiling], [true, OWNER, ORG, 2500])
  assert.deepEqual(audit.map((a) => `${a.action}:${a.outcome}`), ['policy_saved:saved', 'grants_synced:synced'])
  const off = await handleAutopilotDisable(new Request('http://x', { method: 'POST' }), deps(OWNER))
  assert.equal(off.status, 200)
  assert.equal(saved[1].enabled, false)
  assert.equal(saved[1].granted_by, OWNER)
  assert.equal(policyState(saved[1], T0).code, 'POLICY_DISABLED')
  assert.equal(audit[audit.length - 1].action, 'policy_disabled')
  const unauth = await handleAutopilotGet(new Request('http://x'), { ...deps(OWNER), auth: () => ({ ok: false }) })
  assert.equal(unauth.status, 401)
})

test('decideByPolicy: only an OWNER-granted policy decides; it never decides a non-pending or expired approval', async () => {
  const w = world({ targets: DALLAS_TARGETS })
  const a = await w.agentFiles('request_campaign_launch', launchInput)
  const judge = async () => ({ ok: true })
  assert.equal((await w.approvals.decideByPolicy({ org_id: ORG, approval_id: a.approval_id, authority: { policy_id: 'p', granted_by: OPERATOR }, judge })).code, 'POLICY_GRANTOR_NOT_OWNER')
  assert.equal((await w.approvals.decideByPolicy({ org_id: ORG, approval_id: a.approval_id, authority: { policy_id: 'p', granted_by: 'agt_cyrus' }, judge })).code, 'POLICY_AUTHORITY_INVALID')
  w.advance(2 * 3600_000)
  assert.equal((await w.approvals.decideByPolicy({ org_id: ORG, approval_id: a.approval_id, authority: { policy_id: 'p', granted_by: OWNER }, judge })).code, 'APPROVAL_EXPIRED')
  assert.equal(w.calls.launch.length, 0)
})

// ── the gateway side + registry ────────────────────────────────────────────────
test('gateway: four T2 request_only actions (never prohibited), each filing ONE fixed capability; the migration registers exactly them; grants cover them', () => {
  const names = ['request_campaign_launch', 'build_campaign_targets', 'set_campaign_throughput', 'request_campaign_auto_enqueue']
  for (const n of names) {
    const a = ACTIONS.find((x) => x.name === n)
    assert.ok(a, n)
    assert.deepEqual([a.tier, a.request_only, a.reversible, a.executor.kind], [2, true, false, 'js'], n)
    assert.equal(classifyProhibited({ name: a.capability, touches: a.touches, wraps: a.wraps, input_schema: a.input }).prohibited, false, n)
    assert.ok(SQL.includes(`('standing_t2_action', '${n}', 'PROPOSED_20261219120000_campaign_autopilot', 'request_only')`), n)
    assert.ok(SQL.includes(`('domain_write_action', '${n}', 'PROPOSED_20261219120000_campaign_autopilot', null)`), n)
    assert.ok(SQL.includes(`'${AUTOPILOT_REQUESTS[n].capability_id}'`), n)
  }
  assert.deepEqual(AUTOPILOT_ACTIONS.map((s) => s.capability).sort(), [...AUTOPILOT_GRANT_CAPABILITIES].sort())
  for (const c of AUTOPILOT_GRANT_CAPABILITIES) assert.ok(SQL.includes(`'${c}'`), `the grant sync mints ${c}`)
  assert.ok(SQL.includes("('definer_function', 'public.action_gateway_dw_autopilot_request(uuid,uuid,jsonb)', 'PROPOSED_20261219120000_campaign_autopilot', null)"))
  // additive only: nothing dropped, altered or replaced
  const code = SQL.replace(/^\s*--.*$/gm, '').replace(/alter table public\.campaign_autopilot_(policy|audit) enable row level security;/g, '')
  assert.ok(!/\bdrop\s|\balter\s+(table|function)|create or replace|\bdelete\s+from|\bupdate\s+public\./i.test(code), 'the migration is additive (only its own new tables get RLS)')
})

test('registry: the build / throughput decide capabilities are registered for the one decide path, never model-facing; launch reuses prepare_launch_approval unchanged', async () => {
  const reg = createDefaultCapabilityRegistry()
  for (const id of [AUTOPILOT_CAPABILITIES.build_targets, AUTOPILOT_CAPABILITIES.throughput, AUTOPILOT_CAPABILITIES.launch]) assert.ok(reg.get(id), id)
  const tools = capabilityToolDefs(reg).map((t) => t.name)
  for (const id of [AUTOPILOT_CAPABILITIES.build_targets, AUTOPILOT_CAPABILITIES.throughput]) {
    assert.ok(!tools.includes(`cap__${id.replace(/\./g, '__')}`), id)
    assert.equal((await reg.get(id).prepare({}, {})).code, 'FILED_BY_ACTION_GATEWAY_ONLY')
  }
  // the launch snapshot the gateway computes from the raw row ≡ the decide path's (getCampaign returns the raw row)
  const row = campaigns().get(DRAFT)
  assert.deepEqual(launchSnapshot({ campaign: row }), await reg.get(AUTOPILOT_CAPABILITIES.launch).snapshot({ campaign_id: DRAFT }, { services: { campaigns: { get: async () => ({ ok: true, campaign: row }) } } }))
})

test('pure: composition guarantees (market, score) and the launch ceiling', () => {
  const c = campaigns().get(DRAFT)
  assert.deepEqual(guaranteedMarkets(c), ['Dallas, TX'])
  assert.equal(guaranteedMinScore(c), 75)
  assert.equal(guaranteedMinScore(campaigns().get(LIVE)), null)
  assert.equal(launchCeilingVerdict(policyRow(), c, [campaigns().get(LIVE)]).ok, true)
  assert.equal(launchCeilingVerdict(policyRow({ daily_ceiling: 1200 }), c, [campaigns().get(LIVE)]).code, 'ABOVE_DAILY_CEILING')
  assert.equal(launchCeilingVerdict(policyRow(), { ...c, daily_cap: null }, []).code, 'DAILY_CAP_REQUIRED')
  // targets as evidence only when allowed, and an incomplete read is never evidence
  const pinned = campaigns().get(OTHER)
  assert.equal(evaluateCampaign(policyRow({ allowed_markets: ['Atlanta, GA'], min_acquisition_score: 70 }), pinned, { targets: { total: 10, markets: ['Atlanta, GA'], null_market: 0, min_score: 71, null_score: 0 }, useTargets: true }).ok, true)
  assert.equal(evaluateCampaign(policyRow({ allowed_markets: ['Atlanta, GA'], min_acquisition_score: 70 }), pinned, { targets: { total: 10, markets: ['Atlanta, GA'], null_market: 0, min_score: 71, null_score: 0 }, useTargets: false }).code, 'SCORE_NOT_GUARANTEED')
  assert.equal(evaluateCampaign(policyRow({ allowed_markets: ['Atlanta, GA'], min_acquisition_score: 70 }), pinned, { targets: { total: 10, markets: ['Atlanta, GA'], null_market: 0, min_score: 71, null_score: 1 }, useTargets: true }).code, 'SCORE_NOT_GUARANTEED')
})
