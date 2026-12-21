// CAMPAIGN AUTOPILOT: the owner's standing policy and its PURE rules (no I/O here; the runner and the routes read the
// database and pass the facts in, so every rule is a table-testable function).
//
// The founder (2026-12-19): "I do not want to manually launch campaigns, approve ordinary replies or manage daily sending
// volumes. Cyrus should manage routine operations within his delegated authority." / "around 2,500 a day and then
// gradually scale. We need to focus on high conversions".
//
// What the policy is: ONE owner-granted, versioned row (public.campaign_autopilot_policy, PROPOSED_20261219120000).
// Only the org OWNER writes it (the owner screen; a verified named session whose membership role is owner). With it
// enabled and unexpired, an agent request filed through the Action Gateway by an ALLOWED agent principal, about a campaign
// INSIDE the policy, is approved by the policy (decided_by = the owner who granted it, execution_result.authority =
// 'auto_approved', the policy id recorded) and then runs the SAME service the human approval would run (Composer launch,
// buildCampaignTargets, updateCampaign): every existing check still applies there. Anything outside the policy is left
// pending for the normal human decision. LeadCommand's emergency stops override the policy: while one is set the
// autopilot decides nothing.
//
// Fail closed everywhere: an unreadable fact, a missing value or an unknown shape is "outside the policy".
import { isTransitionAllowed, normalizeCampaignStatus } from './campaign-state-machine.js'

export const AUTOPILOT_HARD_DAILY_LIMIT = 10_000
/** CODE FLOOR (founder): never autopiloted, whatever a policy says (Vacant Home). Also enforced by the table CHECK and the SQL writer. */
export const NEVER_AUTOPILOT_CAMPAIGN_IDS = Object.freeze(['a99fe089-6fe5-4123-a78b-5f7319fee690'])
/** The system actor an auto-approval is recorded under (agent.operator_membership role operator, added_by campaign_autopilot_policy);
 * the granting owner is kept in the row as grantor. Never a login: no Supabase user carries this id. */
export const AUTOPILOT_ACTOR_ID = 'c4a00000-0000-4000-8000-000000000a70'
export const AUTOPILOT_MAX_POLICY_DAYS = 366
export const AUTOPILOT_STRATEGIES = Object.freeze(['ownership_check', 'consider_selling', 'seller_asking_price'])
/** The capabilities the autopilot may decide (the approval rows the gateway files for the four autopilot requests). */
export const AUTOPILOT_CAPABILITIES = Object.freeze({
  launch: 'campaigns.prepare_launch_approval',
  build_targets: 'campaigns.prepare_build_targets_approval',
  throughput: 'campaigns.prepare_throughput_approval',
  auto_enqueue: 'campaigns.prepare_auto_enqueue_approval',
  // 2026-12-21 (lc-drift-1221): retire a campaign that is not sending, so the agent frees the ceiling it holds
  pause: 'campaigns.prepare_pause_approval',
})
export const AUTOPILOT_CAPABILITY_IDS = Object.freeze(Object.values(AUTOPILOT_CAPABILITIES))
/** The gateway grants the owner's policy save keeps in step with the allowed agents (the definer sync function mints exactly these). */
export const AUTOPILOT_GRANT_CAPABILITIES = Object.freeze(['campaigns.request_launch', 'campaigns.build_targets', 'campaigns.set_throughput', 'campaigns.request_auto_enqueue', 'campaigns.request_pause'])
/** Campaign states the feeder feeds (run-campaign-outbound-feeder.js#findFeedableCampaigns). */
export const LIVE_STATUSES = Object.freeze(['active', 'activating', 'live_limited'])
/** States whose auto-queue campaigns do NOT count toward the daily ceiling (not yet launched, paused or ended); every
 * other state (scheduled, queued, activating, active, live_limited, anything unknown) counts: fail closed. */
export const NOT_COUNTED_STATUSES = Object.freeze(['draft', 'built', 'paused', 'completed', 'archived', 'cancelled', 'failed'])
/**
 * Does a campaign occupy the daily ceiling? (lc-drift-1221 ruling, documented.) The ceiling bounds what the FEEDER turns
 * into sends, so a campaign counts exactly when the feeder feeds it or will without anyone deciding anything:
 *   auto-queue on and not draft / built / paused / ended, AND, for a LIVE status (active / activating / live_limited),
 *   the store's feeder fact `feeds_now` is not false (run-campaign-outbound-feeder.js#findFeedableCampaigns: a live
 *   campaign is fed only with a production-launch stamp or a live (non-proof) queue history).
 * auto_send_enabled is NOT the test: the feeder stopped requiring it (a schedule-live campaign is fed without it) and the
 * cockpit's transmission rules disagree about it, so "auto_send off" is no evidence that a campaign will not send. A
 * scheduled / queued / activating campaign counts (it goes live on its own); an unknown fact counts (fail closed). A
 * dead campaign that still holds the ceiling is retired by request_campaign_pause.
 */
export const countsTowardCeiling = (c) => c?.auto_queue_enabled === true && !NOT_COUNTED_STATUSES.includes(String(c?.status ?? '').trim().toLowerCase())
  && !(FEEDER_FACT_STATUSES.includes(String(c?.status ?? '').trim().toLowerCase()) && c?.feeds_now === false)
