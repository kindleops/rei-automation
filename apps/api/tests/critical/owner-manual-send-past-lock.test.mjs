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
} from "@/lib/domain/inbox/manual-send-burst-guard.js";
import { __setOwnerSendPrincipalDepsForTests, isVerifiedOwnerPrincipal, resolveVerifiedOwnerPrincipal } from "@/lib/domain/inbox/owner-send-principal.js";
import { GATE_REASONS, __setFinalDispatchGateModeForTests, evaluateFinalDispatchGate } from "@/lib/domain/queue/final-dispatch-gate.js";
import { drainPostSendProjections } from "@/lib/domain/inbox/post-send-projection.js";
import { createMemoryS11Store } from "../helpers/s11-memory-store.mjs";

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
const FILTERED = () => ({ ok: false, failure_class: "content_filter_blocked", error: "Blocked by TextGrid content filter" });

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
  const env = { SUPABASE_URL: process.env.SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY };
  Object.assign(process.env, { SUPABASE_URL: "http://127.0.0.1:9", SUPABASE_SERVICE_ROLE_KEY: "placeholder" });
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
    for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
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
