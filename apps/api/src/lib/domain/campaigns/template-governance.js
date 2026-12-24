/**
 * Outbound template governance.
 *
 * `ownership_template_rotation_control` is the system of record for whether a
 * template may go out on the wire. Until now nothing in the campaign assignment
 * path consulted it, so assignment and governance were two disconnected
 * systems that happened to share a table of templates.
 *
 * Production state that motivated this (measured 2026-08-17, read-only), across
 * the 1,331 ready targets that carried a template_id:
 *
 *     rotation_status = 'pause' (daily_cap 0) ....... 593 targets
 *     absent from rotation control entirely ......... 699 targets
 *     rotation-approved ('testing') .................  39 targets
 *
 * So ~97% of assigned templates were ones governance either paused outright or
 * had never seen. Those targets were still presented as send-ready.
 *
 * POLICY: FAIL CLOSED
 * A template absent from rotation control is NOT eligible.
 *
 * This is the deliberate choice, not an accident of implementation. The
 * alternative — treating "ungoverned" as "allowed" — makes the control table
 * a denylist, which means any of the 8,715 active templates is sendable until
 * somebody remembers to pause it. That inverts the safety property: the default
 * for an unreviewed template becomes "ship it".
 *
 * The cost is visible and bounded: governance currently covers 21 templates, so
 * fail-closed sharply narrows the eligible pool. That is the correct signal —
 * it reports the true size of the reviewed catalog instead of masking it. The
 * remedy is to govern more templates, not to loosen the gate.
 *
 * This applies where the governance system applies: the ownership-check
 * rotation surface. `governanceApplies()` is the single place that decides
 * that, so the blast radius of the policy is explicit rather than implied.
 */

const clean = (value) => String(value ?? "").trim();
const lower = (value) => clean(value).toLowerCase();

/**
 * Rotation states that permit outbound send. Anything not listed here blocks,
 * including unknown/new states — an unrecognised status is not a licence.
 */
// 'scale' is the table's own CHECK vocabulary (scale | testing | pause |
// disabled); it was missing here, so promoting a template to 'scale' would
// have silently blocked it.
const SENDABLE_ROTATION_STATUSES = new Set(["active", "testing", "promote", "scale"]);

/** Reason codes. Stable strings — they land in target metadata and logs. */
export const GOVERNANCE_REASONS = {
  OK: "governed_ok",
  ABSENT: "governance_absent",
  PAUSED: "governance_paused",
  INACTIVE: "template_inactive",
  NO_CAP: "governance_daily_cap_zero",
  CAP_EXHAUSTED: "governance_daily_cap_exhausted",
  NO_BODY: "template_body_empty",
  UNMEASURABLE: "governance_unmeasurable",
  OPERATOR_BLOCKED: "template_operator_blocked",
  UNREVIEWED_ALLOWED: "governance_absent_allowed_unreviewed",
};

/**
 * Does the rotation-control system govern this template surface at all?
 *
 * Rotation control is scoped to the ownership-check outbound surface. Applying
 * it to unrelated use cases would block traffic it was never designed to
 * describe, so the scope is stated once, here.
 */
export function governanceApplies(useCase) {
  return lower(useCase) === "ownership_check";
}

/**
 * Index rotation-control rows by template_id for O(1) lookup.
 */
export function indexGovernance(rows = []) {
  const byId = new Map();
  for (const row of rows) {
    const id = clean(row?.template_id);
    if (id) byId.set(id, row);
  }
  return byId;
}

/**
 * Decide whether one template may be selected for outbound send.
 *
 * @returns {{ok: boolean, reason: string, detail?: string}}
 */
export function evaluateTemplateGovernance(template, governanceRow, options = {}) {
  return evaluateRotationEligibility(template, governanceRow, options);
}

/**
 * Policy for a template with NO rotation-control row (never reviewed).
 *
 *   DENY  — fail closed (the documented policy; target assignment and
 *           target-one enqueue have always used it).
 *   ALLOW — "unreviewed but usable". The bulk campaign planner used this
 *           implicitly — it only ever subtracted governed-and-paused ids — so
 *           8 of the 2026-10-07 English first-touch templates were ungoverned
 *           while target-one enqueue would have refused every one of them.
 *
 * Both paths now go through evaluateRotationEligibility; the planner passes
 * its policy explicitly (system_control.template_governance_fail_closed flips
 * it to DENY once the ungoverned catalogue has rotation rows).
 */
