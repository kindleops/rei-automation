-- ════════════════════════════════════════════════════════════════════════════
-- PROPOSED 2026-12-23 (founder 2026-12-23 "Yes, turn them on": follow-up texts to sellers who never answered the
-- first campaign text). READ-ONLY candidate reader for the first-touch silence follow-up planner
-- (apps/api/src/lib/domain/followups/first-touch-silence.js). It writes nothing and sends nothing.
--
-- One row per THREAD (E.164 thread_key): the thread's latest delivered first-touch anchor, which is either
--   * the campaign touch 1 (send_queue.touch_number = 1, use_case_template = 'ownership_check', delivered), or
--   * a delivered first-touch silence follow-up of ours (type 'followup', metadata.followup_kind = 'first_touch_silence'),
-- plus every fact the planner's pure evaluator needs to exclude it. Facts only: the decision stays in the evaluator.
--
-- Paged by thread_key (keyset): p_after_thread_key = the last key of the previous page ('' for the first page).
-- p_thread_key narrows to one thread (tests / targeted checks). service_role only.
--
-- APPLY IN ONE TRANSACTION (no BEGIN/COMMIT here):
--   psql "$DB" --single-transaction -v ON_ERROR_STOP=1 -f PROPOSED_20261223120000_first_touch_followup_candidates.sql
-- Rollback: PROPOSED_20261223120000_first_touch_followup_candidates_rollback.sql
-- ════════════════════════════════════════════════════════════════════════════

do $$ begin
  if to_regclass('public.send_queue') is null or to_regclass('public.message_events') is null or to_regclass('public.inbox_thread_state') is null then raise exception 'precondition: core tables missing'; end if;
  if to_regclass('public.followup_intents') is null then raise exception 'precondition: the follow-up lifecycle (followup_intents) is not applied'; end if;
  if to_regclass('public.automation_holds') is null or to_regclass('public.sms_suppression_list') is null or to_regclass('public.automation_suppressions') is null then raise exception 'precondition: suppression / hold tables missing'; end if;
  if to_regclass('action_gateway.lead_assignments') is null or to_regclass('public.agntei_supervisor_thread_locks') is null then raise exception 'precondition: AGNTEI ownership tables missing'; end if;
  if to_regprocedure('public.followup_first_touch_candidates(text,integer,text)') is not null then raise exception 'precondition: this migration is already applied'; end if;
end $$;

