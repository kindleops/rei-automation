// Launch condition 7, LeadCommand lane: the AGNTEI independent supervisor's heartbeat gate on every AUTOMATED send
// path and its thread lock on the manual Inbox send (apps/api/src/lib/domain/supervisor/agntei-supervisor-gate.js).
//
//   * the pure verdict: missing / stale / dated ahead / no key / bad signature / ok = false / fresh, signed and ok;
//     the exact signed string of the AGNTEI contract (v1|leadcommand|beat_at ms|pass_count|1/0); hex and base64 keys;
//   * born closed: outside the test runtime the check applies with no reader, and with no database it refuses;
//   * the canonical send authority (every automated caller: queue runner, campaign dispatch, agent-text rows,
//     replays, buyer blasts, verification, automated send-now, scoped canary) refuses on each heartbeat reason and
//     permits only on a fresh, signed, ok beat;
//   * the LAST HOP (sendTextgridSMS): an automated send of every source refuses BEFORE the provider is called; an
//     issued manual-operator verdict is not held by the heartbeat but refuses on a supervisor thread lock (and on an
//     unreadable lock);
//   * the manual Inbox (executeManualInboxSendNow with an operator) refuses on a lock before any queue row;
//   * nothing in the gate un-halts or un-locks; every automated provider seam is wired to the gate (source check).
import "../helpers/critical-test-environment.mjs";
import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  SUPERVISOR_REASONS,
  SUPERVISOR_FAILING_DETAILS,
  SUPERVISOR_HEARTBEAT_KEY_ENV,
  SUPERVISOR_HEARTBEAT_MAX_AGE_MS,
  supervisorHeartbeatMessage,
  evaluateSupervisorHeartbeat,
  checkSupervisorHeartbeat,
  checkSupervisorThreadLock,
  supervisorGateApplies,
  verifySupervisorHeartbeatSignature,
  __setSupervisorGateModeForTests,
} from "@/lib/domain/supervisor/agntei-supervisor-gate.js";
import { evaluateCanonicalSendAuthority } from "@/lib/domain/queue/canonical-send-authority.js";
import { evaluateManualSendAuthority } from "@/lib/domain/queue/manual-send-authority.js";
import { sendTextgridSMS } from "@/lib/providers/textgrid.js";
import { resetTextgridConfigCache } from "@/lib/config/textgrid-config.js";
import { executeManualInboxSendNow } from "@/lib/domain/inbox/send-now-service.js";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src");
const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8");
/** Block comments first, then line comments (a `//` that starts a line or follows whitespace; never inside "a/b"). */
const stripJsComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[ \t])\/\/.*$/gm, "$1");

afterEach(() => __setSupervisorGateModeForTests(null));

// ── fixtures ─────────────────────────────────────────────────────────────────

const KEY_BYTES = crypto.randomBytes(32);
const KEY_HEX = KEY_BYTES.toString("hex");
const ENV = Object.freeze({ NODE_ENV: "test", [SUPERVISOR_HEARTBEAT_KEY_ENV]: KEY_HEX });
const NOW = Date.parse("2026-11-28T18:00:00.000Z");
const iso = (t) => new Date(t).toISOString();

function sign({ beat_at, pass_count, ok }, key = KEY_BYTES) {
  return crypto.createHmac("sha256", key).update(`v1|leadcommand|${Date.parse(beat_at)}|${pass_count}|${ok ? 1 : 0}`).digest("hex");
}
/** What agntei_supervisor_gate_status() returns for one beat `age_ms` old on the database clock. */
function beat({ age_ms = 5_000, ok = true, pass_count = 42, signature, key, present = true, db_now = NOW } = {}) {
  if (!present) return { present: false, db_now: iso(db_now) };
  const beat_at = iso(db_now - age_ms);
  return { present: true, beat_id: 7, beat_at, received_at: beat_at, pass_count, ok, signature: signature ?? sign({ beat_at, pass_count, ok }, key), db_now: iso(db_now) };
}
const reader = (status) => async () => status;

