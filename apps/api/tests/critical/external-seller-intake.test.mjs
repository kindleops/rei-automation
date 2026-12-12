import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  ingestExternalSellerIntake,
  normalizeExternalSellerIntake,
} from '@/lib/domain/acquisition/external-seller-intake-service.js';
import { handleExternalSellerIntakeRequest } from '@/app/api/internal/acquisition/intake/route.js';

const NOW = new Date('2026-08-31T15:00:00.000Z');

function input(overrides = {}) {
  return {
    schema_version: 'pco-intake/v1',
    idempotency_key: 'pco-test-key-0001',
    source_application: 'prominent_cash_offer',
    source_channel: 'web_seller_intake',
    source: {
      canonical_path: '/sell-your-house/',
      landing_path: '/sell-your-house/',
      referrer: 'https://example.test/',
      utm_source: 'test',
      utm_campaign: 'synthetic',
    },
    seller: {
      name: 'Synthetic Seller',
      phone: '(512) 555-0123',
      email: 'synthetic@example.test',
    },
    property: {
      address: '123 Main St, Austin, TX 78701',
      context: {
        property_type: 'Single-family home',
        condition: 'Needs updates',
        situation: 'Exploring my options',
        timeline: 'Within the next few months',
        note: 'Synthetic test fixture only',
      },
    },
    consent: {
      contact_requested: true,
      captured_at: NOW.toISOString(),
      policy_version: 'pco-intake/v1',
    },
    client: { submitted_at: NOW.toISOString(), user_agent_class: 'test' },
    ...overrides,
  };
}

function request(body, headers = {}) {
  return {
    headers: new Headers({ 'content-length': String(JSON.stringify(body).length), ...headers }),
    json: async () => body,
  };
}

test('normalizes PCO seller, property, attribution, and consent without writing', () => {
  const normalized = normalizeExternalSellerIntake(input(), { now: NOW });
  assert.equal(normalized.ok, true);
  assert.equal(normalized.intake.seller_phone, '+15125550123');
  assert.equal(normalized.intake.seller_email, 'synthetic@example.test');
  assert.equal(normalized.intake.seller_first_name, 'Synthetic');
  assert.equal(normalized.intake.seller_last_name, 'Seller');
  assert.equal(normalized.intake.attribution.utm_campaign, 'synthetic');
  assert.equal(normalized.intake.consent.contact_requested, true);
  assert.match(normalized.intake.payload_hash, /^[a-f0-9]{64}$/);
});

test('canonical service performs exactly one authenticated RPC handoff and preserves resolved property identity', async () => {
  const calls = [];
  const result = await ingestExternalSellerIntake(input(), {
    now: NOW,
    resolveProperty: async () => ({ status: 'RESOLVED', property_id: 'property-test-1', reason: 'unique_structured_match' }),
    supabase: {
      rpc: async (name, params) => {
        calls.push({ name, params });
        return { data: { ok: true, submission_id: 'submission-test-1', lead_id: 'lead-test-1', matched_existing: false }, error: null };
      },
    },
  });
  assert.deepEqual(result, { ok: true, submission_id: 'submission-test-1', lead_id: 'lead-test-1', matched_existing: false });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'ingest_external_seller_intake');
  assert.equal(calls[0].params.p_property_id, 'property-test-1');
  assert.equal(calls[0].params.p_seller_phone, '+15125550123');
  assert.equal(calls[0].params.p_attribution.utm_source, 'test');
  assert.equal(calls[0].params.p_consent.contact_requested, true);
});

test('same-key concurrent handoffs return the durable RPC result and do not add a browser-side writer', async () => {
  let calls = 0;
  const durable = { ok: true, submission_id: 'submission-race-1', lead_id: 'lead-race-1', matched_existing: false };
  const supabase = {
    rpc: async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 2));
      return { data: durable, error: null };
    },
  };
  const [first, second] = await Promise.all([
    ingestExternalSellerIntake(input(), { now: NOW, resolveProperty: async () => ({ status: 'NOT_FOUND' }), supabase }),
    ingestExternalSellerIntake(input(), { now: NOW, resolveProperty: async () => ({ status: 'NOT_FOUND' }), supabase }),
  ]);
  assert.deepEqual(first, durable);
  assert.deepEqual(second, durable);
  assert.equal(calls, 2, 'the application may retry, but the database RPC owns same-key serialization');
});

