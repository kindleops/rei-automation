# Prominent Cash Offer seller intake boundary

Status: implemented and verified through the dedicated non-production `rei-api-staging` Vercel runtime against the isolated hosted `prominent-intake-staging` Supabase branch; no production data was written.

## System of record

The shared REI Automation Supabase project remains the system of record. The new `public.external_seller_intake_submissions` table is the durable ingress/audit record for external seller submissions. The existing `public.acquisition_opportunities` remains the pipeline record and `public.inbox_thread_state` remains canonical lifecycle state.

## Write path

`POST /api/internal/acquisition/intake` is protected by `PROMINENT_INTAKE_SHARED_SECRET`, validates `prominent_cash_offer` / `web_seller_intake`, normalizes with `normalizePhone()`, attempts read-only deterministic property resolution with `resolveOfferrSubjectProperty()`, then calls one RPC: `ingest_external_seller_intake`. The migration function performs idempotency, identity matching, intake audit, opportunity initialization, and first-thread initialization in one transaction. The follow-on inbox projection migration exposes the submitted seller name in the existing canonical inbox view.

## Safety contract

Initial state is `needs_review`, queue `not_queued`, workflow `not_enrolled`, automation `inactive`. No outbound message/event/contact or campaign write occurs. The function returns only submission/lead IDs and match/replay booleans. Service-role execute permission is explicit; anon/authenticated access is revoked.

## Deployment and test boundary

Required environment variables are `PROMINENT_INTAKE_SHARED_SECRET` in REI Automation and `REI_AUTOMATION_INTAKE_URL` plus `REI_AUTOMATION_INTAKE_SECRET` in Prominent. Use separate staging values; no secret values belong in source control or browser code.

The verified non-production target is Supabase branch `prominent-intake-staging` (`eiawfeddmmwwavzlfwia`) under project `real-estate-automation` (`lcppdrmrdfblstpcbgpf`). The branch began with no data clone and was not attached to production traffic. Direct hosted proof passed for durable idempotency, matching, rollback, canonical inbox projection, attribution/consent, and zero outbound effects.

The dedicated REI staging project is `rei-api-staging` (`prj_3Ta3T0GG4PWFCcCkmLIVwwZzV22T`) with preview URL `https://rei-api-staging-edsas5re4-real-estate-automation.vercel.app`; it has no production custom domain or alias. The Prominent staging preview is `https://prominent-cash-offer-staging-4rcx9phg5-real-estate-automation.vercel.app`. The project-scoped Vercel Protection Bypass for Automation is sent as `x-vercel-protection-bypass` from the Prominent server only; it is separate from `PROMINENT_INTAKE_SHARED_SECRET`, and both secrets are absent from browser code. Missing or wrong intake secret returned 401, while the full Prominent-to-REI request returned 200 and persisted durable IDs in the isolated branch. The final synthetic canary produced `submission_id=31d3a9b8-2ab1-4fb4-b2cf-4e599da0c3e0` and `lead_id=70aa4d03-a643-466d-aaa9-f65cc9f550fc`; same-key replay returned the same identifiers and changed payload returned 409. The existing paused REI `api` project was not resumed or modified. A rendered-browser UI canary remains unverified because no in-app browser or repository-installed browser runner is available.

## Production schema and the 2026-12-10 correction

The intake schema was applied to production out of band (`supabase_migrations.schema_migrations` versions `20260908082307_external_seller_intake` and `20260908082317_external_seller_inbox_projection`). The repository does not carry those as migration files: the copies that circulated were not byte-identical to what production applied. The production-shaped test fixture `scripts/db/fixtures/external_seller_intake_live_baseline.sql` reproduces the applied intake SQL verbatim.

Read-only inspection of production on 2026-12-10 found that the applied `ingest_external_seller_intake` cannot accept a new seller. Its first-thread insert names three `inbox_thread_state` columns production does not have (`manual_review`, `needs_review`, `unread_count`), and its VALUES list has one entry more than its column list (30 columns, 31 values). PL/pgSQL plans that statement only when it runs, so the function was created cleanly, but every intake for a phone with no inbox thread raises and rolls back. `external_seller_intake_submissions` has never held a row.