export const UNGOVERNED_POLICY = Object.freeze({ DENY: "deny", ALLOW: "allow_unreviewed" });

/**
 * THE eligibility verdict for one template on the rotation surface. Every
 * path that selects or admits a first-touch template asks this function:
 * target assignment and target-one enqueue (applyGovernance), the bulk
 * planner's render pool (supabase-candidate-feeder renderOutboundTemplateCore)
 * and the reviewed-but-refused set (governanceExcludedTemplateIds).
 *
 * options:
 *   applies          — governance scope (governanceApplies(useCase)); default true
 *   ungoverned       — UNGOVERNED_POLICY; default DENY (fail closed)
 *   usedToday        — sends already placed today for this template. When given
 *                      it is what the DAILY cap is compared with (the rolling
 *                      40-day counter it replaces is not a daily figure).
 *   blockedTemplateIds — operator blocklist (system_control.sms_blocked_template_ids)
 *
 * @returns {{ok: boolean, reason: string, detail?: string, weight: number}}
 */
export function evaluateRotationEligibility(template, governanceRow, options = {}) {
  const applies = options.applies !== false;
  const ungoverned = options.ungoverned === UNGOVERNED_POLICY.ALLOW ? UNGOVERNED_POLICY.ALLOW : UNGOVERNED_POLICY.DENY;
  const templateId = clean(template?.template_id || template?.id);

  // Properties of the template itself are checked regardless of governance
  // scope — an inactive template or one with no body can never be sent, and a
  // body we cannot read is content we cannot audit.
  if (template?.is_active !== true) {
    return { ok: false, reason: GOVERNANCE_REASONS.INACTIVE, detail: templateId };
  }
  if (!clean(template?.template_body)) {
    return { ok: false, reason: GOVERNANCE_REASONS.NO_BODY, detail: templateId };
  }

  const blocked = options.blockedTemplateIds;
  if (blocked && typeof blocked.has === "function" && blocked.has(templateId)) {
    return { ok: false, reason: GOVERNANCE_REASONS.OPERATOR_BLOCKED, detail: templateId, weight: 0 };
  }

  if (!applies) return { ok: true, reason: GOVERNANCE_REASONS.OK, weight: 1 };

  if (!governanceRow) {
    if (ungoverned === UNGOVERNED_POLICY.ALLOW) {
      return { ok: true, reason: GOVERNANCE_REASONS.UNREVIEWED_ALLOWED, detail: templateId, weight: 1 };
    }
    return { ok: false, reason: GOVERNANCE_REASONS.ABSENT, detail: templateId };
  }

  const status = lower(governanceRow.rotation_status);
  if (!SENDABLE_ROTATION_STATUSES.has(status)) {
    return {
      ok: false,
      reason: GOVERNANCE_REASONS.PAUSED,
      detail: `${templateId}:${status || "unset"}`,
    };
  }

  // Cap arithmetic. `null`/`undefined` mean "not measured", which is not the
  // same as zero — coercing an unreadable cap to 0 would block, and coercing it
  // to Infinity would allow. Neither guess is honest, so an unmeasurable cap is
  // its own outcome.
  const rawCap = governanceRow.daily_cap;
  if (rawCap === null || rawCap === undefined || rawCap === "") {
    return { ok: false, reason: GOVERNANCE_REASONS.UNMEASURABLE, detail: `${templateId}:daily_cap` };
  }
  const cap = Number(rawCap);
  if (!Number.isFinite(cap)) {
    return { ok: false, reason: GOVERNANCE_REASONS.UNMEASURABLE, detail: `${templateId}:daily_cap` };
  }
  if (cap <= 0) {
    return { ok: false, reason: GOVERNANCE_REASONS.NO_CAP, detail: templateId };
  }

  // Usage against the cap, when the control row reports it. Absent usage is
  // treated as zero used — the cap itself is the binding rail, and this field
  // is a rolling counter rather than a guarantee.
  const hasUsedToday = options.usedToday !== undefined && options.usedToday !== null;
  const used = Number(hasUsedToday ? options.usedToday : (governanceRow.last_40d_total_sent ?? 0));
  if (Number.isFinite(used) && used >= cap) {
    return {
      ok: false,
      reason: GOVERNANCE_REASONS.CAP_EXHAUSTED,
      detail: `${templateId}:${used}/${cap}`,
    };
  }

  return { ok: true, reason: GOVERNANCE_REASONS.OK, weight: rotationTrafficWeight(governanceRow) };
}

