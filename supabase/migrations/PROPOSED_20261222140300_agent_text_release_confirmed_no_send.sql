-- ════════════════════════════════════════════════════════════════════════════
-- PROPOSED 2026-12-22 PART 3: release writer for a TEXTGRID-PROVEN no-send (founder 2026-12-22 live finding: a row the runner
-- claimed and the brake then held has attempt evidence but no SID; the TextGrid message list shows nothing left).
-- Adds the 4-argument overload lc_agent_text_release_unsent(uuid, text, boolean, boolean). With p_confirmed_no_send = true
-- (reason MUST be 'textgrid_confirmed_no_send'; the API verified TextGrid) ONLY the attempt-ledger and ambiguity refusals are
-- relaxed (an attempt carrying a provider id, a provider response or an http status is STILL refused). Still refused: any provider id / sent_at / delivered_at, in-flight or sent status, a live claim, an operator-review
-- row, a non-agent-text intent, a mid-flight executor, a changed row. The 3-argument writer is untouched. Additive; no DROP.
-- Rollback: PROPOSED_20261222140300_agent_text_release_confirmed_no_send_rollback.sql
-- ════════════════════════════════════════════════════════════════════════════
do $$ begin
  if to_regprocedure('public.lc_agent_text_release_unsent(uuid,text,boolean)') is null then raise exception 'precondition: part 1 is not applied'; end if;
  if to_regprocedure('public.lc_agent_text_release_unsent(uuid,text,boolean,boolean)') is not null then raise exception 'precondition: this part is already applied'; end if;
end $$;

create function public.lc_agent_text_release_unsent(p_intent_id uuid, p_reason text, p_close_row boolean, p_confirmed_no_send boolean)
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
  if coalesce(p_confirmed_no_send, false) and v_reason <> 'textgrid_confirmed_no_send' then return jsonb_build_object('ok', false, 'code', 'REASON_MISMATCH'); end if;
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
    if not coalesce(p_confirmed_no_send, false) and (coalesce((v_md ->> 'no_sid_ambiguous_send')::boolean, false) or coalesce((v_md ->> 'ambiguous_send')::boolean, false) or v_md ->> 'delivery_possibility' = 'possible'
       or v_md #>> '{provider_error,failure_class}' = 'provider_ambiguous_accept' or v_md ->> 'failure_bucket' = 'provider_no_sid') then
      return jsonb_build_object('ok', false, 'code', 'UNCERTAIN_DELIVERY', 'delivery_state', 'uncertain', 'provider_attempted', true, 'allowance_released', false);
    end if;
    -- hard provider evidence on ANY attempt (a provider id, a provider response, an http status) is refused even for a TextGrid-proven no-send;
    -- only unresolved / ambiguity-only attempts are relaxed
    if exists (select 1 from public.seller_communication_attempts a
                where a.queue_row_id = qr.id::text
                  and (case when coalesce(p_confirmed_no_send, false)
                            then (nullif(btrim(coalesce(a.provider_message_id, '')), '') is not null or a.provider_response_received_at is not null or a.http_status is not null)
                            else not (a.completed_at is not null and coalesce(a.delivery_possibility, '') = 'definitely_not_sent'
                                      and nullif(btrim(coalesce(a.provider_message_id, '')), '') is null) end)) then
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
                                                              'provider_attempted', false, 'allowance_released', true, 'row_preserved', true, 'textgrid_confirmed_no_send', coalesce(p_confirmed_no_send, false))),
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
comment on function public.lc_agent_text_release_unsent(uuid, text, boolean, boolean) is 'As the 3-argument writer, plus p_confirmed_no_send (reason textgrid_confirmed_no_send): relaxes only the attempt-ledger / ambiguity refusals for a row TextGrid proved never sent. LeadCommand worker (service_role) only.';
revoke all on function public.lc_agent_text_release_unsent(uuid, text, boolean, boolean) from public, anon, authenticated;
grant execute on function public.lc_agent_text_release_unsent(uuid, text, boolean, boolean) to service_role;
do $$ begin
  if to_regprocedure('public.lc_agent_text_release_unsent(uuid,text,boolean,boolean)') is null then raise exception 'postcondition: overload missing'; end if;
  if not has_function_privilege('service_role', 'public.lc_agent_text_release_unsent(uuid,text,boolean,boolean)', 'EXECUTE') or has_function_privilege('anon', 'public.lc_agent_text_release_unsent(uuid,text,boolean,boolean)', 'EXECUTE') then raise exception 'postcondition: grants wrong'; end if;
end $$;
