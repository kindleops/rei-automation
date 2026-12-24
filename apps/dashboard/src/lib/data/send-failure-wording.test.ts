import { describe, expect, it } from 'vitest'
import { describeFailedMessage, describeSendFailure, FILTER_BLOCK_TEXT, wasStoppedByLeadCommand } from './send-failure-wording'

const NO_CODES = /[a-z0-9]_[a-z0-9]/i

describe('what happened to this text, in plain words', () => {
  it("a carrier filter block names TextGrid's filter and says it did not arrive", () => {
    expect(FILTER_BLOCK_TEXT).toBe("TextGrid's spam filter blocked this text. It did not reach the seller.")
    expect(describeSendFailure({ reason: 'content_filter_blocked' })).toBe(FILTER_BLOCK_TEXT)
    expect(describeSendFailure({ reason: 'send_failed', detail: '[TextGrid] Blocked by TextGrid content filter' })).toBe(FILTER_BLOCK_TEXT)
    for (const recorded of ['content_filter_blocked', 'blocked_by_textgrid_content_filter', 'Blocked by TextGrid content filter']) {
      expect(describeFailedMessage(recorded)).toEqual({ text: FILTER_BLOCK_TEXT, stoppedByLeadCommand: false })
    }
  })

  it.each([
    'manual_send_content_filter_locked', 'manual_send_attempt_cap_reached', 'duplicate_blocked', 'manual_send_attempt_history_unreadable',
    'final_gate_content_filter_locked', 'final_gate_phone_suppressed', 'compliance_blocked', 'outbound_sms_disabled', 'missing_routing',
    'some_new_refusal_code',
  ])('our own refusal %s says LeadCommand stopped it, blames no carrier and shows no code', (reason) => {
    const text = describeSendFailure({ reason, detail: reason, stoppedByLeadCommand: true })
    expect(text).toMatch(/^LeadCommand stopped this text\. It was not sent\./)
    expect(text).not.toMatch(NO_CODES)
    expect(text).not.toMatch(/carrier|TextGrid/i)
  })

  it('a lock on a bubble is ours even though its code names the filter', () => {
    for (const recorded of ['final_gate_content_filter_locked', 'Final gate content filter locked', 'manual_send_content_filter_locked']) {
      const { text, stoppedByLeadCommand } = describeFailedMessage(recorded)
      expect(stoppedByLeadCommand).toBe(true)
      expect(text).toMatch(/^LeadCommand stopped this text/)
    }
  })

  it('an unknown failure never leaks a code', () => {
    expect(describeSendFailure({ reason: 'weird_internal_thing', detail: 'weird_internal_thing' })).toBe('This text did not go through.')
    expect(describeFailedMessage('carrier_rejected').text).toBe('Carrier rejected')
    expect(describeFailedMessage(null).text).toBeNull()
  })

  it('the sentences for a text nobody confirmed blame no one and never say it was not sent', () => {
    for (const [reason, detail] of [
      ['send_outcome_unknown', 'TextGrid did not confirm this text. It may have reached the seller. Check before sending again.'],
      ['queue_item_claim_conflict', 'This text is already being handled by another send. LeadCommand did not send it a second time.'],
    ]) {
      expect(describeSendFailure({ reason, detail })).toBe(detail)
      expect(wasStoppedByLeadCommand({ reason, providerAttempted: undefined, outcomePending: true })).toBe(false)
    }
  })

  it("who stopped it is the server's word; a text that may be on its way is never called stopped", () => {
    expect(wasStoppedByLeadCommand({ reason: 'duplicate_blocked', providerAttempted: false })).toBe(true)
    expect(wasStoppedByLeadCommand({ reason: 'missing_routing', providerAttempted: true })).toBe(false)
    expect(wasStoppedByLeadCommand({ reason: 'send_already_in_progress', providerAttempted: false, outcomePending: true })).toBe(false)
    expect(wasStoppedByLeadCommand({ reason: 'send_failed' })).toBe(false)
    expect(wasStoppedByLeadCommand({ reason: 'missing_routing' })).toBe(false)
    expect(wasStoppedByLeadCommand({ reason: 'manual_send_attempt_cap_reached' })).toBe(true)
  })
})
