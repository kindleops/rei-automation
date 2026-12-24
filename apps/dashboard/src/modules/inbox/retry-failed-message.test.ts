import { describe, expect, it, vi } from 'vitest'
import { toThreadMessage, type ThreadMessage } from '../../lib/data/inboxData'
import { findFailedMessage, retryFailedMessage } from './retry-failed-message'
import { deriveComposerPhase, queueRowToBubble } from './desk/composer-phase'

const msg = (over: Partial<ThreadMessage>): ThreadMessage => ({
  id: 'm', direction: 'outbound', body: 'hello', createdAt: '2026-12-23T18:00:00.000Z', timelineAt: '2026-12-23T18:00:00.000Z',
  deliveredAt: null, deliveryStatus: 'sent', fromNumber: '+16125559001', toNumber: '+16125550101', ownerId: '', prospectId: '', propertyId: '',
  phoneNumber: '+16125550101', canonicalE164: '+16125550101', templateId: null, templateName: null, agentId: null, source: 'message_events',
  rawStatus: 'sent', error: null, ...over,
})
// The shape the old lookup missed: its own queue key, status failed_transport.
const transport = msg({ id: 'ev-1', body: 'Can you do 30k?', deliveryStatus: 'failed', rawStatus: 'failed_transport', error: 'content_filter_blocked', metadata: { queue_key: 'inbox:send_now:abc' } })
const later = msg({ id: 'ev-2', body: 'Another one', createdAt: '2026-12-23T18:05:00.000Z', deliveryStatus: 'failed', rawStatus: 'failed' })

describe('Retry on a failed bubble', () => {
  it('finds a failed_transport row, and exactly the one tapped, not the last failure', async () => {
    const send = vi.fn(async () => undefined)
    expect(await retryFailedMessage({ messages: [transport, later], messageId: 'ev-1', inFlight: { current: false }, send })).toBe('sent_to_composer')
    expect(send.mock.calls).toEqual([['Can you do 30k?']])
  })

  it('a second tap while the first is in flight sends nothing; a later tap is one more send', async () => {
    const inFlight = { current: false }
    let finish = () => {}
    const send = vi.fn(() => { inFlight.current = true; return new Promise<void>((resolve) => { finish = () => { inFlight.current = false; resolve() } }) })
    const args = { messages: [transport], messageId: 'ev-1', inFlight, send }
    const first = retryFailedMessage(args)
    expect(await retryFailedMessage(args)).toBe('busy')
    expect(send).toHaveBeenCalledTimes(1)
    finish(); await first
    const third = retryFailedMessage(args)
    finish(); await third
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('never resends a delivered, unconfirmed, inbound or unknown message', () => {
    const rows = [
      msg({ id: 'a', deliveredAt: '2026-12-23T18:01:00.000Z', error: 'late receipt' }), msg({ id: 'b', deliveryStatus: 'unconfirmed', rawStatus: 'unconfirmed' }),
      msg({ id: 'c', direction: 'inbound', error: 'x' }), msg({ id: 'd' }),
    ]
    for (const id of ['a', 'b', 'c', 'd', 'nope', '']) expect(findFailedMessage(rows, id)).toBeNull()
  })

  it('an error left over on a text that went out offers no Retry', () => {
    expect(findFailedMessage([msg({ id: 'a', error: 'earlier attempt failed' })], 'a')).toBeNull()
  })

  it('a text the carrier never confirmed is not a failed bubble after a reload, and cannot be retried', () => {
    const base = { id: 'ev-9', direction: 'outbound', message_body: 'hello', created_at: '2026-12-23T18:00:00.000Z', to_phone_number: '+16125550101', from_phone_number: '+16125559001' }
    const rows = [
      // As the API records it now, and as earlier timeouts were recorded.
      { ...base, event_type: 'outbound_send', delivery_status: 'unconfirmed', metadata: { outcome_unknown: true } },
      { ...base, event_type: 'outbound_send_failed', delivery_status: 'failed', failed_at: base.created_at, error_message: 'timeout', metadata: { failure_class: 'provider_ambiguous_transport' } },
      { ...base, queue_status: 'failed', failed_reason: 'timeout', metadata: { provider_error: { failure_class: 'provider_ambiguous_accept' } } },
    ]
    for (const row of rows) {
      const message = toThreadMessage(row)
      expect(message).toMatchObject({ deliveryStatus: 'unconfirmed', rawStatus: 'unconfirmed', error: null })
      expect(findFailedMessage([message], 'ev-9')).toBeNull()
      expect(deriveComposerPhase([message], Date.parse(base.created_at) + 1000).kind).not.toBe('failed')
      // Even if a live update has painted the bubble failed.
      expect(findFailedMessage([{ ...message, deliveryStatus: 'failed', rawStatus: 'failed' }], 'ev-9')).toBeNull()
    }
    const failed = toThreadMessage({ ...base, delivery_status: 'failed', error_message: 'connect refused', metadata: { failure_class: 'provider_unreachable_before_request' } })
    expect(findFailedMessage([failed], 'ev-9')?.id).toBe('ev-9')
    const late = toThreadMessage({ ...base, delivery_status: 'failed', provider_message_id: 'SM1', metadata: { failure_class: 'provider_ambiguous_transport' } })
    expect(late.deliveryStatus).toBe('failed')
  })

  it('an unconfirmed automation row is shown unconfirmed, a failed one failed', () => {
    const row = { id: 'q1', source: 'auto_reply', queue_status: 'failed', message_body: 'hello', failed_reason: 'timeout', created_at: '2026-12-23T18:00:00.000Z' }
    expect(queueRowToBubble({ ...row, metadata: { provider_error: { failure_class: 'provider_ambiguous_transport' } } })).toMatchObject({ deliveryStatus: 'unconfirmed', rawStatus: 'unconfirmed', error: null })
    expect(queueRowToBubble(row)).toMatchObject({ deliveryStatus: 'failed', rawStatus: 'failed' })
  })

  it('the desk composer line retries the same message it is about, a filter block included', () => {
    const phase = deriveComposerPhase([transport], Date.parse(transport.createdAt) + 1000)
    expect(phase).toMatchObject({ kind: 'failed', canRetry: true, failedMessageId: 'ev-1', detail: "TextGrid's spam filter blocked this text. It did not reach the seller." })
  })
})
