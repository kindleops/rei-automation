-- ════════════════════════════════════════════════════════════════════════════
-- PROPOSED 2026-12-22 PART 2 of 2: the constraint changes of the agent-text delivery recovery (DROP CONSTRAINT: the founder
-- applies this from the SQL editor, after PROPOSED_20261222140000_agent_text_delivery_recovery.sql).
-- Until applied: lc_agent_text_release_unsent cannot append its events (the old check refuses them) and a superseded record
-- still blocks a new answer (the old UNIQUE). Both fail closed. No data is changed.
-- Rollback: PROPOSED_20261222140100_agent_text_delivery_recovery_drop_constraints_rollback.sql
-- ════════════════════════════════════════════════════════════════════════════
do $$ begin
  if to_regclass('public.ai_generated_message_supersessions') is null then raise exception 'precondition: part 1 is not applied'; end if;
  if to_regprocedure('public.ai_generated_messages_one_live_answer()') is null then raise exception 'precondition: part 1 trigger function missing'; end if;
end $$;

-- 1. the lifecycle events an unsent reply appends (append-only table; only the allowed event list grows)
alter table public.ai_generated_message_events drop constraint if exists ai_generated_message_events_event_type_check;
alter table public.ai_generated_message_events add constraint ai_generated_message_events_event_type_check
  check (event_type in ('queued', 'provider_accepted', 'provider_failed', 'delivered', 'undelivered', 'cancelled', 'held', 'not_sent', 'superseded', 'uncertain'));

-- the one-live-answer rule now lives in the trigger created by part 1 (it fires before this constraint is gone)
alter table public.ai_generated_messages drop constraint if exists ai_generated_messages_inbound_message_id_key;
create index if not exists ai_generated_messages_inbound_message_id_idx on public.ai_generated_messages (inbound_message_id) where inbound_message_id is not null;

do $$ begin
  if exists (select 1 from pg_constraint where conrelid = 'public.ai_generated_messages'::regclass and conname = 'ai_generated_messages_inbound_message_id_key') then raise exception 'postcondition: the blocking unique constraint is still present'; end if;
  if exists (select 1 from pg_constraint where conrelid = 'public.ai_generated_message_events'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%event_type%' and pg_get_constraintdef(oid) not like '%not_sent%') then raise exception 'postcondition: an older event_type check still refuses not_sent'; end if;
end $$;
