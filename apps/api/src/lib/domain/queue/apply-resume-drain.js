// ─── apply-resume-drain.js ───────────────────────────────────────────────────
// P0 (owner, 2026-10-08): no backlog burst when dispatch resumes.
// Runs before the runner claims rows, on every live (non-dry-run) tick. Overdue
// unsent rows are decided by the pure resume-drain policy (resume-drain-policy.js):
//   send               -> untouched; normal claim, caps, pacing and the final
//                         send-time guard still apply
//   replan/reevaluate  -> scheduled_for(_utc) moved to the next opening of the
//                         recipient-local 08:00–21:00 window with jitter;
//                         per-thread order preserved; sender, campaign and
//                         template fields are never touched
//   hold_for_operator  -> queue_status 'held' (+ dispatch_hold); released only by
//                         the audited owner-release action
// Fail closed: if the overdue read fails, the runner sends nothing this tick.
//
// Incident 2026-12-23: one awaited update per row (up to 2,000) held the queue
// run's lock for minutes, and one failed update sent nothing at all. Now threads
// are written a few at a time inside a time budget, and `cleared_ids` names the
// ONLY overdue rows the runner may send this tick: rows this pass read AND
// decided to send, in a thread whose other decisions were all written. A row it
// did not read, did not reach or could not write waits for the next tick.
// A row whose planning throws is left undecided: it alone waits. Later rows of its
// thread still go, so one broken row cannot hold back a reply to a seller.
import { info, warn } from "@/lib/logging/logger.js";
import { planResumeDrain, RESUME_DRAIN_POLICY_VERSION } from "@/lib/domain/queue/resume-drain-policy.js";
import { loadConversationalReplyWindowMinutes } from "@/lib/domain/queue/conversational-reply-window.js";
import { SELLER_REPLY_TYPES } from "@/lib/supabase/sms-engine.js";
import { runBounded } from "@/lib/utils/run-bounded.js";

const OVERDUE_STATUSES = ["queued", "scheduled", "pending"];
const READ_PAGE = 500;
const THREAD_CONCURRENCY = 10;
// Reading and writing have their own time: with one shared budget, a backlog slow enough to use it up
// on reads was never written, tick after tick.
const READ_BUDGET_MS = 30_000;
const WRITE_BUDGET_MS = 60_000;

const clean = (v) => String(v ?? "").trim();

/** Does this row need the drain's clearance before it may be sent in a run that started at `now`? */
export function isResumeDrainRow(row = {}, now) {
  return OVERDUE_STATUSES.includes(clean(row.queue_status).toLowerCase()) && Date.parse(row.scheduled_for_utc || "") < Date.parse(now);
}

/** The recipient-window parks of an existing resume_drain record (its own prior_parks + itself), the last 5. */
export function carriedWindowParks(rd) {
  if (!rd || typeof rd !== "object" || Array.isArray(rd)) return [];
  const isPark = (x) => x && typeof x === "object" && clean(x.action) === "replan" && clean(x.reason) === "outside_local_window" && clean(x.at) && clean(x.scheduled_for_utc);
  const prior = Array.isArray(rd.prior_parks) ? rd.prior_parks.filter(isPark) : [];
  const own = isPark(rd) ? [{ action: "replan", reason: "outside_local_window", at: clean(rd.at), scheduled_for_utc: clean(rd.scheduled_for_utc) }] : [];
  return [...prior.map((x) => ({ action: "replan", reason: "outside_local_window", at: clean(x.at), scheduled_for_utc: clean(x.scheduled_for_utc) })), ...own].slice(-5);
}

function buildDrainPatch(row, decision, now) {
  const meta = row.metadata && typeof row.metadata === "object" ? row.metadata : {};
  const drain_meta = {
    action: decision.action,
    reason: decision.reason,
    kind: decision.kind,
    version: RESUME_DRAIN_POLICY_VERSION,
    at: now,
    previous_scheduled_for_utc: row.scheduled_for_utc || null,
  };
  if (decision.action === "hold_for_operator") {
    return {
      queue_status: "held",
      held_at: now,
      updated_at: now,
      metadata: { ...meta, dispatch_hold: "resume_drain_stale_manual_send", resume_drain: drain_meta },
    };
  }
  // A row parked for the recipient window and parked AGAIN keeps the earlier park on record (prior_parks), so the
  // agent-text row gate still credits that quiet-hours time (ops report REPLY-ROUTING-1223 L1, review 5cb8bffe).
  const prior_parks = carriedWindowParks(meta.resume_drain);
  return {
    scheduled_for_utc: decision.scheduled_for_utc,
    scheduled_for: decision.scheduled_for_utc,
    updated_at: now,
    metadata: { ...meta, resume_drain: { ...drain_meta, scheduled_for_utc: decision.scheduled_for_utc, reevaluate: decision.action === "reevaluate", ...(prior_parks.length ? { prior_parks } : {}) } },
  };
}

