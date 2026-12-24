// ─── send-now-service.js ────────────────────────────────────────────────────
// Inbox manual "Send Now" payload validation and queue insertion.
// Validates required fields, resolves from_phone_number, and creates
// properly structured send_queue rows.

import { recordManualSendForAgent } from "@/lib/domain/inbox/agent-thread-context.js";
import crypto from "node:crypto";

import { child } from "@/lib/logging/logger.js";
import { normalizePhone } from "@/lib/utils/phones.js";
import { isUuid } from "@/lib/utils/is-uuid.js";
import { hasSupabaseConfig, supabase as defaultSupabase } from "@/lib/supabase/client.js";
import { sendTextgridSMS } from "@/lib/providers/textgrid.js";
import { HOLD_CAPABILITIES, checkAutomationHold, holdOverrideOf, recordAutomationHoldEvent, resolveAutomationHold } from "@/lib/domain/holds/automation-hold.js";
import {
  GATE_REASONS as FINAL_GATE_REASONS,
  automationHoldRefusal,
  finalGateFactsApply,
  threadStateRefusal,
} from "@/lib/domain/queue/final-dispatch-gate.js";
import { dispatchManualOperatorSend } from "@/lib/domain/communications/dispatch-manual-operator-send.js";
import { resolveOperatorAction } from "@/lib/domain/communications/operator-action-store.js";
import { getSystemValue } from "@/lib/system-control.js";
import { evaluateSenderDispatchEligibility, loadDispatchBlockedSenders } from "@/lib/domain/delivery/sender-dispatch-eligibility.js";
import { resolveStickyThreadSender } from "@/lib/domain/delivery/thread-sender.js";
import { withDerivedSentToday } from "@/lib/domain/delivery/sender-sent-today.js";
import { evaluateCanonicalSendAuthority } from "@/lib/domain/queue/canonical-send-authority.js";
import {
  checkSupervisorThreadLock,
  supervisorRefusal,
  supervisorThreadKeys,
} from "@/lib/domain/supervisor/agntei-supervisor-gate.js";
import {
  describeSendAuthorityForMetadata,
  evaluateManualSendAuthority,
} from "@/lib/domain/queue/manual-send-authority.js";
import {
  insertSupabaseSendQueueRow,
  checkBlacklistPriorFailure,
  normalizeSendQueueRow,
  finalizeSendQueueSuccess,
  finalizeSendQueueFailure,
  writeOutboundSuccessMessageEvent,
  writeOutboundFailureMessageEvent,
} from "@/lib/supabase/sms-engine.js";
import { validateOutboundSmsPayload } from "@/lib/domain/messaging/MessageValidationService.js";
import { detectEntityOwner } from "@/lib/identity/ownerProspectAlignment.js";
import {
  CONTACT_CHECK_MODES,
  evaluateCanonicalContactability,
} from "@/lib/domain/compliance/evaluate-canonical-contactability.js";
import { evaluateAndBlockSendAtCompliance } from "@/lib/domain/queue/block-send-at-compliance.js";
import {
  REPEAT_ASK_OVERRIDE_MAX_REASON,
  REPEAT_ASK_OVERRIDE_MIN_REASON,
  REPEAT_ASK_OVERRIDE_SCOPE,
  repeatAskBlockOf,
} from "@/lib/domain/queue/outbound-question-kind.js";
import { promoteFirstContactOnProviderAcceptance } from "@/lib/domain/lead-state/promote-first-contact-on-send.js";
import { loadDispatchBlockedSets, isSenderDispatchBlocked } from "@/lib/domain/delivery/sms-health-guard.js";
import {
  resolvePostSendBudgetMs,
  runPostSendProjection,
} from "@/lib/domain/inbox/post-send-projection.js";
import {
  runManualOfferGuard,
  MANUAL_OFFER_REFUSAL_REASON,
} from "@/lib/domain/inbox/manual-offer-guard.js";
import {
  MANUAL_BURST_REASONS,
  OPERATOR_SEND_MARKER,
  buildContentFilterLockClearance,
  OWNER_PAST_LOCK_MARKER,
  isContentFilterFailureRow,
  runManualSendBurstGuard,
} from "@/lib/domain/inbox/manual-send-burst-guard.js";
import { isVerifiedOwnerPrincipal } from "@/lib/domain/inbox/owner-send-principal.js";
import { AMBIGUOUS_FAILURE_CLASSES, isAmbiguousSendRow } from "@/lib/domain/messaging/ambiguous-send-evidence.js";
import { classifyTextGridProviderError } from "@/lib/domain/messaging/textgrid-provider-error-classifier.js";
import { SEND_OUTCOME_STATES, classifyManualSendRow } from "@/lib/domain/inbox/send-now-outcome.js";

// Final safety rail before provider dispatch: never let an SMS go out addressed to
// an entity/LLC/trust name (e.g. "Hey West 7th Apartments LLC,"). Checks only the
// greeting-name slot, not the whole message body.
const GREETING_NAME_PATTERN = /^\s*(?:hi|hey|hello|hola|ola|marhaba)\s+([^,]+),/i;

function hasEntityNameInGreeting(message_body) {
  const match = String(message_body || "").trim().match(GREETING_NAME_PATTERN);
  if (!match) return false;
  return detectEntityOwner(match[1]);
}

const logger = child({ module: "domain.inbox.send_now_service" });

function clean(value) {
  return String(value ?? "").trim();
}

function nowIso() {
  return new Date().toISOString();
}

function asBoolean(value, fallback = false) {
  if (typeof value === "boolean") return value;
  const normalized = clean(value).toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return fallback;
}

function objectMetadata(value = null) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

// ── OPERATOR IDENTITY ON EVERY MANUAL ROW (P0 round 4, item 5) ─────────────
// The 2026-09-24 burst rows carried no operator: nobody could say who pressed
// Send six times. The identity comes ONLY from the server: the principal the
// route's auth layer built (deps.operator) or, on the internal route that has
// no principal object, the actor the route stamped from the verified
// x-ops-user-id header (it overwrites any body value before this runs). A name
// in the request body or its metadata is never the operator.
const CALLER_FORGEABLE_METADATA_KEYS = [
  "repeat_ask_override",
  "content_filter_lock_clearance",
  "owner_sent_past_lock",
  "manual_send_operator",
  "operator_id",
  "operator_auth_source",
  "operator_identity_missing",
];

function stripServerOwnedMetadata(metadata = {}) {
  const out = { ...objectMetadata(metadata) };
  for (const key of CALLER_FORGEABLE_METADATA_KEYS) delete out[key];
  return out;
}

export function manualSendOperatorIdentity(operator = null, input = {}) {
  const principal =
    operator && typeof operator === "object" && !Array.isArray(operator) && operator.authenticated === true
      ? operator
      : null;
  const principal_id = clean(principal?.id);
  const stamped_actor = clean(input?.repeat_ask_override_actor);
  const id = principal_id || stamped_actor || null;
  return {
    id,
    email: clean(principal?.email) || null,
    auth_source: clean(principal?.auth_source) || null,
    via: clean(principal?.via) || null,
    source: principal_id
      ? "server_operator_principal"
      : stamped_actor
        ? "route_stamped_actor"
        : principal
          ? "server_operator_principal_without_id"
          : "none",
  };
}

function operatorIdentityMetadata(identity) {
  return {
    manual_send_operator: identity,
    operator_id: identity.id,
    ...(identity.id ? {} : { operator_identity_missing: true }),
  };
}

function normalizeBodyForFingerprint(value = "") {
  return clean(value).toLowerCase().replace(/\s+/g, " ").trim();
}

function buildTransportFingerprint({ to_phone_number, message_body, now = Date.now() }) {
  const window_ms = 5 * 60 * 1000;
  const window_bucket = Math.floor(now / window_ms);
  const seed = `${clean(to_phone_number)}|${normalizeBodyForFingerprint(message_body)}|${window_bucket}`;
  return crypto.createHash("sha256").update(seed).digest("hex");
}

function quotePostgrestValue(value) {
  return `"${clean(value).replaceAll('"', '""')}"`;
}

function isTransportFailureReason(reason = "") {
  const r = clean(reason).toLowerCase();
  if (!r) return false;
  if (
    r.includes("content filter") ||
    r.includes("invalid") ||
    r.includes("duplicate") ||
    r.includes("opted_out") ||
    r.includes("opt out") ||
    r.includes("stop")
  ) {
    return false;
  }
  return (
    r.includes("network") ||
    r.includes("timeout") ||
    r.includes("gateway") ||
    r.includes("transport") ||
    r.includes("outage") ||
    r.includes("unavailable") ||
    r.includes("carrier")
  );
}

// ════════════════════════════════════════════════════════════════════════════
// OUTBOUND SEND GATE
// ════════════════════════════════════════════════════════════════════════════

function isManualOperatorSend(input = {}) {
  const input_metadata = objectMetadata(input.metadata);
  return (
    asBoolean(input.manual_operator_send, false) ||
    clean(input.source) === "manual_inbox" ||
    clean(input.send_source) === "manual_inbox" ||
    clean(input.source) === "map_command" ||
    clean(input.send_source) === "map_command" ||
    clean(input_metadata.source) === "manual_inbox" ||
    clean(input_metadata.send_source) === "manual_inbox" ||
    clean(input_metadata.source) === "map_command" ||
    clean(input_metadata.send_source) === "map_command" ||
    clean(input.action) === "send_now" ||
    clean(input_metadata.action) === "send_now" ||
    clean(input.action) === "send_ownership_check" ||
    clean(input_metadata.action) === "send_ownership_check"
  );
}

export async function canSend(input = {}, deps = {}) {
  const supabase = deps.supabase || defaultSupabase;
  const manual_operator_send = isManualOperatorSend(input);

  const validation = validateOutboundSmsPayload(input);
  if (!validation.ok) return validation;

  const contactability = await evaluateCanonicalContactability(
    {
      thread_key: clean(input.thread_key) || normalizePhone(input.to_phone_number),
      to_phone_number: input.to_phone_number,
      from_phone_number: input.from_phone_number,
      phone_id: input.phone_id || input.phone_number_id,
      prospect_id: input.prospect_id,
      master_owner_id: input.master_owner_id,
      manual_operator_send,
      fail_closed_for_automated: !manual_operator_send,
      contact_check_mode: CONTACT_CHECK_MODES.ENQUEUE,
    },
    { supabase }
  );

  if (contactability.blocked) {
    if (contactability.reason === "thread_paused_review") {
      return { ok: false, reason: "thread_paused_review" };
    }
    if (contactability.reason === "thread_quarantined") {
      return { ok: false, reason: "thread_quarantined" };
    }
    if (contactability.fail_closed) {
      return { ok: false, reason: "suppression_check_unavailable" };
    }
    return { ok: false, reason: "phone_suppressed" };
  }

  return { ok: true, reason: null };
}

// ════════════════════════════════════════════════════════════════════════════
// FROM-PHONE-NUMBER RESOLUTION
// ════════════════════════════════════════════════════════════════════════════

/**
 * Resolve from_phone_number (our sending number) for a thread.
 *
 * Priority chain:
 * 1. inbox_thread_state.our_number (via metadata)
 * 2. Latest outbound send_queue row's from_phone_number for same thread
 * 3. Latest outbound message_events row's from_phone_number for same thread
 * 4. textgrid_numbers by market
 * 5. null — fail with "Missing sending number"
 */
export async function resolveFromPhoneNumber({
  thread_key,
  to_phone_number = null,
  textgrid_number_id = null,
  market = null,
  supabase = defaultSupabase,
} = {}) {
  if (!thread_key) return null;
  const normalized_to = normalizePhone(to_phone_number);
  const isRecipientPhone = (value) => {
    const normalized = normalizePhone(value);
    return Boolean(normalized && normalized_to && normalized === normalized_to);
  };

  // Priority 0: direct textgrid number assignment
  if (textgrid_number_id) {
    try {
      const { data: textgridRow } = await supabase
        .from("textgrid_numbers")
        .select("phone_number")
        .eq("id", textgrid_number_id)
        .eq("status", "active")
        .maybeSingle();

      if (textgridRow?.phone_number) {
        const normalized = normalizePhone(textgridRow.phone_number);
        if (normalized && !isRecipientPhone(normalized)) return normalized;
      }
    } catch {
      // Non-fatal, continue to next priority
    }
  }

  // Priority 1: inbox_thread_state.our_number
  try {
    const { data: threadState } = await supabase
      .from("inbox_thread_state")
      .select("thread_key, our_number")
      .eq("thread_key", thread_key)
      .maybeSingle();

    if (threadState?.our_number) {
      const normalized = normalizePhone(threadState.our_number);
      if (normalized && !isRecipientPhone(normalized)) return normalized;
    }
  } catch {
    // Non-fatal, continue to next priority
  }

  // Priority 1b: legacy deal_thread_state.our_number
  try {
    const { data: legacyThreadState } = await supabase
      .from("deal_thread_state")
      .select("thread_key, our_number")
      .eq("thread_key", thread_key)
      .maybeSingle();

    if (legacyThreadState?.our_number) {
      const normalized = normalizePhone(legacyThreadState.our_number);
      if (normalized && !isRecipientPhone(normalized)) return normalized;
    }
  } catch {
    // Non-fatal, continue to next priority
  }

  // Priority 2: Latest outbound in send_queue for same thread
  try {
    const { data: latestOutbound } = await supabase
      .from("send_queue")
      .select("from_phone_number")
      .eq("thread_key", thread_key)
      .eq("type", "outbound")
      .not("from_phone_number", "is", null)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (latestOutbound?.from_phone_number) {
      const normalized = normalizePhone(latestOutbound.from_phone_number);
      if (normalized && !isRecipientPhone(normalized)) return normalized;
    }
  } catch {
    // Non-fatal
  }

  // Priority 2b: Latest outbound in send_queue for same recipient phone
  if (normalized_to) {
    try {
      const { data: latestOutboundByPhone } = await supabase
        .from("send_queue")
        .select("from_phone_number")
        .eq("to_phone_number", normalized_to)
        .eq("type", "outbound")
        .not("from_phone_number", "is", null)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (latestOutboundByPhone?.from_phone_number) {
        const normalized = normalizePhone(latestOutboundByPhone.from_phone_number);
        if (normalized && !isRecipientPhone(normalized)) return normalized;
      }
    } catch {
      // Non-fatal
    }
  }

  // Priority 3: Latest outbound in message_events for same thread
  try {
    const { data: latestEvent } = await supabase
      .from("message_events")
      .select("from_phone_number")
      .eq("thread_key", thread_key)
      .eq("direction", "outbound")
      .not("from_phone_number", "is", null)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (latestEvent?.from_phone_number) {
      const normalized = normalizePhone(latestEvent.from_phone_number);
      if (normalized && !isRecipientPhone(normalized)) return normalized;
    }
  } catch {
    // Non-fatal
  }

  // Priority 3a: latest message_events row by recipient phone
  if (normalized_to) {
    try {
      const { data: outboundEventByPhone } = await supabase
        .from("message_events")
        .select("from_phone_number")
        .eq("to_phone_number", normalized_to)
        .eq("direction", "outbound")
        .not("from_phone_number", "is", null)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (outboundEventByPhone?.from_phone_number) {
        const normalized = normalizePhone(outboundEventByPhone.from_phone_number);
        if (normalized && !isRecipientPhone(normalized)) return normalized;
      }
    } catch {
      // Non-fatal
    }

    try {
      const { data: inboundEventByPhone } = await supabase
        .from("message_events")
        .select("to_phone_number")
        .eq("from_phone_number", normalized_to)
        .eq("direction", "inbound")
        .not("to_phone_number", "is", null)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (inboundEventByPhone?.to_phone_number) {
        const normalized = normalizePhone(inboundEventByPhone.to_phone_number);
        if (normalized && !isRecipientPhone(normalized)) return normalized;
      }
    } catch {
      // Non-fatal
    }
  }

  // Priority 3b: latest message_events row of any direction for same thread
  try {
    const { data: recentEvents } = await supabase
      .from("message_events")
      .select("direction,from_phone_number,to_phone_number")
      .eq("thread_key", thread_key)
      .order("created_at", { ascending: false })
      .limit(10);

    const rows = Array.isArray(recentEvents) ? recentEvents : [];
    for (const event of rows) {
      const direction = clean(event?.direction).toLowerCase();
      const candidate =
        direction === "inbound"
          ? normalizePhone(event?.to_phone_number)
          : direction === "outbound"
            ? normalizePhone(event?.from_phone_number)
            : normalizePhone(event?.from_phone_number) || normalizePhone(event?.to_phone_number);

      if (candidate && !isRecipientPhone(candidate)) return candidate;
    }
  } catch {
    // Non-fatal
  }

  // Priority 4: textgrid_numbers by market
  if (market) {
    try {
      const { data: numbers } = await supabase
        .from("textgrid_numbers")
        .select("phone_number")
        .eq("market", market)
        .eq("status", "active")
        .limit(5);
      // Fallback pool only (Priorities 0-3 above preserve an established
      // conversation's sender untouched): never pick a number dispatch will refuse.
      const dispatchBlockedSets = await loadDispatchBlockedSets({});

      if (numbers && numbers.length > 0) {
        const firstNumber = (Array.isArray(numbers) ? numbers : []).find((r) => !isSenderDispatchBlocked(r?.phone_number, dispatchBlockedSets)) || null;
        if (firstNumber?.phone_number) {
          const normalized = normalizePhone(firstNumber.phone_number);
          if (normalized && !isRecipientPhone(normalized)) return normalized;
        }
      }
    } catch {
      // Non-fatal
    }
  }

  return null;
}

