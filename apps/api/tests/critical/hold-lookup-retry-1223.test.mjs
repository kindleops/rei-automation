import "../helpers/critical-test-environment.mjs";
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";

// 2026-12-24 03:11Z: a person's text was refused as "on hold" with no hold on the thread, the property or
// the owner. The hold lookup had failed once. Pinned here: one dropped connection never stops a text, a
// lookup that keeps failing still stops it (under its own reason), a real hold still stops it, and a
// stopped manual text leaves no row behind that could hang or go out later.

import { isTransientReadError, readRpc } from "@/lib/supabase/read-rpc.js";
import { __setAutomationHoldResolverForTests, checkAutomationHold, HOLD_CAPABILITIES, resolveAutomationHold } from "@/lib/domain/holds/automation-hold.js";
import { readSupervisorGateStatus, readSupervisorThreadLock } from "@/lib/domain/supervisor/agntei-supervisor-gate.js";
import { evaluateSendTimeContactGuard, SEND_TIME_GUARD_REASONS } from "@/lib/domain/queue/send-time-contact-guard.js";
import { deferSendAtGuard } from "@/lib/domain/queue/block-send-at-compliance.js";
import { executeManualInboxSendNow } from "@/lib/domain/inbox/send-now-service.js";
import { buildLeaseRecoveryPatch, evaluateExpiredProcessingLease } from "@/lib/domain/queue/processing-lease-recovery.js";
import { reconcileCanonicalQueueLifecycle } from "@/lib/supabase/sms-engine.js";
import { s11ManualSendDeps } from "../helpers/s11-memory-store.mjs";
import { describeSendFailure, wasStoppedByLeadCommand } from "../../../dashboard/src/lib/data/send-failure-wording.ts";

const DEFAULT_SEAM = () => ({ held: false, fail_closed: false, holds: [], hold_ids: [], reason: null, source: "test_default_no_holds" });
before(() => __setAutomationHoldResolverForTests(null));
after(() => __setAutomationHoldResolverForTests(DEFAULT_SEAM));

const THREAD = "+15005550006";
const FROM = "+15005550001";
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const dropped = () => { throw new TypeError("fetch failed"); };

/** The real supabase client over a scripted network: each call takes the next step; the last one repeats. */
function client(...steps) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method, signal: init?.signal });
    return steps[Math.min(calls.length, steps.length) - 1](init);
  };
  const supabase = createClient("http://localhost:1", "test-key", { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch } });
  return { supabase, calls };
}
const SCOPE = { thread_key: THREAD, property_id: "p1", master_owner_id: "o1" };
const HOLD = { id: "h1", hold_key: "k1", hold_type: "legal_hold", reason: "attorney", released_at: null };

test("the real client sends a function call as POST and does not retry it by itself", async () => {
  const { supabase, calls } = client(dropped);
  const r = await supabase.rpc("automation_hold_for", {});
  assert.ok(r.error);
  assert.deepEqual([calls.length, calls[0].method], [1, "POST"]);
});

test("one dropped connection, a busy database, or a gateway error does not read as a hold", async () => {
  for (const [name, first] of [
    ["dropped", dropped],
    ["503", () => json({ message: "unavailable" }, 503)],
    ["502 html", () => new Response("<html>bad gateway</html>", { status: 502 })],
    ["PGRST002", () => json({ code: "PGRST002", message: "schema cache" }, 503)],
    ["57014", () => json({ code: "57014", message: "canceling statement" }, 500)],
  ]) {
    const { supabase, calls } = client(first, () => json([]));
    const r = await resolveAutomationHold(SCOPE, { capability: HOLD_CAPABILITIES.OUTBOUND_SEND, supabase });
    assert.deepEqual([name, r.held, r.fail_closed, calls.length], [name, false, false, 2]);
  }
});

test("a hold found on the second attempt still holds", async () => {
  const { supabase, calls } = client(dropped, () => json([HOLD]));
  const r = await resolveAutomationHold(SCOPE, { capability: HOLD_CAPABILITIES.OUTBOUND_SEND, supabase });
  assert.deepEqual([r.held, r.fail_closed, r.hold_ids, calls.length], [true, false, ["h1"], 2]);
});

