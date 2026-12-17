-- Post-test: the corrected expression runs against production campaign_targets (42703 before the fix), and the function
-- no longer references the missing column.
do $$
declare n integer;
begin
  select count(*) into n from (select regexp_replace(coalesce(x.to_phone_number, ''), '\D', '', 'g') from public.campaign_targets x limit 5) q;
  if position('canonical_e164' in (select pg_get_functiondef(p.oid) from pg_proc p where p.proname = 'action_gateway_agent_lead_pool')) > 0 then
    raise exception 'action_gateway_agent_lead_pool still references canonical_e164';
  end if;
end $$;
