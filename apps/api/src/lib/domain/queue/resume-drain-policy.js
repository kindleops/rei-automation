// ─── resume-drain-policy.js ──────────────────────────────────────────────────
// P1 (owner, 2026-10-08): when queue_processor_mode goes back to live, no
// backlog may auto-flush. Today's lifecycle reconcile never stale-expires a
// scheduled / queued row (sms-engine.js isRowEligibleForStaleExpiration:
// "never stale-expire scheduled or queued rows"), so every overdue row would
// be claimable at once, bounded only by batch size and caps.
//
// This is the pure per-row decision for a RESUME DRAIN. NOT WIRED: the
// intended caller is a 'resume_drain' pass run once before the runner claims
// rows (it needs the dispatch-path change the owner approves). Every row it
// lets through is still re-gated individually at dispatch (send-time guard,
// caps, pacing, contact window) — this policy only decides send / re-plan /
// re-evaluate / hold, and never touches sender, campaign or template fields.
//
//   auto-reply / reply      overdue > REPLY_STALE_MIN  -> reevaluate (never send a stale reply)
//   manual operator send    overdue > MANUAL_STALE_MIN -> hold_for_operator
//   follow-up / nurture     overdue > FOLLOWUP_STALE_H -> replan
//   campaign / other        overdue > OPENER_STALE_H   -> replan
//   otherwise               send (normal claim; still re-gated)
// replan = the next opening of the recipient-local 08:00–21:00 window, with a
// deterministic per-row jitter, never earlier than the thread's previous
// planned row (per-thread order preserved).
// OWNER 2026-10-10: an IN-SESSION reply (conversational-reply-window.js) that
// would otherwise `send` is never re-planned just because it is outside the
// local window — a reply to a seller who just texted us goes now. The stale-
// reply reevaluate rule above still applies to it.

import {
  evaluateInSessionReply,
  DEFAULT_CONVERSATIONAL_REPLY_WINDOW_MINUTES,
} from "@/lib/domain/queue/conversational-reply-window.js";
import { storedTimezoneToIana } from "@/lib/domain/queue/recipient-timezone.js";

export const RESUME_DRAIN_POLICY_VERSION = "resume_drain.v1.2026-10-08";
export const RESUME_DEFAULTS = Object.freeze({
  REPLY_STALE_MIN: 15,
  MANUAL_STALE_MIN: 30,
  FOLLOWUP_STALE_H: 6,
  OPENER_STALE_H: 2,
  WINDOW_START_H: 8,
  WINDOW_END_H: 21,
  JITTER_MIN: 90,
});

const clean = (v) => String(v ?? "").trim();
const lower = (v) => clean(v).toLowerCase();

/** nextWindowOpening scans forward in steps of this many minutes (so an opening can land up to one step late). */
export const WINDOW_SCAN_STEP_MIN = 15;
/** One daylight-saving transition night is an hour longer than the clock says. */
const DST_SHIFT_MIN = 60;
/**
 * The LONGEST span a replan for the recipient window (reason outside_local_window) can park a row, derived from the
 * window constants: the closed part of the local day (24 h − (WINDOW_END_H − WINDOW_START_H)) + one scan step + the
 * full jitter + a DST night + the minute rounding. The agent-text row gate credits a park only up to this
 * (ops report REPLY-ROUTING-1223 L1, review 5cb8bffe): a drain record claiming more is not a real quiet-hours park.
 */
export function maxWindowParkMinutes(config = RESUME_DEFAULTS) {
  const c = { ...RESUME_DEFAULTS, ...config };
  return (24 - (c.WINDOW_END_H - c.WINDOW_START_H)) * 60 + WINDOW_SCAN_STEP_MIN + c.JITTER_MIN + DST_SHIFT_MIN + 1;
}
export const MAX_WINDOW_PARK_MS = maxWindowParkMinutes() * 60000;

export function rowKind(row = {}) {
  const meta = row.metadata && typeof row.metadata === "object" ? row.metadata : {};
  const kinds = [row.type, row.message_type, meta.type, meta.source, row.use_case_template].map(lower).join(" ");
  if (/manual|send_now|inbox_reply/.test(kinds)) return "manual";
  if (/auto_reply|autopilot|reply|clarifier/.test(kinds)) return "reply";
  if (/follow|nurture/.test(kinds) || lower(meta.followup_reason)) return "followup";
  return "opener";
}

