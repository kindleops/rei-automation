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
  guaranteedMinScore, guaranteedMarkets, AUTOPILOT_CAPABILITIES, AUTOPILOT_GRANT_CAPABILITIES, AUTOPILOT_ACTOR_ID, countsTowardCeiling, liveCapSum, targetsInsidePolicy,
} from '../../src/lib/domain/campaigns/campaign-autopilot-policy.js'
import { launchComposedCampaign, _resetComposerFlights, composerCampaignPayload } from '../../src/lib/domain/campaigns/campaign-composer.js'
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
import { blockingRequest, ceilingOccupancy, launchRequestDefect, REQUESTER_FIXABLE } from '../../src/lib/domain/campaigns/campaign-autopilot-policy.js'
import { autopilotView } from '../../src/lib/domain/action-gateway/actions/campaigns/index.js'
import { boundSnapshotOf, changedFields } from '../../src/lib/agent/capabilities/approvals.js'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
const SQL = fs.readFileSync(path.join(REPO, 'supabase/migrations/PROPOSED_20261219120000_campaign_autopilot.sql'), 'utf8')
const OUTCOMES_SQL = fs.readFileSync(path.join(REPO, 'supabase/migrations/PROPOSED_20261221120000_campaign_autopilot_outcomes.sql'), 'utf8')
const OUTCOMES_ROLLBACK = fs.readFileSync(path.join(REPO, 'supabase/migrations/PROPOSED_20261221120000_campaign_autopilot_outcomes_rollback.sql'), 'utf8')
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
    [DRAFT, { id: DRAFT, name: 'Dallas 75+ tax delinquent', status: 'draft', market: null, daily_cap: 500, total_cap: 1000, send_interval_seconds: 45, contact_window_start: '09:00:00', contact_window_end: '20:00:00', auto_queue_enabled: true, emergency_stop_at: null,
      metadata: { template_use_case: 'ownership_check', stage_code: 'S1', composer_campaign_size: 'custom', target_filters: tf([{ field_key: 'properties.market', operator: 'is_any_of', value: ['Dallas, TX'] }, { field_key: 'properties.final_acquisition_score', operator: 'gte', value: '75' }]) } }],
    [LIVE, { id: LIVE, name: 'Tax Delinquent - Poor and Unsound', status: 'active', market: null, daily_cap: 750, total_cap: 1000, send_interval_seconds: 45, auto_queue_enabled: true, emergency_stop_at: null,
      metadata: { template_use_case: 'ownership_check', composer_campaign_size: 'custom', target_filters: tf([{ field_key: 'properties.tax_delinquent', operator: 'is_true', value: true }, { field_key: 'properties.building_condition', operator: 'is_any_of', value: ['Poor', 'Unsound'] }]) } }],
    [VACANT_HOME_CAMPAIGN_ID, { id: VACANT_HOME_CAMPAIGN_ID, name: 'Entity Graph · Properties · flags: Vacant Home · s', status: 'paused', market: null, daily_cap: 750, auto_queue_enabled: true, emergency_stop_at: null, metadata: { template_use_case: 'ownership_check', target_filters: tf([{ field_key: 'properties.property_id', operator: 'is_any_of', value: ['278618016'] }]) } }],
    [OTHER, { id: OTHER, name: 'Atlanta draft', status: 'draft', market: 'Atlanta, GA', daily_cap: 500, contact_window_start: '09:00', contact_window_end: '20:00', metadata: { template_use_case: 'ownership_check', composer_campaign_size: 'all', target_filters: tf([]) } }],
  ])
}
function policyRow(over = {}) {
  return { id: 'f0f0f0f0-0000-4000-8000-000000000001', org_id: ORG, enabled: true, allowed_agents: ['agt_cyrus'], allowed_markets: ['Dallas, TX', 'Houston, TX'], allowed_strategies: ['ownership_check'],
    min_acquisition_score: 60, excluded_campaign_ids: [VACANT_HOME_CAMPAIGN_ID], excluded_flags: ['vacant'], daily_ceiling: 2500, max_daily_step_up: 500, allow_auto_enqueue: true,
    expires_at: new Date(T0 + 30 * 86_400_000).toISOString(), granted_by: OWNER, created_at: new Date(T0 - 3600_000).toISOString(), ...over }
}

function world({ policy = policyRow(), controls = { ...STOPS_CLEAR }, launch = null, targets = {}, auditFails = false, outcomes = false, sending = {} } = {}) {
  let t = T0
  const now = () => t
  const rows = campaigns()
  const audit = []
  const calls = { launch: [], update: [], build: [], system: [] }
  const capStore = createMemoryCapabilityStore({ members: [{ org_id: ORG, user_id: OWNER, role: 'owner' }, { org_id: ORG, user_id: OPERATOR, role: 'operator' }, { org_id: ORG, user_id: AUTOPILOT_ACTOR_ID, role: 'operator' }], now: () => t })
  const state = { policy, controls, lease: null, auditFails, outcomes }
  const origins = new Map() // approval_id → the filing intent (stands in for public.campaign_autopilot_request_origin)
  const store = {
    loadLatestPolicy: async () => state.policy,
    readControls: async () => ({ ...state.controls }),
    campaignRow: async (_db, id) => (rows.get(id) ? structuredClone(rows.get(id)) : null),
    liveCampaigns: async () => [...rows.values()].filter(countsTowardCeiling).map((c) => structuredClone(c)),
    targetFacts: async (_db, id) => targets[id] || { total: 0, markets: [], null_market: 0, min_score: null, null_score: 0 },
    recentAudit: async (_db, { approvalIds = [], campaignId = null, action = null, sinceIso = null } = {}) => audit.filter((r) => (!approvalIds.length || approvalIds.includes(r.approval_id)) && (!campaignId || r.campaign_id === campaignId) && (!action || r.action === action) && (!sinceIso || r.at >= sinceIso)),
    appendAudit: async (_db, row) => { if (state.auditFails) return { ok: false, error: 'down' }; audit.push({ at: new Date(t).toISOString(), ...structuredClone(row) }); return { ok: true } },
    tryLease: async (_db, holder) => { state.leaseCalls = (state.leaseCalls || 0) + 1; if (state.leaseFailAt && state.leaseCalls >= state.leaseFailAt) return false; if (state.lease && state.lease !== holder) return false; state.lease = holder; return true },
    syncGrants: async (_db, org) => { state.syncs = [...(state.syncs || []), org]; return { ok: true, revoked: ['agt_cyrus:campaigns.request_launch'] } },
    releaseLease: async (_db, holder) => { if (state.lease === holder) state.lease = null },
    requestOrigin: async (_db, id) => origins.get(id) || null,
    // lc-drift-1221: the retire path's facts (default: not sending)
    sendingFacts: async (_db, id) => (rows.get(id) ? { auto_send_enabled: false, queued: 0, sent_24h: 0, ...(sending[id] || {}) } : null),
  }
  const services = {
    campaigns: {
      row: async (id) => (rows.get(id) ? structuredClone(rows.get(id)) : null),
      get: async (id) => (rows.get(id) ? { ok: true, campaign: structuredClone(rows.get(id)) } : null),
      // stands in for the Composer launch: its audience guard runs after the (re)build, before activation
      launch: async (args) => {
        calls.launch.push(args)
        if (typeof args.audience_guard === 'function') { const g = await args.audience_guard(args.campaign_id); if (!g.ok) return { ok: false, error: 'audience_outside_policy', code: g.code } }
        const r = launch ? launch(args) : { ok: true, state: 'active', mode: 'now', eligible: 400, inserted: 400 }
        if (r.ok) rows.get(args.campaign_id).status = 'active'
        return r
      },
      lifecycle: async (id, input) => { calls.lifecycle = [...(calls.lifecycle || []), { id, ...input }]; if (state.pauseFails) return { ok: false, error: 'lifecycle_down' }; if (input.action === 'pause') rows.get(id).status = 'paused'; return { ok: true, to: rows.get(id).status } },

      // (the editor merges metadata keys, as campaign-automation-service#updateCampaign does)
      update: async (id, patch) => { calls.update.push({ id, patch }); if (state.updateFails) return { ok: false, error: 'down' }; const { metadata, campaign_size: _s, ...cols } = patch; Object.assign(rows.get(id), cols); if (metadata) rows.get(id).metadata = { ...rows.get(id).metadata, ...metadata }; return { ok: true } },
      sizePayload: async (c, o) => composerCampaignPayload(c, o), // the lazy service resolver (capabilities/services.js)
      buildTargets: async (id, input) => { calls.build.push({ id, input }); return { ok: true, built_count: 350, preview: { ready_to_queue: 350 } } },
    },
    alerts: { critical: async (payload) => { calls.alerts = [...(calls.alerts || []), payload] } },
  }
  const approvals = createCapabilityApprovals({ store: capStore, registry: createDecisionRegistry(FIRST_CAPABILITIES), services, now })
  const setSystemValues = async (pairs, opts) => { calls.system.push({ pairs, opts }); Object.assign(state.controls, pairs); return { ok: true, blocked_keys: [] } }

  /** The gateway side: the action's JS executor builds the request; this stands in for the SQL writer (same base check). */
  /** Stands in for public.action_gateway_autopilot_facts (the outcomes link), from the same in-memory state. */
  async function facts(campaignId) {
    const all = await capStore.listApprovals(ORG, { capability_ids: [...Object.values(AUTOPILOT_CAPABILITIES)], limit: 200 })
    const pol = state.policy
    return {
      ok: true, version: 2,
      policy: pol ? { active: pol.enabled === true && Date.parse(pol.expires_at) > t, daily_ceiling: pol.daily_ceiling, max_daily_step_up: pol.max_daily_step_up, expires_at: pol.expires_at } : null,
      campaigns: [...rows.values()].filter((c) => c.auto_queue_enabled === true && !['draft', 'built', 'paused', 'completed', 'archived', 'cancelled', 'failed'].includes(c.status))
        .map((c) => ({ id: c.id, name: c.name, status: c.status, daily_cap: c.daily_cap ?? null, auto_queue_enabled: true, auto_send_enabled: c.auto_send_enabled ?? null, emergency_stop: Boolean(c.emergency_stop_at),
          production_launch: Boolean(c.metadata?.production_launch), live_queue_history: c.live_queue_history !== false })),
      requests: all.filter((a) => a.target?.campaign_id === campaignId).slice(0, 10).map((a) => {
        const last = audit.filter((r) => r.approval_id === a.approval_id).at(-1)
        const st = a.state === 'pending' && Date.parse(a.expires_at) <= t ? 'expired' : a.state
        const er = a.execution_result || {}
        return { approval_id: a.approval_id, capability_id: a.capability_id, state: st, agent_id: a.intended_change?.agent_id || null, created_at: a.created_at, expires_at: a.expires_at, decided_at: a.decided_at,
          code: { executed: er.code ?? null, failed: er.code || er.error || 'FAILED', refused_drift: er.refused || 'STATE_DRIFTED', cancelled: er.refused || 'CANCELLED', expired: 'EXPIRED' }[st] ?? null,
          changed_fields: er.changed_fields ?? null, decided_via: er.decided_via ?? null, guard_code: er.guard_code ?? null, blocker_codes: er.blocker_codes ?? null, launch_ready: er.launch_ready ?? null, readiness_state: er.readiness_state ?? null, last_check: last ? { outcome: last.outcome, code: last.code, at: last.at } : null }
      }),
    }
  }

  async function agentFiles(action, input, { agent = 'agt_cyrus', skipPolicy = false } = {}) {
    const logic = AUTOPILOT_LOGIC[action]
    const outcomes = state.outcomes // the outcomes link applied (it can be applied mid-test: w.state.outcomes = true)
    const t2 = { campaign: async (id) => (rows.get(id) ? structuredClone(rows.get(id)) : null), ...(outcomes ? { autopilotFacts: facts } : {}) }
    const resource = await logic.resolve(input, { services: { t2 } })
    const params = JSON.parse(JSON.stringify(logic.params(input, resource, { principal: { agent_id: agent } })))
    const pol = await logic.policy({ input, resource, params, services: { t2 } })
    // skipPolicy: a request filed by the gateway BEFORE its up-front refusals existed (the incident's own approvals)
    if (pol.decision !== 'allow' && !skipPolicy) return { refused: pol.code, evidence: pol.evidence }
    let filed = null
    let writerRefused = null
    t2.autopilotRequest = async (intentId, token, request) => {
      sqlWriterMirror(action, params, agent, request, { outcomes })
      // the outcomes writer's serialization (one autopilot-decidable request per campaign)
      if (outcomes && request.target.campaign_id) {
        const live = (await capStore.listApprovals(ORG, { capability_ids: [...Object.values(AUTOPILOT_CAPABILITIES)], limit: 200 }))
          .filter((a) => a.target?.campaign_id === request.target.campaign_id && (a.state === 'executing' || (a.state === 'pending' && Date.parse(a.expires_at) > t)) && a.idempotency_key !== request.idempotency_key
            && !audit.some((r) => r.approval_id === a.approval_id && r.outcome === 'human_required'))
          .sort((x, y) => x.created_at.localeCompare(y.created_at))[0]
        if (live) { writerRefused = { refused: live.capability_id === AUTOPILOT_CAPABILITIES.launch ? 'LAUNCH_PENDING' : 'CAMPAIGN_CHANGE_PENDING', approval_id: live.approval_id }; return { status: 'refused', code: writerRefused.refused } }
      }
      const row = { approval_id: `apr_${hashCanonical({ intentId }).slice(0, 8)}-0000-4000-8000-${hashCanonical({ intentId }).slice(0, 12)}`, org_id: ORG, capability_id: request.capability_id, capability_version: 1,
        tier: 'requires_explicit_approval', requested_by: SPONSOR, provenance: 'model', target: request.target, intended_change: request.intended_change, summary: request.summary,
        snapshot_hash: request.snapshot_hash, payload_hash: request.payload_hash, idempotency_key: request.idempotency_key, expires_at: new Date(t + request.ttl_seconds * 1000).toISOString(), created_at: new Date(t).toISOString() }
      filed = (await capStore.insertApproval(row)).row
      origins.set(filed.approval_id, { agent_id: agent, action, state: 'succeeded', intent_id: intentId })
      return { status: 'succeeded', result: { approval_id: filed.approval_id } }
    }
    await logic.execute({ intent: { intent_id: `${action}-${Math.random()}`, params }, services: { t2 }, lease_token: 'lease', org_id: ORG })
    return writerRefused || filed
  }
  const run = (holder) => runCampaignAutopilot({ db: {}, approvals, capStore, orgId: ORG, now, store, setSystemValues, ...(holder ? { holder } : {}) })
  return { rows, audit, calls, capStore, approvals, state, run, agentFiles, origins, targets, facts, advance: (ms) => { t += ms }, now }
}

