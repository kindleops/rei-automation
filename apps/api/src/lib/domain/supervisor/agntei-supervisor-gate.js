// ─── agntei-supervisor-gate.js ──────────────────────────────────────────────
// THE LeadCommand side of the AGNTEI independent supervisor (launch condition 7;
// founder 2026-11-28: campaign automation turns on only after AGNTEI's
// supervisor can halt LeadCommand's own senders).
//
// The AGNTEI supervisor runs in its own process. Every 30 s it reads
// LeadCommand's recent outbound (agntei_supervisor_recent_outbound) and records
// a signed heartbeat (agntei_supervisor_beat). On a violation it HALTS the
// automated paths (agntei_supervisor_halt sets queue_emergency_stop_at) or LOCKS
// a thread (agntei_supervisor_lock_thread). Migration:
// supabase/migrations/PROPOSED_20261128120000_agntei_supervisor_leadcommand.sql
//
// This module decides two things, fresh on every call (never cached, like the
// kill switches in system-control.js):
//
//   checkSupervisorHeartbeat   May an AUTOMATED send reach the provider now?
//                              Only when the latest beat is fresh (<= 180 s on
//                              the database clock), signed with the AGNTEI
//                              heartbeat key, and ok. Otherwise:
//                                supervisor_heartbeat_missing   no beat ever recorded
//                                supervisor_heartbeat_stale     older than 180 s (or dated > 30 s ahead)
//                                supervisor_heartbeat_failing   ok = false, bad / unverifiable signature,
//                                                               no key configured, or unreadable
//   checkSupervisorThreadLock  Is this thread locked by the supervisor? Binds
//                              the manual Inbox send (supervisor_thread_locked).
//                              A failed read refuses (supervisor_thread_lock_unreadable).
//
// "Automated" is everything that is not an authenticated operator's manual
// Inbox send. The only proof of the latter is a verdict manual-send-authority.js
// actually issued (isManualSendAuthorityVerdict); no string in a request or a
// row makes a send manual. The binding check is at the last hop
// (providers/textgrid.js sendTextgridSMS), so no caller can miss it; the
// canonical send authority (domain/queue/canonical-send-authority.js) runs it
// too, so automated paths refuse before they claim a row.
//
// BORN CLOSED. With no beat ever recorded, no key configured, or the gate status
// unreadable, every automated send refuses. A beat with ok = true never clears a
// halt or a lock (this module only reads; there is no un-halt or un-lock here).
//
// TEST RUNTIME. Under NODE_ENV=test the check applies only when a suite enforces
// it (__setSupervisorGateModeForTests('enforce')) or hands in a reader, because
// thousands of existing send-path tests run without a database. Outside the test
// runtime it ALWAYS applies; no environment switch turns it off.

import crypto from "node:crypto";

import { readRpc } from "@/lib/supabase/read-rpc.js";

export const AGNTEI_SUPERVISOR_GATE_VERSION = "agntei_supervisor_gate_v1";

/** A beat older than this holds every automated send. */
export const SUPERVISOR_HEARTBEAT_MAX_AGE_MS = 180 * 1000;
/** A beat dated further ahead of the database clock than this is not trusted. */
export const SUPERVISOR_HEARTBEAT_MAX_FUTURE_MS = 30 * 1000;

/** Service-role reads (migration section 10). */
export const SUPERVISOR_GATE_STATUS_FN = "agntei_supervisor_gate_status";
export const SUPERVISOR_THREAD_LOCK_STATUS_FN = "agntei_supervisor_thread_lock_status";

/**
 * The AGNTEI heartbeat HMAC key (Keychain account agntei-supervisor-heartbeat-hmac on
 * the AGNTEI side), as a deployment secret of this API. Required: without it no beat
 * verifies and every automated send refuses (fail closed). 64 hex characters (the 32
 * key bytes) or base64 of them; never logged, never stored in a table.
 */
