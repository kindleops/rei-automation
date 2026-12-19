// CAMPAIGN AUTOPILOT: the database reads and writes (service-role Supabase client). Every read fails CLOSED: an error
// becomes a thrown READ_FAILED (the runner then decides nothing) or an explicit "unknown" the pure rules treat as
// outside the policy. Nothing here decides anything; campaign-autopilot-policy.js holds the rules.
import { LIVE_STATUSES, STOP_KEYS } from './campaign-autopilot-policy.js'

export const POLICY_TABLE = 'campaign_autopilot_policy'
export const AUDIT_TABLE = 'campaign_autopilot_audit'
export const TARGET_EVIDENCE_LIMIT = 5000
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const fail = (what, error) => Object.assign(new Error(`${what} read failed`), { code: 'READ_FAILED', what, cause_message: String(error?.message || error || '').slice(0, 200) })

/** The policy in force = the latest row of the org (null when none). */
export async function loadLatestPolicy(db, orgId) {
  const r = await db.from(POLICY_TABLE).select('*').eq('org_id', orgId).order('created_at', { ascending: false }).limit(1)
  if (r?.error) throw fail('policy', r.error)
  return (r?.data || [])[0] || null
}

export async function insertPolicy(db, row) {
  const r = await db.from(POLICY_TABLE).insert(row).select('*').single()
  if (r?.error) return { ok: false, error: String(r.error.message || r.error.code || 'insert_failed').slice(0, 200) }
  return { ok: true, row: r.data }
}

/** Append one audit row. Never throws: an audit failure is reported back (the caller counts it). */
export async function appendAudit(db, row) {
  try {
    const safe = { ...row }
    for (const k of ['before', 'after']) if (safe[k] != null && JSON.stringify(safe[k]).length > 3900) safe[k] = { truncated: true }
    if (safe.checks != null && JSON.stringify(safe.checks).length > 7900) safe.checks = { truncated: true }
    const r = await db.from(AUDIT_TABLE).insert(safe)
    return r?.error ? { ok: false, error: String(r.error.message || 'audit_failed').slice(0, 200) } : { ok: true }
  } catch (e) {
    return { ok: false, error: String(e?.message || e).slice(0, 200) }
  }
}

export async function recentAudit(db, { approvalIds = [], campaignId = null, action = null, sinceIso = null, limit = 200 } = {}) {
  let q = db.from(AUDIT_TABLE).select('*')
  if (approvalIds.length) q = q.in('approval_id', approvalIds)
  if (campaignId) q = q.eq('campaign_id', campaignId)
  if (action) q = q.eq('action', action)
  if (sinceIso) q = q.gte('at', sinceIso)
  const r = await q.order('at', { ascending: false }).limit(limit)
  if (r?.error) throw fail('audit', r.error)
  return r?.data || []
}

/** The stop posture: { key: value } for every stop key + queue_auto_enqueue_enabled. */
export async function readControls(db) {
  const keys = [...STOP_KEYS, 'queue_auto_enqueue_enabled']
  const r = await db.from('system_control').select('key,value').in('key', keys)
  if (r?.error) throw fail('system_control', r.error)
  return Object.fromEntries((r?.data || []).map((x) => [x.key, x.value]))
}

export async function campaignRow(db, id) {
  if (!UUID_RE.test(String(id || ''))) return null
  const r = await db.from('campaigns').select('*').eq('id', String(id)).limit(1)
  if (r?.error) throw fail('campaign', r.error)
  return (r?.data || [])[0] || null
}

/** The campaigns the feeder feeds: live status + auto-queue on. */
export async function liveCampaigns(db) {
  const r = await db.from('campaigns').select('id,name,status,market,daily_cap,send_interval_seconds,auto_queue_enabled,emergency_stop_at,metadata').in('status', [...LIVE_STATUSES]).eq('auto_queue_enabled', true)
  if (r?.error) throw fail('live_campaigns', r.error)
  return r?.data || []
}

/**
 * The target facts that may stand as audience evidence: { total, markets, null_market, min_score, null_score }.
 * More rows than TARGET_EVIDENCE_LIMIT ⇒ { total, incomplete: true } (not evidence; fail closed).
 */
export async function targetFacts(db, campaignId) {
  const r = await db.from('campaign_targets').select('market,priority_score', { count: 'exact' }).eq('campaign_id', campaignId).range(0, TARGET_EVIDENCE_LIMIT - 1)
  if (r?.error) throw fail('campaign_targets', r.error)
  const rows = r?.data || []
  const total = Number.isFinite(r?.count) ? r.count : rows.length
  if (total > rows.length) return { total, incomplete: true, markets: [], null_market: 1, min_score: null, null_score: 1 }
  const markets = new Set(); let nullMarket = 0; let nullScore = 0; let min = null
  for (const t of rows) {
    const m = String(t.market ?? '').trim()
    if (m) markets.add(m); else nullMarket += 1
    const s = t.priority_score === null || t.priority_score === undefined || t.priority_score === '' ? null : Number(t.priority_score)
    if (s === null || !Number.isFinite(s)) nullScore += 1
    else if (min === null || s < min) min = s
  }
  return { total, markets: [...markets], null_market: nullMarket, min_score: min, null_score: nullScore }
}

/** The owner-policy grant sync (the definer function; service_role only). */
export async function syncGrants(db) {
  const r = await db.rpc('campaign_autopilot_sync_grants', {})
  if (r?.error) return { ok: false, code: 'GRANT_SYNC_FAILED', error: String(r.error.message || r.error.code || '').slice(0, 200) }
  return r?.data || { ok: false, code: 'GRANT_SYNC_EMPTY' }
}

/** The owner screen's read: policy, recent audit, the live campaigns and their summed caps. */
export async function ownerOverview(db, orgId) {
  const [policy, audit, live, controls] = await Promise.all([loadLatestPolicy(db, orgId), recentAudit(db, { limit: 25 }), liveCampaigns(db), readControls(db).catch(() => null)])
  return { policy, audit, live, controls }
}
