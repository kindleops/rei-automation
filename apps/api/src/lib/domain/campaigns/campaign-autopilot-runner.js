// CAMPAIGN AUTOPILOT RUNNER: the owner's standing policy decides the agents' pending campaign requests.
//
// Every 5 minutes (Cloudflare CAMPAIGN_AUTOPILOT → POST /api/internal/campaigns/autopilot, internal secret):
//   1  the policy in force (latest owner row): absent / disabled / expired ⇒ nothing is decided (requests stay pending
//      for a named operator: the normal human approval)
//   2  LeadCommand's emergency stops (global send shutdown, queue emergency stop, execution / processor posture, runner
//      and outbound switches) ⇒ nothing is decided while any is set; the policy never clears or overrides one
//   3  every PENDING approval of an autopilot capability, oldest first:
//        requester = the intent's own agent (stamped by the gateway's definer), must be an allowed agent
//        judge (fresh reads): the campaign inside the policy (not excluded, no excluded flag, allowed strategy, market,
//        acquisition score, no campaign stop), the daily ceiling, the throughput clamp, the auto-enqueue preconditions
//        inside ⇒ approvals.decideByPolicy: drift re-check, single claim, the SAME executeApproved a human approval runs
//        (Composer launch / buildCampaignTargets / updateCampaign: every existing check), the real outcome recorded
//        outside ⇒ left pending for a human, audited once (human_required + the failing check)
//   4  every decision / execution / refusal is audited (public.campaign_autopilot_audit: who, policy id, before / after,
//      the checks that ran)
import {
  AUTOPILOT_CAPABILITIES, AUTOPILOT_CAPABILITY_IDS, LAUNCHABLE_STATUSES, BUILDABLE_STATUSES, LIVE_STATUSES,
  policyState, emergencyStopCode, evaluateCampaign, launchCeilingVerdict, clampThroughput, baselineFromAudit,
  liveCapSum, effectiveCeiling, requesterOf, agentAllowed,
} from './campaign-autopilot-policy.js'
import * as defaultStore from './campaign-autopilot-store.js'

const low = (v) => String(v ?? '').trim().toLowerCase()
const ACTION_OF = Object.freeze({
  [AUTOPILOT_CAPABILITIES.launch]: 'launch',
  [AUTOPILOT_CAPABILITIES.build_targets]: 'build_targets',
  [AUTOPILOT_CAPABILITIES.throughput]: 'throughput',
  [AUTOPILOT_CAPABILITIES.auto_enqueue]: 'auto_enqueue',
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
      const r = await setSystemValues({ queue_auto_enqueue_enabled: 'true' }, { operatorPolicy: true, context: `campaign_autopilot:${ctx.policy_id}` })
      if (!r?.ok || (r.blocked_keys || []).length) return { ok: false, code: 'AUTO_ENQUEUE_WRITE_FAILED' }
      return { ok: true, code: 'AUTO_ENQUEUE_ON', state: 'true' }
    },
  })
}

/**
 * The policy verdict for one pending approval (fresh reads). { ok, code, checks, ctx_extra?, campaign? }
 */
