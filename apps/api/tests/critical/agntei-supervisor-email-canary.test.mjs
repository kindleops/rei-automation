// Security review task_60c527d3 (REQUEST CHANGES) on the LeadCommand lane of the AGNTEI supervisor, fix round.
//
//   1. AUTOMATED EMAIL: every email provider call (both Brevo last hops) and both email workers
//      (email-dispatch.js, process-email-queue.js) refuse on the emergency stop / global shutdown and on a missing,
//      stale or failing supervisor heartbeat, read fresh, before the provider call. A held row is put back
//      untouched (never failed). Outside the test runtime the gate always applies and nothing a caller passes
//      lifts it.
//   2. A supervisor halt (queue_emergency_stop_at) stops a scoped canary: the canonical authority refuses it before
//      the claim (the transport-side refusal is in s14i-scoped-canary-transport-authority.test.mjs).
//   3. The Worker forwards AGNTEI_SUPERVISOR_HEARTBEAT_KEY to the container (name only, never a value).
//   4. The heartbeat key is accepted only in the documented form (hex or base64 of 32 bytes), never as a literal
//      string; the beat function refuses a non-increasing pass_count (asserted at runtime by the posttest / pg suite).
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
  evaluateSupervisorHeartbeat,
  verifySupervisorHeartbeatSignature,
  signSupervisorHeartbeat,
  supervisorKeyCandidates,
} from "@/lib/domain/supervisor/agntei-supervisor-gate.js";
import {
  checkAutomatedEmailSend,
  automatedEmailGateApplies,
  __setAutomatedEmailGateForTests,
} from "@/lib/domain/supervisor/automated-email-gate.js";
import { evaluateCanonicalSendAuthority } from "@/lib/domain/queue/canonical-send-authority.js";
import { KILL_SWITCH_UNREADABLE, clearSystemControlCache } from "@/lib/system-control.js";
import { sendBrevoTransactionalEmail as sendViaProvider } from "@/lib/domain/email/brevo-provider.js";
import { sendBrevoTransactionalEmail as sendViaClient } from "@/lib/email/brevo-client.js";
import { runEmailDispatch } from "@/lib/domain/email/email-dispatch.js";
import {
  processEmailQueue,
  __setProcessEmailQueueDeps,
  __resetProcessEmailQueueDeps,
} from "@/lib/email/process-email-queue.js";
import { makeEmailDb, BRAND_SENDER, SEND_ENV, makeTransport } from "../helpers/email-db-mock.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, "../../src");
const REPO = path.resolve(HERE, "../../../..");
const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8");
const stripJsComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[ \t])\/\/.*$/gm, "$1");

afterEach(() => {
  __setAutomatedEmailGateForTests(null);
  __resetProcessEmailQueueDeps();
});

// ── fixtures ─────────────────────────────────────────────────────────────────

const KEY_BYTES = crypto.randomBytes(32);
const KEY_HEX = KEY_BYTES.toString("hex");
const ENV = Object.freeze({ NODE_ENV: "test", [SUPERVISOR_HEARTBEAT_KEY_ENV]: KEY_HEX });
const STOP_AT = "2026-11-29T07:00:00.000Z";

function freshBeat({ ok = true, pass_count = 7, key = KEY_BYTES } = {}) {
  const at = new Date().toISOString();
  const signature = crypto.createHmac("sha256", key).update(`v1|leadcommand|${Date.parse(at)}|${pass_count}|${ok ? 1 : 0}`).digest("hex");
  return { present: true, beat_id: 1, beat_at: at, received_at: at, pass_count, ok, signature, db_now: at };
}

/** Enforce the email gate with the given stop values and heartbeat status. */
function enforce({ stops = {}, status = freshBeat(), readStopValue } = {}) {
  __setAutomatedEmailGateForTests({
    mode: "enforce",
    readStopValue: readStopValue || (async (key) => stops[key] ?? null),
    readStatus: async () => status,
    env: ENV,
  });
}

/** A stop reader that is clear for the first `clearReads` reads, then active. */
function stopAfter(clearReads) {
  let n = 0;
  return async (key) => (n++ < clearReads ? null : key === "queue_emergency_stop_at" ? STOP_AT : null);
}

// ═════════════════════════════════════════════════════════════════════════════
// 1. the automated email gate
// ═════════════════════════════════════════════════════════════════════════════