const EMERGENCY_AT = "2026-10-31T12:00:00.000Z";
const THREAD = "+15005550006";
const FROM = "+15005550001";
const OPERATOR = Object.freeze({
  kind: "ops_dashboard_operator", authenticated: true, auth_source: "ops_dashboard_session",
  via: "header:x-ops-dashboard-secret", id: "11111111-1111-4111-8111-111111111111", email: null,
});
const controlPlane = (values) => async (key) => (Object.prototype.hasOwnProperty.call(values, key) ? values[key] : null);
const AUTOMATION_HEALTHY = Object.freeze({ queue_emergency_stop_at: null, queue_processor_mode: "live", queue_execution_mode: "normal", global_send_shutdown_at: null, manual_send_mode: "enabled" });
const AUTOMATION_STOPPED_MANUAL_ENABLED = Object.freeze({ queue_emergency_stop_at: EMERGENCY_AT, queue_processor_mode: "off", queue_execution_mode: "stopped", global_send_shutdown_at: null, manual_send_mode: "enabled" });

// ═════════════════════════════════════════════════════════════════════════════
// 1. the pure verdict
// ═════════════════════════════════════════════════════════════════════════════

test("1a. the signed string is exactly the AGNTEI contract: v1|leadcommand|<beat_at ms>|<pass_count>|<1|0>", () => {
  assert.equal(Date.parse("2026-11-28T18:00:00.123Z"), 1795888800123);
  assert.equal(supervisorHeartbeatMessage({ beat_at: "2026-11-28T18:00:00.123Z", pass_count: 9, ok: true }), "v1|leadcommand|1795888800123|9|1");
  assert.equal(supervisorHeartbeatMessage({ beat_at: "2026-11-28T18:00:00.123Z", pass_count: 9, ok: false }), "v1|leadcommand|1795888800123|9|0");
});

test("1b. fresh, signed and ok passes; the reason codes for every other case", () => {
  const ok = evaluateSupervisorHeartbeat(beat(), { env: ENV });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.pass_count, 42);

  assert.equal(evaluateSupervisorHeartbeat(beat({ present: false }), { env: ENV }).reason, SUPERVISOR_REASONS.HEARTBEAT_MISSING);
  assert.equal(evaluateSupervisorHeartbeat(beat({ age_ms: SUPERVISOR_HEARTBEAT_MAX_AGE_MS }), { env: ENV }).ok, true, "exactly 180 s is still fresh");
  assert.equal(evaluateSupervisorHeartbeat(beat({ age_ms: SUPERVISOR_HEARTBEAT_MAX_AGE_MS + 1 }), { env: ENV }).reason, SUPERVISOR_REASONS.HEARTBEAT_STALE);
  assert.equal(evaluateSupervisorHeartbeat(beat({ age_ms: -31_000 }), { env: ENV }).reason, SUPERVISOR_REASONS.HEARTBEAT_STALE, "dated ahead of the database clock");

  const notOk = evaluateSupervisorHeartbeat(beat({ ok: false }), { env: ENV });
  assert.deepEqual([notOk.reason, notOk.detail], [SUPERVISOR_REASONS.HEARTBEAT_FAILING, SUPERVISOR_FAILING_DETAILS.NOT_OK]);
  const forged = evaluateSupervisorHeartbeat(beat({ key: crypto.randomBytes(32) }), { env: ENV });
  assert.deepEqual([forged.reason, forged.detail], [SUPERVISOR_REASONS.HEARTBEAT_FAILING, SUPERVISOR_FAILING_DETAILS.SIGNATURE_INVALID]);
  const unsigned = evaluateSupervisorHeartbeat(beat({ signature: "" }), { env: ENV });
  assert.equal(unsigned.detail, SUPERVISOR_FAILING_DETAILS.SIGNATURE_INVALID);
  const noKey = evaluateSupervisorHeartbeat(beat(), { env: { NODE_ENV: "test" } });
  assert.deepEqual([noKey.reason, noKey.detail], [SUPERVISOR_REASONS.HEARTBEAT_FAILING, SUPERVISOR_FAILING_DETAILS.KEY_MISSING]);
  assert.equal(evaluateSupervisorHeartbeat(null, { env: ENV }).reason, SUPERVISOR_REASONS.HEARTBEAT_FAILING);
});

