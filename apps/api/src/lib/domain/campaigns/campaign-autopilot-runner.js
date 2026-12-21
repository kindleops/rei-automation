// CAMPAIGN AUTOPILOT RUNNER: the owner's standing policy decides the agents' pending campaign requests.
//
// Every 5 minutes (Cloudflare CAMPAIGN_AUTOPILOT → POST /api/internal/campaigns/autopilot, internal secret):
//   0  ONE run at a time: a database run lease (public.campaign_autopilot_try_lease); a run that cannot take it does nothing
//   1  the policy in force (latest owner row of the org): absent / disabled / expired ⇒ nothing is decided (requests stay
//      pending for a named operator: the normal human approval)
//   2  every PENDING approval of the four autopilot capabilities (queried by capability: never starved by other
//      approvals), oldest first; for EACH one, fresh reads:
//        the filing intent from the gateway's own records (action_gateway intents / outcomes): the requester is that
//          intent's agent and action, never what the approval text says; it must be an allowed agent
//        LeadCommand's emergency stops (re-read per approval): global send shutdown, queue emergency stop, execution /
//          processor posture, runner / outbound switches, campaign_mode paused / off, the campaign's own stop ⇒ skip
//        the policy verdict: campaign inside (never Vacant Home: code floor; strategy present + allowed; market / score
//          guaranteed by the filters, or by the built targets' PROPERTY market / score), the daily ceiling over every
//          counted campaign (scheduled / activating / live), the throughput clamp (24 h step-up baseline from the executed
//          approvals and the audit, the most conservative), the auto-enqueue preconditions
//        inside ⇒ approvals.decideByPolicy (system actor; grantor + policy recorded): drift re-check, single claim, the SAME
//          executeApproved a human approval runs (Composer launch / buildCampaignTargets / updateCampaign: every check);
//          a launch and a running campaign's build re-check the FRESHLY built audience against the policy
//        outside ⇒ left pending for a human, audited once (human_required + the failing check)
//   3  every decision / execution / refusal is audited; if an audit write fails the run stops deciding (fail closed)
// lc-drift-1221 (incident 2026-12-21, campaign ceb554f7: a launch judged DAILY_CAP_REQUIRED stayed pending, the agent's
// own throughput fix executed, the launch then refused STATE_DRIFTED, its audit showing the same state twice):
//   a  an agent request that can never execute as filed ENDS at once, cancelled with its code and audited: a
//      requester-fixable refusal (campaign-autopilot-policy.js#REQUESTER_FIXABLE), or a state that already drifted from
//      the one it is bound to while it was outside the policy (STATE_DRIFTED, changed fields named)
//   b  pending-change serialization (policy#blockingRequest): a request filed while another autopilot-decidable request
//      of the same campaign was live is cancelled LAUNCH_PENDING / CAMPAIGN_CHANGE_PENDING (the writer refuses it at
//      filing; this is the mirror for anything filed before that writer)
//   c  drift / cancellation audits record before = the BOUND snapshot (when the filer recorded it), after = the current
//      snapshot, and the fields that differ; the requester reads the outcome through get_campaign (campaign.autopilot)
//   d  request_campaign_pause: a campaign that is not sending may be retired under the policy (frees the ceiling)
import {
  AUTOPILOT_CAPABILITIES, AUTOPILOT_CAPABILITY_IDS, AUTOPILOT_ACTOR_ID, LAUNCHABLE_STATUSES, BUILDABLE_STATUSES, LIVE_STATUSES, ACTION_OF_CAPABILITY,
  policyState, emergencyStopCode, evaluateCampaign, launchCeilingVerdict, clampThroughput, baselineFromAudit, baselineFromApprovals, conservativeBaseline,
  liveCapSum, effectiveCeiling, requesterOf, agentAllowed, targetsInsidePolicy,
  launchRequestDefect, requesterFixable, blockingRequest, ceilingOccupancy, pauseVerdict,
} from './campaign-autopilot-policy.js'
import * as defaultStore from './campaign-autopilot-store.js'

