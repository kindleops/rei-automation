/**
 * 2026-12-26: one text took about ten seconds, one after another, so about 300 an hour left while more
 * than a thousand were due. A run now works on four rows at once. These tests run the REAL runSendQueue,
 * row loader and lock guard against the store and virtual clock of tests/helpers/queue-incident-world.mjs.
 */
import "../helpers/critical-test-environment.mjs";
import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { runSendQueue } from "@/lib/domain/queue/run-send-queue.js";
import { applyResumeDrain } from "@/lib/domain/queue/apply-resume-drain.js";
import { sortQueuedRows } from "@/lib/supabase/sms-engine.js";
import { __resetRunLockTestDeps } from "@/lib/domain/runs/run-locks.js";
import { makeLiveQueueSystemValue } from "../helpers/queue-run-test-harness.js";
import { makeWorld, queueRow, sleep, startClock } from "../helpers/queue-incident-world.mjs";

const NOW = "2026-12-26T18:00:00.000Z"; // noon in Chicago
const MINUTE = 60_000;

let clock;
beforeEach(() => { __resetRunLockTestDeps(); clock = startClock(NOW); });
afterEach(() => clock.stop());

function start(world, overrides = {}) {
  const run = { result: null, ended: null };
  runSendQueue({ limit: 50, now: new Date(Date.now()).toISOString() }, {
    getSystemFlag: async () => true,
    getSystemValue: makeLiveQueueSystemValue(),
    supabaseClient: world.supabase,
    applyResumeDrain,
    processSendQueueItem: world.processSendQueueItem,
    recordSystemAlert: async () => ({}),
    resolveSystemAlert: async () => ({}),
    info: () => {},
    warn: (event, detail) => (world.warnings ||= []).push({ event, detail }),
    error: () => {},
    firstTouchPlanner: false,
    readFollowUpLifecycleSwitch: async () => "off",
    ...overrides,
  }).then((result) => { run.result = result; run.ended = Date.now(); }, (error) => { run.result = { threw: error }; run.ended = Date.now(); });
  return run;
}
const followUps = (n) => Array.from({ length: n }, (_, i) => queueRow(`f-${i + 1}`, { now: NOW, overdue_minutes: 100 - i }));

/** The world's send, taking `ms` per row, with a record of when each row was being worked on. */
function timed(world, ms, before = null) {
  const work = { active: 0, most: 0, begun: [], spans: [] };
  work.send = async (row, d) => {
    const span = { id: row.id, phone: row.to_phone_number, from: Date.now(), to: null };
    work.begun.push(row.id);
    work.spans.push(span);
    work.active += 1;
    work.most = Math.max(work.most, work.active);
    try {
      await before?.(row);
      await sleep(ms);
      return await world.processSendQueueItem(row, d);
    } finally {
      work.active -= 1;
      span.to = Date.now();
    }
  };
  return work;
}
const once = (world) => assert.equal(new Set(world.provider.map((s) => s.id)).size, world.provider.length, "no row twice");

test("four rows at once, never more, started in queue order; each goes out once and the lock is free afterwards", async () => {
  const world = makeWorld({ tables: { send_queue: followUps(20) } });
  const work = timed(world, 10_000);
  const run = start(world, { processSendQueueItem: work.send });
  await clock.run(2 * MINUTE, { until: () => run.ended });
  assert.equal(run.result.ok, true, String(run.result.threw?.stack || run.result.reason));
  assert.equal(run.result.sent_count, 20);
  assert.equal(run.result.left_for_next_run ?? 0, 0);
  assert.equal(work.most, 4);
  assert.deepEqual(work.begun, followUps(20).map((r) => r.id));
  assert.ok(run.ended - Date.parse(NOW) < MINUTE, "20 rows of 10 s in under a minute");
  assert.equal(world.lock, null);
  once(world);
});

test("the send time ends the run: started rows finish, the rest stays queued and goes out in the next run", async () => {
  const world = makeWorld({ tables: { send_queue: followUps(30) } });
  const work = timed(world, 20_000);
  const first = start(world, { processSendQueueItem: work.send });
  await clock.run(3 * MINUTE, { until: () => first.ended });
  assert.equal(first.result.ok, true);
  assert.equal(first.result.sent_count, 20, "four each at 0, 20, 40, 60 and 80 s");
  assert.equal(first.result.left_for_next_run, 10);
  assert.equal(world.rows("send_queue").filter((r) => r.queue_status === "queued").length, 10);
  const second = start(world, { processSendQueueItem: work.send });
  await clock.run(3 * MINUTE, { until: () => second.ended });
  assert.equal(second.result.sent_count, 10);
  assert.equal(world.provider.length, 30);
  once(world);
});

test("two texts to the same person are never worked on at the same time, and keep their order", async () => {
  const rows = followUps(6);
  for (const i of [0, 1, 4]) Object.assign(rows[i], { to_phone_number: "+13125550177", thread_key: "+13125550177" });
  const world = makeWorld({ tables: { send_queue: rows } });
  const work = timed(world, 10_000);
  const run = start(world, { processSendQueueItem: work.send });
  await clock.run(2 * MINUTE, { until: () => run.ended });
  const same = work.spans.filter((s) => s.phone === "+13125550177");
  assert.ok(same.length >= 1);
  for (let i = 1; i < same.length; i += 1) assert.ok(same[i].from >= same[i - 1].to, JSON.stringify(same));
  assert.deepEqual(same.map((s) => s.id), ["f-1", "f-2", "f-5"].slice(0, same.length));
  once(world);
});

