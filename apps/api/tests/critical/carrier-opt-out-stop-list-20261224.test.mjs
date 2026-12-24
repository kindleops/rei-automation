/**
 * A carrier opt-out (TextGrid 21610) reaches the stop list.
 *
 * From 2026-09-09 to 2026-12-24 the carrier refused 257 sends because the
 * recipient had opted out. The attempt ledger recorded it; the queue runner
 * dropped the code, so the row said only "rejected, no SID" and the number was
 * never put on the stop list (241 numbers, 1 listed).
 */
import "../helpers/critical-test-environment.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { noSidErrorFrom } from "@/lib/domain/queue/process-send-queue.js";
import { classifyTextGridProviderError } from "@/lib/domain/messaging/textgrid-provider-error-classifier.js";
import { finalizeSendQueueFailure, isPhoneSuppressedFor21610 } from "@/lib/supabase/sms-engine.js";

const TO = "+16025550123";
const FROM = "+13235550188";
const OTHER_SENDER = "+14695550177";

/** What the seam returned for the 2026-12-24 Dallas refusal. */
const OPTED_OUT = {
  ok: false,
  reason: "recipient_opted_out",
  delivery_possibility: "definitely_not_sent",
  http_status: 400,
  provider_error_code: "21610",
  transport_phase: "response_received",
};

const ROW = {
  id: "row-1",
  queue_status: "sending",
  retry_count: 0,
  max_retries: 3,
  from_phone_number: FROM,
  to_phone_number: TO,
  message_body: "Hi there",
  metadata: {},
};

/** The stop list, with the real unique key: phone + sender, nulls equal. */
function stopList(rows = [], { refuse = null } = {}) {
  return {
    rows,
    from(table) {
      const filters = [];
      const query = {
        select: () => query,
        eq: (k, v) => (filters.push((r) => r[k] === v), query),
        is: (k, v) => (filters.push((r) => (r[k] ?? null) === v), query),
        in: () => query,
        or: () => query,
        ilike: () => query,
        order: () => query,
        limit: () => query,
        maybeSingle: () => query,
        then: (done, fail) =>
          Promise.resolve({
            data: table === "sms_suppression_list" ? rows.filter((r) => filters.every((f) => f(r))) : [],
            count: 0,
            error: null,
          }).then(done, fail),
        upsert: async (row) => {
          assert.equal(table, "sms_suppression_list");
          if (refuse) return { data: null, error: { message: refuse } };
          const same = rows.find(
            (r) => r.phone_e164 === row.phone_e164 && (r.sender_phone_e164 ?? null) === (row.sender_phone_e164 ?? null)
          );
          if (same) Object.assign(same, row);
          else rows.push({ id: `s${rows.length + 1}`, ...row });
          return { data: null, error: null };
        },
      };
      return query;
    },
  };
}

async function finalize(dispatch, supabase = stopList()) {
  const captured = [];
  await finalizeSendQueueFailure(ROW, "lock", noSidErrorFrom(dispatch), {
    supabase,
    updateSendQueueRowWithLock: async (id, lock, payload) => (captured.push(payload), { ...ROW, ...payload }),
  });
  return { payload: captured[0], rows: supabase.rows, supabase };
}

test("the carrier's opt-out puts the person on the stop list and ends the row", async () => {
  const { payload, rows } = await finalize(OPTED_OUT);
  assert.equal(payload.queue_status, "failed");
  assert.equal(payload.next_retry_at, null);
  assert.match(payload.failed_reason, /21610/);
  assert.equal(payload.metadata.failure_bucket, "provider_blacklist_pair");
  assert.equal(payload.metadata.provider_error.non_retryable_reason, "textgrid_21610_blacklist");
  assert.equal(payload.metadata.carrier_opt_out_recorded, true);
  assert.deepEqual(rows.map((r) => r.sender_phone_e164).sort(), [FROM, null].sort());
  for (const row of rows) {
    assert.equal(row.phone_e164, TO);
    assert.equal(row.is_active, true);
    assert.match(row.suppression_reason, /21610/);
  }
});

test("another of our numbers cannot text them either", async () => {
  const { supabase } = await finalize(OPTED_OUT);
  for (const from_phone_number of [FROM, OTHER_SENDER]) {
    const gate = await isPhoneSuppressedFor21610({ to_phone_number: TO, from_phone_number }, { supabase });
    assert.equal(gate.suppressed, true, from_phone_number);
  }
});

test("the seller's own recorded stop keeps its type and reason", async () => {
  const own = {
    id: "own", phone_e164: TO, sender_phone_e164: null, is_active: true,
    suppression_type: "opt_out", suppression_reason: "opt_out", source: "inbound_opt_out",
  };
  const { rows } = await finalize(OPTED_OUT, stopList([{ ...own }]));
  assert.deepEqual(rows.find((r) => r.id === "own"), own);
  assert.equal(rows.length, 2);
});

test("a refused stop-list write is reported, never counted as done", async () => {
  const { payload, rows } = await finalize(OPTED_OUT, stopList([], { refuse: "permission denied" }));
  assert.equal(rows.length, 0);
  assert.equal(payload.metadata.carrier_opt_out_recorded, false);
  assert.equal(payload.queue_status, "failed");
});

test("every other refusal keeps its classification and lists nobody", async () => {
  const cases = [
    [{ ...OPTED_OUT, provider_error_code: null }, "SEND REJECTED BY PROVIDER - NO SID"],
    [{ ...OPTED_OUT, provider_error_code: "21211" }, "SEND REJECTED BY PROVIDER - NO SID"],
    [{ ...OPTED_OUT, provider_error_code: "21606", delivery_possibility: "may_have_been_sent" }, "SEND FAILED - NO SID"],
    [{ ...OPTED_OUT, delivery_possibility: "may_have_been_sent" }, "SEND FAILED - NO SID"],
    [{ ...OPTED_OUT, reason: "local_refusal_before_request" }, "SEND REFUSED BEFORE REQUEST"],
  ];
  for (const [dispatch, message] of cases) {
    const error = noSidErrorFrom(dispatch);
    assert.equal(error.message, message);
    assert.equal(error.provider_code, undefined);
    assert.notEqual(classifyTextGridProviderError(error, {}).failure_class, "recipient_opted_out");
    const { rows, payload } = await finalize(dispatch);
    assert.deepEqual(rows, []);
    assert.equal("carrier_opt_out_recorded" in payload.metadata, false);
  }
});