export async function applyResumeDrain({
  supabase,
  now = new Date().toISOString(),
  plan = planResumeDrain,
  getSystemValue = null,
  read_budget_ms = READ_BUDGET_MS,
  write_budget_ms = WRITE_BUDGET_MS,
} = {}) {
  if (!supabase?.from) return { ok: false, reason: "resume_drain_no_client", changed: 0 };
  const now_ms = Date.parse(now);
  const read_deadline_ms = Date.now() + read_budget_ms;

  const overduePage = (from, reply_types = null) => {
    let query = supabase
      .from("send_queue")
      // queue_key / source_event_id / inbound_message_id / touch_number: the
      // in-session reply predicate (OWNER 2026-10-10) reads them.
      .select("id,queue_key,queue_status,scheduled_for,scheduled_for_utc,created_at,to_phone_number,thread_key,type,message_type,timezone,source_event_id,inbound_message_id,touch_number,metadata")
      .in("queue_status", OVERDUE_STATUSES)
      .lt("scheduled_for_utc", now);
    if (reply_types) query = query.in("type", reply_types);
    // Backlog oldest first; replies newest first, because a seller is waiting for the newest one.
    query = query.order("scheduled_for_utc", { ascending: !reply_types }).order("id", { ascending: true });
    return from ? query.range(from, from + READ_PAGE - 1) : query.limit(READ_PAGE);
  };
  const readFailed = (error) => ({ ok: false, reason: "resume_drain_read_failed", error: clean(error.message), changed: 0 });

  // Oldest first, page by page. Rows past the deadline are simply not read, so not cleared.
  const backlog = [];
  let fully_read = false;
  while (!fully_read && (backlog.length === 0 || Date.now() < read_deadline_ms)) {
    const page = await overduePage(backlog.length);
    if (page.error) return readFailed(page.error);
    backlog.push(...(page.data || []));
    fully_read = (page.data || []).length !== READ_PAGE;
  }
  let data = backlog;
  if (!fully_read) {
    // Part of the backlog is unread, and the newest rows are the unread ones: a reply to a seller who
    // just texted would wait until the whole backlog is worked off. Read the replies on their own.
    const replies = await overduePage(0, SELLER_REPLY_TYPES);
    if (replies.error) return readFailed(replies.error);
    data = [...new Map([...backlog, ...(replies.data || [])].map((row) => [String(row.id), row])).values()];
  }
  const rows = data.map((r) => ({
    ...r,
    timezone: clean(r.timezone) || clean(r.metadata?.recipient_timezone) || clean(r.metadata?.timezone) || "America/Chicago",
  }));
  if (!rows.length) return { ok: true, scanned: 0, changed: 0, counts: {}, cleared_ids: [] };

  // OWNER 2026-10-10: an in-session reply is sent, never re-planned for the
  // local window. Window from system_control (read-only), code default 30.
  const conversational_reply_window_minutes = await loadConversationalReplyWindowMinutes({ getSystemValue });
  const undecided = [];
  const decisions = plan(rows, {
    now: now_ms,
    conversational_reply_window_minutes,
    onRowError: (row, error) => undecided.push({ id: row.id, error: clean(error?.message).slice(0, 120) }),
  });
  if (undecided.length) warn("queue.resume_drain_rows_undecided", { count: undecided.length, sample: undecided.slice(0, 5) });

  const counts = {};
  const threads = new Map();
  rows.forEach((row, i) => {
    const decision = decisions[i];
    if (!decision) return; // undecided: never cleared
    counts[decision.action] = (counts[decision.action] || 0) + 1;
    const key = clean(row.thread_key || row.to_phone_number) || `row:${row.id}`;
    if (!threads.has(key)) threads.set(key, { writes: [], cleared: [], written: 0 });
    const thread = threads.get(key);
    // Nothing to write: "send", and a decision without a new time (the row stays an ordinary candidate).
    if (decision.action === "send" || (decision.action !== "hold_for_operator" && !decision.scheduled_for_utc)) thread.cleared.push(row.id);
    else thread.writes.push({ row, patch: buildDrainPatch(row, decision, now) });
  });

  // One thread is one unit, its rows in order; different threads run side by side.
  const write_deadline_ms = Date.now() + write_budget_ms;
  const units = [...threads.values()].filter((thread) => thread.writes.length);
  const { error: failure } = await runBounded(units, async (thread) => {
    for (const { row, patch } of thread.writes) {
      if (thread.written > 0 && Date.now() >= write_deadline_ms) return;
      // Guarded update: only rows still in an overdue-claimable status.
      const { error } = await supabase
        .from("send_queue")
        .update(patch)
        .eq("id", row.id)
        .in("queue_status", OVERDUE_STATUSES);
      if (error) throw error;
      thread.written += 1;
    }
  }, { concurrency: THREAD_CONCURRENCY, deadline_ms: write_deadline_ms });

  const all = [...threads.values()];
  const changed = all.reduce((sum, thread) => sum + thread.written, 0);
  const unfinished = all.filter((thread) => thread.written < thread.writes.length);
  const result = {
    scanned: rows.length,
    changed,
    counts,
    fully_read,
    unfinished_threads: unfinished.length,
    undecided_rows: undecided.length,
    ...(undecided.length ? { undecided_error: undecided[0].error } : {}),
  };
  if (failure) warn("queue.resume_drain_update_failed", { ...result, error: clean(failure.message) || "unknown_error" });
  info("queue.resume_drain_applied", { ...result, version: RESUME_DRAIN_POLICY_VERSION });
  return {
    ok: true,
    ...result,
    cleared_ids: all.filter((thread) => thread.written === thread.writes.length).flatMap((thread) => thread.cleared),
  };
}

export default applyResumeDrain;
