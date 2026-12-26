/**
 * Incident 2026-12-23 23:54:57Z: automatic texting stopped. A cron starts a queue run every minute with
 * no overlap check. Each run first did unlocked planning work, then spent its 300 s lock on one PATCH
 * per overdue row, so runs piled up and nothing was sent.
 *
 * These tests run the REAL runSendQueue, lifecycle reconcile, resume drain, row loader and lock guard
 * against a store with simulated latency on a virtual clock (tests/helpers/queue-incident-world.mjs).
 * Only the per-row send (claim, last lock check, provider) and the planner's page are stand-ins.
 */
import "../helpers/critical-test-environment.mjs";
import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { runSendQueue } from "@/lib/domain/queue/run-send-queue.js";
import { applyResumeDrain } from "@/lib/domain/queue/apply-resume-drain.js";
import { planResumeDrain } from "@/lib/domain/queue/resume-drain-policy.js";
import { evaluateContactWindow, loadRunnableSendQueueRows } from "@/lib/supabase/sms-engine.js";
import { __resetRunLockTestDeps } from "@/lib/domain/runs/run-locks.js";
import { makeLiveQueueSystemValue } from "../helpers/queue-run-test-harness.js";
import { makeWorld, queueRow, sleep, startClock } from "../helpers/queue-incident-world.mjs";

const NOW = "2026-12-23T18:00:00.000Z"; // noon in Chicago
const START = Date.parse(NOW);
const MINUTE = 60_000;

let clock;
beforeEach(() => { __resetRunLockTestDeps(); clock = startClock(NOW); });
afterEach(() => clock.stop());

function deps(world, overrides = {}) {
  return {
    getSystemFlag: async () => true,
    getSystemValue: makeLiveQueueSystemValue(),
    supabaseClient: world.supabase,
    applyResumeDrain,
    processSendQueueItem: world.processSendQueueItem,
    recordSystemAlert: async () => ({}),
    resolveSystemAlert: async () => ({}),
    info: () => {},
    warn: (event, detail) => (world.warnings ||= []).push({ event, detail }),
    error: (event, detail) => (world.errors ||= []).push({ event, detail }),
    firstTouchPlanner: false,
    readFollowUpLifecycleSwitch: async () => "off",
    ...overrides,
  };
}
// The cron: a run every minute, whatever the others are doing.
function startRun(world, results, overrides) {
  const started = Date.now();
  const run = { started, ended: null, result: null };
  results.push(run);
  runSendQueue({ limit: 50, now: new Date(started).toISOString() }, deps(world, overrides)).then(
    (result) => { run.result = result; run.ended = Date.now(); },
    (error) => { run.result = { threw: error }; run.ended = Date.now(); },
  );
  return run;
}
async function cron(world, minutes, overrides) {
  const runs = [];
  for (let i = 0; i < minutes; i += 1) {
    startRun(world, runs, overrides);
    await clock.run(MINUTE);
  }
  for (const run of runs) assert.equal(run.result?.threw, undefined, run.result?.threw?.stack);
  return runs;
}
// The incident's queue: 1,100 overdue `scheduled` rows, and 20 texts that are due right now.
function incidentQueue() {
  const rows = [];
  for (let i = 0; i < 1100; i += 1) rows.push(queueRow(`old-${i}`, { now: NOW, overdue_minutes: 600 + (i % 300), queue_status: "scheduled" }));
  for (let i = 0; i < 20; i += 1) rows.push(queueRow(`due-${5000 + i}`, { now: NOW, overdue_minutes: 2 }));
  return rows;
}
// A planner page as in production: 500 candidates, one after another, three calls each. Like the real
// planner it stops at its time budget when it is given one.
const plannerPage = (world) => async ({ time_budget_ms } = {}) => {
  const started = Date.now();
  let examined = 0;
  for (; examined < 500; examined += 1) {
    if (time_budget_ms && examined && Date.now() - started >= time_budget_ms) break;
    for (let call = 0; call < 3; call += 1) await world.supabase.from("planner_reads").select("id").limit(1);
  }
  return { code: "FIRST_TOUCH_PAGE_DONE", mode: "live", page: { examined } };
};
const firstSendMs = (world) => (world.provider.length ? world.provider[0].at - START : Infinity);
const report = (t, world, runs) => t.diagnostic(`first text after ${firstSendMs(world) / 1000} s; ${world.provider.length} sent; ${world.requests.length} requests; ${runs.filter((r) => r.ended).length} of ${runs.length} runs finished; ${runs.filter((r) => r.result?.reason === "global_execution_lock_held").length} refused by the lock`);
const assertEachRowSentOnce = (world) => {
  const ids = world.provider.map((send) => send.id);
  assert.equal(new Set(ids).size, ids.length, "no row reached the provider twice");
};