test("1a. email gate: the emergency stop, the global shutdown and an unreadable stop key each refuse", async () => {
  enforce({ stops: { queue_emergency_stop_at: STOP_AT } });
  assert.deepEqual((await checkAutomatedEmailSend()).reason, "queue_emergency_stop_active");
  enforce({ stops: { global_send_shutdown_at: STOP_AT } });
  assert.deepEqual((await checkAutomatedEmailSend()).reason, "global_send_shutdown_active");
  enforce({ stops: { queue_emergency_stop_at: KILL_SWITCH_UNREADABLE } });
  const unreadable = await checkAutomatedEmailSend();
  assert.deepEqual([unreadable.ok, unreadable.reason, unreadable.detail], [false, "queue_emergency_stop_active", KILL_SWITCH_UNREADABLE]);
  enforce({ readStopValue: async () => { throw new Error("db down"); } });
  assert.equal((await checkAutomatedEmailSend()).ok, false, "a read that throws refuses");
  // cleared values do not hold
  enforce({ stops: { queue_emergency_stop_at: "cleared", global_send_shutdown_at: "" } });
  assert.equal((await checkAutomatedEmailSend()).ok, true);
});

test("1b. email gate: a missing, stale, failing or forged heartbeat refuses; fresh, signed and ok passes", async () => {
  enforce({ status: { present: false, db_now: new Date().toISOString() } });
  assert.equal((await checkAutomatedEmailSend()).reason, SUPERVISOR_REASONS.HEARTBEAT_MISSING);
  const old = new Date(Date.now() - 181_000).toISOString();
  enforce({ status: { ...freshBeat(), beat_at: old, received_at: old } });
  assert.equal((await checkAutomatedEmailSend()).reason, SUPERVISOR_REASONS.HEARTBEAT_STALE);
  enforce({ status: freshBeat({ ok: false }) });
  assert.equal((await checkAutomatedEmailSend()).reason, SUPERVISOR_REASONS.HEARTBEAT_FAILING);
  enforce({ status: freshBeat({ key: crypto.randomBytes(32) }) });
  assert.equal((await checkAutomatedEmailSend()).reason, SUPERVISOR_REASONS.HEARTBEAT_FAILING);
  enforce();
  assert.equal((await checkAutomatedEmailSend()).ok, true);
});

