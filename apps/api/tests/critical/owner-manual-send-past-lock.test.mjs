/**
 * Founder decision F5 (2026-12-21, restated 2026-12-23): the verified owner's
 * own immediate manual send is not refused by the content-filter lock, the
 * attempt cap or the similar-text guard. Everyone else keeps all three, and
 * legal / opt-out blocks still stop the owner.
 */

import test, { afterEach } from "node:test";
import assert from "node:assert/strict";

import { createInboxSendNowQueueRow, executeManualInboxSendNow } from "@/lib/domain/inbox/send-now-service.js";
import {
  MANUAL_BURST_REASONS,
  OWNER_PAST_LOCK_MARKER,
  contentFilterDispatchRefusal,
  isContentFilterFailureRow,
} from "@/lib/domain/inbox/manual-send-burst-guard.js";
import { __setOwnerSendPrincipalDepsForTests, isVerifiedOwnerPrincipal, resolveVerifiedOwnerPrincipal } from "@/lib/domain/inbox/owner-send-principal.js";
import { GATE_REASONS, __setFinalDispatchGateModeForTests, evaluateFinalDispatchGate } from "@/lib/domain/queue/final-dispatch-gate.js";
import { drainPostSendProjections } from "@/lib/domain/inbox/post-send-projection.js";
import { createMemoryS11Store } from "../helpers/s11-memory-store.mjs";
import { TextGridError } from "@/lib/providers/textgrid.js";
import { runQueueAction } from "@/lib/cockpit/cockpit-service.js";
import { finalizeSendQueueFailure, writeOutboundFailureMessageEvent } from "@/lib/supabase/sms-engine.js";
import { isAmbiguousSendRow } from "@/lib/domain/messaging/ambiguous-send-evidence.js";
import { evaluateExpiredProcessingLease, recoverExpiredProcessingLeases } from "@/lib/domain/queue/processing-lease-recovery.js";
import { SEND_OUTCOME_STATES, classifyManualSendRow, lookupManualSendOutcome } from "@/lib/domain/inbox/send-now-outcome.js";

const THREAD = "+15005550006";
const FROM = "+15005550088";
const OWNER_ID = "11111111-1111-4111-8111-111111111111";
const OPERATOR_ID = "22222222-2222-4222-8222-222222222222";
const BODY = "Hi there, are you still open to an offer on the property?";
const SEND = Object.freeze({ thread_key: THREAD, to_phone_number: THREAD, from_phone_number: FROM, message_body: BODY, source: "inbox", action: "send_now" });
const ago = (minutes) => new Date(Date.now() - minutes * 60 * 1000).toISOString();

const OPERATOR = Object.freeze({
  kind: "ops_dashboard_operator", authenticated: true, auth_source: "ops_dashboard_session",
  via: "header:x-ops-dashboard-secret", id: OPERATOR_ID, email: null,
});
const OWNER = Object.freeze({ ...OPERATOR, id: OWNER_ID, role: "owner", owner_verified: true });

const blockedRow = (extra = {}) => ({
  id: "cf1", thread_key: THREAD, to_phone_number: THREAD, from_phone_number: FROM, queue_status: "failed_transport",
  queue_key: "inbox:send_now:first", message_body: BODY, created_at: ago(5), metadata: { failure_class: "content_filter_blocked" }, ...extra,
});

afterEach(async () => {
  __setFinalDispatchGateModeForTests(null);
  __setOwnerSendPrincipalDepsForTests(null);
  await drainPostSendProjections();
});

// ── an in-memory supabase that understands the reads this path makes ─────────

function parseOrFilter(filter) {
  // "thread_key.eq.\"+1500\",to_phone_number.eq.\"+1500\""
  const parts = String(filter).match(/[a-z0-9_]+\.eq\.("(?:[^"]|"")*"|[^,]+)/g) || [];
  return parts.map((p) => {
    const [col, , ...rest] = p.split(".");
    let val = rest.join(".");
    if (val.startsWith('"')) val = val.slice(1, -1).replaceAll('""', '"');
    return (row) => String(row?.[col] ?? "") === val;
  });
}

