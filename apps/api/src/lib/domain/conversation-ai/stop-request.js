// OWNER DECISION 2026-10-14: explicit STOP or ANY request to stop messaging — including a
// "STOP" glued to other text ("…STOP 🛑") — is suppression. R3 never replies to such a turn
// (conservative: the word "stop" anywhere holds it for the deterministic engine / a human).
// blind-eval v2 STP-09: "can you stop by Thursday at 3" is a VISIT request, never a stop ("stop by and
// stop texting me" still matches on its second "stop")
// rc-8.5.21 v4 OBJECT / TARGET analysis (revocation-morphology.js): a stop WORD is read with what it stops
// and who stops it. Not a stop request: a negated first-person continuation ("can't stop thinking about
// selling", "j'arrête pas de recevoir des offres"), a first-person stop of something else ("I need to stop the
// foreclosure"), and the Spanish words "basta" / "parar" / "alto" aimed at a third party or used as a
// preposition / adjective ("Basta ya con ese inquilino", "me parece muy alto"). A continuation whose object is
// OUR messages ("you never stop texting me") stays a stop request.
import { stopSpansAimedAtUs } from '../classification/revocation-morphology.js'
import { isChannelPreferenceOnly } from '../classification/multilingual-contact-revocation.js'
import { englishOptOut, spanishOptOut } from './stop-request-class.js'

export { stopSpansAimedAtUs }
export const STOP_REQUEST_RE = /stop(?!\s+(?:by|over|in|off|past|on\s+by|and\s+(?:see|look))\b)|unsubscribe|opt[\s-]?out|remove\s+(?:me|my|this)|take\s+me\s+off|(?:do\s*n[o'’‘ʼ]?t|never)\s+(?:text|contact|message|msg|call|bother)|no\s+more\s+(?:texts?|messages?)|leave\s+me\s+alone|lose\s+my\s+number|quit\s+(?:texting|messaging)|cease|\bparar\b|\balto\b|\bbasta\b|\bdet[eé]nte\b|^\s*(?:para|cancela|no\s+m[áa]s)\s*[.!]*\s*$/i

// 2026-12-18 (Spanish opt-out gap, review of dedf2aaa): the Spanish literals ("no me escriba", "no me mande", "no me
// contacte") missed "No me vuelva a escribir", "No, y no me vuelva a contactar", "Bórreme de su lista", "Déjeme en paz",
// "No vuelva a escribirme más adelante", and every gate that asks only this function (send policy, action-gateway
// execution, the row gate, the fact ledger, the lead events) let them through. Spanish and the English forms beyond
// this regex are read BY CLASS in stop-request-class.js (the same rules as AGNTEI's optout-class.ts), with the carves
// that keep a mid-deal seller contactable: a language / time / topic / third-party / non-message-object qualifier, a
// call-only refusal next to a text affirmative, a non-contact list or document, a preterite. A channel preference
// ("don't call, text me") is never a stop request, as readStop already reads it.
// stop / unsubscribe anywhere; end, quit, cancel, basta, alto only as a standalone sentence (the carrier convention), so
// "text me at the end of the week", "el precio está muy alto", "Cancel?" or "no cancel" is not one
const CARRIER_KEYWORD_RE = /\b(?:stop|unsubscribe)\b|(?:^|[.,;!?\n¡¿])\s*(?:ya\s+)?(?:end|quit|cancel|basta|alto)(?:\s+(?:ya|por\s+favor|please|now|already))?\s*(?=$|[.,;!\n])/i

const CHANNEL_CARVE_MAX_CHARS = 1600

/**
 * @param {string} text
 * @param {{ channelOnly?: boolean }} [o]  the caller's own isChannelPreferenceOnly(text), when it already has it (readStop)
 */
export function isStopRequest(text, o = {}) {
  const t = String(text ?? '')
  // a stop reading, unless it is only a channel preference ("don't call, text me") with no carrier keyword: explicit STOP
  // anywhere is suppression (owner rule)
  const stop = (STOP_REQUEST_RE.test(t) && STOP_REQUEST_RE.test(stopSpansAimedAtUs(t))) || spanishOptOut(t) || englishOptOut(t)
  if (!stop) return false
  if (CARRIER_KEYWORD_RE.test(t)) return true
  // the channel-preference grammar is only consulted for a stop reading, and only on a message of SMS length: it is
  // quadratic on long letter runs (an e-mail body, CJK / Thai text); a longer message keeps its stop (the safe side)
  if (typeof o?.channelOnly === 'boolean') return !o.channelOnly
  return t.length > CHANNEL_CARVE_MAX_CHARS || !isChannelPreferenceOnly(t)
}
