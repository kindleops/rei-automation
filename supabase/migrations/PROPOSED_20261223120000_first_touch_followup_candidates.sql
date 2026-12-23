-- ════════════════════════════════════════════════════════════════════════════
-- PROPOSED 2026-12-23 (founder 2026-12-23 "Yes, turn them on": follow-up texts to sellers who never answered the
-- first campaign text). For the first-touch silence follow-up planner
-- (apps/api/src/lib/domain/followups/first-touch-silence.js). Nothing here writes a message or sends anything.
--
-- 1. public.followup_first_touch_candidates(p_after_thread_key, p_limit, p_thread_key) — READ-ONLY. One row per
--    THREAD (E.164 thread_key): the thread's latest delivered first-touch anchor, which is either
--      * the campaign touch 1 (send_queue.touch_number = 1, use_case_template = 'ownership_check', delivered), or
--      * a delivered first-touch silence follow-up of ours (type 'followup', metadata.followup_kind = 'first_touch_silence'),
--    plus every fact the planner's pure evaluator needs to exclude it (the decision stays in the evaluator).
--    Keyset-paged by thread_key; p_thread_key narrows to one thread (the materializer / dispatch re-check).
--    SECURITY DEFINER (it reads action_gateway.lead_assignments and calls action_gateway.thread_ref_of, which
--    service_role cannot), search_path pg_catalog, pg_temp, every relation schema-qualified; EXECUTE for
--    service_role only.
-- 2. public.followup_intent_claim_except(...) — the lifecycle claim (followup_intent_claim, unchanged) with kind
--    filters (p_exclude_kinds / p_only_kinds). Fresh replies and live conversations come first (founder rule):
--    while followup_first_touch_mode is live the materializer claims every OTHER kind first and fills only the
--    remaining slots of the run with first_touch_silence (ordering, not a cap); while it is not live
--    first_touch_silence is not claimed at all.
-- 3. Partial indexes for the anchor scan (send_queue, ~34k rows) and the AGNTEI-ownership lookups
--    (action_gateway.lead_assignments, ~6.4k rows), built non-concurrently inside the transaction: a brief SHARE
--    lock on each table (well under a second at these sizes); lock_timeout 5 s makes it fail rather than queue
--    behind a long writer (then re-run the file).
--
-- APPLY IN ONE TRANSACTION (no BEGIN/COMMIT here), as the owner (postgres, a member of service_role: the
-- postcondition runs the reader AS service_role):
--   psql "$DB" --single-transaction -v ON_ERROR_STOP=1 -f PROPOSED_20261223120000_first_touch_followup_candidates.sql
-- Rollback: PROPOSED_20261223120000_first_touch_followup_candidates_rollback.sql
-- ════════════════════════════════════════════════════════════════════════════

do $$ begin
  if to_regclass('public.send_queue') is null or to_regclass('public.message_events') is null or to_regclass('public.inbox_thread_state') is null or to_regclass('public.properties') is null then raise exception 'precondition: core tables missing'; end if;
  if to_regclass('public.followup_intents') is null or to_regprocedure('public.followup_intent_claim(text,integer,integer,integer,uuid)') is null or to_regprocedure('public.followup_intent_project(text)') is null then raise exception 'precondition: the follow-up lifecycle is not applied'; end if;
  if to_regclass('public.automation_holds') is null or to_regclass('public.sms_suppression_list') is null or to_regclass('public.automation_suppressions') is null then raise exception 'precondition: suppression / hold tables missing'; end if;
  if to_regclass('action_gateway.lead_assignments') is null or to_regprocedure('action_gateway.thread_ref_of(text)') is null or to_regclass('public.agntei_supervisor_thread_locks') is null then raise exception 'precondition: AGNTEI ownership tables missing'; end if;
  if to_regprocedure('public.followup_first_touch_candidates(text,integer,text)') is not null then raise exception 'precondition: this migration is already applied'; end if;
end $$;