export async function judgeApproval({ approval, policy, controls, store, db, now }) {
  const cap = approval.capability_id
  const checks = []
  const agent = requesterOf(approval)
  checks.push({ check: 'requester_allowed', ok: agentAllowed(policy, agent), detail: agent || 'not_an_agent_request' })
  if (!agentAllowed(policy, agent)) return { ok: false, code: agent ? 'AGENT_NOT_ALLOWED' : 'NOT_AN_AGENT_REQUEST', checks }
  const stop = emergencyStopCode(controls)
  if (stop) return { ok: false, code: stop, checks: [...checks, { check: 'no_emergency_stop', ok: false, detail: stop }], stop: true }
  checks.push({ check: 'no_emergency_stop', ok: true })
  const live = await store.liveCampaigns(db)

  if (cap === AUTOPILOT_CAPABILITIES.auto_enqueue) {
    if (policy.allow_auto_enqueue !== true) return { ok: false, code: 'AUTO_ENQUEUE_NOT_ALLOWED', checks: [...checks, { check: 'allow_auto_enqueue', ok: false }] }
    checks.push({ check: 'allow_auto_enqueue', ok: true })
    if (!live.length) return { ok: false, code: 'NOTHING_TO_FEED', checks: [...checks, { check: 'feedable_campaigns', ok: false, detail: 0 }] }
    for (const c of live) {
      const v = evaluateCampaign(policy, c, { targets: await store.targetFacts(db, c.id), useTargets: true })
      checks.push({ check: `feedable_inside_policy:${c.id}`, ok: v.ok, detail: v.code || 'ok' })
      if (!v.ok) return { ok: false, code: `FEEDABLE_OUTSIDE_POLICY:${v.code}`, checks }
    }
    const sum = liveCapSum(live)
    const ok = sum <= effectiveCeiling(policy)
    checks.push({ check: 'live_caps_under_ceiling', ok, detail: { sum: Number.isFinite(sum) ? sum : 'unbounded', ceiling: effectiveCeiling(policy) } })
    return ok ? { ok: true, code: null, checks } : { ok: false, code: 'ABOVE_DAILY_CEILING', checks }
  }

  const campaignId = approval.target?.campaign_id
  const campaign = await store.campaignRow(db, campaignId)
  if (!campaign) return { ok: false, code: 'CAMPAIGN_NOT_FOUND', checks }
  const status = low(campaign.status)
  const isLive = LIVE_STATUSES.includes(status)
  const stopC = emergencyStopCode(controls, campaign)
  if (stopC) return { ok: false, code: stopC, checks: [...checks, { check: 'no_campaign_emergency_stop', ok: false }], stop: true, campaign }

  if (cap === AUTOPILOT_CAPABILITIES.launch) {
    if (!LAUNCHABLE_STATUSES.includes(status)) return { ok: false, code: 'CAMPAIGN_NOT_LAUNCHABLE', checks, campaign }
    const v = evaluateCampaign(policy, campaign, { targets: await store.targetFacts(db, campaign.id), useTargets: true })
    checks.push(...v.checks)
    if (!v.ok) return { ok: false, code: v.code, checks, campaign }
    const c = launchCeilingVerdict(policy, campaign, live)
    checks.push({ check: 'daily_ceiling', ok: c.ok, detail: { total: Number.isFinite(c.total) ? c.total : 'unbounded', ceiling: c.ceiling ?? effectiveCeiling(policy) } })
    return c.ok ? { ok: true, code: null, checks, campaign } : { ok: false, code: c.code, checks, campaign }
  }

  if (cap === AUTOPILOT_CAPABILITIES.build_targets) {
    if (!BUILDABLE_STATUSES.includes(status)) return { ok: false, code: 'CAMPAIGN_NOT_BUILDABLE', checks, campaign }
    // a draft / built campaign never sends from a build: the audience guardrails (market, score) are enforced at launch on
    // the built targets. A RUNNING campaign feeds what is built: its composition must guarantee them now.
    const v = isLive ? evaluateCampaign(policy, campaign, { useTargets: false }) : evaluateCampaign({ ...policy, allowed_markets: ['*'], min_acquisition_score: null }, campaign)
    checks.push(...v.checks, { check: 'audience_basis', ok: true, detail: isLive ? 'composition (running campaign)' : 'deferred to launch (not running)' })
    return v.ok ? { ok: true, code: null, checks, campaign } : { ok: false, code: v.code, checks, campaign }
  }

  if (cap === AUTOPILOT_CAPABILITIES.throughput) {
    if (['archived', 'completed', 'cancelled', 'paused'].includes(status)) return { ok: false, code: 'CAMPAIGN_NOT_ADJUSTABLE_BY_POLICY', checks, campaign }
    const v = evaluateCampaign(policy, campaign, { targets: await store.targetFacts(db, campaign.id), useTargets: true })
    checks.push(...v.checks)
    if (!v.ok) return { ok: false, code: v.code, checks, campaign }
    const audit = await store.recentAudit(db, { campaignId: campaign.id, action: 'throughput', sinceIso: new Date(now - 86_400_000).toISOString() })
    const clamp = clampThroughput(policy, { campaign, requested: approval.intended_change?.changes || {}, liveCampaigns: live, baselineDailyCap: baselineFromAudit(audit, now) })
    checks.push({ check: 'throughput_clamp', ok: clamp.ok, detail: clamp.ok ? { daily_cap: clamp.daily_cap ?? null, send_interval_seconds: clamp.send_interval_seconds ?? null, clamped: clamp.clamped, reasons: clamp.reasons } : clamp.code })
    if (!clamp.ok) return { ok: false, code: clamp.code, checks, campaign }
    const throughput = {}
    if (clamp.daily_cap !== undefined) throughput.daily_cap = clamp.daily_cap
    if (clamp.send_interval_seconds !== undefined) throughput.send_interval_seconds = clamp.send_interval_seconds
    return { ok: true, code: null, checks, campaign, ctx_extra: { autopilot: Object.freeze({ throughput: Object.freeze(throughput), clamped: clamp.clamped, reasons: clamp.reasons }) } }
  }
  return { ok: false, code: 'CAPABILITY_NOT_AUTOPILOT', checks }
}

