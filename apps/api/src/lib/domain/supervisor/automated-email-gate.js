// ─── automated-email-gate.js ───────────────────────────────────────────────
// The AGNTEI supervisor gate and the emergency stop for EMAIL (launch condition 7;
// security review task_60c527d3, finding 1).
//
// Every email LeadCommand sends goes out through a scheduled worker or an internal
// tool, never with an operator verdict in hand: the "manual" email is an email_queue
// row (source 'manual') that the email dispatcher sends later, and a row string never
// makes a send manual (see agntei-supervisor-gate.js). So every email send is
// AUTOMATED here and, before the provider call, must pass, read fresh every time:
//
//   1. the stop kill switches in system-control.js (STOP_KILL_SWITCH_KEYS), in this order:
//        global_send_shutdown_at  -> global_send_shutdown_active
//        queue_emergency_stop_at  -> queue_emergency_stop_active  (agntei_supervisor_halt sets it)
//      An unreadable STOP key reads as active (system-control.js), so it refuses.
//   2. the AGNTEI supervisor heartbeat (checkSupervisorHeartbeat): fresh, signed, ok,
//      otherwise supervisor_heartbeat_missing / _stale / _failing.
//
// Callers: email-dispatch.js runEmailDispatch (before claiming, and per row before the
// provider call, so a held row is put back untouched rather than failed),
// process-email-queue.js (same), and the two last hops that reach Brevo
// (domain/email/brevo-provider.js and email/brevo-client.js), so no caller can miss it.
//
// TEST RUNTIME. Under NODE_ENV=test the gate applies only when a suite enforces it
// (__setAutomatedEmailGateForTests({ mode: 'enforce', ... })), because the existing
// email suites run without a control plane. Outside the test runtime it ALWAYS
// applies; callers cannot hand in readers, so nothing a caller passes can lift it.

import { checkSupervisorHeartbeat, AGNTEI_SUPERVISOR_GATE_VERSION } from "./agntei-supervisor-gate.js";
import { getSystemValueFresh, STOP_KILL_SWITCH_KEYS, KILL_SWITCH_UNREADABLE } from "@/lib/system-control.js";
import { isEmergencyStopActive } from "@/lib/domain/queue/queue-control-safety.js";

export const AUTOMATED_EMAIL_GATE_VERSION = "automated_email_gate_v1";

export const EMAIL_STOP_REASONS = Object.freeze({
  queue_emergency_stop_at: "queue_emergency_stop_active",
  global_send_shutdown_at: "global_send_shutdown_active",
});

/** Every STOP key, global shutdown first (as canonical-send-authority.js and textgrid.js read them). */
export const EMAIL_STOP_KEY_ORDER = Object.freeze([
  "global_send_shutdown_at",
  ...STOP_KILL_SWITCH_KEYS.filter((key) => key !== "global_send_shutdown_at"),
]);

const clean = (value) => String(value ?? "").trim();

// ── test seam (honoured only under NODE_ENV=test) ───────────────────────────
let TEST = null; // null | { mode: 'enforce' | 'skip', readStopValue?, readStatus?, env? }

export function __setAutomatedEmailGateForTests(config = null) {
  TEST = config && (config.mode === "enforce" || config.mode === "skip") ? { ...config } : null;
}

function isTestRuntime() {
  return clean(process.env.NODE_ENV) === "test";
}

export function automatedEmailGateApplies() {
  if (!isTestRuntime()) return true;
  return TEST?.mode === "enforce";
}

/**
 * May an automated email reach the provider now? Never throws.
 * Returns { ok, applies, reason, detail?, stop_key?, supervisor? }.
 */
export async function checkAutomatedEmailSend({ action = "email_send" } = {}) {
  if (!automatedEmailGateApplies()) {
    return { ok: true, applies: false, reason: null, action, version: AUTOMATED_EMAIL_GATE_VERSION };
  }
  const test = isTestRuntime() ? TEST : null;

  // 1. the stop kill switches, fresh. Same order as the canonical send authority and
  //    the SMS last hop: the global shutdown first, then the emergency stop, then
  //    (step 2) the supervisor heartbeat.
  for (const key of EMAIL_STOP_KEY_ORDER) {
    let value;
    try {
      value = typeof test?.readStopValue === "function" ? await test.readStopValue(key) : await getSystemValueFresh(key);
    } catch {
      value = KILL_SWITCH_UNREADABLE;
    }
    if (isEmergencyStopActive(value)) {
      const reason = EMAIL_STOP_REASONS[key] || "emergency_stop_active";
      return {
        ok: false,
        applies: true,
        reason,
        detail: clean(value) === KILL_SWITCH_UNREADABLE ? KILL_SWITCH_UNREADABLE : null,
        stop_key: key,
        action,
        version: AUTOMATED_EMAIL_GATE_VERSION,
      };
    }
  }

  // 2. the supervisor heartbeat, fresh. Outside the test runtime it always applies.
  const heartbeat = await checkSupervisorHeartbeat({
    action,
    ...(typeof test?.readStatus === "function" ? { readStatus: test.readStatus } : {}),
    ...(test?.env ? { env: test.env } : {}),
  });
  if (!heartbeat.ok) {
    return {
      ok: false,
      applies: true,
      reason: heartbeat.reason,
      detail: heartbeat.detail ?? null,
      action,
      supervisor: { reason: heartbeat.reason, detail: heartbeat.detail ?? null, age_ms: heartbeat.age_ms ?? null, version: AGNTEI_SUPERVISOR_GATE_VERSION },
      version: AUTOMATED_EMAIL_GATE_VERSION,
    };
  }
  return { ok: true, applies: true, reason: null, action, version: AUTOMATED_EMAIL_GATE_VERSION };
}

export default checkAutomatedEmailSend;
