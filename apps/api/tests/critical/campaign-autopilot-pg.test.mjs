// CAMPAIGN AUTOPILOT on a disposable PostgreSQL (AGENT_PG_TEST_DB_URL): the REAL gateway (as lc_action_gateway over the
// PostgREST stand-in) files the four requests through the REAL writer of PROPOSED_20261219120000_campaign_autopilot.sql,
// and the REAL runner decides them under an owner policy row with the agent_api capability store (the production
// registry; campaign services are spies over the disposable rows). Proves the JS request ≡ the SQL writer's base for
// every action, the requester stamping, the policy decision and its audit, and that policy-off / outside leave the
// approval pending for a human.
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'

import { pgAvailable, skipReason, applyInTransaction, REPO_DIR } from '../pg/agent-pg-harness.mjs'
import { makeGateway, sel, setControls, ORG, OWNER, OPERATOR } from '../helpers/action-gateway-pg.mjs'
import { t2World, seedCampaign } from '../helpers/action-gateway-t2-pg.mjs'
import { pgSupabase, isoPool } from '../helpers/pg-supabase.mjs'
import { createDefaultCapabilityRegistry } from '../../src/lib/agent/capabilities/index.js'
import { createCapabilityApprovals } from '../../src/lib/agent/capabilities/approvals.js'
import { createPgCapabilityStore } from '../../src/lib/agent/capabilities/stores.js'
import { loadCampaignRow } from '../../src/lib/domain/action-gateway/actions/t2/requests.js'
import { runCampaignAutopilot } from '../../src/lib/domain/campaigns/campaign-autopilot-runner.js'
import * as realStore from '../../src/lib/domain/campaigns/campaign-autopilot-store.js'
import { AUTOPILOT_ACTOR_ID } from '../../src/lib/domain/campaigns/campaign-autopilot-policy.js'

const skip = pgAvailable() ? false : skipReason
const MIGRATION = path.join(REPO_DIR, 'supabase/migrations/PROPOSED_20261219120000_campaign_autopilot.sql')
const GRANTS = [['campaigns.request_launch', 2], ['campaigns.build_targets', 2], ['campaigns.set_throughput', 2], ['campaigns.request_auto_enqueue', 2], ['campaigns.read', 1]]
const STOPS_CLEAR = { global_send_shutdown_at: '', queue_emergency_stop_at: '', queue_execution_mode: 'normal', queue_processor_mode: 'live', queue_runner_enabled: 'true', outbound_sms_enabled: 'true', queue_auto_enqueue_enabled: 'false' }

async function world() {
  const { env, creds } = await t2World({ grants: GRANTS, agents: ['agt_cyrus', 'agt_vale'] })
  await applyInTransaction(env.db.pool, MIGRATION)
  await setControls(env.owner, STOPS_CLEAR)
  await env.owner.query(`alter table public.campaigns add column if not exists market text, add column if not exists auto_queue_enabled boolean, add column if not exists emergency_stop_at timestamptz, add column if not exists metadata jsonb`)
  const sb = pgSupabase(env.db.trackPool(isoPool(env.url, 4)))
  const calls = { launch: [], update: [], build: [], system: [] }
  const row = (id) => loadCampaignRow(sb, id)
  const services = {
    campaigns: {
      row,
      get: async (id) => ({ ok: true, campaign: await row(id) }),
      async launch(args) { calls.launch.push(args); await env.owner.query(`update public.campaigns set status = 'active' where id = $1`, [args.campaign_id]); return { ok: true, state: 'active', inserted: 10 } },
      async update(id, patch) { calls.update.push({ id, ...patch }); const cols = Object.keys(patch); await env.owner.query(`update public.campaigns set ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')} where id = $1`, [id, ...cols.map((c) => patch[c])]); return { ok: true } },
      async buildTargets(id, input) { calls.build.push({ id, input }); return { ok: true, built_count: 5, preview: { ready_to_queue: 5 } } },
    },
  }
  const capStore = createPgCapabilityStore({ pool: env.db.api })
  const approvals = createCapabilityApprovals({ store: capStore, registry: createDefaultCapabilityRegistry(), services })
  // the real store over the disposable rows; the calls the PostgREST stand-in cannot express run as plain SQL against the
  // REAL functions (as service_role where the grant matters)
  const asService = async (sql, params) => { const c = await env.db.pool.connect(); try { await c.query('begin'); await c.query('set local role service_role'); const r = await c.query(sql, params); await c.query('commit'); return r.rows[0]?.r } catch (e) { await c.query('rollback').catch(() => {}); throw e } finally { c.release() } }
  const store = { ...realStore,
    async targetFacts() { return { total: 5, markets: ['Dallas, TX'], null_market: 0, min_score: 80, null_score: 0 } },
    syncGrants: (_db, org) => asService('select public.campaign_autopilot_sync_grants($1) r', [org]),
    tryLease: (_db, holder, secs) => asService('select public.campaign_autopilot_try_lease($1, $2) r', [holder, secs]),
    releaseLease: (_db, holder) => asService('select public.campaign_autopilot_release_lease($1) r', [holder]),
    requestOrigin: async (_db, id) => { const r = await asService('select public.campaign_autopilot_request_origin($1) r', [id]); return r && typeof r === 'object' ? r : null },
  }
  const setSystemValues = async (pairs) => { calls.system.push(pairs); await setControls(env.owner, pairs); return { ok: true, blocked_keys: [] } }
  const run = () => runCampaignAutopilot({ db: sb, approvals, capStore, orgId: ORG, store, setSystemValues })
  const { gateway } = makeGateway(env)
  // the owner's save: a policy row, then the grant sync (which also keeps the system actor a member)
  const policy = async (over = {}) => {
    const id = (await sel(env.owner, `insert into public.campaign_autopilot_policy (org_id, enabled, allowed_agents, allowed_markets, allowed_strategies, min_acquisition_score, excluded_flags, daily_ceiling, max_daily_step_up, allow_auto_enqueue, expires_at, granted_by)
      values ($1, $2, $3, $4, $5, null, array['vacant'], $6, $7, true, now() + interval '30 days', $8) returning id`,
    [ORG, over.enabled ?? true, over.agents ?? ['agt_cyrus'], over.markets ?? ['*'], ['ownership_check'], over.ceiling ?? 2500, over.stepUp ?? 500, OWNER]))[0].id
    await store.syncGrants(null, ORG)
    return id
  }
  return { env, creds, gateway, calls, run, policy, store, approvalRow: async (id) => (await sel(env.owner, 'select * from agent.approval_request where approval_id = $1', [id]))[0], auditRows: () => sel(env.owner, 'select * from public.campaign_autopilot_audit order by id') }
}

