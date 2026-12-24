import { evaluateCanonicalSendAuthority } from "@/lib/domain/queue/canonical-send-authority.js";
import { HOLD_CAPABILITIES, holdOverrideOf, resolveAutomationHold } from "@/lib/domain/holds/automation-hold.js";
import {
  CAMPAIGN_PAUSED_REASON,
  evaluateCampaignDispatchAuthority,
} from "@/lib/domain/queue/campaign-execution-authority.js";
import { reconcileBuyerOutreachFromQueueRow } from "@/lib/domain/buyers/reconcile-buyer-outreach.js";
import {
  acquisitionQueueOperation,
  acquisitionRuntimeDisabled,
  getAcquisitionRuntimeControl,
} from "@/lib/domain/acquisition/acquisition-runtime-control.js";
import {
  buildQueueMessageEventMetadata,
  buildQueueSendFailedTriggerName,
} from "@/lib/domain/events/message-event-metadata.js";
import { logOutboundMessageEvent } from "@/lib/domain/events/log-outbound-message-event.js";
import {
  buildBaseSellerMessageEventFields,
  buildFailedMessageEventKey,
} from "@/lib/domain/events/seller-message-event.js";
import { updateBrainAfterSend } from "@/lib/domain/brain/update-brain-after-send.js";
import { updateMasterOwnerAfterSend } from "@/lib/domain/master-owners/update-master-owner-after-send.js";
import { info, warn } from "@/lib/logging/logger.js";
import {
  mapTextgridFailureBucket,
  normalizePhone,
  sendTextgridSMS,
} from "@/lib/providers/textgrid.js";
import { dispatchSellerQueueRow } from "@/lib/domain/communications/dispatch-seller-queue-row.js";
import { SENDER_CONTINUITY_REASONS, SENDER_CONTINUITY_UNREADABLE } from "@/lib/domain/delivery/sender-continuity.js";
import {
  buildDispatchRefusalBackoff,
  buildTerminalRefusalUpdate,
  resolveTerminalRefusalLimit,
  shouldTerminalizeRefusal,
  TERMINAL_REFUSAL_LIMIT_KEY,
  TERMINAL_REFUSAL_REASONS,
} from "@/lib/domain/queue/dispatch-refusal-backoff.js";
import { recordLaunchCriticalAlert } from "@/lib/domain/alerts/launch-critical-alerts.js";
import { classifyTextGridProviderError } from "@/lib/domain/messaging/textgrid-provider-error-classifier.js";
import { evaluateSmsHealthGuard } from "@/lib/domain/delivery/sms-health-guard.js";
import { loadPropertyGeography, loadMailingGeography, rowNeedsPropertyGeography } from "@/lib/domain/queue/recipient-timezone.js";
import {
  governanceApplies,
  governanceExcludedTemplateIds,
  indexGovernance,
} from "@/lib/domain/campaigns/template-governance.js";
import { emitAutomationEvent } from "@/lib/domain/automation/automation-events.js";
import {
  AUTOMATION_LOG_TAGS,
  logAutomationConsole,
} from "@/lib/domain/automation/automation-audit.js";
import {
  hasSupabaseConfig,
  supabase as defaultSupabase,
} from "@/lib/supabase/client.js";
import { getSystemValue, getSystemValueFresh } from "@/lib/system-control.js";
import { evaluateAiConversationRowGate, aiRowCancelPayload, loadNewerInboundsForRow } from "@/lib/domain/queue/ai-conversation-row-gate.js";
import { evaluateAgentMessageRowGate, agentMessageRowCancelPayload, readAgentMessageActivation } from "@/lib/domain/queue/agent-message-row-gate.js";
import { createFollowUpLifecycleDeps, evaluateFollowUpIntentRowGate, isLifecycleRow } from "@/lib/domain/followups/followup-lifecycle.js";
import { isVerifiedAiGeneratedRow, lookupAiGeneratedMessageByQueueKey, recordAiRowProviderOutcome } from "@/lib/domain/messages/ai-generated-message.js";
import { evaluateAgentTextRowGate, readAgentTextActivation, readLeadHolder, loadInboundsSince, loadOutboundsSince, agentTextRowCancelPayload } from "@/lib/domain/queue/agent-text-row-gate.js";
import { releaseCancelledAgentTextRow } from "@/lib/domain/outreach/agent-text-delivery.js";
import { evaluateAgentHeldTemplateRowGate } from "@/lib/domain/queue/agent-held-template-row-gate.js";
import { appliesBlankGreetingRule } from "@/lib/domain/messaging/transport-content-rules.js";
import { verifyDispatchAuthorization } from "@/lib/domain/queue/queue-atomic-claim.js";
import { buildScopedCanaryTransportAuthority } from "@/lib/domain/queue/scoped-canary-transport-authority.js";
import {
  claimSendQueueRow,
  evaluateContactWindow,
  evaluateDispatchWindow,
  finalizeSendQueueFailure,
  finalizeSendQueueSuccess,
  incrementTextgridNumberUsage,
  isBuyerDispositionSend,
  normalizeSendQueueRow,
  normalizeQueueRowId,
  releaseSkippedQueueRow,
  updateSendQueueRowWithLock,
  resolveQueueSellerFirstName,
  resolveQueueDestinationPhone,
  reserveFromPhoneNumber,
  selectAvailableTextgridNumber,
  writeOutboundFailureMessageEvent,
  writeOutboundSuccessMessageEvent,
} from "@/lib/supabase/sms-engine.js";
import { addSentryBreadcrumb } from "@/lib/monitoring/sentry.js";
import { captureSystemEvent } from "@/lib/analytics/posthog-server.js";
import { syncOfferRecord } from "@/lib/domain/offers/sync-offer-record.js";
import { sanitizeSmsTextValue } from "@/lib/sms/sanitize.js";
import { isManualInboxSend, isFreshManualInboxSend } from "@/lib/domain/queue/is-manual-inbox-send.js";
import {
  evaluateInSessionReply,
  loadConversationalReplyWindowMinutes,
  buildInSessionBypassMetadata,
} from "@/lib/domain/queue/conversational-reply-window.js";
import {
  isDeferredQueueRow,
  resolveDeferredQueueMessage,
} from "@/lib/domain/queue/resolve-deferred-queue-message.js";
import { evaluateAndBlockSendAtCompliance } from "@/lib/domain/queue/block-send-at-compliance.js";
import { evaluateTemplateAssetGuard } from "@/lib/domain/queue/template-asset-guard.js";
import { reselectTemplateForAsset, applyAssetReselection } from "@/lib/domain/queue/template-asset-reselection.js";
import { promoteFirstContactOnProviderAcceptance } from "@/lib/domain/lead-state/promote-first-contact-on-send.js";

const QUEUE_TABLE = "send_queue";

const TEXTGRID_NUMBER_FIELDS = {
  title: "title",
  status: "status",
  hard_pause: "hard-pause",
  pause_until: "pause-until",
};

function clean(value) {
  return String(value ?? "").trim();
}

function lower(value) {
  return clean(value).toLowerCase();
}

function asBoolean(value, fallback = false) {
  if (typeof value === "boolean") return value;
  const normalized = lower(value);
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return fallback;
}

function nowIso() {
  return new Date().toISOString();
}

