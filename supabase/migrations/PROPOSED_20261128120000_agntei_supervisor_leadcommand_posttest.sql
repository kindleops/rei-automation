-- POSTTEST for PROPOSED_20261128120000_agntei_supervisor_leadcommand.sql. DISPOSABLE DATABASE ONLY.
-- Runs after the apply, inside BEGIN … ROLLBACK (it leaves nothing behind). Proves, as the role itself:
--   * lc_agntei_supervisor: NOLOGIN NOINHERIT, no privileged attribute, member of no role, granted to authenticator;
--     no privilege on any public relation; EXECUTE granted directly on exactly the four contract functions;
--   * beat stores a row and refuses a beat far from the database clock or without a signature;
--   * halt sets queue_emergency_stop_at with a supervisor audit row and keeps a stop that is already active;
--   * a later ok beat clears neither the halt nor a lock;
--   * lock_thread is idempotent; the lock status read (service_role) matches the same thread in any phone format;
--   * the role cannot read or write any table, cannot read the gate status, and nobody can delete a lock or audit row;
--   * recent_outbound: newest first, max_rows truncation drops the oldest, manual vs automated, body_hash in the
--     AGNTEI format (first 24 hex of sha256 over the normalized body), the mirrored message_events row is not
--     reported twice, contact_closed_at and thread_locked_at are filled;
--   * beat retention: a beat older than 7 days is pruned by the next beat; a younger one cannot be deleted.
begin;

-- ── fixtures (as the owner) ────────────────────────────────────────────────────────────────────────────
insert into public.system_control (key, value) values ('queue_emergency_stop_at', 'cleared')
  on conflict (key) do update set value = excluded.value;
insert into public.sms_suppression_list (phone_e164, is_active, created_at)
  values ('+13125550177', true, now() - interval '30 minutes');
insert into public.send_queue (id, queue_key, queue_status, message_body, to_phone_number, thread_key, use_case_template, type, created_at, sent_at, metadata)
values
  ('00000000-0000-4000-8000-000000000001', 'pt:auto:1', 'sent', 'Hello from the campaign', '+13125550177', '+13125550177', 'ownership_check', 'outbound', now() - interval '20 minutes', now() - interval '19 minutes', '{}'::jsonb),
  ('00000000-0000-4000-8000-000000000002', 'inbox:send_now:pt2', 'sent', 'Operator reply', '+13125550188', '+13125550188', 'inbox_manual_send_now', 'outbound', now() - interval '10 minutes', now() - interval '10 minutes', '{"source":"manual_inbox"}'::jsonb),
  ('00000000-0000-4000-8000-000000000003', 'pt:auto:old', 'sent', 'Too old', '+13125550199', '+13125550199', 'ownership_check', 'outbound', now() - interval '3 hours', now() - interval '3 hours', '{}'::jsonb);
insert into public.message_events (direction, event_type, message_body, thread_key, queue_id, created_at, sent_at, metadata)
values
  ('outbound', 'sent', 'Hello from the campaign', '+13125550177', '00000000-0000-4000-8000-000000000001', now() - interval '19 minutes', now() - interval '19 minutes', '{}'::jsonb),
  ('outbound', 'sent', 'Direct provider send', '+13125550166', null, now() - interval '5 minutes', now() - interval '5 minutes', '{}'::jsonb),
  ('inbound', 'received', 'STOP', '+13125550177', null, now() - interval '4 minutes', null, '{}'::jsonb);

-- ── role shape and grants ──────────────────────────────────────────────────────────────────────────────
do $$
declare
  r pg_roles%rowtype;
  bad text[];
  direct text[];