function hash01(s) {
  let h = 2166136261;
  for (const ch of String(s)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  return (h % 10000) / 10000;
}

/** Local hour/minute in an IANA zone (default America/Chicago). */
function localParts(ms, timeZone) {
  const f = new Intl.DateTimeFormat("en-US", { timeZone, hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { hour: Number(p.hour) % 24, minute: Number(p.minute) };
}

/** The first instant >= ms inside the recipient-local window (minute resolution). */
export function nextWindowOpening(ms, timeZone = "America/Chicago", { start = RESUME_DEFAULTS.WINDOW_START_H, end = RESUME_DEFAULTS.WINDOW_END_H } = {}) {
  let t = Math.ceil(ms / 60000) * 60000;
  for (let i = 0; i < 48 * 4; i += 1) {
    const { hour } = localParts(t, timeZone);
    if (hour >= start && hour < end) return t;
    t += WINDOW_SCAN_STEP_MIN * 60000;
  }
  return t;
}

export function inLocalWindow(ms, timeZone = "America/Chicago", { start = RESUME_DEFAULTS.WINDOW_START_H, end = RESUME_DEFAULTS.WINDOW_END_H } = {}) {
  const { hour } = localParts(ms, timeZone);
  return hour >= start && hour < end;
}

/**
 * rows: overdue unsent rows. Returns [{ id, action, reason, scheduled_for_utc? }]
 * in input order (undefined for a row that threw: see onRowError); replans per thread
 * are monotonic in the thread's order.
 */
export function planResumeDrain(rows = [], { now = Date.now(), config = RESUME_DEFAULTS, conversational_reply_window_minutes = DEFAULT_CONVERSATIONAL_REPLY_WINDOW_MINUTES, onRowError = null } = {}) {
  const c = { ...RESUME_DEFAULTS, ...config };
  const lastPerThread = new Map();
  const ordered = [...rows].sort((a, b) => Date.parse(a.scheduled_for_utc || a.scheduled_for || a.created_at || 0) - Date.parse(b.scheduled_for_utc || b.scheduled_for || b.created_at || 0) || clean(a.id).localeCompare(clean(b.id)));
  const out = new Map();
  for (const row of ordered) {
    try {
      const due = Date.parse(row.scheduled_for_utc || row.scheduled_for || row.created_at || "");
      const overdue_min = Number.isFinite(due) ? (now - due) / 60000 : Infinity;
      const kind = rowKind(row);
      const thread = clean(row.thread_key || row.to_phone_number);
      // Incident 2026-12-23: rows stored "Pacific" / "Central" as their zone, Intl throws on those, and the throw
      // stopped every send in every run. A label is mapped; a zone nobody can read plans on Chicago time, like a
      // missing one. This only plans: the send-time check resolves the recipient's zone itself and holds if it cannot.
      const tz = storedTimezoneToIana(row.timezone) || "America/Chicago";
      let decision;
      if (overdue_min <= 0) decision = { action: "send", reason: "not_overdue" };
      else if (kind === "reply" && overdue_min > c.REPLY_STALE_MIN) decision = { action: "reevaluate", reason: "stale_reply" };
      else if (kind === "manual" && overdue_min > c.MANUAL_STALE_MIN) decision = { action: "hold_for_operator", reason: "stale_manual_send" };
      else if (kind === "followup" && overdue_min > c.FOLLOWUP_STALE_H * 60) decision = { action: "replan", reason: "stale_followup" };
      else if (kind === "opener" && overdue_min > c.OPENER_STALE_H * 60) decision = { action: "replan", reason: "stale_opener" };
      else decision = { action: "send", reason: "within_tolerance" };
      if (decision.action === "send" && !inLocalWindow(now, tz, { start: c.WINDOW_START_H, end: c.WINDOW_END_H })) {
        const session = evaluateInSessionReply(row, { now: new Date(now).toISOString(), window_minutes: conversational_reply_window_minutes });
        decision = session.in_session === true
          ? { action: "send", reason: "in_session_reply", inbound_message_event_id: session.inbound_message_event_id, inbound_age_minutes: session.inbound_age_minutes }
          : { action: "replan", reason: "outside_local_window" };
      }
      if (decision.action === "replan") {
        const base = nextWindowOpening(Math.max(now, lastPerThread.get(thread) ?? 0), tz, { start: c.WINDOW_START_H, end: c.WINDOW_END_H });
        let at = base + Math.floor(hash01(clean(row.id)) * c.JITTER_MIN) * 60000;
        if (!inLocalWindow(at, tz, { start: c.WINDOW_START_H, end: c.WINDOW_END_H })) at = base;
        const prev = lastPerThread.get(thread);
        if (prev != null && at <= prev) at = prev + 60000;
        lastPerThread.set(thread, at);
        decision.scheduled_for_utc = new Date(at).toISOString();
      } else if (decision.action === "send") {
        lastPerThread.set(thread, Math.max(now, lastPerThread.get(thread) ?? 0));
      }
      out.set(row.id, { id: row.id, kind, ...decision, version: RESUME_DRAIN_POLICY_VERSION });
    } catch (error) {
      // One row nobody can plan is left undecided (the drain never clears it); the others go on.
      onRowError?.(row, error);
    }
  }
  return rows.map((r) => out.get(r.id));
}

export default planResumeDrain;
