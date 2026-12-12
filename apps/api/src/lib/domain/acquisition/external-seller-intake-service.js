import crypto from 'node:crypto';

import { getDefaultSupabaseClient } from '@/lib/supabase/default-client.js';
import { normalizeOfferrAddress } from '@/lib/domain/offerr/offerr-contracts.js';
import { resolveOfferrSubjectProperty } from '@/lib/domain/offerr/offerr-property-resolution.js';
import { isValidUsPhone, normalizePhone } from '@/lib/utils/phones.js';

export const EXTERNAL_SELLER_INTAKE_SCHEMA = 'pco-intake/v1';
export const PROMINENT_SOURCE_APPLICATION = 'prominent_cash_offer';
export const PROMINENT_SOURCE_CHANNEL = 'web_seller_intake';
export const EXTERNAL_INTAKE_MAX_BYTES = 32_768;

const ATTRIBUTION_KEYS = [
  'canonical_path',
  'landing_path',
  'referrer',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'gclid',
  'fbclid',
];

// Scalars only: an object or array in a text field (for example {"toString": null}) is treated as absent,
// so it fails validation with a 422 instead of throwing during string conversion.
function clean(value) {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value).trim();
  return '';
}

// E.164: a plus sign and 8 to 15 digits, the first not zero. normalizePhone keeps formatted 10-digit US
// numbers (+1XXXXXXXXXX) and does not bound longer input, so the result is checked here.
const E164 = /^\+[1-9]\d{7,14}$/;

// A field that is present but neither a scalar nor null is malformed, not absent: an optional field
// sent as an object or array fails with a 422 instead of being dropped.
function isMalformed(value) {
  return value !== undefined && value !== null && typeof value === 'object';
}

function optional(value, max = 500) {
  const result = clean(value);
  if (!result) return null;
  return result.slice(0, max);
}

function normalizeEmail(value) {
  const email = clean(value).toLowerCase();
  return email || null;
}

function splitDisplayName(name) {
  const parts = clean(name).split(/\s+/).filter(Boolean);
  return {
    first_name: parts[0] || null,
    last_name: parts.length > 1 ? parts.slice(1).join(' ') : null,
  };
}

function buildAttribution(source = {}) {
  return Object.fromEntries(
    ATTRIBUTION_KEYS.map((key) => [key, optional(source?.[key], key === 'referrer' ? 1_000 : 240)])
      .filter(([, value]) => value !== null),
  );
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]),
  );
}

export function buildExternalIntakePayloadHash(payload) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(canonicalize(payload)))
    .digest('hex');
}