/**
 * Rotation share for an eligible template. traffic_weight is the governance
 * row's relative share (1.5 = half again as often as a weight-1 sibling); an
 * absent or non-positive weight on a SENDABLE row means "unweighted" (1), not
 * "never" — never-send is expressed by status/cap, which were checked first.
 */
export function rotationTrafficWeight(governanceRow) {
  const weight = Number(governanceRow?.traffic_weight);
  return Number.isFinite(weight) && weight > 0 ? weight : 1;
}

/**
 * Canonical ordering for the eligible pool.
 *
 * Deterministic selection hashes a seed and indexes into this list, so the list
 * must have one stable order for a given set of templates — otherwise the same
 * target can resolve to different templates on different runs purely because
 * the database returned rows in a different sequence.
 *
 * Order is by governance rank first (so the pool's shape reflects the system's
 * own intent), then language, then stage, then template_id as the unique
 * tiebreak. template_id alone would be sufficient for stability; the leading
 * keys make the ordering semantically meaningful rather than arbitrary.
 */
const ROTATION_RANK = { promote: 0, scale: 0, active: 1, testing: 2 };

export function canonicalTemplateOrder(templates = [], governanceById = new Map()) {
  const rank = (row) => {
    const g = governanceById.get(clean(row?.template_id || row?.id));
    const status = lower(g?.rotation_status);
    return ROTATION_RANK[status] ?? 99;
  };

  return [...templates].sort((left, right) => {
    const byRank = rank(left) - rank(right);
    if (byRank !== 0) return byRank;

    const byLang = lower(left?.language).localeCompare(lower(right?.language));
    if (byLang !== 0) return byLang;

    const byStage = lower(left?.stage_code).localeCompare(lower(right?.stage_code));
    if (byStage !== 0) return byStage;

    // Unique, always-present tiebreak. Guarantees a total order, which is what
    // makes selection reproducible.
    return clean(left?.template_id || left?.id).localeCompare(
      clean(right?.template_id || right?.id)
    );
  });
}

/**
 * Filter a pool to templates governance permits, preserving canonical order.
 *
 * @returns {{eligible: Array, rejected: Array<{template_id: string, reason: string}>}}
 */
export function applyGovernance(templates = [], governanceById = new Map(), useCase = "", options = {}) {
  const applies = governanceApplies(useCase);
  const eligible = [];
  const rejected = [];

  for (const template of canonicalTemplateOrder(templates, governanceById)) {
    const id = clean(template?.template_id || template?.id);
    const verdict = evaluateRotationEligibility(template, governanceById.get(id), { ...options, applies });
    if (verdict.ok) eligible.push(template);
    else rejected.push({ template_id: id, reason: verdict.reason, detail: verdict.detail });
  }

  return { eligible, rejected, governed: applies };
}

/**
 * Load rotation-control rows. Small table (tens of rows), so a single read is
 * sufficient — but it is still ordered and bounded rather than unbounded.
 */
export async function loadGovernance(supabase) {
  const { data, error } = await supabase
    .from("ownership_template_rotation_control")
    .select("template_id, rotation_status, language, daily_cap, traffic_weight, block_reason, last_40d_total_sent")
    .order("template_id", { ascending: true })
    .range(0, 999);

  if (error) throw error;
  return indexGovernance(Array.isArray(data) ? data : []);
}