test("1c. email gate: outside the test runtime it ALWAYS applies, ignores anything a caller passes, and fails closed with no control plane", async () => {
  const before = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = "production";
    assert.equal(automatedEmailGateApplies(), true);

    // (i) The harness primes both stop keys to "" before every test. With those primes the stops read clear,
    // and with no database the heartbeat refuses: the gate still fails closed, on the heartbeat.
    const primedClear = await checkAutomatedEmailSend({ action: "x", readStopValue: async () => "", readStatus: async () => freshBeat() });
    assert.equal(primedClear.ok, false, JSON.stringify(primedClear));
    assert.equal(primedClear.reason, SUPERVISOR_REASONS.HEARTBEAT_FAILING);

    // (ii) With the primes cleared there is no control plane at all: the FIRST stop key read (the global
    // shutdown, as in the canonical authority and the SMS last hop) is unreadable, which reads as active.
    // The caller-supplied readers are ignored either way: they are not a seam.
    clearSystemControlCache();
    const v = await checkAutomatedEmailSend({ action: "x", readStopValue: async () => "", readStatus: async () => freshBeat() });
    assert.equal(v.ok, false, JSON.stringify(v));
    assert.equal(v.reason, "global_send_shutdown_active");
    assert.equal(v.stop_key, "global_send_shutdown_at");
    assert.equal(v.detail, KILL_SWITCH_UNREADABLE);
  } finally {
    process.env.NODE_ENV = before;
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// 2. both Brevo last hops refuse BEFORE the provider is called
// ═════════════════════════════════════════════════════════════════════════════

function fetchSpy() {
  const calls = [];
  const fetch_impl = async (url) => {
    calls.push(String(url));
    return { ok: true, status: 201, json: async () => ({ messageId: "<m1@brevo>" }) };
  };
  return { calls, fetch_impl };
}
const PAYLOAD = Object.freeze({ to: "seller@example.com", subject: "About your property", textContent: "Hello", htmlContent: "<p>Hello</p>", sender_email: "ops@example.com" });

test("2a. domain/email/brevo-provider.js: a halt or a stale heartbeat holds the send, nothing reaches Brevo; healthy sends once", async () => {
  for (const setup of [
    () => enforce({ stops: { queue_emergency_stop_at: STOP_AT } }),
    () => enforce({ status: { present: false, db_now: new Date().toISOString() } }),
  ]) {
    setup();
    const spy = fetchSpy();
    const r = await sendViaProvider({ ...PAYLOAD }, { api_key: "test-key", send_enabled: true, fetch_impl: spy.fetch_impl });
    assert.deepEqual([r.ok, r.sent, r.held, r.error.retryable], [false, false, true, false], JSON.stringify(r));
    assert.equal(spy.calls.length, 0, "Brevo must not be called");
  }
  enforce();
  const spy = fetchSpy();
  const r = await sendViaProvider({ ...PAYLOAD }, { api_key: "test-key", send_enabled: true, fetch_impl: spy.fetch_impl });
  assert.equal(r.sent, true, JSON.stringify(r));
  assert.equal(spy.calls.length, 1);
});

test("2b. lib/email/brevo-client.js: a halt or a failing heartbeat throws the reason, nothing reaches Brevo; healthy sends once", async () => {
  const saved = { k: process.env.BREVO_PROMINENT_API_KEY, s: process.env.EMAIL_DEFAULT_SENDER_EMAIL };
  process.env.BREVO_PROMINENT_API_KEY = "test-key";
  process.env.EMAIL_DEFAULT_SENDER_EMAIL = "ops@example.com";
  try {
    for (const [setup, reason] of [
      [() => enforce({ stops: { global_send_shutdown_at: STOP_AT } }), "global_send_shutdown_active"],
      [() => enforce({ status: freshBeat({ ok: false }) }), SUPERVISOR_REASONS.HEARTBEAT_FAILING],
    ]) {
      setup();
      const spy = fetchSpy();
      await assert.rejects(sendViaClient({ ...PAYLOAD }, { fetch_impl: spy.fetch_impl }), (e) => e.code === reason && e.held === true && e.retryable === false);
      assert.equal(spy.calls.length, 0, "Brevo must not be called");
    }
    enforce();
    const spy = fetchSpy();
    const r = await sendViaClient({ ...PAYLOAD }, { fetch_impl: spy.fetch_impl });
    assert.equal(r.ok, true);
    assert.equal(spy.calls.length, 1);
  } finally {
    if (saved.k === undefined) delete process.env.BREVO_PROMINENT_API_KEY; else process.env.BREVO_PROMINENT_API_KEY = saved.k;
    if (saved.s === undefined) delete process.env.EMAIL_DEFAULT_SENDER_EMAIL; else process.env.EMAIL_DEFAULT_SENDER_EMAIL = saved.s;
  }
});

test("2c. source: these two are the only Brevo send call sites, and each gates before its fetch", () => {
  const files = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(m?js|ts)$/.test(entry.name)) files.push(full);
    }
  })(SRC);
  const senders = files.filter((f) => stripJsComments(fs.readFileSync(f, "utf8")).includes("api.brevo.com/v3/smtp/email")).map((f) => path.relative(SRC, f)).sort();
  assert.deepEqual(senders, ["lib/domain/email/brevo-provider.js", "lib/email/brevo-client.js"], "a new email send call site must be gated and added here");

  const provider = stripJsComments(read("lib/domain/email/brevo-provider.js"));
  assert.ok(provider.indexOf("checkAutomatedEmailSend(") > 0 && provider.indexOf("checkAutomatedEmailSend(") < provider.indexOf("fetchImpl(BREVO_TRANSACTIONAL_EMAIL_URL"));
  const client = stripJsComments(read("lib/email/brevo-client.js"));
  assert.ok(client.indexOf("checkAutomatedEmailSend(") > 0 && client.indexOf("checkAutomatedEmailSend(") < client.indexOf('fetch_impl("https://api.brevo.com/v3/smtp/email"'));
});

// ═════════════════════════════════════════════════════════════════════════════
// 3. the email workers hold rows untouched
// ═════════════════════════════════════════════════════════════════════════════

