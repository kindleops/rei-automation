-- VERIFY for PROPOSED_20261128120000_agntei_supervisor_leadcommand.sql: read-only "check | ok | detail" rows.
-- Any ok = f fails. Safe to run on production after the apply (it reads the catalog only).
begin;
select 'role exists, NOLOGIN NOINHERIT, no privileged attribute' as check,
       coalesce((select not (rolcanlogin or rolinherit or rolsuper or rolcreatedb or rolcreaterole or rolreplication or rolbypassrls)
                   from pg_roles where rolname = 'lc_agntei_supervisor'), false) as ok,
       '' as detail
union all
select 'authenticator can switch to the role',
       exists (select 1 from pg_roles where rolname = 'lc_agntei_supervisor') and pg_has_role('authenticator', 'lc_agntei_supervisor', 'member'),
       ''
union all
select 'role is a member of no role',
       not exists (select 1 from pg_auth_members m join pg_roles r on r.oid = m.member where r.rolname = 'lc_agntei_supervisor'),
       ''
union all
select 'role has no privilege on any public relation',
       not exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
                    where n.nspname = 'public'
                      -- CASE guards the call (the planner may evaluate it before the other filters)
                      and case when c.relkind in ('r', 'v', 'm', 'p', 'f') and exists (select 1 from pg_roles where rolname = 'lc_agntei_supervisor')
                               then has_table_privilege('lc_agntei_supervisor', c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
                               else false end),
       ''
union all
select 'role EXECUTE grants (by name) are exactly the four contract functions',
       coalesce((select array_agg(p.oid::regprocedure::text order by p.oid::regprocedure::text)
                   from pg_proc p cross join lateral aclexplode(p.proacl) a join pg_roles r on r.oid = a.grantee
                  where p.proacl is not null and r.rolname = 'lc_agntei_supervisor' and a.privilege_type = 'EXECUTE')
                = array['agntei_supervisor_beat(timestamp with time zone,integer,boolean,text)',
                        'agntei_supervisor_halt(text)',
                        'agntei_supervisor_lock_thread(text,text)',
                        'agntei_supervisor_recent_outbound(timestamp with time zone,integer)'], false),
       ''
union all
select 'contract functions are SECURITY DEFINER with a pinned search_path',
       (select count(*) = 6 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
         where n.nspname = 'public' and p.prosecdef
           and p.proname in ('agntei_supervisor_recent_outbound', 'agntei_supervisor_beat', 'agntei_supervisor_halt',
                             'agntei_supervisor_lock_thread', 'agntei_supervisor_gate_status', 'agntei_supervisor_thread_lock_status')
           and exists (select 1 from unnest(p.proconfig) c where c like 'search_path=%')),
       ''
union all
select 'no API role executes a contract function',
       not (has_function_privilege('anon', 'public.agntei_supervisor_halt(text)', 'EXECUTE')
            or has_function_privilege('authenticated', 'public.agntei_supervisor_halt(text)', 'EXECUTE')
            or has_function_privilege('service_role', 'public.agntei_supervisor_halt(text)', 'EXECUTE')
            or has_function_privilege('service_role', 'public.agntei_supervisor_beat(timestamptz,int,boolean,text)', 'EXECUTE')
            or has_function_privilege('service_role', 'public.agntei_supervisor_lock_thread(text,text)', 'EXECUTE')
            or has_function_privilege('anon', 'public.agntei_supervisor_recent_outbound(timestamptz,int)', 'EXECUTE')),
       ''
union all
select 'service_role reads the gate status and thread locks',
       has_function_privilege('service_role', 'public.agntei_supervisor_gate_status()', 'EXECUTE')
       and has_function_privilege('service_role', 'public.agntei_supervisor_thread_lock_status(text[])', 'EXECUTE'),
       ''
union all
select 'no API role writes a supervisor table',
       not (has_table_privilege('service_role', 'public.agntei_supervisor_beats', 'INSERT, UPDATE, DELETE, TRUNCATE')
            or has_table_privilege('service_role', 'public.agntei_supervisor_thread_locks', 'INSERT, UPDATE, DELETE, TRUNCATE')
            or has_table_privilege('service_role', 'public.agntei_supervisor_events', 'INSERT, UPDATE, DELETE, TRUNCATE')
            or has_table_privilege('authenticated', 'public.agntei_supervisor_beats', 'SELECT, INSERT, UPDATE, DELETE')
            or has_table_privilege('anon', 'public.agntei_supervisor_beats', 'SELECT, INSERT, UPDATE, DELETE')),
       ''
union all
select 'append-only triggers present',
       (select count(*) = 7 from pg_trigger t
         where not t.tgisinternal and t.tgname in ('agntei_supervisor_beats_append_only', 'agntei_supervisor_beats_no_truncate',
               'agntei_supervisor_events_append_only', 'agntei_supervisor_events_no_truncate',
               'agntei_supervisor_thread_locks_no_delete', 'agntei_supervisor_thread_locks_no_truncate',
               'agntei_supervisor_thread_locks_update_guard')),
       '';
rollback;
