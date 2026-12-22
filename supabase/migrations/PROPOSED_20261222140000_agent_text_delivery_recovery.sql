-- ════════════════════════════════════════════════════════════════════════════
-- PROPOSED 2026-12-22 (founder directive 2026-12-22, incident 2026-12-22 22:23Z): AGENT-TEXT DELIVERY RECOVERY
--
-- ONE mechanism for every seller reply an agent asked for and LeadCommand did not (provably) send:
--   * the delivery-state taxonomy for agent texts (not_sent | queued | provider_accepted | delivered | failed |
--     cancelled | uncertain) as a DERIVED view over the untouched original rows (v_agent_text_delivery);
--   * the allowance of a reply that was DEFINITIVELY not sent (no provider id, no §11 attempt evidence) is RELEASED:
--     the inbound_reply reservation and the day-cap slots go 'failed' (reason), the ai_generated_messages record is
--     SUPERSEDED (kept, append-only) so a NEW reply to the same inbound may be recorded;
--   * the one-answer-per-inbound rule on ai_generated_messages moves from a column UNIQUE constraint (which can never
--     exclude a superseded record) to a trigger that counts only NON-superseded records (same 23505 error);
--   * lc_agent_text_release_unsent: the ONE writer of that release (service_role; never callable by the gateway role).
--     It REFUSES whenever a provider attempt may have happened (provider id, sent_at/delivered_at, in-flight status,
--     ambiguity flags, any §11 attempt that is not completed + definitely_not_sent). Uncertain is never released.
--
-- Nothing is deleted or rewritten: the ai_generated_messages record, the send_queue row (its status is only moved
-- to 'cancelled' for a brake-held row, with the evidence merged into metadata), the receipts and every feed event stay.
--
-- APPLY IN ONE TRANSACTION (no BEGIN/COMMIT here):
--   psql "$DB" --single-transaction -v ON_ERROR_STOP=1 -f PROPOSED_20261222140000_agent_text_delivery_recovery.sql
-- Rollback: PROPOSED_20261222140000_agent_text_delivery_recovery_rollback.sql
-- ════════════════════════════════════════════════════════════════════════════

do $$ begin
  if to_regclass('public.ai_generated_messages') is null or to_regclass('public.ai_generated_message_events') is null then raise exception 'precondition: ai_generated_messages is not applied'; end if;
  if to_regprocedure('public.lc_agent_text_settle(uuid,text)') is null then raise exception 'precondition: link #32 (lc_agent_text_settle) is not applied'; end if;
  if to_regclass('public.ai_generated_message_supersessions') is not null then raise exception 'precondition: this migration is already applied'; end if;
end $$;

-- 1. the lifecycle events an unsent reply appends (append-only table; only the allowed event list grows)
alter table public.ai_generated_message_events drop constraint if exists ai_generated_message_events_event_type_check;
alter table public.ai_generated_message_events add constraint ai_generated_message_events_event_type_check
  check (event_type in ('queued', 'provider_accepted', 'provider_failed', 'delivered', 'undelivered', 'cancelled', 'held', 'not_sent', 'superseded', 'uncertain'));

-- 2. the supersession record: this ai_generated_messages record never reached a provider and no longer holds its inbound
create table public.ai_generated_message_supersessions (
  ai_message_id  uuid primary key references public.ai_generated_messages (id),
  intent_id      uuid,
  queue_row_id   uuid,
  reason         text not null check (reason ~ '^[A-Za-z0-9_.:-]{1,60}$'),
  prior_state    text,
  superseded_at  timestamptz not null default now()
);
comment on table public.ai_generated_message_supersessions is 'A reply record that was DEFINITIVELY not sent (no provider attempt) and released its inbound: it stays as audit, but no longer counts as the inbound''s answer. Append-only; written only by public.lc_agent_text_release_unsent.';
create trigger ai_generated_message_supersessions_no_update_delete before update or delete on public.ai_generated_message_supersessions
  for each row execute function public.ai_generated_messages_immutable();
create trigger ai_generated_message_supersessions_no_truncate before truncate on public.ai_generated_message_supersessions
  for each statement execute function public.ai_generated_messages_immutable();