// ── Reproduction. On the base commit all three fail (the first text goes out after 5 min 53 s, never, never) ──

test("reproduction: 1,100 overdue rows, 100 ms per database call, a run every minute: texts go out within the first minute", async (t) => {
  const world = makeWorld({ tables: { send_queue: incidentQueue() }, latency_ms: 100 });
  report(t, world, await cron(world, 6, { firstTouchPlanner: true, runFirstTouchSilencePass: plannerPage(world) }));
  assert.ok(firstSendMs(world) < MINUTE, `first text after ${firstSendMs(world)} ms`);
  assert.equal(world.provider.filter((send) => send.id.startsWith("due-")).length, 20, "every text that was due went out");
  assertEachRowSentOnce(world);
  for (const send of world.provider.filter((s) => s.id.startsWith("old-"))) {
    assert.ok(world.row(send.id).metadata.resume_drain, "an overdue row is sent only after the drain gave it a new time");
  }
});

test("reproduction: 3 s per call (production cleaned 16 to 27 rows a minute): texts still go out", async (t) => {
  const world = makeWorld({ tables: { send_queue: incidentQueue() }, latency_ms: 3000 });
  report(t, world, await cron(world, 12, { firstTouchPlanner: true, runFirstTouchSilencePass: plannerPage(world) }));
  assert.ok(firstSendMs(world) < 5 * MINUTE, `first text after ${firstSendMs(world)} ms`);
  assertEachRowSentOnce(world);
});

test("reproduction: the row cleanup alone (planner off), 3 s per call, for 12 minutes: texts still go out", async (t) => {
  const world = makeWorld({ tables: { send_queue: incidentQueue() }, latency_ms: 3000 });
  report(t, world, await cron(world, 12));
  assert.ok(world.requests.some((r) => r.op === "update" && r.patch?.queue_status === "queued"), "the cleanup moved overdue rows from scheduled to queued, as in production");
  assert.ok(firstSendMs(world) < 5 * MINUTE, `first text after ${firstSendMs(world)} ms`);
});

// ── One run at a time ──

test("overlap: a run arriving while another works returns after one lock call; both together send each row once", async () => {
  const rows = Array.from({ length: 12 }, (_, i) => queueRow(`r-${i}`, { now: NOW }));
  const world = makeWorld({ tables: { send_queue: rows }, latency_ms: 100 });
  const runs = [];
  startRun(world, runs);
  await clock.run(2000);
  const before = world.requests.length;
  const second = [];
  const other = makeWorld(); // count the second run's own calls: same store and lock, separate counter
  const client = { from: (t) => { other.requests.push(t); return world.supabase.from(t); }, rpc: (n, a) => { other.requests.push(n); return world.supabase.rpc(n, a); } };
  startRun(world, second, { supabaseClient: client });
  await clock.run(1000);
  assert.ok(world.requests.length > before);
  assert.equal(second[0].result.reason, "global_execution_lock_held");
  assert.equal(second[0].result.sent_count, 0);
  assert.deepEqual(other.requests.filter((name) => name !== "system_control"), ["queue_acquire_global_execution_lock"], "one lock call, no other work");
  await clock.run(MINUTE);
  assert.equal(runs[0].result.sent_count, 12);
  assertEachRowSentOnce(world);
});

test("two runs started at the same instant: one sends, the other returns; planning and materialization run once, not twice at the same time", async () => {
  const rows = Array.from({ length: 6 }, (_, i) => queueRow(`r-${i}`, { now: NOW }));
  const world = makeWorld({ tables: { send_queue: rows }, latency_ms: 100 });
  let active = 0; let most = 0; const planned = [];
  const planner = async () => {
    active += 1; most = Math.max(most, active);
    for (let i = 0; i < 30; i += 1) { await sleep(5000); planned.push(i); } // 150 s: three more runs arrive meanwhile
    active -= 1;
    return { code: "FIRST_TOUCH_PAGE_DONE" };
  };
  const runs = [];
  startRun(world, runs, { firstTouchPlanner: true, runFirstTouchSilencePass: planner });
  startRun(world, runs, { firstTouchPlanner: true, runFirstTouchSilencePass: planner });
  await clock.run(20_000);
  assert.deepEqual(runs.map((r) => r.result?.reason || "working").sort(), ["global_execution_lock_held", "working"]);
  assert.equal(world.lock, null, "the send lock is free while the first run still plans");
  world.rows("send_queue").push(queueRow("r-late", { now: NOW }));
  await clock.run(40_000);
  for (let i = 0; i < 3; i += 1) { startRun(world, runs, { firstTouchPlanner: true, runFirstTouchSilencePass: planner }); await clock.run(MINUTE); }
  assert.equal(most, 1, "never two planners at once");
  assert.ok(world.provider.some((send) => send.id === "r-late"), "a run sends while an earlier run still plans");
  assertEachRowSentOnce(world);
});

