// Capabilities a HUMAN decides for Action Gateway T2 REQUEST actions (docs/ACTION-MCP.md §8).
//
// Only the Action Gateway files these approvals (public.action_gateway_dw_human_request verifies every
// authority field against the agent's intent); prepare() refuses, and they are not model-facing tools of the
// operator-session plane (filed_by: 'action_gateway'). A named operator decides through the EXISTING path
// (POST /api/cockpit/agent/actions/approvals/:id/decide → approvals.decide: payload hash echo, drift re-check,
// single claim). executeApproved re-runs the owner's rules and calls the EXISTING service AS that operator.
// The drift snapshots are the shared ones (domain/action-gateway/actions/t2/requests.js), so the gateway and
// the decide path compute them identically.
import { hashCanonical } from '../../runtime/canonical.js'
import { UUID, obj } from './_schema.js'
import { dispositionSnapshot, temperatureSnapshot, holdSnapshot, campaignSnapshot } from '../../../domain/action-gateway/actions/t2/requests.js'
import { AGENT_SOURCE_RE, neverReviveCode } from '../../../domain/action-gateway/actions/t2/shared.js'
import { dispositionRuleVerdict } from '../../../domain/action-gateway/actions/t2/update-lead-disposition.js'
import { temperatureRuleVerdict } from '../../../domain/action-gateway/actions/t2/update-lead-temperature.js'
import { planAdjustmentVerdict } from '../../../domain/action-gateway/actions/t2/adjust-campaign-plan.js'
import { BUILDABLE } from '../../../domain/action-gateway/actions/campaigns/autopilot.js'
import { campaignSizeChange, contactWindowChange } from '../../../domain/campaigns/campaign-autopilot-policy.js'

const gatewayOnly = async () => ({ ok: false, code: 'FILED_BY_ACTION_GATEWAY_ONLY' })
const fromAgent = (change) => AGENT_SOURCE_RE.test(String(change?.source || ''))
const refused = (code) => ({ ok: false, code })
const base = (o) => ({
  version: 1, output_schema: { type: 'object' }, tier: 'requires_explicit_approval', cost_class: 'db_light', min_role: 'operator', filed_by: 'action_gateway',
  limits: { per_min: 10, per_day: 500, timeout_ms: 30_000, rows_to_model: 5 }, prepare: gatewayOnly, ...o,
})

