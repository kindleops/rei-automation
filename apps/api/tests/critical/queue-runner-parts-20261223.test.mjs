/**
 * Incident 2026-12-23, the parts of the queue run on their own: lifecycle cleanup in bulk guarded
 * writes, resume drain inside a time budget, the stall alarm, and the lock check before the provider.
 */
import "../helpers/critical-test-environment.mjs";
import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { reconcileCanonicalQueueLifecycle } from "@/lib/supabase/sms-engine.js";
import { applyResumeDrain, isResumeDrainRow } from "@/lib/domain/queue/apply-resume-drain.js";
import { checkQueueRunnerStall } from "@/lib/domain/queue/queue-run-progress.js";
import { handleQueueReconcileRequest } from "@/lib/domain/queue/queue-reconcile-request.js";
import { dispatchSellerQueueRow } from "@/lib/domain/communications/dispatch-seller-queue-row.js";
import { createMemoryS11Store } from "../helpers/s11-memory-store.mjs";
import { makeLiveQueueSystemValue } from "../helpers/queue-run-test-harness.js";
import { makeWorld, queueRow, startClock } from "../helpers/queue-incident-world.mjs";

const NOW = "2026-12-23T18:00:00.000Z";
let clock;
beforeEach(() => { clock = startClock(NOW); });
afterEach(() => clock.stop());

async function finish(promise, ms = 10 * 60_000) {
  let out = null;
  promise.then((value) => { out = { value }; }, (error) => { out = { error }; });
  await clock.run(ms, { until: () => out });
  assert.ok(out, "did not finish");
  if (out.error) throw out.error;
  return out.value;
}
const overdue = (n, extra = {}) => Array.from({ length: n }, (_, i) => queueRow(`old-${i}`, { now: NOW, overdue_minutes: 600, queue_status: "scheduled", ...extra }));
const updates = (world) => world.requests.filter((r) => r.op === "update" && r.table === "send_queue");
const reconcile = (world, options = {}) => reconcileCanonicalQueueLifecycle({ now: NOW, supabase: world.supabase, supabaseClient: world.supabase, getSystemValue: makeLiveQueueSystemValue(), ...options });

// ── lifecycle cleanup ──

test("cleanup: 450 overdue rows with the same change go out as a handful of guarded updates, not 450", async () => {
  const world = makeWorld({ tables: { send_queue: overdue(450) }, latency_ms: 100 });
  const result = await finish(reconcile(world));
  assert.equal(result.ok, true);
  assert.ok(world.rows("send_queue").every((row) => row.queue_status === "queued"));
  assert.ok(updates(world).length <= 10, `${updates(world).length} updates`);
  assert.deepEqual(result.deferred_row_ids, []);
});

test("cleanup: a row another run has claimed or sent since the read is left alone", async () => {
  const world = makeWorld({ tables: { send_queue: overdue(3) } });
  world.onRequest = (r) => { if (r.op === "update") { world.row("old-1").queue_status = "sending"; world.row("old-2").queue_status = "sent"; } };
  await finish(reconcile(world));
  assert.deepEqual(world.rows("send_queue").map((row) => row.queue_status), ["queued", "sending", "sent"]);
});

test("cleanup: past its time budget it starts no new write and names every row it did not reach; a failed write still throws", async () => {
  const world = makeWorld({ tables: { send_queue: overdue(450) }, latency_ms: 1000 });
  const result = await finish(reconcile(world, { time_budget_ms: 1 }));
  const untouched = world.rows("send_queue").filter((row) => row.queue_status === "scheduled").map((row) => row.id);
  assert.ok(untouched.length > 0);
  assert.deepEqual([...result.deferred_row_ids].sort(), untouched.sort());

  const failing = makeWorld({ tables: { send_queue: overdue(3) } });
  failing.fail = (r) => (r.op === "update" ? { message: "deadlock detected" } : null);
  await assert.rejects(finish(reconcile(failing)), (error) => /deadlock/.test(error.message));
});

// ── resume drain ──

test("drain: 600 overdue rows are written side by side; cleared rows are only those it decided to send", async () => {
  const rows = [...overdue(600, { queue_status: "queued" }), queueRow("due-5000", { now: NOW })];
  const world = makeWorld({ tables: { send_queue: rows }, latency_ms: 100 });
  const started = Date.now();
  const result = await finish(applyResumeDrain({ supabase: world.supabase, now: NOW }));
  assert.ok(Date.now() - started < 15_000, "600 one after another would take 60 s");
  assert.equal(result.changed, 600);
  assert.equal(result.fully_read, true);
  assert.deepEqual(result.cleared_ids, ["due-5000"]);
});

test("drain: out of time, it stops; what it did not reach is neither changed nor cleared, and the next pass finishes it", async () => {
  const world = makeWorld({ tables: { send_queue: overdue(100, { queue_status: "queued" }) }, latency_ms: 1000 });
  const first = await finish(applyResumeDrain({ supabase: world.supabase, now: NOW, time_budget_ms: 3500 }));
  assert.equal(first.ok, true);
  assert.ok(first.changed > 0 && first.changed < 100, String(first.changed));
  assert.equal(first.unfinished_threads, 100 - first.changed);
  assert.deepEqual(first.cleared_ids, []);
  const second = await finish(applyResumeDrain({ supabase: world.supabase, now: NOW }));
  assert.equal(second.changed, 100 - first.changed);
});

