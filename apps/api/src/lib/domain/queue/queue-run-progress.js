// Queue-run progress and the stall alarm (incident 2026-12-23: sending stopped for hours and nothing
// said so, because the only heartbeat was written after a COMPLETE run and nobody watched its age).
//
// `queue_processor_heartbeat_at` keeps its meaning: the last run that completed. These keys say what
// the current or last run is doing, so a stall names the phase it is stuck in.
import { getSystemFlag, getSystemValue, setSystemValues } from "@/lib/system-control.js";
import { supabase as defaultSupabase } from "@/lib/supabase/client.js";
import { warn } from "@/lib/logging/logger.js";
import { evaluateQueueSendRuntimeBrakes } from "@/lib/domain/queue/queue-control-safety.js";
import { evaluateUnrestrictedDispatchGate, getQueueExecutionMode } from "@/lib/domain/queue/queue-execution-mode.js";
import {
  LAUNCH_CRITICAL_ALERT_CODES,
  recordLaunchCriticalAlert,
  resolveLaunchCriticalAlert,
} from "@/lib/domain/alerts/launch-critical-alerts.js";

export const RUNNER_PROGRESS_KEYS = Object.freeze({
  RUN_ID: "queue_runner_run_id",
  STARTED_AT: "queue_runner_started_at",
  PHASE: "queue_runner_phase",
  PHASE_AT: "queue_runner_phase_at",
  DURATIONS: "queue_runner_phase_durations_ms",
  LAST_OUTCOME: "queue_runner_last_outcome",
});

/** Records phases of one run. Telemetry only: a failed write is logged and never stops the run. */
export function createRunProgress({ run_id, supabase, write = setSystemValues, enabled = true, log_warn = warn } = {}) {
  const started_ms = Date.now();
  const durations = {};
  let phase = null;
  let phase_ms = started_ms;

  const save = async (values) => {
    if (!enabled) return;
    try {
      const saved = await write(values, { supabase });
      if (saved?.ok === false) throw new Error(saved.error || "write_refused");
    } catch (error) {
      log_warn("queue.progress_write_failed", { error: error?.message || "unknown_error" });
    }
  };
  const closePhase = () => {
    const at = Date.now();
    if (phase) durations[phase] = (durations[phase] || 0) + (at - phase_ms);
    phase_ms = at;
    return new Date(at).toISOString();
  };

  return {
    current: () => phase,
    durations: () => ({ ...durations }),
    async enter(next_phase) {
      const at = closePhase();
      phase = next_phase;
      await save({
        [RUNNER_PROGRESS_KEYS.RUN_ID]: run_id,
        [RUNNER_PROGRESS_KEYS.STARTED_AT]: new Date(started_ms).toISOString(),
        [RUNNER_PROGRESS_KEYS.PHASE]: phase,
        [RUNNER_PROGRESS_KEYS.PHASE_AT]: at,
        [RUNNER_PROGRESS_KEYS.DURATIONS]: JSON.stringify(durations),
      });
    },
    // One JSON value naming its own run, so a run that lost the lock cannot overwrite the live run's phase.
    async finish(outcome, detail = {}) {
      const at = closePhase();
      await save({
        [RUNNER_PROGRESS_KEYS.LAST_OUTCOME]: JSON.stringify({
          run_id, outcome, at, last_phase: phase, total_ms: Date.now() - started_ms, durations_ms: durations, ...detail,
        }),
      });
    },
  };
}

export const RUNNER_STALL_MINUTES = 10;
const STALL_SWITCH_KEYS = ["queue_execution_mode", "queue_processor_mode", "queue_emergency_stop_at", "queue_runner_enabled", "outbound_sms_enabled", "auto_reply_live_enabled"];

/** A completed run that left rows out because checking them threw: those texts wait until somebody fixes it. */
async function reportUncheckedRows(last_outcome, { record, resolve }) {
  let run = null;
  try { run = JSON.parse(last_outcome || "null"); } catch { return; }
  if (run?.outcome !== "completed") return;
  const alert_ref = { code: LAUNCH_CRITICAL_ALERT_CODES.QUEUE_ROWS_UNCHECKED, subsystem: "queue" };
  const unchecked = Number(run.unchecked_rows) || 0;
  if (!unchecked) {
    await resolve({ ...alert_ref, resolution_message: "Every due text can be checked again." });
    return;
  }
  const sendable = Number(run.sendable_rows) || 0;
  await record({
    ...alert_ref,
    severity: unchecked > sendable ? "critical" : "warning",
    summary: `${unchecked} due text${unchecked === 1 ? "" : "s"} not sent: checking ${unchecked === 1 ? "it" : "them"} fails (${sendable} other${sendable === 1 ? "" : "s"} could be sent)`,
    metadata: { unchecked_rows: unchecked, sendable_rows: sendable, last_run_id: run.run_id, last_run_at: run.at },
  });
}

