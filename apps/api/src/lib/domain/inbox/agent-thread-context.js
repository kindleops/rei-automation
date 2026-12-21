// THE INBOX MANUAL COMPOSER ON A THREAD AN AGNTEI AGENT HOLDS (founder decision F5 2026-12-21, verbatim: "No additional
// confirmation requirement on my manual sends solely because an AGNTEI agent holds the conversation. Display relevant
// agent activity and underwriting decisions for context. Preserve genuine contact protections.").
//
//   loadAgentThreadContext   read-only context for the composer: the holding agent, its last action on the thread, the
//                            open pricing decision (the latest standing-policy mint: amount, kind, walk-away, expiry,
//                            used / live), the underwriting summary it was minted on (disposition value, projected net
//                            profit, basis source), the thread's active holds. Nothing here gates or changes a send.
//   recordManualSendForAgent a person's manual send on an agent-held thread becomes a `manual_send` event on the agents'
//                            feed (action_gateway.lead_events: ids, codes and the stated amount only — never the text or a
//                            phone number), so the holding agent knows what the person said before it speaks again.
// Contact protections (opt-out, DNC, suppression, the contact window) are the send path's own and are not touched here.
import { readAgentHolder } from '@/lib/domain/lead-state/agent-owned-thread.js'
import { appendLeadEvent } from '@/lib/domain/outreach/lead-events.js'
import { moneyMentions } from '@/lib/domain/conversation-ai/validator.js'
import { scopeKey } from '@/lib/domain/negotiation/envelope.js'

const clean = (v) => String(v ?? '').trim()
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null }
const amountsOf = (body) => [...new Set(moneyMentions(String(body || '')).map((m) => Math.round(Number(m.amount) || 0)).filter((n) => n > 0))]

/**
 * @param {object} supabase service client
 * @param {{ threadKey: string, threadId?: string|null, propertyId?: string|null, now?: number }} a
 */
export async function loadAgentThreadContext(supabase, { threadKey, threadId = null, propertyId = null, now = Date.now() } = {}) {
  const holder = await readAgentHolder(supabase, threadKey)
  if (!holder.held) return { held: false, agent_id: null }
  const out = { held: true, agent_id: holder.agent_id || null, holder_unreadable: holder.unreadable === true, last_agent_action: null, pricing: null, underwriting: null, holds: [] }
  try {
    const r = await supabase.from('send_queue').select('id,queue_status,created_at,sent_at,metadata').eq('thread_key', clean(threadKey)).eq('message_type', 'agent_text').order('created_at', { ascending: false }).limit(1)
    const row = r?.data?.[0]
    if (row) {
      const at = row.metadata?.agent_text || {}
      out.last_agent_action = { kind: 'agent_text', purpose: at.purpose || null, use_case: at.use_case || null, author: at.author_employee || null, status: row.queue_status || null, at: row.sent_at || row.created_at || null }
    }
  } catch { /* context only */ }
  try {
    // the mint's scope is exactly this thread + property (no property: no pricing context)
    const m = clean(propertyId) ? (await supabase.from('negotiation_standing_mints').select('decision_id,kind,structure,amount,max_price,terms,projected_net_profit,profit_basis,expires_at,created_at,send_authorization_id,property_id,agent_id')
      .eq('scope_key', scopeKey(threadKey, propertyId)).order('created_at', { ascending: false }).limit(1))?.data?.[0] : null
    if (m) {
      const uses = await supabase.from('negotiation_send_authorization_uses').select('use_no').eq('send_authorization_id', m.send_authorization_id).limit(5)
      const used = Array.isArray(uses?.data) && uses.data.length > 0
      out.pricing = { decision_id: m.decision_id, kind: m.kind, structure: m.structure, amount: num(m.amount), walk_away: num(m.max_price), opening: m.kind === 'offer' ? num(m.amount) : null,
        closing_days: m.terms?.closing_days ?? null, earnest_money: m.terms?.earnest_money ?? null, minted_by: m.agent_id || null, minted_at: m.created_at,
        expires_at: m.expires_at, state: used ? 'stated_to_seller' : Date.parse(m.expires_at) > now ? 'open' : 'expired' }
      out.underwriting = { disposition_value: num(m.profit_basis?.disposition_value), projected_net_profit: num(m.projected_net_profit), basis_source: m.profit_basis?.source || null, basis_ref: m.profit_basis?.ref || null }
    }
  } catch { /* the standing-policy link may not be applied yet: no pricing context */ }
  try {
    const h = await supabase.from('automation_holds').select('hold_type,reason,blocked_capabilities,set_at').eq('thread_key', clean(threadKey)).is('released_at', null).limit(5)
    out.holds = (h?.data || []).map((x) => ({ hold_type: x.hold_type, reason: x.reason, pricing: (x.blocked_capabilities || []).includes('offer_write'), set_at: x.set_at }))
  } catch { /* context only */ }
  return out
}

/**
 * A person's manual send on an agent-held thread → a `manual_send` event the holding agent reads. Never blocks or fails
 * the send (the feed is at-least-once; a failure is reported and ignored).
 */
export async function recordManualSendForAgent(supabase, { threadKey, threadId = null, queueRowId, messageBody = '', operatorId = null, messageType = 'manual_reply', sentAt = null } = {}) {
  try {
    if (!clean(threadKey) || !clean(queueRowId)) return { ok: false, reason: 'not_recorded' }
    const holder = await readAgentHolder(supabase, threadKey)
    if (!holder.held || !holder.agent_id) return { ok: false, reason: 'not_agent_held' }
    const amounts = amountsOf(messageBody)
    return await appendLeadEvent(supabase, { kind: 'manual_send', eventKey: clean(queueRowId), threadKey, threadId,
      payload: { queue_row_id: clean(queueRowId), origin: 'inbox_manual_composer', message_type: clean(messageType) || 'manual_reply', holder_agent_id: holder.agent_id,
        priced: amounts.length > 0, ...(amounts.length ? { stated_amounts: amounts.slice(0, 3) } : {}), ...(clean(operatorId) ? { operator_id: clean(operatorId) } : {}) },
      occurredAt: sentAt || null })
  } catch {
    return { ok: false, reason: 'record_threw' }
  }
}