/** The statuses whose feeder fact may take a campaign off the ceiling: running ones. 'activating' always counts (it is
 * hydrating its first chunk now), and so does an emergency-stopped campaign (its cap returns the moment the stop
 * clears): the store never sets feeds_now = false for a stop (review of da789860, R3). */
export const FEEDER_FACT_STATUSES = Object.freeze(['active', 'live_limited'])
export const LAUNCHABLE_STATUSES = Object.freeze(['draft', 'built'])
/** build-targets under the policy: a draft / built campaign, or a running one (never a paused, closed or failed one). */
export const BUILDABLE_STATUSES = Object.freeze([...LAUNCHABLE_STATUSES, ...LIVE_STATUSES])
/** The system_control keys whose state is an emergency stop / an execution posture that stops outbound. */
export const STOP_KEYS = Object.freeze(['global_send_shutdown_at', 'queue_emergency_stop_at', 'queue_execution_mode', 'queue_processor_mode', 'queue_runner_enabled', 'outbound_sms_enabled', 'campaign_mode'])
/** campaign_mode values that stop live queue creation (queue/queue-control-safety.js). */
export const STOPPED_CAMPAIGN_MODES = Object.freeze(['paused', 'off', 'disabled', 'stopped'])
/** Pace bounds: the human plan adjustment's floor (adjust_campaign_plan: 15 s) applies to the autopilot too. */
export const INTERVAL_BOUNDS = Object.freeze({ min: 15, max: 3600 })

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const AGENT_ID_RE = /^agt_[a-z0-9][a-z0-9_]{2,40}$/
const low = (v) => String(v ?? '').trim().toLowerCase()
const clean = (v) => String(v ?? '').trim()
const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v))
const isInt = (v) => Number.isInteger(v)
const uniq = (xs) => [...new Set(xs)]

// ── the owner's input → a policy row ─────────────────────────────────────────
/**
 * Validate what the owner submitted. Returns { ok, row } (the columns to insert) or { ok: false, errors: [{ field, code }] }.
 * Nothing defaults silently into authority: every list is explicit, the ceiling and step-up are required numbers.
 */
export function normalizePolicyInput(input = {}, { now = Date.now() } = {}) {
  const errors = []
  const err = (field, code) => errors.push({ field, code })
  const list = (v) => (Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,\n]/) : []).map(clean).filter(Boolean)

  const enabled = input.enabled === true
  const allowed_agents = uniq(list(input.allowed_agents).map(low))
  for (const a of allowed_agents) if (!AGENT_ID_RE.test(a)) err('allowed_agents', 'AGENT_ID_INVALID')
  if (allowed_agents.length > 20) err('allowed_agents', 'TOO_MANY')
  if (enabled && !allowed_agents.length) err('allowed_agents', 'REQUIRED')

  const allowed_markets = uniq(list(input.allowed_markets))
  if (allowed_markets.some((m) => m.length > 80)) err('allowed_markets', 'TOO_LONG')
  if (allowed_markets.length > 60) err('allowed_markets', 'TOO_MANY')
  if (enabled && !allowed_markets.length) err('allowed_markets', 'REQUIRED')

  const allowed_strategies = uniq(list(input.allowed_strategies).map(low))
  for (const s of allowed_strategies) if (!AUTOPILOT_STRATEGIES.includes(s)) err('allowed_strategies', 'STRATEGY_UNKNOWN')
  if (enabled && !allowed_strategies.length) err('allowed_strategies', 'REQUIRED')

  let min_acquisition_score = null
  if (input.min_acquisition_score !== null && input.min_acquisition_score !== undefined && input.min_acquisition_score !== '') {
    min_acquisition_score = num(input.min_acquisition_score)
    if (min_acquisition_score === null || min_acquisition_score < 0 || min_acquisition_score > 100) err('min_acquisition_score', 'OUT_OF_RANGE')
  }

  const excluded_campaign_ids = uniq([...list(input.excluded_campaign_ids).map(low), ...NEVER_AUTOPILOT_CAMPAIGN_IDS])
  for (const id of excluded_campaign_ids) if (!UUID_RE.test(id)) err('excluded_campaign_ids', 'UUID_INVALID')
  const excluded_flags = uniq(list(input.excluded_flags).map(low))
  if (excluded_flags.some((f) => f.length < 3 || f.length > 60)) err('excluded_flags', 'LENGTH')

  const daily_ceiling = num(input.daily_ceiling)
  if (daily_ceiling === null || !isInt(daily_ceiling) || daily_ceiling < 0 || daily_ceiling > AUTOPILOT_HARD_DAILY_LIMIT) err('daily_ceiling', 'OUT_OF_RANGE')
  const max_daily_step_up = num(input.max_daily_step_up)
  if (max_daily_step_up === null || !isInt(max_daily_step_up) || max_daily_step_up < 0 || max_daily_step_up > AUTOPILOT_HARD_DAILY_LIMIT) err('max_daily_step_up', 'OUT_OF_RANGE')

  const allow_auto_enqueue = input.allow_auto_enqueue === true

  const exp = Date.parse(clean(input.expires_at))
  if (!Number.isFinite(exp)) err('expires_at', 'REQUIRED')
  else if (exp <= now) err('expires_at', 'IN_THE_PAST')
  else if (exp > now + AUTOPILOT_MAX_POLICY_DAYS * 86_400_000) err('expires_at', 'TOO_FAR')

  const note = clean(input.note).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 300) || null
  if (errors.length) return { ok: false, errors }
  return {
    ok: true,
    row: { enabled, allowed_agents, allowed_markets, allowed_strategies, min_acquisition_score, excluded_campaign_ids, excluded_flags,
      daily_ceiling, max_daily_step_up, allow_auto_enqueue, expires_at: new Date(exp).toISOString(), note },
  }
}

