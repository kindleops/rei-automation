// Launch condition 7, LeadCommand lane, on a DISPOSABLE PostgreSQL 17 (CI: .github/workflows/agent-s3-persistence.yml,
// job pg17, glob tests/critical/agent-*.test.mjs). Migration PROPOSED_20261128120000_agntei_supervisor_leadcommand.sql:
//   * the role lc_agntei_supervisor: least privilege (verify file all true; no table access; EXECUTE on the four only);
//   * the four contract functions called AS THE ROLE with the AGNTEI contract's NAMED arguments (what PostgREST sends):
//     recent_outbound(since_at, max_rows), beat(beat_at, pass_count, ok, signature), halt(reason), lock_thread(thread_key, reason);
//   * end to end with the API gate: a beat signed with the heartbeat key passes evaluateSupervisorHeartbeat, a forged
//     one does not, a stale one does not; halt sets the stop and an ok beat never clears it; a lock is seen by
//     checkSupervisorThreadLock through the service_role read;
//   * the posttest fixture, and the rollback round-trip (rollback → nothing left → re-apply).
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { pgAvailable, skipReason, freshDb, REPO_DIR } from '../pg/agent-pg-harness.mjs'
import {
  evaluateSupervisorHeartbeat,
  checkSupervisorThreadLock,
  SUPERVISOR_REASONS,
  SUPERVISOR_HEARTBEAT_KEY_ENV,
} from '../../src/lib/domain/supervisor/agntei-supervisor-gate.js'

const skip = pgAvailable() ? false : skipReason
const M = (f) => path.join(REPO_DIR, 'supabase/migrations', f)
const BASE = 'PROPOSED_20261128120000_agntei_supervisor_leadcommand'
const FILES = {
  pretest: M(`${BASE}_pretest.sql`),
  apply: M(`${BASE}.sql`),
  verify: M(`${BASE}_verify.sql`),
  posttest: M(`${BASE}_posttest.sql`),
  rollback: M(`${BASE}_rollback.sql`),
  rollbackPosttest: M(`${BASE}_rollback_posttest.sql`),
}
const SEND_QUEUE_BASELINE = path.join(REPO_DIR, 'scripts/db/fixtures/send_queue_live_baseline.sql')
const FIXTURE = `
  create table if not exists public.system_control (key text primary key, value text, updated_at timestamptz default now());
  create table if not exists public.sms_suppression_list (id uuid primary key default gen_random_uuid(), phone_e164 text, is_active boolean, suppression_reason text, created_at timestamptz default now());`
const sqlOf = (f) => fs.readFileSync(f, 'utf8')
const KEY = crypto.randomBytes(32)
const ENV = { NODE_ENV: 'test', [SUPERVISOR_HEARTBEAT_KEY_ENV]: KEY.toString('hex') }
const sign = (beatAtIso, passes, ok, key = KEY) => crypto.createHmac('sha256', key).update(`v1|leadcommand|${Date.parse(beatAtIso)}|${passes}|${ok ? 1 : 0}`).digest('hex')

async function supervisorDb() {
  const db = await freshDb({ apply: false })
  // the role is cluster-global: a leftover from an earlier database of this run is dropped first
  await db.pool.query('drop role if exists lc_agntei_supervisor').catch(() => {})
  await db.pool.query(sqlOf(SEND_QUEUE_BASELINE))
  await db.pool.query(FIXTURE)
  await db.pool.query(sqlOf(FILES.pretest))
  await db.pool.query(sqlOf(FILES.apply))
  return db
}

/** Run `fn(client)` as `role` inside one transaction (what PostgREST does after verifying the JWT), then commit. */
async function asRole(db, role, fn) {
  const c = await db.pool.connect()
  try {
    await c.query('begin')
    await c.query(`set local role ${role}`)
    const out = await fn(c)
    await c.query('commit')
    return out
  } catch (e) {
    await c.query('rollback').catch(() => {})
    throw e
  } finally {
    c.release()
  }
}
/** A supabase-js-shaped client whose rpc runs as service_role (what the API holds). */
const serviceRpc = (db) => ({
  rpc: async (fn, args = {}) => {
    try {
      const names = Object.keys(args)
      const call = names.length ? `${names.map((n, i) => `${n} => $${i + 1}`).join(', ')}` : ''
      const row = await asRole(db, 'service_role', (c) => c.query(`select public.${fn}(${call}) as r`, names.map((n) => args[n])))
      return { data: row.rows[0].r, error: null }
    } catch (error) {
      return { data: null, error: { message: error.message } }
    }
  },
})
const gateStatus = async (db) => (await serviceRpc(db).rpc('agntei_supervisor_gate_status')).data

