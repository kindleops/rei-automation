/**
 * CAMPAIGN AUTOPILOT — the owner's one screen (phone-friendly) for the standing campaign policy.
 *
 * Server: apps/api/src/lib/domain/campaigns/campaign-autopilot-routes.js
 *   GET  /api/cockpit/campaign-autopilot           policy in force, live campaigns, feeder state, recent audit
 *   PUT  /api/cockpit/campaign-autopilot           save a new policy version (owner only)
 *   POST /api/cockpit/campaign-autopilot/disable   one tap off
 *
 * With the policy ON, an allowed agent's campaign request (launch, build targets, throughput, feeder on) that is inside
 * the policy is approved by it, and LeadCommand runs the same launch / build / edit path a human approval runs (every
 * check). Anything outside goes to the normal approval. LeadCommand's emergency stops always win.
 */
import { useCallback, useEffect, useState, type CSSProperties, type ReactNode } from 'react'
import { callBackend } from '../../lib/api/backendClient'

const BASE = '/api/cockpit/campaign-autopilot'
const STRATEGIES: Array<{ id: string; label: string }> = [
  { id: 'ownership_check', label: 'Ownership check (S1)' },
  { id: 'consider_selling', label: 'Consider selling (S2)' },
  { id: 'seller_asking_price', label: 'Asking price (S3)' },
]

interface Policy {
  id?: string
  enabled: boolean
  allowed_agents: string[]
  allowed_markets: string[]
  allowed_strategies: string[]
  min_acquisition_score: number | null
  excluded_campaign_ids: string[]
  excluded_flags: string[]
  daily_ceiling: number | null
  max_daily_step_up: number | null
  allow_auto_enqueue: boolean
  expires_at: string
  note: string | null
}
interface AuditRow { at: string; actor: string; action: string; outcome: string; code: string | null; campaign_id: string | null }
interface Overview {
  ok: boolean
  policy: Policy | null
  suggested: Policy | null
  state: { active: boolean; code: string | null }
  live: { campaigns: Array<{ campaign_id: string; name: string; status: string; daily_cap: number | null }>; daily_cap_sum: number | null; ceiling: number | null }
  feeder_on: boolean | null
  audit: AuditRow[]
  grants?: { ok: boolean; unregistered?: string[]; minted?: string[] } | null
}
interface Form {
  enabled: boolean
  allowed_agents: string
  allowed_markets: string
  allowed_strategies: string[]
  min_acquisition_score: string
  excluded_campaign_ids: string
  excluded_flags: string
  daily_ceiling: string
  max_daily_step_up: string
  allow_auto_enqueue: boolean
  expires_on: string
  note: string
}

const toForm = (p: Policy): Form => ({
  enabled: p.enabled,
  allowed_agents: (p.allowed_agents || []).join(', '),
  allowed_markets: (p.allowed_markets || []).join(', '),
  allowed_strategies: p.allowed_strategies || [],
  min_acquisition_score: p.min_acquisition_score == null ? '' : String(p.min_acquisition_score),
  excluded_campaign_ids: (p.excluded_campaign_ids || []).join(', '),
  excluded_flags: (p.excluded_flags || []).join(', '),
  daily_ceiling: p.daily_ceiling == null ? '' : String(p.daily_ceiling),
  max_daily_step_up: p.max_daily_step_up == null ? '' : String(p.max_daily_step_up),
  allow_auto_enqueue: p.allow_auto_enqueue,
  expires_on: String(p.expires_at || '').slice(0, 10),
  note: p.note || '',
})
const list = (s: string) => s.split(/[,\n]/).map((x) => x.trim()).filter(Boolean)

const S: Record<string, CSSProperties> = {
  page: { maxWidth: 640, margin: '0 auto', padding: '16px 14px 80px', fontSize: 15, lineHeight: 1.4 },
  card: { border: '1px solid rgba(127,127,127,.3)', borderRadius: 12, padding: 14, marginBottom: 14 },
  label: { display: 'block', fontWeight: 600, marginBottom: 4 },
  hint: { opacity: 0.7, fontSize: 13, marginTop: 2 },
  input: { width: '100%', boxSizing: 'border-box', padding: '10px 12px', fontSize: 16, borderRadius: 8, border: '1px solid rgba(127,127,127,.45)', background: 'transparent', color: 'inherit' },
  row: { marginBottom: 12 },
  primary: { width: '100%', padding: '14px', fontSize: 17, fontWeight: 700, borderRadius: 10, border: 'none', cursor: 'pointer', background: '#2f6fed', color: '#fff' },
  danger: { width: '100%', padding: '14px', fontSize: 17, fontWeight: 700, borderRadius: 10, border: 'none', cursor: 'pointer', background: '#c62828', color: '#fff', marginBottom: 14 },
  pill: { display: 'inline-block', padding: '2px 10px', borderRadius: 999, fontSize: 13, fontWeight: 700 },
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div style={S.row}>
      <label style={S.label}>{label}</label>
      {children}
      {hint ? <div style={S.hint}>{hint}</div> : null}
    </div>
  )
}

