// FIRST-TOUCH SILENCE FOLLOW-UPS (founder 2026-12-23: "Yes, turn them on"). A seller who never answered the
// campaign's first text (touch 1, use case ownership_check) gets the approved S1F follow-up copy
// (ownership_check_follow_up), on the ownership-stage cadence of the ONE follow-up policy registry
// (followup-policy-registry.js: ownership_confirmation = no-reply delay 3 days, at most 3 automated follow-ups).
//
// WHY A PLANNER. Production never planned a single one: the delivery trigger (delivery-triggered-followup.js)
// derives the stage plan from message_events.metadata template_use_case, which no campaign touch-1 event has ever
// carried (0 of ~13.8k), the anchor row's language never reached the follow-up (a never-replied thread has no
// seller reply to read it from, so every one would hold language_unknown), and the stage path re-used the
// first-touch pool instead of the S1F copy. Nothing re-read the delivered backlog either (the missed-delivery
// sweep looks back 48 h).
//
// HOW. One pass over the read-only candidate reader (PROPOSED_20261223120000_first_touch_followup_candidates.sql:
// the thread's latest delivered touch 1 / first-touch follow-up + every exclusion fact), keyset-paged by
// thread_key, one page per queue run (run-send-queue.js, beside the lifecycle materialization). The pure evaluator
// decides; a live pass plans each eligible thread through the ONE writer (seller-followup-scheduler.scheduleFollowUp
// → the follow-up lifecycle intent, idempotent per anchor). The lifecycle materializes it (render from the approved
// template in the seller's language, the send-time contact guard, holds, sender health, the recipient-local
// window, ≤ 2 texts per rolling 24 h) and the queue processor dispatches it under every brake.
//
// EXCLUSIONS (each a reason in the report): any seller reply at any time (a responder belongs to the agents);
// anything we sent after the anchor; the opt-out / suppression lists; a suppressed, blocked, archived, terminal,
// non-owner or legal-hold thread; the property sold on any thread; an active automation hold (agents' operator
// holds included); a thread an AGNTEI agent holds (action_gateway.lead_assignments by lead_ref = thread_ref_of(
// thread_key) or thread_id, not released) or the AGNTEI supervisor locked; a campaign the campaign autopilot
// policy excludes (excluded_campaign_ids + NEVER_AUTOPILOT_CAMPAIGN_IDS + excluded_flags such as vacant), for the
// anchor AND for any touch 1 delivered on the thread; a held jurisdiction (default FL, Fla. Stat. 501.059 hold:
// property state from the row or the property, owner mailing state, or a Florida area code); the chain complete;
// an anchor before the explicit backfill instant; a language without approved S1F copy; an unknown / unhealthy
// sender (thread continuity: never another number). THE SAME reader + evaluator re-check the intent's own anchor
// at materialization and at dispatch (recheckFirstTouchIntent): anything that appeared after planning stops it.
//
// SWITCHES (system_control, read fresh every pass; absent / invalid fails closed):
//   followup_first_touch_mode            off (default) | dry_run (report only, writes nothing else) | live
//   followup_first_touch_backfill_since  ISO instant: anchors delivered before it are never planned (required)
//   followup_first_touch_held_states     JSON array of state codes held (absent ⇒ ["FL"]; [] lifts every hold)
//   followup_execution_mode = live       required for live (the lifecycle is the only writer that can send)
// Report: followup_first_touch_report (the last completed pass); progress: followup_first_touch_cursor.
// Rollback: followup_first_touch_mode = 'off'. No new plans; planned intents are not claimed (they keep their
// place, no attempt spent); a materialized unsent row is CANCELLED at dispatch (its intent closes; back on, the
// planner plans a fresh intent for that anchor, so nothing ages past the final gate's 24 h re-authorization).
import { NEVER_AUTOPILOT_CAMPAIGN_IDS, excludedFlagOf } from '../campaigns/campaign-autopilot-policy.js'
import { resolveFollowUpPolicyForStage } from '../seller-flow/followup-policy-registry.js'
import { personaValue, extractSignedPersonaName } from '../outbound/outbound-persona.js'
import { personalizeTemplate } from '../../sms/personalize_template.js'
import { prepareRenderedSmsForQueue } from '../../sms/sanitize.js'

// v2 (2026-12-23 live incident: 50 of 50 materialized April intents had no renderable template): the plan carries
// the anchor's resolved render context and the fillable template ids. v3 (review of 55379719): the name and the
// address are the ones touch 1 actually showed; the chosen copy is rendered at plan time. An older plan is
// superseded and re-planned
export const FIRST_TOUCH_SILENCE_VERSION = 'first-touch-silence.v3'
export const FIRST_TOUCH_KIND = 'first_touch_silence'
export const FIRST_TOUCH_SOURCE = 'first_touch_silence'
export const FIRST_TOUCH_MODE_KEY = 'followup_first_touch_mode'
export const FIRST_TOUCH_MODES = Object.freeze(['off', 'dry_run', 'live'])
export const FIRST_TOUCH_BACKFILL_SINCE_KEY = 'followup_first_touch_backfill_since'
export const FIRST_TOUCH_HELD_STATES_KEY = 'followup_first_touch_held_states'
export const FIRST_TOUCH_REPORT_KEY = 'followup_first_touch_report'
export const FIRST_TOUCH_CURSOR_KEY = 'followup_first_touch_cursor'
export const FIRST_TOUCH_ANCHOR_USE_CASE = 'ownership_check'
export const FIRST_TOUCH_FOLLOWUP_USE_CASE = 'ownership_check_follow_up'
export const FIRST_TOUCH_STAGE = 'ownership_confirmation'
export const CANDIDATES_RPC = 'followup_first_touch_candidates'
/** Technical paging of the read-only candidate scan (one page per queue run). Not a send limit. */
export const CANDIDATE_PAGE_SIZE = 500
export const DEFAULT_HELD_STATES = Object.freeze(['FL'])
/** Florida area codes (Fla. Stat. 501.059 protects Florida recipients; the number may sit outside the property state). */
export const FL_AREA_CODES = Object.freeze(['239', '305', '321', '324', '352', '386', '407', '448', '561', '645', '656', '689', '727', '728', '754', '772', '786', '813', '850', '863', '904', '941', '954'])
const AREA_CODES_BY_STATE = Object.freeze({ FL: FL_AREA_CODES })