test("planning can never delay or stop a send: a planner that hangs or throws comes after the texts", async () => {
  for (const planner of [() => new Promise(() => {}), async () => { throw new Error("planner down"); }]) {
    __resetRunLockTestDeps();
    const world = makeWorld({ tables: { send_queue: [queueRow("r-1", { now: new Date().toISOString() })] }, latency_ms: 100 });
    const at_planner = [];
    const runs = [];
    const overrides = { firstTouchPlanner: true, runFirstTouchSilencePass: (...a) => { at_planner.push([world.provider.length, world.lock]); return planner(...a); } };
    startRun(world, runs, overrides);
    await clock.run(MINUTE);
    assert.deepEqual(at_planner, [[1, null]], "the text was out and the lock released before planning began");
    world.rows("send_queue").push(queueRow("r-2", { now: new Date().toISOString() }));
    startRun(world, runs, overrides);
    await clock.run(MINUTE);
    assert.equal(world.provider.length, 2);
  }
});

test("follow-up materialization works in small batches until nothing is due, and stops at its time budget without a daily limit", async () => {
  const run = async (due, budget) => {
    __resetRunLockTestDeps();
    const world = makeWorld({ latency_ms: 0 });
    const made = [];
    const materialize = async ({ limit }) => {
      await sleep(1000);
      const batch = Array.from({ length: Math.min(limit, due - made.length) }, (_, i) => ({ intent_id: `i-${made.length + i}`, code: "MATERIALIZED" }));
      made.push(...batch);
      return { code: "PASS", counts: { claimed: batch.length }, results: batch };
    };
    const runs = [];
    const overrides = { readFollowUpLifecycleSwitch: async () => "live", runFollowUpMaterialization: materialize, ...(budget ? { materializationBudgetMs: budget } : {}) };
    startRun(world, runs, overrides);
    await clock.run(MINUTE);
    const first = made.length;
    startRun(world, runs, overrides);
    await clock.run(MINUTE);
    return [first, made.length];
  };
  assert.deepEqual(await run(23), [23, 23]);
  assert.deepEqual(await run(23, 2000), [10, 20], "the next pass continues where the budget ended this one");
});

// ── Crash recovery and lock loss ──

test("crash: a run that dies holding the lock blocks others for the lock's 300 s only, then sending resumes by itself", async () => {
  const world = makeWorld({ tables: { send_queue: [queueRow("r-1", { now: NOW })] }, latency_ms: 100 });
  world.lock = { token: "crashed-run", owner_type: "unrestricted", heartbeat_at: START };
  const runs = await cron(world, 7);
  assert.deepEqual(runs.map((r) => r.result.reason || "sent"), ["global_execution_lock_held", "global_execution_lock_held", "global_execution_lock_held", "global_execution_lock_held", "global_execution_lock_held", "sent", "sent"]);
  assert.equal(world.provider.length, 1);
});

test("lock lost between two rows: nothing more is sent, the new holder's lock is not released, no completed run is recorded, nothing is planned", async () => {
  const rows = Array.from({ length: 10 }, (_, i) => queueRow(`r-${i}`, { now: NOW }));
  const world = makeWorld({ tables: { send_queue: rows }, latency_ms: 100 });
  let planned = 0;
  const runs = [];
  startRun(world, runs, {
    sendConcurrency: 1, // "between two rows"; with several at once: queue-run-parallel-20261226
    firstTouchPlanner: true,
    runFirstTouchSilencePass: async () => { planned += 1; return {}; },
    processSendQueueItem: async (row, d) => {
      const sent = await world.processSendQueueItem(row, d);
      if (world.provider.length === 3) world.lock = { token: "another-run", owner_type: "scoped_canary", heartbeat_at: Date.now() };
      return sent;
    },
  });
  await clock.run(MINUTE);
  const { result } = runs[0];
  assert.equal(result.ok, false);
  assert.equal(result.reason, "global_execution_lock_lost");
  assert.equal(result.sent_count, 3);
  assert.equal(world.provider.length, 3);
  assert.equal(world.lock.token, "another-run");
  assert.equal(world.value("queue_processor_heartbeat_at"), null);
  assert.equal(JSON.parse(world.value("queue_runner_last_outcome")).outcome, "lock_lost");
  assert.equal(planned, 0);
});

