import { NextResponse } from 'next/server.js'
import { ensureDashboardReadAuth, corsHeaders } from '../../_shared.js'
import { getDefaultSupabaseClient } from '@/lib/supabase/default-client.js'
import { loadAgentThreadContext } from '@/lib/domain/inbox/agent-thread-context.js'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * GET /api/cockpit/inbox/agent-context?thread_key=<E.164>&property_id=<id>&thread_id=<uuid>
 *
 * Read-only (founder F5 2026-12-21): the context the Inbox manual composer shows on a thread an AGNTEI agent holds —
 * the holding agent, its last action, the open pricing decision (standing-policy mint), the underwriting summary it was
 * made on, the thread's active holds. It never gates a send: the composer's send path and its contact protections
 * (opt-out, DNC, suppression, the contact window) are unchanged. { held: false } when no agent holds the thread.
 */
export async function OPTIONS(request) {
  return new Response(null, { status: 204, headers: corsHeaders(request) })
}

export async function GET(request) {
  const cors = corsHeaders(request)
  const auth = ensureDashboardReadAuth(request)
  if (!auth.ok) return auth.response
  try {
    const { searchParams } = new URL(request.url)
    const threadKey = String(searchParams.get('thread_key') || '').trim()
    if (!/^\+1[0-9]{10}$/.test(threadKey)) return NextResponse.json({ ok: false, error: 'thread_key_required' }, { status: 400, headers: cors })
    const context = await loadAgentThreadContext(getDefaultSupabaseClient(), {
      threadKey, propertyId: String(searchParams.get('property_id') || '').trim() || null, threadId: String(searchParams.get('thread_id') || '').trim() || null,
    })
    return NextResponse.json({ ok: true, context }, { status: 200, headers: cors })
  } catch (error) {
    // context only: a failed read never affects the composer
    return NextResponse.json({ ok: false, error: 'agent_context_failed', context: { held: false } }, { status: 200, headers: cors })
  }
}