test('PG supervisor: the verify file is all true and the posttest passes (role grants, the four functions, append-only)', { skip }, async () => {
  const db = await supervisorDb()
  try {
    const verify = await db.pool.query(sqlOf(FILES.verify))
    const rows = (Array.isArray(verify) ? verify : [verify]).flatMap((r) => r.rows || [])
    assert.ok(rows.length >= 10, `verify rows: ${rows.length}`)
    for (const r of rows) assert.equal(r.ok, true, `verify failed: ${r.check}`)
    await db.pool.query(sqlOf(FILES.posttest))
    // the posttest rolled back: nothing it wrote is left
    assert.equal((await db.pool.query('select count(*)::int n from public.agntei_supervisor_beats')).rows[0].n, 0)
    assert.equal((await db.pool.query("select count(*)::int n from public.system_control where key = 'queue_emergency_stop_at'")).rows[0].n, 0)
  } finally { await db.drop() }
})

test('PG supervisor: the role reaches nothing but the four functions, by the contract\'s named arguments', { skip }, async () => {
  const db = await supervisorDb()
  try {
    // named notation = what PostgREST sends for POST /rpc/<fn> with a JSON body
    const now = new Date().toISOString()
    const beat = await asRole(db, 'lc_agntei_supervisor', (c) => c.query(
      'select public.agntei_supervisor_beat(beat_at => $1, pass_count => $2, ok => $3, signature => $4) as r', [now, 1, true, sign(now, 1, true)]))
    assert.equal(beat.rows[0].r.accepted, true)
    const out = await asRole(db, 'lc_agntei_supervisor', (c) => c.query(
      'select * from public.agntei_supervisor_recent_outbound(since_at => $1, max_rows => $2)', [new Date(Date.now() - 3600_000).toISOString(), 50]))
    assert.deepEqual(out.fields.map((f) => f.name), ['id', 'source', 'thread_key', 'origin', 'use_case', 'is_manual', 'status', 'created_at', 'sent_at', 'body_hash', 'text', 'contact_closed_at', 'contact_closed_reason', 'thread_locked_at', 'provider_error_code'])
    const halt = await asRole(db, 'lc_agntei_supervisor', (c) => c.query('select public.agntei_supervisor_halt(reason => $1) as r', ['pg: lc-burst']))
    assert.equal(halt.rows[0].r.halted, true)
    const lock = await asRole(db, 'lc_agntei_supervisor', (c) => c.query('select public.agntei_supervisor_lock_thread(thread_key => $1, reason => $2) as r', ['+13125550123', 'pg: lc-duplicate-send']))
    assert.equal(lock.rows[0].r.locked, true)

    for (const [label, sql] of [
      ['read a table', 'select * from public.send_queue limit 1'],
      ['read the beats', 'select * from public.agntei_supervisor_beats'],
      ['write system_control', "update public.system_control set value = 'cleared' where key = 'queue_emergency_stop_at'"],
      ['read the gate status', 'select public.agntei_supervisor_gate_status()'],
      ['read lock status', "select public.agntei_supervisor_thread_lock_status(array['+13125550123'])"],
      ['delete a lock', 'delete from public.agntei_supervisor_thread_locks'],
    ]) {
      await assert.rejects(asRole(db, 'lc_agntei_supervisor', (c) => c.query(sql)), /permission denied/, label)
    }
    // and no API role can call a contract function
    for (const role of ['anon', 'authenticated', 'service_role']) {
      await assert.rejects(asRole(db, role, (c) => c.query("select public.agntei_supervisor_halt(reason => 'x')")), /permission denied/, role)
    }
  } finally { await db.drop() }
})