const T0 = Date.parse("2026-09-29T15:00:00Z");
const CASE = "closing:c-1";
function dispatchSeed() {
  return {
    system_control: [{ key: "email_enabled", value: "true" }],
    email_senders: [{ ...BRAND_SENDER }],
    closing_cases: [{
      id: "uuid-c1", closing_case_id: CASE, opportunity_id: "opp-1", property_id: "prop-1", master_owner_id: "mo-1",
      property_address: "123 Main St, Dallas, TX", title_company_name: "West Title", title_company_email: "orders@westtitle.com",
      contract_status: "fully_executed", closing_status: "title_opened", scheduled_closing_date: "2026-10-15T00:00:00Z", closing_tz: "America/Chicago",
      brand_key: "reivesti",
    }],
    closing_email_requests: [{
      id: "req-title_open-1", request_key: `closing_email:${CASE}:title_open:1`, closing_case_id: CASE, opportunity_id: "opp-1", property_id: "prop-1",
      action: "title_open", category: "title_open", sequence: 1, recipient_role: "title", recipient_email: "orders@westtitle.com", template_key: "closing.title_open", template_version: "v1",
      thread_key: `closing:${CASE}:title`, status: "pending_transport", status_reason: "test", requested_by: "closing_automation",
      due_at: new Date(T0 - 60e3).toISOString(), payload: { property_address: "123 Main St, Dallas, TX", title_company_name: "West Title" }, created_at: new Date(T0 - 60e3).toISOString(),
    }],
  };
}
const dispatch = (db, tx, now = T0) => runEmailDispatch({ now, worker: "test" }, { supabase: db, send: tx.send, notify: async () => ({ ok: true }), env: SEND_ENV });

test("3a. email dispatcher: a supervisor halt claims nothing and sends nothing; the row waits", async () => {
  enforce({ stops: { queue_emergency_stop_at: STOP_AT } });
  const db = makeEmailDb(dispatchSeed());
  const tx = makeTransport();
  const s = await dispatch(db, tx);
  assert.equal(s.held_reason, "queue_emergency_stop_active", JSON.stringify(s));
  assert.equal(s.claimed, 0);
  assert.equal(tx.calls.length, 0);
  assert.equal(db.state.email_queue[0].queue_status, "pending_send");
  // and a missing heartbeat the same
  enforce({ status: { present: false, db_now: new Date().toISOString() } });
  const s2 = await dispatch(db, tx);
  assert.equal(s2.held_reason, SUPERVISOR_REASONS.HEARTBEAT_MISSING);
  assert.equal(tx.calls.length, 0);
});

test("3b. email dispatcher: a halt landing after the claim holds the row before the provider (put back, not failed); it sends once healthy", async () => {
  // the tick-level check reads the two stop keys clear; the per-row check then sees the halt
  enforce({ readStopValue: stopAfter(2) });
  const db = makeEmailDb(dispatchSeed());
  const tx = makeTransport();
  const s = await dispatch(db, tx);
  assert.equal(s.claimed, 1, JSON.stringify(s));
  assert.equal(s.held, 1);
  assert.equal(s.sent, 0);
  assert.equal(tx.calls.length, 0, "the provider was not called");
  const row = db.state.email_queue[0];
  assert.equal(row.queue_status, "pending_send");
  assert.equal(row.failed_reason, "queue_emergency_stop_active");
  assert.equal(row.is_locked, false);

  enforce();
  const later = await dispatch(db, tx, T0 + 2 * 60e3);
  assert.equal(later.sent, 1, JSON.stringify(later));
  assert.equal(tx.calls.length, 1);
});

function queueDb(rows) {
  const updates = [];
  const from = (table) => {
    const q = {
      select: () => q, eq: () => q, order: () => q, in: () => q, gte: () => q,
      limit: () => {
        const p = Promise.resolve({ data: table === "email_send_queue" ? rows : [], error: null });
        p.maybeSingle = async () => ({ data: null, error: null });
        return p;
      },
      maybeSingle: async () => ({ data: null, error: null }),
      update: (v) => { updates.push({ table, v }); return { eq: async () => ({ error: null }) }; },
      upsert: async () => ({ error: null }),
    };
    return q;
  };
  return { updates, from };
}
const QROWS = [
  { id: 1, queue_id: "q1", status: "queued", email_address: "a@example.com", subject: "s", html_body: "<p>h</p>", text_body: "h", template_key: "t" },
  { id: 2, queue_id: "q2", status: "queued", email_address: "b@example.com", subject: "s", html_body: "<p>h</p>", text_body: "h", template_key: "t" },
];