export const SUPERVISOR_HEARTBEAT_KEY_ENV = "AGNTEI_SUPERVISOR_HEARTBEAT_KEY";

export const SUPERVISOR_REASONS = Object.freeze({
  HEARTBEAT_MISSING: "supervisor_heartbeat_missing",
  HEARTBEAT_STALE: "supervisor_heartbeat_stale",
  HEARTBEAT_FAILING: "supervisor_heartbeat_failing",
  THREAD_LOCKED: "supervisor_thread_locked",
  THREAD_LOCK_UNREADABLE: "supervisor_thread_lock_unreadable",
});

/** Why a beat counts as failing (diagnostics; the reason code stays supervisor_heartbeat_failing). */
export const SUPERVISOR_FAILING_DETAILS = Object.freeze({
  NOT_OK: "beat_not_ok",
  SIGNATURE_INVALID: "signature_invalid",
  KEY_MISSING: "heartbeat_key_missing",
  KEY_MALFORMED: "heartbeat_key_malformed",
  UNREADABLE: "gate_status_unreadable",
  MALFORMED: "gate_status_malformed",
  NO_CLIENT: "no_database_client",
});

const clean = (value) => String(value ?? "").trim();
const obj = (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : null);
const ms = (value) => {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const t = Date.parse(clean(value));
  return Number.isFinite(t) ? t : null;
};

// ── test seam ────────────────────────────────────────────────────────────────

let TEST_MODE = null; // null | 'enforce' | 'skip' (honoured only under NODE_ENV=test)

/** Test seam: 'enforce' applies the check; 'skip' never reads; null restores the default. */
export function __setSupervisorGateModeForTests(mode = null) {
  TEST_MODE = mode === "enforce" || mode === "skip" ? mode : null;
}

/** Does the supervisor check apply in this runtime? Outside NODE_ENV=test: always. */
export function supervisorGateApplies({ reader = null, env = process.env } = {}) {
  if (clean(env?.NODE_ENV) !== "test") return true;
  if (TEST_MODE === "enforce") return true;
  if (TEST_MODE === "skip") return false;
  return typeof reader === "function";
}

// ── signature (the cross-lane contract) ──────────────────────────────────────

/** The exact string AGNTEI signs: v1 | leadcommand | beat_at epoch ms | pass_count | ok (1/0). */
export function supervisorHeartbeatMessage({ beat_at, pass_count, ok } = {}) {
  const t = ms(beat_at);
  const passes = Number.isFinite(Number(pass_count)) ? Math.trunc(Number(pass_count)) : "";
  return `v1|leadcommand|${t ?? ""}|${passes}|${ok === true ? "1" : "0"}`;
}

/**
 * The key bytes of the configured secret, in the DOCUMENTED form only: the AGNTEI key
 * is 32 random bytes, carried as 64 hex characters or as base64 / base64url of the 32
 * bytes (an optional "base64:" prefix). Anything else, including the literal string
 * used as the key, yields no key at all, so no beat verifies (fail closed, detail
 * heartbeat_key_malformed). Returns [] or [32-byte Buffer].
 */
export function supervisorKeyCandidates(raw) {
  const value = clean(raw);
  if (!value) return [];
  if (/^[0-9a-f]{64}$/i.test(value)) return [Buffer.from(value, "hex")];
  const b64 = value.replace(/^base64:/, "");
  if (/^[A-Za-z0-9+/_-]{43}=?$/.test(b64)) {
    const bytes = Buffer.from(b64.replace(/-/g, "+").replace(/_/g, "/"), "base64");
    if (bytes.length === 32) return [bytes];
  }
  return [];
}

/** The signature as raw digest bytes (hex or base64 / base64url), or null. */
function signatureBytes(signature) {
  const s = clean(signature);
  if (/^[0-9a-f]{64}$/i.test(s)) return Buffer.from(s, "hex");
  if (/^[A-Za-z0-9+/_-]{43}=?$/.test(s)) {
    const bytes = Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
    return bytes.length === 32 ? bytes : null;
  }
  return null;
}