/** Is this policy row in force now? { active, code } (code names why not). */
export function policyState(row, now = Date.now()) {
  if (!row || !row.id) return { active: false, code: 'POLICY_ABSENT' }
  if (row.enabled !== true) return { active: false, code: 'POLICY_DISABLED' }
  const exp = Date.parse(row.expires_at)
  if (!Number.isFinite(exp) || exp <= now) return { active: false, code: 'POLICY_EXPIRED' }
  if (!UUID_RE.test(String(row.granted_by || ''))) return { active: false, code: 'POLICY_GRANTOR_MISSING' }
  return { active: true, code: null }
}

// ── emergency stops (LeadCommand's own; they override the policy) ──────────────
/**
 * controls: { key: value } read from system_control. Fail closed: an unread control set, a set stop timestamp, or an
 * execution posture other than normal / live / enabled is a stop. Returns the stop code or null.
 */
export function emergencyStopCode(controls, campaign = null) {
  if (!controls || typeof controls !== 'object') return 'STOP_STATE_UNREADABLE'
  const v = (k) => clean(controls[k])
  if (v('global_send_shutdown_at')) return 'GLOBAL_SEND_SHUTDOWN'
  if (v('queue_emergency_stop_at')) return 'QUEUE_EMERGENCY_STOP'
  if (low(v('queue_execution_mode')) !== 'normal') return 'QUEUE_EXECUTION_MODE_NOT_NORMAL'
  if (low(v('queue_processor_mode')) !== 'live') return 'QUEUE_PROCESSOR_NOT_LIVE'
  if (low(v('queue_runner_enabled')) !== 'true') return 'QUEUE_RUNNER_DISABLED'
  if (low(v('outbound_sms_enabled')) !== 'true') return 'OUTBOUND_SMS_DISABLED'
  if (STOPPED_CAMPAIGN_MODES.includes(low(v('campaign_mode')))) return 'CAMPAIGN_MODE_STOPPED'
  if (campaign && clean(campaign.emergency_stop_at)) return 'CAMPAIGN_EMERGENCY_STOP'
  return null
}

// ── campaign composition facts ────────────────────────────────────────────────
function filterItems(campaign) {
  const tf = campaign?.metadata?.target_filters
  const out = []
  if (!tf || typeof tf !== 'object') return out
  for (const [domain, items] of Object.entries(tf)) {
    if (!Array.isArray(items)) continue
    for (const f of items) if (f && typeof f === 'object') out.push({ domain, field_key: low(f.field_key), operator: low(f.operator), value: f.value ?? f.values ?? null })
  }
  return out
}
const asList = (v) => (Array.isArray(v) ? v : v === null || v === undefined ? [] : [v])

const hasValue = (v) => (Array.isArray(v) ? v.length > 0 : v !== null && v !== undefined && v !== '')
/** Does the composition carry any applicable catalog filter? (Then the builder ignores campaign.market:
 * campaign-automation-service.js#previewOptionsFromInput nulls the top-level market for catalog campaigns.) */
export const hasCatalogFilters = (campaign) => filterItems(campaign).some((f) => f.field_key && (hasValue(f.value) || ['is_true', 'is_false', 'is_empty', 'is_not_empty'].includes(f.operator)))
/** Markets the composition guarantees: a properties.market is_any_of filter; campaign.market ONLY for a campaign with no
 * catalog filter at all (the only case in which the builder narrows by it). null = not guaranteed. */
export function guaranteedMarkets(campaign) {
  const f = filterItems(campaign).find((x) => x.field_key === 'properties.market' && x.operator === 'is_any_of')
  const vals = f ? asList(f.value).map(clean).filter(Boolean) : []
  if (vals.length) return vals
  if (clean(campaign?.market) && !hasCatalogFilters(campaign)) return [clean(campaign.market)]
  return null
}
/** The minimum acquisition score the composition guarantees (a final_acquisition_score gte / between filter); null = none. */
export function guaranteedMinScore(campaign) {
  let best = null
  for (const f of filterItems(campaign)) {
    if (f.field_key !== 'properties.final_acquisition_score') continue
    let lo = null
    if (f.operator === 'gte') lo = num(Array.isArray(f.value) ? f.value[0] : f.value)
    else if (f.operator === 'between' && Array.isArray(f.value)) lo = num(f.value[0])
    if (lo !== null && (best === null || lo > best)) best = lo
  }
  return best
}
/** The excluded flag a campaign carries (its name, its filter field keys and values), or null. */
export function excludedFlagOf(policy, campaign) {
  const flags = (policy?.excluded_flags || []).map(low).filter(Boolean)
  if (!flags.length) return null
  const hay = [low(campaign?.name), ...filterItems(campaign).flatMap((f) => [f.field_key, ...asList(f.value).map((x) => low(typeof x === 'string' ? x : JSON.stringify(x)))])].join(' | ')
  return flags.find((flag) => hay.includes(flag)) || null
}
const marketAllowed = (policy, m) => (policy.allowed_markets || []).some((a) => low(a) === low(m))
const anyMarket = (policy) => (policy.allowed_markets || []).some((a) => clean(a) === '*')

