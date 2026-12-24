/**
 * WHAT HAPPENED TO THIS TEXT, IN PLAIN WORDS.
 *
 * Two different things used to look the same on screen: the carrier refusing a
 * text, and LeadCommand refusing it before any carrier was asked. This module
 * is the one place that words them. Never an internal code; never a carrier
 * blamed for our own refusal.
 *
 * Pure: no I/O, no React.
 */

export const FILTER_BLOCK_TEXT = "TextGrid's spam filter blocked this text. It did not reach the seller."
export const LEADCOMMAND_STOPPED_TEXT = 'LeadCommand stopped this text. It was not sent.'

const code = (value: unknown): string =>
  String(value ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_').replace(/[.!]+$/, '')

/** Why LeadCommand refused, by refusal code. Each reads after LEADCOMMAND_STOPPED_TEXT. */
const LEADCOMMAND_REASONS: Record<string, string> = {
  manual_send_content_filter_locked: 'The last text here was blocked by the spam filter, so this conversation is locked until someone reviews it.',
  final_gate_content_filter_locked: 'The last text here was blocked by the spam filter, so this conversation is locked until someone reviews it.',
  final_gate_content_filter_blocked_after_row_written: 'The last text here was blocked by the spam filter, so this conversation is locked until someone reviews it.',
  content_filter_lock_clearance_invalid: 'Unlocking this conversation needs a signed-in person and a reason.',
  manual_send_attempt_cap_reached: 'Too many texts were tried on this conversation in a short time.',
  duplicate_blocked: 'Nearly the same text was already tried on this conversation.',
  manual_send_attempt_history_unreadable: "It could not read this conversation's send history.",
  final_gate_content_filter_history_unreadable: "It could not read this conversation's send history.",
  send_outcome_lookup_failed: 'It could not check whether this text already went out.',
  compliance_blocked: 'This seller opted out or is on a do-not-text or legal hold.',
  hard_compliance_block: 'This seller opted out or is on a do-not-text or legal hold.',
  final_gate_phone_suppressed: 'This seller opted out or is on a do-not-text or legal hold.',
  final_gate_thread_suppressed: 'This seller opted out or is on a do-not-text or legal hold.',
  final_gate_legal_hold: 'This seller opted out or is on a do-not-text or legal hold.',
  outbound_sms_disabled: 'Texting is turned off.',
  queue_runner_disabled: 'Texting is turned off.',
  operator_send_disabled: 'Sending by hand is turned off.',
  recent_delivery_failures: 'Recent texts to this number did not get through.',
  missing_routing: 'No number is set up to reply from on this conversation.',
  blocked_sender_number: 'The number this would go out from is blocked.',
  provider_blacklist_pair: 'The carrier does not allow texts between these two numbers.',
  invalid_number: 'The phone number is not valid.',
  invalid_payload: 'Something was missing from the message.',
  content_blocked: 'The wording did not pass our content check.',
  entity_name_in_greeting: 'It greets a company name instead of a person.',
  provider_configuration_missing: 'Texting is not set up correctly.',
  queue_insert_failure: 'It could not save the text first.',
  operator_action_not_durable: 'It could not save the text first.',
  repeat_asking_price_blocked: 'This seller was already asked for their asking price.',
  repeat_ask_override_actor_required: 'The override needs a signed-in person.',
  repeat_ask_override_reason_required: 'The override needs a reason of at least 10 characters.',
}

/** Our own checks: their codes name the filter too, but no carrier was asked. */
const isOurRefusalCode = (c: string): boolean =>
  c.startsWith('final_gate_') || c.startsWith('manual_send_') || c.startsWith('compliance_')
  || c.startsWith('content_filter_lock') || c === 'duplicate_blocked'

/** Refusals that can also come back from the carrier: only the server's word settles those. */
const AMBIGUOUS = new Set(['missing_routing', 'provider_configuration_missing', 'content_blocked', 'invalid_number', 'invalid_payload', 'provider_blacklist_pair', 'blocked_sender_number'])

/**
 * Did LeadCommand stop this text before any carrier was asked? The server says
 * so (`provider_attempted`); when it says nothing, only a refusal code that
 * nobody but us uses counts.
 */
export function wasStoppedByLeadCommand(facts: { reason?: unknown; providerAttempted?: unknown; outcomePending?: unknown }): boolean {
  if (facts.outcomePending === true || facts.providerAttempted === true) return false
  if (facts.providerAttempted === false) return true
  const c = code(facts.reason)
  return isOurRefusalCode(c) || (c in LEADCOMMAND_REASONS && !AMBIGUOUS.has(c))
}

/** Did the carrier's own content filter block it (not our lock that follows one)? */
export function isCarrierFilterBlock(value: unknown): boolean {
  const c = code(value)
  return !isOurRefusalCode(c) && (c.includes('content_filter') || c.includes('spam_filter'))
}

const OUTCOME_UNKNOWN_CLASSES = new Set([
  'provider_ambiguous_transport', 'provider_ambiguous_accept', 'provider_outcome_unknown_after_request', 'provider_response_missing_sid',
])

/**
 * The carrier was called and never confirmed: the text may have reached the
 * seller. Same evidence as the API's isAmbiguousSendRow, read from a send_queue
 * or message_events row. Never a failure, so never a Retry.
 */
export function isOutcomeUnknown(row: { metadata?: unknown; delivered_at?: unknown; provider_message_id?: unknown; provider_message_sid?: unknown }): boolean {
  if (row.delivered_at || row.provider_message_id || row.provider_message_sid) return false
  const meta = (row.metadata && typeof row.metadata === 'object' ? row.metadata : {}) as Record<string, unknown>
  const provider = (meta.provider_error && typeof meta.provider_error === 'object' ? meta.provider_error : {}) as Record<string, unknown>
  return meta.outcome_unknown === true
    || [meta.failure_class, meta.normalized_reason, provider.failure_class, provider.normalized_reason, provider.non_retryable_reason]
      .some((value) => OUTCOME_UNKNOWN_CLASSES.has(code(value)))
}

/** A detail a person can read: a sentence, with no snake_case or bracketed codes left in it. */
const readableSentence = (value: unknown): string => {
  const text = String(value ?? '').replace(/\[[^\]]*\]\s*/g, '').replace(/\s+/g, ' ').trim()
  if (!text || text.length > 260 || !text.includes(' ')) return ''
  if (/[a-z0-9]_[a-z0-9]/i.test(text) || /https?:|[{}<>]|env var/i.test(text)) return ''
  return text
}

