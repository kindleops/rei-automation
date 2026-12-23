import { supabase as defaultSupabase } from '@/lib/supabase/client.js'
import ENV from '@/lib/config/env.js'
import { syncDeliveryEvent } from '@/lib/supabase/sms-engine.js'
import { buildSyncPayloadFromTerminalEvent, normalizeProviderEventPayload } from '@/lib/domain/webhooks/provider-event-state-machine.js'
import { warn, info } from '@/lib/logging/logger.js'
import { EVIDENCE_PROVENANCE } from '@/lib/domain/communications/callback-evidence-provenance.js'

const POLL_AFTER_MS = 30 * 60 * 1000
const MAX_POLL_BATCH = 50

function clean(value) {
  return String(value ?? '').trim()
}

function getCredentials() {
  const account_sid = clean(ENV.TEXTGRID_ACCOUNT_SID || process.env.TEXTGRID_ACCOUNT_SID)
  const auth_token = clean(ENV.TEXTGRID_AUTH_TOKEN || process.env.TEXTGRID_AUTH_TOKEN)
  return { account_sid, auth_token, configured: Boolean(account_sid && auth_token) }
}

export async function lookupTextgridMessageStatus(provider_message_sid, deps = {}) {
  const sid = clean(provider_message_sid)
  if (!sid) return { ok: false, reason: 'missing_provider_message_sid' }

  const { account_sid, auth_token, configured } = getCredentials()
  if (!configured) {
    return { ok: false, reason: 'textgrid_credentials_missing', skipped: true }
  }

  const url = `https://api.textgrid.com/2010-04-01/Accounts/${encodeURIComponent(account_sid)}/Messages/${encodeURIComponent(sid)}.json`
  const token = Buffer.from(`${account_sid}:${auth_token}`, 'utf8').toString('base64')

  const response = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(15_000),
  })

  if (!response.ok) {
    return {
      ok: false,
      reason: 'provider_lookup_failed',
      status: response.status,
    }
  }

  const data = await response.json().catch(() => ({}))
  return {
    ok: true,
    status: clean(data.status || data.message_status || data.MessageStatus).toLowerCase() || null,
    error_code: clean(data.error_code || data.ErrorCode) || null,
    error_message: clean(data.error_message || data.ErrorMessage) || null,
    date_updated: data.date_updated || data.DateUpdated || null,
    raw: data,
  }
}

/**
 * TextGrid message LIST (Twilio-compatible Messages.json) of the messages TO one recipient (optionally from one sender), newest first,
 * with NO date filter (a message still queued at the carrier has no date_sent and a DateSent filter would hide it). Pages are read
 * until one message older than `stop_before_ms` (by date_created) is reached, or the listing is exhausted; if the page cap is hit
 * first the result is { truncated: true } and the caller must treat it as UNKNOWN. Same credentials / bearer scheme as the status
 * lookup; read-only; never logs a number.
 * @returns {Promise<{ ok: boolean, messages?: object[], truncated?: boolean, reason?: string }>}
 */
export async function listTextgridMessages({ from = null, to, stop_before_ms = null, max_pages = 5 } = {}, deps = {}) {
  const f = clean(from), t = clean(to)
  if (!t) return { ok: false, reason: 'missing_to' }
  const { account_sid, auth_token, configured } = getCredentials()
  if (!configured) return { ok: false, reason: 'textgrid_credentials_missing', skipped: true }
  const doFetch = deps.fetch || fetch
  const token = Buffer.from(`${account_sid}:${auth_token}`, 'utf8').toString('base64')
  const base = 'https://api.textgrid.com'
  const q = new URLSearchParams({ To: t, PageSize: '100' })
  if (f) q.set('From', f)
  let url = `${base}/2010-04-01/Accounts/${encodeURIComponent(account_sid)}/Messages.json?${q.toString()}`
  const messages = []
  try {
    for (let page = 0; page < max_pages && url; page += 1) {
      const response = await doFetch(url, { method: 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, signal: AbortSignal.timeout(15_000) })
      if (!response.ok) return { ok: false, reason: 'provider_list_failed', status: response.status }
      const data = await response.json().catch(() => null)
      if (!data || !Array.isArray(data.messages)) return { ok: false, reason: 'provider_list_unreadable' }
      messages.push(...data.messages)
      const next = clean(data.next_page_uri)
      url = next ? (next.startsWith('http') ? next : `${base}${next}`) : null
      // newest first: once a message older than the window start is on the page, everything after it is older still
      if (url && stop_before_ms != null && data.messages.some((m) => { const c = Date.parse(clean(m.date_created)); return !Number.isNaN(c) && c < stop_before_ms })) url = null
    }
    return { ok: true, messages, truncated: Boolean(url) }
  } catch {
    return { ok: false, reason: 'provider_list_threw' }
  }
}

