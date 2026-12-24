/**
 * The automatic needs_review label never stops an agent's answer; a person's own
 * review, pause or running snooze always does. Every sequence runs through the
 * real state patcher, the real history query and both gates (dispatch facts and
 * the release preview) against an in-memory client.
 */
import "../helpers/critical-test-environment.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { patchUniversalLeadState } from "@/lib/domain/lead-state/patch-universal-lead-state.js";
import { GATE_REASONS, __setFinalDispatchGateModeForTests, evaluateReleaseGate, lastRealManualStatus, loadFinalDispatchFacts, threadStateRefusal } from "@/lib/domain/queue/final-dispatch-gate.js";

__setFinalDispatchGateModeForTests("enforce");
const KEY = "+13125550100";
const AUDIT = "universal_lead_state_events";
const HELD = GATE_REASONS.THREAD_PAUSED_REVIEW;
const SOON = new Date(Date.now() + 86_400_000).toISOString();

function client({ auditFailures = 0 } = {}) {
  const tables = {
    inbox_thread_state: [{ thread_key: KEY, status: "active_communication", operational_status: "active_communication", conversation_status: "active_communication", status_source: "autopilot", contactability_status: "contactable", metadata: {} }],
    [AUDIT]: [],
  };
  let clock = 0;
  const from = (name) => {
    const rows = (tables[name] ??= []);
    let op = "select", value, order = null, limit = null;
    const filters = [];
    const run = () => {
      if (op === "insert") {
        if (name === AUDIT && auditFailures > 0) { auditFailures -= 1; return { data: null, error: { message: "down" } }; }
        const added = [].concat(value).map((v) => ({ ...v, created_at: new Date(1e12 + ++clock * 1e3).toISOString() }));
        rows.push(...added);
        return { data: added, error: null };
      }
      if (op === "upsert") {
        const v = [].concat(value)[0];
        const row = rows.find((r) => r.thread_key === v.thread_key);
        if (row) Object.assign(row, v); else rows.push({ ...v });
        return { data: [row || v], error: null };
      }
      let out = rows.filter((r) => filters.every((f) => f(r)));
      if (op === "update") { out.forEach((r) => Object.assign(r, value)); return { data: out, error: null }; }
      if (order) out = [...out].sort((a, b) => (a[order.column] < b[order.column] ? -1 : 1) * (order.ascending ? 1 : -1));
      return { data: (limit ? out.slice(0, limit) : out).map((r) => ({ ...r })), error: null };
    };
    const query = new Proxy({}, { get: (_, method) => {
      if (method === "then") return (ok, bad) => Promise.resolve(run()).then(ok, bad);
      if (method === "single" || method === "maybeSingle") return async () => { const r = run(); return { data: r.data?.[0] ?? null, error: r.error }; };
      return (...args) => {
        if (["insert", "upsert", "update"].includes(method)) { op = method; value = args[0]; }
        else if (method === "eq") filters.push((r) => r[args[0]] === args[1]);
        else if (method === "in") filters.push((r) => args[1].includes(r[args[0]]));
        else if (method === "order") order = { column: args[0], ascending: args[1]?.ascending !== false };
        else if (method === "limit") limit = args[0];
        return query;
      };
    } });
    return query;
  };
  return { from, tables };
}

const patch = (db, change, change_source) => patchUniversalLeadState({ threadKey: KEY, patch: change, meta: { change_source, reason: "test" }, supabase: db });
const person = (db, status) => patch(db, { operational_status: status }, "manual");
const label = (db) => patch(db, { operational_status: "needs_review" }, "autopilot");
const snooze = (db, until) => patch(db, { snoozed_until: until }, "manual");
/** What action_gateway_dw_record_change writes on the thread: the working status and its source. */
const record = (db, status, source = "ai") => Object.assign(db.tables.inbox_thread_state[0], { operational_status: status, status_source: source });

/** The reason both gates give an agent's text now (null = it sends). */
async function verdict(db) {
  const row = { thread_key: KEY, to_phone_number: KEY, metadata: { agent_text_intent_id: "intent-1" } };
  const deps = {
    supabase: db,
    readSuppression: async () => ({ suppressed: false }),
    readAutomationSuppression: async () => ({ active: false }),
    readAutomationHold: async () => ({ held: false }),
    readThreadSendHistory: async () => ({ ok: true, rows: [] }),
  };
  const facts = await loadFinalDispatchFacts({ to: KEY, thread_key: KEY, row, path: "queue" }, deps);
  const dispatch = threadStateRefusal(facts.thread, { automated: true, agent_text: true, last_manual_status: facts.last_manual_status });
  const release = await evaluateReleaseGate(row, deps);
  assert.equal(release.refusals.includes(HELD), dispatch === HELD, "both gates agree about the review hold");
  return dispatch;
}