test("1c. any signed field changed in the database fails the signature: ok flag, pass count, beat time", () => {
  const good = beat({ ok: false });
  assert.equal(evaluateSupervisorHeartbeat({ ...good, ok: true }, { env: ENV }).detail, SUPERVISOR_FAILING_DETAILS.SIGNATURE_INVALID, "a failing beat flipped to ok");
  assert.equal(evaluateSupervisorHeartbeat({ ...beat(), pass_count: 43 }, { env: ENV }).detail, SUPERVISOR_FAILING_DETAILS.SIGNATURE_INVALID);
  const old = beat({ age_ms: 600_000 });
  const moved = { ...old, beat_at: iso(NOW - 1_000), received_at: iso(NOW - 1_000) };
  assert.equal(evaluateSupervisorHeartbeat(moved, { env: ENV }).detail, SUPERVISOR_FAILING_DETAILS.SIGNATURE_INVALID, "an old beat re-dated");
  // replaying an old genuinely signed row only goes stale
  assert.equal(evaluateSupervisorHeartbeat(old, { env: ENV }).reason, SUPERVISOR_REASONS.HEARTBEAT_STALE);
});

test("1d. the key may be configured as hex or base64 of the 32 bytes; the signature as hex or base64", () => {
  const b = beat();
  assert.equal(verifySupervisorHeartbeatSignature(b, KEY_HEX), true);
  assert.equal(verifySupervisorHeartbeatSignature(b, KEY_BYTES.toString("base64")), true);
  const b64sig = Buffer.from(b.signature, "hex").toString("base64");
  assert.equal(verifySupervisorHeartbeatSignature({ ...b, signature: b64sig }, KEY_HEX), true);
  assert.equal(verifySupervisorHeartbeatSignature(b, crypto.randomBytes(32).toString("hex")), false);
  assert.equal(verifySupervisorHeartbeatSignature(b, ""), false);
});

// ═════════════════════════════════════════════════════════════════════════════
// 2. born closed, read fresh
// ═════════════════════════════════════════════════════════════════════════════

test("2a. outside the test runtime the check ALWAYS applies, and with no database it refuses (fail closed)", async () => {
  assert.equal(supervisorGateApplies({ env: { NODE_ENV: "production" } }), true);
  assert.equal(supervisorGateApplies({ env: {} }), true);
  // a database client that cannot call RPCs (no Supabase) -> no heartbeat can be read
  const v = await checkSupervisorHeartbeat({ env: { NODE_ENV: "production", [SUPERVISOR_HEARTBEAT_KEY_ENV]: KEY_HEX }, supabase: {} });
  assert.equal(v.ok, false);
  assert.deepEqual([v.reason, v.detail], [SUPERVISOR_REASONS.HEARTBEAT_FAILING, SUPERVISOR_FAILING_DETAILS.NO_CLIENT]);
  const lock = await checkSupervisorThreadLock([THREAD], { env: { NODE_ENV: "production" }, supabase: {} });
  assert.deepEqual([lock.ok, lock.reason], [false, SUPERVISOR_REASONS.THREAD_LOCK_UNREADABLE]);
});

test("2b. no beat ever recorded, a read error and an RPC error all refuse; every call reads again (never cached)", async () => {
  __setSupervisorGateModeForTests("enforce");
  let reads = 0;
  const rpcClient = (results) => ({ rpc: async (fn) => { reads += 1; assert.equal(fn, "agntei_supervisor_gate_status"); return results.shift(); } });
  const client = rpcClient([{ data: beat({ present: false }) }, { error: { message: "permission denied" } }, { data: beat() }, { data: beat({ age_ms: 200_000 }) }]);
  const deps = { supabase: client, env: ENV, now: NOW };
  assert.equal((await checkSupervisorHeartbeat(deps)).reason, SUPERVISOR_REASONS.HEARTBEAT_MISSING);
  const err = await checkSupervisorHeartbeat(deps);
  assert.deepEqual([err.reason, err.detail], [SUPERVISOR_REASONS.HEARTBEAT_FAILING, SUPERVISOR_FAILING_DETAILS.UNREADABLE]);
  assert.equal((await checkSupervisorHeartbeat(deps)).ok, true);
  assert.equal((await checkSupervisorHeartbeat(deps)).reason, SUPERVISOR_REASONS.HEARTBEAT_STALE, "a beat that went stale is seen on the next call");
  assert.equal(reads, 4);
  assert.equal((await checkSupervisorHeartbeat({ readStatus: async () => { throw new Error("boom"); }, env: ENV })).reason, SUPERVISOR_REASONS.HEARTBEAT_FAILING);
});