/**
 * Is this campaign inside the policy? { ok, code, checks: [{ check, ok, detail? }] }.
 * targets: the campaign's current target facts { total, markets: [..], null_market, min_score, null_score } or null.
 * useTargets: whether the current targets may stand as evidence for the market / score guardrails (true only when the
 * action itself does not rebuild the audience of a RUNNING campaign; the composition is the evidence otherwise).
 */
export function evaluateCampaign(policy, campaign, { targets = null, useTargets = false } = {}) {
  const checks = []
  const add = (check, ok, detail) => { checks.push(detail === undefined ? { check, ok } : { check, ok, detail }); return ok }
  if (!campaign?.id) return { ok: false, code: 'CAMPAIGN_NOT_FOUND', checks }
  const id = low(campaign.id)
  if (!add('not_never_autopilot', !NEVER_AUTOPILOT_CAMPAIGN_IDS.includes(id))) return { ok: false, code: 'CAMPAIGN_NEVER_AUTOPILOT', checks }
  if (!add('not_excluded_campaign', !(policy.excluded_campaign_ids || []).map(low).includes(id))) return { ok: false, code: 'CAMPAIGN_EXCLUDED', checks }
  const flag = excludedFlagOf(policy, campaign)
  if (!add('no_excluded_flag', !flag, flag || undefined)) return { ok: false, code: 'EXCLUDED_FLAG', checks }
  if (!add('no_campaign_emergency_stop', !clean(campaign.emergency_stop_at))) return { ok: false, code: 'CAMPAIGN_EMERGENCY_STOP', checks }
  const strategy = low(campaign?.metadata?.template_use_case)
  if (!add('strategy_present', Boolean(strategy))) return { ok: false, code: 'STRATEGY_MISSING', checks }
  if (!add('strategy_allowed', (policy.allowed_strategies || []).map(low).includes(strategy), strategy)) return { ok: false, code: 'STRATEGY_NOT_ALLOWED', checks }

  // market
  if (!anyMarket(policy)) {
    const gm = guaranteedMarkets(campaign)
    let ok = Boolean(gm) && gm.every((m) => marketAllowed(policy, m))
    let basis = gm ? 'composition' : null
    if (!ok && !gm && useTargets && targets && targets.total > 0 && !targets.incomplete) {
      ok = !targets.null_market && (targets.markets || []).length > 0 && targets.markets.every((m) => marketAllowed(policy, m))
      basis = 'targets'
    }
    if (!add('market_allowed', ok, basis || 'not_guaranteed')) return { ok: false, code: gm ? 'MARKET_NOT_ALLOWED' : 'MARKET_NOT_GUARANTEED', checks }
  } else add('market_allowed', true, 'any')

  // acquisition score
  const min = num(policy.min_acquisition_score)
  if (min !== null && min > 0) {
    const gs = guaranteedMinScore(campaign)
    let ok = gs !== null && gs >= min
    let basis = gs !== null ? 'composition' : null
    if (!ok && useTargets && targets && targets.total > 0 && !targets.incomplete) {
      ok = !targets.null_score && num(targets.min_score) !== null && targets.min_score >= min
      basis = 'targets'
    }
    if (!add('min_acquisition_score', ok, basis || 'not_guaranteed')) return { ok: false, code: 'SCORE_NOT_GUARANTEED', checks }
  } else add('min_acquisition_score', true, 'none')
  return { ok: true, code: null, checks }
}

/**
 * The FRESHLY BUILT audience against the policy (run inside the launch after the Composer's rebuild, and after a build
 * on a running campaign): every target's PROPERTY market (never the campaign-market fallback) in the allowed markets,
 * every target's score at or above the minimum. Empty / incomplete / unknown ⇒ outside. { ok, code, detail }.
 */
