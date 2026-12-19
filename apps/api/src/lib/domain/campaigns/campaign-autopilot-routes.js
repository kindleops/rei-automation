// CAMPAIGN AUTOPILOT: the OWNER's screen (one page, phone-friendly) behind three handlers.
//
//   GET  /api/cockpit/campaign-autopilot           the policy in force, its state, the live campaigns and their summed caps,
//                                                  the recent autopilot audit, suggested values for a first policy
//   PUT  /api/cockpit/campaign-autopilot           save a NEW policy version (the owner's form)        → grant sync + audit
//   POST /api/cockpit/campaign-autopilot/disable   ONE TAP: a new version with enabled = false → the four autopilot request
//                                                  grants are revoked (sync) → { feeder_off: true } also turns the
//                                                  campaign feeder off (the owner's own act) → audit
//
// Order on every request: (1) the dashboard mutation auth (ensureMutationAuth, the Worker-attached secret / session
// cookie) (2) a NAMED, verified Supabase session on the operator allowlist (security/agent-auth.js) (3) membership
// role OWNER in the org (agent.operator_membership). An operator who is not the owner reads nothing here and changes
// nothing; no agent, service or model identity can reach it. The policy row's trigger re-checks the owner in the database.
import { normalizePolicyInput, policyState, liveCapSum, effectiveCeiling, AUTOPILOT_HARD_DAILY_LIMIT, AUTOPILOT_STRATEGIES, NEVER_AUTOPILOT_CAMPAIGN_IDS } from './campaign-autopilot-policy.js'
import * as defaultStore from './campaign-autopilot-store.js'

export const VACANT_HOME_CAMPAIGN_ID = NEVER_AUTOPILOT_CAMPAIGN_IDS[0]

function json(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers } })
}
async function body(request) { try { return await request.json() } catch { return {} } }

/** Values the form starts from when there is no policy yet (the owner reviews and saves; nothing is in force until then). */
export function suggestedPolicy(now = Date.now()) {
  return {
    enabled: false,
    allowed_agents: ['agt_cyrus'],
    allowed_markets: ['*'],
    allowed_strategies: ['ownership_check'],
    min_acquisition_score: null,
    excluded_campaign_ids: [VACANT_HOME_CAMPAIGN_ID],
    excluded_flags: ['vacant'],
    daily_ceiling: 2500,
    max_daily_step_up: null,
    allow_auto_enqueue: true,
    expires_at: new Date(now + 30 * 86_400_000).toISOString(),
    note: null,
  }
}

/**
 * deps: { auth(request) → { ok, response? }, identity: { authenticate(request) → { ok, identity, status?, code? } },
 *         membership(org_id, user_id) → { role } | null, db, orgId, now?, store? }
 */
async function owner(request, deps) {
  const a = deps.auth(request)
  if (!a?.ok) return { response: a?.response || json({ ok: false, error: 'unauthorized' }, 401, deps.headers) }
  const who = await deps.identity.authenticate(request)
  if (!who?.ok) return { response: json({ ok: false, error: who?.code || 'SESSION_REQUIRED' }, who?.status || 401, deps.headers) }
  const m = await deps.membership(deps.orgId, who.identity.user_id)
  if (!m || m.role !== 'owner') return { response: json({ ok: false, error: 'OWNER_ONLY', message: 'Only the owner sets the campaign autopilot.' }, 403, deps.headers) }
  return { user_id: who.identity.user_id }
}