test("lock lost during cleanup, before any row: the run sends nothing", async () => {
  const world = makeWorld({ tables: { send_queue: [queueRow("r-1", { now: NOW })] }, latency_ms: 100 });
  const runs = [];
  startRun(world, runs, { reconcileCanonicalQueueLifecycle: async () => { world.lock = { token: "another-run", heartbeat_at: Date.now() }; return { ok: true }; } });
  await clock.run(MINUTE);
  assert.equal(runs[0].result.reason, "global_execution_lock_lost");
  assert.equal(world.provider.length, 0);
});

test("one row that takes longer than the lock can be trusted never reaches the provider", async () => {
  const world = makeWorld({ tables: { send_queue: [queueRow("r-1", { now: NOW }), queueRow("r-2", { now: NOW })] }, latency_ms: 0 });
  const runs = [];
  startRun(world, runs, { processSendQueueItem: async (row, d) => { await sleep(280_000); return world.processSendQueueItem(row, d); } });
  await clock.run(6 * MINUTE);
  assert.equal(world.provider.length, 0, "the last check before the provider call refused it");
  assert.equal(runs[0].result.reason, "global_execution_lock_lost");
  assert.equal(world.value("queue_processor_heartbeat_at"), null, "not recorded as a completed run, so the stall alarm sees it");
});

test("a lock renewal that fails counts as lost; a long healthy run keeps its lock well past 300 s", async () => {
  const world = makeWorld({ tables: { send_queue: Array.from({ length: 10 }, (_, i) => queueRow(`r-${i}`, { now: NOW })) }, latency_ms: 0 });
  const slow = async (row, d) => { await sleep(MINUTE); return world.processSendQueueItem(row, d); };
  const runs = [];
  const long = { sendConcurrency: 1, processSendQueueItem: slow, sendPhaseBudgetMs: 60 * MINUTE };
  startRun(world, runs, long);
  for (let i = 0; i < 9; i += 1) { await clock.run(MINUTE); startRun(world, runs, long); }
  await clock.run(2 * MINUTE);
  assert.equal(runs[0].result.sent_count, 10);
  assert.ok(runs[0].ended - runs[0].started >= 10 * MINUTE);
  assert.ok(runs.slice(1, 9).every((r) => r.result.reason === "global_execution_lock_held"));
  assertEachRowSentOnce(world);

  const broken = makeWorld({ tables: { send_queue: [queueRow("b-1", { now: new Date().toISOString() })] } });
  let calls = 0;
  const client = { from: broken.supabase.from, rpc: async (name, args) => (name === "queue_acquire_global_execution_lock" && (calls += 1) > 1 ? { data: null, error: { message: "timeout" } } : broken.supabase.rpc(name, args)) };
  const failed = [];
  startRun(broken, failed, { supabaseClient: client });
  await clock.run(MINUTE);
  assert.equal(failed[0].result.reason, "global_execution_lock_lost");
  assert.equal(broken.provider.length, 0);
  assert.equal(broken.lock, null, "its own lock is still given back");
});

test("the lock is never stranded: an acquire whose answer was lost, a release that fails once, and a run that throws", async () => {
  const lost_answer = makeWorld();
  const client = { from: lost_answer.supabase.from, rpc: async (name, args) => { const r = await lost_answer.supabase.rpc(name, args); if (name === "queue_acquire_global_execution_lock") throw new Error("socket hang up"); return r; } };
  const a = [];
  startRun(lost_answer, a, { supabaseClient: client });
  await clock.run(1000);
  assert.equal(a[0].result.skipped, true);
  assert.equal(lost_answer.lock, null);

  const flaky = makeWorld();
  let releases = 0;
  const b = [];
  startRun(flaky, b, { supabaseClient: { from: flaky.supabase.from, rpc: async (name, args) => (name === "queue_release_global_execution_lock" && (releases += 1) === 1 ? { data: null, error: { message: "timeout" } } : flaky.supabase.rpc(name, args)) } });
  await clock.run(1000);
  assert.equal(flaky.lock, null);

  const throws = makeWorld();
  const c = [];
  startRun(throws, c, { loadRunnableSendQueueRows: async () => { throw new Error("load failed"); } });
  await clock.run(1000);
  assert.match(String(c[0].result.threw), /load failed/);
  assert.equal(throws.lock, null);
});

// ── Unfinished cleanup never leaks into a send; order; heartbeats ──