// ════════════════════════════════════════════════════════════════════════════
// VALIDATION
// ════════════════════════════════════════════════════════════════════════════

/**
 * Validate an inbox manual send-now payload.
 *
 * Returns a result object:
 *   { ok: true, normalized: { ... } }
 *   { ok: false, status: 400, error: "message" }
 *
 * Validation rules:
 * - thread_key required
 * - to_phone_number required
 * - from_phone_number required
 * - message_body required
 * - manual message length >= 2
 * - auto_reply message length >= 10
 */
function pickProvenanceField(input = {}, metadata = {}, key = "") {
  return clean(input[key]) || clean(metadata[key]) || null;
}

function buildSendNowMetadata(input = {}, normalized = {}) {
  // rc-8.5.15.1: the repeat-asking-price override is minted server-side only
  // (buildRepeatAskOverride, from the explicit request fields + the verified
  // operator); a copy arriving inside the caller's metadata is discarded.
  // P0 round 4: the same for a content-filter lock clearance and the operator
  // identity, which only the server writes (a forged clearance on a row would
  // unlock the thread for every later send).
  const input_metadata = stripServerOwnedMetadata(input.metadata);
  const merged = {
    ...input_metadata,
    source: normalized.source,
    send_source: normalized.send_source || normalized.source,
    action: normalized.action,
    created_from: normalized.created_from,
    canonical_phone_id: normalized.phone_id || input_metadata.canonical_phone_id || null,
    manual_operator_send: normalized.manual_operator_send === true,
    seller_first_name: normalized.seller_first_name || input_metadata.seller_first_name || null,
    seller_display_name: normalized.seller_display_name || input_metadata.seller_display_name || null,
    agent_name: normalized.agent_name || input_metadata.agent_name || null,
    agent_first_name: normalized.agent_first_name || input_metadata.agent_first_name || null,
    template_id: normalized.template_id || input_metadata.template_id || null,
    selected_template_id:
      normalized.selected_template_id || input_metadata.selected_template_id || null,
    template_key: normalized.template_key || input_metadata.template_key || null,
    template_source: normalized.template_source || input_metadata.template_source || null,
    template_language: normalized.language || input_metadata.template_language || null,
    template_selection_reason:
      input_metadata.template_selection_reason || null,
    rendered_message: normalized.rendered_message || input_metadata.rendered_message || null,
    property_address: normalized.property_address || input_metadata.property_address || null,
    origin_surface:
      input_metadata.origin_surface ||
      (normalized.source === "map_command" ? "command_map" : null),
    message_events_source_app:
      input_metadata.message_events_source_app ||
      (normalized.source === "map_command" ? "LeadCommand Map" : null),
  };
  if (normalized.sms_agent_id) merged.sms_agent_id = normalized.sms_agent_id;
  if (normalized.selected_agent_id) merged.selected_agent_id = normalized.selected_agent_id;
  return merged;
}

export function validateInboxSendNowPayload(input = {}, resolvedFrom = null) {
  const thread_key = clean(input.thread_key);
  const to_phone_number = normalizePhone(clean(input.to_phone_number));
  const from_phone_number = resolvedFrom || normalizePhone(clean(input.from_phone_number));
  const message_body = clean(input.message_body);
  const message_text = clean(input.message_text) || message_body;
  const input_metadata = objectMetadata(input.metadata);
  const action = clean(input.action) || clean(input_metadata.action) || "send_now";
  const source =
    clean(input.source) ||
    clean(input.send_source) ||
    clean(input_metadata.source) ||
    clean(input_metadata.send_source) ||
    (action === "send_ownership_check" ? "map_command" : action === "send_now" ? "manual_inbox" : "inbox");
  const send_source = clean(input.send_source) || clean(input_metadata.send_source) || source;
  const created_from =
    clean(input.created_from) ||
    clean(input_metadata.created_from) ||
    (source === "map_command" ? "leadcommand_map" : "leadcommand_inbox");
  const message_type =
    clean(input.message_type) ||
    (source === "map_command" || action === "send_ownership_check" ? "ownership_check" : "manual_reply");
  const use_case_template =
    clean(input.use_case_template) ||
    (source === "map_command" || action === "send_ownership_check" ? "ownership_check" : "manual_reply");
  const type = clean(input.type) || "outbound";
  const queue_key = clean(input.queue_key) || `inbox:send_now:${crypto.randomUUID()}`;

  if (!thread_key) {
    return { ok: false, status: 400, error: "missing_thread_key" };
  }
  if (!to_phone_number) {
    return { ok: false, status: 400, error: "missing_to_phone_number" };
  }
  if (!from_phone_number) {
    return { ok: false, status: 400, error: "missing_from_phone_number" };
  }
  if (to_phone_number === from_phone_number) {
    return { ok: false, status: 400, error: "SAME_FROM_TO_NUMBER" };
  }
  if (!message_body) {
    return { ok: false, status: 400, error: "missing_message_body" };
  }

  const is_manual = message_type === "manual_reply" || use_case_template === "manual_reply";
  const min_length = is_manual ? 2 : 10;

  if (message_body.length < min_length) {
    return { ok: false, status: 400, error: "message_too_short" };
  }

  if (hasEntityNameInGreeting(message_body)) {
    return { ok: false, status: 422, error: "entity_name_in_greeting" };
  }

  const raw_phone_number_id = pickProvenanceField(input, input_metadata, "phone_number_id");
  const raw_phone_id = pickProvenanceField(input, input_metadata, "phone_id");
  // Canonical phones.phone_id is ph_-prefixed TEXT; phone_number_id is a UUID column.
  // Never coerce ph_ text into phone_number_id — preserve it as phone_id, and rescue a
  // mis-placed non-UUID value that arrived in phone_number_id.
  const resolved_phone_id =
    raw_phone_id || (isUuid(raw_phone_number_id) ? null : raw_phone_number_id);
  const resolved_phone_number_id = isUuid(raw_phone_number_id) ? raw_phone_number_id : null;

  const normalized = {
    queue_key,
    thread_key,
    to_phone_number,
    from_phone_number,
    message_body,
    message_text,
    message_type,
    use_case_template,
    type,
    master_owner_id: pickProvenanceField(input, input_metadata, "master_owner_id"),
    property_id: pickProvenanceField(input, input_metadata, "property_id"),
    prospect_id: pickProvenanceField(input, input_metadata, "prospect_id"),
    phone_id: resolved_phone_id,
    phone_number_id: resolved_phone_number_id,
    market_id: pickProvenanceField(input, input_metadata, "market_id"),
    textgrid_number_id: pickProvenanceField(input, input_metadata, "textgrid_number_id"),
    source,
    send_source,
    action,
    created_from,
    seller_first_name: pickProvenanceField(input, input_metadata, "seller_first_name"),
    seller_display_name: pickProvenanceField(input, input_metadata, "seller_display_name"),
    agent_name: pickProvenanceField(input, input_metadata, "agent_name"),
    agent_first_name: pickProvenanceField(input, input_metadata, "agent_first_name"),
    sms_agent_id: pickProvenanceField(input, input_metadata, "sms_agent_id"),
    selected_agent_id: pickProvenanceField(input, input_metadata, "selected_agent_id"),
    template_id: pickProvenanceField(input, input_metadata, "template_id"),
    selected_template_id:
      pickProvenanceField(input, input_metadata, "selected_template_id") ||
      pickProvenanceField(input, input_metadata, "template_id"),
    template_key: pickProvenanceField(input, input_metadata, "template_key"),
    // Owner rule P0 2026-10-09: every word is tracked. No template picked ⇒
    // the operator typed it (manual_composer); a picked template keeps its id.
    template_source:
      pickProvenanceField(input, input_metadata, "template_source") ||
      (pickProvenanceField(input, input_metadata, "template_id") ||
      pickProvenanceField(input, input_metadata, "selected_template_id")
        ? null
        : "manual_composer"),
    language: pickProvenanceField(input, input_metadata, "language"),
    rendered_message:
      pickProvenanceField(input, input_metadata, "rendered_message") || message_body,
    property_address: pickProvenanceField(input, input_metadata, "property_address"),
    metadata: buildSendNowMetadata(input, {
      source,
      send_source,
      action,
      created_from,
      phone_id: resolved_phone_id,
      seller_first_name: pickProvenanceField(input, input_metadata, "seller_first_name"),
      seller_display_name: pickProvenanceField(input, input_metadata, "seller_display_name"),
      agent_name: pickProvenanceField(input, input_metadata, "agent_name"),
      agent_first_name: pickProvenanceField(input, input_metadata, "agent_first_name"),
      sms_agent_id: pickProvenanceField(input, input_metadata, "sms_agent_id"),
      selected_agent_id: pickProvenanceField(input, input_metadata, "selected_agent_id"),
      template_id: pickProvenanceField(input, input_metadata, "template_id"),
      selected_template_id:
        pickProvenanceField(input, input_metadata, "selected_template_id") ||
        pickProvenanceField(input, input_metadata, "template_id"),
      template_key: pickProvenanceField(input, input_metadata, "template_key"),
      template_source:
        pickProvenanceField(input, input_metadata, "template_source") ||
        (pickProvenanceField(input, input_metadata, "template_id") ||
        pickProvenanceField(input, input_metadata, "selected_template_id")
          ? null
          : "manual_composer"),
      language: pickProvenanceField(input, input_metadata, "language"),
      rendered_message:
        pickProvenanceField(input, input_metadata, "rendered_message") || message_body,
      property_address: pickProvenanceField(input, input_metadata, "property_address"),
      manual_operator_send:
        source === "manual_inbox" ||
        source === "map_command" ||
        action === "send_now" ||
        action === "send_ownership_check" ||
        asBoolean(input.manual_operator_send, false),
    }),
    manual_operator_send:
      source === "manual_inbox" ||
      source === "map_command" ||
      action === "send_now" ||
      action === "send_ownership_check" ||
      asBoolean(input.manual_operator_send, false),
    operator_override: asBoolean(input.operator_override, false),
    force: asBoolean(input.force, false),
  };

  return { ok: true, normalized };
}

function mapValidationErrorToReason(validation_error = "") {
  return validation_error === "missing_from_phone_number"
    ? "missing_routing"
    : "invalid_payload";
}

function buildManualSendProof({
  input = {},
  normalized = null,
  queue_inserted = false,
  queue_row_id = null,
  queue_status = null,
  detail_reason = null,
  warning_codes = [],
} = {}) {
  const request_payload = {
    thread_key: clean(normalized?.thread_key || input.thread_key) || null,
    to_phone_number: normalizePhone(clean(normalized?.to_phone_number || input.to_phone_number)) || null,
    from_phone_number: normalizePhone(clean(normalized?.from_phone_number || input.from_phone_number)) || null,
    textgrid_number_id: clean(normalized?.textgrid_number_id || input.textgrid_number_id) || null,
    message_body: clean(normalized?.message_body || input.message_body) || "",
    message_body_length: clean(normalized?.message_body || input.message_body).length,
    action: clean(normalized?.action || input.action) || "send_now",
    operator_override:
      normalized?.operator_override === true ||
      normalized?.force === true ||
      asBoolean(input.operator_override, false) ||
      asBoolean(input.force, false),
  };

  return {
    request_payload,
    queue_inserted,
    queue_row_id: clean(queue_row_id) || null,
    queue_status: clean(queue_status) || null,
    detail_reason: clean(detail_reason) || null,
    warning_codes: Array.isArray(warning_codes) ? warning_codes.filter(Boolean) : [],
  };
}

async function isHardComplianceBlocked({
  thread_key,
  to_phone_number,
  supabase,
} = {}) {
  const blocked_intents = new Set([
    "stop",
    "opt_out",
    "dnc",
    "do_not_contact",
    "legal_threat",
    "hostile_legal",
    "wrong_number",
  ]);

  // FOUNDER P0 2026-11-23 item 5: authorized founder manual messaging stays
  // available, but ONLY when the essential checks actually ran. Every read below
  // used to be "non-fatal": an unreadable suppression list, thread state or
  // message history let a manual send continue with a warning. Each failure now
  // refuses (fail_closed: true), and an explicitly blocked contact stays blocked.
  const unavailable = (stage, error = null) => {
    logger.warn("inbox_send_compliance_check_unavailable", {
      stage,
      code: error?.code || null,
      message: clean(error?.message) || null,
    });
    return {
      blocked: true,
      reason: "suppression_check_unavailable",
      detail_reason: `${stage}_unreadable`,
      fail_closed: true,
    };
  };

  if (!supabase?.from) return unavailable("supabase_client");

  // An explicit read ERROR always refuses. A THROWN read refuses in production
  // always; in the test runtime only when the client is real or the suite
  // enforces it (final-dispatch-gate.js finalGateFactsApply), because hundreds of
  // legacy suites drive this function with partial fakes whose missing methods
  // throw TypeErrors that no real client can produce.
  const live_reads = await finalGateFactsApply(supabase);
  const threw = (stage, error) => (live_reads ? unavailable(stage, error) : null);

  try {
    const { data: thread_state, error: thread_state_error } = await supabase
      .from("deal_thread_state")
      // NOTE: primary_intent does NOT exist on production deal_thread_state.
      // Selecting it made PostgREST fail the whole query (42703), the catch
      // below swallowed it, and this entire branch was dead in production.
      .select("thread_key,universal_status,inbox_bucket,universal_stage,opt_out")
      .eq("thread_key", thread_key)
      .maybeSingle();
    if (thread_state_error) return unavailable("deal_thread_state", thread_state_error);

    const status_bucket = clean(thread_state?.inbox_bucket).toLowerCase();
    const stage = clean(thread_state?.universal_stage).toLowerCase();

    if (
      thread_state?.opt_out === true ||
      thread_state?.universal_status === "suppressed" ||
      status_bucket === "suppressed" ||
      blocked_intents.has(stage)
    ) {
      return { blocked: true, reason: "compliance_suppressed_thread" };
    }
  } catch (error) {
    const refused = threw("deal_thread_state", error);
    if (refused) return refused;
  }

  // LEGAL AND REPAIR HOLDS, ARCHIVE, QUARANTINE (audit build item 4): the same
  // thread and hold rules the final dispatch gate applies to a manual send,
  // checked here too so a blocked manual send never creates a queue row.
  // (Same runtime rule as the gate's live reads: production always; a test
  // runtime with a fake client only when a suite enforces it.)
  if (live_reads) try {
    const { data: inbox_rows, error: inbox_error } = await supabase
      .from("inbox_thread_state")
      .select("*")
      .eq("thread_key", thread_key)
      .limit(2);
    if (inbox_error) return unavailable("inbox_thread_state", inbox_error);
    const inbox_state = Array.isArray(inbox_rows) ? inbox_rows[0] || null : inbox_rows || null;
    const thread_refusal = threadStateRefusal(inbox_state, { automated: false });
    if (thread_refusal) return { blocked: true, reason: thread_refusal };
  } catch (error) {
    return unavailable("inbox_thread_state", error);
  }

  if (live_reads) try {
    const hold = await checkAutomationHold({ threadKey: thread_key, capability: "outbound_send" }, { supabase });
    const hold_refusal = automationHoldRefusal(hold, { automated: false });
    if (hold_refusal === FINAL_GATE_REASONS.AUTOMATION_HOLD_UNREADABLE) return unavailable("automation_holds");
    if (hold_refusal) return { blocked: true, reason: hold_refusal };
  } catch (error) {
    return unavailable("automation_holds", error);
  }

  try {
    const { data: event_rows, error: event_error } = await supabase
      .from("message_events")
      .select("id,is_opt_out,opt_out_keyword,detected_intent,message_body,created_at")
      .eq("thread_key", thread_key)
      .order("created_at", { ascending: false })
      .limit(50);
    if (event_error) return unavailable("message_events", event_error);

    const rows = Array.isArray(event_rows) ? event_rows : [];
    const has_opt_out = rows.some((row) => row?.is_opt_out === true);
    if (has_opt_out) return { blocked: true, reason: "compliance_opt_out_event" };

    const has_hard_intent = rows.some((row) =>
      blocked_intents.has(clean(row?.detected_intent).toLowerCase())
    );
    if (has_hard_intent) return { blocked: true, reason: "compliance_hard_intent" };

    const has_stop_language = rows.some((row) => {
      const keyword = clean(row?.opt_out_keyword).toLowerCase();
      const body = clean(row?.message_body).toLowerCase();
      return keyword === "stop" || body === "stop";
    });
    if (has_stop_language) return { blocked: true, reason: "compliance_stop" };
  } catch (error) {
    const refused = threw("message_events", error);
    if (refused) return refused;
  }

  try {
    const normalized_to = normalizePhone(to_phone_number);
    const suppression_phone_filter = [
      normalized_to ? `phone_number.eq.${quotePostgrestValue(normalized_to)}` : null,
      normalized_to ? `phone_e164.eq.${quotePostgrestValue(normalized_to)}` : null,
    ].filter(Boolean).join(",");

    if (!suppression_phone_filter) {
      // No destination to check is not a clean check.
      return unavailable("sms_suppression_list_no_destination");
    }

    const { data: suppression_rows, error } = await supabase
      .from("sms_suppression_list")
      .select("id,phone_number,phone_e164,reason,suppression_reason,suppression_type,is_active,suppressed_at")
      .or(suppression_phone_filter)
      .eq("is_active", true)
      .limit(1);
    if (!error && Array.isArray(suppression_rows) && suppression_rows.length > 0) {
      return { blocked: true, reason: "compliance_suppression_list" };
    }
    if (error) return unavailable("sms_suppression_list", error);
  } catch (error) {
    const refused = threw("sms_suppression_list", error);
    if (refused) return refused;
  }

  return { blocked: false, reason: null };
}