test('PG autopilot: the gateway files all four requests through the real writer (requester = the intent\'s agent); the owner policy approves them and the same services run; audited', { skip }, async () => {
  const w = await world()
  try {
    const live = await seedCampaign(w.env.owner, { status: 'active', daily_cap: 750, send_interval_seconds: 45 })
    const draft = await seedCampaign(w.env.owner, { status: 'draft', daily_cap: 500 })
    await w.env.owner.query(`update public.campaigns set auto_queue_enabled = true, metadata = '{"template_use_case":"ownership_check","composer_campaign_size":"custom"}'::jsonb where id = any($1)`, [[live, draft]])
    const call = (tool, args, agent = 'agt_cyrus') => w.gateway.call({ credential: w.creds[agent], tool, args })
    // decided oldest first: the build is decided before the throughput change that would make its snapshot drift
    const b = await call('build_campaign_targets', { client_request_id: 'ap-bt-0001', campaign_id: live, reason: 'audience exhausted' })
    const l = await call('request_campaign_launch', { client_request_id: 'ap-la-0001', campaign_id: draft, start: 'now', reason: 'cohort ready' })
    const e = await call('request_campaign_auto_enqueue', { client_request_id: 'ap-ae-0001', reason: 'targets built' })
    const t = await call('set_campaign_throughput', { client_request_id: 'ap-tp-0001', campaign_id: live, changes: { daily_cap: 5000, send_interval_seconds: 18 }, reason: 'scale toward 2,500' })
    const v = await call('set_campaign_throughput', { client_request_id: 'ap-tp-0002', campaign_id: live, changes: { daily_cap: 900 }, reason: 'scale' }, 'agt_vale')
    for (const r of [t, l, b, e, v]) assert.equal(r.code, 'AUTOPILOT_REQUEST_FILED', JSON.stringify(r))
    const apr = await w.approvalRow(t.result.approval_id)
    assert.deepEqual([apr.state, apr.capability_id, apr.intended_change.agent_id, apr.intended_change.source, apr.requested_by], ['pending', 'campaigns.prepare_throughput_approval', 'agt_cyrus', 'action_gateway:agt_cyrus', OPERATOR])
    assert.equal((await sel(w.env.owner, 'select daily_cap from public.campaigns where id = $1', [live]))[0].daily_cap, 750, 'filing changes nothing')

    // policy OFF: nothing is decided
    assert.equal((await w.run()).skipped, 'POLICY_ABSENT')
    const pid = await w.policy()
    const r = await w.run()
    assert.equal(r.policy_id, pid)
    const state = async (x) => (await w.approvalRow(x.result.approval_id)).state
    assert.equal(await state(t), 'executed')
    assert.equal(await state(l), 'executed')
    assert.equal(await state(b), 'executed')
    assert.equal(await state(e), 'executed')
    assert.equal(await state(v), 'pending', 'agt_vale is not an allowed agent: a human decides')
    assert.deepEqual(w.calls.update[0], { id: live, daily_cap: 1250, send_interval_seconds: 18 }, 'clamped to the 24 h step-up (750 + 500)')
    assert.equal(w.calls.launch[0].campaign_id, draft)
    assert.equal(w.calls.launch[0].operator, AUTOPILOT_ACTOR_ID, 'the launch runs under the policy\'s system actor, not as the owner')
    assert.equal(w.calls.launch[0].authority.source, 'campaign_autopilot_policy')
    assert.deepEqual(w.calls.build[0], { id: live, input: { internal_authorized: false } })
    assert.deepEqual(w.calls.system, [{ queue_auto_enqueue_enabled: 'true' }])
    const done = await w.approvalRow(t.result.approval_id)
    assert.deepEqual([done.decided_by, done.decision, done.execution_result.authority, done.execution_result.decided_via, done.execution_result.policy_id, done.execution_result.grantor],
      [AUTOPILOT_ACTOR_ID, 'approve', 'auto_approved', 'campaign_autopilot_policy', pid, OWNER])
    assert.equal(done.execution_result.before_daily_cap, 750)
    const audit = await w.auditRows()
    const tp = audit.find((a) => a.approval_id === t.result.approval_id)
    assert.deepEqual([tp.action, tp.outcome, tp.policy_id, tp.before.daily_cap, tp.after.daily_cap], ['throughput', 'executed', pid, 750, 1250])
    assert.equal(audit.find((a) => a.approval_id === v.result.approval_id).code, 'AGENT_NOT_ALLOWED')
    // a second run never executes twice; the human-required row is not repeated
    await w.run()
    assert.equal(w.calls.update.length, 1)
    assert.equal((await w.auditRows()).filter((a) => a.approval_id === v.result.approval_id).length, 1)
  } finally { await w.env.db.drop() }
})

