-- lc-fixture: setup
-- Production-shaped baseline for the Prominent Cash Offer intake RPC (columns, defaults, NOT NULL,
-- CHECK/UNIQUE constraints and triggers read from production LeadCommand on 2026-12-10), followed by
-- the intake migration AS APPLIED in production on 2026-09-08 (supabase_migrations.schema_migrations
-- version 20260908082307, body verbatim, transaction control removed for use as a fixture).
-- Production's public.inbox_thread_state has NO manual_review, needs_review or unread_count column.
-- DISPOSABLE DATABASE ONLY: never run against production.
create extension if not exists pgcrypto;
create schema if not exists lc_sync;

create table if not exists public.acquisition_opportunities (
  id uuid primary key default gen_random_uuid(),
  dedupe_key text not null unique,
  master_owner_id text,
  primary_property_id text,
  primary_thread_key text,
  acquisition_stage text not null default 'needs_review',
  opportunity_status text not null default 'active',
  conversation_state text,
  queue_state text not null default 'not_queued',
  workflow_state text not null default 'not_enrolled',
  priority text not null default 'normal',
  assigned_operator text,
  automation_state text not null default 'inactive',
  next_action_due timestamptz,
  property_address_full text,
  seller_display_name text,
  stage_entered_at timestamptz not null default now(),
  last_activity_at timestamptz,
  last_updated_source text not null default 'system',
  promotion_reason text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  accepted_offer_id text,
  strategy_status text,
  property_market_status text,
  property_status_verified boolean not null default false,
  agreement_status text,
  agreement_ref text,
  agreement_environment text,
  constraint acquisition_opportunities_stage_check check (acquisition_stage = any (array['ownership_confirmation','offer_interest','asking_price','property_condition','offer','formal_contract','under_contract','disposition','prepared_to_close','closed','needs_review','interest_qualification','price_discovery','underwriting','decision_and_offer','contract_to_close'])),
  constraint acquisition_opportunities_status_check check (opportunity_status = any (array['active','waiting','paused','nurture','won','lost','dead','suppressed','archived']))
);