test("drain: rows it never read are not cleared; an unreadable page fails the whole pass", async () => {
  const rows = Array.from({ length: 700 }, (_, i) => queueRow(`due-${i}`, { now: NOW }));
  const world = makeWorld({ tables: { send_queue: rows }, latency_ms: 1000 });
  const partial = await finish(applyResumeDrain({ supabase: world.supabase, now: NOW, time_budget_ms: 500 }));
  assert.equal(partial.fully_read, false);
  assert.equal(partial.cleared_ids.length, 500);
  assert.ok(rows.every((row) => isResumeDrainRow(row, NOW)), "so the runner holds the other 200 back");

  let reads = 0;
  world.fail = (r) => (r.table === "send_queue" && r.op === "select" && (reads += 1) === 2 ? { message: "timeout" } : null);
  const failed = await finish(applyResumeDrain({ supabase: world.supabase, now: NOW }));
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, "resume_drain_read_failed");
});

// ── stall alarm ──

function stallCheck({ completed_minutes_ago, over = {}, evolved = false, record = null } = {}) {
  const at = (minutes) => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
  const world = makeWorld({ tables: { system_control: [
    ...(completed_minutes_ago === undefined ? [] : [{ key: "queue_processor_heartbeat_at", value: at(completed_minutes_ago), updated_at: at(completed_minutes_ago) }]),
    { key: "queue_execution_mode", value: "normal", updated_at: at(9999) },
    { key: "queue_runner_phase", value: "lifecycle_reconcile", updated_at: at(1) },
  ] } });
  const calls = { recorded: [], resolved: [], discord: [] };
  return { world, calls, run: () => finish(checkQueueRunnerStall({
    nowMs: Date.parse(NOW), supabase: world.supabase,
    getSystemValue: makeLiveQueueSystemValue(), getSystemFlag: async () => true,
    recordLaunchCriticalAlert: record || (async (alert) => { calls.recorded.push(alert); return { ok: true, evolved }; }),
    resolveLaunchCriticalAlert: async (alert) => { calls.resolved.push(alert); return { ok: true }; },
    notifyDiscordOps: async (note) => { calls.discord.push(note); },
    ...over,
  })) };
}

test("stall alarm: no completed run for 10 minutes raises a critical alert naming the last phase; it changes nothing else", async () => {
  const { world, calls, run } = stallCheck({ completed_minutes_ago: 25 });
  const result = await run();
  assert.equal(result.stalled, true);
  assert.equal(calls.recorded[0].severity, "critical");
  assert.match(calls.recorded[0].summary, /25 minutes.*lifecycle_reconcile/);
  assert.equal(calls.discord.length, 1);
  assert.ok(world.requests.every((r) => r.op === "select"), "reads only: it never pauses sending");
  const repeat = stallCheck({ completed_minutes_ago: 30, evolved: true });
  await repeat.run();
  assert.equal(repeat.calls.recorded.length, 1);
  assert.equal(repeat.calls.discord.length, 0, "Discord hears about a stall once");
});

test("stall alarm: quiet and resolved while runs complete, quiet when sending is switched off, never throws", async () => {
  const healthy = stallCheck({ completed_minutes_ago: 2 });
  assert.equal((await healthy.run()).stalled, false);
  assert.equal(healthy.calls.resolved.length, 1);
  assert.equal(healthy.calls.recorded.length, 0);

  const off = stallCheck({ completed_minutes_ago: 500, over: { getSystemFlag: async () => false } });
  assert.equal((await off.run()).reason, "sending_switched_off");
  assert.equal(off.calls.recorded.length, 0);

  const broken = stallCheck({ completed_minutes_ago: 25, record: async () => { throw new Error("alert store down"); } });
  assert.equal((await broken.run()).ok, false);
});

test("stall alarm: the 5-minute reconcile route runs the check, also when reconcile itself is switched off", async () => {
  for (const enabled of [true, false]) {
    let checked = 0;
    await finish(handleQueueReconcileRequest({ url: "https://api.example.com/api/internal/queue/reconcile", headers: { get: () => null }, json: async () => ({}) }, "GET", {
      logger: { info() {}, warn() {}, error() {} },
      requireCronOrEngineAuth: async () => ({ authorized: true, auth: { authenticated: true } }),
      getSystemFlag: async () => enabled,
      checkQueueRunnerStall: async () => { checked += 1; return { ok: true, stalled: false }; },
      reconcileCanonicalQueueLifecycle: async () => ({ ok: true }),
      reconcileSupabaseDeliveryStatuses: async () => ({ ok: true }),
      setSystemValues: async () => ({}),
      runQueueReconcileRunner: async () => ({ ok: true }),
      jsonResponse: (payload, init = {}) => ({ status: init.status || 200, payload }),
    }));
    assert.equal(checked, 1);
  }
});

// ── the lock check right before the provider ──

test("dispatch: a row whose run no longer holds the lock never reaches the provider; one whose run does is sent", async () => {
  for (const held of [false, true]) {
    const sent = [];
    const row = queueRow("r-1", { now: NOW, queue_status: "processing", lock_token: "claim", touch_number: 1, campaign_target_id: "44444444-4444-4444-8444-100000000001" });
    const result = await finish(dispatchSellerQueueRow(row, { to: row.to_phone_number, from: row.from_phone_number, body: row.message_body }, {
      store: createMemoryS11Store(),
      supabase: { from() { throw new Error("unexpected read"); } },
      sendProvider: async (args) => { sent.push(args); return { ok: true, sid: "SM1" }; },
      getSystemValue: makeLiveQueueSystemValue(),
      now: NOW,
      contact_window: { allowed: true, hold: false, timezone: "America/Chicago" },
      finalDispatchGate: async () => ({ ok: true, allowed: true, refusals: [] }),
      finalSenderContinuityCheck: async () => ({ ok: true }),
      finalContactRestrictionCheck: async () => ({ refused: false }),
      runLockStillHeld: () => held,
    }));
    assert.equal(sent.length, held ? 1 : 0, JSON.stringify(result));
    if (!held) assert.equal(result.reason, "queue_run_lock_lost");
  }
});