-- ── 1. the read-only candidate reader ────────────────────────────────────────
create function public.followup_first_touch_candidates(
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
  thread_campaigns jsonb,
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
  property_sold boolean,
  automation_hold boolean,
  agent_assigned boolean,
  supervisor_locked boolean,
  sender_status text,
  sender_health text,
  sender_found boolean,
  planned_for_anchor boolean,
  closed_for_anchor integer
)
language sql
stable
security definer
set search_path = pg_catalog, pg_temp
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
    -- every campaign that delivered a touch 1 on this thread (an excluded one anywhere excludes the thread)
    (select coalesce(jsonb_agg(distinct jsonb_build_object('id', c2.id, 'name', c2.name, 'metadata', jsonb_build_object('target_filters', c2.metadata->'target_filters'))), '[]'::jsonb)
       from public.send_queue t1 join public.campaigns c2 on c2.id = t1.campaign_id
      where t1.thread_key = a.thread_key and t1.touch_number = 1 and t1.queue_status = 'delivered'),
    coalesce(nullif(a.language, ''), nullif(a.metadata->>'language', ''), (select st.language from public.sms_templates st where st.template_id = a.template_id limit 1)),
    upper(coalesce(nullif(a.property_address_state, ''), nullif(p.property_address_state, ''))),
    upper(nullif(p.owner_address_state, '')),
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
    -- the PROPERTY is sold according to any thread (another owner phone said so)
    (a.property_id is not null and exists (select 1 from public.inbox_thread_state t2
      where t2.property_id = a.property_id and lower(coalesce(t2.disposition, '')) in ('sold', 'sold_property'))),
    exists (select 1 from public.automation_holds h
             where h.released_at is null
               and ('follow_up' = any(h.blocked_capabilities) or 'outbound_send' = any(h.blocked_capabilities))
               and (h.thread_key = a.thread_key
                    or (a.property_id is not null and h.property_id = a.property_id)
                    or (a.master_owner_id is not null and h.master_owner_id = a.master_owner_id))),
    -- AGNTEI ownership: the canonical join (lead_ref = thread_ref_of(thread_key) OR thread_id), released_at only
    (exists (select 1 from action_gateway.lead_assignments la where la.released_at is null and la.lead_ref = action_gateway.thread_ref_of(a.thread_key))
      or (t.id is not null and exists (select 1 from action_gateway.lead_assignments lb where lb.released_at is null and lb.thread_id = t.id))),
    exists (select 1 from public.agntei_supervisor_thread_locks l where l.thread_key = a.thread_key and l.released_at is null),
    lower(coalesce(n.status, '')),
    lower(coalesce(n.health_state, '')),
    (n.phone_number is not null),
    -- a follow-up intent from this anchor that is open or went out (never planned twice)
    exists (select 1 from public.followup_intents fi where fi.thread_key = a.thread_key and fi.kind = 'first_touch_silence'
             and fi.state not in ('cancelled', 'not_executable', 'superseded')
             and fi.row_spec->'metadata'->'first_touch_silence'->>'anchor_queue_row_id' = a.id::text),
    -- intents from this anchor that were closed unsent (switch off, a re-check exclusion): a later plan is a NEW
    -- intent (a new key), never a replay of the closed one; the evaluator decides whether it is eligible again
    (select count(*)::int from public.followup_intents fi where fi.thread_key = a.thread_key and fi.kind = 'first_touch_silence'
             and fi.state in ('cancelled', 'not_executable', 'superseded')
             and fi.row_spec->'metadata'->'first_touch_silence'->>'anchor_queue_row_id' = a.id::text)
  from page a
  left join public.campaigns c on c.id = a.campaign_id
  left join public.inbox_thread_state t on t.thread_key = a.thread_key
  left join public.properties p on p.property_id = a.property_id
  left join public.textgrid_numbers n on n.phone_number = a.from_phone_number::text
  order by a.thread_key
$fn$;

comment on function public.followup_first_touch_candidates(text, integer, text) is
  'READ-ONLY facts for the first-touch silence follow-up planner (first-touch-silence.js): one row per thread, the latest delivered touch-1 / first-touch follow-up anchor + exclusion facts. Keyset-paged by thread_key. SECURITY DEFINER; service_role only.';