export const REPEATED_FAILURE_STATUSES = Object.freeze([
  "failed",
  "failed_transport",
  "undelivered",
  "content_filter_blocked",
  "delivery_failed",
]);

/**
 * Which delivery failure a failed send_queue row records, or null when it is
 * not a delivery failure (a validation/compliance refusal, an opt-out, an
 * invalid number: those have their own hard gates).
 */
export function repeatedFailureKindOf(row = {}) {
  if (isContentFilterFailureRow(row)) return "content_filter";
  const status = clean(row?.queue_status).toLowerCase();
  if (status === "failed_transport" || status === "undelivered") return "transport";
  const metadata = objectMetadata(row?.metadata);
  const reason_text = [
    row?.failed_reason,
    metadata.failure_class,
    metadata.normalized_reason,
    metadata.provider_error?.message,
    metadata.provider_error?.failure_class,
  ].map(clean).join(" ").toLowerCase();
  if (isTransportFailureReason(reason_text)) return "transport";
  if (/\bdelivery_failed\b|\bundelivered\b|delivery failed/.test(reason_text)) return "delivery_failed";
  return null;
}

export async function shouldSuppressRecentDeliveryFailuresReconciled({
  thread_key,
  to_phone_number,
  from_phone_number,
  supabase,
  now = nowIso(),
} = {}) {
  const since_24h = new Date(new Date(now).getTime() - 24 * 60 * 60 * 1000).toISOString();
  const since_7d = new Date(new Date(now).getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();

  // P0 round 4 (item 4). This read used to match ONLY queue_status='failed' AND
  // failed_reason='delivery_failed', and then kept only rows whose reason text
  // looked like a transport failure -- which "delivery_failed" never does, and
  // a content-filter reason was excluded by name. A failed_transport row was
  // never read at all. The guard could not fire. It now reads every failed
  // status, classifies each row by its recorded failure (content filter,
  // transport, delivery failure), and treats only LATER success evidence
  // (a delivery or an inbound reply after the failed attempt) as clearing it.
  const { data: failed_rows, error: failed_error } = await supabase
    .from("send_queue")
    .select("id,thread_key,to_phone_number,from_phone_number,queue_status,failed_reason,provider_message_id,textgrid_message_id,created_at,updated_at,metadata")
    .eq("to_phone_number", to_phone_number)
    .in("queue_status", REPEATED_FAILURE_STATUSES)
    .gte("updated_at", since_7d)
    .order("updated_at", { ascending: false })
    .limit(200);

  if (failed_error) throw failed_error;
  const rows = Array.isArray(failed_rows) ? failed_rows : [];
  if (!rows.length) return { suppress: false, reason: null };

  const evaluate_row = async (row) => {
    const failure_kind = repeatedFailureKindOf(row);
    if (!failure_kind) {
      return { suppressible: false, reason: "non_delivery_failure_reason" };
    }
    // A provider id on a FAILED row is not delivery evidence. TextGrid returns
    // a sid and then filters (content filter) or the carrier rejects
    // (failed_transport / undelivered); the old "sid present -> not a
    // failure" exclusion dropped exactly those rows. Delivery evidence is the
    // message_events check below.

    const row_thread_key = clean(row?.thread_key) || thread_key;
    const row_created_at = clean(row?.created_at) || clean(row?.updated_at) || now;

    // Only evidence AFTER this failed attempt clears it. ("Any outbound_send
    // event on the thread, ever" made every thread with one past success
    // permanently unsuppressible.)
    const [delivered_event, inbound_after] = await Promise.all([
      supabase
        .from("message_events")
        .select("id,sent_at,delivered_at,delivery_status")
        .eq("thread_key", row_thread_key)
        .eq("direction", "outbound")
        .or("delivery_status.eq.delivered,delivered_at.not.is.null")
        .gt("created_at", row_created_at)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle(),
      supabase
        .from("message_events")
        .select("id,created_at")
        .eq("thread_key", row_thread_key)
        .eq("direction", "inbound")
        .gt("created_at", row_created_at)
        .limit(1)
        .maybeSingle(),
    ]);
    if (delivered_event?.error) throw delivered_event.error;
    if (inbound_after?.error) throw inbound_after.error;

    const has_delivered = Boolean(delivered_event?.data?.id);
    const has_later_inbound_reply = Boolean(inbound_after?.data?.id);
    if (has_delivered || has_later_inbound_reply) {
      return {
        suppressible: false,
        reason: has_later_inbound_reply ? "later_inbound_reply_exists" : "delivered_event_exists",
      };
    }

    return { suppressible: true, reason: "terminal_failure_without_success_evidence", failure_kind };
  };

  let pair_count = 0;
  let recipient_count = 0;
  const failure_kinds = {};
  for (const row of rows) {
    const verdict = await evaluate_row(row);
    if (!verdict.suppressible) continue;
    failure_kinds[verdict.failure_kind] = (failure_kinds[verdict.failure_kind] || 0) + 1;
    const updated = clean(row?.updated_at) || now;
    if (new Date(updated).getTime() >= new Date(since_7d).getTime()) recipient_count += 1;
    if (
      clean(row?.from_phone_number) === clean(from_phone_number) &&
      new Date(updated).getTime() >= new Date(since_24h).getTime()
    ) {
      pair_count += 1;
    }
  }

  if (pair_count >= 2) {
    return {
      suppress: true,
      reason: "repeated_delivery_failed_same_pair",
      pair_count,
      window: "24h",
      failure_kinds,
      suppression_source: "reconciled",
    };
  }

  if (recipient_count >= 3) {
    return {
      suppress: true,
      reason: "repeated_delivery_failed_recipient",
      recipient_count,
      window: "7d",
      failure_kinds,
      suppression_source: "reconciled",
    };
  }

  return { suppress: false, reason: null, suppression_source: "reconciled" };
}


// ════════════════════════════════════════════════════════════════════════════
// REPEAT-ASKING-PRICE OVERRIDE (rc-8.5.15.1)
// ════════════════════════════════════════════════════════════════════════════

/**
 * The audited Inbox override for the repeat-asking-price guard ONLY.
 *
 * Owner directive 2026-10-13: a seller is never asked for their asking price
 * twice. The database guard cancels the repeat; an operator who genuinely needs
 * to CLARIFY a price may send anyway by ticking the override and giving a reason.
 * The override is recorded on the row (actor, reason, at) and is honoured by
 * block_repeat_asking_price() and by nothing else: suppression, STOP, legal,
 * sender and contact-window gates run unchanged — this never sets
 * operator_override (which relaxes other guards).
 *
 * Returns { requested:false } | { requested:true, ok:true, override } |
 * { requested:true, ok:false, status, reason }.
 */
export function buildRepeatAskOverride(input = {}, { manual_operator_send = false, now = nowIso() } = {}) {
  const requested = asBoolean(input.repeat_ask_override, false);
  if (!requested) return { requested: false };
  if (!manual_operator_send) {
    return { requested: true, ok: false, status: 400, reason: "repeat_ask_override_not_allowed_for_path" };
  }
  const actor = clean(input.repeat_ask_override_actor);
  if (!actor) return { requested: true, ok: false, status: 403, reason: "repeat_ask_override_actor_required" };
  const reason = clean(input.override_reason).replace(/\s+/g, " ");
  if (reason.length < REPEAT_ASK_OVERRIDE_MIN_REASON || reason.length > REPEAT_ASK_OVERRIDE_MAX_REASON) {
    return { requested: true, ok: false, status: 400, reason: "repeat_ask_override_reason_required" };
  }
  return {
    requested: true,
    ok: true,
    override: {
      scope: REPEAT_ASK_OVERRIDE_SCOPE,
      actor,
      operator_email: clean(input.operator_email) || null,
      reason,
      at: now,
      client_send_id: clean(input.client_send_id || objectMetadata(input.metadata).client_send_id) || null,
    },
  };
}

// ════════════════════════════════════════════════════════════════════════════
// CREATE QUEUE ROW
// ════════════════════════════════════════════════════════════════════════════

/**
 * The queue keys of one tap. A confirmed override (repeat asking price, or a
 * content/delivery warning) is a second row of the same tap, so it has its own
 * key; `earlier_keys` are the rows it follows.
 */
function manualSendQueueKeys({ client_send_id, operator_id = null, to_phone_number = null, repeat_ask_override = false, operator_override = false }) {
  const digest = crypto.createHash("sha256").update(`${clean(operator_id)}:${clean(to_phone_number)}:${client_send_id}`).digest("hex").slice(0, 40);
  const base = `inbox:send_now:cs:${digest}`;
  const all = [base, `${base}:repeat_ask_override`, `${base}:operator_override`, `${base}:repeat_ask_override:operator_override`];
  const queue_key = `${base}${repeat_ask_override ? ":repeat_ask_override" : ""}${operator_override ? ":operator_override" : ""}`;
  return { queue_key, earlier_keys: queue_key === base ? [] : all.filter((key) => key !== queue_key) };
}

/** A row of this tap that went out or still can. Unreadable is not "none". */
async function findUnfinishedSendOfThisTap(queue_keys, { supabase }) {
  try {
    const { data, error } = await supabase
      .from("send_queue")
      .select("id,queue_id,queue_key,queue_status,provider_message_id,failed_reason,metadata,created_at")
      .in("queue_key", queue_keys)
      .limit(queue_keys.length);
    if (error) return { ok: false };
    const rows = Array.isArray(data) ? data : [];
    const live = rows.find((row) => clean(row?.provider_message_id) || classifyManualSendRow(row) !== SEND_OUTCOME_STATES.FAILED);
    return { ok: true, row: live || null };
  } catch {
    return { ok: false };
  }
}

/** The carrier was called and we do not know what it did: never "failed", never an offer to send again. */
const OUTCOME_UNKNOWN_ANSWER = Object.freeze({
  ok: false,
  status: 409,
  error: "send_outcome_unknown",
  reason: "send_outcome_unknown",
  detail_reason: "TextGrid did not confirm this text. It may have reached the seller. Check before sending again.",
  provider_attempted: true,
  outcome_pending: true,
  hard_block: false,
  operator_override_allowed: false,
  delivery_status_display: "pending",
});

/**
 * TextGrid answered and said no: a 4xx (408 is a timeout), or a success page
 * whose message is already failed. The seller was not texted, whatever the
 * wording of the refusal. A timeout, a 5xx, an unreadable success page or a
 * missing message id is not a refusal.
 */
function carrierRefused(answer) {
  const http = Number(answer?.http_status ?? answer?.status) || 0;
  if (http >= 400 && http < 500) return http !== 408;
  if (http && (http < 200 || http >= 300)) return false;
  return [answer?.data?.status, answer?.raw?.status, answer?.status].some((status) =>
    ["failed", "undelivered", "rejected"].includes(clean(status).toLowerCase())
  );
}

const STATES_WITHOUT_A_CARRIER_CALL = Object.freeze([
  "created", "ready", "failed_retry_allowed", "failed_terminal", "suppressed", "no_send", "cancelled",
]);

/**
 * The dispatch refused because an EARLIER attempt of the same action exists that
 * may have reached the carrier. This request called nobody, but "not sent" would
 * be a claim nobody can make.
 */
function earlierCallMayHaveStarted({ stage, reason, state, delivery_possibility } = {}) {
  if (stage === "transport_authority") {
    return delivery_possibility !== "definitely_not_sent" || !STATES_WITHOUT_A_CARRIER_CALL.includes(clean(state));
  }
  return (
    stage === "attempt_allocation" &&
    ["ambiguous_outcome_absorbing", "state_forbids_attempt", "attempt_already_in_flight"].includes(reason)
  );
}

const SEND_CHECK_UNREADABLE_TEXT = "LeadCommand could not finish its check before sending, so this text was not sent. Press Send to try again.";
// The row could not be closed: recovery ends it unsent, but until then a second press may be refused.
const SEND_CHECK_UNREADABLE_NOT_CLOSED_TEXT = "LeadCommand could not finish its check before sending, so this text was not sent and will not go out later.";
// How long this tap owns its row before recovery may end it (the automatic claim's own limit).
const MANUAL_CLAIM_LEASE_MS = 10 * 60_000;
const CONVERSATION_ON_HOLD_TEXT = "LeadCommand has this conversation on hold, so this text was not sent.";

/**
 * Close a row our own dispatch check refused. Left `processing`, lease recovery
 * would queue it again and send later what the sender was told was stopped, and
 * a replay of the tap would read as still sending. Best effort: true only when
 * the database confirms this tap's own row was closed. A row left open is ended
 * unsent by lease recovery, which never re-queues a manual send.
 *
 * `outcome_unknown`: an earlier attempt may have texted the seller. The row then
 * ends like a carrier timeout: failed, never re-queued, read as not confirmed.
 */
async function closeRefusedRow(row, { supabase, lock_token, stage, reason, now, outcome_unknown = false, detail = null }) {
  const refusal = { stage, reason, at: now, ...(detail ? { detail } : {}) };
  // The same write each time, and only while this tap still holds the row.
  const write = () =>
    supabase
      .from("send_queue")
      .update({
        queue_status: outcome_unknown ? "failed" : "cancelled",
        // Not the gate's own code: some name the content filter, and this row was never filtered.
        failed_reason: outcome_unknown ? OUTCOME_UNKNOWN_ANSWER.reason : "stopped_before_provider",
        is_locked: false,
        locked_at: null,
        lock_token: null,
        updated_at: now,
        metadata: {
          ...objectMetadata(row.metadata),
          ...(outcome_unknown
            ? { failure_class: "provider_ambiguous_accept", no_sid_ambiguous_send: true, earlier_attempt_unconfirmed: refusal }
            : { dispatch_refused: refusal }),
        },
      })
      .eq("id", row.id)
      .eq("lock_token", lock_token)
      .select("id");
  let failure = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const { data, error } = await write();
      if (!error && (Array.isArray(data) ? data.length > 0 : Boolean(data))) return true;
      if (!error) {
        failure = { message: "row_no_longer_held_by_this_send" };
        break;
      }
      failure = error;
    } catch (error) {
      failure = error;
    }
    if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
  }
  logger.warn("inbox_send_now.refused_row_not_closed", { queue_row_id: row.id, message: failure?.message || null });
  return false;
}