async function overview(deps) {
  const store = deps.store || defaultStore
  const now = (deps.now || Date.now)()
  const o = await store.ownerOverview(deps.db, deps.orgId)
  const state = policyState(o.policy, now)
  const sum = liveCapSum(o.live)
  return {
    ok: true,
    policy: o.policy,
    state: { active: state.active, code: state.code },
    suggested: o.policy ? null : suggestedPolicy(now),
    limits: { hard_daily_limit: AUTOPILOT_HARD_DAILY_LIMIT, strategies: AUTOPILOT_STRATEGIES, never_autopilot_campaign_ids: NEVER_AUTOPILOT_CAMPAIGN_IDS },
    live: { campaigns: o.live.map((c) => ({ campaign_id: c.id, name: String(c.name || '').slice(0, 80), status: c.status, daily_cap: c.daily_cap ?? null, send_interval_seconds: c.send_interval_seconds ?? null })),
      daily_cap_sum: Number.isFinite(sum) ? sum : null, ceiling: o.policy ? effectiveCeiling(o.policy) : null },
    feeder_on: o.controls ? String(o.controls.queue_auto_enqueue_enabled || '').toLowerCase() === 'true' : null,
    audit: o.audit.map((r) => ({ at: r.at, actor: r.actor, action: r.action, outcome: r.outcome, code: r.code, campaign_id: r.campaign_id, approval_id: r.approval_id, before: r.before, after: r.after })),
  }
}

export async function handleAutopilotGet(request, deps) {
  const o = await owner(request, deps)
  if (o.response) return o.response
  try { return json(await overview(deps), 200, deps.headers) } catch (e) { return json({ ok: false, error: e?.code || 'READ_FAILED' }, 503, deps.headers) }
}

export async function handleAutopilotSave(request, deps) {
  const o = await owner(request, deps)
  if (o.response) return o.response
  const store = deps.store || defaultStore
  const now = (deps.now || Date.now)()
  const v = normalizePolicyInput(await body(request), { now })
  if (!v.ok) return json({ ok: false, error: 'POLICY_INVALID', errors: v.errors }, 422, deps.headers)
  const before = await store.loadLatestPolicy(deps.db, deps.orgId).catch(() => null)
  const ins = await store.insertPolicy(deps.db, { ...v.row, org_id: deps.orgId, granted_by: o.user_id })
  if (!ins.ok) return json({ ok: false, error: 'POLICY_SAVE_FAILED' }, 500, deps.headers)
  const grants = await store.syncGrants(deps.db, deps.orgId)
  await store.appendAudit(deps.db, { actor: `owner:${o.user_id}`, policy_id: ins.row.id, action: 'policy_saved', outcome: 'saved', code: ins.row.enabled ? 'ENABLED' : 'SAVED_DISABLED', before: before ? policyDigest(before) : null, after: policyDigest(ins.row) })
  await store.appendAudit(deps.db, { actor: `owner:${o.user_id}`, policy_id: ins.row.id, action: 'grants_synced', outcome: grants?.ok ? 'synced' : 'error', code: grants?.ok ? null : String(grants?.code || 'GRANT_SYNC_FAILED').slice(0, 80), after: grants?.ok ? { minted: grants.minted, revoked: grants.revoked, unregistered: grants.unregistered } : null })
  return json({ ...(await overview(deps)), grants }, 200, deps.headers)
}

