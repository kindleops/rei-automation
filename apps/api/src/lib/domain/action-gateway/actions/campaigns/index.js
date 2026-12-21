// Campaign DRAFTS through the Action Gateway (PROPOSED_20261105120000_action_gateway_service_principals.sql).
//
//   create_campaign_draft  (T1, internal write) the Campaign Composer's draft for a pinned set of properties: the
//                          property ids an agent names and / or the properties of the leads (threads) it names, pinned
//                          exactly as the Composer and Entity Graph pin a selection (target_filters.properties =
//                          [{ field_key: 'properties.property_id', operator: 'is_any_of', value: [...] }]). Capability
//                          campaigns.create_draft, the same capability the agent capability plane's Campaign Composer
//                          draft carries (agent/capabilities/defs/campaigns.js). Status DRAFT, always: the ONE
//                          lease-bound writer (public.action_gateway_dw_campaign_draft) inserts a draft and nothing
//                          else. It builds no targets, schedules nothing, queues nothing, sends nothing. A launch is a
//                          separate REQUEST (request_campaign_launch: the owner's autopilot policy or a named operator
//                          decides; a human may also launch from Campaign Command); no gateway tool launches directly.
//                          Idempotent per client_request_id (the gateway intent) AND per intent inside the writer (the
//                          composer key is derived from the intent's idempotency key: a recovery re-execution finds the
//                          draft it already made).
//   get_campaign           (T1, read) the campaign's state now: id, name, status, strategy, caps, how many properties
//                          are pinned and who drafted it. The read-back agntei uses after create_campaign_draft.
import { UUID, str, int, enumOf, list, obj } from '../../../../agent/capabilities/defs/_schema.js'
import { STRATEGIES } from '../../../../agent/capabilities/defs/campaigns.js'
import crypto from 'node:crypto'
import { encodePropertyRef } from '../../../../agent/missions/mission-codec.js'
import { TIERS } from '../../constants.js'
import { gwErr } from '../../errors.js'
import { client, TEXT } from '../t2/_schema.js'
import { cleanText, neverReviveCode, deny, allow } from '../t2/shared.js'
import { AUTOPILOT_ACTIONS, AUTOPILOT_LOGIC, AUTOPILOT_REQUESTS, autopilotFacts, countedFromFacts } from './autopilot.js'
import { ceilingOccupancy, launchRequestDefect } from '../../../campaigns/campaign-autopilot-policy.js'

export const CAMPAIGN_DRAFT_WRITE = 'action_gateway_dw_campaign_draft'
/** The Composer's strategies and their canonical stage codes (campaign-composer.js#COMPOSER_STRATEGIES; a unit test pins them). */
export const STRATEGY_STAGE = Object.freeze({ ownership_check: 'S1', consider_selling: 'S2', seller_asking_price: 'S3' })
export const MAX_PINNED_PROPERTIES = 200
export const MAX_LEADS = 50
const PROPERTY_ID = str(64, { minLength: 1, pattern: '^[A-Za-z0-9_-]{1,64}$' })
const low = (v) => String(v ?? '').trim().toLowerCase()
const n = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v))

export const CREATE_DRAFT_SPEC = Object.freeze({
  name: 'create_campaign_draft',
  title: 'Create a campaign draft (never sent)',
  description: 'Create a DRAFT campaign in LeadCommand\'s Campaign Composer for a pinned set of properties: property_ids and / or thread_ids (leads; each lead\'s property is pinned). Status is always draft: no targets are built, nothing is scheduled, queued or sent. Launching is a separate request (request_campaign_launch: the owner\'s autopilot policy or a named operator decides, and the Composer launch runs every launch gate). Retrying with the same client_request_id returns the same draft. Read it back with get_campaign.',
  capability: 'campaigns.create_draft', tier: TIERS.T1, resource: 'system',
  input: obj({ ...client, name: TEXT(80, 3), template_use_case: enumOf(STRATEGIES), property_ids: list(PROPERTY_ID, MAX_PINNED_PROPERTIES), thread_ids: list(UUID, MAX_LEADS),
    campaign_size: enumOf(['all', 'custom']), total_cap: int(1, 100_000), daily_cap: int(0, 100_000) }, ['client_request_id', 'name']),
  executor: { kind: 'domain_write', fn: CAMPAIGN_DRAFT_WRITE },
  recovery: 'reexecute',
  limits: { per_min: 6 },
  wraps: { service: 'campaign-composer#saveComposerDraft semantics (draft only, pinned selection), lease-bound writer public.action_gateway_dw_campaign_draft', module: 'apps/api/src/lib/domain/campaigns/campaign-composer.js' },
  touches: ['campaign_draft'],
})