/**
 * Poll sent rows missing terminal delivery callbacks after POLL_AFTER_MS.
 */
export async function pollMissingDeliveryCallbacks(options = {}, deps = {}) {
  const supabase = deps.supabase || defaultSupabase
  const now = options.now || new Date().toISOString()
  const poll_after_ms = Number(options.poll_after_ms ?? POLL_AFTER_MS)
  const limit = Math.min(Math.max(Number(options.limit ?? MAX_POLL_BATCH), 1), 200)
  const cutoff = new Date(Date.now() - poll_after_ms).toISOString()

  const { data: candidates, error } = await supabase
    .from('send_queue')
    .select('id,provider_message_id,textgrid_message_id,sent_at,queue_status,delivery_confirmed,campaign_id')
    .eq('queue_status', 'sent')
    .not('provider_message_id', 'is', null)
    .lte('sent_at', cutoff)
    .order('sent_at', { ascending: true })
    .limit(limit)

  if (error) throw error

  const results = []
  for (const row of candidates || []) {
    const sid = clean(row.provider_message_id || row.textgrid_message_id)
    if (!sid) continue

    const { data: terminal_webhook } = await supabase
      .from('webhook_log')
      .select('id,processed')
      .eq('provider_message_sid', sid)
      .in('event_type', ['delivery', 'status', 'outbound'])
      .eq('processed', false)
      .limit(1)
      .maybeSingle()

    if (terminal_webhook?.id) {
      results.push({ queue_row_id: row.id, sid, action: 'skipped_pending_webhook' })
      continue
    }

    const lookup = await lookupTextgridMessageStatus(sid, deps)
    if (!lookup.ok) {
      if (lookup.skipped) {
        results.push({ queue_row_id: row.id, sid, action: 'polling_unavailable' })
        break
      }
      results.push({ queue_row_id: row.id, sid, action: 'lookup_failed', reason: lookup.reason })
      continue
    }

    if (!lookup.status || ['queued', 'pending', 'sending', 'accepted'].includes(lookup.status)) {
      results.push({ queue_row_id: row.id, sid, action: 'still_in_flight', status: lookup.status })
      continue
    }

    const synthetic = normalizeProviderEventPayload({
      provider_message_sid: sid,
      payload: {
        message_id: sid,
        status: lookup.status,
        error_message: lookup.error_message,
        error_status: lookup.error_code,
        delivered_at: lookup.date_updated,
        raw: lookup.raw,
      },
    })

    const sync_payload = buildSyncPayloadFromTerminalEvent(synthetic)
    // WE asked the provider; nothing was pushed to us. This is an observation,
    // not a receipt, so it must never mint a callback event nor advance
    // canonical provider truth -- TextGrid's status-lookup-by-SID has never been
    // verified as authoritative in this repository.
    const sync_result = await syncDeliveryEvent(sync_payload, {
      supabase,
      now,
      evidence_provenance: EVIDENCE_PROVENANCE.PROVIDER_POLL_OBSERVATION,
      source_route: 'delivery-polling-fallback',
    })

    info('delivery_polling_fallback.reconciled', {
      queue_row_id: row.id,
      provider_message_sid: sid,
      status: lookup.status,
      send_queue_count: sync_result?.send_queue_count || 0,
    })

    results.push({
      queue_row_id: row.id,
      sid,
      action: 'reconciled_via_poll',
      status: lookup.status,
      send_queue_count: sync_result?.send_queue_count || 0,
    })
  }

  return {
    ok: true,
    scanned: (candidates || []).length,
    results: results.slice(0, 50),
  }
}