-- PROPOSED_20261221090000_lead_events_manual_send_rollback.sql — restores the kind CHECK without manual_send.
-- REFUSES while manual_send events exist (the feed is append-only history: the owner decides what to do with them).
set local lock_timeout = '5s';
do $$
begin
  if exists (select 1 from action_gateway.lead_events where kind = 'manual_send') then raise exception 'rollback refused: manual_send events exist'; end if;
end $$;
alter table action_gateway.lead_events drop constraint lead_events_kind_check;
alter table action_gateway.lead_events add constraint lead_events_kind_check
  check (kind = any (array['inbound_message', 'lead_state_changed', 'delivery_changed', 'opt_out', 'lead_transferred', 'record_changed']::text[]));
-- post-test
select 'manual_send removed from the kind check' as check,
       pg_get_constraintdef((select oid from pg_constraint where conrelid = 'action_gateway.lead_events'::regclass and conname = 'lead_events_kind_check')) !~ 'manual_send' as ok;