export function targetsInsidePolicy(policy, facts) {
  if (!facts) return { ok: false, code: 'TARGETS_UNREADABLE' }
  // a policy with every market allowed and no minimum score needs no per-target evidence: only that targets exist
  // (lc-drift-1221: a capped read must never refuse what nothing could put outside the policy)
  const min0 = num(policy?.min_acquisition_score)
  if (anyMarket(policy) && !(min0 !== null && min0 > 0)) return facts.total > 0 ? { ok: true, code: null } : { ok: false, code: facts.incomplete ? 'TARGETS_UNREADABLE' : 'NO_TARGETS' }
  if (facts.incomplete) return { ok: false, code: facts.reason === 'TARGETS_EXCEED_EVIDENCE_LIMIT' ? 'TARGETS_EXCEED_EVIDENCE_LIMIT' : 'TARGETS_UNREADABLE', detail: { total: facts.total ?? null, reason: facts.reason || null } }
  if (!(facts.total > 0)) return { ok: false, code: 'NO_TARGETS' }
  if (!anyMarket(policy)) {
    if (facts.null_market) return { ok: false, code: 'TARGET_MARKET_UNKNOWN', detail: { null_market: facts.null_market } }
    const outside = (facts.markets || []).filter((m) => !marketAllowed(policy, m))
    if (outside.length) return { ok: false, code: 'TARGET_MARKET_NOT_ALLOWED', detail: { markets: outside.slice(0, 10) } }
  }
  const min = num(policy?.min_acquisition_score)
  if (min !== null && min > 0) {
    if (facts.null_score) return { ok: false, code: 'TARGET_SCORE_UNKNOWN', detail: { null_score: facts.null_score } }
    if (!(num(facts.min_score) >= min)) return { ok: false, code: 'TARGET_SCORE_BELOW_MINIMUM', detail: { min_score: facts.min_score } }
  }
  return { ok: true, code: null }
}

// ── volume ─────────────────────────────────────────────────────────────────────
export const effectiveCeiling = (policy) => Math.min(Math.max(0, Math.trunc(num(policy?.daily_ceiling) ?? 0)), AUTOPILOT_HARD_DAILY_LIMIT)

/**
 * The daily caps of the campaigns that count toward the ceiling (auto-queue and not draft / built / paused / ended:
 * scheduled, activating and live ones included), excluding one campaign. A counted campaign with no daily cap is
 * unbounded: the sum is Infinity (fail closed).
 */
export function liveCapSum(liveCampaigns = [], excludeId = null) {
  let sum = 0
  for (const c of liveCampaigns) {
    if (excludeId && low(c.id) === low(excludeId)) continue
    if (c.auto_queue_enabled !== undefined && !countsTowardCeiling(c)) continue
    const cap = num(c.daily_cap)
    if (cap === null) return Infinity
    sum += Math.max(0, cap)
  }
  return sum
}

/** Launch: does this campaign's daily cap fit under the policy ceiling with everything already running? */
export function launchCeilingVerdict(policy, campaign, liveCampaigns = []) {
  const cap = num(campaign?.daily_cap)
  if (cap === null) return { ok: false, code: 'DAILY_CAP_REQUIRED' }
  const total = liveCapSum(liveCampaigns, campaign.id) + cap
  const ceiling = effectiveCeiling(policy)
  return total <= ceiling ? { ok: true, code: null, total, ceiling } : { ok: false, code: 'ABOVE_DAILY_CEILING', total, ceiling }
}

/**
 * Throughput: clamp a requested daily cap to the policy ceiling (with everything else that runs) and to the step-up
 * from the 24-hour baseline (the cap before the first autopilot change of the last 24 hours, else the current cap).
 * A decrease is never clamped. The interval passes through inside its bounds. Returns
 * { ok, code?, daily_cap, send_interval_seconds, clamped, reasons }.
 */
export function clampThroughput(policy, { campaign, requested = {}, liveCampaigns = [], baselineDailyCap = null }) {
  const reasons = []
  const out = {}
  if (requested.daily_cap !== undefined) {
    const want = num(requested.daily_cap)
    if (want === null || !isInt(want) || want < 0) return { ok: false, code: 'DAILY_CAP_INVALID' }
    const others = liveCapSum(liveCampaigns, campaign?.id)
    const room = Number.isFinite(others) ? Math.max(0, effectiveCeiling(policy) - others) : 0
    const base = num(baselineDailyCap) ?? num(campaign?.daily_cap) ?? 0
    const stepMax = Math.max(0, base) + Math.max(0, Math.trunc(num(policy?.max_daily_step_up) ?? 0))
    const current = num(campaign?.daily_cap)
    let cap = want
    if (current === null || want > current) {
      if (cap > room) { cap = room; reasons.push(Number.isFinite(others) ? 'daily_ceiling' : 'unbounded_live_campaign') }
      if (cap > stepMax) { cap = stepMax; reasons.push('max_daily_step_up') }
      if (current !== null && cap < current && want > current) cap = current // a clamped INCREASE never becomes a decrease
    }
    out.daily_cap = Math.max(0, Math.min(cap, AUTOPILOT_HARD_DAILY_LIMIT))
  }
  if (requested.send_interval_seconds !== undefined) {
    const s = num(requested.send_interval_seconds)
    if (s === null || !isInt(s) || s < INTERVAL_BOUNDS.min || s > INTERVAL_BOUNDS.max) return { ok: false, code: 'INTERVAL_INVALID' }
    out.send_interval_seconds = s
  }
  if (requested.contact_window_start !== undefined || requested.contact_window_end !== undefined) {
    const v = contactWindowChange(requested, campaign)
    if (!v.ok) return { ok: false, code: v.code }
    Object.assign(out, v.window)
  }
  if (requested.campaign_size !== undefined || requested.total_cap !== undefined) {
    const z = campaignSizeChange(requested, campaign)
    if (!z.ok) return { ok: false, code: z.code }
    out.campaign_size = z.campaign_size
    if (z.total_cap !== undefined) out.total_cap = z.total_cap
  }
  if (!Object.keys(out).length) return { ok: false, code: 'NOTHING_TO_ADJUST' }
  const clamped = out.daily_cap !== undefined && out.daily_cap !== num(requested.daily_cap)
  return { ok: true, code: null, ...out, clamped, reasons: uniq(reasons) }
}