const clean = (v) => String(v ?? '').trim()
const lower = (v) => clean(v).toLowerCase()
const toMs = (v) => { const t = Date.parse(clean(v)); return Number.isFinite(t) ? t : null }
const HOUR_MS = 3_600_000

const BLOCKED_CONTACTABILITY = new Set(['opted_out', 'opt_out', 'dnc', 'do_not_contact', 'do_not_text', 'invalid', 'invalid_number', 'provider_blacklisted', 'wrong_number', 'wrong_person', 'suppressed', 'blocked', 'no_contact'])
const CLOSED_DISPOSITIONS = new Set(['opt_out', 'opted_out', 'stop', 'dnc', 'do_not_contact', 'wrong_number', 'wrong_person', 'not_owner', 'non_owner', 'property_specific_non_owner', 'former_owner', 'former_owner_respondent', 'sold', 'sold_property', 'suppressed', 'unqualified', 'declined_unverified', 'ownership_declined_unverified', 'hostile_or_legal', 'dead', 'closed', 'not_interested'])
const TERMINAL_STAGES = new Set(['closed', 'dead', 'closed_lost'])
const TERMINAL_THREAD_STATUSES = new Set(['opted_out', 'opt_out', 'dnc', 'do_not_contact', 'wrong_number', 'wrong_person', 'dead', 'suppressed', 'closed_lost', 'not_owner'])
const UNHEALTHY_SENDER = new Set(['disabled', 'inactive', 'failed', 'blocked', 'retired', 'paused', 'suspended', 'cooling', 'cooldown', 'quarantined'])

// ── switches (pure) ──────────────────────────────────────────────────────────
export function resolveFirstTouchMode(raw) {
  const v = lower(raw).replace(/[-\s]+/g, '_')
  return FIRST_TOUCH_MODES.includes(v) ? v : 'off'
}
/** Absent / blank / unparseable ⇒ the default hold (FL). An explicit [] lifts every hold. */
export function resolveHeldStates(raw) {
  if (raw === null || raw === undefined || clean(raw) === '') return [...DEFAULT_HELD_STATES]
  let v = raw
  if (typeof v === 'string') { try { v = JSON.parse(v) } catch { return [...DEFAULT_HELD_STATES] } }
  if (!Array.isArray(v)) return [...DEFAULT_HELD_STATES]
  const out = v.map((s) => clean(s).toUpperCase()).filter((s) => /^[A-Z]{2}$/.test(s))
  if (out.length !== v.length) return [...DEFAULT_HELD_STATES]
  return [...new Set(out)]
}
export function resolveBackfillSince(raw) {
  const ms = toMs(raw)
  return ms == null ? null : new Date(ms).toISOString()
}
/** The ownership-stage cadence from THE registry (no number of its own). */
export function firstTouchCadence() {
  const { policy } = resolveFollowUpPolicyForStage(FIRST_TOUCH_STAGE)
  const days = Number(policy?.no_reply_delay_days)
  return {
    enabled: policy?.enabled === true && Number.isFinite(days) && days > 0,
    delay_hours: Number.isFinite(Number(policy?.no_reply_delay_hours)) ? Number(policy.no_reply_delay_hours) : days * 24,
    max_followups: Number(policy?.max_automated_followups) || 0,
  }
}

/** The state codes a thread's evidence names (property state, owner mailing state, area code). Pure. */
export function heldJurisdictionOf(c = {}, heldStates = DEFAULT_HELD_STATES) {
  const held = new Set((heldStates || []).map((s) => clean(s).toUpperCase()))
  if (!held.size) return null
  for (const st of [clean(c.property_state).toUpperCase(), clean(c.mailing_state).toUpperCase()]) if (st && held.has(st)) return st
  const digits = clean(c.thread_key).replace(/\D/g, '')
  const npa = digits.length === 11 && digits.startsWith('1') ? digits.slice(1, 4) : digits.length === 10 ? digits.slice(0, 3) : ''
  if (npa) for (const st of held) if ((AREA_CODES_BY_STATE[st] || []).includes(npa)) return st
  return null
}

/** Is this campaign excluded by the campaign autopilot policy (ids, never-autopilot ids, excluded flags)? Pure. */
export function campaignExclusionOf(c = {}, policy = null) {
  const id = lower(c.campaign_id)
  if (!id) return null
  const ids = new Set([...(policy?.excluded_campaign_ids || []), ...NEVER_AUTOPILOT_CAMPAIGN_IDS].map(lower))
  if (ids.has(id)) return 'campaign_excluded'
  const flag = policy ? excludedFlagOf(policy, { id: c.campaign_id, name: c.campaign_name, metadata: c.campaign_metadata || {} }) : null
  return flag ? `campaign_excluded_flag:${lower(flag).replace(/[^a-z0-9_]/g, '_').slice(0, 30)}` : null
}

/**
 * Every rule for one candidate (a row of followup_first_touch_candidates). Pure.
 * @returns {{ eligible: boolean, reason: string, plan?: object }}
 */
