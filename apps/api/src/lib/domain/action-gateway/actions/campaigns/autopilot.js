// CAMPAIGN AUTOPILOT through the Action Gateway (PROPOSED_20261219120000_campaign_autopilot.sql).
//
// Four T2 REQUEST actions (request_only, like request_campaign_resume / adjust_campaign_plan): each files ONE pending
// agent.approval_request of a FIXED capability through the lease-bound writer public.action_gateway_dw_autopilot_request
// (every authority field verified against the intent; the requester = the intent's own agent). Nothing changes here.
// The decision is the OWNER's standing campaign autopilot policy (LeadCommand's autopilot runner approves a request
// that is inside it, then runs the SAME service a human approval runs, every existing check included), else a named
// operator in the dashboard.
//
//   request_campaign_launch        → campaigns.prepare_launch_approval          (Composer launchComposedCampaign)
//   build_campaign_targets         → campaigns.prepare_build_targets_approval   (campaign-automation-service#buildCampaignTargets)
//   set_campaign_throughput        → campaigns.prepare_throughput_approval      (updateCampaign: daily_cap + send_interval_seconds only;
//                                                                                the policy clamps to its ceiling and step-up)
//   request_campaign_auto_enqueue  → campaigns.prepare_auto_enqueue_approval    (queue_auto_enqueue_enabled ON only, under the
//                                                                                owner's policy; never off-to-on for a paused campaign:
//                                                                                the feeder feeds only active, auto-queue, launched ones)
import { UUID, int, enumOf, obj } from '../../../../agent/capabilities/defs/_schema.js'
import { hashCanonical } from '../../../../agent/runtime/canonical.js'
import { approvalPayloadHash, snapshotHash } from '../../../../agent/capabilities/approvals.js'
import { launchSnapshot } from '../../../../agent/capabilities/defs/campaigns.js'
import { TIERS } from '../../constants.js'
import { gwErr } from '../../errors.js'
import { client, TEXT, ISO_TIME } from '../t2/_schema.js'
import { agentSource, cleanText, deny, allow } from '../t2/shared.js'
import { campaignSnapshot } from '../t2/requests.js'

export const AUTOPILOT_WRITE = 'action_gateway_dw_autopilot_request'
export const AUTOPILOT_LINK = 'PROPOSED_20261219120000_campaign_autopilot'
export const AUTOPILOT_REQUESTS = Object.freeze({
  request_campaign_launch: Object.freeze({ capability_id: 'campaigns.prepare_launch_approval', ttl_seconds: 3600 }),
  build_campaign_targets: Object.freeze({ capability_id: 'campaigns.prepare_build_targets_approval', ttl_seconds: 3600 }),
  set_campaign_throughput: Object.freeze({ capability_id: 'campaigns.prepare_throughput_approval', ttl_seconds: 3600 }),
  request_campaign_auto_enqueue: Object.freeze({ capability_id: 'campaigns.prepare_auto_enqueue_approval', ttl_seconds: 3600 }),
})
export const LAUNCHABLE = Object.freeze(['draft', 'built'])
export const BUILDABLE = Object.freeze(['draft', 'built', 'active', 'activating', 'live_limited'])
export const AUTO_ENQUEUE_SNAPSHOT = Object.freeze({ control: 'queue_auto_enqueue_enabled', change: 'on' })
const low = (v) => String(v ?? '').trim().toLowerCase()
const REASON = TEXT(240, 3)
const decidedBy = 'the owner\'s campaign autopilot policy when the request is inside it, else a named operator'

const campaignResource = (c) => ({ type: 'campaign', id: String(c.id), refs: { campaign_id: String(c.id), market: c.market || null, row: c } })
async function mustCampaign(services, id) {
  const c = await services.t2.campaign(id)
  if (!c) throw gwErr('not_found', 'CAMPAIGN_NOT_FOUND', 'no campaign with this id')
  return c
}