export const actionGatewayRequestCapabilities = [
  base({
    id: 'inbox.prepare_disposition_change',
    domain: 'inbox',
    title: 'Set a lead disposition (agent request)',
    description: 'A human decision on an agent\'s request to set ONE thread\'s disposition. Approving runs the lead-state writer (dry run, then the write) with every invariant and the ownership rules re-checked.',
    input_schema: obj({ thread_id: UUID }, ['thread_id']),
    side_effect: 'internal_write',
    approval_class: 'default',
    touches: ['lead_state'],
    wraps: { service: 'lead-state/patch-universal-lead-state#patchUniversalLeadState', module: 'apps/api/src/lib/domain/lead-state/patch-universal-lead-state.js' },
    compensation: { kind: 'inverse_disposition', note: 'A later request (or the operator in the inbox) sets the previous disposition back.' },
    idempotency: (input) => hashCanonical({ t: input.thread_id }),
    async snapshot(target, ctx) { return dispositionSnapshot(await ctx.services.leadState.threadRow(target.thread_id)) },
    async executeApproved(change, ctx) {
      if (!fromAgent(change)) return refused('SOURCE_NOT_AN_AGENT')
      const t = await ctx.services.leadState.threadRow(change.thread_id)
      if (!t?.thread_key) return refused('THREAD_NOT_FOUND')
      const never = neverReviveCode({ thread_id: t.id, thread_key: t.thread_key, property_id: t.property_id })
      if (never) return refused(never)
      if (t.is_suppressed === true) return refused('CONTACT_NOT_PERMITTED')
      const hold = await ctx.services.holds.check({ threadKey: t.thread_key, threadId: t.id, propertyId: t.property_id || null, capability: 'ai_action' })
      if (hold?.held !== false) return refused(hold?.fail_closed ? 'AUTOMATION_HOLD_LOOKUP_FAILED' : 'AUTOMATION_HOLD')
      const [messages, block] = await Promise.all([ctx.services.leadState.messages(t.thread_key), ctx.services.leadState.contactBlock({ thread_key: t.thread_key, phone: t.thread_key, property_id: t.property_id || null })])
      const v = await dispositionRuleVerdict({ to: change.to_disposition, from: String(t.disposition || '').toLowerCase() || null, messages, block })
      if (v) return refused(v.code)
      const args = { threadKey: t.thread_key, patch: { disposition: change.to_disposition }, meta: { change_source: 'ai', reason: change.reason, source_view: 'action_gateway', actor: ctx.approver, approval_id: ctx.approval_id, requested_by_agent: change.source } }
      const dry = await ctx.services.leadState.patch({ ...args, dryRun: true })
      if (!dry?.ok) return refused(String(dry?.reason || 'DRY_RUN_REFUSED').toUpperCase().slice(0, 80))
      const r = await ctx.services.leadState.patch(args)
      return { ok: r?.ok === true, code: r?.ok ? 'DISPOSITION_SET' : String(r?.reason || 'PATCH_REFUSED').toUpperCase().slice(0, 80), state: change.to_disposition }
    },
    audit: (input) => ({ thread_id: input?.thread_id || null }),
  }),
  base({
    id: 'inbox.prepare_temperature_change',
    domain: 'inbox',
    title: 'Set a lead temperature (agent request)',
    description: 'A human decision on an agent\'s request to set ONE thread\'s lead temperature (cold / warm / hot) on a named evidence class. Approving runs the lead-state writer (dry run, then the write) with every invariant and the operator temperature lock re-checked. Contact eligibility (suppression, opt-out, wrong number) is neither read as permission nor changed.',
    input_schema: obj({ thread_id: UUID }, ['thread_id']),
    side_effect: 'internal_write',
    approval_class: 'default',
    touches: ['lead_state'],
    wraps: { service: 'lead-state/patch-universal-lead-state#patchUniversalLeadState', module: 'apps/api/src/lib/domain/lead-state/patch-universal-lead-state.js' },
    compensation: { kind: 'inverse_temperature', note: 'A later request (or the operator in the inbox) sets the previous temperature back; the request records from_temperature.' },
    idempotency: (input) => hashCanonical({ t: input.thread_id, k: 'temperature' }),
    async snapshot(target, ctx) { return temperatureSnapshot(await ctx.services.leadState.threadRow(target.thread_id)) },
    async executeApproved(change, ctx) {
      if (!fromAgent(change)) return refused('SOURCE_NOT_AN_AGENT')
      const t = await ctx.services.leadState.threadRow(change.thread_id)
      if (!t?.thread_key) return refused('THREAD_NOT_FOUND')
      const never = neverReviveCode({ thread_id: t.id, thread_key: t.thread_key, property_id: t.property_id })
      if (never) return refused(never)
      const hold = await ctx.services.holds.check({ threadKey: t.thread_key, threadId: t.id, propertyId: t.property_id || null, capability: 'ai_action' })
      if (hold?.held !== false) return refused(hold?.fail_closed ? 'AUTOMATION_HOLD_LOOKUP_FAILED' : 'AUTOMATION_HOLD')
      const v = temperatureRuleVerdict({ to: change.to_temperature, row: t })
      if (v) return refused(v.code)
      // change_source 'ai' + an explicit unlocked write: the agent's proposal never installs an operator lock; the registry's lock guard still refuses under an existing lock
      const args = { threadKey: t.thread_key, patch: { lead_temperature: change.to_temperature }, meta: { change_source: 'ai', reason: change.reason, temperature_reason: `agent_request:${change.basis}`, manual_temperature_lock: false, source_view: 'action_gateway', actor: ctx.approver, approval_id: ctx.approval_id, requested_by_agent: change.source } }
      const dry = await ctx.services.leadState.patch({ ...args, dryRun: true })
      if (!dry?.ok) return refused(String(dry?.reason || 'DRY_RUN_REFUSED').toUpperCase().slice(0, 80))
      const r = await ctx.services.leadState.patch(args)
      return { ok: r?.ok === true, code: r?.ok ? 'TEMPERATURE_SET' : String(r?.reason || 'PATCH_REFUSED').toUpperCase().slice(0, 80), state: change.to_temperature }
    },
    audit: (input) => ({ thread_id: input?.thread_id || null }),
  }),
  base({
    id: 'holds.prepare_release_approval',
    domain: 'inbox',
    title: 'Release an automation hold (agent request)',
    description: 'A human decision on an agent\'s request to release ONE automation hold. Approving releases it AS YOU in the hold registry (audited). Permanent exclusions and the Hartford hold are never released this way.',
    input_schema: obj({ hold_id: UUID }, ['hold_id']),
    side_effect: 'internal_write',
    approval_class: 'default',
    touches: ['automation_hold'],
    wraps: { service: 'holds/automation-hold-release#releaseAutomationHoldByOperator', module: 'apps/api/src/lib/domain/holds/automation-hold-release.js' },
    compensation: { kind: 'set_hold_again', note: 'An operator (or an agent, set_thread_hold) sets a new hold.' },
    idempotency: (input) => hashCanonical({ h: input.hold_id }),
    async snapshot(target, ctx) { return holdSnapshot(await ctx.services.holds.row(target.hold_id), target.hold_id) },
    async executeApproved(change, ctx) {
      if (!fromAgent(change)) return refused('SOURCE_NOT_AN_AGENT')
      const r = await ctx.services.holds.release({ hold_id: change.hold_id, released_by: ctx.approver, release_reason: `agent_request:${change.reason_code}; approval:${ctx.approval_id}` })
      return { ok: r?.ok === true, code: r?.code || null, state: r?.state || null }
    },
    audit: (input) => ({ hold_id: input?.hold_id || null }),
  }),
  base({
    id: 'campaigns.prepare_resume_approval',
    domain: 'campaigns',
    title: 'Resume a paused campaign (agent request)',
    description: 'A human decision on an agent\'s request to resume ONE paused campaign. Approving runs the campaign lifecycle resume, which re-checks launch and resume readiness; any blocker refuses it.',
    input_schema: obj({ campaign_id: UUID }, ['campaign_id']),
    side_effect: 'outbound_prepare',
    approval_class: 'campaign_launch',
    touches: ['campaign_lifecycle'],
    wraps: { service: 'campaigns/campaign-automation-service#applyCampaignLifecycleAction(resume)', module: 'apps/api/src/lib/domain/campaigns/campaign-automation-service.js' },
    compensation: { kind: 'pause_campaign', note: 'Pause it again (pause_campaign / Campaign Command); sent messages cannot be recalled.' },
    idempotency: (input) => hashCanonical({ c: input.campaign_id, a: 'resume' }),
    async snapshot(target, ctx) { return campaignSnapshot(await ctx.services.campaigns.row(target.campaign_id), target.campaign_id) },
    async executeApproved(change, ctx) {
      if (!fromAgent(change)) return refused('SOURCE_NOT_AN_AGENT')
      const r = await ctx.services.campaigns.lifecycle(change.campaign_id, { action: 'resume', reason: `agent_request_approved:${ctx.approval_id}` })
      return { ok: r?.ok === true, code: r?.ok ? 'CAMPAIGN_RESUMED' : String(r?.code || r?.error || 'RESUME_REFUSED').slice(0, 80), state: r?.to || r?.state || null }
    },
    audit: (input) => ({ campaign_id: input?.campaign_id || null }),
  }),
  base({
    id: 'campaigns.prepare_plan_adjustment_approval',
    domain: 'campaigns',
    title: 'Adjust a campaign plan (agent request)',
    description: 'A human decision on an agent\'s bounded change to ONE campaign\'s caps, pacing or texting window (08:00 to 21:00 local). Approving writes exactly those fields through the campaign editor\'s validation; never audience, market or eligibility.',
    input_schema: obj({ campaign_id: UUID }, ['campaign_id']),
    side_effect: 'internal_write',
    approval_class: 'campaign_launch',
    touches: ['campaign_plan'],
    wraps: { service: 'campaigns/campaign-automation-service#updateCampaign (bounded patch)', module: 'apps/api/src/lib/domain/campaigns/campaign-automation-service.js' },
    compensation: { kind: 'inverse_adjustment', note: 'The intended change records the previous values (before); a new request sets them back.' },
    idempotency: (input) => hashCanonical({ c: input.campaign_id, a: 'plan' }),
    async snapshot(target, ctx) { return campaignSnapshot(await ctx.services.campaigns.row(target.campaign_id), target.campaign_id) },
    async executeApproved(change, ctx) {
      if (!fromAgent(change)) return refused('SOURCE_NOT_AN_AGENT')
      const row = await ctx.services.campaigns.row(change.campaign_id)
      if (!row) return refused('CAMPAIGN_NOT_FOUND')
      const v = planAdjustmentVerdict(change.changes || {}, row)
      if (v) return refused(v.code)
      const r = await ctx.services.campaigns.update(change.campaign_id, { ...change.changes })
      return { ok: r?.ok === true, code: r?.ok ? 'CAMPAIGN_PLAN_ADJUSTED' : String(r?.error || 'UPDATE_REFUSED').slice(0, 80) }
    },
    audit: (input) => ({ campaign_id: input?.campaign_id || null }),
  }),
  // ── the campaign autopilot's requests (actions/campaigns/autopilot.js; PROPOSED_20261219120000_campaign_autopilot.sql).
  // Decided by the OWNER's standing campaign autopilot policy (campaign-autopilot-runner.js → approvals.decideByPolicy)
  // when the request is inside it, else by a named operator through the one decide path. request_campaign_launch reuses
  // campaigns.prepare_launch_approval (defs/campaigns.js) unchanged.
  base({
    id: 'campaigns.prepare_build_targets_approval',
    domain: 'campaigns',
    title: 'Build a campaign\'s targets (agent request)',
    description: 'A decision on an agent\'s request to (re)build ONE campaign\'s targets from its saved filters. Approving runs the campaign target build (unresolved filters refuse it; no queue rows are written).',
    input_schema: obj({ campaign_id: UUID }, ['campaign_id']),
    side_effect: 'internal_write',
    approval_class: 'campaign_launch',
    touches: ['campaign_targets'],
    wraps: { service: 'campaigns/campaign-automation-service#buildCampaignTargets', module: 'apps/api/src/lib/domain/campaigns/campaign-automation-service.js' },
    compensation: { kind: 'pause_campaign', note: 'Targets are rebuilt from the saved filters; a running campaign is paused from Campaign Command (pause_campaign) if the audience is wrong.' },
    idempotency: (input) => hashCanonical({ c: input.campaign_id, a: 'build_targets' }),
    async snapshot(target, ctx) { return campaignSnapshot(await ctx.services.campaigns.row(target.campaign_id), target.campaign_id) },
    async executeApproved(change, ctx) {
      if (!fromAgent(change)) return refused('SOURCE_NOT_AN_AGENT')
      const row = await ctx.services.campaigns.row(change.campaign_id)
      if (!row) return refused('CAMPAIGN_NOT_FOUND')
      const status = String(row.status || '').trim().toLowerCase()
      if (!BUILDABLE.includes(status)) return refused('CAMPAIGN_NOT_BUILDABLE')
      if (row.emergency_stop_at) return refused('CAMPAIGN_EMERGENCY_STOP')
      const r = await ctx.services.campaigns.buildTargets(change.campaign_id, { internal_authorized: false })
      const ready = Number(r?.preview?.ready_to_queue)
      const out = { ok: r?.ok === true, code: r?.ok ? 'CAMPAIGN_TARGETS_BUILT' : String(r?.error || 'BUILD_REFUSED').slice(0, 80), inserted: Number(r?.built_count) || 0, ready: Number.isFinite(ready) ? ready : null }
      // under the owner's policy a RUNNING campaign's freshly built rows are re-checked at once; outside ⇒ the campaign is
      // paused (the feeder would feed them) and the build is recorded as failed
      if (out.ok && typeof ctx.autopilot?.audienceGuard === 'function') {
        let g
        try { g = await ctx.autopilot.audienceGuard(change.campaign_id) } catch { g = { ok: false, code: 'AUDIENCE_GUARD_FAILED' } }
        if (!g?.ok) {
          // contain FIRST, never leave out-of-policy targets feeding: pause; if the pause fails, the campaign's own emergency
          // stop (the feeder and dispatch skip a campaign with emergency_stop_at); always alert
          const why = `campaign_autopilot_policy:audience_outside_policy:${String(g?.code || '').slice(0, 40)}`
          const p = await ctx.services.campaigns.lifecycle(change.campaign_id, { action: 'pause', reason: why }).catch(() => null)
          let state = p?.ok ? 'paused' : null
          if (!state) {
            const s = await ctx.services.campaigns.update(change.campaign_id, { emergency_stop_at: new Date(ctx.now ? ctx.now() : Date.now()).toISOString() }).catch(() => null)
            state = s?.ok ? 'emergency_stopped' : 'uncontained'
          }
          await Promise.resolve(ctx.services.alerts?.critical?.({ title: 'Campaign autopilot: built audience outside the policy', description: `Campaign ${change.campaign_id}: ${String(g?.code || 'outside')}; contained: ${state}. Approval ${ctx.approval_id}.` })).catch(() => {})
          return { ok: false, code: state === 'uncontained' ? 'AUDIENCE_OUTSIDE_POLICY_UNCONTAINED' : 'AUDIENCE_OUTSIDE_POLICY', reason: String(g?.code || '').slice(0, 60), state, inserted: out.inserted }
        }
      }
      return out
    },
    audit: (input) => ({ campaign_id: input?.campaign_id || null }),
  }),
  base({
    id: 'campaigns.prepare_throughput_approval',
    domain: 'campaigns',
    title: 'Set a campaign\'s throughput (agent request)',
    description: 'A decision on an agent\'s request to set ONE campaign\'s daily_cap and / or send_interval_seconds, and a draft / built campaign\'s size (all, or custom with total_cap). Approving writes exactly those fields through the campaign editor\'s validation (under the owner\'s autopilot policy the cap is the policy-clamped value).',
    input_schema: obj({ campaign_id: UUID }, ['campaign_id']),
    side_effect: 'internal_write',
    approval_class: 'campaign_launch',
    touches: ['campaign_plan'],
    wraps: { service: 'campaigns/campaign-automation-service#updateCampaign (daily_cap, send_interval_seconds)', module: 'apps/api/src/lib/domain/campaigns/campaign-automation-service.js' },
    compensation: { kind: 'inverse_adjustment', note: 'The intended change records the previous values (before); a new request sets them back.' },
    idempotency: (input) => hashCanonical({ c: input.campaign_id, a: 'throughput' }),
    async snapshot(target, ctx) { return campaignSnapshot(await ctx.services.campaigns.row(target.campaign_id), target.campaign_id) },
    async executeApproved(change, ctx) {
      if (!fromAgent(change)) return refused('SOURCE_NOT_AN_AGENT')
      const row = await ctx.services.campaigns.row(change.campaign_id)
      if (!row) return refused('CAMPAIGN_NOT_FOUND')
      // the owner's policy decides the CLAMPED values (ctx.autopilot.throughput); a human approves exactly the request
      const values = ctx.autopilot?.throughput || change.changes || {}
      const patch = {}
      if (values.daily_cap !== undefined) {
        if (!Number.isInteger(values.daily_cap) || values.daily_cap < 0 || values.daily_cap > 10_000) return refused('THROUGHPUT_OUT_OF_BOUNDS')
        patch.daily_cap = values.daily_cap
      }
      if (values.send_interval_seconds !== undefined) {
        if (!Number.isInteger(values.send_interval_seconds) || values.send_interval_seconds < 15 || values.send_interval_seconds > 3600) return refused('THROUGHPUT_OUT_OF_BOUNDS')
        patch.send_interval_seconds = values.send_interval_seconds
      }
      // the texting window (lc-drift-1221): 08:00 to 21:00, start before end
      if (values.contact_window_start !== undefined || values.contact_window_end !== undefined) {
        const v = contactWindowChange(values, row)
        if (!v.ok) return refused(v.code)
        Object.assign(patch, v.window)
      }
      // the campaign size (lc-drift-1221): the Composer's own payload rule (all ⇒ no total cap; custom ⇒ total_cap), written
      // through the same editor merge the Composer uses, only while the Composer edits the campaign (draft / built)
      let size = null
      if (values.campaign_size !== undefined || values.total_cap !== undefined) {
        const z = campaignSizeChange(values, row)
        if (!z.ok) return refused(z.code)
        if (typeof ctx.services.campaigns.sizePayload !== 'function') return refused('CAMPAIGN_SIZE_UNAVAILABLE')
        const sp = await ctx.services.campaigns.sizePayload({ campaign_size: z.campaign_size, ...(z.total_cap !== undefined ? { total_cap: z.total_cap } : {}) }, { isUpdate: true })
        Object.assign(patch, sp)
        size = z
      }
      if (!Object.keys(patch).length) return refused('NOTHING_TO_ADJUST')
      const beforeCap = row.daily_cap === null || row.daily_cap === undefined ? null : Number(row.daily_cap)
      const r = await ctx.services.campaigns.update(change.campaign_id, patch)
      return { ok: r?.ok === true, code: r?.ok ? 'CAMPAIGN_THROUGHPUT_SET' : String(r?.error || 'UPDATE_REFUSED').slice(0, 80), daily_cap: patch.daily_cap ?? null, send_interval_seconds: patch.send_interval_seconds ?? null, before_daily_cap: beforeCap, clamped: Boolean(ctx.autopilot?.clamped),
        ...(size ? { campaign_size: size.campaign_size, total_cap: size.total_cap ?? null } : {}),
        ...(patch.contact_window_start !== undefined ? { contact_window_start: patch.contact_window_start } : {}), ...(patch.contact_window_end !== undefined ? { contact_window_end: patch.contact_window_end } : {}) }
    },
    audit: (input) => ({ campaign_id: input?.campaign_id || null }),
  }),
  base({
    id: 'campaigns.prepare_pause_approval',
    domain: 'campaigns',
    title: 'Pause a campaign that is not sending (agent request)',
    description: 'A decision on an agent\'s request to pause (retire) ONE campaign that is not sending, freeing the daily ceiling it holds. Approving runs the campaign lifecycle pause (public.campaign_transition_status). Under the owner\'s autopilot policy only a campaign that is not excluded and not sending; a named operator may approve any pausable one.',
    input_schema: obj({ campaign_id: UUID }, ['campaign_id']),
    side_effect: 'internal_write',
    approval_class: 'campaign_launch',
    touches: ['campaign_lifecycle'],
    wraps: { service: 'campaigns/campaign-automation-service#applyCampaignLifecycleAction(pause) → public.campaign_transition_status', module: 'apps/api/src/lib/domain/campaigns/campaign-automation-service.js' },
    compensation: { kind: 'resume_campaign', note: 'A paused campaign is resumed by a human (request_campaign_resume / Campaign Command); nothing is sent while paused.' },
    idempotency: (input) => hashCanonical({ c: input.campaign_id, a: 'pause' }),
    async snapshot(target, ctx) { return campaignSnapshot(await ctx.services.campaigns.row(target.campaign_id), target.campaign_id) },
    async executeApproved(change, ctx) {
      if (!fromAgent(change)) return refused('SOURCE_NOT_AN_AGENT')
      const row = await ctx.services.campaigns.row(change.campaign_id)
      if (!row) return refused('CAMPAIGN_NOT_FOUND')
      const r = await ctx.services.campaigns.lifecycle(change.campaign_id, { action: 'pause', reason: `${ctx.autopilot ? 'campaign_autopilot_policy' : 'agent_request_approved'}:retire:${ctx.approval_id}` })
      return { ok: r?.ok === true, code: r?.ok ? 'CAMPAIGN_PAUSED' : String(r?.code || r?.error || 'PAUSE_REFUSED').slice(0, 80), state: r?.to || r?.state || null }
    },
    audit: (input) => ({ campaign_id: input?.campaign_id || null }),
  }),
]