test('public intake route rejects unauthorized requests and returns only safe identifiers on success', async () => {
  const body = input();
  const unauthorized = await handleExternalSellerIntakeRequest(request(body, { 'x-prominent-intake-secret': 'wrong' }), {
    expectedSecret: 'test-secret',
    logger: { warn() {}, error() {}, info() {} },
  });
  assert.equal(unauthorized.status, 401);

  const accepted = await handleExternalSellerIntakeRequest(request(body, { 'x-prominent-intake-secret': 'test-secret' }), {
    expectedSecret: 'test-secret',
    generateCorrelationId: () => 'request-1',
    ingestExternalSellerIntake: async () => ({ ok: true, submission_id: 'submission-1', lead_id: 'lead-1', matched_existing: false }),
    logger: { warn() {}, error() {}, info() {} },
  });
  assert.equal(accepted.status, 200);
  const payload = await accepted.json();
  assert.deepEqual(payload, {
    ok: true,
    submission_id: 'submission-1',
    lead_id: 'lead-1',
    matched_existing: false,
    idempotent_replay: false,
    thread_created: false,
    communication_queued: false,
    message_sent: false,
  });
  assert.equal('seller_phone' in payload, false);
  assert.equal('seller_email' in payload, false);
});

test('public intake route rejects malformed/invalid/oversized payloads before persistence', async () => {
  const deps = {
    expectedSecret: 'test-secret',
    logger: { warn() {}, error() {}, info() {} },
    ingestExternalSellerIntake: async () => {
      throw new Error('must not write');
    },
  };
  const headers = { 'x-prominent-intake-secret': 'test-secret' };

  const invalid = await handleExternalSellerIntakeRequest(request({ ...input(), consent: {} }, headers), deps);
  assert.equal(invalid.status, 422);

  const malformed = await handleExternalSellerIntakeRequest({
    headers: new Headers(headers),
    json: async () => { throw new SyntaxError('bad json'); },
  }, deps);
  assert.equal(malformed.status, 400);

  const oversized = await handleExternalSellerIntakeRequest({
    headers: new Headers(headers),
    json: async () => ({ ...input(), seller: { ...input().seller, name: 'x'.repeat(40_000) } }),
  }, deps);
  assert.equal(oversized.status, 413);
});

test('public intake route maps canonical persistence failure to honest 503', async () => {
  const response = await handleExternalSellerIntakeRequest(request(input(), {
    'x-prominent-intake-secret': 'test-secret',
  }), {
    expectedSecret: 'test-secret',
    ingestExternalSellerIntake: async () => ({ ok: false, failure_code: 'external_intake_persistence_failed' }),
    logger: { warn() {}, error() {}, info() {} },
  });
  assert.equal(response.status, 503);
  const payload = await response.json();
  assert.equal(payload.ok, false);
  assert.equal(payload.error, 'intake_unavailable');
});

test('intake schema (as applied, 20260908082307) and its correction keep idempotency atomic and write no outbound queue or message', () => {
  // The schema was applied out of band; the production-shaped fixture carries it verbatim.
  const applied = fs.readFileSync(new URL('../../../../scripts/db/fixtures/external_seller_intake_live_baseline.sql', import.meta.url), 'utf8');
  const fix = fs.readFileSync(new URL('../../../../supabase/migrations/PROPOSED_20261210090000_external_seller_intake_thread_columns.sql', import.meta.url), 'utf8');
  const code = (sql) => sql.split('\n').filter((l) => !/^\s*--/.test(l)).join('\n');
  for (const migration of [code(applied), code(fix)]) {
    assert.match(migration, /pg_advisory_xact_lock/);
    assert.match(migration, /automation_state, automation_status/);
    assert.match(migration, /primary_property_id = p_property_id/);
    assert.match(migration, /source_application, source_channel/);
    assert.match(migration, /contact_requested/);
    assert.match(migration, /'needs_review', 'active', 'new', 'not_queued',\s+'not_enrolled', 'normal', 'inactive'/);
    assert.doesNotMatch(migration, /INSERT INTO public\.(send_queue|message_events|email_queue)/i);
    assert.doesNotMatch(migration, /acquisition_contacts/);
    assert.doesNotMatch(migration, /SECURITY DEFINER/i);
  }
  assert.match(applied, /UNIQUE \(source_application, idempotency_key\)/);
  // production's inbox_thread_state has no manual_review, needs_review or unread_count column
  const fn = fix.slice(fix.indexOf('CREATE OR REPLACE FUNCTION'));
  assert.doesNotMatch(fn, /manual_review|needs_review,\s|unread_count/);
});

