// Every READING of an agent text, refusing or not. Since 2026-12-24 (founder: send the message) most readings are `notes`
// that never refuse; the tables that check the readings themselves use this view. What refuses is agent-text-sends-1224.
import { validateAgentText as judge } from '../../src/lib/domain/conversation-ai/agent-text-validator.js'
const NEW_CHECKS = new Set(['commitment:price_without_authority', 'property:names_another_address', 'terms:moving_costs_not_authorized', 'terms:debt_payoff_not_authorized', 'terms:extra_not_authorized', 'terms:value_promise_not_authorized', 'persona:claims_credential'])
export function validateAgentText(...args) {
  const v = judge(...args)
  const reasons = [...v.reasons.filter((r) => !NEW_CHECKS.has(r)), ...v.notes]
  return { ...v, reasons, ok: reasons.length === 0, code: v.code || (reasons.length ? 'CONTENT_REJECTED' : null) }
}
