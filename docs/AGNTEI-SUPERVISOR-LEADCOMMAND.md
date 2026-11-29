# AGNTEI independent supervisor: LeadCommand lane (launch condition 7)

Founder, 2026-11-28: campaign automation turns on only after AGNTEI's supervisor can halt LeadCommand's own
senders. The AGNTEI lane is approved at agntau `e0444958` (review task_730bb511). This is the LeadCommand side.

## What it is

| Piece | Where |
| --- | --- |
| Migration (PROPOSED) | `supabase/migrations/PROPOSED_20261128120000_agntei_supervisor_leadcommand.sql` (+ `_pretest`, `_verify`, `_posttest`, `_rollback`, `_rollback_posttest`) |
| Send-path gate | `apps/api/src/lib/domain/supervisor/agntei-supervisor-gate.js` |
| Binding check (last hop) | `apps/api/src/lib/providers/textgrid.js` `sendTextgridSMS` |
| Early check (automated) | `apps/api/src/lib/domain/queue/canonical-send-authority.js` |
| Early check (manual Inbox lock) | `apps/api/src/lib/domain/inbox/send-now-service.js` `executeManualInboxSendNow` |
| Tests | `apps/api/tests/critical/agntei-supervisor-gate.test.mjs` (unit, also imported by the p0-dispatch-gate suite), `apps/api/tests/critical/agent-supervisor-leadcommand-pg.test.mjs` (disposable Postgres), `rc-8.5.21-born-off.test.mjs` (key registered), the manifest entry `agntei_supervisor_leadcommand` in `scripts/db/migration-tests.manifest.mjs` |

### The role

`lc_agntei_supervisor`: NOLOGIN NOINHERIT, no privileged attribute, member of no role, granted to `authenticator`
so PostgREST can switch to it from a JWT `role` claim. `statement_timeout = 5s`, `search_path = public`. It has
USAGE on schema `public` and EXECUTE, granted by name, on exactly the four contract functions. It has no privilege
on any table, view or sequence. It cannot read the gate status, cannot read or release a lock, and cannot clear the
emergency stop.

Note: functions that some earlier migration left executable by `PUBLIC` are executable by every role, this one
included. The posttest and the verify file prove the role holds no *direct* grant beyond the four and no table
access, so such a function runs with no table privilege of its own.

### The four contract functions (names coded against on the AGNTEI side)