/** Mirror of public.action_gateway_dw_autopilot_request's authority check: (intended_change − display keys) = the base built from the intent. */
function sqlWriterMirror(action, p, agent, request, { outcomes = false } = {}) {
  const src = `action_gateway:${agent}`
  // the outcomes link's writer adds bound_snapshot as a display key (and request_campaign_pause); before it, neither exists
  const B = outcomes ? ['bound_snapshot', 'retry_of_approval_id'] : []
  const spec = {
    request_campaign_launch: () => ({ cap: 'campaigns.prepare_launch_approval', display: ['from_status', ...B], target: { campaign_id: p.campaign_id }, base: { action: 'launch', campaign_id: p.campaign_id, start: { mode: p.start.mode, at: p.start.at ?? null }, expected_eligible: p.expected_eligible ?? null, reason: p.reason, agent_id: agent, source: src } }),
    build_campaign_targets: () => ({ cap: 'campaigns.prepare_build_targets_approval', display: ['from_status', ...B], target: { campaign_id: p.campaign_id }, base: { action: 'build_targets', campaign_id: p.campaign_id, reason: p.reason, agent_id: agent, source: src } }),
    set_campaign_throughput: () => ({ cap: 'campaigns.prepare_throughput_approval', display: ['from_status', 'before', ...B], target: { campaign_id: p.campaign_id }, base: { action: 'throughput', campaign_id: p.campaign_id, changes: p.changes, reason: p.reason, agent_id: agent, source: src } }),
    request_campaign_auto_enqueue: () => ({ cap: 'campaigns.prepare_auto_enqueue_approval', display: [], target: { control: 'queue_auto_enqueue_enabled' }, base: { action: 'auto_enqueue_on', reason: p.reason, agent_id: agent, source: src } }),
    request_campaign_pause: () => { assert.ok(outcomes, 'request_campaign_pause exists only with the outcomes writer'); return { cap: 'campaigns.prepare_pause_approval', display: ['from_status', ...B], target: { campaign_id: p.campaign_id }, base: { action: 'pause', campaign_id: p.campaign_id, reason: p.reason, agent_id: agent, source: src } } },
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
test('policy on + campaign inside: auto-approved by the policy (system actor decides, owner recorded as grantor, policy id), the Composer launch runs with the policy authority, audited', async () => {
  const w = world({ targets: DALLAS_TARGETS })
  const a = await w.agentFiles('request_campaign_launch', launchInput)
  const r = await w.run()
  assert.equal(r.decided, 1)
  const after = await w.capStore.getApproval(ORG, a.approval_id)
  assert.equal(after.state, 'executed')
  assert.equal(after.decided_by, AUTOPILOT_ACTOR_ID, 'never recorded as the owner\'s own decision')
  assert.notEqual(after.decided_by, OWNER)
  assert.equal(after.decision, 'approve')
  assert.deepEqual([after.execution_result.authority, after.execution_result.decided_via, after.execution_result.policy_id, after.execution_result.grantor], ['auto_approved', 'campaign_autopilot_policy', policyRow().id, OWNER])
  const listed = await w.approvals.list({ org_id: ORG, identity: { user_id: OWNER, verified: true, named: true }, states: ['executed'] })
  assert.equal(listed.approvals.find((x) => x.approval_id === a.approval_id).decided_by_self, false, 'the owner did not decide it')
  assert.equal(w.calls.launch.length, 1)
  assert.equal(w.calls.launch[0].launch_key, `agent-approval:${a.approval_id}`, 'the existing Composer launch path (claim, build, readiness, lifecycle)')
  assert.equal(w.calls.launch[0].operator, AUTOPILOT_ACTOR_ID)
  assert.deepEqual([w.calls.launch[0].authority.source, w.calls.launch[0].authority.policy_id, w.calls.launch[0].audit.source], ['campaign_autopilot_policy', policyRow().id, 'campaign_autopilot_policy'])
  assert.equal(typeof w.calls.launch[0].audience_guard, 'function', 'the rebuilt audience is re-checked inside the launch')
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
  assert.equal(evaluateCampaign(policyRow({ excluded_campaign_ids: [], excluded_flags: [] }), w.rows.get(VACANT_HOME_CAMPAIGN_ID)).code, 'CAMPAIGN_NEVER_AUTOPILOT', 'the code floor, whatever the policy lists')
  assert.equal(evaluateCampaign(policyRow({ excluded_campaign_ids: [] }), { ...w.rows.get(DRAFT), name: 'Vacant Home Dallas' }).code, 'EXCLUDED_FLAG', 'the "vacant" flag keeps others out')
  assert.ok(normalizePolicyInput({ enabled: false, daily_ceiling: 1, max_daily_step_up: 1, expires_at: new Date(T0 + 86_400_000).toISOString(), excluded_campaign_ids: [] }, { now: T0 }).row.excluded_campaign_ids.includes(VACANT_HOME_CAMPAIGN_ID), 'the owner cannot remove it')
  assert.ok(SQL.includes("excluded_campaign_ids @> array['a99fe089-6fe5-4123-a78b-5f7319fee690']::uuid[]") && SQL.includes("'CAMPAIGN_NEVER_AUTOPILOT'"), 'the database enforces the floor too')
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
  for (const [k, v] of [['global_send_shutdown_at', '2026-12-19T14:00:00Z'], ['queue_emergency_stop_at', '2026-12-19T14:00:00Z'], ['queue_execution_mode', 'stopped'], ['queue_processor_mode', 'paused'], ['queue_runner_enabled', 'false'], ['outbound_sms_enabled', 'false'], ['campaign_mode', 'paused'], ['campaign_mode', 'off']]) {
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
  const any = world({ policy: policyRow({ allowed_markets: ['*'], min_acquisition_score: null }), targets: { [LIVE]: { total: 350, markets: ['Dallas, TX'], null_market: 0, min_score: 40, null_score: 0 } } })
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
  const syncs = []
  const feeder = []
  const store = {
    loadLatestPolicy: async () => saved[saved.length - 1] || null,
    insertPolicy: async (_db, row) => { const r = { id: `f0f0f0f0-0000-4000-8000-00000000000${saved.length + 2}`, created_at: new Date(T0).toISOString(), ...row }; saved.push(r); return { ok: true, row: r } },
    syncGrants: async (_db, org) => { syncs.push(org); return { ok: true, minted: ['agt_cyrus:campaigns.request_launch'], revoked: syncs.length > 1 ? ['agt_cyrus:campaigns.request_launch'] : [], unregistered: [] } },
    appendAudit: async (_db, row) => { audit.push(row); return { ok: true } },
    ownerOverview: async () => ({ policy: saved[saved.length - 1] || null, audit: [], live: [], controls: { queue_auto_enqueue_enabled: 'false' } }),
  }
  const deps = (user) => ({ auth: () => ({ ok: true }), identity: { authenticate: async () => ({ ok: true, identity: { user_id: user, verified: true, named: true } }) },
    membership: async (_o, u) => (u === OWNER ? { role: 'owner' } : u === OPERATOR ? { role: 'operator' } : null), db: {}, orgId: ORG, now: () => T0, store,
    setSystemValues: async (pairs) => { feeder.push(pairs); return { ok: true, blocked_keys: [] } } })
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
  assert.deepEqual(syncs, [ORG], 'the grant sync is per org')
  assert.equal((await handleAutopilotDisable(new Request('http://x', { method: 'POST', body: '{}' }), deps(OPERATOR))).status, 403)
  const off = await handleAutopilotDisable(new Request('http://x', { method: 'POST', body: JSON.stringify({ feeder_off: true }), headers: { 'content-type': 'application/json' } }), deps(OWNER))
  assert.equal(off.status, 200)
  const offBody = await off.json()
  assert.equal(saved[1].enabled, false)
  assert.equal(saved[1].granted_by, OWNER)
  assert.equal(policyState(saved[1], T0).code, 'POLICY_DISABLED')
  assert.deepEqual(syncs, [ORG, ORG], 'one tap off revokes the autopilot grants (sync of the disabled policy)')
  assert.deepEqual(offBody.grants_revoked, ['agt_cyrus:campaigns.request_launch'])
  assert.deepEqual(feeder, [{ queue_auto_enqueue_enabled: 'false' }], 'the owner chose to turn the feeder off too')
  assert.equal(offBody.feeder, 'off')
  assert.ok(audit.some((a) => a.action === 'policy_disabled' && a.code === 'DISABLED') && audit.some((a) => a.code === 'FEEDER_OFF'))
  // without feeder_off the feeder is left alone
  const off2 = await handleAutopilotDisable(new Request('http://x', { method: 'POST', body: '{}' }), deps(OWNER))
  assert.equal(off2.status, 200)
  assert.equal(feeder.length, 1)
  const unauth = await handleAutopilotGet(new Request('http://x'), { ...deps(OWNER), auth: () => ({ ok: false }) })
  assert.equal(unauth.status, 401)
})

test('decideByPolicy: only an OWNER-granted policy decides; it never decides a non-pending or expired approval', async () => {
  const w = world({ targets: DALLAS_TARGETS })
  const a = await w.agentFiles('request_campaign_launch', launchInput)
  const judge = async () => ({ ok: true })
  const A = (o) => ({ policy_id: 'p', actor_id: AUTOPILOT_ACTOR_ID, ...o })
  assert.equal((await w.approvals.decideByPolicy({ org_id: ORG, approval_id: a.approval_id, authority: A({ granted_by: OPERATOR }), judge })).code, 'POLICY_GRANTOR_NOT_OWNER')
  assert.equal((await w.approvals.decideByPolicy({ org_id: ORG, approval_id: a.approval_id, authority: A({ granted_by: 'agt_cyrus' }), judge })).code, 'POLICY_AUTHORITY_INVALID')
  assert.equal((await w.approvals.decideByPolicy({ org_id: ORG, approval_id: a.approval_id, authority: A({ granted_by: OWNER, actor_id: OWNER }), judge })).code, 'POLICY_AUTHORITY_INVALID', 'the decider of record is never the owner')
  assert.equal((await w.approvals.decideByPolicy({ org_id: ORG, approval_id: a.approval_id, authority: A({ granted_by: OWNER, actor_id: '99999999-0000-4000-8000-000000000000' }), judge })).code, 'POLICY_ACTOR_NOT_REGISTERED')
  w.advance(2 * 3600_000)
  assert.equal((await w.approvals.decideByPolicy({ org_id: ORG, approval_id: a.approval_id, authority: A({ granted_by: OWNER }), judge })).code, 'APPROVAL_EXPIRED')
  assert.equal(w.calls.launch.length, 0)
})

// ── the gateway side + registry ────────────────────────────────────────────────
test('gateway: five T2 request_only actions (never prohibited), each filing ONE fixed capability; the migrations register exactly them; grants cover them', () => {
  const names = ['request_campaign_launch', 'build_campaign_targets', 'set_campaign_throughput', 'request_campaign_auto_enqueue']
  {
    const a = ACTIONS.find((x) => x.name === 'request_campaign_pause')
    assert.deepEqual([a.tier, a.request_only, a.reversible, a.executor.kind], [2, true, false, 'js'])
    assert.equal(classifyProhibited({ name: a.capability, touches: a.touches, wraps: a.wraps, input_schema: a.input }).prohibited, false)
    assert.ok(OUTCOMES_SQL.includes("('standing_t2_action', 'request_campaign_pause', 'PROPOSED_20261221120000_campaign_autopilot_outcomes', 'request_only')"))
    assert.ok(OUTCOMES_SQL.includes("('domain_write_action', 'request_campaign_pause', 'PROPOSED_20261221120000_campaign_autopilot_outcomes', null)"))
    assert.ok(OUTCOMES_SQL.includes(`'${AUTOPILOT_REQUESTS.request_campaign_pause.capability_id}'`))
  }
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
  for (const c of AUTOPILOT_GRANT_CAPABILITIES) assert.ok(OUTCOMES_SQL.includes(`'${c}'`), `the grant sync (outcomes link) mints ${c}`)
  assert.ok(SQL.includes("('definer_function', 'public.action_gateway_dw_autopilot_request(uuid,uuid,jsonb)', 'PROPOSED_20261219120000_campaign_autopilot', null)"))
  // additive only: nothing dropped, altered or replaced
  // statements of the migration itself (function bodies run later, on call): only its OWN new tables get RLS
  const code = SQL.replace(/\$fn\$[\s\S]*?\$fn\$/g, '').replace(/^\s*--.*$/gm, '').replace(/alter table public\.campaign_autopilot_(policy|audit|run_lease) enable row level security;/g, '')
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

// ── review 2026-12-19 (REQUEST CHANGES on 96f68ba4) ─────────────────────────────
test('review 1: campaign.market is no guarantee when the campaign has catalog filters; target evidence is the PROPERTY market; an incomplete read is never evidence', () => {
  const withFilters = { id: OTHER, market: 'Atlanta, GA', metadata: { template_use_case: 'ownership_check', target_filters: tf([{ field_key: 'properties.tax_delinquent', operator: 'is_true', value: true }]) } }
  assert.equal(guaranteedMarkets(withFilters), null, 'the builder ignores campaign.market for a catalog campaign')
  assert.deepEqual(guaranteedMarkets({ id: OTHER, market: 'Atlanta, GA', metadata: { target_filters: tf([]) } }), ['Atlanta, GA'], 'only a filterless campaign narrows by it')
  const p = policyRow({ allowed_markets: ['Atlanta, GA'], min_acquisition_score: null })
  assert.equal(evaluateCampaign(p, withFilters).code, 'MARKET_NOT_GUARANTEED')
  assert.equal(evaluateCampaign(p, withFilters, { targets: { total: 5, incomplete: true, markets: ['Atlanta, GA'], null_market: 0, min_score: 90, null_score: 0 }, useTargets: true }).code, 'MARKET_NOT_GUARANTEED')
  assert.deepEqual(targetsInsidePolicy(p, { total: 3, markets: ['Atlanta, GA', 'Dallas, TX'], null_market: 0, min_score: 80, null_score: 0 }).code, 'TARGET_MARKET_NOT_ALLOWED')
  assert.equal(targetsInsidePolicy(p, { total: 3, markets: ['Atlanta, GA'], null_market: 1, min_score: 80, null_score: 0 }).code, 'TARGET_MARKET_UNKNOWN')
  assert.equal(targetsInsidePolicy(policyRow({ allowed_markets: ['*'], min_acquisition_score: 70 }), { total: 3, markets: ['X'], null_market: 0, min_score: 65, null_score: 0 }).code, 'TARGET_SCORE_BELOW_MINIMUM')
  assert.equal(targetsInsidePolicy(p, { total: 0, markets: [], null_market: 0, min_score: null, null_score: 0 }).code, 'NO_TARGETS')
  assert.equal(targetsInsidePolicy(p, { total: 3, markets: ['Atlanta, GA'], null_market: 0, min_score: 80, null_score: 0 }).ok, true)
})

test('review 1: the launch re-checks the FRESHLY built audience: a rebuilt target outside the policy refuses the launch (nothing activates)', async () => {
  // the filters guarantee Dallas + 75; the rebuild nevertheless produced an Atlanta target (e.g. a property moved market)
  const w = world({ targets: { [DRAFT]: { total: 300, markets: ['Dallas, TX', 'Atlanta, GA'], null_market: 0, min_score: 75, null_score: 0 } } })
  const a = await w.agentFiles('request_campaign_launch', launchInput)
  await w.run()
  const after = await w.capStore.getApproval(ORG, a.approval_id)
  assert.equal(after.state, 'failed')
  assert.equal(after.execution_result.code, 'audience_outside_policy')
  assert.equal(w.rows.get(DRAFT).status, 'draft', 'not activated')
})

test('review 1: the real Composer launch runs the audience guard after the rebuild and before activation; a policy launch is recorded as the policy, never as operator:composer_launch', async () => {
  const ID2 = '7d3f0000-0000-4000-8000-0000000000c9'
  const mk = () => {
    const calls = { lifecycle: [], events: [], builds: 0, finish: [] }
    let status = 'draft'
    let claim = null
    return { calls, deps: {
      supabase: {}, nowMs: T0,
      claimCampaignLaunch: async (_s, { launchKey }) => { if (claim) return { claimed: false, reason: 'launch_in_progress' }; claim = { launchKey, token: 't1' }; return { claimed: true, token: 't1', mode: 'function' } },
      finishCampaignLaunch: async (_s, { outcome }) => { calls.finish.push(outcome); if (outcome === 'failed') claim = null; return { ok: true } },
      loadCampaignStatus: async () => ({ id: ID2, status, total_cap: 1000, metadata: { composer_campaign_size: 'custom' } }),
      buildCampaignTargets: async () => { calls.builds += 1; return { ok: true, success: true, build_summary: { ready: 10 } } },
      evaluateCampaignLaunchReadiness: async () => ({ launch_readiness: 'ready', blockers: [], warnings: [], launch_ready_recipient_count: 10 }),
      applyCampaignLifecycleAction: async (_id, input) => { calls.lifecycle.push(input); status = 'active'; return { ok: true, to: 'active', inserted: 10 } },
      recordCampaignEvent: async (e) => { calls.events.push(e) },
    } }
  }
  _resetComposerFlights()
  const refused = mk()
  let guardedAfterBuild = null
  const r1 = await launchComposedCampaign({ campaign_id: ID2, launch_key: 'agent-approval:x1', start: { mode: 'now' }, operator: AUTOPILOT_ACTOR_ID,
    authority: { source: 'campaign_autopilot_policy', authority: 'auto_approved', policy_id: 'pol-1', grantor: OWNER },
    audience_guard: async () => { guardedAfterBuild = refused.calls.builds; return { ok: false, code: 'TARGET_MARKET_NOT_ALLOWED' } } }, refused.deps)
  assert.deepEqual([r1.ok, r1.error, r1.code], [false, 'audience_outside_policy', 'TARGET_MARKET_NOT_ALLOWED'])
  assert.equal(guardedAfterBuild, 1, 'the guard ran after the rebuild')
  assert.equal(refused.calls.lifecycle.length, 0, 'nothing activated')
  assert.deepEqual(refused.calls.finish, ['failed'], 'the claim is released')
  _resetComposerFlights()
  const ok = mk()
  const r2 = await launchComposedCampaign({ campaign_id: ID2, launch_key: 'agent-approval:x2', start: { mode: 'now' }, operator: AUTOPILOT_ACTOR_ID,
    authority: { source: 'campaign_autopilot_policy', authority: 'auto_approved', policy_id: 'pol-1', grantor: OWNER }, audience_guard: async () => ({ ok: true }) }, ok.deps)
  assert.equal(r2.ok, true)
  assert.equal(ok.calls.lifecycle[0].reason, 'campaign_autopilot_policy:pol-1')
  assert.notEqual(ok.calls.lifecycle[0].reason, 'operator:composer_launch')
  assert.match(ok.calls.events[0].title, /campaign autopilot policy/)
  assert.deepEqual(ok.calls.events[0].metadata.authority, { source: 'campaign_autopilot_policy', authority: 'auto_approved', policy_id: 'pol-1', grantor: OWNER })
  // a human launch is unchanged
  _resetComposerFlights()
  const human = mk()
  await launchComposedCampaign({ campaign_id: ID2, launch_key: 'agent-approval:x3', start: { mode: 'now' }, operator: OPERATOR }, human.deps)
  assert.equal(human.calls.lifecycle[0].reason, 'operator:composer_launch')
  assert.equal(human.calls.events[0].metadata.authority, null)
})

test('review 1: a running campaign\'s build is re-checked on the built rows: outside the policy ⇒ the campaign is paused and the build recorded failed', async () => {
  const w = world({ policy: policyRow({ allowed_markets: ['*'], min_acquisition_score: 60 }), targets: {} })
  // the composition guarantees score 60 (filter), the built rows do not
  w.rows.get(LIVE).metadata.target_filters.properties.push({ field_key: 'properties.final_acquisition_score', operator: 'gte', value: '60' })
  w.targets[LIVE] = { total: 350, markets: ['Dallas, TX'], null_market: 0, min_score: 42, null_score: 0 }
  const b = await w.agentFiles('build_campaign_targets', { client_request_id: 'req-bt-00101', campaign_id: LIVE, reason: 'rebuild' })
  await w.run()
  const after = await w.capStore.getApproval(ORG, b.approval_id)
  assert.equal(after.state, 'failed')
  assert.deepEqual([after.execution_result.code, after.execution_result.reason, after.execution_result.state], ['AUDIENCE_OUTSIDE_POLICY', 'TARGET_SCORE_BELOW_MINIMUM', 'paused'])
  assert.equal(w.rows.get(LIVE).status, 'paused')
  assert.match(w.calls.lifecycle[0].reason, /^campaign_autopilot_policy:audience_outside_policy/)
})

test('review 2: the ceiling counts scheduled / activating auto-queue campaigns (not drafts, paused or ended ones)', async () => {
  assert.equal(countsTowardCeiling({ status: 'scheduled', auto_queue_enabled: true }), true)
  assert.equal(countsTowardCeiling({ status: 'activating', auto_queue_enabled: true }), true)
  assert.equal(countsTowardCeiling({ status: 'some_new_state', auto_queue_enabled: true }), true, 'unknown counts (fail closed)')
  for (const st of ['draft', 'built', 'paused', 'completed', 'archived']) assert.equal(countsTowardCeiling({ status: st, auto_queue_enabled: true }), false, st)
  assert.equal(countsTowardCeiling({ status: 'active', auto_queue_enabled: false }), false)
  assert.equal(liveCapSum([{ id: 'a', status: 'scheduled', auto_queue_enabled: true, daily_cap: 2000 }, { id: 'b', status: 'paused', auto_queue_enabled: true, daily_cap: 5000 }]), 2000)
  const w = world({ targets: DALLAS_TARGETS })
  w.rows.set('5c4ed000-0000-4000-8000-000000000001', { id: '5c4ed000-0000-4000-8000-000000000001', name: 'Scheduled 75+', status: 'scheduled', daily_cap: 1500, auto_queue_enabled: true, metadata: { template_use_case: 'ownership_check' } })
  const a = await w.agentFiles('request_campaign_launch', launchInput)
  await w.run()
  assert.equal((await w.capStore.getApproval(ORG, a.approval_id)).state, 'pending', '500 + 750 + 1,500 scheduled > 2,500')
  assert.equal(w.audit.find((x) => x.approval_id === a.approval_id).code, 'ABOVE_DAILY_CEILING')
})

test('review 2: one run at a time (run lease); an audit write failure stops deciding (fail closed); the step-up baseline comes from the executed approvals too', async () => {
  const w = world({ policy: policyRow({ allowed_markets: ['*'], min_acquisition_score: null }) })
  await w.agentFiles('set_campaign_throughput', { client_request_id: 'req-tp-00201', campaign_id: LIVE, changes: { daily_cap: 900 }, reason: 'scale' })
  w.state.lease = 'another-run'
  assert.equal((await w.run('this-run')).skipped, 'RUN_IN_PROGRESS')
  assert.equal(w.calls.update.length, 0)
  w.state.lease = null
  // the audit is down: the first decision cannot be recorded ⇒ nothing further is decided
  w.state.auditFails = true
  // (another campaign: a second request of the SAME campaign filed while the first is pending is serialized, lc-drift-1221)
  await w.agentFiles('set_campaign_throughput', { client_request_id: 'req-tp-00202', campaign_id: DRAFT, changes: { daily_cap: 600 }, reason: 'scale more' })
  const r = await w.run('this-run')
  assert.equal(r.ok, false)
  assert.equal(r.audit_failures, 1)
  assert.equal(r.results.filter((x) => x.code === 'AUDIT_WRITE_FAILED').length, 1, 'the second request waits')
  assert.equal(w.calls.update.length, 1)
  assert.equal(w.state.lease, null, 'the lease is released')
  // the audit lost the first change, yet the approval row keeps before_daily_cap: the baseline still holds (750 + 500)
  w.state.auditFails = false
  w.advance(60_000)
  await w.agentFiles('set_campaign_throughput', { client_request_id: 'req-tp-00203', campaign_id: LIVE, changes: { daily_cap: 3000 }, reason: 'scale again' })
  await w.run('this-run')
  assert.equal(w.calls.update.at(-1).patch.daily_cap, 1250, 'baseline 750 from execution_result.before_daily_cap')
  const executed = (await w.capStore.listApprovals(ORG, { states: ['executed'] }))[0]
  assert.equal(typeof executed.execution_result.before_daily_cap, 'number')
})

test('review 3+: the requester is the FILING intent from the gateway\'s records, not the approval text; autopilot approvals are queried by capability (never starved)', async () => {
  const w = world({ targets: DALLAS_TARGETS })
  const a = await w.agentFiles('request_campaign_launch', launchInput)
  w.origins.set(a.approval_id, { agent_id: 'agt_cyrus', action: 'build_campaign_targets', state: 'succeeded' })
  await w.run()
  assert.equal((await w.capStore.getApproval(ORG, a.approval_id)).state, 'pending')
  assert.equal(w.audit.find((x) => x.approval_id === a.approval_id).code, 'REQUEST_ORIGIN_UNVERIFIED')
  w.origins.set(a.approval_id, { agent_id: 'agt_vale', action: 'request_campaign_launch', state: 'succeeded' })
  await w.run()
  assert.equal((await w.capStore.getApproval(ORG, a.approval_id)).state, 'pending')
  w.origins.delete(a.approval_id)
  await w.run()
  assert.equal((await w.capStore.getApproval(ORG, a.approval_id)).state, 'pending', 'no filing intent: never auto-approved')
  // 210 newer approvals of other capabilities never hide an autopilot request
  const s = world({ targets: DALLAS_TARGETS })
  const mine = await s.agentFiles('request_campaign_launch', launchInput)
  s.advance(1000)
  for (let i = 0; i < 210; i += 1) {
    await s.capStore.insertApproval({ approval_id: `apr_00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, org_id: ORG, capability_id: 'inbox.prepare_disposition_change', capability_version: 1, tier: 'requires_explicit_approval', requested_by: OPERATOR, provenance: 'model',
      target: { thread_id: 't' }, intended_change: { action: 'x' }, summary: [], snapshot_hash: 'a'.repeat(64), payload_hash: 'b'.repeat(64), idempotency_key: hashCanonical({ i }), expires_at: new Date(T0 + 3600_000).toISOString(), created_at: new Date(T0 + 2000 + i).toISOString() })
  }
  await s.run()
  assert.equal((await s.capStore.getApproval(ORG, mine.approval_id)).state, 'executed')
})

test('review: strategy fails closed when missing; the pace floor is 15 s (as the human plan adjustment)', () => {
  const c = { ...campaigns().get(DRAFT), metadata: { ...campaigns().get(DRAFT).metadata, template_use_case: undefined } }
  assert.equal(evaluateCampaign(policyRow(), c).code, 'STRATEGY_MISSING')
  assert.equal(clampThroughput(policyRow(), { campaign: { id: 'x', daily_cap: 100 }, requested: { send_interval_seconds: 14 } }).code, 'INTERVAL_INVALID')
  assert.equal(clampThroughput(policyRow(), { campaign: { id: 'x', daily_cap: 100 }, requested: { send_interval_seconds: 15 } }).send_interval_seconds, 15)
  assert.equal(AUTOPILOT_ACTIONS.find((x) => x.name === 'set_campaign_throughput').input.properties.changes.properties.send_interval_seconds.minimum, 15)
  assert.ok(SQL.includes("(v #>> '{}')::numeric < 15"), 'the SQL writer enforces the floor too')
  assert.equal(emergencyStopCode({ ...STOPS_CLEAR, campaign_mode: 'live_limited' }), null)
  assert.equal(emergencyStopCode({ ...STOPS_CLEAR, campaign_mode: 'paused' }), 'CAMPAIGN_MODE_STOPPED')
})

test('review: the grant sync is per org, keeps the system actor a member, revokes everything when off, and scopes a minted campaigns.read to the org + policy markets', () => {
  assert.ok(SQL.includes('create function public.campaign_autopilot_sync_grants(p_org uuid)'))
  assert.ok(SQL.includes("where org_id = p_org order by seq desc limit 1"))
  assert.ok(SQL.includes("(not v_live or not (x.agent_id = any (pol.allowed_agents)))"), 'off means every request grant goes')
  assert.ok(SQL.includes("jsonb_build_object('markets', to_jsonb(pol.allowed_markets))"))
  assert.ok(SQL.includes(`'${AUTOPILOT_ACTOR_ID}'`) && SQL.includes("'campaign_autopilot_policy') on conflict do nothing"))
})

// ── re-review of 26a3f726 ──────────────────────────────────────────────────────
test('re-review: the run lease is renewed before EVERY decision; a lost lease stops the run (nothing more is decided)', async () => {
  const w = world({ policy: policyRow({ allowed_markets: ['*'], min_acquisition_score: null }) })
  const a1 = await w.agentFiles('set_campaign_throughput', { client_request_id: 'req-ls-00001', campaign_id: LIVE, changes: { daily_cap: 900 }, reason: 'scale' })
  const a2 = await w.agentFiles('build_campaign_targets', { client_request_id: 'req-ls-00002', campaign_id: DRAFT, reason: 'build' })
  // calls: 1 = the run's lease, 2 = renew before a1, 3 = renew before a2 → lost
  w.state.leaseFailAt = 3
  const r = await w.run('run-x')
  assert.equal(r.lease_lost, true)
  assert.equal(r.ok, false)
  assert.equal((await w.capStore.getApproval(ORG, a1.approval_id)).state, 'executed')
  assert.equal((await w.capStore.getApproval(ORG, a2.approval_id)).state, 'pending', 'not decided without the lease')
  assert.equal(r.results.at(-1).code, 'LEASE_LOST')
})

test('re-review: the lease is renewed inside a launch after the rebuild; lost there, the launch refuses before activation', async () => {
  const w = world({ targets: DALLAS_TARGETS })
  const a = await w.agentFiles('request_campaign_launch', launchInput)
  w.state.leaseFailAt = 3 // 1 run, 2 before the approval, 3 inside the launch's audience guard
  await w.run('run-y')
  const after = await w.capStore.getApproval(ORG, a.approval_id)
  assert.deepEqual([after.state, after.execution_result.code], ['failed', 'audience_outside_policy'])
  assert.equal(w.rows.get(DRAFT).status, 'draft', 'nothing activated')
})

test('re-review: a human Composer launch can never carry the policy authority or an audience guard (the route strips them)', () => {
  const route = fs.readFileSync(path.join(REPO, 'apps/api/src/app/api/cockpit/campaigns/composer/route.js'), 'utf8')
  assert.match(route, /const \{ authority: _authority, audience_guard: _guard, \.\.\.humanBody \} = body \|\| \{\}/)
  assert.match(route, /launchComposedCampaign\(\{ \.\.\.humanBody, operator \}\)/)
  assert.ok(!/launchComposedCampaign\(\{ \.\.\.body/.test(route))
})

test('re-review: a running build outside the policy whose pause fails gets the campaign emergency stop; if that fails too it is reported uncontained; always alerted', async () => {
  const mk = () => {
    const w = world({ policy: policyRow({ allowed_markets: ['*'], min_acquisition_score: 60 }) })
    w.rows.get(LIVE).metadata.target_filters.properties.push({ field_key: 'properties.final_acquisition_score', operator: 'gte', value: '60' })
    w.targets[LIVE] = { total: 350, markets: ['Dallas, TX'], null_market: 0, min_score: 42, null_score: 0 }
    w.state.pauseFails = true
    return w
  }
  const w = mk()
  const b = await w.agentFiles('build_campaign_targets', { client_request_id: 'req-bc-00001', campaign_id: LIVE, reason: 'rebuild' })
  await w.run()
  const after = await w.capStore.getApproval(ORG, b.approval_id)
  assert.deepEqual([after.state, after.execution_result.code, after.execution_result.state], ['failed', 'AUDIENCE_OUTSIDE_POLICY', 'emergency_stopped'])
  assert.ok(w.rows.get(LIVE).emergency_stop_at, 'the feeder and dispatch skip it now')
  assert.equal(w.calls.alerts.length, 1)
  const u = mk()
  u.state.updateFails = true
  const b2 = await u.agentFiles('build_campaign_targets', { client_request_id: 'req-bc-00002', campaign_id: LIVE, reason: 'rebuild' })
  await u.run()
  const a2 = await u.capStore.getApproval(ORG, b2.approval_id)
  assert.deepEqual([a2.execution_result.code, a2.execution_result.state], ['AUDIENCE_OUTSIDE_POLICY_UNCONTAINED', 'uncontained'])
  assert.match(u.calls.alerts[0].description, /contained: uncontained/)
})

test('re-review: a naturally expired policy loses its grants on the next run (synced + audited); the sync refuses an actor id that is a login', async () => {
  const w = world({ policy: policyRow({ expires_at: new Date(T0 - 60_000).toISOString() }) })
  const r = await w.run()
  assert.equal(r.skipped, 'POLICY_EXPIRED')
  assert.deepEqual(w.state.syncs, [ORG])
  assert.equal(w.audit.find((x) => x.action === 'grants_synced').code, 'POLICY_EXPIRED')
  const d = world({ policy: policyRow({ enabled: false }) })
  await d.run()
  assert.equal(d.state.syncs, undefined, 'a disabled policy was synced when the owner turned it off')
  assert.ok(SQL.includes("'SYSTEM_ACTOR_IS_A_LOGIN'") && SQL.includes("select exists (select 1 from auth.users where id = $1)"))
})

// ── lc-drift-1221: the campaign-autopilot drift defect class (incident 2026-12-21, campaign ceb554f7) ─────────────────
const approvalsOf = async (w) => w.capStore.listApprovals(ORG, { capability_ids: Object.values(AUTOPILOT_CAPABILITIES), limit: 200 })
const tp = (id, changes, k) => ({ client_request_id: `req-dr-${k}`, campaign_id: id, changes, reason: 'set the daily cap' })
const noStranded = async (w) => {
  for (const a of await approvalsOf(w)) {
    assert.ok(a.state !== 'pending', `${a.approval_id} (${a.capability_id}) is not left pending`)
    if (a.state !== 'executed') assert.match(String(a.execution_result?.refused || a.execution_result?.code || ''), /^[A-Z_]{4,}$/, `${a.approval_id} ended ${a.state} with an explicit code`)
  }
}

test('incident replay (fixed): launch without a daily cap is refused SYNCHRONOUSLY; the agent sets the cap, then the launch executes. Nothing strands or drifts', async () => {
  for (const outcomes of [false, true]) {
    const w = world({ targets: DALLAS_TARGETS, outcomes })
    w.rows.get(DRAFT).daily_cap = null
    // 22:37:07 request_campaign_launch → DAILY_CAP_REQUIRED now, nothing filed (the judge's own code, the fix named)
    const l1 = await w.agentFiles('request_campaign_launch', launchInput)
    assert.equal(l1.refused, 'DAILY_CAP_REQUIRED', `outcomes ${outcomes}`)
    assert.match(l1.evidence.fix, /set_campaign_throughput/)
    assert.equal((await approvalsOf(w)).length, 0, 'nothing was filed')
    // +6 s set_campaign_throughput 500 → the runner executes it (null → 500)
    w.advance(6000)
    const t = await w.agentFiles('set_campaign_throughput', tp(DRAFT, { daily_cap: 500 }, '0001'))
    await w.run()
    assert.equal((await w.capStore.getApproval(ORG, t.approval_id)).state, 'executed')
    assert.equal(w.rows.get(DRAFT).daily_cap, 500)
    // the agent requests the launch again: filed, the runner launches it
    w.advance(60_000)
    const l2 = await w.agentFiles('request_campaign_launch', { ...launchInput, client_request_id: 'req-launch-0002' })
    assert.ok(l2.approval_id, 'filed')
    if (outcomes) assert.deepEqual(boundSnapshotOf(await w.capStore.getApproval(ORG, l2.approval_id)), launchSnapshot({ campaign: w.rows.get(DRAFT) }), 'the bound snapshot travels with the request (hash-checked)')
    await w.run()
    assert.equal((await w.capStore.getApproval(ORG, l2.approval_id)).state, 'executed', `outcomes ${outcomes}`)
    assert.equal(w.rows.get(DRAFT).status, 'active')
    await noStranded(w)
  }
})

test('incident approvals filed BEFORE the fix, in the incident order: the doomed launch is cancelled DAILY_CAP_REQUIRED (not left pending to drift), the throughput filed behind it is cancelled LAUNCH_PENDING; re-filed in order, both execute', async () => {
  const w = world({ targets: DALLAS_TARGETS })
  w.rows.get(DRAFT).daily_cap = null
  const L = await w.agentFiles('request_campaign_launch', launchInput, { skipPolicy: true })
  w.advance(6000)
  const T = await w.agentFiles('set_campaign_throughput', tp(DRAFT, { daily_cap: 500 }, '0101'))
  w.advance(200_000) // the runner at 22:40:26
  const r = await w.run()
  const l = await w.capStore.getApproval(ORG, L.approval_id)
  assert.deepEqual([l.state, l.execution_result.refused, l.decision], ['cancelled', 'DAILY_CAP_REQUIRED', null], 'ended now, never approved or denied')
  assert.equal(l.decided_by, AUTOPILOT_ACTOR_ID)
  const t = await w.capStore.getApproval(ORG, T.approval_id)
  assert.deepEqual([t.state, t.execution_result.refused], ['cancelled', 'LAUNCH_PENDING'])
  assert.equal(t.execution_result.detail.blocked_by_approval_id, L.approval_id)
  assert.deepEqual(r.results.map((x) => [x.action, x.outcome, x.code]), [['launch', 'cancelled', 'DAILY_CAP_REQUIRED'], ['throughput', 'cancelled', 'LAUNCH_PENDING']])
  const la = w.audit.find((x) => x.approval_id === L.approval_id)
  assert.deepEqual([la.outcome, la.code, la.checks.approval_state], ['skipped_policy', 'DAILY_CAP_REQUIRED', 'cancelled'], 'audited')
  assert.equal(w.audit.find((x) => x.approval_id === T.approval_id).checks.blocked_by, L.approval_id)
  assert.equal(w.calls.update.length + w.calls.launch.length, 0, 'nothing executed')
  // the agent reads both outcomes (get_campaign, the outcomes link now applied) and re-files in order: the identical
  // throughput is a NEW approval (the campaign's latest decided request is part of its idempotency), never
  // IDENTICAL_REQUEST_ALREADY_DECIDED
  w.state.outcomes = true
  w.advance(60_000)
  const T2 = await w.agentFiles('set_campaign_throughput', tp(DRAFT, { daily_cap: 500 }, '0102'))
  assert.notEqual(T2.approval_id, T.approval_id)
  await w.run()
  assert.equal((await w.capStore.getApproval(ORG, T2.approval_id)).state, 'executed')
  w.advance(60_000)
  const L2 = await w.agentFiles('request_campaign_launch', { ...launchInput, client_request_id: 'req-launch-0102' })
  await w.run()
  assert.equal((await w.capStore.getApproval(ORG, L2.approval_id)).state, 'executed')
  await noStranded(w)
})

test('drift on a genuine third-party change still refuses (STATE_DRIFTED); the audit shows the BOUND snapshot before, the current after, and the fields that differ', async () => {
  const w = world({ targets: DALLAS_TARGETS, outcomes: true })
  const a = await w.agentFiles('request_campaign_launch', launchInput)
  const bound = launchSnapshot({ campaign: w.rows.get(DRAFT) })
  w.rows.get(DRAFT).total_cap = 2000 // an operator edits the campaign in Campaign Command
  await w.run()
  const after = await w.capStore.getApproval(ORG, a.approval_id)
  assert.deepEqual([after.state, after.execution_result.refused, after.decision], ['refused_drift', 'STATE_DRIFTED', 'approve'], 'the drift check is unchanged')
  assert.deepEqual(after.execution_result.changed_fields, ['total_cap'])
  assert.equal(w.calls.launch.length, 0)
  const row = w.audit.find((x) => x.approval_id === a.approval_id)
  assert.equal(row.outcome, 'refused_drift')
  assert.deepEqual(row.before, bound, 'before = the state the request was bound to')
  assert.deepEqual(row.after, launchSnapshot({ campaign: w.rows.get(DRAFT) }), 'after = the state now')
  assert.notDeepEqual(row.before, row.after, 'never the same state twice')
  assert.deepEqual(row.checks.changed_fields, ['total_cap'])
  // filed before the writer recorded the bound state: the audit says so instead of repeating the current state
  const old = world({ targets: DALLAS_TARGETS })
  const b = await old.agentFiles('request_campaign_launch', launchInput)
  old.rows.get(DRAFT).total_cap = 2000
  await old.run()
  const r2 = old.audit.find((x) => x.approval_id === b.approval_id)
  assert.equal(r2.before.bound_snapshot, 'not_recorded')
  assert.equal(r2.before.snapshot_hash_prefix, b.snapshot_hash.slice(0, 12))
  assert.equal(r2.after.total_cap, 2000)
  assert.equal(r2.checks.changed_fields, null)
  // a forged bound snapshot (does not hash to the approval's snapshot_hash) is never trusted
  assert.equal(boundSnapshotOf({ snapshot_hash: b.snapshot_hash, intended_change: { bound_snapshot: { ...bound, daily_cap: 1 } } }), null)
  assert.deepEqual(changedFields({ a: 1, b: { x: 1 } }, { a: 1, b: { x: 2 }, c: null }), ['b'])
})

test('a request waiting for a human does not block the agent; once the agent\'s own change executes it is CANCELLED STATE_DRIFTED at once (changed fields named), never stranded', async () => {
  const w = world({ policy: policyRow({ allowed_markets: ['Houston, TX'] }), targets: DALLAS_TARGETS, outcomes: true })
  const L = await w.agentFiles('request_campaign_launch', launchInput)
  await w.run()
  assert.equal(w.audit.find((x) => x.approval_id === L.approval_id).code, 'MARKET_NOT_ALLOWED', 'outside the policy: waits for a named operator')
  assert.equal(autopilotView(await w.facts(DRAFT), w.rows.get(DRAFT)).pending[0].waiting_on, 'named_operator')
  // the agent changes the cap meanwhile: not refused (the launch waits for a human), executed (a draft never sends from it)
  w.advance(60_000)
  const T = await w.agentFiles('set_campaign_throughput', tp(DRAFT, { daily_cap: 400 }, '0201'))
  assert.ok(T.approval_id, 'filed')
  await w.run()
  assert.equal((await w.capStore.getApproval(ORG, T.approval_id)).state, 'executed')
  const l = await w.capStore.getApproval(ORG, L.approval_id)
  assert.deepEqual([l.state, l.execution_result.refused, l.execution_result.changed_fields], ['cancelled', 'STATE_DRIFTED', ['daily_cap']])
  const row = w.audit.filter((x) => x.approval_id === L.approval_id).at(-1)
  assert.deepEqual([row.outcome, row.before.daily_cap, row.after.daily_cap, row.checks.judged], ['refused_drift', 500, 400, 'MARKET_NOT_ALLOWED'])
  await noStranded(w)
})

test('one request per campaign: with the outcomes writer a change filed while a launch is pending is refused LAUNCH_PENDING at once; the same launch re-filed is the same approval; the runner mirrors it for older filings', async () => {
  const w = world({ targets: DALLAS_TARGETS, outcomes: true })
  const L = await w.agentFiles('request_campaign_launch', launchInput)
  const T = await w.agentFiles('set_campaign_throughput', tp(DRAFT, { daily_cap: 300 }, '0301'))
  assert.deepEqual([T.refused, T.approval_id], ['LAUNCH_PENDING', L.approval_id])
  const B = await w.agentFiles('build_campaign_targets', { client_request_id: 'req-dr-0302', campaign_id: DRAFT, reason: 'rebuild first' })
  assert.equal(B.refused, 'LAUNCH_PENDING')
  const again = await w.agentFiles('request_campaign_launch', { ...launchInput, client_request_id: 'req-launch-0303' })
  assert.equal(again.approval_id, L.approval_id, 'a re-filing of the same request dedupes, never refused')
  // other campaigns are independent
  assert.ok((await w.agentFiles('set_campaign_throughput', tp(LIVE, { daily_cap: 700 }, '0304'))).approval_id)
  await w.run()
  assert.equal((await w.capStore.getApproval(ORG, L.approval_id)).state, 'executed')
  // vice versa: a launch while a change is pending → CAMPAIGN_CHANGE_PENDING
  const v = world({ targets: DALLAS_TARGETS, outcomes: true })
  await v.agentFiles('set_campaign_throughput', tp(DRAFT, { daily_cap: 400 }, '0305'))
  assert.equal((await v.agentFiles('request_campaign_launch', launchInput)).refused, 'CAMPAIGN_CHANGE_PENDING')
  // the runner's mirror (filed before the writer serialized): the later one is cancelled, the earlier decided
  const m = world({ targets: DALLAS_TARGETS })
  const L3 = await m.agentFiles('request_campaign_launch', launchInput)
  m.advance(6000)
  const T3 = await m.agentFiles('set_campaign_throughput', tp(DRAFT, { daily_cap: 300 }, '0306'))
  await m.run()
  assert.equal((await m.capStore.getApproval(ORG, L3.approval_id)).state, 'executed')
  const t3 = await m.capStore.getApproval(ORG, T3.approval_id)
  assert.deepEqual([t3.state, t3.execution_result.refused], ['cancelled', 'LAUNCH_PENDING'])
  assert.equal(m.calls.update.length, 0, 'the throughput never ran against the launched campaign')
  assert.ok(OUTCOMES_SQL.includes("case when w.capability_id = 'campaigns.prepare_launch_approval' then 'LAUNCH_PENDING' else 'CAMPAIGN_CHANGE_PENDING' end"), 'the writer refuses it')
  assert.ok(OUTCOMES_SQL.includes("and not exists (select 1 from public.campaign_autopilot_audit au where au.approval_id = a.approval_id and au.outcome = 'human_required')"), 'a human-waiting request does not block')
  // pure rule
  const x = { approval_id: 'apr_x', target: { campaign_id: DRAFT }, created_at: new Date(T0 + 10_000).toISOString() }
  const y = (o) => ({ approval_id: 'apr_y', capability_id: AUTOPILOT_CAPABILITIES.launch, target: { campaign_id: DRAFT }, created_at: new Date(T0).toISOString(), expires_at: new Date(T0 + 3600_000).toISOString(), state: 'pending', ...o })
  assert.equal(blockingRequest(x, [y()], new Map(), T0 + 20_000).code, 'LAUNCH_PENDING')
  assert.equal(blockingRequest(x, [y()], new Map([['apr_y', T0 + 5000]]), T0 + 20_000), null, 'waiting for a human: no block')
  assert.equal(blockingRequest(x, [y({ state: 'executed', executed_at: new Date(T0 + 5000).toISOString() })], new Map(), T0 + 20_000), null, 'decided before x was filed')
  assert.equal(blockingRequest(x, [y({ state: 'cancelled', decided_at: new Date(T0 + 15_000).toISOString() })], new Map(), T0 + 20_000).code, 'LAUNCH_PENDING', 'live when x was filed')
  assert.equal(blockingRequest(x, [y({ capability_id: AUTOPILOT_CAPABILITIES.throughput })], new Map(), T0 + 20_000).code, 'CAMPAIGN_CHANGE_PENDING')
  assert.equal(blockingRequest(x, [y({ target: { campaign_id: LIVE } })], new Map(), T0 + 20_000), null)
})

test('up-front refusals of request_campaign_launch (nothing filed): CAMPAIGN_SIZE_REQUIRED, STRATEGY_MISSING, and ABOVE_DAILY_CEILING with who holds the ceiling', async () => {
  const w = world({ targets: DALLAS_TARGETS, outcomes: true })
  delete w.rows.get(DRAFT).metadata.composer_campaign_size
  const s1 = await w.agentFiles('request_campaign_launch', launchInput)
  assert.deepEqual([s1.refused, s1.evidence.defects], ['CAMPAIGN_SIZE_REQUIRED', ['CAMPAIGN_SIZE_REQUIRED']])
  w.rows.get(DRAFT).metadata.composer_campaign_size = 'custom'; w.rows.get(DRAFT).total_cap = null
  assert.equal((await w.agentFiles('request_campaign_launch', launchInput)).refused, 'CAMPAIGN_SIZE_REQUIRED', 'custom with no number')
  w.rows.get(DRAFT).total_cap = 1000
  delete w.rows.get(DRAFT).metadata.template_use_case
  assert.equal((await w.agentFiles('request_campaign_launch', launchInput)).refused, 'STRATEGY_MISSING')
  assert.equal((await approvalsOf(w)).length, 0)
  // the ceiling: 1,000; the live campaign holds 750; this one asks 500 → refused with the breakdown
  const c = world({ policy: policyRow({ daily_ceiling: 1000 }), targets: DALLAS_TARGETS, outcomes: true })
  const r = await c.agentFiles('request_campaign_launch', launchInput)
  assert.equal(r.refused, 'ABOVE_DAILY_CEILING')
  assert.deepEqual([r.evidence.ceiling, r.evidence.used, r.evidence.room, r.evidence.this_campaign_daily_cap], [1000, 750, 250, 500])
  assert.deepEqual(r.evidence.occupied_by, [{ campaign_id: LIVE, status: 'active', daily_cap: 750 }])
  assert.match(r.evidence.fix, /request_campaign_pause/)
  // policy off: no ceiling refusal at the gateway (a named operator decides); before the outcomes read: filed as before
  assert.ok((await world({ policy: policyRow({ daily_ceiling: 1000, enabled: false }), outcomes: true }).agentFiles('request_campaign_launch', launchInput)).approval_id)
  assert.ok((await world({ policy: policyRow({ daily_ceiling: 1000 }) }).agentFiles('request_campaign_launch', launchInput)).approval_id)
  // the judge refuses the same defects (requester-fixable ⇒ cancelled) for anything filed without the gateway's check
  assert.deepEqual([...REQUESTER_FIXABLE.launch].sort(), ['CAMPAIGN_SIZE_REQUIRED', 'DAILY_CAP_REQUIRED', 'SEND_WINDOW_REQUIRED', 'START_AT_NOT_SUPPORTED', 'STRATEGY_MISSING'])
  assert.equal(launchRequestDefect({ daily_cap: 0, total_cap: null, contact_window_start: '08:00:00', contact_window_end: '21:00:00', metadata: { template_use_case: 'ownership_check', composer_campaign_size: 'all' } }), null, 'a zero cap is a cap; all needs no number')
})

test('set_campaign_throughput sets the campaign size (all | custom + total_cap) on a draft through the Composer\'s rule; the launch then runs (the 22:55 campaign_size_required failure)', async () => {
  const w = world({ targets: DALLAS_TARGETS, outcomes: true })
  delete w.rows.get(DRAFT).metadata.composer_campaign_size
  w.rows.get(DRAFT).total_cap = null
  assert.equal((await w.agentFiles('set_campaign_throughput', tp(DRAFT, { campaign_size: 'all', total_cap: 10 }, '0401'))).refused, 'CAMPAIGN_SIZE_INVALID')
  assert.equal((await w.agentFiles('set_campaign_throughput', tp(DRAFT, { campaign_size: 'custom' }, '0402'))).refused, 'CAMPAIGN_SIZE_INVALID')
  assert.equal((await w.agentFiles('set_campaign_throughput', tp(LIVE, { campaign_size: 'all' }, '0403'))).refused, 'CAMPAIGN_SIZE_NOT_EDITABLE')
  const t = await w.agentFiles('set_campaign_throughput', tp(DRAFT, { campaign_size: 'custom', total_cap: 800 }, '0404'))
  await w.run()
  const a = await w.capStore.getApproval(ORG, t.approval_id)
  assert.equal(a.state, 'executed')
  assert.deepEqual([a.execution_result.campaign_size, a.execution_result.total_cap], ['custom', 800])
  assert.deepEqual([w.rows.get(DRAFT).metadata.composer_campaign_size, w.rows.get(DRAFT).total_cap], ['custom', 800])
  assert.ok(w.rows.get(DRAFT).metadata.target_filters, 'the editor merge keeps the composition')
  const L = await w.agentFiles('request_campaign_launch', launchInput)
  await w.run()
  assert.equal((await w.capStore.getApproval(ORG, L.approval_id)).state, 'executed')
  // 'all' clears the number (the Composer's rule)
  const v = world({ outcomes: true })
  const t2 = await v.agentFiles('set_campaign_throughput', tp(OTHER, { campaign_size: 'all' }, '0405'))
  await v.run()
  assert.equal((await v.capStore.getApproval(ORG, t2.approval_id)).state, 'executed')
  assert.deepEqual([v.rows.get(OTHER).metadata.composer_campaign_size, v.rows.get(OTHER).total_cap], ['all', null])
  assert.ok(OUTCOMES_SQL.includes("elsif k = 'campaign_size' then") && OUTCOMES_SQL.includes("'CAMPAIGN_SIZE_NOT_EDITABLE'"), 'the writer bounds it too')
})

test('request_campaign_pause retires a campaign that is NOT sending under the policy (frees the ceiling); a sending or excluded one goes to a human; Vacant Home never', async () => {
  const w = world({ policy: policyRow({ allowed_markets: ['*'], min_acquisition_score: null }), outcomes: true })
  const p = await w.agentFiles('request_campaign_pause', { client_request_id: 'req-dr-0501', campaign_id: LIVE, reason: 'dead campaign holds 750 of the ceiling' })
  assert.ok(boundSnapshotOf(await w.capStore.getApproval(ORG, p.approval_id)))
  await w.run()
  const a = await w.capStore.getApproval(ORG, p.approval_id)
  assert.deepEqual([a.state, a.execution_result.code], ['executed', 'CAMPAIGN_PAUSED'])
  assert.equal(w.rows.get(LIVE).status, 'paused')
  assert.match(w.calls.lifecycle[0].reason, /^campaign_autopilot_policy:retire:apr_/)
  assert.equal(w.audit.find((x) => x.approval_id === p.approval_id).action, 'pause')
  assert.equal((await w.agentFiles('request_campaign_pause', { client_request_id: 'req-dr-0502', campaign_id: LIVE, reason: 'again please' })).refused, 'ALREADY_PAUSED')
  assert.equal((await w.agentFiles('request_campaign_pause', { client_request_id: 'req-dr-0503', campaign_id: VACANT_HOME_CAMPAIGN_ID, reason: 'never this one' })).refused, 'CAMPAIGN_NEVER_AUTOPILOT')
  assert.equal((await w.agentFiles('request_campaign_pause', { client_request_id: 'req-dr-0504', campaign_id: DRAFT, reason: 'a draft cannot pause' })).refused, 'CAMPAIGN_NOT_PAUSABLE')
  // sending (auto_send on and rows queued) → a named operator decides
  const s = world({ policy: policyRow({ allowed_markets: ['*'], min_acquisition_score: null }), outcomes: true, sending: { [LIVE]: { auto_send_enabled: true, queued: 40, sent_24h: 120 } } })
  const q = await s.agentFiles('request_campaign_pause', { client_request_id: 'req-dr-0505', campaign_id: LIVE, reason: 'retire it' })
  await s.run()
  assert.equal((await s.capStore.getApproval(ORG, q.approval_id)).state, 'pending')
  assert.equal(s.audit.find((x) => x.approval_id === q.approval_id).code, 'CAMPAIGN_SENDING')
  assert.equal(s.calls.lifecycle, undefined)
  // excluded by the owner → a named operator decides
  const e = world({ policy: policyRow({ allowed_markets: ['*'], min_acquisition_score: null, excluded_campaign_ids: [LIVE, VACANT_HOME_CAMPAIGN_ID] }), outcomes: true })
  const x = await e.agentFiles('request_campaign_pause', { client_request_id: 'req-dr-0506', campaign_id: LIVE, reason: 'retire it' })
  await e.run()
  assert.equal(e.audit.find((r) => r.approval_id === x.approval_id).code, 'CAMPAIGN_EXCLUDED')
  // the decide capability is registered (a named operator may decide it), never model-facing
  const reg = createDefaultCapabilityRegistry()
  assert.ok(reg.get(AUTOPILOT_CAPABILITIES.pause))
  assert.ok(!capabilityToolDefs(reg).map((t) => t.name).includes('cap__campaigns__prepare_pause_approval'))
  assert.ok(OUTCOMES_SQL.includes("caps text[] := array['campaigns.request_launch', 'campaigns.build_targets', 'campaigns.set_throughput', 'campaigns.request_auto_enqueue', 'campaigns.request_pause'];"), 'the policy grants it')
  assert.ok(OUTCOMES_SQL.includes("'pause', 'policy_saved'"), 'the audit records it')
})

test('the ceiling counts what the feeder feeds: a live campaign with no production stamp and no live queue history (the 22:55 HOT LEADS case) does not hold it; scheduled ones do; auto_send alone decides nothing', () => {
  const p = policyRow({ daily_ceiling: 2500 })
  const dead = { id: 'dbcfe227-4423-4b74-bb28-2af02c45dde7', status: 'active', auto_queue_enabled: true, auto_send_enabled: false, daily_cap: 750, feeds_now: false }
  const scheduled = { id: '9799d345-0000-4000-8000-000000000000', status: 'scheduled', auto_queue_enabled: true, auto_send_enabled: false, daily_cap: 750 }
  const fed = { id: 'aaaaaaaa-0000-4000-8000-000000000000', status: 'active', auto_queue_enabled: true, auto_send_enabled: false, daily_cap: 500, feeds_now: true }
  const hot = { id: 'b8134925-0000-4000-8000-000000000000', status: 'draft', daily_cap: 1720 }
  assert.equal(countsTowardCeiling(dead), false)
  assert.equal(countsTowardCeiling({ ...dead, feeds_now: undefined }), true, 'an unknown feeder fact counts (fail closed)')
  assert.equal(countsTowardCeiling(scheduled), true)
  assert.equal(countsTowardCeiling(fed), true, 'auto_send off is no evidence it will not send')
  const occ = ceilingOccupancy(p, [dead, scheduled].filter(countsTowardCeiling), hot)
  assert.deepEqual([occ.used, occ.room, occ.fits], [750, 1750, true], '750 + 1,720 fits under 2,500 once the dead campaign is not counted')
  assert.deepEqual(occ.occupied_by.map((o) => o.campaign_id), [scheduled.id])
  assert.equal(ceilingOccupancy(p, [{ ...dead, feeds_now: true }, scheduled], hot).fits, false, 'counted, it is the 22:55 refusal (1,500 + 1,720)')
})

test('get_campaign carries the outcome of the agent\'s requests (state, code, changed fields, last check) and the ceiling occupancy', async () => {
  const w = world({ targets: DALLAS_TARGETS, outcomes: true })
  w.rows.get(DRAFT).daily_cap = null
  await w.agentFiles('request_campaign_launch', launchInput, { skipPolicy: true })
  await w.run()
  const v = autopilotView(await w.facts(DRAFT), w.rows.get(DRAFT))
  assert.equal(v.available, true)
  assert.deepEqual([v.last_outcome.action, v.last_outcome.state, v.last_outcome.code, v.last_outcome.last_check.outcome], ['request_campaign_launch', 'cancelled', 'DAILY_CAP_REQUIRED', 'skipped_policy'])
  assert.deepEqual(v.pending, [])
  assert.equal(v.policy_in_force, true)
  assert.deepEqual([v.ceiling.ceiling, v.ceiling.used, v.ceiling.occupied_by[0].campaign_id], [2500, 750, LIVE])
  assert.deepEqual(autopilotView(null, w.rows.get(DRAFT)), { available: false, code: 'AUTOPILOT_OUTCOMES_NOT_AVAILABLE' }, 'before the outcomes read: said, not guessed')
  // the real read-back wires it (services.t2.autopilotFacts) without failing the read when it is absent
  const { CAMPAIGN_LOGIC } = await import('../../src/lib/domain/action-gateway/actions/campaigns/index.js')
  const reads = { campaign: async () => w.rows.get(DRAFT), audienceEligibility: async () => [] }
  const read = (services) => CAMPAIGN_LOGIC.get_campaign.read({ input: { campaign_id: DRAFT }, reads, services, coverResource: () => {} })
  assert.equal((await read({ t2: { autopilotFacts: (id) => w.facts(id) } })).campaign.autopilot.last_outcome.code, 'DAILY_CAP_REQUIRED')
  assert.equal((await read({ t2: { autopilotFacts: async () => { throw Object.assign(new Error('no fn'), { code: 'PGRST202' }) } } })).campaign.autopilot.available, false)
  assert.equal((await read({})).campaign.autopilot.available, false)
})

test('the outcomes migration: replaces only the writer, the grant sync and the request origin (same signatures), adds one gateway read; its rollback restores the 20261219 bodies verbatim', () => {
  const code = OUTCOMES_SQL.replace(/\$fn\$[\s\S]*?\$fn\$/g, '').replace(/^\s*--.*$/gm, '')
  const replaced = [...code.matchAll(/create or replace function ([a-z_.]+)\(/g)].map((m) => m[1]).sort()
  assert.deepEqual(replaced, ['public.action_gateway_dw_autopilot_request', 'public.campaign_autopilot_request_origin', 'public.campaign_autopilot_sync_grants'])
  assert.deepEqual([...code.matchAll(/create function ([a-z_.]+)\(/g)].map((m) => m[1]), ['public.action_gateway_autopilot_facts'])
  assert.ok(!/\bdrop\s+(table|function)|\bdelete\s+from|\bupdate\s+public\./i.test(code), 'nothing dropped or deleted')
  assert.ok(OUTCOMES_SQL.includes("grant execute on function public.action_gateway_autopilot_facts(uuid) to lc_action_gateway;"))
  assert.ok(OUTCOMES_SQL.includes("('definer_function', 'public.action_gateway_autopilot_facts(uuid)', 'PROPOSED_20261221120000_campaign_autopilot_outcomes', null)"), 'the self-check allowlist')
  for (const fn of ['public.action_gateway_dw_autopilot_request(', 'public.campaign_autopilot_sync_grants(', 'public.campaign_autopilot_request_origin(']) {
    const i = SQL.indexOf(`create function ${fn}`)
    const j = SQL.indexOf('$fn$;', SQL.indexOf('$fn$', SQL.indexOf('$fn$', i) + 4) - 1)
    const original = SQL.slice(i, j + 5).replace('create function', 'create or replace function')
    assert.ok(OUTCOMES_ROLLBACK.includes(original), `the rollback restores ${fn} verbatim`)
  }
  assert.ok(OUTCOMES_ROLLBACK.includes('drop function if exists public.action_gateway_autopilot_facts(uuid);'))
  assert.ok(OUTCOMES_ROLLBACK.includes("where capability = 'campaigns.request_pause' and revoked_at is null"))
})

test('expected_eligible (apr_25550384, eligible_changed): a policy-decided launch never passes the human pin (the audience guard re-checks instead); a named operator\'s approval keeps the exact match; the gateway refuses it while the policy is in force', async () => {
  // the incident shape: filed with expected_eligible 412, decided a cycle later when the rebuilt launch_ready is 398;
  // the Composer refuses eligible_changed on an exact-match miss (stands in for campaign-composer.js:1105)
  const composer = (args) => (args.expected_eligible !== undefined && args.expected_eligible !== 398 ? { ok: false, error: 'eligible_changed' } : { ok: true, state: 'active', mode: 'now', eligible: 398, inserted: 100 })
  const w = world({ targets: DALLAS_TARGETS, launch: composer })
  const a = await w.agentFiles('request_campaign_launch', { ...launchInput, expected_eligible: 412 })
  w.advance(20 * 60_000)
  await w.run()
  assert.equal((await w.capStore.getApproval(ORG, a.approval_id)).state, 'executed', 'decided by the policy: no eligible_changed')
  assert.equal(w.calls.launch[0].expected_eligible, undefined)
  assert.equal(typeof w.calls.launch[0].audience_guard, 'function', 'the freshly built audience is re-checked against the policy instead')
  // a named operator approves exactly what they reviewed: the pin stays
  const h = world({ policy: null, targets: DALLAS_TARGETS, launch: composer })
  const b = await h.agentFiles('request_campaign_launch', { ...launchInput, expected_eligible: 412 })
  const d = await h.approvals.decide({ org_id: ORG, identity: { user_id: OPERATOR, verified: true, named: true }, approval_id: b.approval_id, decision: 'approve', payload_hash: b.payload_hash })
  assert.deepEqual([d.state, d.execution_result.code], ['failed', 'eligible_changed'])
  assert.equal(h.calls.launch[0].expected_eligible, 412)
  // with the outcomes read and the policy in force the gateway says so at once
  const g = world({ targets: DALLAS_TARGETS, outcomes: true })
  assert.equal((await g.agentFiles('request_campaign_launch', { ...launchInput, expected_eligible: 412 })).refused, 'EXPECTED_ELIGIBLE_NOT_USED_BY_AUTOPILOT')
  assert.ok((await g.agentFiles('request_campaign_launch', launchInput)).approval_id)
})

test('a request that ENDED never blocks its retry (apr_25550384 failed, every identical re-file returned it): the same launch against unchanged state is a new approval, linked retry_of when the outcomes read is applied', async () => {
  for (const outcomes of [false, true]) {
    let calls = 0
    const w = world({ targets: DALLAS_TARGETS, outcomes, launch: () => (++calls === 1 ? { ok: false, error: 'launch_blocked' } : { ok: true, state: 'active', mode: 'now', eligible: 300, inserted: 100 }) })
    const L1 = await w.agentFiles('request_campaign_launch', launchInput)
    await w.run()
    assert.equal((await w.capStore.getApproval(ORG, L1.approval_id)).state, 'failed')
    assert.equal(w.rows.get(DRAFT).status, 'draft', 'unchanged state')
    w.advance(60_000)
    const L2 = await w.agentFiles('request_campaign_launch', { ...launchInput, client_request_id: 'req-launch-retry' })
    assert.ok(L2.approval_id && L2.approval_id !== L1.approval_id, `outcomes ${outcomes}: a NEW approval, not the failed one`)
    assert.equal(L2.state, 'pending')
    if (outcomes) {
      assert.equal(L2.intended_change.retry_of_approval_id, L1.approval_id, 'linked to the request it retries')
      assert.match(L2.summary[0], /^Retry of apr_/)
    } else assert.equal(L2.intended_change.retry_of_approval_id, undefined)
    await w.run()
    assert.equal((await w.capStore.getApproval(ORG, L2.approval_id)).state, 'executed', `outcomes ${outcomes}`)
  }
  assert.ok(OUTCOMES_SQL.includes("if ic ? 'retry_of_approval_id' and not exists ("), 'the writer verifies the link')
})

// ── lc-drift-1221 #7: apr_f00cc5c5 failed audience_outside_policy: the target read was capped at 1,000 rows ─────────
/** A Supabase-shaped client that behaves like PostgREST with max-rows 1,000: every response is capped at 1,000 rows.
 * Supports what the store uses (select with count / head, eq, in, gt, or "status.is.null,status.not.in.(..)", order,
 * limit, range). onRead(table, n) runs before the n-th data read of a table (concurrent writes under a paged read). */
function cappedClient({ targets = [], properties = [], campaigns = [], failPageAt = null, maxRows = 1000, onRead = null } = {}) {
  const calls = []
  const tables = { campaign_targets: targets, properties, campaigns }
  const reads = {}
  const from = (table) => {
    const q = { table, filters: [], range: null, count: false, head: false, order: null, limit: null }
    const b = {
      select: (_cols, opts) => { q.count = opts?.count === 'exact'; q.head = opts?.head === true; return b },
      eq: (k, v) => { q.filters.push((r) => r[k] === v); return b },
      in: (k, vs) => { q.filters.push((r) => vs.includes(r[k])); return b },
      gt: (k, v) => { q.filters.push((r) => String(r[k]) > String(v)); return b },
      or: (expr) => {
        const m = /^status\.is\.null,status\.not\.in\.\((.*)\)$/.exec(expr)
        assert.ok(m, `unsupported or(): ${expr}`)
        const list = m[1].split(',')
        q.filters.push((r) => r.status === null || r.status === undefined || !list.includes(r.status))
        return b
      },
      order: (k) => { q.order = k; return b },
      limit: (n) => { q.limit = n; return b },
      range: (a, z) => { q.range = [a, z]; return b },
      then: (res, rej) => {
        if (!q.head) { reads[table] = (reads[table] || 0) + 1; if (onRead) onRead(table, reads[table], tables) }
        calls.push({ table, head: q.head, limit: q.limit, range: q.range })
        if (table === 'campaign_targets' && !q.head && failPageAt !== null && reads[table] >= failPageAt) return Promise.resolve({ data: null, error: { message: 'page failed' } }).then(res, rej)
        let rows = tables[table].filter((r) => q.filters.every((f) => f(r)))
        if (q.order) rows = [...rows].sort((x, y) => String(x[q.order]).localeCompare(String(y[q.order])))
        const count = rows.length
        if (q.head) return Promise.resolve({ data: null, error: null, count: q.count ? count : null }).then(res, rej)
        if (q.range) rows = rows.slice(q.range[0], q.range[1] + 1)
        if (q.limit !== null) rows = rows.slice(0, q.limit)
        rows = rows.slice(0, maxRows) // the PostgREST cap
        return Promise.resolve({ data: rows, error: null, count: q.count ? count : null }).then(res, rej)
      },
    }
    return b
  }
  return { from, calls }
}
const mkTargets = (cid, n, { market = 'Dallas, TX', score = 80 } = {}) => {
  const targets = []; const properties = []
  for (let i = 0; i < n; i += 1) {
    const pid = `p${String(i).padStart(6, '0')}`
    targets.push({ id: `t${String(i).padStart(6, '0')}`, campaign_id: cid, property_id: pid, priority_score: score - (i % 3) })
    properties.push({ property_id: pid, market: i === n - 1 && market === 'mixed' ? 'Atlanta, GA' : market === 'mixed' ? 'Dallas, TX' : market })
  }
  return { targets, properties }
}

test('target evidence is read in pages ≤ 1,000 (PostgREST max-rows): 1,387 targets are complete evidence, not TARGETS_UNREADABLE; the evidence limit has its own code; a page error fails closed', async () => {
  const { targetFacts, TARGET_EVIDENCE_LIMIT } = await import('../../src/lib/domain/campaigns/campaign-autopilot-store.js')
  const HOT = 'b8134925-0000-4000-8000-000000000001'
  const db = cappedClient(mkTargets(HOT, 1387))
  const f = await targetFacts(db, HOT)
  assert.deepEqual([f.total, f.incomplete, f.markets, f.null_market, f.min_score, f.null_score], [1387, undefined, ['Dallas, TX'], 0, 78, 0])
  const pages = db.calls.filter((c) => c.table === 'campaign_targets' && !c.head)
  assert.equal(pages.length, 2, 'two keyset pages')
  assert.ok(pages.every((c) => c.limit <= 1000), 'none above 1,000')
  // the incident: the old single read came back with 1,000 of 1,387 ⇒ incomplete ⇒ TARGETS_UNREADABLE; now inside
  assert.deepEqual(targetsInsidePolicy(policyRow({ allowed_markets: ['*'], min_acquisition_score: null }), f), { ok: true, code: null })
  assert.equal(targetsInsidePolicy(policyRow(), f).ok, true, 'Dallas, score ≥ 60')
  // the last target is in Atlanta: found on the SECOND page
  const mixed = await targetFacts(cappedClient(mkTargets(HOT, 1387, { market: 'mixed' })), HOT)
  assert.equal(targetsInsidePolicy(policyRow(), mixed).code, 'TARGET_MARKET_NOT_ALLOWED')
  // above the explicit bound: its own code (never "unreadable"); a policy that needs no evidence only needs targets
  const big = await targetFacts(cappedClient(mkTargets(HOT, TARGET_EVIDENCE_LIMIT + 1)), HOT)
  assert.deepEqual([big.incomplete, big.reason, big.total], [true, 'TARGETS_EXCEED_EVIDENCE_LIMIT', TARGET_EVIDENCE_LIMIT + 1])
  assert.equal(targetsInsidePolicy(policyRow(), big).code, 'TARGETS_EXCEED_EVIDENCE_LIMIT')
  assert.equal(targetsInsidePolicy(policyRow({ allowed_markets: ['*'], min_acquisition_score: null }), big).ok, true)
  assert.equal(targetsInsidePolicy(policyRow({ allowed_markets: ['*'], min_acquisition_score: null }), { total: 0, markets: [] }).code, 'NO_TARGETS')
  // a page that errors: the read fails (READ_FAILED), nothing is taken as evidence
  await assert.rejects(targetFacts(cappedClient({ ...mkTargets(HOT, 1387), failPageAt: 2 }), HOT), (e) => e.code === 'READ_FAILED')
  // review R2: concurrent writes under the paged read (a row inserted below the cursor, one deleted above it: the
  // total is unchanged, a row was skipped): never complete evidence
  const t = mkTargets(HOT, 1387)
  const churn = cappedClient({ ...t, onRead: (table, n, tables) => {
    if (table !== 'campaign_targets' || n !== 2) return
    tables.campaign_targets.push({ id: 't000000a', campaign_id: HOT, property_id: 'p000000', priority_score: 80 })
    tables.campaign_targets.splice(tables.campaign_targets.findIndex((x) => x.id === 't001386'), 1)
  } })
  assert.equal((await targetFacts(churn, HOT)).reason, 'TARGETS_READ_INCOMPLETE')
})

test('review of df958377 / da789860: "not sending" never trusts auto_send (B1); the ceiling read is complete or fails (R1); activating and emergency-stopped campaigns keep their place (R3); the writer pauses what the lifecycle pauses', async () => {
  const { pauseVerdict, notSending } = await import('../../src/lib/domain/campaigns/campaign-autopilot-policy.js')
  const p = policyRow({ allowed_markets: ['*'], min_acquisition_score: null })
  const live = { id: LIVE, name: 'x', status: 'active' }
  // B1: auto_send off but sending ⇒ NOT retirable; unknown counts ⇒ not retirable; only both counts read and zero
  assert.equal(pauseVerdict(p, live, { auto_send_enabled: false, queued: 500, sent_24h: 300 }).code, 'CAMPAIGN_SENDING')
  assert.equal(pauseVerdict(p, live, { auto_send_enabled: false, queued: null, sent_24h: null }).code, 'CAMPAIGN_SENDING')
  assert.equal(pauseVerdict(p, live, { auto_send_enabled: false, queued: 0, sent_24h: null }).code, 'CAMPAIGN_SENDING')
  assert.equal(pauseVerdict(p, live, { auto_send_enabled: true, queued: 0, sent_24h: 0 }).ok, true)
  assert.equal(pauseVerdict(p, { ...live, status: 'live_limited' }, { queued: 0, sent_24h: 0 }).ok, true, 'live_limited is active to the lifecycle')
  assert.equal(notSending(null), false)
  assert.ok(OUTCOMES_SQL.includes("'live_limited', 'started', 'live_scheduled') then"), 'the writer pauses the same states (aliases included)')
  // R3
  assert.equal(countsTowardCeiling({ status: 'activating', auto_queue_enabled: true, daily_cap: 500, feeds_now: false }), true, 'activating always counts')
  assert.equal(countsTowardCeiling({ status: 'live_limited', auto_queue_enabled: true, daily_cap: 500, feeds_now: false }), false)
  // R1: 1,043 auto-queue campaigns, most ended; 1,150 counted ones: read completely (paged), filtered in the database
  const { liveCampaigns } = await import('../../src/lib/domain/campaigns/campaign-autopilot-store.js')
  const rows = []
  for (let i = 0; i < 1100; i += 1) rows.push({ id: `c${String(i).padStart(5, '0')}`, status: 'archived', auto_queue_enabled: true, daily_cap: 750 })
  for (let i = 0; i < 1150; i += 1) rows.push({ id: `d${String(i).padStart(5, '0')}`, status: i % 2 ? 'scheduled' : 'activating', auto_queue_enabled: true, daily_cap: 1, emergency_stop_at: i === 0 ? '2026-12-21T00:00:00Z' : null })
  rows.push({ id: 'e00000', status: null, auto_queue_enabled: true, daily_cap: 1 })
  const db = cappedClient({ campaigns: rows })
  const got = await liveCampaigns(db)
  assert.equal(got.length, 1151, 'every counted campaign, past the 1,000-row cap; a NULL status counts; a stopped one counts')
  assert.ok(db.calls.filter((c) => c.table === 'campaigns' && !c.head).every((c) => c.limit <= 1000))
  // a read that changes under it fails (an under-counted ceiling would fail open)
  const moving = cappedClient({ campaigns: rows.map((r) => ({ ...r })), onRead: (table, n, tables) => { if (table === 'campaigns' && n === 2) tables.campaigns.push({ id: 'd00000a', status: 'scheduled', auto_queue_enabled: true, daily_cap: 9 }) } })
  await assert.rejects(liveCampaigns(moving), (e) => e.code === 'READ_FAILED')
  // the gateway's facts: an emergency stop does not take a running campaign off the ceiling
  const { countedFromFacts } = await import('../../src/lib/domain/action-gateway/actions/campaigns/autopilot.js')
  assert.equal(countedFromFacts({ campaigns: [{ id: 'x', status: 'active', auto_queue_enabled: true, daily_cap: 5, emergency_stop: true, production_launch: true }] })[0].feeds_now, true)
})

test('a refused policy launch records WHY: the audience guard\'s code (audience_outside_policy) and the readiness blocker codes (launch_blocked)', async () => {
  const w = world({ targets: { [DRAFT]: { total: 300, markets: ['Atlanta, GA'], null_market: 0, min_score: 75, null_score: 0 } } })
  // the composition guarantees Dallas, the freshly built targets are in Atlanta: the guard refuses inside the launch
  const a = await w.agentFiles('request_campaign_launch', launchInput)
  await w.run()
  const r = await w.capStore.getApproval(ORG, a.approval_id)
  assert.deepEqual([r.state, r.execution_result.code, r.execution_result.guard_code], ['failed', 'audience_outside_policy', 'TARGET_MARKET_NOT_ALLOWED'])
  assert.equal(w.audit.find((x) => x.approval_id === a.approval_id).checks.execution.guard_code, 'TARGET_MARKET_NOT_ALLOWED')
  const b = world({ targets: DALLAS_TARGETS, launch: () => ({ ok: false, error: 'launch_blocked', readiness: { state: 'blocked', blocker_codes: ['sender_coverage_missing', 'template_not_ready'] } }) })
  const l = await b.agentFiles('request_campaign_launch', launchInput)
  await b.run()
  const lr = await b.capStore.getApproval(ORG, l.approval_id)
  assert.deepEqual([lr.execution_result.code, lr.execution_result.blocker_codes], ['launch_blocked', ['sender_coverage_missing', 'template_not_ready']])
})

// ── lc-drift-1221 readiness diagnosis: start 'at', the texting window, readiness visible to the agent ─────────────────
test('start "at" is never an autopilot launch (the scheduled worker activates without the launch authority / live flags and the queue plan blocks auto_queue_disabled_without_operator_action): refused at once; one filed earlier is cancelled START_AT_NOT_SUPPORTED', async () => {
  const w = world({ targets: DALLAS_TARGETS })
  const at = { ...launchInput, start: 'at', start_at: '2026-12-22T15:00:00Z' }
  const r = await w.agentFiles('request_campaign_launch', at)
  assert.equal(r.refused, 'START_AT_NOT_SUPPORTED')
  assert.match(r.evidence.fix, /start now/)
  assert.equal((await approvalsOf(w)).length, 0)
  const legacy = await w.agentFiles('request_campaign_launch', at, { skipPolicy: true })
  await w.run()
  const a = await w.capStore.getApproval(ORG, legacy.approval_id)
  assert.deepEqual([a.state, a.execution_result.refused], ['cancelled', 'START_AT_NOT_SUPPORTED'])
  assert.equal(w.calls.launch.length, 0, 'never scheduled')
})

test('the texting window: a launch without one is refused SEND_WINDOW_REQUIRED (missing_send_window, ceb554f7); set_campaign_throughput sets it within 08:00 to 21:00; then the launch executes', async () => {
  const w = world({ targets: DALLAS_TARGETS, outcomes: true })
  w.rows.get(DRAFT).contact_window_start = null
  w.rows.get(DRAFT).contact_window_end = null
  const r = await w.agentFiles('request_campaign_launch', launchInput)
  assert.equal(r.refused, 'SEND_WINDOW_REQUIRED')
  assert.match(r.evidence.fix, /contact_window_start/)
  assert.equal((await w.agentFiles('set_campaign_throughput', tp(DRAFT, { contact_window_start: '07:30', contact_window_end: '20:00' }, '0601'))).refused, 'WINDOW_OUTSIDE_POLICY')
  assert.equal((await w.agentFiles('set_campaign_throughput', tp(DRAFT, { contact_window_start: '20:00', contact_window_end: '09:00' }, '0602'))).refused, 'WINDOW_EMPTY')
  const t = await w.agentFiles('set_campaign_throughput', tp(DRAFT, { contact_window_start: '09:00', contact_window_end: '20:00' }, '0603'))
  await w.run()
  assert.equal((await w.capStore.getApproval(ORG, t.approval_id)).state, 'executed')
  assert.deepEqual([w.rows.get(DRAFT).contact_window_start, w.rows.get(DRAFT).contact_window_end], ['09:00', '20:00'])
  const L = await w.agentFiles('request_campaign_launch', launchInput)
  await w.run()
  assert.equal((await w.capStore.getApproval(ORG, L.approval_id)).state, 'executed')
  assert.ok(OUTCOMES_SQL.includes("elsif k in ('contact_window_start', 'contact_window_end') then"), 'the writer bounds it too')
})

test('get_campaign shows readiness: the blockers the row shows now (with the fix), the plan, and the last launch attempt\'s blocker codes and launch_ready', async () => {
  const w = world({ targets: DALLAS_TARGETS, outcomes: true, launch: () => ({ ok: false, error: 'launch_blocked', readiness: { state: 'blocked', launch_ready: 412, blocker_codes: ['missing_sender_coverage'], warnings: ['x'] } }) })
  const L = await w.agentFiles('request_campaign_launch', launchInput)
  await w.run()
  const a = await w.capStore.getApproval(ORG, L.approval_id)
  assert.deepEqual([a.execution_result.code, a.execution_result.blocker_codes, a.execution_result.launch_ready, a.execution_result.readiness_state], ['launch_blocked', ['missing_sender_coverage'], 412, 'blocked'])
  const { CAMPAIGN_LOGIC } = await import('../../src/lib/domain/action-gateway/actions/campaigns/index.js')
  w.rows.get(DRAFT).daily_cap = null
  const out = await CAMPAIGN_LOGIC.get_campaign.read({ input: { campaign_id: DRAFT }, reads: { campaign: async () => w.rows.get(DRAFT), audienceEligibility: async () => [] }, services: { t2: { autopilotFacts: (id) => w.facts(id) } }, coverResource: () => {} })
  const r = out.campaign.readiness
  assert.deepEqual(r.known_blockers, ['DAILY_CAP_REQUIRED'])
  assert.deepEqual(r.plan.contact_window, { start: '09:00', end: '20:00' })
  assert.deepEqual([r.last_launch_check.code, r.last_launch_check.blocker_codes, r.launch_ready], ['launch_blocked', ['missing_sender_coverage'], 412])
  assert.equal(out.campaign.autopilot.last_outcome.launch_ready, 412)
  // before the outcomes read: the row-level part still answers
  const bare = await CAMPAIGN_LOGIC.get_campaign.read({ input: { campaign_id: DRAFT }, reads: { campaign: async () => w.rows.get(DRAFT), audienceEligibility: async () => [] }, services: {}, coverResource: () => {} })
  assert.deepEqual([bare.campaign.readiness.known_blockers, bare.campaign.readiness.last_launch_check], [['DAILY_CAP_REQUIRED'], null])
})