/** The 24-hour baseline from audit rows (newest first or any order): `before.daily_cap` of the earliest executed throughput change. */
export function baselineFromAudit(rows = [], now = Date.now()) {
  const since = now - 86_400_000
  const hits = rows.filter((r) => r && r.action === 'throughput' && r.outcome === 'executed' && Date.parse(r.at) >= since && r.before && num(r.before.daily_cap) !== null)
  if (!hits.length) return null
  hits.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  return num(hits[0].before.daily_cap)
}

/** The 24-hour baseline from executed throughput APPROVALS of this campaign (execution_result.before_daily_cap). */
export function baselineFromApprovals(rows = [], campaignId, now = Date.now()) {
  const since = now - 86_400_000
  const hits = rows.filter((a) => a && a.capability_id === AUTOPILOT_CAPABILITIES.throughput && a.state === 'executed' && low(a.target?.campaign_id) === low(campaignId)
    && Date.parse(a.executed_at || a.decided_at) >= since && num(a.execution_result?.before_daily_cap) !== null)
  if (!hits.length) return null
  hits.sort((a, b) => Date.parse(a.executed_at || a.decided_at) - Date.parse(b.executed_at || b.decided_at))
  return num(hits[0].execution_result.before_daily_cap)
}
/** The most conservative baseline of the sources that know one (null when none does). */
export const conservativeBaseline = (...xs) => { const v = xs.map(num).filter((x) => x !== null); return v.length ? Math.min(...v) : null }

/** The gateway action each autopilot capability is filed by (the runner cross-checks the filing intent). */
export const ACTION_OF_CAPABILITY = Object.freeze({
  [AUTOPILOT_CAPABILITIES.launch]: 'request_campaign_launch',
  [AUTOPILOT_CAPABILITIES.build_targets]: 'build_campaign_targets',
  [AUTOPILOT_CAPABILITIES.throughput]: 'set_campaign_throughput',
  [AUTOPILOT_CAPABILITIES.auto_enqueue]: 'request_campaign_auto_enqueue',
  [AUTOPILOT_CAPABILITIES.pause]: 'request_campaign_pause',
})

/** The requesting agent an approval names (written by the gateway's definer from the intent's own agent_id). */
export function requesterOf(approval) {
  const ic = approval?.intended_change || {}
  const a = low(ic.agent_id)
  return AGENT_ID_RE.test(a) && low(ic.source) === `action_gateway:${a}` ? a : null
}
export const agentAllowed = (policy, agentId) => Boolean(agentId) && (policy?.allowed_agents || []).map(low).includes(low(agentId))

// ── lc-drift-1221: requests that cannot execute as filed, serialization, ceiling occupancy, retiring dead campaigns ──
export const CAMPAIGN_SIZE_MAX = 100_000
export const COMPOSER_SIZES = Object.freeze(['all', 'custom'])

/**
 * A campaign-size change (the Composer's own rule, campaign-composer.js#composerCampaignPayload): 'all' = every eligible
 * seller (no total cap), 'custom' = the stated total_cap (1 to 100,000). Only while the Composer edits the campaign
 * (draft / built): a launched campaign's size is commanded in Campaign Command. { ok, code?, campaign_size, total_cap? }
 */
export function campaignSizeChange(requested = {}, campaign = null) {
  const size = low(requested.campaign_size)
  if (!COMPOSER_SIZES.includes(size)) return { ok: false, code: 'CAMPAIGN_SIZE_INVALID' }
  if (campaign && !LAUNCHABLE_STATUSES.includes(low(campaign.status))) return { ok: false, code: 'CAMPAIGN_SIZE_NOT_EDITABLE' }
  if (size === 'all') return requested.total_cap === undefined || requested.total_cap === null ? { ok: true, campaign_size: 'all' } : { ok: false, code: 'CAMPAIGN_SIZE_INVALID' }
  const n = num(requested.total_cap)
  if (n === null || !isInt(n) || n < 1 || n > CAMPAIGN_SIZE_MAX) return { ok: false, code: 'CAMPAIGN_SIZE_INVALID' }
  return { ok: true, campaign_size: 'custom', total_cap: n }
}

/** The texting window the outreach policy allows (adjust_campaign_plan's WINDOW_POLICY, recipient-local). */
export const CONTACT_WINDOW_POLICY = Object.freeze({ earliest: '08:00', latest: '21:00' })
const HHMM_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/
const hhmm = (v) => (v === null || v === undefined || v === '' ? null : String(v).slice(0, 5))
/**
 * A texting-window change through set_campaign_throughput (lc-drift-1221: ceb554f7 reached 'built' with no window and its
 * launch was blocked missing_send_window). Each bound HH:MM within 08:00 to 21:00, start before end against the
 * campaign's current other bound. { ok, code?, window: { contact_window_start?, contact_window_end? } }
 */
