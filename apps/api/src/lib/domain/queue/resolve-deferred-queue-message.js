// ─── resolve-deferred-queue-message.js ──────────────────────────────────────
// Dispatch-time template resolution for deferred follow-up queue rows.
//
// The canonical follow-up scheduler (seller-followup-scheduler.js) writes
// nurture rows with metadata.deferred_message_resolution=true and no message
// body — "message/template resolution happens later at send time". This module
// IS that send-time resolution: it maps the nurture intent to canonical
// template use cases, selects an active safe template from sms_templates, and
// renders it from the queue row's own personalization fields.
//
// An unresolvable row must pause for review — never hard-fail the queue run
// and never send an empty/blank message.

import { getDefaultSupabaseClient } from "@/lib/supabase/default-client.js";
import { personalizeTemplate } from "@/lib/sms/personalize_template.js";
import { prepareRenderedSmsForQueue } from "@/lib/sms/sanitize.js";
import { info, warn } from "@/lib/logging/logger.js";
import { selectVariant } from "@/lib/domain/messaging/adaptive-template-selection.js";
import { filterTemplatesForProperty, isTemplateCompatibleWithProperty, canonicalPropertyGroupOf } from "@/lib/domain/templates/template-asset-compatibility.js";
import { loadPropertyAssetRecord } from "@/lib/domain/queue/template-asset-guard.js";
import {
  isNoResponseFollowUpRow,
  loadThreadSentTemplateIds,
  resolveNoResponseFollowUpMessage,
} from "@/lib/domain/seller-flow/no-response-followup.js";
import {
  NURTURE_TEMPLATE_FAMILIES,
  loadNurtureRenderContext,
  missingNurtureContextFields,
} from "@/lib/domain/seller-flow/nurture-render-context.js";
import { agentNameForRow } from "@/lib/domain/outbound/outbound-persona.js";

function clean(value) {
  return String(value ?? "").trim();
}

function lower(value) {
  return clean(value).toLowerCase();
}

/**
 * Nurture intent → ordered canonical template use-case candidates.
 * First active, safe, renderable template wins. Keys match the intents the
 * follow-up scheduler persists as `use_case_template: nurture_<intent>`.
 */
export const NURTURE_TEMPLATE_CANDIDATES = Object.freeze({
  // Last-resort fallbacks (consider_selling / seller_asking_price) are the
  // catalog's approved safe_for_auto_reply pools, so a nurture follow-up can
  // always execute even while stage-specific variants await safety approval.
  // 30-day re-engage: the nurture family only — never the S1 first-touch
  // `consider_selling` pool ("Thanks for confirming…"). Unrenderable ⇒ pause.
  not_interested: NURTURE_TEMPLATE_FAMILIES.not_interested,
  listed_or_unavailable: ["listed_or_unavailable", "not_ready", "consider_selling"],
  tenant_or_occupancy: ["tenant_or_occupancy", "consider_selling_follow_up", "consider_selling"],
  condition_signal: ["condition_probe", "consider_selling_follow_up", "consider_selling"],
  asking_price_value: ["asking_price_follow_up", "seller_asking_price"],
  conditional_interest: ["consider_selling_follow_up", "not_ready", "consider_selling"],
  maybe_depends_on_price: ["consider_selling_follow_up", "not_ready", "seller_asking_price"],
  need_time: ["not_ready", "consider_selling_follow_up", "consider_selling"],
  // rc-8.5.21: a seller-requested check-back — the re-engagement family only, never the S1 pool
  seller_callback: ["not_ready", "consider_selling_follow_up"],
  unclear: ["soft_followup", "consider_selling_follow_up", "consider_selling"],
});

export function isDeferredQueueRow(queue_row = {}) {
  const metadata = queue_row?.metadata && typeof queue_row.metadata === "object" ? queue_row.metadata : {};
  return (
    metadata.deferred_message_resolution === true &&
    !clean(queue_row.message_body || queue_row.message_text || queue_row.rendered_message)
  );
}

export function nurtureIntentFromRow(queue_row = {}) {
  const metadata = queue_row?.metadata && typeof queue_row.metadata === "object" ? queue_row.metadata : {};
  const direct = lower(metadata.intent);
  if (direct) return direct;
  const from_template = lower(queue_row.use_case_template);
  if (from_template.startsWith("nurture_")) return from_template.slice("nurture_".length);
  return "unclear";
}

