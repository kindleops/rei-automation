-- ROLLBACK of PROPOSED_20261222140000_agent_text_delivery_recovery.sql (apply in one transaction).
-- Refuses if any record was superseded or a second record now shares an inbound (restoring UNIQUE would fail and
-- history must not be rewritten); in that case keep the migration and revert the application code instead.
do $$ begin
  if exists (select 1 from public.ai_generated_message_supersessions) then raise exception 'rollback refused: superseded records exist (history is kept)'; end if;
  if exists (select 1 from public.ai_generated_messages where inbound_message_id is not null group by inbound_message_id having count(*) > 1) then raise exception 'rollback refused: duplicate inbound records exist'; end if;
end $$;
drop function if exists public.agntei_agent_text_recovery_scan(timestamptz, int);
drop view if exists public.v_agent_text_delivery;
drop function if exists public.lc_agent_text_release_unsent(uuid, text, boolean);
drop trigger if exists ai_generated_messages_one_live_answer on public.ai_generated_messages;
drop function if exists public.ai_generated_messages_one_live_answer();
drop index if exists public.ai_generated_messages_inbound_message_id_idx;
alter table public.ai_generated_messages add constraint ai_generated_messages_inbound_message_id_key unique (inbound_message_id);
drop table if exists public.ai_generated_message_supersessions;  -- verified empty above
drop function if exists public.ai_generated_message_supersessions_guard();
alter table public.ai_generated_message_events drop constraint if exists ai_generated_message_events_event_type_check;
alter table public.ai_generated_message_events add constraint ai_generated_message_events_event_type_check
  check (event_type in ('queued', 'provider_accepted', 'provider_failed', 'delivered', 'undelivered', 'cancelled', 'held'));