create or replace function public.ai_generated_message_supersessions_guard() returns trigger language plpgsql set search_path = pg_catalog, public as $$
begin
  if not exists (select 1 from public.ai_generated_messages m where m.id = new.ai_message_id and m.record_kind = 'agent_text') then
    raise exception 'only an agent_text record can be superseded' using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger ai_generated_message_supersessions_only_agent_text before insert on public.ai_generated_message_supersessions
  for each row execute function public.ai_generated_message_supersessions_guard();
alter table public.ai_generated_message_supersessions enable row level security;
alter table public.ai_generated_message_supersessions force row level security;
revoke all on public.ai_generated_message_supersessions from public, anon, authenticated;

-- 3. ONE LIVE answer per inbound (was: UNIQUE (inbound_message_id), which could never exclude a superseded record)
alter table public.ai_generated_messages drop constraint if exists ai_generated_messages_inbound_message_id_key;
create index if not exists ai_generated_messages_inbound_message_id_idx on public.ai_generated_messages (inbound_message_id) where inbound_message_id is not null;
create or replace function public.ai_generated_messages_one_live_answer() returns trigger language plpgsql set search_path = pg_catalog, public as $$
begin
  if new.inbound_message_id is null then return new; end if;
  perform pg_advisory_xact_lock(hashtext('ai_generated_messages_inbound:' || new.inbound_message_id));
  if exists (select 1 from public.ai_generated_messages m
              where m.inbound_message_id = new.inbound_message_id and m.id <> new.id
                and not exists (select 1 from public.ai_generated_message_supersessions s where s.ai_message_id = m.id)) then
    raise exception 'ai_generated_messages: this inbound already has a live (non-superseded) answer record' using errcode = '23505';
  end if;
  return new;
end $$;
create trigger ai_generated_messages_one_live_answer before insert on public.ai_generated_messages
  for each row execute function public.ai_generated_messages_one_live_answer();

-- 4. the ONE release writer
create function public.lc_agent_text_release_unsent(p_intent_id uuid, p_reason text, p_close_row boolean default false)
returns jsonb
language plpgsql
volatile
security definer
set search_path = pg_catalog
as $fn$
declare
  v_reason text := left(regexp_replace(coalesce(p_reason, ''), '[^A-Za-z0-9_.:-]', '_', 'g'), 60);
  v_key text := 'agent_text:' || p_intent_id::text;
  q public.send_queue%rowtype; v_row_found boolean := false; v_status text; v_md jsonb;
  v_ai uuid; v_n int := 0; v_state text; v_super boolean := false;
  v_terminal text[] := array['cancelled', 'canceled', 'expired', 'failed', 'failed_transport', 'blocked'];
  v_closable text[] := array['queued', 'scheduled', 'pending', 'ready', 'approved', 'retry', 'paused_operator_review', 'held'];