| Function | Notes |
| --- | --- |
| `agntei_supervisor_recent_outbound(since_at timestamptz, max_rows int)` | Read only. `send_queue` and `message_events` outbound rows since `since_at`, newest first, so truncation drops the oldest. Columns: `id`, `source`, `thread_key`, `origin`, `use_case`, `is_manual`, `status`, `created_at`, `sent_at`, `body_hash` (the AGNTEI adapter's format: first 24 hex characters of sha256 over the normalized body, that is lower case, whitespace runs collapsed to one space, trimmed; the body itself never leaves the database), `contact_closed_at`, `contact_closed_reason` (from `sms_suppression_list`), `thread_locked_at` (an active supervisor lock), `provider_error_code`. A `message_events` row that mirrors a `send_queue` row (`queue_id`) is left out, so one send is never reported twice. `since_at` is clamped to the last 7 days and `max_rows` to 1..5000. `is_manual` follows `isManualInboxSend` (queue key `inbox:send_now:`, `manual_reply`, `inbox_manual_send_now`, `metadata.source` inbox / manual_inbox, `metadata.manual_operator_send`). |
| `agntei_supervisor_beat(beat_at timestamptz, pass_count int, ok boolean, signature text)` | Appends one beat. Refuses a beat more than 5 minutes from the database clock and an empty signature. `ok = true` writes one row and clears nothing. Retention: each call prunes up to 500 beats received more than 7 days ago; beats are never updated and no younger beat can be deleted (trigger). |
| `agntei_supervisor_halt(reason text)` | Sets `system_control.queue_emergency_stop_at` unless a stop is already active (a person's stop stays as it is), with an audit row in `agntei_supervisor_events` (authority `supervisor`). It never clears anything. |
| `agntei_supervisor_lock_thread(thread_key text, reason text)` | Adds an active lock (idempotent: `already_locked: true`). The lock matches the same thread in any phone format (last ten digits). |

No function un-halts or unlocks. A person clears a halt through the operator control plane, and releases a lock as
the table owner (SQL editor):

```sql
update public.agntei_supervisor_thread_locks
   set released_at = now(), released_by = '<your name>', release_reason = '<why>'
 where id = <lock id> and released_at is null;
```

The update guard allows exactly that, once, and refuses `released_by` values naming the supervisor.

### The signature

`HMAC-SHA256(key, "v1|leadcommand|" + <beat_at in epoch ms> + "|" + <pass_count> + "|" + ("1" | "0"))`, hex or
base64. The database stores it as sent; the API verifies it, because the key is not in the database (it lives in
the AGNTEI secret store, and as a deployment secret of this API). The role grant authenticates the caller: only
`lc_agntei_supervisor` can execute the beat function and no API role can write the beat table.

## What the API enforces

- **Every automated send path** refuses before the provider call unless the latest beat is fresh (at most 180 s old
  on the database clock, not dated more than 30 s ahead), signed with the heartbeat key, and `ok`:
  `supervisor_heartbeat_missing` (no beat ever), `supervisor_heartbeat_stale`, `supervisor_heartbeat_failing`
  (`ok = false`, bad signature, key not configured, or the status unreadable). Automated = everything that is not an
  authenticated operator's manual Inbox send, proven only by a verdict `manual-send-authority.js` issued. That covers
  the queue runner and its per-row processor (auto-reply, follow-up, nurture, campaign rows, agent texts, workflow
  rows, retries and replays), campaign row dispatch, buyer blasts, send-now without an operator, verification and
  the scoped canary.
- The check is in `sendTextgridSMS` (every provider call crosses it) and in `evaluateCanonicalSendAuthority` (every
  automated path calls it before claiming a row, so a held row is skipped untouched and goes out after the
  supervisor is healthy again, if nothing else holds it).
- **The manual Inbox send** is not held by the heartbeat. It refuses on a supervisor-locked thread
  (`supervisor_thread_locked`), and on an unreadable lock (`supervisor_thread_lock_unreadable`), both before any
  queue row and again at the last hop.
- Read fresh on every send, never cached (like the kill switches in `system-control.js`).
- **Born closed.** No beat, no key, or no database means every automated send refuses.
- Under `NODE_ENV=test` the check applies only when a test enforces it or hands in a reader (existing send-path tests
  run without a database). Outside the test runtime it always applies.

## What the operator must do to deploy

Order matters. Nothing here is applied or deployed by this change.

1. **Apply the migration** to production (after review):
   1. run `PROPOSED_20261128120000_agntei_supervisor_leadcommand_pretest.sql` (read only, ends in ROLLBACK);
   2. apply `PROPOSED_20261128120000_agntei_supervisor_leadcommand.sql`;
   3. run `PROPOSED_20261128120000_agntei_supervisor_leadcommand_verify.sql`: every row must be `ok = t`.
2. **Set the API secret `AGNTEI_SUPERVISOR_HEARTBEAT_KEY`** on the API deployment (Cloudflare secret, never in
   `wrangler.toml` or a table): the same 32 bytes as the AGNTEI Keychain item `agntei-supervisor-heartbeat-hmac`,
   as 64 hex characters (or base64). Without it every automated send refuses (`supervisor_heartbeat_failing`,
   detail `heartbeat_key_missing`). The API container may need the variable forwarded, as was done for
   `QUEUE_OWNER_RELEASE_SECRET` (c4292f3d); that file is outside this change.
3. **Deploy the API build** that carries the gate. From this moment every automated send refuses until step 5.
   The manual Inbox keeps working (it refuses only on locks). If the API ships before step 1, the gate status
   function is missing: every automated send refuses and every manual Inbox send refuses too (the lock read fails
   closed). Do step 1 first.
4. **Mint the supervisor's token**: a JWT signed with the project's JWT secret whose `role` claim is
   `lc_agntei_supervisor` (as for `lc_mcp_reader` / `lc_action_gateway`), with an expiry you are prepared to rotate.
   It is not the service-role key and must never be one. Store it, and the project URL, in the AGNTEI secret store:
   - `agntei-supervisor-leadcommand-url` = `https://<project-ref>.supabase.co`
   - `agntei-supervisor-leadcommand-token` = the JWT
5. **Start (or restart) the AGNTEI supervisor process** and confirm, within a minute:
   - `select public.agntei_supervisor_gate_status();` (as service_role) shows `present: true`, `ok: true` and a
     `beat_at` under 30 s old;
   - the AGNTEI status route `GET /api/comms/supervisor` shows the LeadCommand watcher healthy.
6. Only then turn campaign automation on (founder decision).

Rollback: `PROPOSED_20261128120000_agntei_supervisor_leadcommand_rollback.sql`, after rolling the API back (otherwise
every send refuses, manual included). It never clears `queue_emergency_stop_at`. Revoke the token as well.

## Contract with the AGNTEI adapter (agntau e0444958, supervisor-leadcommand.ts, supervisorHeartbeat.ts)

- **RPC bodies (confirmed):** `{since_at: ISO, max_rows: int}`, `{beat_at: ISO, pass_count: int, ok: boolean,
  signature: string}`, `{reason}`, `{thread_key, reason}`. PostgREST matches these JSON keys to the parameter names.
- **Signature (confirmed):** HMAC-SHA256, hex digest, over `['v1','leadcommand', beatAt epoch ms, passCount, ok?1:0].join('|')`.
  `beat_at` arrives as an ISO string; the signed value is the epoch milliseconds of that instant, which is what
  the gate recomputes from the stored `timestamptz`.
- **Rows read (confirmed):** `id`, `source`, `thread_key`, `origin`/`use_case`, `is_manual`, `status`,
  `created_at`, `contact_closed_at`, `contact_closed_reason`, `thread_locked_at` and a body hash. No body text is
  sent (hashing is preferred).
- **Still to confirm:** the exact text normalization AGNTEI applies before hashing (this side: lower case,
  whitespace collapsed, trimmed), which matters only if AGNTEI compares these hashes with ones it computed itself;
  and the key encoding (the gate accepts hex or base64 of the 32 bytes, or the literal string; a mismatch fails
  every beat and keeps automated sends closed).
