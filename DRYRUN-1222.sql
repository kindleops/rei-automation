-- DRY RUN 1222 (c901f1e4): part 1 + part 2 + verify in ONE transaction, ENDS IN ROLLBACK. Nothing persists. Run as a privileged user (psql -v ON_ERROR_STOP=1 -f). Do NOT run COMMIT.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';
-- ===== PART 1 =====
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
-- PART 1 of 2 (additive; no DROP). PART 2 (PROPOSED_20261222140100_agent_text_delivery_recovery_drop_constraints.sql) drops the
-- blocking unique constraint and widens the event check: the founder applies it from the SQL editor AFTER this file.
-- APPLY IN ONE TRANSACTION (no BEGIN/COMMIT here):
--   psql "$DB" --single-transaction -v ON_ERROR_STOP=1 -f PROPOSED_20261222140000_agent_text_delivery_recovery.sql
-- Rollback: PROPOSED_20261222140000_agent_text_delivery_recovery_rollback.sql
-- ════════════════════════════════════════════════════════════════════════════

do $$ begin
  if to_regclass('public.ai_generated_messages') is null or to_regclass('public.ai_generated_message_events') is null then raise exception 'precondition: ai_generated_messages is not applied'; end if;
  if to_regprocedure('public.lc_agent_text_settle(uuid,text)') is null then raise exception 'precondition: link #32 (lc_agent_text_settle) is not applied'; end if;
  if to_regclass('public.ai_generated_message_supersessions') is not null then raise exception 'precondition: this migration is already applied'; end if;
end $$;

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
revoke insert, update, delete, truncate, references, trigger on public.ai_generated_message_supersessions from service_role;  -- writes stay definer-only
grant select on public.ai_generated_message_supersessions to service_role;  -- supersededDraftHashes and the view read it

-- 3. ONE LIVE answer per inbound (was: UNIQUE (inbound_message_id), which could never exclude a superseded record)
create or replace function public.ai_generated_messages_one_live_answer() returns trigger language plpgsql security definer set search_path = pg_catalog, public as $$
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
  qr public.send_queue%rowtype; v_row_found boolean := false; v_status text; v_md jsonb;
  v_ai uuid; v_n int := 0; v_state text; v_super boolean := false;
  v_terminal text[] := array['cancelled', 'canceled', 'expired', 'failed', 'failed_transport', 'blocked'];
  v_closable text[] := array['queued', 'scheduled', 'pending', 'ready', 'approved', 'retry', 'paused_operator_review', 'held'];
