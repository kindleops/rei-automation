// The pure text of the AGNTEI context strip above the manual composer (founder F5 2026-12-21; AgentContextPanel.tsx).
// No imports: tested without a DOM or a backend.
export interface AgentThreadContext {
  held: boolean
  agent_id?: string | null
  holder_unreadable?: boolean
  last_agent_action?: { kind: string; purpose?: string | null; use_case?: string | null; author?: string | null; status?: string | null; at?: string | null } | null
  pricing?: {
    decision_id: string
    kind: string
    structure: string
    amount: number | null
    walk_away: number | null
    opening: number | null
    closing_days?: number | null
    earnest_money?: number | null
    minted_by?: string | null
    expires_at?: string | null
    state: 'open' | 'stated_to_seller' | 'expired'
  } | null
  underwriting?: { disposition_value: number | null; projected_net_profit: number | null; basis_source?: string | null } | null
  holds?: Array<{ hold_type: string; reason?: string | null; pricing: boolean }>
}

const usd = (n?: number | null) => (n == null ? '—' : `$${Math.round(n).toLocaleString('en-US')}`)
const agentName = (id?: string | null) => (id ? id.replace(/^agt_/, '').replace(/^./, (c) => c.toUpperCase()) : 'An agent')
const ago = (iso?: string | null, now = Date.now()) => {
  if (!iso) return ''
  const m = Math.max(0, Math.round((now - Date.parse(iso)) / 60000))
  return m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`
}

/** The panel's text lines (pure: rendered as-is; tested without a DOM). */
export function agentContextLines(ctx: AgentThreadContext | null, now = Date.now()): string[] {
  if (!ctx?.held) return []
  const lines = [`${agentName(ctx.agent_id)} (AGNTEI) is handling this conversation.`]
  const a = ctx.last_agent_action
  if (a) lines.push(`Last agent action: ${[a.purpose, a.use_case].filter(Boolean).join(' · ') || a.kind}${a.status ? ` (${a.status})` : ''} ${ago(a.at, now)}`.trim())
  const p = ctx.pricing
  if (p) {
    const state = p.state === 'open' ? 'open' : p.state === 'stated_to_seller' ? 'stated to the seller' : 'expired'
    lines.push(`Pricing decision (${state}): ${p.kind} ${usd(p.amount)} ${p.structure.replace(/_/g, ' ')}${p.walk_away != null ? ` · walk-away ${usd(p.walk_away)}` : ''}${p.closing_days ? ` · ${p.closing_days}-day close` : ''}${p.earnest_money != null ? ` · EMD ${usd(p.earnest_money)}` : ''}`)
  }
  const u = ctx.underwriting
  if (u && (u.disposition_value != null || u.projected_net_profit != null)) {
    lines.push(`Underwriting: disposition value ${usd(u.disposition_value)} · projected net profit ${usd(u.projected_net_profit)}${u.basis_source ? ` (${u.basis_source.replace(/_/g, ' ')})` : ''}`)
  }
  const pricingHold = (ctx.holds || []).find((h) => h.pricing)
  if (pricingHold) lines.push(`Hold on this thread: ${pricingHold.reason || pricingHold.hold_type}`)
  return lines
}