export function contactWindowChange(requested = {}, campaign = null) {
  const window = {}
  for (const k of ['contact_window_start', 'contact_window_end']) {
    if (requested[k] === undefined) continue
    const v = String(requested[k] ?? '')
    if (!HHMM_RE.test(v) || v < CONTACT_WINDOW_POLICY.earliest || v > CONTACT_WINDOW_POLICY.latest) return { ok: false, code: 'WINDOW_OUTSIDE_POLICY' }
    window[k] = v
  }
  const start = window.contact_window_start ?? hhmm(campaign?.contact_window_start)
  const end = window.contact_window_end ?? hhmm(campaign?.contact_window_end)
  if (start && end && !(start < end)) return { ok: false, code: 'WINDOW_EMPTY' }
  return { ok: true, window }
}

/**
 * What a launch request lacks that its REQUESTER must supply first (the campaign row alone decides it, no policy needed).
 * Each is refused by the policy judge or by the Composer launch itself, and each fix changes a field the launch approval
 * is bound to (daily_cap, template_use_case, campaign_size / total_cap), so a request filed without it could only ever be
 * cancelled or drift. null = none. { code, defects: [codes], fix }
 */
export function launchRequestDefect(campaign) {
  const md = campaign?.metadata && typeof campaign.metadata === 'object' ? campaign.metadata : {}
  const defects = []
  if (num(campaign?.daily_cap) === null) defects.push('DAILY_CAP_REQUIRED')
  if (!low(md.template_use_case)) defects.push('STRATEGY_MISSING')
  const size = low(md.composer_campaign_size)
  if (!COMPOSER_SIZES.includes(size) || (size === 'custom' && !(num(campaign?.total_cap) > 0))) defects.push('CAMPAIGN_SIZE_REQUIRED')
  // the launch readiness blocks missing_send_window (campaign-launch-readiness.js): the requester sets the window first
  if (!hhmm(campaign?.contact_window_start) || !hhmm(campaign?.contact_window_end)) defects.push('SEND_WINDOW_REQUIRED')
  if (!defects.length) return null
  const FIX = {
    DAILY_CAP_REQUIRED: 'set_campaign_throughput changes.daily_cap, then request the launch',
    STRATEGY_MISSING: 'the campaign has no strategy (template_use_case): draft it again with one',
    CAMPAIGN_SIZE_REQUIRED: 'set_campaign_throughput changes.campaign_size (all, or custom with total_cap), then request the launch',
    SEND_WINDOW_REQUIRED: 'set_campaign_throughput changes.contact_window_start / contact_window_end (08:00 to 21:00), then request the launch',
  }
  return { code: defects[0], defects, fix: FIX[defects[0]] }
}

/**
 * Refusals that end an agent's request at once (approval CANCELLED with the code, audited) instead of leaving it
 * pending: the request can never execute as filed. Either its requester must change a field the approval is bound to
 * (so it would drift), or the intended change itself is invalid. Everything else outside the policy still waits for a
 * named operator, as before.
 */
export const REQUESTER_FIXABLE = Object.freeze({
  launch: Object.freeze(['DAILY_CAP_REQUIRED', 'STRATEGY_MISSING', 'CAMPAIGN_SIZE_REQUIRED', 'SEND_WINDOW_REQUIRED', 'START_AT_NOT_SUPPORTED']),
  throughput: Object.freeze(['DAILY_CAP_INVALID', 'INTERVAL_INVALID', 'NOTHING_TO_ADJUST', 'CAMPAIGN_SIZE_INVALID', 'CAMPAIGN_SIZE_NOT_EDITABLE', 'WINDOW_OUTSIDE_POLICY', 'WINDOW_EMPTY']),
  build_targets: Object.freeze([]),
  auto_enqueue: Object.freeze([]),
  pause: Object.freeze(['ALREADY_PAUSED']),
})
export const requesterFixable = (action, code) => (REQUESTER_FIXABLE[action] || []).includes(String(code || ''))

/** The live states of an approval (it may still be decided / is being executed). */
const LIVE_APPROVAL = ['pending', 'executing']
const ms = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? t : null }
/** When an approval stopped being live (decided / executed / expired), null = still live at `now`. */
function liveUntil(a, now) {
  if (LIVE_APPROVAL.includes(a?.state)) { const e = ms(a.expires_at); return a.state === 'pending' && e !== null && e <= now ? e : null }
  return Math.max(...[a?.executed_at, a?.decided_at, a?.updated_at, a?.created_at].map(ms).filter((x) => x !== null))
}

/**
 * PENDING-CHANGE SERIALIZATION (lc-drift-1221). One autopilot-decidable request per campaign at a time: a request filed
 * while another autopilot request of the SAME campaign was live (pending or executing) and NOT waiting for a human is
 * refused: LAUNCH_PENDING when that one is a launch, else CAMPAIGN_CHANGE_PENDING. The gateway's writer refuses it at
 * filing (synchronously); this is the runner's mirror for anything filed before that writer was applied.
 * A request already judged outside the policy (waiting for a named operator) does not block: the agent may fix the cause
 * itself, and once its own change executes the human-waiting request drifts and is CANCELLED at once (STATE_DRIFTED, the
 * changed fields named), never left to strand.
 *   x         the pending approval being decided        all  the recent autopilot approvals (any state)
 *   humanAt   approval_id → the first time it was judged human_required (ms), if ever
 * Returns { approval_id, action, code } of the blocker, or null.
 */