export function CampaignAutopilotView() {
  const [data, setData] = useState<Overview | null>(null)
  const [form, setForm] = useState<Form | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [errors, setErrors] = useState<Array<{ field: string; code: string }>>([])
  const [feederOff, setFeederOff] = useState(false)

  const load = useCallback(async () => {
    const res = await callBackend<Overview>(BASE, { timeoutMs: 15_000 })
    if (!res.ok) {
      const status = (res as { status?: number }).status
      setMessage(status === 403 ? 'Only the owner can set the campaign autopilot.' : 'Could not load the campaign autopilot.')
      return
    }
    setData(res.data)
    const p = res.data.policy || res.data.suggested
    if (p) setForm(toForm(p))
  }, [])
  useEffect(() => { void load() }, [load])

  const set = <K extends keyof Form>(k: K, v: Form[K]) => setForm((f) => (f ? { ...f, [k]: v } : f))

  async function save() {
    if (!form) return
    setBusy(true); setMessage(null); setErrors([])
    const body = {
      enabled: form.enabled,
      allowed_agents: list(form.allowed_agents),
      allowed_markets: list(form.allowed_markets),
      allowed_strategies: form.allowed_strategies,
      min_acquisition_score: form.min_acquisition_score.trim() === '' ? null : Number(form.min_acquisition_score),
      excluded_campaign_ids: list(form.excluded_campaign_ids),
      excluded_flags: list(form.excluded_flags),
      daily_ceiling: form.daily_ceiling.trim() === '' ? null : Number(form.daily_ceiling),
      max_daily_step_up: form.max_daily_step_up.trim() === '' ? null : Number(form.max_daily_step_up),
      allow_auto_enqueue: form.allow_auto_enqueue,
      expires_at: form.expires_on ? new Date(`${form.expires_on}T23:59:00`).toISOString() : '',
      note: form.note,
    }
    const res = await callBackend<Overview & { errors?: Array<{ field: string; code: string }> }>(BASE, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), timeoutMs: 30_000 })
    setBusy(false)
    if (!res.ok) {
      const up = (res as { upstream?: { errors?: Array<{ field: string; code: string }> } }).upstream
      setErrors(up?.errors || [])
      setMessage('Not saved. Check the highlighted fields.')
      return
    }
    const unregistered = res.data.grants?.unregistered || []
    setMessage(unregistered.length ? `Saved. Not yet registered in LeadCommand (no access until registered): ${unregistered.join(', ')}` : 'Saved.')
    await load()
  }

  async function turnOff() {
    setBusy(true); setMessage(null)
    const res = await callBackend<{ ok: boolean; feeder?: string | null }>(`${BASE}/disable`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ feeder_off: feederOff }), timeoutMs: 15_000 })
    setBusy(false)
    setMessage(res.ok
      ? `Autopilot is off and the agents' autopilot access is revoked.${feederOff ? (res.data.feeder === 'off' ? ' The campaign feeder is off.' : ' The feeder could not be turned off: use Queue Control.') : ''}`
      : 'Could not turn it off. Use Queue Control emergency stop if needed.')
    await load()
  }

  const errFor = (field: string) => errors.filter((e) => e.field === field).map((e) => e.code).join(', ')
  const active = Boolean(data?.state?.active)

  return (
    <div style={S.page}>
      <h1 style={{ fontSize: 22, margin: '4px 0 6px' }}>Campaign autopilot</h1>
      <div style={{ marginBottom: 14 }}>
        <span style={{ ...S.pill, background: active ? '#2e7d32' : '#757575', color: '#fff' }}>{active ? 'ON' : 'OFF'}</span>
        {!active && data?.state?.code ? <span style={{ marginLeft: 8, opacity: 0.75, fontSize: 13 }}>{data.state.code.replace(/_/g, ' ').toLowerCase()}</span> : null}
        {data?.feeder_on != null ? <span style={{ marginLeft: 8, fontSize: 13 }}>Feeder {data.feeder_on ? 'on' : 'off'}</span> : null}
      </div>

      {active ? (
        <div>
          <button type="button" style={S.danger} disabled={busy} onClick={turnOff}>Turn autopilot off</button>
          <label style={{ display: 'block', fontSize: 15, margin: '-6px 0 14px' }}>
            <input type="checkbox" checked={feederOff} onChange={(e) => setFeederOff(e.target.checked)} /> Also turn the campaign feeder off
          </label>
        </div>
      ) : null}
      {message ? <div style={{ ...S.card, borderColor: '#2f6fed' }}>{message}</div> : null}

      {data ? (
        <div style={S.card}>
          <div style={{ fontWeight: 700, marginBottom: 6 }}>Running now</div>
          {data.live.campaigns.length ? data.live.campaigns.map((c) => (
            <div key={c.campaign_id} style={{ fontSize: 14 }}>{c.name || c.campaign_id.slice(0, 8)} · {c.daily_cap ?? 'no cap'}/day</div>
          )) : <div style={{ fontSize: 14, opacity: 0.75 }}>No running campaign.</div>}
          <div style={{ marginTop: 6, fontSize: 14 }}>Total daily caps: <b>{data.live.daily_cap_sum ?? 'unbounded'}</b>{data.live.ceiling != null ? ` of ${data.live.ceiling}` : ''}</div>
        </div>
      ) : null}

      {form ? (
        <div style={S.card}>
          <Field label="Autopilot" hint="On: requests inside this policy are approved automatically. Off: they wait for you.">
            <label style={{ fontSize: 16 }}><input type="checkbox" checked={form.enabled} onChange={(e) => set('enabled', e.target.checked)} /> Enabled</label>
          </Field>
          <Field label="Agents allowed" hint={errFor('allowed_agents') || 'Agent ids, comma separated (e.g. agt_cyrus).'}>
            <input style={S.input} value={form.allowed_agents} onChange={(e) => set('allowed_agents', e.target.value)} autoCapitalize="none" />
          </Field>
          <Field label="Markets" hint={errFor('allowed_markets') || 'Comma separated, e.g. "Dallas, TX, Houston, TX". * = any market.'}>
            <input style={S.input} value={form.allowed_markets} onChange={(e) => set('allowed_markets', e.target.value)} />
          </Field>
          <Field label="Strategies" hint={errFor('allowed_strategies') || undefined}>
            {STRATEGIES.map((s) => (
              <label key={s.id} style={{ display: 'block', fontSize: 16, padding: '4px 0' }}>
                <input type="checkbox" checked={form.allowed_strategies.includes(s.id)}
                  onChange={(e) => set('allowed_strategies', e.target.checked ? [...form.allowed_strategies, s.id] : form.allowed_strategies.filter((x) => x !== s.id))} /> {s.label}
              </label>
            ))}
          </Field>
          <Field label="Minimum acquisition score" hint={errFor('min_acquisition_score') || 'Blank = no minimum. Score 75+ converts best.'}>
            <input style={S.input} inputMode="numeric" value={form.min_acquisition_score} onChange={(e) => set('min_acquisition_score', e.target.value)} />
          </Field>
          <Field label="Daily outreach ceiling" hint={errFor('daily_ceiling') || 'All running campaigns together, at most 10,000.'}>
            <input style={S.input} inputMode="numeric" value={form.daily_ceiling} onChange={(e) => set('daily_ceiling', e.target.value)} />
          </Field>
          <Field label="Max daily step-up" hint={errFor('max_daily_step_up') || 'How much one campaign\'s daily cap may rise in 24 hours.'}>
            <input style={S.input} inputMode="numeric" value={form.max_daily_step_up} onChange={(e) => set('max_daily_step_up', e.target.value)} />
          </Field>
          <Field label="Never these campaigns" hint={errFor('excluded_campaign_ids') || 'Campaign ids, comma separated. Vacant Home is always excluded, even if removed here.'}>
            <input style={S.input} value={form.excluded_campaign_ids} onChange={(e) => set('excluded_campaign_ids', e.target.value)} autoCapitalize="none" />
          </Field>
          <Field label="Never these flags" hint={errFor('excluded_flags') || 'Words in a campaign\'s name or filters, e.g. vacant.'}>
            <input style={S.input} value={form.excluded_flags} onChange={(e) => set('excluded_flags', e.target.value)} autoCapitalize="none" />
          </Field>
          <Field label="Campaign feeder" hint="Let an allowed agent turn the feeder on (paused campaigns stay paused).">
            <label style={{ fontSize: 16 }}><input type="checkbox" checked={form.allow_auto_enqueue} onChange={(e) => set('allow_auto_enqueue', e.target.checked)} /> Allowed</label>
          </Field>
          <Field label="Expires on" hint={errFor('expires_at') || 'At most one year.'}>
            <input style={S.input} type="date" value={form.expires_on} onChange={(e) => set('expires_on', e.target.value)} />
          </Field>
          <Field label="Note">
            <input style={S.input} value={form.note} onChange={(e) => set('note', e.target.value)} />
          </Field>
          <button type="button" style={S.primary} disabled={busy} onClick={save}>{busy ? 'Saving…' : 'Save policy'}</button>
        </div>
      ) : null}

      {data?.audit?.length ? (
        <div style={S.card}>
          <div style={{ fontWeight: 700, marginBottom: 6 }}>Recent autopilot activity</div>
          {data.audit.slice(0, 15).map((r, i) => (
            <div key={`${r.at}-${i}`} style={{ fontSize: 13, padding: '4px 0', borderTop: i ? '1px solid rgba(127,127,127,.15)' : 'none' }}>
              {new Date(r.at).toLocaleString()} · {r.action.replace(/_/g, ' ')} · {r.outcome.replace(/_/g, ' ')}{r.code ? ` (${r.code})` : ''}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
}

export default CampaignAutopilotView
