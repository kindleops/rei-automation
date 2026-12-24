/**
 * dispatch-seller-queue-row.js
 *
 * The bridge from the queue runner to the canonical dispatch seam.
 *
 * WHAT THE QUEUE RUNNER GIVES UP BY CALLING THIS.
 *   Before §11 the runner read a row, decided for itself that `queued` plus a
 *   remaining retry budget meant "send", and called TextGrid. Every one of
 *   those decisions is now made elsewhere:
 *
 *     which action is this?        queue-row-identity (refuses if unknown)
 *     may another attempt happen?  seller_communication_attempt_allocate (SQL)
 *     are we allowed to send now?  evaluateCanonicalSendAuthority
 *     what did the provider do?    transport classifier + transition authority
 *
 *   The runner keeps exactly one job: deciding WHICH row to work on next.
 *
 * RUNTIME AUTHORITY IS RE-EVALUATED HERE, not inherited from the caller's
 * earlier compliance check. Attempt 2 of a communication can be perfectly
 * retry-safe and still forbidden because the seller sent STOP since attempt 1,
 * or because an operator hit the brake. Transport safety is not compliance.
 */

import { child } from '@/lib/logging/logger.js';
import { executeSellerCommunicationAttempt } from '@/lib/domain/communications/canonical-communication-dispatch.js';
import { createSellerCommunicationStore } from '@/lib/domain/communications/seller-communication-store.js';
import { resolveQueueRowIdentity } from '@/lib/domain/communications/queue-row-identity.js';
import { buildLogicalCommunicationKey, LOGICAL_COMMUNICATION_KEY_VERSION } from '@/lib/domain/communications/logical-communication-key.js';
import { evaluateCanonicalSendAuthority } from '@/lib/domain/queue/canonical-send-authority.js';
import { bindScopedCanaryTransportAuthority } from '@/lib/domain/queue/scoped-canary-transport-authority.js';
import { classifyTextGridProviderError } from '@/lib/domain/messaging/textgrid-provider-error-classifier.js';
import { assertNoEmDash } from '@/lib/domain/messaging/outbound-content-guard.js';
import { finalSenderContinuityCheck } from '@/lib/domain/delivery/sender-continuity.js';
import { evaluateFinalDispatchGate } from '@/lib/domain/queue/final-dispatch-gate.js';

const logger = child({ module: 'domain.communications.queue_dispatch' });

function clean(value) {
  return String(value ?? '').trim();
}

/**
 * Execute one seller-visible queue row through the canonical seam.
 *
 * @returns {{ok, sent, provider_invoked, reason, provider_message_id,
 *            logical_communication_id, attempt_id, delivery_possibility,
 *            retry_authority}}
 */
