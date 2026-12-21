import { suppressesAutomaticFollowup } from "@/lib/domain/seller-flow/decline-followup-policy.js";
import { buildContextResolutionResult } from "@/lib/domain/context/context-resolution-result.js";
// V2-1B: durable contact×property resolution. Decides the next contact after
// an S1 ownership outcome; has no path to a send.
import { attributeOwnershipAnswer, runContactResolutionPhase } from "@/lib/domain/seller-flow/resolve-contact-outcome-phase.js";
import { isBareOwnershipAnswer, recordOwnershipAttributionHold, OWNERSHIP_UNRESOLVED_HOLD_REASON } from "@/lib/domain/holds/ownership-attribution-hold.js";
import { probeDealContextAmbiguity as probeDealContextAmbiguityDefault } from "@/lib/domain/deal-context/deal-context-service.js";
import { classify, CLASSIFY_VERSION } from "@/lib/domain/classification/classify.js";
import { canonicalizeAffirmativeSlang } from "@/lib/domain/classification/affirmative-slang.js";
import { buildConversationContext } from "@/lib/domain/classification/build-conversation-context.js";
import {
  executeInboundAutomationDecision,
  resolveSafeFallbackClarifierDispatch,
  resolveReplyAssetPropertyId,
} from "@/lib/domain/seller-flow/apply-inbound-automation-decision.js";
import { runInboundIntelligencePhase } from "@/lib/domain/seller-flow/run-inbound-intelligence-phase.js";
import {
  buildIntelligenceMessageEventPatch,
  persistInboundIntelligenceSnapshot,
  persistSellerContactReferral,
} from "@/lib/domain/seller-flow/persist-inbound-intelligence.js";
import { executeReferralAutomation } from "@/lib/domain/seller-flow/execute-referral-automation.js";
import { resolveSellerAutoReplyPlan } from "@/lib/domain/seller-flow/resolve-seller-auto-reply-plan.js";
import { HOLD_CAPABILITIES, resolveAutomationHold } from "@/lib/domain/holds/automation-hold.js";
import {
  scheduleFollowUp,
  cancelPendingFollowUpsForThread,
} from "@/lib/domain/seller-flow/seller-followup-scheduler.js";
import { normalizeClassificationContract } from "@/lib/domain/seller-flow/normalize-classification-contract.js";
import {
  buildSellerFlowDecision,
  decisionToUniversalLeadStatePatch,
} from "@/lib/domain/seller-flow/seller-flow-decision-contract.js";
import { resolveSellerStageTransition, NEXT_ACTIONS } from "@/lib/domain/seller-flow/resolve-seller-stage-transition.js";
import { lifecycleLive as followUpLifecycleLive, recordNonExecutableFollowUp } from "@/lib/domain/followups/followup-lifecycle.js";
import {
  persistSellerTransitionArtifacts,
  loadSellerDealState,
} from "@/lib/domain/seller-flow/persist-seller-transition.js";
import { establishesThousandsShorthand } from "@/lib/domain/seller-flow/monetary-understanding.js";
import {
  resolveCanonicalAskingPrice,
  resolveCanonicalBurstAskingPrice,
  isCommittedAskingPrice,
} from "@/lib/domain/seller-flow/canonical-asking-price.js";
import {
  extractSellerFacts,
  extractionToResolverFacts,
} from "@/lib/domain/seller-flow/extract-seller-facts.js";
import { resolveSellerAuthorityState } from "@/lib/domain/seller-flow/seller-authority-state.js";
import { resolveSellerConversationState } from "@/lib/domain/seller-flow/resolve-seller-conversation-state.js";
import { resolveSellerNextBestAction } from "@/lib/domain/seller-flow/resolve-seller-next-best-action.js";
import { resolveSellerResponseStrategy } from "@/lib/domain/seller-flow/resolve-seller-response-strategy.js";
import { computeTemperatureSignal } from "@/lib/domain/seller-flow/temperature-signal-model.js";
import { scoreConversationBehavior } from "@/lib/domain/seller-flow/conversation-behavior-scoring.js";
import {
  NEGOTIATION_ZONES,
  resolveNegotiationPolicy,
  classifyNegotiationZone,
  evaluateUnderwritingSufficiency,
} from "@/lib/domain/seller-flow/negotiation-policy.js";
import { applyNegotiationTurn, hasRevealedOffer } from "@/lib/domain/seller-flow/negotiation-state.js";
import { routeNegotiationStrategy } from "@/lib/domain/seller-flow/negotiation-strategy-router.js";
import { selectCredibleCompAnchor } from "@/lib/domain/seller-flow/comp-anchor-policy.js";
import {
  isSellerAutopilotV2Enabled,
  applySellerAutopilotV2Overlay,
  resolveV2Stage,
  resolveV2OfferAuthority,
  resolveV2AskingPriceThisTurn,
  planSellerAutopilotV2,
  buildV2ExecutionDirectives,
  V2_STAGES,
} from "@/lib/domain/seller-flow/seller-autopilot-v2.js";
import {
  isSellerConversationV3Active,
  planSellerConversationV3,
  applySellerConversationV3,
  resolveV3ValueAuthority,
  resolveUnitCount,
  missingChecklist,
} from "@/lib/domain/seller-flow/seller-conversation-v3.js";
import { loadMultifamilyDoorComps } from "@/lib/domain/seller-flow/multifamily-door-comps.js";
import { authoritativeMaxOffer } from "@/lib/acquisition/offerReadiness.js";
import {
  autoReplyModeAllowsQueue,
  normalizeAutoReplyMode,
  resolveAutoReplyScopeConfig,
  resolveGuardedAutoReplyMode,
} from "@/lib/domain/seller-flow/auto-reply-mode.js";
import { patchUniversalLeadState } from "@/lib/domain/lead-state/patch-universal-lead-state.js";
import { questionOfOutbound } from "@/lib/domain/classification/build-conversation-context.js";
import { readAgentHolder, splitAgentOwnedStatePatch, engineInferenceEvents, mustKeepHumanReview } from "@/lib/domain/lead-state/agent-owned-thread.js";
import { resolveValuationSpendability } from "@/lib/domain/seller-flow/valuation-offer-authority.js";
import { buildInboundSuppressionEvidence } from "@/lib/domain/lead-state/suppression-evidence.js";
import {
  STATE_SOURCE_CODES,
  LIFECYCLE_STAGE_CODES,
  normalizeLifecycleStage,
  lifecycleStageNumber,
} from "@/lib/domain/lead-state/universal-lead-state-registry.js";
import { loadCanonicalPropertyMetadata } from "@/lib/domain/property/load-canonical-property-metadata.js";
import { emitAutomationEvent } from "@/lib/domain/automation/automation-events.js";
import { summarizeSellerInboundSideEffects } from "@/lib/domain/seller-flow/seller-inbound-orchestration-summary.js";
import {
  normalizeSellerInboundExecutionView,
  alignIntelligenceSnapshotExecutionView,
  alignSellerStageReply,
} from "@/lib/domain/seller-flow/seller-inbound-execution-view.js";
import { getDefaultSupabaseClient } from "@/lib/supabase/default-client.js";
import { hasSupabaseConfig } from "@/lib/supabase/client.js";
import { getDealContextByThread } from "@/lib/domain/deal-context/deal-context-service.js";
import { info, warn } from "@/lib/logging/logger.js";
import { cancelPendingSellerEmails } from "@/lib/domain/email/email-seller-cancel.js";
import { observeSellerTurn } from "@/lib/domain/intelligence/runtime/observation.js";


/**
 * W2 (P0 2026-10-17): the scheduler intent of a deal-nurture transition (reasoning code
 * `<stage>_<INTENT>_NURTURE_<n>D`). null ⇒ unmapped (recorded as non-executable, never a bare date).
 */
const TRANSITION_NURTURE_INTENTS = Object.freeze({
  NOT_INTERESTED: "not_interested",
  NEED_TIME: "seller_callback",
  TENANT_OCCUPIED: "tenant_or_occupancy",
  LISTED_OR_UNAVAILABLE: "listed_or_unavailable",
});
// rc-8.5.21 v3 (MUL-02): the attribution bases that identify ONE property for an inbound takeover
const SCOPED_SUPERSESSION_BASES = new Set(["named_in_reply", "answers_open_ownership_question", "answers_open_question"]);
/** The ONE property an inbound takeover supersedes, or null (the whole thread). Pure. */
export function scopedSupersessionProperty(att = null) {
  return !att?.ambiguous && att?.property && SCOPED_SUPERSESSION_BASES.has(att.basis) ? String(att.property) : null;
}

export function transitionNurtureFollowUpIntent(transition = null) {
  const m = /_([A-Z_]+?)_NURTURE_\d+D$/.exec(String(transition?.reasoning_code || ""));
  return (m && TRANSITION_NURTURE_INTENTS[m[1]]) || null;
}

const defaultDeps = {
  classify,
  // Injectable for the same reason classify is: without it the burst leg's
  // context construction cannot be doubled, and nothing can pin it.
  buildConversationContext,
  runInboundIntelligencePhase,
  executeInboundAutomationDecision,
  resolveSafeFallbackClarifierDispatch,
  resolveReplyAssetPropertyId,
  persistInboundIntelligenceSnapshot,
  persistSellerContactReferral,
  executeReferralAutomation,
  resolveSellerAutoReplyPlan,
  scheduleFollowUp,
  cancelPendingFollowUpsForThread,
  cancelPendingSellerEmails,
  patchUniversalLeadState,
  // founder 2026-12-20: an AGNTEI agent's thread — its stage is the agent's; the engine's inference is recorded apart
  readAgentHolder,
  emitAutomationEvent,
  // Canonical ADE runner — injectable for tests/proofs; defaults to the lazy
  // import inside the pre-reply underwriting step.
  scoreProperty: null,
  getSupabaseClient: getDefaultSupabaseClient,
  getDealContextByThread,
  probeDealContextAmbiguity: probeDealContextAmbiguityDefault,
  // v3 terminal bucket re-projection; null = lazy sms-engine import.
  syncClassifiedInboxThreadState: null,
  info,
  warn,
};

let runtimeDeps = { ...defaultDeps };

export function __setSellerInboundOrchestratorDeps(overrides = {}) {
  runtimeDeps = { ...runtimeDeps, ...overrides };
}

export function __resetSellerInboundOrchestratorDeps() {
  runtimeDeps = { ...defaultDeps };
}

/**
 * V2 may only NARROW outbound execution. Fail closed: already-computed
 * conversation-state safety withholds even when response_strategy is null
 * (resolver threw / next_best_action missing).
 */
export function resolveV2ReplyWithhold({
  conversation_state = null,
  response_strategy = null,
} = {}) {
  // Ambiguity-only carve: when classification ambiguity is the SOLE review
  // driver (no suppression / identity / conflict / authority / hostile — see
  // resolve-seller-conversation-state), the turn stays live so the executor's
  // stage-aware safe-fallback clarifier can answer it. The executor still
  // fail-closes: if the clarifier gate declines (protected reason, language,
  // suppression lookup, duplicate), the decision remains review and nothing
  // queues. Every non-ambiguity withhold below is unchanged.
  const ambiguity_only =
    conversation_state?.safety?.ambiguity_only_review === true;
  const conversation_safety_withholds = Boolean(
    conversation_state?.safety?.suppression_required === true ||
      conversation_state?.safety?.no_reply_required === true ||
      (conversation_state?.safety?.human_review_required === true && !ambiguity_only)
  );
  const strategy_withholds = Boolean(
    response_strategy &&
      (response_strategy.suppression_required ||
        ((response_strategy.no_reply || response_strategy.human_review_required) &&
          !ambiguity_only))
  );
  return strategy_withholds || conversation_safety_withholds;
}

function clean(value) {
  return String(value ?? "").trim();
}

/** Map router next-action vocabulary onto the resolver's canonical set. */
function mapStrategyNextAction(action) {
  switch (String(action ?? "")) {
    case "send_message_now":
    case "collect_contract_facts":
      return NEXT_ACTIONS.SEND_MESSAGE_NOW;
    case "generate_offer":
      return NEXT_ACTIONS.GENERATE_OFFER;
    case "generate_contract":
      return NEXT_ACTIONS.GENERATE_CONTRACT;
    case "schedule_follow_up":
      return NEXT_ACTIONS.SCHEDULE_FOLLOW_UP;
    case "human_review":
      return NEXT_ACTIONS.HUMAN_REVIEW;
    default:
      return null;
  }
}

const BLOCKING_NEGOTIATION_INTENTS = new Set([
  "opt_out",
  "wrong_number",
  "wrong_person",
  "hostile_or_legal",
]);

/**
 * One deterministic negotiation turn: preview state → policy → sufficiency →
 * zone → comp anchor → strategy. Runs only when the deal is negotiation-
 * relevant (S5+, an in-authority ask, or already-locked terms) and the message
 * is not a blocking intent. Pure — persistence re-applies the same reducer
 * with execution results included. Exported so shadow evaluation replays the
 * EXACT production decision path.
 */
export function resolveNegotiationTurn({
  transition = null,
  priceSignal = null,
  priorState = null,
  adeSnapshot = null,
  engineDecision = null,
  intent = null,
  classificationConfidence = null,
  contextSummary = {},
  sourceMessageId = null,
} = {}) {
  if (!transition) return null;
  if (BLOCKING_NEGOTIATION_INTENTS.has(String(intent ?? ""))) return null;
  if (transition.contactability_patch) return null;

  const now = transition.resolved_at || new Date().toISOString();
  const state_preview = applyNegotiationTurn(priorState, {
    price_signal: priceSignal,
    ade_snapshot: adeSnapshot,
    transition,
    engine_decision: engineDecision,
    facts: transition.facts_patch || null,
    intent,
    classification_confidence: classificationConfidence,
    source_message_id: sourceMessageId,
    now,
  });

  const policy = resolveNegotiationPolicy({
    property_type: contextSummary.property_type_scope || contextSummary.property_type || null,
    unit_count: contextSummary.unit_count || null,
    market: contextSummary.market_name || contextSummary.market || null,
    reference_value: state_preview.arv ?? state_preview.current_asking_price ?? null,
    liquidity_score: adeSnapshot?.liquidity_score ?? null,
  });

  const sufficiency = evaluateUnderwritingSufficiency({
    property_type: contextSummary.property_type_scope || contextSummary.property_type || null,
    unit_count: contextSummary.unit_count || null,
    facts: transition.facts_patch || {},
    ade_snapshot: adeSnapshot,
    policy,
  });

  const zone = classifyNegotiationZone({
    current_ask: state_preview.current_asking_price,
    recommended_offer: state_preview.recommended_offer,
    authorized_offer_ceiling: state_preview.authorized_offer_ceiling,
    valuation_confidence: state_preview.comp_confidence,
    asking_price_confidence: state_preview.asking_price_confidence,
    policy,
  });

  const stage_after_number = Number(transition.stage_after_number || 0);
  const negotiation_relevant =
    stage_after_number >= 5 ||
    state_preview.terms_accepted === true ||
    (zone.zone === NEGOTIATION_ZONES.WITHIN_AUTHORITY && sufficiency.sufficient === true);

  if (!negotiation_relevant) {
    return { state_preview, policy, sufficiency, zone, comp_anchor: null, strategy_decision: null };
  }

  const comp_anchor = selectCredibleCompAnchor({
    comps: adeSnapshot?.evidence?.selected_comps || [],
    subject: {
      asset_type:
        adeSnapshot?.evidence?.subject?.asset_type ||
        contextSummary.property_type_scope ||
        contextSummary.property_type ||
        null,
      sqft: adeSnapshot?.evidence?.subject?.normalized_features?.sqft ?? null,
    },
    valuation_mid: adeSnapshot?.valuation_mid ?? null,
    previously_disclosed: state_preview.comp_anchors_used,
  });

  const strategy_decision = routeNegotiationStrategy({
    zone,
    state: state_preview,
    sufficiency,
    flags: {
      firm: Boolean(engineDecision?.negotiation_posture === "anchored"),
      accept: engineDecision?.outcome === "seller_accepts_offer",
      counter_verb: engineDecision?.counter_offer != null,
      subject_to: engineDecision?.outcome === "subject_to_candidate",
      seller_finance: engineDecision?.outcome === "seller_finance_candidate",
      novation: engineDecision?.outcome === "novation_candidate",
      creative_generic: engineDecision?.outcome === "creative_finance_candidate",
      refuses_condition: engineDecision?.outcome === "refuses_condition_info",
      challenge_repair: engineDecision?.outcome === "challenges_repair_estimate",
    },
    facts: transition.facts_patch || {},
    policy,
    comp_anchor,
    engine_decision: engineDecision,
    property_value: state_preview.arv ?? null,
  });

  // Apply the strategy back through the reducer so acceptance locks/round
  // bookkeeping are visible to the caller before anything is queued.
  const state_with_strategy = applyNegotiationTurn(priorState, {
    price_signal: priceSignal,
    ade_snapshot: adeSnapshot,
    strategy_decision,
    zone,
    transition,
    engine_decision: engineDecision,
    facts: transition.facts_patch || null,
    intent,
    classification_confidence: classificationConfidence,
    comp_anchor,
    source_message_id: sourceMessageId,
    now,
  });

  return {
    state_preview: state_with_strategy,
    policy,
    sufficiency,
    zone,
    comp_anchor,
    strategy_decision,
  };
}