test("rows the resume drain could not write are not sent this tick, nor is anything else in their thread; other threads are", async () => {
  const stale = Array.from({ length: 40 }, (_, i) => queueRow(`old-${i}`, { now: NOW, overdue_minutes: 700 }));
  // due-1 shares old-1's phone number (same thread); due-5000 is another seller.
  const world = makeWorld({ tables: { send_queue: [...stale, queueRow("due-1", { now: NOW }), queueRow("due-5000", { now: NOW })] }, latency_ms: 100 });
  world.fail = (r) => (r.op === "update" && r.patch?.metadata?.resume_drain ? { message: "deadlock detected" } : null);
  const runs = [];
  startRun(world, runs);
  await clock.run(MINUTE);
  assert.deepEqual(world.provider.map((s) => s.id), ["due-5000"]);
  assert.equal(runs[0].result.ok, true);
  assert.equal(world.row("old-1").queue_status, "queued", "left in the queue for the next tick");
});

test("the drain cannot read the overdue rows: the run sends nothing (as before)", async () => {
  const world = makeWorld({ tables: { send_queue: [queueRow("due-1", { now: NOW })] } });
  const runs = [];
  startRun(world, runs, { applyResumeDrain: async () => ({ ok: false, reason: "resume_drain_read_failed" }) });
  await clock.run(1000);
  assert.equal(runs[0].result.reason, "resume_drain_read_failed");
  assert.equal(world.provider.length, 0);
});

test("rows the lifecycle cleanup had no time for are not sent this tick", async () => {
  const world = makeWorld({ tables: { send_queue: [queueRow("due-1", { now: NOW }), queueRow("due-2", { now: NOW })] } });
  startRun(world, [], { reconcileCanonicalQueueLifecycle: async () => ({ ok: true, deferred_row_ids: ["due-2"] }) });
  await clock.run(1000);
  assert.deepEqual(world.provider.map((s) => s.id), ["due-1"]);
});

test("seller replies go out first, then follow-ups by age as before", async () => {
  const world = makeWorld({ tables: { send_queue: [
    queueRow("f-1", { now: NOW, overdue_minutes: 60 }),
    queueRow("f-2", { now: NOW, overdue_minutes: 30 }),
    queueRow("a-3", { now: NOW, overdue_minutes: 1, type: "auto_reply" }),
    queueRow("a-4", { now: NOW, overdue_minutes: 5, type: "auto_reply" }),
  ] } });
  startRun(world, []);
  await clock.run(1000);
  assert.deepEqual(world.provider.map((s) => s.id), ["a-4", "a-3", "f-1", "f-2"]);
});

test("a fresh seller reply behind more than 1,000 older due rows is still found and sent first", async () => {
  const rows = Array.from({ length: 1050 }, (_, i) => queueRow(`f-${i}`, { now: NOW, overdue_minutes: 90 }));
  rows.push(queueRow("a-9000", { now: NOW, overdue_minutes: 1, type: "auto_reply" }));
  const world = makeWorld({ tables: { send_queue: rows } });
  startRun(world, []);
  await clock.run(5000);
  assert.equal(world.provider[0]?.id, "a-9000");
});

test("progress: the current phase and durations are stored while the run works; the completion heartbeat only at the end", async () => {
  const world = makeWorld({ tables: { send_queue: [queueRow("r-1", { now: NOW })] }, latency_ms: 100 });
  const phases = [];
  world.onRequest = () => { const phase = world.value("queue_runner_phase"); if (phase && phases.at(-1) !== phase) phases.push(phase); };
  const runs = [];
  startRun(world, runs, { processSendQueueItem: async (row, d) => { assert.equal(world.value("queue_processor_heartbeat_at"), null); return world.processSendQueueItem(row, d); } });
  await clock.run(MINUTE);
  assert.deepEqual(phases, ["gates", "lifecycle_reconcile", "lease_recovery", "resume_drain", "load_candidates", "send"]);
  assert.ok(Date.parse(world.value("queue_runner_started_at")) - START < 1000);
  assert.ok(world.value("queue_processor_heartbeat_at"));
  const outcome = JSON.parse(world.value("queue_runner_last_outcome"));
  assert.equal(outcome.outcome, "completed");
  assert.ok(outcome.durations_ms.send > 0);
});

// ── Independent review of ae1c7b8d: the clock, and replies that arrive while a run is sending ──

test("clock: every row is judged at the time it is processed, not at the time the run began", async () => {
  const world = makeWorld({ tables: { send_queue: ["f-1", "f-2", "f-3"].map((id) => queueRow(id, { now: NOW })) } });
  const judged_at = [];
  const runs = [];
  startRun(world, runs, { processSendQueueItem: async (row, d) => { judged_at.push(Date.parse(d.now) - Date.now()); await sleep(20_000); return { ok: true, sent: true }; } });
  await clock.run(2 * MINUTE, { until: () => runs[0].ended });
  assert.equal(judged_at.length, 3);
  assert.ok(judged_at.every((off) => Math.abs(off) < 1000), JSON.stringify(judged_at));
});

