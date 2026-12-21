// Founder F5 2026-12-21 (verbatim): "No additional confirmation requirement on my manual sends solely because an AGNTEI
// agent holds the conversation. Display relevant agent activity and underwriting decisions for context. Preserve genuine
// contact protections." A READ-ONLY strip above the manual composer on a thread an AGNTEI agent holds: the holding agent,
// its last action, the open pricing decision and the underwriting it was made on, the thread's active holds. It never
// gates, confirms or changes a send (the send path and its contact protections are unchanged).
import { useEffect, useState } from 'react'
import { callBackend } from '../../../lib/api/backendClient'

import { agentContextLines, type AgentThreadContext } from './agent-context-lines'
export type { AgentThreadContext }
export { agentContextLines }

export const AgentContextPanel = ({ threadKey, propertyId }: { threadKey?: string | null; propertyId?: string | null }) => {
  const [ctx, setCtx] = useState<AgentThreadContext | null>(null)
  useEffect(() => {
    setCtx(null)
    if (!threadKey || !/^\+1[0-9]{10}$/.test(threadKey)) return
    const controller = new AbortController()
    const params = new URLSearchParams({ thread_key: threadKey })
    if (propertyId) params.set('property_id', propertyId)
    callBackend<{ ok?: boolean; context?: AgentThreadContext }>(`/api/cockpit/inbox/agent-context?${params.toString()}`, { signal: controller.signal })
      .then((r) => { if (r.ok && r.data?.context) setCtx(r.data.context) })
      .catch(() => { /* context only */ })
    return () => controller.abort()
  }, [threadKey, propertyId])
  const lines = agentContextLines(ctx)
  if (!lines.length) return null
  return (
    <div
      className="nx-agent-context"
      role="note"
      aria-label="Agent context"
      style={{ fontSize: 12, lineHeight: 1.4, padding: '6px 10px', borderRadius: 8, margin: '0 0 6px', background: 'rgba(90,200,250,0.08)', border: '1px solid rgba(90,200,250,0.25)' }}
    >
      {lines.map((l, i) => <div key={i} style={i === 0 ? { fontWeight: 600 } : undefined}>{l}</div>)}
    </div>
  )
}