begin
  select * into r from pg_roles where rolname = 'lc_agntei_supervisor';
  if not found then raise exception 'posttest: role missing'; end if;
  if r.rolcanlogin or r.rolinherit or r.rolsuper or r.rolcreatedb or r.rolcreaterole or r.rolreplication or r.rolbypassrls then
    raise exception 'posttest: role has a privileged attribute';
  end if;
  if exists (select 1 from pg_auth_members m where m.member = r.oid) then raise exception 'posttest: role is a member of another role'; end if;
  if not pg_has_role('authenticator', 'lc_agntei_supervisor', 'member') then raise exception 'posttest: authenticator cannot switch to the role'; end if;

  select array_agg(format('%I.%I', n.nspname, c.relname)) into bad
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   -- CASE guards the call: the planner may evaluate a WHERE function before the relkind / schema filters
   where n.nspname = 'public'
     and case when c.relkind in ('r', 'v', 'm', 'p', 'f')
              then has_table_privilege(r.oid, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
              else false end;
  if bad is not null then raise exception 'posttest: role has table privileges on %', bad; end if;
  if exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
              where n.nspname = 'public'
                and case when c.relkind = 'S' then has_sequence_privilege(r.oid, c.oid, 'USAGE, SELECT, UPDATE') else false end) then
    raise exception 'posttest: role has a sequence privilege';
  end if;
  if has_schema_privilege(r.oid, 'public', 'CREATE') then raise exception 'posttest: role can CREATE in public'; end if;

  -- functions granted to the role BY NAME (not through PUBLIC): exactly the four
  select array_agg(p.oid::regprocedure::text order by p.oid::regprocedure::text) into direct
    from pg_proc p, aclexplode(p.proacl) a
   where p.proacl is not null and a.grantee = r.oid and a.privilege_type = 'EXECUTE';
  if direct is distinct from array[
      'agntei_supervisor_beat(timestamp with time zone,integer,boolean,text)',
      'agntei_supervisor_halt(text)',
      'agntei_supervisor_lock_thread(text,text)',
      'agntei_supervisor_recent_outbound(timestamp with time zone,integer)'] then
    raise exception 'posttest: role EXECUTE grants are %', direct;
  end if;
  -- every agntei_supervisor_* function: executable by the role only if it is one of the four
  select array_agg(p.oid::regprocedure::text) into bad
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname like 'agntei\_supervisor\_%'
     and has_function_privilege(r.oid, p.oid, 'EXECUTE')
     and p.proname not in ('agntei_supervisor_beat', 'agntei_supervisor_halt', 'agntei_supervisor_lock_thread', 'agntei_supervisor_recent_outbound');
  if bad is not null then raise exception 'posttest: role can execute %', bad; end if;
  -- no API role can execute the contract functions or write the tables
  if has_function_privilege('anon', 'public.agntei_supervisor_halt(text)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.agntei_supervisor_halt(text)', 'EXECUTE')
     or has_function_privilege('service_role', 'public.agntei_supervisor_halt(text)', 'EXECUTE')
     or has_function_privilege('service_role', 'public.agntei_supervisor_beat(timestamptz,int,boolean,text)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.agntei_supervisor_lock_thread(text,text)', 'EXECUTE') then
    raise exception 'posttest: an API role can execute a contract function';
  end if;
  if has_table_privilege('service_role', 'public.agntei_supervisor_beats', 'INSERT, UPDATE, DELETE, TRUNCATE')
     or has_table_privilege('authenticated', 'public.agntei_supervisor_beats', 'SELECT, INSERT')
     or has_table_privilege('anon', 'public.agntei_supervisor_thread_locks', 'SELECT, INSERT') then
    raise exception 'posttest: an API role can write (or anon/authenticated read) a supervisor table';
  end if;
  if not has_function_privilege('service_role', 'public.agntei_supervisor_gate_status()', 'EXECUTE') then
    raise exception 'posttest: service_role cannot read the gate status';
  end if;
end $$;

-- ── as the supervisor role ─────────────────────────────────────────────────────────────────────────────
set local role lc_agntei_supervisor;
do $$
declare
  v jsonb;
  denied boolean;