/** Sign with a key in the documented form (hex or base64 of 32 bytes) or raw key bytes. */
export function signSupervisorHeartbeat(fields = {}, key = "") {
  const bytes = Buffer.isBuffer(key) ? key : supervisorKeyCandidates(key)[0];
  if (!bytes) throw new Error(SUPERVISOR_FAILING_DETAILS.KEY_MALFORMED);
  return crypto.createHmac("sha256", bytes).update(supervisorHeartbeatMessage(fields)).digest("hex");
}

/** Constant-time check of the beat's signature against every candidate of the configured key. */
export function verifySupervisorHeartbeatSignature(fields = {}, rawKey = "") {
  const sig = signatureBytes(fields?.signature);
  if (!sig) return false;
  const message = supervisorHeartbeatMessage(fields);
  let ok = false;
  for (const key of supervisorKeyCandidates(rawKey)) {
    const expected = crypto.createHmac("sha256", key).update(message).digest();
    if (crypto.timingSafeEqual(sig, expected)) ok = true;
  }
  return ok;
}

// ── the pure heartbeat verdict ───────────────────────────────────────────────

function refusal(reason, extra = {}) {
  return { ok: false, reason, version: AGNTEI_SUPERVISOR_GATE_VERSION, ...extra };
}

/**
 * Pure. `status` is what agntei_supervisor_gate_status() returned:
 *   { present, beat_id, beat_at, received_at, pass_count, ok, signature, db_now }
 * Ages are measured on the DATABASE clock (db_now) when present.
 */
export function evaluateSupervisorHeartbeat(status, { now = Date.now(), env = process.env } = {}) {
  const s = obj(status);
  if (!s) return refusal(SUPERVISOR_REASONS.HEARTBEAT_FAILING, { detail: SUPERVISOR_FAILING_DETAILS.MALFORMED });
  if (s.present !== true) return refusal(SUPERVISOR_REASONS.HEARTBEAT_MISSING);

  const ref = ms(s.db_now) ?? ms(now) ?? Date.now();
  const beat = ms(s.beat_at);
  const received = ms(s.received_at) ?? beat;
  if (beat === null || received === null) {
    return refusal(SUPERVISOR_REASONS.HEARTBEAT_FAILING, { detail: SUPERVISOR_FAILING_DETAILS.MALFORMED });
  }
  if (beat - ref > SUPERVISOR_HEARTBEAT_MAX_FUTURE_MS) {
    return refusal(SUPERVISOR_REASONS.HEARTBEAT_STALE, { detail: "beat_dated_in_the_future", beat_at: s.beat_at });
  }
  // the older of the two clocks decides: a beat pre-dated or received long ago is stale either way
  const age_ms = Math.max(ref - beat, ref - received, 0);
  if (age_ms > SUPERVISOR_HEARTBEAT_MAX_AGE_MS) {
    return refusal(SUPERVISOR_REASONS.HEARTBEAT_STALE, { age_ms, beat_at: s.beat_at });
  }
  const key = clean(env?.[SUPERVISOR_HEARTBEAT_KEY_ENV]);
  if (!key) return refusal(SUPERVISOR_REASONS.HEARTBEAT_FAILING, { age_ms, detail: SUPERVISOR_FAILING_DETAILS.KEY_MISSING });
  if (supervisorKeyCandidates(key).length === 0) {
    return refusal(SUPERVISOR_REASONS.HEARTBEAT_FAILING, { age_ms, detail: SUPERVISOR_FAILING_DETAILS.KEY_MALFORMED });
  }
  if (!verifySupervisorHeartbeatSignature(s, key)) {
    return refusal(SUPERVISOR_REASONS.HEARTBEAT_FAILING, { age_ms, detail: SUPERVISOR_FAILING_DETAILS.SIGNATURE_INVALID });
  }
  if (s.ok !== true) return refusal(SUPERVISOR_REASONS.HEARTBEAT_FAILING, { age_ms, detail: SUPERVISOR_FAILING_DETAILS.NOT_OK });
  return {
    ok: true,
    reason: null,
    age_ms,
    beat_at: s.beat_at,
    pass_count: Number(s.pass_count) || 0,
    version: AGNTEI_SUPERVISOR_GATE_VERSION,
  };
}

