// ─── owner-send-principal.js ────────────────────────────────────────────────
// Is the person who pressed Send the OWNER of this LeadCommand? (founder
// decision F5, 2026-12-21: no extra confirmation on the founder's own manual
// sends; restated 2026-12-23 about the content-filter lock.)
//
// The dashboard session alone does not say: requireOpsDashboardAuth proves "an
// allowlisted operator", and x-ops-user-id is provenance, not authority. So the
// owner is established from two server-side facts, never from the request body:
//
//   1. the Supabase access token the Worker forwards, verified here with
//      Supabase (agent-auth.js: signature, allowlist, and that x-ops-user-id
//      names the same user);
//   2. that user's row in agent.operator_membership having role 'owner'.
//
// Anything short of both (no token, another operator, a lookup that fails or is
// slow) returns the ORIGINAL principal: the send still works as an ordinary
// operator send, with the ordinary guards. It never fails a send and never
// widens one.

import { child } from '@/lib/logging/logger.js'

const logger = child({ module: 'domain.inbox.owner_send_principal' })

export const OWNER_CHECK_TIMEOUT_MS = 4000

const clean = (value) => String(value ?? '').trim()

// Route tests call the route with no dependency argument. Settable only under
// NODE_ENV=test, so production always asks Supabase and the membership table.
let TEST_DEPS = null
export function __setOwnerSendPrincipalDepsForTests(deps = null) {
  if (process.env.NODE_ENV !== 'test') throw new Error('owner_send_principal_test_seam_is_test_only')
  TEST_DEPS = deps && typeof deps === 'object' ? deps : null
}

async function productionDeps(env = process.env) {
  const [{ createAgentIdentityProvider }, { createPgCapabilityStore }, { loadProductionDeps }, { DEFAULT_ORG_ID }] = await Promise.all([
    import('@/lib/agent/security/agent-auth.js'),
    import('@/lib/agent/capabilities/stores.js'),
    import('@/lib/agent/capabilities/services.js'),
    import('@/lib/agent/capabilities/index.js'),
  ])
  const { getAgentPgPool } = await loadProductionDeps()
  const store = createPgCapabilityStore({ pool: getAgentPgPool(env) })
  return {
    orgId: DEFAULT_ORG_ID,
    identity: createAgentIdentityProvider({ env }),
    membership: (org, user) => store.membership(org, user),
  }
}

async function checkOwner(request, operator, deps) {
  const d = deps || (await productionDeps())
  const who = await d.identity.authenticate(request)
  const user_id = clean(who?.identity?.user_id)
  if (!who?.ok || !user_id) return { owner: false, reason: clean(who?.code) || 'session_not_verified' }
  // The dashboard session and the token must name the same person.
  if (clean(operator.id) && clean(operator.id) !== user_id) return { owner: false, reason: 'session_user_mismatch' }
  const member = await d.membership(d.orgId, user_id)
  if (member?.role !== 'owner') return { owner: false, reason: 'not_owner' }
  return { owner: true, user_id }
}

/**
 * @param {Request} request
 * @param {object|null} operator  resolveOperatorPrincipal() result
 * @returns {Promise<object|null>} a new frozen principal with
 *   `role:'owner', owner_verified:true` when proven, else `operator` unchanged.
 */
export async function resolveVerifiedOwnerPrincipal(request, operator, deps = TEST_DEPS) {
  if (!operator || operator.authenticated !== true) return operator ?? null
  if (!/^bearer\s+\S/i.test(clean(request?.headers?.get?.('authorization')))) return operator
  let timer = null
  try {
    const verdict = await Promise.race([
      checkOwner(request, operator, deps),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ owner: false, reason: 'owner_check_timeout' }), deps?.timeout_ms || OWNER_CHECK_TIMEOUT_MS)
      }),
    ])
    if (verdict.owner !== true) {
      logger.info('owner_send_principal.not_owner', { reason: verdict.reason, operator_id: operator.id || null })
      return operator
    }
    return Object.freeze({ ...operator, id: verdict.user_id, role: 'owner', owner_verified: true })
  } catch (error) {
    logger.warn('owner_send_principal.check_failed', { operator_id: operator.id || null, error: error?.message || 'unknown_error' })
    return operator
  } finally {
    clearTimeout(timer)
  }
}

/** The only test of owner authority downstream: a principal minted above. */
export function isVerifiedOwnerPrincipal(operator) {
  return Boolean(
    operator && typeof operator === 'object' && operator.authenticated === true &&
    operator.owner_verified === true && operator.role === 'owner' && clean(operator.id)
  )
}

export default resolveVerifiedOwnerPrincipal