async function emitSellerNotifications({
  decision = null,
  contract = null,
  propertyId = null,
  threadKey = null,
  messageBody = "",
  providerMessageId = null,
} = {}) {
  try {
    const { emitNotificationFromBusinessEvent } = await import(
      "@/lib/domain/notifications/notification-emitter.js"
    );

    for (const event of decision?.notification_events || []) {
      const eventTypeMap = {
        seller_reply: "inbox_message_received",
        ownership_confirmed: "inbox_ownership_confirmed",
        seller_interested: "inbox_hot_lead",
        asking_price_received: "inbox_price_captured",
        automation_blocked: "automation_blocked",
        automation_needs_review: "automation_needs_review",
        referral_detected: "referral_detected",
        automatic_reply_sent: "automatic_reply_sent",
        automatic_reply_failed: "automatic_reply_failed",
      };
      const eventType = eventTypeMap[event.type] || "inbox_message_received";
      await emitNotificationFromBusinessEvent({
        eventType,
        propertyId: propertyId || null,
        participantId: threadKey,
        sourceEntityType: "thread",
        sourceEntityId: threadKey,
        titleVars: { thread_key: threadKey || "thread" },
        description: clean(messageBody).slice(0, 240) || null,
        metrics: {
          intent: contract?.normalized_intent || null,
          provider_message_sid: providerMessageId || null,
          execution_mode: decision?.execution_mode || null,
        },
        group: eventType === "inbox_message_received",
      });
    }
  } catch (error) {
    runtimeDeps.warn("[SELLER_INBOUND_NOTIFICATION_EMIT_FAILED]", {
      thread_key: threadKey,
      error: error?.message || "notification_emit_failed",
    });
  }
}

/**
 * Build the canonical Workflow Studio context for one inbound turn. Every
 * field is sourced from a real decision/execution/contract object — Studio
 * must never fabricate activity from UI state. This block is attached to
 * every emitted event so the Studio timeline can render the full story
 * (classifier result → extracted facts → transition → outbound → delivery →
 * follow-up) without re-deriving anything.
 */
export function buildWorkflowStudioContext({
  decision = null,
  classification = null,
  factExtraction = null,
  execution = null,
  followUp = null,
  followupCancellation = null,
  contract = null,
  temperatureSignal = null,
  languageResolution = null,
  autoReplyMode = null,
} = {}) {
  const facts = factExtraction?.facts || {};
  return {
    stage_before: decision?.stage_before ?? null,
    stage_after: decision?.stage_after ?? null,
    transition_reason: decision?.reasoning_code ?? null,
    execution_mode: decision?.execution_mode ?? null,
    next_action: decision?.next_action ?? null,
    // Classifier snapshot
    classifier: {
      intent: contract?.normalized_intent ?? classification?.primary_intent ?? null,
      confidence: classification?.confidence ?? null,
      source: classification?.source ?? null,
      version: `${CLASSIFY_VERSION}:${classification?.source || "heuristic"}`,
    },
    // Extracted facts summary + review/conflict flags
    extraction: factExtraction
      ? {
          extractor_version: factExtraction.extractor_version,
          fact_keys: Object.keys(facts),
          needs_review: Boolean(factExtraction.needs_review),
          conflicts: factExtraction.conflicts || [],
          asking_price_needs_clarification: Boolean(factExtraction.asking_price_needs_clarification),
        }
      : null,
    // Temperature explainability
    temperature: temperatureSignal
      ? {
          floor: temperatureSignal.temperature_floor,
          reason_codes: temperatureSignal.reason_codes || [],
          model_version: temperatureSignal.model_version,
        }
      : null,
    // Outbound / template selection + send authority
    outbound: {
      queued: Boolean(execution?.queued),
      queue_row_id: execution?.queue_row_id ?? null,
      template_id: execution?.selected_template?.template_id ?? execution?.selected_template?.id ?? null,
      template_use_case: execution?.selected_template?.use_case ?? null,
      language: execution?.selected_template?.language ?? languageResolution?.language ?? null,
      language_source: languageResolution?.source ?? null,
      send_authority: autoReplyMode ?? null,
    },
    delivery_state: execution?.selected_template ? "queued" : "none",
    // Follow-up + review + suppression flags
    followup_scheduled: Boolean(followUp?.followup_created),
    followup_scheduled_for: followUp?.scheduled_for ?? null,
    followups_cancelled: Number(followupCancellation?.cancelled || 0),
    human_review_required: Boolean(decision?.review_required || contract?.ambiguity_review_required),
    // A MUTATION flag, not an intent flag. It drives the SUPPRESSION_APPLIED
    // workflow event, which must mean "contact suppression was actually
    // written" and nothing else.
    //
    // This previously read `decision.block_reason || decision.suppression_reason`
    // — the mere PRESENCE of a reason string. Every decision that was blocked
    // for any reason at all (execution gating, scope denial, a duplicate guard)
    // carries one, so SUPPRESSION_APPLIED was emitted on turns where
    // suppression_scope was "none", should_suppress_contact was false, and no
    // suppression was written. Studio then counted suppressions that never
    // happened.
    //
    // execution.suppression_applied is the real signal: it is
    // Boolean(suppression_result?.ok) from the one branch of
    // executeInboundAutomationDecision that actually applies contact
    // suppression, and literal false on every other branch.
    suppression_applied: Boolean(execution?.suppression_applied),
  };
}

async function emitWorkflowStudioEvents({
  decision = null,
  propertyId = null,
  prospectId = null,
  ownerId = null,
  threadKey = null,
  inboundEventId = null,
  supabaseClient = null,
  studioContext = null,
} = {}) {
  const options = supabaseClient ? { supabaseClient } : {};
  const identity = {
    conversation_thread_id: threadKey,
    property_id: propertyId || null,
    prospect_id: prospectId || null,
    master_owner_id: ownerId || null,
  };

  async function emit(event_type, payload, dedupeSuffix) {
    try {
      await runtimeDeps.emitAutomationEvent(
        {
          event_type,
          source: "seller_inbound_orchestrator",
          dedupe_key: `seller-inbound:${inboundEventId}:${dedupeSuffix || event_type}`,
          ...identity,
          payload,
        },
        options
      );
    } catch (error) {
      runtimeDeps.warn("[SELLER_INBOUND_WORKFLOW_EMIT_FAILED]", {
        event_type,
        thread_key: threadKey,
        error: error?.message || "workflow_emit_failed",
      });
    }
  }

  const ctx = studioContext || {};

  // Lifecycle/transition events from the resolver, each enriched with the
  // canonical Studio context.
  for (const event of decision?.workflow_events || []) {
    await emit(event.type, { ...ctx, ...event }, event.type);
  }

  // First-class operational events so Studio can count them directly instead
  // of inferring them. Emitted only when they actually occurred.
  if (ctx.followup_scheduled) {
    await emit("FOLLOWUP_SCHEDULED", ctx, "followup_scheduled");
  }
  if (Number(ctx.followups_cancelled) > 0) {
    await emit("FOLLOWUP_CANCELLED", ctx, "followup_cancelled");
  }
  if (ctx.human_review_required) {
    await emit("HUMAN_REVIEW_REQUESTED", ctx, "human_review_requested");
  }
  if (ctx.suppression_applied) {
    await emit("SUPPRESSION_APPLIED", ctx, "suppression_applied");
  }
  if (ctx.extraction?.needs_review || (ctx.extraction?.conflicts || []).length > 0) {
    await emit("EXTRACTION_REVIEW_FLAGGED", ctx, "extraction_review_flagged");
  }
}

/**
 * Seller-stage read-source floor.
 *
 * The reconstructed outbound-pair context carries no stage, so the supplied
 * `stageBefore` / `summary.conversation_stage` fall back to the S1 default
 * (`ownership_check`) even for threads the canonical deal record has already
 * advanced. Use the already-loaded persisted lifecycle stage
 * (`deal_state.acquisition_stage`) as a MONOTONIC FLOOR: adopt it only when it
 * is strictly later than the supplied stage. A genuinely later supplied stage
 * is never regressed, and a genuine S1 thread (no persisted stage) returns the
 * exact original supplied value (including `null`) — identical to prior
 * behavior. Pure + exported so the webhook, burst, and recovery entry paths
 * (all of which converge on processSellerInboundMessage) share one computation.
 */
export function resolveEffectiveStageBefore({
  deal_state = null,
  stageBefore = null,
  suppliedConversationStage = null,
} = {}) {
  const supplied = stageBefore || suppliedConversationStage || null;
  const persisted = deal_state?.acquisition_stage
    ? normalizeLifecycleStage(deal_state.acquisition_stage)
    : null;
  if (
    persisted &&
    lifecycleStageNumber(persisted) >
      lifecycleStageNumber(normalizeLifecycleStage(supplied))
  ) {
    return persisted;
  }
  return supplied;
}

/**
 * Price-objection protected lane (audit misroute #5).
 *
 * A price accompanied by rejection language ("too low, I want 300k") BELOW the
 * negotiation stage is an objection to a perceived offer, not a fresh asking
 * price — but the classifier is stage-blind and labels it
 * asking_price_provided + need_more_money, which would silently run the
 * fresh-price flow. At S5+ the negotiation router owns the turn (counters,
 * concession ladder), so this directive only fires when NO negotiation
 * strategy decision exists and the resolved stage is below the offer stage.
 * It reuses the strategyDirective review mechanism: the executor marks human
 * review and withholds the reply; the price fact still persists.
 */
export function resolvePriceObjectionDirective({
  classification = null,
  negotiation = null,
  stageAfter = null,
} = {}) {
  if (negotiation?.strategy_decision) return null;
  const intent = String(
    classification?.primary_intent || classification?.detected_intent || ""
  ).trim();
  const objection = String(classification?.objection || "").trim();
  if (intent !== "asking_price_provided" || objection !== "need_more_money") {
    return null;
  }
  const stage_number = lifecycleStageNumber(normalizeLifecycleStage(stageAfter));
  if (Number(stage_number) >= 5) return null;
  return {
    review_required: true,
    review_reason: "price_objection_below_negotiation",
    reason_code: "price_objection_below_negotiation",
  };
}

/**
 * Lifecycle template authority — advancing AND fact-redundant hold turns
 * (activation-hardening item 3).
 *
 * Historically the resolver's required_template_use_case reached the executor
 * only when the lifecycle ADVANCED; every non-advancing turn fell back to the
 * stage-blind intent profile, which re-asked questions the deal record already
 * answered (ownership re-confirmed at S3+ got the S2 interest question;
 * interest at S4+ re-asked a KNOWN price; "make me an offer" held at S3
 * re-asked the declined price). The resolver computes the stage's outstanding
 * question on EVERY turn, so extend its authority to hold turns for the
 * fact-carrying / re-confirmation intents below. Lateral conversational
 * intents (who_is_this, callback_requested, info_request, requests_email,
 * language_switch) are deliberately NOT in this set — they keep conversational
 * routing. Review, contactability, and V2-withhold guards are unchanged.
 */
const HOLD_DIRECTIVE_INTENTS = new Set([
  "ownership_confirmed",
  "seller_interested",
  "latent_interest",
  "asks_offer",
  "asking_price_provided",
  "condition_disclosed",
]);

export function resolveTransitionDirective({
  transition = null,
  v2_withholds_reply = false,
  response_strategy = null,
  turn_intent = null,
} = {}) {
  if (
    !transition ||
    transition.review_required ||
    transition.contactability_patch ||
    v2_withholds_reply
  ) {
    return null;
  }
  const intent = clean(turn_intent).toLowerCase();
  const eligible =
    transition.advanced === true ||
    (HOLD_DIRECTIVE_INTENTS.has(intent) &&
      Boolean(clean(transition.required_template_use_case)));
  if (!eligible) return null;
  return {
    required_template_use_case:
      response_strategy?.template_use_case || transition.required_template_use_case,
    stage_after: transition.stage_after,
    reasoning_code: response_strategy?.reason_code || transition.reasoning_code,
  };
}

/**
 * Canonical seller inbound orchestration entry point.
 * Every inbound webhook, retry, and recovery job must call this path.
 */
