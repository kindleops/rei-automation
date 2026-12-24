-- Numbers the carrier already refused as opted out (TextGrid 21610) and that
-- never reached the stop list, because the queue runner dropped the code
-- (2026-09-09 to 2026-12-24). Data only, additive, safe to run again.
--
-- Left out: anyone who wrote to us, or received a text from us, after the
-- carrier's last refusal. The carrier may take our texts to them again.
-- Left alone: any number that already has a recipient-wide row, active or not.
-- An inactive one was cleared by a person.
--
-- Undo: delete from public.sms_suppression_list
--       where source = 'textgrid_21610_backfill_20261224';
-- (Switching the rows off instead would make a later run skip those people.)
-- Applied to production 2026-12-24: 240 rows added.
with refused as (
  select q.to_phone_number as phone,
         max(a.created_at) as last_refused_at
    from public.seller_communication_attempts a
    join public.send_queue q on q.id::text = a.queue_row_id::text
   where a.provider_error_code = '21610'
     and q.to_phone_number ~ '^\+1[0-9]{10}$'
   group by 1
)
insert into public.sms_suppression_list
  (phone_e164, sender_phone_e164, phone_number, suppression_type,
   suppression_reason, is_active, suppressed_at, source)
select r.phone, null, r.phone, 'provider_blacklist_pair',
       'provider_blacklist_21610: carrier refused the send, recipient opted out',
       true, r.last_refused_at, 'textgrid_21610_backfill_20261224'
  from refused r
 where not exists (
         select 1 from public.message_events e
          where e.thread_key = r.phone
            and e.created_at > r.last_refused_at
            and (e.direction = 'inbound'
                 or (e.direction = 'outbound' and e.delivery_status = 'delivered')))
   and not exists (
         select 1 from public.sms_suppression_list s
          where s.phone_e164 = r.phone
            and s.sender_phone_e164 is null)
on conflict (phone_e164, sender_phone_e164) do nothing;