function makeFakeSupabase({ send_queue = [], message_events = [], extra_tables = {}, send_queue_error = null, send_queue_throws = false } = {}) {
  const tables = {
    send_queue: send_queue.map((r) => ({ ...r })),
    message_events: message_events.map((r) => ({ ...r })),
    ...Object.fromEntries(Object.entries(extra_tables).map(([k, rows]) => [k, rows.map((r) => ({ ...r }))])),
  };
  const calls = { send_queue_reads: [], updates: 0 };

  function builder(table) {
    const st = { op: "select", filters: [], ors: null, order: null, limit: null, patch: null, inArgs: [] };
    const run = () => {
      if (table === "send_queue" && st.op === "select" && send_queue_throws) throw new Error("db_down");
      if (table === "send_queue" && st.op === "select" && send_queue_error) return { data: null, error: send_queue_error };
      const source = tables[table];
      if (!source) return { data: [], error: null, count: 0 };
      let rows = source.filter((r) => st.filters.every((f) => f(r)));
      if (st.ors) rows = rows.filter((r) => st.ors.some((f) => f(r)));
      if (st.op === "update") {
        calls.updates += 1;
        for (const r of rows) {
          const metadata = st.patch.metadata ? { ...(r.metadata || {}), ...st.patch.metadata } : r.metadata;
          Object.assign(r, st.patch, { metadata });
        }
        return { data: rows, error: null };
      }
      if (st.order) {
        const { col, asc } = st.order;
        rows = [...rows].sort((a, b) => (asc ? 1 : -1) * String(a[col] ?? "").localeCompare(String(b[col] ?? "")));
      }
      if (st.limit != null) rows = rows.slice(0, st.limit);
      return { data: rows.map((r) => ({ ...r })), error: null, count: rows.length };
    };
    const b = {
      select() { if (table === "send_queue" && st.op === "select") calls.send_queue_reads.push(st); return b; },
      update(patch) { st.op = "update"; st.patch = patch; return b; },
      eq(col, val) { st.filters.push((r) => String(r?.[col] ?? "") === String(val)); return b; },
      in(col, vals) { st.inArgs.push({ col, vals }); st.filters.push((r) => vals.includes(r?.[col])); return b; },
      gte(col, val) { st.filters.push((r) => String(r?.[col] ?? "") >= String(val)); return b; },
      gt(col, val) { st.filters.push((r) => String(r?.[col] ?? "") > String(val)); return b; },
      or(filter) {
        // message_events delivery filter: delivery_status.eq.delivered,delivered_at.not.is.null
        if (String(filter).includes("delivered_at.not.is.null")) {
          st.filters.push((r) => r?.delivery_status === "delivered" || Boolean(r?.delivered_at));
          return b;
        }
        st.ors = parseOrFilter(filter);
        return b;
      },
      not() { return b; },
      contains() { return b; },
      // Honoured, not ignored: the send-time 21610 blacklist check is
      // `failed_reason ILIKE '%21610%'`, and ignoring it made every failed row
      // read as a carrier blacklist.
      ilike(col, pattern) {
        const re = new RegExp(`^${String(pattern).split("%").map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "i");
        st.filters.push((r) => re.test(String(r?.[col] ?? "")));
        return b;
      },
      order(col, opts = {}) { st.order = { col, asc: opts.ascending !== false }; return b; },
      limit(n) { st.limit = n; return b; },
      maybeSingle: async () => {
        const r = run();
        if (r.error) return r;
        return { data: Array.isArray(r.data) ? r.data[0] || null : r.data, error: null };
      },
      single: async () => b.maybeSingle(),
      then(resolve, reject) {
        try { return Promise.resolve(run()).then(resolve, reject); } catch (e) { return Promise.reject(e).then(resolve, reject); }
      },
    };
    // Any other PostgREST filter (neq, is, lte, ...) is accepted and ignored.
    const proxy = new Proxy(b, {
      get(target, prop) {
        if (prop in target) {
          const v = target[prop];
          return typeof v === "function" && prop !== "then" && prop !== "maybeSingle" && prop !== "single"
            ? (...args) => { v(...args); return proxy; }
            : v;
        }
        if (typeof prop === "symbol") return undefined;
        return () => proxy;
      },
    });
    return proxy;
  }
  return { tables, calls, from: (table) => builder(table) };
}


const SENT = (n) => ({ ok: true, sid: `SM${n}`, provider_message_id: `SM${n}` });
// The real adapter throws when the carrier answers with a failed message.
const FILTERED = () => {
  const data = { sid: "SM1", status: "failed", error_message: "Blocked by TextGrid content filter" };
  throw new TextGridError(`Carrier rejected message: ${JSON.stringify(data)}`, { status: 200, data });
};

/** The real manual path; only the database, the provider and the bookkeeping writes are fakes. */
function harness({ operator = OWNER, rows = [], provider = SENT, extra = {} } = {}) {
  const supabase = makeFakeSupabase({ send_queue: rows });
  const provider_calls = [];
  const inserted = [];
  let actions = 0;
  const stored = (row) => supabase.tables.send_queue.find((r) => r.id === row.id);
  const deps = {
    supabase,
    operator,
    store: createMemoryS11Store(),
    getSystemValue: async (key) => ({ queue_processor_mode: "off", queue_execution_mode: "stopped", manual_send_mode: "enabled" })[key] ?? null,
    loadOutboundNumberByPhone: async (phone) => ({ ok: true, row: { id: "num", phone_number: phone, status: "active" }, id: "num", phone_number: phone, status: "active" }),
    resolveStickyThreadSenderImpl: async ({ proposed_from }) => ({ ok: true, phone: proposed_from, decision: "kept" }),
    hardComplianceCheckImpl: async () => ({ blocked: false }),
    canSendImpl: async () => ({ ok: true, reason: null }),
    checkBlacklistPriorFailureImpl: async () => ({ blocked: false }),
    recentDeliveryFailuresImpl: async () => ({ suppress: false }),
    manualOfferGuardImpl: async () => ({ mode: "off", decision: "off", record: null }),
    resolveOperatorAction: async () => ({ ok: true, operator_action_id: `opact-${++actions}`, reused: false }),
    // send_queue.queue_key is UNIQUE: a second insert is answered with the first row (23505 replay).
    insertImpl: async (payload) => {
      const existing = supabase.tables.send_queue.find((r) => r.queue_key === payload.queue_key);
      if (existing) return { ok: true, idempotent_replay: true, reason: "idempotent_replay", item_id: existing.id, queue_row_id: existing.id, raw: { ...existing } };
      inserted.push(payload);
      const row = { id: `row-${inserted.length}`, created_at: new Date().toISOString(), ...payload };
      supabase.tables.send_queue.push(row);
      return { ok: true, queue_row_id: row.id, queue_id: row.id, raw: { ...row } };
    },
    sendTextgridImpl: async (args) => { provider_calls.push(args); return provider(provider_calls.length); },
    finalizeSendQueueSuccessImpl: async (row, _token, result) => Object.assign(stored(row), { queue_status: "sent", provider_message_id: result.sid }),
    finalizeSendQueueFailureImpl: async (row) => {
      const r = stored(row);
      return Object.assign(r, { queue_status: "failed_transport", failed_reason: "Blocked by TextGrid content filter", metadata: { ...r.metadata, failure_class: "content_filter_blocked" } });
    },
    writeOutboundSuccessMessageEventImpl: async () => ({ id: "evt" }),
    writeOutboundFailureMessageEventImpl: async () => null,
    promoteFirstContactOnProviderAcceptance: async () => ({ ok: true, promoted: false }),
    recordManualSendForAgent: async () => null,
    ...extra,
  };
  const send = (over = {}) => executeManualInboxSendNow({ ...SEND, client_send_id: "tap-1", ...over }, deps);
  return { supabase, deps, provider_calls, inserted, send };
}

// ── who is the owner ─────────────────────────────────────────────────────────

const request = (headers = { authorization: "Bearer test-token" }) => new Request("http://localhost/x", { headers });
const ownerDeps = (over = {}) => ({
  orgId: "org",
  identity: { authenticate: async () => ({ ok: true, identity: { user_id: OWNER_ID } }) },
  membership: async (_org, user) => (user === OWNER_ID ? { role: "owner" } : { role: "operator" }),
  ...over,
});

test("owner identity: verified token + owner membership, and nothing less", async () => {
  const session = Object.freeze({ ...OPERATOR, id: OWNER_ID });
  const owner = await resolveVerifiedOwnerPrincipal(request(), session, ownerDeps());
  assert.equal(isVerifiedOwnerPrincipal(owner), true);
  assert.equal(owner.id, OWNER_ID);

  const refused = {
    "no token": [request({}), session, ownerDeps()],
    "token not accepted": [request(), session, ownerDeps({ identity: { authenticate: async () => ({ ok: false, code: "INVALID" }) } })],
    "another operator": [request(), OPERATOR, ownerDeps({ identity: { authenticate: async () => ({ ok: true, identity: { user_id: OPERATOR_ID } }) } })],
    "token of someone else": [request(), OPERATOR, ownerDeps()],
    "not a member": [request(), session, ownerDeps({ membership: async () => null })],
    "lookup throws": [request(), session, ownerDeps({ membership: async () => { throw new Error("db down"); } })],
    "lookup too slow": [request(), session, ownerDeps({ timeout_ms: 5, membership: () => new Promise((r) => setTimeout(() => r({ role: "owner" }), 40)) })],
  };
  for (const [name, args] of Object.entries(refused)) {
    const p = await resolveVerifiedOwnerPrincipal(...args);
    assert.equal(p, args[1], `${name}: principal unchanged`);
    assert.equal(isVerifiedOwnerPrincipal(p), false, name);
  }
});

// ── the owner passes the three controls ──────────────────────────────────────

test("owner past a lock: the text goes out, no reason asked, and the row records the block it passed", async () => {
  __setFinalDispatchGateModeForTests("enforce");
  const h = harness({ rows: [blockedRow()], extra: { finalDispatchGate: manualGate() } });
  const r = await h.send({ message_body: "Different words for the seller" });
  assert.equal(r.ok, true, `${r.reason}: ${r.detail_reason}`);
  assert.equal(h.provider_calls.length, 1);
  const marker = h.inserted[0].metadata[OWNER_PAST_LOCK_MARKER];
  assert.equal(marker.actor, OWNER_ID);
  assert.equal(marker.blocked_row_id, "cf1");
  assert.equal(marker.queue_key, h.inserted[0].queue_key);
  assert.equal(h.inserted[0].metadata.content_filter_lock_clearance, undefined, "not a clearance: the thread stays locked for others");
});

test("owner: same text again after a filter failure is one new send per tap, also when the filter blocks it again", async () => {
  __setFinalDispatchGateModeForTests("enforce");
  const h = harness({ provider: (n) => (n < 3 ? FILTERED() : SENT(n)), extra: { finalDispatchGate: manualGate() } });
  const first = await h.send({ client_send_id: "tap-1" });
  assert.equal(first.reason, "content_filter_blocked");
  assert.equal(first.provider_attempted, true);
  assert.equal(first.detail_reason, "TextGrid's spam filter blocked this text. It did not reach the seller.");
  assert.equal((await h.send({ client_send_id: "tap-2" })).reason, "content_filter_blocked");
  const third = await h.send({ client_send_id: "tap-3" });
  assert.equal(third.ok, true, `${third.reason}: ${third.detail_reason}`);
  assert.equal(h.provider_calls.length, 3, "no automatic resend: one provider call per tap");
  assert.equal(h.provider_calls[2].body, BODY, "never reworded");
  assert.equal(h.provider_calls[2].from, FROM, "never moved to another sender");
  assert.equal(h.inserted[2].metadata[OWNER_PAST_LOCK_MARKER].blocked_row_id, "row-2", "records the newest block");
});

test("owner: the attempt cap does not stop the owner", async () => {
  const rows = [1, 2, 3, 4].map((m) => ({ id: `s${m}`, thread_key: THREAD, to_phone_number: THREAD, from_phone_number: FROM, queue_status: "sent", queue_key: `k${m}`, message_body: `text ${m}`, created_at: ago(m), metadata: {} }));
  const owner = harness({ rows });
  assert.equal((await owner.send()).ok, true);
  const other = harness({ rows, operator: OPERATOR });
  assert.equal((await other.send()).reason, MANUAL_BURST_REASONS.ATTEMPT_CAP);
});

// ── one tap, one text ────────────────────────────────────────────────────────

test("double tap / lost response: the same client_send_id sends once and reports the first outcome", async () => {
  const h = harness({ rows: [blockedRow()] });
  const [a, b] = await Promise.all([h.send(), h.send()]);
  const later = await h.send();
  assert.equal(h.provider_calls.length, 1);
  assert.equal(h.inserted.length, 1);
  assert.equal([a, b].filter((r) => r.ok && !r.idempotent_replay).length, 1);
  const replay = [a, b].find((r) => r.idempotent_replay);
  assert.ok(replay, "the second tap is answered as a replay");
  if (!replay.ok) assert.equal(replay.outcome_pending, true);
  assert.equal(later.ok, true);
  assert.equal(later.idempotent_replay, true);
  assert.equal(later.provider_message_id, "SM1");
});

test("a tap replayed after a filter block repeats the truth and sends nothing", async () => {
  const h = harness({ provider: FILTERED });
  await h.send();
  const again = await h.send();
  assert.equal(h.provider_calls.length, 1);
  assert.equal(again.ok, false);
  assert.equal(again.idempotent_replay, true);
  assert.equal(again.reason, "content_filter_blocked");
});

test("a confirmed override of a tap that already went out does not send a second text", async () => {
  const h = harness();
  assert.equal((await h.send()).ok, true);
  const r = await h.send({ operator_override: true });
  assert.equal(r.idempotent_replay, true);
  assert.equal(h.provider_calls.length, 1);
});

test("without a client_send_id the owner keeps the guards (nothing else would stop a double send)", async () => {
  const h = harness({ rows: [blockedRow()] });
  const r = await h.send({ client_send_id: undefined });
  assert.equal(r.reason, MANUAL_BURST_REASONS.CONTENT_FILTER_LOCKED);
  assert.equal(h.provider_calls.length, 0);
});

// ── everyone else ────────────────────────────────────────────────────────────

test("another operator, and an owner forged in the body, are refused by the lock and told LeadCommand stopped it", async () => {
  const forged = {
    owner_send: true, owner_verified: true, role: "owner", immediate_operator_send: true,
    operator: OWNER, operator_id: OWNER_ID,
    metadata: { owner_verified: true, role: "owner", [OWNER_PAST_LOCK_MARKER]: { actor: OWNER_ID, blocked_row_id: "cf1" } },
  };
  for (const over of [{}, forged]) {
    const h = harness({ operator: OPERATOR, rows: [blockedRow()] });
    const r = await h.send(over);
    assert.equal(r.ok, false);
    assert.equal(r.reason, MANUAL_BURST_REASONS.CONTENT_FILTER_LOCKED);
    assert.match(r.detail_reason, /^LeadCommand stopped this text\. It was not sent\./);
    assert.equal(h.provider_calls.length, 0);
    assert.equal(h.inserted.length, 0);
  }
});

test("the send-now ROUTE: an owner claimed in the body, with another operator's session, is refused by the lock", async () => {
  const { POST } = await import("@/app/api/cockpit/inbox/send-now/route.js");
  const { __setInboxActionDepsForTests } = await import("@/lib/cockpit/cockpit-service.js");
  const { clearSystemControlCache, primeSystemControlValue } = await import("@/lib/system-control.js");
  // Manual sending is on, so the only thing left to refuse this is the lock.
  // Placeholder config; fetch is replaced, so nothing can leave this process.
  const real_fetch = globalThis.fetch;
  const fetched = [];
  globalThis.fetch = async (input) => {
    fetched.push(String(input?.url ?? input));
    return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
  };
  const placeholders = { SUPABASE_URL: "http://127.0.0.1:9", SUPABASE_SERVICE_ROLE_KEY: "placeholder" };
  Object.assign(process.env, placeholders);
  primeSystemControlValue("manual_send_mode", "enabled");
  primeSystemControlValue("global_send_shutdown_at", null);
  const supabase = makeFakeSupabase({
    send_queue: [blockedRow()],
    extra_tables: { textgrid_numbers: [{ id: "num", phone_number: FROM, status: "active" }] },
  });
  __setInboxActionDepsForTests({ supabase, getFlags: async () => ({ automation_enabled: true, operator_send_enabled: true, outbound_sms_enabled: true, queue_runner_enabled: true }) });
  __setOwnerSendPrincipalDepsForTests(ownerDeps({ identity: { authenticate: async () => ({ ok: true, identity: { user_id: OPERATOR_ID } }) } }));
  try {
    for (const authorization of ["Bearer test-token", null]) {
      const res = await POST(new Request("http://localhost/api/cockpit/inbox/send-now", {
        method: "POST",
        headers: { "content-type": "application/json", "x-ops-dashboard-secret": "test", "x-ops-user-id": OPERATOR_ID, ...(authorization ? { authorization } : {}) },
        body: JSON.stringify({ ...SEND, client_send_id: "tap-r", operator: OWNER, operator_id: OWNER_ID, role: "owner", owner_verified: true, owner_send: true }),
      }));
      const json = await res.json();
      assert.equal(json.ok, false);
      assert.equal(json.reason, MANUAL_BURST_REASONS.CONTENT_FILTER_LOCKED);
      assert.equal(json.provider_attempted, false);
      assert.equal(supabase.tables.send_queue.length, 1, "no row written");
    }
    assert.ok(fetched.every((url) => /\/rest\/v1\//.test(url)), "only placeholder database reads, no provider call");
  } finally {
    __setInboxActionDepsForTests(null);
    globalThis.fetch = real_fetch;
    clearSystemControlCache();
    for (const name of Object.keys(placeholders)) delete process.env[name];
  }
});

test("a forged marker in the body never reaches the row", async () => {
  const h = harness({ operator: OPERATOR });
  const r = await h.send({ metadata: { [OWNER_PAST_LOCK_MARKER]: { actor: OWNER_ID, blocked_row_id: "cf1" } } });
  assert.equal(r.ok, true, r.reason);
  assert.equal(h.inserted[0].metadata[OWNER_PAST_LOCK_MARKER], undefined);
});

test("agents, automation and queued or scheduled replies stay locked, also when the owner is the operator on them", async () => {
  // No operator principal: agent and automation sends.
  for (const operator of [null, { ...OWNER, authenticated: false }]) {
    const h = harness({ operator, rows: [blockedRow()] });
    const r = await h.send({ immediate_operator_send: true });
    assert.equal(r.ok, false);
    assert.equal(h.provider_calls.length, 0);
  }
  // Queue / schedule replies write the row directly, without the immediate-send fact.
  for (const over of [{ action: "queue_reply" }, { action: "schedule_reply", scheduled_for: new Date(Date.now() + 3600e3).toISOString() }]) {
    const h = harness({ rows: [blockedRow()] });
    const r = await createInboxSendNowQueueRow({ ...SEND, client_send_id: "tap-1", ...over }, h.deps);
    assert.equal(r.reason, MANUAL_BURST_REASONS.CONTENT_FILTER_LOCKED);
    assert.equal(h.inserted.length, 0);
  }
  // A send-now carrying a later time is a scheduled row.
  const h = harness({ rows: [blockedRow()] });
  const later = await h.send({ scheduled_for: new Date(Date.now() + 3600e3).toISOString() });
  assert.equal(later.reason, MANUAL_BURST_REASONS.CONTENT_FILTER_LOCKED);
});

test("an opted-out seller is refused for the owner too, with or without a lock", async () => {
  for (const rows of [[], [blockedRow()]]) {
    const h = harness({ rows, extra: { hardComplianceCheckImpl: async () => ({ blocked: true, reason: "sms_suppression_list", detail_reason: "opt_out" }) } });
    const r = await h.send();
    assert.equal(r.ok, false);
    assert.notEqual(r.reason, MANUAL_BURST_REASONS.CONTENT_FILTER_LOCKED);
    assert.equal(h.provider_calls.length, 0);
    assert.equal(h.inserted.length, 0);
  }
});

test("an unreadable history refuses the owner as well (the lock could not be recorded)", async () => {
  const h = harness();
  const broken = makeFakeSupabase({ send_queue_error: { message: "statement timeout" } });
  const r = await executeManualInboxSendNow({ ...SEND, client_send_id: "tap-1" }, { ...h.deps, supabase: broken });
  assert.equal(r.reason, MANUAL_BURST_REASONS.HISTORY_UNREADABLE);
  assert.equal(h.provider_calls.length, 0);
});

// ── the dispatch check ───────────────────────────────────────────────────────

function gateDeps(row, history, over = {}) {
  return {
    supabase: { from() { throw new Error("unexpected direct read"); } },
    evaluateAuthority: async () => ({ ok: true }),
    checkSenderContinuity: async () => ({ ok: true, reason: null }),
    readQueueRow: async () => row,
    readSuppression: async () => ({ suppressed: false, lookup_error: null }),
    readAutomationSuppression: async () => ({ active: false }),
    readThreadState: async () => ({ thread_key: THREAD, status: "active", is_archived: false, last_inbound_at: null, metadata: {} }),
    readAutomationHold: async () => ({ held: false, fail_closed: false }),
    readCampaign: async () => null,
    readStatusHistory: async () => [
      { from_status: null, to_status: "queued", changed_at: row?.created_at },
      { from_status: "queued", to_status: "processing", changed_at: new Date().toISOString() },
    ],
    readLatestAuthorityEvent: async () => ago(24 * 60 - 60),
    readReleaseAudit: async () => ({ found: false }),
    verifyDispatchClaim: async () => ({ ok: true }),
    readThreadSendHistory: async () => ({ ok: true, rows: history }),
    ...over,
  };
}

/** The real gate on the real dispatcher input, reading this harness's rows. */
function manualGate(over = {}) {
  return async (input, deps) => {
    const { data } = await deps.supabase.from("send_queue").select("*");
    const row = data.find((r) => r.id === input.row?.id) || input.row;
    return evaluateFinalDispatchGate(input, gateDeps(row, data, over));
  };
}

const ownerRow = (extra = {}, marker = {}) => ({
  id: "own-1", thread_key: THREAD, to_phone_number: THREAD, from_phone_number: FROM, queue_status: "processing",
  queue_key: "inbox:send_now:cs:abc", lock_token: "claim", created_at: ago(0), message_body: BODY,
  metadata: { [OWNER_PAST_LOCK_MARKER]: { actor: OWNER_ID, blocked_row_id: "cf1", queue_key: "inbox:send_now:cs:abc", ...marker } }, ...extra,
});

test("dispatch check: only the owner's own recorded row passes, and only past the block it names", () => {
  const rows = [blockedRow()];
  assert.equal(contentFilterDispatchRefusal({ row: ownerRow(), rows, owner_send: true }), null);
  const refused = {
    "sender is not the owner": { row: ownerRow(), rows },
    "no marker": { row: ownerRow({ metadata: {} }), rows, owner_send: true },
    "a newer block": { row: ownerRow(), rows: [blockedRow({ id: "cf2", created_at: ago(1) }), ...rows], owner_send: true },
    "marker copied to another row": { row: ownerRow({ queue_key: "inbox:send_now:other" }), rows, owner_send: true },
    "marker without an actor": { row: ownerRow({}, { actor: "" }), rows, owner_send: true },
  };
  for (const [name, input] of Object.entries(refused)) assert.ok(contentFilterDispatchRefusal(input), name);
});

test("final gate: the automated path never honours the marker; suppression still refuses the owner's marked row", async () => {
  __setFinalDispatchGateModeForTests("enforce");
  const row = ownerRow();
  const history = [blockedRow(), row];
  const input = { path: "manual", row, to: THREAD, from: FROM, thread_key: THREAD, operator_action_id: "opact", owner_send: true, now: new Date().toISOString() };
  const ok = await evaluateFinalDispatchGate(input, gateDeps(row, history));
  assert.equal(ok.ok, true, JSON.stringify(ok.refusals));

  const automated = await evaluateFinalDispatchGate({ ...input, path: "queue", claim_token: "claim", contact_window: { allowed: true, hold: false, timezone: "America/Chicago" } }, gateDeps(row, history));
  assert.ok(automated.refusals.includes(GATE_REASONS.CONTENT_FILTER_LOCKED), JSON.stringify(automated.refusals));

  const operator = await evaluateFinalDispatchGate({ ...input, owner_send: false }, gateDeps(row, history));
  assert.equal(operator.reason, GATE_REASONS.CONTENT_FILTER_LOCKED);

  const opted_out = await evaluateFinalDispatchGate(input, gateDeps(row, history, { readSuppression: async () => ({ suppressed: true, reason: "opt_out", lookup_error: null }) }));
  assert.equal(opted_out.ok, false);
});

test("an owner send refused by the final gate never reaches the provider and says no carrier was called", async () => {
  __setFinalDispatchGateModeForTests("enforce");
  const h = harness({ rows: [blockedRow()], extra: { finalDispatchGate: manualGate({ readSuppression: async () => ({ suppressed: true, reason: "opt_out", lookup_error: null }) }) } });
  const r = await h.send();
  assert.equal(r.ok, false);
  assert.equal(r.provider_attempted, false);
  assert.equal(h.provider_calls.length, 0);
});

// ── review of d8375268: what the carrier did, carried through the real dispatch seam ──

const throws = (...args) => () => { throw new TextGridError(...args); };
const TIMEOUT = throws("The operation was aborted due to timeout", { network_phase: "inflight", may_have_transmitted: true, cause_name: "TimeoutError" });
const NOT_FAILED = /fail|undeliv|error|blocked|reject/i;

/** The real seam, the real row finalizer and the real event builder; only the carrier and the database are fakes. */
function seam(provider, { gate = {}, ...options } = {}) {
  __setFinalDispatchGateModeForTests("enforce");
  const events = [];
  const h = harness({ ...options, provider, extra: {
    finalDispatchGate: manualGate(gate),
    finalizeSendQueueFailureImpl: finalizeSendQueueFailure,
    writeOutboundFailureMessageEventImpl: (row, error, deps) =>
      writeOutboundFailureMessageEvent(row, error, { ...deps, writeOutboundFailureMessageEvent: async (payload) => { events.push(payload); return payload; } }),
    ...options.extra,
  } });
  return { ...h, events, row: () => h.supabase.tables.send_queue.at(-1) };
}

for (const [who, operator] of [["owner", OWNER], ["another operator", OPERATOR]]) {
  test(`B1: a carrier timeout is not confirmed, never failed (${who})`, async () => {
    const h = seam(TIMEOUT, { operator });
    const first = await h.send();
    assert.equal(first.ok, false);
    assert.equal(first.outcome_pending, true, JSON.stringify({ reason: first.reason, display: first.delivery_status_display }));
    assert.equal(first.reason, "send_outcome_unknown");
    assert.equal(first.provider_attempted, true);
    assert.equal(first.delivery_status_display, "pending");
    assert.equal(first.operator_override_allowed, false);
    assert.equal(first.detail_reason, "TextGrid did not confirm this text. It may have reached the seller. Check before sending again.");

    assert.equal(isAmbiguousSendRow(h.row()), true);
    assert.equal(h.row().queue_status, "failed", "terminal: no runner picks it up");
    assert.equal(h.row().next_retry_at, null);
    assert.equal(classifyManualSendRow(h.row()), SEND_OUTCOME_STATES.IN_FLIGHT);

    // What a thread reload reads.
    assert.equal(h.events.length, 1);
    const [event] = h.events;
    assert.equal(event.delivery_status, "unconfirmed");
    assert.equal(event.metadata.client_send_id, "tap-1");
    for (const key of ["event_type", "delivery_status", "provider_delivery_status", "raw_carrier_status"]) assert.doesNotMatch(event[key], NOT_FAILED);
    for (const key of ["failed_at", "error_message", "failure_reason"]) assert.equal(event[key], null, key);

    const again = await h.send();
    assert.equal(again.outcome_pending, true, JSON.stringify(again));
    assert.equal(again.outcome_pending, true);
    assert.equal(again.reason, "send_outcome_unknown");
    assert.equal(h.provider_calls.length, 1, "one tap, one carrier call");
  });
}

test("B1: the send-status lookup reads the evidence and does not call a timeout failed", async () => {
  const id = "33333333-3333-4333-8333-333333333333";
  const h = seam(TIMEOUT);
  await h.send({ client_send_id: id });
  let selected = "";
  const chain = { select(cols) { selected = cols; return chain; }, eq: () => chain, order: () => chain, limit: async () => ({ data: [h.row()].map((r) => Object.fromEntries(selected.split(",").map((c) => {
    const [name, path = name] = c.split(/:(.*)/);
    return [name, path.split(/->>?/).reduce((value, key) => value?.[key], r)];
  }))), error: null }) };
  const found = await lookupManualSendOutcome({ client_send_id: id, thread_key: THREAD }, { supabase: { from: () => chain } });
  assert.equal(found.state, SEND_OUTCOME_STATES.IN_FLIGHT);
});

// Built as the real adapter builds them: invalid JSON is stamped inflight, the others carry only the HTTP status.
const answered = (status, data) => throws(`TextGrid HTTP failure: ${JSON.stringify(data)}`, { status, data });
const said = (status) => { const data = { sid: "SM1", status }; return throws(`Carrier rejected message: ${JSON.stringify(data)}`, { status: 200, data }); };
const unreadable = (status) => throws("Invalid JSON response: <html>timeout</html>", { status, raw_text: "<html>", network_phase: "inflight", may_have_transmitted: true });

test("B2: a text TextGrid refused is failed with Retry; only an answer that proves nothing is not confirmed", async () => {
  const refused = {
    "400 generic": answered(400, { message: "Bad request" }),
    "400/21606": answered(400, { code: 21606, message: "The From phone number is not valid for this account" }),
    ...Object.fromEntries([401, 402, 403, 404, 418, 422, 429].map((status) => [status, answered(status, { message: "No" })])),
    "403 with an unreadable page": unreadable(403),
    "200 failed": said("failed"),
    "200 undelivered": said("undelivered"),
    "200 rejected": said("rejected"),
    "200 rejected, no message id": throws("Missing SID (NOT SENT): {}", { status: 200, data: { status: "rejected" } }),
    "a returned refusal": () => ({ ok: false, status: "undelivered" }),
  };
  const unknown = {
    timeout: TIMEOUT,
    408: answered(408, { message: "Request timeout" }),
    ...Object.fromEntries([500, 502, 503, 504].map((status) => [status, answered(status, { message: "Oops", status: "failed" })])),
    "invalid JSON": unreadable(200),
    "missing SID": throws("Missing SID (NOT SENT): {}", { status: 200, data: { status: "queued" } }),
    "a returned answer without a verdict": () => ({ ok: false }),
  };
  for (const [name, provider] of Object.entries(refused)) {
    const h = seam(provider);
    const result = await h.send();
    assert.equal(result.ok, false, name);
    assert.notEqual(result.outcome_pending, true, name);
    assert.equal(result.delivery_status_display, "failed", name);
    assert.equal(result.provider_attempted, true, name);
    assert.doesNotMatch(result.detail_reason || "", /may have reached/, name);
    assert.equal(h.row().queue_status, "failed", name);
    assert.equal(h.row().next_retry_at, null, `${name}: no automatic resend`);
    assert.equal(isAmbiguousSendRow(h.row()), false, name);
    assert.equal(classifyManualSendRow(h.row()), SEND_OUTCOME_STATES.FAILED, name);
    assert.equal(h.events[0].delivery_status, "failed", name);
    assert.notEqual((await h.send()).outcome_pending, true, `${name}: replay`);
    assert.equal(h.provider_calls.length, 1, name);
    await h.send({ client_send_id: "tap-retry" });
    assert.equal(h.provider_calls.length, 2, `${name}: the owner's Retry goes out`);
  }
  for (const [name, provider] of Object.entries(unknown)) {
    const h = seam(provider);
    for (const result of [await h.send(), await h.send()]) {
      assert.equal(result.outcome_pending, true, name);
      assert.equal(result.reason, "send_outcome_unknown", name);
      assert.match(result.detail_reason, /Check before sending again\.$/, name);
    }
    assert.equal(isAmbiguousSendRow(h.row()), true, name);
    assert.equal(h.events[0].delivery_status, "unconfirmed", name);
    assert.equal(h.provider_calls.length, 1, name);
  }
});

test("B2: the ledger failing after the carrier answered changes nothing: a timeout is not confirmed, a refusal is failed", async () => {
  for (const [provider, pending] of [[TIMEOUT, true], [answered(401, { message: "No" }), false]]) {
    const h = seam(provider, { extra: { store: { ...createMemoryS11Store(), recordAttemptOutcome: async () => { throw new Error("db_down"); } } } });
    assert.equal((await h.send()).outcome_pending === true, pending);
    assert.equal(isAmbiguousSendRow(h.row()), pending);
    assert.equal(h.provider_calls.length, 1);
  }
});

test("every refusal before the carrier closes the row, so lease recovery cannot send it later", async () => {
  const expired = (row) => evaluateExpiredProcessingLease(row, { attempts_readable: true, attempts: [] });
  const store = (over) => ({ extra: { store: { ...createMemoryS11Store(), ...over } } });
  const comm = (over) => store({ getOrCreateLogicalCommunication: async () => ({ ok: true, communication: { id: "lc-1", state: "created", delivery_possibility: "definitely_not_sent", retry_authority: "retry_allowed", ...over } }) });
  const refuse = (reason) => async () => ({ ok: false, reason });
  const stages = [
    ["store", { extra: { store: {} } }],
    ["identity", { extra: { resolveOperatorAction: refuse("operator_action_store_error") } }],
    ["identity", store({ getOrCreateLogicalCommunication: refuse("logical_communication_store_error") })],
    ["transport_authority", comm({ retry_authority: "operator_hold" })],
    ["transport_authority", comm({ state: "failed_terminal", retry_authority: "terminal" })],
    ["runtime_authority", { gate: { readSuppression: async () => ({ suppressed: true, reason: "opt_out", lookup_error: null }) } }],
    ["attempt_allocation", store({ allocateAttempt: refuse("attempt_allocation_store_error") })],
    ["provider_request_start", store({ markProviderRequestStarted: refuse("provider_request_start_write_failed") })],
    ["provider_request_start", store({ markProviderRequestStarted: async () => { throw new Error("db_down"); } })],
  ];
  for (const [stage, options] of stages) {
    const h = seam(SENT, options);
    const first = await h.send();
    const label = `${stage}: ${first.reason}`;
    assert.equal(first.ok, false, label);
    assert.equal(first.provider_attempted, false, label);
    assert.notEqual(first.outcome_pending, true, label);
    assert.equal(h.row().queue_status, "cancelled", label);
    assert.equal(h.row().lock_token, null, label);
    assert.equal(h.row().metadata.dispatch_refused.stage, stage, label);
    const again = await h.send();
    assert.equal(again.reason, first.reason, label);
    assert.equal(again.provider_attempted, false, label);
    assert.equal(h.provider_calls.length, 0, label);
  }
  assert.equal(expired({ id: "x", queue_status: "processing", metadata: {} }).action, "redispatch", "what a row left processing would become");
});

const NOT_CONFIRMED = "TextGrid did not confirm this text. It may have reached the seller. Check before sending again.";

/** Terminal, still "not confirmed" with no Retry, and the real lease recovery cannot queue it, however stale its read. */
async function assertUnconfirmedAndClosed(h, row, label) {
  assert.equal(row.queue_status, "failed", label);
  assert.equal(row.is_locked, false, label);
  assert.equal(row.lock_token, null, label);
  assert.equal(row.next_retry_at ?? null, null, label);
  assert.equal(row.metadata.dispatch_refused, undefined, label);
  assert.equal(isAmbiguousSendRow(row), true, label);
  assert.equal(isContentFilterFailureRow(row), false, label);
  assert.equal(classifyManualSendRow(row), SEND_OUTCOME_STATES.IN_FLIGHT, label);
  h.supabase.tables.seller_communication_attempts = h.deps.store._state.attempts;
  for (const read of [{ ...row }, { ...row, queue_status: "processing" }]) {
    const recovery = await recoverExpiredProcessingLeases(h.supabase, [read]);
    assert.equal(recovery.evidence_readable, true, label);
    assert.deepEqual(recovery.redispatched, [], label);
    assert.equal(row.queue_status, "failed", label);
  }
}

function assertNotConfirmedAnswer(answer, label) {
  assert.equal(answer.ok, false, label);
  assert.equal(answer.outcome_pending, true, label);
  assert.equal(answer.reason, "send_outcome_unknown", label);
  assert.equal(answer.detail_reason, NOT_CONFIRMED, label);
  assert.equal(answer.delivery_status_display, "pending", label);
  assert.equal(answer.operator_override_allowed, false, label);
}

test("a refusal because an earlier attempt may have reached the carrier is not confirmed, and lease recovery cannot send it", async () => {
  const refuse = (reason) => ({ allocateAttempt: async () => ({ ok: false, reason }) });
  const comm = (over) => ({ getOrCreateLogicalCommunication: async () => ({ ok: true, communication: { id: "lc-1", state: "created", delivery_possibility: "definitely_not_sent", retry_authority: "retry_allowed", ...over } }) });
  for (const [name, over] of Object.entries({
    "earlier timeout": comm({ state: "ambiguous_provider_outcome", delivery_possibility: "may_have_been_sent", retry_authority: "retry_denied" }),
    "earlier attempt still claimed": comm({ state: "claimed" }),
    "already accepted": comm({ state: "provider_accepted", delivery_possibility: "provider_accepted", retry_authority: "terminal" }),
    "in flight at allocation": refuse("attempt_already_in_flight"),
    "ambiguous at allocation": refuse("ambiguous_outcome_absorbing"),
    "state moved on at allocation": refuse("state_forbids_attempt"),
  })) {
    const h = seam(SENT, { extra: { store: { ...createMemoryS11Store(), ...over } } });
    const first = await h.send();
    assertNotConfirmedAnswer(first, name);
    assert.equal(first.provider_attempted, false, name);
    await assertUnconfirmedAndClosed(h, h.row(), name);
    assertNotConfirmedAnswer(await h.send(), `${name}: replay`);
    assert.equal(h.provider_calls.length, 0, name);
  }
});

test("B3: two taps under one request key, the first timed out: the second row can never text the seller", async () => {
  const actions = new Map();
  const resolveOperatorAction = async ({ operator_action_id, request_idempotency_key: key }) => {
    if (operator_action_id) return { ok: true, operator_action_id };
    if (key && !actions.has(key)) actions.set(key, `action-${actions.size + 1}`);
    return { ok: true, operator_action_id: actions.get(key) };
  };
  const h = seam(TIMEOUT, { extra: { resolveOperatorAction } });
  assertNotConfirmedAnswer(await h.send({ client_send_id: "tap-1", request_idempotency_key: "K" }), "first");
  const second = await h.send({ client_send_id: "tap-2", request_idempotency_key: "K" });
  assertNotConfirmedAnswer(second, "second");
  assert.equal(second.provider_attempted, false);
  assert.equal(h.supabase.tables.send_queue.length, 2);
  assert.equal(h.deps.store._state.attempts.length, 1);
  assert.notEqual(h.deps.store._state.attempts[0].queue_row_id, h.row().id, "the ledger holds nothing for the second row");
  await assertUnconfirmedAndClosed(h, h.row(), "second row");
  assert.equal(h.provider_calls.length, 1);
});

for (const reason of ["attempt_allocation_store_error", "attempt_already_in_flight"]) {
  test(`a refused row another worker has taken since is left alone (${reason})`, async () => {
    let h;
    h = seam(SENT, { extra: { store: { ...createMemoryS11Store(), allocateAttempt: async () => { h.row().lock_token = "another-worker"; return { ok: false, reason }; } } } });
    await h.send();
    assert.equal(h.row().queue_status, "processing");
    assert.equal(h.row().lock_token, "another-worker");
    assert.equal(h.row().metadata.failure_class, undefined);
  });
}

for (const [name, provider, options] of [
  ["a timeout", TIMEOUT, {}],
  ["an earlier attempt in flight", SENT, { extra: { store: { ...createMemoryS11Store(), allocateAttempt: async () => ({ ok: false, reason: "attempt_already_in_flight" }) } } }],
]) test(`B1: the queue page's Retry refuses a row whose outcome is unknown (${name})`, async () => {
  const h = seam(provider, options);
  await h.send();
  const supabase = makeFakeSupabase({ send_queue: [h.row()] });
  const result = await runQueueAction({ action: "retry", payload: { queue_item_id: h.row().id, dry_run: false }, supabase, getFlags: async () => ({ outbound_sms_enabled: true, queue_runner_enabled: true }), getValue: async () => "live", dispatchGate: async () => ({ blocked: false }) });
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result), /send_outcome_unknown/);
  assert.equal(supabase.tables.send_queue[0].queue_status, "failed");
});

