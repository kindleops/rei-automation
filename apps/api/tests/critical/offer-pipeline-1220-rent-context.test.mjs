/**
 * Offer pipeline 2026-12-20 (founder directive, Ronald): an AGNTEI agent asked
 * "What does it bring in altogether each month?" (send_queue.message_type
 * agent_text), the seller answered "3700", and LeadCommand recorded
 * asking_price_provided: agent_text mapped to no use case, the body fallback
 * missed the wording, so the bare number had no question and became a price.
 *
 * Pinned here: the agent's question is the last question (use_case metadata
 * first, the body second), a bare amount answering a rent / income question is
 * the monthly rent (a property fact + a rent fact, never a price), and every
 * price reading the fix must not touch still holds.
 */
import "../helpers/critical-test-environment.mjs";
import test from "node:test";
import assert from "node:assert/strict";

import {
  buildConversationContext,
  mapMessageTypeToUseCase,
  deriveUseCaseFromBody,
  agentTextUseCaseOf,
  AGENT_TEXT_NO_BINDING,
} from "@/lib/domain/classification/build-conversation-context.js";
import { describeLastQuestion, LAST_QUESTION_KIND } from "@/lib/domain/classification/last-question.js";
import { bareRentAnswerAmount } from "@/lib/domain/classification/factual-commitment.js";
import { resolveCanonicalAskingPrice } from "@/lib/domain/seller-flow/canonical-asking-price.js";
import { extractSellerFacts, extractionToResolverFacts } from "@/lib/domain/seller-flow/extract-seller-facts.js";
import { classify } from "@/lib/domain/classification/classify.js";

const THREAD = "+16125550100";
const RONALD_Q = "Thanks Ronald. What does it bring in altogether each month?";
const SENT = "2026-12-17T18:00:00.000Z";
const DELIVERED = "2026-12-17T18:00:05.000Z";
const INBOUND = "2026-12-17T18:10:00.000Z";

function supabaseWith({ outbound = [], inbound = [] } = {}) {
  const make = (rows) => {
    const b = { select: () => b, eq: () => b, in: () => b, not: () => b, lte: () => b, gt: () => b, lt: () => b, order: () => b, limit: async () => ({ data: rows, error: null }) };
    return b;
  };
  return { from: (t) => make(t === "message_events" ? inbound : t === "send_queue" ? outbound : []) };
}
const agentRow = (body, metadata = {}) => ({ id: "q-1", message_type: "agent_text", message_body: body, metadata, sent_at: SENT, delivered_at: DELIVERED, queue_status: "delivered" });
const contextFor = (row) => buildConversationContext({ thread_key: THREAD, inbound_received_at: INBOUND, supabase: supabaseWith({ outbound: [row] }) });

test("Ronald's exact exchange: the agent's question is the last question and \"3700\" is the monthly rent, never an asking price", async () => {
  for (const row of [agentRow(RONALD_Q), agentRow(RONALD_Q, { agent_text: { use_case: "rent_check" } }), agentRow("Got it.", { agent_text: { use_case: "rent_check" } })]) {
    const ctx = await contextFor(row);
    assert.ok(ctx, "an agent text must resolve to a context");
    assert.equal(ctx.last_outbound_use_case, "rent_check");
    assert.equal(ctx.last_outbound_question_type, "rent");
    const r = await classify("3700", null, { conversation_context: ctx, heuristicOnly: true });
    assert.notEqual(r.primary_intent, "asking_price_provided");
    assert.equal(r.primary_intent, "condition_disclosed");
    assert.ok(r.matched_rule_ids.includes("ctx_bare_amount_answers_rent_question"));
    assert.equal(r.price_parse.semantic_role, "rent");
    assert.equal(r.price_parse.qualifies_as_seller_asking_price, false);
    assert.equal(r.price_parse.rent_answer.monthly_amount, 3700);
  }
  // the canonical money path (process-seller-inbound's ONE slot) reads the body we sent: no price, a rent answer
  const signal = resolveCanonicalAskingPrice("3700", { lastOutboundBody: RONALD_Q });
  assert.equal(signal.asking_price, null);
  assert.equal(signal.commitment_reason, "number_answers_a_rent_question");
  assert.equal(signal.needs_clarification, false);
  assert.equal(signal.rent_answer.monthly_amount, 3700);
  // …and the fact extraction records $3,700/mo as the seller's monthly gross rent (the audit: never recorded)
  const ex = extractSellerFacts({ message: "3700", priceSignal: signal });
  assert.equal(ex.facts.asking_price, undefined);
  assert.equal(ex.facts.rents.value.monthly_gross_rent, 3700);
  assert.match(String(extractionToResolverFacts(ex).rents_summary || ""), /3700\/mo/);
});