/** The answer for a tap that already has a row: that row's outcome, as it is now. */
function replayedSendResult(row = {}, { queue_row_id = null } = {}) {
  const id = clean(row.id) || queue_row_id || null;
  const provider_message_id = clean(row.provider_message_id) || null;
  const state = classifyManualSendRow(row);
  const metadata = objectMetadata(row.metadata);
  const stopped_by_us =
    /^(cancelled|blocked|expired)/.test(clean(row.queue_status).toLowerCase()) ||
    metadata.provider_error?.failure_class === "local_refusal_before_request";
  const base = {
    idempotent_replay: true,
    // This request called no provider; the first one may have.
    provider_attempted:
      state !== SEND_OUTCOME_STATES.IN_FLIGHT && (Boolean(provider_message_id) || !stopped_by_us),
    queue_created: true,
    queue_inserted: true,
    queue_row_id: id,
    queue_id: clean(row.queue_id) || id,
    queue_key: clean(row.queue_key) || null,
    queue_status: clean(row.queue_status) || null,
    message_event_id: null,
    provider_message_id,
    provider_message_sid: provider_message_id,
    hard_block: false,
    operator_override_allowed: false,
    warning_codes: [],
    proof: null,
  };
  if (state === SEND_OUTCOME_STATES.SENT || state === SEND_OUTCOME_STATES.DELIVERED) {
    return { ...base, ok: true, status: 200, error: null, reason: null, delivery_status_display: state };
  }
  if (state === SEND_OUTCOME_STATES.IN_FLIGHT && isAmbiguousSendRow(row)) {
    return { ...base, ...OUTCOME_UNKNOWN_ANSWER };
  }
  if (state === SEND_OUTCOME_STATES.IN_FLIGHT) {
    return {
      ...base,
      ok: false,
      status: 409,
      error: "send_already_in_progress",
      reason: "send_already_in_progress",
      detail_reason: "This text is already being sent. LeadCommand did not send it a second time.",
      outcome_pending: true,
      delivery_status_display: "pending",
    };
  }
  const refusal = clean(metadata.dispatch_refused?.reason);
  if (refusal) {
    return { ...base, ok: false, status: 423, error: refusal, reason: refusal, delivery_status_display: "failed" };
  }
  const failure = mapProcessedManualSendFailure(
    isContentFilterFailureRow(row) ? "content_filter_blocked" : clean(row.failed_reason) || "failed",
    clean(row.failed_reason)
  );
  return {
    ...base,
    ok: false,
    status: failure.hard_block ? 423 : 409,
    error: failure.reason,
    reason: failure.reason,
    detail_reason: failure.detail_reason,
    hard_block: failure.hard_block,
    delivery_status_display: "failed",
  };
}

/**
 * Create a send_queue row for a manual inbox send-now action.
 *
 * Performs validation first. Returns 400 on invalid input.
 * Never creates a row with queue_status='queued' on validation failure.
 */