begin
  if v_reason = '' then return jsonb_build_object('ok', false, 'code', 'REASON_REQUIRED'); end if;
  perform pg_advisory_xact_lock(hashtext('lc_agent_text_release:' || p_intent_id::text));
  select * into q from public.send_queue where queue_key = v_key limit 1;
  v_row_found := q.id is not null;
  if v_row_found then
    v_status := lower(coalesce(q.queue_status, ''));
    v_md := coalesce(q.metadata, '{}'::jsonb);
    if nullif(btrim(coalesce(q.provider_message_id, '')), '') is not null or nullif(btrim(coalesce(q.textgrid_message_id, '')), '') is not null
       or q.sent_at is not null or q.delivered_at is not null
       or exists (select 1 from jsonb_each_text(v_md) e where e.key in ('provider_message_sid', 'provider_message_id', 'textgrid_message_id', 'provider_sid', 'sid') and nullif(btrim(e.value), '') is not null) then
      return jsonb_build_object('ok', false, 'code', 'PROVIDER_EVIDENCE', 'delivery_state', 'provider_accepted', 'provider_attempted', true, 'allowance_released', false);
    end if;
    if v_status in ('sent', 'delivered', 'processing', 'sending') then
      return jsonb_build_object('ok', false, 'code', 'ROW_SENT_OR_IN_FLIGHT', 'delivery_state', case when v_status in ('sent', 'delivered') then 'provider_accepted' else 'uncertain' end, 'provider_attempted', true, 'allowance_released', false);
    end if;
    if coalesce((v_md ->> 'no_sid_ambiguous_send')::boolean, false) or coalesce((v_md ->> 'ambiguous_send')::boolean, false) or v_md ->> 'delivery_possibility' = 'possible'
       or v_md #>> '{provider_error,failure_class}' = 'provider_ambiguous_accept' or v_md ->> 'failure_bucket' = 'provider_no_sid' then
      return jsonb_build_object('ok', false, 'code', 'UNCERTAIN_DELIVERY', 'delivery_state', 'uncertain', 'provider_attempted', true, 'allowance_released', false);
    end if;
    if exists (select 1 from public.seller_communication_attempts a
                where a.queue_row_id = q.id::text
                  and not (a.completed_at is not null and coalesce(a.delivery_possibility, '') = 'definitely_not_sent'
                           and nullif(btrim(coalesce(a.provider_message_id, '')), '') is null)) then
      return jsonb_build_object('ok', false, 'code', 'PROVIDER_ATTEMPT_EVIDENCE', 'delivery_state', 'uncertain', 'provider_attempted', true, 'allowance_released', false);
    end if;
    if not (v_status = any (v_terminal) or (p_close_row and v_status = any (v_closable))) then
      return jsonb_build_object('ok', false, 'code', 'ROW_STILL_LIVE', 'delivery_state', 'queued', 'provider_attempted', false, 'allowance_released', false);
    end if;
    v_state := case when v_status in ('cancelled', 'canceled') then 'cancelled' else 'not_sent' end;
    update public.send_queue
       set queue_status = case when v_status = any (v_closable) then 'cancelled' else q.queue_status end,
           paused_reason = case when v_status = any (v_closable) then 'not_sent_' || v_reason else q.paused_reason end,
           is_locked = false, lock_token = null, locked_at = null,
           metadata = v_md || jsonb_build_object('delivery_state', v_state,
                      'delivery_recovery', jsonb_build_object('delivery_state', v_state, 'reason', v_reason, 'at', clock_timestamp(), 'previous_status', v_status,
                                                              'provider_attempted', false, 'allowance_released', true, 'row_preserved', true)),
           updated_at = now()
     where id = q.id;
  else
    v_state := 'not_sent';
  end if;
  update public.idempotency_ledger set status = 'failed', failed_at = now(), last_error = left('released_not_sent:' || v_reason, 120), updated_at = now()
   where scope in ('agent_text_lead_day', 'agent_text_initiated_day', 'agent_text_global_day', 'inbound_reply') and claim_token = p_intent_id and status in ('processing', 'completed');
  get diagnostics v_n = row_count;
  select id into v_ai from public.ai_generated_messages where queue_key = v_key and record_kind = 'agent_text' limit 1;
  if v_ai is not null then
    insert into public.ai_generated_message_supersessions (ai_message_id, intent_id, queue_row_id, reason, prior_state)
    values (v_ai, p_intent_id, case when v_row_found then q.id end, v_reason, v_status) on conflict (ai_message_id) do nothing;
    v_super := true;
    insert into public.ai_generated_message_events (ai_message_id, queue_row_id, event_type, delivery_state, detail)
    select v_ai, case when v_row_found then q.id end, ev, v_state, jsonb_build_object('reason', v_reason, 'provider_attempted', false, 'allowance_released', true)
      from unnest(array['not_sent', 'superseded']) ev
     where not exists (select 1 from public.ai_generated_message_events x where x.ai_message_id = v_ai and x.event_type = ev);
  end if;
  return jsonb_build_object('ok', true, 'delivery_state', v_state, 'provider_attempted', false, 'allowance_released', true, 'ledger_rows_released', v_n,
                            'superseded', v_super, 'ai_message_id', v_ai, 'queue_row_id', case when v_row_found then q.id end, 'reason', v_reason);
