-- Rollback: removes owner_verified from agntei_supervisor_recent_outbound. AGNTEI then judges the owner's
-- sends like any other manual send again (a missing column counts as not proven).
DO $migration$
DECLARE
  sig  constant text := 'public.agntei_supervisor_recent_outbound(timestamptz, integer)';
  def  text := pg_get_functiondef(sig::regprocedure);
  edit text[];
  edits constant text[] := ARRAY[
    ['provider_error_code text, owner_verified boolean)',
     'provider_error_code text)'],
    ['NULLIF(q.failed_reason, '''')) AS provider_error_code, (q.queue_key LIKE ''inbox:send_now:%'' AND q.metadata #>> ''{manual_send_burst_guard,owner_send}'' = ''true'' AND q.metadata #>> ''{manual_send_operator,source}'' = ''server_operator_principal'' AND EXISTS (SELECT 1 FROM agent.operator_membership om WHERE om.role = ''owner'' AND om.org_id = ''00000000-0000-4000-8000-00000000a001''::uuid AND om.user_id::text = q.metadata #>> ''{manual_send_operator,id}'')) IS TRUE AS owner_verified FROM public.send_queue q, bounds b',
     'NULLIF(q.failed_reason, '''')) AS provider_error_code FROM public.send_queue q, bounds b'],
    ['NULLIF(e.metadata->>''error_code'', '''')) AS provider_error_code, false AS owner_verified FROM public.message_events e, bounds b',
     'NULLIF(e.metadata->>''error_code'', '''')) AS provider_error_code FROM public.message_events e, bounds b'],
    ['k.locked_at AS thread_locked_at, r.provider_error_code, r.owner_verified',
     'k.locked_at AS thread_locked_at, r.provider_error_code']
  ];
BEGIN
  SET LOCAL lock_timeout = '5s';
  IF position('owner_verified' IN def) = 0 THEN
    RAISE NOTICE 'owner_verified is not in the feed; nothing to do';
    RETURN;
  END IF;
  FOREACH edit SLICE 1 IN ARRAY edits LOOP
    IF (length(def) - length(replace(def, edit[1], ''))) / length(edit[1]) <> 1 THEN
      RAISE EXCEPTION 'the live function is not the version this change was written for: %', left(edit[1], 60);
    END IF;
    def := replace(def, edit[1], edit[2]);
  END LOOP;
  DROP FUNCTION public.agntei_supervisor_recent_outbound(timestamptz, integer);
  EXECUTE def;
  REVOKE ALL ON FUNCTION public.agntei_supervisor_recent_outbound(timestamptz, integer) FROM PUBLIC, anon, authenticated, service_role;
  GRANT EXECUTE ON FUNCTION public.agntei_supervisor_recent_outbound(timestamptz, integer) TO lc_agntei_supervisor;
END
$migration$;