test("a lookup that keeps failing is still held, after three attempts", async () => {
  const { supabase, calls } = client(dropped);
  const r = await checkAutomationHold({ threadKey: THREAD, capability: "send_time_dispatch" }, { supabase });
  assert.deepEqual([r.held, r.hold_type, r.fail_closed, calls.length], [true, "lookup_error", true, 3]);
});

test("the database's own refusal is not asked again", async () => {
  for (const [status, code] of [[401, "PGRST301"], [403, "42501"], [404, "PGRST202"], [400, "P0001"]]) {
    const { supabase, calls } = client(() => json({ code, message: "no" }, status), () => json([]));
    const r = await resolveAutomationHold(SCOPE, { capability: HOLD_CAPABILITIES.OUTBOUND_SEND, supabase });
    assert.deepEqual([code, r.held, r.fail_closed, calls.length], [code, true, true, 1]);
  }
});

test("a connection that never answers is given up on and tried again", async () => {
  const hang = (init) => new Promise((_, reject) => {
    const keep_alive = setTimeout(() => {}, 5000);
    init.signal.addEventListener("abort", () => { clearTimeout(keep_alive); reject(init.signal.reason); });
  });
  const { supabase, calls } = client(hang, () => json([]));
  const limits = [];
  const real_timeout = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => { limits.push(ms); return real_timeout.call(AbortSignal, ms); };
  let r;
  try {
    r = await readRpc(supabase, "automation_hold_for", {}, { timeout_ms: 30, delays_ms: [0] });
    await readRpc(client(() => json([])).supabase, "automation_hold_for", {});
  } finally { AbortSignal.timeout = real_timeout; }
  assert.deepEqual(limits, [30, 30, 5000]);
  assert.deepEqual([r.error, r.data, r.attempts, calls.length], [null, [], 2, 2]);
});

test("a failed connection counts as transient; an answer never does", () => {
  assert.equal(isTransientReadError(null), false);
  assert.equal(isTransientReadError(new TypeError("fetch failed")), true);
  assert.equal(isTransientReadError({ code: "ECONNRESET" }), true);
  assert.equal(isTransientReadError({ code: "23", message: "timeout" }, 0), true);
  assert.equal(isTransientReadError({ code: "42501" }, 403), false);
  assert.equal(isTransientReadError({ code: "42883" }), false);
  assert.equal(isTransientReadError({ message: "permission denied" }), false);
});

test("the supervisor's two reads survive one dropped connection, and still throw when it lasts", async () => {
  const ok = client(dropped, () => json({ locked: false }));
  assert.deepEqual(await readSupervisorThreadLock({ supabase: ok.supabase, thread_keys: [THREAD] }), { locked: false });
  const locked = client(dropped, () => json({ locked: true, lock_id: 1 }));
  assert.equal((await readSupervisorThreadLock({ supabase: locked.supabase, thread_keys: [THREAD] })).locked, true);
  const beat = client(dropped, () => json({ present: true }));
  assert.deepEqual(await readSupervisorGateStatus({ supabase: beat.supabase }), { present: true });
  await assert.rejects(readSupervisorThreadLock({ supabase: client(dropped).supabase, thread_keys: [THREAD] }));
  await assert.rejects(readSupervisorGateStatus({ supabase: client(dropped).supabase }));
});

const row = (metadata = {}) => ({ id: "r1", thread_key: THREAD, to_phone_number: THREAD, from_phone_number: FROM, queue_status: "queued", message_body: "Hello", metadata });
const LOOKUP_ERROR = { held: true, hold_type: "lookup_error", reason: "automation_hold_lookup_failed", hold_id: null };

