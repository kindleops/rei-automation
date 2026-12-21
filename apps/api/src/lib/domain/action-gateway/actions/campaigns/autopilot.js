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
//   request_campaign_pause         → campaigns.prepare_pause_approval           (lifecycle pause of a campaign that is NOT sending,
//                                                                                never an excluded one: frees the ceiling it holds;
//                                                                                PROPOSED_20261221120000_campaign_autopilot_outcomes)
//
// lc-drift-1221 (incident 2026-12-21, campaign ceb554f7):
//   up-front refusal   request_campaign_launch refuses SYNCHRONOUSLY (nothing filed) what its requester must fix first,
//                      with the judge's own code: DAILY_CAP_REQUIRED, STRATEGY_MISSING, CAMPAIGN_SIZE_REQUIRED (the row
//                      alone), and, once the outcomes read is applied, ABOVE_DAILY_CEILING with the occupancy breakdown
//                      (which campaigns hold the ceiling and their caps) while the owner's policy is in force
//   one at a time      the writer (outcomes link) refuses a request while another autopilot request of the same campaign
//                      is live and not waiting for a human: LAUNCH_PENDING / CAMPAIGN_CHANGE_PENDING (the runner mirrors it)
//   bound snapshot     with the outcomes link applied the request carries the exact state it is bound to
//                      (intended_change.bound_snapshot, hash-checked by the runner) so a drift is audited field by field
//   outcome            get_campaign returns campaign.autopilot: the campaign's recent requests (state, code, changed
//                      fields, last check) and the ceiling occupancy
import { UUID, int, enumOf, obj } from '../../../../agent/capabilities/defs/_schema.js'
import { hashCanonical } from '../../../../agent/runtime/canonical.js'
import { approvalPayloadHash, snapshotHash } from '../../../../agent/capabilities/approvals.js'
import { launchSnapshot } from '../../../../agent/capabilities/defs/campaigns.js'
import { TIERS } from '../../constants.js'
import { gwErr } from '../../errors.js'
import { client, TEXT, ISO_TIME, HHMM } from '../t2/_schema.js'
import { agentSource, cleanText, deny, allow } from '../t2/shared.js'
import { campaignSnapshot } from '../t2/requests.js'
import { launchRequestDefect, ceilingOccupancy, campaignSizeChange, contactWindowChange, FEEDER_FACT_STATUSES, NEVER_AUTOPILOT_CAMPAIGN_IDS, CAMPAIGN_SIZE_MAX } from '../../../campaigns/campaign-autopilot-policy.js'
import { normalizeCampaignStatus, isTransitionAllowed } from '../../../campaigns/campaign-state-machine.js'