test("a label only software wrote never stops the answer", async () => {
  const db = client();
  await label(db);
  assert.equal(await verdict(db), null);
  record(db, "waiting_on_seller");
  assert.equal(await verdict(db), null, "the agent moved the working status on");
});

test("a person confirming the status already there is recorded and holds, whatever software writes after", async () => {
  for (const after of [null, (db) => record(db, "waiting_on_seller"), (db) => label(db), (db) => record(db, "needs_review")]) {
    const db = client();
    await label(db);
    await person(db, "needs_review");
    assert.deepEqual(db.tables[AUDIT].filter((e) => e.change_source === "manual" && e.field_name === "operational_status").map((e) => e.new_value), ["needs_review"]);
    if (after) await after(db);
    assert.equal(await verdict(db), HELD, String(after));
  }
});

test("software repeating its own label writes no new history", async () => {
  const db = client();
  await label(db);
  const count = db.tables[AUDIT].length;
  await label(db);
  assert.equal(db.tables[AUDIT].length, count);
});

test("a snooze, or its end, does not replace the person's hold before it", async () => {
  for (const status of ["needs_review", "paused"]) {
    const db = client();
    await person(db, status);
    await snooze(db, SOON);
    await snooze(db, null);
    await label(db);
    record(db, "waiting_on_seller");
    assert.equal(await verdict(db), HELD, status);
  }
});

test("a person's running snooze holds; a finished one does not", async () => {
  const db = client();
  await snooze(db, SOON);
  await label(db);
  record(db, "waiting_on_seller");
  assert.equal(db.tables.inbox_thread_state[0].snoozed_until, SOON);
  assert.equal(await verdict(db), HELD);
  db.tables.inbox_thread_state[0].snoozed_until = new Date(Date.now() - 1000).toISOString();
  assert.equal(await verdict(db), null);
});

test("a person's status set through the action gateway holds", async () => {
  for (const status of ["needs_review", "paused"]) {
    const db = client();
    await label(db);
    record(db, status, "manual");
    assert.equal(await verdict(db), HELD, status);
  }
});

test("software overwriting a person's gateway status never hides it", async () => {
  for (const status of ["needs_review", "paused"]) for (const source of ["autopilot", "ai", "system"]) {
    const db = client();
    await label(db);
    record(db, status, "manual");
    await patch(db, { operational_status: "needs_review" }, source);
    assert.equal(db.tables.inbox_thread_state[0].status_source, source);
    assert.equal(await verdict(db), HELD, `${status}, ${source}`);
    record(db, "waiting_on_seller");
    assert.equal(await verdict(db), HELD, `${status}, ${source}, then an agent's working status`);
    await person(db, "active_communication");
    await label(db);
    assert.equal(await verdict(db), null, "the person ended it");
  }
  // a person's working status through the gateway is no hold, and software's own repeats write nothing
  const db = client();
  record(db, "active_communication", "manual");
  await label(db);
  await label(db);
  assert.deepEqual(db.tables[AUDIT].filter((e) => e.change_source === "manual").map((e) => e.new_value), ["active_communication"]);
  assert.equal(await verdict(db), null);
});

test("a person putting the thread back to work ends their hold", async () => {
  const db = client();
  await person(db, "needs_review");
  await person(db, "active_communication");
  await label(db);
  assert.equal(await verdict(db), null);
});

test("a history write that fails once is tried again", async () => {
  const db = client({ auditFailures: 1 });
  await person(db, "needs_review");
  record(db, "waiting_on_seller");
  assert.equal(await verdict(db), HELD);
});

test("an unreadable history holds", async () => {
  const db = client();
  await label(db);
  const broken = { from: (name) => (name === AUDIT ? { select: () => { throw new Error("down"); } } : db.from(name)) };
  assert.equal(await verdict(broken), HELD);
});

test("lastRealManualStatus: skips snoozes, and a full page of them is unread", () => {
  assert.deepEqual(lastRealManualStatus([]), { value: null });
  assert.deepEqual(lastRealManualStatus([{ new_value: "null" }, { new_value: "snoozed" }, { new_value: null }, { new_value: "paused" }, { new_value: "new_reply" }]), { value: "paused" });
  assert.ok(lastRealManualStatus(Array.from({ length: 50 }, () => ({ new_value: "snoozed" }))).error);
});