const low = (v) => String(v ?? '').trim().toLowerCase()
const ACTION_OF = Object.freeze({
  [AUTOPILOT_CAPABILITIES.launch]: 'launch',
  [AUTOPILOT_CAPABILITIES.build_targets]: 'build_targets',
  [AUTOPILOT_CAPABILITIES.throughput]: 'throughput',
  [AUTOPILOT_CAPABILITIES.auto_enqueue]: 'auto_enqueue',
  [AUTOPILOT_CAPABILITIES.pause]: 'pause',
})
const pickCampaign = (c) => (c ? { status: low(c.status) || null, daily_cap: c.daily_cap ?? null, send_interval_seconds: c.send_interval_seconds ?? null, total_cap: c.total_cap ?? null, auto_queue_enabled: c.auto_queue_enabled ?? null } : null)

/**
 * The runner-owned spec for the feeder switch. It is NOT in the capability plane (control-plane writes are never an
 * agent capability): only the owner's policy decides it, through decideByPolicy, and it only ever turns the feeder ON.
 */
export function autoEnqueueSpec({ setSystemValues, readControls }) {
  return Object.freeze({
    id: AUTOPILOT_CAPABILITIES.auto_enqueue,
    version: 1,
    async snapshot() { return { control: 'queue_auto_enqueue_enabled', change: 'on' } },
    async executeApproved(change, ctx) {
      const controls = await readControls()
      const stop = emergencyStopCode(controls)
      if (stop) return { ok: false, code: stop }
      if (low(controls.queue_auto_enqueue_enabled) === 'true') return { ok: true, code: 'ALREADY_ON', state: 'true' }
      const r = await setSystemValues({ queue_auto_enqueue_enabled: 'true' }, { context: `campaign_autopilot:${ctx.policy_id}` })
      if (!r?.ok || (r.blocked_keys || []).length) return { ok: false, code: 'AUTO_ENQUEUE_WRITE_FAILED' }
      return { ok: true, code: 'AUTO_ENQUEUE_ON', state: 'true' }
    },
  })
}

/** The freshly built audience of a campaign against the policy (used inside the launch and after a running build). The
 * run lease is renewed first: the rebuild before it is the long step; a lost lease refuses (nothing activates). */
export const audienceGuardFor = ({ policy, store, db, renew = null }) => async (campaignId) => {
  if (renew && !(await renew())) return { ok: false, code: 'LEASE_LOST' }
  return targetsInsidePolicy(policy, await store.targetFacts(db, campaignId))
}

/**
 * The policy verdict for one pending approval (fresh reads). { ok, code, checks, ctx_extra?, stop? }
 * origin: the filing intent { agent_id, action, state } from the gateway's own records (null = not found).
 */
export async function judgeApproval(args) {
  const v = await judgeInner(args)
  // the policy is the decider of record only for a VERIFIED request of an ALLOWED agent; then a refusal that can never
  // execute as filed ends the request (decideByPolicy cancels it) instead of leaving it pending to drift
  const ok = (name) => (v.checks || []).some((c) => c.check === name && c.ok === true)
  const decidable = ok('request_origin_verified') && ok('requester_allowed')
  return { ...v, decidable, cancel: decidable && !v.ok && !v.stop && requesterFixable(ACTION_OF[args.approval.capability_id], v.code) }
}

