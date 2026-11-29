// ─── textgrid.js ──────────────────────────────────────────────────────────
import crypto from "node:crypto";

import ENV from "@/lib/config/env.js";
import {
  buildTextgridConfigurationError,
  getValidatedTextgridConfig,
  getTextgridProviderReadiness,
  loadTextgridConfig,
} from "@/lib/config/textgrid-config.js";
import { recordSystemAlert } from "@/lib/domain/alerts/system-alerts.js";
import { evaluateQueueSendRuntimeBrakes } from "@/lib/domain/queue/queue-control-safety.js";
import {
  GLOBAL_SEND_SHUTDOWN_KEY,
  describeSendAuthorityForMetadata,
  isGlobalSendShutdownActive,
  isManualSendAuthorityVerdict,
} from "@/lib/domain/queue/manual-send-authority.js";
import { warn, info } from "@/lib/logging/logger.js";
import { normalizeUsPhoneToE164 } from "@/lib/sms/sanitize.js";
import { hasSupabaseConfig, supabase as defaultSupabase } from "@/lib/supabase/client.js";
import { getSystemFlag, getSystemValue } from "@/lib/system-control.js";
import {
  verifyScopedCanaryTransportAuthority,
} from "@/lib/domain/queue/scoped-canary-transport-authority.js";
import { classifyTextGridProviderError } from "@/lib/domain/messaging/textgrid-provider-error-classifier.js";
import { classifyNetworkFailurePhase } from "@/lib/domain/messaging/transport-failure-phase.js";
import { appliesBlankGreetingRule } from "@/lib/domain/messaging/transport-content-rules.js";
import {
  checkSupervisorHeartbeat,
  checkSupervisorThreadLock,
  supervisorThreadKeys,
} from "@/lib/domain/supervisor/agntei-supervisor-gate.js";

// Pre-send content guard patterns. domain/messaging/transport-content-rules.js carries the SAME literals (asserted equal
// by tests/critical/agent-text-unit.test.mjs): the agent-text validator applies them at request time, so an agent's text
// that passes the gateway passes here.
const BLANK_GREETING_RE = /^(Hello|Hi|Hey|Hola|Ola|Marhaba)\s*,|(Hello\s*,|Hey\s*,|Hi\s*,|Hola\s*,|Ola\s*,|Marhaba\s*,)/i;
/**
 * Both placeholder shapes, because the renderer REWRITES one into the other.
 *
 * Templates are authored with {{variable}}. When a variable cannot be resolved,
 * the dashboard's renderTemplate substitutes `[[variable]]` -- a deliberately
 * visible marker. This guard only knew the {{ }} form, so the one shape that
 * actually reaches the wire unresolved was the one it could not see: a template
 * inserted with a missing seller name rendered "Hey [[seller_first_name]]," and
 * passed straight through. Matching both closes that, and the guard stays where
 * it belongs -- immediately before the provider call, after every other path has
 * had its say.
 */
const UNRESOLVED_PLACEHOLDER_RE = /\{\{[^}]+\}\}|\[\[[^\]]+\]\]/;

// ══════════════════════════════════════════════════════════════════════════
// CONFIG & ENV VALIDATION
// ══════════════════════════════════════════════════════════════════════════

const TEXTGRID_API_ORIGIN = "https://api.textgrid.com";
const TEXTGRID_API_VERSION_PATH = "/2010-04-01";
const TEXTGRID_ACCOUNT_SID_PLACEHOLDER = "{ACCOUNT_SID}";
const TEXTGRID_BASE_URL = `${TEXTGRID_API_ORIGIN}${TEXTGRID_API_VERSION_PATH}`;

const REQUEST_TIMEOUT_MS = 15_000;
// TextGrid send requests must use the fixed, Twilio-compatible REST path:
//   POST /2010-04-01/Accounts/{AccountSid}/Messages.json
const TEXTGRID_MESSAGES_RESOURCE = "/Messages.json";

const TEXTGRID_PROVIDER_CAPABILITIES = Object.freeze({
  message_status_lookup: {
    supported: false,
    reason: "no_verified_public_textgrid_message_status_lookup_endpoint",
  },
});

// ══════════════════════════════════════════════════════════════════════════
// STRUCTURED ERROR
// ══════════════════════════════════════════════════════════════════════════