test("a run stops starting rows after its send time; it still completes, the rest stays queued and nothing is lost or sent twice", async () => {
  const world = makeWorld({ tables: { send_queue: Array.from({ length: 12 }, (_, i) => queueRow(`f-${i}`, { now: NOW })) } });
  const slow = { sendConcurrency: 1, processSendQueueItem: async (row, d) => { await sleep(20_000); return world.processSendQueueItem(row, d); } };
  const runs = [];
  startRun(world, runs, slow);
  await clock.run(3 * MINUTE, { until: () => runs[0].ended });
  assert.equal(runs[0].result.ok, true);
  assert.equal(runs[0].result.sent_count, 5, "rows start at 0, 20, 40, 60 and 80 s");
  assert.equal(runs[0].result.left_for_next_run, 7);
  assert.ok(world.value("queue_processor_heartbeat_at"), "a completed run");
  assert.equal(world.lock, null);
  assert.equal(world.rows("send_queue").filter((row) => row.queue_status === "queued").length, 7);
  await cron(world, 6, slow);
  assert.equal(world.provider.length, 12);
  assertEachRowSentOnce(world);
});

test("one row slower than the whole send time still goes out, one per run", async () => {
  const world = makeWorld({ tables: { send_queue: [queueRow("f-1", { now: NOW }), queueRow("f-2", { now: NOW })] } });
  await cron(world, 6, { processSendQueueItem: async (row, d) => { await sleep(100_000); return world.processSendQueueItem(row, d); } });
  assert.deepEqual(world.provider.map((send) => send.id).sort(), ["f-1", "f-2"]);
  assertEachRowSentOnce(world);
});

test("a seller reply that arrives while 50 slow follow-ups are being sent goes out in the next run, not after all 50", async () => {
  const world = makeWorld({ tables: { send_queue: Array.from({ length: 50 }, (_, i) => queueRow(`f-${i}`, { now: NOW, overdue_minutes: 5 })) } });
  const slow = { processSendQueueItem: async (row, d) => { await sleep(20_000); return world.processSendQueueItem(row, d); } };
  const runs = [];
  startRun(world, runs, slow);
  await clock.run(30_000);
  const arrived = Date.now();
  world.rows("send_queue").push(queueRow("a-9000", { now: new Date(arrived).toISOString(), overdue_minutes: 0, type: "auto_reply" }));
  await clock.run(30_000);
  await cron(world, 4, slow);
  const reply = world.provider.find((send) => send.id === "a-9000");
  assert.ok(reply, "the reply went out");
  assert.ok(reply.at - arrived <= 3 * MINUTE, `${(reply.at - arrived) / 1000} s; the whole batch takes 1,000 s`);
  assertEachRowSentOnce(world);
});

// ── The second cause, found live 2026-12-24: 132 follow-ups stored with "Pacific" / "Central" as their zone ──

test("one overdue row with a zone label, or an unreadable zone, never stops the other texts", async () => {
  const at = "2026-12-24T06:33:00.000Z"; // 22:33 in Los Angeles, later everywhere else: every row is outside its local window
  clock.stop();
  clock = startClock(at);
  const zones = ["Pacific", "Central", "Eastern", "Mountain", "Not/AZone", "nonsense"];
  const rows = zones.map((timezone, i) => queueRow(`label-${i}`, { now: at, overdue_minutes: 200, timezone }));
  const world = makeWorld({ tables: { send_queue: rows }, latency_ms: 10 });
  const run = { result: null };
  runSendQueue({ limit: 50, now: at }, deps(world)).then((r) => { run.result = r; }, (e) => { run.result = { threw: e }; });
  await clock.run(MINUTE);
  assert.equal(run.result?.threw, undefined, run.result?.threw?.stack);
  assert.equal(run.result.ok, true);
  for (const [i] of zones.entries()) assert.ok(world.row(`label-${i}`).metadata.resume_drain, `${zones[i]} was planned`);
  // 08:00 to 21:00 on the row's own clock, not Chicago's.
  const hour = (iso, timeZone) => Number(new Intl.DateTimeFormat("en-US", { timeZone, hour: "2-digit", hour12: false }).format(new Date(iso))) % 24;
  const iana = { Pacific: "America/Los_Angeles", Central: "America/Chicago", Eastern: "America/New_York", Mountain: "America/Denver" };
  for (const [label, zone] of Object.entries(iana)) {
    const due = world.row(`label-${zones.indexOf(label)}`).scheduled_for_utc;
    assert.ok(hour(due, zone) >= 8 && hour(due, zone) <= 9, `${label}: planned for ${due}`);
  }
});

