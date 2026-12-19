// Campaign autopilot: ONE TAP off (a new policy version with enabled = false). Owner-only.
import { corsHeaders, ensureMutationAuth } from '../../_shared.js'
import { handleAutopilotDisable, productionDeps } from '@/lib/domain/campaigns/campaign-autopilot-routes.js'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function OPTIONS(request) {
  return new Response(null, { status: 204, headers: corsHeaders(request) })
}

export async function POST(request) {
  return handleAutopilotDisable(request, await productionDeps({ auth: ensureMutationAuth, headers: corsHeaders(request) }))
}
