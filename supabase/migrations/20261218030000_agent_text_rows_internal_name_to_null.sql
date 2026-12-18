-- Founder 2026-12-17: the seller-facing identity is the conversation's established alias, never the internal agent name.
-- Before the alias fix the agent-text worker stamped send_queue.agent_name with the internal author ("Sloane"). No agent text
-- ever showed that name (0 bodies sign it), but LeadCommand's continuity readers read agent_name and would see a second
-- persona on the thread. Set exactly those SENT/DELIVERED rows to null (the truth: no name was shown). Expected 8 rows.
-- The audit table is private (RLS on, no policies, no grants to API roles); rollback: ..._rollback.sql.
begin;
create table if not exists public.agent_text_agent_name_fix_20261218 (id uuid primary key, thread_key text, agent_name text, queue_status text, fixed_at timestamptz not null default now());
alter table public.agent_text_agent_name_fix_20261218 enable row level security;
revoke all on public.agent_text_agent_name_fix_20261218 from anon, authenticated;
insert into public.agent_text_agent_name_fix_20261218 (id, thread_key, agent_name, queue_status)
  select id, thread_key, agent_name, queue_status from public.send_queue
   where message_type = 'agent_text' and agent_name = 'Sloane' and queue_status in ('sent', 'delivered') and message_body !~* '\msloane\M'
  on conflict (id) do nothing;
update public.send_queue q set agent_name = null
  from public.agent_text_agent_name_fix_20261218 f where f.id = q.id and q.agent_name = 'Sloane';
do $$ declare n int; begin
  select count(*) into n from public.send_queue where message_type = 'agent_text' and agent_name = 'Sloane' and queue_status in ('sent', 'delivered');
  if n <> 0 then raise exception 'agent_text rows still stamped Sloane: %', n; end if;
end $$;
commit;