test("2c. thread lock: locked refuses, unlocked passes, malformed / error / no key refuses; the read carries every key", async () => {
  let seen = null;
  const locked = await checkSupervisorThreadLock(["+13125550188", "3125550188"], { env: ENV, readLock: async (keys) => { seen = keys; return { locked: true, lock_id: 5, locked_at: "2026-11-28T17:00:00Z" }; } });
  assert.deepEqual([locked.ok, locked.reason, locked.lock_id], [false, SUPERVISOR_REASONS.THREAD_LOCKED, 5]);
  assert.deepEqual(seen, ["+13125550188", "3125550188"]);
  assert.equal((await checkSupervisorThreadLock([THREAD], { env: ENV, readLock: async () => ({ locked: false }) })).ok, true);
  assert.equal((await checkSupervisorThreadLock([THREAD], { env: ENV, readLock: async () => ({}) })).reason, SUPERVISOR_REASONS.THREAD_LOCK_UNREADABLE);
  assert.equal((await checkSupervisorThreadLock([THREAD], { env: ENV, readLock: async () => { throw new Error("db down"); } })).reason, SUPERVISOR_REASONS.THREAD_LOCK_UNREADABLE);
  assert.equal((await checkSupervisorThreadLock([], { env: ENV, readLock: async () => ({ locked: false }) })).reason, SUPERVISOR_REASONS.THREAD_LOCK_UNREADABLE);
  // the RPC shape the migration defines
  const rpc = { rpc: async (fn, args) => { assert.equal(fn, "agntei_supervisor_thread_lock_status"); assert.deepEqual(args, { p_thread_keys: [THREAD] }); return { data: { locked: false } }; } };
  __setSupervisorGateModeForTests("enforce");
  assert.equal((await checkSupervisorThreadLock([THREAD], { env: ENV, supabase: rpc })).ok, true);
});

// ═════════════════════════════════════════════════════════════════════════════
// 3. the canonical send authority (every automated caller)
// ═════════════════════════════════════════════════════════════════════════════

test("3a. canonical authority: a healthy control plane is NOT enough; each heartbeat reason refuses with its code", async () => {
  const run = (status, extra = {}) => evaluateCanonicalSendAuthority({
    getSystemValue: controlPlane(AUTOMATION_HEALTHY), action: "queue_runner", supervisor: { readStatus: reader(status), env: ENV, now: NOW }, ...extra,
  });
  const ok = await run(beat());
  assert.equal(ok.ok, true, JSON.stringify(ok));
  for (const [status, reason] of [
    [beat({ present: false }), SUPERVISOR_REASONS.HEARTBEAT_MISSING],
    [beat({ age_ms: 181_000 }), SUPERVISOR_REASONS.HEARTBEAT_STALE],
    [beat({ ok: false }), SUPERVISOR_REASONS.HEARTBEAT_FAILING],
    [beat({ key: crypto.randomBytes(32) }), SUPERVISOR_REASONS.HEARTBEAT_FAILING],
  ]) {
    const v = await run(status);
    assert.deepEqual([v.ok, v.reason, v.status, v.sent], [false, reason, 423, false], JSON.stringify(v));
  }
  // the scoped canary runs supervised too
  const canary = await run(beat({ present: false }), { scopedCanary: true });
  assert.deepEqual([canary.ok, canary.reason], [false, SUPERVISOR_REASONS.HEARTBEAT_MISSING]);
  assert.equal((await run(beat(), { scopedCanary: true })).ok, true);
  // a brake still answers first (the supervisor never lifts one)
  const braked = await evaluateCanonicalSendAuthority({ getSystemValue: controlPlane(AUTOMATION_STOPPED_MANUAL_ENABLED), supervisor: { readStatus: reader(beat()), env: ENV, now: NOW } });
  assert.equal(braked.ok, false);
  assert.notEqual(braked.reason, null);
  assert.ok(!String(braked.reason).startsWith("supervisor_"), braked.reason);
});

