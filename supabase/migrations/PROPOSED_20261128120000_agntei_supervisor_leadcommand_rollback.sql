-- ROLLBACK of PROPOSED_20261128120000_agntei_supervisor_leadcommand.sql
--
-- Drops the four contract functions, the two gate reads, the helpers, the three tables (beats, thread locks,
-- events: their audit rows go with them, so export them first if they matter) and the role lc_agntei_supervisor.
--
-- It NEVER touches system_control. A queue_emergency_stop_at the supervisor set stays set: only a person clears
-- it, through the operator control plane.
--
-- AFTER THIS ROLLBACK, with the API build that carries the supervisor gate still deployed: every automated send
-- refuses (agntei_supervisor_gate_status is missing, so the heartbeat cannot be read: fail closed) and every manual
-- Inbox send refuses too (the thread-lock read fails closed). Roll the API back first, or accept a full stop.
-- Revoke the AGNTEI token (agntei-supervisor-leadcommand-token) as well: the role it names no longer exists.

BEGIN;

DROP FUNCTION IF EXISTS public.agntei_supervisor_recent_outbound(timestamptz, int);
DROP FUNCTION IF EXISTS public.agntei_supervisor_beat(timestamptz, int, boolean, text);
DROP FUNCTION IF EXISTS public.agntei_supervisor_halt(text);
DROP FUNCTION IF EXISTS public.agntei_supervisor_lock_thread(text, text);
DROP FUNCTION IF EXISTS public.agntei_supervisor_gate_status();
DROP FUNCTION IF EXISTS public.agntei_supervisor_thread_lock_status(text[]);

DROP TABLE IF EXISTS public.agntei_supervisor_beats;
DROP TABLE IF EXISTS public.agntei_supervisor_thread_locks;
DROP TABLE IF EXISTS public.agntei_supervisor_events;

DROP FUNCTION IF EXISTS public.agntei_supervisor_append_only_guard();
DROP FUNCTION IF EXISTS public.agntei_supervisor_beats_guard();
DROP FUNCTION IF EXISTS public.agntei_supervisor_thread_lock_update_guard();
DROP FUNCTION IF EXISTS public.agntei_supervisor_caller_role();
DROP FUNCTION IF EXISTS public.agntei_supervisor_thread_digits(text);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'lc_agntei_supervisor') THEN
    REVOKE USAGE ON SCHEMA public FROM lc_agntei_supervisor;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticator') THEN
      REVOKE lc_agntei_supervisor FROM authenticator;
    END IF;
    -- any privilege left anywhere (there should be none) would make DROP ROLE fail loudly: that is the intent
    DROP ROLE lc_agntei_supervisor;
  END IF;
END
$$;

COMMIT;