create or replace function public.followup_first_touch_candidates(
  p_after_thread_key text default '',
  p_limit integer default 500,
  p_thread_key text default null
)
returns table (
  anchor_id uuid,
  thread_key text,
  anchor_kind text,
  anchor_type text,
  anchor_use_case text,
  delivered_at timestamptz,
  sent_at timestamptz,
  provider_message_id text,
  campaign_id uuid,
  campaign_name text,
  campaign_status text,
  campaign_metadata jsonb,
  language text,
  property_state text,
  mailing_state text,
  from_phone_number text,
  textgrid_number_id text,
  property_id text,
  master_owner_id text,
  seller_first_name text,
  property_address text,
  agent_name text,
  timezone text,
  market text,
  prior_followups integer,
  any_inbound boolean,
  newer_outbound boolean,
  on_suppression_list boolean,
  automation_suppressed boolean,
  thread_found boolean,
  is_suppressed boolean,
  contactability_status text,
  disposition text,
  lifecycle_stage text,
  thread_status text,
  archived boolean,
  legal_hold boolean,
  automation_hold boolean,
  agent_assigned boolean,
  supervisor_locked boolean,
  sender_status text,
  sender_health text,
  sender_found boolean,
  planned_for_anchor boolean
)
language sql
stable
set search_path = public, pg_temp
as $fn$
  with anchors as (
    select distinct on (sq.thread_key) sq.*
    from public.send_queue sq
    where sq.thread_key is not null
      and sq.thread_key > coalesce(p_after_thread_key, '')
      and (p_thread_key is null or sq.thread_key = p_thread_key)
      and sq.queue_status = 'delivered'
      and (
        (sq.touch_number = 1 and sq.use_case_template = 'ownership_check' and coalesce(sq.type, '') <> 'followup')
        or (sq.type = 'followup' and sq.metadata->>'followup_kind' = 'first_touch_silence')
      )
    order by sq.thread_key, coalesce(sq.delivered_at, sq.sent_at) desc nulls last, sq.created_at desc
  ), page as (
    select * from anchors order by thread_key limit greatest(1, least(coalesce(p_limit, 500), 2000))
  )
  select
    a.id,
    a.thread_key,
    case when a.type = 'followup' then 'first_touch_followup' else 'touch_1' end,
    a.type,
    a.use_case_template,
    a.delivered_at,
    a.sent_at,
    a.provider_message_id,
    a.campaign_id,
    c.name,
    c.status,
    c.metadata,
    coalesce(nullif(a.language, ''), nullif(a.metadata->>'language', ''), (select st.language from public.sms_templates st where st.template_id = a.template_id limit 1)),
    upper(nullif(a.property_address_state, '')),
    (select upper(nullif(p.owner_address_state, '')) from public.properties p where p.property_id = a.property_id limit 1),
    a.from_phone_number::text,
    a.textgrid_number_id,
    a.property_id,
    a.master_owner_id,
    a.seller_first_name,
    a.property_address,
    a.agent_name,
    a.timezone,
    a.market,
    (select count(*)::int from public.send_queue f
      where f.thread_key = a.thread_key and f.type = 'followup' and f.metadata->>'followup_kind' = 'first_touch_silence'
        and f.queue_status not in ('cancelled', 'failed', 'failed_transport', 'undelivered', 'invalid_number', 'carrier_blocked', 'blocked')),
    -- ANY reply at any time (a responder belongs to the agents, never to a template follow-up)
    exists (select 1 from public.message_events me where me.thread_key = a.thread_key and me.direction = 'inbound'),
    -- anything we sent after the anchor (queue rows, and outbound events written by any other path)
    exists (select 1 from public.send_queue s2 where s2.thread_key = a.thread_key and s2.id <> a.id and s2.sent_at > coalesce(a.sent_at, a.delivered_at))
      or exists (select 1 from public.message_events mo where mo.thread_key = a.thread_key and mo.direction = 'outbound'
                  and coalesce(mo.event_timestamp, mo.created_at) > coalesce(a.sent_at, a.delivered_at) + interval '5 minutes'
                  and (a.provider_message_id is null or mo.provider_message_sid is distinct from a.provider_message_id)),
    exists (select 1 from public.sms_suppression_list s where (s.phone_e164 = a.thread_key or s.phone_number = a.thread_key) and s.is_active is not false),
    exists (select 1 from public.automation_suppressions s where s.phone_e164 = a.thread_key and s.status = 'active' and (s.expires_at is null or s.expires_at > now())),
    (t.id is not null),
    coalesce(t.is_suppressed, false),
    lower(coalesce(t.contactability_status, '')),
    lower(coalesce(t.disposition, '')),
    lower(coalesce(t.lifecycle_stage, '')),
    lower(coalesce(t.status, '')),
    (coalesce(t.is_archived, false) or (t.archived_at is not null and t.is_archived is not false)),
    (coalesce(t.paused_reason, '') ilike '%legal%' or coalesce(t.metadata->>'legal_hold', '') = 'true'),
    exists (select 1 from public.automation_holds h
             where h.released_at is null
               and ('follow_up' = any(h.blocked_capabilities) or 'outbound_send' = any(h.blocked_capabilities))
               and (h.thread_key = a.thread_key
                    or (a.property_id is not null and h.property_id = a.property_id)
                    or (a.master_owner_id is not null and h.master_owner_id = a.master_owner_id))),
    (t.id is not null and exists (select 1 from action_gateway.lead_assignments la where la.thread_id = t.id and la.released_at is null)),
    exists (select 1 from public.agntei_supervisor_thread_locks l where l.thread_key = a.thread_key and l.released_at is null),
    lower(coalesce(n.status, '')),
    lower(coalesce(n.health_state, '')),
    (n.phone_number is not null),
    -- a follow-up intent already planned FROM this anchor (any state): the planner never re-plans it
    exists (select 1 from public.followup_intents fi where fi.thread_key = a.thread_key and fi.kind = 'first_touch_silence'
             and fi.row_spec->'metadata'->'first_touch_silence'->>'anchor_queue_row_id' = a.id::text)
  from page a
  left join public.campaigns c on c.id = a.campaign_id
  left join public.inbox_thread_state t on t.thread_key = a.thread_key
  left join public.textgrid_numbers n on n.phone_number = a.from_phone_number
  order by a.thread_key
$fn$;

comment on function public.followup_first_touch_candidates(text, integer, text) is
  'READ-ONLY facts for the first-touch silence follow-up planner (first-touch-silence.js): one row per thread, the latest delivered touch-1 / first-touch follow-up anchor + exclusion facts. Keyset-paged by thread_key.';

revoke all on function public.followup_first_touch_candidates(text, integer, text) from public, anon, authenticated;
grant execute on function public.followup_first_touch_candidates(text, integer, text) to service_role;

-- supporting partial index for the anchor scan (touch 1 + first-touch follow-ups, delivered)
create index if not exists idx_send_queue_first_touch_anchor
  on public.send_queue (thread_key, delivered_at desc)
  where queue_status = 'delivered'
    and ((touch_number = 1 and use_case_template = 'ownership_check') or (type = 'followup' and metadata->>'followup_kind' = 'first_touch_silence'));