test("without the fix's question, the same bare number stays the price reading it always was", async () => {
  const r = await classify("3700", null, { heuristicOnly: true });
  assert.equal(r.primary_intent, "asking_price_provided");
  const priceRow = { ...agentRow("Do you have a number in mind for it?"), message_type: "agent_text" };
  const ctx = await contextFor(priceRow);
  assert.equal(ctx.last_outbound_use_case, "asking_price");
  const r2 = await classify("250k", null, { conversation_context: ctx, heuristicOnly: true });
  assert.equal(r2.primary_intent, "asking_price_provided");
  assert.notEqual((await classify("3700", null, { conversation_context: ctx, heuristicOnly: true })).primary_intent, "condition_disclosed");
});

test("rent / income questions, EN + ES: each names the rent question; price / mortgage / size questions do not", () => {
  const rent = [
    RONALD_Q,
    "What does it bring in each month?",
    "How much does it rent for?",
    "What are the current monthly rents?",
    "What's the total rent across both units?",
    "How much do the tenants pay?",
    "What's the rental income on it?",
    "Is the gross income around 4k a month?",
    "What do the units bring in?",
    "¿Cuánto le deja al mes?",
    "¿Cuánto pagan de renta los inquilinos?",
    "¿Cuál es el ingreso mensual de la propiedad?",
    "¿Cuánto es el alquiler?",
  ];
  for (const q of rent) {
    assert.equal(describeLastQuestion(q).kind, LAST_QUESTION_KIND.RENT_OR_INCOME, q);
    assert.equal(deriveUseCaseFromBody(q), "rent_check", q);
  }
  const not = [
    ["Do you have a price in mind?", "asking_price"],
    ["How much do you pay on the mortgage each month?", null],
    ["How many square feet is it?", null],
    ["Would you take $240k?", null],
    ["Rent is not something we need. Is the roof in good shape?", "condition_check"],
  ];
  for (const [q, uc] of not) {
    assert.notEqual(describeLastQuestion(q).kind, LAST_QUESTION_KIND.RENT_OR_INCOME, q);
    if (uc) assert.equal(deriveUseCaseFromBody(q), uc, q);
  }
  assert.equal(describeLastQuestion("Would you take $240k?").kind, LAST_QUESTION_KIND.OFFER_AMOUNT_IN_THOUSANDS);
});

test("bare rent answers EN + ES: amounts, hedges, cadence and totals; a sentence with its own words is not bare", () => {
  const cases = [["3700", 3700], ["$3,700", 3700], ["3,700.00", 3700], ["about 3700", 3700], ["3700 a month", 3700], ["3700/mo", 3700], ["$3700 total", 3700],
    ["3.7k", 3700], ["4k", 4000], ["3700 altogether", 3700], ["unos 3700 al mes", 3700], ["3700 dólares al mes", 3700], ["3700 en total", 3700], ["2400.", 2400]];
  for (const [m, n] of cases) assert.equal(bareRentAnswerAmount(m), n, m);
  for (const m of ["3700 but I'd sell for 300k", "I want 3700", "no idea", "50", "1200 and 1350", "2026"]) assert.equal(bareRentAnswerAmount(m), m === "2026" ? 2026 : null, m);
});

test("agent_text use_case metadata: the declared question binds; offer / counter bind nothing; qualification lets the body decide", async () => {
  assert.equal(mapMessageTypeToUseCase("agent_text", { metadata: { agent_text: { use_case: "rent_check" } } }), "rent_check");
  assert.equal(mapMessageTypeToUseCase("agent_text", { metadata: { agent_text: { use_case: "occupancy_check" } } }), "occupancy_check");
  assert.equal(mapMessageTypeToUseCase("agent_text", { metadata: { agent_text: { use_case: "qualification" } } }), null);
  assert.equal(mapMessageTypeToUseCase("agent_text", {}), null);
  assert.equal(agentTextUseCaseOf({ agent_text: { use_case: "offer" } }), AGENT_TEXT_NO_BINDING);
  assert.equal(agentTextUseCaseOf({ agent_text: { use_case: "counter" } }), AGENT_TEXT_NO_BINDING);
  // an offer text whose body also reads as an interest question never turns a "No" into the S2 decline
  assert.equal(await contextFor(agentRow("Would you consider an offer of $150,000 for it?", { agent_text: { use_case: "offer" } })), null);
  // qualification: the body names the question
  const q = await contextFor(agentRow(RONALD_Q, { agent_text: { use_case: "qualification" } }));
  assert.equal(q.last_outbound_use_case, "rent_check");
  assert.equal(q.last_outbound_use_case_source, "derived_from_body");
  // the existing message types are unchanged
  assert.equal(mapMessageTypeToUseCase("ownership_check"), "ownership_check");
  assert.equal(mapMessageTypeToUseCase("mf_rents"), "rent_check");
});

