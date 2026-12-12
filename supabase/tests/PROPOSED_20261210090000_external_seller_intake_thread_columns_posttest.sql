-- lc-fixture: posttest
-- POSTTEST for PROPOSED_20261210090000_external_seller_intake_thread_columns.sql, inside BEGIN … ROLLBACK on a disposable database. Synthetic data only.
-- Proves: a new seller is accepted (opportunity + inbox thread + history, all inert); the original
-- submission time is kept; a replay returns the original result; a reused key with another payload
-- is refused (409); the same phone and property under a new key matches the first opportunity; a
-- seller whose phone already has an inbox thread is accepted without touching that thread; nothing
-- reaches the automation-hold check; the record-sync feed (what AGNTEI reads) sees the new rows.
-- DISPOSABLE DATABASE ONLY (owner boundary 2026-10-15): never run against production.
--   node scripts/db/run-migration-test.mjs --pg-bin <dir> --id external_seller_intake_thread_columns
-- Expected last notice: "posttest(external_seller_intake_thread_columns): ALL OK (rolled back)".
-- Every assertion is NULL-safe (IS DISTINCT FROM / IS NOT TRUE): a missing key or column fails it.
\set ON_ERROR_STOP on
begin;
do $$
declare r jsonb; r2 jsonb; r3 jsonb; r4 jsonb; r5 jsonb; o record; t record; n int; v_existing uuid;
begin
  -- A. a new seller
  r := public.ingest_external_seller_intake(
      p_schema_version => 'pco-intake/v1', p_source_application => 'prominent_cash_offer', p_source_channel => 'web_seller_intake',
      p_idempotency_key => 'pco-syn-0001', p_payload_hash => 'hash-a', p_seller_display_name => 'Synthetic Seller', p_seller_first_name => 'Synthetic',
      p_seller_last_name => 'Seller', p_seller_phone => '+15125550101', p_seller_email => 'synthetic@example.test',
      p_property_address => '1 Synthetic Way, Testville, TX 00000', p_property_match_key => 'match-a', p_property_id => null,
      p_property_type => 'Single-family home', p_property_condition => 'Needs updates', p_seller_situation => 'Exploring my options',
      p_selling_timeline => 'ASAP', p_seller_note => 'synthetic fixture', p_attribution => '{"utm_source": "test", "landing_path": "/sell/"}'::jsonb,
      p_consent => '{"contact_requested": true, "marketing_opt_in": false}'::jsonb, p_client_metadata => '{"test": true}'::jsonb, p_submitted_at => '2026-11-20T15:04:05Z'::timestamptz);
  if (r->>'ok')::boolean is not true or (r->>'idempotent_replay')::boolean is distinct from false or (r->>'thread_created')::boolean is not true
     or (r->>'communication_queued')::boolean is distinct from false or (r->>'message_sent')::boolean is distinct from false
     or (r->>'matched_existing')::boolean is distinct from false then
    raise exception 'assert A: new seller accepted, inert: %', r;
  end if;
  select * into o from public.acquisition_opportunities where id = (r->>'lead_id')::uuid;
  if o.id is null or o.acquisition_stage is distinct from 'needs_review' or o.opportunity_status is distinct from 'active'
     or o.queue_state is distinct from 'not_queued' or o.workflow_state is distinct from 'not_enrolled'
     or o.automation_state is distinct from 'inactive' or o.source_application is distinct from 'prominent_cash_offer'
     or o.source_submission_id is distinct from (r->>'submission_id')::uuid
     or o.stage_entered_at is distinct from '2026-11-20T15:04:05Z'::timestamptz
     or o.metadata->'attribution'->>'utm_source' is distinct from 'test'
     or o.metadata->'consent'->>'contact_requested' is distinct from 'true'
     or o.metadata->'consent'->>'marketing_opt_in' is distinct from 'false' then
    raise exception 'assert A: opportunity inert, attributed, consent kept, original time kept';
  end if;
  select * into t from public.inbox_thread_state where thread_key = '+15125550101';
  if t.id is null or t.automation_state is distinct from 'inactive' or t.automation_status is distinct from 'inactive'
     or t.inbox_bucket is distinct from 'needs_review' or t.contactability_status is distinct from 'contactable'
     or t.is_suppressed is distinct from false or t.source_submission_id is distinct from (r->>'submission_id')::uuid then
    raise exception 'assert A: thread inert in needs_review';
  end if;
  if (select created_at from public.external_seller_intake_submissions where id = (r->>'submission_id')::uuid) is distinct from '2026-11-20T15:04:05Z'::timestamptz then
    raise exception 'assert A: the submission keeps the original time';
  end if;
  if (select count(*) from public.acquisition_opportunity_history where opportunity_id = o.id and event_type = 'external_seller_intake_received') <> 1 then
    raise exception 'assert A: one history row';
  end if;
  if not exists (select 1 from lc_sync.record_changes where entity_id = o.id) then
    raise exception 'assert A: the record-sync feed sees the new opportunity';
  end if;
  if not exists (select 1 from lc_sync.record_changes where entity_id = t.id) then
    raise exception 'assert A: the record-sync feed sees the new thread';
  end if;

  -- B. replay: same key, same payload
  r2 := public.ingest_external_seller_intake(
      p_schema_version => 'pco-intake/v1', p_source_application => 'prominent_cash_offer', p_source_channel => 'web_seller_intake',
      p_idempotency_key => 'pco-syn-0001', p_payload_hash => 'hash-a', p_seller_display_name => 'Synthetic Seller', p_seller_first_name => 'Synthetic',
      p_seller_last_name => 'Seller', p_seller_phone => '+15125550101', p_seller_email => 'synthetic@example.test',
      p_property_address => '1 Synthetic Way, Testville, TX 00000', p_property_match_key => 'match-a', p_property_id => null,
      p_property_type => 'Single-family home', p_property_condition => 'Needs updates', p_seller_situation => 'Exploring my options',
      p_selling_timeline => 'ASAP', p_seller_note => 'synthetic fixture', p_attribution => '{"utm_source": "test", "landing_path": "/sell/"}'::jsonb,
      p_consent => '{"contact_requested": true, "marketing_opt_in": false}'::jsonb, p_client_metadata => '{"test": true}'::jsonb, p_submitted_at => '2026-11-20T15:04:05Z'::timestamptz);
  if (r2->>'idempotent_replay')::boolean is not true or r2->>'lead_id' is distinct from r->>'lead_id'
     or r2->>'submission_id' is distinct from r->>'submission_id' then
    raise exception 'assert B: replay returns the original result: %', r2;
  end if;
  if (select count(*) from public.acquisition_opportunities) <> 1 or (select count(*) from public.external_seller_intake_submissions) <> 1 then
    raise exception 'assert B: replay creates nothing';
  end if;

  -- C. same key, different payload
  r3 := public.ingest_external_seller_intake(
      p_schema_version => 'pco-intake/v1', p_source_application => 'prominent_cash_offer', p_source_channel => 'web_seller_intake',
      p_idempotency_key => 'pco-syn-0001', p_payload_hash => 'hash-OTHER', p_seller_display_name => 'Synthetic Seller', p_seller_first_name => 'Synthetic',
      p_seller_last_name => 'Seller', p_seller_phone => '+15125550101', p_seller_email => 'synthetic@example.test',
      p_property_address => '1 Synthetic Way, Testville, TX 00000', p_property_match_key => 'match-a', p_property_id => null,
      p_property_type => 'Single-family home', p_property_condition => 'Needs updates', p_seller_situation => 'Exploring my options',
      p_selling_timeline => 'ASAP', p_seller_note => 'synthetic fixture', p_attribution => '{"utm_source": "test", "landing_path": "/sell/"}'::jsonb,
      p_consent => '{"contact_requested": true, "marketing_opt_in": false}'::jsonb, p_client_metadata => '{"test": true}'::jsonb, p_submitted_at => '2026-11-20T15:04:05Z'::timestamptz);
  if (r3->>'ok')::boolean is distinct from false or (r3->>'status')::int is distinct from 409
     or r3->>'failure_code' is distinct from 'idempotency_key_reused_with_different_payload' then
    raise exception 'assert C: reused key refused with 409: %', r3;
  end if;

  -- D. new key, same phone and property: matches the first opportunity
  r4 := public.ingest_external_seller_intake(
      p_schema_version => 'pco-intake/v1', p_source_application => 'prominent_cash_offer', p_source_channel => 'web_seller_intake',
      p_idempotency_key => 'pco-syn-0002', p_payload_hash => 'hash-d', p_seller_display_name => 'Synthetic Seller', p_seller_first_name => 'Synthetic',
      p_seller_last_name => 'Seller', p_seller_phone => '+15125550101', p_seller_email => 'synthetic@example.test',
      p_property_address => '1 Synthetic Way, Testville, TX 00000', p_property_match_key => 'match-a', p_property_id => null,
      p_property_type => 'Single-family home', p_property_condition => 'Needs updates', p_seller_situation => 'Exploring my options',
      p_selling_timeline => 'ASAP', p_seller_note => 'synthetic fixture', p_attribution => '{"utm_source": "test", "landing_path": "/sell/"}'::jsonb,
      p_consent => '{"contact_requested": true, "marketing_opt_in": false}'::jsonb, p_client_metadata => '{"test": true}'::jsonb, p_submitted_at => '2026-11-20T15:04:05Z'::timestamptz);
  if (r4->>'ok')::boolean is not true or (r4->>'matched_existing')::boolean is not true
     or r4->>'lead_id' is distinct from r->>'lead_id' or (r4->>'thread_created')::boolean is distinct from false then
    raise exception 'assert D: duplicate submission matches the first opportunity: %', r4;
  end if;
  if (select count(*) from public.acquisition_opportunities) <> 1 or (select count(*) from public.inbox_thread_state) <> 1 then
    raise exception 'assert D: no second opportunity or thread';
  end if;

  -- E. a phone that already has an inbox thread (an existing SMS conversation)
  insert into public.inbox_thread_state (thread_key, seller_phone, lifecycle_stage, operational_status, automation_state)
  values ('+15125550199', '+15125550199', 'offer_interest', 'active', 'paused') returning id into v_existing;
  r5 := public.ingest_external_seller_intake(
      p_schema_version => 'pco-intake/v1', p_source_application => 'prominent_cash_offer', p_source_channel => 'web_seller_intake',
      p_idempotency_key => 'pco-syn-0003', p_payload_hash => 'hash-e', p_seller_display_name => 'Synthetic Seller', p_seller_first_name => 'Synthetic',
      p_seller_last_name => 'Seller', p_seller_phone => '+15125550199', p_seller_email => 'synthetic@example.test',
      p_property_address => '1 Synthetic Way, Testville, TX 00000', p_property_match_key => 'match-e', p_property_id => null,
      p_property_type => 'Single-family home', p_property_condition => 'Needs updates', p_seller_situation => 'Exploring my options',
      p_selling_timeline => 'ASAP', p_seller_note => 'synthetic fixture', p_attribution => '{"utm_source": "test", "landing_path": "/sell/"}'::jsonb,
      p_consent => '{"contact_requested": false}'::jsonb, p_client_metadata => '{"test": true}'::jsonb, p_submitted_at => '2026-11-20T15:04:05Z'::timestamptz);
  if (r5->>'ok')::boolean is not true or (r5->>'thread_created')::boolean is distinct from false then
    raise exception 'assert E: accepted without a new thread: %', r5;
  end if;
  select * into t from public.inbox_thread_state where id = v_existing;
  if t.lifecycle_stage is distinct from 'offer_interest' or t.automation_state is distinct from 'paused' or t.source_submission_id is not null then
    raise exception 'assert E: the existing thread is untouched';
  end if;
  if (select count(*) from public.acquisition_opportunities where primary_thread_key = '+15125550199' and automation_state = 'inactive') <> 1 then
    raise exception 'assert E: an inert opportunity for the existing phone';
  end if;

  raise notice 'posttest(external_seller_intake_thread_columns): ALL OK (rolled back)';
end $$;
rollback;
