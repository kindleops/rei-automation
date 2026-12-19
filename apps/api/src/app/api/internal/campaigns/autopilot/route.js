import { NextResponse } from 'next/server.js'
import { child } from '@/lib/logging/logger.js'
import { requireInternalSecret } from '@/lib/security/require-internal-secret.js'
import { runCampaignAutopilotProduction } from '@/lib/domain/campaigns/campaign-autopilot-runner.js'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

const logger = child({ module: 'api.internal.campaigns.autopilot' })

/**
 * Campaign autopilot (Cloudflare CAMPAIGN_AUTOPILOT, every 5 minutes). Decides the agents' pending campaign requests
 * under the OWNER's standing policy; inert without an enabled, unexpired policy; decides nothing while any LeadCommand
 * emergency stop is set. Never sends: launch / build / throughput run through the same services a human approval runs.
 */
export async function POST(request) {
  const auth = requireInternalSecret(request)
  if (!auth.ok) return NextResponse.json({ ok: false, error: auth.error }, { status: auth.status ?? 401 })
  try {
    const result = await runCampaignAutopilotProduction()
    logger.info('campaign_autopilot.completed', { pending: result.pending ?? 0, decided: result.decided ?? 0, skipped: result.skipped ?? null })
    return NextResponse.json({ route: 'internal/campaigns/autopilot', cadence: '*/5 * * * *', ...result })
  } catch (error) {
    const message = error?.message || String(error)
    logger.error('campaign_autopilot.failed', { error: message, code: error?.code || null })
    return NextResponse.json({ ok: false, error: 'campaign_autopilot_failed', code: error?.code || null }, { status: 500 })
  }
}

export async function GET(request) {
  return POST(request)
}
