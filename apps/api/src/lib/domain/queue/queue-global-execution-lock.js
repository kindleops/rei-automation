import crypto from "node:crypto";

export const GLOBAL_LOCK_OWNER = Object.freeze({
  UNRESTRICTED: "unrestricted",
  SCOPED_CANARY: "scoped_canary",
});

export const DEFAULT_GLOBAL_LOCK_TTL_SECONDS = 300;

function rpcFunctionMissing(error) {
  if (!error) return false;
  const code = error.code || "";
  const msg = `${error.message || ""} ${error.details || ""} ${error.hint || ""}`.toLowerCase();
  return (
    code === "42883" ||
    code === "PGRST202" ||
    msg.includes("could not find the function") ||
    msg.includes("does not exist")
  );
}

export function newGlobalLockToken() {
  return crypto.randomUUID();
}

export async function acquireGlobalExecutionLock(supabase, options = {}) {
  const token = options.token || newGlobalLockToken();
  const owner_type = options.owner_type || GLOBAL_LOCK_OWNER.UNRESTRICTED;
  const owner = options.owner || `${owner_type}:${token.slice(0, 8)}`;
  const canary_run_id = options.canary_run_id || null;
  const ttlSeconds = Number(options.ttlSeconds || DEFAULT_GLOBAL_LOCK_TTL_SECONDS);

  const { data, error } = await supabase.rpc("queue_acquire_global_execution_lock", {
    p_owner_type: owner_type,
    p_token: token,
    p_owner: owner,
    p_canary_run_id: canary_run_id,
    p_ttl_seconds: ttlSeconds,
  });

  if (!error) {
    return { acquired: data === true, enforced: true, token, owner, owner_type, canary_run_id };
  }
  if (rpcFunctionMissing(error)) {
    return {
      acquired: false,
      enforced: false,
      token,
      owner,
      owner_type,
      canary_run_id,
      reason: "lock_function_unavailable",
    };
  }
  return {
    acquired: false,
    enforced: true,
    token,
    owner,
    owner_type,
    canary_run_id,
    reason: error.message || "acquire_failed",
  };
}

export async function releaseGlobalExecutionLock(supabase, token) {
  if (!token) return false;
  // One retry on a failed call: an unreleased lock blocks every run until its TTL.
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const { data, error } = await supabase.rpc("queue_release_global_execution_lock", {
        p_token: token,
      });
      if (!error) return data === true;
      if (rpcFunctionMissing(error)) return true;
    } catch {
      // retried once
    }
  }
  return false;
}

// How long before the lock's TTL a holder must stop trusting its own lock.
export const GLOBAL_LOCK_SAFETY_MARGIN_SECONDS = 30;

/**
 * Holder-side view of an acquired global lock (incident 2026-12-23: nothing renewed the lock or
 * checked it was still held, so a slow run kept working after another run had taken over).
 *
 *   held()  local, no I/O. False once the lock is known lost, or when the last confirmation is so
 *           old that another run may already have taken it (TTL minus the safety margin).
 *   renew() confirms and extends. The acquire RPC refreshes the heartbeat when the SAME token calls
 *           again and refuses when someone else holds it, so no new SQL is needed. Anything but an
 *           explicit yes counts as lost: a run that cannot prove it holds the lock must not send.
 *
 * There is deliberately no background timer: only real progress renews, so a hung or crashed run
 * loses the lock after the TTL and the next run recovers by itself.
 */
export function createGlobalLockGuard(supabase, lock, options = {}) {
  const now_ms = options.nowMs || Date.now;
  const ttl_seconds = Number(options.ttlSeconds || DEFAULT_GLOBAL_LOCK_TTL_SECONDS);
  const trust_ms = Math.max(ttl_seconds - GLOBAL_LOCK_SAFETY_MARGIN_SECONDS, 1) * 1000;
  // The instant BEFORE the confirming call was sent: never later than the server's own heartbeat.
  let confirmed_at = Number(options.acquired_at_ms ?? now_ms());
  let lost_reason = null;

  const held = () => {
    if (!lost_reason && now_ms() - confirmed_at >= trust_ms) lost_reason = "lock_confirmation_expired";
    return !lost_reason;
  };

  return {
    held,
    lostReason: () => lost_reason,
    async renew() {
      if (!held()) return false;
      const sent_at = now_ms();
      let again = null;
      try {
        again = await acquireGlobalExecutionLock(supabase, {
          token: lock.token,
          owner: lock.owner,
          owner_type: lock.owner_type,
          canary_run_id: lock.canary_run_id,
          ttlSeconds: ttl_seconds,
        });
      } catch (error) {
        again = { acquired: false, reason: error?.message || "lock_renew_threw" };
      }
      if (!again?.acquired) {
        lost_reason = again?.reason || "lock_taken_by_another_run";
        return false;
      }
      // Renewals can overlap: one that was sent earlier and answered later must not move this back.
      confirmed_at = Math.max(confirmed_at, sent_at);
      return held();
    },
  };
}