/** The approval the gateway files (same hashing rules as capabilities/approvals.js#request and t2/requests.js#buildHumanRequest). */
export function buildAutopilotRequest({ action, org_id, target, intended_change, snapshot, summary = [], idempotency }) {
  const cap = AUTOPILOT_REQUESTS[action]
  if (!cap) throw Object.assign(new Error(`no autopilot capability for ${action}`), { code: 'REQUEST_ACTION_UNKNOWN' })
  const snapshot_hash = snapshotHash(snapshot)
  return {
    capability_id: cap.capability_id,
    capability_version: 1,
    target,
    intended_change,
    snapshot_hash,
    payload_hash: approvalPayloadHash({ capability_id: cap.capability_id, capability_version: 1, org_id, target, intended_change, snapshot_hash }),
    idempotency_key: hashCanonical({ k: idempotency, s: snapshot_hash }),
    summary: summary.slice(0, 12).map((s) => cleanText(s, 240)).filter(Boolean),
    ttl_seconds: cap.ttl_seconds,
  }
}

async function file({ intent, services, lease_token, request }) {
  const out = await services.t2.autopilotRequest(intent.intent_id, lease_token, request)
  return { recorded: true, outcome: out, response: out?.status === 'succeeded' ? { approval: { approval_id: out?.result?.approval_id || null, capability_id: request.capability_id, decided_by: decidedBy, status: 'pending_decision' } } : null }
}

const spec = (o) => Object.freeze({ tier: TIERS.T2, reversible: false, request_only: true, executor: { kind: 'js', fn: 'fileAutopilotRequest' }, recovery: 'reexecute', limits: { per_min: 6 }, touches: ['approval_request'], ...o })

export const LAUNCH_SPEC = spec({
  name: 'request_campaign_launch',
  title: 'Request a campaign launch (autopilot policy or a human decides)',
  description: 'Ask to launch ONE draft / built campaign. Under the owner\'s campaign autopilot policy a campaign inside it (allowed agent, market, strategy, score, never an excluded campaign, under the daily ceiling, no emergency stop) is approved by the policy; otherwise a named operator decides. Either way the Composer launch re-builds targets and re-checks readiness, suppression, opt-outs, templates, sender coverage and contact hours; any blocker refuses it.',
  capability: 'campaigns.request_launch', resource: 'campaign',
  input: obj({ ...client, campaign_id: UUID, start: enumOf(['now', 'at']), start_at: ISO_TIME, expected_eligible: int(1, 1_000_000), reason: REASON }, ['client_request_id', 'campaign_id', 'start', 'reason']),
  wraps: { service: 'capabilities campaigns.prepare_launch_approval → campaign-composer#launchComposedCampaign (owner policy or human approval)', module: 'apps/api/src/lib/agent/capabilities/defs/campaigns.js' },
})
export const BUILD_SPEC = spec({
  name: 'build_campaign_targets',
  title: 'Request a campaign target build (autopilot policy or a human decides)',
  description: 'Ask to (re)build ONE campaign\'s targets from its saved filters (draft, built or running; never paused or closed). Approved by the owner\'s autopilot policy when the campaign is inside it, else a named operator decides; the build refuses unresolved filters and writes no queue rows.',
  capability: 'campaigns.build_targets', resource: 'campaign',
  input: obj({ ...client, campaign_id: UUID, reason: REASON }, ['client_request_id', 'campaign_id', 'reason']),
  wraps: { service: 'capabilities campaigns.prepare_build_targets_approval → campaign-automation-service#buildCampaignTargets', module: 'apps/api/src/lib/agent/capabilities/defs/action-gateway-requests.js' },
})
export const THROUGHPUT_SPEC = spec({
  name: 'set_campaign_throughput',
  title: 'Request a campaign throughput change (autopilot policy or a human decides)',
  description: 'Ask to set ONE campaign\'s daily_cap (0 to 10,000) and / or send_interval_seconds (15 to 3600, the human plan adjustment\'s floor). Under the owner\'s autopilot policy the cap is clamped to the policy\'s daily outreach ceiling (with every other running campaign) and its maximum daily step-up; a decrease is never clamped. Never the audience, market, filters, templates or live flags.',
  capability: 'campaigns.set_throughput', resource: 'campaign',
  input: obj({ ...client, campaign_id: UUID, changes: obj({ daily_cap: int(0, 10_000), send_interval_seconds: int(15, 3600) }), reason: REASON }, ['client_request_id', 'campaign_id', 'changes', 'reason']),
  wraps: { service: 'capabilities campaigns.prepare_throughput_approval → campaign-automation-service#updateCampaign (daily_cap, send_interval_seconds)', module: 'apps/api/src/lib/agent/capabilities/defs/action-gateway-requests.js' },
})
export const AUTO_ENQUEUE_SPEC = spec({
  name: 'request_campaign_auto_enqueue',
  title: 'Request the campaign feeder on (owner policy only)',
  description: 'Ask to turn LeadCommand\'s campaign auto-enqueue ON. Only the owner\'s campaign autopilot policy (allow_auto_enqueue) decides it, and only when no emergency stop is set and every campaign the feeder would feed (active, auto-queue, launched) is inside the policy; a paused campaign stays paused. It never turns the feeder off and never resumes anything. Without the policy an operator uses Queue Control.',
  capability: 'campaigns.request_auto_enqueue', resource: 'system',
  input: obj({ ...client, reason: REASON }, ['client_request_id', 'reason']),
  wraps: { service: 'the campaign autopilot runner (owner policy): system_control queue_auto_enqueue_enabled = true through the operator control seam', module: 'apps/api/src/lib/domain/campaigns/campaign-autopilot-runner.js' },
})