// ── independent review 2026-12-20 (REQUEST CHANGES) ──────────────────────────────────────────────────────────────
import { questionOfOutbound } from "@/lib/domain/classification/build-conversation-context.js";

test("review: rent binds only when rent / income is the ONLY question; a price + rent question keeps the price reading", async () => {
  const combined = [
    "Do you have a price in mind? And what does it rent for each month?",
    "What would you take for it, and what does it rent for?",
    "What's your asking price and the monthly rent?",
  ];
  for (const q of combined) {
    assert.notEqual(describeLastQuestion(q).kind, LAST_QUESTION_KIND.RENT_OR_INCOME, q);
    for (const reply of ["75000", "95k", "about 60k"]) {
      const s = resolveCanonicalAskingPrice(reply, { lastOutboundBody: q });
      assert.equal(s.rent_answer, undefined, `${q} -> ${reply}`);
      assert.notEqual(s.commitment_reason, "number_answers_a_rent_question", `${q} -> ${reply}`);
    }
    const ctx = await contextFor(agentRow(q));
    if (ctx) {
      const r = await classify("75000", null, { conversation_context: ctx, heuristicOnly: true });
      assert.ok(!r.matched_rule_ids.includes("ctx_bare_amount_answers_rent_question"), q);
    }
  }
});

test("review: terms / note / carry / payment / walk-away wording is not a rent question", () => {
  for (const q of ["What would you need per month if we did terms?", "How much would you need monthly to carry the note?", "What monthly payment would work for you?",
    "What's your walk-away number each month?", "How much do you pay on the mortgage each month?", "¿Cuánto necesitaría al mes si hacemos financiamiento?"]) {
    assert.notEqual(describeLastQuestion(q).kind, LAST_QUESTION_KIND.RENT_OR_INCOME, q);
    assert.notEqual(deriveUseCaseFromBody(q), "rent_check", q);
  }
});

test("review: the bare-rent band is a month's rent (≤ $25k, k-shorthand included)", () => {
  for (const [m, n] of [["95k", null], ["about 60k", null], ["75000", null], ["25,000", 25000], ["4k", 4000], ["3700", 3700]]) assert.equal(bareRentAnswerAmount(m), n, m);
  for (const reply of ["95k", "about 60k", "75000"]) assert.equal(resolveCanonicalAskingPrice(reply, { lastOutboundBody: RONALD_Q }).rent_answer, undefined, reply);
});

test("review: ownership and asking-price questions stay ahead of rent", () => {
  assert.equal(deriveUseCaseFromBody("Do you still own 123 Main St? Are the tenants paying on time?"), "ownership_check");
  assert.equal(deriveUseCaseFromBody("Do you have a price in mind? What does it bring in each month?"), "asking_price");
});

test("review: a declared offer / counter text never binds the seller's number as rent (the 90k counter)", async () => {
  const offer = agentRow("We could do $85,000 cash. What does it bring in each month?", { agent_text: { use_case: "offer" } });
  assert.notEqual(questionOfOutbound(offer).kind, LAST_QUESTION_KIND.RENT_OR_INCOME);
  const s = resolveCanonicalAskingPrice("90k", { lastQuestion: questionOfOutbound(offer) });
  assert.equal(s.rent_answer, undefined);
  assert.equal(await contextFor(offer), null);
  const r = await classify("90k", null, { heuristicOnly: true });
  assert.notEqual(r.primary_intent, "condition_disclosed");
  // any other declared question likewise never becomes rent; a declared rent_check always does
  assert.notEqual(questionOfOutbound(agentRow(RONALD_Q, { agent_text: { use_case: "occupancy_check" } })).kind, LAST_QUESTION_KIND.RENT_OR_INCOME);
  assert.equal(questionOfOutbound(agentRow("Got it.", { agent_text: { use_case: "rent_check" } })).kind, LAST_QUESTION_KIND.RENT_OR_INCOME);
  assert.equal(questionOfOutbound(agentRow(RONALD_Q, { agent_text: { use_case: "qualification" } })).kind, LAST_QUESTION_KIND.RENT_OR_INCOME);
});
