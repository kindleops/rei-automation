-- ROLLBACK of part 1 (PROPOSED_20261222140000_agent_text_delivery_recovery.sql); apply the part 2 rollback FIRST. One transaction.
-- Refuses if any record was superseded (history is kept).
do $$ begin
  if exists (select 1 from public.ai_generated_message_supersessions) then raise exception 'rollback refused: superseded records exist (history is kept)'; end if;
  if exists (select 1 from public.ai_generated_message_events where event_type in ('not_sent', 'superseded', 'uncertain')) then raise exception 'rollback refused: not_sent/superseded/uncertain events exist'; end if;
  if exists (select 1 from pg_constraint where conrelid = 'public.ai_generated_messages'::regclass and conname = 'ai_generated_messages_inbound_message_id_key') is false then raise exception 'rollback refused: roll back part 2 first'; end if;
end $$;
drop function if exists public.agntei_agent_text_recovery_scan(timestamptz, int);
drop view if exists public.v_agent_text_delivery;
drop function if exists public.lc_agent_text_release_unsent(uuid, text, boolean);
drop trigger if exists ai_generated_messages_one_live_answer on public.ai_generated_messages;
drop function if exists public.ai_generated_messages_one_live_answer();
drop index if exists public.ai_generated_messages_inbound_message_id_idx;
drop table if exists public.ai_generated_message_supersessions;  -- verified empty above
drop function if exists public.ai_generated_message_supersessions_guard();