export function evaluateFirstTouchCandidate(c = {}, {
  now = new Date(), cadence = firstTouchCadence(), heldStates = DEFAULT_HELD_STATES, policy = null,
  approvedLanguages = [], backfillSince = null, recheck = false,
} = {}) {
  const no = (reason) => ({ eligible: false, reason })
  if (!cadence.enabled) return no('stage_followups_disabled')
  const kind = clean(c.anchor_kind)
  if (kind !== 'touch_1' && kind !== 'first_touch_followup') return no('anchor_not_first_touch')
  if (!clean(c.thread_key) || !clean(c.anchor_id)) return no('anchor_incomplete')
  if (c.any_inbound === true) return no('seller_replied')
  if (c.newer_outbound === true) return no('newer_outbound')
  if (c.on_suppression_list === true) return no('phone_suppressed')
  if (c.automation_suppressed === true) return no('automation_suppressed')
  if (c.is_suppressed === true) return no('thread_suppressed')
  if (BLOCKED_CONTACTABILITY.has(lower(c.contactability_status))) return no(`contact_blocked:${lower(c.contactability_status)}`)
  if (CLOSED_DISPOSITIONS.has(lower(c.disposition))) return no(`disposition_closed:${lower(c.disposition)}`)
  if (TERMINAL_STAGES.has(lower(c.lifecycle_stage))) return no(`terminal_stage:${lower(c.lifecycle_stage)}`)
  if (TERMINAL_THREAD_STATUSES.has(lower(c.thread_status))) return no(`thread_terminal:${lower(c.thread_status)}`)
  if (c.legal_hold === true) return no('legal_hold')
  if (c.property_sold === true) return no('property_sold')
  if (c.archived === true) return no('thread_archived')
  if (c.automation_hold === true) return no('automation_hold')
  if (c.agent_assigned === true) return no('agntei_agent_owned')
  if (c.supervisor_locked === true) return no('supervisor_locked')
  const campaign = campaignExclusionOf(c, policy)
  if (campaign) return no(campaign)
  // an excluded campaign that delivered ANY touch 1 on this thread excludes the thread (not only the latest anchor's)
  for (const tc of Array.isArray(c.thread_campaigns) ? c.thread_campaigns : []) {
    const other = campaignExclusionOf({ campaign_id: tc?.id, campaign_name: tc?.name, campaign_metadata: tc?.metadata || {} }, policy)
    if (other) return no(`thread_${other}`)
  }
  const st = heldJurisdictionOf(c, heldStates)
  if (st) return no(`held_jurisdiction:${st}`)
  // recheck (materializer / dispatch gate, on the intent's own anchor): the chain step and the planned marker
  // describe THIS intent, so they are not re-judged there
  const step = Math.max(0, Number(c.prior_followups) || 0)
  if (!recheck && step >= cadence.max_followups) return no('chain_complete')
  if (!recheck && c.planned_for_anchor === true) return no('already_planned')
  const delivered_ms = toMs(c.delivered_at) ?? toMs(c.sent_at)
  if (delivered_ms == null) return no('anchor_delivered_at_missing')
  const since_ms = toMs(backfillSince)
  if (since_ms == null) return no('backfill_since_missing')
  if (kind === 'touch_1' && delivered_ms < since_ms) return no('before_backfill_since')
  const language = clean(c.language)
  if (!language) return no('language_unknown')
  if (!(approvedLanguages || []).some((l) => lower(l) === lower(language))) return no(`language_no_approved_copy:${language.replace(/[^A-Za-z ()-]/g, '').slice(0, 40)}`)
  if (c.sender_found !== true || !clean(c.from_phone_number)) return no('sender_unknown')
  const sh = [lower(c.sender_status), lower(c.sender_health)].find((s) => UNHEALTHY_SENDER.has(s))
  if (sh) return no(`sender_unhealthy:${sh}`)
  const now_ms = now instanceof Date ? now.getTime() : toMs(now) ?? Date.now()
  const due_ms = delivered_ms + cadence.delay_hours * HOUR_MS
  return {
    eligible: true,
    reason: 'first_touch_silence_eligible',
    plan: { step, step_label: `fu${step + 1}`, anchor_at: new Date(delivered_ms).toISOString(), due_at: new Date(due_ms).toISOString(), due_now: due_ms <= now_ms, language, delay_hours: cadence.delay_hours },
  }
}

// ── render context (founder rule: never a body with a missing name, never "Hi ,") ──────────────────────
const objOf = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {})
const firstClean = (list) => { for (const v of list) { const x = clean(v); if (x) return x } return null }
/** The placeholder names a template body uses (aliases folded: first_name → seller_first_name, city → property_city). */
export function templatePlaceholders(body = '') {
  const alias = { first_name: 'seller_first_name', city: 'property_city' }
  return [...new Set([...String(body).matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g)].map((m) => alias[m[1].toLowerCase()] || m[1].toLowerCase()))]
}
/**
 * Entity words on WORD boundaries. no-response-followup.js#confidentFirstName matches several of them as bare
 * substrings, so it refuses real first names ("Theresa" contains "there", "Banks" contains "bank"); a greeting is
 * judged here with bounded words instead.
 */