create table if not exists public.acquisition_opportunity_history (
  id uuid primary key default gen_random_uuid(),
  opportunity_id uuid not null,
  event_type text not null,
  field_name text, previous_value text, new_value text, reason text, actor text,
  source text not null default 'system',
  idempotency_key text unique,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create table if not exists public.inbox_thread_state (
  id uuid primary key default gen_random_uuid(),
  thread_key text not null unique,
  seller_phone text, canonical_e164 text, our_number text, master_owner_id text, prospect_id text, property_id text, market text,
  stage text not null default 'needs_response',
  status text not null default 'unread',
  priority text not null default 'normal',
  is_archived boolean not null default false, is_read boolean not null default false, is_pinned boolean not null default false, is_urgent boolean not null default false,
  last_read_at timestamptz, archived_at timestamptz,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  is_starred boolean default false, is_hidden boolean default false, is_suppressed boolean default false,
  hidden_at timestamptz, suppressed_at timestamptz, last_intent text, next_action text, automation_state text, latest_reply_template_id text,
  message_count integer default 0, inbound_count integer default 0, outbound_count integer default 0,
  latest_message_event_id uuid, latest_message_body text, latest_message_at timestamptz, latest_direction text, latest_event_type text, latest_delivery_status text,
  last_inbound_at timestamptz, last_outbound_at timestamptz,
  pending_queue_count integer default 0, failed_queue_count integer default 0, blocked_queue_count integer default 0, next_scheduled_for timestamptz,
  is_hot_lead boolean not null default false, follow_up_at timestamptz, agent_id text, persona_id text, automation_status text, inbox_bucket text, automation_lane text, disposition text,
  next_action_at timestamptz, reason_codes jsonb not null default '[]'::jsonb, confidence numeric, classifier_version text, classified_at timestamptz, classification_run_id uuid,
  previous_inbox_bucket text, previous_automation_lane text,
  manual_override boolean not null default false, manual_override_at timestamptz, manual_override_by text,
  lifecycle_stage text, operational_status text, lead_temperature text, temperature text, seller_stage text, conversation_status text,
  contactability_status text default 'contactable',
  stage_source text, status_source text, temperature_source text, disposition_source text, contactability_source text,
  manual_stage_lock boolean not null default false, manual_temperature_lock boolean not null default false,
  snoozed_until timestamptz, snooze_reason text, archive_scope text, archive_reason text, paused_reason text, updated_by text,
  legacy_stage text, legacy_status text, temperature_confidence numeric, temperature_reason text,
  conversation_stage text,
  constraint inbox_thread_state_conversation_stage_code check (conversation_stage is null or conversation_stage ~ '^[a-z][a-z_]{1,39}$'),
  constraint inbox_thread_state_primary_bucket_migration_guard check (classification_run_id is null or inbox_bucket is null or inbox_bucket = any (array['priority','new_replies','needs_review','waiting']))
);

-- the record-sync feed AGNTEI reads (simplified: production also versions fields and appends lead events)
create table if not exists lc_sync.record_changes (
  change_id uuid primary key default gen_random_uuid(), entity text not null, entity_id uuid, thread_id uuid, thread_key text,
  field text not null, old_value jsonb, new_value jsonb, created_at timestamptz not null default clock_timestamp()
);
create or replace function lc_sync.record(p_entity text, p_entity_id uuid, p_thread_id uuid, p_thread_key text, p_field text, p_old jsonb, p_new jsonb, p_row_source text, p_row_actor text)
returns uuid language plpgsql as $$
declare v_id uuid := gen_random_uuid();
begin
  if p_old is not distinct from p_new or (p_old is null and (p_new is null or jsonb_typeof(p_new) = 'null')) then return null; end if;
  insert into lc_sync.record_changes (change_id, entity, entity_id, thread_id, thread_key, field, old_value, new_value)
  values (v_id, p_entity, p_entity_id, p_thread_id, p_thread_key, p_field, p_old, p_new);
  return v_id;
end $$;

-- production trigger functions (bodies as in production)
create or replace function lc_sync.capture_opportunity() returns trigger language plpgsql as $$
declare o public.acquisition_opportunities; ins boolean := tg_op = 'INSERT'; v_tid uuid;
begin
  if ins then o := null; else o := old; end if;
  select t.id into v_tid from public.inbox_thread_state t where t.thread_key = new.primary_thread_key order by t.id limit 1;
  if ins or new.acquisition_stage is distinct from o.acquisition_stage then
    perform lc_sync.record('opportunity', new.id, v_tid, new.primary_thread_key, 'deal_stage', to_jsonb(o.acquisition_stage), to_jsonb(new.acquisition_stage), null, null); end if;
  if ins or new.opportunity_status is distinct from o.opportunity_status then
    perform lc_sync.record('opportunity', new.id, v_tid, new.primary_thread_key, 'opportunity_status', to_jsonb(o.opportunity_status), to_jsonb(new.opportunity_status), null, null); end if;
  if ins or new.assigned_operator is distinct from o.assigned_operator then
    perform lc_sync.record('opportunity', new.id, v_tid, new.primary_thread_key, 'assigned_operator', to_jsonb(o.assigned_operator), to_jsonb(new.assigned_operator), null, null); end if;
  return null;
end $$;
create or replace function lc_sync.capture_thread() returns trigger language plpgsql as $$
declare o public.inbox_thread_state; ins boolean := tg_op = 'INSERT';
begin
  if ins then o := null; else o := old; end if;
  if ins or new.lifecycle_stage is distinct from o.lifecycle_stage then
    perform lc_sync.record('thread', new.id, new.id, new.thread_key, 'pipeline_stage', to_jsonb(o.lifecycle_stage), to_jsonb(new.lifecycle_stage), new.stage_source, new.updated_by); end if;
  if ins or new.operational_status is distinct from o.operational_status then
    perform lc_sync.record('thread', new.id, new.id, new.thread_key, 'status', to_jsonb(o.operational_status), to_jsonb(new.operational_status), new.status_source, new.updated_by); end if;
  return null;
end $$;
create or replace function public.automation_hold_stage_rank(p_stage text) returns integer language sql immutable as $$
  select case lower(coalesce(p_stage, ''))
    when 'ownership_confirmation' then 1
    when 'offer_interest' then 2 when 'interest_qualification' then 2
    when 'asking_price' then 3 when 'price_discovery' then 3
    when 'property_condition' then 4 when 'underwriting' then 4
    when 'offer' then 5 when 'decision_and_offer' then 5
    when 'formal_contract' then 6 when 'contract_to_close' then 6
    when 'disposition' then 7 when 'under_contract' then 8 when 'prepared_to_close' then 9 when 'closed' then 10
    else 0 end
$$;
-- in production this checks the automation-hold registry; here any call is a test failure
create or replace function public.automation_hold_assert_clear(text, text, text, text, text, uuid, text, text) returns void language plpgsql as $$
begin raise exception 'automation hold check reached: intake must not advance a stage or accept an offer'; end $$;
create or replace function public.automation_hold_guard_opportunities() returns trigger language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    if public.automation_hold_stage_rank(new.acquisition_stage) > 1 or new.opportunity_status = 'won' or new.accepted_offer_id is not null then
      perform public.automation_hold_assert_clear('acquisition_opportunities', 'stage_advance', new.primary_thread_key, null, new.primary_property_id, new.id, new.master_owner_id, null);
    end if;
    return new;
  end if;
  return new;
end $$;
drop trigger if exists aa_automation_hold_opportunities on public.acquisition_opportunities;
create trigger aa_automation_hold_opportunities before insert or update of acquisition_stage, opportunity_status, accepted_offer_id on public.acquisition_opportunities for each row execute function public.automation_hold_guard_opportunities();
drop trigger if exists lc_sync_capture_insert on public.acquisition_opportunities;
create trigger lc_sync_capture_insert after insert on public.acquisition_opportunities for each row execute function lc_sync.capture_opportunity();
drop trigger if exists lc_sync_capture_insert on public.inbox_thread_state;
create trigger lc_sync_capture_insert after insert on public.inbox_thread_state for each row execute function lc_sync.capture_thread();

-- ── the intake migration as applied in production (20260908082307) ──
ALTER TABLE public.acquisition_opportunities
  ADD COLUMN IF NOT EXISTS source_application text,
  ADD COLUMN IF NOT EXISTS source_channel text,
  ADD COLUMN IF NOT EXISTS source_submission_id uuid,
  ADD COLUMN IF NOT EXISTS property_type text;

ALTER TABLE public.inbox_thread_state
  ADD COLUMN IF NOT EXISTS seller_display_name text,
  ADD COLUMN IF NOT EXISTS source_application text,
  ADD COLUMN IF NOT EXISTS source_channel text,
  ADD COLUMN IF NOT EXISTS source_submission_id uuid,
  ADD COLUMN IF NOT EXISTS source_metadata jsonb NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS public.external_seller_intake_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  schema_version text NOT NULL,
  source_application text NOT NULL,
  source_channel text NOT NULL,
  idempotency_key text NOT NULL,
  payload_hash text NOT NULL,
  status text NOT NULL DEFAULT 'accepted' CHECK (status IN ('accepted', 'rejected', 'failed')),
  seller_display_name text NOT NULL,
  seller_first_name text,
  seller_last_name text,
  seller_phone text NOT NULL,
  seller_email text,
  property_address text NOT NULL,
  property_match_key text NOT NULL,
  property_id text,
  property_type text,
  property_condition text,
  seller_situation text,
  selling_timeline text,
  seller_note text,
  attribution jsonb NOT NULL DEFAULT '{}'::jsonb,
  consent jsonb NOT NULL DEFAULT '{}'::jsonb,
  client_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  matched_existing boolean NOT NULL DEFAULT false,
  lead_id uuid,
  thread_key text,
  response jsonb NOT NULL DEFAULT '{}'::jsonb,
  failure_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT external_seller_intake_idempotency_unique UNIQUE (source_application, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_external_seller_intake_identity
  ON public.external_seller_intake_submissions (source_application, seller_phone, property_match_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_external_seller_intake_lead
  ON public.external_seller_intake_submissions (lead_id) WHERE lead_id IS NOT NULL;

ALTER TABLE public.external_seller_intake_submissions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.external_seller_intake_submissions FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.external_seller_intake_submissions TO service_role;

CREATE OR REPLACE FUNCTION public.ingest_external_seller_intake(
  p_schema_version text, p_source_application text, p_source_channel text, p_idempotency_key text,
  p_payload_hash text, p_seller_display_name text, p_seller_first_name text, p_seller_last_name text,
  p_seller_phone text, p_seller_email text, p_property_address text, p_property_match_key text,
  p_property_id text, p_property_type text, p_property_condition text, p_seller_situation text,
  p_selling_timeline text, p_seller_note text, p_attribution jsonb, p_consent jsonb,
  p_client_metadata jsonb, p_submitted_at timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_submission public.external_seller_intake_submissions%ROWTYPE;
  v_existing public.external_seller_intake_submissions%ROWTYPE;
  v_opportunity public.acquisition_opportunities%ROWTYPE;
  v_thread public.inbox_thread_state%ROWTYPE;
  v_matched boolean := false;
  v_thread_created boolean := false;
  v_identity_lock bigint;
  v_matched_lead_id uuid;
  v_matched_thread_key text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_source_application || ':idempotency:' || p_idempotency_key, 0));
  v_identity_lock := hashtextextended(p_source_application || ':' || p_seller_phone || ':' || p_property_match_key, 0);
  PERFORM pg_advisory_xact_lock(v_identity_lock);

  SELECT * INTO v_existing FROM public.external_seller_intake_submissions
   WHERE source_application = p_source_application AND idempotency_key = p_idempotency_key FOR UPDATE;

  IF v_existing.id IS NOT NULL THEN
    IF v_existing.payload_hash <> p_payload_hash THEN
      RETURN jsonb_build_object('ok', false, 'failure_code', 'idempotency_key_reused_with_different_payload', 'submission_id', v_existing.id, 'status', 409);
    END IF;
    RETURN COALESCE(v_existing.response, jsonb_build_object('ok', true, 'submission_id', v_existing.id, 'lead_id', v_existing.lead_id, 'matched_existing', v_existing.matched_existing, 'idempotent_replay', true)) || jsonb_build_object('idempotent_replay', true);
  END IF;

  SELECT * INTO v_existing FROM public.external_seller_intake_submissions
   WHERE source_application = p_source_application AND seller_phone = p_seller_phone
     AND property_match_key = p_property_match_key AND status = 'accepted'
   ORDER BY created_at ASC LIMIT 1 FOR UPDATE;

  IF v_existing.id IS NOT NULL THEN
    v_matched_lead_id := v_existing.lead_id;
    v_matched_thread_key := v_existing.thread_key;
  ELSIF p_property_id IS NOT NULL THEN
    SELECT id, primary_thread_key INTO v_matched_lead_id, v_matched_thread_key
      FROM public.acquisition_opportunities
      WHERE primary_thread_key = p_seller_phone AND primary_property_id = p_property_id
        AND opportunity_status <> 'archived'
      ORDER BY created_at ASC LIMIT 1 FOR UPDATE;
  END IF;

  v_matched := v_matched_lead_id IS NOT NULL;

  INSERT INTO public.external_seller_intake_submissions (
    schema_version, source_application, source_channel, idempotency_key, payload_hash,
    seller_display_name, seller_first_name, seller_last_name, seller_phone, seller_email,
    property_address, property_match_key, property_id, property_type, property_condition,
    seller_situation, selling_timeline, seller_note, attribution, consent, client_metadata,
    matched_existing, lead_id, thread_key, response, created_at, updated_at
  ) VALUES (
    p_schema_version, p_source_application, p_source_channel, p_idempotency_key, p_payload_hash,
    p_seller_display_name, p_seller_first_name, p_seller_last_name, p_seller_phone, p_seller_email,
    p_property_address, p_property_match_key, p_property_id, p_property_type, p_property_condition,
    p_seller_situation, p_selling_timeline, p_seller_note, COALESCE(p_attribution, '{}'::jsonb),
    COALESCE(p_consent, '{}'::jsonb), COALESCE(p_client_metadata, '{}'::jsonb), v_matched,
    NULL, NULL, '{}'::jsonb, COALESCE(p_submitted_at, now()), now()
  ) RETURNING * INTO v_submission;

  IF v_matched THEN
    v_submission.lead_id := v_matched_lead_id;
    v_submission.thread_key := COALESCE(v_matched_thread_key, p_seller_phone);
  ELSE
    INSERT INTO public.acquisition_opportunities (
      dedupe_key, primary_property_id, primary_thread_key, acquisition_stage, opportunity_status,
      conversation_state, queue_state, workflow_state, priority, automation_state,
      property_address_full, property_type, seller_display_name, source_application, source_channel,
      source_submission_id, promotion_reason, last_updated_source, metadata, stage_entered_at, last_activity_at
    ) VALUES (
      'external:' || p_source_application || ':' || p_seller_phone || ':' || p_property_match_key,
      p_property_id, p_seller_phone, 'needs_review', 'active', 'new', 'not_queued',
      'not_enrolled', 'normal', 'inactive', p_property_address, p_property_type,
      p_seller_display_name, p_source_application, p_source_channel, v_submission.id,
      'external_seller_intake', p_source_application,
      jsonb_build_object('external_intake_submission_id', v_submission.id, 'seller_situation', p_seller_situation, 'selling_timeline', p_selling_timeline, 'property_condition', p_property_condition, 'attribution', COALESCE(p_attribution, '{}'::jsonb), 'consent', COALESCE(p_consent, '{}'::jsonb)),
      COALESCE(p_submitted_at, now()), COALESCE(p_submitted_at, now())
    ) RETURNING * INTO v_opportunity;

    INSERT INTO public.acquisition_opportunity_history (opportunity_id, event_type, reason, actor, source, idempotency_key, metadata)
    VALUES (v_opportunity.id, 'external_seller_intake_received', 'Prominent Cash Offer seller submission', 'external_seller_intake', p_source_application, 'external-intake:' || v_submission.id, jsonb_build_object('submission_id', v_submission.id, 'automation', 'inactive'));

    v_submission.lead_id := v_opportunity.id;

    SELECT * INTO v_thread FROM public.inbox_thread_state WHERE thread_key = p_seller_phone FOR UPDATE;
    IF v_thread.id IS NULL THEN
      INSERT INTO public.inbox_thread_state (
        thread_key, canonical_e164, seller_phone, property_id, seller_display_name,
        source_application, source_channel, source_submission_id, source_metadata, stage, status,
        operational_status, lifecycle_stage, seller_stage, conversation_status, priority,
        automation_state, automation_status, inbox_bucket, manual_review, needs_review,
        manual_override, is_read, is_archived, is_suppressed, is_pinned, is_starred, unread_count,
        contactability_status, metadata
      ) VALUES (
        p_seller_phone, p_seller_phone, p_seller_phone, p_property_id, p_seller_display_name,
        p_source_application, p_source_channel, v_submission.id,
        jsonb_build_object('external_intake_submission_id', v_submission.id, 'attribution', COALESCE(p_attribution, '{}'::jsonb), 'consent', COALESCE(p_consent, '{}'::jsonb)),
        'needs_response', 'open', 'needs_review', 'ownership_confirmation', 'needs_review', 'needs_review',
        'normal', 'inactive', 'inactive', 'needs_review', true, true, false, false, false, false, false, false, false,
        0, CASE WHEN COALESCE((p_consent->>'contact_requested')::boolean, false) THEN 'contactable' ELSE 'not_requested' END,
        jsonb_build_object('external_intake_submission_id', v_submission.id, 'seller_situation', p_seller_situation, 'selling_timeline', p_selling_timeline, 'property_condition', p_property_condition)
      ) RETURNING * INTO v_thread;
      v_thread_created := true;
    END IF;
  END IF;

  UPDATE public.external_seller_intake_submissions
    SET lead_id = v_submission.lead_id, thread_key = COALESCE(v_submission.thread_key, p_seller_phone),
        matched_existing = v_matched,
        response = jsonb_build_object('ok', true, 'submission_id', v_submission.id, 'lead_id', v_submission.lead_id, 'matched_existing', v_matched, 'thread_created', v_thread_created, 'communication_queued', false, 'message_sent', false),
        updated_at = now()
    WHERE id = v_submission.id RETURNING * INTO v_submission;

  RETURN v_submission.response || jsonb_build_object('idempotent_replay', false);
END;
$$;

REVOKE ALL ON FUNCTION public.ingest_external_seller_intake(
 text,text,text,text,text,text,text,text,text,text,text,text,text,text,text,text,text,text,jsonb,jsonb,jsonb,timestamptz
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ingest_external_seller_intake(
 text,text,text,text,text,text,text,text,text,text,text,text,text,text,text,text,text,text,jsonb,jsonb,jsonb,timestamptz
) TO service_role;