function buildRowPersonalization(queue_row = {}) {
  const first_name = clean(queue_row.seller_first_name);
  const display_name = clean(queue_row.seller_display_name);
  return {
    first_name: first_name || null,
    seller_first_name: first_name || null,
    agent_name: agentNameForRow(queue_row, { thread_key: queue_row.thread_key || queue_row.to_phone_number }),
    owner_name: display_name || first_name || null,
    seller_display_name: display_name || first_name || null,
    property_address: clean(queue_row.property_address) || null,
    // the row has no property_city column: a plan that resolved it carries it in metadata
    property_city: clean(queue_row.property_city) || clean(queue_row?.metadata?.property_city) || null,
    city: clean(queue_row.property_city) || clean(queue_row?.metadata?.property_city) || null,
    market_name: clean(queue_row.market) || null,
    property_type: clean(queue_row.property_type) || null,
    phone_e164: clean(queue_row.to_phone_number) || null,
  };
}

async function fetchCandidateTemplates(supabase, useCases, language) {
  // The seller's language only — never English by default (unknown language
  // is unknown; the caller holds before reaching here).
  const languages = [language];
  const { data, error } = await supabase
    .from("sms_templates")
    .select("*")
    .eq("is_active", true)
    .eq("safe_for_auto_reply", true)
    .in("language", languages)
    .in("use_case", useCases)
    .limit(50);
  if (error) throw error;
  return Array.isArray(data) ? data : [];
}

/**
 * Resolve a deferred follow-up row into a sendable message.
 * Returns { ok, resolved, message_body, template_id, use_case, reason }.
 */