revoke all on function public.followup_first_touch_candidates(text, integer, text) from public, anon, authenticated;
grant execute on function public.followup_first_touch_candidates(text, integer, text) to service_role;

-- ── 2. the claim with a kind exclusion (followup_intent_claim, otherwise identical) ──
create function public.followup_intent_claim_except(p_worker text, p_limit integer default 25, p_lead_seconds integer default 1800,
  p_lease_seconds integer default 300, p_intent_id uuid default null, p_exclude_kinds text[] default null, p_only_kinds text[] default null)
returns setof public.followup_intents
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $fn$
declare v_thread text;
begin
  perform set_config('lc.followup_actor', 'materializer:' || coalesce(nullif(p_worker, ''), 'unknown'), true);
  -- an exhausted attempt budget is a visible failure, never an endless silent retry
  for v_thread in
    update public.followup_intents
       set state = 'failed', reason = 'materialization_attempts_exhausted', outcome = 'failed_before_accept', next_action = 'operator_review',
           lease_token = null, lease_until = null
     where (state = 'planned' or (state = 'materializing' and lease_until < now()))
       and attempts >= max_attempts and (p_intent_id is null or id = p_intent_id)
       and (p_exclude_kinds is null or kind <> all (p_exclude_kinds))
       and (p_only_kinds is null or kind = any (p_only_kinds))
    returning thread_key
  loop
    perform public.followup_intent_project(v_thread);
  end loop;

  return query
  with c as (
    select id from public.followup_intents
     where ((state = 'planned' and next_attempt_at <= now() and due_at <= now() + make_interval(secs => greatest(0, p_lead_seconds)))
         or (state = 'materializing' and lease_until < now()))
       and attempts < max_attempts
       and (p_intent_id is null or id = p_intent_id)
       and (p_exclude_kinds is null or kind <> all (p_exclude_kinds))
       and (p_only_kinds is null or kind = any (p_only_kinds))
     order by due_at, id
     limit greatest(1, least(coalesce(p_limit, 25), 200))
     for update skip locked
  )
  update public.followup_intents f
     set state = 'materializing', lease_token = gen_random_uuid(), lease_until = now() + make_interval(secs => greatest(30, p_lease_seconds)),
         leased_by = p_worker, attempts = f.attempts + 1,
         reason = case when f.state = 'materializing' then 'lease_expired_reclaimed' else 'claimed_for_materialization' end
    from c where f.id = c.id
  returning f.*;
end $fn$;
revoke all on function public.followup_intent_claim_except(text, integer, integer, integer, uuid, text[], text[]) from public, anon, authenticated;
grant execute on function public.followup_intent_claim_except(text, integer, integer, integer, uuid, text[], text[]) to service_role;

-- ── 3. supporting partial index (non-concurrent, brief lock: see header) ────
set local lock_timeout = '5s';
create index if not exists idx_send_queue_first_touch_anchor
  on public.send_queue (thread_key, delivered_at desc)
  where queue_status = 'delivered'
    and ((touch_number = 1 and use_case_template = 'ownership_check') or (type = 'followup' and metadata->>'followup_kind' = 'first_touch_silence'));
-- the canonical AGNTEI-ownership lookups (the only existing index is (org_id, lead_ref), unusable for lead_ref alone)
create index if not exists idx_lead_assignments_open_lead_ref on action_gateway.lead_assignments (lead_ref) where released_at is null;
create index if not exists idx_lead_assignments_open_thread on action_gateway.lead_assignments (thread_id) where released_at is null and thread_id is not null;
set local lock_timeout = 0;

-- ── postcondition: the reader works AS service_role (the role the API calls it with) ──
set local role service_role;
do $$
declare n integer;
begin
  select count(*) into n from public.followup_first_touch_candidates('', 50, null);
  if n < 1 then raise exception 'postcondition: followup_first_touch_candidates returned no rows as service_role'; end if;
  if not has_function_privilege('service_role', 'public.followup_intent_claim_except(text,integer,integer,integer,uuid,text[],text[])', 'execute') then
    raise exception 'postcondition: service_role cannot execute followup_intent_claim_except';
  end if;
end $$;
reset role;
