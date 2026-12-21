// CAMPAIGN AUTOPILOT: the database reads and writes (service-role Supabase client). Every read fails CLOSED: an error
// becomes a thrown READ_FAILED (the runner then decides nothing) or an explicit "unknown" the pure rules treat as
// outside the policy. Nothing here decides anything; campaign-autopilot-policy.js holds the rules.
import { STOP_KEYS, LIVE_STATUSES, countsTowardCeiling } from './campaign-autopilot-policy.js'

export const POLICY_TABLE = 'campaign_autopilot_policy'
export const AUDIT_TABLE = 'campaign_autopilot_audit'
export const TARGET_EVIDENCE_LIMIT = 5000
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const fail = (what, error) => Object.assign(new Error(`${what} read failed`), { code: 'READ_FAILED', what, cause_message: String(error?.message || error || '').slice(0, 200) })

/** The policy in force = the latest row of the org (null when none). */
export async function loadLatestPolicy(db, orgId) {
  const r = await db.from(POLICY_TABLE).select('*').eq('org_id', orgId).order('seq', { ascending: false }).limit(1)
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

/** The campaigns that count toward the ceiling and that the feeder feeds once live: auto-queue on and not draft / built /
 * paused / ended (scheduled and activating included; an unknown state counts). */
export async function liveCampaigns(db) {
  const r = await db.from('campaigns').select('id,name,status,market,daily_cap,send_interval_seconds,auto_queue_enabled,auto_send_enabled,emergency_stop_at,metadata').eq('auto_queue_enabled', true)
  if (r?.error) throw fail('live_campaigns', r.error)
  const rows = (r?.data || []).filter(countsTowardCeiling)
  // the feeder fact of every LIVE one (policy#countsTowardCeiling): fed only with a production-launch stamp or a live
  // queue history, never while its own emergency stop is set. An unreadable fact leaves it counted (fail closed).
  const live = rows.filter((c) => LIVE_STATUSES.includes(String(c.status ?? '').trim().toLowerCase()))
  if (live.length) {
    const [{ hasLiveQueueHistory }, { isCampaignProductionLaunch }] = await Promise.all([import('./run-campaign-outbound-feeder.js'), import('./campaign-live-execution.js')])
    for (const c of live) {
      if (String(c.emergency_stop_at ?? '').trim()) { c.feeds_now = false; continue }
      if (isCampaignProductionLaunch(c)) { c.feeds_now = true; continue }
      try { c.feeds_now = await hasLiveQueueHistory(db, c.id) } catch { /* unknown: counted */ }
    }
  }
  return rows.filter(countsTowardCeiling)
}

/** The queue states that are still to be sent (campaign-progress.js#ACTIVE_QUEUE_STATUSES). */
export const QUEUED_STATUSES = Object.freeze(['queued', 'scheduled', 'pending', 'ready', 'approved', 'processing', 'sending'])

/**
 * Is a campaign sending? { auto_send_enabled, queued, sent_24h } for the retire path (policy#notSending). A count that
 * cannot be read is null (unknown: "sending", fail closed); an unreadable campaign is null.
 */
export async function sendingFacts(db, campaignId, { now = Date.now() } = {}) {
  if (!UUID_RE.test(String(campaignId || ''))) return null
  const c = await db.from('campaigns').select('id,auto_send_enabled').eq('id', String(campaignId)).limit(1)
  if (c?.error || !(c?.data || [])[0]) return null
  const count = async (q) => { try { const r = await q; return r?.error || !Number.isFinite(r?.count) ? null : r.count } catch { return null } }
  const since = new Date(now - 86_400_000).toISOString()
  const [queued, sent24] = await Promise.all([
    count(db.from('send_queue').select('id', { count: 'exact', head: true }).eq('campaign_id', String(campaignId)).in('queue_status', [...QUEUED_STATUSES])),
    count(db.from('send_queue').select('id', { count: 'exact', head: true }).eq('campaign_id', String(campaignId)).gte('sent_at', since)),
  ])
  return { auto_send_enabled: c.data[0].auto_send_enabled === true, queued, sent_24h: sent24 }
}

/** PostgREST caps every response at max-rows (1,000 by default): campaign targets are read in pages no larger. */
export const TARGET_PAGE_SIZE = 1000

/**
 * The target facts that may stand as audience evidence: { total, markets, null_market, min_score, null_score }.
 * The market is the PROPERTY's (public.properties.market), never campaign_targets.market: that column falls back to the
 * campaign's own market and is not evidence of where the seller is. The score is the build's priority_score (the
 * property's final_acquisition_score at build).
 * Read in pages of TARGET_PAGE_SIZE ordered by id (lc-drift-1221, 2026-12-21 apr_f00cc5c5: one .range(0, 4999) read came
 * back capped at 1,000 rows of 1,387, was taken as "incomplete" and refused every launch of a campaign above 1,000 targets).
 * Fail closed: a page error throws READ_FAILED; more targets than TARGET_EVIDENCE_LIMIT ⇒ { incomplete, reason:
 * TARGETS_EXCEED_EVIDENCE_LIMIT } (an explicit bound, rows not read); fewer rows than counted (changing under the read)
 * ⇒ { incomplete, reason: TARGETS_READ_INCOMPLETE }. A property that cannot be read is an unknown market.
 */
export async function targetFacts(db, campaignId, { pageSize = TARGET_PAGE_SIZE, limit = TARGET_EVIDENCE_LIMIT } = {}) {
  const size = Math.max(1, Math.min(Number(pageSize) || TARGET_PAGE_SIZE, TARGET_PAGE_SIZE))
  const page = async (from, withCount) => {
    const r = await db.from('campaign_targets').select('id,property_id,priority_score', withCount ? { count: 'exact' } : undefined)
      .eq('campaign_id', campaignId).order('id', { ascending: true }).range(from, from + size - 1)
    if (r?.error) throw fail('campaign_targets', r.error)
    return r
  }
  const first = await page(0, true)
  const rows = [...(first?.data || [])]
  const total = Number.isFinite(first?.count) ? first.count : null
  if (total === null) return { total: rows.length, incomplete: true, reason: 'TARGETS_COUNT_UNREADABLE', markets: [], null_market: 1, min_score: null, null_score: 1 }
  if (total > limit) return { total, incomplete: true, reason: 'TARGETS_EXCEED_EVIDENCE_LIMIT', limit, markets: [], null_market: 1, min_score: null, null_score: 1 }
  let last = rows.length
  while (rows.length < total && last > 0) {
    const r = await page(rows.length, false)
    last = (r?.data || []).length
    rows.push(...(r?.data || []))
  }
  if (rows.length < total) return { total, incomplete: true, reason: 'TARGETS_READ_INCOMPLETE', read: rows.length, markets: [], null_market: 1, min_score: null, null_score: 1 }
  const ids = [...new Set(rows.map((t) => String(t.property_id ?? '').trim()).filter(Boolean))]
  const marketOf = new Map()
  for (let i = 0; i < ids.length; i += 500) {
    const p = await db.from('properties').select('property_id,market').in('property_id', ids.slice(i, i + 500))
    if (p?.error) throw fail('properties', p.error)
    for (const x of p?.data || []) marketOf.set(String(x.property_id), String(x.market ?? '').trim())
  }
  const markets = new Set(); let nullMarket = 0; let nullScore = 0; let min = null
  for (const t of rows) {
    const m = marketOf.get(String(t.property_id ?? '').trim()) || ''
    if (m) markets.add(m); else nullMarket += 1
    const sc = t.priority_score === null || t.priority_score === undefined || t.priority_score === '' ? null : Number(t.priority_score)
    if (sc === null || !Number.isFinite(sc)) nullScore += 1
    else if (min === null || sc < min) min = sc
  }
  return { total, markets: [...markets], null_market: nullMarket, min_score: min, null_score: nullScore }
}

/** The owner-policy grant sync for ONE org (the definer function; service_role only). */
export async function syncGrants(db, orgId) {
  const r = await db.rpc('campaign_autopilot_sync_grants', { p_org: orgId })
  if (r?.error) return { ok: false, code: 'GRANT_SYNC_FAILED', error: String(r.error.message || r.error.code || '').slice(0, 200) }
  return r?.data || { ok: false, code: 'GRANT_SYNC_EMPTY' }
}

/** The owner screen's read: policy, recent audit, the live campaigns and their summed caps. */
export async function ownerOverview(db, orgId) {
  const [policy, audit, live, controls] = await Promise.all([loadLatestPolicy(db, orgId), recentAudit(db, { limit: 25 }), liveCampaigns(db), readControls(db).catch(() => null)])
  return { policy, audit, live, controls }
}

/** The run lease (one autopilot run at a time across processes): true when this holder holds it now. */
export async function tryLease(db, holder, seconds = 240) {
  const r = await db.rpc('campaign_autopilot_try_lease', { p_holder: holder, p_seconds: seconds })
  if (r?.error) throw fail('run_lease', r.error)
  return r?.data === true
}
export async function releaseLease(db, holder) {
  try { await db.rpc('campaign_autopilot_release_lease', { p_holder: holder }) } catch { /* the lease expires by itself */ }
}

/** The gateway intent that FILED an approval (agent, action, state), read from the gateway's own records; null when none. */
export async function requestOrigin(db, approvalId) {
  const r = await db.rpc('campaign_autopilot_request_origin', { p_approval_id: approvalId })
  if (r?.error) throw fail('request_origin', r.error)
  return r?.data && typeof r.data === 'object' ? r.data : null
}