// ── readers (fresh every call) ───────────────────────────────────────────────

async function defaultClient() {
  try {
    const mod = await import("@/lib/supabase/client.js");
    if (typeof mod.hasSupabaseConfig === "function" && !mod.hasSupabaseConfig()) return null;
    return mod.supabase;
  } catch {
    return null;
  }
}

function firstRow(data) {
  return Array.isArray(data) ? data[0] : data;
}

/** Read the latest beat. Throws on any error (the caller fails closed). */
export async function readSupervisorGateStatus({ supabase } = {}) {
  if (typeof supabase?.rpc !== "function") throw new Error(SUPERVISOR_FAILING_DETAILS.NO_CLIENT);
  const r = await readRpc(supabase, SUPERVISOR_GATE_STATUS_FN);
  if (r?.error) throw new Error(clean(r.error.message) || SUPERVISOR_FAILING_DETAILS.UNREADABLE);
  const data = firstRow(r?.data);
  if (!obj(data)) throw new Error(SUPERVISOR_FAILING_DETAILS.MALFORMED);
  return data;
}

/** Read whether any of these thread keys is locked. Throws on any error (the caller fails closed). */
export async function readSupervisorThreadLock({ supabase, thread_keys = [] } = {}) {
  if (typeof supabase?.rpc !== "function") throw new Error(SUPERVISOR_FAILING_DETAILS.NO_CLIENT);
  const r = await readRpc(supabase, SUPERVISOR_THREAD_LOCK_STATUS_FN, { p_thread_keys: thread_keys });
  if (r?.error) throw new Error(clean(r.error.message) || "thread_lock_unreadable");
  const data = firstRow(r?.data);
  if (!obj(data)) throw new Error("thread_lock_malformed");
  return data;
}

// ── the checks callers use ───────────────────────────────────────────────────

/**
 * May an AUTOMATED send act now? Never throws.
 * deps: { supabase?, readStatus?: async () => status, now?, env?, action? }
 */
export async function checkSupervisorHeartbeat(deps = {}) {
  const env = deps.env || process.env;
  const reader = typeof deps.readStatus === "function" ? deps.readStatus : null;
  const action = clean(deps.action) || null;
  if (!supervisorGateApplies({ reader, env })) {
    return { ok: true, applies: false, reason: null, action, version: AGNTEI_SUPERVISOR_GATE_VERSION };
  }
  let status;
  try {
    if (reader) {
      status = await reader();
    } else {
      const supabase = deps.supabase || (await defaultClient());
      if (typeof supabase?.rpc !== "function") {
        return { ...refusal(SUPERVISOR_REASONS.HEARTBEAT_FAILING, { detail: SUPERVISOR_FAILING_DETAILS.NO_CLIENT }), applies: true, action };
      }
      status = await readSupervisorGateStatus({ supabase });
    }
  } catch (error) {
    return {
      ...refusal(SUPERVISOR_REASONS.HEARTBEAT_FAILING, {
        detail: SUPERVISOR_FAILING_DETAILS.UNREADABLE,
        error: clean(error?.message).slice(0, 200),
      }),
      applies: true,
      action,
    };
  }
  try {
    return { ...evaluateSupervisorHeartbeat(status, { now: deps.now ?? Date.now(), env }), applies: true, action };
  } catch (error) {
    return { ...refusal(SUPERVISOR_REASONS.HEARTBEAT_FAILING, { detail: SUPERVISOR_FAILING_DETAILS.MALFORMED, error: clean(error?.message).slice(0, 200) }), applies: true, action };
  }
}