export async function dispatchSellerQueueRow(queue_row = {}, message_fields = {}, deps = {}) {
  const store = deps.store || createSellerCommunicationStore({ supabase: deps.supabase });
  const queue_row_id = clean(queue_row.id) || null;

  // A store that cannot answer is not permission to send, and it must REFUSE
  // rather than throw: a TypeError escaping the dispatch path is something a
  // caller may catch and mistake for a transport failure, which is the one
  // reading that could justify a retry.
  if (typeof store?.getOrCreateLogicalCommunication !== 'function'
    || typeof store?.allocateAttempt !== 'function') {
    logger.error('queue_dispatch.store_unavailable', { queue_row_id });
    return {
      ok: false, sent: false, provider_invoked: false,
      stage: 'store', reason: 'logical_communication_store_unavailable',
    };
  }

  // ── 1. which action does this row schedule? ──────────────────────────────
  const identity = resolveQueueRowIdentity(queue_row);
  if (!identity.ok) {
    logger.warn('queue_dispatch.identity_refused', { queue_row_id, reason: identity.reason });
    return {
      ok: false, sent: false, provider_invoked: false,
      stage: 'identity', reason: identity.reason,
    };
  }

  // ── 2. resolve the logical communication ─────────────────────────────────
  let logical_communication_id = identity.bound ? identity.logical_communication_id : null;

  if (!identity.bound) {
    const key = buildLogicalCommunicationKey({
      communication_type: identity.communication_type,
      ...identity.anchors,
    });
    if (!key.ok) {
      return {
        ok: false, sent: false, provider_invoked: false,
        stage: 'identity', reason: key.reason,
      };
    }

    const resolved = await store.getOrCreateLogicalCommunication({
      logical_key: key.key,
      logical_key_version: LOGICAL_COMMUNICATION_KEY_VERSION,
      communication_type: identity.communication_type,
      lineage: identity.lineage,
    });
    if (!resolved.ok) {
      logger.warn('queue_dispatch.logical_unavailable', {
        queue_row_id, reason: resolved.reason, conflicting_fields: resolved.conflicting_fields,
      });
      return {
        ok: false, sent: false, provider_invoked: false,
        stage: 'identity', reason: resolved.reason,
      };
    }
    logical_communication_id = resolved.communication.id;

    // Bind the row so the next worker resolves the same action without
    // re-deriving it, and so the queue/logical relation is auditable.
    await store.bindQueueRow({ queue_row_id, logical_communication_id });
  }

  // ── 2b. MONETARY TERMS MAY NOT DRIFT UNDER A RETRY ───────────────────────
  //
  // A transport retry re-sends an ALREADY AUTHORISED message. If the row now
  // points at a different offer version than the communication it is bound to,
  // something upstream re-underwrote between attempts, and delivering it would
  // put terms in front of a seller that were never authorised under this
  // communication. Changed terms require a NEW offer version and therefore a
  // NEW domain action, which is a decision with a name -- not a side effect of
  // a delivery failure.
  //
  // Refuse loudly rather than silently repairing: a silent repair is how the
  // wrong number reaches a seller with a straight face.
  if (identity.bound && identity.monetary) {
    const bound_comm = await store.getLogicalCommunicationById(logical_communication_id);
    if (bound_comm?.ok) {
      const stored_version = clean(bound_comm.communication.seller_offer_version);
      const stored_offer = clean(bound_comm.communication.seller_offer_id);
      const row_version = clean(identity.monetary.seller_offer_version);
      const row_offer = clean(identity.monetary.seller_offer_id);
      if ((stored_version && stored_version !== row_version)
        || (stored_offer && stored_offer !== row_offer)) {
        logger.error('queue_dispatch.monetary_offer_mismatch', {
          queue_row_id,
          logical_communication_id,
          stored_offer_id: stored_offer, stored_offer_version: stored_version,
          row_offer_id: row_offer, row_offer_version: row_version,
        });
        return {
          ok: false, sent: false, provider_invoked: false,
          stage: 'monetary_authority',
          reason: 'monetary_communication_offer_mismatch',
          logical_communication_id,
        };
      }
    }
  }

  // ── 3. canonical seam ────────────────────────────────────────────────────
  // The raw provider payload is captured on the way past so the queue runner's
  // existing finalisation keeps working unchanged. It is telemetry for the
  // caller, never an input to any authority decision here.
  let raw_provider_result = null;
  // Captured from the per-attempt authority check below. sendProvider always
  // runs AFTER that check, so by the time transport asks, this holds the verdict
  // that actually authorised this attempt rather than an earlier, staler one.
  let canonical_authority_verdict = null;
  // The FINAL sender-continuity verdict of the attempt (owner P0, rc-8.5.21), returned to the caller
  // so a refusal becomes a visible hold bound to the thread's sender.
  let sender_continuity = null;
  // The final dispatch gate's verdict for the attempt, returned for audit.
  let final_gate = null;
  const sendProviderImpl = deps.sendProvider;
  const sendProvider = async (args) => {
    // Bind the scoped-canary transport authority to the communication the seam
    // just established. Binding happens HERE, once, from the seam's own values
    // rather than the caller's, so an authority cannot be pointed at a
    // different row or destination than the one it was issued for. Absent a
    // scoped-canary run this is null and transport behaves exactly as before.
    const transport_authority = bindScopedCanaryTransportAuthority(
      deps.scoped_canary_transport_authority,
      {
        logical_communication_id: args?.logical_communication_id,
        destination: args?.to,
        queue_row_id,
        canonical_authority: canonical_authority_verdict,
      }
    );
    const result = await sendProviderImpl({ ...args, transport_authority });
    raw_provider_result = result;
    return result;
  };

  const outcome = await executeSellerCommunicationAttempt(
    {
      communication_type: identity.bound ? null : identity.communication_type,
      anchors: identity.bound ? null : identity.anchors,
      lineage: identity.bound ? {} : identity.lineage,
      preresolved_logical_communication_id: logical_communication_id,
      queue_row_id,
      message: {
        to: message_fields.to,
        from: message_fields.from,
        body: message_fields.body,
      },
    },
    {
      store,
      sendProvider,
      // Defaulted, not required. Without a classifier the seam treats EVERY
      // failure as unknown and therefore ambiguous, which is the correct
      // fail-closed posture for a genuinely unrecognised outcome but would
      // permanently wedge a communication whose caller merely forgot to pass
      // one. Fail closed on unknown outcomes, not on unknown wiring.
      classifyProviderError: deps.classifyProviderError || classifyTextGridProviderError,
      now: deps.now || new Date().toISOString(),
      logger,
      // Re-evaluated per attempt: see the header note on STOP between retries.
      //
      // THE FINAL DISPATCH GATE (founder P0 2026-11-23). One shared gate, the
      // same one the manual bridge uses, immediately before attempt allocation
      // and the provider call: brake state now, row status, no automatic
      // reactivation, contact identity, claim proof, live suppression (fail
      // closed), archive / terminal / legal / repair / review / quarantine,
      // automation holds, campaign state, quiet hours, sender continuity.
      evaluateRuntimeAuthority: async () => {
        const gate = deps.finalDispatchGate || evaluateFinalDispatchGate;
        // Quiet hours are judged now, not with the verdict from when the row was picked up.
        const current = typeof deps.currentContactWindow === 'function' ? deps.currentContactWindow() : deps;
        const verdict = await gate(
          {
            path: 'queue',
            // The gate re-reads this row fresh by id (round 2) and checks the
            // claim token against the fresh lock_token AND the atomic claim's
            // verifier (queue_verify_dispatch_authorization).
            row: queue_row,
            to: message_fields.to,
            from: message_fields.from,
            thread_key: clean(queue_row.thread_key) || null,
            // The atomic claim's lock token: proof THIS worker owns the row.
            claim_token: clean(deps.claim_token || queue_row.lock_token) || null,
            contact_window: current.contact_window ?? null,
            in_session_reply: current.in_session_reply === true,
            operator_attended: deps.operator_attended === true,
            now: current.now,
          },
          {
            supabase: deps.supabase,
            ...(deps.finalGateReaders || {}),
            evaluateAuthority: async () => {
              const authority = await evaluateCanonicalSendAuthority({
                getSystemValue: deps.getSystemValue,
                action: 'queue_send',
                scopedCanary: deps.scoped_canary === true,
              });
              // Recorded, not re-derived. A denial leaves the previous value in place
              // only because the seam refuses the attempt outright on !ok, so no
              // provider call can follow a denial.
              canonical_authority_verdict = authority.ok ? authority : null;
              return authority;
            },
            // SENDER CONTINUITY — the FINAL authoritative check (owner P0, rc-8.5.21), on EVERY attempt
            // (a retry after a crash included), immediately before the attempt is allocated and the
            // provider is called: the number about to be used must be the thread's established sender,
            // read fresh, and that sender must still be able to send. Refused ⇒ no attempt, no provider
            // call; the runner holds the row visibly (never another number).
            checkSenderContinuity: async () => {
              const check = deps.finalSenderContinuityCheck || finalSenderContinuityCheck;
              let continuity;
              try {
                continuity = await check(queue_row, { from: message_fields.from }, {
                  supabase: deps.supabase,
                  getSystemValue: deps.getSystemValue,
                  now: deps.now,
                  ...(typeof deps.loadEstablishedSender === 'function' ? { loadEstablishedSender: deps.loadEstablishedSender } : {}),
                  ...(typeof deps.loadOutboundNumberByPhone === 'function' ? { loadOutboundNumberByPhone: deps.loadOutboundNumberByPhone } : {}),
                  ...(typeof deps.loadDispatchBlockedSenders === 'function' ? { loadDispatchBlockedSenders: deps.loadDispatchBlockedSenders } : {}),
                });
              } catch {
                continuity = { ok: false, reason: 'sender_continuity_unreadable', verdict: null };
              }
              sender_continuity = { ok: continuity?.ok === true, reason: continuity?.reason || null, sender_reason: continuity?.sender_reason || null, established_sender: continuity?.verdict?.established_sender || null, established_source: continuity?.verdict?.established_source || null };
              if (!continuity?.ok) {
                logger.warn('queue_dispatch.sender_continuity_refused', { queue_row_id, reason: continuity?.reason, sender_reason: continuity?.sender_reason || null });
                return { ok: false, reason: continuity?.reason || 'sender_continuity_unreadable' };
              }
              return { ok: true, reason: null };
            },
          }
        );
        final_gate = verdict;
        if (!verdict?.ok) {
          // The first refusal is the verdict. Sender continuity is checked last,
          // so when it is the ONLY refusal its own reason surfaces and the runner
          // still turns it into a visible hold bound to the thread's sender.
          const reason = verdict?.reason;
          logger.warn('queue_dispatch.final_gate_refused', { queue_row_id, reason, refusals: verdict?.refusals || [] });
          return { ok: false, reason: reason || 'final_dispatch_gate_refused' };
        }
        // CONTACT RESTRICTIONS — FINAL provider-submission check (rc-8.5.21 v3 P0-C), on EVERY attempt: a
        // STOP / precautionary hold / property denial / thread hold that landed after the runner's
        // send-time guard refuses the attempt here (fresh reads, fail closed: unreadable ⇒ refused).
        const restrictionCheck = deps.finalContactRestrictionCheck || (async (row) => (await import('@/lib/domain/queue/enqueue-contact-restrictions.js')).evaluateEnqueueContactRestrictions(row, { supabase: deps.supabase }));
        let restriction;
        try {
          restriction = await restrictionCheck(queue_row);
        } catch {
          restriction = { refused: true, reason: 'final_contact_restriction_unreadable' };
        }
        if (restriction?.refused) {
          logger.warn('queue_dispatch.contact_restriction_refused', { queue_row_id, reason: restriction.reason });
          return { ok: false, reason: restriction.reason || 'final_contact_restriction_refused' };
        }
        // The queue run that claimed this row must still hold the global run lock (a local check, last
        // so nothing slow follows it). Refused like any other pre-wire refusal: the row goes back to
        // the queue and no attempt is allocated.
        if (typeof deps.runLockStillHeld === 'function' && !deps.runLockStillHeld()) {
          logger.warn('queue_dispatch.run_lock_lost', { queue_row_id });
          return { ok: false, reason: 'queue_run_lock_lost' };
        }
        return { ok: true };
      },
      assertOutboundContent: async (message) => {
        const verdict = assertNoEmDash(message?.body);
        return verdict.ok ? { ok: true } : { ok: false, reason: verdict.reason };
      },
    }
  );

  return {
    ...outcome,
    raw_provider_result,
    ...(sender_continuity ? { sender_continuity } : {}),
    ...(final_gate ? { final_gate: { ok: final_gate.ok, reason: final_gate.reason || null, refusals: final_gate.refusals || [], gate_version: final_gate.gate_version || null } } : {}),
  };
}

export default dispatchSellerQueueRow;
