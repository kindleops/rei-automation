import crypto from "node:crypto";
// Compiled-in build identity vs the environment's claim. Stamped onto the
// runner heartbeat so a stale container is visible without reading behaviour.
import { BUILD_SHA } from "@/lib/domain/deploy/build-stamp.generated.js";
import { resolveDeployGitSha } from "@/lib/domain/deploy/resolve-deploy-sha.js";
import { info, warn, error } from "@/lib/logging/logger.js";
import { getSystemFlag, getSystemValue, buildDisabledResponse, setSystemValues } from "@/lib/system-control.js";
import {
  blockedRuntimeBrakeResult,
  evaluateQueueSendRuntimeBrakes,
} from "@/lib/domain/queue/queue-control-safety.js";
import { hasSupabaseConfig, supabase as defaultSupabase } from "@/lib/supabase/client.js";
import { SENDER_CONTINUITY_RELEASE_MODE_KEY, resolveSenderContinuityReleaseMode } from "@/lib/domain/queue/release-sender-continuity-holds.js";
import { 
  processSendQueueItem as defaultProcessSendQueueItem,
  loadQueueRowById
} from "@/lib/domain/queue/process-send-queue.js";
import { loadRunnableSendQueueRows } from "@/lib/supabase/sms-engine.js";
import { reconcileCanonicalQueueLifecycle } from "@/lib/supabase/sms-engine.js";
import { isLiveCampaignStatus, LIVE_CAMPAIGN_STATES } from "@/lib/domain/campaigns/campaign-state-machine.js";
import { filterRowsByLiveCampaigns } from "@/lib/domain/queue/queue-send-brake-state.js";
import { applyResumeDrain, isResumeDrainRow } from "@/lib/domain/queue/apply-resume-drain.js";
import {
  blockedExecutionModeResult,
  evaluateUnrestrictedDispatchGate,
  getQueueExecutionMode,
} from "@/lib/domain/queue/queue-execution-mode.js";
import {
  acquireGlobalExecutionLock,
  createGlobalLockGuard,
  GLOBAL_LOCK_OWNER,
  newGlobalLockToken,
  releaseGlobalExecutionLock,
} from "@/lib/domain/queue/queue-global-execution-lock.js";
import { createRunProgress } from "@/lib/domain/queue/queue-run-progress.js";
import { runQueueFollowOnWork } from "@/lib/domain/queue/queue-follow-on-work.js";

export { filterRowsByLiveCampaigns };

// Overdue-row clean-up may use this much of a run before sending starts. Rows it did not reach wait
// for the next run; nothing is capped.
const RECONCILE_BUDGET_MS = 45_000;
// How long one run keeps starting rows. Not a limit on how much is sent: the rest stays queued and the
// next run, at most a minute later, continues with it, seller replies first. Without it a reply that
// arrives during a run waits for the whole batch.
const SEND_PHASE_BUDGET_MS = 90_000;
// How many rows are worked on at once. One row takes about ten seconds, nearly all of it waiting for the
// database, so one at a time could not keep up with what was due (2026-12-26: about 300 texts an hour).
const SEND_CONCURRENCY = 4;

function normalizeRows(data) {
  return Array.isArray(data) ? data : [];
}

/**
 * Campaign-gated dispatch: a send_queue row that belongs to a campaign is only
 * eligible to send while that campaign is live (ACTIVE/activating). Rows with no
 * campaign_id are unaffected and flow exactly as before. Returns a Set of live
 * campaign ids, or null if the lookup failed (caller fails closed for campaign
 * rows so a transient error can never dispatch a non-active campaign).
 */
async function fetchLiveCampaignIds(supabase) {
  try {
    const { data, error } = await supabase
      .from("campaigns")
      .select("id,status")
      .in("status", [...LIVE_CAMPAIGN_STATES]);
    if (error) {
      warn("queue.live_campaign_fetch_failed", { error: error.message });
      return null;
    }
    return new Set((data || []).filter((c) => isLiveCampaignStatus(c.status)).map((c) => c.id));
  } catch (err) {
    warn("queue.live_campaign_fetch_failed", { error: err?.message });
    return null;
  }
}

function nowIso() {
  return new Date().toISOString();
}

function clean(value) {
  return String(value ?? "").trim();
}

function batchDedupKey(row = {}) {
  const meta = row.metadata && typeof row.metadata === "object" ? row.metadata : {};
  const owner = clean(row.master_owner_id || meta.master_owner_id);
  const phone = clean(row.phone_id || row.best_phone_id || meta.phone_id || row.to_phone_number);
  const touch = row.touch_number ?? meta.touch_number;
  if (!owner && !phone) return null;
  return `${owner}:${phone}:${touch ?? ""}`;
}

