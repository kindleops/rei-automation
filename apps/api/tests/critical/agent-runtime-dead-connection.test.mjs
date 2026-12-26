// 2026-12-26: a database restart left the runtime tick waiting on a dead socket. Its single-flight guard then
// skipped every later tick, and no agent text left until the process restarted. These tests use a real socket
// server that speaks just enough of the PostgreSQL protocol to connect, answer, and go silent.
import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'

import { AGENT_QUERY_TIMEOUT_MS, agentPgPoolConfig, createGuardedPgPool } from '../../src/lib/agent/live/live-agent.js'
import { createRuntimeMemoryStore, createRuntimePgStore } from '../../src/lib/agent/runtime/job-runtime.js'
import { runScheduledRuntimeTick, TICK_STALE_MS } from '../../src/lib/agent/runtime/runtime-service.js'
import { TICK_HARD_MAX_MS } from '../../src/lib/agent/runtime/runtime-tick.js'

const msg = (type, body = Buffer.alloc(0)) => {
  const len = Buffer.alloc(4)
  len.writeInt32BE(body.length + 4)
  return Buffer.concat([Buffer.from(type), len, body])
}
const READY = msg('Z', Buffer.from('I'))
const AUTH_OK = msg('R', Buffer.from([0, 0, 0, 0]))
const DONE = Buffer.concat([msg('C', Buffer.from('OK\0')), READY])

/** onQuery(sql, socket, connectionNo) → true when it answered (or chose silence) itself. */
async function fakePg(onQuery) {
  const sockets = []
  const server = net.createServer((socket) => {
    const no = sockets.push(socket)
    let started = false
    let buf = Buffer.alloc(0)
    socket.on('error', () => {})
    socket.on('data', (d) => {
      buf = Buffer.concat([buf, d])
      if (!started) {
        if (buf.length < 4 || buf.length < buf.readInt32BE(0)) return
        buf = buf.subarray(buf.readInt32BE(0))
        started = true
        socket.write(Buffer.concat([AUTH_OK, READY]))
      }
      while (buf.length >= 5 && buf.length >= buf.readInt32BE(1) + 1) {
        const end = buf.readInt32BE(1) + 1
        const type = String.fromCharCode(buf[0])
        const sql = buf.subarray(5, end - 1).toString()
        buf = buf.subarray(end)
        if (type === 'Q' && !onQuery(sql, socket, no)) socket.write(DONE)
      }
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const config = { ...agentPgPoolConfig({ AGENT_DATABASE_URL: `postgresql://u@127.0.0.1:${server.address().port}/x` }), max: 1 }
  return { config, sockets, close: () => { for (const s of sockets) s.destroy(); server.close() } }
}

test('the agent pool has a client-side limit above every server-side one, and TCP keep-alive', () => {
  const c = agentPgPoolConfig({ AGENT_DATABASE_URL: 'postgresql://u@127.0.0.1:55417/x' })
  assert.equal(c.query_timeout, AGENT_QUERY_TIMEOUT_MS)
  assert.ok(AGENT_QUERY_TIMEOUT_MS > 30_000 && AGENT_QUERY_TIMEOUT_MS < TICK_STALE_MS)
  assert.equal(c.keepAlive, true)
})

test('a statement the server never answers fails, and the next call gets a NEW connection', async () => {
  const pg = await fakePg((sql, _s, no) => no === 1 && sql.startsWith('begin')) // connection 1 goes silent
  const pool = createGuardedPgPool({ ...pg.config, query_timeout: 150 })
  try {
    const store = createRuntimePgStore({ pool })
    const t = Date.now()
    await assert.rejects(store.assertLeastPrivilege(), (e) => e.code === 'AGENT_RUNTIME_DB_UNAVAILABLE')
    assert.ok(Date.now() - t < 1500, 'the rollback on the dead socket does not wait for its own limit again and again')
    const { rowCount } = await pool.query('select 1') // max 1: only possible when the dead client was dropped
    assert.ok(rowCount == null || rowCount >= 0)
    assert.equal(pg.sockets.length, 2)
  } finally { await pool.end(); pg.close() }
})

test('a store that only releases its client cannot put a dead connection back', async () => {
  const pg = await fakePg((_sql, _s, no) => no === 1)
  const pool = createGuardedPgPool({ ...pg.config, query_timeout: 100 })
  try {
    const client = await pool.connect()
    await assert.rejects(client.query('select 1'), /Query read timeout/)
    client.release()
    await pool.query('select 1')
    assert.equal(pg.sockets.length, 2)
  } finally { await pool.end(); pg.close() }
})

test('a connection dropped while checked out is a query error, not a process error', async () => {
  const pg = await fakePg((_sql, socket, no) => { if (no === 1) socket.destroy(); return no === 1 })
  const pool = createGuardedPgPool(pg.config)
  try {
    const client = await pool.connect()
    await assert.rejects(client.query('select 1'))
    client.release()
    await pool.query('select 1')
    assert.equal(pg.sockets.length, 2)
  } finally { await pool.end(); pg.close() }
})

test('a hung tick blocks later ticks only until it is stale, and its late end does not unblock a newer one', async () => {
  const env = { NODE_ENV: 'test', AGENT_RUNTIME_ENABLED: '1' }
  assert.ok(TICK_STALE_MS > TICK_HARD_MAX_MS)
  let t = 1_000_000
  const now = () => t
  const good = createRuntimeMemoryStore({ now, limits: { runtime_enabled: true } })
  const hang = () => {
    let free
    const gate = new Promise((r) => { free = r })
    return { store: { ...good, limits: async () => { await gate; return good.limits() } }, free }
  }
  const a = hang()
  const b = hang()
  const first = runScheduledRuntimeTick({ env, store: a.store, now })
  t += TICK_STALE_MS - 1
  assert.equal((await runScheduledRuntimeTick({ env, store: good, now })).skipped, 'in_flight')
  t += 1
  const second = runScheduledRuntimeTick({ env, store: b.store, now })
  a.free()
  await first
  assert.equal((await runScheduledRuntimeTick({ env, store: good, now })).skipped, 'in_flight', 'the second tick still holds the guard')
  b.free()
  await second
  const r = await runScheduledRuntimeTick({ env, store: good, now })
  assert.equal(r.skipped, null)
  assert.equal(r.summary.worker_id, 'agent-runtime-tick')
})
