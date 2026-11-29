-- POSTTEST after PROPOSED_20261128120000_agntei_supervisor_leadcommand_rollback.sql. DISPOSABLE DATABASE ONLY.
-- Read-only, ends in ROLLBACK. Proves the rollback removed every object and the role, and left
-- system_control, send_queue and message_events in place.
begin;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'lc_agntei_supervisor') then raise exception 'after the revert: role still exists'; end if;
  if to_regclass('public.agntei_supervisor_beats') is not null or to_regclass('public.agntei_supervisor_thread_locks') is not null
     or to_regclass('public.agntei_supervisor_events') is not null then
    raise exception 'after the revert: a supervisor table still exists';
  end if;
  if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname like 'agntei\_supervisor\_%') then
    raise exception 'after the revert: an agntei_supervisor_* function still exists';
  end if;
  if to_regclass('public.system_control') is null or to_regclass('public.send_queue') is null or to_regclass('public.message_events') is null then
    raise exception 'after the revert: a prerequisite table was dropped';
  end if;
end $$;
rollback;
