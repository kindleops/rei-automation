-- ROLLBACK of part 2 (apply before the part 1 rollback). Refuses if two records now share an inbound or the new events exist.
do $$ begin
  if exists (select 1 from public.ai_generated_messages where inbound_message_id is not null group by inbound_message_id having count(*) > 1) then raise exception 'rollback refused: duplicate inbound records exist'; end if;
  if exists (select 1 from public.ai_generated_message_events where event_type in ('not_sent', 'superseded', 'uncertain')) then raise exception 'rollback refused: not_sent/superseded/uncertain events exist (history is kept)'; end if;
end $$;
alter table public.ai_generated_messages add constraint ai_generated_messages_inbound_message_id_key unique (inbound_message_id);
alter table public.ai_generated_message_events drop constraint if exists ai_generated_message_events_event_type_check;
alter table public.ai_generated_message_events add constraint ai_generated_message_events_event_type_check
  check (event_type in ('queued', 'provider_accepted', 'provider_failed', 'delivered', 'undelivered', 'cancelled', 'held'));