test("the send-time guard blocks both, and names them apart", () => {
  const failed = evaluateSendTimeContactGuard(row(), { automation_hold: LOOKUP_ERROR });
  assert.deepEqual([failed.blocked, failed.reason, failed.detail.read], [true, SEND_TIME_GUARD_REASONS.READ_FAILED, "automation_hold"]);
  const real = evaluateSendTimeContactGuard(row(), { automation_hold: { held: true, hold_type: "legal_hold", reason: "attorney", hold_id: "h1" } });
  assert.deepEqual([real.blocked, real.reason, real.detail.hold_id], [true, SEND_TIME_GUARD_REASONS.AUTOMATION_HOLD, "h1"]);
});

/** send_queue over a Map; update() honours the lock token like the database does. */
function queueDb(first_row, { fail_closing_writes = 0, closing_filters = [] } = {}) {
  const rows = new Map([[first_row.id, { ...first_row }]]);
  let failures = fail_closing_writes;
  const chain = (patch) => {
    const eq = {}; let statuses = null;
    const run = () => {
      if (patch?.queue_status === "cancelled") closing_filters.push({ ...eq });
      if (patch?.queue_status === "cancelled" && failures > 0) { failures -= 1; return { data: null, error: { message: "fetch failed" } }; }
      const r = rows.get(eq.id);
      if (!r || (eq.lock_token !== undefined && r.lock_token !== eq.lock_token) || (statuses && !statuses.includes(r.queue_status))) return { data: null, error: null };
      if (patch) Object.assign(r, patch);
      return { data: { ...r }, error: null };
    };
    const c = { eq: (k, v) => { eq[k] = v; return c; }, in: (_k, v) => { statuses = v; return c; }, select: () => c, maybeSingle: async () => run(), then: (a, b) => Promise.resolve(run()).then(a, b) };
    return c;
  };
  const empty = new Proxy(() => empty, { get: (_t, k) => (k === "then" ? (a) => a({ data: [], error: null, count: 0 }) : k === "maybeSingle" || k === "single" ? async () => ({ data: null, error: null }) : empty) });
  return {
    rows,
    rpc: async () => ({ data: [], error: null }),
    from: (table) => (table === "send_queue" ? { select: () => chain(null), update: chain } : empty),
  };
}

async function sendNow(supabase, guard) {
  let provider_calls = 0;
  const result = await executeManualInboxSendNow(
    { thread_key: THREAD, to_phone_number: THREAD, from_phone_number: FROM, message_body: "Hello", queue_key: "inbox:hold-1223", source: "manual_inbox", action: "send_now" },
    {
      supabase,
      getSystemValue: async (key) => ({ queue_processor_mode: "live", queue_execution_mode: "normal" })[key] ?? null,
      createQueueRowImpl: async (input) => ({ ok: true, queue_row_id: "r1", queue_id: "r1", queue_key: input.queue_key, result: { raw: { metadata: input.metadata } } }),
      sendTextgridImpl: async () => { provider_calls += 1; return { ok: true, sid: "SM1" }; },
      finalizeSendQueueSuccessImpl: async (r) => ({ ...r, queue_status: "sent" }),
      writeOutboundSuccessMessageEventImpl: async () => ({ id: "e1" }),
      finalizeSendQueueFailureImpl: async (r) => ({ ...r, queue_status: "failed" }),
      writeOutboundFailureMessageEventImpl: async () => null,
      runSendTimeContactGuard: guard,
      ...s11ManualSendDeps(),
    },
  );
  return { result, provider_calls };
}
const onScreen = (r) => describeSendFailure({
  reason: r.reason, detail: r.detail_reason,
  stoppedByLeadCommand: wasStoppedByLeadCommand({ reason: r.reason, providerAttempted: r.provider_attempted, outcomePending: r.outcome_pending }),
});