export const GET_CAMPAIGN_SPEC = Object.freeze({
  name: 'get_campaign',
  title: 'Read a campaign',
  description: 'One campaign\'s state now: campaign_id, name, status (draft until it is launched: request_campaign_launch, decided by the owner\'s autopilot policy or a named operator), strategy, caps, pinned property count, and whether an agent drafted it through the gateway. The read-back after create_campaign_draft. campaign.readiness: what a launch needs that the row already shows (known_blockers: DAILY_CAP_REQUIRED, STRATEGY_MISSING, CAMPAIGN_SIZE_REQUIRED, SEND_WINDOW_REQUIRED), the plan (window, interval, caps, size), and the last launch attempt\'s readiness (blocker codes, guard code, launch_ready, the count expected_eligible is compared to). campaign.autopilot: the outcome of every recent autopilot request on this campaign (request_campaign_launch, set_campaign_throughput, build_campaign_targets, request_campaign_pause): state (pending / executed / failed / refused_drift / cancelled / expired), code, the changed fields of a drift, the last policy check, and the daily-ceiling occupancy (which campaigns hold it, their caps, the room left).',
  capability: 'campaigns.read', tier: TIERS.T1, scope: null, resource: 'campaign',
  input: obj({ campaign_id: UUID }, ['campaign_id']),
  limits: { per_min: 60 },
  wraps: { service: 'public.campaigns (the gateway read inventory)', module: 'apps/api/src/lib/domain/campaigns/campaign-automation-service.js#getCampaign (projection)' },
})

function pinnedIdsOf(row) {
  const groups = row?.metadata?.target_filters?.properties
  const ids = []
  for (const f of Array.isArray(groups) ? groups : []) if (f?.field_key === 'properties.property_id' && Array.isArray(f.value)) ids.push(...f.value)
  return ids
}

/** The read-back projection (ids, codes, counts; never a property id list, an address or a phone). */
export function campaignView(row) {
  const md = row?.metadata && typeof row.metadata === 'object' ? row.metadata : {}
  const src = md.composer_source && typeof md.composer_source === 'object' ? md.composer_source : {}
  const status = low(row?.status) || null
  return {
    campaign_id: row?.id || null,
    name: cleanText(row?.name, 120) || null,
    status,
    is_draft: status === 'draft',
    template_use_case: md.template_use_case || null,
    stage_code: md.stage_code || null,
    campaign_size: md.composer_campaign_size || null,
    daily_cap: n(row?.daily_cap),
    total_cap: n(row?.total_cap),
    pinned_properties: pinnedIdsOf(row).length,
    created_at: row?.created_at || null,
    drafted_through_gateway: src.kind === 'action_gateway',
    drafted_by_agent: src.kind === 'action_gateway' ? src.agent_id || null : null,
    // how a launch happens (lc-drift-1221): an agent REQUESTS it (request_campaign_launch); the owner's campaign autopilot
    // policy decides a request inside it, a named operator anything else (Campaign Command launches stay human)
    launch: 'request_campaign_launch',
  }
}