async function judgeInner({ approval, origin, policy, controls, store, db, capStore, orgId, now, renew = null }) {
  const cap = approval.capability_id
  const checks = []
  const stated = requesterOf(approval)
  const verified = Boolean(origin) && low(origin.state) === 'succeeded' && origin.action === ACTION_OF_CAPABILITY[cap] && low(origin.agent_id) === stated
  checks.push({ check: 'request_origin_verified', ok: verified, detail: origin ? { agent_id: origin.agent_id, action: origin.action } : 'no_filing_intent' })
  if (!verified) return { ok: false, code: stated ? 'REQUEST_ORIGIN_UNVERIFIED' : 'NOT_AN_AGENT_REQUEST', checks }
  const agent = low(origin.agent_id)
  checks.push({ check: 'requester_allowed', ok: agentAllowed(policy, agent), detail: agent })
  if (!agentAllowed(policy, agent)) return { ok: false, code: 'AGENT_NOT_ALLOWED', checks }
  const stop = emergencyStopCode(controls)
  if (stop) return { ok: false, code: stop, checks: [...checks, { check: 'no_emergency_stop', ok: false, detail: stop }], stop: true }
  checks.push({ check: 'no_emergency_stop', ok: true })
  const counted = await store.liveCampaigns(db)
  const authority = Object.freeze({ source: 'campaign_autopilot_policy', authority: 'auto_approved', policy_id: policy.id, grantor: policy.granted_by })
  const guard = audienceGuardFor({ policy, store, db, renew })

  if (cap === AUTOPILOT_CAPABILITIES.auto_enqueue) {
    if (policy.allow_auto_enqueue !== true) return { ok: false, code: 'AUTO_ENQUEUE_NOT_ALLOWED', checks: [...checks, { check: 'allow_auto_enqueue', ok: false }] }
    checks.push({ check: 'allow_auto_enqueue', ok: true })
    if (!counted.length) return { ok: false, code: 'NOTHING_TO_FEED', checks: [...checks, { check: 'feedable_campaigns', ok: false, detail: 0 }] }
    for (const c of counted) {
      const v = evaluateCampaign(policy, c, { targets: await store.targetFacts(db, c.id), useTargets: true })
      checks.push({ check: `feedable_inside_policy:${c.id}`, ok: v.ok, detail: v.code || 'ok' })
      if (!v.ok) return { ok: false, code: `FEEDABLE_OUTSIDE_POLICY:${v.code}`, checks }
    }
    const sum = liveCapSum(counted)
    const ok = sum <= effectiveCeiling(policy)
    checks.push({ check: 'counted_caps_under_ceiling', ok, detail: { sum: Number.isFinite(sum) ? sum : 'unbounded', ceiling: effectiveCeiling(policy) } })
    return ok ? { ok: true, code: null, checks } : { ok: false, code: 'ABOVE_DAILY_CEILING', checks }
  }

  const campaignId = approval.target?.campaign_id
  const campaign = await store.campaignRow(db, campaignId)
  if (!campaign) return { ok: false, code: 'CAMPAIGN_NOT_FOUND', checks }
  const status = low(campaign.status)
  const isLive = LIVE_STATUSES.includes(status)
  const stopC = emergencyStopCode(controls, campaign)
  if (stopC) return { ok: false, code: stopC, checks: [...checks, { check: 'no_campaign_emergency_stop', ok: false }], stop: true }

  if (cap === AUTOPILOT_CAPABILITIES.launch) {
    if (!LAUNCHABLE_STATUSES.includes(status)) return { ok: false, code: 'CAMPAIGN_NOT_LAUNCHABLE', checks }
    // a scheduled ('at') launch is activated later by the scheduled worker WITHOUT the launch authority or the live flags
    // (auto_queue is set on the 'now' path only: the queue plan blocks auto_queue_disabled_without_operator_action at the
    // due time), so the policy never approves one; the requester asks for 'now' when it should begin
    const startMode = low(approval.intended_change?.start?.mode)
    checks.push({ check: 'start_now', ok: startMode === 'now', detail: startMode || null })
    if (startMode !== 'now') return { ok: false, code: 'START_AT_NOT_SUPPORTED', checks }
    // what the requester must supply first (cap, strategy, size, window): the Composer launch would refuse it anyway
    const defect = launchRequestDefect(campaign)
    checks.push({ check: 'launch_request_complete', ok: !defect, ...(defect ? { detail: defect.defects } : {}) })
    if (defect) return { ok: false, code: defect.code, checks }
    const v = evaluateCampaign(policy, campaign, { targets: await store.targetFacts(db, campaign.id), useTargets: true })
    checks.push(...v.checks)
    if (!v.ok) return { ok: false, code: v.code, checks }
    const c = launchCeilingVerdict(policy, campaign, counted)
    const occ = c.ok ? null : ceilingOccupancy(policy, counted, campaign)
    checks.push({ check: 'daily_ceiling', ok: c.ok, detail: { total: Number.isFinite(c.total) ? c.total : 'unbounded', ceiling: c.ceiling ?? effectiveCeiling(policy), ...(occ ? { used: occ.used, room: occ.room, occupied_by: occ.occupied_by.map((o) => ({ campaign_id: o.campaign_id, status: o.status, daily_cap: o.daily_cap })) } : {}) } })
    if (!c.ok) return { ok: false, code: c.code, checks }
    // the Composer launch REBUILDS the targets: the rebuilt audience is re-checked inside the launch, before activation
    checks.push({ check: 'rebuilt_audience_rechecked_in_launch', ok: true })
    return { ok: true, code: null, checks, ctx_extra: { autopilot: Object.freeze({ authority, audienceGuard: guard }) } }
  }

  if (cap === AUTOPILOT_CAPABILITIES.build_targets) {
    if (!BUILDABLE_STATUSES.includes(status)) return { ok: false, code: 'CAMPAIGN_NOT_BUILDABLE', checks }
    // a draft / built campaign never sends from a build (the launch re-checks its rebuilt audience). A RUNNING campaign
    // feeds what is built: its filters must guarantee the audience now, and the built rows are re-checked at once.
    const v = isLive ? evaluateCampaign(policy, campaign, { useTargets: false }) : evaluateCampaign({ ...policy, allowed_markets: ['*'], min_acquisition_score: null }, campaign)
    checks.push(...v.checks, { check: 'audience_basis', ok: true, detail: isLive ? 'filters now + built rows re-checked (pause if outside)' : 'deferred to the launch re-check' })
    if (!v.ok) return { ok: false, code: v.code, checks }
    return { ok: true, code: null, checks, ctx_extra: isLive ? { autopilot: Object.freeze({ authority, audienceGuard: guard }) } : { autopilot: Object.freeze({ authority }) } }
  }

  if (cap === AUTOPILOT_CAPABILITIES.throughput) {
    if (['archived', 'completed', 'cancelled', 'paused'].includes(status)) return { ok: false, code: 'CAMPAIGN_NOT_ADJUSTABLE_BY_POLICY', checks }
    // a draft / built campaign never sends from a throughput or size change (its launch re-checks the audience, as a
    // draft's build does); a running one must be inside the policy now
    const v = LAUNCHABLE_STATUSES.includes(status)
      ? evaluateCampaign({ ...policy, allowed_markets: ['*'], min_acquisition_score: null }, campaign)
      : evaluateCampaign(policy, campaign, { targets: await store.targetFacts(db, campaign.id), useTargets: true })
    checks.push(...v.checks)
    if (!v.ok) return { ok: false, code: v.code, checks }
    const since = new Date(now - 86_400_000).toISOString()
    const [audit, executed] = await Promise.all([
      store.recentAudit(db, { campaignId: campaign.id, action: 'throughput', sinceIso: since }),
      capStore.listApprovals(orgId, { states: ['executed'], capability_ids: [AUTOPILOT_CAPABILITIES.throughput], limit: 200 }),
    ])
    const baseline = conservativeBaseline(baselineFromApprovals(executed, campaign.id, now), baselineFromAudit(audit, now))
    const clamp = clampThroughput(policy, { campaign, requested: approval.intended_change?.changes || {}, liveCampaigns: counted, baselineDailyCap: baseline })
    checks.push({ check: 'throughput_clamp', ok: clamp.ok, detail: clamp.ok ? { daily_cap: clamp.daily_cap ?? null, send_interval_seconds: clamp.send_interval_seconds ?? null, baseline, clamped: clamp.clamped, reasons: clamp.reasons } : clamp.code })
    if (!clamp.ok) return { ok: false, code: clamp.code, checks }
    const throughput = {}
    if (clamp.daily_cap !== undefined) throughput.daily_cap = clamp.daily_cap
    if (clamp.send_interval_seconds !== undefined) throughput.send_interval_seconds = clamp.send_interval_seconds
    if (clamp.campaign_size !== undefined) throughput.campaign_size = clamp.campaign_size
    if (clamp.total_cap !== undefined) throughput.total_cap = clamp.total_cap
    for (const k of ['contact_window_start', 'contact_window_end']) if (clamp[k] !== undefined) throughput[k] = clamp[k]
    return { ok: true, code: null, checks, ctx_extra: { autopilot: Object.freeze({ authority, throughput: Object.freeze(throughput), clamped: clamp.clamped, reasons: clamp.reasons }) } }
  }
  if (cap === AUTOPILOT_CAPABILITIES.pause) {
    // retire a campaign that is not sending (frees the ceiling a dead campaign holds); never an excluded one
    const v = pauseVerdict(policy, campaign, typeof store.sendingFacts === 'function' ? await store.sendingFacts(db, campaign.id) : null)
    checks.push(...v.checks)
    if (!v.ok) return { ok: false, code: v.code, checks }
    return { ok: true, code: null, checks, ctx_extra: { autopilot: Object.freeze({ authority }) } }
  }
  return { ok: false, code: 'CAPABILITY_NOT_AUTOPILOT', checks }
}

