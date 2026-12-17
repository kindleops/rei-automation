-- Founder 2026-12-17: "Fix the LeadCommand lead-pool connection. Ten days without new leads entering AGNTEI is unacceptable."
-- action_gateway_agent_lead_pool (PROPOSED_20261029100000, lines 1295-1297) reads campaign_targets.canonical_e164, a column that
-- production campaign_targets does not have (only inbox_thread_state has it). plpgsql binds columns at run time, so every call
-- since it was created raised 42703 and the gateway reported INTERNAL (3,084 calls, 0 successes). This redefinition is the live
-- body with that one expression corrected: coalesce(x.to_phone_number, x.canonical_e164, '') -> coalesce(x.to_phone_number, '').
-- Nothing else changes (arguments, return shape, security definer, search_path, row rules, limits).
CREATE OR REPLACE FUNCTION public.action_gateway_agent_lead_pool(p_market text, p_limit integer, p_after text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
declare v_lim integer := greatest(1, least(coalesce(p_limit, 50), 100)); v_rows jsonb;
begin
  if action_gateway.request_org() is null or nullif(btrim(coalesce(p_market, '')), '') is null then return null; end if;
  with tg as (
    select x.id, x.property_id, x.market, x.prospect_id, x.master_owner_id, x.target_status, x.routing_status, x.identity_status, x.suppression_status,
           case when length(regexp_replace(coalesce(x.to_phone_number, ''), '\D', '', 'g')) = 10 then '+1' || regexp_replace(coalesce(x.to_phone_number, ''), '\D', '', 'g')
                when length(regexp_replace(coalesce(x.to_phone_number, ''), '\D', '', 'g')) = 11 and left(regexp_replace(coalesce(x.to_phone_number, ''), '\D', '', 'g'), 1) = '1'
                  then '+' || regexp_replace(coalesce(x.to_phone_number, ''), '\D', '', 'g') end as phone
      from public.campaign_targets x where lower(btrim(coalesce(x.market, ''))) = lower(btrim(p_market))),
  rows_ as (
    select 'ct:' || tg.id::text as row_key, tg.property_id, tg.id as campaign_target_id, s.id as thread_id, tg.market, tg.phone, tg.prospect_id, tg.master_owner_id,
           jsonb_build_object('target_status', tg.target_status, 'routing_status', tg.routing_status, 'identity_status', tg.identity_status, 'suppression_status', tg.suppression_status) as target
      from tg left join lateral (select s.id from public.inbox_thread_state s where s.thread_key = tg.phone order by s.id limit 1) s on true
     where tg.phone is not null
    union all
    select 'th:' || s.id::text, s.property_id, null::uuid, s.id, to_jsonb(s) ->> 'market', s.thread_key, to_jsonb(s) ->> 'prospect_id', to_jsonb(s) ->> 'master_owner_id', null::jsonb
      from public.inbox_thread_state s
     where lower(btrim(coalesce(to_jsonb(s) ->> 'market', ''))) = lower(btrim(p_market))
       and not exists (select 1 from tg where tg.phone = s.thread_key))
  select coalesce(jsonb_agg(to_jsonb(r) order by r.row_key), '[]'::jsonb) into v_rows
    from (select * from rows_ where row_key > coalesce(p_after, '') order by row_key limit v_lim + 1) r;
  return jsonb_build_object('rows', (select coalesce(jsonb_agg(e), '[]'::jsonb) from (select e from jsonb_array_elements(v_rows) with ordinality t(e, n) where n <= v_lim) z),
                            'has_more', jsonb_array_length(v_rows) > v_lim);
end
$function$;