export class TextGridError extends Error {
  constructor(
    message,
    {
      status,
      data,
      raw_text,
      endpoint,
      to,
      from,
      body,
      cause_name,
      cause_code,
      network_phase,
      may_have_transmitted,
      local_refusal,
      local_refusal_reason,
      transport_authority_reason,
    } = {}
  ) {
    super(message);
    this.name = "TextGridError";
    this.status = status ?? null;
    this.data = data ?? null;
    this.raw_text = raw_text ?? null;
    this.endpoint = endpoint ?? null;
    this.to = to ?? null;
    this.from = from ?? null;
    this.body = body ?? null;
    // TRANSPORT EVIDENCE. Without these the classifier cannot tell a
    // connection that was REFUSED (provably no request left this process, so a
    // retry is safe) from a timeout AFTER the request was written (the provider
    // may have accepted it, so a retry would duplicate a seller SMS).
    this.cause_name = cause_name ?? null;
    this.cause_code = cause_code ?? null;
    this.network_phase = network_phase ?? null;
    this.may_have_transmitted = may_have_transmitted ?? null;
    // LOCAL REFUSAL EVIDENCE. Set only by refusals that happen before `fetch`
    // is reached, so the classifier can prove non-delivery instead of guessing.
    this.local_refusal = local_refusal === true;
    this.local_refusal_reason = local_refusal_reason ?? null;
    // Why a presented scoped-canary transport authority did NOT excuse the
    // brake. Null when none was presented, which is the ordinary case.
    this.transport_authority_reason = transport_authority_reason ?? null;
  }
}



/**
 * A refusal raised BEFORE any request bytes exist.
 *
 * Every guard below `sendTextgridSMS` returns before `fetch`, so each one is
 * proof of non-delivery. That proof used to be thrown away: the guards raised
 * bare TextGridErrors, the classifier could not tell them from a provider
 * failure, and §11 fail-closed them to `may_have_been_sent`. The first live
 * canary was lost to exactly that, refused by the emergency-stop brake and then
 * recorded as possibly-delivered.
 *
 * Funnelling them through one constructor is the point: a new guard cannot
 * silently omit the evidence, because there is no other way to build one.
 */
function localRefusal(reason, message, fields = {}) {
  return new TextGridError(message, {
    ...fields,
    local_refusal: true,
    local_refusal_reason: reason,
    network_phase: "not_attempted",
    may_have_transmitted: false,
  });
}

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

function objectMetadata(value = null) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

/**
 * Decide whether the queue runtime brake blocks this send, and normalize the
 * provenance metadata recorded on it.
 *
 * NO METADATA EXCUSES THE BRAKE. This function used to lift an active
 * emergency stop whenever the context SAID it was a manual inbox send
 * (source === "manual_inbox", manual_operator_send === true). Those are strings
 * any caller can write, so any caller could impersonate an operator at the
 * adapter. The only things that may stand in for the automation brake are
 * decided by the caller of this function with durable or server-side evidence:
 * a verified scoped-canary transport authority, or a manual-operator verdict
 * issued by manual-send-authority.js (checked with isManualSendAuthorityVerdict
 * in sendTextgridSMS, never here).
 */
export function evaluateTextgridRuntimeBrakeForSend(runtime_brake = {}, context = {}) {
  const metadata = { ...objectMetadata(context.metadata) };
  const source = clean(context.source) || clean(metadata.source) || null;
  const send_source = clean(context.send_source) || clean(metadata.send_source) || null;
  const manual_operator_send =
    asBoolean(context.manual_operator_send, false) ||
    asBoolean(metadata.manual_operator_send, false);
  const normalized_metadata = {
    ...metadata,
    ...(source ? { source } : {}),
    ...(send_source ? { send_source } : {}),
    ...(manual_operator_send ? { manual_operator_send: true } : {}),
  };

  if (runtime_brake?.ok !== false) {
    return {
      ok: true,
      blocked: false,
      metadata: normalized_metadata,
    };
  }

  return {
    ok: false,
    blocked: true,
    error: runtime_brake.error || "runtime_brake_active",
    reason: runtime_brake.reason || "runtime_brake_active",
    message: runtime_brake.message || "Send blocked by runtime safety brake.",
    metadata: normalized_metadata,
  };
}