/**
 * @param {{ db, approvals, capStore, orgId: string, now?: () => number, store?, setSystemValues, log?, holder? }} deps
 *   approvals  createCapabilityApprovals(...) (decideByPolicy)   capStore  the capability store (listApprovals)
 */
export async function runCampaignAutopilot({ db, approvals, capStore, orgId, now = () => Date.now(), store = defaultStore, setSystemValues, log = null, holder = `autopilot:${process.pid}:${Math.random().toString(36).slice(2, 10)}` }) {
  if (!(await store.tryLease(db, holder, LEASE_SECONDS))) return { ok: true, decided: 0, skipped: 'RUN_IN_PROGRESS' }
  try {
    return await runLeased({ db, approvals, capStore, orgId, now, store, setSystemValues, log, holder })
  } finally {
    await store.releaseLease(db, holder)
  }
}

export const LEASE_SECONDS = 240

async function runLeased({ db, approvals, capStore, orgId, now, store, setSystemValues, log, holder }) {
  const t = now()
  const policy = await store.loadLatestPolicy(db, orgId)
  const ps = policyState(policy, t)
  if (!ps.active) {
    // a policy that EXPIRED naturally loses its grants here (a disabled one already lost them when the owner turned it off)
    if (ps.code === 'POLICY_EXPIRED' && policy && typeof store.syncGrants === 'function') {
      const g = await store.syncGrants(db, orgId).catch(() => null)
      if (g?.ok && (g.revoked || []).length) await store.appendAudit(db, { actor: `policy:${policy.id}`, policy_id: policy.id, action: 'grants_synced', outcome: 'synced', code: 'POLICY_EXPIRED', after: { revoked: g.revoked } })
    }
    return { ok: true, decided: 0, skipped: ps.code }
  }
  const pending = (await capStore.listApprovals(orgId, { states: ['pending'], capability_ids: [...AUTOPILOT_CAPABILITY_IDS], limit: 200 }))
    .filter((a) => AUTOPILOT_CAPABILITY_IDS.includes(a.capability_id) && Date.parse(a.expires_at) > t)
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))
  if (!pending.length) return { ok: true, decided: 0, pending: 0, policy_id: policy.id }
  // every recent autopilot approval (any state) and when each was first judged human_required: the serialization rule
  const recent = await capStore.listApprovals(orgId, { states: null, capability_ids: [...AUTOPILOT_CAPABILITY_IDS], limit: 200 })
  const ids = [...new Set([...pending, ...recent].map((a) => a.approval_id))]
  const priorAudit = await store.recentAudit(db, { approvalIds: ids, limit: 1000 })
  const seen = new Set(priorAudit.filter((r) => ['human_required', 'skipped_stop'].includes(r.outcome)).map((r) => `${r.approval_id}|${r.outcome}|${r.code}`))
  const humanAt = new Map()
  for (const r of priorAudit) {
    if (r.outcome !== 'human_required') continue
    const at = Date.parse(r.at)
    if (Number.isFinite(at) && !(humanAt.get(r.approval_id) <= at)) humanAt.set(r.approval_id, at)
  }
  const authority = { policy_id: policy.id, granted_by: policy.granted_by, actor_id: AUTOPILOT_ACTOR_ID }
  const ownSpec = autoEnqueueSpec({ setSystemValues, readControls: () => store.readControls(db) })
  const results = []
  let auditFailures = 0
  const audit = async (row) => { const r = await store.appendAudit(db, { actor: row.actor || `policy:${policy.id}`, policy_id: policy.id, ...row }); if (!r.ok) auditFailures += 1; return r.ok }

  // an execution changes its campaign: a request of that campaign judged earlier in this run (left for a human) is judged
  // again at once, so one that drifted ends now (cancelled STATE_DRIFTED) instead of on the next run
  const queue = [...pending]
  const waitingHere = new Map() // campaign_id → approvals of it left pending earlier in this run
  const requeued = new Set()
  for (let qi = 0; qi < queue.length; qi += 1) {
    const a = queue[qi]
    const action = ACTION_OF[a.capability_id]
    // the lease is renewed before EVERY decision; a lost lease ends the run (another run may hold it now)
    if (!(await store.tryLease(db, holder, LEASE_SECONDS))) { results.push({ approval_id: a.approval_id, action, outcome: 'not_decided', code: 'LEASE_LOST' }); return finish({ lease_lost: true }) }
    // fail closed: once an audit write failed in this run, nothing more is decided (an unrecorded decision is not made)
    if (auditFailures) { results.push({ approval_id: a.approval_id, action, outcome: 'not_decided', code: 'AUDIT_WRITE_FAILED' }); continue }
    const campaignId = a.target?.campaign_id || null
    // fresh per approval: the stops and the filing intent
    const controls = await store.readControls(db)
    const origin = await store.requestOrigin(db, a.approval_id)
    const requester = origin?.agent_id || requesterOf(a)
    // serialization: a verified, allowed agent's request filed while another autopilot request of this campaign was live
    // (and not waiting for a human) can never be decided against the state it was filed on: cancelled, audited
    const verifiedAgent = Boolean(origin) && low(origin.state) === 'succeeded' && origin.action === ACTION_OF_CAPABILITY[a.capability_id] && low(origin.agent_id) === requesterOf(a) && agentAllowed(policy, origin.agent_id)
    const blocker = verifiedAgent && campaignId ? blockingRequest(a, recent, humanAt, t) : null
    if (blocker) {
      const c = await approvals.cancelByPolicy({ org_id: orgId, approval_id: a.approval_id, authority, code: blocker.code, detail: { blocked_by_approval_id: blocker.approval_id, blocked_by_action: blocker.action } })
      if (c.state === 'cancelled') {
        await audit({ actor: `agent:${requester}`, action, outcome: 'skipped_policy', code: blocker.code, campaign_id: campaignId, approval_id: a.approval_id,
          checks: { requester, decided_by: AUTOPILOT_ACTOR_ID, grantor: policy.granted_by, approval_state: 'cancelled', blocked_by: blocker.approval_id, blocked_by_action: blocker.action } })
        results.push({ approval_id: a.approval_id, action, outcome: 'cancelled', code: blocker.code })
      } else results.push({ approval_id: a.approval_id, action, outcome: 'not_decided', code: c.code || null })
      continue
    }
    let verdict = null
    const before = campaignId ? pickCampaign(await store.campaignRow(db, campaignId).catch(() => null)) : { queue_auto_enqueue_enabled: controls.queue_auto_enqueue_enabled ?? null }
    const out = await approvals.decideByPolicy({
      org_id: orgId, approval_id: a.approval_id, authority,
      spec: a.capability_id === AUTOPILOT_CAPABILITIES.auto_enqueue ? ownSpec : null,
      judge: async (approval) => { verdict = await judgeApproval({ approval, origin, policy, controls, store, db, capStore, orgId, now: t, renew: () => store.tryLease(db, holder, LEASE_SECONDS) }); return verdict },
    })
    const checks = out.checks || verdict?.checks || null
    if (out.human_required) {
      const outcome = verdict?.stop ? 'skipped_stop' : 'human_required'
      const key = `${a.approval_id}|${outcome}|${out.code}`
      if (!seen.has(key)) { seen.add(key); await audit({ actor: requester ? `agent:${requester}` : 'unknown', action, outcome, code: out.code, campaign_id: campaignId, approval_id: a.approval_id, before, checks }) }
      results.push({ approval_id: a.approval_id, action, outcome, code: out.code })
      if (campaignId && !requeued.has(a.approval_id)) waitingHere.set(campaignId, [...(waitingHere.get(campaignId) || []), a])
      continue
    }
    if (out.state === 'cancelled' || out.state === 'refused_drift') {
      // the truthful record: before = the state the request was BOUND to (when its filer recorded it), after = the state
      // now, and exactly which fields differ
      const drifted = out.state === 'refused_drift' || out.code === 'STATE_DRIFTED'
      await audit({ action, outcome: drifted ? 'refused_drift' : 'skipped_policy', code: out.code || null, campaign_id: campaignId, approval_id: a.approval_id,
        before: out.bound_snapshot || { bound_snapshot: 'not_recorded', snapshot_hash_prefix: String(a.snapshot_hash || '').slice(0, 12) },
        after: out.current_snapshot || null,
        checks: { requester, decided_by: AUTOPILOT_ACTOR_ID, grantor: policy.granted_by, approval_state: out.state, changed_fields: out.changed_fields ?? null, ...(out.judged ? { judged: out.judged } : {}), checks } })
      results.push({ approval_id: a.approval_id, action, outcome: out.state, code: out.code || null })
      continue
    }
    if (out.state === 'executed' || out.state === 'failed') {
      const after = campaignId ? pickCampaign(await store.campaignRow(db, campaignId).catch(() => null)) : { queue_auto_enqueue_enabled: (await store.readControls(db).catch(() => ({}))).queue_auto_enqueue_enabled ?? null }
      await audit({ action, outcome: out.state, code: out.execution_result?.code || out.code || null, campaign_id: campaignId, approval_id: a.approval_id, before, after,
        checks: { requester, decided_by: AUTOPILOT_ACTOR_ID, grantor: policy.granted_by, checks, execution: out.execution_result || null } })
      results.push({ approval_id: a.approval_id, action, outcome: out.state, code: out.execution_result?.code || out.code || null })
      if (campaignId && out.state === 'executed') {
        for (const w of waitingHere.get(campaignId) || []) if (!requeued.has(w.approval_id)) { requeued.add(w.approval_id); queue.push(w) }
        waitingHere.delete(campaignId)
      }
      continue
    }
    // not decided (expired, already claimed, unreadable state, actor not registered …): reported, never retried blindly
    results.push({ approval_id: a.approval_id, action, outcome: 'not_decided', code: out.code || null })
  }
  return finish()

  function finish(extra = {}) {
    try { log?.info?.('campaign_autopilot.run', { policy_id: policy.id, pending: pending.length, rejudged: requeued.size, results: results.length, audit_failures: auditFailures, ...extra }) } catch { /* logging never fails a run */ }
    return { ok: auditFailures === 0 && !extra.lease_lost, policy_id: policy.id, pending: pending.length, decided: results.filter((r) => ['executed', 'failed', 'refused_drift', 'cancelled'].includes(r.outcome)).length, results, audit_failures: auditFailures, ...extra }
  }
}

