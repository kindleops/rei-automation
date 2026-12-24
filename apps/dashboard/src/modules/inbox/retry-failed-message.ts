/**
 * RETRY ON A FAILED BUBBLE: this message, once, as a new send.
 *
 * The old retry looked in send_queue for queue_key = the thread key and status
 * exactly 'failed'. Manual sends are keyed 'inbox:send_now:...' and can end as
 * failed_transport, so it found nothing, or an older failure than the one on
 * screen. The tapped message is already in hand: resend its own words through
 * the composer's send path. Every server check applies as for any other send.
 */
import type { ThreadMessage } from '../../lib/data/inboxData'
import { isOutcomeUnknown } from '../../lib/data/send-failure-wording'

const lower = (value: unknown): string => String(value ?? '').trim().toLowerCase()

/** An outbound text that is known to have failed. Delivered or unconfirmed is not that. */
export function isRetryableFailure(message: ThreadMessage): boolean {
  if (message.direction !== 'outbound' || message.deliveredAt || isOutcomeUnknown({ metadata: message.metadata })) return false
  const statuses = [lower(message.deliveryStatusDisplay), lower(message.deliveryStatus), lower(message.rawStatus)]
  if (statuses.some((s) => s === 'unconfirmed' || s === 'delivered' || s.includes('cancel'))) return false
  // The status decides: an error left over on a text that went out is not a failure.
  return statuses.some((s) => /fail|undeliv|reject|blocked|error/.test(s))
}

/** The exact message tapped. Never "the last failed one" instead. */
export function findFailedMessage(messages: readonly ThreadMessage[], messageId: string): ThreadMessage | null {
  const id = String(messageId ?? '').trim()
  if (!id) return null
  const message = messages.find((candidate) => candidate.id === id)
  return message && message.body.trim() && isRetryableFailure(message) ? message : null
}

export type RetryResult = 'sent_to_composer' | 'not_found' | 'busy'

/**
 * One tap, one send. `inFlight` is a ref-like flag shared with the composer, so
 * a second tap before the first settles does nothing. `send` makes its own new
 * client_send_id, exactly like typing the text again.
 */
export async function retryFailedMessage({ messages, messageId, inFlight, send }: {
  messages: readonly ThreadMessage[]
  messageId: string
  inFlight: { current: boolean }
  send: (text: string) => Promise<void>
}): Promise<RetryResult> {
  if (inFlight.current) return 'busy'
  const message = findFailedMessage(messages, messageId)
  if (!message) return 'not_found'
  await send(message.body)
  return 'sent_to_composer'
}