/**
 * @param {{ db, approvals, capStore, orgId: string, now?: () => number, store?, setSystemValues, log? }} deps
 *   approvals  createCapabilityApprovals(...) (decideByPolicy)   capStore  the capability store (listApprovals)
 */
export async function runCampaignAutopilot({ db, approvals, capStore, orgId, now = () => Date.now(), store = defaultStore, setSystemValues, log = null }) {
  const t = now()
  const policy = await store.loadLatestPolicy(db, orgId)
  const ps = policyState(policy, t)
  if (!ps.active) return { ok: true, decided: 0, skipped: ps.code }
  const pending = (await capStore.listApprovals(orgId, { states: ['pending'], limit: 200 }))
    .filter((a) => AUTOPILOT_CAPABILITY_IDS.includes(a.capability_id) && Date.parse(a.expires_at) > t)
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))
  if (!pending.length) return { ok: true, decided: 0, pending: 0, policy_id: policy.id }
  const controls = await store.readControls(db)
  const seen = new Set((await store.recentAudit(db, { approvalIds: pending.map((a) => a.approval_id), limit: 500 }))
    .filter((r) => ['human_required', 'skipped_stop'].includes(r.outcome)).map((r) => `${r.approval_id}|${r.outcome}|${r.code}`))
  const authority = { policy_id: policy.id, granted_by: policy.granted_by }
  const ownSpec = autoEnqueueSpec({ setSystemValues, readControls: () => store.readControls(db) })
  const results = []
  let auditFailures = 0
  const audit = async (row) => { const r = await store.appendAudit(db, { actor: row.actor || `policy:${policy.id}`, policy_id: policy.id, ...row }); if (!r.ok) auditFailures += 1 }

  for (const a of pending) {
    const action = ACTION_OF[a.capability_id]
    const requester = requesterOf(a)
    const campaignId = a.target?.campaign_id || null
    let verdict = null
    const before = campaignId ? pickCampaign(await store.campaignRow(db, campaignId).catch(() => null)) : { queue_auto_enqueue_enabled: controls.queue_auto_enqueue_enabled ?? null }
    const out = await approvals.decideByPolicy({
      org_id: orgId, approval_id: a.approval_id, authority,
      spec: a.capability_id === AUTOPILOT_CAPABILITIES.auto_enqueue ? ownSpec : null,
      judge: async (approval) => { verdict = await judgeApproval({ approval, policy, controls, store, db, now: t }); return verdict },
    })
    const checks = out.checks || verdict?.checks || null
    if (out.human_required) {
      const outcome = verdict?.stop ? 'skipped_stop' : 'human_required'
      const key = `${a.approval_id}|${outcome}|${out.code}`
      if (!seen.has(key)) { seen.add(key); await audit({ actor: requester ? `agent:${requester}` : 'unknown', action, outcome, code: out.code, campaign_id: campaignId, approval_id: a.approval_id, before, checks }) }
      results.push({ approval_id: a.approval_id, action, outcome, code: out.code })
      continue
    }
    if (out.state === 'executed' || out.state === 'failed' || out.state === 'refused_drift') {
      const after = campaignId ? pickCampaign(await store.campaignRow(db, campaignId).catch(() => null)) : { queue_auto_enqueue_enabled: (await store.readControls(db).catch(() => ({}))).queue_auto_enqueue_enabled ?? null }
      await audit({ action, outcome: out.state, code: out.execution_result?.code || out.code || null, campaign_id: campaignId, approval_id: a.approval_id, before, after,
        checks: { requester, checks, execution: out.execution_result || null } })
      results.push({ approval_id: a.approval_id, action, outcome: out.state, code: out.execution_result?.code || out.code || null })
      continue
    }
    // not decided (expired, already claimed, unreadable state …): reported, never retried blindly within the run
    results.push({ approval_id: a.approval_id, action, outcome: 'not_decided', code: out.code || null })
  }
  try { log?.info?.('campaign_autopilot.run', { policy_id: policy.id, pending: pending.length, results: results.length, audit_failures: auditFailures }) } catch { /* logging never fails a run */ }
  return { ok: true, policy_id: policy.id, pending: pending.length, decided: results.filter((r) => ['executed', 'failed', 'refused_drift'].includes(r.outcome)).length, results, audit_failures: auditFailures }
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