/** Production wiring (lazy: the capability plane's pg store + the domain services; service-role Supabase). */
export async function runCampaignAutopilotProduction(env = process.env) {
  const [{ supabase }, { createCapabilityApprovals }, { createPgCapabilityStore }, { createDomainServices, loadProductionDeps }, { createDecisionRegistry }, idx, sc, brake] = await Promise.all([
    import('@/lib/supabase/client.js'),
    import('@/lib/agent/capabilities/approvals.js'),
    import('@/lib/agent/capabilities/stores.js'),
    import('@/lib/agent/capabilities/services.js'),
    import('@/lib/agent/capabilities/decision-registry.js'),
    import('@/lib/agent/capabilities/index.js'),
    import('@/lib/system-control.js'),
    import('@/lib/domain/queue/operator-brake-authority.js'),
  ])
  const { getAgentPgPool } = await loadProductionDeps()
  const capStore = createPgCapabilityStore({ pool: getAgentPgPool(env) })
  const approvals = createCapabilityApprovals({ store: capStore, registry: createDecisionRegistry(idx.FIRST_CAPABILITIES), services: createDomainServices() })
  // the feeder switch is operator-owned: written with OPERATOR authority ONLY on the owner's standing policy, ON only
  const setSystemValues = (pairs, { context }) => sc.setSystemValues(pairs, { authority: brake.SYSTEM_CONTROL_AUTHORITIES.OPERATOR, context })
  return runCampaignAutopilot({ db: supabase, approvals, capStore, orgId: idx.DEFAULT_ORG_ID, setSystemValues })
}
