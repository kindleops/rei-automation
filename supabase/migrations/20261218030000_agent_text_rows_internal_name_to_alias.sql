-- Founder 2026-12-17: the seller-facing identity is the conversation's established alias, never the internal agent name.
-- Before ac5d04ca the agent-text worker stamped send_queue.agent_name with the internal author ("Sloane"). Those rows were
-- never shown to the seller under that name (their bodies sign no name), but LeadCommand's own continuity readers read
-- agent_name and would see a second persona on the thread (persona_conflict). Correct exactly those rows to null (the truth:
-- no name was shown). Scope: message_type 'agent_text' rows whose agent_name is the internal author and whose body does not
-- sign that name. Expected 8 rows (12-17). Reversible from the audit row written below.
create table if not exists public.agent_text_agent_name_fix_20261218 as
  select id, thread_key, agent_name, now() as fixed_at from public.send_queue where false;
insert into public.agent_text_agent_name_fix_20261218 (id, thread_key, agent_name, fixed_at)
  select id, thread_key, agent_name, now() from public.send_queue
   where message_type = 'agent_text' and agent_name = 'Sloane' and message_body !~* '\msloane\M';
update public.send_queue q set agent_name = null
  from public.agent_text_agent_name_fix_20261218 f where f.id = q.id and q.agent_name = 'Sloane';
