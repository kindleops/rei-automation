-- lc-fixture: pretest
-- PRETEST for PROPOSED_20261210090000_external_seller_intake_thread_columns.sql. Changes NOTHING.
-- DISPOSABLE DATABASE ONLY (owner boundary 2026-10-15): never run against production.
--   node scripts/db/run-migration-test.mjs --pg-bin <dir> --id external_seller_intake_thread_columns
\set ON_ERROR_STOP on
do $$
begin
  if to_regprocedure('public.ingest_external_seller_intake(text,text,text,text,text,text,text,text,text,text,text,text,text,text,text,text,text,text,jsonb,jsonb,jsonb,timestamptz)') is null then
    raise exception 'pretest(external_seller_intake_thread_columns): the applied intake function (20260908082307) must exist';
  end if;
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'inbox_thread_state'
             and column_name in ('manual_review', 'needs_review', 'unread_count')) then
    raise exception 'pretest(external_seller_intake_thread_columns): inbox_thread_state is not production-shaped (it has a column production lacks)';
  end if;
  if (select count(*) from public.external_seller_intake_submissions) <> 0 then
    raise exception 'pretest(external_seller_intake_thread_columns): expected no submissions';
  end if;
  raise notice 'pretest(external_seller_intake_thread_columns): prerequisites OK';
end $$;
