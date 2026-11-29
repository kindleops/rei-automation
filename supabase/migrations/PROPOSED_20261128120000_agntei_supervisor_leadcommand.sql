-- ─── AGNTEI independent supervisor, LeadCommand lane (launch condition 7) ───────────────────────────────
--
-- Founder 2026-11-28: campaign automation turns on only after AGNTEI's supervisor can halt LeadCommand's own
-- senders. The AGNTEI lane (agntau e0444958, review task_730bb511) runs the supervisor in its own process. Its
-- LeadCommand watcher calls the four PostgREST RPCs below every 30 s with a token for the dedicated role
-- lc_agntei_supervisor. Contract (names coded against on the AGNTEI side; do not rename):
--
--   agntei_supervisor_recent_outbound(since_at timestamptz, max_rows int)   read only
--   agntei_supervisor_beat(beat_at timestamptz, pass_count int, ok boolean, signature text)
--   agntei_supervisor_halt(reason text)
--   agntei_supervisor_lock_thread(thread_key text, reason text)
--
-- WHAT LEADCOMMAND DOES WITH THEM (apps/api/src/lib/domain/supervisor/agntei-supervisor-gate.js)
--   * every AUTOMATED send path refuses before the provider call unless the latest beat is fresh (<= 180 s on
--     the database clock), signed (HMAC-SHA256, verified by the API with AGNTEI_SUPERVISOR_HEARTBEAT_KEY) and
--     ok: supervisor_heartbeat_missing / _stale / _failing. Born closed: no beat ever recorded = refused.
--   * the manual Inbox send (an authenticated operator's verdict) is not held by the heartbeat; it refuses on a
--     thread the supervisor locked: supervisor_thread_locked.
--
-- WHY THE SIGNATURE IS VERIFIED IN THE API, NOT HERE. The HMAC key is 32 random bytes held in the AGNTEI
-- secret store. Verifying in SQL would need the key inside the database (Vault) and pgcrypto in a known
-- schema on every target; the task allows "store and let the gate verify in the API". So this function
-- stores the signature exactly as sent, and the role grant authenticates the caller: only
-- lc_agntei_supervisor can execute agntei_supervisor_beat, and no API role can write the beat table.
-- No key is stored in any table.
--
-- NOTHING HERE UN-HALTS OR UNLOCKS. agntei_supervisor_halt only ever sets queue_emergency_stop_at (and leaves
-- an active stop exactly as it is). agntei_supervisor_lock_thread only ever adds a lock. A beat with ok = true
-- writes one beat row and touches nothing else. A person clears a halt through the operator control plane
-- (cockpit queue control, OPERATOR authority) and releases a lock by setting released_at / released_by /
-- release_reason as the table owner (SQL editor). The update guard allows exactly that, once.
--
-- OBJECTS
--   role  lc_agntei_supervisor                NOLOGIN NOINHERIT, member of no role, granted to authenticator
--                                             (PostgREST SET ROLE from the JWT role claim). EXECUTE on the
--                                             four contract functions only; no table, sequence or other
--                                             function privilege.
--   table agntei_supervisor_beats             one row per beat; never updated, no TRUNCATE; kept 7 days (the beat
--                                             function prunes older rows; nothing younger can be deleted)
--   table agntei_supervisor_thread_locks      one active lock per thread; release fields set once; no DELETE
--   table agntei_supervisor_events            append-only audit of every halt and lock (authority 'supervisor')
--   fn    agntei_supervisor_gate_status()                 service_role only: latest beat + database clock
--   fn    agntei_supervisor_thread_lock_status(text[])    service_role only: is any of these thread keys locked
--
-- DEPLOY ORDER: apply this migration, then deploy the API, then mint the role's token. See
-- docs/AGNTEI-SUPERVISOR-LEADCOMMAND.md. Pretest: _pretest.sql. Verify: _verify.sql. Posttest: _posttest.sql.
-- Rollback: _rollback.sql (it never clears queue_emergency_stop_at).

BEGIN;

-- ── 1. role ─────────────────────────────────────────────────────────────────────────────────────────────
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticator') THEN
    RAISE EXCEPTION 'lc_agntei_supervisor: role authenticator (PostgREST) is missing; this is not a Supabase database';
  END IF;
  IF to_regclass('public.system_control') IS NULL OR to_regclass('public.send_queue') IS NULL OR to_regclass('public.message_events') IS NULL THEN
    RAISE EXCEPTION 'lc_agntei_supervisor: public.system_control, public.send_queue and public.message_events are required';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'lc_agntei_supervisor') THEN
    -- defaults: NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
    CREATE ROLE lc_agntei_supervisor NOLOGIN NOINHERIT;
  ELSIF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'lc_agntei_supervisor'
                AND (rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) THEN
    RAISE EXCEPTION 'lc_agntei_supervisor: the role already exists with privileged attributes; refusing to reuse it';
  END IF;