test("a manual text stopped by an unreadable check: not sent, row closed, the person is told to press Send again", async () => {
  const supabase = queueDb(row());
  const { result, provider_calls } = await sendNow(supabase, async (r) => evaluateSendTimeContactGuard(r, { automation_hold: LOOKUP_ERROR }));
  assert.deepEqual([result.ok, result.sent, result.provider_attempted, result.retryable, result.hard_block, provider_calls], [false, false, false, true, false, 0]);
  const closed = supabase.rows.get("r1");
  assert.deepEqual([closed.queue_status, closed.is_locked, closed.lock_token, closed.failed_reason], ["cancelled", false, null, "stopped_before_provider"]);
  assert.equal(closed.metadata.dispatch_refused.reason, "send_time_guard_read_failed");
  assert.deepEqual(closed.metadata.dispatch_refused.detail, { read: "automation_hold", hold_type: "lookup_error", hold_reason: "automation_hold_lookup_failed" });
  assert.equal(closed.metadata.next_eligible_at, undefined);
  assert.equal(onScreen(result), "LeadCommand could not finish its check before sending, so this text was not sent. Press Send to try again.");
});

test("a real hold still stops a manual text, says so, and the row is closed", async () => {
  const supabase = queueDb(row());
  const { result, provider_calls } = await sendNow(supabase, async (r) => evaluateSendTimeContactGuard(r, { automation_hold: { held: true, hold_type: "legal_hold", reason: "attorney", hold_id: "h1" } }));
  assert.deepEqual([result.ok, result.retryable, result.hard_block, provider_calls, supabase.rows.get("r1").queue_status], [false, false, true, 0, "cancelled"]);
  assert.equal(onScreen(result), "LeadCommand has this conversation on hold, so this text was not sent.");
});

test("closing the row survives two failed writes", async () => {
  const supabase = queueDb(row(), { fail_closing_writes: 2 });
  await sendNow(supabase, async (r) => evaluateSendTimeContactGuard(r, { automation_hold: LOOKUP_ERROR }));
  assert.deepEqual([supabase.rows.get("r1").queue_status, supabase.rows.get("r1").lock_token], ["cancelled", null]);
});

const READ_FAILS = async (r) => evaluateSendTimeContactGuard(r, { automation_hold: LOOKUP_ERROR });

test("closing only ever touches the row while this press still holds it", async () => {
  const closing_filters = [];
  const supabase = queueDb(row(), { closing_filters });
  const { result } = await sendNow(supabase, async (r) => {
    // Something else ended the row while the check was still running.
    Object.assign(supabase.rows.get("r1"), { queue_status: "expired", is_locked: false, lock_token: null });
    return READ_FAILS(r);
  });
  assert.deepEqual([closing_filters.length, /^manual_send:/.test(closing_filters[0].lock_token)], [1, true]);
  assert.equal(supabase.rows.get("r1").queue_status, "expired");
  assert.deepEqual([result.sent, result.queue_status, result.retryable], [false, "processing", false]);
  assert.equal(onScreen(result), "LeadCommand could not finish its check before sending, so this text was not sent and will not go out later.");
});

test("a row that could not be closed is not reported as closed, and recovery never sends it", async () => {
  const supabase = queueDb(row(), { fail_closing_writes: 3 });
  const { result, provider_calls } = await sendNow(supabase, READ_FAILS);
  const left = supabase.rows.get("r1");
  assert.deepEqual([left.queue_status, result.queue_status, result.retryable, provider_calls], ["processing", "processing", false, 0]);
  const verdict = evaluateExpiredProcessingLease(left, { attempts_readable: true, attempts: [] });
  assert.deepEqual([verdict.action, verdict.blockers], ["manual_review", ["manual_send_never_requeued"]]);
  assert.equal(buildLeaseRecoveryPatch(left, verdict).queue_status, "expired");
  // Known by its lock alone, and by its record once the lock is gone.
  assert.equal(evaluateExpiredProcessingLease({ ...left, metadata: {} }, { attempts_readable: true }).action, "manual_review");
  assert.equal(evaluateExpiredProcessingLease({ ...left, lock_token: null }, { attempts_readable: true }).action, "manual_review");
  assert.equal(evaluateExpiredProcessingLease({ ...left, lock_token: "run-1", metadata: {} }, { attempts_readable: true }).action, "redispatch");
});