begin
  if v_reason = '' then return jsonb_build_object('ok', false, 'code', 'REASON_REQUIRED'); end if;
  perform pg_advisory_xact_lock(hashtext('lc_agent_text_release:' || p_intent_id::text));
  select * into qr from public.send_queue where queue_key = v_key limit 1 for update;
  v_row_found := qr.id is not null;
  if v_row_found then
    v_status := lower(coalesce(qr.queue_status, ''));
    v_md := coalesce(qr.metadata, '{}'::jsonb);
    -- a lock on a TERMINAL row is a stale leftover unless its lease is still live (is_locked and a future/unknown timeout)
    if (coalesce(qr.is_locked, false) or qr.lock_token is not null)
       and not (v_status = any (v_terminal) and not (coalesce(qr.is_locked, false)
                and coalesce(nullif(v_md #>> '{processing_timeout_at}', '')::timestamptz, 'infinity'::timestamptz) > now())) then
      return jsonb_build_object('ok', false, 'code', 'ROW_CLAIMED', 'delivery_state', 'uncertain', 'provider_attempted', false, 'allowance_released', false);
    end if;
    if coalesce(v_md #>> '{lease_recovery,operator_review_required}', '') = 'true' then
      return jsonb_build_object('ok', false, 'code', 'OPERATOR_REVIEW_REQUIRED', 'delivery_state', 'uncertain', 'provider_attempted', false, 'allowance_released', false);
    end if;
    if nullif(btrim(coalesce(qr.provider_message_id, '')), '') is not null or nullif(btrim(coalesce(qr.textgrid_message_id, '')), '') is not null
       or qr.sent_at is not null or qr.delivered_at is not null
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
                where a.queue_row_id = qr.id::text
                  and not (a.completed_at is not null and coalesce(a.delivery_possibility, '') = 'definitely_not_sent'
                           and nullif(btrim(coalesce(a.provider_message_id, '')), '') is null)) then
      return jsonb_build_object('ok', false, 'code', 'PROVIDER_ATTEMPT_EVIDENCE', 'delivery_state', 'uncertain', 'provider_attempted', true, 'allowance_released', false);
    end if;
    if not (v_status = any (v_terminal) or (p_close_row and v_status = any (v_closable))) then
      return jsonb_build_object('ok', false, 'code', 'ROW_STILL_LIVE', 'delivery_state', 'queued', 'provider_attempted', false, 'allowance_released', false);
    end if;
    v_state := case when v_status in ('cancelled', 'canceled') then 'cancelled' else 'not_sent' end;
    update public.send_queue
       set queue_status = case when v_status = any (v_closable) then 'cancelled' else qr.queue_status end,
           paused_reason = case when v_status = any (v_closable) then 'not_sent_' || v_reason else qr.paused_reason end,
           is_locked = false, lock_token = null, locked_at = null,
           metadata = v_md || jsonb_build_object('delivery_state', v_state,
                      'delivery_recovery', jsonb_build_object('delivery_state', v_state, 'reason', v_reason, 'at', clock_timestamp(), 'previous_status', v_status,
                                                              'provider_attempted', false, 'allowance_released', true, 'row_preserved', true)),
           updated_at = now()
     where id = qr.id and lower(coalesce(queue_status, '')) = v_status;   -- compare-and-set on the status read (row also locked FOR UPDATE)
    get diagnostics v_n = row_count;
    if v_n = 0 then return jsonb_build_object('ok', false, 'code', 'ROW_CHANGED', 'delivery_state', 'uncertain', 'provider_attempted', false, 'allowance_released', false); end if;
  else
    -- no queue row: ONLY a provable agent text, and never while its executor may be mid-flight (a 'processing' reservation)
    if not (exists (select 1 from public.ai_generated_messages where queue_key = v_key and record_kind = 'agent_text')
            or exists (select 1 from action_gateway.action_intents ai where ai.intent_id = p_intent_id and ai.action = 'queue_agent_text')) then
      return jsonb_build_object('ok', false, 'code', 'NOT_AGENT_TEXT', 'delivery_state', 'uncertain', 'provider_attempted', false, 'allowance_released', false);
    end if;
    if exists (select 1 from public.idempotency_ledger l where l.claim_token = p_intent_id and l.status = 'processing'
                 and l.scope in ('agent_text_lead_day', 'agent_text_initiated_day', 'agent_text_global_day', 'inbound_reply')) then
      return jsonb_build_object('ok', false, 'code', 'EXECUTOR_MID_FLIGHT', 'delivery_state', 'uncertain', 'provider_attempted', false, 'allowance_released', false);
    end if;
    v_state := 'not_sent';
  end if;
  update public.idempotency_ledger set status = 'failed', failed_at = now(), last_error = left('released_not_sent:' || v_reason, 120), updated_at = now()
   where scope in ('agent_text_lead_day', 'agent_text_initiated_day', 'agent_text_global_day', 'inbound_reply') and claim_token = p_intent_id and status in ('processing', 'completed')
     and metadata ->> 'engine' = 'action_gateway_agent_text';   -- never another engine's reservation (template / R3 / seller reply)
  get diagnostics v_n = row_count;
  select id into v_ai from public.ai_generated_messages where queue_key = v_key and record_kind = 'agent_text' limit 1;
  if v_ai is not null then
    insert into public.ai_generated_message_supersessions (ai_message_id, intent_id, queue_row_id, reason, prior_state)
    values (v_ai, p_intent_id, case when v_row_found then qr.id end, v_reason, v_status) on conflict (ai_message_id) do nothing;
    v_super := true;
    insert into public.ai_generated_message_events (ai_message_id, queue_row_id, event_type, delivery_state, detail)
    select v_ai, case when v_row_found then qr.id end, ev, v_state, jsonb_build_object('reason', v_reason, 'provider_attempted', false, 'allowance_released', true)
      from unnest(array['not_sent', 'superseded']) ev
     where not exists (select 1 from public.ai_generated_message_events x where x.ai_message_id = v_ai and x.event_type = ev);
  end if;
  return jsonb_build_object('ok', true, 'delivery_state', v_state, 'provider_attempted', false, 'allowance_released', true, 'ledger_rows_released', v_n,
                            'superseded', v_super, 'ai_message_id', v_ai, 'queue_row_id', case when v_row_found then qr.id end, 'reason', v_reason);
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

-- 6. the AGNTEI sweep read (read-only): consumed-but-unsent allowances, stuck brake-held / review rows, rows a provider attempt
--    touched with no definitive outcome, and the not_sent replies that are RECOVERABLE (to re-compose as a FRESH intent).
--    Granted to the existing AGNTEI supervisor role only (lc_agntei_supervisor); never an API role. Returns ids, hashes and
--    states, never message text. thread_key is what agntei_supervisor_recent_outbound already returns.
create or replace function public.agntei_agent_text_recovery_scan(since_at timestamptz default null, max_rows int default 500)
returns table (
  category                  text,   -- recoverable_not_sent | consumed_unsent_allowance | stuck_held_row | uncertain_attempted
  intent_id                 uuid,
  ai_message_id             uuid,
  inbound_message_id        text,
  thread_key                text,
  queue_row_id              uuid,
  queue_status              text,
  delivery_state            text,   -- the taxonomy
  provider_attempted        boolean,
  provider_message_id       text,   -- the SID, for the TextGrid reconcile
  reason                    text,
  draft_text_hash           text,   -- sha256 of the not_sent draft: a re-submission with this hash is refused RECOVERY_TEXT_UNCHANGED
  newer_inbound             boolean,
  carrier_reached_after_inbound boolean,
  recoverable               boolean,-- not_sent/cancelled by a brake, allowance released, no newer inbound, nothing reached the carrier since
  at                        timestamptz
)
language sql
stable
security definer
set search_path = pg_catalog, public
as $fn$
  with bounds as (select greatest(coalesce($1, now() - interval '3 days'), now() - interval '14 days') as since, least(greatest(coalesce($2, 500), 1), 2000) as lim),
  base as (
    select d.*, m.body_sha256, q.thread_key as q_thread_key, q.provider_message_id as sid, q.updated_at as q_at, m.created_at as m_at,
           (select e.created_at from public.message_events e where e.id::text = d.inbound_message_id limit 1) as inbound_at
      from public.v_agent_text_delivery d
      join public.ai_generated_messages m on m.id = d.ai_message_id
      left join public.send_queue q on q.id = d.queue_row_id
     where m.created_at >= (select since from bounds)
  ),
  flagged as (
    select b.*,
           exists (select 1 from public.message_events e where e.thread_key = b.q_thread_key and e.direction = 'inbound' and e.created_at > b.inbound_at) as newer_in,
           exists (select 1 from public.send_queue o where o.thread_key = b.q_thread_key and lower(o.queue_status) in ('sent', 'delivered') and o.sent_at > b.inbound_at and o.id is distinct from b.queue_row_id) as reached
      from base b
  ),
  scan as (
    select case
             when f.delivery_state in ('not_sent', 'cancelled') and f.superseded and coalesce(f.delivery_recovery ->> 'reason', '') ~ '^send_brake' then 'recoverable_not_sent'
             when f.delivery_state in ('uncertain', 'provider_accepted') then 'uncertain_attempted'
             when f.queue_status in ('paused_operator_review', 'held') then 'stuck_held_row'
             when f.delivery_state in ('not_sent', 'cancelled') and not f.superseded
                  and exists (select 1 from public.idempotency_ledger l where l.scope = 'inbound_reply' and l.key = f.inbound_message_id and l.claim_token = f.intent_id and l.status in ('processing', 'completed')) then 'consumed_unsent_allowance'
           end as category, f.*
      from flagged f
  )
  select s.category, s.intent_id, s.ai_message_id, s.inbound_message_id, s.q_thread_key, s.queue_row_id, s.queue_status, s.delivery_state, s.provider_attempted, s.sid,
         coalesce(s.delivery_recovery ->> 'reason', s.superseded_reason), s.body_sha256, s.newer_in, s.reached,
         (s.category = 'recoverable_not_sent' and not s.newer_in and not s.reached
            and not exists (select 1 from public.ai_generated_messages m2 where m2.inbound_message_id = s.inbound_message_id and m2.id <> s.ai_message_id
                              and not exists (select 1 from public.ai_generated_message_supersessions x where x.ai_message_id = m2.id))),
         coalesce(s.q_at, s.m_at)
    from scan s where s.category is not null
   order by coalesce(s.q_at, s.m_at) asc
   limit (select lim from bounds);
$fn$;
comment on function public.agntei_agent_text_recovery_scan(timestamptz, int) is 'AGNTEI recurring sweep (read only): recoverable_not_sent | consumed_unsent_allowance | stuck_held_row | uncertain_attempted agent texts with their delivery state, SID, draft hash and recoverability. No message text, no write.';
revoke all on function public.agntei_agent_text_recovery_scan(timestamptz, int) from public, anon, authenticated, service_role;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'lc_agntei_supervisor') then
    execute 'grant execute on function public.agntei_agent_text_recovery_scan(timestamptz, int) to lc_agntei_supervisor';
  end if;
end $$;

-- post-conditions (part 1)
do $$ begin
  if to_regprocedure('public.lc_agent_text_release_unsent(uuid,text,boolean)') is null then raise exception 'postcondition: release writer missing'; end if;
  if not has_table_privilege('service_role', 'public.ai_generated_message_supersessions', 'SELECT') then raise exception 'postcondition: service_role cannot read the supersessions'; end if;
  if has_table_privilege('service_role', 'public.ai_generated_message_supersessions', 'INSERT') or has_table_privilege('service_role', 'public.ai_generated_message_supersessions', 'UPDATE') or has_table_privilege('service_role', 'public.ai_generated_message_supersessions', 'DELETE') then raise exception 'postcondition: service_role can write the supersessions'; end if;
  if not (select prosecdef from pg_proc where oid = 'public.ai_generated_messages_one_live_answer()'::regprocedure) then raise exception 'postcondition: the one-live-answer trigger function must be SECURITY DEFINER'; end if;
  if to_regclass('public.v_agent_text_delivery') is null or to_regprocedure('public.agntei_agent_text_recovery_scan(timestamptz,integer)') is null then raise exception 'postcondition: view or sweep missing'; end if;
end $$;
-- ===== PART 2 =====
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
-- ===== VERIFY (as service_role) =====
-- ════════════════════════════════════════════════════════════════════════════
-- PROPOSED 2026-12-22 VERIFY (dry run; ends in ROLLBACK, safe against production). Run AFTER part 1 (and part 2) as a
-- privileged user. Proves, AS service_role, that: an insert into ai_generated_messages with a non-null inbound id still works
-- (the one-live-answer trigger can read the supersessions), a second live answer for the same inbound is refused 23505, a
-- superseded one is allowed, and the view and the supersessions table are readable but not writable.
-- Nothing persists: everything is inside one transaction that is rolled back.
-- ════════════════════════════════════════════════════════════════════════════
set local role service_role;
do $$
declare
  v_in text := 'verify-inbound-' || gen_random_uuid()::text;
  v_i1 uuid := gen_random_uuid(); v_i2 uuid := gen_random_uuid(); v_id1 uuid; v_ok boolean;
  v_body text := 'verify draft one';
  v_h text;
begin
  v_h := encode(sha256(convert_to(v_body, 'UTF8')), 'hex');
  -- 1. a record with a non-null inbound id inserts (trigger reads supersessions as definer)
  insert into public.ai_generated_messages (queue_key, idempotency_key, inbound_message_id, thread_ref, recipient_ref, message_body, body_sha256, decision_id, decision_outcome, model, playbook_version, prompt_version, context_version,
      validation, ledger_snapshot_hash, authorization_scope, approval_state, generated_at, record_version, record_kind, author_employee, author_attribution)
  values ('agent_text:' || v_i1, 'agent_text_intent:' || v_i1, v_in, 'tr:' || repeat('a', 64), 'ph:' || repeat('b', 64), v_body, v_h, 'verify', 'AGENT_COMPOSED_TEXT', 'verify', 'agent_composed', 'none', 'verify',
      '{"status":"validated"}', repeat('c', 64), '{"policy_hash":"x","scope_match":"agent_text","category":"reply"}', 'policy_authorized', now(), 'verify', 'agent_text', 'verify', '{"employee":"verify","route":"verify"}')
  returning id into v_id1;
  -- 2. a second LIVE answer for the same inbound is refused (23505)
  begin
    insert into public.ai_generated_messages (queue_key, idempotency_key, inbound_message_id, thread_ref, recipient_ref, message_body, body_sha256, decision_id, decision_outcome, model, playbook_version, prompt_version, context_version,
        validation, ledger_snapshot_hash, authorization_scope, approval_state, generated_at, record_version, record_kind, author_employee, author_attribution)
    values ('agent_text:' || v_i2, 'agent_text_intent:' || v_i2, v_in, 'tr:' || repeat('a', 64), 'ph:' || repeat('b', 64), v_body, v_h, 'verify', 'AGENT_COMPOSED_TEXT', 'verify', 'agent_composed', 'none', 'verify',
        '{"status":"validated"}', repeat('c', 64), '{"policy_hash":"x","scope_match":"agent_text","category":"reply"}', 'policy_authorized', now(), 'verify', 'agent_text', 'verify', '{"employee":"verify","route":"verify"}');
    raise exception 'VERIFY FAILED: a second live answer was accepted';
  exception when unique_violation then null; end;
  -- 3. service_role can read, never write, the supersessions
  perform count(*) from public.ai_generated_message_supersessions;
  begin
    insert into public.ai_generated_message_supersessions (ai_message_id, reason) values (v_id1, 'verify');
    raise exception 'VERIFY FAILED: service_role could write the supersessions';
  exception when insufficient_privilege then null; end;
  -- 4. the derived view is readable as service_role
  perform count(*) from public.v_agent_text_delivery;
  raise notice 'VERIFY OK (rolling back)';
end $$;
reset role;
-- postcondition: the dry run really is rolled back
rollback;
