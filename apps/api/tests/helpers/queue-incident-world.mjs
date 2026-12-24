// A small world for the queue-runner incident tests (2026-12-23): one PostgREST-shaped store with
// simulated latency, the global execution lock as its SQL behaves (migration
// *_queue_global_execution_lock: free, same token, or heartbeat older than the TTL), and a clock that
// only moves when every pending call is waiting, so minutes of production time take seconds here.
import { mock } from "node:test";

const settle = async () => { for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

/** Freeze Date and setTimeout at `start`; `run(ms)` moves them forward in small steps. */
export function startClock(start) {
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse(start) });
  return {
    async run(ms, { step = 50, until = null } = {}) {
      for (let passed = 0; passed < ms; passed += step) {
        await settle();
        if (until?.()) return true;
        mock.timers.tick(step);
      }
      await settle();
      return until ? Boolean(until()) : true;
    },
    stop: () => mock.timers.reset(),
  };
}

export const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

export function makeWorld({ tables = {}, latency_ms = 0 } = {}) {
  const store = new Map(Object.entries({ send_queue: [], system_control: [], campaigns: [], ...tables }));
  // Sending is switched on. The lifecycle cleanup reads this from the table: without it the cleanup sees a
  // paused queue and stamps every row instead of moving overdue rows from scheduled to queued.
  const control = store.get("system_control");
  if (!control.some((r) => r.key === "queue_processor_mode")) control.push({ key: "queue_processor_mode", value: "live" });
  const rowsOf = (table) => { if (!store.has(table)) store.set(table, []); return store.get(table); };
  const world = {
    latency_ms,
    requests: [], // { op, table, ids }
    provider: [], // { id, run_id, at }
    lock: null, // { token, owner_type, heartbeat_at }
    lock_calls: [],
    fail: null, // (request) => error | null
    onRequest: null,
    rows: rowsOf,
    row: (id) => rowsOf("send_queue").find((r) => r.id === id),
    value: (key) => rowsOf("system_control").find((r) => r.key === key)?.value ?? null,
  };
  const wait = async () => { if (world.latency_ms > 0) await sleep(world.latency_ms); };

  function query(table) {
    const filters = [];
    const orders = [];
    let op = "select"; let patch = null; let from = 0; let to = 999; let returning = false; let single = false;
    const cmp = (test) => (c, v) => { filters.push((r) => r[c] !== null && r[c] !== undefined && test(r[c], v)); return q; };
    const q = {
      select() { if (op !== "select") returning = true; return q; },
      update(values) { op = "update"; patch = values; return q; },
      upsert(values) { op = "upsert"; patch = [].concat(values); return q; },
      insert(values) { op = "insert"; patch = [].concat(values); return q; },
      eq: cmp((a, b) => a === b), neq: cmp((a, b) => a !== b), lt: cmp((a, b) => a < b), lte: cmp((a, b) => a <= b), gt: cmp((a, b) => a > b), gte: cmp((a, b) => a >= b),
      in(c, list) { const set = new Set(list); filters.push((r) => set.has(r[c])); return q; },
      is(c, v) { filters.push((r) => (r[c] ?? null) === v); return q; },
      not(c, operator, v) { filters.push(operator === "is" ? (r) => String(r[c] ?? null) !== String(v) : () => true); return q; },
      or() { return q; },
      order(c, { ascending = true } = {}) { orders.push([c, ascending]); return q; },
      limit(n) { to = from + Math.min(n, 1000) - 1; return q; },
      range(a, b) { from = a; to = b; return q; },
      maybeSingle() { single = true; return q; },
      single() { single = true; return q; },
      then(resolve, reject) { return run().then(resolve, reject); },
    };
    async function run() {
      const request = { op, table, patch };
      world.requests.push(request);
      await world.onRequest?.(request);
      await wait();
      const error = world.fail?.(request) || null;
      if (error) return { data: null, error };
      const rows = rowsOf(table);
      if (op === "insert" || op === "upsert") {
        for (const values of patch) {
          const existing = op === "upsert" ? rows.find((r) => r.key === values.key) : null;
          if (existing) Object.assign(existing, values); else rows.push({ ...values });
        }
        return { data: patch, error: null };
      }
      let hit = rows.filter((r) => filters.every((f) => f(r)));
      if (op === "update") {
        request.ids = hit.map((r) => r.id);
        for (const r of hit) Object.assign(r, structuredClone(patch));
        return { data: returning ? hit.map((r) => ({ ...r })) : null, error: null };
      }
      for (const [c, ascending] of [...orders].reverse()) hit = [...hit].sort((a, b) => (a[c] === b[c] ? 0 : (a[c] < b[c] ? -1 : 1) * (ascending ? 1 : -1)));
      hit = hit.slice(from, to + 1).map((r) => structuredClone(r));
      return { data: single ? hit[0] || null : hit, error: null, count: hit.length };
    }
    return q;
  }

  world.supabase = {
    from: query,
    async rpc(name, args) {
      world.requests.push({ op: "rpc", table: name });
      await wait();
      const now = Date.now();
      if (name === "queue_acquire_global_execution_lock") {
        const expired = world.lock && now - world.lock.heartbeat_at > args.p_ttl_seconds * 1000;
        const granted = !world.lock || world.lock.token === args.p_token || expired;
        world.lock_calls.push({ op: "acquire", token: args.p_token, granted, at: now });
        if (granted) world.lock = { token: args.p_token, owner_type: args.p_owner_type, heartbeat_at: now };
        return { data: granted, error: null };
      }
      if (name === "queue_release_global_execution_lock") {
        const mine = world.lock?.token === args.p_token;
        if (mine) world.lock = null;
        world.lock_calls.push({ op: "release", token: args.p_token, granted: mine, at: now });
        return { data: mine, error: null };
      }
      return { data: null, error: null };
    },
  };

  // The row-level claim, the last lock check and the provider call, as process-send-queue does them.
  world.processSendQueueItem = async (row, deps) => {
    const { data } = await world.supabase.from("send_queue").update({ queue_status: "sending" }).eq("id", row.id).in("queue_status", ["queued", "scheduled"]).select("id");
    if (!data?.length) return { ok: true, skipped: true, reason: "queue_item_claim_conflict" };
    if (deps.runLockStillHeld?.() === false) return { ok: false, reason: "queue_run_lock_lost" };
    world.provider.push({ id: row.id, run_id: deps.processing_run_id, at: Date.now() });
    await world.supabase.from("send_queue").update({ queue_status: "sent", sent_at: new Date().toISOString() }).eq("id", row.id);
    return { ok: true, sent: true, queue_status: "sent" };
  };
  return world;
}