test("3b. every automated provider seam routes through the canonical authority or the last-hop gate (source check)", () => {
  // the canonical authority carries the heartbeat
  const authority = read("lib/domain/queue/canonical-send-authority.js");
  assert.match(authority, /checkSupervisorHeartbeat/);
  // the callers of the canonical authority (queue runner per-row processor, campaign row dispatch, buyer blast,
  // automated send-now, verification)
  for (const rel of [
    "lib/domain/queue/process-send-queue.js",
    "lib/domain/communications/dispatch-seller-queue-row.js",
    "lib/domain/buyers/send-buyer-blast.js",
    "lib/domain/inbox/send-now-service.js",
    "lib/verification/live-textgrid.js",
  ]) assert.match(read(rel), /evaluateCanonicalSendAuthority\(/, rel);
  // the last hop: every provider call crosses sendTextgridSMS, which checks the heartbeat unless an issued manual
  // verdict licensed the send, and then checks the thread lock
  const tg = read("lib/providers/textgrid.js");
  const seam = tg.slice(tg.indexOf("export async function sendTextgridSMS"));
  const gate = seam.indexOf("checkSupervisorHeartbeat(");
  const lock = seam.indexOf("checkSupervisorThreadLock(");
  const fetchAt = seam.indexOf("fetch(");
  assert.ok(gate > 0 && lock > 0, "both checks are in sendTextgridSMS");
  assert.ok(fetchAt < 0 || (gate < fetchAt && lock < fetchAt), "both checks run before the provider request");
  assert.match(seam.slice(0, gate), /if \(manual_operator_authority\)/, "only an issued manual verdict skips the heartbeat");
  // nothing on the LeadCommand side un-halts or un-locks. Judged on CODE only: comments are stripped first (block
  // comments, then line comments), so prose in the header can neither fail nor satisfy a check.
  const mod = stripJsComments(read("lib/domain/supervisor/agntei-supervisor-gate.js"));
  assert.ok(mod.includes("checkSupervisorHeartbeat") && !mod.includes("THE LeadCommand side"), "comment stripping kept the code and dropped the header");
  // the only .from( allowed is Buffer.from (decoding the key / signature); any other is a table read or write
  const tableCalls = [...mod.matchAll(/(\w*)\s*\??\.\s*from\s*\(/g)].filter((m) => m[1] !== "Buffer").map((m) => m[0]);
  assert.deepEqual(tableCalls, [], "the gate module touches no table (it only calls the two read RPCs)");
  assert.doesNotMatch(mod, /\.(?:insert|upsert|delete)\s*\(/, "the gate module writes nothing");
  // exactly two RPC calls, both the service-role READS (through readRpc, which retries a dropped connection);
  // never a contract (beat / halt / lock) function
  assert.doesNotMatch(mod, /\.rpc\s*\(/, "no function call outside readRpc");
  assert.deepEqual([...mod.matchAll(/\breadRpc\(\s*\w+\s*,\s*([A-Za-z_"']+)/g)].map((m) => m[1]).sort(), ["SUPERVISOR_GATE_STATUS_FN", "SUPERVISOR_THREAD_LOCK_STATUS_FN"]);
  assert.doesNotMatch(mod, /agntei_supervisor_(?:beat|halt|lock_thread|recent_outbound)\b/, "the API never calls the supervisor's own functions");
  assert.doesNotMatch(mod, /queue_emergency_stop_at['"]?\s*[:=]/, "the gate module never sets or clears the stop");
  assert.doesNotMatch(mod, /function\s+\w*(?:release|unlock|resume|unhalt|clear)\w*\s*\(/i, "no un-halt / un-lock function");
});

// ═════════════════════════════════════════════════════════════════════════════
// 4. the last hop (sendTextgridSMS)
// ═════════════════════════════════════════════════════════════════════════════

async function sendThroughAdapter({ send_authority = null, metadata = null, source = null, values = {}, supervisor, to = THREAD }) {
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;
  process.env.SUPABASE_URL = "https://stub.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "stub-service-role";
  process.env.TEXTGRID_ACCOUNT_SID = "AC_test_account";
  process.env.TEXTGRID_AUTH_TOKEN = "test_token";
  resetTextgridConfigCache();
  const { primeSystemControlValue, primeSystemControlCache, clearSystemControlCache } = await import("@/lib/system-control.js");
  clearSystemControlCache();
  for (const [key, value] of Object.entries({ ...AUTOMATION_HEALTHY, queue_emergency_stop_at: "", global_send_shutdown_at: "", ...values })) primeSystemControlValue(key, value);
  primeSystemControlCache("outbound_sms_enabled", true);
  const provider_calls = [];
  globalThis.fetch = async (url) => {
    const href = String(url?.url || url || "");
    if (href.includes("api.textgrid.com")) provider_calls.push(href);
    else throw new Error(`unexpected fetch: ${href}`);
    return { status: 201, ok: true, text: async () => JSON.stringify({ sid: "SMsupervisor1", status: "queued" }) };
  };
  try {
    const result = await sendTextgridSMS({ to, from: FROM, body: "Hi Dana, following up on your property.", bypass_system_control: true, source, metadata, send_authority, supervisor });
    return { result, error: null, provider_calls };
  } catch (error) {
    return { result: null, error, provider_calls };
  } finally {
    globalThis.fetch = originalFetch;
    process.env = originalEnv;
    resetTextgridConfigCache();
    clearSystemControlCache();
  }
}

test("4a. last hop: every automated source refuses BEFORE the provider on each heartbeat reason", async () => {
  const sources = [
    ["queue_runner", { source: "queue_runner" }],
    ["campaign dispatch", { source: "campaign_outbound", campaign_id: "c1" }],
    ["agent text", { source: "agent_text", queue_key: "agent_text:1" }],
    ["replay / retry", { source: "retry_send_queue", replay: true }],
    ["buyer blast", { source: "buyer_blast" }],
    ["a row that CLAIMS to be manual", { source: "manual_inbox", manual_operator_send: true }],
  ];
  for (const [label, metadata] of sources) {
    for (const [status, reason] of [
      [beat({ present: false }), SUPERVISOR_REASONS.HEARTBEAT_MISSING],
      [beat({ age_ms: 400_000 }), SUPERVISOR_REASONS.HEARTBEAT_STALE],
      [beat({ ok: false }), SUPERVISOR_REASONS.HEARTBEAT_FAILING],
    ]) {
      const r = await sendThroughAdapter({ metadata, source: metadata.source, supervisor: { readStatus: reader(status), env: ENV, now: NOW } });
      assert.equal(r.provider_calls.length, 0, `${label}: provider called on ${reason}`);
      assert.equal(r.error?.local_refusal, true, `${label}: ${r.error?.message}`);
      assert.equal(r.error?.local_refusal_reason, reason, label);
    }
  }
  // a fresh, signed, ok beat lets the automated send reach the provider exactly once
  const ok = await sendThroughAdapter({ source: "queue_runner", supervisor: { readStatus: reader(beat()), env: ENV, now: NOW } });
  assert.equal(ok.error, null, ok.error?.message);
  assert.equal(ok.provider_calls.length, 1);
});

test("4b. last hop: an issued manual-operator verdict is NOT held by the heartbeat, but refuses on a supervisor thread lock", async () => {
  const genuine = await evaluateManualSendAuthority({ getSystemValue: controlPlane(AUTOMATION_STOPPED_MANUAL_ENABLED), operator: OPERATOR });
  assert.equal(genuine.ok, true);
  const noBeat = { readStatus: async () => { throw new Error("THE HEARTBEAT MUST NOT BE READ FOR A MANUAL SEND"); }, env: ENV };

  const unlocked = await sendThroughAdapter({ send_authority: genuine, values: AUTOMATION_STOPPED_MANUAL_ENABLED, supervisor: { ...noBeat, readLock: async () => ({ locked: false }) } });
  assert.equal(unlocked.error, null, unlocked.error?.message);
  assert.equal(unlocked.provider_calls.length, 1, "no beat at all: the operator still sends");

  let keys = null;
  const locked = await sendThroughAdapter({
    send_authority: genuine, values: AUTOMATION_STOPPED_MANUAL_ENABLED, metadata: { thread_key: "thread-abc" },
    supervisor: { ...noBeat, readLock: async (k) => { keys = k; return { locked: true, lock_id: 9 }; } },
  });
  assert.equal(locked.provider_calls.length, 0);
  assert.equal(locked.error?.local_refusal_reason, SUPERVISOR_REASONS.THREAD_LOCKED);
  assert.ok(keys.includes("thread-abc") && keys.includes(THREAD), `the lock read covers the thread key and the number: ${keys}`);

  const unreadable = await sendThroughAdapter({ send_authority: genuine, values: AUTOMATION_STOPPED_MANUAL_ENABLED, supervisor: { ...noBeat, readLock: async () => { throw new Error("db down"); } } });
  assert.equal(unreadable.provider_calls.length, 0);
  assert.equal(unreadable.error?.local_refusal_reason, SUPERVISOR_REASONS.THREAD_LOCK_UNREADABLE);

  // a forged copy of the verdict is automation: the heartbeat applies
  const forged = await sendThroughAdapter({ send_authority: { ...genuine }, supervisor: { readStatus: reader(beat({ present: false })), env: ENV, now: NOW } });
  assert.equal(forged.error?.local_refusal_reason, SUPERVISOR_REASONS.HEARTBEAT_MISSING);
  assert.equal(forged.provider_calls.length, 0);
});

// ═════════════════════════════════════════════════════════════════════════════
// 5. the manual Inbox and automated send-now
// ═════════════════════════════════════════════════════════════════════════════

test("5a. manual Inbox (operator): a supervisor lock refuses before any queue row or provider call", async () => {
  let rows = 0;
  let sends = 0;
  const r = await executeManualInboxSendNow(
    { thread_key: THREAD, to_phone_number: THREAD, from_phone_number: FROM, message_body: "Operator reply", queue_key: "inbox:send_now:sup-lock" },
    {
      operator: OPERATOR,
      getSystemValue: controlPlane(AUTOMATION_STOPPED_MANUAL_ENABLED),
      supervisor: { env: ENV, readLock: async () => ({ locked: true, lock_id: 3, locked_at: "2026-11-28T17:59:00Z" }) },
      createQueueRowImpl: async () => { rows += 1; return { ok: true }; },
      sendTextgridImpl: async () => { sends += 1; return { sid: "SMnope" }; },
    }
  );
  assert.deepEqual([r.ok, r.status, r.reason, r.queue_created, r.provider_attempted], [false, 423, SUPERVISOR_REASONS.THREAD_LOCKED, false, false]);
  assert.equal(r.supervisor.lock_id, 3);
  assert.equal(rows + sends, 0);
});

test("5b. send-now without an operator is automation: no beat refuses before any queue row", async () => {
  let rows = 0;
  const r = await executeManualInboxSendNow(
    { thread_key: THREAD, to_phone_number: THREAD, from_phone_number: FROM, message_body: "Workflow text", queue_key: "inbox:send_now:sup-auto" },
    {
      getSystemValue: controlPlane(AUTOMATION_HEALTHY),
      supervisor: { env: ENV, now: NOW, readStatus: reader(beat({ present: false })) },
      createQueueRowImpl: async () => { rows += 1; return { ok: true }; },
      sendTextgridImpl: async () => { throw new Error("no provider"); },
    }
  );
  assert.deepEqual([r.ok, r.reason, r.queue_created], [false, SUPERVISOR_REASONS.HEARTBEAT_MISSING, false]);
  assert.equal(rows, 0);
});