export function blockingRequest(x, all = [], humanAt = new Map(), now = Date.now()) {
  const cid = low(x?.target?.campaign_id)
  if (!cid) return null
  const filed = ms(x.created_at)
  if (filed === null) return null
  const earlier = all
    .filter((y) => y && y.approval_id !== x.approval_id && AUTOPILOT_CAPABILITY_IDS.includes(y.capability_id) && low(y.target?.campaign_id) === cid)
    .filter((y) => { const c = ms(y.created_at); return c !== null && (c < filed || (c === filed && String(y.approval_id) < String(x.approval_id))) })
    .filter((y) => { const until = liveUntil(y, now); return until === null || until > filed })
    .filter((y) => { const h = humanAt.get(y.approval_id); return !(Number.isFinite(h) && h <= filed) })
    .sort((a, b) => ms(a.created_at) - ms(b.created_at))
  const y = earlier[0]
  if (!y) return null
  const launch = y.capability_id === AUTOPILOT_CAPABILITIES.launch
  return { approval_id: y.approval_id, action: launch ? 'launch' : Object.keys(AUTOPILOT_CAPABILITIES).find((k) => AUTOPILOT_CAPABILITIES[k] === y.capability_id), code: launch ? 'LAUNCH_PENDING' : 'CAMPAIGN_CHANGE_PENDING' }
}

/**
 * Who occupies the daily ceiling, for a campaign about to add its cap: the counted campaigns (countsTowardCeiling) other
 * than this one, their caps, the room left. The breakdown an agent needs to free room itself (lower a cap, or retire a
 * campaign that is not sending with request_campaign_pause).
 */
export function ceilingOccupancy(policy, counted = [], campaign = null) {
  const others = counted.filter((c) => countsTowardCeiling(c) && low(c.id) !== low(campaign?.id))
  const used = liveCapSum(others)
  const ceiling = effectiveCeiling(policy)
  const cap = num(campaign?.daily_cap)
  return {
    ceiling,
    used: Number.isFinite(used) ? used : 'unbounded',
    room: Number.isFinite(used) ? Math.max(0, ceiling - used) : 0,
    this_campaign_daily_cap: cap,
    fits: cap !== null && Number.isFinite(used) && used + cap <= ceiling,
    occupied_by: others.slice(0, 25).map((c) => ({ campaign_id: c.id, name: clean(c.name).slice(0, 80) || null, status: low(c.status) || null, daily_cap: num(c.daily_cap), auto_send_enabled: c.auto_send_enabled ?? null, feeds_now: c.feeds_now ?? null })),
  }
}

/**
 * Is a campaign NOT sending (the retire path's precondition)? Nothing queued AND nothing sent in the last 24 hours, both
 * counts read (an unknown count is "sending": fail closed). auto_send_enabled is NOT evidence: nothing gates transmission
 * on it (Composer / autopilot launches leave it off and still send) (review of df958377, B1).
 */
export function notSending(facts) {
  if (!facts) return false
  return Number.isInteger(facts.queued) && Number.isInteger(facts.sent_24h) && facts.queued === 0 && facts.sent_24h === 0
}

/**
 * request_campaign_pause under the policy: never an excluded / never-autopilot campaign; only a campaign the lifecycle may
 * pause; only one that is not sending (nothing queued, nothing sent in 24 hours) (a pause of a sending campaign goes to a human, or to the pause_campaign safety
 * action where an agent holds it). { ok, code, checks }
 */
export function pauseVerdict(policy, campaign, facts) {
  const checks = []
  const add = (check, ok, detail) => { checks.push(detail === undefined ? { check, ok } : { check, ok, detail }); return ok }
  if (!campaign?.id) return { ok: false, code: 'CAMPAIGN_NOT_FOUND', checks }
  const id = low(campaign.id)
  if (!add('not_never_autopilot', !NEVER_AUTOPILOT_CAMPAIGN_IDS.includes(id))) return { ok: false, code: 'CAMPAIGN_NEVER_AUTOPILOT', checks }
  if (!add('not_excluded_campaign', !(policy.excluded_campaign_ids || []).map(low).includes(id))) return { ok: false, code: 'CAMPAIGN_EXCLUDED', checks }
  const flag = excludedFlagOf(policy, campaign)
  if (!add('no_excluded_flag', !flag, flag || undefined)) return { ok: false, code: 'EXCLUDED_FLAG', checks }
  const from = normalizeCampaignStatus(campaign.status)
  if (from === 'paused') { add('not_paused', false); return { ok: false, code: 'ALREADY_PAUSED', checks } }
  if (!add('pausable', isTransitionAllowed(from, 'paused'), from)) return { ok: false, code: 'CAMPAIGN_NOT_PAUSABLE', checks }
  const quiet = notSending(facts)
  if (!add('not_sending', quiet, facts ? { auto_send_enabled: facts.auto_send_enabled ?? null, queued: facts.queued ?? null, sent_24h: facts.sent_24h ?? null } : 'unreadable')) return { ok: false, code: 'CAMPAIGN_SENDING', checks }
  return { ok: true, code: null, checks }
}