/** A sendable row; `overdue_minutes` past due at `now`. */
export function queueRow(id, { now, overdue_minutes = 1, queue_status = "queued", type = "followup", ...rest } = {}) {
  const n = Number(String(id).replace(/\D/g, "")) || 0;
  const due = new Date(Date.parse(now) - overdue_minutes * 60_000).toISOString();
  const phone = `+1713${String(2000000 + n).slice(-7)}`;
  return {
    id, queue_row_id: id, queue_key: `q-${id}`, queue_id: `q-${id}`, queue_status, type, message_type: type,
    scheduled_for: due, scheduled_for_utc: due, created_at: due, updated_at: due, timezone: "America/Chicago",
    retry_count: 0, max_retries: 3, is_locked: false, lock_token: null,
    message_body: "Hey John, this is Chris. Do you still own 123 Main St?", message_text: "Hey John, this is Chris. Do you still own 123 Main St?",
    to_phone_number: phone, thread_key: phone, from_phone_number: "+12818458577", seller_first_name: "John", template_id: "200194",
    master_owner_id: `mo_${id}`, property_id: `prop_${id}`, touch_number: 2, property_address_state: "TX",
    metadata: { selected_template_id: "200194", candidate_snapshot: { master_owner_id: `mo_${id}`, property_id: `prop_${id}`, seller_first_name: "John" } },
    ...rest,
  };
}