/**
 * Is the queue runner stalled? Called by the 5-minute reconcile cron. When sending is switched on but
 * no run has completed for RUNNER_STALL_MINUTES, raises one launch-critical alert (notification centre
 * and push; Discord once when it is new), and resolves it when runs complete again.
 * While runs complete, it also reports texts those runs had to leave out (reportUncheckedRows).
 * Never throws, never pauses or changes sending.
 */
export async function checkQueueRunnerStall(deps = {}) {
  const now_ms = deps.nowMs ?? Date.now();
  const supabase = deps.supabase || defaultSupabase;
  const record = deps.recordLaunchCriticalAlert || recordLaunchCriticalAlert;
  const resolve = deps.resolveLaunchCriticalAlert || resolveLaunchCriticalAlert;
  const get_value = deps.getSystemValue || getSystemValue;
  const get_flag = deps.getSystemFlag || getSystemFlag;
  const alert_ref = { code: LAUNCH_CRITICAL_ALERT_CODES.QUEUE_RUNNER_STALLED, subsystem: "queue" };
  try {
    const mode_gate = evaluateUnrestrictedDispatchGate(await getQueueExecutionMode({ getSystemValue: get_value }), { action: "queue_stall_check" });
    const brakes = evaluateQueueSendRuntimeBrakes({
      queue_processor_mode: await get_value("queue_processor_mode"),
      queue_emergency_stop_at: await get_value("queue_emergency_stop_at"),
    });
    const sending_on = mode_gate.ok && brakes.ok && (await get_flag("queue_runner_enabled"))
      && ((await get_flag("outbound_sms_enabled")) || (await get_flag("auto_reply_live_enabled")));
    if (!sending_on) return { ok: true, stalled: false, reason: "sending_switched_off" };

    const { data, error } = await supabase
      .from("system_control")
      .select("key,value,updated_at")
      .in("key", ["queue_processor_heartbeat_at", ...Object.values(RUNNER_PROGRESS_KEYS), ...STALL_SWITCH_KEYS]);
    if (error) return { ok: false, stalled: null, reason: "progress_unreadable" };
    const by_key = new Map((data || []).map((row) => [row.key, row]));
    const value = (key) => by_key.get(key)?.value ?? null;
    const ms = (raw) => Date.parse(raw || "") || 0;

    const last_completed_at = value("queue_processor_heartbeat_at");
    // Sending switched on a moment ago is not a stall: count from the later of the two.
    const since = Math.max(ms(last_completed_at), ...STALL_SWITCH_KEYS.map((key) => ms(by_key.get(key)?.updated_at)));
    if (!since) return { ok: true, stalled: false, reason: "no_run_recorded" };
    const minutes = Math.floor((now_ms - since) / 60_000);
    if (minutes < RUNNER_STALL_MINUTES) {
      if (ms(last_completed_at) === since) {
        await resolve({ ...alert_ref, resolution_message: "Queue runs are completing again." });
        await reportUncheckedRows(value(RUNNER_PROGRESS_KEYS.LAST_OUTCOME), { record, resolve });
      }
      return { ok: true, stalled: false, minutes_since_completed: minutes };
    }

    const phase = value(RUNNER_PROGRESS_KEYS.PHASE);
    const detail = {
      last_completed_at,
      minutes_since_completed: minutes,
      last_run_id: value(RUNNER_PROGRESS_KEYS.RUN_ID),
      last_run_started_at: value(RUNNER_PROGRESS_KEYS.STARTED_AT),
      last_phase: phase,
      last_phase_at: value(RUNNER_PROGRESS_KEYS.PHASE_AT),
      phase_durations_ms: value(RUNNER_PROGRESS_KEYS.DURATIONS),
      last_outcome: value(RUNNER_PROGRESS_KEYS.LAST_OUTCOME),
    };
    const summary = `Automatic texting is stalled: no queue run has completed for ${minutes} minutes${phase ? ` (last phase: ${phase})` : ""}`;
    const recorded = await record({ ...alert_ref, severity: "critical", summary, metadata: detail });
    if (recorded?.ok && !recorded.evolved) {
      const notify = deps.notifyDiscordOps || (await import("@/lib/discord/notify-discord-ops.js")).notifyDiscordOps;
      await Promise.resolve(notify({
        event_type: "queue_run_failed",
        severity: "critical",
        domain: "queue",
        title: "Queue runner stalled",
        summary,
        dedupe_key: "queue_runner_stalled",
        should_alert_critical: true,
        metadata: detail,
      })).catch(() => null);
    }
    return { ok: true, stalled: true, minutes_since_completed: minutes, last_phase: phase, alert_recorded: recorded?.ok === true };
  } catch (error) {
    warn("queue.stall_check_failed", { error: error?.message || "unknown_error" });
    return { ok: false, stalled: null, reason: "stall_check_failed" };
  }
}