END
$$;
COMMENT ON ROLE lc_agntei_supervisor IS 'AGNTEI independent supervisor (launch condition 7): EXECUTE on the four agntei_supervisor_* contract functions only. See supabase/migrations/PROPOSED_20261128120000_agntei_supervisor_leadcommand.sql';
ALTER ROLE lc_agntei_supervisor SET statement_timeout = '5s';
ALTER ROLE lc_agntei_supervisor SET search_path = public;
GRANT lc_agntei_supervisor TO authenticator;
-- USAGE lets PostgREST resolve the functions; it grants no access to any object in the schema.
GRANT USAGE ON SCHEMA public TO lc_agntei_supervisor;

-- ── 2. tables ───────────────────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.agntei_supervisor_beats (
  id          bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  beat_at     timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  pass_count  bigint      NOT NULL CHECK (pass_count >= 0),
  ok          boolean     NOT NULL,
  -- (PostgreSQL caps a regex repetition count at 255)
  signature   text        NOT NULL CHECK (signature ~ '^[A-Za-z0-9+/=_-]{16,255}$'),
  caller_role text
);
CREATE INDEX IF NOT EXISTS agntei_supervisor_beats_received_idx ON public.agntei_supervisor_beats (received_at DESC);
COMMENT ON TABLE public.agntei_supervisor_beats IS 'AGNTEI supervisor heartbeats (append-only). Written only by agntei_supervisor_beat. The API gate reads the latest through agntei_supervisor_gate_status().';

CREATE TABLE IF NOT EXISTS public.agntei_supervisor_thread_locks (
  id             bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  thread_key     text        NOT NULL CHECK (length(thread_key) BETWEEN 1 AND 200),
  -- last ten digits of the key, so '+13125550100', '13125550100' and '3125550100' are the same thread
  thread_digits  text        CHECK (thread_digits IS NULL OR thread_digits ~ '^[0-9]{10}$'),
  reason         text        NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  locked_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  locked_by      text        NOT NULL DEFAULT 'supervisor' CHECK (locked_by = 'supervisor'),
  released_at    timestamptz,
  released_by    text,
  release_reason text,
  CHECK ((released_at IS NULL) = (released_by IS NULL)),
  CHECK (released_at IS NULL OR length(btrim(coalesce(release_reason, ''))) > 0)
);
CREATE UNIQUE INDEX IF NOT EXISTS agntei_supervisor_thread_locks_active_uidx
  ON public.agntei_supervisor_thread_locks (thread_key) WHERE released_at IS NULL;
CREATE INDEX IF NOT EXISTS agntei_supervisor_thread_locks_digits_idx
  ON public.agntei_supervisor_thread_locks (thread_digits) WHERE released_at IS NULL;
COMMENT ON TABLE public.agntei_supervisor_thread_locks IS 'Per-thread locks set by the AGNTEI supervisor. The manual Inbox send refuses on an active lock. Only a person releases (release fields, once).';