test("a text known not to have been sent is failed, retryable by the owner, and never re-queued by us", async () => {
  const h = seam(throws("connect ECONNREFUSED", { network_phase: "pre_request", may_have_transmitted: false, cause_code: "ECONNREFUSED" }));
  const result = await h.send();
  assert.notEqual(result.outcome_pending, true, JSON.stringify(result));
  assert.equal(result.delivery_status_display, "failed");
  assert.equal(h.row().queue_status, "failed");
  assert.equal(h.row().next_retry_at, null, "no automatic resend");
  assert.equal(classifyManualSendRow(h.row()), SEND_OUTCOME_STATES.FAILED);
  assert.equal(h.events[0].delivery_status, "failed");
});

test("a synchronous TextGrid filter block is stored and worded as one, and is never reworded", async () => {
  const data = { sid: "SM1", status: "failed", error_message: "Blocked by TextGrid content filter" };
  const h = seam(throws(`Carrier rejected message: ${JSON.stringify(data)}`, { status: 200, data }));
  const result = await h.send({ template_id: "tpl-1", selected_template_id: "tpl-1" });
  assert.equal(result.reason, "content_filter_blocked");
  assert.equal(result.provider_attempted, true);
  assert.equal(result.detail_reason, "TextGrid's spam filter blocked this text. It did not reach the seller.");
  assert.equal(h.row().metadata.provider_error.failure_class, "content_filter_blocked");
  assert.notEqual(h.row().queue_status, "queued");
  assert.equal(h.row().message_body, BODY);
});