export async function resolveDeferredQueueMessage(input_row = {}, deps = {}) {
  let queue_row = input_row;
  if (!isDeferredQueueRow(queue_row)) {
    return { ok: true, resolved: false, reason: "not_deferred" };
  }

  const supabase = deps.supabase || deps.supabaseClient || getDefaultSupabaseClient();
  if (!supabase) {
    return { ok: false, resolved: false, reason: "missing_supabase" };
  }

  // No-response follow-ups (S2 question / offer): re-validated silence,
  // strict reply language, the offer number exactly as sent (or no number).
  if (isNoResponseFollowUpRow(queue_row)) {
    try {
      const resolved = await resolveNoResponseFollowUpMessage(queue_row, { supabase, loadPropertyAssetRecord });
      if (resolved.resolved) {
        info("[DEFERRED_FOLLOWUP_RESOLVED]", {
          queue_row_id: queue_row.id || null,
          intent: "stage_no_reply",
          use_case: resolved.use_case,
          template_id: resolved.template_id,
        });
      }
      return resolved;
    } catch (error) {
      return { ok: false, resolved: false, reason: error?.message || "no_response_resolution_failed" };
    }
  }

  const intent = nurtureIntentFromRow(queue_row);
  // Stage-layer no-reply follow-ups carry the outbound's REAL use case
  // (metadata.followup_use_case / use_case_template, e.g. ownership_check).
  // They resolve exactly that use case and fail closed — never the "unclear"
  // nurture pool, which would misattribute a silent seller as an unclear one.
  let candidates;
  if (intent === "stage_no_reply") {
    const meta = queue_row?.metadata && typeof queue_row.metadata === "object" ? queue_row.metadata : {};
    const declared_use_case = lower(meta.followup_use_case || queue_row.use_case_template);
    if (!declared_use_case || declared_use_case === "stage_no_reply") {
      return { ok: false, resolved: false, reason: "stage_no_reply_use_case_missing" };
    }
    candidates = [declared_use_case];
  } else {
    candidates = NURTURE_TEMPLATE_CANDIDATES[intent] || NURTURE_TEMPLATE_CANDIDATES.unclear;
  }

  // Render context at send time: a nurture row written without name /
  // address / language / agent (every row before 2026-10-08) is re-resolved
  // from the thread and property — never rendered from a first-touch pool.
  let render_context = null;
  if (intent !== "stage_no_reply") {
    const missing = missingNurtureContextFields(queue_row).filter((f) => f !== "from_phone_number");
    if (missing.length) {
      try {
        const meta = queue_row?.metadata && typeof queue_row.metadata === "object" ? queue_row.metadata : {};
        const loader = typeof deps.loadNurtureRenderContext === "function" ? deps.loadNurtureRenderContext : loadNurtureRenderContext;
        const resolved = await loader(supabase, {
          thread_key: queue_row.to_phone_number || queue_row.thread_key,
          property_id: clean(queue_row.property_id) || null,
          inbound_message_event_id: clean(meta.inbound_message_event_id) || null,
          intent,
          known: {
            seller_first_name: queue_row.seller_first_name || meta.seller_first_name,
            property_address: queue_row.property_address,
            from_phone_number: queue_row.from_phone_number,
            language: queue_row.language || meta.language,
            agent_name: queue_row.agent_name,
          },
        });
        if (resolved && typeof resolved === "object") {
          render_context = Object.fromEntries(
            missing.filter((f) => clean(resolved[f])).map((f) => [f, resolved[f]])
          );
          queue_row = { ...queue_row, ...render_context };
        }
      } catch {
        render_context = null;
      }
    }
  }
  const row_language = clean(queue_row.language) || clean(queue_row?.metadata?.language);
  // UNKNOWN LANGUAGE IS UNKNOWN (owner): never fall back to English — hold the
  // row for review (the processor parks it as paused_deferred_unresolved).
  if (!row_language) {
    warn("[DEFERRED_FOLLOWUP_LANGUAGE_UNKNOWN]", { queue_row_id: queue_row.id || null, intent });
    return { ok: false, resolved: false, intent, reason: "language_unknown" };
  }

  let templates = [];
  try {
    templates = await fetchCandidateTemplates(supabase, candidates, row_language);
  } catch (error) {
    warn("[DEFERRED_FOLLOWUP_TEMPLATE_LOOKUP_FAILED]", {
      queue_row_id: queue_row.id || null,
      intent,
      error: error?.message || "template_lookup_failed",
    });
    return { ok: false, resolved: false, reason: "template_lookup_failed" };
  }

  // A stage no-reply follow-up never repeats copy this seller already received (founder 2026-12-23: the
  // first-touch silence chain sends up to three S1F follow-ups; each must be a different template).
  // An unreadable history fails open to "none" (the step's use case already differs from the anchor's).
  if (intent === "stage_no_reply" && templates.length > 0) {
    const already_sent = await loadThreadSentTemplateIds(supabase, queue_row.thread_key || queue_row.to_phone_number);
    if (already_sent.size > 0) templates = templates.filter((t) => !already_sent.has(clean(t.template_id || t.id)));
    // a first-touch silence plan names the templates whose EVERY placeholder it filled (plan time): only those
    const fillable = queue_row?.metadata?.first_touch_silence?.fillable_template_ids;
    if (Array.isArray(fillable)) {
      const allowed = new Set(fillable.map((v) => clean(v)));
      templates = templates.filter((t) => allowed.has(clean(t.template_id || t.id)));
    }
    // a deterministic choice (the read has no order): the lowest template id first
    templates = [...templates].sort((a, b) => clean(a.template_id || a.id).localeCompare(clean(b.template_id || b.id)));
  }

  // Asset eligibility before any ordering: a nurture follow-up about a
  // single-family home never resolves to copy written for another asset.
  let asset_record = null;
  try {
    asset_record = await loadPropertyAssetRecord(supabase, queue_row.property_id);
  } catch {
    asset_record = null;
  }
  const asset_group = canonicalPropertyGroupOf(asset_record || { property_type: queue_row.property_type });
  templates = filterTemplatesForProperty(templates, { propertyGroup: asset_group }).kept;

  // Preserve candidate priority order, then language preference.
  const rowLanguage = lower(row_language) || "english";
  const ordered = candidates
    .flatMap((useCase) => {
      const matching = templates.filter((t) => lower(t.use_case) === useCase);
      return [
        ...matching.filter((t) => lower(t.language) === rowLanguage),
        ...matching.filter((t) => lower(t.language) !== rowLanguage),
      ];
    });

  const personalization = buildRowPersonalization(queue_row);

  for (const template of ordered) {
    if (!clean(template.template_body)) continue;
    const rendered = personalizeTemplate(template.template_body, personalization);
    if (!rendered.ok || !clean(rendered.text)) continue;

    const prepared = prepareRenderedSmsForQueue({
      rendered_message_text: rendered.text,
      template_id: template.template_id || template.id || null,
      template_source: "sms_templates",
    });
    if (!prepared.ok || !clean(prepared.text)) continue;

    info("[DEFERRED_FOLLOWUP_RESOLVED]", {
      queue_row_id: queue_row.id || null,
      intent,
      use_case: template.use_case || null,
      template_id: template.template_id || template.id || null,
    });

    return {
      ok: true,
      resolved: true,
      message_body: prepared.text,
      template_id: clean(template.template_id || template.id) || null,
      use_case: clean(template.use_case) || null,
      stage_code: clean(template.stage_code) || null,
      language: clean(template.language) || null,
      intent,
      // Fields re-resolved at send time (the processor persists them so the
      // name guard and the row agree with what was rendered).
      render_context: render_context && Object.keys(render_context).length ? render_context : null,
      reason: "deferred_template_resolved",
    };
  }

  warn("[DEFERRED_FOLLOWUP_UNRESOLVED]", {
    queue_row_id: queue_row.id || null,
    intent,
    candidates,
    templates_considered: ordered.length,
  });

  return { ok: false, resolved: false, intent, reason: "no_renderable_followup_template" };
}