test('worker forwards PROMINENT_INTAKE_SHARED_SECRET by name, conditionally, and routes the intake path without the session gate', async () => {
  const path = await import('node:path');
  const repo = path.resolve(import.meta.dirname, '../../../..');
  const worker = fs.readFileSync(path.join(repo, 'infra/cloudflare/worker/index.ts'), 'utf8');
  // forwarded from the Worker's own env, only when it holds the secret, never as a literal
  assert.match(worker, /\.\.\.\(env\.PROMINENT_INTAKE_SHARED_SECRET\s*\?\s*\{ PROMINENT_INTAKE_SHARED_SECRET: env\.PROMINENT_INTAKE_SHARED_SECRET \}\s*:\s*\{\}\)/);
  assert.match(worker, /PROMINENT_INTAKE_SHARED_SECRET\?: string;/);
  assert.doesNotMatch(worker, /PROMINENT_INTAKE_SHARED_SECRET\s*[:=]\s*["'`]/, 'no value in source');
  // the forward sits inside the explicit envVars allowlist, not a spread of env
  const envVars = worker.slice(worker.indexOf('this.envVars = {'), worker.indexOf('interface Env'));
  assert.ok(envVars.includes('PROMINENT_INTAKE_SHARED_SECRET'), 'forward is inside the envVars allowlist');
  assert.doesNotMatch(envVars, /\.\.\.env\b(?!\.)/, 'env is never spread wholesale');
  // the intake path is not a browser path, so the worker neither strips its header nor demands a session
  const prefixes = /const BROWSER_API_PREFIXES = \[([^\]]+)\]/.exec(worker)[1];
  assert.ok(!prefixes.includes('/api/internal/acquisition'), 'intake is not behind the operator session gate');
  assert.ok(!prefixes.includes('"/api/internal/"'), 'no prefix swallows every internal route');
});

test('consent keeps the scope evidence: marketing_opt_in is false unless true, disclosures are kept', () => {
  const base = input();
  const withScope = normalizeExternalSellerIntake({
    ...base,
    consent: { ...base.consent, marketing_opt_in: false, disclosures: [{ key: 'intake-contact', scope: 'transactional', version: '2026-10-21', control: 'submit', accepted: true }] },
  }, { now: NOW });
  assert.equal(withScope.ok, true);
  assert.equal(withScope.intake.consent.marketing_opt_in, false);
  assert.deepEqual(withScope.intake.consent.disclosures, [{ key: 'intake-contact', scope: 'transactional', version: '2026-10-21', accepted: true }]);
  const absent = normalizeExternalSellerIntake({ ...base, consent: { ...base.consent, marketing_opt_in: 'yes' } }, { now: NOW });
  assert.equal(absent.intake.consent.marketing_opt_in, false, 'only a literal true is opt-in');
  assert.deepEqual(absent.intake.consent.disclosures, []);
});

// Review of PR #128 (2026-12-12): the findings below each get a test.

test('route bounds the original body bytes, not the re-serialized JSON (whitespace padding, no Content-Length)', async () => {
  const deps = {
    expectedSecret: 'test-secret',
    logger: { warn() {}, error() {}, info() {} },
    ingestExternalSellerIntake: async () => ({ ok: true, submission_id: 's-1', lead_id: 'l-1', matched_existing: false }),
  };
  const padded = new Request('https://intake.test/api/internal/acquisition/intake', {
    method: 'POST',
    headers: { 'x-prominent-intake-secret': 'test-secret', 'content-type': 'application/json' },
    body: JSON.stringify(input()) + ' '.repeat(40_000),
  });
  assert.equal(padded.headers.get('content-length'), null, 'no Content-Length to reject early');
  const tooLarge = await handleExternalSellerIntakeRequest(padded, deps);
  assert.equal(tooLarge.status, 413);

  const normal = new Request('https://intake.test/api/internal/acquisition/intake', {
    method: 'POST',
    headers: { 'x-prominent-intake-secret': 'test-secret', 'content-type': 'application/json' },
    body: JSON.stringify(input()),
  });
  assert.equal((await handleExternalSellerIntakeRequest(normal, deps)).status, 200);

  const broken = new Request('https://intake.test/api/internal/acquisition/intake', {
    method: 'POST',
    headers: { 'x-prominent-intake-secret': 'test-secret' },
    body: '{"not json',
  });
  assert.equal((await handleExternalSellerIntakeRequest(broken, deps)).status, 400);

  // A body stream that fails mid-read is answered with 400, not a rejected handler.
  const failing = new Request('https://intake.test/api/internal/acquisition/intake', {
    method: 'POST',
    headers: { 'x-prominent-intake-secret': 'test-secret', 'content-type': 'application/json' },
    body: new ReadableStream({
      pull(controller) { controller.error(new Error('client aborted')); },
    }),
    duplex: 'half',
  });
  const failed = await handleExternalSellerIntakeRequest(failing, {
    ...deps,
    ingestExternalSellerIntake: async () => { throw new Error('must not write'); },
  });
  assert.equal(failed.status, 400);
});

test('object-valued text fields fail validation (422 path) instead of throwing', async () => {
  const base = input();
  const odd = normalizeExternalSellerIntake({ ...base, seller: { ...base.seller, name: { toString: null }, phone: { toString: null } } }, { now: NOW });
  assert.equal(odd.ok, false);
  assert.ok(odd.errors.includes('invalid_seller_name'));
  assert.ok(odd.errors.includes('invalid_seller_phone'));
  const response = await handleExternalSellerIntakeRequest(request({ ...base, seller: { ...base.seller, name: { toString: null } } }, { 'x-prominent-intake-secret': 'test-secret' }), {
    expectedSecret: 'test-secret',
    logger: { warn() {}, error() {}, info() {} },
    ingestExternalSellerIntake: async () => { throw new Error('must not write'); },
  });
  assert.equal(response.status, 422);

  // Optional fields: present but malformed is rejected, not dropped; absent or null stays valid.
  const badEmail = normalizeExternalSellerIntake({ ...base, seller: { ...base.seller, email: { address: 'x@example.test' } } }, { now: NOW });
  assert.equal(badEmail.ok, false);
  assert.deepEqual(badEmail.errors, ['invalid_seller_email']);
  const badContext = normalizeExternalSellerIntake({ ...base, property: { ...base.property, context: { situation: ['probate'] } } }, { now: NOW });
  assert.equal(badContext.ok, false);
  assert.deepEqual(badContext.errors, ['invalid_property_context']);
  const noEmail = normalizeExternalSellerIntake({ ...base, seller: { ...base.seller, email: null } }, { now: NOW });
  assert.equal(noEmail.ok, true);
  const emailResponse = await handleExternalSellerIntakeRequest(request({ ...base, seller: { ...base.seller, email: ['x@example.test'] } }, { 'x-prominent-intake-secret': 'test-secret' }), {
    expectedSecret: 'test-secret',
    logger: { warn() {}, error() {}, info() {} },
    ingestExternalSellerIntake: async () => { throw new Error('must not write'); },
  });
  assert.equal(emailResponse.status, 422);
});

test('seller phone must be E.164 after normalization; formatted 10-digit US numbers still pass', () => {
  const base = input();
  for (const phone of ['+1234567890123456', '0044 20 7946 0000 1234', '12345']) {
    const r = normalizeExternalSellerIntake({ ...base, seller: { ...base.seller, phone } }, { now: NOW });
    assert.equal(r.ok, false, phone);
    assert.ok(r.errors.includes('invalid_seller_phone'), phone);
  }
  for (const [phone, expected] of [['(512) 555-0123', '+15125550123'], ['512.555.0123', '+15125550123'], ['+1 416 555 0123', '+14165550123']]) {
    const r = normalizeExternalSellerIntake({ ...base, seller: { ...base.seller, phone } }, { now: NOW });
    assert.equal(r.ok, true, phone);
    assert.equal(r.intake.seller_phone, expected);
  }
});

test('a receipt time generated for a request without client.submitted_at stays out of the idempotency hash', () => {
  const base = input();
  const { client, ...noClientTime } = base;
  const first = normalizeExternalSellerIntake({ ...noClientTime, client: { user_agent_class: 'test' } }, { now: NOW });
  const retry = normalizeExternalSellerIntake({ ...noClientTime, client: { user_agent_class: 'test' } }, { now: new Date(NOW.getTime() + 60_000) });
  assert.equal(first.ok, true);
  assert.equal(first.intake.payload_hash, retry.intake.payload_hash, 'an identical retry is a replay, not a 409');
  assert.notEqual(first.intake.client_metadata.submitted_at, retry.intake.client_metadata.submitted_at, 'the receipt time is still stored');
  // a supplied time is part of the hash, so a changed one is a different payload
  const supplied = normalizeExternalSellerIntake(base, { now: NOW });
  const changed = normalizeExternalSellerIntake({ ...base, client: { ...base.client, submitted_at: '2026-08-31T15:05:00.000Z' } }, { now: NOW });
  assert.notEqual(supplied.intake.payload_hash, changed.intake.payload_hash);
});

test('the duplicate-match key is the same whether the property resolves or not', async () => {
  const keys = [];
  const supabase = { rpc: async (name, params) => { keys.push([params.p_property_match_key, params.p_property_id]); return { data: { ok: true, submission_id: 's', lead_id: 'l' }, error: null }; } };
  await ingestExternalSellerIntake(input(), { now: NOW, supabase, resolveProperty: async () => ({ status: 'NOT_FOUND' }) });
  await ingestExternalSellerIntake(input({ idempotency_key: 'pco-test-key-0002' }), { now: NOW, supabase, resolveProperty: async () => ({ status: 'RESOLVED', property_id: 'property-test-1' }) });
  assert.equal(keys[0][0], keys[1][0], 'a later resolution does not change the key, so the RPC matches the earlier submission');
  assert.equal(keys[0][1], null);
  assert.equal(keys[1][1], 'property-test-1', 'the resolved id is still passed for the opportunity and its fallback match');
});