begin
  -- no beat yet: the gate status is not readable by this role
  denied := false;
  begin perform public.agntei_supervisor_gate_status(); exception when insufficient_privilege then denied := true; end;
  if not denied then raise exception 'posttest: the role read the gate status'; end if;

  v := public.agntei_supervisor_beat(now(), 1, false, repeat('a', 64));
  if (v->>'accepted')::boolean is not true then raise exception 'posttest: beat not accepted %', v; end if;

  denied := false;
  begin perform public.agntei_supervisor_beat(now() - interval '10 minutes', 2, true, repeat('b', 64)); exception when invalid_parameter_value then denied := true; end;
  if not denied then raise exception 'posttest: a beat 10 minutes old was accepted'; end if;
  denied := false;
  begin perform public.agntei_supervisor_beat(now(), 2, true, ''); exception when invalid_parameter_value then denied := true; end;
  if not denied then raise exception 'posttest: an unsigned beat was accepted'; end if;

  -- no direct table access at all
  denied := false;
  begin perform 1 from public.agntei_supervisor_beats; exception when insufficient_privilege then denied := true; end;
  if not denied then raise exception 'posttest: the role read the beat table'; end if;
  denied := false;
  begin insert into public.agntei_supervisor_beats (beat_at, pass_count, ok, signature) values (now(), 9, true, repeat('c', 64)); exception when insufficient_privilege then denied := true; end;
  if not denied then raise exception 'posttest: the role inserted a beat directly'; end if;
  denied := false;
  begin update public.system_control set value = 'cleared' where key = 'queue_emergency_stop_at'; exception when insufficient_privilege then denied := true; end;
  if not denied then raise exception 'posttest: the role wrote system_control'; end if;
  denied := false;
  begin perform 1 from public.send_queue; exception when insufficient_privilege then denied := true; end;
  if not denied then raise exception 'posttest: the role read send_queue'; end if;

  -- halt from a cleared stop
  v := public.agntei_supervisor_halt('posttest: lc-unsafe-send');
  if (v->>'halted')::boolean is not true or (v->>'already_stopped')::boolean is not false then raise exception 'posttest: halt %', v; end if;

  -- lock a thread, twice
  v := public.agntei_supervisor_lock_thread('+13125550188', 'posttest: lc-burst on the manual path');
  if (v->>'already_locked')::boolean is not false then raise exception 'posttest: first lock %', v; end if;
  v := public.agntei_supervisor_lock_thread('+13125550188', 'posttest: again');
  if (v->>'already_locked')::boolean is not true then raise exception 'posttest: second lock %', v; end if;

  -- an ok beat clears nothing
  v := public.agntei_supervisor_beat(now(), 3, true, repeat('d', 64));

  -- pass_count is strictly increasing: a replayed (equal) or lower pass_count is refused
  denied := false;
  begin perform public.agntei_supervisor_beat(now(), 3, true, repeat('d', 64)); exception when invalid_parameter_value then denied := true; end;
  if not denied then raise exception 'posttest: a beat with an equal pass_count was accepted'; end if;
  denied := false;
  begin perform public.agntei_supervisor_beat(now(), 2, true, repeat('e', 64)); exception when invalid_parameter_value then denied := true; end;
  if not denied then raise exception 'posttest: a beat with a lower pass_count was accepted'; end if;
end $$;
reset role;

do $$
declare
  v_stop text;
  v jsonb;
  n int;
begin
  select value into v_stop from public.system_control where key = 'queue_emergency_stop_at';
  if v_stop is null or lower(v_stop) in ('', 'cleared', 'clear', 'false', 'off', '0', 'none', 'null') then
    raise exception 'posttest: the halt did not set the emergency stop (value %)', v_stop;
  end if;
  if (select count(*) from public.agntei_supervisor_events where kind = 'halt' and authority = 'supervisor' and caller_role = 'lc_agntei_supervisor') <> 1 then
    raise exception 'posttest: halt audit row missing';
  end if;
  if (select count(*) from public.agntei_supervisor_thread_locks where released_at is null) <> 1 then raise exception 'posttest: lock count'; end if;
  if (select count(*) from public.agntei_supervisor_events where kind = 'thread_lock') <> 1 then raise exception 'posttest: lock audit rows'; end if;
  if (select count(*) from public.agntei_supervisor_beats) <> 2 then raise exception 'posttest: beat rows'; end if;

  -- the gate read sees the latest beat (ok, pass 3) and the lock in any phone format
  v := public.agntei_supervisor_gate_status();
  if (v->>'present')::boolean is not true or (v->>'pass_count')::int <> 3 or (v->>'ok')::boolean is not true or v->>'db_now' is null then
    raise exception 'posttest: gate status %', v;
  end if;
  v := public.agntei_supervisor_thread_lock_status(array['3125550188']);
  if (v->>'locked')::boolean is not true then raise exception 'posttest: lock not found by digits %', v; end if;
  v := public.agntei_supervisor_thread_lock_status(array['+13125550100']);
  if (v->>'locked')::boolean is not false then raise exception 'posttest: unrelated thread reads locked %', v; end if;

  -- a stop that is already active is kept as it is
  update public.system_control set value = '2026-01-01T00:00:00.000Z' where key = 'queue_emergency_stop_at';
end $$;

set local role lc_agntei_supervisor;
do $$
declare v jsonb;
begin
  v := public.agntei_supervisor_halt('posttest: second detection');
  if (v->>'already_stopped')::boolean is not true then raise exception 'posttest: second halt %', v; end if;
end $$;
reset role;

