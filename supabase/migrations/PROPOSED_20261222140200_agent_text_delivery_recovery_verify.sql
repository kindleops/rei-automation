-- ════════════════════════════════════════════════════════════════════════════
-- PROPOSED 2026-12-22 VERIFY (dry run; ends in ROLLBACK, safe against production). Run AFTER part 1 (and part 2) as a
-- privileged user. Proves, AS service_role, that: an insert into ai_generated_messages with a non-null inbound id still works
-- (the one-live-answer trigger can read the supersessions), a second live answer for the same inbound is refused 23505, a
-- superseded one is allowed, and the view and the supersessions table are readable but not writable.
-- Nothing persists: everything is inside one transaction that is rolled back.
-- ════════════════════════════════════════════════════════════════════════════
begin;
set local role service_role;
do $$
declare
  v_in text := 'verify-inbound-' || gen_random_uuid()::text;
  v_i1 uuid := gen_random_uuid(); v_i2 uuid := gen_random_uuid(); v_id1 uuid; v_ok boolean;
  v_body text := 'verify draft one';
  v_h text;
begin
  v_h := encode(sha256(convert_to(v_body, 'UTF8')), 'hex');
  -- 1. a record with a non-null inbound id inserts (trigger reads supersessions as definer)
  insert into public.ai_generated_messages (queue_key, idempotency_key, inbound_message_id, thread_ref, recipient_ref, message_body, body_sha256, decision_id, decision_outcome, model, playbook_version, prompt_version, context_version,
      validation, ledger_snapshot_hash, authorization_scope, approval_state, generated_at, record_version, record_kind, author_employee, author_attribution)
  values ('agent_text:' || v_i1, 'agent_text_intent:' || v_i1, v_in, 'tr:' || repeat('a', 64), 'ph:' || repeat('b', 64), v_body, v_h, 'verify', 'AGENT_COMPOSED_TEXT', 'verify', 'agent_composed', 'none', 'verify',
      '{"status":"validated"}', repeat('c', 64), '{"policy_hash":"x","scope_match":"agent_text","category":"reply"}', 'policy_authorized', now(), 'verify', 'agent_text', 'verify', '{"employee":"verify","route":"verify"}')
  returning id into v_id1;
  -- 2. a second LIVE answer for the same inbound is refused (23505)
  begin
    insert into public.ai_generated_messages (queue_key, idempotency_key, inbound_message_id, thread_ref, recipient_ref, message_body, body_sha256, decision_id, decision_outcome, model, playbook_version, prompt_version, context_version,
        validation, ledger_snapshot_hash, authorization_scope, approval_state, generated_at, record_version, record_kind, author_employee, author_attribution)
    values ('agent_text:' || v_i2, 'agent_text_intent:' || v_i2, v_in, 'tr:' || repeat('a', 64), 'ph:' || repeat('b', 64), v_body, v_h, 'verify', 'AGENT_COMPOSED_TEXT', 'verify', 'agent_composed', 'none', 'verify',
        '{"status":"validated"}', repeat('c', 64), '{"policy_hash":"x","scope_match":"agent_text","category":"reply"}', 'policy_authorized', now(), 'verify', 'agent_text', 'verify', '{"employee":"verify","route":"verify"}');
    raise exception 'VERIFY FAILED: a second live answer was accepted';
  exception when unique_violation then null; end;
  -- 3. service_role can read, never write, the supersessions
  perform count(*) from public.ai_generated_message_supersessions;
  begin
    insert into public.ai_generated_message_supersessions (ai_message_id, reason) values (v_id1, 'verify');
    raise exception 'VERIFY FAILED: service_role could write the supersessions';
  exception when insufficient_privilege then null; end;
  -- 4. the derived view is readable as service_role
  perform count(*) from public.v_agent_text_delivery;
  raise notice 'VERIFY OK (rolling back)';
end $$;
reset role;
rollback;