/**
 * Rows sharing any of these keys are never worked on at the same time: same phone, same person, same property
 * or same owner. The send-time contact check refuses a second opener to a person or about a property by reading
 * the first one's send, so the first has to have ended.
 */
function sharedWorkKeys(row = {}) {
  const meta = row.metadata && typeof row.metadata === "object" ? row.metadata : {};
  const digits = clean(row.to_phone_number || row.thread_key).replace(/\D/g, "");
  return [
    ["phone", digits.slice(-10)],
    ["person", clean(row.prospect_id || meta.prospect_id)],
    ["property", clean(row.property_id || meta.property_id)],
    ["owner", clean(row.master_owner_id || meta.master_owner_id)],
  ].filter(([, id]) => id).map(([kind, id]) => `${kind}:${id}`);
}

function dedupeRunnableRows(rows = [], log_warn = warn) {
  const seen = new Set();
  const runnable = [];
  let duplicate_count = 0;

  for (const row of rows) {
    const key = batchDedupKey(row);
    if (key && seen.has(key)) {
      duplicate_count += 1;
      continue;
    }
    if (key) seen.add(key);
    runnable.push(row);
  }

  if (duplicate_count > 0) {
    log_warn("queue.run_batch_duplicates_suppressed", {
      duplicate_count,
      input_count: rows.length,
      runnable_count: runnable.length,
    });
  }

  return { rows: runnable, duplicate_count };
}

async function buildSupabaseCandidateSummary(limit = 50, now = nowIso(), deps = {}) {
  const load_runnable_send_queue_rows = deps.loadRunnableSendQueueRows || loadRunnableSendQueueRows;
  const loaded = await load_runnable_send_queue_rows(limit, {
    ...deps,
    now,
  });

  const rows = normalizeRows(loaded.rows);
  const raw_rows = normalizeRows(loaded.raw_rows);
  const skipped = normalizeRows(loaded.skipped);

  return {
    rows,
    raw_rows,
    total_rows_loaded: raw_rows.length,
    queued_rows_loaded: raw_rows.length,
    due_rows: rows.length,
    future_rows: skipped.filter((entry) =>
      ["scheduled_for_in_future", "next_retry_pending"].includes(entry?.reason)
    ).length,
    outside_window_rows: Number(loaded.preclaim_outside_window_excluded_count || 0),
    preclaim_scanned_count: loaded.preclaim_scanned_count || 0,
    preclaim_outside_window_excluded_count: loaded.preclaim_outside_window_excluded_count || 0,
    preclaim_retry_pending_excluded_count: loaded.preclaim_retry_pending_excluded_count || 0,
    preclaim_paused_name_missing_count: loaded.preclaim_paused_name_missing_count || 0,
    preclaim_paused_invalid_count: loaded.preclaim_paused_invalid_count || 0,
    preclaim_paused_max_retries_count: loaded.preclaim_paused_max_retries_count || 0,
    skipped_invalid_phone_count: loaded.skipped_invalid_phone_count || 0,
    skipped_missing_body_count: loaded.skipped_missing_body_count || 0,
    preclaim_check_failed_count: loaded.preclaim_check_failed_count || 0,
    preclaim_check_error: loaded.preclaim_check_error || null,
    eligible_claim_count: loaded.eligible_claim_count || 0,
    skipped,
  };
}

async function buildQueueCandidates(limit = 50, now = nowIso(), deps = {}) {
  return buildSupabaseCandidateSummary(limit, now, deps);
}

async function loadQueueSendBrakeSettings(get_system_value) {
  return {
    queue_processor_mode: await get_system_value("queue_processor_mode"),
    queue_emergency_stop_at: await get_system_value("queue_emergency_stop_at"),
  };
}