test('PG autopilot: an emergency stop overrides an enabled policy; the policy row is owner-only and append-only; the grant sync follows the policy', { skip }, async () => {
  const w = await world()
  try {
    const live = await seedCampaign(w.env.owner, { status: 'active', daily_cap: 750 })
    await w.env.owner.query(`update public.campaigns set auto_queue_enabled = true, metadata = '{"template_use_case":"ownership_check"}'::jsonb where id = $1`, [live])
    await w.policy()
    await setControls(w.env.owner, { queue_emergency_stop_at: new Date().toISOString() })
    const t = await w.gateway.call({ credential: w.creds.agt_cyrus, tool: 'set_campaign_throughput', args: { client_request_id: 'ap-tp-0101', campaign_id: live, changes: { daily_cap: 1000 }, reason: 'scale' } })
    await w.run()
    assert.equal((await w.approvalRow(t.result.approval_id)).state, 'pending')
    assert.equal(w.calls.update.length, 0)
    assert.equal((await w.auditRows()).find((a) => a.approval_id === t.result.approval_id).outcome, 'skipped_stop')
    await assert.rejects(w.env.owner.query(`insert into public.campaign_autopilot_policy (org_id, enabled, allowed_agents, allowed_markets, allowed_strategies, daily_ceiling, max_daily_step_up, expires_at, granted_by)
      values ($1, true, array['agt_cyrus'], array['*'], array['ownership_check'], 2500, 500, now() + interval '1 day', $2)`, [ORG, OPERATOR]), /CAMPAIGN_AUTOPILOT_OWNER_ONLY/)
    await assert.rejects(w.env.owner.query('update public.campaign_autopilot_policy set daily_ceiling = 9000'), /APPEND_ONLY/)
    const s = await w.store.syncGrants(null, ORG)
    assert.equal(s.ok, true)
    assert.deepEqual(s.unregistered, [])
    await w.policy({ agents: ['agt_vale'] })
    const s2 = await w.store.syncGrants(null, ORG)
    // policy() already synced once: cyrus lost the four there; this sync keeps vale's
    assert.equal(s2.ok, true, JSON.stringify(s2))
    const revokedCyrus = await sel(w.env.owner, `select count(*)::int n from action_gateway.capability_grants where agent_id = 'agt_cyrus' and revoked_at is not null and capability <> 'campaigns.read'`)
    assert.equal(revokedCyrus[0].n, 4)
    assert.ok(s2.kept.some((m) => m.startsWith('agt_vale:')))
    // one tap off: a disabled policy revokes every autopilot request grant
    await w.policy({ enabled: false, agents: ['agt_vale'] })
    assert.equal((await sel(w.env.owner, `select count(*)::int n from action_gateway.capability_grants where revoked_at is null and capability in ('campaigns.request_launch', 'campaigns.build_targets', 'campaigns.set_throughput', 'campaigns.request_auto_enqueue')`))[0].n, 0)
    const left = await sel(w.env.owner, `select capability from action_gateway.capability_grants where agent_id = 'agt_cyrus' and revoked_at is null order by 1`)
    assert.deepEqual(left.map((x) => x.capability), ['campaigns.read'])
  } finally { await w.env.db.drop() }
})