/**
 * Templates governance has REVIEWED and does not permit (rc-7.1 D8).
 *
 * The bulk campaign planner (createCampaignQueuePlan) never consulted
 * governance: 151 campaign sends 2026-09-28→09-30 used five templates paused
 * since 2026-05-16 (one of them "Paused: opt-out over cap"). This is the set it
 * now excludes: every template with a rotation-control row whose own verdict is
 * not OK — pause / an unknown status / a zero, unmeasurable or exhausted cap.
 * Template-level checks (inactive, empty body) are left to the renderer.
 *
 * DELIBERATELY NOT INCLUDED: templates with no rotation-control row at all.
 * Governance covers 21 of 8,784 templates, so on the bulk path "ungoverned"
 * means "never reviewed", not "rejected"; excluding them would hold almost
 * every non-English seller. Whether the bulk path should fail closed on
 * ungoverned templates (as target assignment and target-one enqueue do) is an
 * owner decision, reported with RC 7.1 D8.
 */
export function governanceExcludedTemplateIds(governanceById = new Map()) {
  const excluded = new Set();
  for (const [templateId, row] of governanceById) {
    const verdict = evaluateRotationEligibility(
      { template_id: templateId, is_active: true, template_body: "governance-only check" },
      row,
      { applies: true }
    );
    if (!verdict.ok) excluded.add(String(templateId));
  }
  return excluded;
}

/**
 * Queue states that did NOT place a message (never left, or were refused
 * before the carrier). Every other state counts against the daily cap.
 */
export const DAILY_CAP_UNCOUNTED_STATUSES = Object.freeze([
  "cancelled",
  "expired",
  "duplicate_blocked",
  "blocked",
  "blocked_by_health_guard",
  "blocked_sender_ineligible",
  "paused_name_missing",
]);

/** Start of the UTC day containing `nowIso` (the planner's day bucket). */
export function utcDayStartIso(nowIso = new Date().toISOString()) {
  const d = new Date(nowIso);
  const t = Number.isFinite(d.getTime()) ? d : new Date();
  return new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate())).toISOString();
}

/**
 * Template ids whose daily cap is binding: governed, sendable status, a
 * positive finite cap. Only these need today's usage counted.
 */
export function cappedSendableTemplateIds(governanceById = new Map()) {
  const ids = [];
  for (const [templateId, row] of governanceById) {
    if (!SENDABLE_ROTATION_STATUSES.has(lower(row?.rotation_status))) continue;
    const cap = Number(row?.daily_cap);
    if (row?.daily_cap === null || row?.daily_cap === undefined || row?.daily_cap === "") continue;
    if (Number.isFinite(cap) && cap > 0) ids.push(String(templateId));
  }
  return ids.sort();
}

const USED_TODAY_PAGE = 1000;

/**
 * Sends placed today (UTC day) per capped template: ONE paged read of today's
 * counted rows, tallied here. (It was one count request per template, written
 * for tens of capped templates; production has about 1,000, which made it half
 * of all database requests.) Pages follow the last id and end only on an empty
 * page, so PostgREST's max-rows can shorten a page but never the figure.
 * Throws on a read failure — an unmeasured cap is not "zero used".
 */
export async function loadTemplateUsedToday(supabase, templateIds = [], nowIso = new Date().toISOString()) {
  const used = new Map(templateIds.map((templateId) => [String(templateId), 0]));
  if (!used.size) return used;
  const since = utcDayStartIso(nowIso);
  const excluded = `(${DAILY_CAP_UNCOUNTED_STATUSES.join(",")})`;
  let last_id = null;
  for (;;) {
    let query = supabase
      .from("send_queue")
      .select("id,template_id")
      .gte("created_at", since)
      .not("template_id", "is", null)
      .not("queue_status", "in", excluded);
    if (last_id !== null) query = query.gt("id", last_id);
    const { data, error } = await query.order("id", { ascending: true }).limit(USED_TODAY_PAGE);
    if (error) throw error;
    if (!Array.isArray(data)) throw new Error("template_daily_usage_unreadable");
    if (!data.length) return used;
    for (const row of data) {
      const templateId = String(row.template_id);
      if (used.has(templateId)) used.set(templateId, used.get(templateId) + 1);
    }
    last_id = data[data.length - 1].id;
  }
}