do $$
declare denied boolean;
begin
  if (select value from public.system_control where key = 'queue_emergency_stop_at') <> '2026-01-01T00:00:00.000Z' then
    raise exception 'posttest: the halt overwrote an active stop';
  end if;
  -- nobody deletes a lock or an audit row; a release must name a person
  denied := false;
  begin delete from public.agntei_supervisor_thread_locks; exception when insufficient_privilege then denied := true; end;
  if not denied then raise exception 'posttest: a lock was deleted'; end if;
  denied := false;
  begin delete from public.agntei_supervisor_events; exception when insufficient_privilege then denied := true; end;
  if not denied then raise exception 'posttest: an audit row was deleted'; end if;
  denied := false;
  begin update public.agntei_supervisor_beats set ok = true; exception when insufficient_privilege then denied := true; end;
  if not denied then raise exception 'posttest: a beat was changed'; end if;
  denied := false;
  begin update public.agntei_supervisor_thread_locks set released_at = now(), released_by = 'supervisor', release_reason = 'x'; exception when insufficient_privilege then denied := true; end;
  if not denied then raise exception 'posttest: the supervisor name released a lock'; end if;
end $$;

-- ── recent outbound, as the role ───────────────────────────────────────────────────────────────────────
set local role lc_agntei_supervisor;
do $$
declare
  ids text[];
  r record;
begin
  select array_agg(o.id order by ord) into ids
    from (select x.id, row_number() over () ord from public.agntei_supervisor_recent_outbound(now() - interval '1 hour', 100) x) o;
  -- newest first: the direct message_events send (5 min), the manual reply (10 min), the campaign row (19 min).
  -- The mirrored message_events row (queue_id) and the inbound are not reported; the 3-hour-old row is out of window.
  if cardinality(ids) <> 3 or ids[2] <> '00000000-0000-4000-8000-000000000002' or ids[3] <> '00000000-0000-4000-8000-000000000001' then
    raise exception 'posttest: recent_outbound rows %', ids;
  end if;
  -- truncation keeps the newest
  if (select count(*) from public.agntei_supervisor_recent_outbound(now() - interval '1 hour', 1)) <> 1
     or (select x.source from public.agntei_supervisor_recent_outbound(now() - interval '1 hour', 1) x) <> 'message_events' then
    raise exception 'posttest: max_rows truncation did not keep the newest row';
  end if;
  select * into r from public.agntei_supervisor_recent_outbound(now() - interval '1 hour', 100) x where x.id = '00000000-0000-4000-8000-000000000001';
  if r.is_manual or r.source <> 'send_queue' or r.origin <> 'ownership_check' or r.status <> 'sent'
     -- the AGNTEI adapter's hash: first 24 hex of sha256 over the normalized body
     or r.body_hash <> left(encode(sha256(convert_to('hello from the campaign', 'UTF8')), 'hex'), 24)
     or r.contact_closed_at is null or r.thread_locked_at is not null then
    raise exception 'posttest: automated row %', row_to_json(r);
  end if;
  select * into r from public.agntei_supervisor_recent_outbound(now() - interval '1 hour', 100) x where x.id = '00000000-0000-4000-8000-000000000002';
  if not r.is_manual or r.thread_locked_at is null or r.contact_closed_at is not null then
    raise exception 'posttest: manual row %', row_to_json(r);
  end if;
end $$;
reset role;

-- ── beat retention: older than 7 days is pruned by the next beat; nothing younger can be deleted ───────
insert into public.agntei_supervisor_beats (beat_at, received_at, pass_count, ok, signature)
values (now() - interval '8 days', now() - interval '8 days', 0, true, repeat('e', 64)),
       (now() - interval '6 days', now() - interval '6 days', 0, true, repeat('f', 64));
do $$
declare denied boolean := false;
begin
  begin delete from public.agntei_supervisor_beats where received_at > now() - interval '7 days'; exception when insufficient_privilege then denied := true; end;
  if not denied then raise exception 'posttest: a beat younger than 7 days was deleted'; end if;
end $$;
set local role lc_agntei_supervisor;
select public.agntei_supervisor_beat(now(), 5, true, repeat('a', 64));
reset role;
do $$
begin
  if exists (select 1 from public.agntei_supervisor_beats where received_at < now() - interval '7 days') then
    raise exception 'posttest: the 8-day-old beat was not pruned';
  end if;
  if not exists (select 1 from public.agntei_supervisor_beats where received_at between now() - interval '6 days 1 hour' and now() - interval '5 days 23 hours') then
    raise exception 'posttest: the 6-day-old beat was pruned';
  end if;
end $$;

rollback;