test('PG supervisor: end to end with the API gate — signed fresh ok passes; forged, failing and missing refuse; ok never clears a halt or a lock', { skip }, async () => {
  const db = await supervisorDb()
  try {
    // no beat ever recorded: born closed
    assert.equal(evaluateSupervisorHeartbeat(await gateStatus(db), { env: ENV }).reason, SUPERVISOR_REASONS.HEARTBEAT_MISSING)

    const beat = async (passes, ok, key = KEY) => {
      const at = new Date().toISOString()
      await asRole(db, 'lc_agntei_supervisor', (c) => c.query('select public.agntei_supervisor_beat(beat_at => $1, pass_count => $2, ok => $3, signature => $4)', [at, passes, ok, sign(at, passes, ok, key)]))
    }
    await beat(1, true)
    const ok = evaluateSupervisorHeartbeat(await gateStatus(db), { env: ENV })
    assert.equal(ok.ok, true, JSON.stringify(ok))

    await beat(2, true, crypto.randomBytes(32)) // signed with another key: the latest beat decides
    assert.equal(evaluateSupervisorHeartbeat(await gateStatus(db), { env: ENV }).reason, SUPERVISOR_REASONS.HEARTBEAT_FAILING)
    await beat(3, false)
    assert.equal(evaluateSupervisorHeartbeat(await gateStatus(db), { env: ENV }).reason, SUPERVISOR_REASONS.HEARTBEAT_FAILING)

    // halt + lock, then a healthy beat: nothing is cleared
    await asRole(db, 'lc_agntei_supervisor', (c) => c.query("select public.agntei_supervisor_halt(reason => 'pg: lc-provider-errors')"))
    await asRole(db, 'lc_agntei_supervisor', (c) => c.query("select public.agntei_supervisor_lock_thread(thread_key => '+13125550123', reason => 'pg: lc-burst')"))
    const stopBefore = (await db.pool.query("select value from public.system_control where key = 'queue_emergency_stop_at'")).rows[0].value
    await beat(4, true)
    assert.equal(evaluateSupervisorHeartbeat(await gateStatus(db), { env: ENV }).ok, true)
    assert.equal((await db.pool.query("select value from public.system_control where key = 'queue_emergency_stop_at'")).rows[0].value, stopBefore, 'an ok beat did not clear the halt')
    // the lock is found in another phone format, through the service_role read the API uses
    // (under NODE_ENV=test the check applies when a reader is given)
    const locked = await checkSupervisorThreadLock(['3125550123'], { env: ENV, readLock: async (keys) => (await serviceRpc(db).rpc('agntei_supervisor_thread_lock_status', { p_thread_keys: keys })).data })
    assert.deepEqual([locked.ok, locked.reason], [false, SUPERVISOR_REASONS.THREAD_LOCKED], JSON.stringify(locked))
    const other = await checkSupervisorThreadLock(['+13125550999'], { env: ENV, readLock: async (keys) => (await serviceRpc(db).rpc('agntei_supervisor_thread_lock_status', { p_thread_keys: keys })).data })
    assert.equal(other.ok, true)

    // the beat table is append-only, even for the owner
    await assert.rejects(db.pool.query('update public.agntei_supervisor_beats set ok = true'), /append_only/)
    await assert.rejects(db.pool.query('delete from public.agntei_supervisor_beats'), /append_only/)
    assert.equal((await db.pool.query('select count(*)::int n from public.agntei_supervisor_beats')).rows[0].n, 4)
  } finally { await db.drop() }
})

test('PG supervisor: rollback removes everything (never the stop it set), and the migration re-applies', { skip }, async () => {
  const db = await supervisorDb()
  try {
    await asRole(db, 'lc_agntei_supervisor', (c) => c.query("select public.agntei_supervisor_halt(reason => 'pg: before rollback')"))
    await db.pool.query(sqlOf(FILES.rollback))
    await db.pool.query(sqlOf(FILES.rollbackPosttest))
    const stop = (await db.pool.query("select value from public.system_control where key = 'queue_emergency_stop_at'")).rows[0]?.value
    assert.ok(stop && !/^(cleared|clear|false|off|0|none|null)$/i.test(stop), `the rollback left the stop in place: ${stop}`)
    await db.pool.query(sqlOf(FILES.pretest))
    await db.pool.query(sqlOf(FILES.apply))
    const verify = await db.pool.query(sqlOf(FILES.verify))
    for (const r of (Array.isArray(verify) ? verify : [verify]).flatMap((x) => x.rows || [])) assert.equal(r.ok, true, `re-apply verify: ${r.check}`)
  } finally {
    await db.pool.query(sqlOf(FILES.rollback)).catch(() => {})
    await db.drop()
  }
})