export async function createInboxSendNowQueueRow(input = {}, deps = {}) {
  const {
    insertImpl = insertSupabaseSendQueueRow,
    resolveFromImpl = resolveFromPhoneNumber,
    hardComplianceCheckImpl = isHardComplianceBlocked,
    checkBlacklistPriorFailureImpl = checkBlacklistPriorFailure,
    recentDeliveryFailuresImpl = shouldSuppressRecentDeliveryFailuresReconciled,
    supabase = defaultSupabase,
  } = deps;
  const insert_deps = { supabase, ...deps };

  const input_metadata = objectMetadata(input.metadata);
  const bypassed_queue_emergency_stop =
    asBoolean(input.bypassed_queue_emergency_stop, false) ||
    asBoolean(input_metadata.bypassed_queue_emergency_stop, false);
  const metadata_source = clean(input.source) || clean(input_metadata.source) || "manual_inbox";

  // ── Step 1: Resolve from_phone_number ──────────────────────────────
  const normalized_to = normalizePhone(clean(input.to_phone_number));
  let resolved_from = normalizePhone(clean(input.from_phone_number));
  if (!resolved_from || (normalized_to && resolved_from === normalized_to)) {
    resolved_from = await resolveFromImpl({
      thread_key: clean(input.thread_key),
      to_phone_number: normalized_to,
      textgrid_number_id: clean(input.textgrid_number_id) || null,
      market: clean(input.market) || null,
      supabase,
    });
  }

  // ── Step 1b: STICKY THREAD SENDER (owner decision 2026-10-02) ──────
  // An established conversation keeps its own sender while it is eligible;
  // a sender proposed per message (the composer's client-side pick) never
  // rotates it. An ineligible thread sender is replaced by the highest-
  // priority eligible routing fallback (Sender Routing 2.0 when its gate is
  // on, else the campaign router) and the new relationship is persisted with
  // a reason. Nothing eligible -> refused (423), never sent.
  // (No sender resolved at all keeps today's missing_routing path below.)
  if (clean(input.thread_key) && resolved_from) {
    const resolveSticky = deps.resolveStickyThreadSenderImpl || resolveStickyThreadSender;
    const sticky = await resolveSticky(
      {
        thread_key: clean(input.thread_key),
        proposed_from: resolved_from || null,
        market: clean(input.market || input_metadata.market) || null,
        state: clean(input.property_address_state || input_metadata.property_address_state) || null,
        property_id: clean(input.property_id || input_metadata.property_id) || null,
        canonical_market_id: clean(input.canonical_market_id || input_metadata.canonical_market_id) || null,
      },
      // Operator send = CONVERSATIONAL: the thread sender at its cold cap still sends.
      { ...deps, supabase, send_class: "conversational" }
    );
    if (!sticky.ok) {
      // The specific reason when one sender was rejected and nothing could
      // stand in for it (blocked / paused / cooling / …), else the generic one.
      const refusal = sticky.sender_reason === "outbound_number_blocked_by_operator"
        ? "blocked_sender_number"
        : sticky.sender_reason || sticky.reason;
      logger.warn("inbox_send_now.sender_unresolved", { thread_key: clean(input.thread_key) || null, reason: refusal });
      return {
        ok: false,
        status: 423,
        error: refusal,
        reason: refusal,
        detail_reason: sticky.detail || sticky.reason,
        sender_reason: sticky.sender_reason || null,
        queue_created: false,
        queue_inserted: false,
        queue_row_id: null,
        queue_id: null,
        queue_status: null,
        provider_attempted: false,
      };
    }
    if (sticky.phone !== resolved_from) {
      logger.info("inbox_send_now.sender_sticky", { thread_key: clean(input.thread_key) || null, decision: sticky.decision, proposed_mask: maskPhoneForLog(resolved_from), chosen_mask: maskPhoneForLog(sticky.phone) });
    }
    resolved_from = sticky.phone;
  }

  // ── Step 1c: THE CANONICAL SENDER DISPATCH ELIGIBILITY — unconditional ──
  // A manual send never leaves from a number the canonical eligibility
  // rejects: operator-blocked (system_control.sms_blocked_sender_numbers /
  // SMS_BLOCKED_SENDER_NUMBERS), not in the fleet, paused, cooling,
  // health-blocked or at its daily limit — whichever priority resolved it,
  // the thread's own number included. This path calls the provider directly,
  // so the runner never saw it (2026-09-30..10-01: 11 manual sends from
  // blocked Miami •••5670). Refused BEFORE any row exists, with a 423
  // refusal — never ok:true. Unreadable blocklist / fleet -> refused.
  if (resolved_from) {
    const verdict = await evaluateManualSendSender(resolved_from, { ...deps, supabase });
    if (!verdict.ok) {
      const refusal = verdict.reason === "outbound_number_blocked_by_operator" ? "blocked_sender_number" : verdict.reason;
      logger.warn("inbox_send_now.sender_refused", {
        thread_key: clean(input.thread_key) || null,
        from_mask: maskPhoneForLog(resolved_from),
        reason: refusal,
      });
      return {
        ok: false,
        status: 423,
        error: refusal,
        reason: refusal,
        detail_reason: refusal === "blocked_sender_number"
          ? `Sending number ${maskPhoneForLog(resolved_from)} is blocked by the operator; nothing was sent`
          : `Sending number ${maskPhoneForLog(resolved_from)} is not eligible to send (${refusal}); nothing was sent`,
        blocked_sender_number: refusal === "blocked_sender_number" ? resolved_from : null,
        queue_created: false,
        queue_inserted: false,
        queue_row_id: null,
        queue_id: null,
        queue_status: null,
        provider_attempted: false,
      };
    }
  }

  const request_log = {
    thread_key: clean(input.thread_key) || null,
    to_phone_number: normalizePhone(clean(input.to_phone_number)) || null,
    from_phone_number: resolved_from || null,
    message_body_length: clean(input.message_body).length,
    action: clean(input.action) || "send_now",
    operator_override: asBoolean(input.operator_override, false) || asBoolean(input.force, false),
  };

  logger.info("inbox_send_now.requested", request_log);

  // ── Step 2: Validate ────────────────────────────────────────────────
  const validation = validateInboxSendNowPayload(input, resolved_from);
  if (!validation.ok) {
    // Insert audit row with paused_invalid_queue_row status
    // but NEVER queue_status='queued'
    let audit_insert = null;
    try {
      audit_insert = await insertImpl(
        {
          queue_key: `inbox:send_now:failed:${clean(input.thread_key) || "unknown"}:${Date.now()}`,
          queue_status: "paused_invalid_queue_row",
          scheduled_for: nowIso(),
          message_body: clean(input.message_body) || "",
          to_phone_number: normalizePhone(clean(input.to_phone_number)) || null,
          from_phone_number: resolved_from || null,
          thread_key: clean(input.thread_key) || null,
          metadata: {
            source: metadata_source,
            send_source: metadata_source,
            action: "send_now",
            created_from: "leadcommand_inbox",
            ...(clean(input.action).toLowerCase() === "send_now" || !clean(input.action)
              ? { manual_operator_send: true, ...operatorIdentityMetadata(manualSendOperatorIdentity(deps.operator, input)) }
              : {}),
            ...(bypassed_queue_emergency_stop ? { bypassed_queue_emergency_stop: true } : {}),
            validation_error: validation.error,
            input_preview: {
              thread_key: clean(input.thread_key)?.slice(0, 40) || null,
              message_body_length: clean(input.message_body)?.length || 0,
            },
          },
        },
        insert_deps
      ).catch(() => null);
    } catch {
      // Non-critical - audit row best-effort
    }

    const queue_row_id =
      audit_insert?.queue_row_id ||
      audit_insert?.queue_item_id ||
      audit_insert?.item_id ||
      null;
    const queue_inserted = Boolean(queue_row_id);
    const validation_error = clean(validation.error) || "invalid_payload";
    const validation_reason =
      validation_error === "SAME_FROM_TO_NUMBER"
        ? "SAME_FROM_TO_NUMBER"
        : mapValidationErrorToReason(validation_error);

    const proof = buildManualSendProof({
      input,
      queue_inserted,
      queue_row_id,
      queue_status: queue_inserted ? "paused_invalid_queue_row" : null,
      detail_reason: validation_error,
    });

    logger.warn("inbox_send_now.early_exit", {
      ...request_log,
      reason: validation_reason,
      detail_reason: validation_error,
      queue_inserted,
      queue_row_id,
      queue_status: queue_inserted ? "paused_invalid_queue_row" : null,
    });

    return {
      ok: false,
      status: 400,
      error: validation_reason,
      reason: validation_reason,
      detail_reason: validation_error,
      queue_created: false,
      queue_inserted,
      queue_row_id,
      queue_id: queue_row_id,
      queue_status: queue_inserted ? "paused_invalid_queue_row" : null,
      proof,
    };
  }

  const { normalized } = validation;
  const operator_override = normalized.operator_override || normalized.force;
  const is_manual_send_now =
    normalized.manual_operator_send === true ||
    clean(normalized.action).toLowerCase() === "send_now" ||
    clean(normalized.action).toLowerCase() === "send_ownership_check" ||
    normalized.source === "map_command";
  const warning_codes = [];

  // ── Step 2b: the audited repeat-asking-price override (if requested) ──
  // Validated before anything else happens; it only ever reaches the
  // repeat-asking-price guard. Every gate below runs exactly as without it.
  const repeat_ask = buildRepeatAskOverride(input, { manual_operator_send: is_manual_send_now });
  if (repeat_ask.requested && !repeat_ask.ok) {
    logger.warn("inbox_send_now.early_exit", { ...request_log, reason: repeat_ask.reason, queue_inserted: false });
    return {
      ok: false,
      status: repeat_ask.status,
      error: repeat_ask.reason,
      reason: repeat_ask.reason,
      queue_created: false,
      queue_inserted: false,
    };
  }
  if (repeat_ask.ok) {
    logger.info("inbox_send_now.repeat_ask_override_requested", {
      thread_key: normalized.thread_key,
      actor: repeat_ask.override.actor,
      reason_length: repeat_ask.override.reason.length,
      at: repeat_ask.override.at,
    });
  }

  // ── Step 3a: non-bypassable compliance guard ───────────────────────
  const compliance_block = await hardComplianceCheckImpl({
    thread_key: normalized.thread_key,
    to_phone_number: normalized.to_phone_number,
    supabase,
  });
  if (compliance_block.degraded) {
    warning_codes.push(compliance_block.degradation_reason || "suppression_lookup_degraded");
  }
  if (compliance_block.blocked) {
    const proof = buildManualSendProof({
      input,
      normalized,
      queue_inserted: false,
      detail_reason: compliance_block.reason,
      warning_codes,
    });
    logger.warn("inbox_send_now.early_exit", {
      ...request_log,
      reason: "compliance_blocked",
      detail_reason: compliance_block.reason,
      queue_inserted: false,
    });
    return {
      ok: false,
      status: 423,
      error: "compliance_blocked",
      reason: "compliance_blocked",
      detail_reason: compliance_block.reason,
      queue_created: false,
      queue_inserted: false,
      proof,
    };
  }

  const can_send_impl = deps.canSendImpl || deps.canSend || canSend;
  const send_gate = await can_send_impl(normalized, { supabase });
  if (!send_gate.ok) {
    const gate_status =
      ["phone_suppressed", "thread_paused_review", "thread_quarantined", "suppression_check_unavailable"].includes(
        send_gate.reason
      )
        ? 423
        : 400;
    const proof = buildManualSendProof({
      input,
      normalized,
      queue_inserted: false,
      detail_reason: send_gate.reason,
      warning_codes,
    });
    logger.warn("inbox_send_now.early_exit", {
      ...request_log,
      reason: send_gate.reason,
      queue_inserted: false,
    });
    return {
      ok: false,
      status: gate_status,
      error: send_gate.reason,
      reason: send_gate.reason,
      queue_created: false,
      queue_inserted: false,
      proof,
    };
  }

  // ── Step 3b: Delivery-failure safety guard (reconciled) ────────────
  // POLICY (founder 2026-11-26): a person's content-filter lock clearance
  // authorizes ONE manual send through the lock (Step 4a) and through THIS
  // repeated-failure suppression, which those same content-filter / transport
  // failures caused. For a manual send this guard is advisory (a warning code
  // on the row), so the cleared send is not stopped here. If it is ever made
  // binding for manual sends, it must still let a valid clearance through for
  // failure_kinds made only of content_filter / transport. A clearance never
  // reaches the opt-out / suppression-list / DNC / 21610-blacklist /
  // eligibility checks: those run before and after this step unchanged.
  // Block sends to numbers that have recently hit 21610 blacklist or repeated
  // delivery_failed thresholds. Non-fatal: guard errors never block the send.
  try {
    const blacklist_check = await checkBlacklistPriorFailureImpl(
      {
        to_phone_number: normalized.to_phone_number,
        from_phone_number: normalized.from_phone_number,
      },
      { supabase }
    );
    if (blacklist_check.blocked) {
      logger.warn("inbox_send_blocked", {
        reason: "provider_blacklist_pair",
        from_phone_number: normalized.from_phone_number,
        to_phone_number: normalized.to_phone_number,
        prior_blacklist_count: blacklist_check.count,
      });
      warning_codes.push("provider_blacklist_pair");
    }

    const suppression_check = await recentDeliveryFailuresImpl({
      thread_key: normalized.thread_key,
      to_phone_number: normalized.to_phone_number,
      from_phone_number: normalized.from_phone_number,
      supabase,
    });
    if (suppression_check.suppress) {
      warning_codes.push("recent_delivery_failures");
      logger.warn(
        operator_override || is_manual_send_now
          ? "inbox_send_override"
          : "inbox_send_blocked",
        {
          reason: operator_override || is_manual_send_now
            ? "recent_delivery_failures_bypassed"
            : "recent_delivery_failures",
          thread_key: normalized.thread_key,
          from_phone_number: normalized.from_phone_number,
          to_phone_number: normalized.to_phone_number,
          recent_failure_count: suppression_check.pair_count ?? suppression_check.recipient_count,
          suppression_window: suppression_check.window,
          suppression_reason: suppression_check.reason,
        }
      );
      if (!operator_override && !is_manual_send_now) {
        const proof = buildManualSendProof({
          input,
          normalized,
          queue_inserted: false,
          detail_reason: suppression_check.reason,
          warning_codes,
        });
        return {
          ok: false,
          status: 423,
          error: "recent_delivery_failures",
          reason: "recent_delivery_failures",
          detail_reason: suppression_check.reason,
          queue_created: false,
          queue_inserted: false,
          proof,
        };
      }
    }
  } catch (guard_err) {
    // Advisory guard for a manual send (the binding burst controls are Step
    // 4a, which fails closed on the same table).
    logger.warn("inbox_send_guard_check_failed", {
      message: guard_err?.message || "unknown_error",
      to_phone_number: normalized.to_phone_number,
    });
  }

  // ── Step 3c: MANUAL OFFER AUTHORITY (P0 2026-10-16, off by default) ──
  // A dollar amount in a manual body is judged against the property's Decision
  // Engine ceiling / valuation. Mode lives in system_control
  // manual_offer_guard_mode (off | shadow | enforce); absent or unreadable is
  // OFF and changes nothing. Under enforce a violation is refused unless the
  // request carries a complete offer_override {reason, approval_ref,
  // operator_id}; the generic operator_override / force booleans never satisfy
  // it. Historical rows are never touched: this runs only before a new insert.
  const offer_guard = await (deps.manualOfferGuardImpl || runManualOfferGuard)({
    input,
    normalized,
    supabase,
    getSystemValue: deps.getSystemValue || (hasSupabaseConfig() ? getSystemValue : async () => null),
  });
  if (offer_guard?.decision === "refused") {
    const proof = buildManualSendProof({
      input,
      normalized,
      queue_inserted: false,
      detail_reason: offer_guard.override_rejection || "override_missing",
      warning_codes,
    });
    logger.warn("inbox_send_now.early_exit", {
      ...request_log,
      reason: MANUAL_OFFER_REFUSAL_REASON,
      detail_reason: offer_guard.override_rejection || "override_missing",
      max_amount: offer_guard.record?.max_amount ?? null,
      violations: offer_guard.record?.violations || [],
      queue_inserted: false,
    });
    return {
      ok: false,
      status: 423,
      error: MANUAL_OFFER_REFUSAL_REASON,
      reason: MANUAL_OFFER_REFUSAL_REASON,
      detail_reason: offer_guard.override_rejection || "override_missing",
      override_required: true,
      override_missing_fields: offer_guard.override_missing_fields || [],
      manual_offer_guard: offer_guard.record,
      queue_created: false,
      queue_inserted: false,
      proof,
    };
  }
  if (offer_guard?.warning_code) warning_codes.push(offer_guard.warning_code);
  const offer_override = offer_guard?.decision === "overridden" ? offer_guard.override : null;

  // ── Step 4: Insert queue row ────────────────────────────────────────
  const now = nowIso();
  const scheduled_for_value = clean(input.scheduled_for || input.scheduled_for_utc);
  const scheduled_ms = scheduled_for_value ? Date.parse(scheduled_for_value) : NaN;
  const dispatches_later =
    Number.isFinite(scheduled_ms) && scheduled_ms > Date.parse(now) + 1000;

  // ONE TAP, ONE ROW. An immediate operator send is keyed by its client_send_id,
  // and send_queue.queue_key is unique: the same tap arriving twice (double tap,
  // lost response, network retry) finds the first row instead of writing another.
  // Set by executeManualInboxSendNow, never by the caller's payload.
  const client_send_id = clean(input.client_send_id || input_metadata.client_send_id);
  const immediate_operator_send =
    deps.immediate_operator_send === true && !dispatches_later && deps.operator?.authenticated === true;
  if (immediate_operator_send && client_send_id) {
    const keys = manualSendQueueKeys({ client_send_id, operator_id: deps.operator?.id, to_phone_number: normalized.to_phone_number, repeat_ask_override: repeat_ask.ok === true, operator_override });
    normalized.queue_key = keys.queue_key;
    if (keys.earlier_keys.length) {
      const earlier = await findUnfinishedSendOfThisTap(keys.earlier_keys, { supabase });
      if (!earlier.ok) {
        return {
          ok: false,
          status: 503,
          error: "send_outcome_lookup_failed",
          reason: "send_outcome_lookup_failed",
          detail_reason: "LeadCommand stopped this text. It was not sent. LeadCommand could not check whether this text already went out.",
          queue_created: false,
          queue_inserted: false,
          provider_attempted: false,
        };
      }
      if (earlier.row) return replayedSendResult(earlier.row);
    }
  }
  // Founder decision F5: the verified owner's own immediate send is not stopped
  // by the lock, the cap or the similar-text guard. It must carry a
  // client_send_id, because that is then what stops a double send.
  const owner_send = immediate_operator_send && Boolean(client_send_id) && isVerifiedOwnerPrincipal(deps.operator);

  const queue_id = immediate_operator_send && client_send_id ? normalized.queue_key : clean(input.queue_id) || normalized.queue_key;
  const transport_fingerprint = buildTransportFingerprint({
    to_phone_number: normalized.to_phone_number,
    message_body: normalized.message_body,
    now: Date.now(),
  });

  // ── Step 4a: MANUAL SEND BURST CONTROLS (P0 round 4, 2026-09-24 incident) ──
  // Replaces the exact-body / 5-minute-bucket duplicate guard, which ignored
  // failed rows and let the send through when its query errored. One read of
  // the thread's send_queue history decides (manual-send-burst-guard.js):
  //   * content-filter lock   -- every row this function writes; cleared only
  //                              by a person (content_filter_lock_clearance)
  //   * attempt cap + cooldown -- every row this function writes; failed
  //                              attempts count
  //   * duplicate guard        -- every row this function writes; per thread,
  //                              failed rows included, similar bodies
  // An unreadable history refuses. No row is written for a refused attempt.
  //
  // EVERY ACTION, EVERY SOURCE, EVERY SCHEDULE (review task_e46cf83a). Every
  // caller of this function is an operator path that creates a seller-thread
  // send: Cockpit send-now / map command (via executeManualInboxSendNow),
  // Cockpit queue-reply / auto-reply / schedule-reply, and
  // POST /api/internal/inbox/send-now with any action. Round 4 applied the
  // lock and the cap only when is_manual_send_now and not scheduled ahead, so
  // queue_reply / auto_reply rows (queued, scheduled_for = now) and scheduled
  // replies skipped both. Nothing here depends on the action any more. The lock
  // is also re-checked at dispatch (final-dispatch-gate.js) for every row.
  const operator_identity = manualSendOperatorIdentity(deps.operator, input);
  const clearance = buildContentFilterLockClearance(input, {
    operator: deps.operator ?? null,
    server_actor: clean(input.repeat_ask_override_actor) || null,
    now,
  });
  const burst_guard = deps.manualSendBurstGuardImpl || runManualSendBurstGuard;
  // The ONLY case that does not read: the test runtime driving this function
  // with the default client and no Supabase configuration (a placeholder URL
  // that no real deployment has). Never outside NODE_ENV=test, so a production
  // runtime always reads and refuses when the read fails.
  const unconfigured_test_client =
    process.env.NODE_ENV === "test" && supabase === defaultSupabase && !hasSupabaseConfig();
  let burst = null;
  try {
    burst = await burst_guard(
      {
        thread_key: normalized.thread_key,
        to_phone_number: normalized.to_phone_number,
        message_body: normalized.message_body,
        clearance,
        owner_send,
        now,
      },
      {
        supabase,
        getSystemValue: deps.getSystemValue || (hasSupabaseConfig() ? getSystemValue : async () => null),
        live_reads: await finalGateFactsApply(supabase),
        ...(unconfigured_test_client
          ? { readHistory: async () => ({ ok: true, rows: [], skipped: true }) }
          : {}),
      }
    );
  } catch (burst_error) {
    burst = {
      ok: false,
      status: 423,
      reason: MANUAL_BURST_REASONS.HISTORY_UNREADABLE,
      detail_reason: "The manual send burst check failed to run, so nothing was sent.",
      history_error: burst_error?.message || "burst_guard_threw",
    };
  }
  if (!burst?.ok) {
    // The text the guard found may be this very tap, sent or still unconfirmed:
    // then the answer is that text's outcome, not "it was not sent".
    if (immediate_operator_send && client_send_id) {
      const same_tap = await findUnfinishedSendOfThisTap([normalized.queue_key], { supabase });
      if (same_tap.row) return replayedSendResult(same_tap.row);
    }
    const reason = clean(burst?.reason) || MANUAL_BURST_REASONS.HISTORY_UNREADABLE;
    const detail_reason = clean(burst?.detail_reason) || reason;
    const proof = buildManualSendProof({
      input,
      normalized,
      queue_inserted: false,
      detail_reason,
      warning_codes,
    });
    logger.warn("inbox_send_now.early_exit", {
      ...request_log,
      reason,
      detail_reason: burst?.detail_code || reason,
      operator_id: operator_identity.id,
      attempt_cap: burst?.attempt_cap || null,
      content_filter_lock: burst?.content_filter_lock || null,
      duplicate: burst?.duplicate || null,
      history_error: burst?.history_error || null,
      queue_inserted: false,
    });
    return {
      ok: false,
      status: burst?.status || 423,
      error: reason,
      reason,
      // Shown to the operator (Cockpit forwards detail_reason): what stopped
      // the send and what has to happen next.
      detail_reason,
      message: detail_reason,
      hard_block: true,
      manual_send_burst: {
        guard_version: burst?.guard_version || null,
        attempt_cap: burst?.attempt_cap || null,
        content_filter_lock: burst?.content_filter_lock || null,
        clearance_required: burst?.clearance_required === true,
        duplicate: burst?.duplicate || null,
        history_error: burst?.history_error || null,
      },
      queue_created: false,
      queue_inserted: false,
      proof,
    };
  }
  // Persisted only when a lock actually existed and this person cleared it: the
  // row is the durable audit record, and a later content-filter block on the
  // thread (newer than this row) locks it again.
  const content_filter_lock_cleared =
    burst?.content_filter_lock_cleared === true && clearance?.ok === true
      ? { ...clearance.clearance, cleared_lock: burst.content_filter_lock || null }
      : null;

  // The owner sent past a lock: recorded on the row, with the block it passed.
  // The dispatch check lets this row (and only this row) through that block. Not
  // a clearance: the thread stays locked for everyone else.
  const owner_sent_past_lock =
    owner_send && burst?.owner_past_lock?.locked === true
      ? {
          actor: operator_identity.id,
          at: now,
          blocked_row_id: burst.owner_past_lock.blocked_row_id || null,
          blocked_at: burst.owner_past_lock.blocked_at || null,
          client_send_id,
          queue_key: normalized.queue_key,
          guard_version: burst.guard_version || null,
        }
      : null;

  /*
   * DURABLE IDENTITY FOR A ROW THAT DISPATCHES LATER.
   *
   * `resolveQueueRowIdentity` refuses to send any row whose action it cannot
   * name, and it reads that name from metadata. An IMMEDIATE send gets one on
   * the dispatch path (resolveOperatorAction, further down this file). A
   * SCHEDULED row never reaches that path: it is written here and collected
   * minutes or hours later by the queue processor, which has only the row.
   *
   * So every inbox-scheduled message parked at `queue_row_identity_underivable`
   * and was claimed, refused and requeued on every cycle, indefinitely. 22 such
   * rows were live on 2026-09-23; none could ever have sent.
   *
   * `client_send_id` was already persisted, but under a key the identity
   * resolver does not read -- the value was present and carried no authority.
   * It becomes the idempotency key here, so retries of one click collapse onto
   * one action, which is the contract operator-action-store already documents.
   */
  const existing_anchor = clean(
    input_metadata.decision_id ||
      input_metadata.follow_up_id ||
      input_metadata.operator_action_id ||
      input_metadata.canary_run_id ||
      input.campaign_target_id
  );

  /*
   * ONLY A ROW THAT DISPATCHES LATER ACTUALLY NEEDS THE ANCHOR PERSISTED.
   *
   * An immediate send resolves its own operator action further down this file,
   * on the dispatch path, and never consults the queue row's metadata to do it.
   * A scheduled row is the opposite: it is written here and collected minutes
   * or hours later by a process that has nothing but the row.
   *
   * That asymmetry decides what a failure to record the action MEANS. For a
   * scheduled row it is fatal -- writing it anyway produces exactly the
   * stranded row this fixes. For an immediate row it is cosmetic, and refusing
   * would take every operator send offline for the duration of an unrelated
   * `seller_operator_actions` outage. The first version of this refused in both
   * cases; that blast radius was wrong, and nine existing tests said so.
   */
  let operator_action_id = clean(input_metadata.operator_action_id) || null;
  if (!existing_anchor) {
    // An automated row names itself (decision_id / follow_up_id / campaign
    // target); stamping an operator action over one of those would relabel a
    // machine send as a human one, so this runs only when nothing else does.
    const resolve_action = deps.resolveOperatorAction || resolveOperatorAction;
    let resolved = null;
    try {
      resolved = await resolve_action(
        {
          // One of the three values seller_operator_actions_type_valid permits.
          // "manual_inbox_send_now" belongs to the immediate dispatch path
          // below; a queue row an operator composed and scheduled is an
          // operator_reply.
          action_type: "operator_reply",
          request_idempotency_key: clean(
            input.client_send_id || input_metadata.client_send_id
          ),
          thread_key: normalized.thread_key,
          to_phone_number: normalized.to_phone_number,
          operator_email: clean(input.operator_email) || null,
          // An offer above the engine's authority goes out only under an
          // explicit override; the action row is its durable audit record.
          ...(offer_override
            ? {
                operator_note: `manual_offer_override approval_ref=${offer_override.approval_ref} operator_id=${offer_override.operator_id} max_amount=${offer_guard.record?.max_amount ?? ""} violations=${(offer_guard.record?.violations || []).join(",")} reason=${offer_override.reason}`.slice(0, 1000),
              }
            : {}),
        },
        { supabase }
      );
    } catch (action_error) {
      // The store contract is {ok:false}, but a malformed client throws. Treat
      // a throw as the failure it is rather than letting it escape and turn a
      // recoverable bookkeeping problem into a failed send.
      resolved = { ok: false, reason: action_error?.message || "operator_action_threw" };
    }

    if (resolved?.ok) {
      operator_action_id = resolved.operator_action_id;
    } else if (offer_override) {
      // An override that cannot be audited is not an override.
      logger.error("inbox_send_now.offer_override_not_audited", {
        ...request_log,
        reason: resolved?.reason || "operator_action_store_error",
      });
      return {
        ok: false,
        status: 503,
        error: "manual_offer_override_not_audited",
        reason: "manual_offer_override_not_audited",
        detail_reason: resolved?.reason || "operator_action_store_error",
        queue_created: false,
        queue_inserted: false,
      };
    } else if (dispatches_later) {
      logger.error("inbox_send_now.operator_action_not_durable", {
        ...request_log,
        reason: resolved?.reason || "operator_action_store_error",
        scheduled_for: scheduled_for_value,
      });
      return {
        ok: false,
        status: 503,
        error: "operator_action_not_durable",
        reason: "operator_action_not_durable",
        detail_reason: resolved?.reason || "operator_action_store_error",
        queue_created: false,
        queue_inserted: false,
      };
    } else {
      // Immediate send: proceed unanchored. The dispatch path will mint its own
      // operator action, so this row loses observability, not deliverability.
      logger.warn("inbox_send_now.operator_action_unavailable_immediate", {
        ...request_log,
        reason: resolved?.reason || "operator_action_store_error",
      });
    }
  }

  let queue_result;
  try {
    queue_result = await insertImpl(
      {
        queue_key: normalized.queue_key,
        queue_id,
        queue_status: "queued",
        // A caller-supplied schedule is authoritative for ALL THREE instant
        // columns. Pinning utc/local to `now` while scheduled_for pointed at a
        // future instant left the row internally inconsistent, and any reader
        // falling back to scheduled_for_utc/_local saw an already-due message.
        scheduled_for: clean(input.scheduled_for) || now,
        scheduled_for_utc: clean(input.scheduled_for_utc) || clean(input.scheduled_for) || now,
        scheduled_for_local: clean(input.scheduled_for_local) || clean(input.scheduled_for) || now,
        timezone: clean(input.timezone) || "America/Chicago",
        send_priority: 10,
        is_locked: false,
        retry_count: 0,
        max_retries: 3,
        message_body: normalized.message_body,
        message_text: normalized.message_text || normalized.message_body,
        to_phone_number: normalized.to_phone_number,
        from_phone_number: normalized.from_phone_number,
        thread_key: normalized.thread_key,
        type: normalized.type,
        message_type: normalized.message_type,
        use_case_template: normalized.use_case_template,
        master_owner_id: normalized.master_owner_id,
        property_id: normalized.property_id,
        prospect_id: normalized.prospect_id,
        phone_id: normalized.phone_id,
        phone_number_id: normalized.phone_number_id,
        textgrid_number_id: normalized.textgrid_number_id,
        market_id: normalized.market_id,
        character_count: normalized.message_body.length,
        touch_number: 1,
        dnc_check: "✅ Cleared",
        delivery_confirmed: "⏳ Pending",
        seller_first_name: normalized.seller_first_name,
        seller_display_name: normalized.seller_display_name,
        agent_name: normalized.agent_name,
        sms_agent_id: normalized.sms_agent_id,
        selected_agent_id: normalized.selected_agent_id,
        template_id: normalized.template_id,
        selected_template_id: normalized.selected_template_id,
        template_key: normalized.template_key,
        template_source: normalized.template_source,
        language: normalized.language,
        rendered_message: normalized.rendered_message,
        property_address: normalized.property_address,
        source: normalized.source,
        send_source: normalized.send_source,
        created_from: normalized.created_from,
        metadata: {
          ...normalized.metadata,
          transport_fingerprint,
          manual_send_warning_codes: warning_codes,
          client_send_id: clean(input.client_send_id || input.metadata?.client_send_id) || null,
          // Read by resolveQueueRowIdentity; without it the row never dispatches.
          ...(operator_action_id ? { operator_action_id } : {}),
          operator_override: operator_override ? true : false,
          ...(bypassed_queue_emergency_stop ? { bypassed_queue_emergency_stop: true } : {}),
          ...(repeat_ask.ok ? { repeat_ask_override: repeat_ask.override } : {}),
          ...(offer_guard?.record ? { manual_offer_guard: offer_guard.record } : {}),
          // P0 round 4: who pressed Send (server identity only), and the
          // burst-guard verdict this row was written under.
          // Every operator row (any action) records who wrote it, so a cleared
          // queue / auto / scheduled reply carries the same audit as send-now.
          ...operatorIdentityMetadata(operator_identity),
          ...(content_filter_lock_cleared ? { content_filter_lock_clearance: content_filter_lock_cleared } : {}),
          ...(owner_sent_past_lock ? { [OWNER_PAST_LOCK_MARKER]: owner_sent_past_lock } : {}),
          // Counts this row against the per-thread attempt cap while it waits
          // (queued / scheduled), whatever its action. Server-written.
          [OPERATOR_SEND_MARKER]: true,
          manual_send_burst_guard: {
            version: burst?.guard_version || null,
            lock_and_cap_applied: !owner_send,
            ...(owner_send ? { owner_send: true } : {}),
            action: clean(normalized.action) || null,
            config: burst?.config || null,
          },
        },
      },
      insert_deps
    );
  } catch (insert_error) {
    const proof = buildManualSendProof({
      input,
      normalized,
      queue_inserted: false,
      detail_reason: insert_error?.message || "unknown_error",
      warning_codes,
    });
    logger.error("inbox_send_now.early_exit", {
      ...request_log,
      reason: "queue_insert_failure",
      detail_reason: insert_error?.message || "unknown_error",
      queue_inserted: false,
    });
    return {
      ok: false,
      status: 500,
      error: "queue_insert_failure",
      reason: "queue_insert_failure",
      detail_reason: insert_error?.message || "unknown_error",
      message: insert_error?.message || "unknown_error",
      queue_created: false,
      queue_inserted: false,
      proof,
    };
  }

  const queue_row_id =
    queue_result?.queue_row_id ||
    queue_result?.queue_item_id ||
    queue_result?.item_id ||
    null;

  // This tap already has its row: report that row, never claim or send it again.
  if (immediate_operator_send && client_send_id && queue_result?.idempotent_replay === true && !repeatAskBlockOf(queue_result?.raw)) {
    logger.info("inbox_send_now.idempotent_replay", { ...request_log, queue_row_id, queue_status: clean(queue_result?.raw?.queue_status) || null });
    return replayedSendResult(queue_result.raw || {}, { queue_row_id });
  }

  // ── Step 4b: the repeat-asking-price guard's verdict ─────────────────
  // block_repeat_asking_price() is a BEFORE trigger that CANCELS (never raises),
  // so the insert "succeeds" with queue_status='cancelled'. Reporting that as
  // queued would be the 423→ok:true lie again: report the block, and whether the
  // audited override can be offered (manual send-now only; never when the guard
  // cancelled a no-response follow-up because the seller replied).
  const repeat_block = repeatAskBlockOf(queue_result?.raw);
  if (queue_result?.ok !== false && repeat_block) {
    const proof = buildManualSendProof({
      input,
      normalized,
      queue_inserted: true,
      queue_row_id,
      queue_status: "cancelled",
      detail_reason: repeat_block.paused_reason,
      warning_codes,
    });
    logger.warn("inbox_send_now.early_exit", {
      ...request_log,
      reason: "repeat_asking_price_blocked",
      detail_reason: repeat_block.paused_reason,
      queue_inserted: true,
      queue_row_id,
      queue_status: "cancelled",
    });
    return {
      ok: false,
      status: 409,
      error: "repeat_asking_price_blocked",
      reason: "repeat_asking_price_blocked",
      detail_reason: repeat_block.paused_reason,
      queue_created: false,
      queue_inserted: true,
      queue_row_id,
      queue_id: queue_result?.queue_id || queue_row_id,
      queue_key: normalized.queue_key,
      queue_status: "cancelled",
      repeat_ask_override_allowed: is_manual_send_now && !repeat_block.seller_replied && !repeat_ask.ok,
      proof,
      result: queue_result,
    };
  }

  if (queue_result?.ok === false) {
    const reason = clean(queue_result?.reason) === "duplicate_blocked"
      ? "duplicate_blocked"
      : "queue_insert_failure";
    const detail_reason = clean(queue_result?.reason) || null;
    const proof = buildManualSendProof({
      input,
      normalized,
      queue_inserted: false,
      queue_row_id,
      queue_status: clean(queue_result?.raw?.queue_status) || null,
      detail_reason,
      warning_codes,
    });
    logger.warn("inbox_send_now.early_exit", {
      ...request_log,
      reason,
      detail_reason,
      queue_inserted: false,
      queue_row_id,
      queue_status: clean(queue_result?.raw?.queue_status) || null,
    });
    return {
      ok: false,
      status: reason === "duplicate_blocked" ? 423 : 500,
      error: reason,
      reason,
      detail_reason,
      queue_created: false,
      queue_inserted: false,
      queue_row_id,
      queue_id: queue_result?.queue_id || queue_row_id,
      queue_key: normalized.queue_key,
      queue_status: clean(queue_result?.raw?.queue_status) || null,
      proof,
      result: queue_result,
    };
  }

  const proof = buildManualSendProof({
    input,
    normalized,
    queue_inserted: true,
    queue_row_id,
    queue_status: "queued",
    warning_codes,
  });
  logger.info("inbox_send_now.inserted", {
    ...request_log,
    queue_inserted: true,
    queue_row_id,
    queue_id: queue_result?.queue_id || queue_id,
    queue_key: normalized.queue_key,
    queue_status: "queued",
    warning_codes,
  });

  return {
    ok: queue_result?.ok !== false,
    status: queue_result?.ok !== false ? 200 : 400,
    error: queue_result?.ok !== false
      ? null
      : (queue_result?.reason || "queue_insert_failed"),
    reason: null,
    queue_created: queue_result?.ok !== false,
    queue_inserted: queue_result?.ok !== false,
    queue_row_id,
    queue_id: queue_result?.queue_id || queue_id,
    queue_key: normalized.queue_key,
    queue_status: "queued",
    warning_codes,
    proof,
    result: queue_result,
  };
}