function safeEqual(left, right) {
  const leftBuffer = Buffer.from(String(left ?? ""), "utf8");
  const rightBuffer = Buffer.from(String(right ?? ""), "utf8");

  if (leftBuffer.length !== rightBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function getTextgridSendCredentials() {
  const config = getValidatedTextgridConfig();
  return {
    account_sid: config.account_sid,
    auth_token: config.auth_token,
    configured: config.configured,
    missing: config.missing,
  };
}

export function getTextgridProviderCapabilities() {
  return {
    message_status_lookup: {
      ...TEXTGRID_PROVIDER_CAPABILITIES.message_status_lookup,
    },
  };
}

export function getTextgridSendCredentialStatus() {
  const readiness = getTextgridProviderReadiness();
  const credentials = getTextgridSendCredentials();

  return {
    provider: readiness.provider,
    configured: readiness.configured,
    missing: credentials.missing,
    account_sid_present: readiness.account_sid_present,
    auth_token_present: readiness.auth_token_present,
    sending_identity_configured: readiness.sending_identity_configured,
    webhook_configured: readiness.webhook_configured,
    status_callback_enabled: readiness.status_callback_enabled,
    status_callback_configured: readiness.status_callback_configured,
    base_url: TEXTGRID_BASE_URL,
    send_endpoint: getTextgridSendEndpoint(credentials.account_sid),
  };
}

export function hasTextgridSendCredentials() {
  return getTextgridSendCredentials().configured;
}

// Build the fixed TextGrid send endpoint.
//
// The provider was previously configurable enough to drift onto incorrect
// routes. Sending is now pinned to TextGrid's versioned Messages.json path.
export function getTextgridSendEndpoint(account_sid = null) {
  const sid = clean(
    account_sid ||
      ENV.TEXTGRID_ACCOUNT_SID ||
      process.env.TEXTGRID_ACCOUNT_SID
  );
  const account_segment = sid ? encodeURIComponent(sid) : TEXTGRID_ACCOUNT_SID_PLACEHOLDER;
  return `${TEXTGRID_BASE_URL}/Accounts/${account_segment}${TEXTGRID_MESSAGES_RESOURCE}`;
}

export function getTextgridWebhookSecret() {
  return clean(loadTextgridConfig().webhook_secret);
}

export function hasTextgridWebhookSecret() {
  return Boolean(getTextgridWebhookSecret());
}

export function buildTextgridBearerToken({
  account_sid = getValidatedTextgridConfig().account_sid,
  auth_token = getValidatedTextgridConfig().auth_token,
} = {}) {
  const normalized_account_sid = clean(account_sid);
  const normalized_auth_token = clean(auth_token);

  if (!normalized_account_sid || !normalized_auth_token) {
    return "";
  }

  return Buffer.from(
    `${normalized_account_sid}:${normalized_auth_token}`,
    "utf8"
  ).toString("base64");
}

export function buildTextgridSendHeaders(credentials = {}) {
  return {
    Authorization: `Bearer ${buildTextgridBearerToken(credentials)}`,
    "Content-Type": "application/json",
  };
}

export function buildTextgridSendPayload({
  body = "",
  from = "",
  to = "",
  statusCallback = null,
} = {}) {
  const payload = {
    body: String(body ?? ""),
    from: clean(from),
    to: clean(to),
  };
  const resolved_callback = clean(statusCallback);
  if (resolved_callback) {
    payload.StatusCallback = resolved_callback;
  }
  return payload;
}

function buildTextgridWebhookDigests(raw_body, webhook_secret) {
  const body = String(raw_body ?? "");
  const secret = clean(webhook_secret);

  return {
    hex: crypto.createHmac("sha1", secret).update(body, "utf8").digest("hex"),
    base64: crypto.createHmac("sha1", secret).update(body, "utf8").digest("base64"),
  };
}

export function verifyTextgridWebhookSignature({
  raw_body = "",
  signature = "",
  webhook_secret = getTextgridWebhookSecret(),
} = {}) {
  const normalized_signature = clean(signature);
  const normalized_secret = clean(webhook_secret);

  if (!normalized_secret) {
    return {
      ok: true,
      verified: false,
      required: false,
      algorithm: "HMAC-SHA1",
      reason: "webhook_secret_not_configured",
      signature_present: Boolean(normalized_signature),
    };
  }

  if (!normalized_signature) {
    return {
      ok: false,
      verified: false,
      required: true,
      algorithm: "HMAC-SHA1",
      reason: "missing_signature",
      signature_present: false,
    };
  }

  const { hex, base64 } = buildTextgridWebhookDigests(raw_body, normalized_secret);
  const candidates = [
    hex,
    base64,
    `sha1=${hex}`,
    `sha1=${base64}`,
  ];
  const matched_signature = candidates.find((candidate) =>
    safeEqual(candidate, normalized_signature)
  );

  return {
    ok: Boolean(matched_signature),
    verified: Boolean(matched_signature),
    required: true,
    algorithm: "HMAC-SHA1",
    reason: matched_signature ? "verified" : "invalid_signature",
    signature_present: true,
  };
}

// ══════════════════════════════════════════════════════════════════════════
// NORMALIZATION
// ══════════════════════════════════════════════════════════════════════════

export function normalizePhone(value) {
  return normalizeUsPhoneToE164(value);
}

/**
 * Canonical inbound phone normalization: always E.164 (+1XXXXXXXXXX for US).
 * Never return bare 10-digit forms — those collide with archived non-E.164
 * thread aliases (e.g. 6128072000 vs +16128072000).
 */
export function normalizeInboundTextgridPhone(value) {
  if (value == null || value === "") return null;
  const e164 = normalizePhone(value);
  if (e164) return e164;
  const digits = String(value).replace(/\D/g, "");
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return null;
}

// ══════════════════════════════════════════════════════════════════════════
// RETRYABLE STATUS CLASSIFICATION
// ══════════════════════════════════════════════════════════════════════════

const RETRYABLE_STATUSES = new Set([408, 409, 420, 425, 429, 500, 502, 503, 504]);

function isRetryable(status) {
  return RETRYABLE_STATUSES.has(status);
}

// ══════════════════════════════════════════════════════════════════════════
// FAILURE BUCKET CLASSIFICATION
// ══════════════════════════════════════════════════════════════════════════

export function mapTextgridFailureBucket(result) {
  if (!result || result.ok || result.success) return null;

  const classified = classifyTextGridProviderError({
    message: result.error_message,
    status: result.error_status,
    code: result.error_code,
    data: result.raw || result.data,
  });
  if (classified.failure_bucket) return classified.failure_bucket;

  const status = result.error_status ?? 0;
  const msg = String(result.error_message ?? "").toLowerCase();

  if (msg.includes("21610") || msg.includes("blacklist")) {
    return "provider_blacklist_pair";
  }

  if (msg.includes("opt out") || msg.includes("dnc")) return "DNC";
  if (msg.includes("spam")) return "Spam";
  if (
    msg.includes("invalid number") ||
    msg.includes("invalid destination") ||
    msg.includes("invalid sending number")
  ) {
    return "Hard Bounce";
  }
  if ([400, 404].includes(status)) return "Hard Bounce";
  if (RETRYABLE_STATUSES.has(status)) return "Soft Bounce";

  return "Other";
}

// ══════════════════════════════════════════════════════════════════════════
// SEND
// ══════════════════════════════════════════════════════════════════════════

export async function sendTextgridSMS({
  to,
  from,
  body,
  media_urls = [],
  client_reference_id = null,
  message_type = "sms",
  seller_first_name = null,
  bypass_system_control = false,
  bypass_content_guards = false,
  // queue_agent_text (link #32): the body is the agent's EXACT text, verified against its immutable ledger record by
  // the agent-text row gate — nothing was rendered, so the blank-greeting rule (a missing merge-field name) does not
  // apply; every other content guard does (transport-content-rules.js, profile 'agent_text').
  agent_text_exact_body = false,
  bypass_reason = null,
  source = null,
  send_source = null,
  manual_operator_send = false,
  metadata = null,
  statusCallback = null,
  transport_authority = null,
  logical_communication_id = null,
  supabaseClient = null,
  // The authority verdict this send runs under, as issued by
  // manual-send-authority.js or canonical-send-authority.js. Only a verdict
  // the manual authority actually ISSUED (WeakSet-tracked, see
  // isManualSendAuthorityVerdict) is treated as a manual-operator send; a
  // verdict-shaped object from anywhere else, and every metadata/source
  // string, is automation and meets the automation brake.
  send_authority = null,
  // Test seam for the AGNTEI supervisor checks ({ readStatus, readLock, env, now }).
  // Production passes nothing: the checks read the database fresh.
  supervisor = null,
}) {
  const send_metadata = { ...objectMetadata(metadata) };
  const send_context = {
    source: clean(source) || clean(send_metadata.source) || null,
    send_source: clean(send_source) || clean(send_metadata.send_source) || null,
    manual_operator_send:
      asBoolean(manual_operator_send, false) ||
      asBoolean(send_metadata.manual_operator_send, false),
    metadata: send_metadata,
  };
  const manual_operator_authority = isManualSendAuthorityVerdict(send_authority);
  if (manual_operator_authority) {
    // Record which authority licensed the send, on the send itself.
    Object.assign(send_metadata, describeSendAuthorityForMetadata(send_authority));
  }

  if (hasSupabaseConfig()) {
    // ── TRUE GLOBAL SHUTDOWN: one key, every path, checked at the last hop ──
    // Defence in depth behind the authorities (both already deny on it). An
    // operator verdict, a canary authority, nothing lifts this one.
    const global_send_shutdown_at = await getSystemValue(GLOBAL_SEND_SHUTDOWN_KEY);
    if (isGlobalSendShutdownActive(global_send_shutdown_at)) {
      info("send.blocked_global_send_shutdown", {
        to_input: to,
        client_reference_id,
        manual_operator_authority,
        source: send_context.source,
        send_source: send_context.send_source,
      });
      throw localRefusal(
        "global_send_shutdown_active",
        "sendTextgridSMS: global_send_shutdown_active - send blocked by global send shutdown",
        { to, from, body }
      );
    }
  }

  // ── AGNTEI INDEPENDENT SUPERVISOR (launch condition 7), at the last hop ──
  // Every send that is not an authenticated operator's manual Inbox send (a
  // verdict manual-send-authority.js issued) is AUTOMATED and needs a fresh,
  // signed, ok supervisor heartbeat: queue runner, campaign dispatch, agent
  // texts, replays, buyer blasts, verification and scoped canaries alike. The
  // manual Inbox send is not held by the heartbeat but refuses on a thread the
  // supervisor locked. Both are read fresh; a failed read refuses. Outside the
  // test runtime this applies whether or not Supabase is configured (no
  // database = no heartbeat = refused).
  if (manual_operator_authority) {
    const lock = await checkSupervisorThreadLock(
      supervisorThreadKeys(send_metadata.thread_key, to, normalizePhone(to)),
      { ...(supervisor || {}), ...(supabaseClient ? { supabase: supabaseClient } : {}) }
    );
    if (!lock.ok) {
      info("send.blocked_supervisor_thread_lock", {
        reason: lock.reason,
        lock_id: lock.lock_id ?? null,
        client_reference_id,
        operator_id: send_metadata.operator_id || null,
      });
      throw localRefusal(
        lock.reason,
        `sendTextgridSMS: ${lock.reason} - the AGNTEI supervisor locked this thread`,
        { to, from, body, supervisor_lock_id: lock.lock_id ?? null }
      );
    }
  } else {
    const heartbeat = await checkSupervisorHeartbeat({
      ...(supervisor || {}),
      ...(supabaseClient ? { supabase: supabaseClient } : {}),
      action: "sendTextgridSMS",
    });
    if (!heartbeat.ok) {
      info("send.blocked_supervisor_heartbeat", {
        reason: heartbeat.reason,
        detail: heartbeat.detail ?? null,
        age_ms: heartbeat.age_ms ?? null,
        client_reference_id,
        source: send_context.source,
        send_source: send_context.send_source,
      });
      throw localRefusal(
        heartbeat.reason,
        `sendTextgridSMS: ${heartbeat.reason} - automated send held until the AGNTEI supervisor heartbeat is fresh, signed and ok`,
        { to, from, body, supervisor_detail: heartbeat.detail ?? null }
      );
    }
  }

  if (hasSupabaseConfig() && manual_operator_authority) {
    // An authenticated operator under manual_send_mode=enabled is not campaign
    // automation: the queue emergency stop / processor mode brake does not
    // apply. The verdict was evaluated by the dispatch seam immediately before
    // provider_request_started; the global shutdown was re-checked just above.
    Object.assign(send_metadata, {
      ...(send_context.source ? { source: send_context.source } : {}),
      ...(send_context.send_source ? { send_source: send_context.send_source } : {}),
      manual_operator_send: true,
    });
    info("send.manual_operator_authority", {
      to_input: to,
      client_reference_id,
      send_authority: send_metadata.send_authority,
      send_authority_version: send_metadata.send_authority_version,
      operator_id: send_metadata.operator_id || null,
    });
  } else if (hasSupabaseConfig()) {
    const runtime_brake = evaluateQueueSendRuntimeBrakes(
      {
        queue_processor_mode: await getSystemValue("queue_processor_mode"),
        queue_emergency_stop_at: await getSystemValue("queue_emergency_stop_at"),
      },
      { action: "sendTextgridSMS", failClosed: false }
    );
    const runtime_brake_decision = evaluateTextgridRuntimeBrakeForSend(runtime_brake, send_context);
    if (!runtime_brake_decision.ok) {
      // ── THE ONE EXCEPTION: A VERIFIED SCOPED-CANARY TRANSPORT AUTHORITY ──
      //
      // §11 Slice 4H proved this brake makes `scoped_canary_only` an
      // unreachable mode: canonical scoped-canary authority succeeds upstream
      // and transport refuses downstream, so no canary can ever reach the
      // provider while the global emergency stop is set.
      //
      // The exception is NOT "a canary said so". `transport_authority` is a
      // bundle of CLAIMS; the verifier re-checks every one against durable
      // rows this process does not own, including a consumed_at that only the
      // claim transaction can produce. A caller that fabricates the object
      // fails at the database, not here. Ordinary, manual and campaign sends
      // never construct one and are wholly unaffected: they still stop dead.
      //
      // AN EMERGENCY STOP IS NEVER EXCUSED (security review task_60c527d3,
      // finding 2). queue_emergency_stop_at is what agntei_supervisor_halt and
      // an operator's stop set; a verified canary must stop dead at it like
      // every other send. The exception lifts only the processor-mode brake
      // (queue_processor_paused), which is how scoped_canary_only runs. The
      // runtime brake reports the emergency stop first, so a stop set together
      // with a paused processor is refused here as the stop. The verifier is
      // not consulted at all, so nothing it could return lifts the stop.
      const exception = runtime_brake_decision.reason === "queue_emergency_stop_active"
        ? { ok: false, reason: "emergency_stop_not_excusable" }
        : await verifyScopedCanaryTransportAuthority(transport_authority, {
          to: normalizePhone(to),
          logical_communication_id,
          supabase: supabaseClient || defaultSupabase,
        });

      if (!exception.ok) {
        info("send.blocked_runtime_brake", {
          reason: runtime_brake_decision.reason,
          transport_authority_reason: exception.reason,
          to_input: to,
          client_reference_id,
          bypass_system_control: Boolean(bypass_system_control),
          source: send_context.source,
          send_source: send_context.send_source,
          manual_operator_send: send_context.manual_operator_send,
        });
        // The brake is still the refusal. The failed exception is recorded as
        // the REASON the brake was not lifted, never as a second failure mode.
        throw localRefusal(
          runtime_brake_decision.reason || "runtime_brake_active",
          `sendTextgridSMS: ${runtime_brake_decision.reason} - send blocked by runtime safety brake`,
          { to, from, body, transport_authority_reason: exception.reason }
        );
      }

      // Loud on purpose. A send that crossed an active emergency stop must be
      // the most conspicuous line in the log, with the evidence that excused it.
      info("send.scoped_canary_transport_authority_verified", {
        brake_reason: runtime_brake_decision.reason,
        client_reference_id,
        ...exception.evidence,
      });
      // The normalized context is still recorded, exactly as on the unblocked
      // path, so an excused send carries the same provenance as any other.
      Object.assign(send_metadata, runtime_brake_decision.metadata, {
        scoped_canary_transport_authority: exception.evidence,
        brake_excused_reason: runtime_brake_decision.reason,
      });
    } else {
      Object.assign(send_metadata, runtime_brake_decision.metadata);
    }
  }

  // ── System control gate ────────────────────────────────────────────────
  const sms_enabled = await getSystemFlag("outbound_sms_enabled", { failClosedOnError: false });
  if (!sms_enabled && !bypass_system_control) {
    info("send.blocked_system_control", {
      flag: "outbound_sms_enabled",
      to_input: to,
      client_reference_id,
    });
    throw localRefusal(
      "outbound_sms_disabled",
      "sendTextgridSMS: outbound_sms_enabled flag is false — send blocked by system_control",
      { to, from, body }
    );
  }
  if (!sms_enabled && bypass_system_control) {
    info("send.bypassed_system_control", {
      flag: "outbound_sms_enabled",
      to_input: to,
      client_reference_id,
      bypass_reason: clean(bypass_reason) || "manual_operator_send",
    });
  }

  const normalized_to = normalizePhone(to);
  const normalized_from = normalizePhone(from);
  const credentials = getTextgridSendCredentials();

  if (!normalized_to) {
    throw localRefusal("invalid_to_number", `sendTextgridSMS: invalid 'to' number — "${to}"`);
  }

  if (!normalized_from) {
    throw localRefusal("invalid_from_number", `sendTextgridSMS: invalid 'from' number — "${from}"`);
  }

  const trimmed_body = String(body ?? "").trim();
  if (!trimmed_body) {
    throw localRefusal("empty_message_body", "sendTextgridSMS: message body is empty");
  }

  // ── Content guards ────────────────────────────────────────────────────
  // Block messages with blank seller greeting ("Hello ,").
  if (!bypass_content_guards && appliesBlankGreetingRule(agent_text_exact_body === true ? "agent_text" : "rendered") && BLANK_GREETING_RE.test(trimmed_body)) {
    info("send.blocked_missing_name", {
      reason: "blank_seller_greeting",
      client_reference_id,
      to: normalized_to,
    });
    throw localRefusal(
      "blank_seller_greeting",
      "sendTextgridSMS: message contains blank greeting (missing seller_first_name)",
      { to: normalized_to, from: normalized_from, body: trimmed_body }
    );
  }

  // Block messages with unresolved template placeholders.
  if (!bypass_content_guards && UNRESOLVED_PLACEHOLDER_RE.test(trimmed_body)) {
    info("send.blocked_missing_name", {
      reason: "unresolved_placeholder",
      client_reference_id,
      to: normalized_to,
    });
    throw localRefusal(
      "unresolved_placeholder",
      "sendTextgridSMS: message contains unresolved placeholder",
      { to: normalized_to, from: normalized_from, body: trimmed_body }
    );
  }

  // Block if explicit seller_first_name is empty.
  if (!bypass_content_guards && seller_first_name !== null && String(seller_first_name).trim() === "") {
    info("send.blocked_missing_name", {
      reason: "seller_first_name_blank",
      client_reference_id,
      to: normalized_to,
    });
    throw localRefusal(
      "seller_first_name_blank",
      "sendTextgridSMS: seller_first_name is blank — send blocked",
      { to: normalized_to, from: normalized_from, body: trimmed_body }
    );
  }

  try {
    if (!credentials.configured) {
      const configuration_error = buildTextgridConfigurationError(
        loadTextgridConfig()
      );
      warn("textgrid.configuration_missing", {
        provider: configuration_error.provider,
        missing: configuration_error.missing,
        to_input: to,
        from_input: from,
        client_reference_id,
        source: send_context.source,
        send_source: send_context.send_source,
      });
      throw localRefusal("provider_configuration_missing", configuration_error.message, {
        endpoint: getTextgridSendEndpoint(),
        to: normalized_to,
        from: normalized_from,
        body: trimmed_body,
        data: {
          code: configuration_error.code,
          provider: configuration_error.provider,
          missing: configuration_error.missing,
        },
      });
    }

    const send_endpoint = getTextgridSendEndpoint(credentials.account_sid);
    const status_callback_enabled =
      (ENV.TEXTGRID_STATUS_CALLBACK_ENABLED === true) ||
      ["1", "true", "yes", "on"].includes(lower(process.env.TEXTGRID_STATUS_CALLBACK_ENABLED || ""));
    const payload = buildTextgridSendPayload({
      body: trimmed_body,
      from: normalized_from,
      to: normalized_to,
      statusCallback: status_callback_enabled ? clean(statusCallback) : null,
    });

    const response = await fetch(send_endpoint, {
      method: "POST",
      headers: buildTextgridSendHeaders(credentials),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }).catch((error) => {
      // Preserve the transport evidence BEFORE wrapping. The original name and
      // cause.code are the only signal distinguishing "never left" from "no
      // answer", and wrapping without them previously destroyed it.
      const phase = classifyNetworkFailurePhase(error);
      throw new TextGridError(
        clean(error?.message) || "TextGrid network request failed",
        {
          endpoint: send_endpoint,
          to: normalized_to,
          from: normalized_from,
          body: trimmed_body,
          cause_name: clean(error?.name) || null,
          cause_code: clean(error?.cause?.code || error?.code) || null,
          network_phase: phase.phase,
          may_have_transmitted: phase.may_have_transmitted,
        }
      );
    });

    const text = await response.text();

    console.log("TEXTGRID STATUS:", response.status);
    console.log("TEXTGRID RESPONSE:", text);

    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      // The request was transmitted and the provider answered; we simply cannot
      // read the answer. Acceptance cannot be excluded.
      throw new TextGridError(`Invalid JSON response: ${text}`, {
        status: response.status,
        raw_text: text,
        endpoint: send_endpoint,
        to: normalized_to,
        from: normalized_from,
        body: trimmed_body,
        network_phase: "inflight",
        may_have_transmitted: true,
      });
    }

    if (!response.ok) {
      throw new TextGridError(`TextGrid HTTP failure: ${text}`, {
        status: response.status,
        data,
        raw_text: text,
        endpoint: send_endpoint,
        to: normalized_to,
        from: normalized_from,
        body: trimmed_body,
      });
    }

    const sid = clean(data?.sid);
    if (!sid) {
      throw new TextGridError(`Missing SID (NOT SENT): ${text}`, {
        status: response.status,
        data,
        raw_text: text,
        endpoint: send_endpoint,
        to: normalized_to,
        from: normalized_from,
        body: trimmed_body,
      });
    }

    const provider_status = lower(data?.status);
    if (["failed", "undelivered"].includes(provider_status)) {
      throw new TextGridError(`Carrier rejected message: ${text}`, {
        status: response.status,
        data,
        raw_text: text,
        endpoint: send_endpoint,
        to: normalized_to,
        from: normalized_from,
        body: trimmed_body,
      });
    }

    return {
      success: true,
      ok: true,
      provider: "textgrid",
      sid,
      message_id: sid,
      provider_message_id: sid,
      status: clean(data?.status) || "sent",
      raw: data,
      to: normalized_to,
      from: normalized_from,
      body: trimmed_body,
      endpoint: send_endpoint,
      metadata: {
        ...send_metadata,
        ...(send_context.source ? { source: send_context.source } : {}),
        ...(send_context.send_source ? { send_source: send_context.send_source } : {}),
        ...(send_context.manual_operator_send ? { manual_operator_send: true } : {}),
      },
    };
  } catch (error) {
    const tge =
      error instanceof TextGridError
        ? error
        : new TextGridError(clean(error?.message) || "Unknown TextGrid error", {
            endpoint: getTextgridSendEndpoint(credentials.account_sid || null),
            to: normalized_to,
            from: normalized_from,
            body: trimmed_body,
          });

    warn("textgrid.send_failed", {
      to_input: to,
      from_input: from,
      to: tge.to || normalized_to,
      from: tge.from || normalized_from,
      status: tge.status,
      message: tge.message,
      error_data: tge.data,
      raw_text: tge.raw_text,
      endpoint: tge.endpoint || getTextgridSendEndpoint(credentials.account_sid || null),
      resource: TEXTGRID_MESSAGES_RESOURCE,
      client_reference_id,
    });

    const classified = classifyTextGridProviderError(tge);
    try {
      if (!classified.compliance_related) {
        await recordSystemAlert({
          subsystem: "textgrid",
          code: "send_failed",
          severity: tge.status && tge.status >= 500 ? "high" : "warning",
          retryable: classified.retryable,
          summary: `TextGrid send failed: ${tge.message}`,
          dedupe_key: `textgrid_send_${clean(tge.status) || "unknown"}`,
          affected_ids: [tge.to || normalized_to, tge.from || normalized_from],
          metadata: {
            status: tge.status,
            data: tge.data,
            raw_text: tge.raw_text,
            provider_code: classified.provider_code || null,
            endpoint: tge.endpoint || getTextgridSendEndpoint(credentials.account_sid || null),
          },
        });
      }
    } catch (alert_error) {
      warn("textgrid.send_failed_alert_record_failed", {
        message: clean(alert_error?.message) || "unknown",
        original_message: tge.message,
        original_status: tge.status,
        endpoint: tge.endpoint || getTextgridSendEndpoint(credentials.account_sid || null),
      });
    }

    throw tge;
  }
}

// Re-exported for callers that reach transport-phase classification through the
// provider adapter. The definition lives in the messaging domain.
export { classifyNetworkFailurePhase };
