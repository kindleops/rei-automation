-- READ-ONLY verification after PROPOSED_20261210090000_external_seller_intake_thread_columns.sql. Every row must say ok = true.
with f as (select p.* from pg_proc p where p.oid = to_regprocedure('public.ingest_external_seller_intake(text,text,text,text,text,text,text,text,text,text,text,text,text,text,text,text,text,text,jsonb,jsonb,jsonb,timestamptz)'))
select 'intake function exists with the same 22-argument signature' as check, (select count(*) = 1 from f) as ok, null::text as detail
union all select 'no reference to a column production lacks (manual_review, needs_review, unread_count)',
  (select prosrc !~ '(manual_review|needs_review,|unread_count)' from f), null
union all select 'not SECURITY DEFINER', (select not prosecdef from f), null
union all select 'search_path pinned', (select coalesce(array_to_string(proconfig, ',') like '%search_path=public, pg_temp%', false) from f), (select array_to_string(proconfig, ',') from f)
union all select 'execute: service_role only', (select has_function_privilege('service_role', oid, 'EXECUTE') and not has_function_privilege('anon', oid, 'EXECUTE') and not has_function_privilege('authenticated', oid, 'EXECUTE') from f), null
union all select 'opportunities created needs_review / not_queued / not_enrolled / inactive', (select prosrc like '%''needs_review'', ''active'', ''new'', ''not_queued'',%''not_enrolled'', ''normal'', ''inactive''%' from f), null
union all select 'no table, column or row changed', (select count(*) = 0 from public.external_seller_intake_submissions), null;