/**
 * The canonical sender verdict for a manual send: the fleet row (true sends
 * today) + the strict blocklist -> evaluateSenderDispatchEligibility.
 * Injected: deps.evaluateManualSendSender (whole verdict),
 * deps.loadOutboundNumberByPhone, deps.getSystemValue / deps.loadDispatchBlockedSenders.
 */
async function evaluateManualSendSender(phone, deps = {}) {
  if (typeof deps.evaluateManualSendSender === "function") return deps.evaluateManualSendSender(phone);
  const blocked = typeof deps.loadDispatchBlockedSenders === "function"
    ? await deps.loadDispatchBlockedSenders()
    : await loadDispatchBlockedSenders({ getSystemValue: deps.getSystemValue, env: deps.env });
  if (!blocked) return { ok: false, reason: "sender_blocklist_unreadable" };
  let row = null;
  try {
    if (typeof deps.loadOutboundNumberByPhone === "function") {
      row = await deps.loadOutboundNumberByPhone(phone);
    } else {
      const { data, error } = await deps.supabase.from("textgrid_numbers").select("*").eq("phone_number", phone).limit(1);
      if (error) return { ok: false, reason: "outbound_number_eligibility_unavailable" };
      row = Array.isArray(data) && data.length ? data[0] : null;
      if (row) [row] = await withDerivedSentToday(deps.supabase, [row], {});
    }
  } catch {
    return { ok: false, reason: "outbound_number_eligibility_unavailable" };
  }
  // An operator Inbox send is CONVERSATIONAL (delivery/send-class.js): never
  // blocked by the 800/day cold-outbound limit, only by the number's total
  // safety ceiling and every other gate.
  return evaluateSenderDispatchEligibility(row, { blocked, phone, now: deps.now ? new Date(deps.now) : new Date(), send_class: "conversational" });
}

function isManualSendHardBlockReason(reason = "") {
  return new Set([
    "compliance_blocked",
    "compliance_blocked_at_send_time",
    "duplicate_blocked",
    "missing_routing",
    "invalid_payload",
    "invalid_number",
    "provider_configuration_missing",
    "outbound_sms_disabled",
    "blocked_sender_number",
    "sender_blocklist_unreadable",
    "outbound_number_not_in_fleet",
    "outbound_number_status_paused",
    "outbound_number_health_cooling",
    "outbound_number_cooling_until",
    "outbound_number_daily_limit_reached",
    "outbound_number_total_ceiling_reached",
    "no_eligible_sender_for_thread",
    // P0 round 4 burst controls: never an operator override, never a reword.
    MANUAL_BURST_REASONS.ATTEMPT_CAP,
    MANUAL_BURST_REASONS.CONTENT_FILTER_LOCKED,
    MANUAL_BURST_REASONS.HISTORY_UNREADABLE,
    MANUAL_BURST_REASONS.CLEARANCE_INVALID,
    "content_filter_blocked",
  ]).has(clean(reason).toLowerCase());
}

function maskPhoneForLog(value = "") {
  const normalized = clean(value);
  return normalized.length >= 5 ? `${normalized.slice(0, 5)}***` : "***";
}

function isManualSendOperatorOverrideAllowed(reason = "") {
  return new Set([
    "recent_delivery_failures",
    "content_blocked",
  ]).has(clean(reason).toLowerCase());
}

function mapProcessedManualSendFailure(reason = "", error_message = "") {
  const normalized_reason = clean(reason).toLowerCase();
  const normalized_error = clean(error_message).toLowerCase();
  const combined = `${normalized_reason} ${normalized_error}`.trim();

  // P0 round 4 item 2: a content-filter block is not "send failed, try
  // again". It locks the thread for manual sends (manual-send-burst-guard.js)
  // and the operator is told so, instead of being left to reword and resend.
  if (
    combined.includes("content filter") ||
    combined.includes("content_filter_blocked") ||
    combined.includes("blocked_by_textgrid_content_filter")
  ) {
    return {
      reason: "content_filter_blocked",
      detail_reason:
        "TextGrid's spam filter blocked this text. It did not reach the seller.",
      hard_block: true,
      operator_override_allowed: false,
    };
  }

  if (
    normalized_reason === "hard_idempotency_blocked_24h" ||
    normalized_reason === "provider_duplicate_message" ||
    combined.includes("duplicate")
  ) {
    return {
      reason: "duplicate_blocked",
      detail_reason: normalized_reason || normalized_error || "duplicate_recent_message",
      hard_block: true,
      operator_override_allowed: false,
    };
  }

  if (combined.includes("invalid_phone_number") || combined.includes("invalid 'to' number")) {
    return {
      reason: "invalid_number",
      detail_reason: normalized_reason || normalized_error || "invalid_phone_number",
      hard_block: true,
      operator_override_allowed: false,
    };
  }

  if (combined.includes("missing_from_phone_number") || combined.includes("invalid 'from' number")) {
    return {
      reason: "missing_routing",
      detail_reason: normalized_reason || normalized_error || "missing_from_phone_number",
      hard_block: true,
      operator_override_allowed: false,
    };
  }

  if (
    combined.includes("blank_seller_greeting") ||
    combined.includes("message contains blank greeting") ||
    combined.includes("unresolved placeholder") ||
    combined.includes("seller_first_name is blank") ||
    combined.includes("blank_greeting") ||
    combined.includes("placeholder")
  ) {
    return {
      reason: "content_blocked",
      detail_reason: normalized_reason || normalized_error || "content_guard_blocked",
      hard_block: false,
      operator_override_allowed: true,
    };
  }

  if (
    combined.includes("provider_configuration_missing") ||
    combined.includes("sms provider is not configured") ||
    combined.includes("missing required env vars")
  ) {
    return {
      reason: "provider_configuration_missing",
      detail_reason: "SMS provider is not configured on the server.",
      hard_block: true,
      operator_override_allowed: false,
    };
  }

  if (combined.includes("outbound_sms_enabled flag is false")) {
    return {
      reason: "outbound_sms_disabled",
      detail_reason: "Outbound SMS is currently disabled.",
      hard_block: true,
      operator_override_allowed: false,
    };
  }

  return {
    reason: "send_failed",
    detail_reason: normalized_reason || normalized_error || "send_failed",
    hard_block: false,
    operator_override_allowed: false,
  };
}