for (const [what, shared] of [["person on two phones", { prospect_id: "p-77" }], ["property, two contacts", { property_id: "prop-77" }], ["owner", { master_owner_id: "own-77" }]]) {
  test(`two openers for the same ${what} are never worked on together, also when the later-created one comes first`, async () => {
    const rows = followUps(6);
    // f-1 comes first in the queue but was created after f-2.
    Object.assign(rows[0], shared, { created_at: "2026-12-26T17:00:00.000Z" });
    // Another touch: the loader already leaves out a second row with the same owner and touch.
    Object.assign(rows[1], shared, { created_at: "2026-12-26T09:00:00.000Z", touch_number: 3 });
    const world = makeWorld({ tables: { send_queue: rows } });
    const work = timed(world, 10_000);
    const run = start(world, { processSendQueueItem: work.send });
    await clock.run(2 * MINUTE, { until: () => run.ended });
    const [first, second] = ["f-1", "f-2"].map((id) => work.spans.find((s) => s.id === id));
    assert.ok(second.from >= first.to, JSON.stringify([first, second]));
    assert.equal(run.result.sent_count, 6, "the others are not held up");
    assert.equal(world.lock, null);
    once(world);
  });
}

test("the lock goes to another run while four rows are being worked on: once one lane finds out, the other three do not reach the provider", async () => {
  const world = makeWorld({ tables: { send_queue: followUps(12) }, latency_ms: 100 });
  // f-1 is quick; the lock is gone before its lane asks for the next row. f-2 to f-4 are still at work.
  const work = timed(world, 5_000, async (row) => {
    if (row.id === "f-1") { await sleep(1_000); world.lock = { token: "another-run", owner_type: "scoped_canary", heartbeat_at: Date.now() + 10 * MINUTE }; return; }
    await sleep(15_000);
  });
  const run = start(world, { processSendQueueItem: work.send });
  await clock.run(3 * MINUTE, { until: () => run.ended });
  assert.equal(run.result.ok, false);
  assert.equal(run.result.reason, "global_execution_lock_lost");
  assert.deepEqual(work.begun, ["f-1", "f-2", "f-3", "f-4"], "no further row was started");
  assert.equal(work.active, 0, "every started row was awaited");
  assert.deepEqual(world.provider.map((s) => s.id), ["f-1"], "as with one row at a time: only what was under way before the run could know");
  assert.equal(world.lock.token, "another-run", "the new holder's lock is not released");
  assert.equal(world.value("queue_processor_heartbeat_at"), null, "not recorded as a completed run");
  await clock.run(MINUTE);
  assert.equal(world.provider.length, 1, "nothing goes out after the run has ended");
});

test("one row that fails does not stop the others", async () => {
  const world = makeWorld({ tables: { send_queue: followUps(9) } });
  const work = timed(world, 5_000, async (row) => { if (row.id === "f-2") throw new Error("connection reset"); });
  const run = start(world, { processSendQueueItem: work.send });
  await clock.run(2 * MINUTE, { until: () => run.ended });
  assert.equal(run.result.sent_count, 8);
  assert.equal(run.result.failed_count, 1);
  assert.equal(world.provider.length, 8);
  assert.equal(world.lock, null);
});

test("an unexpected error ends the run after the rows under way, starts no further one and gives the lock back", async () => {
  const world = makeWorld({ tables: { send_queue: followUps(12) } });
  const work = timed(world, 5_000);
  const run = start(world, {
    processSendQueueItem: work.send,
    // Outside the per-row error handling.
    info: (event, detail) => { if (event === "queue_row_selected" && detail.queue_item_id === "f-3") throw new Error("log sink gone"); },
  });
  await clock.run(2 * MINUTE, { until: () => run.ended });
  assert.match(String(run.result.threw), /log sink gone/);
  assert.equal(work.active, 0);
  assert.ok(work.begun.length <= 4, JSON.stringify(work.begun));
  assert.equal(world.lock, null);
});

test("an agent's text in a conversation goes right behind seller replies; campaign and first-touch texts keep their place", async () => {
  const at = { now: NOW };
  const agent = (id, metadata, overdue_minutes) => { const r = queueRow(id, { ...at, overdue_minutes, type: "ai_conversation" }); return { ...r, metadata: { ...r.metadata, ...metadata } }; };
  const rows = [
    queueRow("f-1", { ...at, overdue_minutes: 90 }),
    agent("c-2", { type: "campaign", is_first_touch: true }, 80),
    agent("g-3", { type: "followup" }, 2),
    queueRow("a-4", { ...at, overdue_minutes: 1, type: "auto_reply" }),
  ];
  assert.deepEqual(sortQueuedRows(rows).map((r) => r.id), ["a-4", "g-3", "f-1", "c-2"]);
});

test("an agent's text behind more than 1,000 older rows is found, also when reading the replies fails", async () => {
  const rows = Array.from({ length: 1050 }, (_, i) => queueRow(`f-${i}`, { now: NOW, overdue_minutes: 90 }));
  rows.push(queueRow("g-9000", { now: NOW, overdue_minutes: 1, type: "ai_conversation" }), queueRow("a-9001", { now: NOW, overdue_minutes: 1, type: "auto_reply" }));
  const world = makeWorld({ tables: { send_queue: rows } });
  const run = start(world, { sendConcurrency: 1 });
  await clock.run(MINUTE, { until: () => run.ended });
  assert.deepEqual(world.provider.slice(0, 2).map((s) => s.id), ["a-9001", "g-9000"]);
});
