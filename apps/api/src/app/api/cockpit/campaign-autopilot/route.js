// Campaign autopilot: the OWNER's standing campaign policy (read + save a new version). Owner-only: dashboard auth,
// a named verified session, membership role owner (lib/domain/campaigns/campaign-autopilot-routes.js).
import { corsHeaders, ensureMutationAuth } from '../_shared.js'
import { handleAutopilotGet, handleAutopilotSave, productionDeps } from '@/lib/domain/campaigns/campaign-autopilot-routes.js'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function OPTIONS(request) {
  return new Response(null, { status: 204, headers: corsHeaders(request) })
}

export async function GET(request) {
  return handleAutopilotGet(request, await productionDeps({ auth: ensureMutationAuth, headers: corsHeaders(request) }))
}

export async function PUT(request) {
  return handleAutopilotSave(request, await productionDeps({ auth: ensureMutationAuth, headers: corsHeaders(request) }))
}