export interface SendFailureFacts {
  reason?: unknown
  detail?: unknown
  /** The server said no carrier was asked. */
  stoppedByLeadCommand?: boolean
}

/** The one sentence shown when a send-now call is refused or fails. */
export function describeSendFailure({ reason, detail, stoppedByLeadCommand = false }: SendFailureFacts): string {
  const c = code(reason)
  const sentence = readableSentence(detail)
  if (stoppedByLeadCommand) {
    if (LEADCOMMAND_REASONS[c]) return `${LEADCOMMAND_STOPPED_TEXT} ${LEADCOMMAND_REASONS[c]}`
    if (/^leadcommand /i.test(sentence)) return sentence
    return sentence ? `${LEADCOMMAND_STOPPED_TEXT} ${sentence}` : LEADCOMMAND_STOPPED_TEXT
  }
  if (isCarrierFilterBlock(c) || isCarrierFilterBlock(detail)) return FILTER_BLOCK_TEXT
  if (c === 'send_already_in_progress') return 'This text is already being sent. LeadCommand did not send it a second time.'
  return sentence || 'This text did not go through.'
}

/**
 * The same truth for a failed bubble, from whatever the row recorded. A reason
 * this module does not know keeps its own words with the code punctuation gone.
 */
export function describeFailedMessage(error: unknown): { text: string | null; stoppedByLeadCommand: boolean } {
  const raw = String(error ?? '').trim()
  if (!raw) return { text: null, stoppedByLeadCommand: false }
  if (raw.startsWith(LEADCOMMAND_STOPPED_TEXT)) return { text: raw, stoppedByLeadCommand: true }
  const c = code(raw)
  if (isCarrierFilterBlock(c)) return { text: FILTER_BLOCK_TEXT, stoppedByLeadCommand: false }
  // Only codes that can come from nowhere but our own checks.
  if (isOurRefusalCode(c)) {
    const why = LEADCOMMAND_REASONS[c]
    return { text: why ? `${LEADCOMMAND_STOPPED_TEXT} ${why}` : LEADCOMMAND_STOPPED_TEXT, stoppedByLeadCommand: true }
  }
  const words = raw.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim()
  return { text: words.replace(/^./, (first) => first.toUpperCase()), stoppedByLeadCommand: false }
}
