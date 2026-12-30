// Work that prepares or tidies the queue but sends nothing: hold reviews, the first-touch planner and
// follow-up materialization. Incident 2026-12-23: the planner and the materialization ran BEFORE the
// send phase, outside any lock, so overlapping runs piled up in them and sending never started.
//
// Now they run AFTER the send phase has finished and released the global lock, one at a time across
// all runs (their own durable run lock; a crashed holder expires), each with a wall-clock budget.
// The budget is per pass only: whatever is left continues on the next pass, nothing is capped.
import { info, warn } from "@/lib/logging/logger.js";
import { withRunLock } from "@/lib/domain/runs/run-locks.js";

export const FOLLOW_ON_SCOPE = "queue-follow-on-work";
const FOLLOW_ON_LEASE_MS = 5 * 60_000;
const PLANNER_BUDGET_MS = 25_000;
const MATERIALIZATION_BUDGET_MS = 30_000;
const MATERIALIZATION_BATCH = 5;

/**
 * FIRST-TOUCH SILENCE PLANNER (founder 2026-12-23): sellers who never answered touch 1 → a lifecycle
 * intent each, or a counted reason. Only while system_control.followup_first_touch_mode is dry_run or
 * live (absent = off).
 */
async function planFirstTouches({ supabase, deps, log_info, log_warn }) {
  const planner = deps.runFirstTouchSilencePass || (await import("@/lib/domain/followups/first-touch-silence.js")).runFirstTouchSilencePass;
  const pass = await planner({ supabase, time_budget_ms: deps.firstTouchPlannerBudgetMs ?? PLANNER_BUDGET_MS });
  if (!pass?.code || pass.code === "FIRST_TOUCH_OFF") return;
  // A page that cannot be read or saved is repeated on the next run and nobody gets a follow-up meanwhile.
  const failed = /_(UNREADABLE|FAILED|MISSING|UNWIRED)$/.test(pass.code);
  (failed ? log_warn : log_info)("first_touch_silence.planner_page", { code: pass.code, mode: pass.mode || null, ...(pass.error ? { error: pass.error } : {}), ...(pass.page || {}) });
}

/**
 * FOLLOW-UP LIFECYCLE (owner P0 2026-10-17): due follow-ups become NONEMPTY send-ready rows (approved
 * template, validated, eligibility re-checked), which the next queue run selects. Only while
 * system_control.followup_execution_mode = live (absent = off). Every intent is claimed under its own
 * lease, so a concurrent runtime pass stays exactly-once. Small batches until nothing is due or the
 * budget ends, so claimed intents never wait long under a lease.
 */
async function materializeFollowUps({ supabase, deps, log_info, run_id }) {
  const lifecycle = await import("@/lib/domain/followups/followup-lifecycle.js");
  if (!(await lifecycle.lifecycleLive({ readSwitch: deps.readFollowUpLifecycleSwitch || null, supabase }))) return;
  const materialize = deps.runFollowUpMaterialization || lifecycle.runFollowUpMaterialization;
  const lifecycle_deps = await lifecycle.withLifecycleHelpers(lifecycle.createFollowUpLifecycleDeps({ supabase, worker: `queue_runner:${run_id}` }));
  const deadline = Date.now() + (deps.materializationBudgetMs ?? MATERIALIZATION_BUDGET_MS);
  const seen = new Set();
  const totals = {};
  let code = null;
  do {
    const pass = await materialize({ ...lifecycle_deps, limit: MATERIALIZATION_BATCH });
    code = pass?.code || null;
    for (const [name, count] of Object.entries(pass?.counts || {})) totals[name] = (totals[name] || 0) + Number(count || 0);
    const fresh = (pass?.results || []).filter((result) => !seen.has(result.intent_id));
    fresh.forEach((result) => seen.add(result.intent_id));
    if (Number(pass?.counts?.claimed || 0) < MATERIALIZATION_BATCH || !fresh.length) break;
  } while (Date.now() < deadline);
  log_info("followup_lifecycle.materialization_pass", { code, ...totals });
}

/** Never throws: nothing here may fail a run whose texts already went out. */
export async function runQueueFollowOnWork({ supabase, run_id, holdReviews = [], deps = {} } = {}) {
  const log_info = deps.info || info;
  const log_warn = deps.warn || warn;
  const steps = [
    ...holdReviews,
    ...(deps.firstTouchPlanner !== false ? [{ name: "first_touch_silence.planner_page", run: () => planFirstTouches({ supabase, deps, log_info, log_warn }) }] : []),
    ...(deps.followUpMaterialization !== false ? [{ name: "followup_lifecycle.materialization_pass", run: () => materializeFollowUps({ supabase, deps, log_info, run_id }) }] : []),
  ];
  if (!steps.length) return { ok: true, skipped: true, reason: "nothing_to_do" };
  try {
    return await (deps.withRunLock || withRunLock)({
      scope: FOLLOW_ON_SCOPE,
      lease_ms: FOLLOW_ON_LEASE_MS,
      owner: `queue_runner:${run_id}`,
      fn: async ({ refresh }) => {
        const durations_ms = {};
        for (const step of steps) {
          const started = Date.now();
          try {
            await step.run();
          } catch (error) {
            log_warn(`${step.name}_failed`, { message: error?.message || "unknown" });
          }
          durations_ms[step.name] = Date.now() - started;
          // Lease gone: another run may be doing this work now. Leave the rest to it.
          const lease = await refresh(FOLLOW_ON_LEASE_MS);
          if (lease?.ok === false) return { ok: true, reason: "lease_lost", durations_ms };
        }
        return { ok: true, durations_ms };
      },
    });
  } catch (error) {
    log_warn("queue.follow_on_work_failed", { message: error?.message || "unknown" });
    return { ok: false, reason: "follow_on_work_failed" };
  }
}