test("a run that throws records why, gives the lock back and still throws", async () => {
  const world = makeWorld({ tables: { send_queue: [queueRow("r-1", { now: NOW })] }, latency_ms: 10 });
  const run = { error: null };
  runSendQueue({ limit: 50, now: NOW }, deps(world, { applyResumeDrain: async () => { throw new RangeError("Invalid time zone specified: Pacific 13145550101"); } }))
    .then(() => {}, (error) => { run.error = error; });
  await clock.run(MINUTE);
  assert.match(run.error?.message || "", /Invalid time zone/);
  const crash = world.errors?.find((entry) => entry.event === "queue_runner.crashed");
  assert.equal(crash?.detail.phase, "resume_drain");
  assert.equal(crash?.detail.error, "Invalid time zone specified: Pacific #");
  const outcome = JSON.parse(world.value("queue_runner_last_outcome"));
  assert.deepEqual([outcome.outcome, outcome.last_phase, outcome.error], ["crashed", "resume_drain", "Invalid time zone specified: Pacific #"]);
  const next = { result: null };
  runSendQueue({ limit: 50, now: new Date(Date.now()).toISOString() }, deps(world)).then((r) => { next.result = r; });
  await clock.run(MINUTE);
  assert.equal(next.result?.sent_count, 1, "the lock was free for the next run");
});

// Planning, or the loader's check, throws for the rows `bad` names.
const drainFailing = (bad) => (args) => applyResumeDrain({ ...args, plan: (rows, options) => planResumeDrain(rows.map((row) => (bad(row) ? { ...row, get type() { throw new Error("unplannable"); } } : row)), options) });
const loaderFailing = (bad) => (limit, d) => loadRunnableSendQueueRows(limit, { ...d, evaluateContactWindow: (row, ...rest) => { if (bad(row)) throw new Error("uncheckable"); return evaluateContactWindow(row, ...rest); } });
const lastOutcome = (world) => JSON.parse(world.value("queue_runner_last_outcome"));
const isBad = (row) => String(row.id).startsWith("bad");
// The real sender leaves a row on a held thread untouched, on every run.
const skipsHeld = {
  processSendQueueItem: async (row, deps) => String(row.id).startsWith("held")
    ? { ok: true, skipped: true, reason: "automation_hold", queue_status: row.queue_status }
    : deps.world_send(row, deps),
};
const FAULTS = {
  drain: (bad) => ({ applyResumeDrain: drainFailing(bad) }),
  loader: (bad) => ({ loadRunnableSendQueueRows: loaderFailing(bad) }),
};
async function oneRun(rows, overrides, tables = {}) {
  const world = makeWorld({ tables: { send_queue: rows, ...tables }, latency_ms: 10 });
  const runs = [];
  startRun(world, runs, { world_send: world.processSendQueueItem, ...overrides });
  await clock.run(MINUTE);
  return { world, result: runs[0].result, sent: world.provider.map((send) => send.id).sort() };
}

for (const [where, fault] of Object.entries(FAULTS)) {
  test(`${where}: a row whose check throws is left out and counted; the other texts go out in the same run`, async () => {
    const { world, result, sent } = await oneRun([queueRow("bad", { now: NOW }), queueRow("r-1", { now: NOW }), queueRow("r-2", { now: NOW })], fault(isBad));
    assert.equal(result.threw, undefined, result.threw?.stack);
    assert.deepEqual(sent, ["r-1", "r-2"]);
    assert.equal(world.row("bad").queue_status, "queued", "still waiting, and checked again next run");
    assert.deepEqual([lastOutcome(world).outcome, lastOutcome(world).unchecked_rows, lastOutcome(world).sent_rows], ["completed", 1, 2]);
  });

  test(`${where}: when the check throws for every due row the run fails, whatever else is in the queue`, async () => {
    const due = [queueRow("bad-1", { now: NOW }), queueRow("bad-2", { now: NOW }), queueRow("bad-3", { now: NOW })];
    const not_due = [
      queueRow("future", { now: NOW, overdue_minutes: -600 }),
      { ...queueRow("retry", { now: NOW, overdue_minutes: 0 }), next_retry_at: "2026-12-23T23:00:00.000Z" },
      { ...queueRow("blank", { now: NOW, overdue_minutes: 0 }), message_body: "", message_text: "" },
    ];
    for (const rows of [due, [...due, ...not_due], due.slice(0, 1)]) {
      const { world, result, sent } = await oneRun(rows.map((row) => structuredClone(row)), fault(isBad));
      assert.match(result.threw?.message || "", /no_due_row_could_be_checked .*(unplannable|uncheckable)/);
      assert.deepEqual(sent, []);
      assert.equal(lastOutcome(world).outcome, "crashed");
      assert.equal(world.value("queue_processor_heartbeat_at"), null, "not recorded as a healthy run, so the stall alarm sees it");
      assert.equal(world.lock, null);
    }
  });
}