/** The keys a thread can be locked under: the explicit thread key(s) and the recipient number. */
export function supervisorThreadKeys(...values) {
  const out = [];
  for (const v of values.flat()) {
    const k = clean(v);
    if (k && !out.includes(k)) out.push(k);
  }
  return out.slice(0, 20);
}

/**
 * Is any of these thread keys locked by the supervisor? Never throws; a failed read refuses.
 * deps: { supabase?, readLock?: async (thread_keys) => status, env? }
 */
export async function checkSupervisorThreadLock(thread_keys, deps = {}) {
  const env = deps.env || process.env;
  const reader = typeof deps.readLock === "function" ? deps.readLock : null;
  if (!supervisorGateApplies({ reader, env })) return { ok: true, applies: false, locked: false, reason: null };
  const keys = supervisorThreadKeys(thread_keys);
  if (keys.length === 0) {
    return { ok: false, applies: true, locked: null, reason: SUPERVISOR_REASONS.THREAD_LOCK_UNREADABLE, detail: "thread_key_missing" };
  }
  try {
    let lock;
    if (reader) {
      lock = await reader(keys);
    } else {
      const supabase = deps.supabase || (await defaultClient());
      if (typeof supabase?.rpc !== "function") {
        return { ok: false, applies: true, locked: null, reason: SUPERVISOR_REASONS.THREAD_LOCK_UNREADABLE, detail: SUPERVISOR_FAILING_DETAILS.NO_CLIENT };
      }
      lock = await readSupervisorThreadLock({ supabase, thread_keys: keys });
    }
    const l = obj(lock);
    if (!l || typeof l.locked !== "boolean") {
      return { ok: false, applies: true, locked: null, reason: SUPERVISOR_REASONS.THREAD_LOCK_UNREADABLE, detail: "thread_lock_malformed" };
    }
    if (l.locked) {
      return {
        ok: false,
        applies: true,
        locked: true,
        reason: SUPERVISOR_REASONS.THREAD_LOCKED,
        lock_id: l.lock_id ?? null,
        thread_key: l.thread_key ?? null,
        locked_at: l.locked_at ?? null,
        lock_reason: l.reason ?? null,
      };
    }
    return { ok: true, applies: true, locked: false, reason: null };
  } catch (error) {
    return { ok: false, applies: true, locked: null, reason: SUPERVISOR_REASONS.THREAD_LOCK_UNREADABLE, detail: clean(error?.message).slice(0, 200) };
  }
}

/** The 423 refusal shape the send authorities return (nothing sent, nothing claimed). */
export function supervisorRefusal(verdict = {}, action = "automated_send") {
  const reason = clean(verdict?.reason) || SUPERVISOR_REASONS.HEARTBEAT_FAILING;
  const locked = reason === SUPERVISOR_REASONS.THREAD_LOCKED || reason === SUPERVISOR_REASONS.THREAD_LOCK_UNREADABLE;
  return {
    ok: false,
    status: 423,
    reason,
    error: reason,
    message: locked
      ? "The AGNTEI supervisor locked this thread (or the lock cannot be read); a person must release it before anyone sends on it."
      : "The AGNTEI supervisor heartbeat is missing, stale or failing; automated sending is held (fail closed).",
    action,
    sent: false,
    skipped: true,
    supervisor: {
      reason,
      detail: verdict?.detail ?? null,
      age_ms: verdict?.age_ms ?? null,
      beat_at: verdict?.beat_at ?? null,
      lock_id: verdict?.lock_id ?? null,
      locked_at: verdict?.locked_at ?? null,
      version: AGNTEI_SUPERVISOR_GATE_VERSION,
    },
  };
}

export default checkSupervisorHeartbeat;