function nowPodioDateTimeCentral(value = nowIso()) {
  const now = new Date(value);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(now);
  const get = (type) => parts.find((part) => part.type === type)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}:${get("second")}`;
}

function asPositiveInteger(value, fallback = null) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : fallback;
}

function asNonNegativeInteger(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : fallback;
}

function asArrayAppRef(value) {
  const parsed = asPositiveInteger(value, null);
  return parsed ? [parsed] : undefined;
}

function isPositiveCategory(value) {
  return [
    "yes",
    "true",
    "active",
    "enabled",
    "available",
    "on",
    "_ active",
    "_ warming up",
  ].includes(lower(value));
}

async function assertDispatchAuthorization(queue_row_id, lock_token, deps = {}) {
  if (!queue_row_id || !lock_token) {
    return { ok: false, reason: "missing_dispatch_claim_token" };
  }
  const verify =
    typeof deps.verifyDispatchAuthorization === "function"
      ? deps.verifyDispatchAuthorization
      : verifyDispatchAuthorization;
  const supabase = deps.supabase || deps.supabaseClient || defaultSupabase;
  return verify(queue_row_id, lock_token, { supabase });
}

function isNegativeCategory(value) {
  return [
    "no",
    "false",
    "inactive",
    "disabled",
    "retired",
    "blocked",
    "off",
    "_ paused",
    "_ flagged",
    "⚫ retired",
  ].includes(lower(value));
}

function getSupabase(deps = {}) {
  if (!deps.supabase && !deps.supabaseClient && !hasSupabaseConfig()) {
    throw new Error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY");
  }
  return deps.supabase || deps.supabaseClient || defaultSupabase;
}

function getPlainValue(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "object") return raw;
  if ("value" in raw) {
    const value = raw.value;
    if (value && typeof value === "object" && "text" in value) return value.text;
    if (value && typeof value === "object" && "item_id" in value) return value.item_id;
    return value;
  }
  if ("start" in raw) return raw.start;
  if ("text" in raw) return raw.text;
  if ("item_id" in raw) return raw.item_id;
  return raw;
}

function getRecordFieldValues(record = null, key = "") {
  if (!record || typeof record !== "object") return [];

  if (Object.prototype.hasOwnProperty.call(record, key)) {
    const direct = record[key];
    return Array.isArray(direct) ? direct : [direct];
  }

  const fields = Array.isArray(record.fields) ? record.fields : [];
  const matched = fields.find((field) => clean(field?.external_id) === clean(key));
  if (!matched) return [];
  return Array.isArray(matched.values) ? matched.values : [];
}

function getTextLike(record = null, key = "", fallback = null) {
  const values = getRecordFieldValues(record, key);
  if (!values.length) return fallback;
  const raw = getPlainValue(values[0]);
  return clean(raw) || fallback;
}

function getCategoryLike(record = null, key = "", fallback = null) {
  const values = getRecordFieldValues(record, key);
  if (!values.length) return fallback;
  const first = values[0];
  if (first?.value?.text) return clean(first.value.text) || fallback;
  const raw = getPlainValue(first);
  return clean(raw) || fallback;
}

function getDateLike(record = null, key = "", fallback = null) {
  const values = getRecordFieldValues(record, key);
  if (!values.length) return fallback;
  const raw = values[0]?.start ?? getPlainValue(values[0]);
  return clean(raw) || fallback;
}

function getNumberLike(record = null, key = "", fallback = null) {
  const values = getRecordFieldValues(record, key);
  if (!values.length) return fallback;
  const raw = Number(getPlainValue(values[0]));
  return Number.isFinite(raw) ? raw : fallback;
}

function getQueueRowId(queue_row = null) {
  return normalizeQueueRowId(
    queue_row?.queue_row_id ??
      queue_row?.id ??
      queue_row?.queue_item_id ??
      queue_row?.item_id,
    null
  );
}

function isSupabaseQueueRow(queue_row = null) {
  return Boolean(getQueueRowId(queue_row)) && !Array.isArray(queue_row?.fields);
}

function getQueueRowValue(queue_row = null, keys = [], fallback = null) {
  for (const key of keys) {
    if (queue_row && Object.prototype.hasOwnProperty.call(queue_row, key)) {
      const value = queue_row[key];
      if (value !== null && value !== undefined && clean(value) !== "") {
        return value;
      }
    }
  }

  for (const key of keys) {
    const text = getTextLike(queue_row, key, null);
    if (text !== null && text !== undefined && clean(text) !== "") {
      return text;
    }
  }

  return fallback;
}

function buildSafeQueueRowShape(queue_row = null) {
  return {
    keys:
      queue_row && typeof queue_row === "object" && !Array.isArray(queue_row)
        ? Object.keys(queue_row).sort()
        : [],
    row: {
      id: queue_row?.id ?? null,
      queue_row_id: queue_row?.queue_row_id ?? null,
      queue_item_id: queue_row?.queue_item_id ?? null,
      item_id: queue_row?.item_id ?? null,
      queue_key: queue_row?.queue_key ?? null,
      queue_id: queue_row?.queue_id ?? null,
      queue_status: queue_row?.queue_status ?? null,
      lock_token_present: Boolean(clean(queue_row?.lock_token)),
      has_message_body: Boolean(clean(queue_row?.message_body)),
      has_message_text: Boolean(clean(queue_row?.message_text)),
      has_to_phone_number: Boolean(clean(queue_row?.to_phone_number)),
      has_from_phone_number: Boolean(clean(queue_row?.from_phone_number)),
    },
  };
}

function logMissingQueueRowId(queue_row = null, context = "queue_row_id_required") {
  console.log("QUEUE ROW ID MISSING", {
    context,
    ...buildSafeQueueRowShape(queue_row),
  });
}

function getQueueRowRelationId(queue_row = null, keys = [], fallback = null) {
  for (const key of keys) {
    if (queue_row && Object.prototype.hasOwnProperty.call(queue_row, key)) {
      const value = asPositiveInteger(queue_row[key], null);
      if (value) return value;
    }
  }

  for (const key of keys) {
    const values = getRecordFieldValues(queue_row, key);
    if (!values.length) continue;
    const raw = values[0]?.value?.item_id ?? getPlainValue(values[0]);
    const parsed = asPositiveInteger(raw, null);
    if (parsed) return parsed;
  }

  return fallback;
}

function getConfirmedProviderMessageSid(send_result = {}) {
  return (
    clean(send_result?.sid) ||
    clean(send_result?.message_id) ||
    clean(send_result?.provider_message_id) ||
    null
  );
}

function pickMessageFields(queue_row = {}) {
  return {
    to: normalizePhone(
      getQueueRowValue(queue_row, [
        "to_phone_number",
        "to",
        "phone",
        "recipient_phone",
        "canonical_e164",
        "canonical-e164",
        "phone_hidden",
        "phone-hidden",
      ])
    ),
    from: clean(
      getQueueRowValue(queue_row, [
        "from_phone_number",
        "from",
        "selected_from_number",
        "outbound_number_phone",
      ])
    ),
    body: sanitizeSmsTextValue(
      getQueueRowValue(queue_row, [
        "message_body",
        "body",
        "message_text",
        "rendered_message_text",
      ])
    ),
  };
}

function toFailureResult(queue_row = null, error = null) {
  const queue_row_id = getQueueRowId(queue_row);
  return {
    ok: false,
    sent: false,
    queue_status: "failed",
    final_queue_status: "failed",
    reason: clean(error?.message) || "queue_processing_failed",
    failed_reason: clean(error?.message) || "queue_processing_failed",
    queue_row_id,
    queue_item_id: queue_row_id,
  };
}

function resolveQueueTemplateId(queue_row = null) {
  return clean(
    getQueueRowValue(queue_row, [
      "template_id",
      "selected_template_id",
      "template",
      "template-2",
    ]) ||
      queue_row?.metadata?.selected_template_id ||
      queue_row?.metadata?.template_id ||
      queue_row?.metadata?.template?.id ||
      queue_row?.metadata?.selected_template?.id
  );
}

function resolveQueueAutomationEventType(result = {}) {
  const final_status = lower(result.final_queue_status || result.queue_status || result.status);
  if (result.sent === true || final_status === "sent" || final_status === "delivered") {
    return "queue_item_sent";
  }
  if (
    result.ok === false &&
    !result.skipped &&
    !["cancelled", "blocked_by_health_guard", "duplicate_blocked"].includes(final_status)
  ) {
    return "queue_item_failed";
  }
  if (["failed", "failed_transport", "invalid_number", "carrier_blocked"].includes(final_status)) {
    return "queue_item_failed";
  }
  return null;
}

async function emitQueueAutomationEvent(queue_row = {}, result = {}, deps = {}) {
  const emitter = deps.emitAutomationEvent || emitAutomationEvent;
  const event_type = resolveQueueAutomationEventType(result);
  if (!event_type || typeof emitter !== "function") return null;

  const queue_row_id = getQueueRowId(queue_row) || result.queue_row_id || result.queue_item_id || null;
  const payload = {
    provider: "textgrid",
    queue_row_id,
    queue_item_id: queue_row_id,
    queue_key: clean(queue_row?.queue_key || queue_row?.queue_id) || null,
    queue_status: result.final_queue_status || result.queue_status || null,
    from_phone_number:
      clean(result.from_phone_number || queue_row?.from_phone_number || queue_row?.from) || null,
    to_phone_number:
      clean(result.to_phone_number || queue_row?.to_phone_number || queue_row?.to) || null,
    provider_message_sid:
      clean(result.provider_message_id || result.provider_message_sid || result.message_id) || null,
    failed_reason: clean(result.failed_reason || result.reason || result.error) || null,
    template_id: resolveQueueTemplateId(queue_row) || null,
    routing_tier: resolveQueueRoutingTier(queue_row) || null,
    raw_result: result,
  };

  try {
    return await emitter({
      event_type,
      source: "send_queue_processor",
      dedupe_key: `send-queue:${event_type}:${queue_row_id || "unknown"}:${payload.provider_message_sid || payload.queue_status || "unknown"}`,
      conversation_thread_id: clean(queue_row?.thread_key || queue_row?.canonical_thread_key) || null,
      property_id: clean(queue_row?.property_id) || null,
      prospect_id: clean(queue_row?.prospect_id) || null,
      master_owner_id: clean(queue_row?.master_owner_id || queue_row?.owner_id) || null,
      phone_number_id: clean(queue_row?.phone_number_id || queue_row?.phone_id) || null,
      queue_item_id: queue_row_id,
      payload,
    }, {
      supabaseClient: deps.supabaseClient || deps.supabase,
      logger: deps.logger,
    });
  } catch (error) {
    logAutomationConsole(AUTOMATION_LOG_TAGS.emit_failed_non_blocking, {
      source: "send_queue_processor",
      queue_row_id,
      event_type,
      error: error?.message || "automation_emit_failed",
    });
    warn("queue.automation_emit_failed", {
      queue_row_id,
      event_type,
      error: error?.message || "automation_emit_failed",
    });
    return null;
  }
}

function resolveQueueRoutingTier(queue_row = null) {
  return clean(
    queue_row?.routing_tier ||
      queue_row?.selected_textgrid_routing_tier ||
      queue_row?.metadata?.routing_tier ||
      queue_row?.metadata?.selected_sender_diagnostics?.routing_tier ||
      queue_row?.metadata?.candidate_snapshot?.routing_tier
  );
}

function isQueueFirstTouch(queue_row = null) {
  if (typeof queue_row?.is_first_touch === "boolean") return queue_row.is_first_touch;
  if (typeof queue_row?.metadata?.is_first_touch === "boolean") return queue_row.metadata.is_first_touch;
  const touch_number = asNonNegativeInteger(
    queue_row?.touch_number ??
      queue_row?.metadata?.touch_number ??
      queue_row?.metadata?.candidate_snapshot?.touch_number,
    0
  );
  return touch_number === 1;
}

async function loadSmsHealthGuardSystemControl(deps = {}) {
  const get_system_value =
    deps.getSystemValue || (hasSupabaseConfig() ? getSystemValue : async () => null);

  return {
    sms_blocked_sender_numbers: await get_system_value("sms_blocked_sender_numbers"),
    sms_blocked_template_ids: await get_system_value("sms_blocked_template_ids"),
    require_local_routing: await get_system_value("require_local_routing"),
    allow_regional_fallback_for_first_touch: await get_system_value("allow_regional_fallback_for_first_touch"),
  };
}

/**
 * TEMPLATE GOVERNANCE AT SEND TIME (rc-7.1 D8: "paused templates must never
 * send"). The governed-but-not-sendable template ids, read from
 * ownership_template_rotation_control (tens of rows) and cached per client for
 * a minute. Returns null when governance cannot be read and no earlier read is
 * cached: the caller then defers rows that could carry a governed template
 * instead of guessing they are allowed.
 */
const GOVERNANCE_CACHE_MS = 60_000;
const governance_cache = new WeakMap();

export async function loadGovernancePausedTemplateIds(deps = {}) {
  if (typeof deps.loadGovernancePausedTemplateIds === "function") {
    return deps.loadGovernancePausedTemplateIds();
  }
  let supabase = null;
  try {
    supabase = getSupabase(deps);
  } catch {
    return null;
  }
  const cached = governance_cache.get(supabase);
  if (cached && Date.now() - cached.at < GOVERNANCE_CACHE_MS) return cached.ids;
  try {
    const { data, error } = await supabase
      .from("ownership_template_rotation_control")
      .select("template_id,rotation_status,daily_cap,last_40d_total_sent");
    if (error) throw error;
    const ids = governanceExcludedTemplateIds(indexGovernance(Array.isArray(data) ? data : []));
    governance_cache.set(supabase, { at: Date.now(), ids });
    return ids;
  } catch (error) {
    warn("queue.template_governance_unreadable", { message: error?.message || String(error) });
    return cached?.ids || null;
  }
}

/** Could this row carry a governed (ownership-check) template? */
export function rowMayCarryGovernedTemplate(queue_row = {}) {
  if (!resolveQueueTemplateId(queue_row)) return false;
  const use_case = lower(
    queue_row.use_case_template ||
      queue_row.metadata?.template_use_case ||
      queue_row.metadata?.selected_use_case ||
      queue_row.metadata?.use_case ||
      ""
  );
  return !use_case || governanceApplies(use_case);
}

async function blockQueueRowBySmsHealthGuard(queue_row = {}, guard = {}, deps = {}) {
  const queue_row_id = getQueueRowId(queue_row);
  const now = deps.now || nowIso();
  const payload = {
    queue_status: "blocked_by_health_guard",
    guard_status: "blocked",
    guard_reason: guard.reason || "sms_health_guard_blocked",
    failed_reason: guard.reason || "sms_health_guard_blocked",
    is_locked: false,
    locked_at: null,
    lock_token: null,
    updated_at: now,
    metadata: {
      ...(queue_row.metadata ?? {}),
      skip_reason: guard.reason || "sms_health_guard_blocked",
      block_class: guard.block_class || null,
      sms_health_guard: guard,
      final_queue_status: "blocked_by_health_guard",
      blocked_by: "sms_health_guard",
      blocked_at: now,
      finalized_at: now,
    },
  };

  await updateQueueRow(queue_row_id, payload, deps);

  return {
    ok: true,
    skipped: true,
    sent: false,
    reason: guard.reason || "sms_health_guard_blocked",
    queue_status: "blocked_by_health_guard",
    final_queue_status: "blocked_by_health_guard",
    queue_row_id,
    queue_item_id: queue_row_id,
    diagnostics: guard.diagnostics || null,
  };
}

/**
 * The intended sender is no longer allowed to send (§55 sender authority).
 *
 * NOT a send failure: the provider was never contacted, so this must not consume
 * a retry or be classified as a transport fault. It is also not a silent
 * substitution — rotating to some other working number would put campaign
 * traffic on a sender the campaign never chose and the operator cannot see. The
 * row is parked with the exact reason so ops can see WHICH sender stopped it and
 * why, and it becomes sendable again when that sender does.
 *
 * `deferred` marks the transient case (fleet lookup unavailable) so it is
 * visibly distinct from a real ineligibility verdict.
 */
async function blockQueueRowByIneligibleSender(queue_row = {}, selection = {}, deps = {}) {
  const queue_row_id = getQueueRowId(queue_row);
  const now = deps.now || nowIso();
  const reason = selection.reason || "outbound_number_ineligible";
  const queue_status = selection.deferred
    ? "paused_sender_eligibility_unavailable"
    : "blocked_sender_ineligible";

  const payload = {
    queue_status,
    guard_status: "blocked",
    guard_reason: reason,
    failed_reason: reason,
    is_locked: false,
    locked_at: null,
    lock_token: null,
    updated_at: now,
    metadata: {
      ...(queue_row.metadata ?? {}),
      skip_reason: reason,
      final_queue_status: queue_status,
      blocked_by: "outbound_number_eligibility",
      blocked_at: now,
      sender_ineligible: {
        intended_from_phone_number: selection.from_phone_number || queue_row.from_phone_number || null,
        reason,
        deferred: Boolean(selection.deferred),
        terminal: Boolean(selection.terminal),
        evaluated_at: now,
        ...(selection.send_class ? { send_class: selection.send_class, send_class_basis: selection.send_class_basis || null } : {}),
      },
      // Sender Routing 2.0 hold context (market, pools checked, why each
      // failed). Only present when the gated policy parked the row.
      ...(selection.sender_routing ? { sender_route_hold: selection.sender_routing } : {}),
      // SENDER CONTINUITY (owner P0, rc-8.5.21): the row stays bound to the thread's established
      // sender; the hold is visible and is released only by releaseSenderContinuityHolds (which
      // revalidates the conversation first) or resolved by an audited operator reassignment.
      ...(selection.sender_continuity
        ? {
          sender_continuity_hold: {
            reason,
            sender_reason: selection.sender_reason || null,
            established_sender: selection.sender_continuity.established_sender || selection.established_sender || null,
            established_source: selection.sender_continuity.established_source || null,
            row_from_phone_number: queue_row.from_phone_number || null,
            stage: selection.continuity_stage || "dispatch_selection",
            held_at: now,
          },
        }
        : {}),
    },
  };

  await updateQueueRow(queue_row_id, payload, deps);

  warn("queue.sender_ineligible_blocked", {
    queue_row_id,
    queue_key: queue_row.queue_key || null,
    from: selection.from_phone_number || queue_row.from_phone_number || null,
    reason,
    deferred: Boolean(selection.deferred),
  });

  return {
    ok: true,
    skipped: true,
    sent: false,
    reason,
    queue_status,
    final_queue_status: queue_status,
    queue_row_id,
    queue_item_id: queue_row_id,
  };
}

async function updateQueueRow(queue_row_id, payload, deps = {}) {
  if (!queue_row_id) {
    throw new Error("missing_queue_row_id");
  }

  if (typeof deps.updateQueueRow === "function") {
    return deps.updateQueueRow(queue_row_id, payload);
  }

  if (typeof deps.updateItem === "function") {
    return deps.updateItem(queue_row_id, payload);
  }

  const { error } = await getSupabase(deps)
    .from(QUEUE_TABLE)
    .update(payload)
    .eq("id", queue_row_id);

  if (error) throw error;

  return {
    ok: true,
    id: queue_row_id,
    payload,
  };
}

export async function loadQueueRowById(queue_row_id, deps = {}) {
  const resolved_id = normalizeQueueRowId(queue_row_id, null);
  if (!resolved_id) return null;

  if (typeof deps.loadQueueRowById === "function") {
    return deps.loadQueueRowById(resolved_id);
  }

  const { data, error } = await getSupabase(deps)
    .from(QUEUE_TABLE)
    .select("*")
    .eq("id", resolved_id)
    .maybeSingle();

  if (error) throw error;

  if (!data) return null;

  return isSupabaseQueueRow(data) ? normalizeSendQueueRow(data) : data;
}

async function markQueueRowSending(queue_row = {}, deps = {}) {
  const queue_row_id = getQueueRowId(queue_row);
  const retry_count = asNonNegativeInteger(queue_row?.retry_count, 0);

  await updateQueueRow(
    queue_row_id,
    {
      queue_status: "sending",
      retry_count: retry_count + 1,
    },
    deps
  );

  return {
    ok: true,
    queue_row_id,
    retry_count: retry_count + 1,
  };
}

export async function failQueueItem(queue_row_or_id, error_or_options = {}, deps = {}) {
  const provided_queue_row =
    typeof queue_row_or_id === "object" && queue_row_or_id
      ? queue_row_or_id
      : { id: queue_row_or_id };
  const queue_row_id = getQueueRowId(provided_queue_row);
  const retry_count = asNonNegativeInteger(
    provided_queue_row?.retry_count ?? error_or_options?.retry_count,
    0
  );
  const failed_reason =
    typeof error_or_options === "string"
      ? error_or_options
      : clean(error_or_options?.failed_reason || error_or_options?.message);

  const failure_message = failed_reason || "queue_processing_failed";
  const lock_token = clean(
    deps.lock_token || provided_queue_row?.lock_token || error_or_options?.lock_token
  );

  if (queue_row_id && (isSupabaseQueueRow(provided_queue_row) || lock_token)) {
    const queue_row =
      isSupabaseQueueRow(provided_queue_row)
        ? normalizeSendQueueRow(provided_queue_row)
        : await loadQueueRowById(queue_row_id, deps);

    if (queue_row) {
      const failure_error =
        error_or_options instanceof Error
          ? error_or_options
          : new Error(failure_message);

      try {
        const failed_row = lock_token
          ? await finalizeSendQueueFailure(queue_row, lock_token, failure_error, {
              ...deps,
              now: deps.now || nowIso(),
            })
          : await updateQueueRow(
              queue_row_id,
              {
                queue_status: "failed",
                failed_reason: failure_message,
                retry_count,
                is_locked: false,
                locked_at: null,
                lock_token: null,
                updated_at: deps.now || nowIso(),
              },
              deps
            );

        try {
          await writeOutboundFailureMessageEvent(queue_row, failure_error, {
            ...deps,
            now: deps.now || nowIso(),
            send_result:
              typeof error_or_options === "object" ? error_or_options : null,
          });
        } catch (message_event_error) {
          warn("queue.failure_message_event_write_failed", {
            queue_row_id,
            message: message_event_error?.message || "Unknown message event error",
          });
        }

        return {
          ok: false,
          sent: false,
          queue_status: failed_row?.queue_status || "failed",
          final_queue_status: failed_row?.queue_status || "failed",
          failed_reason: failure_message,
          queue_row_id,
          queue_item_id: queue_row_id,
        };
      } catch (supabase_failure_error) {
        warn("queue.supabase_fail_update_failed", {
          queue_row_id,
          message: supabase_failure_error?.message || "Unknown queue failure update error",
        });
      }
    }
  }

  await updateQueueRow(
    queue_row_id,
    {
      queue_status: "failed",
      failed_reason: failure_message,
      retry_count,
    },
    deps
  );

  return {
    ok: false,
    sent: false,
    queue_status: "failed",
    final_queue_status: "failed",
    failed_reason: failure_message,
    queue_row_id,
    queue_item_id: queue_row_id,
  };
}

export function validateQueuedOutboundNumberItem(outbound_number_item = null, now = new Date()) {
  const status = getCategoryLike(outbound_number_item, TEXTGRID_NUMBER_FIELDS.status, null);
  const hard_pause = getCategoryLike(
    outbound_number_item,
    TEXTGRID_NUMBER_FIELDS.hard_pause,
    null
  );
  const pause_until = getDateLike(
    outbound_number_item,
    TEXTGRID_NUMBER_FIELDS.pause_until,
    null
  );
  const normalized_from = normalizePhone(
    getTextLike(outbound_number_item, "phone-number", "") ||
      getTextLike(outbound_number_item, TEXTGRID_NUMBER_FIELDS.title, "")
  );

  if (!outbound_number_item?.item_id) {
    return {
      ok: false,
      reason: "outbound_number_item_missing",
      normalized_from,
      status,
      hard_pause,
      pause_until,
    };
  }

  if (!normalized_from) {
    return {
      ok: false,
      reason: "outbound_number_phone_invalid",
      normalized_from,
      status,
      hard_pause,
      pause_until,
    };
  }

  if (status && isNegativeCategory(status)) {
    return {
      ok: false,
      reason: `outbound_number_inactive:${lower(status)}`,
      normalized_from,
      status,
      hard_pause,
      pause_until,
    };
  }

  if (hard_pause && isPositiveCategory(hard_pause)) {
    return {
      ok: false,
      reason: "outbound_number_hard_paused",
      normalized_from,
      status,
      hard_pause,
      pause_until,
    };
  }

  if (pause_until) {
    const pause_until_ts = new Date(pause_until).getTime();
    if (!Number.isNaN(pause_until_ts) && pause_until_ts > now.getTime()) {
      return {
        ok: false,
        reason: "outbound_number_paused_until",
        normalized_from,
        status,
        hard_pause,
        pause_until,
      };
    }
  }

  return {
    ok: true,
    reason: null,
    normalized_from,
    status,
    hard_pause,
    pause_until,
  };
}

export function buildFailedOutboundMessageEventFields({
  brain_item = null,
  conversation_item_id = null,
  queue_item_id,
  master_owner_id,
  prospect_id,
  property_id,
  market_id,
  phone_item_id,
  outbound_number_item_id,
  sms_agent_id = null,
  template_id,
  property_address = null,
  message_body,
  message_variant = null,
  latency_ms = null,
  selected_use_case = null,
  template_use_case = null,
  next_expected_stage = null,
  selected_variant_group = null,
  selected_tone = null,
  send_result = {},
  retry_count = 0,
  max_retries = 3,
  client_reference_id = null,
  prior_message_id = null,
  response_to_message_id = null,
} = {}) {
  const provider_message_id = getConfirmedProviderMessageSid(send_result);
  const ai_route = getCategoryLike(brain_item, "ai-route", null);
  const stage_before = getCategoryLike(brain_item, "conversation-stage", null);

  return buildBaseSellerMessageEventFields({
    message_event_key: buildFailedMessageEventKey({
      queue_item_id,
      client_reference_id,
      provider_message_id,
    }),
    provider_message_id,
    timestamp: nowPodioDateTimeCentral(),
    direction: "Outbound",
    type: "outbound",
    event_type: "Send Failure",
    message_body,
    delivery_status: "Failed",
    provider_delivery_status: send_result?.status || "failed",
    raw_carrier_status: String(send_result?.error_status || send_result?.status || ""),
    message_variant,
    latency_ms,
    property_address,
    ai_route,
    processed_by: "Queue Runner",
    source_app: "Send Queue",
    trigger_name:
      queue_item_id ? buildQueueSendFailedTriggerName(queue_item_id) : "queue-send-failed",
    failure_bucket: mapTextgridFailureBucket(send_result) || "Other",
    is_final_failure:
      asNonNegativeInteger(retry_count, 0) + 1 >= asNonNegativeInteger(max_retries, 3),
    prior_message_id,
    response_to_message_id,
    stage_before,
    stage_after: clean(next_expected_stage) || null,
    relationship_ids: {
      master_owner_id,
      prospect_id,
      property_id,
      market_id,
      phone_item_id,
      textgrid_number_item_id: outbound_number_item_id,
      sms_agent_id,
      conversation_item_id,
      template_id,
    },
    metadata: buildQueueMessageEventMetadata({
      queue_item_id,
      client_reference_id,
      provider_message_id,
      message_event_key: buildFailedMessageEventKey({
        queue_item_id,
        client_reference_id,
        provider_message_id,
      }),
      event_kind: "outbound_send_failed",
      message_variant,
      master_owner_id,
      prospect_id,
      property_id,
      market_id,
      phone_item_id,
      outbound_number_item_id,
      sms_agent_id,
      conversation_item_id,
      template_id,
      selected_use_case: clean(selected_use_case) || null,
      template_use_case: clean(template_use_case) || null,
      next_expected_stage: clean(next_expected_stage) || null,
      selected_variant_group: clean(selected_variant_group) || null,
      selected_tone: clean(selected_tone) || null,
    }),
  });
}

export async function finalizeSuccessfulQueueSend(
  {
    queue_row = null,
    queue_item_id = null,
    phone_item = null,
    phone_item_id = null,
    brain_id = null,
    brain_item = null,
    conversation_item_id = null,
    master_owner_id = null,
    prospect_id = null,
    property_id = null,
    market_id = null,
    outbound_number_item_id = null,
    sms_agent_id = null,
    property_address = null,
    template_id = null,
    message_body = "",
    message_variant = null,
    latency_ms = null,
    selected_use_case = null,
    template_use_case = null,
    next_expected_stage = null,
    selected_variant_group = null,
    selected_tone = null,
    send_result = {},
    current_total_messages_sent = 0,
    client_reference_id = null,
    now = nowIso(),
    prior_message_id = null,
    response_to_message_id = null,
  } = {},
  deps = {}
) {
  const resolved_queue_row_id = normalizeQueueRowId(
    queue_item_id || getQueueRowId(queue_row),
    null
  );
  const resolved_phone_item_id =
    asPositiveInteger(phone_item_id, null) ||
    getQueueRowRelationId(queue_row, ["phone_item_id", "phone_id"], null);
  const resolved_brain_id =
    asPositiveInteger(brain_id, null) ||
    asPositiveInteger(conversation_item_id, null) ||
    getQueueRowRelationId(queue_row, ["brain_id", "conversation_item_id"], null);
  const resolved_master_owner_id =
    asPositiveInteger(master_owner_id, null) ||
    getQueueRowRelationId(queue_row, ["master_owner_id"], null);
  const resolved_prospect_id =
    asPositiveInteger(prospect_id, null) ||
    getQueueRowRelationId(queue_row, ["prospect_id"], null);
  const resolved_property_id =
    asPositiveInteger(property_id, null) ||
    getQueueRowRelationId(queue_row, ["property_id"], null);
  const resolved_market_id =
    asPositiveInteger(market_id, null) ||
    getQueueRowRelationId(queue_row, ["market_id"], null);
  const resolved_outbound_number_item_id =
    asPositiveInteger(outbound_number_item_id, null) ||
    getQueueRowRelationId(queue_row, [
      "outbound_number_item_id",
      "textgrid_number_item_id",
      "from_number_item_id",
    ]);
  const resolved_template_id =
    asPositiveInteger(template_id, null) ||
    getQueueRowRelationId(queue_row, ["template_id", "selected_template_id"], null);
  const resolved_client_reference_id =
    clean(client_reference_id) ||
    clean(
      getQueueRowValue(queue_row, [
        "client_reference_id",
        "queue_id",
        "queue_id_2",
      ])
    ) ||
    (resolved_queue_row_id ? `queue-${resolved_queue_row_id}` : null);
  const provider_message_sid = getConfirmedProviderMessageSid(send_result);

  if (!provider_message_sid) {
    throw new Error("SEND FAILED - NO SID");
  }

  const queue_sent_update =
    deps.updateItem ||
    deps.updateQueueRow ||
    (async (item_id, payload) => updateQueueRow(item_id, payload, deps));
  const log_outbound_message_event =
    deps.logOutboundMessageEvent || logOutboundMessageEvent;
  const update_brain_after_send =
    deps.updateBrainAfterSend || updateBrainAfterSend;
  const update_master_owner_after_send =
    deps.updateMasterOwnerAfterSend || updateMasterOwnerAfterSend;

  const sent_at_central = nowPodioDateTimeCentral(now);
  const bookkeeping_errors = [];
  let outbound_event = null;

  info("queue.sent_at_timezone_conversion", {
    queue_item_id: resolved_queue_row_id,
    sent_at_utc: now,
    sent_at_central,
    timezone: "America/Chicago",
  });

  try {
    await queue_sent_update(resolved_queue_row_id, {
      queue_status: "sent",
      sent_at: now,
      provider_message_id: provider_message_sid,
    });
  } catch (error) {
    bookkeeping_errors.push(
      `queue_sent_update_failed:${error?.message || "unknown_error"}`
    );
  }

  try {
    outbound_event = await log_outbound_message_event({
      brain_item,
      conversation_item_id: resolved_brain_id,
      master_owner_id: resolved_master_owner_id,
      prospect_id: resolved_prospect_id,
      property_id: resolved_property_id,
      market_id: resolved_market_id,
      phone_item_id: resolved_phone_item_id,
      outbound_number_item_id: resolved_outbound_number_item_id,
      sms_agent_id,
      property_address,
      message_body,
      provider_message_id: provider_message_sid,
      queue_item_id: resolved_queue_row_id,
      client_reference_id: resolved_client_reference_id,
      template_id: resolved_template_id,
      message_variant,
      latency_ms,
      send_result,
      selected_use_case,
      template_use_case,
      next_expected_stage,
      selected_variant_group,
      selected_tone,
      prior_message_id,
      response_to_message_id,
      sent_at: sent_at_central,
    });
  } catch (error) {
    bookkeeping_errors.push(
      `outbound_event_log_failed:${error?.message || "unknown_error"}`
    );
  }

  try {
    await update_brain_after_send({
      brain_id: resolved_brain_id,
      phone_item_id: resolved_phone_item_id,
      message_body,
      template_id: resolved_template_id,
      current_total_messages_sent,
      now,
      master_owner_id: resolved_master_owner_id,
      prospect_id: resolved_prospect_id,
      property_id: resolved_property_id,
      sms_agent_id,
      message_event_id: outbound_event?.item_id || null,
    });
  } catch (error) {
    bookkeeping_errors.push(
      `brain_update_after_send_failed:${error?.message || "unknown_error"}`
    );
  }

  try {
    if (resolved_master_owner_id) {
      await update_master_owner_after_send({
        master_owner_id: resolved_master_owner_id,
        sent_at: now,
        selected_use_case,
      });
    }
  } catch (error) {
    bookkeeping_errors.push(
      `master_owner_update_after_send_failed:${error?.message || "unknown_error"}`
    );
  }

  return {
    ok: bookkeeping_errors.length === 0,
    partial: bookkeeping_errors.length > 0,
    sent: true,
    queue_item_id: resolved_queue_row_id,
    queue_row_id: resolved_queue_row_id,
    queue_status: "sent",
    provider_message_id: provider_message_sid,
    message_id: provider_message_sid,
    sid: provider_message_sid,
    bookkeeping_errors,
    outbound_event,
    phone_item,
  };
}

async function processLegacyQueueItem(resolved_queue_row, deps = {}) {
  const queue_row_id = getQueueRowId(resolved_queue_row);

  // ── §11 HARD FENCE: the Podio-shaped path may not reach a seller ─────────
  //
  // This path predates the Supabase queue and reaches the provider directly,
  // so it is a seller-visible bypass of canonical dispatch. It cannot be
  // converged, because a Podio item carries none of the durable anchors an
  // lck_v1 identity requires, and Podio is dead in production
  // (podio_business_writes is permanently false, and this function has zero
  // production callers).
  //
  // Deriving an identity for it would mean inventing one. Fencing is the
  // honest option: if a legacy-shaped row ever appears again, it stops here
  // instead of quietly becoming the one send nobody can account for.
  warn("queue.legacy_path_fenced", {
    queue_row_id,
    reason: "legacy_podio_path_fenced_by_s11",
  });
  return {
    ok: true,
    skipped: true,
    sent: false,
    reason: "legacy_podio_path_fenced_by_s11",
    queue_row_id,
    queue_item_id: queue_row_id,
  };
}

/** Retained only so the pre-fence body is still reviewable in one place. */
async function processLegacyQueueItemUnreachable(resolved_queue_row, deps = {}) {
  const queue_row_id = getQueueRowId(resolved_queue_row);
  const retry_count = asNonNegativeInteger(resolved_queue_row?.retry_count, 0);
  const message_fields = pickMessageFields(resolved_queue_row);
  const started_at = Date.now();
  const send_textgrid_sms = deps.sendTextgridSMS || sendTextgridSMS;

  if (!queue_row_id) {
    logMissingQueueRowId(resolved_queue_row, "processLegacyQueueItem");
    return {
      ok: false,
      sent: false,
      reason: "missing_queue_row_id",
    };
  }

  if (!message_fields.to) {
    try {
      await failQueueItem(
        {
          ...resolved_queue_row,
          retry_count: retry_count + 1,
        },
        {
          failed_reason: "invalid_phone_number",
          retry_count: retry_count + 1,
        },
        deps
      );
    } catch (update_error) {
      warn("queue.send.invalid_phone_fail_update_failed", {
        queue_row_id,
        message: update_error?.message || "Unknown queue failure update error",
      });
    }

    return {
      ok: false,
      sent: false,
      queue_status: "failed",
      reason: "invalid_phone_number",
      failed_reason: "invalid_phone_number",
      queue_row_id,
      queue_item_id: queue_row_id,
    };
  }

  try {
    await markQueueRowSending(resolved_queue_row, deps);

    const legacy_lock_token =
      clean(deps.claimedLockToken || resolved_queue_row?.lock_token) || null;
    const dispatch_auth = await assertDispatchAuthorization(
      queue_row_id,
      legacy_lock_token,
      deps
    );
    if (!dispatch_auth.ok) {
      warn("queue.dispatch_authorization_denied", {
        queue_row_id,
        reason: dispatch_auth.reason,
        path: "processLegacyQueueItem",
      });
      return {
        ok: false,
        sent: false,
        skipped: true,
        reason: dispatch_auth.reason || "dispatch_authorization_denied",
        queue_row_id,
        queue_item_id: queue_row_id,
      };
    }

    const compliance_block = await evaluateAndBlockSendAtCompliance(resolved_queue_row, {
      ...deps,
      supabase: getSupabase(deps),
      claimedLockToken: legacy_lock_token,
      now: deps.now || new Date().toISOString(),
    });
    if (compliance_block.blocked) {
      return compliance_block.result;
    }

    console.log("ABOUT TO SEND MESSAGE");
    console.log("SENDING SMS", {
      to: message_fields.to,
      from: message_fields.from,
    });

    const send_result = await send_textgrid_sms({
      to: message_fields.to,
      from: message_fields.from,
      body: message_fields.body,
    });

    console.log("TEXTGRID RAW RESPONSE", send_result?.raw ?? null);
    console.log("SEND RESULT", send_result);
    console.log("MESSAGE SEND COMPLETE");

    const provider_message_sid = getConfirmedProviderMessageSid(send_result);
    if (!provider_message_sid) {
      // Ambiguous accept: the provider may have taken the message even though
      // no SID came back — a retry risks a DUPLICATE seller SMS. The marker
      // routes the failure classifier to a terminal manual-review disposition
      // instead of the 5-minute retry loop.
      const ambiguous_error = new Error("SEND FAILED - NO SID");
      ambiguous_error.no_sid_ambiguous_send = true;
      ambiguous_error.retryable = false;
      throw ambiguous_error;
    }

    const finalized = await finalizeSuccessfulQueueSend(
      {
        queue_row: resolved_queue_row,
        queue_item_id: queue_row_id,
        phone_item_id: getQueueRowRelationId(resolved_queue_row, [
          "phone_item_id",
          "phone_id",
        ]),
        brain_id: getQueueRowRelationId(resolved_queue_row, [
          "brain_id",
          "conversation_item_id",
        ]),
        conversation_item_id: getQueueRowRelationId(resolved_queue_row, [
          "conversation_item_id",
          "brain_id",
        ]),
        master_owner_id: getQueueRowRelationId(resolved_queue_row, ["master_owner_id"]),
        prospect_id: getQueueRowRelationId(resolved_queue_row, ["prospect_id"]),
        property_id: getQueueRowRelationId(resolved_queue_row, ["property_id"]),
        market_id: getQueueRowRelationId(resolved_queue_row, ["market_id"]),
        outbound_number_item_id: getQueueRowRelationId(resolved_queue_row, [
          "outbound_number_item_id",
          "textgrid_number_item_id",
          "from_number_item_id",
        ]),
        sms_agent_id: getQueueRowRelationId(resolved_queue_row, ["sms_agent_id"]),
        property_address: clean(
          getQueueRowValue(resolved_queue_row, ["property_address"])
        ) || null,
        template_id: getQueueRowRelationId(resolved_queue_row, [
          "template_id",
          "selected_template_id",
        ]),
        message_body: message_fields.body,
        message_variant: getQueueRowValue(
          resolved_queue_row,
          ["message_variant"],
          null
        ),
        latency_ms: Date.now() - started_at,
        selected_use_case: clean(
          getQueueRowValue(resolved_queue_row, ["selected_use_case"])
        ) || null,
        template_use_case: clean(
          getQueueRowValue(resolved_queue_row, ["template_use_case"])
        ) || null,
        next_expected_stage: clean(
          getQueueRowValue(resolved_queue_row, ["next_expected_stage"])
        ) || null,
        selected_variant_group: clean(
          getQueueRowValue(resolved_queue_row, ["selected_variant_group"])
        ) || null,
        selected_tone: clean(
          getQueueRowValue(resolved_queue_row, ["selected_tone"])
        ) || null,
        send_result,
        current_total_messages_sent: asNonNegativeInteger(
          getQueueRowValue(resolved_queue_row, [
            "current_total_messages_sent",
            "total_messages_sent",
          ]),
          0
        ),
        client_reference_id:
          clean(
            getQueueRowValue(resolved_queue_row, [
              "client_reference_id",
              "queue_id",
              "queue_id_2",
            ])
          ) || `queue-${queue_row_id}`,
        now: nowIso(),
        prior_message_id: clean(
          getQueueRowValue(resolved_queue_row, ["prior_message_id"])
        ) || null,
        response_to_message_id: clean(
          getQueueRowValue(resolved_queue_row, ["response_to_message_id"])
        ) || null,
      },
      deps
    );

    return {
      ...finalized,
      ok: finalized.ok !== false,
      sent: true,
      queue_status: "sent",
      queue_row_id,
      queue_item_id: queue_row_id,
      provider_message_id: provider_message_sid,
      message_id: provider_message_sid,
      sid: provider_message_sid,
    };
  } catch (error) {
    console.log("TEXTGRID RAW RESPONSE", error?.data || error?.raw_text || null);
    console.log("SEND ERROR:", error?.message || "Unknown error");

    try {
      await failQueueItem(
        {
          ...resolved_queue_row,
          retry_count: retry_count + 1,
        },
        {
          failed_reason: error?.message || "queue_processing_failed",
          retry_count: retry_count + 1,
        },
        deps
      );
    } catch (update_error) {
      warn("queue.send.fail_update_failed", {
        queue_row_id,
        message: update_error?.message || "Unknown queue failure update error",
      });
    }

    return toFailureResult(resolved_queue_row, error);
  }
}

/**
 * The error a send without a message SID ends in, from the seam's own verdict.
 * Pure, so the row classification can be tested against real dispatch results.
 */
export function noSidErrorFrom(dispatch = {}) {
  const local_refusal = dispatch.reason === "local_refusal_before_request";

  /**
   * VERDICT PRECEDENCE: THE SEAM'S DELIVERY POSSIBILITY OUTRANKS A MISSING SID.
   *
   * A missing SID is not one fact, it is four, and they are not
   * interchangeable:
   *
   *   the request never left the process        -> definitely_not_sent
   *   the provider answered and REJECTED it     -> definitely_not_sent
   *   the provider answered unparseably         -> may_have_been_sent
   *   the request started and nothing came back -> may_have_been_sent
   *
   * Treating "no SID" as ambiguity collapsed all four into the worst one.
   * That is how the 2026-09-17 attempt — an HTTP 400 the seam had already
   * classified `failed_terminal / definitely_not_sent` — ended up recorded
   * as possibly-delivered, barring a legitimate recipient on the strength
   * of a record we knew to be wrong.
   *
   * `delivery_possibility` is the seam's own structured conclusion, reached
   * from the provider's actual response. It is the authority here. The SID
   * is only consulted when the seam reached no conclusion at all, where
   * failing closed to ambiguous remains exactly right.
   */
  const seam_possibility = clean(dispatch.delivery_possibility);
  const seam_says_not_sent = seam_possibility === "definitely_not_sent";
  const seam_reached_a_conclusion = Boolean(seam_possibility) && seam_possibility !== "unknown";

  // The carrier's own opt-out verdict. The seam knew it (the attempt row says
  // 21610 / recipient_opted_out) and this branch dropped it, so from
  // 2026-09-09 no opted-out number reached the stop list. Only this one code
  // is carried: it is an answer about the person, every other code keeps
  // the classification it had.
  const carrier_opted_out =
    !local_refusal && seam_says_not_sent && clean(dispatch.provider_error_code) === "21610";

  const ambiguous_error = new Error(
    local_refusal
      ? "SEND REFUSED BEFORE REQUEST"
      : seam_says_not_sent
        ? carrier_opted_out
          ? "SEND REJECTED BY PROVIDER - NO SID (21610 recipient opted out)"
          : "SEND REJECTED BY PROVIDER - NO SID"
        : "SEND FAILED - NO SID"
  );
  // Ambiguous ONLY when the provider was reachable AND the seam could not
  // establish that the message failed to go out.
  ambiguous_error.no_sid_ambiguous_send =
    !local_refusal && !(seam_reached_a_conclusion && seam_says_not_sent);

  /**
   * Structured evidence, persisted rather than discarded. These are the
   * columns that already existed on the attempt row and were never written,
   * which is why the first canary had to be diagnosed by reading source.
   */
  ambiguous_error.provider_http_status = dispatch.http_status ?? null;
  if (carrier_opted_out) ambiguous_error.provider_code = "21610";
  ambiguous_error.provider_outcome_class = clean(dispatch.outcome_class) || null;
  ambiguous_error.transport_phase = clean(dispatch.transport_phase) || null;
  ambiguous_error.seam_delivery_possibility = seam_possibility || null;
  ambiguous_error.local_refusal = local_refusal;
  ambiguous_error.local_refusal_reason = local_refusal ? dispatch.reason : null;
  ambiguous_error.retryable = false;
  // Evidence for the operator, never an input to any authority decision.
  ambiguous_error.dispatch_reason = dispatch.reason || null;
  ambiguous_error.delivery_possibility = dispatch.delivery_possibility || null;
  ambiguous_error.logical_communication_id = dispatch.logical_communication_id || null;
  ambiguous_error.attempt_id = dispatch.attempt_id || null;
  return ambiguous_error;
}

async function processSupabaseQueueItem(resolved_queue_row, deps = {}) {
  const send_textgrid_sms = deps.sendTextgridSMS || sendTextgridSMS;
  const evaluate_contact_window = deps.evaluateContactWindow || evaluateContactWindow;
  const started_at = Date.now();
  const now = deps.now || nowIso();
  let queue_row = normalizeSendQueueRow(resolved_queue_row);
  const queue_row_id = getQueueRowId(queue_row);
  const manual_inbox_send = isManualInboxSend(queue_row);
  // Quiet-hours exemption requires FRESHNESS, not just manual origin. See
  // isFreshManualInboxSend: a bulk follow-up scheduled nine hours ago is a
  // backlog item, not "the operator meant now", and must respect the contact
  // window like anything else.
  const fresh_manual_inbox_send = isFreshManualInboxSend(queue_row, now);
  // OWNER 2026-10-10: a reply to a seller who just texted us is IN SESSION —
  // it answers a specific inbound, was queued within
  // conversational_reply_window_minutes (default 30) of it, the session is
  // still open, and it is not a follow-up / nurture / campaign touch — and it
  // crosses the contact window. Anything else (incl. a reply queued late or
  // left in a paused queue) respects the window. Only the window is lifted:
  // compliance / suppression / template governance below still run.
  const conversational_reply_window_minutes = await loadConversationalReplyWindowMinutes({
    getSystemValue: deps.getSystemValue || (hasSupabaseConfig() ? getSystemValue : null),
  });
  const in_session_reply = evaluateInSessionReply(queue_row, {
    now,
    window_minutes: conversational_reply_window_minutes,
  });
  let lock_token = clean(deps.claimedLockToken || queue_row?.lock_token) || null;
  let authorization_consumed_at = null;

  const acquisition_operation = acquisitionQueueOperation(queue_row);
  if (acquisition_operation) {
    const runtime = await getAcquisitionRuntimeControl(acquisition_operation, deps);
    if (!runtime.enabled) {
      const disabled = acquisitionRuntimeDisabled(runtime);
      return {
        ...disabled,
        sent: false,
        queue_row_id,
        queue_item_id: queue_row_id,
      };
    }
  }

  if (!queue_row_id) {
    logMissingQueueRowId(queue_row, "processSupabaseQueueItem");
    return {
      ok: false,
      sent: false,
      reason: "missing_queue_row_id",
    };
  }

  if (
    asBoolean(queue_row.metadata?.no_send, false) ||
    asBoolean(queue_row.metadata?.proof_no_send, false) ||
    lower(queue_row.metadata?.proof_mode) === "no_send" ||
    queue_row.sms_eligible === false ||
    queue_row.routing_allowed === false
  ) {
    return {
      ok: true,
      skipped: true,
      sent: false,
      reason: asBoolean(queue_row.metadata?.no_send, false) ? "no_send_queue_row" : "queue_row_not_sendable",
      queue_status: queue_row.queue_status,
      final_queue_status: queue_row.queue_status,
      queue_row_id,
      queue_item_id: queue_row_id,
    };
  }

  try {
    if (!lock_token) {
      const claim = await claimSendQueueRow(queue_row, {
        ...deps,
        now,
      });

      if (!claim?.claimed) {
        return {
          ok: true,
          skipped: true,
          reason: claim?.reason || "queue_item_claim_conflict",
          queue_status: queue_row.queue_status,
          queue_row_id,
          queue_item_id: queue_row_id,
        };
      }

      queue_row = normalizeSendQueueRow(claim.row || queue_row);
      lock_token = claim.lock_token || lock_token;
      // Only the claim transaction produces this. It is the proof that THIS
      // execution spent the scoped-canary authorization, and without it no
      // transport authority can be built at all.
      authorization_consumed_at = clean(claim.authorization_consumed_at) || null;
    }

    // ── Debug queue key cancellation: never send to TextGrid ─────────────
    const queue_key_for_debug = clean(queue_row?.queue_key || queue_row?.queue_id || "");
    if (clean(queue_key_for_debug).startsWith("debug:")) {
      const now = deps.now || nowIso();

      const cancelled_payload = {
        queue_status: "cancelled",
        is_locked: false,
        locked_at: null,
        lock_token: null,
        updated_at: now,
        metadata: {
          ...(queue_row.metadata ?? {}),
          skip_reason: "debug_queue_key_ignored",
          final_queue_status: "cancelled",
          cancelled_by: "queue_runner_debug_key",
          cancelled_at: now,
        },
      };

      // Use the existing updateQueueRow helper so test harnesses can DI updateQueueRow.
      await updateQueueRow(queue_row_id, cancelled_payload, deps);

      info("queue.run_debug_queue_ignored", {
        queue_row_id,
        queue_key: queue_key_for_debug,
        message_type: queue_row.message_type || null,
        use_case_template: queue_row.use_case_template || null,
      });

      return {
        ok: true,
        skipped: true,
        reason: "debug_queue_key_ignored",
        queue_status: "cancelled",
        final_queue_status: "cancelled",
        queue_row_id,
        queue_item_id: queue_row_id,
      };
    }

    // rc-7.1 D10: place the recipient from the property when the row cannot.
    let property_geography = null;
    if (!deps.evaluateContactWindow && rowNeedsPropertyGeography(queue_row)) {
      try {
        const geography = await (deps.loadPropertyGeography || loadPropertyGeography)(getSupabase(deps), [queue_row.property_id]);
        property_geography = geography.get(clean(queue_row.property_id)) || null;
      } catch (geography_error) {
        warn("queue.property_geography_unavailable", { queue_row_id, message: geography_error?.message || String(geography_error) });
      }
    }
    // rc-8.5.21 RUN-06: the owner's MAILING state (recipient evidence), the same evidence the
    // recipient-window scheduler plans with; a failed read is absent evidence, as at plan time
    let mailing_geography = null;
    if (!deps.evaluateContactWindow && clean(queue_row.property_id)) {
      try {
        const mailing = await (deps.loadMailingGeography || loadMailingGeography)(getSupabase(deps), [queue_row.property_id]);
        mailing_geography = mailing.get(clean(queue_row.property_id)) || null;
      } catch (mailing_error) {
        warn("queue.mailing_geography_unavailable", { queue_row_id, message: mailing_error?.message || String(mailing_error) });
      }
    }

    // ── 8.5.16 R3: AI conversation rows only (source 'ai_conversation'); no-op for every other row ──
    // Kill switch system_control[ai_conversation_send_enabled] off ⇒ cancel; recipient-local
    // window closed or zone unknown ⇒ defer (no in-session bypass for AI rows).
    const ai_gate = await evaluateAiConversationRowGate(queue_row, {
      readSwitch: deps.readAiConversationSwitch || (hasSupabaseConfig() ? getSystemValueFresh : async () => null),
      loadRecord: deps.loadAiGeneratedMessage || ((queue_key) => lookupAiGeneratedMessageByQueueKey(getSupabase(deps), queue_key)),
      loadNewerInbounds: deps.loadNewerInbounds || ((r) => loadNewerInboundsForRow(getSupabase(deps), r)),
      // link #32: LeadCommand's own AI reply stands down on a lead an agent holds
      readLeadHolder: deps.readAgentLeadHolder || (deps.supabase || deps.supabaseClient || hasSupabaseConfig() ? ((thread_key) => readLeadHolder(getSupabase(deps), thread_key, { strict: false })) : null),
      now,
      propertyGeography: property_geography,
      windowMinutes: conversational_reply_window_minutes,
    });
    if (ai_gate.applies && ai_gate.action !== "proceed") {
      if (ai_gate.action === "cancel") {
        await updateQueueRow(queue_row_id, aiRowCancelPayload(queue_row, { now, reason: ai_gate.reason }), deps);
      } else {
        await releaseSkippedQueueRow(queue_row, lock_token, ai_gate.reason, { ...deps, now });
      }
      return {
        ok: false,
        skipped: true,
        sent: false,
        reason: ai_gate.reason,
        queue_status: ai_gate.action === "cancel" ? "cancelled" : queue_row.queue_status,
        final_queue_status: ai_gate.action === "cancel" ? "cancelled" : queue_row.queue_status,
        queue_row_id,
        queue_item_id: queue_row_id,
      };
    }

    // ── link #32: ONE VOICE on an agent-held lead — an automated TEMPLATE row (campaign / template follow-up / auto-reply)
    // for a lead an Agntei employee holds is cancelled; an operator's manual send and the AI rows are untouched ──
    const held_gate = await evaluateAgentHeldTemplateRowGate(queue_row, {
      readHolder: deps.readAgentLeadHolder || (deps.supabase || deps.supabaseClient || hasSupabaseConfig() ? ((thread_key) => readLeadHolder(getSupabase(deps), thread_key, { strict: false })) : null),
    });
    if (held_gate.applies && held_gate.action !== "proceed") {
      if (held_gate.action === "cancel") {
        await updateQueueRow(queue_row_id, agentTextRowCancelPayload(queue_row, { now, reason: held_gate.reason, by: 'agent_held_template_gate' }), deps);
      } else {
        await releaseSkippedQueueRow(queue_row, lock_token, held_gate.reason, { ...deps, now });
      }
      return {
        ok: false,
        skipped: true,
        sent: false,
        reason: held_gate.reason,
        queue_status: held_gate.action === "cancel" ? "cancelled" : queue_row.queue_status,
        final_queue_status: held_gate.action === "cancel" ? "cancelled" : queue_row.queue_status,
        queue_row_id,
        queue_item_id: queue_row_id,
      };
    }

    // ── link #32: AGENT-COMPOSED TEXT rows only (metadata.agent_text_intent_id); no-op for every other row ──
    // Its OWN gate (the AI reply gate above skips these rows): both emergency stops + ai_agent_text_enabled, the body =
    // its immutable agent_text ledger record, the author still holds the lead, holds, staleness, the window. Every
    // later gate still runs.
    const agent_text_gate = await evaluateAgentTextRowGate(queue_row, {
      readActivation: deps.readAgentTextActivation || (() => readAgentTextActivation(getSupabase(deps))),
      loadRecord: deps.loadAiGeneratedMessage || ((queue_key) => lookupAiGeneratedMessageByQueueKey(getSupabase(deps), queue_key)),
      readHolder: deps.readAgentLeadHolder || ((thread_key) => readLeadHolder(getSupabase(deps), thread_key)),
      loadInbounds: deps.loadAgentTextInbounds || ((thread_key, since) => loadInboundsSince(getSupabase(deps), thread_key, since)),
      loadOutbounds: deps.loadAgentTextOutbounds || ((thread_key, since) => loadOutboundsSince(getSupabase(deps), thread_key, since)),
      readLeadArchive: deps.readLeadArchive || ((thread_key) => readLeadArchiveState(getSupabase(deps), thread_key)),
      now,
    });
    if (agent_text_gate.applies && agent_text_gate.action !== "proceed") {
      if (agent_text_gate.action === "cancel") {
        await updateQueueRow(queue_row_id, agentTextRowCancelPayload(queue_row, { now, reason: agent_text_gate.reason, next_permitted_at: agent_text_gate.next_permitted_at || null }), deps);
        // nothing reached a provider: the answer's reservation (inbound_reply + day slots) is released so the agent may
        // answer again (ops report REPLY-ROUTING-1223 L3), unless its inbound was answered by another row since
        // (INBOUND_ANSWERED_ELSEWHERE: left). The writer re-reads the row FRESH under a lock and refuses on any provider
        // evidence, a live claim or a row that is not terminal (e.g. the cancel above was not written). Never throws.
        await Promise.resolve().then(() => (deps.releaseCancelledAgentTextRow || releaseCancelledAgentTextRow)(getSupabase(deps), { row: queue_row, reason: `row_gate_${agent_text_gate.reason}` })).catch(() => null);
      } else {
        await releaseSkippedQueueRow(queue_row, lock_token, agent_text_gate.reason, { ...deps, now });
      }
      return {
        ok: false,
        skipped: true,
        sent: false,
        reason: agent_text_gate.reason,
        queue_status: agent_text_gate.action === "cancel" ? "cancelled" : queue_row.queue_status,
        final_queue_status: agent_text_gate.action === "cancel" ? "cancelled" : queue_row.queue_status,
        queue_row_id,
        queue_item_id: queue_row_id,
      };
    }
    // the exact, verified text of an agent (the transport's 'agent_text' content profile applies to it below)
    const agent_text_send = agent_text_gate.applies === true && agent_text_gate.action === "proceed" && isVerifiedAiGeneratedRow(queue_row);

    // ── link #32: AGENT-INITIATED message rows only (metadata.agent_message_intent_id); no-op for every other row ──
    // Both emergency stops, the AI-reply certification gate and the agent-message switch re-read at dispatch:
    // off ⇒ cancel (nothing was sent); unreadable ⇒ defer. Every later gate still runs.
    const agent_gate = await evaluateAgentMessageRowGate(queue_row, {
      readActivation: deps.readAgentMessageActivation || (() => readAgentMessageActivation(getSupabase(deps))),
    });
    if (agent_gate.applies && agent_gate.action !== "proceed") {
      if (agent_gate.action === "cancel") {
        await updateQueueRow(queue_row_id, agentMessageRowCancelPayload(queue_row, { now, reason: agent_gate.reason }), deps);
      } else {
        await releaseSkippedQueueRow(queue_row, lock_token, agent_gate.reason, { ...deps, now });
      }
      return {
        ok: false,
        skipped: true,
        sent: false,
        reason: agent_gate.reason,
        queue_status: agent_gate.action === "cancel" ? "cancelled" : queue_row.queue_status,
        final_queue_status: agent_gate.action === "cancel" ? "cancelled" : queue_row.queue_status,
        queue_row_id,
        queue_item_id: queue_row_id,
      };
    }

    // ── P0 2026-10-17: follow-up LIFECYCLE rows only (metadata.followup_intent_id); no-op for every other row ──
    // The row was materialized (rendered, validated, re-checked) before it became claimable. At dispatch the
    // intent must still be `ready` and bound to THIS row, its template still approved (revoked ⇒ cancel +
    // rematerialize, audited), no newer inbound (⇒ superseded), ≤ 2 texts per rolling 24 h (⇒ defer).
    // The body is never re-rendered here. Every later gate still runs.
    if (isLifecycleRow(queue_row)) {
      const fu_gate = await evaluateFollowUpIntentRowGate(queue_row, deps.followUpLifecycleDeps || createFollowUpLifecycleDeps({ supabase: getSupabase(deps), now: () => now, ...(deps.followUpHoldCheck ? { holdCheck: deps.followUpHoldCheck } : {}) }));
      if (fu_gate.applies && fu_gate.action !== "proceed") {
        if (fu_gate.action === "hold") {
          await updateQueueRow(queue_row_id, {
            queue_status: "paused_automation_hold",
            paused_reason: fu_gate.reason,
            guard_status: "held",
            guard_reason: fu_gate.reason,
            is_locked: false,
            locked_at: null,
            lock_token: null,
            updated_at: now,
            metadata: { ...(queue_row.metadata ?? {}), skip_reason: fu_gate.reason, final_queue_status: "paused_automation_hold", held_by: "followup_intent_gate", finalized_at: now },
          }, deps);
        } else if (fu_gate.action === "cancel") {
          await updateQueueRow(queue_row_id, {
            queue_status: "cancelled",
            guard_status: "blocked",
            guard_reason: fu_gate.reason,
            is_locked: false,
            locked_at: null,
            lock_token: null,
            updated_at: now,
            metadata: { ...(queue_row.metadata ?? {}), skip_reason: fu_gate.reason, cancellation_reason: fu_gate.reason, final_queue_status: "cancelled", cancelled_by: "followup_intent_gate", finalized_at: now },
          }, deps);
        } else {
          await releaseSkippedQueueRow(queue_row, lock_token, fu_gate.reason, {
            ...deps,
            now,
            metadata_patch: fu_gate.defer_until ? { next_eligible_at: fu_gate.defer_until, followup_gate_deferred: fu_gate.reason } : { followup_gate_deferred: fu_gate.reason },
          });
        }
        return {
          ok: false,
          skipped: true,
          sent: false,
          reason: fu_gate.reason,
          queue_status: fu_gate.action === "cancel" ? "cancelled" : fu_gate.action === "hold" ? "paused_automation_hold" : "queued",
          final_queue_status: fu_gate.action === "cancel" ? "cancelled" : fu_gate.action === "hold" ? "paused_automation_hold" : "queued",
          queue_row_id,
          queue_item_id: queue_row_id,
        };
      }
    }

    // rc-8.5.21 S3 / owner ruling 2026-10-18: ONE dispatch decision (sms-engine#evaluateDispatchWindow):
    // the messaging category + its window verdict. Category 1 (an in-session reply to the seller's
    // inbound) is eligible at any hour unless the jurisdiction × category restriction table binds it;
    // a nurture / campaign touch is never category 1, even inside an active session.
    const dispatch_window = evaluateDispatchWindow(queue_row, {
      ...deps,
      now,
      windowMinutes: conversational_reply_window_minutes,
      evaluateContactWindow: evaluate_contact_window,
      propertyGeography: property_geography,
      mailingGeography: mailing_geography || deps.mailingGeography || null,
    });
    const contact_window = dispatch_window.contact_window;
    // The same decision again at the time of asking. The work between here and the provider call can
    // take a while on a slow database, long enough to cross 21:00: the final gate calls this.
    const currentContactWindow = () => {
      const at = new Date(Date.parse(now) + (Date.now() - started_at)).toISOString();
      const current = evaluateDispatchWindow(queue_row, {
        ...deps,
        now: at,
        windowMinutes: conversational_reply_window_minutes,
        evaluateContactWindow: evaluate_contact_window,
        propertyGeography: property_geography,
        mailingGeography: mailing_geography || deps.mailingGeography || null,
      });
      return {
        now: at,
        contact_window: current.contact_window,
        in_session_reply: current.in_session?.in_session === true && current.active_conversation_lawful === true,
      };
    };
    const inbound_auto_reply = in_session_reply.in_session === true && dispatch_window.active_conversation_lawful === true;

    console.log("CONTACT WINDOW CHECK", {
      row_id: queue_row_id,
      allowed: contact_window.allowed,
      manual_inbox_send,
      inbound_auto_reply,
      reason: contact_window.reason,
      timezone: contact_window.timezone,
      valid_window: contact_window.valid_window,
    });

    // rc-7.1 D10 — "missing timezone must never fall back to Chicago": when
    // neither the property nor the row places the recipient, the send is HELD
    // (paused, operator-visible), not sent on a guessed zone.
    if (contact_window.hold === true && !fresh_manual_inbox_send && !inbound_auto_reply) {
      await getSupabase(deps)
        .from(QUEUE_TABLE)
        .update({
          queue_status: "paused_invalid_queue_row",
          guard_status: "blocked",
          guard_reason: "recipient_timezone_unresolved",
          last_guard_checked_at: now,
          paused_reason: "recipient_timezone_unresolved",
          is_locked: false,
          locked_at: null,
          lock_token: null,
          updated_at: now,
          metadata: {
            ...(queue_row.metadata ?? {}),
            skip_reason: "recipient_timezone_unresolved",
            recipient_timezone_detail: contact_window.detail || null,
            final_queue_status: "paused_invalid_queue_row",
            finalized_at: now,
          },
        })
        .eq("id", queue_row_id);
      warn("send.held_recipient_timezone_unresolved", { queue_row_id, property_id: queue_row.property_id || null, detail: contact_window.detail || null });
      return {
        ok: false,
        skipped: true,
        sent: false,
        reason: "recipient_timezone_unresolved",
        queue_status: "paused_invalid_queue_row",
        final_queue_status: "paused_invalid_queue_row",
        queue_row_id,
        queue_item_id: queue_row_id,
      };
    }

    if (!contact_window.allowed && !fresh_manual_inbox_send && !inbound_auto_reply) {
      // Bounded internal-proof bypass: an exact-conjunction check (scoped
      // canary + single-row authorization + pinned internal session row) that
      // no real seller row can satisfy. Any failure falls through to the
      // normal deferral.
      let proof_bypass = null;
      try {
        const { evaluateInternalProofContactWindowBypass } = await import(
          "@/lib/domain/queue/internal-proof-session.js"
        );
        proof_bypass = await evaluateInternalProofContactWindowBypass(queue_row, {
          ...deps,
          now,
        });
      } catch (bypass_error) {
        proof_bypass = {
          allowed: false,
          reason: `bypass_evaluation_error:${bypass_error?.message || "unknown"}`,
        };
      }

      let bypass_crossed = false;
      if (proof_bypass?.allowed === true) {
        // Durable, lock-gated audit before transport. The stamp means "the
        // contact window was crossed", not "sent" — dispatch-authorization and
        // compliance gates still run after this. If the lock-gated write does
        // not land (lock stolen, row mutated concurrently), the bypass is
        // treated as denied and the row defers normally.
        const bypass_metadata = {
          ...(queue_row.metadata ?? {}),
          contact_window_bypass: {
            stage: "contact_window_crossed",
            session_id: proof_bypass.session_id,
            leg: proof_bypass.leg,
            canary_run_id: clean(deps.canary_run_id) || null,
            bypassed_at: now,
            underlying_reason: contact_window.reason,
            session_expires_at: proof_bypass.expires_at,
          },
        };
        let locked_update = null;
        try {
          locked_update = await updateSendQueueRowWithLock(
            queue_row_id,
            lock_token,
            { metadata: bypass_metadata, updated_at: now },
            deps
          );
        } catch (audit_error) {
          // A thrown audit write is a denied bypass, never a transport
          // failure: nothing has been sent yet, so the row must fall through
          // to the ordinary contact-window deferral instead of the outer
          // catch (which would finalize a false `failed` status and write an
          // outbound FAILURE event for a message that never left).
          warn("queue.contact_window_bypass_audit_write_failed", {
            queue_row_id,
            session_id: proof_bypass.session_id,
            message: audit_error?.message || "unknown",
          });
        }
        if (locked_update) {
          bypass_crossed = true;
          queue_row = normalizeSendQueueRow({ ...queue_row, metadata: bypass_metadata });
          info("queue.contact_window_internal_proof_bypass", {
            queue_row_id,
            session_id: proof_bypass.session_id,
            leg: proof_bypass.leg,
            canary_run_id: clean(deps.canary_run_id) || null,
            underlying_reason: contact_window.reason,
          });
        } else {
          warn("queue.contact_window_bypass_audit_write_denied", {
            queue_row_id,
            session_id: proof_bypass.session_id,
          });
        }
      }

      if (!bypass_crossed) {
        const { buildContactWindowDeferral } = await import(
          "@/lib/domain/queue/contact-window-deferral.js"
        );
        const deferral = buildContactWindowDeferral(contact_window, now);
        await releaseSkippedQueueRow(
          queue_row,
          lock_token,
          deferral.reason || contact_window.reason,
          {
            ...deps,
            now,
            queue_status: deferral.queue_status || "scheduled",
            metadata_patch: {
              ...(deferral.metadata || {}),
              next_eligible_at: deferral.next_eligible_at,
              deferred_contact_window: true,
            },
          }
        );

        return {
          ok: true,
          skipped: true,
          reason: deferral.reason || "deferred_contact_window",
          queue_status: deferral.queue_status || "scheduled",
          final_queue_status: deferral.queue_status || "scheduled",
          next_eligible_at: deferral.next_eligible_at,
          queue_row_id,
          queue_item_id: queue_row_id,
        };
      }
    }

    // In-session reply crossing the contact window: record why on the row
    // (lock-gated, best effort — the decision is derived from the row itself,
    // so a lost audit write does not change it). Every later gate still runs.
    if (
      (contact_window.allowed !== true || contact_window.hold === true) &&
      inbound_auto_reply &&
      !fresh_manual_inbox_send
    ) {
      const bypass_metadata = {
        ...(queue_row.metadata ?? {}),
        ...buildInSessionBypassMetadata(in_session_reply, { stage: "dispatch", at: now }),
        contact_window_bypass_underlying_reason: contact_window.reason || null,
      };
      queue_row = normalizeSendQueueRow({ ...queue_row, metadata: bypass_metadata });
      try {
        await updateSendQueueRowWithLock(queue_row_id, lock_token, { metadata: bypass_metadata, updated_at: now }, deps);
      } catch (audit_error) {
        warn("queue.in_session_reply_bypass_audit_write_failed", {
          queue_row_id,
          message: audit_error?.message || "unknown",
        });
      }
      info("queue.contact_window_in_session_reply", {
        queue_row_id,
        inbound_message_event_id: in_session_reply.inbound_message_event_id || null,
        inbound_age_minutes: in_session_reply.inbound_age_minutes ?? null,
        window_minutes: in_session_reply.window_minutes ?? null,
        underlying_reason: contact_window.reason || null,
      });
    }

    const destination = resolveQueueDestinationPhone(queue_row);
    if (!destination.phone) {
      throw new Error("invalid_phone_number");
    }

    queue_row = normalizeSendQueueRow({
      ...queue_row,
      to_phone_number: destination.phone,
    });

    const number_selection = await selectAvailableTextgridNumber(queue_row, deps);
    if (!number_selection?.ok) {
      // A sender that is no longer eligible is a BLOCK, not a transport failure.
      // Throwing here would land in the provider-failure catch, consume a retry
      // and file it as a send fault for a send that never happened.
      if (number_selection?.ineligible_sender) {
        {
          const blocked = await blockQueueRowByIneligibleSender(queue_row, number_selection, deps);
          // Blocked before the provider — the target says blocked, not failed (§3).
          await reconcileBuyerOutreachFromQueueRow(
            { ...queue_row, queue_status: blocked.queue_status }, deps
          );
          return blocked;
        }
      }
      throw new Error(number_selection?.reason || "missing_from_phone_number");
    }

    if (
      clean(number_selection.from_phone_number) &&
      clean(number_selection.from_phone_number) !== clean(queue_row.from_phone_number)
    ) {
      queue_row = normalizeSendQueueRow(
        await reserveFromPhoneNumber(queue_row, lock_token, number_selection, {
          ...deps,
          now,
        })
      );
    }

    // ── Deferred follow-up resolution ────────────────────────────────────
    // Nurture follow-ups are written body-less with deferred_message_resolution;
    // resolve their template at send time. Unresolvable rows pause for review —
    // they must never hard-fail the run or send blank.
    if (isDeferredQueueRow(queue_row)) {
      const deferred = await resolveDeferredQueueMessage(queue_row, {
        supabase: getSupabase(deps),
      });
      if (deferred.ok && deferred.resolved) {
        const deferred_metadata = {
          ...(queue_row.metadata ?? {}),
          deferred_message_resolution: false,
          deferred_resolved_at: now,
          deferred_resolved_use_case: deferred.use_case,
          deferred_resolved_template_id: deferred.template_id,
          ...(deferred.render_context ? { deferred_render_context_resolved: Object.keys(deferred.render_context) } : {}),
          ...(deferred.render_context?.language ? { language: deferred.render_context.language } : {}),
        };
        // Context re-resolved at send time (name / address / agent / language)
        // lands on the row so the name guard below and the stored row agree
        // with the rendered message.
        const deferred_context_fields = Object.fromEntries(
          ["seller_first_name", "property_address", "agent_name", "language"]
            .filter((k) => clean(deferred.render_context?.[k]))
            .map((k) => [k, deferred.render_context[k]])
        );
        await getSupabase(deps)
          .from(QUEUE_TABLE)
          .update({
            message_body: deferred.message_body,
            message_text: deferred.message_body,
            rendered_message: deferred.message_body,
            template_id: deferred.template_id,
            selected_template_id: deferred.template_id,
            use_case_template: deferred.use_case || queue_row.use_case_template,
            character_count: deferred.message_body.length,
            ...deferred_context_fields,
            metadata: deferred_metadata,
            updated_at: now,
          })
          .eq("id", queue_row_id);
        queue_row = normalizeSendQueueRow({
          ...queue_row,
          ...deferred_context_fields,
          message_body: deferred.message_body,
          message_text: deferred.message_body,
          rendered_message: deferred.message_body,
          template_id: deferred.template_id,
          selected_template_id: deferred.template_id,
          use_case_template: deferred.use_case || queue_row.use_case_template,
          metadata: deferred_metadata,
        });
      } else {
        await getSupabase(deps)
          .from(QUEUE_TABLE)
          .update({
            queue_status: "paused_deferred_unresolved",
            guard_status: "blocked",
            guard_reason: deferred.reason || "deferred_message_unresolved",
            last_guard_checked_at: now,
            paused_reason: deferred.reason || "deferred_message_unresolved",
            is_locked: false,
            locked_at: null,
            lock_token: null,
            updated_at: now,
            metadata: {
              ...(queue_row.metadata ?? {}),
              skip_reason: deferred.reason || "deferred_message_unresolved",
              final_queue_status: "paused_deferred_unresolved",
              finalized_at: now,
            },
          })
          .eq("id", queue_row_id);

        info("send.blocked_deferred_unresolved", {
          queue_row_id,
          intent: deferred.intent || null,
          reason: deferred.reason || "deferred_message_unresolved",
        });

        return {
          ok: false,
          skipped: true,
          queue_row_id,
          reason: deferred.reason || "deferred_message_unresolved",
        };
      }
    }

    // P0 (rc-8.5.21): an empty or unrendered body is NEVER sent — whatever wrote the row, after the
    // deferred render above. A template-backed deferred row reaches this point only rendered.
    {
      const final_body = clean(queue_row.message_body || queue_row.message_text);
      // an operator's manual text is sent exactly as typed (its braces are the operator's); template-
      // rendered rows (follow-ups, auto-replies, campaigns) must never carry an unfilled placeholder
      const unrendered = !manual_inbox_send && /\{\{[^}]*\}\}|\[\[[^\]]*\]\]/.test(final_body);
      if (!final_body || unrendered || isDeferredQueueRow(queue_row)) {
        const reason = !final_body ? "empty_message_body_after_render" : unrendered ? "unrendered_placeholder_after_render" : "deferred_message_unresolved";
        await getSupabase(deps)
          .from(QUEUE_TABLE)
          .update({
            queue_status: "paused_deferred_unresolved",
            guard_status: "blocked",
            guard_reason: reason,
            last_guard_checked_at: now,
            paused_reason: reason,
            is_locked: false,
            locked_at: null,
            lock_token: null,
            updated_at: now,
            metadata: { ...(queue_row.metadata ?? {}), skip_reason: reason, final_queue_status: "paused_deferred_unresolved", finalized_at: now },
          })
          .eq("id", queue_row_id);
        info("send.blocked_body_not_sendable", { queue_row_id, reason });
        return { ok: false, skipped: true, reason, queue_row_id, sent: false };
      }
    }

    // ── Template ↔ asset reselection ────────────────────────────────────
    // A pending row whose template does not describe its property is moved to
    // an asset-eligible template of the same use case, stage and language
    // BEFORE the body guards below run, so the replacement passes every one
    // of them. Same row, schedule, sender and keys. Nothing eligible → the
    // final asset guard further down blocks it.
    // 8.5.16: an ai_generated row's text is immutable (its ai_generated_messages record):
    // it is never swapped for a template here; the final asset guard below still blocks it.
    if (!manual_inbox_send && !isVerifiedAiGeneratedRow(queue_row) && clean(queue_row.message_body || queue_row.message_text)) {
      const pre_guard = await evaluateTemplateAssetGuard({
        supabase: getSupabase(deps),
        queue_row,
        body: sanitizeSmsTextValue(queue_row.message_body || queue_row.message_text),
      });
      if (!pre_guard.allowed) {
        const reselection = await reselectTemplateForAsset({
          supabase: getSupabase(deps),
          queue_row,
          body: queue_row.message_body || queue_row.message_text,
        }).catch((error) => ({ resolved: false, reason: error?.message || "reselection_failed" }));
        if (reselection.resolved) {
          const applied = await applyAssetReselection({
            supabase: getSupabase(deps),
            queue_row,
            reselection,
            now,
            guard: pre_guard,
          });
          if (applied.ok) {
            queue_row = normalizeSendQueueRow(applied.row);
            info("send.template_reselected_asset_type_incompatible", {
              queue_row_id,
              property_id: queue_row.property_id,
              from_template_id: reselection.previous_template_id,
              to_template_id: reselection.template_id,
              property_group: reselection.property_group,
            });
          }
        } else {
          warn("send.template_reselection_unavailable", {
            queue_row_id,
            property_id: queue_row.property_id,
            template_id: pre_guard.template_id,
            property_group: pre_guard.property_group,
            reason: reselection.reason,
          });
        }
      }
    }

    const message_fields = {
      to: destination.phone,
      from: normalizePhone(
        queue_row.from_phone_number || number_selection.from_phone_number
      ),
      body: sanitizeSmsTextValue(queue_row.message_body || queue_row.message_text),
    };

    if (!message_fields.to) throw new Error("invalid_phone_number");
    if (!message_fields.from) throw new Error("missing_from_phone_number");
    if (!message_fields.body) throw new Error("missing_message_body");

    // ── Seller name guard ────────────────────────────────────────────────
    const seller_first_name = clean(resolveQueueSellerFirstName(queue_row)) || null;

    if (seller_first_name && seller_first_name !== queue_row.seller_first_name) {
      queue_row = normalizeSendQueueRow({
        ...queue_row,
        seller_first_name,
      });
    }

    /**
     * §4 — buyer/disposition rows have no seller, and that is not a defect.
     *
     * The guard below exists because a seller template renders "Hi {first
     * name}" and an empty name ships a broken message. Buyer outreach addresses
     * a company, so the assumption simply does not describe it.
     *
     * This is the ONLY seller assumption a buyer row is exempt from. It
     * deliberately does not reuse `manual_inbox_send`, which also bypasses the
     * contact window — that would have authorised 2 AM buyer blasts as a side
     * effect of getting past a name check.
     */
    const buyer_disposition_send = isBuyerDispositionSend(queue_row);

    // 8.5.16 origin ai_generated: the body is final text (no "Hi {first name}" render),
    // verified against its immutable record by the AI row gate above.
    const ai_message_send = isVerifiedAiGeneratedRow(queue_row);

    if (!manual_inbox_send && !buyer_disposition_send && !ai_message_send && !seller_first_name) {
      // Mark row as blocked — do not send.
      const supabase_client = getSupabase(deps);
      await supabase_client
        .from(QUEUE_TABLE)
        .update({
          queue_status: "paused_name_missing",
          guard_status: "blocked",
          guard_reason: "missing_seller_first_name",
          last_guard_checked_at: now,
          paused_reason: "missing_seller_first_name",
          is_locked: false,
          locked_at: null,
          lock_token: null,
          updated_at: now,
          metadata: {
            ...(queue_row.metadata ?? {}),
            skip_reason: "missing_seller_first_name",
            final_queue_status: "paused_name_missing",
            finalized_at: now,
          },
        })
        .eq("id", queue_row_id);

      info("send.blocked_missing_name", {
        queue_row_id,
        master_owner_id: queue_row.master_owner_id,
        property_id: queue_row.property_id,
        reason: "missing_seller_first_name",
      });

      return {
        ok: false,
        skipped: true,
        reason: "missing_seller_first_name",
        queue_status: "paused_name_missing",
        final_queue_status: "paused_name_missing",
        queue_row_id,
        queue_item_id: queue_row_id,
      };
    }

    info("queue.textgrid_send_attempt", {
      queue_row_id,
      queue_key: queue_row.queue_key || null,
      message_type: queue_row.message_type || null,
      use_case_template: queue_row.use_case_template || null,
      to: message_fields.to,
      from: message_fields.from,
      manual_inbox_send: Boolean(manual_inbox_send),
    });

    // ── Hard Idempotency Lock ───────────────────────────────────────────
    // Prevent duplicate sends if the same content was sent to the same number recently (24h).
    // This protects against loops caused by database update failures or crashes.
    const supabase_client = getSupabase(deps);
    const normalized_body = clean(message_fields.body);
    const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

    // 1. Check if the row itself already has evidence of a previous send attempt
    const evidence_sid = clean(queue_row.provider_message_id || queue_row.textgrid_message_id || queue_row.metadata?.provider_message_sid);
    if (evidence_sid) {
      warn("queue.idempotency_blocked_sid_exists", {
        queue_row_id,
        provider_message_id: evidence_sid,
        to: message_fields.to,
      });

      // Mark as sent and return success to move the row out of the runnable pool.
      // We don't re-send because we already have a SID.
      return {
        ok: true,
        sent: true,
        skipped: false,
        reason: "idempotency_blocked_sid_exists",
        queue_status: "sent",
        final_queue_status: "sent",
        queue_row_id,
        queue_item_id: queue_row_id,
        provider_message_id: evidence_sid,
      };
    }

    // 2. Check message_events for any identical outbound message to this number in the last 24h.
    const { data: recent_sends, error: send_check_err } = await supabase_client
      .from("message_events")
      .select("id, created_at, provider_message_sid, message_body")
      .eq("to_phone_number", message_fields.to)
      .eq("direction", "outbound")
      .gte("created_at", twentyFourHoursAgo)
      .limit(10); // Check multiple in case of high volume

    if (send_check_err) {
      warn("queue.idempotency_check_failed", {
        queue_row_id,
        error: send_check_err.message,
      });
    } else {
      const duplicate_event = recent_sends?.find(event => clean(event.message_body) === normalized_body);
      
      if (duplicate_event) {
        warn("queue.idempotency_blocked_recent_duplicate", {
          queue_row_id,
          matched_event_id: duplicate_event.id,
          to: message_fields.to,
          body_preview: normalized_body.slice(0, 50),
        });

        // Terminal Block: Mark row as duplicate_blocked
        await supabase_client
          .from(QUEUE_TABLE)
          .update({
            queue_status: "duplicate_blocked",
            is_locked: false,
            locked_at: null,
            lock_token: null,
            updated_at: now,
            metadata: {
              ...(queue_row.metadata ?? {}),
              skip_reason: "hard_idempotency_blocked_24h",
              matched_event_id: duplicate_event.id,
              matched_sid: duplicate_event.provider_message_sid,
              finalized_at: now,
            },
          })
          .eq("id", queue_row_id);

        return {
          ok: true,
          skipped: true,
          reason: "hard_idempotency_blocked_24h",
          queue_status: "duplicate_blocked",
          final_queue_status: "duplicate_blocked",
          queue_row_id,
          queue_item_id: queue_row_id,
        };
      }
    }

    console.log("ABOUT TO SEND MESSAGE");
    console.log("SENDING SMS", {
      to: message_fields.to,
      from: message_fields.from,
    });

    // ── Blank greeting guard ─────────────────────────────────────────────
    // Block any row where the rendered body starts with a blank greeting.
    // This is a belt-and-suspenders guard for rows that bypassed feeder checks.
    // (domain/messaging/transport-content-rules.js carries the SAME literals for the agent-text validator.) A verified
    // agent-composed text (queue_agent_text: the agent-text row gate matched its body to the immutable ledger record
    // above) was never rendered: the greeting rule does not apply to it (profile 'agent_text').
    const BLANK_GREETING_GUARD_RE = /^(hi|hey|hello|hola|ola|marhaba)\s*,/i;
    const BLANK_GREETING_INLINE_RE = /(Hello\s*,|Hey\s*,|Hi\s*,|Hola\s*,|Ola\s*,|Marhaba\s*,)/;
    if (
      !manual_inbox_send &&
      appliesBlankGreetingRule(agent_text_send ? "agent_text" : "rendered") &&
      (BLANK_GREETING_GUARD_RE.test(message_fields.body) ||
        BLANK_GREETING_INLINE_RE.test(message_fields.body))
    ) {
      const supabase_client = getSupabase(deps);
      await supabase_client
        .from(QUEUE_TABLE)
        .update({
          queue_status: "paused_name_missing",
          guard_status: "blocked",
          guard_reason: "blank_greeting_before_send",
          paused_reason: "blank_greeting_before_send",
          is_locked: false,
          locked_at: null,
          lock_token: null,
          updated_at: now,
          metadata: {
            ...(queue_row.metadata ?? {}),
            skip_reason: "blank_greeting_before_send",
            final_queue_status: "paused_name_missing",
            paused_reason: "blocked_blank_greeting_before_send",
            blocked_by: "process_send_queue_guard",
            finalized_at: now,
            blocked_at: now,
          },
        })
        .eq("id", queue_row_id);

      info("send.blocked_blank_greeting", {
        queue_row_id,
        master_owner_id: queue_row.master_owner_id,
        property_id: queue_row.property_id,
        reason: "blank_greeting_before_send",
        body_preview: String(message_fields.body || "").slice(0, 60),
      });

      return {
        ok: false,
        skipped: true,
        reason: "blank_greeting_before_send",
        queue_status: "paused_name_missing",
        final_queue_status: "paused_name_missing",
        queue_row_id,
        queue_item_id: queue_row_id,
      };
    }

    // ── Template ↔ asset guard ──────────────────────────────────────────
    // The final boundary: a template-backed body must describe the property's
    // asset type. A single-family owner never receives storage, retail or
    // "how many units" language, whichever path chose the template.
    // An agent's own text is not a template: its author read the property (founder 2026-12-24, wording never holds an
    // agent's reply), so only template-backed rows are judged here.
    if (!manual_inbox_send && !agent_text_gate.applies) {
      const asset_guard = await evaluateTemplateAssetGuard({
        supabase: getSupabase(deps),
        queue_row,
        body: message_fields.body,
      });
      if (!asset_guard.allowed) {
        const supabase_client = getSupabase(deps);
        await supabase_client
          .from(QUEUE_TABLE)
          .update({
            queue_status: "blocked",
            guard_status: "blocked",
            guard_reason: "template_asset_incompatible",
            blocked_reason: "template_asset_incompatible",
            is_locked: false,
            locked_at: null,
            lock_token: null,
            updated_at: now,
            metadata: {
              ...(queue_row.metadata ?? {}),
              skip_reason: "template_asset_incompatible",
              final_queue_status: "blocked",
              blocked_by: "process_send_queue_template_asset_guard",
              template_asset_guard: {
                reason: asset_guard.reason,
                property_group: asset_guard.property_group,
                template_id: asset_guard.template_id,
                checks: asset_guard.checks,
              },
              finalized_at: now,
              blocked_at: now,
            },
          })
          .eq("id", queue_row_id);

        warn("send.blocked_template_asset_incompatible", {
          queue_row_id,
          property_id: queue_row.property_id,
          template_id: asset_guard.template_id,
          property_group: asset_guard.property_group,
          reason: asset_guard.reason,
        });

        return {
          ok: false,
          skipped: true,
          reason: "template_asset_incompatible",
          queue_status: "blocked",
          final_queue_status: "blocked",
          queue_row_id,
          queue_item_id: queue_row_id,
        };
      }
    }

    // ── Stale auto-reply guard ───────────────────────────────────────────
    // An auto-reply answers ONE inbound. If anything went out to this seller
    // after that inbound — usually the operator answering by hand — the
    // auto-reply is stale and sending it asks the same question twice (Gene,
    // 2026-09-28: operator asked at 2:40, the held auto-reply repeated it at
    // 3:07). Cancel it; the conversation has already moved on.
    const superseded = await evaluateAutoReplySuperseded({ supabase: getSupabase(deps), queue_row, deps });
    if (superseded.superseded) {
      await getSupabase(deps)
        .from(QUEUE_TABLE)
        .update({
          queue_status: "cancelled",
          is_locked: false,
          locked_at: null,
          lock_token: null,
          updated_at: now,
          metadata: {
            ...(queue_row.metadata ?? {}),
            skip_reason: "superseded_by_newer_outbound",
            final_queue_status: "cancelled",
            superseded_by_message_event_id: superseded.newer_outbound_id,
            finalized_at: now,
          },
        })
        .eq("id", queue_row_id);
      info("send.cancelled_superseded_auto_reply", { queue_row_id, newer_outbound_id: superseded.newer_outbound_id });
      return {
        ok: false,
        skipped: true,
        reason: "superseded_by_newer_outbound",
        queue_status: "cancelled",
        final_queue_status: "cancelled",
        queue_row_id,
        queue_item_id: queue_row_id,
      };
    }

    const governance_paused_template_ids = await loadGovernancePausedTemplateIds(deps);
    if (governance_paused_template_ids === null && rowMayCarryGovernedTemplate(queue_row)) {
      // Governance unreadable: do not guess the template is allowed. Defer —
      // no retry consumed, nothing terminal; the next run re-reads.
      warn("queue.template_governance_unreadable_deferred", { queue_row_id, template_id: resolveQueueTemplateId(queue_row) || null });
      await releaseSkippedQueueRow(queue_row, lock_token, "template_governance_unreadable", { ...deps, now });
      return {
        ok: true,
        skipped: true,
        sent: false,
        reason: "template_governance_unreadable",
        queue_status: queue_row.queue_status,
        queue_row_id,
        queue_item_id: queue_row_id,
      };
    }

    const sms_health_guard = evaluateSmsHealthGuard({
      from_phone_number: message_fields.from,
      template_id: resolveQueueTemplateId(queue_row),
      routing_tier: resolveQueueRoutingTier(queue_row),
      first_touch: isQueueFirstTouch(queue_row),
      metadata: queue_row.metadata || {},
      system_control: {
        ...(await loadSmsHealthGuardSystemControl(deps)),
        governance_paused_template_ids: governance_paused_template_ids || new Set(),
      },
      now,
    });

    if (!sms_health_guard.allowed) {
      warn("queue.sms_health_guard_blocked", {
        queue_row_id,
        queue_key: queue_row.queue_key || null,
        reason: sms_health_guard.reason,
        block_class: sms_health_guard.block_class,
        from: message_fields.from,
        template_id: resolveQueueTemplateId(queue_row) || null,
        routing_tier: resolveQueueRoutingTier(queue_row) || null,
        first_touch: isQueueFirstTouch(queue_row),
      });

      {
        const blocked = await blockQueueRowBySmsHealthGuard(queue_row, sms_health_guard, deps);
        await reconcileBuyerOutreachFromQueueRow(
          { ...queue_row, queue_status: blocked.queue_status }, deps
        );
        return blocked;
      }
    }

    captureSystemEvent("sms_send_started", {
      queue_row_id: queue_row_id,
      queue_key: queue_row.queue_key || null,
      master_owner_id: queue_row.master_owner_id || null,
      template_id: queue_row.template_id || null,
      touch_number: queue_row.touch_number ?? null,
      character_count: queue_row.character_count ?? message_fields.body.length,
      campaign_id: queue_row.metadata?.campaign_id ?? null,
    });

    const dispatch_auth = await assertDispatchAuthorization(queue_row_id, lock_token, deps);
    if (!dispatch_auth.ok) {
      warn("queue.dispatch_authorization_denied", {
        queue_row_id,
        reason: dispatch_auth.reason,
        path: "processSupabaseQueueItem",
      });
      await releaseSkippedQueueRow(queue_row, lock_token, dispatch_auth.reason, {
        ...deps,
        now,
      });
      return {
        ok: true,
        skipped: true,
        sent: false,
        reason: dispatch_auth.reason || "dispatch_authorization_denied",
        queue_status: queue_row.queue_status,
        queue_row_id,
        queue_item_id: queue_row_id,
      };
    }

    const compliance_block = await evaluateAndBlockSendAtCompliance(queue_row, {
      ...deps,
      supabase: getSupabase(deps),
      claimedLockToken: lock_token,
      manual_operator_send: manual_inbox_send,
      now,
    });
    if (compliance_block.blocked) {
      return compliance_block.result;
    }

    // ── §11 CANONICAL DISPATCH ──────────────────────────────────────────────
    // This used to be a direct send_textgrid_sms() call, which made the queue
    // runner the send authority: a row being `queued` with retry budget left
    // was, by itself, enough to put a message in front of a seller.
    //
    // The runner no longer decides. It selects work and hands the row to the
    // canonical seam, which establishes the domain action, refuses a row whose
    // identity it cannot derive, allocates a numbered attempt (refusing if a
    // sibling is unresolved or a prior outcome was ambiguous), commits
    // provider_request_started BEFORE the network, and only then calls out.
    const dispatch = await dispatchSellerQueueRow(
      queue_row,
      { to: message_fields.to, from: message_fields.from, body: message_fields.body },
      {
        supabase: getSupabase(deps),
        store: deps.store,
        sendProvider: (args) => send_textgrid_sms({ ...args, seller_first_name, ...(agent_text_send ? { agent_text_exact_body: true } : {}) }),
        // Claims only. The adapter re-verifies every one of them against
        // durable rows before it will let a send cross an active brake, and
        // builds to null for any execution that is not a consumed scoped
        // canary, which is every ordinary send.
        scoped_canary_transport_authority: buildScopedCanaryTransportAuthority({
          scoped_canary: deps.scoped_canary === true,
          authorization_id: deps.authorization_id,
          authorization_token: deps.authorization_token,
          authorization_consumed_at,
          canary_run_id: deps.canary_run_id,
          canary_leg: deps.canary_leg,
          campaign_id: deps.campaign_id,
          queue_row_id,
          queue_execution_mode: deps.queue_execution_mode,
        }),
        classifyProviderError: classifyTextGridProviderError,
        getSystemValue: deps.getSystemValue || getSystemValue,
        scoped_canary: deps.scoped_canary === true,
        now,
        // FINAL DISPATCH GATE inputs (final-dispatch-gate.js): the atomic claim's
        // token (duplicate-send identity), and this run's contact-window verdict
        // for the recipient's own zone (unknown zone = hold, automation included).
        // An in-session reply may answer outside the window but never on an
        // unknown zone; a fresh operator-attended inbox send is judged like the
        // manual path (the operator chose the moment).
        claim_token: lock_token,
        contact_window,
        in_session_reply: inbound_auto_reply === true,
        currentContactWindow,
        operator_attended: fresh_manual_inbox_send === true,
        ...(deps.finalGateReaders ? { finalGateReaders: deps.finalGateReaders } : {}),
        ...(typeof deps.finalDispatchGate === "function" ? { finalDispatchGate: deps.finalDispatchGate } : {}),
        // the final sender-continuity check reads the same fleet / blocklist seams the selection used
        ...(typeof deps.loadOutboundNumberByPhone === "function" ? { loadOutboundNumberByPhone: deps.loadOutboundNumberByPhone } : {}),
        ...(typeof deps.loadDispatchBlockedSenders === "function" ? { loadDispatchBlockedSenders: deps.loadDispatchBlockedSenders } : {}),
        ...(typeof deps.loadEstablishedSender === "function" ? { loadEstablishedSender: deps.loadEstablishedSender } : {}),
        ...(typeof deps.finalSenderContinuityCheck === "function" ? { finalSenderContinuityCheck: deps.finalSenderContinuityCheck } : {}),
        // the queue run's own check that it still holds the global run lock (run-send-queue.js)
        ...(typeof deps.runLockStillHeld === "function" ? { runLockStillHeld: deps.runLockStillHeld } : {}),
      }
    );

    // SENDER CONTINUITY — the FINAL check inside the seam refused this attempt (the row's number is not
    // the thread's established sender, or that sender can no longer send): a VISIBLE HOLD bound to the
    // thread's sender, never a retry from another number and never a transport failure.
    if (dispatch.provider_invoked === false && dispatch.stage === "runtime_authority" && SENDER_CONTINUITY_REASONS.has(clean(dispatch.reason))) {
      const held = await blockQueueRowByIneligibleSender(queue_row, {
        reason: clean(dispatch.reason),
        deferred: clean(dispatch.reason) === SENDER_CONTINUITY_UNREADABLE,
        ineligible_sender: true,
        terminal: false,
        from_phone_number: queue_row.from_phone_number || null,
        sender_reason: dispatch.sender_continuity?.sender_reason || null,
        sender_continuity: dispatch.sender_continuity || { established_sender: null },
        continuity_stage: "final_transport_check",
      }, deps);
      await reconcileBuyerOutreachFromQueueRow({ ...queue_row, queue_status: held.queue_status }, deps);
      return { ...held, logical_communication_id: dispatch.logical_communication_id || null, final_check: true };
    }

    // A refusal BEFORE the wire is not a provider failure: it must not consume
    // a retry or be recorded as a delivery attempt. Release the row and say why,
    // pushed back so a row that keeps being refused cannot hold the front of
    // every claim batch (dispatch-refusal-backoff.js).
    if (dispatch.provider_invoked === false) {
      const backoff = buildDispatchRefusalBackoff(queue_row, now);

      // A refusal that can never clear by waiting (no derivable identity)
      // ends the row after N consecutive refusals instead of looping forever,
      // and ops hear about it once (the dedupe key is the row).
      if (TERMINAL_REFUSAL_REASONS.has(clean(dispatch.reason))) {
        const limit = resolveTerminalRefusalLimit(
          await Promise.resolve().then(() => (deps.getSystemValue || getSystemValue)(TERMINAL_REFUSAL_LIMIT_KEY)).catch(() => null)
        );
        if (shouldTerminalizeRefusal(dispatch.reason, backoff.metadata.dispatch_refusal_count, limit)) {
          const terminal = buildTerminalRefusalUpdate(queue_row, dispatch.reason, backoff.metadata, now);
          await updateQueueRow(queue_row_id, terminal, deps);
          warn("queue.canonical_dispatch_refusal_terminalized", {
            queue_row_id,
            reason: dispatch.reason,
            refusal_count: backoff.metadata.dispatch_refusal_count,
            limit,
          });
          await Promise.resolve().then(() => (deps.recordLaunchCriticalAlert || recordLaunchCriticalAlert)({
            code: "queue_row_refusal_terminalized",
            subsystem: "queue",
            severity: "warning",
            summary: `Queued send blocked after ${backoff.metadata.dispatch_refusal_count} dispatch refusals: ${clean(dispatch.reason)}`,
            dedupe_key: `queue:refusal_terminalized:${queue_row_id}`,
            source_entity_type: "send_queue",
            source_entity_id: queue_row_id,
            metadata: {
              queue_row_id,
              reason: clean(dispatch.reason),
              refusal_count: backoff.metadata.dispatch_refusal_count,
              limit,
              market: queue_row.market || null,
              source: queue_row.source || null,
            },
          })).catch(() => null);
          return {
            ok: false,
            skipped: true,
            sent: false,
            reason: dispatch.reason,
            queue_status: "blocked",
            final_queue_status: "blocked",
            queue_row_id,
            queue_item_id: queue_row_id,
            terminal_refusal: true,
          };
        }
      }
      warn("queue.canonical_dispatch_refused", {
        queue_row_id,
        stage: dispatch.stage,
        reason: dispatch.reason,
        logical_communication_id: dispatch.logical_communication_id || null,
        refusal_count: backoff.metadata.dispatch_refusal_count,
        next_eligible_at: backoff.next_eligible_at,
      });
      await releaseSkippedQueueRow(queue_row, lock_token, dispatch.reason, {
        ...deps,
        now,
        metadata_patch: { ...backoff.metadata, next_eligible_at: backoff.next_eligible_at },
      });
      return {
        ok: true,
        skipped: true,
        sent: false,
        reason: dispatch.reason || "canonical_dispatch_refused",
        queue_status: queue_row.queue_status,
        queue_row_id,
        queue_item_id: queue_row_id,
        logical_communication_id: dispatch.logical_communication_id || null,
        next_eligible_at: backoff.next_eligible_at,
      };
    }

    const send_result = dispatch.raw_provider_result;
    const provider_message_sid = dispatch.provider_message_id;
    if (!provider_message_sid) {
      // NO SID. Two very different things reach here, and §11 Slice 4H is the
      // record of what it costs to conflate them.
      //
      // The first live canary was refused by the provider adapter's own
      // emergency-stop brake, before any request existed. This branch minted a
      // bare Error("SEND FAILED - NO SID") that carried no status and no
      // reason, the classifier saw only that synthetic error, and the failure
      // was filed as `provider_no_sid` -- "the provider answered without a
      // SID". The provider had never been contacted at all. Every diagnostic
      // the seam had already established was discarded one frame above.
      //
      // So carry the seam's verdict instead of re-deriving one from a string.
      throw noSidErrorFrom(dispatch);
    }

    info("queue.textgrid_send_success", {
      queue_row_id,
      queue_key: queue_row.queue_key || null,
      provider_message_id: provider_message_sid,
      to: message_fields.to,
      from: message_fields.from,
    });

    queue_row = normalizeSendQueueRow({
      ...queue_row,
      from_phone_number: message_fields.from,
      textgrid_number_id:
        queue_row.textgrid_number_id || number_selection?.selected?.id || null,
      character_count: message_fields.body.length,
      message_body: message_fields.body,
      message_text: message_fields.body,
    });

    const finalized_row = await finalizeSendQueueSuccess(
      queue_row,
      lock_token,
      send_result,
      {
        ...deps,
        now,
      }
    );

    // rc-8.5.21: an AI row's immutable record learns the provider outcome (no-op for every other row)
    if (queue_row?.metadata?.ai_message_id) {
      try { await (deps.recordAiRowProviderOutcome || recordAiRowProviderOutcome)(getSupabase(deps), queue_row, { eventType: "provider_accepted", providerResult: send_result, detail: { queue_status: "sent" } }); } catch { /* bookkeeping only */ }
    }

    /**
     * §1 — the outreach target learns what the queue just recorded.
     *
     * Placed with the other bookkeeping, AFTER the send is finalized, and
     * deliberately not awaited into the send's own success/failure: a
     * reconciliation write that fails must never turn a message that actually
     * went out into a failed row. `reconcileBuyerOutreachFromQueueRow` returns
     * its own verdict rather than throwing, and no-ops for seller traffic.
     *
     * AWAITED, not fired and forgotten: an un-awaited write can be dropped when
     * the invocation ends, and a target silently stuck at `queued` after a
     * successful send is the exact lie this reconciliation exists to prevent.
     * It cannot throw, so awaiting costs one round-trip and risks nothing.
     */
    await reconcileBuyerOutreachFromQueueRow(finalized_row, deps);

    const bookkeeping_errors = [];
    let outbound_event = null;

    try {
      outbound_event = await writeOutboundSuccessMessageEvent(
        finalized_row,
        send_result,
        {
          ...deps,
          now,
          latency_ms: Date.now() - started_at,
        }
      );
      console.log("MESSAGE EVENT WRITTEN", {
        type: "success",
        row_id: queue_row_id,
        provider_message_sid,
      });
    } catch (message_event_error) {
      const me_err_msg = message_event_error?.message || "unknown_error";
      const me_err_code = message_event_error?.code || null;
      bookkeeping_errors.push(
        `message_event_write_failed:${me_err_msg}`
      );
      warn("queue.success_message_event_write_failed", {
        queue_row_id,
        error_code: me_err_code,
        error_message: me_err_msg,
        hint: me_err_code === "PGRST204"
          ? "schema drift: payload column missing from message_events table"
          : null,
      });
      console.error("MESSAGE EVENT WRITE FAILED", {
        queue_row_id,
        error_code: me_err_code,
        error_message: me_err_msg,
      });
    }

    // First-contact promotion -- non-blocking bookkeeping, deliberately AFTER
    // writeOutboundSuccessMessageEvent (whose thread-state sync would clobber
    // it) and BEFORE anything that could throw. State-conditional, so a
    // re-finalized outbound is a no-op and a later-stage thread is untouched.
    try {
      const promote_first_contact =
        deps.promoteFirstContactOnProviderAcceptance ?? promoteFirstContactOnProviderAcceptance;
      const promotion = await promote_first_contact({
        queue_row: finalized_row,
        outbound_event,
        supabase: deps.supabase ?? deps.supabaseClient ?? null,
        now,
        deps,
      });
      if (promotion && !promotion.ok) {
        bookkeeping_errors.push(`first_contact_promotion_failed:${promotion.reason || "unknown"}`);
        warn("queue.first_contact_promotion_failed", { queue_row_id, reason: promotion.reason || null });
      } else if (promotion?.promoted) {
        info("queue.first_contact_promoted", { queue_row_id, thread_key: promotion.thread_key });
      }
    } catch (promotion_error) {
      bookkeeping_errors.push(`first_contact_promotion_failed:${promotion_error?.message || "unknown_error"}`);
      warn("queue.first_contact_promotion_failed", { queue_row_id, message: promotion_error?.message || null });
    }

    try {
      if (number_selection?.selected?.id) {
        await incrementTextgridNumberUsage(number_selection, {
          ...deps,
          now,
        });
      }
    } catch (number_usage_error) {
      bookkeeping_errors.push(
        `textgrid_number_usage_update_failed:${number_usage_error?.message || "unknown_error"}`
      );
      warn("queue.textgrid_number_usage_update_failed", {
        queue_row_id,
        textgrid_number_id: number_selection?.selected?.id || null,
        message: number_usage_error?.message || "Unknown number usage update error",
      });
    }

    // Offer record sync — non-blocking bookkeeping step.
    // syncOfferRecord decides whether to skip (Stage 1, underwriting routes,
    // or messages that do not contain an actual snapshot-backed offer amount).
    // It never throws and must never block the send pipeline.
    try {
      const sync_offer = deps.syncOfferRecord ?? syncOfferRecord;
      const offer_sync = await sync_offer({
        queue_row,
        outbound_event_id: outbound_event?.item_id ?? null,
        now,
      });
      if (offer_sync && !offer_sync.ok && !offer_sync.skipped) {
        bookkeeping_errors.push(
          `offer_record_sync_failed:${offer_sync.error || "unknown"}`
        );
      }
    } catch (offer_sync_error) {
      bookkeeping_errors.push(
        `offer_record_sync_failed:${offer_sync_error?.message || "unknown_error"}`
      );
      warn("queue.offer_record_sync_failed", {
        queue_row_id,
        message: offer_sync_error?.message || "Unknown offer sync error",
      });
    }

    console.log("SEND SUCCESS", {
      row_id: queue_row_id,
      provider_message_sid,
    });

    return {
      ok: bookkeeping_errors.length === 0,
      partial: bookkeeping_errors.length > 0,
      sent: true,
      queue_status: "sent",
      final_queue_status: "sent",
      queue_row_id,
      queue_item_id: queue_row_id,
      provider_message_id: provider_message_sid,
      message_id: provider_message_sid,
      sid: provider_message_sid,
      bookkeeping_errors,
      outbound_event,
    };
  } catch (error) {
    console.log("TEXTGRID RAW RESPONSE", error?.data || error?.raw_text || null);
    console.log("SEND ERROR:", error?.message || "Unknown error");

    warn("queue.textgrid_send_failure", {
      queue_row_id,
      queue_key: clean(queue_row?.queue_key || queue_row?.queue_id || ""),
      message: error?.message || "Unknown error",
      manual_inbox_send: Boolean(manual_inbox_send),
    });

    // ── Duplicate Block Detection ────────────────────────────────────────
    // If the provider specifically returns a duplicate error, treat as terminal.
    const error_msg_lower = String(error?.message || "").toLowerCase();
    const is_duplicate_error = error_msg_lower.includes("duplicate message") || 
                              error_msg_lower.includes("already sent") ||
                              (error?.data?.error && String(error.data.error).toLowerCase().includes("duplicate"));
    
    if (is_duplicate_error) {
      warn("queue.provider_duplicate_detected", { queue_row_id, to: queue_row.to_phone_number });
      try {
        const supabase_client = getSupabase(deps);
        await supabase_client
          .from(QUEUE_TABLE)
          .update({
            queue_status: "duplicate_blocked",
            is_locked: false,
            locked_at: null,
            lock_token: null,
            updated_at: now,
            failed_reason: "provider_duplicate_message",
            metadata: {
              ...(queue_row.metadata ?? {}),
              final_queue_status: "duplicate_blocked",
              provider_error: error?.message,
              finalized_at: now,
            },
          })
          .eq("id", queue_row_id);
      } catch (_dup_err) {
        warn("queue.duplicate_mark_failed", { queue_row_id });
      }
      return {
        ok: true, // It's "ok" because we handled it as a terminal state
        skipped: true,
        reason: "provider_duplicate_message",
        queue_status: "duplicate_blocked",
        final_queue_status: "duplicate_blocked",
        queue_row_id,
        queue_item_id: queue_row_id,
      };
    }

    // Blank greeting errors from TextGrid guard should pause as name_missing not failed.
    const is_blank_greeting_error = /blank.*(greeting|name)|missing.*seller_first_name/i.test(error?.message || "");
    const is_blacklist_error = /21610|blacklist/i.test(error?.message || "");
    
    if (is_blank_greeting_error) {
      try {
        const supabase_client = getSupabase(deps);
        await supabase_client
          .from(QUEUE_TABLE)
          .update({
            queue_status: "paused_name_missing",
            guard_status: "blocked",
            guard_reason: "blank_greeting_textgrid_guard",
            paused_reason: "blank_greeting_textgrid_guard",
            is_locked: false,
            locked_at: null,
            lock_token: null,
            updated_at: now,
            metadata: {
              ...(queue_row.metadata ?? {}),
              skip_reason: "blank_greeting_textgrid_guard",
              final_queue_status: "paused_name_missing",
              paused_reason: "blocked_blank_greeting_before_send",
              blocked_by: "textgrid_send_guard",
              finalized_at: now,
              blocked_at: now,
            },
          })
          .eq("id", queue_row_id);
      } catch (_pause_err) {
        warn("queue.blank_greeting_pause_failed", { queue_row_id });
      }
      return {
        ok: false,
        skipped: true,
        reason: "blank_greeting_textgrid_guard",
        queue_status: "paused_name_missing",
        final_queue_status: "paused_name_missing",
        queue_row_id,
        queue_item_id: queue_row_id,
      };
    }

    if (is_blacklist_error) {
        addSentryBreadcrumb("queue_failure", "provider_blacklist_21610_terminal", { queue_row_id, error: error?.message });
    }

    try {
      const failed_row = lock_token
        ? await finalizeSendQueueFailure(queue_row, lock_token, error, {
            ...deps,
            now,
          })
        : null;
      if (queue_row?.metadata?.ai_message_id) {
        try { await (deps.recordAiRowProviderOutcome || recordAiRowProviderOutcome)(getSupabase(deps), queue_row, { eventType: "provider_failed", providerResult: { ok: false, status: error?.status || null }, detail: { reason: String(error?.message || "send_failed").slice(0, 120) } }); } catch { /* bookkeeping only */ }
      }

      try {
        await writeOutboundFailureMessageEvent(queue_row, error, {
          ...deps,
          now,
          send_result: error?.data
            ? {
                ok: false,
                error_message: error?.message,
                error_status: error?.status || null,
                raw: error?.data,
              }
            : null,
        });
        console.log("MESSAGE EVENT WRITTEN", {
          type: "failure",
          row_id: queue_row_id,
        });
      } catch (message_event_error) {
        warn("queue.failure_message_event_write_failed", {
          queue_row_id,
          message: message_event_error?.message || "Unknown message event error",
        });
      }

      return {
        ...toFailureResult(queue_row, error),
        queue_status: failed_row?.queue_status || "failed",
        final_queue_status: failed_row?.queue_status || "failed",
      };
    } catch (update_error) {
      warn("queue.send.fail_update_failed", {
        queue_row_id,
        message: update_error?.message || "Unknown queue failure update error",
      });
      return toFailureResult(queue_row, error);
    }
  }
}

/**
 * Has anything gone out to this seller since the inbound this auto-reply
 * answers? Only rows that name their triggering inbound are checked; campaign
 * and manual sends never are. A read failure never cancels (fail open to the
 * existing behaviour, which every other guard still protects).
 */
export async function evaluateAutoReplySuperseded({ supabase, queue_row = {}, deps = {} } = {}) {
  if (typeof deps.evaluateAutoReplySuperseded === "function") return deps.evaluateAutoReplySuperseded(queue_row);
  const meta = queue_row?.metadata && typeof queue_row.metadata === "object" ? queue_row.metadata : {};
  const inbound_id = String(meta.inbound_message_event_id || queue_row?.inbound_message_id || "").trim();
  const thread_key = String(queue_row?.thread_key || meta.thread_key || "").trim();
  if (!inbound_id || !thread_key || !supabase?.from) return { superseded: false };
  try {
    const { data: inbound } = await supabase.from("message_events").select("id,created_at").eq("id", inbound_id).maybeSingle();
    if (!inbound?.created_at) return { superseded: false };
    const { data: newer } = await supabase
      .from("message_events")
      .select("id,created_at,queue_id")
      .eq("thread_key", thread_key)
      .eq("direction", "outbound")
      .gt("created_at", inbound.created_at)
      .order("created_at", { ascending: true })
      .limit(5);
    const other = (newer || []).find((row) => String(row.queue_id || "") !== String(queue_row?.id || ""));
    return other ? { superseded: true, newer_outbound_id: other.id } : { superseded: false };
  } catch {
    return { superseded: false };
  }
}

export async function processSendQueueItem(queue_row, deps = {}) {
  const looks_like_queue_row =
    queue_row &&
    typeof queue_row === "object" &&
    !Array.isArray(queue_row) &&
    Object.keys(queue_row).some(
      (key) =>
        [
          "fields",
          "queue_status",
          "message_body",
          "message_text",
          "to_phone_number",
          "from_phone_number",
          "scheduled_for",
          "scheduled_for_utc",
          "scheduled_for_local",
          "metadata",
          "retry_count",
          "max_retries",
          "queue_key",
          "queue_id",
        ].includes(key)
    );
  const queue_row_id =
    queue_row && typeof queue_row === "object" && !Array.isArray(queue_row)
      ? getQueueRowId(queue_row)
      : normalizeQueueRowId(queue_row, null);
  const resolved_queue_row = looks_like_queue_row
    ? queue_row
    : await loadQueueRowById(queue_row_id, deps);

  if (!resolved_queue_row) {
    return {
      ok: false,
      sent: false,
      reason: "missing_queue_row",
    };
  }

  const scoped_canary = deps.scoped_canary === true;
  {
    // CANONICAL RUNTIME SEND AUTHORITY. Previously this evaluated only the
    // emergency stop + queue_processor_mode with failClosed:false, so an ABSENT
    // processor mode read as "no opinion" and the send proceeded, and
    // queue_execution_mode was never consulted at all -- scoped_canary_only did
    // not restrain unrestricted dispatch through this primitive.
    //
    // scoped_canary is passed through rather than skipping the check: the
    // scoped-canary authorization architecture is then the authority.
    const get_system_value =
      deps.getSystemValue || (hasSupabaseConfig() ? getSystemValue : async () => null);
    const runtime_brake = await evaluateCanonicalSendAuthority({
      getSystemValue: get_system_value,
      action: "processSendQueueItem",
      scopedCanary: scoped_canary,
    });
    if (!runtime_brake.ok) {
      return {
        ok: false,
        status: 423,
        sent: false,
        skipped: true,
        reason: runtime_brake.reason,
        error: runtime_brake.error,
        message: runtime_brake.message,
        diagnostics: runtime_brake.diagnostics,
        queue_row_id: getQueueRowId(resolved_queue_row),
        queue_item_id: getQueueRowId(resolved_queue_row),
      };
    }
  }

  /**
   * AUTOMATION HOLD (P0 containment 2026-10-16) — the single dispatch check.
   *
   * Every queue send (auto-reply, follow-up, nurture, campaign, workflow,
   * retry, released review rows, manual send-now through the queue) passes
   * here before any claim or provider call. A held thread / property / owner
   * DEFERS: skipped, no retry consumed, row untouched (a hold is reversible).
   * A manual operator row passes only with an explicit override carried on
   * the row (metadata.automation_hold_override: approval_ref, reason,
   * operator_id). Fail closed: an unreadable hold defers the send.
   */
  {
    const row_metadata =
      resolved_queue_row?.metadata && typeof resolved_queue_row.metadata === "object" ? resolved_queue_row.metadata : {};
    const is_manual_row = row_metadata.manual_operator_send === true;
    const hold_override = is_manual_row ? holdOverrideOf(row_metadata.automation_hold_override) : null;
    // thread_key is the seller phone; a row whose thread_key is missing or differs from its destination is
    // checked under both keys.
    const dispatch_keys = [...new Set([clean(resolved_queue_row.thread_key), clean(resolved_queue_row.to_phone_number)].filter(Boolean))];
    let dispatch_hold = null;
    for (const thread_key of dispatch_keys.length ? dispatch_keys : [null]) {
      dispatch_hold = await resolveAutomationHold(
        {
          thread_key,
          property_id: clean(resolved_queue_row.property_id) || null,
          master_owner_id: clean(resolved_queue_row.master_owner_id) || null,
        },
        { capability: is_manual_row ? HOLD_CAPABILITIES.MANUAL_SEND : HOLD_CAPABILITIES.OUTBOUND_SEND, supabase: deps.supabase || null }
      );
      if (dispatch_hold.held) break;
    }
    if (dispatch_hold.held && !(hold_override && !dispatch_hold.fail_closed)) {
      warn("queue.dispatch_deferred_by_automation_hold", {
        queue_row_id: getQueueRowId(resolved_queue_row),
        hold_ids: dispatch_hold.hold_ids,
        fail_closed: dispatch_hold.fail_closed === true,
      });
      // rc-8.5.21 v3 (RT-44): the deferral is RECORDED on the row (reason, originating event, resource,
      // next eligible action, review requirement) with one audited transition per new hold set
      let held_record = null;
      try {
        const { recordHeldAction } = await import("@/lib/domain/queue/held-action-record.js");
        held_record = await recordHeldAction(resolved_queue_row, dispatch_hold, {
          supabase: deps.supabase || deps.supabaseClient || null,
          capability: is_manual_row ? HOLD_CAPABILITIES.MANUAL_SEND : HOLD_CAPABILITIES.OUTBOUND_SEND,
          now: deps.now || new Date().toISOString(),
          ...(typeof deps.recordAutomationHoldEvent === "function" ? { recordEvent: deps.recordAutomationHoldEvent } : {}),
        });
      } catch {
        held_record = { ok: false };
      }
      return {
        ok: false,
        status: 423,
        sent: false,
        skipped: true,
        reason: dispatch_hold.fail_closed ? "automation_hold_lookup_failed" : "automation_hold",
        error: "automation_hold",
        message: "This conversation is under an automation hold; the send is deferred, not attempted.",
        diagnostics: { hold_ids: dispatch_hold.hold_ids, fail_closed: dispatch_hold.fail_closed === true, held_recorded: held_record?.ok === true },
        queue_row_id: getQueueRowId(resolved_queue_row),
        queue_item_id: getQueueRowId(resolved_queue_row),
      };
    }
  }

  /**
   * CAMPAIGN EXECUTION AUTHORITY — pause stops pending work, not just new work.
   *
   * Placed HERE, at the one entry point every dispatch passes through, and
   * BEFORE the delegation below: both processors are covered by a single check,
   * and no provider call can occur after a pause verdict.
   *
   * Live-proven necessity: a paused campaign dispatched its already-materialized
   * row and TextGrid accepted it (SID SMOYUkH9NB47FNojpVoAUKGuA==). Pause was
   * only ever enforced at materialization, so work already queued kept going.
   *
   * It DEFERS rather than fails — `skipped: true`, no retry consumed, row and
   * schedule intact — because pause is reversible operational control. Resume
   * releases the same row.
   */
  {
    const campaign_authority = await evaluateCampaignDispatchAuthority(resolved_queue_row, deps);
    if (!campaign_authority.ok) {
      return {
        ok: false,
        status: 423,
        sent: false,
        skipped: true,
        reason: campaign_authority.reason,
        error: campaign_authority.reason,
        message:
          campaign_authority.reason === CAMPAIGN_PAUSED_REASON
            ? "Campaign is paused; pending queue work is held and will resume with the campaign."
            : "Campaign state could not be established; the send is deferred rather than attempted.",
        diagnostics: {
          scope: campaign_authority.scope,
          campaign_id: clean(resolved_queue_row.campaign_id) || null,
          campaign_status: campaign_authority.campaign_status ?? null,
        },
        queue_row_id: getQueueRowId(resolved_queue_row),
        queue_item_id: getQueueRowId(resolved_queue_row),
      };
    }
  }

  const result = isSupabaseQueueRow(resolved_queue_row)
    ? await processSupabaseQueueItem(resolved_queue_row, deps)
    : await processLegacyQueueItem(resolved_queue_row, deps);

  await emitQueueAutomationEvent(resolved_queue_row, result, deps);
  return result;
}

export async function processSendQueue(input = {}, deps = {}) {
  const queue_row =
    input?.queue_row ||
    input?.row ||
    (input &&
    typeof input === "object" &&
    (input.id || input.queue_row_id || input.queue_item_id || input.item_id)
      ? input
      : null);

  if (queue_row) {
    return processSendQueueItem(queue_row, deps);
  }

  const queue_item_id = normalizeQueueRowId(
    input?.queue_row_id || input?.id || input?.queue_item_id || input,
    null
  );
  if (!queue_item_id) {
    return {
      ok: false,
      sent: false,
      reason: "missing_queue_row",
    };
  }

  const loaded = await loadQueueRowById(queue_item_id, deps);
  return processSendQueueItem(loaded, deps);
}

export default processSendQueueItem;

/** link 10: whether a lead was archived (sold, unavailable, duplicate, dead) — an archived lead gets no more agent texts. */
async function readLeadArchiveState(supabase, thread_key) {
  try {
    const { data, error } = await supabase.from("inbox_thread_state").select("is_archived, archive_scope").eq("thread_key", thread_key).limit(5);
    if (error) return { read_failed: true };
    return { archived: (data || []).some((r) => r?.is_archived === true && String(r?.archive_scope || "lead") === "lead") };
  } catch {
    return { read_failed: true };
  }
}