CREATE TABLE IF NOT EXISTS public.agntei_supervisor_events (
  id          bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind        text        NOT NULL CHECK (kind IN ('halt', 'thread_lock')),
  authority   text        NOT NULL DEFAULT 'supervisor' CHECK (authority = 'supervisor'),
  reason      text        NOT NULL,
  thread_key  text,
  detail      jsonb       NOT NULL DEFAULT '{}'::jsonb,
  caller_role text,
  created_at  timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS agntei_supervisor_events_created_idx ON public.agntei_supervisor_events (created_at DESC);
COMMENT ON TABLE public.agntei_supervisor_events IS 'Append-only audit of every AGNTEI supervisor halt and thread lock (authority supervisor).';

-- ── 3. integrity triggers ───────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.agntei_supervisor_append_only_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION 'agntei_supervisor_append_only: % on % is not allowed', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

-- Beats: never changed. RETENTION: a beat received more than 7 days ago may be deleted (agntei_supervisor_beat
-- prunes them); any younger beat refuses DELETE like every audit row. A beat that old is stale for the gate
-- anyway, so removing it can only turn "stale" into "missing": both refuse.
CREATE OR REPLACE FUNCTION public.agntei_supervisor_beats_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF TG_OP = 'DELETE' AND OLD.received_at < clock_timestamp() - interval '7 days' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'agntei_supervisor_append_only: % on % is not allowed (beats younger than 7 days are kept)', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

DROP TRIGGER IF EXISTS agntei_supervisor_beats_append_only ON public.agntei_supervisor_beats;
CREATE TRIGGER agntei_supervisor_beats_append_only
  BEFORE UPDATE OR DELETE ON public.agntei_supervisor_beats
  FOR EACH ROW EXECUTE FUNCTION public.agntei_supervisor_beats_guard();
DROP TRIGGER IF EXISTS agntei_supervisor_beats_no_truncate ON public.agntei_supervisor_beats;
CREATE TRIGGER agntei_supervisor_beats_no_truncate
  BEFORE TRUNCATE ON public.agntei_supervisor_beats
  FOR EACH STATEMENT EXECUTE FUNCTION public.agntei_supervisor_append_only_guard();

DROP TRIGGER IF EXISTS agntei_supervisor_events_append_only ON public.agntei_supervisor_events;
CREATE TRIGGER agntei_supervisor_events_append_only
  BEFORE UPDATE OR DELETE ON public.agntei_supervisor_events
  FOR EACH ROW EXECUTE FUNCTION public.agntei_supervisor_append_only_guard();
DROP TRIGGER IF EXISTS agntei_supervisor_events_no_truncate ON public.agntei_supervisor_events;
CREATE TRIGGER agntei_supervisor_events_no_truncate
  BEFORE TRUNCATE ON public.agntei_supervisor_events
  FOR EACH STATEMENT EXECUTE FUNCTION public.agntei_supervisor_append_only_guard();

DROP TRIGGER IF EXISTS agntei_supervisor_thread_locks_no_delete ON public.agntei_supervisor_thread_locks;
CREATE TRIGGER agntei_supervisor_thread_locks_no_delete
  BEFORE DELETE ON public.agntei_supervisor_thread_locks
  FOR EACH ROW EXECUTE FUNCTION public.agntei_supervisor_append_only_guard();
DROP TRIGGER IF EXISTS agntei_supervisor_thread_locks_no_truncate ON public.agntei_supervisor_thread_locks;
CREATE TRIGGER agntei_supervisor_thread_locks_no_truncate
  BEFORE TRUNCATE ON public.agntei_supervisor_thread_locks
  FOR EACH STATEMENT EXECUTE FUNCTION public.agntei_supervisor_append_only_guard();

-- A lock is released once, by a person; nothing else about it ever changes.
CREATE OR REPLACE FUNCTION public.agntei_supervisor_thread_lock_update_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF OLD.released_at IS NOT NULL THEN
    RAISE EXCEPTION 'agntei_supervisor_thread_lock % is already released', OLD.id USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.thread_key IS DISTINCT FROM OLD.thread_key
     OR NEW.thread_digits IS DISTINCT FROM OLD.thread_digits OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.locked_at IS DISTINCT FROM OLD.locked_at OR NEW.locked_by IS DISTINCT FROM OLD.locked_by THEN
    RAISE EXCEPTION 'agntei_supervisor_thread_lock: only the release fields may change' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.released_at IS NULL THEN
    RAISE EXCEPTION 'agntei_supervisor_thread_lock: an update must release the lock' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF lower(btrim(coalesce(NEW.released_by, ''))) IN ('', 'supervisor', 'agntei', 'agntei_supervisor', 'lc_agntei_supervisor') THEN
    RAISE EXCEPTION 'agntei_supervisor_thread_lock: released_by must name the person releasing it' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS agntei_supervisor_thread_locks_update_guard ON public.agntei_supervisor_thread_locks;
CREATE TRIGGER agntei_supervisor_thread_locks_update_guard
  BEFORE UPDATE ON public.agntei_supervisor_thread_locks
  FOR EACH ROW EXECUTE FUNCTION public.agntei_supervisor_thread_lock_update_guard();

-- ── 4. table privileges: no API role writes any of these tables ─────────────────────────────────────────
ALTER TABLE public.agntei_supervisor_beats        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agntei_supervisor_thread_locks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agntei_supervisor_events       ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.agntei_supervisor_beats, public.agntei_supervisor_thread_locks, public.agntei_supervisor_events
  FROM PUBLIC, anon, authenticated, service_role, lc_agntei_supervisor;
-- operators may read the audit (service_role bypasses RLS); never write it
GRANT SELECT ON TABLE public.agntei_supervisor_beats, public.agntei_supervisor_thread_locks, public.agntei_supervisor_events TO service_role;

-- ── 5. helpers (not callable by any API role) ───────────────────────────────────────────────────────────
-- The role the request runs as (PostgREST SET ROLE), not the definer.
CREATE OR REPLACE FUNCTION public.agntei_supervisor_caller_role()
RETURNS text
LANGUAGE sql
STABLE
SET search_path = pg_catalog
AS $$
  SELECT COALESCE(NULLIF(NULLIF(current_setting('role', true), ''), 'none'), session_user::text)
$$;

-- '+1 (312) 555-0100' -> '3125550100'; NULL when the key does not carry at least ten digits.
CREATE OR REPLACE FUNCTION public.agntei_supervisor_thread_digits(p_key text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $$
  SELECT CASE WHEN length(regexp_replace(coalesce(p_key, ''), '[^0-9]', '', 'g')) >= 10
              THEN right(regexp_replace(p_key, '[^0-9]', '', 'g'), 10) END
$$;

-- ── 6. contract function: recent outbound (read only) ───────────────────────────────────────────────────
-- send_queue and message_events outbound rows since since_at, NEWEST FIRST, so truncation at max_rows drops
-- the oldest. A message_events row that mirrors a send_queue row (queue_id) is left out: the same send is
-- never reported twice (a double report would read as a duplicate send). Optional columns are read through
-- to_jsonb(row) so the function binds on every production shape. since_at is clamped to the last 7 days;
-- max_rows to 1..5000. The message body never leaves the database: body_hash is the AGNTEI adapter's format,
-- the first 24 hex characters of sha256 over the NORMALIZED body (lower case, whitespace runs collapsed to one
-- space, trimmed), so two sends of the same words compare equal however they were spaced or capitalised.
CREATE OR REPLACE FUNCTION public.agntei_supervisor_recent_outbound(since_at timestamptz, max_rows int)
RETURNS TABLE (
  id                    text,
  source                text,
  thread_key            text,
  origin                text,
  use_case              text,
  is_manual             boolean,
  status                text,
  created_at            timestamptz,
  sent_at               timestamptz,
  body_hash             text,
  contact_closed_at     timestamptz,
  contact_closed_reason text,
  thread_locked_at      timestamptz,
  provider_error_code   text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  WITH bounds AS (
    SELECT GREATEST(COALESCE($1, now() - interval '1 hour'), now() - interval '7 days') AS since,
           LEAST(GREATEST(COALESCE($2, 500), 1), 5000) AS lim
  ),
  supp AS (
    SELECT public.agntei_supervisor_thread_digits(COALESCE(j->>'phone_e164', j->>'phone_number', j->>'phone')) AS digits,
           NULLIF(j->>'created_at', '')::timestamptz AS closed_at,
           COALESCE(NULLIF(j->>'suppression_reason', ''), NULLIF(j->>'reason', ''), NULLIF(j->>'suppression_type', ''), 'suppressed') AS reason
      FROM (SELECT to_jsonb(s) AS j FROM public.sms_suppression_list s) x
     WHERE lower(COALESCE(j->>'is_active', 'true')) <> 'false'
  ),
  locks AS (
    SELECT l.thread_key AS lk, l.thread_digits AS digits, l.locked_at
      FROM public.agntei_supervisor_thread_locks l
     WHERE l.released_at IS NULL
  ),
  sq AS (
    SELECT q.id::text AS id,
           'send_queue'::text AS source,
           COALESCE(NULLIF(q.thread_key, ''), q.to_phone_number::text) AS thread_key,
           COALESCE(NULLIF(q.use_case_template, ''), NULLIF(q.message_type, ''), NULLIF(q.metadata->>'source', ''), NULLIF(q.source, ''), NULLIF(q.type, '')) AS origin,
           (q.queue_key LIKE 'inbox:send_now:%'
             OR lower(COALESCE(q.message_type, '')) = 'manual_reply'
             OR lower(COALESCE(q.use_case_template, '')) = 'inbox_manual_send_now'
             OR lower(COALESCE(q.metadata->>'action', '')) = 'send_now'
             OR lower(COALESCE(q.metadata->>'source', '')) IN ('inbox', 'manual_inbox', 'inbox_manual')
             OR lower(COALESCE(q.metadata->>'created_from', '')) = 'leadcommand_inbox'
             OR lower(COALESCE(q.metadata->>'manual_operator_send', '')) = 'true') AS is_manual,
           q.queue_status AS status,
           q.created_at,
           q.sent_at,
           NULLIF(btrim(COALESCE(NULLIF(q.message_body, ''), q.rendered_message, q.message_text, '')), '') AS body,
           COALESCE(NULLIF(q.metadata->>'provider_error_code', ''), NULLIF(q.metadata->>'error_code', ''), NULLIF(q.failed_reason, '')) AS provider_error_code
      FROM public.send_queue q, bounds b
     WHERE lower(COALESCE(q.type, 'outbound')) NOT IN ('inbound')
       AND (q.created_at >= b.since OR q.sent_at >= b.since)
     ORDER BY GREATEST(q.created_at, COALESCE(q.sent_at, q.created_at)) DESC
     LIMIT (SELECT lim FROM bounds)
  ),
  me AS (
    SELECT e.id::text AS id,
           'message_events'::text AS source,
           e.thread_key,
           COALESCE(NULLIF(e.metadata->>'use_case_template', ''), NULLIF(e.metadata->>'message_type', ''), NULLIF(e.metadata->>'source', ''), NULLIF(e.event_type, '')) AS origin,
           (lower(COALESCE(e.metadata->>'source', '')) IN ('inbox', 'manual_inbox', 'inbox_manual')
             OR lower(COALESCE(e.metadata->>'message_type', '')) = 'manual_reply'
             OR lower(COALESCE(e.metadata->>'manual_operator_send', '')) = 'true') AS is_manual,
           COALESCE(NULLIF(to_jsonb(e)->>'delivery_status', ''), NULLIF(to_jsonb(e)->>'status', ''), e.event_type) AS status,
           e.created_at,
           e.sent_at,
           NULLIF(btrim(COALESCE(e.message_body, '')), '') AS body,
           COALESCE(NULLIF(to_jsonb(e)->>'provider_error_code', ''), NULLIF(e.metadata->>'provider_error_code', ''), NULLIF(e.metadata->>'error_code', '')) AS provider_error_code
      FROM public.message_events e, bounds b
     WHERE lower(COALESCE(e.direction, '')) = 'outbound'
       AND (e.created_at >= b.since OR e.sent_at >= b.since)
       -- queue_id is compared as text-shaped uuid so the function binds whether the column is uuid or text
       AND NOT (e.queue_id::text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                AND EXISTS (SELECT 1 FROM public.send_queue q2
                             WHERE q2.id = (CASE WHEN e.queue_id::text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                                                 THEN e.queue_id::text::uuid END)))
     ORDER BY GREATEST(e.created_at, COALESCE(e.sent_at, e.created_at)) DESC
     LIMIT (SELECT lim FROM bounds)
  ),
  rows_ AS (SELECT * FROM sq UNION ALL SELECT * FROM me)
  SELECT r.id,
         r.source,
         r.thread_key,
         r.origin,
         r.origin AS use_case,
         r.is_manual,
         r.status,
         r.created_at,
         r.sent_at,
         CASE WHEN r.body IS NULL THEN NULL
              ELSE left(encode(sha256(convert_to(lower(btrim(regexp_replace(r.body, '\s+', ' ', 'g'))), 'UTF8')), 'hex'), 24)
         END AS body_hash,
         c.closed_at AS contact_closed_at,
         c.reason AS contact_closed_reason,
         k.locked_at AS thread_locked_at,
         r.provider_error_code
    FROM rows_ r
    LEFT JOIN LATERAL (
      SELECT s.closed_at, s.reason FROM supp s
       WHERE s.digits IS NOT NULL AND s.digits = public.agntei_supervisor_thread_digits(r.thread_key)
       ORDER BY s.closed_at NULLS LAST LIMIT 1
    ) c ON true
    LEFT JOIN LATERAL (
      SELECT min(lk.locked_at) AS locked_at FROM locks lk
       WHERE lk.lk = r.thread_key OR (lk.digits IS NOT NULL AND lk.digits = public.agntei_supervisor_thread_digits(r.thread_key))
    ) k ON true
   ORDER BY GREATEST(r.created_at, COALESCE(r.sent_at, r.created_at)) DESC, r.id DESC
   LIMIT (SELECT lim FROM bounds)
$fn$;

-- ── 7. contract function: beat ──────────────────────────────────────────────────────────────────────────
-- Stores one beat. The signature is HMAC-SHA256 with the AGNTEI heartbeat key over
--   'v1|leadcommand|' || <beat_at epoch ms> || '|' || <pass_count> || '|' || ('1' | '0')
-- and is verified by the API gate. beat_at must be within 5 minutes of the database clock (a beat cannot be
-- pre-dated far into the future; an old one only goes stale). ok = true clears nothing.
CREATE OR REPLACE FUNCTION public.agntei_supervisor_beat(beat_at timestamptz, pass_count int, ok boolean, signature text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
#variable_conflict use_column
DECLARE
  v_now timestamptz := clock_timestamp();
  v_sig text := btrim(COALESCE(agntei_supervisor_beat.signature, ''));
  v_id  bigint;
  v_last bigint;
BEGIN
  IF agntei_supervisor_beat.beat_at IS NULL OR agntei_supervisor_beat.pass_count IS NULL OR agntei_supervisor_beat.ok IS NULL THEN
    RAISE EXCEPTION 'agntei_supervisor_beat: beat_at, pass_count and ok are required' USING ERRCODE = '22023';
  END IF;
  IF abs(extract(epoch FROM (agntei_supervisor_beat.beat_at - v_now))) > 300 THEN
    RAISE EXCEPTION 'agntei_supervisor_beat: beat_at is more than 5 minutes from the database clock' USING ERRCODE = '22023';
  END IF;
  IF agntei_supervisor_beat.pass_count < 0 THEN
    RAISE EXCEPTION 'agntei_supervisor_beat: pass_count must be >= 0' USING ERRCODE = '22023';
  END IF;
  IF v_sig !~ '^[A-Za-z0-9+/=_-]{16,255}$' THEN
    RAISE EXCEPTION 'agntei_supervisor_beat: signature is required (hex or base64 HMAC-SHA256)' USING ERRCODE = '22023';
  END IF;

  -- pass_count is STRICTLY INCREASING (review task_60c527d3): a beat whose pass_count is not greater than the
  -- latest stored beat's is refused, so a captured signed beat cannot be replayed inside the 5-minute window.
  -- Concurrent beats are serialized so two cannot both pass the comparison. Consequence: the AGNTEI supervisor
  -- must keep pass_count monotonic across its own restarts (see docs/AGNTEI-SUPERVISOR-LEADCOMMAND.md).
  PERFORM pg_advisory_xact_lock(hashtext('agntei_supervisor_beat'));
  SELECT o.pass_count INTO v_last FROM public.agntei_supervisor_beats o ORDER BY o.id DESC LIMIT 1;
  IF v_last IS NOT NULL AND agntei_supervisor_beat.pass_count <= v_last THEN
    RAISE EXCEPTION 'agntei_supervisor_beat: pass_count % is not greater than the latest beat''s (%)', agntei_supervisor_beat.pass_count, v_last
      USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.agntei_supervisor_beats (beat_at, received_at, pass_count, ok, signature, caller_role)
  VALUES (agntei_supervisor_beat.beat_at, v_now, agntei_supervisor_beat.pass_count, agntei_supervisor_beat.ok, v_sig,
          public.agntei_supervisor_caller_role())
  RETURNING agntei_supervisor_beats.id INTO v_id;

  -- RETENTION: keep 7 days of beats (about 20,000 rows at one beat per 30 s). Bounded per call so a backlog
  -- drains over a few beats instead of one long statement; the beats guard allows only these old rows to go.
  DELETE FROM public.agntei_supervisor_beats d
   WHERE d.id IN (SELECT o.id FROM public.agntei_supervisor_beats o
                   WHERE o.received_at < v_now - interval '7 days' - interval '1 minute'
                   ORDER BY o.id LIMIT 500);

  RETURN jsonb_build_object('accepted', true, 'beat_id', v_id, 'beat_at', agntei_supervisor_beat.beat_at, 'received_at', v_now);
END;
$fn$;

-- ── 8. contract function: halt (the existing queue emergency stop) ──────────────────────────────────────
-- Sets system_control.queue_emergency_stop_at unless a stop is already active (a person's stop stays theirs).
-- Every call leaves an audit row. It never clears or lowers anything. The p0 send_authority_events trigger, where
-- present, records the change like any other brake change.
CREATE OR REPLACE FUNCTION public.agntei_supervisor_halt(reason text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
#variable_conflict use_column
DECLARE
  v_now    timestamptz := clock_timestamp();
  v_stamp  text := to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_reason text := btrim(COALESCE(agntei_supervisor_halt.reason, ''));
  v_cur    text;
  v_active boolean;
  v_event  bigint;
BEGIN
  IF length(v_reason) < 1 OR length(v_reason) > 500 THEN
    RAISE EXCEPTION 'agntei_supervisor_halt: reason is required (1-500 characters)' USING ERRCODE = '22023';
  END IF;

  -- serialize concurrent halts on the key
  PERFORM pg_advisory_xact_lock(hashtext('agntei_supervisor_halt'));
  SELECT sc.value INTO v_cur FROM public.system_control sc WHERE sc.key = 'queue_emergency_stop_at' FOR UPDATE;
  -- same reading as queue-control-safety.js#isEmergencyStopActive
  v_active := v_cur IS NOT NULL
              AND lower(btrim(v_cur)) NOT IN ('', '0', 'false', 'off', 'none', 'null', 'cleared', 'clear');

  IF NOT v_active THEN
    INSERT INTO public.system_control (key, value, updated_at)
    VALUES ('queue_emergency_stop_at', v_stamp, v_now)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at;
  END IF;

  INSERT INTO public.agntei_supervisor_events (kind, reason, detail, caller_role)
  VALUES ('halt', v_reason,
          jsonb_build_object('already_stopped', v_active, 'previous_value', v_cur,
                             'emergency_stop_at', CASE WHEN v_active THEN v_cur ELSE v_stamp END),
          public.agntei_supervisor_caller_role())
  RETURNING agntei_supervisor_events.id INTO v_event;

  RETURN jsonb_build_object('halted', true, 'already_stopped', v_active,
                            'emergency_stop_at', CASE WHEN v_active THEN v_cur ELSE v_stamp END, 'event_id', v_event);
END;
$fn$;

-- ── 9. contract function: lock a thread ─────────────────────────────────────────────────────────────────
-- Idempotent: a thread with an active lock keeps it (already_locked: true). The manual Inbox send refuses on it.
CREATE OR REPLACE FUNCTION public.agntei_supervisor_lock_thread(thread_key text, reason text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
#variable_conflict use_column
DECLARE
  v_key    text := btrim(COALESCE(agntei_supervisor_lock_thread.thread_key, ''));
  v_reason text := btrim(COALESCE(agntei_supervisor_lock_thread.reason, ''));
  v_id     bigint;
  v_at     timestamptz;
BEGIN
  IF length(v_key) < 1 OR length(v_key) > 200 THEN
    RAISE EXCEPTION 'agntei_supervisor_lock_thread: thread_key is required (1-200 characters)' USING ERRCODE = '22023';
  END IF;
  IF length(v_reason) < 1 OR length(v_reason) > 500 THEN
    RAISE EXCEPTION 'agntei_supervisor_lock_thread: reason is required (1-500 characters)' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.agntei_supervisor_thread_locks (thread_key, thread_digits, reason)
  VALUES (v_key, public.agntei_supervisor_thread_digits(v_key), v_reason)
  ON CONFLICT (thread_key) WHERE released_at IS NULL DO NOTHING
  RETURNING agntei_supervisor_thread_locks.id, agntei_supervisor_thread_locks.locked_at INTO v_id, v_at;

  IF v_id IS NULL THEN
    SELECT l.id, l.locked_at INTO v_id, v_at FROM public.agntei_supervisor_thread_locks l
     WHERE l.thread_key = v_key AND l.released_at IS NULL;
    RETURN jsonb_build_object('locked', true, 'already_locked', true, 'lock_id', v_id, 'thread_key', v_key, 'locked_at', v_at);
  END IF;

  INSERT INTO public.agntei_supervisor_events (kind, reason, thread_key, detail, caller_role)
  VALUES ('thread_lock', v_reason, v_key, jsonb_build_object('lock_id', v_id), public.agntei_supervisor_caller_role());

  RETURN jsonb_build_object('locked', true, 'already_locked', false, 'lock_id', v_id, 'thread_key', v_key, 'locked_at', v_at);
END;
$fn$;

-- ── 10. reads for the API gate (service_role only) ──────────────────────────────────────────────────────
-- db_now is the database clock: the gate judges the beat's age against it, never against its own host clock.
CREATE OR REPLACE FUNCTION public.agntei_supervisor_gate_status()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  b public.agntei_supervisor_beats%ROWTYPE;
  v_now timestamptz := clock_timestamp();
BEGIN
  SELECT * INTO b FROM public.agntei_supervisor_beats ORDER BY id DESC LIMIT 1;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('present', false, 'db_now', v_now);
  END IF;
  RETURN jsonb_build_object(
    'present', true,
    'beat_id', b.id,
    'beat_at', b.beat_at,
    'received_at', b.received_at,
    'pass_count', b.pass_count,
    'ok', b.ok,
    'signature', b.signature,
    'caller_role', b.caller_role,
    'db_now', v_now
  );
END;
$fn$;

-- An unusable key list is an error, never "not locked": the caller fails closed.
CREATE OR REPLACE FUNCTION public.agntei_supervisor_thread_lock_status(p_thread_keys text[])
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_keys   text[];
  v_digits text[];
  l public.agntei_supervisor_thread_locks%ROWTYPE;
BEGIN
  SELECT array_agg(DISTINCT btrim(k)) INTO v_keys FROM unnest(COALESCE(p_thread_keys, '{}'::text[])) k WHERE btrim(COALESCE(k, '')) <> '';
  IF v_keys IS NULL OR cardinality(v_keys) = 0 OR cardinality(v_keys) > 20 THEN
    RAISE EXCEPTION 'agntei_supervisor_thread_lock_status: 1-20 thread keys are required' USING ERRCODE = '22023';
  END IF;
  SELECT array_agg(DISTINCT d) INTO v_digits FROM (SELECT public.agntei_supervisor_thread_digits(k) d FROM unnest(v_keys) k) x WHERE d IS NOT NULL;

  SELECT * INTO l FROM public.agntei_supervisor_thread_locks t
   WHERE t.released_at IS NULL
     AND (t.thread_key = ANY (v_keys) OR (t.thread_digits IS NOT NULL AND t.thread_digits = ANY (COALESCE(v_digits, '{}'::text[]))))
   ORDER BY t.locked_at
   LIMIT 1;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('locked', false);
  END IF;
  RETURN jsonb_build_object('locked', true, 'lock_id', l.id, 'thread_key', l.thread_key, 'reason', l.reason, 'locked_at', l.locked_at);
END;
$fn$;

-- ── 11. EXECUTE: explicit, per function, after revoking every default ───────────────────────────────────
REVOKE ALL ON FUNCTION public.agntei_supervisor_recent_outbound(timestamptz, int)          FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.agntei_supervisor_beat(timestamptz, int, boolean, text)      FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.agntei_supervisor_halt(text)                                 FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.agntei_supervisor_lock_thread(text, text)                    FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.agntei_supervisor_gate_status()                              FROM PUBLIC, anon, authenticated, service_role, lc_agntei_supervisor;
REVOKE ALL ON FUNCTION public.agntei_supervisor_thread_lock_status(text[])                 FROM PUBLIC, anon, authenticated, service_role, lc_agntei_supervisor;
REVOKE ALL ON FUNCTION public.agntei_supervisor_caller_role()                              FROM PUBLIC, anon, authenticated, service_role, lc_agntei_supervisor;
REVOKE ALL ON FUNCTION public.agntei_supervisor_thread_digits(text)                        FROM PUBLIC, anon, authenticated, service_role, lc_agntei_supervisor;
REVOKE ALL ON FUNCTION public.agntei_supervisor_append_only_guard()                        FROM PUBLIC, anon, authenticated, service_role, lc_agntei_supervisor;
REVOKE ALL ON FUNCTION public.agntei_supervisor_beats_guard()                              FROM PUBLIC, anon, authenticated, service_role, lc_agntei_supervisor;
REVOKE ALL ON FUNCTION public.agntei_supervisor_thread_lock_update_guard()                 FROM PUBLIC, anon, authenticated, service_role, lc_agntei_supervisor;

GRANT EXECUTE ON FUNCTION public.agntei_supervisor_recent_outbound(timestamptz, int)     TO lc_agntei_supervisor;
GRANT EXECUTE ON FUNCTION public.agntei_supervisor_beat(timestamptz, int, boolean, text) TO lc_agntei_supervisor;
GRANT EXECUTE ON FUNCTION public.agntei_supervisor_halt(text)                            TO lc_agntei_supervisor;
GRANT EXECUTE ON FUNCTION public.agntei_supervisor_lock_thread(text, text)               TO lc_agntei_supervisor;
GRANT EXECUTE ON FUNCTION public.agntei_supervisor_gate_status()                         TO service_role;
GRANT EXECUTE ON FUNCTION public.agntei_supervisor_thread_lock_status(text[])            TO service_role;

COMMIT;