export async function runSendQueue(
  {
    limit = 50,
    dry_run = false,
    now = new Date().toISOString(),
  } = {},
  deps = {}
) {
  const get_system_flag =
    deps.getSystemFlag ||
    (typeof getSystemFlag === "function"
      ? getSystemFlag
      : async () => true);
  const get_system_value =
    deps.getSystemValue || (hasSupabaseConfig() ? getSystemValue : async () => null);
  const log_info = deps.info || info;
  const log_warn = deps.warn || warn;
  const log_error = deps.error || error;
  const supabase = deps.supabaseClient || defaultSupabase;
  const process_item = deps.processSendQueueItem || defaultProcessSendQueueItem;

  const run_started_at = now;
  const processing_run_id = crypto.randomUUID();
  // The run's clock moves. A row is judged at the time it is processed, not when the run began, so a
  // run that started at 20:59 does not text anyone at 21:03.
  const clock_started_ms = Date.now();
  const currentTime = () => new Date(Date.parse(now) + (Date.now() - clock_started_ms)).toISOString();

  log_info("queue.run_started", { limit, dry_run, now_utc: now });

  // TEMPORARY proof watchdog: independently restore containment if an attended
  // S1→S2 proof authorization has expired without completion. Runs every minute,
  // before the dispatch gate, and never throws into the queue run.
  if (!dry_run) {
    try {
      const { runS1S2ProofWatchdog } = await import("@/lib/domain/proof/s1s2-attended-proof.js");
      const { setSystemValues } = await import("@/lib/system-control.js");
      const { SYSTEM_CONTROL_AUTHORITIES } = await import("@/lib/domain/queue/operator-brake-authority.js");
      const wd = await runS1S2ProofWatchdog({
        supabase,
        setSystemValues,
        operatorOpts: { authority: SYSTEM_CONTROL_AUTHORITIES.OPERATOR, supabase },
      });
      if (wd?.acted && wd.ok === false) {
        // Containment restore was ATTEMPTED but a write was rejected — this is
        // an unmistakable error-level signal: production may still be armed.
        log_error("s1s2_proof.watchdog_restore_failed", { reason: wd.reason, errors: wd.errors || [] });
      } else if (wd?.acted) {
        log_warn("s1s2_proof.watchdog_restored", { reason: wd.reason });
      }
    } catch (watchdog_error) {
      log_error("s1s2_proof.watchdog_error", { message: watchdog_error?.message || "unknown" });
    }
  }

  const execution_mode = await getQueueExecutionMode({ getSystemValue: get_system_value });
  const mode_gate = evaluateUnrestrictedDispatchGate(execution_mode, { action: "runSendQueue" });
  if (!mode_gate.ok) {
    log_info("queue_runner.blocked_execution_mode", {
      reason: mode_gate.reason,
      queue_execution_mode: mode_gate.queue_execution_mode,
    });
    return {
      status: mode_gate.status || 423,
      ...blockedExecutionModeResult(mode_gate, "runSendQueue"),
      skipped: true,
      sent_count: 0,
      claimed_count: 0,
      results: [],
    };
  }

  // SINGLE FLIGHT (incident 2026-12-23): the lock comes before any other work, so a run arriving while
  // another is in progress returns here at once. Planning and materialization used to run above this
  // line, unlocked; they now follow the send phase (queue-follow-on-work.js).
  const lock_token = newGlobalLockToken();
  const acquired_at_ms = Date.now();
  let lock;
  try {
    lock = await acquireGlobalExecutionLock(supabase, { owner_type: GLOBAL_LOCK_OWNER.UNRESTRICTED, token: lock_token });
  } catch (lock_error) {
    lock = { acquired: false, enforced: true, reason: lock_error?.message || "acquire_failed" };
  }
  if (!lock.acquired) {
    // A failed call may still have taken the lock (the answer was lost): give it back. Fenced on our token.
    if (lock.enforced && lock.reason) await releaseGlobalExecutionLock(supabase, lock_token);
    log_info("queue_runner.blocked_global_lock", {
      reason: lock.reason || "global_execution_lock_held",
      enforced: lock.enforced,
    });
    return {
      ok: true,
      skipped: true,
      reason: lock.reason || "global_execution_lock_held",
      queue_execution_mode: execution_mode,
      sent_count: 0,
      claimed_count: 0,
      processed_count: 0,
      results: [],
    };
  }

  const lock_guard = createGlobalLockGuard(supabase, lock, { acquired_at_ms });
  const progress = createRunProgress({ run_id: processing_run_id, supabase, enabled: !dry_run, log_warn });
  // Every phase first renews the lock (false = lost: stop, send nothing more), then records itself.
  const enterPhase = async (phase) => {
    if (!(await lock_guard.renew())) return false;
    await progress.enter(phase);
    return true;
  };
  let run_outcome = "stopped_early";
  let run_detail = {};
  const lockLost = (partial = {}) => {
    run_outcome = "lock_lost";
    log_error("queue_runner.global_lock_lost", { processing_run_id, phase: progress.current(), reason: lock_guard.lostReason() });
    return {
      ok: false,
      status: 409,
      skipped: true,
      reason: "global_execution_lock_lost",
      stopped_reason: "global_execution_lock_lost",
      sent_count: 0,
      results: [],
      ...partial,
    };
  };
  const hold_reviews = [];

  try {
  await progress.enter("gates");
  if (!dry_run) {
    const runtime_brake = evaluateQueueSendRuntimeBrakes(
      await loadQueueSendBrakeSettings(get_system_value),
      { action: "runSendQueue", failClosed: false }
    );
    if (!runtime_brake.ok) {
      log_info("queue_runner.blocked_runtime_brake", {
        reason: runtime_brake.reason,
        diagnostics: runtime_brake.diagnostics,
      });
      return {
        status: 423,
        ...blockedRuntimeBrakeResult(runtime_brake, "runSendQueue"),
        skipped: true,
        sent_count: 0,
        results: [],
      };
    }
  }

  // Canonical lifecycle reconciliation before claiming rows so stale runnable
  // rows don't re-enter active processing unexpectedly.
  if (!(await enterPhase("lifecycle_reconcile"))) return lockLost();
  let reconcile_deferred_ids = new Set();
  try {
    const reconcile = await (deps.reconcileCanonicalQueueLifecycle || reconcileCanonicalQueueLifecycle)({
      now,
      dry_run,
      stale_minutes: deps.stale_queue_minutes ?? 180,
      lease_minutes: deps.processing_lease_minutes ?? 10,
      max_rows: 1000,
      supabaseClient: supabase,
      supabase,
      caller_route: deps.caller_route || "internal/queue/run",
      deploy_sha: deps.deploy_sha || null,
      time_budget_ms: RECONCILE_BUDGET_MS,
    });
    reconcile_deferred_ids = new Set((reconcile?.deferred_row_ids || []).map(String));
    log_info("queue.lifecycle_reconcile", { ...reconcile, deferred_row_ids: undefined, deferred_count: reconcile_deferred_ids.size });
  } catch (reconcile_error) {
    log_warn("queue.lifecycle_reconcile_failed", {
      error: reconcile_error?.message || "unknown_error",
    });
  }

  // ── System control gate ────────────────────────────────────────────────
  if (!dry_run) {
    const queue_runner_enabled = await get_system_flag("queue_runner_enabled");
    if (!queue_runner_enabled) {
      log_info("queue_runner.blocked", { flag: "queue_runner_enabled" });
      return { ok: false, status: 423, ...buildDisabledResponse("queue_runner_enabled", "runSendQueue"), skipped: true, reason: "system_control_disabled", sent_count: 0, results: [] };
    }
    const outbound_sms_enabled = await get_system_flag("outbound_sms_enabled");
    const auto_reply_live_enabled = await get_system_flag("auto_reply_live_enabled");
    if (!outbound_sms_enabled && !auto_reply_live_enabled) {
      log_info("queue_runner.blocked", { flag: "outbound_sms_enabled", auto_reply_live_enabled });
      return { ok: false, status: 423, ...buildDisabledResponse("outbound_sms_enabled", "runSendQueue"), skipped: true, reason: "system_control_disabled", sent_count: 0, results: [] };
    }
  }

  // 0b. Conversational rows parked by the COLD daily cap (send-class.js): a
  // reply is never capped by daily_limit. Fresh, un-overtaken replies go back
  // to 'queued' (every gate re-applies when claimed); stale ones are held for
  // operator review. Never throws into the run. Runs against the production
  // client (no injected supabaseClient) or an injected releaser.
  // Both hold reviews read a lot per row, so they run after this run's sends (queue-follow-on-work.js);
  // a released row is sent by the next run, a minute later.
  if (!dry_run && (deps.releaseConversationalCapHolds || (!deps.supabaseClient && hasSupabaseConfig()))) {
    hold_reviews.push({ name: "queue.conversational_cap_release", run: async () => {
      const release = deps.releaseConversationalCapHolds
        || (await import("@/lib/domain/queue/release-conversational-cap-holds.js")).releaseConversationalCapHolds;
      const released = await release({ dry_run: false }, { supabase, now });
      if (released?.examined) {
        log_info("queue.conversational_cap_release", {
          examined: released.examined,
          released: released.released,
          review: released.review,
          skipped: released.skipped,
          reason: released.reason || null,
        });
      }
    } });
  }

  // 0c. SENDER-CONTINUITY holds (owner P0, rc-8.5.21): a conversation row held because its thread's
  // sender could not send is released ONLY after the conversation is revalidated (newer seller
  // activity ⇒ superseded, never sent; suppression / holds / eligibility / duplicates re-checked).
  // BORN OFF: system_control sender_continuity_release_mode must be 'live' to write; anything else
  // is a dry run (decisions logged, nothing changes). Never throws into the run.
  if (!dry_run && (deps.releaseSenderContinuityHolds || (!deps.supabaseClient && hasSupabaseConfig()))) {
    hold_reviews.push({ name: "queue.sender_continuity_release", run: async () => {
      const mode = String((await Promise.resolve().then(() => get_system_value(SENDER_CONTINUITY_RELEASE_MODE_KEY)).catch(() => null)) ?? "").trim().toLowerCase();
      const release = deps.releaseSenderContinuityHolds
        || (await import("@/lib/domain/queue/release-sender-continuity-holds.js")).releaseSenderContinuityHolds;
      // rc-8.5.21 v4 (rt-sc-02): AI conversation rows are armed by the AI send kill switch (senderHoldReleaseArming)
      let ai_kill_switch_on = false;
      try {
        const { AI_SEND_KILL_SWITCH_KEY, parseKillSwitch } = await import("@/lib/domain/conversation-ai/send-policy.js");
        ai_kill_switch_on = parseKillSwitch(await Promise.resolve().then(() => get_system_value(AI_SEND_KILL_SWITCH_KEY)).catch(() => null));
      } catch { ai_kill_switch_on = false; }
      const { senderHoldReleaseArming } = await import("@/lib/domain/queue/release-sender-continuity-holds.js");
      const arming = senderHoldReleaseArming({ mode, aiKillSwitchOn: ai_kill_switch_on });
      const ai_rows_only = arming.ai_rows_only;
      const released = await release({ dry_run: arming.dry_run, ai_rows_only }, { supabase, now, getSystemValue: get_system_value });
      if (released?.examined) {
        log_info("queue.sender_continuity_release", {
          mode: mode || "off",
          ai_rows_only,
          examined: released.examined,
          released: released.released,
          superseded: released.superseded,
          blocked: released.blocked,
          review: released.review,
          still_held: released.still_held,
        });
      }
    } });
  }

  // 1. Stale-lock recovery for stuck "processing" rows.
  //
  // LEASE EXPIRY DOES NOT PROVE THE PROVIDER REQUEST NEVER STARTED.
  //
  // `processing` is the state a row occupies WHILE the provider call is in
  // flight. A row stuck there may have crashed before the request, during it,
  // or after TextGrid already accepted and delivered the message. Nothing
  // durable distinguishes those cases today, so returning the row to `queued`
  // -- as this did -- hands it back to the runner and can send a seller their
  // second message.
  //
  // This previously survived only by accident: it never cleared `lock_token`,
  // and shouldRunSendQueueRow refuses locked rows, so the rows stranded rather
  // than resending. A reasonable "cleanup" adding that clear would have armed a
  // duplicate-send path. Replace accidental safety with intentional safety.
  //
  // Rows now move to the canonical non-dispatchable hold (`expired` +
  // processing_lease_expired_manual_review), which is outside the claim set
  // (queued/scheduled/pending/approved/ready), keeps every piece of provider
  // evidence, and stays recognisable to the coming §11 attempt ledger. A false
  // hold is acceptable; a duplicate seller message is not.
  //
  // rc-8.5.21 RUN-09: a row whose durable evidence PROVES no provider call happened (no provider evidence
  // on the row, a readable §11 attempt ledger with no attempt for it, never re-dispatched before) is
  // returned to `queued` EXACTLY ONCE instead (processing-lease-recovery.js); everything else is held
  // exactly as before. If the stuck rows cannot be read row by row, the old bulk hold runs unchanged.
  if (!(await enterPhase("lease_recovery"))) return lockLost();
  const lease_cutoff = new Date(Date.now() - 10 * 60000).toISOString();
  let lease_rows = null;
  try {
    const { data: stuck, error: stuck_error } = await supabase
        .from('send_queue')
        .select('id,queue_status,lock_token,locked_at,provider_message_id,textgrid_message_id,sent_at,delivered_at,metadata')
        .eq('queue_status', 'processing')
        .lt('locked_at', lease_cutoff)
        .limit(200);
    if (!stuck_error && Array.isArray(stuck)) {
      const cutoff_ms = Date.parse(lease_cutoff);
      lease_rows = stuck.filter((r) => String(r?.queue_status || '').toLowerCase() === 'processing' && Date.parse(r?.locked_at || '') < cutoff_ms);
    }
  } catch {
    lease_rows = null;
  }
  if (lease_rows) {
    if (lease_rows.length) {
      try {
        const { recoverExpiredProcessingLeases } = await import('@/lib/domain/queue/processing-lease-recovery.js');
        const recovered = await recoverExpiredProcessingLeases(supabase, lease_rows, { now: new Date().toISOString(), log: log_info });
        log_info("queue_stuck_rows_recycled", { count: recovered.manual_review.length + recovered.redispatched.length, redispatched: recovered.redispatched.length, manual_review: recovered.manual_review.length, evidence_readable: recovered.evidence_readable });
      } catch (err) {
        log_warn("queue.stuck_row_recovery_failed", { error: err.message });
      }
    }
  } else {
    try {
      const { data: recycled } = await supabase
          .from('send_queue')
          .update({
              queue_status: 'expired',
              failed_reason: 'processing_lease_expired_manual_review',
              is_locked: false,
              locked_at: null,
              processing_run_id: null,
          })
          .eq('queue_status', 'processing')
          .lt('locked_at', lease_cutoff)
          .select('id');

      if (recycled?.length) {
          log_info("queue_stuck_rows_recycled", { count: recycled.length });
      }
    } catch (err) {
      log_warn("queue.stuck_row_recovery_failed", { error: err.message });
    }
  }

  // 1c. Resume drain (P0 2026-10-08): overdue rows are re-planned into the
  // recipient-local window instead of bursting. Fail closed: nothing is sent
  // this tick if the overdue rows cannot be read, and an overdue row the drain
  // did not clear (not read, not reached, not written) is not sent this tick.
  const drain_test_fake = !deps.applyResumeDrain && process.env.NODE_ENV === "test" && supabase !== defaultSupabase;
  let drain_undecided = { rows: 0, error: null };
  let drain_cleared_ids = null; // null = no drain ran, or an injected one that cleared everything
  if (!(await enterPhase("resume_drain"))) return lockLost();
  if (!dry_run && supabase && !drain_test_fake) {
    const drain = await (deps.applyResumeDrain || applyResumeDrain)({ supabase, now, getSystemValue: get_system_value });
    if (!drain?.ok) {
      log_warn("queue_runner.resume_drain_failed", { reason: drain?.reason || null });
      return {
        ok: false,
        status: 503,
        skipped: true,
        reason: drain?.reason || "resume_drain_failed",
        sent_count: 0,
        results: [],
      };
    }
    if (Array.isArray(drain.cleared_ids)) drain_cleared_ids = new Set(drain.cleared_ids.map(String));
    drain_undecided = { rows: drain.undecided_rows || 0, error: drain.undecided_error || null };
  }

  // 2. Fetch candidates (no global lock skip)
  if (!(await enterPhase("load_candidates"))) return lockLost();
  const holdBackRow = (row) => {
    if (reconcile_deferred_ids.has(String(row.id))) return "lifecycle_reconcile_pending";
    if (drain_cleared_ids && isResumeDrainRow(row, now) && !drain_cleared_ids.has(String(row.id))) return "resume_drain_pending";
    return null;
  };
  const candidates = await buildQueueCandidates(limit, now, { ...deps, dry_run, supabaseClient: supabase, holdBackRow });
  const candidateRows = normalizeRows(candidates.rows);

  // 2b. Campaign-gated dispatch. Rows belonging to a campaign only send while
  // that campaign is live (ACTIVE/activating). Unlinked rows flow as today.
  const liveCampaignIds = await fetchLiveCampaignIds(supabase);
  const campaign_filtered = filterRowsByLiveCampaigns(candidateRows, liveCampaignIds);
  const campaign_gated_held_back = candidateRows.length - campaign_filtered.length;
  const deduped = dedupeRunnableRows(campaign_filtered, log_warn);
  const rows = deduped.rows;
  const batch_duplicate_suppressed_count = deduped.duplicate_count;
  if (campaign_gated_held_back > 0) {
    log_info("queue.campaign_gated_rows_held", {
      held_back: campaign_gated_held_back,
      live_campaigns: liveCampaignIds ? liveCampaignIds.size : 0,
    });
  }

  log_info("queue_rows_claimed", { count: rows.length });

  const results = [];
  let sent_count = 0;
  let failed_count = 0;
  let skipped_count = 0;
  let processed_count = 0;

  // 3. Process rows with canonical row-level atomic claims in processSendQueueItem.
  // Do not pre-claim here; the processor owns claim->send->finalize.
  if (!(await enterPhase("send"))) return lockLost();
  let lock_lost = false;
  const send_budget_ms = deps.sendPhaseBudgetMs ?? SEND_PHASE_BUDGET_MS;
  const send_started_ms = Date.now();
  let left_for_next_run = 0;
  let started_count = 0;
  let next_index = 0;
  let stop_starting = false;
  const last_with_key = new Map(); // phone, person, property or owner -> the last row started for it, settled when that row has ended

  // One row, start to finish. Returns false when no further row may start.
  const sendRow = async (row, index) => {
    const queue_item_id = row.id;
    if (stop_starting || lock_lost) return false;

    // Always at least one row, so every run makes progress however slow the database is.
    if (!dry_run && index > 0 && Date.now() - send_started_ms >= send_budget_ms) {
      stop_starting = true;
      return false;
    }

    // Renewed before every row; the send path checks it once more right before the provider call.
    if (!dry_run && !(await lock_guard.renew())) {
      lock_lost = true;
      return false;
    }
    // While this row waited for its renewal another one may have found the lock gone.
    if (lock_lost) return false;
    started_count += 1;

    if (dry_run) {
        processed_count += 1;
        results.push({ ok: true, queue_item_id, dry_run: true });
        return true;
    }

    log_info("queue_row_selected", {
      queue_item_id,
      queue_status: row.queue_status,
      message_type: row.message_type || null,
      use_case_template: row.use_case_template || null,
      scheduled_for: row.scheduled_for || null,
      to_phone_number: row.to_phone_number || null,
      from_phone_number: row.from_phone_number || null,
    });

    try {
        const result = await process_item(row, {
          ...deps,
          now: currentTime(),
          supabaseClient: supabase,
          processing_run_id,
          run_started_at,
          runLockStillHeld: lock_guard.held,
        });
        processed_count += 1;
        
        if (result?.sent) {
            sent_count += 1;
            results.push({
              ok: true,
              queue_item_id,
              status: 'sent',
              provider_message_id: result.provider_message_id || null,
            });
            log_info("queue_row_provider_send_attempted", {
              queue_item_id,
              provider_message_id: result.provider_message_id || null,
              final_queue_status: result.final_queue_status || result.queue_status || 'sent',
            });
        } else if (result?.skipped) {
            skipped_count += 1;
            results.push({
              ok: true,
              skipped: true,
              queue_item_id,
              reason: result.reason || 'skipped',
              final_queue_status: result.final_queue_status || result.queue_status || null,
            });
            log_info("queue_row_skipped", {
              queue_item_id,
              reason: result.reason || 'skipped',
              final_queue_status: result.final_queue_status || result.queue_status || null,
            });
        } else {
            failed_count += 1;
            results.push({
              ok: false,
              queue_item_id,
              reason: result?.reason || 'failed',
              final_queue_status: result?.final_queue_status || result?.queue_status || null,
            });
            log_warn("queue_row_failed", {
              queue_item_id,
              reason: result?.reason || 'failed',
              final_queue_status: result?.final_queue_status || result?.queue_status || null,
            });
        }
    } catch (err) {
        processed_count += 1;
        failed_count += 1;
        results.push({ ok: false, queue_item_id, reason: err?.message || 'queue_processing_exception' });
        log_warn("queue_row_failed", { queue_item_id, error: err?.message });
    }
    return true;
  };

  // Rows start in queue order, seller replies first. Every started row is awaited, so nothing is still
  // sending when the lock is released.
  const lane = async () => {
    while (next_index < rows.length && !stop_starting && !lock_lost) {
      const index = next_index;
      next_index += 1;
      const row = rows[index];
      const keys = sharedWorkKeys(row);
      const before = keys.map((key) => last_with_key.get(key)).filter(Boolean);
      const work = (async () => {
        await Promise.all(before);
        return sendRow(row, index);
      })().catch((err) => {
        stop_starting = true; // an unexpected error ends the run, as it does with one row at a time
        throw err;
      });
      const ended = work.catch(() => null);
      for (const key of keys) last_with_key.set(key, ended);
      if (!(await work)) return;
    }
  };
  const lanes = dry_run ? 1 : Math.max(1, Math.min(Math.trunc(Number(deps.sendConcurrency ?? SEND_CONCURRENCY)) || 1, rows.length));
  const settled = await Promise.allSettled(Array.from({ length: lanes }, lane));
  const broken = settled.find((one) => one.status === "rejected");
  if (broken) throw broken.reason;
  if (stop_starting) {
    left_for_next_run = rows.length - started_count;
    log_info("queue.send_phase_time_spent", { processing_run_id, processed_count, left_for_next_run });
  }

  // Also when the last row found it lost: such a run did not complete and must not look healthy.
  if (lock_lost || (!dry_run && lock_guard.lostReason())) {
    return lockLost({ skipped: false, sent_count, failed_count, skipped_count, claimed_count: rows.length, processed_count, attempted_count: processed_count, results, queue_execution_mode: execution_mode });
  }

  // Checks that throw for some rows cost only those rows. When they throw and no text went out either, the run
  // fails, so it is never recorded as a healthy one. Any other row proves nothing, whatever keeps it back (not
  // due, no_send, a paused campaign, a held thread): one such row would make a full stop look healthy forever.
  // A single bad row with nothing sent beside it fails the run too: somebody has to look at that row.
  const unchecked_rows = drain_undecided.rows + candidates.preclaim_check_failed_count;
  if (unchecked_rows > 0 && (dry_run ? rows.length : sent_count) === 0) {
    throw new Error(`no_due_row_could_be_checked (${unchecked_rows}): ${candidates.preclaim_check_error?.message || drain_undecided.error || "unknown_error"}`);
  }

  run_outcome = "completed";
  // Rows left out because checking them threw: the run went on without them, and says so where it is looked for.
  if (unchecked_rows) run_detail = { unchecked_rows, sent_rows: sent_count };
  log_info("queue_run_completed", {
      processing_run_id,
      claimed_count: rows.length,
      sent_count,
      failed_count,
      skipped_count,
      left_for_next_run,
      batch_duplicate_suppressed_count,
      batch_duration_ms: Date.now() - new Date(run_started_at).getTime()
  });

  if (!dry_run) {
    // Telemetry only — a heartbeat-write failure must never abort the run
    // AFTER rows were dispatched (that lost sent_count/results and returned
    // 500 to the cron even though the sends were terminal and correct).
    try {
      const heartbeatAt = new Date().toISOString();
      await setSystemValues({
        queue_processor_heartbeat_at: heartbeatAt,
        queue_processor_last_claimed_at: rows.length > 0 ? heartbeatAt : await get_system_value("queue_processor_last_claimed_at"),
        queue_processor_last_sent_count: String(sent_count),
        queue_processor_last_claimed_count: String(rows.length),
        // STALE-RUNNER DETECTION (2026-09-09). BUILD_SHA is a compiled-in
        // constant, so it reports what THIS container is EXECUTING. The deploy
        // SHA comes from process.env, i.e. what the Worker was TOLD to run. On
        // 2026-09-09 those diverged for ~11 hours while /api/version showed
        // only the second one, and 60 first-touch rows were refused by code the
        // release had already deleted. Divergence between these two keys is the
        // detection rule; equality is the healthy state.
        queue_processor_last_build_sha: String(BUILD_SHA || "unknown"),
        queue_processor_last_deploy_sha: String(resolveDeployGitSha() || "unknown"),
      }, { supabase });
    } catch (heartbeat_error) {
      log_warn("queue.heartbeat_write_failed", {
        error: heartbeat_error?.message || "unknown_error",
      });
    }
  }

  return {
    ok: true, 
    sent_count, 
    failed_count, 
    skipped_count,
    batch_duplicate_suppressed_count,
    claimed_count: rows.length,
    processed_count,
    attempted_count: processed_count,
    left_for_next_run,
    results,
    eligible_claim_count: candidates.eligible_claim_count,
    due_rows: candidates.due_rows,
    future_rows: candidates.future_rows,
    preclaim_scanned_count: candidates.preclaim_scanned_count,
    preclaim_outside_window_excluded_count: candidates.preclaim_outside_window_excluded_count,
    preclaim_retry_pending_excluded_count: candidates.preclaim_retry_pending_excluded_count,
    preclaim_paused_name_missing_count: candidates.preclaim_paused_name_missing_count,
    preclaim_paused_invalid_count: candidates.preclaim_paused_invalid_count,
    preclaim_paused_max_retries_count: candidates.preclaim_paused_max_retries_count,
    invalid_queue_row_count: candidates.preclaim_paused_invalid_count,
    skipped_invalid_phone_count: candidates.skipped_invalid_phone_count,
    skipped_missing_body_count: candidates.skipped_missing_body_count,
    queue_execution_mode: execution_mode,
  };
  } catch (run_error) {
    // A run that throws must say so where it is looked for: "stopped_early" with no reason hid the cause of an outage.
    run_outcome = "crashed";
    run_detail = { error: String(run_error?.message || run_error || "unknown_error").replace(/\d{7,}/g, "#").slice(0, 200) };
    log_error("queue_runner.crashed", { processing_run_id, phase: progress.current(), ...run_detail });
    throw run_error;
  } finally {
    const released = await releaseGlobalExecutionLock(supabase, lock.token);
    if (!released && !lock_guard.lostReason()) log_warn("queue_runner.global_lock_release_failed", { processing_run_id });
    await progress.finish(run_outcome, run_detail);
    // The lock is free and the texts are out: only now the work that prepares later sends.
    if (!dry_run && !lock_guard.lostReason()) {
      const follow_on = await runQueueFollowOnWork({ supabase, run_id: processing_run_id, holdReviews: hold_reviews, deps });
      log_info("queue.follow_on_work", { skipped: follow_on?.skipped === true, reason: follow_on?.reason || null, durations_ms: follow_on?.durations_ms || null });
    }
  }
}
