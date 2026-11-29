-- PRETEST for PROPOSED_20261128120000_agntei_supervisor_leadcommand.sql. DISPOSABLE DATABASE ONLY:
-- run by scripts/db/run-migration-test.mjs, never against production.
-- It is read-only and ends in ROLLBACK. The runner proves it leaves no trace.
-- Asserts the prerequisites the apply relies on:
--   * PostgREST's authenticator role exists; lc_agntei_supervisor does not exist yet;
--   * public.system_control (key primary key / unique, value, updated_at);
--   * public.send_queue and public.message_events with every column agntei_supervisor_recent_outbound binds to;
--   * public.sms_suppression_list (read through to_jsonb, so only the table is required);
--   * none of the agntei_supervisor_* objects exist yet.
begin;
do $$
declare
  problems text[] := '{}';
  c text;
  sq_cols text[] := array['id','queue_key','queue_status','created_at','sent_at','thread_key','to_phone_number','use_case_template','message_type','metadata','source','type','message_body','rendered_message','message_text','failed_reason'];
  me_cols text[] := array['id','direction','event_type','message_body','thread_key','queue_id','metadata','created_at','sent_at'];
begin
  if not exists (select 1 from pg_roles where rolname = 'authenticator') then problems := problems || 'authenticator missing'::text; end if;
  if exists (select 1 from pg_roles where rolname = 'lc_agntei_supervisor') then problems := problems || 'lc_agntei_supervisor already exists'::text; end if;
  if to_regclass('public.system_control') is null then
    problems := problems || 'missing public.system_control'::text;
  else
    foreach c in array array['key','value','updated_at'] loop
      if not exists (select 1 from pg_attribute where attrelid = 'public.system_control'::regclass and attname = c and not attisdropped) then
        problems := problems || ('system_control.' || c || ' missing');
      end if;
    end loop;
    if not exists (select 1 from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = i.indkey[0]
                    where i.indrelid = 'public.system_control'::regclass and i.indisunique and i.indnatts = 1 and a.attname = 'key') then
      problems := problems || 'system_control.key is not unique (halt upserts on it)'::text;
    end if;
  end if;
  if to_regclass('public.send_queue') is null then
    problems := problems || 'missing public.send_queue'::text;
  else
    foreach c in array sq_cols loop
      if not exists (select 1 from pg_attribute where attrelid = 'public.send_queue'::regclass and attname = c and not attisdropped) then
        problems := problems || ('send_queue.' || c || ' missing');
      end if;
    end loop;
  end if;
  if to_regclass('public.message_events') is null then
    problems := problems || 'missing public.message_events'::text;
  else
    foreach c in array me_cols loop
      if not exists (select 1 from pg_attribute where attrelid = 'public.message_events'::regclass and attname = c and not attisdropped) then
        problems := problems || ('message_events.' || c || ' missing');
      end if;
    end loop;
  end if;
  if to_regclass('public.sms_suppression_list') is null then problems := problems || 'missing public.sms_suppression_list'::text; end if;
  foreach c in array array['agntei_supervisor_beats','agntei_supervisor_thread_locks','agntei_supervisor_events'] loop
    if to_regclass('public.' || c) is not null then problems := problems || ('public.' || c || ' already exists'); end if;
  end loop;
  if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname like 'agntei\_supervisor\_%') then
    problems := problems || 'an agntei_supervisor_* function already exists'::text;
  end if;
  if array_length(problems, 1) > 0 then raise exception 'pretest: %', array_to_string(problems, '; '); end if;
  raise notice 'pretest: prerequisites present';
end $$;
rollback;