export const AUTOPILOT_ACTIONS = Object.freeze([LAUNCH_SPEC, BUILD_SPEC, THROUGHPUT_SPEC, AUTO_ENQUEUE_SPEC])
export const AUTOPILOT_NAMES = Object.freeze(AUTOPILOT_ACTIONS.map((s) => s.name))

const base = (p, principal) => ({ reason: cleanText(p.reason, 240), agent_id: principal.agent_id, source: agentSource(principal.agent_id) })

export const AUTOPILOT_LOGIC = Object.freeze({
  request_campaign_launch: {
    async resolve(input, { services }) { return campaignResource(await mustCampaign(services, input.campaign_id)) },
    params(input, resource, { principal }) {
      return { campaign_id: resource.id, start: { mode: input.start, at: input.start === 'at' ? input.start_at || null : null }, expected_eligible: input.expected_eligible ?? null, ...base(input, principal) }
    },
    async policy({ input, resource }) {
      if (input.start === 'at' && !input.start_at) return deny('START_AT_REQUIRED')
      const status = low(resource.refs.row.status)
      if (!LAUNCHABLE.includes(status)) return deny('CAMPAIGN_NOT_LAUNCHABLE', { status })
      return allow({ from_status: status, executes: decidedBy })
    },
    async execute({ intent, services, lease_token, org_id }) {
      const p = intent.params
      const row = await services.t2.campaign(p.campaign_id)
      const snapshot = launchSnapshot({ campaign: row || { id: p.campaign_id } })
      const request = buildAutopilotRequest({
        action: 'request_campaign_launch', org_id, target: { campaign_id: p.campaign_id },
        intended_change: { action: 'launch', campaign_id: p.campaign_id, from_status: snapshot.status, start: p.start, expected_eligible: p.expected_eligible ?? null, reason: p.reason, agent_id: p.agent_id, source: p.source },
        snapshot, idempotency: hashCanonical({ c: p.campaign_id, a: 'launch', s: p.start }),
        summary: [`Agent request (${p.agent_id}): launch campaign "${cleanText(row?.name, 80)}" (${snapshot.status}, start ${p.start.mode})`, `Reason: ${p.reason}`, 'The Composer launch re-builds targets and re-checks readiness, suppression, templates, sender coverage and contact hours; any blocker refuses it.'],
      })
      return file({ intent, services, lease_token, request })
    },
  },
  build_campaign_targets: {
    async resolve(input, { services }) { return campaignResource(await mustCampaign(services, input.campaign_id)) },
    params(input, resource, { principal }) { return { campaign_id: resource.id, ...base(input, principal) } },
    async policy({ resource }) {
      const status = low(resource.refs.row.status)
      if (!BUILDABLE.includes(status)) return deny('CAMPAIGN_NOT_BUILDABLE', { status })
      return allow({ from_status: status, executes: decidedBy })
    },
    async execute({ intent, services, lease_token, org_id }) {
      const p = intent.params
      const snapshot = campaignSnapshot(await services.t2.campaign(p.campaign_id), p.campaign_id)
      const request = buildAutopilotRequest({
        action: 'build_campaign_targets', org_id, target: { campaign_id: p.campaign_id },
        intended_change: { action: 'build_targets', campaign_id: p.campaign_id, from_status: snapshot.status, reason: p.reason, agent_id: p.agent_id, source: p.source },
        snapshot, idempotency: hashCanonical({ c: p.campaign_id, a: 'build_targets' }),
        summary: [`Agent request (${p.agent_id}): build this campaign's targets from its saved filters`, `Reason: ${p.reason}`, 'The build refuses unresolved filters and writes no queue rows.'],
      })
      return file({ intent, services, lease_token, request })
    },
  },
  set_campaign_throughput: {
    async resolve(input, { services }) { return campaignResource(await mustCampaign(services, input.campaign_id)) },
    params(input, resource, { principal }) {
      const changes = Object.fromEntries(['daily_cap', 'send_interval_seconds'].filter((k) => input.changes?.[k] !== undefined).map((k) => [k, input.changes[k]]))
      return { campaign_id: resource.id, changes, ...base(input, principal) }
    },
    async policy({ resource, params }) {
      const status = low(resource.refs.row.status)
      if (['archived', 'completed', 'cancelled'].includes(status)) return deny('CAMPAIGN_CLOSED', { status })
      if (!Object.keys(params.changes).length) return deny('NOTHING_TO_ADJUST')
      return allow({ fields: Object.keys(params.changes), executes: decidedBy })
    },
    async execute({ intent, services, lease_token, org_id }) {
      const p = intent.params
      const snapshot = campaignSnapshot(await services.t2.campaign(p.campaign_id), p.campaign_id)
      const before = Object.fromEntries(Object.keys(p.changes).map((k) => [k, snapshot[k] ?? null]))
      const request = buildAutopilotRequest({
        action: 'set_campaign_throughput', org_id, target: { campaign_id: p.campaign_id },
        intended_change: { action: 'throughput', campaign_id: p.campaign_id, changes: p.changes, reason: p.reason, agent_id: p.agent_id, source: p.source, from_status: snapshot.status, before },
        snapshot, idempotency: hashCanonical({ c: p.campaign_id, a: 'throughput', ch: p.changes }),
        summary: [`Agent request (${p.agent_id}): set ${Object.entries(p.changes).map(([k, v]) => `${k} ${v}`).join(', ')}`, `Reason: ${p.reason}`, 'Under the owner policy the daily cap is clamped to its ceiling and step-up.'],
      })
      return file({ intent, services, lease_token, request })
    },
  },
  request_campaign_auto_enqueue: {
    async resolve() { return { type: 'system', id: 'queue_auto_enqueue_enabled', refs: {} } },
    params(input, resource, { principal }) { return { ...base(input, principal) } },
    async policy() { return allow({ change: 'on', executes: 'the owner\'s campaign autopilot policy only' }) },
    async execute({ intent, services, lease_token, org_id }) {
      const p = intent.params
      const request = buildAutopilotRequest({
        action: 'request_campaign_auto_enqueue', org_id, target: { control: 'queue_auto_enqueue_enabled' },
        intended_change: { action: 'auto_enqueue_on', reason: p.reason, agent_id: p.agent_id, source: p.source },
        snapshot: AUTO_ENQUEUE_SNAPSHOT, idempotency: hashCanonical({ a: 'auto_enqueue_on', agent: p.agent_id }),
        summary: [`Agent request (${p.agent_id}): turn the campaign feeder (auto-enqueue) on`, `Reason: ${p.reason}`, 'Decided only by the owner\'s campaign autopilot policy; paused campaigns stay paused.'],
      })
      return file({ intent, services, lease_token, request })
    },
  },
})
