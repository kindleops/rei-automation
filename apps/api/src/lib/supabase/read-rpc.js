// ─── read-rpc.js ────────────────────────────────────────────────────────────
// Call a READ-ONLY database function, and try again when the connection fails.
//
// supabase-js retries ordinary reads (GET) when a connection drops, but a
// function call goes out as a POST and is never retried. So one dropped
// connection made a read-only check "unreadable", and every check that fails
// closed then refused a send nobody had put on hold (2026-12-24 03:11Z: a
// manual text refused, its thread, property and owner all without a hold).
//
// Only for functions that change nothing (STABLE / IMMUTABLE): a call whose
// answer was lost may have run. The caller still fails closed when every
// attempt fails; an answer from the database is never retried or altered.

export const READ_RPC_ATTEMPTS = 3;
export const READ_RPC_DELAYS_MS = Object.freeze([150, 600]);
/** One attempt's limit. These reads answer in about 0.1 s; without a limit a dead connection waits minutes. */
export const READ_RPC_TIMEOUT_MS = 5000;

const CONNECTION_FAILED_RE = /fetch failed|network|socket|connection|timed? ?out|timeout|abort|ECONN|EAI_AGAIN|terminated/i;
const clean = (value) => String(value ?? "").trim();
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Did the call fail on the way, rather than get an answer? The database's own
 * errors carry a code (42501 no permission, PGRST202 no such function) and
 * would fail the same way again, except the ones that mean "busy or gone":
 * connection (08), resources (53), shutdown / cancelled (57), PostgREST's own
 * connection errors (PGRST000 to PGRST003). An error with no code and no HTTP
 * status counts only when its text says the connection failed.
 */
export function isTransientReadError(error, status = null) {
  if (!error) return false;
  const http = Number(status ?? error.status);
  if (status !== null && http === 0) return true; // no HTTP answer at all
  if ([408, 425, 429].includes(http) || http >= 500) return true;
  const code = clean(error.code);
  if (!code) return CONNECTION_FAILED_RE.test(`${error.name || ""} ${error.message || ""}`);
  return /^(08|53|57)[0-9A-Z]{3}$/.test(code) || /^PGRST00[0-3]$/.test(code) || /^(E[A-Z]+|UND_ERR_[A-Z_]+|ABORT_ERR)$/.test(code);
}

/** @returns {Promise<{ data: any, error: any, attempts: number }>} never throws */
export async function readRpc(supabase, fn, args = undefined, { attempts = READ_RPC_ATTEMPTS, delays_ms = READ_RPC_DELAYS_MS, timeout_ms = READ_RPC_TIMEOUT_MS, sleep = wait } = {}) {
  let error = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let status = null;
    try {
      let call = args === undefined ? supabase.rpc(fn) : supabase.rpc(fn, args);
      if (typeof call?.abortSignal === "function") call = call.abortSignal(AbortSignal.timeout(timeout_ms));
      const r = await call;
      if (!r?.error) return { data: r?.data, error: null, attempts: attempt };
      error = r.error;
      status = r.status ?? null;
    } catch (thrown) {
      error = thrown || new Error("rpc_failed");
    }
    if (attempt === attempts || !isTransientReadError(error, status)) return { data: null, error, attempts: attempt };
    await sleep(delays_ms[Math.min(attempt - 1, delays_ms.length - 1)] ?? 0);
  }
  return { data: null, error: error || new Error("rpc_failed"), attempts };
}

export default readRpc;