function validateDate(value) {
  const parsed = Date.parse(clean(value));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

/**
 * Normalize the public PCO envelope into the only shape accepted by the
 * canonical external-intake writer. This function never writes and never logs
 * seller PII. Seller-entered property facts remain explicitly unverified.
 */
export function normalizeExternalSellerIntake(input = {}, { now = new Date() } = {}) {
  const errors = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: ['intake_must_be_object'], intake: null };
  }

  if (clean(input.schema_version) !== EXTERNAL_SELLER_INTAKE_SCHEMA) {
    errors.push('unsupported_schema_version');
  }

  const idempotencyKey = clean(input.idempotency_key);
  if (idempotencyKey.length < 8 || idempotencyKey.length > 128) {
    errors.push('invalid_idempotency_key');
  }

  const seller = input.seller && typeof input.seller === 'object' && !Array.isArray(input.seller)
    ? input.seller
    : {};
  const property = input.property && typeof input.property === 'object' && !Array.isArray(input.property)
    ? input.property
    : {};
  const context = property.context && typeof property.context === 'object' && !Array.isArray(property.context)
    ? property.context
    : {};
  const consent = input.consent && typeof input.consent === 'object' && !Array.isArray(input.consent)
    ? input.consent
    : {};

  const sellerDisplayName = clean(seller.name);
  if (sellerDisplayName.length < 2 || sellerDisplayName.length > 160) errors.push('invalid_seller_name');

  const phoneInput = clean(seller.phone);
  const normalizedPhone = normalizePhone(phoneInput);
  if (!isValidUsPhone(phoneInput) || !E164.test(normalizedPhone)) errors.push('invalid_seller_phone');

  const email = normalizeEmail(seller.email);
  if (isMalformed(seller.email) || (email && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)))) {
    errors.push('invalid_seller_email');
  }
  if (['property_type', 'condition', 'situation', 'timeline', 'note'].some((field) => isMalformed(context[field]))) {
    errors.push('invalid_property_context');
  }

  const address = clean(property.address);
  if (address.length < 8 || address.length > 240) errors.push('invalid_property_address');

  // The hash covers what the caller sent. A receipt time generated here (no client.submitted_at) is stored but
  // kept out of the hash, so an identical retry is a replay, not a 409.
  const suppliedSubmittedAt = validateDate(input.client?.submitted_at);
  const submittedAt = suppliedSubmittedAt || now.toISOString();
  const consentCapturedAt = validateDate(consent.captured_at);
  if (consent.contact_requested !== true) errors.push('contact_consent_required');
  if (!consentCapturedAt) errors.push('invalid_consent_timestamp');

  const name = splitDisplayName(sellerDisplayName);
  const normalizedAddress = normalizeOfferrAddress(address);
  const attribution = buildAttribution(input.source);
  const propertyType = optional(context.property_type, 120);
  const condition = optional(context.condition, 120);
  const situation = optional(context.situation, 160);
  const timeline = optional(context.timeline, 120);
  const note = optional(context.note, 1_000);

  const draft = {
    schema_version: EXTERNAL_SELLER_INTAKE_SCHEMA,
    source_application: PROMINENT_SOURCE_APPLICATION,
    source_channel: PROMINENT_SOURCE_CHANNEL,
    idempotency_key: idempotencyKey,
    seller_display_name: sellerDisplayName,
    seller_first_name: name.first_name,
    seller_last_name: name.last_name,
    seller_phone: normalizedPhone || null,
    seller_email: email,
    property_address: address,
    normalized_address: normalizedAddress,
    property_type: propertyType,
    property_condition: condition,
    seller_situation: situation,
    selling_timeline: timeline,
    seller_note: note,
    attribution,
    consent: {
      contact_requested: true,
      captured_at: consentCapturedAt,
      policy_version: optional(consent.policy_version, 80),
      disclosure_version: optional(consent.disclosure_version, 80),
      // Inbound seller request, not marketing consent: keep the scope evidence so no campaign or
      // marketing workflow can treat the seller as opted in. Absent or anything but true is false.
      marketing_opt_in: consent.marketing_opt_in === true,
      disclosures: (Array.isArray(consent.disclosures) ? consent.disclosures : [])
        .filter((d) => d && typeof d === 'object' && !Array.isArray(d))
        .slice(0, 10)
        .map((d) => ({
          key: optional(d.key, 80),
          scope: optional(d.scope, 40),
          version: optional(d.version, 40),
          accepted: d.accepted === true,
        })),
    },
    client_metadata: {
      submitted_at: submittedAt,
      user_agent_class: optional(input.client?.user_agent_class, 40),
    },
  };

  if (errors.length) return { ok: false, errors, intake: null };
  return {
    ok: true,
    errors: [],
    intake: {
      ...draft,
      payload_hash: buildExternalIntakePayloadHash({
        ...draft,
        client_metadata: { ...draft.client_metadata, submitted_at: suppliedSubmittedAt },
      }),
    },
  };
}

function db(deps = {}) {
  return deps.supabase ?? deps.supabaseClient ?? getDefaultSupabaseClient();
}