`supabase/migrations/PROPOSED_20261210090000_external_seller_intake_thread_columns.sql` corrects only that insert (27 columns, 27 values); signature, behaviour and grants are unchanged. It is tested by `node scripts/db/run-migration-test.mjs --id external_seller_intake_thread_columns` (pretest, apply, verify, posttest, rollback to the applied definition, re-apply). It must be applied to production **before** the intake route takes traffic; it was applied on 2026-12-11 (next section). Before that, the route answered 503 for a new seller and stored nothing.

## Applied in production (2026-12-11)

The correction was applied on 2026-12-11 at 10:04:08Z, with the owner's approval, through Supabase MCP `apply_migration`. Production history records it as version `20261211100408`, name `external_seller_intake_thread_columns`. The stored statement is `PROPOSED_20261210090000_external_seller_intake_thread_columns.sql` byte for byte, without the file's final newline (sha256 `17d4b562f8f9089d9a1061dea45b527c66a09ea8b35cd8a204720eb8fa8f0c64`). Do not apply it again. A re-apply would change nothing (`CREATE OR REPLACE`), but it would add a second history row.

Before the apply (read-only):
- The live body was the 2026-09-08 body (md5 of `prosrc` `b040a50036384463175d2ea89fe485cf`, 7475 characters), identical to the rollback file's.
- Signature, owner `postgres`, not SECURITY DEFINER, `search_path=public, pg_temp`, EXECUTE for `postgres` and `service_role` only.
- All 27 columns the corrected insert writes exist. The only NOT NULL column without a default (`thread_key`) is supplied.
- The only caller is `external-seller-intake-service.js` (same signature). No view or function depends on it, and the production line at `681f062f` does not call it.

After the apply:
- Body md5 `566a44f4798a6a15ce36370760289a45` (7418 characters), with no reference to the three missing columns.
- Owner, ACL, security, `search_path`, volatility and return type are unchanged, and there is one overload.
- Row counts are unchanged (submissions 0, opportunities 1294, threads 20534, opportunity history 7207).

A functional check ran in production as `service_role`, inside a transaction that always rolls back. It used a reserved synthetic 555 number. Nothing persisted, and the counts were re-checked afterwards.

| Case | Result |
|---|---|
| New seller | One opportunity: `needs_review` / `not_queued` / `not_enrolled` / automation `inactive`, `stage_entered_at` equal to the submitted time. One thread: automation inactive, bucket `needs_review`. One history row. `communication_queued` and `message_sent` false. Consent and attribution stored as sent. |
| Same key, same payload | Idempotent replay, same lead. |
| Same key, changed payload | 409 `idempotency_key_reused_with_different_payload`. |
| New key, same seller and property | `matched_existing`, same lead, no new thread. The opportunity's attribution and consent are unchanged. |
| Totals for the number | 1 opportunity, 2 submissions. |

Rollback: the rollback file restores the 2026-09-08 definition, which fails for every new seller. It stays as the tested proof that the change can be reversed (the migration test runs it on the fixture). It is not the production response to an incident; see its header. If the corrected function misbehaves:
1. Stop traffic at the edge, which takes effect at once:
   - Cloudflare → zone `leadcommand.ai` → Security → WAF → Custom rules: block `http.host eq "ops.leadcommand.ai" and http.request.uri.path eq "/api/internal/acquisition/intake"`.
   - Also set the website's `INTAKE_LEADCOMMAND_FORWARD=off`, so it stops sending. The website keeps every request and retries it once forwarding is back on.
   - Removing `PROMINENT_INTAKE_SHARED_SECRET` is **not** a stop on its own. The Worker passes it to the container only when the container starts (`envVars`), and the route reads the container's `process.env`, so a warm container keeps accepting the old header until it restarts.
2. Verify the stop: a POST to the route with a valid secret must be refused (403 from the rule). Check also that `external_seller_intake_submissions` gains no rows.
3. Ship a forward correction, tested by the same migration test. Remove the rule only after it is verified.
