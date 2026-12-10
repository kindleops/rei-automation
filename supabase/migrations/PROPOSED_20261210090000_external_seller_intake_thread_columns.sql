-- PROPOSED: corrects public.ingest_external_seller_intake for production's inbox_thread_state.
--
-- Found 2026-12-10 (read-only inspection of production LeadCommand): the function applied on
-- 2026-09-08 (version 20260908082307) inserts into inbox_thread_state columns that production does
-- not have (manual_review, needs_review, unread_count), and its VALUES list has one entry more than
-- its column list (30 columns, 31 values). PL/pgSQL plans that INSERT only when it runs, so the
-- function was created without error, but every intake for a phone with no existing inbox thread
-- fails and rolls back. No submission has ever been accepted (external_seller_intake_submissions
-- holds 0 rows).
--
-- This replaces the function with the same signature, body and behaviour, minus those three columns
-- and the surplus value (27 columns, 27 values). Nothing else changes: new opportunities are still
-- needs_review / not_queued / not_enrolled with automation inactive, the thread is created with
-- automation inactive in the needs_review bucket, nothing is queued and nothing is sent.
-- Not SECURITY DEFINER; search_path pinned; execute for service_role only.
--
-- Tests: scripts/db/run-migration-test.mjs --id external_seller_intake_thread_columns
-- (production-shaped fixture, pretest, verify, posttest, rollback to the applied definition).
-- Rollback: supabase/rollbacks/PROPOSED_20261210090000_external_seller_intake_thread_columns_ROLLBACK.sql
BEGIN;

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
        automation_state, automation_status, inbox_bucket,
        manual_override, is_read, is_archived, is_suppressed, is_pinned, is_starred,
        contactability_status, metadata
      ) VALUES (
        p_seller_phone, p_seller_phone, p_seller_phone, p_property_id, p_seller_display_name,
        p_source_application, p_source_channel, v_submission.id,
        jsonb_build_object('external_intake_submission_id', v_submission.id, 'attribution', COALESCE(p_attribution, '{}'::jsonb), 'consent', COALESCE(p_consent, '{}'::jsonb)),
        'needs_response', 'open', 'needs_review', 'ownership_confirmation', 'needs_review', 'needs_review',
        'normal', 'inactive', 'inactive', 'needs_review',
        false, false, false, false, false, false,
        CASE WHEN COALESCE((p_consent->>'contact_requested')::boolean, false) THEN 'contactable' ELSE 'not_requested' END,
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

COMMIT;