// Always the normalized address, whether or not the property resolves. A key built from the resolved property
// id would change when the same address first resolves NOT_FOUND and later RESOLVED, and the RPC would then
// miss the earlier submission and open a second opportunity. Alternate spellings of one resolved property are
// still matched by the RPC's fallback on primary_property_id.
function propertyMatchKey({ normalizedAddress }) {
  return crypto.createHash('sha256').update(`address:${normalizedAddress}`).digest('hex');
}

async function resolveProperty(intake, deps, client) {
  const resolver = deps.resolveProperty ?? resolveOfferrSubjectProperty;
  const result = await resolver(
    { rawAddress: intake.property_address, normalizedAddress: intake.normalized_address },
    { ...deps, db: client },
  );
  const propertyId = result?.status === 'RESOLVED' ? clean(result.property_id) || null : null;
  return {
    property_id: propertyId,
    resolution_status: result?.status || 'NOT_ATTEMPTED',
    resolution_reason: result?.reason || null,
  };
}

/**
 * Canonical writer for trusted external seller-acquisition surfaces. The only
 * database mutation is the single RPC, whose transaction owns idempotency,
 * identity matching, opportunity creation, and initial inbox state.
 */
export async function ingestExternalSellerIntake(input, deps = {}) {
  const logger = deps.logger;
  const normalized = input?.payload_hash ? { ok: true, intake: input, errors: [] } : normalizeExternalSellerIntake(input, deps);
  if (!normalized.ok) return { ok: false, failure_code: 'invalid_external_seller_intake', validation_errors: normalized.errors };

  const client = db(deps);
  const intake = normalized.intake;
  const resolved = await resolveProperty(intake, deps, client);
  const params = {
    p_schema_version: intake.schema_version,
    p_source_application: intake.source_application,
    p_source_channel: intake.source_channel,
    p_idempotency_key: intake.idempotency_key,
    p_payload_hash: intake.payload_hash,
    p_seller_display_name: intake.seller_display_name,
    p_seller_first_name: intake.seller_first_name,
    p_seller_last_name: intake.seller_last_name,
    p_seller_phone: intake.seller_phone,
    p_seller_email: intake.seller_email,
    p_property_address: intake.property_address,
    p_property_match_key: propertyMatchKey({ normalizedAddress: intake.normalized_address }),
    p_property_id: resolved.property_id,
    p_property_type: intake.property_type,
    p_property_condition: intake.property_condition,
    p_seller_situation: intake.seller_situation,
    p_selling_timeline: intake.selling_timeline,
    p_seller_note: intake.seller_note,
    p_attribution: intake.attribution,
    p_consent: intake.consent,
    p_client_metadata: { ...intake.client_metadata, property_resolution: resolved },
    p_submitted_at: intake.client_metadata.submitted_at,
  };

  logger?.info?.('external_seller_intake.received', {
    source_application: intake.source_application,
    source_channel: intake.source_channel,
    schema_version: intake.schema_version,
    property_resolution_status: resolved.resolution_status,
  });

  const { data, error } = await client.rpc('ingest_external_seller_intake', params);
  if (error) {
    logger?.error?.('external_seller_intake.persistence_failed', {
      source_application: intake.source_application,
      error_code: error.code || null,
    });
    return { ok: false, failure_code: 'external_intake_persistence_failed' };
  }

  if (!data?.ok) {
    logger?.warn?.('external_seller_intake.rejected', {
      source_application: intake.source_application,
      failure_code: data?.failure_code || 'unknown',
    });
    return data || { ok: false, failure_code: 'external_intake_rejected' };
  }

  logger?.info?.(data.idempotent_replay ? 'external_seller_intake.idempotent_replay' : (data.matched_existing ? 'external_seller_intake.matched_existing' : 'external_seller_intake.accepted'), {
    source_application: intake.source_application,
    submission_id: data.submission_id || null,
    lead_id: data.lead_id || null,
    matched_existing: Boolean(data.matched_existing),
  });
  return data;
}

export default {
  normalizeExternalSellerIntake,
  ingestExternalSellerIntake,
  buildExternalIntakePayloadHash,
};