export const CAMPAIGN_LOGIC = Object.freeze({
  // the campaign autopilot's four request actions (actions/campaigns/autopilot.js)
  ...AUTOPILOT_LOGIC,
  create_campaign_draft: {
    async resolve(input, { reads }) {
      const ids = new Set((input.property_ids || []).map(String))
      for (const tid of input.thread_ids || []) {
        const t = await reads.thread(tid)
        if (!t?.thread_key) throw gwErr('not_found', 'THREAD_NOT_FOUND', 'no lead (inbox thread) with this id')
        if (!t.property_id) throw gwErr('invalid_input', 'LEAD_HAS_NO_PROPERTY', 'a named lead has no property to pin')
        ids.add(String(t.property_id))
      }
      if (!ids.size) throw gwErr('invalid_input', 'AUDIENCE_REQUIRED', 'name at least one property_id or thread_id (the draft pins exactly those properties)')
      if (ids.size > MAX_PINNED_PROPERTIES) throw gwErr('invalid_input', 'AUDIENCE_TOO_LARGE', `a gateway draft pins at most ${MAX_PINNED_PROPERTIES} properties`)
      const found = new Set((await reads.properties([...ids])).map((p) => String(p.property_id)))
      const missing = [...ids].filter((id) => !found.has(id))
      if (missing.length) throw gwErr('not_found', 'PROPERTY_NOT_FOUND', `${missing.length} of the named properties do not exist`)
      // an audience never includes a contact LeadCommand says may not be contacted: a suppressed, opted-out or
      // do-not-contact lead on any pinned property (and a STOP on a named lead) refuses the whole draft; nothing is pinned
      const blocked = await ineligiblePins([...ids], input.thread_ids || [], reads)
      if (blocked.count) throw gwErr('forbidden', 'AUDIENCE_NOT_ELIGIBLE', `${blocked.count} of the named properties have a contact that may not be contacted (${blocked.reasons.join(', ')}); leave them out`, { ineligible: blocked.count, reasons: blocked.reasons })
      return { type: 'system', id: 'campaign_draft', refs: { property_ids: [...ids].sort(), lead_count: (input.thread_ids || []).length } }
    },
    params(input, resource) {
      const uc = input.template_use_case || 'ownership_check'
      return {
        name: cleanText(input.name, 80),
        template_use_case: uc,
        stage_code: STRATEGY_STAGE[uc] || 'S1',
        // stored as pid_ letter refs (agent.payload_is_clean never sees a raw digit run); the writer decodes them
        property_refs: resource.refs.property_ids.map(encodePropertyRef),
        lead_count: resource.refs.lead_count,
        ...(input.campaign_size ? { campaign_size: input.campaign_size } : {}),
        ...(input.total_cap != null ? { total_cap: input.total_cap } : {}),
        ...(input.daily_cap != null ? { daily_cap: input.daily_cap } : {}),
        status: 'draft',
      }
    },
    async policy({ input, resource }) {
      if (input.campaign_size === 'custom' && input.total_cap == null) return deny('CAMPAIGN_SIZE_NUMBER_REQUIRED', { field: 'total_cap' })
      for (const pid of resource.refs.property_ids) {
        const nr = neverReviveCode({ property_id: pid })
        if (nr) return deny(nr, {})
      }
      for (const tid of input.thread_ids || []) {
        const nr = neverReviveCode({ thread_id: tid })
        if (nr) return deny(nr, {})
      }
      return allow({ status: 'draft', pinned_properties: resource.refs.property_ids.length, sends: 0, launch: 'request_campaign_launch' })
    },
  },
  get_campaign: {
    async read({ input, reads, services, coverResource }) {
      const row = await reads.campaign(input.campaign_id)
      if (!row) throw gwErr('not_found', 'CAMPAIGN_NOT_FOUND', 'no campaign with this id')
      coverResource({ type: 'campaign', id: String(row.id), refs: { market: row.market || null } })
      // the audience read-back: how many properties are pinned, a digest of exactly which (so the caller can match its own
      // list without LeadCommand returning property ids), and how many of them may NOT be contacted right now
      const pinned = pinnedIdsOf(row).map(String)
      const now = await ineligiblePins(pinned, [], reads)
      return { resource_type: 'campaign', campaign: { ...campaignView(row), audience: { pinned_properties: pinned.length, digest: audienceDigest(pinned), ineligible_now: now.count, ineligible_reasons: now.reasons }, ...(await (async () => { const facts = await autopilotFacts(services, row.id); return { autopilot: autopilotView(facts, row), readiness: readinessView(row, facts) } })()) } }
    },
  },
})

const ACTION_OF_CAP = Object.freeze(Object.fromEntries(Object.entries(AUTOPILOT_REQUESTS).map(([action, c]) => [c.capability_id, action])))
/**
 * The requester's view of its autopilot requests on this campaign (lc-drift-1221): every recent request's final (or
 * current) state and code, the fields a drift changed, the last policy check (why a pending one waits), and the ceiling
 * occupancy. available: false when the outcomes read is not applied (PROPOSED_20261221120000).
 */
export function autopilotView(facts, row) {
  if (!facts) return { available: false, code: 'AUTOPILOT_OUTCOMES_NOT_AVAILABLE' }
  const requests = (Array.isArray(facts.requests) ? facts.requests : []).slice(0, 10).map((r) => ({
    approval_id: r.approval_id || null,
    action: ACTION_OF_CAP[r.capability_id] || null,
    state: r.state || null,
    code: r.code || null,
    changed_fields: Array.isArray(r.changed_fields) ? r.changed_fields : null,
    decided_via: r.decided_via || null,
    guard_code: r.guard_code || null,
    blocker_codes: Array.isArray(r.blocker_codes) ? r.blocker_codes : null,
    launch_ready: r.launch_ready ?? null,
    requested_by_agent: r.agent_id || null,
    created_at: r.created_at || null,
    expires_at: r.expires_at || null,
    decided_at: r.decided_at || null,
    last_check: r.last_check && typeof r.last_check === 'object' ? { outcome: r.last_check.outcome || null, code: r.last_check.code || null, at: r.last_check.at || null } : null,
    waiting_on: r.state === 'pending' ? (r.last_check?.outcome === 'human_required' ? 'named_operator' : r.last_check?.outcome === 'skipped_stop' ? 'emergency_stop_cleared' : 'autopilot_next_run') : null,
  }))
  const pol = facts.policy && typeof facts.policy === 'object' ? facts.policy : null
  const occ = pol?.active === true ? ceilingOccupancy(pol, countedFromFacts(facts), row) : null
  return {
    available: true,
    policy_in_force: pol?.active === true,
    pending: requests.filter((r) => r.state === 'pending' || r.state === 'executing').map((r) => ({ approval_id: r.approval_id, action: r.action, state: r.state, waiting_on: r.waiting_on })),
    last_outcome: requests.find((r) => r.state !== 'pending' && r.state !== 'executing') || null,
    requests,
    ceiling: occ ? { ceiling: occ.ceiling, used: occ.used, room: occ.room, this_campaign_daily_cap: occ.this_campaign_daily_cap, this_campaign_fits: occ.fits, occupied_by: occ.occupied_by } : null,
  }
}

