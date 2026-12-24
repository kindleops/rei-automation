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
    assert.deepEqual(out.fields.map((f) => f.name), ['id', 'source', 'thread_key', 'origin', 'use_case', 'is_manual', 'status', 'created_at', 'sent_at', 'body_hash', 'contact_closed_at', 'contact_closed_reason', 'thread_locked_at', 'provider_error_code'])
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

// ── owner_verified (PROPOSED_20261224040000): the feed names the owner's own manual sends ──────────────────────────
const OWNER = 'PROPOSED_20261224040000_agntei_supervisor_owner_verified'
const LIVE_FEED = path.join(REPO_DIR, 'scripts/db/fixtures/agntei_supervisor_recent_outbound_live_20261224.sql')
const FEED_COLUMNS = ['id', 'source', 'thread_key', 'origin', 'use_case', 'is_manual', 'status', 'created_at', 'sent_at', 'body_hash', 'contact_closed_at', 'contact_closed_reason', 'thread_locked_at', 'provider_error_code']
const ORG = '00000000-0000-4000-8000-00000000a001'
const FEED_DEF = "select pg_get_functiondef('public.agntei_supervisor_recent_outbound(timestamptz, integer)'::regprocedure) d"

async function ownerFeedDb() {
  const db = await supervisorDb()
  await db.pool.query('drop function public.agntei_supervisor_recent_outbound(timestamptz, integer)')
  await db.pool.query(sqlOf(LIVE_FEED))
  await db.pool.query('revoke all on function public.agntei_supervisor_recent_outbound(timestamptz, integer) from public, anon, authenticated, service_role; grant execute on function public.agntei_supervisor_recent_outbound(timestamptz, integer) to lc_agntei_supervisor')
  await db.pool.query('create schema if not exists agent; create table if not exists agent.operator_membership (org_id uuid not null, user_id uuid not null, role text not null)')
  return db
}
const readFeed = (db) => asRole(db, 'lc_agntei_supervisor', (c) => c.query('select * from public.agntei_supervisor_recent_outbound(since_at => $1, max_rows => $2)', [new Date(Date.now() - 3600_000).toISOString(), 100]))

test('PG supervisor: owner_verified is true only for an Inbox send the server recorded as the current owner\'s', { skip }, async () => {
  const db = await ownerFeedDb()
  try {
    const owner = crypto.randomUUID(), member = crypto.randomUUID(), otherOrgOwner = crypto.randomUUID()
    await db.pool.query('insert into agent.operator_membership (org_id, user_id, role) values ($1,$2,$3),($1,$4,$5),($6,$7,$3)', [ORG, owner, 'owner', member, 'operator', crypto.randomUUID(), otherOrgOwner])
    await db.pool.query(sqlOf(M(`${OWNER}.sql`)))
    const meta = (id, over = {}) => ({ manual_send_burst_guard: { owner_send: true }, manual_send_operator: { id, source: 'server_operator_principal' }, ...over })
    const cases = {
      owner: ['inbox:send_now:a', meta(owner), true],
      operator: ['inbox:send_now:b', meta(member), false],
      other_org_owner: ['inbox:send_now:c', meta(otherOrgOwner), false],
      unknown_user: ['inbox:send_now:d', meta(crypto.randomUUID()), false],
      not_recorded_as_owner_send: ['inbox:send_now:e', meta(owner, { manual_send_burst_guard: { owner_send: false } }), false],
      actor_only_stamped: ['inbox:send_now:f', meta(owner, { manual_send_operator: { id: owner, source: 'route_stamped_actor' } }), false],
      automatic_row: ['campaign:touch:g', meta(owner), false],
      no_metadata: ['inbox:send_now:h', {}, false],
      malformed_metadata: ['inbox:send_now:i', { manual_send_burst_guard: 'true', manual_send_operator: owner }, false],
    }
    const ids = {}
    let n = 0
    for (const [name, [key, metadata]] of Object.entries(cases)) {
      const r = await db.pool.query(
        "insert into public.send_queue (queue_key, message_body, to_phone_number, from_phone_number, queue_status, metadata) values ($1,$2,$3,'+13125550100','sent',$4) returning id::text id",
        [key, `owner feed ${name}`, `+1312555${String(1000 + n++)}`, metadata])
      ids[r.rows[0].id] = name
    }
    const out = await readFeed(db)
    assert.deepEqual(out.fields.map((f) => f.name), [...FEED_COLUMNS, 'owner_verified'])
    const got = Object.fromEntries(out.rows.filter((r) => ids[r.id]).map((r) => [ids[r.id], r.owner_verified]))
    assert.deepEqual(got, Object.fromEntries(Object.entries(cases).map(([k, v]) => [k, v[2]])))

    // ownership is read now, not remembered: a removed owner stops counting
    await db.pool.query('delete from agent.operator_membership where user_id = $1', [owner])
    assert.ok((await readFeed(db)).rows.every((r) => r.owner_verified === false))
    // same grants as before
    for (const role of ['anon', 'authenticated', 'service_role']) {
      await assert.rejects(asRole(db, role, (c) => c.query('select * from public.agntei_supervisor_recent_outbound(now(), 1)')), /permission denied/, role)
    }
  } finally { await db.drop() }
})

test('PG supervisor: owner_verified applies twice safely, rolls back to the exact live function, and refuses an unknown version', { skip }, async () => {
  const db = await ownerFeedDb()
  try {
    const def = async () => (await db.pool.query(FEED_DEF)).rows[0].d
    const before = await def()
    await db.pool.query(sqlOf(M(`${OWNER}.sql`)))
    const after = await def()
    assert.match(after, /owner_verified boolean/)
    await db.pool.query(sqlOf(M(`${OWNER}.sql`)))
    assert.equal(await def(), after, 'a second apply changes nothing')
    await db.pool.query(sqlOf(M(`${OWNER}_rollback.sql`)))
    assert.equal(await def(), before)
    assert.deepEqual((await readFeed(db)).fields.map((f) => f.name), FEED_COLUMNS)

    // a function this change was not written for is left exactly as it is
    await db.pool.query(before.replace("lower(COALESCE(q.type, 'outbound')) NOT IN ('inbound')", 'true').replace('k.locked_at AS thread_locked_at, r.provider_error_code', 'k.locked_at AS thread_locked_at,  r.provider_error_code'))
    const changed = await def()
    assert.notEqual(changed, before)
    await assert.rejects(db.pool.query(sqlOf(M(`${OWNER}.sql`))), /not the version this change was written for/)
    assert.equal(await def(), changed)
  } finally { await db.drop() }
})