export const AUTOPILOT_WRITE = 'action_gateway_dw_autopilot_request'
export const AUTOPILOT_LINK = 'PROPOSED_20261219120000_campaign_autopilot'
/** lc-drift-1221: the outcomes read, the serializing writer (bound snapshot, campaign size), request_campaign_pause. */
export const AUTOPILOT_OUTCOMES_LINK = 'PROPOSED_20261221120000_campaign_autopilot_outcomes'
export const AUTOPILOT_FACTS_READ = 'action_gateway_autopilot_facts'
export const AUTOPILOT_REQUESTS = Object.freeze({
  request_campaign_launch: Object.freeze({ capability_id: 'campaigns.prepare_launch_approval', ttl_seconds: 3600 }),
  build_campaign_targets: Object.freeze({ capability_id: 'campaigns.prepare_build_targets_approval', ttl_seconds: 3600 }),
  set_campaign_throughput: Object.freeze({ capability_id: 'campaigns.prepare_throughput_approval', ttl_seconds: 3600 }),
  request_campaign_auto_enqueue: Object.freeze({ capability_id: 'campaigns.prepare_auto_enqueue_approval', ttl_seconds: 3600 }),
  request_campaign_pause: Object.freeze({ capability_id: 'campaigns.prepare_pause_approval', ttl_seconds: 3600 }),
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
  return { recorded: true, outcome: out, response: out?.status === 'succeeded' ? { approval: { approval_id: out?.result?.approval_id || null, capability_id: request.capability_id, decided_by: decidedBy, status: 'pending_decision', outcome_read: 'get_campaign → campaign.autopilot.requests (state, code, changed_fields)' } } : null }
}

/**
 * The autopilot facts the gateway may read (public.action_gateway_autopilot_facts, the outcomes link): the policy's
 * ceiling, the auto-queue campaigns with their feeder facts, this campaign's recent autopilot requests. null when that
 * read is not applied (or unreadable): every caller then behaves exactly as before the link.
 */
export async function autopilotFacts(services, campaignId) {
  if (typeof services?.t2?.autopilotFacts !== 'function') return null
  try {
    const f = await services.t2.autopilotFacts(campaignId)
    return f && typeof f === 'object' && f.ok === true ? f : null
  } catch {
    return null
  }
}

/** The facts' campaigns as the ceiling rule reads them (policy#countsTowardCeiling): a LIVE one carries the feeder fact. */
export function countedFromFacts(facts) {
  return (Array.isArray(facts?.campaigns) ? facts.campaigns : []).map((c) => {
    const status = low(c.status)
    const running = FEEDER_FACT_STATUSES.includes(status)
    // an emergency-stopped campaign keeps its place on the ceiling (fail closed: its cap returns when the stop clears)
    return { id: c.id, name: c.name ?? null, status, daily_cap: c.daily_cap ?? null, auto_queue_enabled: c.auto_queue_enabled === true, auto_send_enabled: c.auto_send_enabled ?? null,
      ...(running ? { feeds_now: c.production_launch === true || c.live_queue_history === true } : {}) }
  })
}

/**
 * The approval-level idempotency of a request. It dedupes ONLY against a LIVE approval (pending / executing): a request
 * that ended (failed, refused_drift, cancelled, expired, denied, executed) never blocks a new one, even against unchanged
 * state (lc-drift-1221: apr_25550384 failed eligible_changed and every identical re-file returned it as a duplicate).
 *   with the outcomes read   identical requests while one is live share it; the key names the campaign's latest DECIDED
 *                            autopilot request, so after any decision the same request is a NEW approval
 *   without it (writer v1)   the gateway cannot see the approvals: the key is the filing intent's own (a recovery
 *                            re-execution of the same intent still finds its approval); a duplicate filed while the first
 *                            is live is serialized by the runner (cancelled LAUNCH_PENDING / CAMPAIGN_CHANGE_PENDING)
 */
export function requestIdempotency(material, facts, intentId) {
  if (!facts) return hashCanonical({ ...material, intent: String(intentId || '') })
  const last = (Array.isArray(facts.requests) ? facts.requests : []).find((r) => !['pending', 'executing'].includes(r?.state))
  return hashCanonical({ ...material, after: last?.approval_id || null })
}

const TERMINAL_RETRYABLE = Object.freeze(['failed', 'refused_drift', 'cancelled', 'expired', 'denied'])
/**
 * The request this one retries: the campaign's latest request of the SAME capability that ended without executing (from
 * the outcomes read). Recorded as intended_change.retry_of_approval_id (a display key of the outcomes writer, which
 * verifies it) and named in the summary. null when none or the read is not applied.
 */
export function retryOf(facts, capabilityId) {
  const r = (Array.isArray(facts?.requests) ? facts.requests : []).find((x) => x?.capability_id === capabilityId && x.state !== 'pending' && x.state !== 'executing')
  return r && TERMINAL_RETRYABLE.includes(r.state) ? { approval_id: r.approval_id, state: r.state, code: r.code || null } : null
}
const withRetry = (intended_change, retry) => (retry ? { ...intended_change, retry_of_approval_id: retry.approval_id } : intended_change)
const retryLine = (retry) => (retry ? [`Retry of ${retry.approval_id} (${retry.state}${retry.code ? ` ${retry.code}` : ''})`] : [])

/** The state a request is bound to, carried as a display key only once the outcomes link's writer accepts it. */
const withBound = (intended_change, snapshot, facts) => (facts ? { ...intended_change, bound_snapshot: snapshot } : intended_change)

const spec = (o) => Object.freeze({ tier: TIERS.T2, reversible: false, request_only: true, executor: { kind: 'js', fn: 'fileAutopilotRequest' }, recovery: 'reexecute', limits: { per_min: 6 }, touches: ['approval_request'], ...o })

export const LAUNCH_SPEC = spec({
  name: 'request_campaign_launch',
  title: 'Request a campaign launch (autopilot policy or a human decides)',
  description: 'Ask to launch ONE draft / built campaign. Under the owner\'s campaign autopilot policy a campaign inside it (allowed agent, market, strategy, score, never an excluded campaign, under the daily ceiling, no emergency stop) is approved by the policy; otherwise a named operator decides. Either way the Composer launch re-builds targets and re-checks readiness, suppression, opt-outs, templates, sender coverage and contact hours; any blocker refuses it. Only start now (START_AT_NOT_SUPPORTED). Refused at once (nothing filed) when the campaign has no daily_cap, no strategy, no campaign size or no texting window (DAILY_CAP_REQUIRED, STRATEGY_MISSING, CAMPAIGN_SIZE_REQUIRED, SEND_WINDOW_REQUIRED: fix them with set_campaign_throughput first), when its cap does not fit under the policy ceiling (ABOVE_DAILY_CEILING, with which campaigns hold it), or while another request of this campaign is pending (LAUNCH_PENDING / CAMPAIGN_CHANGE_PENDING). Read the outcome with get_campaign (campaign.autopilot).',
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
  description: 'Ask to set ONE campaign\'s daily_cap (0 to 10,000) and / or send_interval_seconds (15 to 3600, the human plan adjustment\'s floor), and, for a draft / built campaign, its campaign_size (all = every eligible seller, or custom with total_cap 1 to 100,000; a launch needs one), and the texting window contact_window_start / contact_window_end (HH:MM, 08:00 to 21:00 recipient-local; a launch needs one). Under the owner\'s autopilot policy the cap is clamped to the policy\'s daily outreach ceiling (with every other running campaign) and its maximum daily step-up; a decrease is never clamped. Never the audience, market, filters, templates or live flags. Read the outcome with get_campaign (campaign.autopilot).',
  capability: 'campaigns.set_throughput', resource: 'campaign',
  input: obj({ ...client, campaign_id: UUID, changes: obj({ daily_cap: int(0, 10_000), send_interval_seconds: int(15, 3600), campaign_size: enumOf(['all', 'custom']), total_cap: int(1, CAMPAIGN_SIZE_MAX), contact_window_start: HHMM, contact_window_end: HHMM }), reason: REASON }, ['client_request_id', 'campaign_id', 'changes', 'reason']),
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

export const PAUSE_SPEC = spec({
  name: 'request_campaign_pause',
  title: 'Request a pause of a campaign that is not sending (autopilot policy or a human decides)',
  description: 'Ask to pause (retire) ONE campaign that is not sending (nothing queued and nothing sent in the last 24 hours), to free the daily ceiling it holds. Under the owner\'s autopilot policy it is approved for a campaign that is not excluded and not sending; otherwise a named operator decides. Runs the campaign lifecycle pause (public.campaign_transition_status); resuming is a human decision (request_campaign_resume). Read the outcome with get_campaign (campaign.autopilot).',
  capability: 'campaigns.request_pause', resource: 'campaign',
  input: obj({ ...client, campaign_id: UUID, reason: REASON }, ['client_request_id', 'campaign_id', 'reason']),
  wraps: { service: 'capabilities campaigns.prepare_pause_approval → campaign-automation-service#applyCampaignLifecycleAction(pause) → public.campaign_transition_status', module: 'apps/api/src/lib/agent/capabilities/defs/action-gateway-requests.js' },
})

export const AUTOPILOT_ACTIONS = Object.freeze([LAUNCH_SPEC, BUILD_SPEC, THROUGHPUT_SPEC, AUTO_ENQUEUE_SPEC, PAUSE_SPEC])
export const AUTOPILOT_NAMES = Object.freeze(AUTOPILOT_ACTIONS.map((s) => s.name))

const base = (p, principal) => ({ reason: cleanText(p.reason, 240), agent_id: principal.agent_id, source: agentSource(principal.agent_id) })

export const AUTOPILOT_LOGIC = Object.freeze({
  request_campaign_launch: {
    async resolve(input, { services }) { return campaignResource(await mustCampaign(services, input.campaign_id)) },
    params(input, resource, { principal }) {
      return { campaign_id: resource.id, start: { mode: input.start, at: input.start === 'at' ? input.start_at || null : null }, expected_eligible: input.expected_eligible ?? null, ...base(input, principal) }
    },
    async policy({ input, resource, services }) {
      if (input.start === 'at' && !input.start_at) return deny('START_AT_REQUIRED')
      // a scheduled launch would be activated by the scheduled worker without the launch authority or the live flags
      // (auto_queue is set on the 'now' path only) and blocked at its due time: an agent asks for 'now' when it should begin
      if (input.start !== 'now') return deny('START_AT_NOT_SUPPORTED', { fix: 'request the launch with start now at the time it should begin' })
      const row = resource.refs.row
      const status = low(row.status)
      if (!LAUNCHABLE.includes(status)) return deny('CAMPAIGN_NOT_LAUNCHABLE', { status })
      // what the requester must supply first: refused now with the judge's own code, nothing filed
      const defect = launchRequestDefect(row)
      if (defect) return deny(defect.code, { defects: defect.defects, fix: defect.fix })
      // the ceiling, while the owner's policy is in force (with the outcomes read applied): who holds it, and the room
      const facts = await autopilotFacts(services, resource.id)
      // expected_eligible pins a HUMAN review (exact match); the policy's launch ignores it (eligibility moves between the
      // filing and the decision). While the policy is in force it is refused here, so the agent knows it is not used.
      if (facts?.policy?.active === true && input.expected_eligible !== undefined && input.expected_eligible !== null) {
        return deny('EXPECTED_ELIGIBLE_NOT_USED_BY_AUTOPILOT', { fix: 'request the launch without expected_eligible: under the owner\'s policy the freshly built audience is re-checked against the policy instead' })
      }
      if (facts?.policy?.active === true) {
        const occ = ceilingOccupancy(facts.policy, countedFromFacts(facts), row)
        if (!occ.fits) {
          return deny('ABOVE_DAILY_CEILING', { ceiling: occ.ceiling, used: occ.used, room: occ.room, this_campaign_daily_cap: occ.this_campaign_daily_cap,
            occupied_by: occ.occupied_by.map((o) => ({ campaign_id: o.campaign_id, status: o.status, daily_cap: o.daily_cap })),
            fix: 'lower this campaign\'s daily_cap to the room (set_campaign_throughput), or free room: lower another campaign\'s cap, or retire one that is not sending (request_campaign_pause)' })
        }
      }
      return allow({ from_status: status, executes: decidedBy })
    },
    async execute({ intent, services, lease_token, org_id }) {
      const p = intent.params
      const row = await services.t2.campaign(p.campaign_id)
      const snapshot = launchSnapshot({ campaign: row || { id: p.campaign_id } })
      const facts = await autopilotFacts(services, p.campaign_id)
      const retry = retryOf(facts, AUTOPILOT_REQUESTS.request_campaign_launch.capability_id)
      const request = buildAutopilotRequest({
        action: 'request_campaign_launch', org_id, target: { campaign_id: p.campaign_id },
        intended_change: withRetry(withBound({ action: 'launch', campaign_id: p.campaign_id, from_status: snapshot.status, start: p.start, expected_eligible: p.expected_eligible ?? null, reason: p.reason, agent_id: p.agent_id, source: p.source }, snapshot, facts), retry),
        snapshot, idempotency: requestIdempotency({ c: p.campaign_id, a: 'launch', s: p.start }, facts, intent.intent_id),
        summary: [...retryLine(retry), `Agent request (${p.agent_id}): launch campaign "${cleanText(row?.name, 80)}" (${snapshot.status}, start ${p.start.mode})`, `Reason: ${p.reason}`, 'The Composer launch re-builds targets and re-checks readiness, suppression, templates, sender coverage and contact hours; any blocker refuses it.'],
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
      const facts = await autopilotFacts(services, p.campaign_id)
      const retry = retryOf(facts, AUTOPILOT_REQUESTS.build_campaign_targets.capability_id)
      const request = buildAutopilotRequest({
        action: 'build_campaign_targets', org_id, target: { campaign_id: p.campaign_id },
        intended_change: withRetry(withBound({ action: 'build_targets', campaign_id: p.campaign_id, from_status: snapshot.status, reason: p.reason, agent_id: p.agent_id, source: p.source }, snapshot, facts), retry),
        snapshot, idempotency: requestIdempotency({ c: p.campaign_id, a: 'build_targets' }, facts, intent.intent_id),
        summary: [...retryLine(retry), `Agent request (${p.agent_id}): build this campaign's targets from its saved filters`, `Reason: ${p.reason}`, 'The build refuses unresolved filters and writes no queue rows.'],
      })
      return file({ intent, services, lease_token, request })
    },
  },
  set_campaign_throughput: {
    async resolve(input, { services }) { return campaignResource(await mustCampaign(services, input.campaign_id)) },
    params(input, resource, { principal }) {
      const changes = Object.fromEntries(['daily_cap', 'send_interval_seconds', 'campaign_size', 'total_cap', 'contact_window_start', 'contact_window_end'].filter((k) => input.changes?.[k] !== undefined).map((k) => [k, input.changes[k]]))
      return { campaign_id: resource.id, changes, ...base(input, principal) }
    },
    async policy({ resource, params }) {
      const status = low(resource.refs.row.status)
      if (['archived', 'completed', 'cancelled'].includes(status)) return deny('CAMPAIGN_CLOSED', { status })
      if (!Object.keys(params.changes).length) return deny('NOTHING_TO_ADJUST')
      if (params.changes.contact_window_start !== undefined || params.changes.contact_window_end !== undefined) {
        const v = contactWindowChange(params.changes, resource.refs.row)
        if (!v.ok) return deny(v.code, { rule: 'contact_window_start / contact_window_end HH:MM within 08:00 to 21:00, start before end' })
      }
      // a campaign size is the Composer's rule: all (no total_cap) or custom + total_cap, only on a draft / built campaign
      if (params.changes.campaign_size !== undefined || params.changes.total_cap !== undefined) {
        const z = campaignSizeChange(params.changes, resource.refs.row)
        if (!z.ok) return deny(z.code, { status, rule: 'campaign_size all (no total_cap) or custom with total_cap 1..100000, draft / built campaigns only' })
      }
      return allow({ fields: Object.keys(params.changes), executes: decidedBy })
    },
    async execute({ intent, services, lease_token, org_id }) {
      const p = intent.params
      const row = await services.t2.campaign(p.campaign_id)
      const snapshot = campaignSnapshot(row, p.campaign_id)
      const sizeNow = row?.metadata?.composer_campaign_size ?? null
      const before = Object.fromEntries(Object.keys(p.changes).map((k) => [k, k === 'campaign_size' ? sizeNow : (snapshot[k] ?? null)]))
      const facts = await autopilotFacts(services, p.campaign_id)
      const retry = retryOf(facts, AUTOPILOT_REQUESTS.set_campaign_throughput.capability_id)
      const request = buildAutopilotRequest({
        action: 'set_campaign_throughput', org_id, target: { campaign_id: p.campaign_id },
        intended_change: withRetry(withBound({ action: 'throughput', campaign_id: p.campaign_id, changes: p.changes, reason: p.reason, agent_id: p.agent_id, source: p.source, from_status: snapshot.status, before }, snapshot, facts), retry),
        snapshot, idempotency: requestIdempotency({ c: p.campaign_id, a: 'throughput', ch: p.changes }, facts, intent.intent_id),
        summary: [...retryLine(retry), `Agent request (${p.agent_id}): set ${Object.entries(p.changes).map(([k, v]) => `${k} ${v}`).join(', ')}`, `Reason: ${p.reason}`, 'Under the owner policy the daily cap is clamped to its ceiling and step-up.'],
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
        snapshot: AUTO_ENQUEUE_SNAPSHOT, idempotency: requestIdempotency({ a: 'auto_enqueue_on', agent: p.agent_id }, null, intent.intent_id),
        summary: [`Agent request (${p.agent_id}): turn the campaign feeder (auto-enqueue) on`, `Reason: ${p.reason}`, 'Decided only by the owner\'s campaign autopilot policy; paused campaigns stay paused.'],
      })
      return file({ intent, services, lease_token, request })
    },
  },
  request_campaign_pause: {
    async resolve(input, { services }) { return campaignResource(await mustCampaign(services, input.campaign_id)) },
    params(input, resource, { principal }) { return { campaign_id: resource.id, ...base(input, principal) } },
    async policy({ resource }) {
      const row = resource.refs.row
      if (NEVER_AUTOPILOT_CAMPAIGN_IDS.includes(low(row.id))) return deny('CAMPAIGN_NEVER_AUTOPILOT')
      const from = normalizeCampaignStatus(row.status)
      if (from === 'paused') return deny('ALREADY_PAUSED', { from_status: from })
      if (!isTransitionAllowed(from, 'paused')) return deny('CAMPAIGN_NOT_PAUSABLE', { from_status: from })
      return allow({ from_status: from, executes: decidedBy })
    },
    async execute({ intent, services, lease_token, org_id }) {
      const p = intent.params
      const row = await services.t2.campaign(p.campaign_id)
      const snapshot = campaignSnapshot(row, p.campaign_id)
      const facts = await autopilotFacts(services, p.campaign_id)
      const retry = retryOf(facts, AUTOPILOT_REQUESTS.request_campaign_pause.capability_id)
      const request = buildAutopilotRequest({
        action: 'request_campaign_pause', org_id, target: { campaign_id: p.campaign_id },
        intended_change: withRetry(withBound({ action: 'pause', campaign_id: p.campaign_id, from_status: snapshot.status, reason: p.reason, agent_id: p.agent_id, source: p.source }, snapshot, facts), retry),
        snapshot, idempotency: requestIdempotency({ c: p.campaign_id, a: 'pause' }, facts, intent.intent_id),
        summary: [...retryLine(retry), `Agent request (${p.agent_id}): pause campaign "${cleanText(row?.name, 80)}" (${snapshot.status}), which is not sending, to free the daily ceiling`, `Reason: ${p.reason}`, 'Under the owner policy only a campaign that is not sending and not excluded; resuming is a human decision.'],
      })
      return file({ intent, services, lease_token, request })
    },
  },
})