export async function handleAutopilotDisable(request, deps) {
  const o = await owner(request, deps)
  if (o.response) return o.response
  const store = deps.store || defaultStore
  const now = (deps.now || Date.now)()
  const b = await body(request)
  const cur = await store.loadLatestPolicy(deps.db, deps.orgId).catch(() => null)
  let policyId = cur?.id || null
  if (cur && cur.enabled === true) {
    const exp = Date.parse(cur.expires_at) > now + 60_000 ? cur.expires_at : new Date(now + 86_400_000).toISOString()
    const { id, seq, created_at, granted_by, ...rest } = cur
    void id; void seq; void created_at; void granted_by
    const ins = await store.insertPolicy(deps.db, { ...rest, enabled: false, expires_at: exp, org_id: deps.orgId, granted_by: o.user_id, note: 'disabled by the owner (one tap)' })
    if (!ins.ok) return json({ ok: false, error: 'POLICY_DISABLE_FAILED' }, 500, deps.headers)
    policyId = ins.row.id
    await store.appendAudit(deps.db, { actor: `owner:${o.user_id}`, policy_id: policyId, action: 'policy_disabled', outcome: 'saved', code: 'DISABLED', before: policyDigest(cur), after: policyDigest(ins.row) })
  }
  // off means off: the agents lose the four autopilot request grants (a disabled policy keeps none)
  const grants = cur ? await store.syncGrants(deps.db, deps.orgId) : null
  if (cur) await store.appendAudit(deps.db, { actor: `owner:${o.user_id}`, policy_id: policyId, action: 'grants_synced', outcome: grants?.ok ? 'synced' : 'error', code: grants?.ok ? null : String(grants?.code || 'GRANT_SYNC_FAILED').slice(0, 80), after: grants?.ok ? { revoked: grants.revoked } : null })
  // optional, the owner's own act: the campaign feeder off too (an operator control write, never by the autopilot)
  let feeder = null
  if (b?.feeder_off === true) {
    const r = typeof deps.setSystemValues === 'function' ? await deps.setSystemValues({ queue_auto_enqueue_enabled: 'false' }, { context: `campaign_autopilot_off:owner:${o.user_id}` }) : null
    feeder = r?.ok && !(r.blocked_keys || []).length ? 'off' : 'not_changed'
    await store.appendAudit(deps.db, { actor: `owner:${o.user_id}`, policy_id: policyId, action: 'policy_disabled', outcome: feeder === 'off' ? 'saved' : 'error', code: feeder === 'off' ? 'FEEDER_OFF' : 'FEEDER_OFF_FAILED', after: { queue_auto_enqueue_enabled: feeder === 'off' ? 'false' : null } })
  }
  return json({ ok: true, disabled: true, already: cur?.enabled === true ? null : cur ? 'disabled' : 'no_policy', policy_id: policyId, grants_revoked: grants?.revoked || [], feeder }, 200, deps.headers)
}

function policyDigest(p) {
  return { id: p.id, enabled: p.enabled, allowed_agents: p.allowed_agents, allowed_markets: p.allowed_markets, allowed_strategies: p.allowed_strategies, min_acquisition_score: p.min_acquisition_score,
    excluded_campaign_ids: p.excluded_campaign_ids, excluded_flags: p.excluded_flags, daily_ceiling: p.daily_ceiling, max_daily_step_up: p.max_daily_step_up, allow_auto_enqueue: p.allow_auto_enqueue, expires_at: p.expires_at }
}

/** Production deps (lazy): dashboard auth, the named-user verifier, the capability store's membership read, service-role db. */
export async function productionDeps({ auth, headers = {}, env = process.env }) {
  const [{ supabase }, { createAgentIdentityProvider }, { createPgCapabilityStore }, { loadProductionDeps }, { DEFAULT_ORG_ID }, sc, brake] = await Promise.all([
    import('@/lib/supabase/client.js'),
    import('@/lib/agent/security/agent-auth.js'),
    import('@/lib/agent/capabilities/stores.js'),
    import('@/lib/agent/capabilities/services.js'),
    import('@/lib/agent/capabilities/index.js'),
    import('@/lib/system-control.js'),
    import('@/lib/domain/queue/operator-brake-authority.js'),
  ])
  const { getAgentPgPool } = await loadProductionDeps()
  const capStore = createPgCapabilityStore({ pool: getAgentPgPool(env) })
  // the feeder-off on one tap is the OWNER's control act through the operator control seam
  const setSystemValues = (pairs, { context }) => sc.setSystemValues(pairs, { authority: brake.SYSTEM_CONTROL_AUTHORITIES.OPERATOR, context })
  return { auth, headers, db: supabase, orgId: DEFAULT_ORG_ID, identity: createAgentIdentityProvider({ env }), membership: (org, user) => capStore.membership(org, user), setSystemValues }
}