test("our own refusal at the send seam says no carrier was asked, on the tap and on its replay", async () => {
  const h = seam(throws("Message contains unresolved placeholder", { local_refusal: true, local_refusal_reason: "content_blocked", may_have_transmitted: false }));
  for (const result of [await h.send(), await h.send()]) {
    assert.equal(result.ok, false);
    assert.equal(result.provider_attempted, false);
    assert.notEqual(result.outcome_pending, true);
  }
});

test("replaying a tap the final gate refused says LeadCommand stopped it, and the row can never go out later", async () => {
  for (const [gate, reason] of [
    [{ readSuppression: async () => ({ suppressed: true, reason: "opt_out", lookup_error: null }) }, GATE_REASONS.SUPPRESSED],
    [{ readThreadSendHistory: async () => ({ ok: true, rows: [blockedRow({ created_at: ago(-1) })] }) }, GATE_REASONS.CONTENT_FILTER_LOCKED],
  ]) {
    const h = seam(SENT, { gate, operator: OPERATOR });
    const first = await h.send();
    assert.equal(first.reason, reason);
    assert.equal(first.provider_attempted, false);
    assert.equal(h.row().queue_status, "cancelled", "lease recovery re-queues a row left processing");
    assert.equal(isContentFilterFailureRow(h.row()), false, "our refusal is not a new filter block");
    const again = await h.send();
    assert.equal(again.idempotent_replay, true);
    assert.equal(again.reason, reason);
    assert.equal(again.provider_attempted, false);
    assert.notEqual(again.outcome_pending, true);
    assert.equal(h.provider_calls.length, 0);
  }
});

test("replaying a tap compliance cancelled does not claim the carrier was asked", async () => {
  const h = harness();
  await h.send();
  Object.assign(h.supabase.tables.send_queue[0], { queue_status: "cancelled", failed_reason: "suppressed_at_send_time", provider_message_id: null });
  const again = await h.send();
  assert.equal(again.ok, false);
  assert.equal(again.provider_attempted, false);
  assert.notEqual(again.outcome_pending, true);
});

test("a row another runner holds is reported as pending, never as not sent", async () => {
  const h = harness();
  const insert = h.deps.insertImpl;
  h.deps.insertImpl = async (payload) => { const r = await insert(payload); h.supabase.tables.send_queue.at(-1).queue_status = "processing"; return r; };
  const result = await h.send();
  assert.equal(result.reason, "queue_item_claim_conflict");
  assert.equal(result.outcome_pending, true);
  assert.doesNotMatch(result.detail_reason, /not sent|stopped/i);
  assert.equal(h.provider_calls.length, 0);
});