for (const [where, fault] of Object.entries(FAULTS)) {
  test(`${where}: a row that can never be sent does not make a full stop look healthy`, async () => {
    const stuck = {
      no_send: { metadata: { no_send: true } },
      routing: { routing_allowed: false },
      locked: { lock_token: "left-over" },
      retry: { next_retry_at: "2026-12-23T23:00:00.000Z" },
      paused_campaign: { campaign_id: "camp-paused" },
    };
    for (const [name, over] of Object.entries(stuck)) {
      const base = queueRow("stuck", { now: NOW });
      const rows = [queueRow("bad-1", { now: NOW }), queueRow("bad-2", { now: NOW }), { ...base, ...over, metadata: { ...base.metadata, ...over.metadata } }];
      const { world, result, sent } = await oneRun(rows, fault(isBad), { campaigns: [{ id: "camp-paused", status: "paused" }, { id: "camp-live", status: "active" }] });
      assert.match(result.threw?.message || "", /no_due_row_could_be_checked \(2\)/, name);
      assert.deepEqual(sent, [], name);
      assert.equal(lastOutcome(world).outcome, "crashed", name);
      assert.equal(world.value("queue_processor_heartbeat_at"), null, name);
      assert.equal(world.row("stuck").queue_status, "queued", name);
    }
  });
}

for (const [where, fault] of Object.entries(FAULTS)) {
  test(`${where}: texts on held threads do not make a full stop look healthy, nor soften the alert`, async () => {
    const held = Array.from({ length: 10 }, (_, i) => queueRow(`held-${i}`, { now: NOW }));
    const bad = [queueRow("bad-1", { now: NOW }), queueRow("bad-2", { now: NOW })];
    const stop = await oneRun([...bad, ...held], { ...fault(isBad), ...skipsHeld });
    assert.match(stop.result.threw?.message || "", /no_due_row_could_be_checked \(2\)/);
    assert.deepEqual([stop.sent, lastOutcome(stop.world).outcome, stop.world.value("queue_processor_heartbeat_at")], [[], "crashed", null]);
    assert.equal(stop.world.row("held-0").queue_status, "queued");

    // One text goes out beside them: a completed run, and only that text counts against the unchecked ones.
    const partly = await oneRun([...bad, ...held, queueRow("good", { now: NOW }), { ...queueRow("paused", { now: NOW }), campaign_id: "camp-paused" }],
      { ...fault(isBad), ...skipsHeld }, { campaigns: [{ id: "camp-paused", status: "paused" }] });
    assert.equal(partly.result.threw, undefined, partly.result.threw?.stack);
    assert.deepEqual(partly.sent, ["good"]);
    assert.deepEqual([lastOutcome(partly.world).outcome, lastOutcome(partly.world).unchecked_rows, lastOutcome(partly.world).sent_rows], ["completed", 2, 1]);

    const healthy = await oneRun(held, skipsHeld);
    assert.equal(healthy.result.threw, undefined, "held threads alone are not a fault");
    assert.equal(lastOutcome(healthy.world).outcome, "completed");
  });
}

test("texts held by a paused campaign, with nothing failing, are a healthy run", async () => {
  const { world, result, sent } = await oneRun([{ ...queueRow("held", { now: NOW }), campaign_id: "camp-paused" }], {}, { campaigns: [{ id: "camp-paused", status: "paused" }] });
  assert.equal(result.threw, undefined);
  assert.deepEqual(sent, []);
  assert.equal(lastOutcome(world).outcome, "completed");
});

test("a queue with nothing due is a healthy run", async () => {
  const { world, result } = await oneRun([queueRow("future", { now: NOW, overdue_minutes: -600 })]);
  assert.equal(result.threw, undefined);
  assert.equal(lastOutcome(world).outcome, "completed");
});

test("a later text in the thread of a row that cannot be planned still goes out", async () => {
  const same = { thread_key: "+13125550177", to_phone_number: "+13125550177" };
  const { sent } = await oneRun([{ ...queueRow("bad", { now: NOW, overdue_minutes: 9 }), ...same }, { ...queueRow("r-1", { now: NOW, overdue_minutes: 3 }), ...same }], FAULTS.drain(isBad));
  assert.deepEqual(sent, ["r-1"]);
});