test("3c. process-email-queue: a halt or a stale heartbeat sends nothing and writes nothing; healthy sends", async () => {
  const sends = [];
  const db = queueDb(QROWS);
  __setProcessEmailQueueDeps({
    supabase_override: db,
    send_brevo_override: async (p) => { sends.push(p); return { ok: true, message_id: "<m@b>" }; },
    is_suppressed_override: async () => ({ suppressed: false }),
    get_system_flag_override: async () => true,
  });
  enforce({ stops: { queue_emergency_stop_at: STOP_AT } });
  const r = await processEmailQueue({ limit: 5 });
  assert.deepEqual([r.ok, r.held, r.reason, r.sent_count], [false, true, "queue_emergency_stop_active", 0]);

  // halt between the tick check and the first row: every row stays queued, untouched
  enforce({ readStopValue: stopAfter(2) });
  const r2 = await processEmailQueue({ limit: 5 });
  assert.deepEqual([r2.held, r2.reason, r2.sent_count, r2.skipped_count], [true, "queue_emergency_stop_active", 0, 2], JSON.stringify(r2));
  assert.equal(sends.length, 0);
  assert.equal(db.updates.length, 0, "no row was written");

  enforce({ status: freshBeat({ ok: false }) });
  assert.equal((await processEmailQueue({ limit: 5 })).reason, SUPERVISOR_REASONS.HEARTBEAT_FAILING);
  assert.equal(sends.length, 0);

  const saved = process.env.EMAIL_DEFAULT_SENDER_EMAIL;
  process.env.EMAIL_DEFAULT_SENDER_EMAIL = "ops@example.com";
  try {
    enforce();
    const ok = await processEmailQueue({ limit: 5 });
    assert.equal(ok.sent_count, 2, JSON.stringify(ok));
    assert.equal(sends.length, 2);
  } finally {
    if (saved === undefined) delete process.env.EMAIL_DEFAULT_SENDER_EMAIL; else process.env.EMAIL_DEFAULT_SENDER_EMAIL = saved;
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// 4. a supervisor halt stops the scoped canary (canonical authority, before the claim)
// ═════════════════════════════════════════════════════════════════════════════

const controlPlane = (values) => async (key) => (Object.prototype.hasOwnProperty.call(values, key) ? values[key] : null);

test("4a. canonical authority: the scoped canary refuses on an emergency stop (set, or unreadable); clear, it is its own authority", async () => {
  for (const stop of [STOP_AT, KILL_SWITCH_UNREADABLE]) {
    const v = await evaluateCanonicalSendAuthority({
      getSystemValue: controlPlane({ queue_emergency_stop_at: stop, queue_execution_mode: "scoped_canary_only", global_send_shutdown_at: null }),
      scopedCanary: true,
      action: "scoped_canary",
    });
    assert.deepEqual([v.ok, v.reason, v.status, v.sent], [false, "queue_emergency_stop_active", 423, false], JSON.stringify(v));
  }
  const thrown = await evaluateCanonicalSendAuthority({
    getSystemValue: async (key) => { if (key === "queue_emergency_stop_at") throw new Error("db down"); return null; },
    scopedCanary: true,
  });
  assert.equal(thrown.reason, "control_plane_unreadable");
  const clear = await evaluateCanonicalSendAuthority({
    getSystemValue: controlPlane({ queue_emergency_stop_at: "cleared", queue_processor_mode: "off", queue_execution_mode: "scoped_canary_only" }),
    scopedCanary: true,
  });
  assert.equal(clear.ok, true, "the processor-mode brake still does not apply to a canary");
  assert.equal(clear.authority, "scoped_canary_authorization");
});

test("4b. source: the adapter never consults the canary verifier on an emergency stop", () => {
  const adapter = stripJsComments(read("lib/providers/textgrid.js"));
  const start = adapter.indexOf("const runtime_brake_decision =");
  const region = adapter.slice(start, adapter.indexOf("const sms_enabled", start));
  assert.match(region, /runtime_brake_decision\.reason === "queue_emergency_stop_active"\s*\?\s*\{ ok: false, reason: "emergency_stop_not_excusable" \}/);
});

// ═════════════════════════════════════════════════════════════════════════════
// 5. deploy: the Worker forwards the key by name only
// ═════════════════════════════════════════════════════════════════════════════

test("5. the Worker forwards AGNTEI_SUPERVISOR_HEARTBEAT_KEY from its own env to the container, conditionally, and never as a literal", () => {
  const worker = fs.readFileSync(path.join(REPO, "infra/cloudflare/worker/index.ts"), "utf8");
  assert.match(worker, /\.\.\.\(env\.AGNTEI_SUPERVISOR_HEARTBEAT_KEY\s*\?\s*\{ AGNTEI_SUPERVISOR_HEARTBEAT_KEY: env\.AGNTEI_SUPERVISOR_HEARTBEAT_KEY \}\s*:\s*\{\}\)/);
  assert.match(worker, /AGNTEI_SUPERVISOR_HEARTBEAT_KEY\?: string;/);
  assert.doesNotMatch(worker, /AGNTEI_SUPERVISOR_HEARTBEAT_KEY\s*[:=]\s*["'`]/, "no value in source");
});

// ═════════════════════════════════════════════════════════════════════════════
// 6. minor: key form, pass_count monotonic
// ═════════════════════════════════════════════════════════════════════════════

test("6a. the key is accepted only as hex or base64 of 32 bytes; a literal string key verifies nothing (heartbeat_key_malformed)", () => {
  const literal = "correct horse battery staple";
  const at = new Date().toISOString();
  const literalSig = crypto.createHmac("sha256", literal).update(`v1|leadcommand|${Date.parse(at)}|3|1`).digest("hex");
  const beat = { present: true, beat_at: at, received_at: at, pass_count: 3, ok: true, signature: literalSig, db_now: at };
  assert.equal(verifySupervisorHeartbeatSignature(beat, literal), false, "a literal key is not a key");
  const v = evaluateSupervisorHeartbeat(beat, { env: { NODE_ENV: "test", [SUPERVISOR_HEARTBEAT_KEY_ENV]: literal } });
  assert.deepEqual([v.ok, v.reason, v.detail], [false, SUPERVISOR_REASONS.HEARTBEAT_FAILING, SUPERVISOR_FAILING_DETAILS.KEY_MALFORMED]);
  // a 64-hex key is its 32 bytes, never its 64 characters
  const asText = crypto.createHmac("sha256", KEY_HEX).update(`v1|leadcommand|${Date.parse(at)}|3|1`).digest("hex");
  assert.equal(verifySupervisorHeartbeatSignature({ ...beat, signature: asText }, KEY_HEX), false);
  // the documented forms
  const good = { ...beat, signature: signSupervisorHeartbeat(beat, KEY_HEX) };
  assert.equal(verifySupervisorHeartbeatSignature(good, KEY_HEX), true);
  assert.equal(verifySupervisorHeartbeatSignature(good, KEY_BYTES.toString("base64")), true);
  assert.equal(verifySupervisorHeartbeatSignature(good, `base64:${KEY_BYTES.toString("base64url")}`), true);
  assert.equal(supervisorKeyCandidates(literal).length, 0);
  assert.equal(supervisorKeyCandidates(KEY_HEX).length, 1);
  assert.throws(() => signSupervisorHeartbeat(beat, literal));
});

test("6b. migration: the beat function refuses a non-increasing pass_count, serialized (runtime proof: posttest + pg suite)", () => {
  const sql = fs.readFileSync(path.join(REPO, "supabase/migrations/PROPOSED_20261128120000_agntei_supervisor_leadcommand.sql"), "utf8");
  const fn = sql.slice(sql.indexOf("CREATE OR REPLACE FUNCTION public.agntei_supervisor_beat("), sql.indexOf("-- ── 8. contract function: halt"));
  assert.match(fn, /pg_advisory_xact_lock\(hashtext\('agntei_supervisor_beat'\)\)/);
  assert.match(fn, /agntei_supervisor_beat\.pass_count <= v_last/);
  assert.ok(fn.indexOf("pass_count <= v_last") < fn.indexOf("INSERT INTO public.agntei_supervisor_beats"), "refused before the insert");
  const posttest = fs.readFileSync(path.join(REPO, "supabase/migrations/PROPOSED_20261128120000_agntei_supervisor_leadcommand_posttest.sql"), "utf8");
  assert.match(posttest, /a beat with an equal pass_count was accepted/);
  assert.match(posttest, /a beat with a lower pass_count was accepted/);
});