export async function executeManualInboxSendNow(raw_input = {}, deps = {}) {
  // `operator` and `send_authority` are SERVER concepts. If a request body
  // carried either name it is discarded here, before anything reads the input:
  // the principal arrives only as deps.operator (from the route's auth layer)
  // and the verdict is only ever produced below.
  // reconciliation: `let` so the automation-hold block below can add its server-side override metadata; the
  // client-supplied operator / send_authority stay stripped (P0 hotfix)
  let { operator: _client_operator_ignored, send_authority: _client_verdict_ignored, ...input } =
    raw_input && typeof raw_input === "object" ? raw_input : {};
  const {
    createQueueRowImpl = createInboxSendNowQueueRow,
    sendTextgridImpl = sendTextgridSMS,
    finalizeSendQueueSuccessImpl = finalizeSendQueueSuccess,
    writeOutboundSuccessMessageEventImpl = writeOutboundSuccessMessageEvent,
    writeOutboundFailureMessageEventImpl = writeOutboundFailureMessageEvent,
    finalizeSendQueueFailureImpl = finalizeSendQueueFailure,
    supabase = defaultSupabase,
  } = deps;

  const operator_override_requested =
    asBoolean(input.operator_override, false) ||
    asBoolean(input.force, false);

  const get_system_value =
    deps.getSystemValue || (hasSupabaseConfig() ? getSystemValue : async () => null);

  // ── CANONICAL RUNTIME SEND AUTHORITY ────────────────────────────────────
  // This block previously evaluated the brake, recorded the blocked verdict as
  // METADATA (bypassed_runtime_brake / bypassed_queue_emergency_stop) and then
  // proceeded to claim the row and call the provider anyway. A manual operator
  // action is not an authority to cross the emergency stop, and an internal
  // secret is not a send licence. The verdict is now BINDING: a denial returns
  // before any claim, any provider call, or any durable send state.
  //
  // WHICH authority depends on WHO is asking, and only the server knows that.
  //
  //   deps.operator present  -> an authenticated human on an operator route
  //                             (cockpit/inbox/send-now). The manual-send
  //                             authority applies: manual_send_mode must be
  //                             "enabled" and global_send_shutdown_at clear.
  //                             queue_emergency_stop_at is the AUTOMATION brake
  //                             and does not silence the human.
  //   deps.operator absent   -> internal routes, agent approvals, workflows,
  //                             anything without a server principal. Exactly
  //                             the canonical automation authority as before.
  //
  // Either way the verdict is BINDING and fails closed on an absent, malformed
  // or unreadable control value; a denial returns before any claim, provider
  // call, or durable send state. Nothing in `input` can choose the branch.
  const operator = deps.operator ?? null;
  const send_authority = operator !== null
    ? await evaluateManualSendAuthority({
        getSystemValue: get_system_value,
        operator,
        action: "manual_inbox_send_now",
      })
    : await evaluateCanonicalSendAuthority({
        getSystemValue: get_system_value,
        action: "manual_inbox_send_now",
        scopedCanary: deps.scoped_canary === true,
        ...(deps.supervisor ? { supervisor: deps.supervisor } : {}),
      });
  if (!send_authority.ok) {
    logger.warn("inbox_send_now.denied_by_runtime_authority", {
      reason: send_authority.reason,
      authority: send_authority.authority || "canonical_runtime",
      queue_execution_mode: send_authority.queue_execution_mode ?? null,
    });
    return {
      ok: false,
      sent: false,
      queue_created: false,
      status: send_authority.status || 423,
      error: send_authority.reason,
      reason: send_authority.reason,
      message: send_authority.message,
      provider_attempted: false,
      provider_message_id: null,
      provider_message_sid: null,
      diagnostics: send_authority.diagnostics || null,
      authority_version: send_authority.authority_version,
      send_authority: send_authority.authority || "canonical_runtime",
    };
  }
  const send_authority_metadata = describeSendAuthorityForMetadata(send_authority);
  // ── AGNTEI SUPERVISOR THREAD LOCK (launch condition 7) ───────────────────
  // The operator's send is not held by the supervisor heartbeat, but a thread
  // the supervisor locked takes no send until a person releases the lock. Read
  // fresh; an unreadable lock refuses. Checked here, before any queue row, so
  // the Inbox shows the lock; the provider seam checks it again at the last hop.
  // (Without an operator the canonical authority above already required the
  // supervisor heartbeat.)
  if (operator !== null) {
    const supervisor_lock = await checkSupervisorThreadLock(
      supervisorThreadKeys(input.thread_key, input.to_phone_number, normalizePhone(input.to_phone_number)),
      { ...(deps.supervisor || {}), ...(deps.supervisor?.readLock ? {} : { supabase }) }
    );
    if (!supervisor_lock.ok) {
      logger.warn("inbox_send_now.denied_by_supervisor_thread_lock", {
        reason: supervisor_lock.reason,
        lock_id: supervisor_lock.lock_id ?? null,
      });
      return {
        ok: false,
        sent: false,
        queue_created: false,
        status: 423,
        error: supervisor_lock.reason,
        reason: supervisor_lock.reason,
        message: supervisorRefusal(supervisor_lock, "manual_inbox_send_now").message,
        provider_attempted: false,
        provider_message_id: null,
        provider_message_sid: null,
        supervisor: supervisorRefusal(supervisor_lock, "manual_inbox_send_now").supervisor,
        send_authority: send_authority.authority || "canonical_runtime",
      };
    }
  }
  // ── AUTOMATION HOLD (P0 containment 2026-10-16) ──────────────────────────
  // A held conversation takes a manual send ONLY with an explicit, audited
  // override: input.automation_hold_override = { approval_ref, reason,
  // operator_id }. Without it the send is refused before any queue row, claim
  // or provider call. The override travels on the queue row
  // (metadata.automation_hold_override), where the enqueue chokepoint, the
  // dispatcher and the send_queue trigger all re-check it, and an
  // override_used audit event is recorded. Fail closed on an unreadable hold.
  const manual_hold_override = holdOverrideOf(input.automation_hold_override);
  const manual_hold = await resolveAutomationHold(
    {
      thread_key: clean(input.thread_key) || null,
      property_id: clean(input.property_id || objectMetadata(input.metadata).property_id) || null,
      master_owner_id: clean(input.master_owner_id || objectMetadata(input.metadata).master_owner_id) || null,
    },
    { capability: HOLD_CAPABILITIES.MANUAL_SEND, supabase }
  );
  if (manual_hold.held && (manual_hold.fail_closed || !manual_hold_override)) {
    logger.warn("inbox_send_now.denied_by_automation_hold", {
      hold_ids: manual_hold.hold_ids,
      fail_closed: manual_hold.fail_closed === true,
      override_supplied: Boolean(manual_hold_override),
    });
    return {
      ok: false,
      sent: false,
      queue_created: false,
      status: 423,
      error: manual_hold.fail_closed ? "automation_hold_lookup_failed" : "automation_hold_requires_override",
      reason: manual_hold.fail_closed ? "automation_hold_lookup_failed" : "automation_hold_requires_override",
      message: manual_hold.fail_closed
        ? SEND_CHECK_UNREADABLE_TEXT
        : "This conversation is under an automation hold. A manual send needs an override with a reason, an approval reference and your operator id.",
      detail_reason: manual_hold.fail_closed ? SEND_CHECK_UNREADABLE_TEXT : CONVERSATION_ON_HOLD_TEXT,
      provider_attempted: false,
      provider_message_id: null,
      provider_message_sid: null,
      automation_hold: { hold_ids: manual_hold.hold_ids, fail_closed: manual_hold.fail_closed === true },
    };
  }
  if (manual_hold.held && manual_hold_override) {
    await recordAutomationHoldEvent({
      event_type: "override_used",
      scope: { thread_key: clean(input.thread_key) || null, property_id: clean(input.property_id) || null },
      capability: HOLD_CAPABILITIES.MANUAL_SEND,
      hold_ids: manual_hold.hold_ids,
      actor: manual_hold_override.operator_id,
      approval_ref: manual_hold_override.approval_ref,
      evidence: { reason: manual_hold_override.reason, surface: "manual_inbox_send_now" },
      supabase,
    });
    input = {
      ...input,
      metadata: {
        ...objectMetadata(input.metadata),
        automation_hold_override: { ...manual_hold_override, hold_ids: manual_hold.hold_ids },
      },
    };
  }

  // Reaching here means the canonical authority AUTHORIZED the send, so no
  // bypass ever occurred. The flags are retained (always false) because
  // downstream metadata consumers read them.
  const bypassed_runtime_brake = false;
  const bypassed_queue_emergency_stop = false;

  // Server-owned keys (operator identity, content-filter clearance) are never
  // taken from the caller's metadata.
  const input_metadata = stripServerOwnedMetadata(input.metadata);
  const operator_identity = manualSendOperatorIdentity(operator, input);
  if (!operator_identity.id) {
    logger.warn("inbox_send_now.operator_identity_missing", {
      thread_key: clean(input.thread_key) || null,
      identity_source: operator_identity.source,
    });
  }
  const resolved_source =
    clean(input.source) ||
    clean(input.send_source) ||
    clean(input_metadata.source) ||
    clean(input_metadata.send_source) ||
    "manual_inbox";
  const resolved_action =
    clean(input.action) ||
    clean(input_metadata.action) ||
    (resolved_source === "map_command" ? "send_ownership_check" : "send_now");
  const resolved_created_from =
    clean(input.created_from) ||
    clean(input_metadata.created_from) ||
    (resolved_source === "map_command" ? "leadcommand_map" : "leadcommand_inbox");
  // Canonical ph_ text phone id preserved through claim + message-event metadata.
  // Never derived from a genuine UUID phone_number_id (that stays in its own column).
  const resolved_canonical_phone_id =
    clean(input.phone_id) ||
    clean(input_metadata.canonical_phone_id) ||
    (isUuid(clean(input.phone_number_id)) ? null : clean(input.phone_number_id)) ||
    null;

  const manual_input = {
    ...input,
    source: resolved_source,
    send_source: clean(input.send_source) || resolved_source,
    action: resolved_action,
    created_from: resolved_created_from,
    manual_operator_send: true,
    ...(bypassed_runtime_brake
      ? {
          bypassed_runtime_brake: true,
          bypassed_runtime_brake_reason: runtime_brake.reason,
        }
      : {}),
    ...(bypassed_queue_emergency_stop ? { bypassed_queue_emergency_stop: true } : {}),
    metadata: {
      ...input_metadata,
      source: resolved_source,
      send_source: clean(input.send_source) || clean(input_metadata.send_source) || resolved_source,
      action: resolved_action,
      created_from: resolved_created_from,
      canonical_phone_id: resolved_canonical_phone_id,
      manual_operator_send: true,
      ...(bypassed_runtime_brake
        ? {
            bypassed_runtime_brake: true,
            bypassed_runtime_brake_reason: runtime_brake.reason,
          }
        : {}),
      ...(bypassed_queue_emergency_stop ? { bypassed_queue_emergency_stop: true } : {}),
    },
  };

  // 1. Create the audit row (validation + compliance check happens inside)
  // This row starts as 'queued' but we will claim it immediately.
  const audit_result = await createQueueRowImpl(manual_input, {
    ...deps,
    supabase,
    // Server fact: this path claims and sends the row now. Queue, scheduled and
    // automatic replies call createInboxSendNowQueueRow without it.
    immediate_operator_send: true,
  });

  const queue_row_id =
    audit_result?.queue_row_id ||
    audit_result?.queue_item_id ||
    audit_result?.queue_id ||
    null;

  // The same tap arrived twice: answer with the first one's outcome. No claim,
  // no provider call.
  if (audit_result?.idempotent_replay === true) {
    return { ...audit_result, action: "send-now", queue_audit_id: queue_row_id };
  }

  if (!audit_result.ok) {
    return {
      ...audit_result,
      message_event_id: null,
      queue_audit_id: queue_row_id,
      provider_message_id: null,
      provider_message_sid: null,
      delivery_status_display: null,
      hard_block: isManualSendHardBlockReason(audit_result.reason),
      operator_override_allowed: isManualSendOperatorOverrideAllowed(audit_result.reason),
    };
  }

  // 2. Authority Claim
  // We claim the row IMMEDIATELY to prevent the background runner from touching it.
  const now = nowIso();
  const manual_lock_token = `manual_send:${crypto.randomUUID()}`;
  
  const { data: claimed_row, error: claim_error } = await supabase
    .from("send_queue")
    .update({
      queue_status: "processing",
      is_locked: true,
      locked_at: now,
      lock_token: manual_lock_token,
      updated_at: now,
      metadata: {
        ...(audit_result.result?.raw?.metadata ?? objectMetadata(manual_input.metadata)),
        source: resolved_source,
        send_source: clean(manual_input.send_source) || resolved_source,
        action: resolved_action,
        created_from: resolved_created_from,
        canonical_phone_id:
          audit_result.result?.raw?.metadata?.canonical_phone_id || resolved_canonical_phone_id,
        ...(resolved_source === "map_command"
          ? {
              origin_surface: "command_map",
              message_events_source_app: "LeadCommand Map",
            }
          : {}),
        ...(bypassed_queue_emergency_stop ? { bypassed_queue_emergency_stop: true } : {}),
        // Which authority licensed this send, durable on the row.
        ...(send_authority_metadata || {}),
        // Who pressed Send (server identity only; P0 round 4 item 5).
        ...operatorIdentityMetadata(operator_identity),
        manual_send_attempted_at: now,
        manual_lock_token,
        processing_started_at: now,
        processing_timeout_at: new Date(Date.parse(now) + MANUAL_CLAIM_LEASE_MS).toISOString(),
      }
    })
    .eq("id", queue_row_id)
    .in("queue_status", ["queued", "scheduled", "pending", "ready"])
    .select()
    .maybeSingle();

  if (claim_error || !claimed_row) {
    logger.warn("inbox_send_now.claim_failed_early_exit", {
      queue_row_id,
      error: claim_error?.message || "already_processed_or_locked",
    });
    return {
      ok: false,
      status: 409,
      error: "queue_item_claim_conflict",
      reason: "queue_item_claim_conflict",
      // Whoever holds the row may be sending it right now.
      detail_reason: "This text is already being handled by another send. LeadCommand did not send it a second time.",
      outcome_pending: true,
      delivery_status_display: "pending",
      queue_row_id,
    };
  }

  const normalized_row = normalizeSendQueueRow(claimed_row);
  const message_body = clean(normalized_row.message_body || normalized_row.message_text);
  const to_phone = normalizePhone(normalized_row.to_phone_number);
  const from_phone = normalizePhone(normalized_row.from_phone_number);

  const compliance_block = await evaluateAndBlockSendAtCompliance(
    {
      ...normalized_row,
      id: queue_row_id,
      queue_status: "processing",
      phone_number_id:
        normalized_row.phone_number_id ||
        resolved_canonical_phone_id ||
        normalized_row.metadata?.canonical_phone_id ||
        null,
    },
    {
      ...deps,
      supabase,
      claimedLockToken: manual_lock_token,
      manual_operator_send: true,
      caller_closes_refused_row: true,
      now,
    }
  );

  // Not a refusal of the seller: a hold, or a check that could not be read. The
  // row is closed here, so it can neither hang nor go out after the answer.
  if (compliance_block.blocked && compliance_block.result?.deferred === true) {
    const deferral = compliance_block.result;
    const on_hold = deferral.reason === "automation_hold_active";
    const closed = await closeRefusedRow(normalized_row, {
      supabase,
      lock_token: manual_lock_token,
      stage: "send_time_guard",
      reason: deferral.reason,
      detail: deferral.detail,
      now,
    });
    logger.warn("inbox_send_now.stopped_at_send_time_check", {
      queue_row_id,
      reason: deferral.reason,
      detail: deferral.detail || null,
      row_closed: closed,
      retryable: !on_hold && closed,
      to_mask: maskPhoneForLog(to_phone),
    });
    return {
      ok: false,
      sent: false,
      status: 423,
      action: "send-now",
      error: "compliance_blocked_at_send_time",
      reason: "compliance_blocked_at_send_time",
      detail_reason: on_hold
        ? CONVERSATION_ON_HOLD_TEXT
        : closed ? SEND_CHECK_UNREADABLE_TEXT : SEND_CHECK_UNREADABLE_NOT_CLOSED_TEXT,
      compliance_block_reason: deferral.reason,
      compliance_reason_code: deferral.reason,
      queue_created: true,
      queue_inserted: true,
      queue_row_id,
      queue_audit_id: queue_row_id,
      queue_id: audit_result?.queue_id || queue_row_id,
      queue_key: audit_result?.queue_key || null,
      queue_status: closed ? "cancelled" : "processing",
      message_event_id: null,
      provider_attempted: false,
      provider_message_id: null,
      provider_message_sid: null,
      provider_skipped: true,
      retryable: !on_hold && closed,
      delivery_status_display: "blocked",
      hard_block: on_hold,
      operator_override_allowed: false,
      warning_codes: audit_result?.warning_codes || [],
      proof: audit_result?.proof || null,
      diagnostics: { compliance_block: deferral, provider_skipped: true },
    };
  }

  if (compliance_block.blocked) {
    const reason_code =
      clean(compliance_block.compliance?.reason_code) ||
      clean(compliance_block.result?.reason) ||
      "suppressed_at_send_time";
    const compliance_reason =
      clean(compliance_block.compliance?.reason) ||
      clean(compliance_block.result?.compliance_reason) ||
      "compliance_blocked";

    logger.warn("inbox_send_now.compliance_blocked_at_send_time", {
      queue_row_id,
      thread_key: clean(normalized_row.thread_key) || clean(manual_input.thread_key) || null,
      source: resolved_source,
      send_source: clean(manual_input.send_source) || resolved_source,
      route_source: resolved_source,
      compliance_reason,
      reason_code,
      manual_operator_send: true,
      provider_skipped: true,
      retryable: false,
      to_mask: maskPhoneForLog(to_phone),
    });

    return {
      ok: false,
      status: 423,
      action: "send-now",
      error: "compliance_blocked_at_send_time",
      reason: "compliance_blocked_at_send_time",
      detail_reason: reason_code,
      compliance_block_reason: compliance_reason,
      compliance_reason_code: reason_code,
      queue_created: true,
      queue_inserted: true,
      queue_row_id,
      queue_audit_id: queue_row_id,
      queue_id: audit_result?.queue_id || queue_row_id,
      queue_key: audit_result?.queue_key || null,
      queue_status: compliance_block.result?.final_queue_status || "cancelled",
      message_event_id: null,
      provider_message_id: null,
      provider_message_sid: null,
      provider_skipped: true,
      retryable: false,
      sent: false,
      delivery_status_display: "blocked",
      hard_block: true,
      operator_override_allowed: false,
      warning_codes: audit_result?.warning_codes || [],
      proof: audit_result?.proof || null,
      diagnostics: {
        compliance_block: compliance_block.result || null,
        provider_skipped: true,
      },
    };
  }

  logger.info("inbox_send_now.dispatching_to_provider", {
    queue_row_id,
    thread_key: clean(normalized_row.thread_key) || clean(manual_input.thread_key) || null,
    property_id: clean(normalized_row.property_id) || null,
    master_owner_id: clean(normalized_row.master_owner_id) || null,
    message_intent_id: clean(normalized_row.idempotency_key || normalized_row.queue_key) || null,
    provider: "textgrid",
    to_mask: maskPhoneForLog(to_phone),
    from_mask: maskPhoneForLog(from_phone),
    textgrid_number_id: clean(normalized_row.textgrid_number_id) || null,
    source: resolved_source,
  });

  // ── DURABLE OPERATOR ACTION, BEFORE ANY SEND ────────────────────────────
  // Created here rather than inside dispatch so the operator's intent has an
  // identity that survives a crash between this line and the provider call.
  const resolve_operator_action = deps.resolveOperatorAction || resolveOperatorAction;
  const operator_action = await resolve_operator_action({
    action_type: "manual_inbox_send_now",
    operator_action_id: clean(manual_input.operator_action_id),
    request_idempotency_key: clean(manual_input.request_idempotency_key)
      || clean(manual_input.idempotency_key),
    thread_key: clean(normalized_row.thread_key) || clean(manual_input.thread_key) || null,
    to_phone_number: to_phone,
    // The verified principal's email when the auth layer has one; the body
    // value only as the legacy fallback.
    operator_email: operator_identity.email || clean(manual_input.operator_email) || null,
    prior_logical_communication_id: clean(manual_input.prior_logical_communication_id) || null,
  }, { supabase });

  if (!operator_action.ok) {
    logger.warn("inbox_send_now.operator_action_not_durable", { reason: operator_action.reason });
    await closeRefusedRow(normalized_row, {
      supabase, lock_token: manual_lock_token, stage: "identity", reason: operator_action.reason, now,
    });
    return {
      ok: false,
      sent: false,
      queue_created: Boolean(queue_row_id),
      status: 503,
      error: operator_action.reason,
      reason: operator_action.reason,
      provider_attempted: false,
      provider_message_id: null,
    };
  }
  const operator_action_id = operator_action.operator_action_id;

  let send_result = null;
  let provider_error = null;
  let provider_called = false;
  let outcome_unknown = false;
  // The seam keeps only a class of what the carrier said; the row and the sender need its own answer.
  const keepCarrierAnswer = async (call) => {
    provider_called = true;
    try {
      send_result = await call();
      return send_result;
    } catch (error) {
      provider_error = error;
      throw error;
    }
  };
  let local_refusal = false;

  // 3. Provider Dispatch — via §11 CANONICAL DISPATCH
  //
  // A manual send is a domain action before it is a message. The operator
  // action is created durably ABOVE this point, so retrying one click resolves
  // to one logical communication instead of minting a fresh
  // `inbox:send_now:${randomUUID()}` identity on every execution.
  //
  // The seam still owns everything it owns elsewhere: ambiguity is absorbing,
  // an unresolved sibling attempt blocks a new one, and
  // provider_request_started is committed before the network. An operator's
  // urgency is not an argument for sending a seller a second copy.
  try {
    const dispatch = await dispatchManualOperatorSend({
      operator_action_id,
      thread_key: clean(normalized_row.thread_key) || clean(manual_input.thread_key) || null,
      to_phone_number: to_phone,
      message: { to: to_phone, from: from_phone, body: message_body },
      queue_row_id: clean(queue_row_id) || null,
      // The final dispatch gate re-checks this row's live status (a cancel that
      // landed after it was written refuses here) and the thread's live facts.
      queue_row: normalized_row || null,
      ...(deps.finalGateReaders ? { finalGateReaders: deps.finalGateReaders } : {}),
      ...(typeof deps.finalDispatchGate === "function" ? { finalDispatchGate: deps.finalDispatchGate } : {}),
      supabase,
      store: deps.store,
      getSystemValue: get_system_value,
      scoped_canary: deps.scoped_canary === true,
      // The same server-side principal: dispatch re-evaluates the SAME
      // authority immediately before provider_request_started.
      operator,
      sendProvider: (args) => keepCarrierAnswer(() => sendTextgridImpl({
        ...args,
      client_reference_id: clean(queue_row_id) || clean(audit_result?.queue_key) || null,
      bypass_system_control: true,
      bypass_reason: "manual_operator_send",
      bypass_content_guards: operator_override_requested,
      source: resolved_source,
      send_source: clean(manual_input.send_source) || resolved_source,
      manual_operator_send: true,
      metadata: {
        source: resolved_source,
        send_source: clean(manual_input.send_source) || resolved_source,
        manual_operator_send: true,
        // the provider seam re-checks the supervisor's thread lock under this key
        ...(clean(input.thread_key) ? { thread_key: clean(input.thread_key) } : {}),
        ...(bypassed_queue_emergency_stop ? { bypassed_queue_emergency_stop: true } : {}),
      },
      ...(deps.supervisor ? { supervisor: deps.supervisor } : {}),
      })),
    });

    if (dispatch.provider_invoked === false) {
      logger.warn("inbox_send_now.canonical_dispatch_refused", {
        queue_row_id, stage: dispatch.stage, reason: dispatch.reason,
      });
      outcome_unknown = earlierCallMayHaveStarted(dispatch);
      // Every refusal closes the row. The earlier attempt is recorded under its own queue row and
      // action, so nothing on this row would stop lease recovery from sending it.
      await closeRefusedRow(normalized_row, {
        supabase, lock_token: manual_lock_token, stage: dispatch.stage, reason: dispatch.reason, now, outcome_unknown,
      });
      if (outcome_unknown) {
        return {
          ...OUTCOME_UNKNOWN_ANSWER,
          sent: false,
          queue_created: Boolean(queue_row_id),
          queue_row_id,
          provider_attempted: false,
          provider_message_id: null,
          operator_action_id,
          logical_communication_id: dispatch.logical_communication_id || null,
          send_authority: send_authority.authority || "canonical_runtime",
        };
      }
      return {
        ok: false,
        sent: false,
        queue_created: Boolean(queue_row_id),
        status: dispatch.stage === "runtime_authority" ? 423 : 409,
        error: dispatch.reason,
        reason: dispatch.reason,
        provider_attempted: false,
        provider_message_id: null,
        operator_action_id,
        logical_communication_id: dispatch.logical_communication_id || null,
        send_authority: send_authority.authority || "canonical_runtime",
      };
    }
    // Anything the seam cannot prove unsent may have reached the seller, unless
    // TextGrid itself refused it. A filter block it names never went out either.
    outcome_unknown =
      !send_result?.ok &&
      !carrierRefused(send_result || provider_error) &&
      send_result?.failure_class !== "content_filter_blocked" &&
      dispatch.delivery_possibility !== "definitely_not_sent";
    local_refusal =
      dispatch.reason === "local_refusal_before_request" || provider_error?.local_refusal === true;
  } catch (error) {
    // The seam itself failed. If the carrier was already called, its answer
    // stands when it accepted or refused the text, and is unknown otherwise.
    outcome_unknown = provider_called && !send_result?.ok && !carrierRefused(send_result || provider_error);
    provider_error = provider_error || error;
  }

  if (provider_error && !send_result?.ok) {
    const error = provider_error;
    logger.error("inbox_send_now.dispatch_failed", {
      queue_row_id,
      thread_key: clean(normalized_row.thread_key) || clean(manual_input.thread_key) || null,
      property_id: clean(normalized_row.property_id) || null,
      master_owner_id: clean(normalized_row.master_owner_id) || null,
      message_intent_id: clean(normalized_row.idempotency_key || normalized_row.queue_key) || null,
      provider: "textgrid",
      failure_category:
        clean(error?.data?.code) ||
        (String(error?.message || "").toLowerCase().includes("provider is not configured")
          ? "provider_configuration_missing"
          : "provider_send_failed"),
      message: error.message,
    });
  }

  // 4. Bookkeeping (Success or Failure)
  // We use the authority of the claimed row and our manual lock token.
  let bookkeeping_result = null;
  let post_send_projection = null;
  let post_send_budget_ms = null;
  const bookkeeping_deps = {
    ...deps,
    supabase,
    supabaseClient: supabase,
    now,
  };

  if (send_result?.ok) {
    // Success path
    //
    // a. Update send_queue row to terminal 'sent'. Together with the §11 attempt
    //    ledger written inside the dispatch above, THIS is the durable record of
    //    the send, and it is the last thing the operator's response waits for
    //    unconditionally.
    let finalized_row = null;
    let finalized = false;
    try {
      finalized_row = await finalizeSendQueueSuccessImpl(
        normalized_row,
        manual_lock_token,
        send_result,
        bookkeeping_deps
      );
      finalized = true;
    } catch (bk_error) {
      logger.error("inbox_send_now.bookkeeping_success_failed", {
        queue_row_id,
        message: bk_error.message,
      });
      // We still return ok: true to the user because the SMS WAS sent.
      bookkeeping_result = {
        sent: true,
        final_queue_status: "sent",
        bookkeeping_error: bk_error.message,
        provider_message_id: send_result?.sid,
      };
    }

    if (finalized) {
      // b + c. PROJECTIONS: message_events, the classified thread-state resync,
      // outreach state and first-contact promotion. Same calls, same order, same
      // arguments as before -- but they no longer hold the operator's response
      // past a short budget (see post-send-projection.js; 2026-09-30 an
      // operator was told a delivered send had failed while these ran).
      post_send_budget_ms = resolvePostSendBudgetMs({ budget_ms: deps.post_send_budget_ms });
      post_send_projection = await runPostSendProjection({
        key:
          clean(finalized_row?.thread_key) ||
          clean(normalized_row.thread_key) ||
          clean(manual_input.thread_key) ||
          to_phone ||
          null,
        budget_ms: post_send_budget_ms,
        context: { queue_row_id: clean(queue_row_id) || null, operator_action_id },
        task: async () => {
          // b. Log message_events, update thread state, outreach, etc.
          const outbound_event = await writeOutboundSuccessMessageEventImpl(
            finalized_row,
            send_result,
            bookkeeping_deps
          );

          // c. First-contact promotion. An operator texting a never-contacted
          //    seller from the composer is a real first touch too; on an
          //    existing conversation this is a state-conditional no-op.
          //    Non-fatal: the send is already terminal and correct.
          try {
            const promote_first_contact =
              deps.promoteFirstContactOnProviderAcceptance ?? promoteFirstContactOnProviderAcceptance;
            const promotion = await promote_first_contact({
              queue_row: finalized_row,
              outbound_event,
              supabase,
              now,
              deps: bookkeeping_deps,
            });
            if (promotion && !promotion.ok) {
              logger.warn("inbox_send_now.first_contact_promotion_failed", {
                queue_row_id: finalized_row?.id ?? null,
                reason: promotion.reason || null,
              });
            }
          } catch (promotion_error) {
            logger.warn("inbox_send_now.first_contact_promotion_failed", {
              queue_row_id: finalized_row?.id ?? null,
              message: promotion_error?.message || null,
            });
          }

          return { outbound_event };
        },
      });

      if (post_send_projection.state === "completed") {
        bookkeeping_result = {
          sent: true,
          final_queue_status: "sent",
          outbound_event: post_send_projection.value?.outbound_event ?? null,
          provider_message_id: send_result.sid,
        };
      } else if (post_send_projection.state === "failed") {
        const message =
          post_send_projection.error?.message || String(post_send_projection.error || "unknown_error");
        logger.error("inbox_send_now.bookkeeping_success_failed", {
          queue_row_id,
          message,
        });
        // We still return ok: true to the user because the SMS WAS sent.
        bookkeeping_result = {
          sent: true,
          final_queue_status: "sent",
          bookkeeping_error: message,
          provider_message_id: send_result?.sid,
        };
      } else {
        // Deferred: the send is durable; the projections finish after the
        // response. message_event_id is therefore not known yet.
        logger.warn("inbox_send_now.post_send_projection_deferred", {
          queue_row_id,
          budget_ms: post_send_budget_ms,
          elapsed_ms: post_send_projection.elapsed_ms,
        });
        bookkeeping_result = {
          sent: true,
          final_queue_status: "sent",
          provider_message_id: send_result.sid,
          post_send_projection: "deferred",
        };
      }
    }
  } else {
    // Failure path
    try {
      let failure_error = provider_error || new Error("provider_dispatch_failed");
      const reads_as_unknown = AMBIGUOUS_FAILURE_CLASSES.includes(
        classifyTextGridProviderError(failure_error).failure_class
      );
      if (outcome_unknown && !reads_as_unknown) {
        // Durable: isAmbiguousSendRow must recognise this row from now on.
        failure_error = Object.assign(new Error(failure_error.message), { no_sid_ambiguous_send: true });
      } else if (!outcome_unknown && reads_as_unknown) {
        // A refusal with an unreadable body (a 403 page): the row must not read as unknown.
        failure_error = Object.assign(new Error(failure_error.message), {
          status: failure_error.status,
          provider_http_status: failure_error.status,
          no_sid_ambiguous_send: false,
          seam_delivery_possibility: "definitely_not_sent",
        });
      }

      // a. Update send_queue row to 'failed'
      const failed_row = await finalizeSendQueueFailureImpl(
        normalized_row,
        manual_lock_token,
        failure_error,
        { ...bookkeeping_deps, operator_send: true }
      );

      // b. Log failure event
      await writeOutboundFailureMessageEventImpl(
        normalized_row,
        failure_error,
        { ...bookkeeping_deps, send_result, outcome_unknown }
      );

      bookkeeping_result = {
        sent: false,
        final_queue_status: failed_row?.queue_status || "failed",
        reason: failure_error.message,
        failure_class:
          clean(failed_row?.metadata?.failure_class) ||
          clean(failed_row?.metadata?.provider_error?.failure_class) ||
          null,
      };
    } catch (bk_error) {
      logger.error("inbox_send_now.bookkeeping_failure_failed", {
        queue_row_id,
        message: bk_error.message,
      });
      bookkeeping_result = {
        sent: false,
        final_queue_status: "failed",
        bookkeeping_error: bk_error.message,
      };
    }
  }

  // 5. Build Final Response
  const provider_message_id =
    clean(
      bookkeeping_result?.provider_message_id ||
      send_result?.sid
    ) || null;
  
  const message_event_id =
    clean(
      bookkeeping_result?.outbound_event?.id ||
      bookkeeping_result?.outbound_event?.item_id
    ) || null;

  if (bookkeeping_result?.sent) {
    // founder F5 2026-12-21: a person's manual send on a thread an AGNTEI agent holds is an event the agent reads
    // (manual_send on the agents' feed). Never a gate: no confirmation, no block; a failure is ignored.
    await (deps.recordManualSendForAgent || recordManualSendForAgent)(supabase, {
      threadKey: clean(manual_input.thread_key) || clean(input.thread_key), threadId: clean(input.thread_id) || null, queueRowId: queue_row_id,
      messageBody: manual_input.message_body || input.message_body || "", operatorId: clean(deps.operator?.user_id || deps.operator?.id) || null,
      messageType: clean(manual_input.message_type) || "manual_reply",
    }).catch(() => null);
    return {
      ok: true,
      status: 200,
      action: "send-now",
      provider_attempted: true,
      queue_created: true,
      queue_inserted: true,
      queue_row_id: queue_row_id,
      queue_audit_id: queue_row_id,
      queue_id: audit_result?.queue_id || queue_row_id,
      queue_key: audit_result?.queue_key || null,
      queue_status: bookkeeping_result.final_queue_status,
      message_event_id,
      provider_message_id,
      provider_message_sid: provider_message_id,
      delivery_status_display: "sent",
      warning_codes: audit_result?.warning_codes || [],
      proof: audit_result?.proof || null,
      diagnostics: {
        bookkeeping_result,
        bookkeeping_error: bookkeeping_result.bookkeeping_error || null,
        // "completed" | "failed" | "deferred" (finishing after this response).
        post_send_projection: post_send_projection
          ? {
              state: post_send_projection.state,
              elapsed_ms: post_send_projection.elapsed_ms,
              budget_ms: post_send_budget_ms === Infinity ? null : post_send_budget_ms,
            }
          : null,
      },
    };
  }

  if (outcome_unknown) {
    return {
      ...OUTCOME_UNKNOWN_ANSWER,
      action: "send-now",
      queue_created: true,
      queue_inserted: true,
      queue_row_id,
      queue_audit_id: queue_row_id,
      queue_id: audit_result?.queue_id || queue_row_id,
      queue_key: audit_result?.queue_key || null,
      queue_status: bookkeeping_result?.final_queue_status || "failed",
      message_event_id,
      provider_message_id,
      provider_message_sid: provider_message_id,
      warning_codes: audit_result?.warning_codes || [],
      proof: audit_result?.proof || null,
      diagnostics: { bookkeeping_result, provider_error: provider_error?.message },
    };
  }

  // The provider's own failure words travel with the mapping, so a content
  // filter reported in the provider result (not only in a thrown error) is
  // recognised and the operator is told the thread is now locked.
  const provider_failure_text = [
    provider_error?.message,
    bookkeeping_result?.reason,
    bookkeeping_result?.failure_class,
    send_result?.failure_class,
    send_result?.normalized_reason,
    send_result?.error_message,
    typeof send_result?.error === "string" ? send_result.error : send_result?.error?.message,
    send_result?.message,
  ].map(clean).filter(Boolean).join(" ");
  const mapped_failure = mapProcessedManualSendFailure(
    bookkeeping_result?.reason || "failed",
    provider_failure_text
  );

  // Refused by our own send seam before the network (template placeholder, no
  // provider configured, no sender): the carrier never saw it.
  const refused_before_provider =
    local_refusal || !send_result && ["content_blocked", "provider_configuration_missing", "missing_routing"].includes(mapped_failure.reason);

  return {
    ok: false,
    status: mapped_failure.hard_block ? 423 : 500,
    provider_attempted: !refused_before_provider,
    action: "send-now",
    error: mapped_failure.reason,
    reason: mapped_failure.reason,
    detail_reason: mapped_failure.detail_reason,
    queue_created: true,
    queue_inserted: true,
    queue_row_id,
    queue_audit_id: queue_row_id,
    queue_id: audit_result?.queue_id || queue_row_id,
    queue_key: audit_result?.queue_key || null,
    queue_status: bookkeeping_result?.final_queue_status || "failed",
    message_event_id,
    provider_message_id,
    provider_message_sid: provider_message_id,
    delivery_status_display: "failed",
    hard_block: mapped_failure.hard_block,
    operator_override_allowed: mapped_failure.operator_override_allowed && !operator_override_requested,
    warning_codes: audit_result?.warning_codes || [],
    proof: audit_result?.proof || null,
    diagnostics: {
      bookkeeping_result,
      provider_error: provider_error?.message,
    },
  };
}

export default createInboxSendNowQueueRow;