export async function processSellerInboundMessage({
  message,
  threadKey,
  propertyId,
  prospectId,
  ownerId,
  phoneId,
  classification: providedClassification = null,
  conversationBrain = null,
  context = null,
  route = null,
  inboundFrom = "",
  inboundTo = "",
  inboundEventId = null,
  inboundReceivedAt = null,
  providerMessageId = null,
  stageBefore = null,
  autoReplyMode = null,
  executionAllowed: explicitExecutionAllowed = null,
  systemFollowupEnabled = true,
  inboundAutopilotDelaySeconds = 0,
  timezoneOverride = null,
  contactWindowOverride = null,
  dryRun = false,
  proofRun = false,
  applySuppression = true,
  skipUniversalStatePatch = false,
  skipNotifications = false,
  underwritingSignals = null,
  recentOutbound = null,
  supabaseClient = null,
  getSystemValue = null,
  burstContext = null,
  // Transport of THIS inbound + the reply. 'email' comes from Email Command
  // with the seller's SMS thread key, so facts, stage, lead state, follow-up
  // cancellation and notifications land on the one seller conversation.
  channel = "sms",
  emailReplyImpl = null,
  emailFollowUpImpl = null,
  channelSuppressionCheck = null,
} = {}) {
  const supabase = supabaseClient || runtimeDeps.getSupabaseClient?.();
  // Classification / routing reads a whole-message slang yes as "yes"
  // ("Yeppers", 2026-10-12). The stored and displayed body stays `message`.
  const routing_message = canonicalizeAffirmativeSlang(message);

  // ── Supabase-native inbound context hydration (regression fix) ─────────
  // The legacy Podio-derived context resolver went dark when Podio was
  // contained: loadContextWithFallback short-circuits with no ids, so inbound
  // replies reached this orchestrator with null property/owner/prospect ids
  // and the decision engine fell to missing_context / safe_fallback_coverage.
  // When no usable id is present, recover it from the canonical Supabase deal
  // resolver (deal_thread_state + message_events + properties/master_owners/
  // prospects). Fail-closed: if Supabase resolves nothing the ids stay null and
  // the existing missing_context / safe_fallback path is unchanged. Read-only
  // lookup; no Podio, no new resolver; classification, stage transition,
  // send-authority, compliance, and transport are untouched.
  const hydration_thread_key = clean(threadKey) || clean(inboundFrom);
  let context_resolution = null;
  const has_usable_context_id = Boolean(
    clean(propertyId) ||
      clean(prospectId) ||
      clean(ownerId) ||
      clean(phoneId) ||
      clean(conversationBrain?.item_id) ||
      clean(context?.ids?.property_id) ||
      clean(context?.ids?.master_owner_id) ||
      clean(context?.ids?.phone_item_id)
  );
  if (
    !has_usable_context_id &&
    hydration_thread_key &&
    supabase &&
    runtimeDeps.getDealContextByThread
  ) {
    try {
      // §6: resolve with PROVENANCE. The as-of deal context and the ambiguity
      // probe run together; the pure builder ranks every source, retains what
      // it rejected, and fails closed on a genuine tie instead of the old lossy
      // null. Ids are adopted ONLY from a RESOLVED result.
      const [deal_context, tie] = await Promise.all([
        runtimeDeps.getDealContextByThread(
          hydration_thread_key,
          // Bind resolution to the inbound's received-at instant so a multi-context
          // thread (or a replayed/recovered historical inbound) resolves the campaign
          // context in force at reply time — never a later or unrelated property.
          { supabase, asOfTimestamp: inboundReceivedAt }
        ),
        runtimeDeps.probeDealContextAmbiguity
          ? runtimeDeps.probeDealContextAmbiguity(hydration_thread_key, { supabase, asOfTimestamp: inboundReceivedAt })
          : Promise.resolve({ ambiguous: false }),
      ]);
      context_resolution = buildContextResolutionResult({
        deal_context: tie?.ambiguous
          ? { ambiguous: true, distinct_owners: tie.distinct_owners || [] }
          : deal_context
            ? { property_id: deal_context.property_id, master_owner_id: deal_context.master_owner_id, prospect_id: deal_context.prospect_id }
            : null,
        outbound_pair: context?.fallback_pair_match
          ? {
              property_id: context?.ids?.property_id,
              master_owner_id: context?.ids?.master_owner_id,
              prospect_id: context?.ids?.prospect_id,
              strategy: context?.fallback_match_data?.match_strategy || null,
              context_linked: context?.fallback_match_data?.context_linked === true,
              verified: context?.fallback_match_data?.context_verified === true,
            }
          : null,
      });
      if (context_resolution.status === "resolved" && context_resolution.chosen) {
        propertyId = propertyId || context_resolution.chosen.property_id || null;
        ownerId = ownerId || context_resolution.chosen.master_owner_id || null;
        prospectId = prospectId || context_resolution.chosen.prospect_id || null;
        runtimeDeps.info?.("[INBOUND_CONTEXT_HYDRATED_SUPABASE]", {
          thread_key: hydration_thread_key,
          property_id: propertyId,
          master_owner_id: ownerId,
          prospect_id: prospectId,
          source: context_resolution.winner,
          confidence: context_resolution.confidence,
          repair: context_resolution.repair || null,
        });
      } else if (context_resolution.status === "ambiguous") {
        runtimeDeps.warn?.("[INBOUND_CONTEXT_AMBIGUOUS]", {
          thread_key: hydration_thread_key,
          reason: context_resolution.reason,
          disagreement: context_resolution.disagreement || null,
          distinct_owners: tie?.distinct_owners || null,
        });
      }
    } catch (hydration_error) {
      runtimeDeps.warn?.("[INBOUND_CONTEXT_HYDRATION_FAILED]", {
        thread_key: hydration_thread_key,
        error: hydration_error?.message || "hydration_failed",
      });
    }
  }

  // With explicit ids in hand no extra read is needed: rank them against the
  // outbound-pair evidence already loaded, so an explicit-vs-pair disagreement
  // (the dirty-canary class) is detected and recorded as a repair.
  if (!context_resolution) {
    context_resolution = buildContextResolutionResult({
      explicit_ids: has_usable_context_id
        ? {
            property_id: clean(propertyId) || clean(context?.ids?.property_id) || null,
            master_owner_id: clean(ownerId) || clean(context?.ids?.master_owner_id) || null,
            prospect_id: clean(prospectId) || clean(context?.ids?.prospect_id) || null,
          }
        : null,
      outbound_pair: context?.fallback_pair_match
        ? {
            property_id: context?.ids?.property_id,
            master_owner_id: context?.ids?.master_owner_id,
            prospect_id: context?.ids?.prospect_id,
            strategy: context?.fallback_match_data?.match_strategy || null,
            context_linked: context?.fallback_match_data?.context_linked === true,
            verified: context?.fallback_match_data?.context_verified === true,
          }
        : null,
    });
    if (context_resolution.repair) {
      runtimeDeps.warn?.("[INBOUND_CONTEXT_REPAIRED]", { thread_key: hydration_thread_key, repair: context_resolution.repair });
    }
  }

  // ── Property recovery (2026-10-22, +1281…5725) ─────────────────────────
  // The deal-context hydration above runs only when the inbound arrived with
  // NO usable id at all. An inbound that carried an owner / phone / brain id
  // but no property id therefore ran the whole turn with property_id NULL —
  // audit, asset-aware template choice, property-scoped outcomes — although
  // its own message_events row and the outbound it answered both named the
  // property. Recover it from exactly those (resolveReplyAssetPropertyId);
  // an ambiguous thread (outbounds about several properties, none bound to
  // this reply) or an ambiguous context resolution keeps it NULL.
  if (
    !clean(propertyId) &&
    context_resolution?.status !== "ambiguous" &&
    supabase &&
    typeof runtimeDeps.resolveReplyAssetPropertyId === "function"
  ) {
    try {
      const recovered = await runtimeDeps.resolveReplyAssetPropertyId({
        supabase,
        propertyId: null,
        context,
        inboundEventId,
        threadKey: hydration_thread_key,
      });
      if (clean(recovered?.property_id) && !recovered.ambiguous) {
        propertyId = clean(recovered.property_id);
        runtimeDeps.info?.("[INBOUND_PROPERTY_RECOVERED]", {
          thread_key: hydration_thread_key,
          property_id: propertyId,
          source: recovered.source || null,
        });
      }
    } catch (recovery_error) {
      runtimeDeps.warn?.("[INBOUND_PROPERTY_RECOVERY_FAILED]", {
        thread_key: hydration_thread_key,
        error: recovery_error?.message || "property_recovery_failed",
      });
    }
  }

  const effective_auto_reply_mode = normalizeAutoReplyMode(
    autoReplyMode ||
      resolveGuardedAutoReplyMode({
        requestedMode: autoReplyMode,
        legacyEnabled: true,
        legacyLiveEnabled: explicitExecutionAllowed === true,
      }).mode,
    "disabled"
  );

  // live_limited scope inputs are read only when that mode is actually in
  // play; every other mode is decided without touching system_control.
  const auto_reply_scope_config =
    effective_auto_reply_mode === "live_limited"
      ? await resolveAutoReplyScopeConfig({ getSystemValue })
      : { cutoffAt: null, threadAllowlist: null };

  const queue_permission = autoReplyModeAllowsQueue({
    mode: effective_auto_reply_mode,
    inboundFrom: inboundFrom || threadKey,
    threadKey,
    inboundReceivedAt,
    cutoffAt: auto_reply_scope_config.cutoffAt,
    threadAllowlist: auto_reply_scope_config.threadAllowlist,
  });

  // ── AUTOMATION HOLD (P0 containment 2026-10-16) ──────────────────────
  // A held thread / property / owner gets NO automated outbound from this turn:
  // no template auto-reply, clarifier, referral send, offer send or scheduled
  // follow-up. The inbound is still recorded, classified and shadowed, and
  // compliance (opt-out suppression) still applies. Advancement is refused
  // separately inside persistSellerTransitionArtifacts / finalizeSellerAcceptance.
  // Fail closed: an unreadable hold is a hold. Not consulted for dry runs.
  // blind-eval v2 MUL-01 (owner rule 2026-10-17): ONE bare answer to ownership questions about SEVERAL
  // properties is a THREAD HOLD, RECORDED in the hold authority BEFORE anything consults it — so the
  // reply, the AI turn, the follow-up lifecycle and the queue trigger all refuse automation; never a
  // denial of the latest property, never a nurture, never a close.
  let ownership_attribution_hold = null;
  if (!(dryRun || proofRun) && (threadKey || inboundFrom) && inboundEventId && isBareOwnershipAnswer(message)) {
    try {
      const att = await attributeOwnershipAnswer({ supabaseClient: supabase, thread_key: threadKey || inboundFrom, property_id: propertyId, source_message_id: inboundEventId, inbound_body: message });
      if (att?.ambiguous) {
        const rec = await recordOwnershipAttributionHold({ supabase, thread_key: clean(threadKey) || clean(inboundFrom), property_ids: [propertyId].filter(Boolean), source_message_id: inboundEventId, basis: att.basis });
        ownership_attribution_hold = { ...rec, basis: att.basis };
      }
    } catch (attribution_error) {
      ownership_attribution_hold = { ok: false, recorded: false, reason: attribution_error?.message || "attribution_failed" };
    }
  }
  const automation_hold =
    dryRun || proofRun
      ? { held: false, fail_closed: false, hold_ids: [], reason: "not_evaluated_dry_run" }
      : await resolveAutomationHold(
          { thread_key: clean(threadKey) || clean(inboundFrom), property_id: propertyId, master_owner_id: ownerId },
          { capability: HOLD_CAPABILITIES.AUTO_REPLY, supabase }
        );
  if (automation_hold.held) {
    runtimeDeps.warn?.("[SELLER_INBOUND_AUTOMATION_HELD]", {
      thread_key: clean(threadKey) || clean(inboundFrom) || null,
      hold_ids: automation_hold.hold_ids,
      fail_closed: automation_hold.fail_closed === true,
    });
  }
  // an attribution hold that could not be written still stops automation for THIS inbound (fail closed)
  if (ownership_attribution_hold && !automation_hold.held) {
    automation_hold.held = true;
    automation_hold.hold_ids = [...(automation_hold.hold_ids || []), ownership_attribution_hold.hold_key || "ownership_unresolved"];
    automation_hold.reason = OWNERSHIP_UNRESOLVED_HOLD_REASON;
  }
  const execution_allowed = automation_hold.held
    ? false
    : explicitExecutionAllowed != null
      ? Boolean(explicitExecutionAllowed)
      : Boolean(queue_permission.allowed);
  const writes_suppressed = Boolean(dryRun || proofRun);

  // ── Inbound takeover: a seller reply cancels pending no-reply follow-ups
  // BEFORE classification, so a stale nurture can never race the live reply.
  // Runs only with an injected client or real Supabase config — never against
  // the placeholder default client.
  let followup_cancellation = { ok: true, cancelled: 0, reason: "not_attempted" };
  const cancellation_client_available = Boolean(supabaseClient) || hasSupabaseConfig();
  if (!writes_suppressed && cancellation_client_available && (threadKey || inboundFrom)) {
    try {
      // Cancel pending follow-ups and auto-replies superseded by this inbound.
      // Auto-reply rows get reason superseded_by_newer_inbound (per-row in canceler).
      // blind-eval S1 (SYN-34): a reply that NAMES exactly one of the thread's properties ("I dont own
      // 5787 Elm St") supersedes only that property's follow-ups; the other property's survives
      let only_property_id = null;
      try {
        const att = await attributeOwnershipAnswer({ supabaseClient: supabase, thread_key: threadKey || inboundFrom, property_id: propertyId, source_message_id: inboundEventId });
        // rc-8.5.21 v3 (MUL-02): supersession is PROPERTY-scoped whenever the reply is reliably about ONE
        // property — named in it, or answering our open (ownership) question about it — so a denial on
        // A never cancels or supersedes the nurture on unrelated property B
        only_property_id = scopedSupersessionProperty(att);
      } catch {
        only_property_id = null; // unreadable: the whole-thread takeover (the historical behaviour)
      }
      followup_cancellation = await runtimeDeps.cancelPendingFollowUpsForThread({
        only_property_id,
        thread_key: threadKey || inboundFrom,
        inbound_event_id: inboundEventId,
        inbound_received_at:
          inboundReceivedAt ||
          context?.inbound_received_at ||
          context?.received_at ||
          null,
        reason: "cancelled_followup_on_inbound_reply",
        supabase,
      });
    } catch (cancel_error) {
      followup_cancellation = {
        ok: false,
        cancelled: 0,
        reason: cancel_error?.message || "cancel_failed",
      };
    }
  }

  // Cross-channel stop: a seller reply on ANY channel withdraws pending
  // automated seller email for this owner/property (the email dispatcher also
  // revalidates at send time; this makes the stop immediate).
  let email_cancellation = { ok: true, cancelled: 0, reason: "not_attempted" };
  if (!writes_suppressed && cancellation_client_available && runtimeDeps.cancelPendingSellerEmails && (ownerId || propertyId)) {
    try {
      email_cancellation = await runtimeDeps.cancelPendingSellerEmails({
        master_owner_id: ownerId || null,
        property_id: propertyId || null,
        reason: channel === "email" ? "seller_replied_email" : "seller_replied_sms",
        supabase,
      });
    } catch (email_cancel_error) {
      email_cancellation = { ok: false, cancelled: 0, reason: email_cancel_error?.message || "email_cancel_failed" };
    }
  }

  let classification = providedClassification;
  if (!classification) {
    // Defense in depth: the live webhook path always pre-supplies
    // `classification`, but any other/future caller landing here must stay
    // off the AI-assist branch too — see the matching heuristicOnly call in
    // handle-textgrid-inbound.js.
    //
    // conversation_context binds a short reply ("Yeah") to the question it
    // answers. Without it classify caps confidence at 0.72 and a plain
    // ownership confirmation is routed to human review — the 2026-08-03
    // incident. Resolution failure is non-fatal: classify falls back to its
    // existing `context_status: unavailable` behaviour.
    //
    // The burst constituents MUST be excluded from the answered-question scan.
    // This is the live path for a burst flush, and the aggregate's
    // inbound_received_at is the LAST fragment's timestamp — so without the
    // exclusion every earlier fragment of this same burst falls inside the
    // "did anyone already answer?" window, question_status flips to "answered",
    // and validateConversationContext discards the context as stale. A seller
    // who replies "Yeah" as two messages would then reproduce the very
    // incident this wiring exists to prevent.
    // try/catch around an `await`, NOT `.catch()` on the returned value. The
    // comment above promises that resolution failure is non-fatal, and
    // `.catch()` only kept that promise for a rejected Promise — it assumed the
    // dep both returns a value and returns a thenable one. Measured, three of
    // four failure modes escaped and would have 500'd the webhook:
    //   rejected Promise   -> caught (the only case that worked)
    //   synchronous throw  -> escaped: the throw happens before .catch attaches
    //   null return        -> escaped: TypeError reading 'catch' of null
    //   non-Promise return -> escaped: TypeError, .catch is not a function
    // `await` in a try block handles all four, and also unwraps a plain
    // (non-Promise) return so an injected double that answers synchronously is
    // used rather than discarded.
    let conversation_context = null;
    try {
      conversation_context =
        (await runtimeDeps.buildConversationContext({
          thread_key: threadKey || inboundFrom,
          inbound_received_at: inboundReceivedAt || new Date().toISOString(),
          supabase,
          canonical_stage: stageBefore,
          // The `lt` bound on created_at is exclusive, so the current inbound is
          // usually outside the window already — but "usually" is not a guarantee
          // when created_at is an insert timestamp, hence the explicit exclusion.
          current_inbound_event_id: inboundEventId || providerMessageId || null,
          burst_event_ids: Array.isArray(burstContext?.constituent_event_ids)
            ? burstContext.constituent_event_ids
            : [],
          current_inbound_body: typeof message === "string" ? message : null,
        })) ?? null;
    } catch {
      // Non-fatal by contract: classify keeps its existing
      // `context_status: unavailable` behaviour rather than failing the turn.
      conversation_context = null;
    }

    classification = await runtimeDeps.classify(routing_message, conversationBrain, {
      heuristicOnly: true,
      conversation_context,
    });
  }

  // ── SELLER AUTOPILOT S1–S4 v2 (flag SELLER_AUTOPILOT_V2, default OFF) ────
  // Rules-only extension of the classifier verdict, bound to the question we
  // asked (see seller-autopilot-v2.js). With the flag off nothing below runs
  // and `classification` is untouched.
  const autopilot_v2_enabled = isSellerAutopilotV2Enabled();
  let autopilot_v2_context = null;
  let autopilot_v2_overlay = null;
  if (autopilot_v2_enabled) {
    try {
      autopilot_v2_context =
        (await runtimeDeps.buildConversationContext({
          thread_key: threadKey || inboundFrom,
          inbound_received_at: inboundReceivedAt || new Date().toISOString(),
          supabase,
          canonical_stage: stageBefore,
          current_inbound_event_id: inboundEventId || providerMessageId || null,
          burst_event_ids: Array.isArray(burstContext?.constituent_event_ids)
            ? burstContext.constituent_event_ids
            : [],
        })) ?? null;
    } catch {
      autopilot_v2_context = null;
    }
    try {
      const applied = applySellerAutopilotV2Overlay(classification, {
        message: routing_message,
        conversation_context: autopilot_v2_context,
        stage_before: stageBefore,
      });
      classification = applied.classification;
      autopilot_v2_overlay = applied.overlay;
    } catch (overlay_error) {
      runtimeDeps.warn("[SELLER_AUTOPILOT_V2_OVERLAY_FAILED]", {
        thread_key: threadKey || inboundFrom,
        error: overlay_error?.message || "overlay_failed",
      });
    }
  }

  // blind-eval v2 MUL-01 (owner rule 2026-10-17): every layer agrees with the recorded thread hold —
  // the classifier verdict of a bare answer to SEVERAL ownership questions is an unresolved-property
  // review (never a denial of the latest property, never a disinterest that would earn a nurture)
  if (ownership_attribution_hold && classification && typeof classification === "object") {
    classification = {
      ...classification,
      primary_intent: "unclear",
      detected_intent: "unclear",
      secondary_intents: [...new Set([...(classification.secondary_intents || []), OWNERSHIP_UNRESOLVED_HOLD_REASON])],
      matched_rule_ids: [...new Set([...(classification.matched_rule_ids || []), "ownership_attribution_thread_hold"])],
      automation_decision: { ...(classification.automation_decision || {}), auto_reply_allowed: false, human_review_required: true, suppression_action: "none", queue_action: "none", review_reason: OWNERSHIP_UNRESOLVED_HOLD_REASON },
    };
  }

  const contractResult = normalizeClassificationContract({
    classification,
    message,
    messageId: providerMessageId || inboundEventId,
    threadId: threadKey || inboundFrom,
    propertyId,
    participantId: prospectId,
    prospectId,
    phone: inboundFrom || threadKey,
    context,
    inboundEventId,
  });

  if (!contractResult.ok) {
    return {
      ok: false,
      reason: contractResult.reason,
      classification,
      contract: null,
      decision: null,
    };
  }

  const contract = contractResult.contract;

  // Persisted deal state (negotiation authority, ADE snapshot, contract
  // evidence) — loaded BEFORE the intelligence phase so the stage engines and
  // strategy router see real underwriting instead of "unknown" bands.
  const deal_state = await loadSellerDealState({
    threadKey: threadKey || inboundFrom,
    propertyId,
    ownerId,
    supabaseClient: supabase,
  });
  // Anchor inbound decisioning on the true persisted seller stage instead of
  // the reconstructed-context S1 default (see resolveEffectiveStageBefore).
  const effective_stage_before = resolveEffectiveStageBefore({
    deal_state,
    stageBefore,
    suppliedConversationStage: context?.summary?.conversation_stage,
  });
  const persisted_ade = deal_state?.ade_snapshot || null;
  const underwriting = {
    recommended_cash_offer:
      underwritingSignals?.ade_result?.recommended_offer ??
      deal_state?.ade_result?.recommended_offer ??
      null,
    // SELLER_AUTOPILOT_V2 (defect fix 2026-10-06): the authoritative max is
    // evidence.offer_calculation.effective_authorized_ceiling. investor_ceiling_mid
    // is the engine's non-authoritative buyer-behaviour leg (Ronald 278477219:
    // 113,800 vs the real ceiling 79,100). Flag off: unchanged.
    max_allowable_offer: isSellerAutopilotV2Enabled()
      ? underwritingSignals?.ade_result?.effective_authorized_ceiling ??
        authoritativeMaxOffer(persisted_ade) ??
        null
      : underwritingSignals?.ade_result?.investor_ceiling_mid ??
        deal_state?.ade_result?.investor_ceiling_mid ??
        null,
    minimum_acceptable_offer:
      underwritingSignals?.ade_result?.minimum_acceptable_offer ??
      deal_state?.ade_result?.minimum_acceptable_offer ??
      null,
    repair_estimate: persisted_ade?.estimated_repairs ?? null,
    valuation_mid: persisted_ade?.valuation_mid ?? null,
    valuation_confidence: persisted_ade?.valuation_confidence ?? null,
  };

  // ── Monetary understanding (spec §3): classify every number BEFORE any
  // negotiation decision. Low-confidence money asks for clarification and
  // never drives an offer. Runs here (ahead of the intelligence phase) so the
  // evidence-backed fact extraction below shares the same monetary authority
  // and the extraction record persists with the intelligence snapshot.
  const prior_negotiation_state = deal_state?.negotiation_state || null;
  // Canonical predicate (negotiation-state.js). The SAME function decides
  // whether the route is a first reveal or a counter, so the parser and the
  // workflow cannot disagree about whether a negotiation is under way.
  const negotiation_active = hasRevealedOffer(prior_negotiation_state);
  // The question WE asked last (7.2). The monetary parser never saw it: a bare
  // "250" answering "Would you take $240k?" is our thousands; answering "how
  // many square feet?" it is not a price at all.
  const last_outbound_body = clean(
    recentOutbound?.message_body || recentOutbound?.message || recentOutbound?.body || ""
  );
  const price_signal_options = {
    reference:
      prior_negotiation_state?.current_asking_price ??
      prior_negotiation_state?.current_ask ??
      underwriting.recommended_cash_offer ??
      underwriting.valuation_mid ??
      null,
    negotiationActive: negotiation_active,
    // Bare "65" is thousands ONLY if this seller already wrote a price in
    // thousands shorthand ("110k"). A $110,000 anchor alone never makes it so.
    shorthandConvention: establishesThousandsShorthand([
      ...(Array.isArray(prior_negotiation_state?.asking_price_history)
        ? prior_negotiation_state.asking_price_history
        : []),
      deal_state?.known_facts?.asking_price || null,
    ]),
    // Our own "$240k?" also sets the scale; "how many square feet?" un-prices a
    // bare number. Read by the canonical path, never re-derived downstream.
    lastOutboundBody: last_outbound_body,
    // 2026-12-20: an agent text that DECLARED its rent question (metadata.agent_text.use_case) binds a bare number as
    // rent whatever its words; otherwise the body decides exactly as before
    ...(recentOutbound && clean(recentOutbound.message_type).toLowerCase() === "agent_text"
      ? { lastQuestion: questionOfOutbound(recentOutbound) }
      : {}),
    classification,
    sourceMessageId: providerMessageId || inboundEventId,
  };
  // Finalized-burst turns carry their raw constituents: the burst-aware
  // reduction evaluates each fragment with the SAME single-message monetary
  // authority and options, then lets the latest explicit unambiguous seller
  // correction win ("$350k" → "Actually $325k" ⇒ 325000). Single messages
  // keep the generic monetary policy untouched.
  const burst_constituents = Array.isArray(burstContext?.constituent_messages)
    ? burstContext.constituent_messages.filter((m) => clean(m?.body))
    : [];
  // THE ONE MONEY PATH (RC 7.2 B) -- the ONE slot. canonical-asking-price.js =
  // monetary understanding + factual commitment. price_signal is the only input
  // to the fact extraction, temperature, canonical promotion, negotiation
  // preview, the stage engines and persistence below, so a NON_LITERAL ("sure,
  // give me a million 😂") or AMBIGUOUS price is demoted here and can neither
  // persist nor move the stage. A burst runs every fragment through the same
  // single-message path before the latest-explicit-value fold.
  const price_signal =
    burst_constituents.length > 1
      ? resolveCanonicalBurstAskingPrice(burst_constituents, price_signal_options)
      : resolveCanonicalAskingPrice(message, price_signal_options);

  // ── Deterministic evidence-backed fact extraction (not a classifier —
  // classify.js remains the only intent classifier). Every fact carries
  // evidence text, source message id and extractor version.
  const fact_extraction = extractSellerFacts({
    message,
    sourceMessageId: providerMessageId || inboundEventId,
    priceSignal: price_signal,
  });
  const extraction_facts = extractionToResolverFacts(fact_extraction);

  // ── Evidence-based behavioral scores (conversation-behavior-scoring.js).
  // Deterministic evidence only; a scoring failure degrades to all-null
  // scores and the decision proceeds exactly as before. Scores never write
  // state — they reach temperature only through the model's bounded seam and
  // ride the intelligence snapshot for audit/replay.
  // (re_engagement_strength stays null here by design: latest-intent
  // precedence resolves later, inside the execution phase, and behavioral
  // corroboration may never precede or create a re-engagement.)
  // Reply latency uses the SAME derivation as the analysis contract
  // (received_at − prior outbound instant, when both are known): the two
  // scoreConversationBehavior entry points must never disagree on an input.
  const behavior_reply_latency_seconds = (() => {
    const prior_out = Date.parse(
      context?.summary?.last_outbound_at ??
        context?.summary?.latest_outbound_at ??
        ""
    );
    const received = Date.parse(inboundReceivedAt ?? "");
    if (!Number.isFinite(prior_out) || !Number.isFinite(received)) return null;
    return Math.max(0, Math.round((received - prior_out) / 1000));
  })();
  let behavior_scores = null;
  try {
    behavior_scores = scoreConversationBehavior({
      raw_text: message,
      classification,
      extraction: fact_extraction,
      thread_stats: {
        seller_reply_count:
          context?.summary?.seller_reply_count ?? context?.summary?.inbound_count ?? null,
        conversation_depth: context?.summary?.message_count ?? null,
        reply_latency_seconds: behavior_reply_latency_seconds,
      },
      precedence: null,
    });
  } catch (scoring_error) {
    runtimeDeps.warn("[CONVERSATION_BEHAVIOR_SCORING_FAILED]", {
      thread_key: threadKey || inboundFrom,
      error: scoring_error?.message || "scoring_failed",
    });
  }

  const legacy_plan = await runtimeDeps.resolveSellerAutoReplyPlan({
    inbound_event: {
      item_id: inboundEventId,
      provider_message_id: providerMessageId,
      from: inboundFrom,
      to: inboundTo,
    },
    message_body: message,
    classification,
    route,
    conversation_context: context,
    current_stage: effective_stage_before,
    prior_use_case: route?.use_case || null,
    recent_outbound: recentOutbound,
    underwriting_signals: underwritingSignals,
    auto_reply_enabled: execution_allowed,
    automation_hold,
    force_queue_reply: false,
    now: new Date().toISOString(),
  });

  const intelligence = await runtimeDeps.runInboundIntelligencePhase({
    context_resolution,
    // The stage engines read this turn's canonical price; they never re-parse.
    price_signal,
    message,
    threadKey: threadKey || inboundFrom,
    propertyId,
    prospectId,
    ownerId,
    phoneId,
    classification,
    conversationBrain,
    latestThreadContext: context,
    context,
    route,
    inboundFrom,
    inboundTo,
    inboundEventId,
    legacy_plan,
    auto_reply_mode: effective_auto_reply_mode,
    execution_allowed,
    // Mode and scope are separate authorities and are reported separately.
    //
    // queue_permission.allowed is a MODE verdict. For internal_only it means
    // "this is an internal test phone"; for dry_run/disabled it is simply
    // false. None of those evaluate a live_limited scope at all — the returned
    // object has no `scope` key. Passing `Boolean(allowed)` as the scope
    // authority therefore invented a passing scope verdict for internal_only
    // and reported dry_run/disabled as though the inbound had failed the
    // live_limited cutoff.
    auto_reply_mode_allowed: Boolean(queue_permission?.allowed),
    // Populated ONLY from a real live_limited scope evaluation, which is what
    // scope_enforced marks. Null for every other mode.
    auto_reply_scope:
      queue_permission?.scope_enforced === true
        ? {
            enforced: true,
            allowed: Boolean(queue_permission.scope?.allowed),
            reason: queue_permission.scope?.reason || null,
          }
        : null,
    underwriting,
    deal_state,
    supabaseClient: supabase,
  });

  let intelligence_snapshot = intelligence?.intelligence_snapshot || null;

  // ── V2-1B contact resolution ───────────────────────────────────────────
  // Wired HERE because this is the one point where the canonical relationship
  // outcome exists: the intelligence phase has resolved it and no second
  // inbound path is introduced. It persists the contact×property outcome and
  // decides the next contact; it sends nothing, and every action it returns
  // carries send_message:false / automation_authority:'review_hold'.
  //
  // Deliberately non-fatal. A failure here must not break inbound processing —
  // the seller's message is still classified, extracted and recorded. The
  // consequence of failure is that no next contact is planned, which is the
  // safe direction: no send is created either way.
  let contact_resolution = null;
  try {
    contact_resolution = await (runtimeDeps.runContactResolutionPhase || runContactResolutionPhase)({
      supabaseClient: supabase,
      property_id: propertyId,
      master_owner_id: ownerId,
      prospect_id: prospectId,
      inbound_from: inboundFrom,
      canonical_intent: intelligence?.canonical_decision?.canonical_intent || classification?.intent || null,
      relationship: {
        relationship_outcome: intelligence_snapshot?.relationship_outcome || null,
        relationship_claim: intelligence_snapshot?.relationship_claim || null,
      },
      referral: intelligence?.referral || null,
      source_message_id: inboundEventId,
      source_thread_key: threadKey || inboundFrom,
    });
  } catch (error) {
    contact_resolution = {
      ran: false,
      reason: "contact_resolution_threw",
      error: error?.message || String(error),
      sends: 0,
    };
  }

  if (intelligence_snapshot && contact_resolution) {
    intelligence_snapshot.contact_resolution = contact_resolution;
  }

  // The audit row persists the whole snapshot as metadata, so attaching the
  // extraction record here makes every evidence-backed fact durable and
  // replayable alongside the decision that consumed it.
  if (intelligence_snapshot && fact_extraction) {
    intelligence_snapshot.fact_extraction = fact_extraction;
  }
  // Behavioral scores persist with the snapshot so every temperature/analysis
  // consumer can see the evidence behind them (or the fallback_reason when
  // scoring degraded).
  if (intelligence_snapshot && behavior_scores) {
    intelligence_snapshot.behavior_scores = behavior_scores;
  }
  // Burst provenance: which finalized generation produced this single V2 turn
  // (audit + idempotency proof — the decision key is stable across reclaims).
  if (intelligence_snapshot && burstContext) {
    intelligence_snapshot.burst_context = {
      burst_id: burstContext.burst_id || null,
      generation: burstContext.generation ?? null,
      decision_idempotency_key: burstContext.decision_idempotency_key || null,
      message_count: burstContext.message_count ?? burst_constituents.length,
      policy_version: burstContext.policy_version || null,
      attempt_count: burstContext.attempt_count ?? null,
    };
  }

  try {
    await runtimeDeps.persistInboundIntelligenceSnapshot({
      supabaseClient: supabase,
      intelligence_snapshot,
      provider_message_sid: providerMessageId,
      message_event_id: inboundEventId,
      dry_run: writes_suppressed,
    });

    if (intelligence_snapshot?.referral_detected) {
      const referral_persist = await runtimeDeps.persistSellerContactReferral({
        supabaseClient: supabase,
        referral: intelligence_snapshot.referral,
        dry_run: writes_suppressed,
      });

      if (
        intelligence_snapshot?.referral?.referred_automatic_send_allowed ||
        intelligence_snapshot?.referred_automatic_send_allowed
      ) {
        await runtimeDeps.executeReferralAutomation({
          supabaseClient: supabase,
          relationship: intelligence_snapshot.referral,
          context,
          inboundTo,
          inboundEventId,
          referralId: referral_persist?.referral_id || null,
          execution_allowed,
          // execution_allowed can come from the caller (webhook /
          // recovery cron) independently of the scope gate, so the referral
          // also needs this inbound's scope decision to send for real.
          source_scope_allowed: Boolean(queue_permission.allowed),
          auto_reply_mode: effective_auto_reply_mode,
          dryRun: writes_suppressed,
        });
      }
    }
  } catch (persist_error) {
    runtimeDeps.warn("[SELLER_INBOUND_INTELLIGENCE_PERSIST_FAILED]", {
      inbound_event_id: inboundEventId,
      error: persist_error?.message || "persist_failed",
    });
  }

  const canonical_decision =
    intelligence?.canonical_decision || intelligence_snapshot?.canonical_decision || null;
  // Safe-fallback clarifier queue authority: the canonical decision for an
  // ambiguous turn is review (should_queue_reply=false), which previously
  // revoked queue authority BEFORE the executor could convert the turn into a
  // clarifier send — the clarifier rendered and dropped. Grant authority when
  // the fail-closed clarifier gate says the turn is convertible; the executor
  // re-runs the same gate plus suppression lookup, dedup, render guards, and
  // mode/allowlist authority, so this widens exactly one path and only as far
  // as the executor's own gates allow.
  const clarifier_eligible = Boolean(
    runtimeDeps.resolveSafeFallbackClarifierDispatch({
      decision: canonical_decision,
      classification,
      message,
      stage: effective_stage_before,
    })
  );
  const should_queue_live = Boolean(
    execution_allowed &&
      ((canonical_decision?.should_queue_reply ?? legacy_plan?.should_queue_reply) ||
        clarifier_eligible)
  );

  // ── Monetary understanding (spec §3): classify every number BEFORE any
  // negotiation decision. Low-confidence money asks for clarification and
  // never drives an offer. (price_signal and the fact extraction were
  // computed before the intelligence phase — see above.)
  const stage_engine_decision =
    intelligence?.stage_domain?.engine_result?.stage_decision || null;

  // ── Explainable deterministic temperature signal (Mission 4): explicit
  // meaning dominates; secondary engagement signals only nudge within band.
  // (message_word_count was passed here historically but never consumed by
  // the model — dropped: raw length is typing, not psychology.)
  const temperature_signal = computeTemperatureSignal({
    intent: intelligence_snapshot?.canonical_intent || contract.normalized_intent || "unclear",
    facts: {
      ...extraction_facts,
      asking_price: price_signal.asking_price || deal_state?.known_facts?.asking_price || null,
      interest: contract.interest_signal === "interested" ? "interested" : null,
    },
    objections: fact_extraction?.facts?.objections?.value || null,
    secondary: {
      question_count: (String(message || "").match(/\?/g) || []).length,
      seller_reply_count:
        context?.summary?.seller_reply_count ?? context?.summary?.inbound_count ?? null,
      conversation_depth: context?.summary?.message_count ?? null,
      reply_latency_seconds: behavior_reply_latency_seconds,
    },
    behavior: behavior_scores,
  });

  // ── Auto Reply Intelligence V2 (deterministic, no AI) ───────────────────
  // Canonical fact merge → conversation state → authority/readiness → known
  // vs missing → next-best action. Resolved BEFORE the lifecycle transition so
  // the SAME authority predicate gates the persisted stage, the next action,
  // the template and the outbound send. There is exactly one effective
  // business decision per seller turn.
  const summary = context?.summary || {};
  const extracted = contract.extracted_facts || {};

  const canonical_known_facts = {
    ...(deal_state?.known_facts || {}),
    ownership_status:
      summary.ownership_status || deal_state?.known_facts?.ownership_status || null,
    asking_price: deal_state?.known_facts?.asking_price || summary.asking_price || null,
    occupancy_status:
      summary.occupancy_status || deal_state?.known_facts?.occupancy_status || null,
  };

  // Monetary authority is absolute: when the canonical path refuses an amount
  // as ambiguous, the raw classifier mention (seller_state.price_mentioned)
  // must NOT be promoted into a canonical asking price. It survives only as
  // evidence on the extraction record. No "assume thousands" rule exists.
  const price_clarification_required =
    price_signal.needs_clarification === true && price_signal.asking_price == null;
  // ONE money path (RC 7.2 B): price_signal is the only source of this turn's
  // asking price. The stage engines read the same signal and the classifier
  // delegates to the same resolver, so there is no second opinion to fall back
  // on (the old stage-engine / classifier fallbacks were exactly that). A null
  // here never clears a known ask: mergeSellerFacts skips null.
  const resolved_asking_price = price_clarification_required
    ? null
    : price_signal.asking_price ?? null;

  const canonical_new_facts = {
    ...extraction_facts,
    asking_price: resolved_asking_price,
    ...(price_clarification_required
      ? {
          asking_price_needs_clarification: true,
          asking_price_mention_raw:
            extraction_facts.asking_price_mention_raw ?? extracted.asking_price ?? null,
        }
      : {}),
    condition_summary:
      typeof extracted.condition === "string"
        ? extracted.condition
        : extraction_facts.repairs_summary || null,
    condition_disclosed:
      contract.normalized_intent === "condition_disclosed" ||
      Boolean(extracted.condition) ||
      extraction_facts.condition_disclosed ||
      undefined,
    occupancy_status: extracted.tenant_occupied
      ? "tenant_occupied"
      : stage_engine_decision?.occupancy_status || extraction_facts.occupancy_status || null,
    timeline: extracted.timeline || extraction_facts.timeline || null,
    // HAVE WE ALREADY ASKED THIS SELLER FOR A PRICE? (2026-09-09)
    //
    // evaluateUnderwritingSufficiency uses this to decide whether a seller who
    // says "make me an offer" gets the ballpark question (first time) or moves
    // on to condition (they have been asked and are still refusing). The key
    // was READ there and written NOWHERE, so the escalation could never fire
    // and the flow would ask for a price forever.
    //
    // Derived from the lifecycle stage rather than the conversation context:
    // the live webhook pre-supplies `classification`, so the block that builds
    // conversation_context is skipped in production. Reaching the asking-price
    // stage IS the record that the question was asked, and the fact persists
    // in metadata.seller_facts once true.
    //
    // `undefined` rather than `false` when we have not asked: mergeSellerFacts
    // skips null/undefined/"" , so a later turn can never un-set a persisted
    // true and re-open a question the seller already dodged.
    asking_price_requested:
      deal_state?.known_facts?.asking_price_requested === true ||
      lifecycleStageNumber(stageBefore) >=
        lifecycleStageNumber(LIFECYCLE_STAGE_CODES.ASKING_PRICE)
        ? true
        : undefined,
  };

  const canonical_contract_state =
    underwritingSignals?.contract_state || deal_state?.contract_state || null;

  // ONE authority predicate instance, shared by the stage resolver and the NBA.
  const authority_state = resolveSellerAuthorityState({
    message,
    known_facts: canonical_known_facts,
    new_facts: canonical_new_facts,
    contract_state: canonical_contract_state,
    entity_type: summary.entity_type || null,
    vesting_information: summary.vesting_information || null,
    owner_count: summary.owner_count ?? null,
  });

  let conversation_state = null;
  let next_best_action = null;
  try {
    conversation_state = resolveSellerConversationState({
      contract,
      known_facts: canonical_known_facts,
      new_facts: canonical_new_facts,
      negotiation_state: underwritingSignals?.negotiation_state || prior_negotiation_state || null,
      contract_state: canonical_contract_state,
      ade_snapshot: persisted_ade,
      underwriting,
      message,
      stage_before: effective_stage_before,
      now: new Date().toISOString(),
    });
    next_best_action = resolveSellerNextBestAction(conversation_state);
  } catch (state_error) {
    runtimeDeps.warn("[SELLER_CONVERSATION_STATE_FAILED]", {
      thread_key: threadKey || inboundFrom,
      error: state_error?.message || "conversation_state_failed",
    });
  }

  // ── Deterministic lifecycle transition (resolved BEFORE the reply is
  // queued so ADE + strategy shape the outbound instead of trailing it).
  let transition = null;
  try {
    transition = resolveSellerStageTransition({
      stage_before: effective_stage_before,
      known_facts: canonical_known_facts,
      // Classifier/engine values keep precedence; the evidence-backed
      // extraction fills gaps and stamps extractor_version into facts_patch.
      new_facts: canonical_new_facts,
      intent:
        intelligence_snapshot?.canonical_intent || contract.normalized_intent || "unclear",
      classification_confidence: classification?.confidence ?? null,
      current_temperature: summary.lead_temperature || summary.temperature || null,
      current_disposition: summary.disposition || null,
      automation_mode: effective_auto_reply_mode,
      negotiation_state: underwritingSignals?.negotiation_state || prior_negotiation_state || null,
      ade_result: underwritingSignals?.ade_result || deal_state?.ade_result || null,
      contract_state: canonical_contract_state,
      engine_decision: stage_engine_decision,
      source_message_id: providerMessageId || inboundEventId,
      temperature_signal,
      authority_state,
    });
  } catch (transition_error) {
    runtimeDeps.warn("[SELLER_INBOUND_TRANSITION_RESOLVER_FAILED]", {
      thread_key: threadKey || inboundFrom,
      error: transition_error?.message || "transition_resolver_failed",
    });
  }

  // ── Pre-reply canonical ADE: when the resolver requests underwriting and no
  // usable persisted authority exists, run it NOW so the strategy router and
  // the outbound template see fresh authority (spec §4 — preliminary ADE runs
  // as soon as price is captured; example 2 — one message can carry price +
  // condition and advance straight to S5).
  let fresh_ade_snapshot = null;
  const ade_requested = transition && transition.ade_action && transition.ade_action !== "none";
  const authority_missing =
    underwriting.recommended_cash_offer == null || transition?.ade_action === "rerun_material_facts";
  // v2 (flag-only): the price branches need the authoritative offer whenever
  // a price arrives or the condition question is being answered.
  const autopilot_v2_needs_authority =
    autopilot_v2_enabled &&
    (resolveV2AskingPriceThisTurn({
      committed_value: isCommittedAskingPrice(price_signal) ? price_signal.asking_price.value : null,
      classification,
      message,
      thread_language: autopilot_v2_context?.last_outbound_language || null,
    }).amount != null ||
      resolveV2Stage({ conversation_context: autopilot_v2_context, stage_before: effective_stage_before }).stage ===
        V2_STAGES.S4);
  if (
    (ade_requested || autopilot_v2_needs_authority) &&
    (authority_missing || (autopilot_v2_needs_authority && !persisted_ade)) &&
    !writes_suppressed &&
    clean(propertyId)
  ) {
    try {
      const runner =
        runtimeDeps.scoreProperty ||
        (await import("@/lib/acquisition/acquisitionDecisionEngine.js")).scoreProperty;
      // Bounded inline scoring (same pattern as persistence): a hung ADE must
      // degrade to the no-authority path, never stall the webhook.
      let timeoutHandle = null;
      const timeout = new Promise((resolve) => {
        timeoutHandle = setTimeout(() => resolve({ ok: false, error: "ade_timeout" }), 8000);
        if (typeof timeoutHandle?.unref === "function") timeoutHandle.unref();
      });
      const ade = await Promise.race([runner(propertyId, { supabase }), timeout]);
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (ade?.ok && ade.score) fresh_ade_snapshot = ade.score;
      else if (ade?.error) {
        runtimeDeps.warn("[SELLER_INBOUND_PRE_ADE_FAILED]", {
          thread_key: threadKey || inboundFrom,
          error: ade.error,
        });
      }
    } catch (ade_error) {
      runtimeDeps.warn("[SELLER_INBOUND_PRE_ADE_FAILED]", {
        thread_key: threadKey || inboundFrom,
        error: ade_error?.message || "ade_failed",
      });
    }
  }
  const effective_ade_snapshot = fresh_ade_snapshot || persisted_ade || null;

  // ── Negotiation strategy (spec §6/§7): deterministic zone + single strategy.
  // CANONICAL PROPERTY METADATA (2026-09-10).
  //
  // property_type and units_count decide the asset class, and the live context
  // summary carries neither -- so every seller, including 2-4 unit multifamily
  // owners, was underwritten as a single-family house and the multifamily
  // branch was dead code in production. Read the canonical property row and
  // merge it onto the SAME context summary the policy and sufficiency checks
  // already consume, rather than introducing a parallel field.
  //
  // Non-fatal by construction: a miss leaves both null and the turn behaves
  // exactly as it did before.
  const canonical_property_metadata = await loadCanonicalPropertyMetadata(
    supabase,
    propertyId,
    {
      onError: (err) =>
        runtimeDeps.warn?.("[PROPERTY_METADATA_LOOKUP_FAILED]", {
          thread_key: threadKey || inboundFrom,
          property_id: propertyId || null,
          error: err?.message || "property_metadata_lookup_failed",
        }),
    }
  );

  const negotiation_context_summary = {
    ...(context?.summary || {}),
    // The property record is authoritative; only fill where the summary is
    // silent so an existing explicit value is never clobbered.
    property_type:
      context?.summary?.property_type ||
      canonical_property_metadata.property_type ||
      null,
    unit_count:
      context?.summary?.unit_count ?? canonical_property_metadata.units_count ?? null,
    unit_count_source: canonical_property_metadata.property_metadata_found
      ? canonical_property_metadata.property_metadata_source
      : null,
  };

  const negotiation = resolveNegotiationTurn({
    transition,
    priceSignal: price_signal,
    priorState: prior_negotiation_state,
    adeSnapshot: effective_ade_snapshot,
    engineDecision: stage_engine_decision,
    intent: contract.normalized_intent,
    classificationConfidence: classification?.confidence ?? null,
    contextSummary: negotiation_context_summary,
    sourceMessageId: providerMessageId || inboundEventId,
  });

  // Accepted terms resolve the S5 milestone — re-resolve the lifecycle so the
  // same message advances toward S6 (spec example 3, stage monotonicity kept).
  if (negotiation?.state_preview?.terms_accepted && !prior_negotiation_state?.terms_accepted && transition) {
    try {
      transition = resolveSellerStageTransition({
        stage_before: transition.stage_before,
        known_facts: transition.facts_patch,
        new_facts: {},
        intent: contract.normalized_intent,
        classification_confidence: classification?.confidence ?? null,
        current_temperature: transition.lead_temperature,
        current_disposition: transition.disposition,
        automation_mode: effective_auto_reply_mode,
        negotiation_state: negotiation.state_preview,
        ade_result:
          underwritingSignals?.ade_result || deal_state?.ade_result || {
            sufficient_facts: true,
            underwriting_ready: true,
          },
        contract_state: underwritingSignals?.contract_state || deal_state?.contract_state || null,
        engine_decision: stage_engine_decision,
        source_message_id: providerMessageId || inboundEventId,
        temperature_signal,
      });
    } catch {
      // keep the original transition on re-resolution failure
    }
  }

  // Strategy refines the transition's outbound plan — resolver stays the only
  // stage authority; the router only shapes template/next action at S5+.
  if (negotiation?.strategy_decision && transition) {
    const mapped_next_action = mapStrategyNextAction(negotiation.strategy_decision.next_action);
    transition = {
      ...transition,
      required_template_use_case:
        negotiation.strategy_decision.template_use_case || transition.required_template_use_case,
      next_action: mapped_next_action || transition.next_action,
      review_required: transition.review_required || Boolean(negotiation.strategy_decision.review_required),
      review_reason: transition.review_reason || negotiation.strategy_decision.review_reason || null,
      negotiation_strategy: negotiation.strategy_decision.strategy,
      negotiation_zone: negotiation.zone?.zone || null,
    };
  }

  // ── Monetary authority for template rendering (spec §12): fail closed.
  // Offer tokens render ONLY from this persisted/derived ADE authority — never
  // from the seller's own price and never above the ceiling.
  const authorized_ceiling =
    negotiation?.state_preview?.authorized_offer_ceiling ??
    underwriting.max_allowable_offer ??
    null;
  let authorized_amount = negotiation?.strategy_decision?.monetary?.amount ?? null;
  if (
    authorized_amount != null &&
    authorized_ceiling != null &&
    Number(authorized_amount) > Number(authorized_ceiling)
  ) {
    runtimeDeps.warn("[NEGOTIATION_AUTHORITY_CLAMP]", {
      thread_key: threadKey || inboundFrom,
      attempted_amount: authorized_amount,
      ceiling: authorized_ceiling,
    });
    authorized_amount = null; // fail closed → renderer blocks monetary sends
  }
  // ── Valuation spendability (independent of the valuation's own numbers) ────
  // A ceiling derived from the same snapshot cannot catch a contaminated
  // valuation, so spendability is decided from the engine's decision tier,
  // confidence scores, comp COUNT and whether a contamination-defense pass ran.
  // A non-spendable valuation is still persisted for analysis; it just cannot
  // authorize money.
  const valuation_spendability = resolveValuationSpendability({
    valuation: effective_ade_snapshot,
    // Pass the qualification OBJECT, not a boolean: a V3 pass only defends when
    // its anchor-dependent price gates could actually run (see
    // resolveV3ContaminationDefense). Coercing presence to `true` here would
    // reintroduce the bypass one flag deeper.
    v3_qualification: effective_ade_snapshot?.evidence?.v3?.qualification ?? null,
  });
  if (!valuation_spendability.spendable) {
    runtimeDeps.warn("[VALUATION_NOT_OFFER_AUTHORITATIVE]", {
      thread_key: threadKey || inboundFrom,
      reason: valuation_spendability.reason,
      decision_tier: valuation_spendability.decision_tier,
      comp_count: valuation_spendability.comp_count,
      confidence: valuation_spendability.confidence,
      contamination_defense: valuation_spendability.contamination_defense,
    });
  }

  const deal_authority = {
    recommended_offer:
      underwritingSignals?.ade_result?.recommended_offer ??
      (effective_ade_snapshot?.recommended_cash_offer != null
        ? Number(effective_ade_snapshot.recommended_cash_offer)
        : null) ??
      deal_state?.ade_result?.recommended_offer ??
      deal_state?.negotiation_state?.recommended_offer ??
      null,
    authorized_offer_amount: authorized_amount,
    authorized_offer_ceiling: authorized_ceiling,
    comp_anchor_statement: negotiation?.comp_anchor?.authorized_statement || null,
    // Hard gate consumed by resolveAuthorizedOfferAmount.
    offer_authoritative: valuation_spendability.spendable,
    valuation_spendability,
    // OFFER-VERSION FREEZE. Everything a seller_offer must permanently bind:
    // the immutable ADE run it was derived from, the valuation, and the margin
    // policy that sized the spread. Once frozen onto an offer version these
    // never move; a materially new valuation can only reach the seller through
    // a NEW version created by the canonical persistActiveOffer path.
    ade_snapshot_id: effective_ade_snapshot?.evidence?.immutable_snapshot_id ?? null,
    valuation_mid: effective_ade_snapshot?.valuation_mid ?? null,
    margin_policy:
      effective_ade_snapshot?.evidence?.offer_calculation?.assignment_margin_policy ?? null,
  };

  // ── V2 deterministic response strategy (business decision → wording
  // contract). Selects no copy: it names an EXISTING template use case and the
  // constraints on it. Every terminal gate below (suppression, ceiling clamp,
  // auto_reply_mode, fail-closed template selection) still runs unchanged.
  let response_strategy = null;
  if (conversation_state && next_best_action) {
    try {
      response_strategy = resolveSellerResponseStrategy({
        conversation_state,
        next_best_action,
        underwriting,
        ade_snapshot: effective_ade_snapshot,
      });
    } catch (strategy_error) {
      runtimeDeps.warn("[SELLER_RESPONSE_STRATEGY_FAILED]", {
        thread_key: threadKey || inboundFrom,
        error: strategy_error?.message || "response_strategy_failed",
      });
    }
  }

  // The V2 layer may only NARROW execution, never widen it. See
  // resolveV2ReplyWithhold — strategy exceptions must fail closed on safety.
  const v2_withholds_reply = resolveV2ReplyWithhold({
    conversation_state,
    response_strategy,
  });
  const v2_should_queue_live = should_queue_live && !v2_withholds_reply;

  // When the authority gate fired, the negotiation strategy directive cannot
  // steer the outbound either — offer/counter templates are withheld together
  // with the lifecycle advancement.
  const authority_gate_applied = Boolean(transition?.authority_gate?.applied);

  // Offer Term Authority anchor. A monetary offer cannot be durably persisted
  // without an opportunity, and the opportunity is otherwise not resolved until
  // persistSellerTransitionArtifacts — which runs AFTER the send. Resolving it
  // here (read-only) lets the executor persist the offer BEFORE queueing the
  // message, so the amount the seller receives always has a durable record.
  let offer_opportunity_id = null;
  if (!writes_suppressed) {
    try {
      const { findExistingOpportunity } = await import(
        "@/lib/domain/seller-flow/persist-seller-transition.js"
      );
      const existing_opportunity = await findExistingOpportunity(supabase, {
        ownerId,
        propertyId,
        threadKey: threadKey || inboundFrom,
      });
      offer_opportunity_id = existing_opportunity?.id || null;
    } catch (opportunity_error) {
      runtimeDeps.warn("[OFFER_OPPORTUNITY_LOOKUP_FAILED]", {
        thread_key: threadKey || inboundFrom,
        error: opportunity_error?.message || "opportunity_lookup_failed",
      });
    }
  }

  // ── SELLER AUTOPILOT S1–S4 v2 plan (flag-only). Names ONE template use
  // case (+ approved fallbacks) or a review with a reason; the executor's
  // suppression / classifier-verdict / language / render / Offer Term
  // Authority / mode gates all still run. Never applied over the seller
  // authority or listing gates.
  let autopilot_v2_plan = null;
  let autopilot_v2_directives = null;
  let autopilot_v2_ask_now = null;
  let autopilot_v2_offer_authority = null;
  if (autopilot_v2_enabled) {
    try {
      const known_ask_raw =
        deal_state?.known_facts?.asking_price ??
        prior_negotiation_state?.current_asking_price ??
        prior_negotiation_state?.current_ask ??
        null;
      const known_ask = Number(
        known_ask_raw && typeof known_ask_raw === "object" ? known_ask_raw.value : known_ask_raw
      );
      autopilot_v2_ask_now = resolveV2AskingPriceThisTurn({
        committed_value: isCommittedAskingPrice(price_signal) ? price_signal.asking_price.value : null,
        classification,
        message,
        thread_language: autopilot_v2_context?.last_outbound_language || null,
      }).amount;
      autopilot_v2_offer_authority = resolveV2OfferAuthority({
        ade_snapshot: effective_ade_snapshot,
        spendability: valuation_spendability,
        property_metadata: negotiation_context_summary,
      });
      autopilot_v2_plan = planSellerAutopilotV2({
        classification,
        message: routing_message,
        conversation_context: autopilot_v2_context,
        stage_before: effective_stage_before,
        asking_price_this_turn: autopilot_v2_ask_now,
        known_asking_price: Number.isFinite(known_ask) && known_ask > 0 ? known_ask : null,
        offer_authority: autopilot_v2_offer_authority,
      });
      if (autopilot_v2_plan?.handled && (authority_gate_applied || transition?.listing_gate?.applied)) {
        autopilot_v2_plan = {
          ...autopilot_v2_plan,
          handled: false,
          action: "defer",
          reasoning_code: authority_gate_applied ? "v2_defer_authority_gate" : "v2_defer_listing_gate",
        };
      }
      autopilot_v2_directives = buildV2ExecutionDirectives(autopilot_v2_plan);
    } catch (plan_error) {
      runtimeDeps.warn("[SELLER_AUTOPILOT_V2_PLAN_FAILED]", {
        thread_key: threadKey || inboundFrom,
        error: plan_error?.message || "plan_failed",
      });
      autopilot_v2_plan = null;
      autopilot_v2_directives = null;
    }
  }

  // ── SELLER CONVERSATION MACHINE v3 (flags SELLER_CONVERSATION_V3 +
  // SELLER_AUTOPILOT_V2, default OFF). The checklist planner names the next
  // action for EVERY intent: an auto-reply (exact template preference) or an
  // automatic terminal (no reply, no review, no alert). Its directive replaces
  // the v2 one for this turn; the executor's suppression / language / render /
  // quote-log / mode gates all still run. Never applied over the seller
  // authority or listing gates.
  let conversation_v3 = null;
  if (autopilot_v2_enabled && isSellerConversationV3Active() && !authority_gate_applied && !transition?.listing_gate?.applied) {
    try {
      const known_facts_v3 = deal_state?.known_facts || {};
      const unit_info = resolveUnitCount({ property_metadata: negotiation_context_summary, ade_snapshot: effective_ade_snapshot });
      let mf_door_comps = [];
      const plan_input = {
        classification,
        message: routing_message,
        conversation_context: autopilot_v2_context,
        stage_before: effective_stage_before,
        known_facts: known_facts_v3,
        asking_price_this_turn: autopilot_v2_ask_now,
        v2_plan: autopilot_v2_plan,
        offer_authority: autopilot_v2_offer_authority,
        value_authority: resolveV3ValueAuthority({ ade_snapshot: effective_ade_snapshot }),
        property_metadata: negotiation_context_summary,
        ade_snapshot: effective_ade_snapshot,
        recent_outbound: [],
      };
      let plan = planSellerConversationV3(plan_input);
      // Multifamily per-door anchor: comps are read only when the checklist is
      // complete and the anchor is the next step (one bounded read).
      if (unit_info.multifamily && unit_info.units && plan?.mf_anchor?.reason === "v3_hold_mf_insufficient_door_comps" && !missingChecklist(plan.checklist).length) {
        const loaded = await loadMultifamilyDoorComps({ supabase, propertyId });
        mf_door_comps = loaded.comps || [];
        if (mf_door_comps.length) plan = planSellerConversationV3({ ...plan_input, mf_door_comps });
      }
      const applied = applySellerConversationV3(classification, plan);
      conversation_v3 = { plan, applied };
      if (applied.applied) classification = applied.classification;
    } catch (v3_error) {
      runtimeDeps.warn("[SELLER_CONVERSATION_V3_PLAN_FAILED]", {
        thread_key: threadKey || inboundFrom,
        error: v3_error?.message || "plan_failed",
      });
      conversation_v3 = null;
    }
  }
  const v3_applied = conversation_v3?.applied?.applied === true ? conversation_v3.applied : null;
  if (v3_applied) {
    // The v3 directive (or terminal: none) supersedes the v2 one for this turn.
    autopilot_v2_directives = v3_applied.strategyDirective
      ? { strategyDirective: v3_applied.strategyDirective, dealAuthorityPatch: v3_applied.dealAuthorityPatch }
      : null;
  }

  const execution = await runtimeDeps.executeInboundAutomationDecision({
    contextResolution: context_resolution,
    opportunityId: offer_opportunity_id,
    message,
    threadKey: threadKey || inboundFrom,
    propertyId,
    prospectId,
    ownerId,
    phoneId,
    classification,
    conversationBrain,
    latestThreadContext: context,
    context,
    inboundFrom,
    inboundTo,
    inboundEventId,
    inboundReceivedAt,
    enableQueueInsert: v2_should_queue_live,
    applySuppression,
    dryRun: dryRun || !v2_should_queue_live,
    // Compliance follows the caller's REAL write authority, not the reply
    // decision. `dryRun || !v2_should_queue_live` is true for every opt-out
    // (an opt-out never queues a reply), which silently disabled both the
    // durable suppression write and the pending-outbound cancellation.
    complianceDryRun: writes_suppressed,
    autoReplyMode: effective_auto_reply_mode,
    proofRun,
    scheduleDelaySeconds: inboundAutopilotDelaySeconds,
    timezoneOverride,
    contactWindowOverride,
    dealAuthority: autopilot_v2_directives?.dealAuthorityPatch
      ? { ...deal_authority, ...autopilot_v2_directives.dealAuthorityPatch }
      : deal_authority,
    channel,
    emailReplyImpl,
    channelSuppressionCheck,
    strategyDirective: v3_applied && !v3_applied.strategyDirective
      ? null // v3 terminal: no reply, no review (executor hook)
      : autopilot_v2_directives
      ? autopilot_v2_directives.strategyDirective
      : negotiation?.strategy_decision && !authority_gate_applied
        ? {
            strategy: negotiation.strategy_decision.strategy,
            reason_code: negotiation.strategy_decision.reason_code,
            template_use_case: negotiation.strategy_decision.template_use_case,
            allowed_template_use_cases: negotiation.strategy_decision.allowed_template_use_cases,
            review_required: negotiation.strategy_decision.review_required,
            review_reason: negotiation.strategy_decision.review_reason,
            // THE MACHINE COULD NOT SPEAK. The strategy decision carries its own
            // next_action ("send_message_now" for EXPECTATION_RESET), and the
            // executor at apply-inbound-automation-decision.js:2260 reads exactly
            // this key with exactly this vocabulary -- but it was never copied
            // out, so a resolved economic verdict could not authorize its own
            // send. On the Stockton thread the engine computed expectation_reset
            // with next_move=send_message_now and an expected spread of
            // -269,100 and what went out was a generic break-up clarifier.
            next_action: negotiation.strategy_decision.next_action,
            monetary_amount: authorized_amount,
          }
        : // Below the negotiation stage, a price wrapped in rejection language
          // ("too low, I want 300k") is a price OBJECTION — protected human
          // lane, never the silent fresh-price flow (audit misroute #5).
          resolvePriceObjectionDirective({
            classification,
            negotiation,
            stageAfter: transition?.stage_after ?? effective_stage_before,
          }),
    // Template authority for next-action selection. The directive applies under
    // EXACTLY the pre-existing condition (the lifecycle advanced, is not in
    // review, and is not a contactability change) — lateral intents such as
    // who_is_this and callback_requested never advance, so they keep
    // intent-profile conversational routing exactly as before. Within that
    // window the V2 response strategy chooses the use case, because it is the
    // only layer that reads known-vs-missing canonical facts; it falls back to
    // the lifecycle resolver's outstanding question. The S5+ negotiation
    // directive still wins above; suppression always wins below.
    //
    // When V2 withholds the reply the directive is dropped entirely rather
    // than falling back to the lifecycle template. The lifecycle resolver does
    // not read listing status, agent involvement or identity conflicts, so its
    // template can still be an offer reveal on a turn V2 has already ruled
    // unsafe to answer. Falling back would let the withheld turn name an
    // offer-bearing template downstream — the exact widening this layer is
    // forbidden to do.
    transitionDirective: autopilot_v2_directives ? null : resolveTransitionDirective({
      transition,
      v2_withholds_reply,
      response_strategy,
      turn_intent:
        intelligence_snapshot?.canonical_intent ||
        contract?.normalized_intent ||
        classification?.primary_intent ||
        null,
    }),
    effectiveStageBefore: transition?.stage_after ?? effective_stage_before,
    // Owner rule P0 2026-10-09: Stage 3 is always the asking price — the
    // executor must know whether we already hold it (canonical state).
    sellerAskingPriceKnown: conversation_state
      ? conversation_state?.acquisition?.asking_price?.resolution === "known"
      : null,
    // Owner rule 2026-10-10: S4 condition only when the condition is missing.
    sellerConditionKnown: conversation_state
      ? conversation_state?.acquisition?.property_condition?.resolution === "known"
      : null,
    supabaseClient: supabase,
    getSystemValue,
  });

  // v3 terminal (archive / nurture / wait): the webhook already projected the
  // thread from the RAW classification; re-project it through the canonical
  // writer with the v3 stamp so it rests in Dead / Follow-up / Cold — never
  // New Replies or Priority, no alert. Presentation fields only.
  const v3_stamp = v3_applied?.classification?.seller_conversation_v3 || null;
  if (v3_stamp?.action === "terminal" && v3_stamp.inbox_bucket && !writes_suppressed && !execution?.automation_decision?.should_suppress_contact) {
    try {
      const sync =
        runtimeDeps.syncClassifiedInboxThreadState ||
        (await import("@/lib/supabase/sms-engine.js")).syncClassifiedInboxThreadState;
      await sync(
        {
          thread_key: threadKey || inboundFrom,
          seller_phone: inboundFrom,
          our_number: inboundTo,
          master_owner_id: ownerId,
          prospect_id: prospectId,
          property_id: propertyId,
          classification: v3_applied.classification,
          decision_fields_deferred: true,
          messageEvent: {
            id: inboundEventId || null,
            provider_message_sid: providerMessageId || null,
            direction: "inbound",
            message_body: message,
            received_at: inboundReceivedAt || new Date().toISOString(),
            delivery_status: "received",
          },
        },
        { supabase },
      );
    } catch (v3_bucket_error) {
      runtimeDeps.warn("[SELLER_CONVERSATION_V3_BUCKET_SYNC_FAILED]", {
        thread_key: threadKey || inboundFrom,
        error: v3_bucket_error?.message || "bucket_sync_failed",
      });
    }
  }

  // v2 evidence log: every number put to a seller is recorded with the comps,
  // the offer version and the rule that produced it (also stamped on the
  // send_queue row via automation_decision_snapshot.seller_autopilot_v2).
  if (autopilot_v2_plan?.monetary && execution?.queued) {
    try {
      await runtimeDeps.emitAutomationEvent(
        {
          event_type: "SELLER_AUTOPILOT_V2_NUMBER_SENT",
          source: "seller_autopilot_v2",
          dedupe_key: `seller-autopilot-v2-number:${inboundEventId || providerMessageId || threadKey || inboundFrom}`,
          conversation_thread_id: clean(threadKey || inboundFrom) || null,
          payload: {
            property_id: propertyId || null,
            queue_row_id: execution.queue_row_id || execution.queue_item_id || null,
            template_id: clean(execution.selected_template?.template_id) || null,
            use_case: clean(execution.selected_template?.use_case) || null,
            amount: autopilot_v2_plan.monetary.amount,
            evidence: autopilot_v2_plan.monetary,
            asking_price: autopilot_v2_plan.asking_price ?? null,
            plan_version: autopilot_v2_plan.version,
            reasoning_code: autopilot_v2_plan.reasoning_code,
          },
        },
        supabase ? { supabaseClient: supabase } : {}
      );
    } catch (emit_error) {
      runtimeDeps.warn("[SELLER_AUTOPILOT_V2_NUMBER_LOG_FAILED]", {
        thread_key: threadKey || inboundFrom,
        error: emit_error?.message || "number_log_failed",
      });
    }
  }

  let follow_up_result = {
    ok: true,
    skipped: true,
    reason: "not_attempted",
  };

  // FOLLOW-UP LIFECYCLE (owner P0 2026-10-17): while system_control.followup_execution_mode = live every
  // follow-up is a durable intent (domain/followups/followup-lifecycle.js) and inbox_thread_state.follow_up_at
  // is its projection — this flow never writes the date itself (W1), and a deal-nurture transition whose
  // follow-up the deferred scheduler skipped because an immediate reply was queued gets its intent (W2).
  let followup_lifecycle_live = false;
  if (systemFollowupEnabled) {
    try {
      followup_lifecycle_live = await (runtimeDeps.followUpLifecycleLive || followUpLifecycleLive)({ supabase });
    } catch {
      followup_lifecycle_live = false;
    }
  }

  if (systemFollowupEnabled) {
    const raw_follow_up_intent =
      contract.ownership_probe_transition
        ? "not_interested"
        : intelligence_snapshot?.canonical_intent || contract.normalized_intent;
    // blind-eval SCONV-06: "Not right now, maybe next year" (need_time) is the owner's 30-day
    // nurture; the scheduler has no need_time rule (no_followup_rule_for_intent:need_time), so the
    // turn silently got NO follow-up. It is scheduled as the approved 30-day nurture.
    const follow_up_intent = raw_follow_up_intent === "need_time" ? "not_interested" : raw_follow_up_intent;
    // blind-eval v2 MUL-14: a reply that answers several properties clause by clause ("X is my rental,
    // I'd sell that one. Y is where I live, not selling") nurtures the property they will NOT sell — never
    // the one they want to sell (that conversation continues)
    let follow_up_property_id = propertyId;
    let follow_up_blocked_by_clause = false;
    if (follow_up_intent === "not_interested" && (threadKey || inboundFrom) && inboundEventId) {
      try {
        const att = await attributeOwnershipAnswer({ supabaseClient: supabase, thread_key: threadKey || inboundFrom, property_id: propertyId, source_message_id: inboundEventId, inbound_body: message });
        const clauses = att?.clauses || [];
        if (clauses.length) {
          const notSelling = clauses.find((c) => c.interest === "not_interested");
          if (notSelling) follow_up_property_id = notSelling.property;
          else follow_up_blocked_by_clause = clauses.some((c) => c.interest === "interested");
        }
      } catch {
        // unreadable thread: the inbound's own property (historical behaviour)
      }
    }

    // RC 8.5.15 (decline-followup-policy.js): an S1 ownership denial, an S2
    // "No" and a "No" to "can we check back?" never schedule a follow-up,
    // whatever any upstream overlay recommended.
    const decline_no_followup = suppressesAutomaticFollowup(classification) || follow_up_blocked_by_clause;
    const should_schedule_followup = !decline_no_followup && Boolean(
      contract.ownership_probe_transition ||
        (!execution?.queued &&
          (canonical_decision?.next_action === "schedule_later_followup" ||
            canonical_decision?.next_action === "do_not_reply"))
    );

    if (should_schedule_followup && execution_allowed && !writes_suppressed) {
      try {
        follow_up_result = channel === "email" && typeof emailFollowUpImpl === "function"
          ? await emailFollowUpImpl({
              intent: follow_up_intent,
              follow_up_at: canonical_decision?.follow_up_at || null,
              master_owner_id: ownerId,
              property_id: follow_up_property_id,
              is_suppressed: Boolean(canonical_decision?.should_suppress_contact),
              inbound_event_id: inboundEventId,
            })
          : await runtimeDeps.scheduleFollowUp(follow_up_intent, threadKey || inboundFrom, {
          is_suppressed: Boolean(canonical_decision?.should_suppress_contact),
          source: "seller_inbound_orchestrator",
          inbound_message_event_id: inboundEventId,
          master_owner_id: ownerId,
          property_id: follow_up_property_id,
          classification_confidence: classification?.confidence ?? null,
          // Render context for the deferred nurture (name / address / sticky
          // sender / reply language / agent): the scheduler resolves what is
          // not given here from the thread's own history.
          inbound_to: inboundTo || null,
          reply_text: typeof message === "string" ? message : null,
        }, supabase);
      } catch (followup_error) {
        runtimeDeps.warn("[SELLER_INBOUND_FOLLOWUP_FAILED]", {
          thread_key: threadKey,
          intent: follow_up_intent,
          error: followup_error?.message || "followup_failed",
        });
        follow_up_result = {
          ok: false,
          skipped: true,
          reason: followup_error?.message || "followup_failed",
        };
      }
    } else if (contract.ownership_probe_transition) {
      follow_up_result = {
        ok: true,
        skipped: writes_suppressed || !execution_allowed,
        shadow_only: writes_suppressed || !execution_allowed,
        followup_created: false,
        scheduled_for: contract.ownership_probe_transition.follow_up_at,
        reason: "s1_ownership_probe_followup_scheduled",
      };
    } else if (should_schedule_followup && writes_suppressed) {
      follow_up_result = {
        ok: true,
        skipped: false,
        shadow_only: true,
        followup_created: false,
        scheduled_for: canonical_decision?.follow_up_at || null,
        reason: "followup_preview_writes_suppressed",
      };
    }

    // W2 (P0 2026-10-17): a deal-nurture transition (NEED_TIME 30D, TENANT_OCCUPIED 21D, LISTED 45D,
    // NOT_INTERESTED 30D) whose deferred follow-up was skipped because an immediate reply was queued used
    // to leave only a bare follow_up_at (e.g. 7ff5b635, 31 days overdue). In lifecycle mode it becomes an
    // intent, pinned to the transition's own due date; an unmapped kind is a documented non-executable.
    const transition_follow_up = transition?.follow_up || null;
    if (
      followup_lifecycle_live &&
      !should_schedule_followup &&
      !decline_no_followup &&
      transition_follow_up?.create === true &&
      clean(transition_follow_up.due_at) &&
      execution_allowed &&
      !writes_suppressed &&
      channel !== "email"
    ) {
      const transition_intent = transitionNurtureFollowUpIntent(transition);
      try {
        follow_up_result = transition_intent
          ? await runtimeDeps.scheduleFollowUp(transition_intent, threadKey || inboundFrom, {
              is_suppressed: Boolean(canonical_decision?.should_suppress_contact),
              source: "seller_inbound_orchestrator:transition_nurture",
              inbound_message_event_id: inboundEventId,
              master_owner_id: ownerId,
              property_id: propertyId,
              scheduled_for_at: transition_follow_up.due_at,
              inbound_to: inboundTo || null,
              reply_text: typeof message === "string" ? message : null,
            }, supabase)
          : await recordNonExecutableFollowUp({
              thread_key: threadKey || inboundFrom, property_id: propertyId, master_owner_id: ownerId,
              kind: "transition_nurture", intent: clean(transition?.reasoning_code) || "transition_nurture",
              due_at: transition_follow_up.due_at, writer: "seller_inbound_orchestrator:transition_nurture",
              cause: inboundEventId || null, reason: `transition_nurture_kind_unmapped:${clean(transition?.reasoning_code) || "unknown"}`,
            }, { supabase });
      } catch (transition_followup_error) {
        follow_up_result = { ok: false, skipped: true, reason: transition_followup_error?.message || "transition_followup_failed" };
      }
    }
  }

  const decision = buildSellerFlowDecision({
    contract,
    intelligence,
    automation_decision: execution?.automation_decision || canonical_decision,
    execution,
    follow_up: follow_up_result,
    stage_before: effective_stage_before,
    auto_reply_mode: effective_auto_reply_mode,
    execution_allowed,
    selected_participant_id: prospectId,
    selected_sender_number: inboundTo,
    transition,
    follow_up_lifecycle: followup_lifecycle_live,
  });

  let universal_state_patch = null;
  let agent_owned = null;
  if (!skipUniversalStatePatch && supabase && (threadKey || inboundFrom)) {
    const patch = decisionToUniversalLeadStatePatch(decision);
    if (contract.ownership_probe_transition) {
      patch.lifecycle_stage = "offer_interest";
      patch.operational_status = contract.ownership_probe_transition.operational_status || "scheduled";
      patch.lead_temperature = contract.ownership_probe_transition.lead_temperature || "cold";
      patch.disposition = contract.ownership_probe_transition.disposition || "not_interested";
      // W1: in lifecycle mode follow_up_at is the intent projection, never written here
      if (!followup_lifecycle_live) patch.follow_up_at = contract.ownership_probe_transition.follow_up_at || null;
    }

    // Latest-intent precedence: a superseding re-engagement reopens the
    // conversation in the same authoritative patch that every other state
    // consumer reads — never as a separate subsystem's opinion.
    const precedence = execution?.automation_decision?.latest_intent_precedence;
    if (precedence?.supersedes_prior_state === true && precedence.state_patch) {
      patch.disposition = precedence.state_patch.disposition;
      patch.operational_status = precedence.state_patch.operational_status;
      patch.lead_temperature = precedence.state_patch.lead_temperature;
      // Only a true reopen advances the lifecycle. A reversal (decline over a
      // prior positive) supersedes disposition/status/temperature but must
      // never move a not_interested lead forward to an interest stage.
      if (
        precedence.state_patch.reopen_conversation === true &&
        (!patch.lifecycle_stage || patch.lifecycle_stage === "ownership_confirmation")
      ) {
        patch.lifecycle_stage = "offer_interest";
      }
    }

    // Staleness invariant (chronology, not confidence): a message that predates
    // the newest recorded inbound must never (re)open active automation over the
    // newer state, no matter how confident the classifier is about it. The base
    // transition resolver is chronology-agnostic and sets active_communication
    // purely on sentiment+confidence, so we downgrade it here — the one seam
    // where the base patch and the chronology verdict coexist. Downgrade only
    // (active -> review); suppression/opt-out and forward progress untouched.
    if (
      precedence?.message_is_stale === true &&
      patch.operational_status === "active_communication"
    ) {
      patch.operational_status = "needs_review";
      patch.next_action = NEXT_ACTIONS.HUMAN_REVIEW;
    }

    // AGENT-OWNED THREAD (founder 2026-12-20, offer pipeline): the agent's stage / status / disposition stand; only
    // contact protections (and presentation flags) are written; the engine's inference is recorded separately.
    if (supabase?.rpc) {
      try {
        const holder = await runtimeDeps.readAgentHolder(supabase, threadKey || inboundFrom);
        // only a KNOWN holding agent; never for hostile / legal, stop-like or suppression-candidate inbounds (review 2026-12-20)
        const keepReview = mustKeepHumanReview({ intent: classification?.primary_intent || contract?.normalized_intent || null, automation_decision: execution?.automation_decision || canonical_decision || null });
        if (holder?.held && holder.agent_id && !keepReview) {
          const { write, inference } = splitAgentOwnedStatePatch(patch);
          agent_owned = { agent_id: holder.agent_id, withheld_fields: Object.keys(inference) };
          for (const k of Object.keys(patch)) delete patch[k];
          Object.assign(patch, write);
          if (Object.keys(inference).length && !writes_suppressed) {
            const rows = engineInferenceEvents({ threadKey: threadKey || inboundFrom, propertyId, inference, agentId: holder.agent_id || null,
              messageEventId: inboundEventId || providerMessageId || null, reason: decision.reasoning_code || "agent_owned_thread" });
            const r = await supabase.from("universal_lead_state_events").insert(rows);
            if (r?.error) runtimeDeps.warn("[SELLER_INBOUND_ENGINE_INFERENCE_FAILED]", { thread_key: threadKey, error: r.error?.message || "insert_failed" });
          }
        }
      } catch (holder_error) {
        runtimeDeps.warn("[SELLER_INBOUND_AGENT_HOLDER_FAILED]", { thread_key: threadKey, error: holder_error?.message || "holder_failed" });
      }
    }

    if (Object.keys(patch).length > 0) {
      try {
        universal_state_patch = await runtimeDeps.patchUniversalLeadState({
          threadKey: threadKey || inboundFrom,
          patch,
          supabase,
          dryRun: writes_suppressed,
          meta: {
            change_source: STATE_SOURCE_CODES.AUTOPILOT,
            source_view: "seller_inbound_orchestrator",
            reason: decision.reasoning_code || decision.immediate_next_action,
            executed_next_action: Boolean(execution?.queued),
            message_event_id: inboundEventId || providerMessageId || null,
            automation_authority: effective_auto_reply_mode,
            classifier_version: `${CLASSIFY_VERSION}:${classification?.source || "heuristic"}`,
            extractor_version: transition?.facts_patch?.extractor_version || null,
            resolver_version: transition?.resolver_version || null,
            transition_reason: transition?.reasoning_code || null,
            prospect_id: prospectId || null,
            // The resolver can only reach S7+ when persisted contract/
            // disposition/closing state fed it — cite that evidence so the
            // registry validator admits the operational-stage advancement.
            authority_evidence:
              transition && Number(transition.stage_after_number) >= 7
                ? { type: "persisted_deal_state", source: "loadSellerDealState" }
                : null,
            // Server-derived suppression evidence, keyed off the classified
            // INTENT and never off the contactability value — so a stage
            // transition still cannot manufacture a suppression claim. Returns
            // null for every intent outside the durable set and for any inbound
            // that cannot cite the message event that produced it, in which
            // case the writer's gate correctly rejects the binding fields.
            //
            // Without this the gate strips do_not_text writes from the inbound
            // path: a hostile_or_legal or wrong_person suppression is dropped
            // and we keep texting. (The opt-out lane never depended on this —
            // `opted_out` is self-evidencing.)
            //
            // NOT the unrelated shadow-telemetry key of the same name further
            // down this file; these two must never be wired together.
            suppression_evidence: buildInboundSuppressionEvidence({
              intent: classification?.primary_intent || null,
              source_event_id: inboundEventId || providerMessageId || null,
              rule_version: `${CLASSIFY_VERSION}:${classification?.source || "heuristic"}`,
              matched_phrase: classification?.matched_phrase || null,
            }),
            temperature_reason_codes: temperature_signal?.reason_codes || null,
            temperature_reason: (temperature_signal?.reason_codes || []).join(",") || null,
            metadata: decision.reasoning_code
              ? { reasoning_code: decision.reasoning_code, next_action: decision.next_action }
              : {},
          },
        });
        // A blocked patch returns without throwing; unchecked it silently
        // drops lifecycle/status/temperature updates for this turn.
        if (universal_state_patch?.blocked === true || universal_state_patch?.ok === false) {
          runtimeDeps.warn("[SELLER_INBOUND_UNIVERSAL_STATE_BLOCKED]", {
            thread_key: threadKey,
            reason: universal_state_patch?.reason || "state_patch_blocked",
            blocked_fields: universal_state_patch?.blocked_fields || null,
            message_event_id: inboundEventId || providerMessageId || null,
          });
        }
      } catch (state_error) {
        runtimeDeps.warn("[SELLER_INBOUND_UNIVERSAL_STATE_FAILED]", {
          thread_key: threadKey,
          error: state_error?.message || "universal_state_failed",
        });
      }
    }
  }

  // Deal-record persistence: asking-price facts, full negotiation state (§2),
  // canonical ADE snapshot, monotonic stage advancement, §16 workflow events.
  let deal_persistence = null;
  if (transition && supabase) {
    const offer_use_cases = new Set([
      "initial_offer",
      "conditional_offer",
      "counter_offer",
      "final_offer",
      "offer_reveal_cash",
    ]);
    const queued_use_case = clean(execution?.selected_template?.use_case) || null;
    const offer_execution = execution?.queued
      ? {
          queued: true,
          amount:
            authorized_amount != null && queued_use_case && offer_use_cases.has(queued_use_case)
              ? authorized_amount
              : null,
          template_use_case: queued_use_case,
          queue_row_id: execution?.queue_row_id || null,
        }
      : null;

    deal_persistence = await persistSellerTransitionArtifacts({
      transition,
      threadKey: threadKey || inboundFrom,
      propertyId,
      ownerId,
      intent: contract.normalized_intent,
      inboundEventId,
      dryRun: writes_suppressed,
      supabaseClient: supabase,
      priceSignal: price_signal,
      strategyDecision: negotiation?.strategy_decision || null,
      zone: negotiation?.zone || null,
      engineDecision: stage_engine_decision,
      offerExecution: offer_execution,
      compAnchor: negotiation?.comp_anchor || null,
      classificationConfidence: classification?.confidence ?? null,
      adeSnapshotPrecomputed: fresh_ade_snapshot,
    });
  }

  // IC8 H1 (observation only): one seller_turn journal row per turn. Synchronous,
  // never awaited, never throws; a no-op unless both IC8 logging gates are on.
  observeSellerTurn({ inboundEventId, threadKey: threadKey || inboundFrom, propertyId, ownerId, writesSuppressed: writes_suppressed, orchestration: { transition, negotiation, next_best_action, response_strategy, execution, decision, classification, deal_persistence } });

  const dispatch_side_effects = !skipNotifications && !writes_suppressed;
  if (dispatch_side_effects) {
    await emitSellerNotifications({
      decision,
      contract,
      propertyId,
      threadKey: threadKey || inboundFrom,
      messageBody: message,
      providerMessageId,
    });
    await emitWorkflowStudioEvents({
      decision,
      propertyId,
      prospectId,
      ownerId,
      threadKey: threadKey || inboundFrom,
      inboundEventId,
      supabaseClient: supabase,
      studioContext: buildWorkflowStudioContext({
        decision,
        classification,
        factExtraction: fact_extraction,
        execution,
        followUp: follow_up_result,
        followupCancellation: followup_cancellation,
        contract,
        temperatureSignal: temperature_signal,
        languageResolution: execution?.language_resolution || null,
        autoReplyMode: effective_auto_reply_mode,
      }),
    });
  }

  const execution_view = normalizeSellerInboundExecutionView({
    execution,
    follow_up: follow_up_result,
    canonical_decision,
    decision,
    contract,
    writes_suppressed,
  });

  const aligned_intelligence_snapshot = alignIntelligenceSnapshotExecutionView(
    intelligence_snapshot,
    execution_view
  );

  const seller_stage_reply = alignSellerStageReply(
    {
      ...(intelligence?.seller_stage_reply || {}),
      ...(execution_view.execution?.seller_stage_reply || {}),
      intelligence_snapshot: aligned_intelligence_snapshot,
      automation_decision:
        execution_view.execution?.automation_decision || canonical_decision,
      seller_flow_decision: decision,
    },
    execution_view
  );

  runtimeDeps.info("[SELLER_INBOUND_ORCHESTRATED]", {
    thread_key: threadKey || inboundFrom,
    inbound_event_id: inboundEventId,
    normalized_intent: contract.normalized_intent,
    stage_before: decision.stage_before,
    stage_after: decision.stage_after,
    execution_mode: decision.execution_mode,
    queued: Boolean(execution_view.queued),
    queue_row_created: Boolean(execution_view.queue_row_created),
    followup_scheduled: Boolean(execution_view.followup_scheduled),
    followup_created: Boolean(execution_view.followup_created),
    effective_action: execution_view.effective_action,
    block_reason: decision.block_reason,
  });

  // ── Acquisition Brain shadow evaluation (read-only) ────────────────────
  // Never enqueues, never sends, never mutates stages. Legacy path remains
  // transport-authoritative. Failures must not break inbound processing.
  let acquisition_brain_shadow = null;
  let acquisition_brain_shadow_fact_state = null;
  let acquisition_brain_shadow_burst = null;
  let acquisition_brain_shadow_followup_cancel = null;
  let acquisition_brain_shadow_seller_intelligence = null;
  let acquisition_brain_shadow_authority = null;
  try {
    const {
      evaluateAcquisitionBrainShadow,
      emitAcquisitionBrainShadowDecision,
    } = await import("@/lib/domain/acquisition-brain/shadow-inbound-decision.js");
    const {
      loadPriorShadowFacts,
      evaluateShadowWithFactState,
      emitShadowFactStateEvents,
    } = await import("@/lib/domain/acquisition-brain/shadow-fact-state.js");
    const {
      evaluateAndEmitShadowBurst,
      resolveShadowTimezone,
    } = await import("@/lib/domain/acquisition-brain/shadow-burst-timing.js");

    const thread_for_shadow = threadKey || inboundFrom;
    let prior_facts = [];
    if (cancellation_client_available && thread_for_shadow) {
      try {
        const prior = await loadPriorShadowFacts({
          thread_key: thread_for_shadow,
          supabase,
        });
        prior_facts = prior.facts || [];
      } catch {
        prior_facts = [];
      }
    }

    const legacy_snapshot = {
      stage_before: decision.stage_before || null,
      stage_after: decision.stage_after || null,
      effective_action: execution_view.effective_action || null,
      use_case:
        seller_stage_reply?.plan?.selected_use_case ||
        seller_stage_reply?.plan?.use_case ||
        decision?.required_template_use_case ||
        decision?.route_hint ||
        null,
      selected_template_id:
        seller_stage_reply?.plan?.selected_template_id ||
        execution?.selected_template_id ||
        null,
      timing_policy: seller_stage_reply?.plan?.timing_policy || null,
    };

    acquisition_brain_shadow_fact_state = evaluateShadowWithFactState({
      facts_before: prior_facts,
      message,
      classification,
      message_event_id: inboundEventId || providerMessageId,
      thread_key: thread_for_shadow,
      stage_before: decision.stage_before || stageBefore || null,
      classifier_version: CLASSIFY_VERSION,
      legacy_decision: legacy_snapshot,
    });

    acquisition_brain_shadow = evaluateAcquisitionBrainShadow({
      classification,
      fact_extraction: fact_extraction || null,
      message,
      current_stage: decision.stage_before || stageBefore || null,
      thread_key: thread_for_shadow,
      inbound_event_id: inboundEventId,
      message_event_id: inboundEventId || providerMessageId,
      classification_version: CLASSIFY_VERSION,
      inbound_timestamp: new Date().toISOString(),
      legacy_decision: legacy_snapshot,
    });

    // Burst plan after fact-state + NBA (shadow only; fail-open)
    try {
      const inbound_ts =
        inboundReceivedAt ||
        context?.inbound_received_at ||
        context?.received_at ||
        new Date().toISOString();
      const tz_from_override = timezoneOverride || contactWindowOverride?.timezone || null;
      const tz_merged = resolveShadowTimezone({
        property_timezone:
          tz_from_override ||
          context?.summary?.timezone ||
          context?.summary?.market_timezone ||
          context?.property?.timezone ||
          null,
        campaign_timezone: context?.summary?.campaign_timezone || null,
        sender_timezone: context?.summary?.sender_timezone || null,
        thread_timezone: context?.summary?.thread_timezone || null,
      });
      acquisition_brain_shadow_burst = await evaluateAndEmitShadowBurst({
        thread_key: thread_for_shadow,
        current_message: {
          id: inboundEventId || providerMessageId,
          message,
          classification,
          timestamp: inbound_ts,
        },
        facts_before: prior_facts,
        now: new Date(),
        timezone_context: tz_merged,
        supabase: cancellation_client_available ? supabase : null,
        emitAutomationEvent:
          !writes_suppressed && cancellation_client_available
            ? runtimeDeps.emitAutomationEvent
            : null,
        emit: !writes_suppressed && cancellation_client_available,
      });
    } catch (burst_error) {
      runtimeDeps.warn("[ACQUISITION_BRAIN_SHADOW_BURST_FAILED]", {
        thread_key: threadKey || inboundFrom,
        inbound_event_id: inboundEventId,
        error: burst_error?.message || "burst_failed",
      });
    }

    // Shadow follow-up cancellation on inbound (observability only)
    try {
      const {
        evaluateAndEmitShadowFollowupCancellations,
        CANCELLATION_REASONS,
      } = await import("@/lib/domain/acquisition-brain/shadow-followup-planner.js");
      const intent = String(classification?.primary_intent || "").toLowerCase();
      let cancel_reason = CANCELLATION_REASONS.INBOUND_REPLY_RECEIVED;
      if (intent === "opt_out") cancel_reason = CANCELLATION_REASONS.OPT_OUT;
      else if (intent === "wrong_number") cancel_reason = CANCELLATION_REASONS.WRONG_NUMBER;
      else if (intent === "never_owned") cancel_reason = CANCELLATION_REASONS.NEVER_OWNED;
      else if (intent === "sold_property" || intent === "ownership_denied") {
        cancel_reason =
          intent === "sold_property"
            ? CANCELLATION_REASONS.SOLD_PROPERTY
            : CANCELLATION_REASONS.OWNERSHIP_DENIED;
      }
      if (!writes_suppressed && cancellation_client_available) {
        acquisition_brain_shadow_followup_cancel =
          await evaluateAndEmitShadowFollowupCancellations({
            thread_key: thread_for_shadow,
            reason: cancel_reason,
            source_event_id: inboundEventId || providerMessageId,
            source_timestamp: inboundReceivedAt || new Date().toISOString(),
            supabase,
            emitAutomationEvent: runtimeDeps.emitAutomationEvent,
            emit: true,
            load_active: true,
          });
      }
    } catch {
      /* fail open */
    }

    if (!writes_suppressed && cancellation_client_available) {
      await emitShadowFactStateEvents(acquisition_brain_shadow_fact_state, {
        emitAutomationEvent: runtimeDeps.emitAutomationEvent,
        supabase,
      });
      await emitAcquisitionBrainShadowDecision(acquisition_brain_shadow, {
        emitAutomationEvent: runtimeDeps.emitAutomationEvent,
        supabase,
      });
    }

    // Seller Intelligence shadow profile (observability only; fail-open)
    try {
      const {
        buildSellerIntelligenceProfile,
        emitShadowSellerIntelligence,
      } = await import(
        "@/lib/domain/acquisition-brain/shadow-seller-intelligence.js"
      );
      const as_of =
        inboundReceivedAt ||
        context?.inbound_received_at ||
        new Date().toISOString();
      const intel_messages = [
        {
          id: inboundEventId || providerMessageId,
          message,
          timestamp: as_of,
          language: classification?.language || null,
          direction: "inbound",
        },
      ];
      acquisition_brain_shadow_seller_intelligence = buildSellerIntelligenceProfile({
        thread_key: thread_for_shadow,
        facts_after: acquisition_brain_shadow_fact_state?.fact_state?.facts_after || prior_facts,
        messages: intel_messages,
        fact_state_ref: acquisition_brain_shadow_fact_state?.fact_event?.dedupe_key || null,
        decision_ref: acquisition_brain_shadow?.event?.dedupe_key || null,
        burst_ref: acquisition_brain_shadow_burst?.event?.dedupe_key || null,
        followup_ref:
          acquisition_brain_shadow_followup_cancel?.cancellations?.[0]?.event?.dedupe_key ||
          null,
        current_stage: decision.stage_before || stageBefore || null,
        burst_events: acquisition_brain_shadow_burst?.plan
          ? [{ burst_id: acquisition_brain_shadow_burst.plan.burst_id }]
          : [],
        as_of,
      });
      if (
        !writes_suppressed &&
        cancellation_client_available &&
        acquisition_brain_shadow_seller_intelligence?.ok
      ) {
        await emitShadowSellerIntelligence(
          acquisition_brain_shadow_seller_intelligence,
          {
            emitAutomationEvent: runtimeDeps.emitAutomationEvent,
            supabase,
          }
        );
      }
    } catch (intel_error) {
      runtimeDeps.warn("[ACQUISITION_BRAIN_SHADOW_INTEL_FAILED]", {
        thread_key: threadKey || inboundFrom,
        inbound_event_id: inboundEventId,
        error: intel_error?.message || "intel_failed",
      });
    }

    // Authority gate telemetry only (default internal_shadow; never enqueue)
    try {
      const {
        evaluateShadowAuthorityDecision,
        emitShadowAuthorityDecision,
        resolveAcquisitionBrainMode,
        DEFAULT_ACQUISITION_BRAIN_MODE,
      } = await import("@/lib/domain/acquisition-brain/authority-gate.js");
      const mode_res = await resolveAcquisitionBrainMode({
        explicit_mode: DEFAULT_ACQUISITION_BRAIN_MODE,
      });
      const plan = acquisition_brain_shadow_burst?.plan || null;
      const mid = inboundEventId || providerMessageId;
      acquisition_brain_shadow_authority = evaluateShadowAuthorityDecision({
        mode: mode_res.mode,
        thread_key: thread_for_shadow,
        is_internal_canary: Boolean(
          queue_permission?.reason?.includes?.("internal") ||
            String(thread_for_shadow || "").includes("16128072000")
        ),
        is_public_seller: !String(thread_for_shadow || "").includes("16128072000"),
        canonical_thread_resolution_status: thread_for_shadow?.startsWith?.("+")
          ? "resolved"
          : "unresolved",
        archived_alias: false,
        resolved_inbound_identity: thread_for_shadow,
        lifecycle_stage: decision.stage_before || stageBefore || null,
        primary_intent: classification?.primary_intent || null,
        language: classification?.language || null,
        inbound_event_ids: mid ? [mid] : [],
        opt_out: classification?.primary_intent === "opt_out",
        wrong_number: classification?.primary_intent === "wrong_number",
        material_conflict: Boolean(
          acquisition_brain_shadow_fact_state?.fact_state?.material_conflicts?.length
        ),
        human_review_required: Boolean(
          acquisition_brain_shadow_fact_state?.fact_state?.human_review_required
        ),
        brain_plan_ok: Boolean(plan),
        template_evidence: {
          template_id:
            seller_stage_reply?.plan?.selected_template_id ||
            execution?.selected_template_id ||
            null,
          template_version: "unknown",
          use_case:
            seller_stage_reply?.plan?.selected_use_case ||
            seller_stage_reply?.plan?.use_case ||
            null,
          active: Boolean(seller_stage_reply?.plan?.selected_template_id),
          language: classification?.language || "English",
          placeholder_validation: false,
          prohibited_term_validation: false,
          resolved_at: new Date().toISOString(),
        },
        suppression_evidence: {
          clear: true,
          canonical_thread: thread_for_shadow,
          lookup_source: "shadow_telemetry_default",
          checked_at: new Date().toISOString(),
          policy_version: "v0",
          error_state: null,
        },
        contact_window_evidence: {
          timezone: timezoneOverride || "America/Chicago",
          timezone_source: timezoneOverride ? "override" : "operational_fallback",
          final_planned_send_at: plan?.final_planned_send_at || null,
          allowed: plan?.timing_policy !== "deferred_contact_window",
          deferred: plan?.timing_policy === "deferred_contact_window",
          next_eligible_at: plan?.next_eligible_at || null,
          policy_version: "v1",
        },
        burst_evidence: plan
          ? {
              burst_id: plan.burst_id,
              burst_content_hash: plan.burst_content_hash,
              status: plan.plan_status || plan.burst_status,
              plan_status: plan.plan_status,
              superseded: false,
              planner_version: plan.planner_version,
            }
          : null,
        nba_evidence: {
          action:
            acquisition_brain_shadow_fact_state?.fact_state?.proposed_next_best_action ||
            acquisition_brain_shadow?.brain?.nba ||
            null,
          reason: "shadow_telemetry",
          lifecycle_stage: decision.stage_before || stageBefore || null,
        },
        health_evidence: {
          emergency_stop: false,
          queue_healthy: true,
          provider_healthy: true,
          observability_healthy: true,
          checked_at: new Date().toISOString(),
          as_of: new Date().toISOString(),
        },
      });
      if (
        !writes_suppressed &&
        cancellation_client_available &&
        acquisition_brain_shadow_authority?.ok
      ) {
        await emitShadowAuthorityDecision(acquisition_brain_shadow_authority, {
          emitAutomationEvent: runtimeDeps.emitAutomationEvent,
          supabase,
        });
      }
    } catch (auth_error) {
      runtimeDeps.warn("[ACQUISITION_BRAIN_SHADOW_AUTHORITY_FAILED]", {
        thread_key: threadKey || inboundFrom,
        inbound_event_id: inboundEventId,
        error: auth_error?.message || "authority_shadow_failed",
      });
    }
  } catch (shadow_error) {
    runtimeDeps.warn("[ACQUISITION_BRAIN_SHADOW_FAILED]", {
      thread_key: threadKey || inboundFrom,
      inbound_event_id: inboundEventId,
      error: shadow_error?.message || "shadow_failed",
    });
  }

  const intelligence_message_event_patch =
    buildIntelligenceMessageEventPatch(intelligence_snapshot);

  const side_effects = summarizeSellerInboundSideEffects(
    {
      decision,
      intelligence_message_event_patch,
      universal_state_patch,
    },
    {
      writes_suppressed,
      notifications_dispatched: dispatch_side_effects,
      universal_state_dispatched:
        !skipUniversalStatePatch && Boolean(universal_state_patch) && !writes_suppressed,
    }
  );

  let seller_automation_execution = null;
  if (supabase && clean(threadKey || inboundFrom)) {
    try {
      const { recordSellerInboundExecutionTimeline } = await import(
        "@/lib/domain/seller-automation/seller-automation-execution-service.js"
      );
      seller_automation_execution = await recordSellerInboundExecutionTimeline({
        supabaseClient: supabase,
        threadKey: threadKey || inboundFrom,
        propertyId,
        participantId: prospectId || ownerId,
        inboundEventId,
        decision,
        contract,
        execution: execution_view.execution,
        followUp: execution_view.follow_up,
      });
    } catch (timeline_error) {
      runtimeDeps.warn("[SELLER_AUTOMATION_TIMELINE_FAILED]", {
        thread_key: threadKey,
        inbound_event_id: inboundEventId,
        error: timeline_error?.message || "timeline_failed",
      });
    }
  }

  return {
    ok: true,
    classification,
    contract,
    fact_extraction,
    ...(autopilot_v2_enabled
      ? { seller_autopilot_v2: { overlay: autopilot_v2_overlay, plan: autopilot_v2_plan } }
      : {}),
    intelligence,
    intelligence_snapshot: aligned_intelligence_snapshot,
    execution: execution_view.execution,
    follow_up: execution_view.follow_up,
    followup_cancellation,
    email_cancellation,
    channel,
    decision,
    seller_stage_reply,
    universal_state_patch,
    agent_owned,
    side_effects,
    auto_reply_mode: effective_auto_reply_mode,
    execution_allowed,
    automation_hold: automation_hold.held ? { hold_ids: automation_hold.hold_ids || [], fail_closed: automation_hold.fail_closed === true } : null,
    queue_permission,
    intelligence_message_event_patch,
    proof_run: Boolean(proofRun),
    writes_suppressed,
    queued: execution_view.queued,
    followup_scheduled: execution_view.followup_scheduled,
    queue_row_created: execution_view.queue_row_created,
    followup_created: execution_view.followup_created,
    effective_action: execution_view.effective_action,
    idempotent: {
      duplicate_suppressed: Boolean(execution?.duplicate_suppressed),
      queue_row_id: execution?.queue_row_id || null,
    },
    seller_automation_execution,
    transition,
    // Auto Reply Intelligence V2 canonical decision chain (deterministic).
    conversation_state,
    next_best_action,
    response_strategy,
    authority_state,
    deal_persistence,
    acquisition_brain_shadow,
    acquisition_brain_shadow_fact_state,
    acquisition_brain_shadow_burst,
    acquisition_brain_shadow_followup_cancel,
    acquisition_brain_shadow_seller_intelligence,
    acquisition_brain_shadow_authority,
  };
}

export default processSellerInboundMessage;