end
$fn$;
comment on function public.lc_agent_text_release_unsent(uuid, text, boolean) is 'LeadCommand worker (service_role): release the reply allowance of an agent text that DEFINITIVELY never reached a provider (no provider id, no attempt evidence): reservation + cap slots failed, ai record superseded (kept), a brake-held row closed as cancelled (p_close_row). Refuses on any provider evidence or uncertainty.';
revoke all on function public.lc_agent_text_release_unsent(uuid, text, boolean) from public, anon, authenticated;
grant execute on function public.lc_agent_text_release_unsent(uuid, text, boolean) to service_role;

-- 5. the derived delivery state of every agent text (original rows untouched)
create view public.v_agent_text_delivery with (security_invoker = true) as
select m.id as ai_message_id, substr(m.queue_key, 12)::uuid as intent_id, m.inbound_message_id, q.id as queue_row_id, lower(q.queue_status) as queue_status,
       (s.ai_message_id is not null) as superseded, s.reason as superseded_reason,
       (ev.provider_evidence or coalesce(att.attempted, false)) as provider_attempted,
       case
         when q.id is null then 'not_sent'
         when lower(q.queue_status) = 'delivered' or q.delivered_at is not null or ev.carrier_delivered then 'delivered'
         when ev.provider_evidence and (lower(q.queue_status) in ('failed', 'failed_transport') or ev.carrier_undelivered) then 'failed'
         when ev.provider_evidence then 'provider_accepted'
         when coalesce((q.metadata ->> 'no_sid_ambiguous_send')::boolean, false) or coalesce((q.metadata ->> 'ambiguous_send')::boolean, false)
              or q.metadata ->> 'delivery_possibility' = 'possible' or lower(q.queue_status) in ('processing', 'sending') then 'uncertain'
         when coalesce(att.attempted, false) then (case when coalesce(att.all_definitely_not_sent, false) and lower(q.queue_status) in ('failed', 'failed_transport') then 'failed' else 'uncertain' end)
         when lower(q.queue_status) in ('cancelled', 'canceled') then 'cancelled'
         when lower(q.queue_status) in ('queued', 'scheduled', 'pending', 'ready', 'approved', 'retry') then 'queued'
         else 'not_sent'
       end as delivery_state,
       q.metadata -> 'delivery_recovery' as delivery_recovery
  from public.ai_generated_messages m
  left join public.ai_generated_message_supersessions s on s.ai_message_id = m.id
  left join public.send_queue q on q.queue_key = m.queue_key
  left join lateral (select (nullif(btrim(coalesce(q.provider_message_id, '')), '') is not null or nullif(btrim(coalesce(q.textgrid_message_id, '')), '') is not null or q.sent_at is not null) as provider_evidence,
                            exists (select 1 from public.ai_generated_message_events e where e.ai_message_id = m.id and e.event_type = 'delivered') as carrier_delivered,
                            exists (select 1 from public.ai_generated_message_events e where e.ai_message_id = m.id and e.event_type in ('undelivered', 'provider_failed')) as carrier_undelivered) ev on true
  left join lateral (select true as attempted, bool_and(a.completed_at is not null and coalesce(a.delivery_possibility, '') = 'definitely_not_sent') as all_definitely_not_sent
                       from public.seller_communication_attempts a where a.queue_row_id = q.id::text
                        and (a.provider_request_started_at is not null or nullif(btrim(coalesce(a.provider_message_id, '')), '') is not null or a.http_status is not null)) att on true
 where m.record_kind = 'agent_text';
comment on view public.v_agent_text_delivery is 'Derived delivery state of every agent text (not_sent | queued | provider_accepted | delivered | failed | cancelled | uncertain). Original rows are untouched; a superseded record stays visible with superseded = true.';
revoke all on public.v_agent_text_delivery from public, anon, authenticated;
grant select on public.v_agent_text_delivery to service_role;

-- post-conditions
do $$ begin
  if exists (select 1 from pg_constraint where conrelid = 'public.ai_generated_messages'::regclass and conname = 'ai_generated_messages_inbound_message_id_key') then raise exception 'postcondition: the blocking unique constraint is still present'; end if;
  if to_regprocedure('public.lc_agent_text_release_unsent(uuid,text,boolean)') is null then raise exception 'postcondition: release writer missing'; end if;
end $$;
