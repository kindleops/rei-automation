-- Rollback: restore agent_name from the audit table (exact previous values, by id).
update public.send_queue q set agent_name = f.agent_name from public.agent_text_agent_name_fix_20261218 f where f.id = q.id and q.agent_name is null;
