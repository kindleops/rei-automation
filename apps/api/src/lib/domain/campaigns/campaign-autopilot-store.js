// CAMPAIGN AUTOPILOT: the database reads and writes (service-role Supabase client). Every read fails CLOSED: an error
// becomes a thrown READ_FAILED (the runner then decides nothing) or an explicit "unknown" the pure rules treat as
// outside the policy. Nothing here decides anything; campaign-autopilot-policy.js holds the rules.
import { STOP_KEYS, FEEDER_FACT_STATUSES, NOT_COUNTED_STATUSES, countsTowardCeiling } from './campaign-autopilot-policy.js'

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

/** PostgREST caps every response at max-rows (1,000 by default): every multi-row read here is paged no larger. */
export const PAGE_SIZE = 1000

/**
 * Read EVERY row of a filtered table, keyset-paged by id (stable under concurrent inserts / deletes, unlike offsets over
 * random uuids), de-duplicated by id, and counted before and after. { rows, complete } — complete only when the count
 * read at the end equals the distinct rows read (lc-drift-1221 review R1 / R2). A page error throws READ_FAILED.
 */
export async function readAllById(db, table, cols, where, what, { pageSize = PAGE_SIZE, max = Infinity } = {}) {
  const size = Math.max(1, Math.min(Number(pageSize) || PAGE_SIZE, PAGE_SIZE))
  const count = async () => {
    const r = await where(db.from(table).select('id', { count: 'exact', head: true }))
    if (r?.error) throw fail(what, r.error)
    return Number.isFinite(r?.count) ? r.count : null
  }
  const before = await count()
  if (before === null) return { rows: [], complete: false, count: null, reason: 'COUNT_UNREADABLE' }
  if (before > max) return { rows: [], complete: false, count: before, reason: 'ABOVE_LIMIT' }
  const byId = new Map()
  let last = null
  for (;;) {
    let q = where(db.from(table).select(cols))
    if (last !== null) q = q.gt('id', last)
    const r = await q.order('id', { ascending: true }).limit(size)
    if (r?.error) throw fail(what, r.error)
    const page = r?.data || []
    for (const x of page) byId.set(String(x.id), x)
    if (page.length < size) break
    last = page[page.length - 1].id
    if (byId.size > Math.min(max, before) + size) break // runaway guard: the table grew under the read
  }
  const after = await count()
  const rows = [...byId.values()]
  return { rows, count: after, complete: after !== null && after === rows.length, reason: after === rows.length ? null : 'CHANGED_UNDER_READ' }
}

/**
 * The campaigns that count toward the ceiling (policy#countsTowardCeiling): auto-queue on and not draft / built / paused /
 * ended, filtered in the database (a NULL status is kept: it counts) and read completely (paged; a read that cannot be
 * made complete FAILS: an under-counted ceiling would fail open). The feeder fact of a RUNNING one (active / live_limited):
 * fed only with a production-launch stamp or a live queue history; an unreadable fact leaves it counted. An
 * emergency-stopped or activating campaign always counts (its cap returns when it runs).
 */
export async function liveCampaigns(db) {
  const notCounted = `(${NOT_COUNTED_STATUSES.join(',')})`
  const read = await readAllById(db, 'campaigns', 'id,name,status,market,daily_cap,send_interval_seconds,auto_queue_enabled,auto_send_enabled,emergency_stop_at,metadata',
    (q) => q.eq('auto_queue_enabled', true).or(`status.is.null,status.not.in.${notCounted}`), 'live_campaigns')
  if (!read.complete) throw fail('live_campaigns', `incomplete read (${read.reason || 'unknown'})`)
  const rows = read.rows.filter(countsTowardCeiling)
  const running = rows.filter((c) => FEEDER_FACT_STATUSES.includes(String(c.status ?? '').trim().toLowerCase()))
  if (running.length) {
    const [{ hasLiveQueueHistory }, { isCampaignProductionLaunch }] = await Promise.all([import('./run-campaign-outbound-feeder.js'), import('./campaign-live-execution.js')])
    for (const c of running) {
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

export const TARGET_PAGE_SIZE = PAGE_SIZE

/**
 * The target facts that may stand as audience evidence: { total, markets, null_market, min_score, null_score }.
 * The market is the PROPERTY's (public.properties.market), never campaign_targets.market: that column falls back to the
 * campaign's own market and is not evidence of where the seller is. The score is the build's priority_score (the
 * property's final_acquisition_score at build).
 * Read COMPLETELY, keyset-paged by id (lc-drift-1221 #7, 2026-12-21 apr_f00cc5c5: one .range(0, 4999) read came back
 * capped at 1,000 of 1,387 rows and refused every launch above 1,000 targets; review R2: offset paging over random ids
 * could skip or repeat a row under concurrent writes). Fail closed: a page error throws READ_FAILED; more targets than
 * TARGET_EVIDENCE_LIMIT ⇒ { incomplete, reason: TARGETS_EXCEED_EVIDENCE_LIMIT } (an explicit bound, rows not read);
 * a count that changed under the read ⇒ { incomplete, reason: TARGETS_READ_INCOMPLETE }. A property that cannot be read
 * is an unknown market.
 */
export async function targetFacts(db, campaignId, { pageSize = TARGET_PAGE_SIZE, limit = TARGET_EVIDENCE_LIMIT } = {}) {
  const unknown = { markets: [], null_market: 1, min_score: null, null_score: 1 }
  const read = await readAllById(db, 'campaign_targets', 'id,property_id,priority_score', (q) => q.eq('campaign_id', campaignId), 'campaign_targets', { pageSize, max: limit })
  if (read.reason === 'COUNT_UNREADABLE') return { total: 0, incomplete: true, reason: 'TARGETS_COUNT_UNREADABLE', ...unknown }
  if (read.reason === 'ABOVE_LIMIT') return { total: read.count, incomplete: true, reason: 'TARGETS_EXCEED_EVIDENCE_LIMIT', limit, ...unknown }
  if (!read.complete) return { total: read.count ?? read.rows.length, incomplete: true, reason: 'TARGETS_READ_INCOMPLETE', read: read.rows.length, ...unknown }
  const rows = read.rows
  const total = rows.length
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
