-- ROLLBACK of PROPOSED_20261223120000_first_touch_followup_candidates.sql (read-only reader + its partial index).
-- Turning the planner off does NOT need this file: system_control followup_first_touch_mode = 'off' is the switch.
--   psql "$DB" --single-transaction -v ON_ERROR_STOP=1 -f PROPOSED_20261223120000_first_touch_followup_candidates_rollback.sql
drop function if exists public.followup_first_touch_candidates(text, integer, text);
drop index if exists public.idx_send_queue_first_touch_anchor;