export const ENTITY_WORD_RE = new RegExp('\\b(?:' + [
  // legal forms
  'llc', 'l\\.l\\.c\\.?', 'pllc', 'llp', 'lllp', 'lp', 'ltd', 'inc', 'incorporated', 'corp', 'corporation', 'co',
  // entity nouns, singular / plural / derived forms (whole words only: Theresa, Therese, Banks, Estella stay names)
  'compan(?:y|ies)', 'trusts?', 'trustees?', 'tr', 'rev liv', 'estates?', 'partners(?:hip)?s?', 'groups?', 'holdings?',
  'associat(?:es|ion)s?', 'ventures?', 'enterprises?', 'foundations?', 'church(?:es)?', 'ministr(?:y|ies)', 'rentals?', 'homes',
  'propert(?:y|ies)', 'bank', 'management', 'realty', 'investments?', 'owners?', 'residents?', 'there',
  // Spanish
  'inversiones', 'propiedades', 'sociedad', 'compa[ñn][ií]as?', 'fideicomisos?', 'iglesias?', 'ministerios?', 'sucesi[oó]n', 'herederos', 'bienes ra[ií]ces',
].join('|') + ')\\b', 'i')
/** Pure. A confident PERSON first name from a name value ("MARIA LOPEZ" → Maria), or null (entity, digits, not name-shaped). */
export function personFirstName(value) {
  const raw = clean(value)
  if (!raw || /\d/.test(raw) || ENTITY_WORD_RE.test(raw)) return null
  const first = raw.split(/\s+/)[0]
  if (!/^[\p{L}][\p{L}'’-]{1,19}$/u.test(first)) return null
  return titleCaps(first.charAt(0).toUpperCase() + first.slice(1))
}
const titleCaps = (n) => (n && n.length > 1 && n === n.toUpperCase() ? n.charAt(0) + n.slice(1).toLowerCase() : n)
const GREETING_RE = /^\s*(?:hi|hey|hello|hola|ol[aá])[\s,]+([^,.!?;:¡¿\n]+)/i
/**
 * Words that open a greeted phrase WITHOUT naming a person ("Hi this is Alex", "Hola soy Alex", "Hello my name is",
 * "Hi Homeowner", "Hi Neighbor", "Hi there", "Hola buenas tardes") — EN + ES + PT. Checked BEFORE the person-name
 * test, which only knows entity words. A first greeted word in this set ⇒ touch 1 greeted no person.
 */
export const GREETING_NON_NAME_WORDS = Object.freeze(new Set([
  'this', 'these', 'that', 'those', 'it', "it's", 'its', 'is', 'soy', 'es', 'my', 'mi', 'i', "i'm", 'im', 'me', 'we', "we're", 'our', 'us',
  'there', 'hope', 'hoping', 'good', 'buenas', 'buenos', 'buen', 'bom', 'boa', 'aqui', 'aquí', 'sou', 'meu', 'eu',
  'owner', 'owners', 'homeowner', 'homeowners', 'neighbor', 'neighbors', 'neighbour', 'neighbours', 'friend', 'friends', 'amigo', 'amiga', 'vecino', 'vecina',
  'sir', 'madam', "ma'am", 'maam', 'mam', 'señor', 'senor', 'señora', 'senora', 'mr', 'mrs', 'ms', 'dear',
  'family', 'household', 'resident', 'residents', 'heir', 'heirs', 'all', 'everyone', 'folks', 'team',
  'hi', 'hey', 'hello', 'hola', 'ola', 'olá', 'again',
]))
/** Any of these ANYWHERE in the greeted phrase: a household, never one person ("Hi Smith Family"). */
const GREETING_GROUP_WORDS = new Set(['family', 'household', 'resident', 'residents', 'heir', 'heirs', 'familia', 'herederos'])
const greetWords = (phrase) => clean(phrase).replace(/[’`]/g, "'").split(/\s+/).map((w) => w.toLowerCase().replace(/^['"(]+|['")]+$/g, '')).filter(Boolean)
/**
 * Pure. What touch 1's greeting addressed:
 *   { kind: 'none' }                   no "Hi/Hey/Hello/Hola/Olá …" opening
 *   { kind: 'no_person' }              the greeting named nobody ("Hi this is Alex", "Hi Homeowner", "Hi Smith Family")
 *   { kind: 'entity' }                 the greeting named an entity ("Hi ACME HOLDINGS LLC"): never cut to a first name,
 *                                      never replaced by a records name (the thread is excluded: greeting_not_a_person)
 *   { kind: 'person', name }           the first name the seller was greeted with
 */
export function greetingOf(body = '') {
  const m = GREETING_RE.exec(String(body ?? ''))
  if (!m) return { kind: 'none' }
  const words = greetWords(m[1]).slice(0, 4)
  if (!words.length || GREETING_NON_NAME_WORDS.has(words[0])) return { kind: 'no_person' }
  const phrase = clean(m[1]).split(/\s+/).slice(0, 4).join(' ')
  const name = personFirstName(phrase)
  // a person-shaped first word in a phrase personFirstName refused (an entity word) = an entity greeting ("Smith
  // Family Trust" is an entity, not a household)
  const first = clean(m[1]).split(/\s+/)[0]
  if (!name && /^[\p{L}][\p{L}'’-]{1,19}$/u.test(first) && !/\d/.test(phrase)) return { kind: 'entity' }
  if (words.some((w) => GREETING_GROUP_WORDS.has(w))) return { kind: 'no_person' }
  return name ? { kind: 'person', name } : { kind: 'no_person' }
}
/** Pure. The first name touch 1 greeted the seller with, or null. */
export function greetingNameOf(body = '') {
  const g = greetingOf(body)
  return g.kind === 'person' ? g.name : null
}
const norm = (v) => clean(v).toLowerCase().replace(/\s+/g, ' ')
const streetPart = (v) => clean(String(v ?? '').split(',')[0])
const escapeRe = (v) => String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/**
 * Pure. The address EXACTLY as touch 1 wrote it: the first candidate (in the fixed precedence) found in the touch-1
 * text as the full string or its street part (before the first comma), bounded on both sides by a
 * non-alphanumeric character or the start / end of the text ("112 Main St" never yields "12 Main St").
 * Returns the text's own spelling; null when none appears.
 */
export function touchAddressOf(body = '', candidates = []) {
  const text = String(body ?? '')
  if (!clean(text)) return null
  for (const c of candidates) {
    for (const form of [clean(c), streetPart(c)]) {
      if (!form) continue
      const re = new RegExp(`(?<![\\p{L}\\p{N}])${form.split(/\s+/).map(escapeRe).join('\\s+')}(?![\\p{L}\\p{N}])`, 'iu')
      const hit = re.exec(text)
      if (hit) return clean(hit[0]).replace(/\s+/g, ' ')
    }
  }
  return null
}
/**
 * Pure. The anchor's render context, consistent with what touch 1 showed the seller:
 *   seller_first_name  the name touch 1 greeted ("Hi/Hey/Hello/Hola/Olá <Name>") when it is a confident person
 *                      first name — whatever the columns / owner records say now. An ENTITY greeting gives no name
 *                      and no fallback (excluded). Only when touch 1 greeted no person: the fixed precedence (columns → metadata.template_variables → metadata.personalization
 *                      → named metadata keys → properties / master_owners), confident names only, ALL-CAPS
 *                      title-cased. greeting_name_used tells which.
 *   property_address   the first candidate (same precedence; full-address fallbacks by their street part) that
 *                      APPEARS in the touch-1 text on word boundaries, spelled as touch 1 wrote it; none appears ⇒
 *                      address_mismatch = true (the thread is excluded)
 *   agent_name         columns → template_variables → personalization → named metadata keys → the name signed in
 *                      the touch-1 body (a persona first name; never a guess)
 *   property_city      template_variables → personalization → metadata → properties
 * @param {{ anchor: object, property?: object|null, owner?: object|null }} a
 */
export function resolveAnchorRenderContext({ anchor = {}, property = null, owner = null } = {}) {
  const m = objOf(anchor.metadata)
  const tv = objOf(m.template_variables)
  const pz = objOf(m.personalization)
  const pc = objOf(m.property_context)
  const p = objOf(property)
  const o = objOf(owner)
  const body = clean(anchor.message_body) || clean(anchor.rendered_message)
  const greeting = greetingOf(body)
  let seller_first_name = greeting.kind === 'person' ? greeting.name : null
  const greeting_name_used = Boolean(seller_first_name)
  // an entity greeting never falls back to the records chain (the thread is excluded: greeting_not_a_person)
  if (!seller_first_name && greeting.kind !== 'entity') {
    for (const v of [anchor.seller_first_name, tv.seller_first_name, tv.first_name, tv.owner_first_name, pz.seller_first_name, pz.first_name,
      m.seller_first_name, m.seller_name, m.seller_display_name, p.owner_1_firstname, o.display_name]) {
      seller_first_name = personFirstName(v)
      if (seller_first_name) break
    }
  }
  let agent_name = null
  for (const v of [anchor.agent_name, tv.agent_name, tv.agent_first_name, pz.agent_name, pz.agent_first_name,
    m.agent_name, m.agent_first_name, m.selected_agent_display_name, m.agent_persona, extractSignedPersonaName(body)]) {
    const pv = personaValue(v)
    if (pv?.first_name) { agent_name = pv.first_name; break }
  }
  const addressCandidates = [anchor.property_address, tv.property_address, pz.property_address, m.property_address, pc.address, p.property_address, p.property_address_full]
  const property_address = touchAddressOf(body, addressCandidates)
  const address_mismatch = !property_address && addressCandidates.some((c) => clean(c))
  const property_city = firstClean([anchor.property_city, tv.property_city, tv.city, pz.property_city, m.property_city, pc.city, p.property_address_city])
  return { seller_first_name, agent_name, property_address, property_city, greeting_name_used, greeting_kind: greeting.kind, address_mismatch }
}

/** Pure. The approved templates (in the anchor's language, not yet sent on the thread) whose EVERY placeholder is filled. */
export function fillableTemplates(templates = [], { language, context = {}, alreadySent = [] } = {}) {
  const sent = new Set((alreadySent || []).map(clean))
  return (templates || [])
    .filter((t) => lower(t.language) === lower(language) && clean(t.template_body) && !sent.has(clean(t.template_id)))
    .filter((t) => templatePlaceholders(t.template_body).every((name) => clean(context[name])))
    // "…123 Main St, Tampa, FL 33602 in Tampa…": a {{property_city}} template is not fillable when the address
    // already names the city
    .filter((t) => !templatePlaceholders(t.template_body).includes('property_city') || !norm(context.property_address).includes(norm(context.property_city)))
    .sort((a, b) => clean(a.template_id).localeCompare(clean(b.template_id)))
}

/** The scheduleFollowUp context for an eligible candidate (the lifecycle intent's row spec). Pure. */
export function buildFirstTouchScheduleContext(c = {}, plan = {}, render = null) {
  const pick = (v) => clean(v) || null
  const ctx = render?.context || {}
  return {
    source: FIRST_TOUCH_SOURCE,
    writer: FIRST_TOUCH_SOURCE,
    followup_kind: FIRST_TOUCH_KIND,
    stage: FIRST_TOUCH_STAGE,
    stage_no_reply_hours: plan.delay_hours,
    followup_anchor_at: plan.anchor_at,
    followup_use_case: FIRST_TOUCH_FOLLOWUP_USE_CASE,
    // one intent per delivered anchor: a replayed pass collapses onto the same intent (lifecycle intent key);
    // after an earlier intent from this anchor closed unsent (switch off at dispatch, a re-check exclusion), a
    // new plan is a NEW key (never a replay of the closed intent)
    followup_dedupe_scope: `first_touch:${clean(c.anchor_id)}${Number(c.closed_for_anchor) > 0 ? `:r${Number(c.closed_for_anchor)}` : ''}`,
    skip_email_lane: true,
    language: plan.language,
    // the RESOLVED render context (resolveAnchorRenderContext), never a raw column that may be empty
    seller_first_name: pick(ctx.seller_first_name),
    property_address: pick(ctx.property_address),
    property_city: pick(ctx.property_city),
    agent_name: pick(ctx.agent_name),
    from_phone_number: pick(c.from_phone_number),
    textgrid_number_id: pick(c.textgrid_number_id),
    timezone: pick(c.timezone),
    market: pick(c.market),
    property_id: pick(c.property_id),
    master_owner_id: pick(c.master_owner_id),
    first_touch_silence: {
      version: FIRST_TOUCH_SILENCE_VERSION,
      anchor_queue_row_id: clean(c.anchor_id),
      anchor_kind: clean(c.anchor_kind),
      anchor_campaign_id: pick(c.campaign_id),
      step: plan.step,
      step_label: plan.step_label,
      anchor_at: plan.anchor_at,
      // the resolver renders ONLY these (every placeholder filled at plan time)
      fillable_template_ids: (render?.templates || []).map((t) => clean(t.template_id)),
    },
  }
}

// ── reads ────────────────────────────────────────────────────────────────────
async function readValue(supabase, key) {
  const r = await supabase.from('system_control').select('value').eq('key', key).maybeSingle()
  if (r?.error) throw r.error
  return r?.data?.value ?? null
}
/** Is the first-touch planner live right now? Fresh read; unreadable ⇒ false (fail closed). */
export async function firstTouchLive({ supabase = null, readSwitch = null } = {}) {
  try {
    const raw = typeof readSwitch === 'function' ? await readSwitch(FIRST_TOUCH_MODE_KEY) : supabase?.from ? await readValue(supabase, FIRST_TOUCH_MODE_KEY) : null
    return resolveFirstTouchMode(raw) === 'live'
  } catch {
    return false
  }
}
async function loadPolicy(supabase) {
  const r = await supabase.from('campaign_autopilot_policy').select('*').order('seq', { ascending: false }).limit(1)
  if (r?.error) throw r.error
  return (Array.isArray(r?.data) ? r.data[0] : null) || { excluded_campaign_ids: [], excluded_flags: [] }
}
async function loadApprovedTemplates(supabase) {
  const r = await supabase.from('sms_templates').select('template_id,language,template_body,quarantine_state').eq('use_case', FIRST_TOUCH_FOLLOWUP_USE_CASE).eq('is_active', true).eq('safe_for_auto_reply', true).limit(200)
  if (r?.error) throw r.error
  return (r?.data || []).filter((t) => clean(t.template_id) && (!clean(t.quarantine_state) || lower(t.quarantine_state) === 'active'))
}

/** The planner's configuration, read fresh (throws on an unreadable read: the caller fails closed). */
export async function loadFirstTouchConfig(supabase) {
  return {
    since: resolveBackfillSince(await readValue(supabase, FIRST_TOUCH_BACKFILL_SINCE_KEY)),
    heldStates: resolveHeldStates(await readValue(supabase, FIRST_TOUCH_HELD_STATES_KEY)),
    policy: await loadPolicy(supabase),
    ...(await (async () => {
      const templates = await loadApprovedTemplates(supabase)
      return { templates, approvedLanguages: [...new Set(templates.map((t) => clean(t.language)).filter(Boolean))] }
    })()),
  }
}

/** The anchor a first-touch silence intent was planned from (row_spec.metadata.first_touch_silence). */
export function firstTouchAnchorOf(intent = {}) {
  const spec = intent?.row_spec && typeof intent.row_spec === 'object' ? intent.row_spec : {}
  const m = spec.metadata && typeof spec.metadata === 'object' ? spec.metadata : {}
  return clean(m.first_touch_silence?.anchor_queue_row_id) || null
}

// reasons that mean the conversation moved on (superseded) rather than a rule closing the contact
const MOVED_ON = new Set(['seller_replied', 'newer_outbound', 'first_touch_anchor_changed'])
/**
 * RE-CHECK of a first-touch silence intent at materialization and at dispatch: the SAME reader and the SAME
 * evaluator on the intent's own anchor, fresh (an AGNTEI assignment, an agent / manual text, a held state or
 * a campaign exclusion that appeared after planning stops it). Never throws.
 * @returns {Promise<{ ok: boolean, reason?: string, transient?: boolean, superseded?: boolean }>}
 */
export async function recheckFirstTouchIntent(intent = {}, { supabase, now = new Date(), config = null } = {}) {
  const anchor = firstTouchAnchorOf(intent)
  const thread_key = clean(intent.thread_key)
  if (!anchor || !thread_key) return { ok: false, reason: 'first_touch_anchor_unknown' }
  // a plan written before the render context was resolved (v1) is never rendered: superseded, the planner re-plans it
  const planVersion = clean(objOf(objOf(intent.row_spec).metadata).first_touch_silence?.version)
  if (planVersion !== FIRST_TOUCH_SILENCE_VERSION) return { ok: false, superseded: true, reason: 'first_touch_plan_stale' }
  if (!supabase?.from || typeof supabase.rpc !== 'function') return { ok: false, transient: true, reason: 'first_touch_recheck_unwired' }
  let cfg = config
  let rows
  try {
    cfg = cfg || await loadFirstTouchConfig(supabase)
    const r = await supabase.rpc(CANDIDATES_RPC, { p_after_thread_key: '', p_limit: 1, p_thread_key: thread_key })
    if (r?.error) throw r.error
    rows = Array.isArray(r?.data) ? r.data : []
  } catch {
    return { ok: false, transient: true, reason: 'first_touch_recheck_unreadable' }
  }
  const c = rows.find((x) => clean(x.thread_key) === thread_key) || null
  if (!c) return { ok: false, reason: 'first_touch_anchor_missing' }
  if (clean(c.anchor_id) !== anchor) return { ok: false, superseded: true, reason: 'first_touch_anchor_changed' }
  const v = evaluateFirstTouchCandidate(c, { now, heldStates: cfg.heldStates, policy: cfg.policy, approvedLanguages: cfg.approvedLanguages, backfillSince: cfg.since, recheck: true })
  if (v.eligible) return { ok: true }
  return { ok: false, superseded: MOVED_ON.has(v.reason), reason: v.reason }
}

// Ids per lookup. The API echoes the whole query string back in a response header, and Node drops a response whose
// headers pass 16 KB ("fetch failed"). About 415 uuids is enough: one page with 433 eligible owners reached it on
// 2026-12-26 and the pass repeated that page for three days, planning nothing. 100 uuids is under 4 KB.
export const LOOKUP_CHUNK_SIZE = 100
const inLookupChunks = async (ids, readChunk) => {
  const out = []
  for (let i = 0; i < ids.length; i += LOOKUP_CHUNK_SIZE) out.push(...await readChunk(ids.slice(i, i + LOOKUP_CHUNK_SIZE)))
  return out
}

/**
 * Batched reads for the render context of a page's eligible candidates: the anchor rows (columns + metadata +
 * body), their property and owner records, and the first-touch follow-up templates already sent per thread.
 * Every lookup goes out in chunks (LOOKUP_CHUNK_SIZE), so a page can hold any number of eligible owners.
 * Throws on an unreadable read (the page fails closed: nothing planned).
 */
export async function loadRenderFacts(supabase, candidates = []) {
  const ids = [...new Set(candidates.map((c) => clean(c.anchor_id)).filter(Boolean))]
  const propIds = [...new Set(candidates.map((c) => clean(c.property_id)).filter(Boolean))]
  const ownerIds = [...new Set(candidates.map((c) => clean(c.master_owner_id)).filter(Boolean))]
  const threads = [...new Set(candidates.map((c) => clean(c.thread_key)).filter(Boolean))]
  const read = async (q) => { const r = await q; if (r?.error) throw r.error; return Array.isArray(r?.data) ? r.data : [] }
  const [anchors, props, owners, sent] = await Promise.all([
    inLookupChunks(ids, (part) => read(supabase.from('send_queue').select('id,seller_first_name,agent_name,property_address,message_body,rendered_message,metadata').in('id', part).limit(part.length))),
    inLookupChunks(propIds, (part) => read(supabase.from('properties').select('property_id,property_address,property_address_full,property_address_city,owner_1_firstname').in('property_id', part).limit(part.length))),
    inLookupChunks(ownerIds, (part) => read(supabase.from('master_owners').select('master_owner_id,display_name').in('master_owner_id', part).limit(part.length))),
    inLookupChunks(threads, (part) => read(supabase.from('send_queue').select('thread_key,template_id,queue_status,metadata').in('thread_key', part).eq('type', 'followup').limit(1000))),
  ])
  const sentBy = new Map()
  for (const r of sent) {
    if (lower(r?.metadata?.followup_kind) !== FIRST_TOUCH_KIND || !clean(r.template_id)) continue
    if (!['sent', 'delivered', 'processing', 'sending'].includes(lower(r.queue_status))) continue
    const k = clean(r.thread_key); if (!sentBy.has(k)) sentBy.set(k, []); sentBy.get(k).push(clean(r.template_id))
  }
  return {
    anchors: new Map(anchors.map((a) => [clean(a.id), a])),
    properties: new Map(props.map((p) => [clean(p.property_id), p])),
    owners: new Map(owners.map((o) => [clean(o.master_owner_id), o])),
    sentBy,
  }
}

/**
 * Render ONE template with the REAL renderer chain the resolver and the materializer use (personalizeTemplate →
 * prepareRenderedSmsForQueue → the materializer's body validation). Pure but for the injected validator.
 * @returns {{ ok: boolean, body?: string, reason?: string }}
 */
export function renderCheck(template = {}, context = {}, { validateBody = null } = {}) {
  const personalization = {
    seller_first_name: context.seller_first_name || null, first_name: context.seller_first_name || null, owner_name: context.seller_first_name || null,
    agent_name: context.agent_name || null, property_address: context.property_address || null,
    property_city: context.property_city || null, city: context.property_city || null,
  }
  const rendered = personalizeTemplate(template.template_body, personalization)
  if (!rendered?.ok || !clean(rendered.text)) return { ok: false, reason: `personalize:${clean(rendered?.reason) || 'failed'}` }
  const prepared = prepareRenderedSmsForQueue({ rendered_message_text: rendered.text, template_id: template.template_id, template_source: 'sms_templates' })
  if (!prepared?.ok || !clean(prepared.text)) return { ok: false, reason: `prepare:${clean(prepared?.reason) || 'failed'}` }
  if (typeof validateBody === 'function') {
    const v = validateBody(prepared.text)
    if (!v?.ok) return { ok: false, reason: `validate:${clean(v?.reason) || 'failed'}` }
  }
  return { ok: true, body: prepared.text }
}

/**
 * Pure (but for the injected body validator). The render plan for one rule-eligible candidate:
 *   { ok: true, context, templates }         every listed template is fillable AND renders through the real chain
 *   { ok: false, reason }                    address_mismatch_touch1 | no_fillable_template | render_failed:<reason>
 */
export function renderPlanFor(c = {}, plan = {}, { facts, templates = [], validateBody = null } = {}) {
  const anchor = facts?.anchors?.get(clean(c.anchor_id))
  if (!anchor) return { ok: false, reason: 'no_fillable_template' }
  const context = resolveAnchorRenderContext({ anchor, property: facts.properties?.get(clean(c.property_id)) || null, owner: facts.owners?.get(clean(c.master_owner_id)) || null })
  if (context.greeting_kind === 'entity') return { ok: false, reason: 'greeting_not_a_person' }
  if (context.address_mismatch) return { ok: false, reason: 'address_mismatch_touch1' }
  const list = fillableTemplates(templates, { language: plan.language, context, alreadySent: facts.sentBy?.get(clean(c.thread_key)) || [] })
  if (!list.length) return { ok: false, reason: 'no_fillable_template' }
  const rendered = list.map((t) => ({ t, r: renderCheck(t, context, { validateBody }) }))
  const good = rendered.filter((x) => x.r.ok).map((x) => x.t)
  if (!good.length) return { ok: false, reason: `render_failed:${clean(rendered[0].r.reason).slice(0, 60)}` }
  return { ok: true, context, templates: good }
}

const parseJson = (raw) => { if (raw && typeof raw === 'object') return raw; try { return JSON.parse(clean(raw) || 'null') } catch { return null } }
const bump = (o, k, n = 1) => { o[k] = (o[k] || 0) + n }
const tallyKey = (reason) => clean(reason).slice(0, 80) || 'unknown'

/**
 * ONE page of the planner pass. Never throws (a failure is a code in the result).
 * time_budget_ms (optional): stop inside the page once the budget is used (at least one candidate is always
 * handled) and save the cursor at the last candidate handled, so the next pass continues right after it.
 * @param {{ supabase: object, now?: Date, pageSize?: number, time_budget_ms?: number, nowMs?: () => number, scheduleImpl?: Function, lifecycleLiveImpl?: Function, writeValues?: Function }} deps
 */
export async function runFirstTouchSilencePass(deps = {}) {
  const { supabase } = deps
  const now = deps.now instanceof Date ? deps.now : new Date()
  if (!supabase?.from || typeof supabase.rpc !== 'function') return { code: 'FIRST_TOUCH_UNWIRED' }
  const clock = deps.nowMs || Date.now
  const deadline = Number(deps.time_budget_ms) > 0 ? clock() + Number(deps.time_budget_ms) : null
  let mode
  try { mode = resolveFirstTouchMode(await readValue(supabase, FIRST_TOUCH_MODE_KEY)) } catch { return { code: 'FIRST_TOUCH_SWITCH_UNREADABLE' } }
  if (mode === 'off') return { code: 'FIRST_TOUCH_OFF', mode }
  const writeValues = deps.writeValues || (async (pairs) => {
    const at = now.toISOString()
    const rows = Object.entries(pairs).map(([key, value]) => ({ key, value: typeof value === 'string' ? value : JSON.stringify(value), updated_at: at }))
    const r = await supabase.from('system_control').upsert(rows, { onConflict: 'key' })
    if (r?.error) throw r.error
  })
  let since, heldStates, policy, approvedLanguages, templates, cursor
  try {
    ;({ since, heldStates, policy, approvedLanguages, templates } = await loadFirstTouchConfig(supabase))
    cursor = parseJson(await readValue(supabase, FIRST_TOUCH_CURSOR_KEY)) || {}
  } catch (error) {
    return { code: 'FIRST_TOUCH_CONFIG_UNREADABLE', mode, error: clean(error?.message).slice(0, 120) }
  }
  if (!since) return { code: 'FIRST_TOUCH_BACKFILL_SINCE_MISSING', mode }
  if (mode === 'live') {
    const lifecycleLive = deps.lifecycleLiveImpl || (async () => (await import('./followup-lifecycle.js')).lifecycleLive({ supabase }))
    if (!(await lifecycleLive())) return { code: 'FIRST_TOUCH_LIFECYCLE_NOT_LIVE', mode }
  }
  // a pass is bound to its mode: a mode change starts a fresh pass (a dry-run tally never leaks into a live one)
  if (cursor.mode !== mode || !clean(cursor.pass_started_at)) cursor = { mode, after: '', pass_started_at: now.toISOString(), pages: 0, examined: 0, reasons: {}, eligible: 0, eligible_due_now: 0, eligible_by_language: {}, eligible_by_step: {}, planned: 0, replayed: 0, plan_refused: {} }
  const pageSize = Number(deps.pageSize) > 0 ? Math.floor(Number(deps.pageSize)) : CANDIDATE_PAGE_SIZE
  const r = await supabase.rpc(CANDIDATES_RPC, { p_after_thread_key: clean(cursor.after), p_limit: pageSize, p_thread_key: null })
  if (r?.error) return { code: 'FIRST_TOUCH_CANDIDATES_UNREADABLE', mode, error: clean(r.error.message).slice(0, 120) }
  const rows = Array.isArray(r?.data) ? r.data : []
  const cadence = firstTouchCadence()
  // lifecycle_required: this planner writes intents only. Without it, the lifecycle switch turned off in the
  // middle of a page made the scheduler write body-less send_queue rows instead (incident 2026-12-24).
  const schedule = deps.scheduleImpl || (async (thread_key, context, ...rest) => {
    const m = await import('../seller-flow/seller-followup-scheduler.js')
    return m.scheduleFollowUp(m.STAGE_NO_REPLY_FOLLOWUP_INTENT, thread_key, { ...context, lifecycle_required: true }, ...rest)
  })
  const page = { examined: 0, eligible: 0, planned: 0 }
  // the materializer's own body validation (lazy: the lifecycle module imports this one)
  const validateBody = deps.validateBodyImpl || (await import('./followup-lifecycle.js')).validateMaterializedBody
  const verdicts = rows.map((c) => ({ c, v: evaluateFirstTouchCandidate(c, { now, cadence, heldStates, policy, approvedLanguages, backfillSince: since }) }))
  // the render context of every rule-eligible candidate, in one batch (an unreadable read plans nothing)
  let facts
  try {
    facts = await (deps.loadRenderFactsImpl || loadRenderFacts)(supabase, verdicts.filter((x) => x.v.eligible).map((x) => x.c))
  } catch (error) {
    return { code: 'FIRST_TOUCH_RENDER_FACTS_UNREADABLE', mode, error: clean(error?.message).slice(0, 120) }
  }
  let after = clean(cursor.after)
  for (const { c, v: verdict } of verdicts) {
    if (deadline !== null && page.examined > 0 && clock() >= deadline) break
    after = clean(c.thread_key)
    page.examined += 1
    cursor.examined += 1
    let v = verdict
    let render = null
    if (v.eligible) {
      const rp = renderPlanFor(c, v.plan, { facts, templates, validateBody })
      // a thread whose copy cannot be rendered exactly as touch 1 spoke to it is excluded HERE (counted), in dry_run
      // and live alike: never planned-then-not_executable
      if (rp.ok) render = rp
      else v = { eligible: false, reason: rp.reason }
    }
    bump(cursor.reasons, tallyKey(v.reason))
    if (!v.eligible) continue
    page.eligible += 1
    cursor.eligible += 1
    if (v.plan.due_now) cursor.eligible_due_now += 1
    if (render && !render.context.agent_name) bump(cursor, 'eligible_without_agent_name')
    if (render?.context.greeting_name_used) bump(cursor, 'eligible_greeting_name_used')
    bump(cursor.eligible_by_language, v.plan.language)
    bump(cursor.eligible_by_step, v.plan.step_label)
    if (mode !== 'live') continue
    let s
    try { s = await schedule(clean(c.thread_key), buildFirstTouchScheduleContext(c, v.plan, render), supabase) } catch (error) { s = { ok: false, reason: `schedule_threw:${clean(error?.message).slice(0, 40)}` } }
    if (s?.ok && s.followup_created) { page.planned += 1; cursor.planned += 1 } else if (s?.idempotent_replay || s?.reason === 'duplicate_followup_exists') cursor.replayed += 1
    else bump(cursor.plan_refused, clean(s?.reason).slice(0, 60) || 'unknown')
    // switched off mid-page: stop here; the cursor is not saved, so this page is planned again (idempotent)
    // once the lifecycle is live
    if (s?.reason === 'followup_lifecycle_not_live') return { code: 'FIRST_TOUCH_LIFECYCLE_NOT_LIVE', mode, page }
  }
  cursor.pages += 1
  const partial = page.examined < rows.length
  const done = !partial && rows.length < pageSize
  try {
    if (done) {
      const report = { ...cursor, after: undefined, version: FIRST_TOUCH_SILENCE_VERSION, pass_completed_at: now.toISOString(), backfill_since: since, held_states: heldStates, approved_languages: approvedLanguages, cadence }
      await writeValues({ [FIRST_TOUCH_REPORT_KEY]: report, [FIRST_TOUCH_CURSOR_KEY]: { mode, after: '', pass_started_at: '' } })
    } else {
      await writeValues({ [FIRST_TOUCH_CURSOR_KEY]: { ...cursor, after } })
    }
  } catch (error) {
    return { code: 'FIRST_TOUCH_PROGRESS_WRITE_FAILED', mode, page, error: clean(error?.message).slice(0, 120) }
  }
  return { code: done ? 'FIRST_TOUCH_PASS_COMPLETE' : partial ? 'FIRST_TOUCH_PAGE_PARTIAL' : 'FIRST_TOUCH_PAGE_DONE', mode, page }
}
