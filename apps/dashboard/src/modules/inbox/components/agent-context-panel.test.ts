/**
 * Founder F5 2026-12-21: the manual composer shows READ-ONLY AGNTEI context on an agent-held thread (never a gate). Run:
 *   npx tsx --test src/modules/inbox/components/agent-context-panel.test.ts
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { agentContextLines } from './agent-context-lines'

const NOW = Date.parse('2026-12-21T00:00:00Z')

test('no agent holds the thread: nothing is shown', () => {
  assert.deepEqual(agentContextLines(null, NOW), [])
  assert.deepEqual(agentContextLines({ held: false }, NOW), [])
})

test('an agent-held thread: the agent, its last action, the pricing decision, the underwriting, a pricing hold', () => {
  const lines = agentContextLines({
    held: true,
    agent_id: 'agt_sloane',
    last_agent_action: { kind: 'agent_text', purpose: 'qualification', use_case: 'rent_check', status: 'delivered', at: '2026-12-20T22:00:00Z' },
    pricing: { decision_id: 'dec_1', kind: 'offer', structure: 'cash', amount: 185000, walk_away: 195000, opening: 185000, closing_days: 21, earnest_money: 1000, state: 'open' },
    underwriting: { disposition_value: 212000, projected_net_profit: 22000, basis_source: 'buyer_comps' },
    holds: [{ hold_type: 'operator_hold', reason: 'pricing review', pricing: true }],
  }, NOW)
  assert.deepEqual(lines, [
    'Sloane (AGNTEI) is handling this conversation.',
    'Last agent action: qualification · rent_check (delivered) 2h ago',
    'Pricing decision (open): offer $185,000 cash · walk-away $195,000 · 21-day close · EMD $1,000',
    'Underwriting: disposition value $212,000 · projected net profit $22,000 (buyer comps)',
    'Hold on this thread: pricing review',
  ])
})