test("a queue tick leaves a manual text alone while its checks run, and ends it unsent after ten minutes", async () => {
  const supabase = queueDb(row());
  let during = null;
  await sendNow(supabase, async (r) => { during = structuredClone(supabase.rows.get("r1")); return READ_FAILS(r); });
  const claimed_at = Date.parse(during.locked_at);
  assert.equal(Date.parse(during.metadata.processing_timeout_at) - claimed_at, 600_000);
  // As the tick reads it: its select does not load locked_at.
  const { locked_at: _not_loaded, ...as_read } = during;
  const tick = async (at) => {
    const writes = [];
    const answer = (data) => {
      const q = new Proxy(() => q, { get: (_t, k) => (k === "then" ? (a) => a({ data, error: null, count: 0 }) : k === "maybeSingle" || k === "single" ? async () => ({ data: null, error: null }) : () => q) });
      return q;
    };
    let first = true;
    const db = {
      rpc: async () => ({ data: [], error: null }),
      from: (table) => ({
        select: () => { const rows = table === "send_queue" && first ? [as_read] : []; if (table === "send_queue") first = false; return answer(rows); },
        update: (patch) => { if (table === "send_queue") writes.push(patch); return answer([{ id: "r1" }]); },
        insert: () => answer([]), upsert: () => answer([]),
      }),
    };
    const out = await reconcileCanonicalQueueLifecycle({ now: new Date(at).toISOString(), queue_emergency_stop_at: null, queue_processor_mode: "live", supabase: db });
    return { expired: out.expired_processing_leases, statuses: writes.map((w) => w.queue_status).filter(Boolean) };
  };
  assert.deepEqual(await tick(claimed_at + 60_000), { expired: 0, statuses: [] });
  assert.deepEqual(await tick(claimed_at + 601_000), { expired: 1, statuses: ["expired"] });
});

test("a hold lookup that fails before a row exists also tells the person why", async () => {
  __setAutomationHoldResolverForTests(() => ({ held: true, fail_closed: true, holds: [], hold_ids: [], reason: "automation_hold_lookup_failed" }));
  try {
    const { result, provider_calls } = await sendNow(queueDb(row()), READ_FAILS);
    assert.deepEqual([result.ok, result.queue_created, provider_calls], [false, false, 0]);
    assert.equal(onScreen(result), "LeadCommand could not finish its check before sending, so this text was not sent. Press Send to try again.");
  } finally { __setAutomationHoldResolverForTests(null); }
});

test("a real hold's own words are never copied to the row or the log", async () => {
  const supabase = queueDb(row());
  await sendNow(supabase, async (r) => evaluateSendTimeContactGuard(r, { automation_hold: { held: true, hold_type: "legal_hold", reason: `call Jane on ${THREAD}`, hold_id: "h1" } }));
  assert.deepEqual(supabase.rows.get("r1").metadata.dispatch_refused.detail, { hold_type: "legal_hold", hold_id: "h1" });
});

test("a manual text with nothing against it goes out once", async () => {
  const { result, provider_calls } = await sendNow(queueDb(row()), async (r) => evaluateSendTimeContactGuard(r, { automation_hold: { held: false } }));
  assert.deepEqual([result.ok, provider_calls], [true, 1]);
});

test("an automatic row is still deferred, not cancelled, and records which check deferred it", async () => {
  const supabase = queueDb({ ...row(), queue_status: "queued", lock_token: "t", is_locked: true });
  const guard = { reason: "send_time_guard_read_failed", detail: { read: "automation_hold", hold_type: "lookup_error", hold_reason: "automation_hold_lookup_failed", error: `for ${THREAD}` } };
  const r = await deferSendAtGuard(supabase.rows.get("r1"), guard, { supabase, now: "2026-12-24T03:12:00.000Z" });
  const kept = supabase.rows.get("r1");
  assert.deepEqual([r.deferred, r.final_queue_status, kept.queue_status, kept.is_locked, kept.metadata.next_eligible_at], [true, "queued", "queued", false, "2026-12-24T03:22:00.000Z"]);
  assert.deepEqual(kept.metadata.send_time_guard_detail, { read: "automation_hold", hold_type: "lookup_error", hold_reason: "automation_hold_lookup_failed" });
  assert.ok(!JSON.stringify(kept.metadata).includes(THREAD));
});