const hhmm = (v) => (v === null || v === undefined || v === '' ? null : String(v).slice(0, 5))
/**
 * What the agent can know about launch readiness (lc-drift-1221). The full readiness (suppression, templates, sender
 * coverage, launch_ready) is computed by the Composer launch itself, on the freshly built audience; the gateway reads
 * what the row shows now and the LAST launch attempt's readiness (from the outcomes read), never a stale guess.
 */
export function readinessView(row, facts) {
  const md = row?.metadata && typeof row.metadata === 'object' ? row.metadata : {}
  const defect = launchRequestDefect(row)
  const lastLaunch = (Array.isArray(facts?.requests) ? facts.requests : []).find((r) => r?.capability_id === AUTOPILOT_REQUESTS.request_campaign_launch.capability_id && r.state !== 'pending' && r.state !== 'executing') || null
  return {
    known_blockers: defect ? defect.defects : [],
    fix: defect ? defect.fix : null,
    plan: { contact_window: { start: hhmm(row?.contact_window_start), end: hhmm(row?.contact_window_end) }, send_interval_seconds: n(row?.send_interval_seconds), daily_cap: n(row?.daily_cap), total_cap: n(row?.total_cap), campaign_size: md.composer_campaign_size || null },
    last_launch_check: lastLaunch ? { approval_id: lastLaunch.approval_id, state: lastLaunch.state, code: lastLaunch.code || null, guard_code: lastLaunch.guard_code || null, blocker_codes: Array.isArray(lastLaunch.blocker_codes) ? lastLaunch.blocker_codes : [], readiness_state: lastLaunch.readiness_state || null, launch_ready: lastLaunch.launch_ready ?? null, at: lastLaunch.decided_at || null } : null,
    launch_ready: lastLaunch?.launch_ready ?? null,
    computed: 'the full readiness is computed by the launch on the freshly built audience; known_blockers are what the campaign row shows now',
  }
}

/** sha256 over the sorted, de-duplicated property ids joined by newlines: the audience's identity without the ids. */
export function audienceDigest(ids) {
  return crypto.createHash('sha256').update([...new Set((ids || []).map(String))].sort().join('\n')).digest('hex')
}
/** Pinned properties with a contact that may not be contacted (and STOP on a named lead): count + reason codes. */
async function ineligiblePins(propertyIds, threadIds, reads) {
  if (typeof reads.audienceEligibility !== 'function') throw gwErr('unavailable', 'AUDIENCE_CHECK_UNAVAILABLE', 'the audience eligibility read is not available; no draft is made without it')
  const rowsOf = await reads.audienceEligibility(propertyIds)
  const bad = new Set(); const reasons = new Set()
  for (const r of rowsOf) if (r.reasons.length) { bad.add(r.property_id); r.reasons.forEach((x) => reasons.add(x)) }
  for (const tid of threadIds) {
    const t = await reads.thread(tid)
    const p = t && typeof reads.permission === 'function' ? await reads.permission(t) : null
    if (p?.blocked) { bad.add(String(t.property_id)); p.reasons.forEach((x) => reasons.add(x)) }
  }
  return { count: bad.size, reasons: [...reasons].sort() }
}

export const CAMPAIGN_ACTIONS = Object.freeze([CREATE_DRAFT_SPEC, ...AUTOPILOT_ACTIONS])
export const CAMPAIGN_READS = Object.freeze([GET_CAMPAIGN_SPEC])
export const CAMPAIGN_NAMES = Object.freeze([...CAMPAIGN_ACTIONS, ...CAMPAIGN_READS].map((s) => s.name))
