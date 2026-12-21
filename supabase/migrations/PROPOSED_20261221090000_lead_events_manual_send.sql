-- =============================================================================
-- PROPOSED_20261221090000_lead_events_manual_send.sql
-- Founder F5 2026-12-21: a person's Inbox manual send on a thread an AGNTEI agent holds is an event the agent reads
-- (kind manual_send on action_gateway.lead_events; written by apps/api/src/lib/domain/inbox/agent-thread-context.js
-- through the existing public.lc_lead_event_append). It never gates a send. Additive: the kind CHECK gains one value.
-- STATUS: PROPOSED. NOT APPLIED. Until applied, the append is refused by the CHECK and ignored (the feed never blocks).
-- Pre-test / post-test inline; rollback: PROPOSED_20261221090000_lead_events_manual_send_rollback.sql
-- =============================================================================
set local lock_timeout = '5s';

-- pre-test
do $$
begin
  if to_regclass('action_gateway.lead_events') is null or to_regprocedure('public.lc_lead_event_append(text,text,text,uuid,jsonb,timestamptz)') is null then
    raise exception 'precondition: link #32 (lead events) is not applied';
  end if;
  if pg_get_constraintdef((select oid from pg_constraint where conrelid = 'action_gateway.lead_events'::regclass and conname = 'lead_events_kind_check')) ~ 'manual_send' then
    raise exception 'precondition: already applied';
  end if;
end $$;

alter table action_gateway.lead_events drop constraint lead_events_kind_check;
alter table action_gateway.lead_events add constraint lead_events_kind_check
  check (kind = any (array['inbound_message', 'lead_state_changed', 'delivery_changed', 'opt_out', 'lead_transferred', 'record_changed', 'manual_send']::text[]));

-- post-test
do $$
begin
  if pg_get_constraintdef((select oid from pg_constraint where conrelid = 'action_gateway.lead_events'::regclass and conname = 'lead_events_kind_check')) !~ 'manual_send'
     or pg_get_constraintdef((select oid from pg_constraint where conrelid = 'action_gateway.lead_events'::regclass and conname = 'lead_events_kind_check')) !~ 'record_changed' then
    raise exception 'postcondition: the kind check lost a value';
  end if;
end $$;
