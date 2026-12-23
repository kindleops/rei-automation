-- ROLLBACK of PROPOSED_20261223120000_first_touch_followup_candidates.sql (reader, excluding claim, partial index).
-- Turning the planner off does NOT need this file: system_control followup_first_touch_mode = 'off' is the switch.
-- Apply only with followup_first_touch_mode off (the API then never calls these functions: the claim falls back to
-- followup_intent_claim when followup_intent_claim_except is missing).
--   psql "$DB" --single-transaction -v ON_ERROR_STOP=1 -f PROPOSED_20261223120000_first_touch_followup_candidates_rollback.sql
drop function if exists public.followup_first_touch_candidates(text, integer, text);
drop function if exists public.followup_intent_claim_except(text, integer, integer, integer, uuid, text[], text[]);
drop index if exists public.idx_send_queue_first_touch_anchor;
drop index if exists action_gateway.idx_lead_assignments_open_lead_ref;
drop index if exists action_gateway.idx_lead_assignments_open_thread;