/**
 * Same-stage transport failover template rotation.
 *
 * Given a send-queue row whose send failed (e.g. content-filter blocked), select
 * and render a DIFFERENT active + safe_for_auto_reply template for the SAME
 * use_case, excluding any already-tried template ids. Reuses the exact selection
 * + rendering path as deferred resolution (fetchCandidateTemplates +
 * buildRowPersonalization + personalizeTemplate + prepareRenderedSmsForQueue) —
 * this is NOT a second engine, just the rotation entry point the retry path
 * lacked. Stage is preserved by construction: it never changes use_case.
 *
 * Returns { ok, resolved, message_body, template_id, use_case } when a distinct
 * alternate renders, or { resolved:false } so the caller falls through to its
 * existing terminal / same-body behavior. Never sends; never returns a blank
 * body (rendering that leaves placeholders empty is skipped).
 */
export async function resolveRotationTemplate(queue_row = {}, deps = {}) {
  const supabase = deps.supabase || deps.supabaseClient || getDefaultSupabaseClient();
  if (!supabase) return { ok: false, resolved: false, reason: "missing_supabase" };

  const meta = queue_row?.metadata && typeof queue_row.metadata === "object" ? queue_row.metadata : {};
  const use_case = lower(
    meta.followup_use_case ||
      queue_row.use_case_template ||
      meta.selected_template_use_case ||
      meta.template_use_case ||
      ""
  );
  if (!use_case) return { ok: false, resolved: false, reason: "rotation_use_case_missing" };

  const exclude = (Array.isArray(deps.excludeTemplateIds) ? deps.excludeTemplateIds : [])
    .map((id) => clean(id))
    .filter(Boolean);

  /*
   * ROTATION IS SCOPED TO THE CONVERSATION, NOT JUST THE USE CASE.
   *
   * Three properties this query enforces that the previous one did not:
   *
   *   LANGUAGE IS ABSOLUTE. The old candidate fetch asked for
   *   `[language, "English"]`, so a Spanish conversation whose first body was
   *   content-filtered could legitimately rotate onto English copy. ~20% of
   *   owners here are non-English; answering them in the wrong language is a
   *   worse outcome than not sending.
   *
   *   STAGE IS PRESERVED. Filtering on use_case alone left stage implicit. It
   *   is now explicit whenever the row knows its stage, so an S3 asking-price
   *   follow-up can never be satisfied by an S1 ownership question -- the
   *   "never ask for a fact the conversation already contains" rule.
   *
   *   QUARANTINED COPY IS UNREACHABLE. Demoted templates are excluded here,
   *   which is what makes quarantine mean anything at dispatch time.
   */
  // P0 2026-10-19 (owner rule: never fall back to English for a non-English contact): the row's
  // OWN language — column, then metadata — or a hold for a person. Never English by default.
  const rowLanguage = clean(
    queue_row.language || meta.language || meta.selected_template_language || meta.template_language
  );
  if (!rowLanguage) {
    warn("[ROTATION_LANGUAGE_UNKNOWN_HOLD]", { queue_row_id: queue_row.id || null, use_case });
    return { ok: true, resolved: false, hold: true, use_case, reason: "rotation_language_unknown" };
  }
  const stage_code = clean(meta.stage_code || queue_row.current_stage_code || meta.current_stage_code);

  let query = supabase
    .from("sms_templates")
    .select(
      "template_id,template_body,use_case,language,stage_code,property_type_scope," +
        "allowed_property_groups,prohibited_property_groups,is_active,safe_for_auto_reply," +
        "minimal_fallback,fallback_rank,quarantine_state"
    )
    .eq("is_active", true)
    .eq("safe_for_auto_reply", true)
    .eq("quarantine_state", "active")
    .eq("language", rowLanguage)
    .eq("use_case", use_case)
    .limit(100);
  if (stage_code) query = query.eq("stage_code", stage_code);

  let templates = [];
  try {
    const { data, error } = await query;
    if (error) throw error;
    templates = Array.isArray(data) ? data : [];
  } catch (error) {
    warn("[ROTATION_TEMPLATE_LOOKUP_FAILED]", {
      queue_row_id: queue_row.id || null,
      use_case,
      error: error?.message || "template_lookup_failed",
    });
    return { ok: false, resolved: false, reason: "template_lookup_failed" };
  }

  /*
   * ASSET ELIGIBILITY BEFORE RANKING. The ranker's `property_group` came from
   * metadata nothing writes, so rotation could swap a filtered body for one
   * written about a different kind of property. Candidates are judged against
   * the property's canonical classification first; ranking never sees the rest.
   */
  let asset_property = null;
  try {
    asset_property = await loadPropertyAssetRecord(supabase, queue_row.property_id);
  } catch {
    asset_property = null;
  }
  const asset_group = canonicalPropertyGroupOf(asset_property || { property_type: queue_row.property_type });
  templates = filterTemplatesForProperty(templates, { propertyGroup: asset_group }).kept;

  if (templates.length === 0) {
    return { ok: true, resolved: false, use_case, reason: "no_alternate_template" };
  }

  /*
   * RANK BY MEASURED DELIVERABILITY, not by whatever order the database
   * returned. Rotation previously took the first renderable candidate, which
   * meant a content-filtered body could be replaced by one that is filtered
   * MORE often. Production spread within a single group is 0%-100%, so the
   * order is the whole value of rotating.
   *
   * Unavailable performance degrades to unproven-but-eligible rather than
   * blocking: a worse-ordered rotation still beats no rotation.
   */
  let performanceByTemplateId = {};
  try {
    const ids = templates.map((t) => clean(t.template_id)).filter(Boolean);
    const { data } = await supabase.from("v_template_performance").select("*").in("template_id", ids);
    for (const row of data ?? []) performanceByTemplateId[clean(row.template_id)] = row;
  } catch {
    performanceByTemplateId = {};
  }

  const personalization = buildRowPersonalization(queue_row);

  const selection = selectVariant(
    templates,
    {
      stage_code: stage_code || null,
      use_case,
      language: rowLanguage,
      property_group: asset_group,
      require_auto_reply_safe: true,
      // Variable resolvability is judged by the renderer below, which is the
      // authority on this row's personalization; the selector must not
      // second-guess it with a partial view.
      skip_variable_check: true,
      attempted_template_ids: exclude,
    },
    { performanceByTemplateId },
  );

  // Walk best-first. A candidate that cannot render is skipped rather than
  // failing the rotation -- the next-ranked body is still a valid answer.
  const ordered = selection.ok
    ? [selection.template, ...templates.filter((t) => t !== selection.template)]
    : templates;
  const excluded = new Set(exclude);

  for (const template of ordered) {
    const template_id = clean(template.template_id);
    if (!template_id || excluded.has(template_id)) continue;
    if (!clean(template.template_body)) continue;
    const rendered = personalizeTemplate(template.template_body, personalization);
    if (!rendered.ok || !clean(rendered.text)) continue;
    const prepared = prepareRenderedSmsForQueue({
      rendered_message_text: rendered.text,
      template_id,
      template_source: "sms_templates",
    });
    if (!prepared.ok || !clean(prepared.text)) continue;
    // The rendered words are what the seller reads; judge them too.
    if (!isTemplateCompatibleWithProperty({ template: { template_body: prepared.text }, propertyGroup: asset_group, wordsOnly: true }).compatible) continue;

    info("[ROTATION_TEMPLATE_RESOLVED]", {
      queue_row_id: queue_row.id || null,
      use_case,
      stage_code: stage_code || null,
      language: rowLanguage,
      template_id,
      excluded: excluded.size,
      selection_reason: selection.ok ? selection.selection_reason : "unranked_fallback",
    });
    return {
      ok: true,
      resolved: true,
      message_body: prepared.text,
      template_id,
      use_case: clean(template.use_case) || use_case,
      language: clean(template.language) || rowLanguage,
      template_selection_reason: selection.ok ? selection.selection_reason : null,
      variant_attempt_number: excluded.size + 1,
      reason: "rotation_template_resolved",
    };
  }

  return { ok: true, resolved: false, use_case, reason: "no_alternate_template" };
}

export default resolveDeferredQueueMessage;
