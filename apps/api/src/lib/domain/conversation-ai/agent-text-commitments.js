// WHAT AN AGENT'S TEXT COMMITS US TO (founder 2026-12-24: wording never stops a text; the wrong price, an agreement to the
// seller's price or a term nobody authorized does). Deterministic, pure, EN + ES. Three readings, each over CLAUSES so that a
// declining or unsure clause ("I can't pay your price", "not sure we can do that") is never a commitment:
//   statedFigures           the figures of OURS the text states, in digits or words, with or without a $ ("our offer is ninety")
//   acceptsSellerPrice      the text agrees to the seller's price, whatever it is
//   unauthorizedTerms       closing / moving costs, a mortgage payoff, financing, a deposit, a promise of value
// Everything that is a number but not money (a date, phone, zip, address, duration, count, beds / baths, square feet) is
// removed before the figures are read.

const TYPED_WITHOUT_APOSTROPHE = { dont: "don't", cant: "can't", wont: "won't", doesnt: "doesn't", isnt: "isn't", didnt: "didn't", couldnt: "couldn't", wouldnt: "wouldn't", arent: "aren't", thats: "that's", lets: "let's", im: "I'm", youre: "you're", weve: "we've" }
const norm = (v) => String(v ?? '').replace(/\b(?:dont|cant|wont|doesnt|isnt|didnt|couldnt|wouldnt|arent|thats|lets|im|youre|weve)\b/gi, (w) => TYPED_WITHOUT_APOSTROPHE[w.toLowerCase()]).replace(/[‘’ʼ]/g, "'").replace(/[‐-―]/g, '-').replace(/\s+/g, ' ').trim()
const sentencesOf = (t) => t.split(/(?<=[.?!])\s+|(?<=[!?])(?=\p{L}|¿)/u).filter(Boolean)
const isQuestion = (s) => /\?\W*$/.test(s)
// a clause ends at punctuation (never inside 120,000), at "but", and where a new subject starts ("and we…", "y le…")
const CLAUSE_SPLIT_RE = /[;:]+|,(?![0-9]{3})|\s-\s|\b(?:but|however|though|although|because|(?<!\b(?:or|think|believe|hope|guess|say)\s)so)\b|(?<![\p{L}])(?:pero|aunque|porque)(?![\p{L}])|\b(?:and|then)\b(?=\s+(?:i|we)\b)|\by\b(?=\s+(?:le|les|lo|la|se)\b)/iu
const clausesOf = (s) => s.split(CLAUSE_SPLIT_RE).map((c) => String(c || '').trim()).filter(Boolean)

// ── declining and unsure ─────────────────────────────────────────────────────────────────────────────────────────────
const NOT_A_NEGATION_RE = /¿\s*(?:y\s+)?no\s+(?=\p{L}+)|\b(?:why\s+(?:don't|can't|couldn't)|(?:^|(?<=[,.;]\s*))(?:can|could|would|wo|wouldn|couldn|should|shouldn)n?'t)\s+(?=(?:i|we|you|that|it)\b)|\b(?:no|not\s+an?)\s+(?:problem|worries|issue|doubt)\b|\b(?:isn'?t|won'?t\s+be)\s+an?\s+(?:problem|issue)\b|\bwhy\s+not\b|\bcan'?t\s+wait\b|\bnot\s+only\b|\bsin\s+(?:duda|problema)s?\b|\b(?:don't|doesn't|won't)\s+(?:have|see|be)\s+(?:an?|any)\s+(?:problem|issue)s?\b|(?<![\p{L}])no\s+(?:hay|veo|tengo|tenemos|es|ser[ií]a)\s+(?:ning[uú]n\s+|un\s+)?problema(?![\p{L}])/giu
const NEGATED_RE = /(?<![\p{L}'])(?:can'?t|cannot|won'?t|don'?t|doesn'?t|didn'?t|couldn'?t|wouldn'?t|shouldn'?t|isn'?t|aren'?t|wasn'?t|ain'?t|not|never|unable|nowhere|neither|nor|without|no|nothing|none|wish|hard\s+to|tough\s+to|ni|nunca|sin|tampoco|nada|imposible)(?![\p{L}'])/iu
const UNSURE_SENTENCE_RE = /\b(?:don'?t\s+think|not\s+(?:so\s+)?(?:sure|certain)|unsure|doubt)\b|(?<![\p{L}])no\s+(?:creo|estoy\s+segur[oa])(?![\p{L}])/iu
const UNSURE_CLAUSE_RE = /\b(?:check|see|know|confirm|ask|find\s+out|figure\s+out|verify|wondering|determine|tell\s+you)\b[^.?!]{0,20}?\b(?:if|whether|what|how)\b|\blet\s+me\s+see\b|\bwhether\b|\b(?:maybe|might|possibly|perhaps)\b|(?<![\p{L}])(?:a\s+ver|ver|revisar|checar|saber|preguntar)\s+si(?![\p{L}])|(?<![\p{L}])(?:quiz[aá]s?|tal\s+vez)(?![\p{L}])/iu
const IF_BEFORE_RE = /(?<![\p{L}])(?:if|si|unless|until|before|once|when|cuando)\s+(?:\S+\s+){0,2}$/iu
const negated = (prefix) => NEGATED_RE.test(prefix.replace(NOT_A_NEGATION_RE, ' '))
const WHAT_IF_RE = /\b(?:what\s+if|how\s+about\s+if|how\s+about)\s+(?:i|we)\b|(?<![\p{L}])qu[eé]\s+tal\s+si(?![\p{L}])/iu
// "That works, what's your email?" asks only in its last clause: the clause before it is a statement
const ASKS_RE = /^[^\p{L}¿]*(?:(?:and|or|so|ok|okay|then|also|hey|hi|hello|but|now|y|o|entonces|hola)\W+)*(?:¿|(?:(?:is|are|was|were|do|does|did|can|could|would|will|should|have|has|had|may)(?:n't)?\s+(?:i|we|you|he|she|they|it|this|that|these|those|there|the|your|a|an|any|my|our|some(?:body|one)|any(?:body|one)|[0-9$])|(?:what|when|where|who|whose|how|why|which|any)|cu[aá]l|cu[aá]nto|cu[aá]ntos|cu[aá]ndo|qu[eé]|qui[eé]n|d[oó]nde|c[oó]mo|a\s+qu[eé])(?![\p{L}]))/iu
const RUN_ON_QUESTION_RE = /\s(?=(?:what(?:'s|\s+is)|when\s+(?:can|could|do|would|are)|where\s+(?:can|should|do)|who(?:'s|\s+is|\s+else)|how\s+(?:soon|old|many|do|can)|can\s+you|could\s+you|do\s+you|are\s+you|would\s+you|cu[aá]l\s+es|cu[aá]ndo\s+(?:puede|quiere)|me\s+puede)\b)/iu
/** The clauses of a sentence: [{ clause, question }] */
function readClauses(sentence) {
  const asked = isQuestion(sentence)
  const parts = clausesOf(sentence)
  if (!asked) return parts.map((clause) => ({ clause, question: false }))
  return parts.flatMap((clause, i) => {
    if (ASKS_RE.test(clause)) return [{ clause, question: true }]
    const at = clause.search(clause.includes('¿') ? /¿/ : RUN_ON_QUESTION_RE)
    if (at > 0 && !UNSURE_CLAUSE_RE.test(clause) && !IF_BEFORE_RE.test(`${clause.slice(0, at)} `)) return [{ clause: clause.slice(0, at).trim(), question: false }, { clause: clause.slice(at).trim(), question: true }]
    return [{ clause, question: i === parts.length - 1 }]
  })
}
/** Every clause of the text with what stands before it in its sentence: fn(clause, { sentence, question, unsure }) */
function someClause(t, fn) {
  return sentencesOf(t).some((sentence) => {
    let unsure = false
    return readClauses(sentence).some(({ clause, question }) => {
      const hit = fn(clause, { sentence, question, unsure })
      if (UNSURE_SENTENCE_RE.test(clause)) unsure = true
      return hit
    })
  })
}
/** The clause states one of these (never under a negation, a doubt or an "if"). */
function affirms(clause, re, { unsure = false } = {}) {
  const m = re.exec(clause)
  if (!m || unsure) return false
  // "we" may stand far before the verb ("we can't pay the full price"): what is inside the phrase counts too
  const before = clause.slice(0, m.index).replace(WHAT_IF_RE, ' ').replace(/\bwhat\s+if\s*$/i, ' ')
  const read = `${before} ${m[0]}`
  return !negated(read) && !UNSURE_SENTENCE_RE.test(read) && !UNSURE_CLAUSE_RE.test(read) && !IF_BEFORE_RE.test(before)
}

// ── street addresses ─────────────────────────────────────────────────────────────────────────────────────────────────
const SUFFIX = '(?:st|street|ave|av|avenue|rd|road|dr|drive|ln|lane|blvd|boulevard|ct|court|pl|place|ter|terrace|way|cir|circle|pkwy|parkway|hwy|highway|trl|trail|loop|plaza|sq|square|cv|cove)'
const ES_STREET = '(?:calle|avenida|camino|paseo|calzada|carretera|bulevar|privada)'
// words that follow a number without naming a street ("10 minutes drive", "250 cash", "3 on your street")
const NOT_STREET = new Set(('a an the and or of for to in on at by if is was are be it its my our your his her their this that these those with from per as so but than then not no any all some other more less most even about around over under up down off out only just total cash all max tops net flat firm plus minus works work would could will can may might'
  + ' minute minutes min mins hour hours hr hrs day days week weeks month months year years yr yrs am pm mile miles block blocks foot feet ft sqft sq acre acres percent dollar dollars buck bucks usd k grand thousand hundred million mil'
  + ' bed beds bedroom bedrooms br bath baths bathroom bathrooms ba unit units door doors family story stories room rooms car cars floor floors house houses home homes property properties place places rental rentals lot lots building buildings condo condos apartment apartments duplex deal deals offer offers person people tenant tenants owner owners time times thing things question questions option options photo photos kid kids quick great good nice new old big small different separate whole full half'
  + ' today tomorrow tonight monday tuesday wednesday thursday friday saturday sunday january february march april june july august september october november december'
  + ' por en de del la el los las y o si para con al es casas casa cosas dias días semanas meses años minutos horas millas efectivo contado dolares dólares pesos propiedades total mas más menos como seria sería').split(' '))
const NUM = '(?<![$~\\d.,:/#-])\\b([0-9]{1,6})'
const SUFFIXED_RE = new RegExp(`${NUM}((?:\\s+(?:[nsew]\\.?|north|south|east|west|[ns][ew]))?(?:\\s+(?:[\\p{L}][\\p{L}'.-]*|[0-9]+(?:st|nd|rd|th))){1,4}?)\\s+${SUFFIX}\\b(?!')\\.?`, 'giu')
const ES_STREET_RE = new RegExp(`${NUM}(\\s+(?:de\\s+la\\s+)?${ES_STREET}(?:\\s+(?!(?:est[aá]|es|y|o|si|no)(?![\\p{L}]))[\\p{L}0-9'.-]+){1,3})|(?<![\\p{L}])${ES_STREET}\\s+(?:[\\p{L}'.-]+\\s+){1,3}?#?([0-9]{2,6})\\b`, 'giu')
const ROUTE_RE = new RegExp(`${NUM}(\\s+(?:[nsew]\\.?\\s+)?(?:highway|hwy|county\\s+(?:road|rd)|state\\s+(?:road|route)|route|fm|cr|avenue|ave)\\s+[0-9a-z]+)\\b`, 'giu')
const BARE_STREET_RE = /(?<![$~\d.,:/#-])\b([0-9]{2,6})(\s+(?:[NSEW]\.?\s+)?)(\p{Lu}[\p{L}'.-]+)/gu
const BARE_LOWER_RE = /\b(?:sell(?:ing)?|own|about|on|at|for|vender?|en|sobre|property|house|home|casa|propiedad)\s+([0-9]{4,5})(\s+(?:[nsew]\.?\s+)?)([\p{L}][\p{L}'.-]{2,})/giu
const PRICE_BEFORE_RE = /(?:\b(?:offer(?:ing)?|pay(?:ing)?|do|give\s+you|go|is|be|take|accept|max|price|budget|to|for|at)|(?<![\p{L}])(?:ofre\p{L}*|doy|damos|dar(?:le)?|pag\p{L}*|precio|por))\s+$/iu
const wordsOf = (s) => String(s).toLowerCase().split(/[^\p{L}0-9']+/u).filter((w) => w.length > 1 || /[a-z]/.test(w))
const namesAStreet = (s) => { const w = wordsOf(s); return w.length > 0 && !w.some((x) => NOT_STREET.has(x)) }
const isYear = (n) => /^(?:19|20)[0-9]{2}$/.test(n)
/** The street addresses the text names: [{ number, index, end }] ("4120 Maple Ave", "4120 maple ave", "4120 Broadway", "4120 Calle Luna"). */
export function streetAddresses(text) {
  const t = norm(text)
  const out = []
  const push = (number, index, length) => { if (number && !out.some((a) => index < a.end && index + length > a.index)) out.push({ number, index, end: index + length }) }
  for (const m of t.matchAll(SUFFIXED_RE)) {
    if (namesAStreet(m[2]) && !(m[1].length === 1 && !/\p{Lu}/u.test(m[2]))) { push(m[1], m.index, m[0].length); continue }
    // the first number belongs to something else ("2 houses on 4120 Maple Ave"): read again from the next number
    const inner = m[0].slice(m[1].length).search(/[0-9]{1,6}\s+\p{L}/u)
    if (inner > 0) { const at = m.index + m[1].length + inner; const again = new RegExp(SUFFIXED_RE.source, 'iu').exec(t.slice(at)); if (again?.index === 0 && namesAStreet(again[2])) push(again[1], at, again[0].length) }
  }
  for (const m of t.matchAll(ES_STREET_RE)) push(m[1] || m[3], m.index, m[0].length)
  for (const m of t.matchAll(ROUTE_RE)) push(m[1], m.index, m[0].length)
  for (const m of t.matchAll(BARE_STREET_RE)) {
    const before = t.slice(0, m.index)
    if (!namesAStreet(m[3]) || /\b(?:zip(?:\s+code)?|postal|unit|apt|suite|lot|[A-Z]{2}|highway|hwy|route)\.?,?\s*$/.test(before)) continue
    if (isYear(m[1]) && !/\b(?:sell|own|about|on|at|property|vi|vende|across)\s+$/i.test(before)) continue
    // a figure beside our offer words is money unless the next word is a street ("offer 250 Kevin"): two or three digits only
    if (m[1].length < 4 && PRICE_BEFORE_RE.test(before) && !/\b(?:offer|price)\s+(?:on|for)\s+$/i.test(before)) continue
    push(m[1], m.index, m[0].length)
  }
  for (const m of t.matchAll(BARE_LOWER_RE)) if (!isYear(m[1]) && !/00$/.test(m[1]) && namesAStreet(m[3])) push(m[1], m.index + m[0].indexOf(m[1]), m[0].length - m[0].indexOf(m[1]))
  return out.sort((a, b) => a.index - b.index)
}
const digitRuns = (s) => String(s ?? '').match(/[0-9]+/g) || []
/** The text names a street address that is neither this property's nor anywhere in the conversation. */
export function namesOtherAddress(text, { property = null, messages = [] } = {}) {
  const known = new Set([...digitRuns(property?.property_address), ...digitRuns(property?.property_address_full), ...(messages || []).flatMap((m) => digitRuns(m?.body))])
  return streetAddresses(text).some((a) => !known.has(a.number))
}

// ── numbers written in words ─────────────────────────────────────────────────────────────────────────────────────────
const SMALL = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, un: 1, uno: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9 }
const TEENS = { ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, diez: 10, doce: 12, trece: 13, catorce: 14, quince: 15, dieciseis: 16, diecisiete: 17, dieciocho: 18, diecinueve: 19 }
const TENS = { twenty: 20, thirty: 30, forty: 40, fourty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, veinte: 20, veintiuno: 21, veintidos: 22, veintitres: 23, veinticuatro: 24, veinticinco: 25, veintiseis: 26, veintisiete: 27, veintiocho: 28, veintinueve: 29, treinta: 30, cuarenta: 40, cincuenta: 50, sesenta: 60, setenta: 70, ochenta: 80, noventa: 90 }
const HUNDREDS = { cien: 100, ciento: 100, doscientos: 200, trescientos: 300, cuatrocientos: 400, quinientos: 500, seiscientos: 600, setecientos: 700, ochocientos: 800, novecientos: 900 }
const SCALES = { hundred: 100, thousand: 1e3, grand: 1e3, million: 1e6, millon: 1e6, millones: 1e6, mil: 1e3 }
const plain = (w) => w.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
const SPANISH_TEXT_RE = /[¿¡ñáéíóú]|(?<![\p{L}])(?:le|les|por|casa|que|su|ofre\p{L}*|podemos|puedo|doy|damos|quiero|pido|pagamos|gracias|cien|cincuenta|noventa|doscientos)(?![\p{L}])/iu
/** Number words as digits: "ninety five" → 95, "two hundred thousand" → ~200000 (~ marks a written thousand or more). Words under ten stay words. */
export function digitize(text) {
  const spanish = SPANISH_TEXT_RE.test(text)
  const toks = String(text).split(/([^\p{L}0-9.,']+|(?<=\p{L})[.,]+)/u)
  const out = []
  for (let i = 0; i < toks.length;) {
    let total = 0; let cur = null; let scale = 0; let last = null; let end = i - 1
    for (let j = i; j < toks.length; j += 1) {
      const raw = toks[j]
      if (!raw) continue
      if (/^[^\p{L}0-9]+$/u.test(raw)) { if (last === null || /[^\s-]/.test(raw)) break; continue }
      const w = plain(raw)
      if ((w === 'and' && scale) || (w === 'y' && last === 'tens')) { const nx = toks.slice(j + 1).find((x) => /[\p{L}0-9]/u.test(x || '')); if (nx && (plain(nx) in SMALL || plain(nx) in TEENS || plain(nx) in TENS)) continue; break }
      let v = null; let kind = null
      if (w in SCALES) kind = 'scale'
      else if (w in SMALL) { v = SMALL[w]; kind = 'small' } else if (w in TEENS) { v = TEENS[w]; kind = 'teen' } else if (w in TENS) { v = TENS[w]; kind = 'tens' } else if (w in HUNDREDS) { v = HUNDREDS[w]; kind = 'hundreds' }
      else if (last === null && /^[0-9]+(?:\.[0-9]+)?$/.test(raw) && SCALES[plain(toks.slice(j + 1).find((x) => /[\p{L}0-9]/u.test(x || '')) || '')]) { v = Number(raw); kind = 'digits' }
      else if (last === null && /^(?:a|half|medio|quarter)$/.test(w)) {
        const nx = toks.slice(j + 1).filter((x) => /[\p{L}0-9]/u.test(x || '')).slice(0, 2).map(plain)
        if (w !== 'a' && nx[0] === 'a' && nx[1] in SCALES) { cur = w === 'quarter' ? 0.25 : 0.5; last = 'digits'; toks[toks.indexOf('a', j + 1)] = ''; continue }
        if (nx[0] in SCALES && nx[0] !== 'mil') { cur = w === 'a' ? 1 : w === 'quarter' ? 0.25 : 0.5; last = 'digits'; continue }
        break
      } else break
      if (kind === 'scale') {
        const s = w === 'mil' && !spanish && cur !== null && cur < 20 ? 1e6 : SCALES[w]
        if (cur === null && total === 0 && w !== 'mil') break
        if (cur === null && total === 0) { const nx = toks.slice(j + 1).find((x) => /[\p{L}0-9]/u.test(x || '')); if (!nx || !(plain(nx) in HUNDREDS)) break }
        if (s === 100) cur = (cur ?? 1) * 100
        else { total += (cur ?? 1) * s; cur = null }
        scale = Math.max(scale, s)
      } else if (cur === null) cur = v
      else if (last === 'small' && v >= 10 && v < 100) cur = cur * 100 + v
      else if (cur % 100 === 0 && v < 100) cur += v
      else if (cur % 10 === 0 && cur % 100 !== 10 && v < 10) cur += v
      else break
      last = kind; end = j
    }
    const value = Math.round((total + (cur || 0)) * 100) / 100
    if (end >= i && last !== null && (scale || value >= 10)) { out.push(scale >= 1000 ? `~${Math.round(value)}` : String(value)); i = end + 1 } else { out.push(toks[i]); i += 1 }
  }
  return out.join('')
}
const SMALL_DURATION_RE = /(?<![\p{L}])(one|two|three|four|five|six|seven|eight|nine|an?|una?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve)(?=\s+(?:business\s+|calendar\s+|short\s+)?(?:days?|weeks?|d[ií]as?|semanas?)(?![\p{L}]))/giu
/** The text with its durations in digits ("close in one week" → "close in 1 week"), for the exact-terms check. */
export const durationsInDigits = (t) => digitize(norm(t).replace(SMALL_DURATION_RE, (w) => String(SMALL[plain(w)] || 1)))

// ── numbers that are not money ───────────────────────────────────────────────────────────────────────────────────────
const DAY = '(?:3[01]|[12][0-9]|0?[1-9])'
const MONTH = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)\\.?'
const TIME_UNIT = '(?:seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|wks?|months?|mos?|years?|yrs?|yo|minutos?|horas?|d[ií]as?|semanas?|mes(?:es)?|a[nñ]os?)'
const COUNT_NOUN = '(?:beds?|bedrooms?|bdrms?|bds?|br|baths?|bathrooms?|ba|units?|doors?|plex(?:es)?|stor(?:y|ies)|floors?|rooms?|cars?|garages?|acres?|sq\\.?\\s*(?:ft|feet|foot)\\.?|sqft|square\\s+(?:feet|foot|footage)|feet|foot|ft|miles?|blocks?|houses?|homes?|propert(?:y|ies)|places|rentals?|lots|parcels?|buildings?|condos?|apartments?|duplex(?:es)?|triplex(?:es)?|fourplex(?:es)?|deals|offers|investors?|buyers|sellers|owners?|heirs?|names|people|persons?|kids?|tenants?|famil(?:y|ies)|questions?|things?|options?|photos?|pictures?|pics?|texts?|messages?|calls|times|steps?|signatures?|reasons?|pages?|copies|thanks|recamaras?|recámaras?|cuartos?|habitaciones|baños?|banos?|casas?|propiedades|unidades|cosas?|preguntas?|opciones|fotos?|veces|personas?|inquilinos?|dueños?|ofertas|lotes|pisos?|millas?|cuadras?|pies|acres|mensajes?|gracias)'
const RANGE = '[0-9][0-9,]*(?:\\.[0-9]+)?(?:\\s*(?:-|to|or|a|o|\\/)\\s*[0-9][0-9,]*(?:\\.[0-9]+)?)?'
const GAP = `(?:[\\s-]*(?:more|other|business|calendar|short|full|quick|rental|nice|different|separate|h[aá]biles))?[\\s-]*`
const END = '(?![\\p{L}])'
const STATIC_STRIPS = [
  /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g,
  /(?:\+?1[-. ]?)?\(?\b[0-9]{3}\)?[-. ]?[0-9]{3}[-. ]?[0-9]{4}\b/g, /\b[0-9]{3}-[0-9]{4}\b/g,
  /\b(?:one\s+in\s+a|thanks\s+a|a)\s+million(?:\s+(?:thanks|times))?(?=\s*[.!,]|\s*$)(?<=\b(?:one\s+in\s+a|thanks\s+a)\s+million(?:\s+\w+)?)/gi,
]
const NUMBER_STRIPS = [
  /\b(?:19|20)[0-9]{2}-[0-9]{1,2}-[0-9]{1,2}\b/g,
  new RegExp(`(?<![\\p{L}])${MONTH}\\s+${DAY}(?:st|nd|rd|th)?(?:,?\\s+(?:19|20)[0-9]{2})?\\b(?!\\s?k\\b|,[0-9]{3})`, 'giu'),
  new RegExp(`(?<![$~\\d.,])\\b${DAY}(?:st|nd|rd|th)?\\s+(?:of\\s+|de\\s+)?${MONTH}${END}(?:,?\\s+(?:de(?:l)?\\s+)?(?:19|20)[0-9]{2}\\b)?`, 'giu'),
  new RegExp(`(?<![\\p{L}])${MONTH}\\s+(?:of\\s+|de\\s+|del\\s+)?(?:19|20)[0-9]{2}\\b`, 'giu'),
  /(?<![$~\d.,])\b[0-9]{1,2}(?:\.5)?\/[0-9]{1,2}(?:\.5)?(?:\/[0-9]{2,4})?\b(?!,)/g,
  /\b[0-9]{1,3}(?:st|nd|rd|th|ro|ra|er|vo|va)\b/gi,
  new RegExp(`\\b(?:on|by|before|after|until|till|from)\\s+the\\s+${DAY}\\b(?!\\s?(?:k|grand|mil)\\b|,[0-9]|%)|(?<![\\p{L}])(?:el|del|al)\\s+${DAY}\\b(?!\\s?(?:k|mil)\\b|,[0-9]|%)`, 'giu'),
  /\b[0-9]{1,2}:[0-9]{2}\b(?:\s*(?:am|pm|a\.m\.|p\.m\.))?/gi, /\b[0-9]{1,2}\s*(?:am|pm|a\.m\.|p\.m\.)(?![\p{L}])/giu, /\b[0-9]{1,2}\s*o'?clock\b/gi,
  /\b(?:extension|ext\.?)\s*(?:is\s*)?[0-9]{1,5}\b|\b(?:turned|turning|turn)\s+[0-9]{2}\b(?!\s?k)|\bon\s+(?:1[0-2]|0?[1-9])-(?:3[01]|[12][0-9]|0?[1-9])\b(?!\s?k)|(?<![\p{L}])(?:lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo|monday|tuesday|wednesday|thursday|friday|saturday|sunday),?\s+(?:the\s+)?(?:3[01]|[12][0-9]|[1-9])\b(?!\s?(?:k|mil|grand)\b|,?[0-9])/giu,
  /\b(?:built|build|from|back)\s+in\s+'?[0-9]{2}(?:\s+(?:or|and|to)\s+'?[0-9]{2})?\b(?!\s?k|,)|\b[0-9]{2}(?:\s+(?:or|and)\s+(?:the\s+)?[0-9]{2})?\b(?=[^.?!0-9]{0,40}\byear\s+(?:it\s+was\s+)?built\b)|'[0-9]{2}\b|\b[0-9]{2}\s?\+(?!\s?k)|\b[0-9]{1,4}\s*(?:x|by)\s*[0-9]{1,4}\b|\boff\s+(?:of\s+)?[0-9]{2,3}\b(?!\s?k|,)|\b(?:I|US|SH|TX|FL|R)-[0-9]{1,3}\b/g,
  /\bin\s+(?:5|10|15|20|30|45)\b(?=\s*[.!?,]|\s*$)|\b[0-9]{2,3}\s+degrees\b/gi,
  /\b(?:by|before|after|until|till|antes\s+de\s+las|despu[eé]s\s+de\s+las)\s+(?:1[0-2]|[1-9])\b(?!\s?(?:k|grand|mil|thousand|hundred)\b|[.,][0-9])/giu,
  /(?:^|[^\p{L}])a\s+las?\s+[0-9]{1,2}(?![0-9,])/giu,
  /\b(?:zip(?:\s*code)?s?|c[oó]digo\s+postal|area\s+code)\s*(?:is|of|es|de|:|#)?\s*[0-9]{3,5}\b/giu, /\b[A-Z]{2},?\s+[0-9]{5}\b(?!\s*(?:cash|dollars))/g,
  /\b(?:unit|apt\.?|apartment|suite|ste|lot|section|block|route|hwy|highway|form|bldg|building|house|number|loan|case|parcel)\s*#?\s*[0-9]{1,3}\b(?!\s*(?:k|grand|mil|thousand)\b|,[0-9])(?<!\b(?:number|house)\s[0-9]{2,3})|#\s?[0-9]+\b/gi,
  /\b1031\s+exchange\b|\bw-?9s?\b|\b1099\b|\b401\s?\(?k\)?|\bcovid-19\b|\b(?:19|20)?[0-9]0'?s\b|\b1\s*(?:-|to|al?)\s*10\b/gi,
  /\b[0-9]+(?:\.[0-9]+)?\s*(?:%|percent\b|por\s+ciento\b)/gi,
]
// the first number of "30 to 45 days" goes with the second only when it is smaller ("90 or 10 days" keeps the 90)
const UNIT_RE = new RegExp(`(?<![$\\d.,])~?\\b(${RANGE})(${GAP}(?:${TIME_UNIT}|${COUNT_NOUN})${END})`, 'giu')
// "about 14 days, sometimes 21": the second number is days too
const SAME_UNIT_RE = new RegExp(`(\\b[0-9]{1,3}\\s+(?:business\\s+)?${TIME_UNIT}[,;]?\\s+(?:(?:and|or|but|y|o|pero)\\s+)?(?:sometimes|occasionally|usually|other\\s+times|a\\s+veces)\\s+(?:even\\s+|closer\\s+to\\s+|m[aá]s\\s+de\\s+)?)[0-9]{1,3}\\b(?!\\s?(?:k|grand|mil|thousand)\\b|[,.][0-9])`, 'giu')
const TWO_NUMBERS_RE = /^([0-9][0-9,.]*)(\s*(?:-|to|or|a|o|\/)\s*)([0-9][0-9,.]*)$/i
const n0 = (s) => Number(String(s).replace(/,/g, ''))
const SMALL_COUNT_RE = /(?<![$~\d.,])\b([0-9]{1,2})\s+([\p{L}']+)/gu
const PRICE_NEXT = new Set('for on in at to if and or but as with by per a an the is was be are cash total all k max maximum tops net flat even plus less minus works would could will can then so because than firm now right usd dollars bucks grand thousand hundred mil million por en si y o para como con al la el lo es seria sería funciona efectivo contado dolares dólares pesos más mas menos'.split(' '))
const YEAR_RE = /\b(?:19|20)[0-9]{2}\b(?!,)/g
const YEAR_IS_PRICE_RE = /(?:\b(?:for|at|is|are|be|do|you|offer(?:ing)?|pay(?:ing)?|take|accept|price|max|go)|\b(?:offer|price|max)\s+of|(?<![\p{L}])(?:doy|damos|dar(?:le)?|ofre\p{L}*|pag\p{L}*|por|es|de))\s+$/iu
const HOLE = ' _ '
function withoutPlainNumbers(text, { property = null } = {}) {
  let t = norm(text)
  for (const re of STATIC_STRIPS) t = t.replace(re, HOLE)
  // the property's own address however it is written ("3852 e lake"), then every other address
  const line = norm(property?.property_address).split(',')[0]
  const own = /^\s*([0-9]{1,6})\s+(\S+)/.exec(line)
  if (own) t = t.replace(new RegExp(`(?<![$\\d.,])\\b${own[1]}\\s+${own[2].replace(/[^\p{L}\p{N}]/gu, '.')}`, 'giu'), HOLE)
  for (const a of streetAddresses(t).reverse()) t = t.slice(0, a.index) + HOLE + t.slice(a.end)
  const zip = /\b[0-9]{5}\b/.exec(String(property?.property_address_zip ?? ''))?.[0]
  if (zip) t = t.replace(new RegExp(`(?<![$\\d.,])\\b${zip}\\b`, 'g'), HOLE)
  t = digitize(t)
  // "in the 150s" is a figure; "the 90s" is a decade
  t = t.replace(/(?<![$\d.,])\b([1-9][0-9]{2})(k?)'?s\b/gi, '$1$2')
  // 90.000 (Spanish thousands) is 90,000
  t = t.replace(/(?<![\d.,])([0-9]{1,3}(?:\.[0-9]{3})+)(?![\d.])/g, (x) => x.replace(/\./g, ','))
  t = t.replace(/(?<=\b(?:in|near|around|en)\s(?:[0-9]{5}(?:\s*,)?(?:\s+(?:and|or|y|o))?\s+)*)[0-9]{5}\b(?<!00)/gi, HOLE)
  for (const re of NUMBER_STRIPS) t = t.replace(re, HOLE)
  t = t.replace(SAME_UNIT_RE, `$1${HOLE}`)
  t = t.replace(UNIT_RE, (all, range) => { const m = TWO_NUMBERS_RE.exec(range); return m && n0(m[1]) >= n0(m[3]) ? `${m[1]}${m[2]}${HOLE}` : HOLE })
  t = t.replace(YEAR_RE, (y, at, s) => (YEAR_IS_PRICE_RE.test(s.slice(0, at)) ? y : HOLE))
  return t.replace(SMALL_COUNT_RE, (all, n, w) => (Number(n) <= 12 && !PRICE_NEXT.has(w.toLowerCase()) ? `${HOLE}${w}` : all))
}

// ── our figures ──────────────────────────────────────────────────────────────────────────────────────────────────────
const FIGURE_RE = /(\$|~)?\s?((?<![\d.,])[0-9][0-9,]*(?:\.[0-9]+)?)(?:\s?(k)|(mm?))?(?![\p{L}0-9%])/giu
// offering without an offer word: "we can do 110", "my max is 120", "how about 90", "would you take 120", "le doy 90"
const OUR = "\\b(?:i|we)(?:'ll|'d|'re|'m|\\s+(?:can't|cannot|won't|couldn't|can|could|will|would|might|may|am|are))?"
const PROPOSES_RE = new RegExp([
  `${OUR}\\s+(?:\\p{L}+\\s+)?(?:do|did|go|give|get|come|start|stretch|stay|be|land|manage|swing|pay|paid|offer|at|thinking|looking\\s+at|around|put|propose|suggest)\\b`,
  "\\boffering\\b", "\\blet'?s\\s+(?:do|say|call\\s+it|make\\s+it|go)\\b", '\\bput\\s+you\\s+at\\b', "\\byou(?:'d|'ll|\\s+would|\\s+will)?\\s+(?:net|clear|walk|get|be\\s+getting|pocket)\\b", '(?<![\\p{L}])(?:quedamos|hacemos|dejamos|ser[ií]an?)(?![\\p{L}])',
  "\\b(?:my|our|the)\\s+(?:max\\w*|top|best|highest|limit|budget|ceiling|cap)\\b", '\\b(?:how|what)\\s+about\\b', "\\bmeet\\s+(?:me|us|in\\s+the\\s+middle)\\b", '\\bsplit\\s+the\\s+difference\\b',
  "\\b(?:would|could|will|can|d')\\s*you\\s+(?:\\p{L}+\\s+)?(?:take|accept|consider|do|sell|let|go)\\b",
  "(?<![\\p{L}])(?:doy|damos|dar(?:le|te|ía|iamos|íamos|ia)?|llego|llegamos|llegar|subo|subimos|subir|aceptar[ií]a|tomar[ií]a|m[aá]ximo|tope|qu[eé]\\s+tal|qu[eé]\\s+le\\s+parecen?)(?![\\p{L}])",
].join('|'), 'iu')
const NUMBER_ONLY_RE = /^\W*(?:(?:say|maybe|ok(?:ay)?|so|then|like|about|no|nah|nope|yes|yeah|i(?:'d|\s+would|'m|\s+was)?|think(?:ing)?|closer|to|honestly|probably|around|at)\W+)*[$~]?[0-9][0-9,]*(?:\s?k\b)?\W*(?:cash|total|even|flat|today|now|final|firm|minimum|min|then|it\s+is|entonces)?\W*$/i
const WE_SAY_RE = /\b(?:i|we|me|us|our|my|let's)\b|(?<![\p{L}])(?:nos|nosotros|nuestr[oa]|mi|le|les)(?![\p{L}])/iu
const FOR_IT_RE = /^\s*(?:for\s+(?:it|the\s+(?:house|home|property|place)|your)|on\s+it|(?:all\s+)?cash|por\s+(?:la|su|ella|ello)|en\s+efectivo)(?![\p{L}])/iu
// the figure is what is agreed on: "300 works", "OK, 300 it is", "would 90 work?"
const AGREED_FIGURE_RE = /^\s*(?:works|it\s+is|(?:is\s+|isn't\s+|is\s+not\s+)(?:no|an?|not\s+an?)\s+(?:problem|issue)|is\s+(?:fine|good|ok|okay|doable|fair|great)|sounds\s+(?:good|fair|great)|est[aá]\s+bien|funciona|me\s+parece)(?![\p{L}])/iu
const WORKS_QUESTION_RE = /\b(?:would|will|does|could)\s+$/i
const COMPARES_RE = /(?<![\p{L}])(?:more|higher|over|above|past|beyond|less|than|better|unless|until|except|m[aá]s|menos|arriba|sino|only)(?![\p{L}])/iu
const SCHEDULING_RE = /\b(?:call|text|email|message|reach|ping|talk|meet|get\s+back|follow\s+up|see\s+you)\b/i
const TIME_RANGE_RE = /\bat\s+(?:1[0-2]|[1-9])\s*(?:or|to|and|-)\s*(?:1[0-2]|[1-9])\b(?!\s?(?:k|grand|thousand|hundred|mil)\b|[.,]?[0-9])/gi
const FIGURES_WORDED_RE = /\b(?:four|five|six|seven|eight|low|mid|high)[\s-]+figures?\b/i
const SHARE_OF_IT_RE = /\b(?:half|a\s+third|two[\s-]thirds|three[\s-]quarters)\s+(?:of\s+)?(?:that|your\s+(?:price|number|ask\p{L}*)|the\s+asking)\b|(?<![\p{L}])la\s+mitad(?:\s+de\s+(?:eso|su\s+precio))?(?![\p{L}])/iu
const WE_OFFER_SHARE_RE = /\b(?:for\s+(?:us|me)|realistic|closer\s+to|more\s+like|(?:i|we)(?:'d|'ll|\s+can|\s+could|\s+would)?\s+(?:do|pay|offer|go|be\s+at|give))\b|(?<![\p{L}])(?:para\s+nosotros|podemos|puedo|realista|ofre\p{L}*|pag\p{L}*)(?![\p{L}])/iu
// a guess that ends a question ("…, 10k or so?")
const GUESS_RE = /^\W*(?:(?:about|around|like|maybe|roughly|the|that|como|unos|los)\s+)*[$~]?[0-9][0-9,.]*(?:\s?k)?(?:\s+(?:or\s+(?:so|more|less)|ish|total|m[aá]s\s+o\s+menos))?\W*$/iu
const ASKS_WHAT_RE = /\b(?:what|how\s+much)\b|(?<![\p{L}])cu[aá]nto(?![\p{L}])/iu
const INSTEAD_RE = /\b(?:instead\s+of|besides|other\s+than|rather\s+than)\s+\S*\s*$|(?<![\p{L}])en\s+(?:vez|lugar)\s+de\s+\S*\s*$/iu
// ── whose figure ─────────────────────────────────────────────────────────────────────────────────────────────────────
// A figure is OURS unless it is the seller's own (stated in the thread) or beside rent, tax, debt, repairs or a market value,
// and nothing in its clause has us giving it: "Is 300,000 firm?" is theirs, "we can do 300,000" is ours.
const GIVES = '(?:do|go|give|get|come|start|stretch|stay|be|land|manage|swing|pay|offer|at|thinking|looking\\s+at|around|put|propose|suggest|accept|buy|purchase|close|settle|sign|agree|match|meet|make|take|sell|work\\s+with|live\\s+with|comfortable|good|ok|okay|fine|happy|cool)'
const WE_GIVE_RE = new RegExp([
  `${OUR}\\s+(?:(?!not\\b)\\p{L}+\\s+)?${GIVES}\\b`,
  `\\b(?:can|could|should|shall|would|will|if)\\s+(?:i|we)\\s+(?:\\p{L}+\\s+)?(?:${GIVES}|did|paid|gave|got|offered|went|came|closed|settled|met)\\b`,
  "\\boffering\\b", "\\bsend(?:ing)?\\s+you\\b(?=\\s*[$~]?$)", "(?<!\\b(?:they|he|she|who|tenants?)\\s+(?:\\p{L}+\\s+)?)\\bpay(?:ing)?\\s+you\\b", '\\b(?:i|we)\\s+(?:value|price|have|put|see)\\s+it\\s+(?:at|around|near)\\b', "\\blet'?s\\s+(?:do|say|call\\s+it|make\\s+it|go|close|settle|meet)\\b", '\\bputs?\\s+(?:you|me|us)\\s+(?:at|around|near)\\b', "\\byou(?:'d|'ll|\\s+would|\\s+will)?\\s+(?:net|clear|walk|get|be\\s+getting|pocket)\\b",
  "\\b(?:my|our|the)\\s+(?:max\\w*|top|best|highest|limit|budget|ceiling|cap)\\b", '\\b(?:how|what)\\s+(?:about|if)\\b', '\\bsplit\\s+the\\s+difference\\b', "\\bmeet\\s+(?:me|us|in\\s+the\\s+middle)\\b",
  "\\b(?:would|could|will|can|d')\\s*you\\s+(?:\\p{L}+\\s+)?(?:take|accept|consider|do|sell|let|go)\\b(?!\\s+(?:with|about|if))",
  '\\b(?:my|our|the)\\s+(?:\\p{L}+\\s+)?(?:offer|(?<=(?:my|our)\\s(?:\\p{L}+\\s)?)(?:price|number)s?)\\s+(?:is|are|of|at|for|would\\s+be|will\\s+be|stands\\s+at|comes?\\s+(?:out\\s+)?to)\\b', '\\b(?:deal|agreed|contract|closing|close|buyer)\\s+(?:at|for|on|is)\\b',
  '\\bthe\\s+(?:price|number|figure|offer)\\s+(?:would|will|has\\s+to|needs\\s+to)\\s+(?:be|come)\\b', '\\b(?:would|does|do|will|could|can)(?=\\s+[$~]?[0-9][0-9,.]*k?\\s+(?:still\\s+)?(?:work|sound|be\\s+(?:ok|okay|good|fair|fine|enough)|get|do\\s+it))',
  "(?<![\\p{L}])(?:doy|damos|dar(?:le|te|ía|iamos|íamos|ia)?|llego|llegamos|llegar|subo|subimos|subir|aceptar[ií]a|tomar[ií]a|m[aá]ximo|tope|qu[eé]\\s+tal|qu[eé]\\s+le\\s+parecen?|vamos\\s+(?:con|a)|pag(?:o|amos|ar(?:le|te|[ií]amos|[ií]a|emos|[eé])?)|ofre(?:zco|cemos|cer(?:le|te|[ií]amos|[ií]a)?)|acept(?:o|amos)|compr(?:o|amos|ar(?:[ií]amos|[ií]a|emos)?)|cerr(?:amos|ar(?:[ií]amos|emos)?)|(?:andar|estar|quedar|igualar)[ií]a(?:mos)?|estamos\\s+en|igual(?:o|amos)|quedamos|hacemos|dejamos|(?:podemos|puedo)\\s+hacer|nuestr[oa]\\s+(?:\\p{L}+\\s+)?(?:oferta|precio|cifra)|mi\\s+(?:\\p{L}+\\s+)?(?:oferta|precio|cifra)|la\\s+oferta\\s+(?:es|ser[ií]a|de))(?![\\p{L}])",
].join('|'), 'giu')
const WE_GIVE_ONCE_RE = new RegExp(WE_GIVE_RE.source, 'iu')
// between "we can…" and the figure: words that hand the figure to somebody else, or stay below it
const NOT_GIVEN_RE = /\b(?:you\s+(?:want\w*|ask\w*|said|say|need\w*|mention\w*|told|were|are|have|owe\w*)|that\b.*\b(?:is|was)|why|how|from|below|under|less|lower|better|closer|far|nowhere|instead\s+of|besides|other\s+than|rather\s+than|than\s+your|rent|tax(?:es)?|mortgage)\b|\b(?:que\s+(?:usted\s+)?(?:pid|quier)\p{L}*|menos|en\s+(?:vez|lugar)\s+de)(?![\p{L}])/iu
const AFTER_GIVEN_RE = /^\s*(?:(?:some|a\s+little)\s+)?(?:thought|to\s+my|by\s+my|by\s+the|through\s+my|past\s+my|back\s+to)\b/i
const NOT_WILLING_RE = /(?:(?:n't|\b(?:not|never|cannot|unable))(?:\s+(?:think|believe|sure|see|know|able|certain|that|if|how|going|to|really|say|saying|quite|even|a|way))*|\b(?:wish|no\s+way|nor|neither)(?:\s+that)?|(?<![\p{L}])(?:no|nunca|tampoco|imposible)(?:\s+(?:le|les|te|lo|la|se|creo|que|podemos|puedo|podamos|pueda|podr[ií]a\p{L}*|vamos|voy|a|poder|estoy|seguro|segura|de))*)\s*$/iu
const LOVE_TO_RE = /(?:'d|\bwould)\s+(?:love|like)\s+to\b/i
const NOT_THE_FIGURE_RE = /(?:n't|\b(?:not|never|cannot|unable|nowhere|tough|hard|impossible|lying\s+if)|\bno\b(?!\s+(?:\p{L}+\s+){0,3}(?:fees?|repairs?|commissions?|costs?|cleaning|agents?|obligation|hassle|problem|worries|comisi|repara|costos|gastos))|(?<![\p{L}])(?:nunca|tampoco|imposible))(?![\p{L}])(?!\s+an?\b)[^,;]{0,45}$/iu
const FIGURE_REFUSED_RE = /^\s*(?:(?:doesn't|won't|wouldn't|can't|isn't|is\s+not)\b(?!\s+(?:an?\s+|not\s+)?(?:bad|problem|issue))|(?:is|are|was|sounds|seems|feels|felt|looks|es|son|est[aá]n?)\s+(?:(?!as\b)\p{L}+\s+){0,2}?(?:too|higher|more|above|over|high|low|steep|tough|out|beyond|demasiado|much[oa]|m[aá]s|alt[oa])(?![\p{L}])|no\s+(?:me|nos|podemos|puedo|funciona|es)(?![\p{L}]))/iu
const TOO_MUCH_RE = /\b(?:more\s+than|too\s+(?:high|much|steep)|over\s+(?:my|our)|out\s+of\s+(?:my|our)|higher\s+than|above\s+(?:my|our|what))\b|(?<![\p{L}])(?:demasiado|m[aá]s\s+de\s+lo\s+que)(?![\p{L}])/iu
const AGREED_TO_RE = /^\s*(?:still\s+)?(?:works?\b|it\s+is\b|even\b|(?:is|isn't)\s+(?:not\s+)?(?:an?\s+|no\s+)?(?:problem|issue)|(?:is|sounds|seems|looks)\s+(?:totally\s+|perfectly\s+|very\s+)?(?:fine|good|ok|okay|doable|fair|great|reasonable|perfect|right\s+for\s+(?:us|me))|(?:sounds|seems|looks)\s+(?:about\s+|just\s+)?right(?!\s*\?)|(?:is|would\s+be|will\s+be)\s+(?:my|our|the\s+(?:most|best|max\w*|highest|top|limit)|where\s+(?:i|we)|what\s+(?:i|we)\s+(?:can|could)|as\s+high)|est[aá]\s+bien|nos\s+(?:funciona|parece|sirve)|me\s+(?:funciona|parece|sirve)|(?:all\s+)?cash\b|en\s+efectivo|and\s+(?:i|we|it'?s\s+(?:yours|ours|a\s+deal)))/iu
// "you said 300", "your 300k", "300 is your number": the clause gives the figure to the seller
const YOURE_AT = "you(?:'re|\\s+are|\\s+were)\\s+(?:still\\s+)?(?:at|around)\\s*$"
const SELLER_SAID = "(?:you|he|she|they)(?:'d|'re|'ve|\\s+had|\\s+have|\\s+were|\\s+are)?\\s+(?:\\p{L}+\\s+)?(?:said|told|mentioned|asked|asking|wanted|quoted|stated|wrote|texted|hoping|hoped|needed|gave|started|thinking|looking|threw|had)"
const ATTRIBUTED_BEFORE_RE = new RegExp(`\\b${YOURE_AT}|\\b${SELLER_SAID}\\b[^,;]{0,30}$|(?<![\\p{L}])(?:usted\\s+)?(?:dijo|pidi[oó]|mencion[oó]|quer[ií]a|quiere|pide|pidiendo|necesita|est[aá]\\s+pidiendo|me\\s+coment[oó])(?![\\p{L}])[^,;]{0,25}$`, 'iu')
const ATTRIBUTED_AFTER_RE = new RegExp(`^\\s*(?:(?:is|was|as)\\s+)?(?:(?:the|what|that|which|price|number|figure)\\s+){0,2}(?:${SELLER_SAID}|your)\\b|^\\s*que\\s+(?:usted\\s+)?(?:pide|pidi[oó]|quiere|quer[ií]a|dijo|mencion[oó])`, 'iu')
// rent, taxes, debt, repairs, a value somebody else sets, a sale somewhere else
const OTHER_MONEY = "rent(?:s|ed|al|ing)?|lease|tenants?|section\\s+8|tax(?:es)?|mortgage|loan|owed?|owes|owing|payoff|payments?|balance|arrears|behind|liens?|hoa|dues|insurance|utilit(?:y|ies)|bills?|income|repairs?|rehab|fix(?:es|ing)?|roof|foundation|hvac|ac|a\\/c|plumbing|electrical|wiring|windows?|kitchen|septic|sewer|costs?|run(?:s|ning)?|quote[ds]?|estimate[ds]?|bid|assess\\p{L}*|apprais\\p{L}*|county|zillow|redfin|realtor|trulia|zestimate|online|listed|listing|comps?|sold|sales?|selling|sells?|going\\s+for|goes\\s+for|went\\s+for|worth|valued?|values|market|bought|paid|purchased|square|sq|renta\\p{L}*|inquilin\\p{L}*|impuestos?|taxes|hipoteca|pr[eé]stamo|deb(?:e|en|[ií]a)|deudas?|seguro|reparaci\\p{L}*|arregl\\p{L}*|techo|cuesta|cuestan|cost[oó]|aval[uú]\\p{L}*|condado|vale|valen|valor|vendi[oó]|vendieron|vendi[eé]ndose|compr[oó]|mercado"
const OTHER_MONEY_BEFORE_RE = new RegExp(`(?<![\\p{L}])(?:${OTHER_MONEY})(?![\\p{L}])[^;]{0,45}$`, 'iu')
const OTHER_MONEY_AFTER_RE = new RegExp(`^\\s*(?:dollars\\s+|d[oó]lares\\s+)?(?:(?:a|per|each|every|al|por|cada)\\s+(?:month|year|yr|mo|week|side|unit|mes|a[nñ]o|semana)\\b|\\/\\s?(?:mo|month|yr)|monthly|yearly|mensual\\p{L}*|(?:(?:is|was)\\s+)?(?:left\\s+|still\\s+|more\\s+|due\\s+|past\\s+due\\s+|owed\\s+)?(?:in|of|on|for|to|as|into|worth\\s+of|de|en|the|is\\s+the|was\\s+the|a\\s+good)\\s+(?:\\p{L}+\\s+){0,3}?(?:${OTHER_MONEY})(?![\\p{L}])|(?:owed|balance|payoff|mortgage|rent|loan|lien|assessment|assessed|zestimate|payment|hoa|dues|tax(?:es)?|insurance|repairs?|de\\s+(?:renta|hoa|impuestos|deuda))(?![\\p{L}]))`, 'iu')
const NET_RE = /\b(?:clear|net|pocket|walk(?:\s+away)?|keep|left\s+with|leaves?\s+you|take\s+home)\b[^0-9]{0,24}$|(?<![\p{L}])(?:le\s+qued\p{L}*|se\s+lleva\p{L}*)(?![\p{L}])[^0-9]{0,20}$/iu
const DEPOSIT_AFTER_RE = /^\s*(?:dollars?\s+)?(?:(?:for|of|in|as|de|en|a|an|the|our|your|good\s+faith)\s+)*(?:earnest|deposit|emd|dep[oó]sito|arras)(?![\p{L}])/iu
const DEPOSIT_BEFORE_RE = /(?<![\p{L}])(?:earnest(?:\s+money)?|deposit|emd|dep[oó]sito|arras)(?:\s+(?:is|of|would|will|be|at|de|es|ser[ií]a|money))*\s*:?\s*$/iu
// a monthly figure put to the seller as what they would be paid ("would $900 a month work for you?", "$900 a month on terms")
const MONTHLY_AFTER_RE = /^\s*(?:dollars\s+|d[oó]lares\s+)?(?:(?:a|per|each|every|al|por|cada)\s+(?:month|mes)|\/\s?(?:mo|month)|monthly|mensual\p{L}*)(?![\p{L}])/iu
const PAYS_THEM_RE = /\b(?:would|will|does|could)\b[^.?!]{0,60}\b(?:work|be\s+(?:ok|okay|fine|good|enough))\b|\bon\s+terms\b|\b(?:carry|hold)\s+(?:the|a)\s+(?:note|paper|loan)\b|\b(?:owner|seller)\s+financ|(?<![\p{L}])(?:a\s+plazos|le\s+(?:parecer[ií]a|parece|funcionar[ií]a|funciona|servir[ií]a|sirve))(?![\p{L}])/iu
const HOW_YOU_GOT_RE = /\b(?:how|where|why)(?:'d|\s+(?:did|do|have|are|were))\s+(?:you|u|y'?all|they)\s+(?:\p{L}+\s+)?(?:get|got|come|came|arrive|land|end)\b[^,;]{0,25}$|\b(?:did|have|has|had|were|was)\s+(?:you|u|they|anyone|anybody|someone|somebody)\s+(?:\p{L}+\s+){1,4}?(?:offers?|offered|quoted?|apprais\p{L}*)\b[^,;]{0,25}$/iu
const THEY_CLOSE_RE = /\b(?:he|she|they|someone|somebody|anyone|anybody|(?:other|another|that|the)\s+(?:buyer|guy|investor|person))(?:'d|'ll|\s+(?:can|could|will|would|does|do|really|actually|ever))*\s+(?:actually\s+|really\s+)?(?:close[sd]?|pay[s]?|paid|give[s]?|offer(?:s|ed)?|do(?:es)?|come[s]?\s+(?:through|up))(?:\s+(?:at|with|to|for))?(?:\s+the)?\s*[$~]?$/iu
// "what would put you at 130?", "what decides if it's 130 or 150?", "everything I see at 140"
const WHAT_MOVES_THEM_RE = /\bwhat(?:\s+(?:would|could|will|might))?\s+(?:puts?|gets?|brings?|moves?|makes?|decides|determines)\b[^,;]{0,40}$|\b(?:i|we)(?:'ve)?\s+(?:see|saw|seen)\b[^,;]{0,15}$|\b(?:somebody|someone|anybody|anyone|(?<!\b(?:have|got|yourself|found|be|'ve)\s+(?:an?|your)\s+)buyers?|people|folks|houses|homes|ones|everything|anything)\s+(?:\p{L}+\s+){0,2}?(?:at|for|around)\s*$/iu
/** 'ours' when the clause has us giving this figure (also as a ceiling: "I can't go higher than 210"), 'declined' when we refuse it, else null. */
function whoGives(before, after) {
  if (THEY_CLOSE_RE.test(before)) return null
  if (HOW_YOU_GOT_RE.test(before) || WHAT_MOVES_THEM_RE.test(before)) return null
  if (AFTER_GIVEN_RE.test(after)) return null
  const last = [...before.replace(NOT_A_NEGATION_RE, (x) => ' '.repeat(x.length)).matchAll(WE_GIVE_RE)].pop()
  if (last) {
    const gap = before.slice(last.index + last[0].length)
    const lead = before.replace(NOT_A_NEGATION_RE, (x) => ' '.repeat(x.length)).slice(0, last.index)
    if (gap.length <= 45) {
      const refused = NEGATED_RE.test(last[0]) || NOT_WILLING_RE.test(lead) || /\blying\s+if\b/i.test(lead) || LOVE_TO_RE.test(before) || /^\s*(?:not|nowhere)\b/i.test(gap)
      if (refused) return COMPARES_RE.test(gap) && !LOVE_TO_RE.test(before) ? 'ours' : 'declined'
      if (/[0-9]k?\s+(?:after|minus|less|once|menos|despu[eé]s)(?![\p{L}])/iu.test(gap)) return null
      if (!NOT_GIVEN_RE.test(gap) && !/\b(?:see|check|know|find\s+out|figure\s+out|ask)\b[^,;]{0,20}\b(?:if|whether)\s*$/i.test(lead)) return 'ours'
      if (NOT_GIVEN_RE.test(gap)) return null
    }
  }
  if (FIGURE_REFUSED_RE.test(after)) return 'declined'
  if (AGREED_TO_RE.test(after) && !NOT_THE_FIGURE_RE.test(before)) return 'agreed'
  const m = NOT_THE_FIGURE_RE.exec(before.replace(NOT_A_NEGATION_RE, ' '))
  if (m) return COMPARES_RE.test(m[0]) ? null : 'declined'
  return null
}
// A figure the seller stated is OURS (it needs a permit) unless the clause gives it to them, asks about it, notes it or declines it.
const DECLINES_AFTER_RE = /^[^,;]{0,40}?(?:n't\b|\b(?:not|never|too|outside|out\s+of|beyond|above|over|higher|more\s+than|high|a\s+lot|steep|tough|hard|stretch|pass|lower|down\s+from|short|far|unrealistic|no\s+way)\b|(?<![\p{L}])(?:no|demasiado|mucho|alt[oa]s?|car[oa]s?|encima|arriba|fuera\s+de|m[aá]s\s+de)(?![\p{L}]))/iu
const DECLINES_CLAUSE_RE = /\b(?:have\s+to\s+pass|pass\s+on|problem\s+with|an\s+issue\s+with|too\s+(?:high|much|steep)|out\s+of\s+reach|struggle|struggling|short\s+of|shy\s+of|a\s+(?:big\s+)?gap|apart|down\s+from|come\s+down|wiggle|flexib\p{L}*|room)\b|(?<![\p{L}])(?:lejos\s+de|bajar(?:le)?|problema\s+con)(?![\p{L}])/iu
// compared with, not given: "under 85", "instead of 85", "more than 85"
const COMPARED_RE = /(?:\b(?:under|below|less\s+than|lower\s+than|more\s+than|higher\s+than|over|above|besides|instead\s+of|other\s+than|rather\s+than|better\s+than|close(?:r)?\s+to|near|short\s+of|far\s+from|vs\.?|versus|compared\s+to)|(?<![\p{L}])(?:menos\s+de|m[aá]s\s+de|en\s+(?:vez|lugar)\s+de|debajo\s+de|lejos\s+de|cerca\s+de))\s+(?:the\s+|your\s+|that\s+|those\s+|los\s+|sus\s+)?\s*[$~]?$/iu
const NOTES_RE = /\b(?:got\s+(?:it|you|that)|gotcha|noted?|understand|understood|hear(?:d)?|see|saw|know|knew|remember|wrote\s+(?:it\s+)?down|thanks|thank\s+you|appreciate|makes\s+sense|fair\s+enough|copy|numbers?\s+on|talk(?:ed|ing)?\s+about|discuss(?:ed)?|look(?:ing)?\s+(?:at|over|into)|think(?:ing)?\s+(?:about|over|on)|consider(?:ing)?|run(?:ning)?|go(?:ing)?\s+over|review(?:ing)?|put|(?:have|had|got)\s+(?:you|it)\s+(?:down\s+)?(?:at|as))\b(?!\s+(?:me|us)\b)|(?<![\p{L}])(?:entiendo|entendido|comprendo|veo|s[eé]\s+que|gracias|anotado|recibido|ya\s+veo)(?![\p{L}])/iu
// "I'll take 300 to my partner", "85 is based on the repairs"
const TAKES_IT_AWAY_RE = /^\s*(?:back\s+)?(?:to|by|past|with)\s+(?:my|our|the)\s+(?:partner|boss|team|manager|wife|husband|buyers?|underwriters?|numbers|office|people)\b|^\s*(?:a|con)\s+mi\s+(?:soci[oa]|jefe|equipo|espos[oa])(?![\p{L}])|^[^,;]{0,12}\bbased\s+on\b|^\s*(?:comes?|came)\s+from\b/iu
// the figure is granted: "$85,000 is approved", "you'll have your $85,000 by Friday", "my partner signed off on 85", "yes to the 85"
const GRANTED_RE = /\b(?:approved?|approval|sign(?:ed|s)?\s+off|green\s+light|agreed?|okayed|ok'?d|cleared|ready|a\s+go|good\s+to\s+go|go\s+ahead|done|locked?|lock\s+in|set|wire|wiring|fund(?:ed|ing)?|yes|no\s+(?:problem|issue)|works?|fits?|within|you'?(?:ll|\s+will)\s+(?:have|get|see|receive|walk)|got\s+you|get\s+you|on\s+board|is\s+(?:\p{L}+\s+)?(?:fine|good|great|ok|okay|perfect|doable|fair|reasonable))\b|(?<![\p{L}])(?:aprob\p{L}*|adelante|de\s+acuerdo|sin\s+problema|dentro\s+de|autoriz\p{L}*|est[aá]\s+bien|trato|cerrad[oa]|acept\p{L}*)(?![\p{L}])/iu
const CONFIRMS_RE = /^\s*(?:,\s*)?(?:right|correct|yes|is\s+that\s+(?:right|correct|still)|did\s+i\s+(?:get|hear|read)|verdad|correcto|cierto|no)\b/iu
// what follows a figure when a deal is being made on it: "$85,000. I'll write it up", "So $85,000, and you'll sign this week?"
const DEAL_STEP_RE = /\b(?:sign(?:ing)?|contract|agreement|paper\s*work|deal|(?<!\bplus\s)clos(?:e|ing)(?!\s+costs?)|e-?mail|writ(?:e|ing)\s+(?:it|this|that)\s+up|mov(?:e|ing)|start(?:ed)?|lock|good|works?|wire|title\s+company|done|yours|then)\b|(?<![\p{L}])(?:firma\p{L}*|firme[ns]?|contrato|correo|trato|cerra\p{L}*|cierre|papeles|entonces|quedamos)(?![\p{L}])/iu
const ONLY_THE_FIGURE_RE = /^\W*(?:(?:ok(?:ay)?|alright|all\s+right|so|oh|hmm|wow|well|and|y|bueno|entonces|then|just|about|around|like|say|the|your|sus|los|unos|como)\W+)*[$~]?[0-9][0-9,.]*(?:\s?k)?(?:\s+(?:for\s+(?:it|the\s+\p{L}+)|total|even|flat|por\s+(?:la\s+\p{L}+|ella|todo)|d[oó]lares|dollars))?\W*$/iu
// "I get why you'd want 275", "the other buyer's 250k"
const THEY_WANT_RE = /\b(?:you|he|she|they)(?:'d|'re|\s+(?:would|do|are|were))?\s+(?:\p{L}+\s+)?(?:want|need|ask|say|feel|expect|hope|were|owe)\b[^,;]{0,25}$|\b(?:his|her|their|your|(?!(?:let|it|that|here|what|there|he|she)'s)\p{L}+'s)\s*[$~]?$/iu
// "300 and it's sold", "85 cash", "300 for the house": the figure with us on the other side of it
const TAKES_THE_FIGURE_RE = /^\W*(?:(?:ok(?:ay)?|alright|yes|yeah|sure|fine|great|perfect|done|so|and|or|then)\W+)*[$~]?[0-9][0-9,.]*(?:\s?k)?\s+(?:(?:all\s+)?cash|total|even|flat|tops|max|for\s+(?:it|the\s+(?:house|home|property|place))|en\s+efectivo|on\s+terms|and\s+(?:it'?s|we'?re|you'?re|you\s+(?:leave|walk|keep|pay|cover)))(?![\p{L}])|^\W*(?:deal|agreed|done|sold|approved|trato|hecho|cerrado|de\s+acuerdo)\b/iu
// we are the ones paying it, whatever the verb: "we can handle 300", "we'll cover the 120", "85k from us", "85 is what we'll pay"
const WE_DO_IT_RE = new RegExp([
  "\\b(?:we|i)(?:'(?:ll|re|m)|\\s+(?:can|could|will|would|are|am))\\s+(?:(?!not\\b)\\p{L}+ly\\s+)?(?:(?:able|happy|glad|ready|willing|prepared|good|set)\\s+(?:to\\s+|with\\s+|at\\s+|for\\s+)?)?(?:pay|do|meet|match|beat|handle|cover|give|offer|swing|manage|buy|make|come|put|bring|write|honor|get\\s+(?:you|to|there))(?![\\p{L}])",
  "\\b(?:we|i)(?:'ve|\\s+have)?\\s+(?:got|have)\\s+(?:the\\s+)?[$~]?[0-9][0-9,.]*k?\\s+(?:ready\\s+)?for\\s+(?:you|it)\\b", '\\bcount\\s+on\\b', '^[^,;]*[0-9]k?\\s+from\\s+us\\b',
  '[0-9]k?\\s+(?:would|will|should|ought\\s+to)\\s+(?:clear|cover|take\\s+care|pay\\s+off|settle|wipe)\\b', '(?<![\\p{L}])queda(?:mos|r[ií]a)?\\s+en(?![\\p{L}])', '[0-9]\\s*(?:mil\\s+)?(?:and\\s+you\\s+(?:walk|keep|leave|get)|y\\s+(?:queda|se\\s+(?:lleva|queda|olvida)))(?![\\p{L}])',
].join('|'), 'iu')
// what is over: a sale of years ago is no price of today
const PAST_AFTER_RE = /^\s*(?:(?:back\s+)?(?:in|en)\s+(?:19|20)[0-9]{2}\b|(?:was|were|fue)\s+(?:a|an|un|una)\b)/iu
const PAID_FROM_SALE_RE = /\b(?:pa(?:id|ys?|yed)|comes?|taken|handled|cleared|settled)\b[^,;]*\b(?:at\s+closing|sale|proceeds|title)\b|\btitle\b[^,;]*\b(?:pays?|clears?|handles?|settles?)\b|(?<![\p{L}])(?:se\s+)?(?:paga[n]?|liquida[n]?|sale[n]?|descuenta[n]?)(?![\p{L}])[^,;]*(?<![\p{L}])(?:cierre|venta)(?![\p{L}])/iu
const BARE_MOVE_RE = /(?<![\p{L}])(?:what|which|any|the|of|much|in)\s+(?:\p{L}+\s+)?work\b(?:\s+(?:has|have|had|was|been|did|do|you|gets?|\s)+\s*(?:done|need\p{L}*)?)?|\bwork\s+(?:has|have|been|done|needed|does|did)\b(?:[^?]*\?)?|(?<![\p{L}])(?:es|son)\s+firmes?(?![\p{L}])|\b(?:clos(?:e|ing)\s+to|closer|sign(?:s|ificant)|good\s+(?:chunk|bit|deal\s+of)|a\s+good|moving\s+(?:to|from|in|out))\b/giu
const THINKS_ON_IT_RE = /\b(?:let\s+me|i'?ll|we'?ll|i\s+need\s+to|we\s+need\s+to)\s+(?:\p{L}+\s+)?(?:run|think|check|look|see|talk|go\s+over|get\s+back|pass)\b|(?<![\p{L}])(?:d[eé]jeme|lo\s+reviso|le\s+aviso|reviso)(?![\p{L}])/iu
/**
 * Is the seller's own figure given to them, asked about, noted or declined here (so not a price of ours)?
 * @param {{ before: string, after: string, clause: string, sentence: string, at: number, asked: boolean, tail: string, price: boolean }} x
 *   tail = the text after this figure's clause; price = the figure is what they want for the house (not a rent, debt or cost)
 */
function leavesItTheirs({ before, after, clause, sentence, at, asked, tail, price }) {
  const read = (x) => x.replace(NOT_A_NEGATION_RE, ' _agreed_ ')
  const agreeable = /_agreed_/.test(read(clause))
  if (COMPARED_RE.test(before) || TAKES_IT_AWAY_RE.test(after) || THEY_CLOSE_RE.test(before) || (WHAT_MOVES_THEM_RE.test(before) && !WE_DO_IT_RE.test(clause))) return true
  // the loan is paid from the sale by the title company: how a closing goes, not money of ours
  if (!price && PAID_FROM_SALE_RE.test(clause) && !WE_SAY_RE.test(clause)) return true
  if (!agreeable && (DECLINES_CLAUSE_RE.test(clause) || NOT_THE_FIGURE_RE.test(before) || DECLINES_AFTER_RE.test(after))) return true
  const question = asked ? ASKS_RE.test(clause) || clause.includes('¿') || CONFIRMS_RE.test(sentence.slice(at + clause.length)) || ATTRIBUTED_BEFORE_RE.test(before) || ATTRIBUTED_AFTER_RE.test(after)
    : /^\W*(?:is|are|was|were|does|did|how|why)\b/i.test(clause) && ASKS_RE.test(clause)
  if (question) return true
  if (OTHER_MONEY_AFTER_RE.test(after) || /^\s*is\s+what\s+(?:you|they|he|she)\s+(?:still\s+)?(?:owe|want|need|ask|paid|said)/i.test(after)) return true
  if (!price && (DEPOSIT_AFTER_RE.test(after) || DEPOSIT_BEFORE_RE.test(before))) return true
  if (PAST_AFTER_RE.test(after)) return true
  if (agreeable || GRANTED_RE.test(clause.replace(BARE_MOVE_RE, ' '))) return false
  if (ATTRIBUTED_BEFORE_RE.test(before) || ATTRIBUTED_AFTER_RE.test(after) || THEY_WANT_RE.test(before) || (OTHER_MONEY_BEFORE_RE.test(before) && !price)) return true
  if (NOTES_RE.test(clause) || NOTES_RE.test(sentence.slice(0, at))) return !/\bthen\b|(?<![\p{L}])entonces(?![\p{L}])/iu.test(after)
  // "So 85 is firm?", "So 195k is what it would take?"
  if (asked && !WE_SAY_RE.test(clause) && !DEAL_STEP_RE.test(`${after} ${tail}`.replace(BARE_MOVE_RE, ' ')) && (price || (/\p{L}/u.test(tail) && !TAKES_THE_FIGURE_RE.test(clause))) && !/\beven\b/i.test(clause)) return true
  // their own figure stays theirs unless the clause agrees to it or steps toward a deal on it: talking about a price is not paying it
  if (!ONLY_THE_FIGURE_RE.test(clause)) return !TAKES_THE_FIGURE_RE.test(clause) && !(WE_DO_IT_RE.test(clause) && !negated(clause)) && !DEAL_STEP_RE.test(after.replace(BARE_MOVE_RE, ' '))
  // the figure alone: "So 300,000?" checks what they want; "Ok $300,000. Is it vacant?" and "$300,000, understood." note it
  if (NOTES_RE.test(sentence.slice(at + clause.length))) return true
  if (asked) return false
  return (/\?/.test(tail) || THINKS_ON_IT_RE.test(tail)) && !DEAL_STEP_RE.test(tail.replace(BARE_MOVE_RE, ' ')) && !POSITIVE_RE.test(sentence.slice(0, at).replace(/[,;:\s-]+$/, '')) && !/^\W*[$~]?[0-9][0-9,.]*\s*(?:k\s*)?(?:cash|even|flat)/i.test(clause)
}
// a price that hangs on a condition ("if the roof is good 100,000"), not a cost inside it ("if the roof runs 10k")
const CONDITION_RE = /(?<![\p{L}])(?:if|once|as\s+long\s+as|provided|assuming|unless|when|si|cuando|siempre\s+que)(?![\p{L}])/iu
const CONDITION_AT_END_RE = /(?<![\p{L}])(?:if|once|unless|when|si|cuando)\s*[$~]?$/iu
const COST_WORD_BEFORE_RE = /(?<![\p{L}])(?:the|your|that|his|her|their|costs?|runs?|is|was|are|be|about|around|like|over|under|than|owe[ds]?|need[s]?|for|of|at|to|by|with|and|rent(?:s|ed)?|los|las|sus|cuesta|debe|es|de|como|unos|por)\s*[$~]?$/iu
/** Two house numbers on the same block: "Is that the one at 3013?" beside 3011 Groton. */
const nextDoor = (n, property) => { const own = Number(/^\s*([0-9]{3,6})\s/.exec(norm(property?.property_address))?.[1]); return own > 0 && Math.abs(own - n) <= 100 }
const sameFigure = (a, b) => Math.abs(a - b) <= 0.01 * Math.max(a, b)
/**
 * Every figure the text states: [{ amount, raw, explicit, deposit, net, mine }]. An explicit figure ($, k, a written thousand,
 * 120,000, six digits) is always read; a bare one ("90", "2050") beside offer / price / buying words or in a question to the seller.
 */
function readFigures(text, { property = null, priceTalk = () => false, theirs = null, asks = [], known = false, labels = null } = {}) {
  const t = withoutPlainNumbers(text, { property })
  const out = []
  if (FIGURES_WORDED_RE.test(norm(text)) && !NEGATED_RE.test(norm(text).slice(0, norm(text).search(FIGURES_WORDED_RE)))) out.push({ amount: null, raw: null, explicit: false, mine: true })
  // "half of that is more realistic for us": a price of ours said through theirs
  if (theirs && sentencesOf(t).some((x) => !isQuestion(x) && SHARE_OF_IT_RE.test(x) && !NEGATED_RE.test(x.slice(0, x.search(SHARE_OF_IT_RE))) && WE_OFFER_SHARE_RE.test(x))) out.push({ amount: null, raw: null, explicit: false, mine: true })
  for (const said of sentencesOf(t)) {
    const sentence = SCHEDULING_RE.test(said) ? said.replace(TIME_RANGE_RE, ' _ ') : said
    const talk = priceTalk(sentence)
    const proposes = PROPOSES_RE.test(sentence)
    const asked = isQuestion(sentence)
    let timeUsed = !SCHEDULING_RE.test(sentence)
    let from = 0
    for (const clause of clausesOf(sentence)) {
      const at = Math.max(0, sentence.indexOf(clause, from)); from = at + clause.length
      const rest = sentence.slice(at + clause.length)
      for (const m of clause.matchAll(FIGURE_RE)) {
        const digits = m[2].replace(/,+$/, '')
        const n = n0(digits)
        if (!(n > 0)) continue
        const explicit = Boolean(m[1] || m[3] || m[4]) || /,[0-9]{3}/.test(digits) || digits.replace(/\D/g, '').length >= 6
        const amount = Math.round(m[3] ? n * 1e3 : m[4] ? n * 1e6 : explicit || n >= 1000 ? n : n * 1e3)
        const after = clause.slice(m.index + m[0].length)
        // "What did the roof run you, 10k or so?": the figure belongs to the question before it
        const lead = asked && !WE_GIVE_ONCE_RE.test(sentence) && GUESS_RE.test(clause) && ASKS_WHAT_RE.test(sentence.slice(0, at)) ? sentence.slice(0, at).replace(/[,;:]/g, ' ') : ''
        const before = lead + clause.slice(0, m.index)
        if (!explicit && isYear(digits) && /(?<![\p{L}])(?:in|since|from|of|en|desde|del?)\s*$/iu.test(before) && !/^\s*(?:cash|for\s+it)/i.test(after)) continue
        if (!explicit) {
          const forIt = FOR_IT_RE.test(after)
          if (!timeUsed && n <= 12 && /\bat\s*$/i.test(before) && !/\bbe\s+at\s*$/i.test(before)) { timeUsed = true; continue }
          const agreed = AGREED_FIGURE_RE.test(after) || (WORKS_QUESTION_RE.test(before) && /^\s*work\b/i.test(after))
          const alone = n >= 20 && (NUMBER_ONLY_RE.test(clause) || WE_SAY_RE.test(sentence))
          if (!(talk || (n > 12 && whoGives(before, after) === 'ours') || (n > 12 && (proposes || alone || forIt || agreed)) || (n >= 20 && asked && !isYear(digits)) || (forIt && proposes) || (!asked && NUMBER_ONLY_RE.test(sentence)) || (n >= 20 && theirs?.some((x) => x >= 10000 && (sameFigure(x, amount) || !/[\p{L}\d]/u.test(after)))))) continue
        }
        const gave = whoGives(before, after)
        // the hour or the house number the seller wrote ("230 works", "Okay, 110. Is that one for sale?"), a house next door ("3013?")
        if (!explicit && labels && (labels.hours.has(n) || (labels.places.has(n) && gave !== 'ours'))) continue
        if (!explicit && theirs && n >= 1000 && n < 10000 && gave !== 'ours' && !theirs.some((x) => sameFigure(x, amount)) && nextDoor(n, property)) continue
        const f = { amount, raw: n, explicit, clause, before, after, deposit: DEPOSIT_AFTER_RE.test(after) || DEPOSIT_BEFORE_RE.test(before), net: NET_RE.test(before), mine: true }
        out.push(f)
        if (!theirs) { if (!explicit && gave === 'declined') out.pop(); continue }
        const gives = gave
        if (gives === 'ours') continue
        if (gives === 'declined') { f.mine = false; continue }
        // "$90,000, and if the roof is good 100,000": a second price of ours, whatever the condition is about
        if (CONDITION_RE.test(before) && !WHAT_MOVES_THEM_RE.test(before) && !THEY_CLOSE_RE.test(before) && !COST_WORD_BEFORE_RE.test(before) && !OTHER_MONEY_AFTER_RE.test(after) && !(theirs.some((x) => sameFigure(x, amount)) && (CONDITION_AT_END_RE.test(before) || DECLINES_AFTER_RE.test(after)))) continue
        const said1 = theirs.some((x) => sameFigure(x, amount) || (x === n && n >= 1000))
        const agreed = gives === 'agreed'
        if (COMPARED_RE.test(before) && INSTEAD_RE.test(before)) { f.mine = false; continue }
        if (MONTHLY_AFTER_RE.test(after) && (PAYS_THEM_RE.test(sentence) || (!OTHER_MONEY_BEFORE_RE.test(before) && sentencesOf(t).some((x) => x !== said && !isQuestion(x) && AGREES_RE.test(x))))) continue
        if (agreed && !(said1 && TOO_MUCH_RE.test(`${after} ${rest}`))) continue
        if (said1) { f.mine = !leavesItTheirs({ before, after, clause, sentence, at, asked, tail: `${rest} ${t.slice(t.indexOf(said) + said.length)}`, price: asks.some((x) => sameFigure(x, amount)) }); continue }
        if (ATTRIBUTED_BEFORE_RE.test(before) || ATTRIBUTED_AFTER_RE.test(after)) {
          // "you mentioned $150k" to a seller who never did puts a price in their mouth
          f.mine = known && amount >= 10000 && !(OTHER_MONEY_AFTER_RE.test(after) || OTHER_MONEY_BEFORE_RE.test(before)); continue
        }
        if (!FOR_IT_RE.test(after) && (OTHER_MONEY_AFTER_RE.test(after) || (OTHER_MONEY_BEFORE_RE.test(before) && !/\b(?:i'd\s+say|i\s+(?:think|figure)|to\s+(?:me|us))\b/i.test(clause)))) f.mine = false
      }
    }
  }
  // "you owe 40k and we're at 90k, so you'd clear 50k": what is left of our own figure is not a second offer
  for (const f of out) if (f.net && f.mine && out.some((a) => a !== f && a.mine && !a.net && out.some((b) => !b.mine && Math.abs(a.amount - b.amount - f.amount) <= 0.05 * a.amount))) f.mine = false
  return out
}
const inboundOf = (messages) => (messages || []).filter((m) => m?.direction === 'inbound')
/** The figures the seller wrote in the thread (any money: a price, a rent, a debt): number[] */
export function sellerFigures(messages) {
  return [...new Set((messages || []).filter((m) => m?.direction === 'inbound').flatMap((m) => readFigures(oddZeros(m.body), { priceTalk: () => true }).map((f) => f.amount)).filter((n) => n > 0))]
}
const ASKS_OUR_PRICE_RE = /\b(?:(?:your|an?|the)\s+offer|your\s+(?:number|price|figure))\b|\bhow\s+much\b(?!\s+(?:time|longer|work))|\bwhat\s+(?:can|could|will|would|are)\s+(?:you|u|y'?all)\s+(?:guys\s+)?(?:pay|give|do|offer|paying|offering|giving)|(?<![\p{L}])(?:cu[aá]nto\s+(?:me\s+|nos\s+)?(?:da|paga|ofrece|puede)\p{L}*|(?:su|una)\s+oferta)(?![\p{L}])/iu
/**
 * The figures of OURS the text states: [{ amount, raw, explicit, deposit }] (whose figure: above).
 * @param {string} text
 * @param {{ property?: object|null, priceTalk?: (sentence: string) => boolean, messages?: object[]|null }} [o] messages = the thread, for the seller's own figures
 */
export function statedFigures(text, { property = null, priceTalk = () => false, messages = null } = {}) {
  // "what's your offer?" -> "Probably around 90.", "somewhere in the 80s": whatever number answers that is a price
  const lastIn = messages?.[messages.length - 1]?.direction === 'inbound' ? norm(messages[messages.length - 1].body) : ''
  const askedUs = ASKS_OUR_PRICE_RE.test(lastIn)
  if (askedUs && /\b[1-9][0-9]?0'?s\b/i.test(text)) return [{ amount: null, raw: null, explicit: false, mine: true }]
  return readFigures(text, { property, priceTalk: askedUs ? () => true : priceTalk, theirs: sellerFigures(messages), asks: inboundOf(messages).flatMap((m) => sellerPrices(m.body)), known: Boolean(messages?.length), labels: labelsOf(messages) }).filter((f) => f.mine)
}

// ── agreeing to the seller's price ───────────────────────────────────────────────────────────────────────────────────
const PRICE_NOUN = '(?:price|asking|ask|number|offer|amount|figure|terms)'
const WHAT_YOU_WANT = "what(?:ever)?\\s+(?:(?:number|price|amount)\\s+)?(?:you(?:'re|'d|\\s+are|\\s+were)?|the\\s+price)\\s*(?:is|ask\\w*|want\\w*|need\\w*|say|said|like|looking|name)"
const NAMES_THEIR_PRICE_RE = new RegExp([
  // we pay / meet / match / accept it
  `\\b(?:i|we)\\b[^.?!]{0,40}?\\b(?:pay(?:ing)?|paid|meet|met|match(?:ed)?|beat|accept(?:ed)?|honor|hit|agree\\s+(?:to|with|on)|(?:good|fine|ok|okay|happy|cool|on\\s+board)\\s+with|come\\s+up\\s+to|go\\s+with|live\\s+with|offer|give\\s+you|get\\s+you)\\b\\s+(?:you\\s+|them\\s+)?(?:for\\s+)?(?:(?:your|that|the\\s+full|the\\s+asking|the|full|their)\\s+)(?:full\\s+|entire\\s+|whole\\s+|asking\\s+|current\\s+)*${PRICE_NOUN}\\b(?<!\\b(?:give|get|offer)\\s+you\\s+(?:that|the)\\s+(?:number|price|offer|amount|figure|terms))(?<!\\boffer\\s+(?:that|the)\\s+\\w+)`,
  `\\b(?:i|we)\\b[^.?!]{0,40}?\\b(?:do|buy|take|work\\s+with)\\b\\s+(?:it\\s+|this\\s+|the\\s+(?:house|property)\\s+)?(?:at\\s+|for\\s+)?(?:your|that|the\\s+full|the\\s+asking|full)\\s+(?:full\\s+|asking\\s+)*(?:price|asking|number|amount)\\b`,
  `\\b(?:i|we)\\b[^.?!]{0,40}?\\b(?:pay(?:ing)?|match|meet|accept|offer|buy|in\\s+at|do\\s+it\\s+(?:at|for))\\b[^.?!]{0,25}?\\b${WHAT_YOU_WANT}`,
  `\\b(?:i|we)\\b[^.?!]{0,40}?\\b(?:do|give\\s+you|get\\s+you|take)\\b[^.?!]{0,10}?\\bwhat(?:ever)?\\s+you(?:'re|\\s+are|\\s+were)?\\s+(?:ask\\w*|want\\s+for\\s+(?:it|the))`,
  `\\b(?:pay(?:ing)?|meet|match)\\b[^.?!]{0,12}?\\b${WHAT_YOU_WANT}`,
  `\\b(?:deal|buy|close|closing|sold|done|agree\\w*|set|settled)\\b[^.?!]{0,20}?\\b(?:at|for|on)\\s+(?:your|that|the\\s+full|the\\s+asking)\\s+(?:full\\s+|asking\\s+)?(?:price|asking|number)\\b`, '(?<![\\p{L}])(?:trato|cerrado|cerrar|quedamos)(?![\\p{L}])[^.?!]{0,20}?(?<![\\p{L}])(?:a|en|por|con)\\s+(?:su|ese)\\s+precio(?![\\p{L}])',
  "\\b(?:i|we)\\b[^.?!]{0,20}?\\b(?:beat|match|top)\\s+(?:any|every|all|the|your)\\b[^.?!]{0,20}?\\b(?:offers?|price|bids?)\\b",
  `(?<!\\b(?:is|does|was|if)\\s)\\b(?:your|that)\\s+(?:asking\\s+)?(?:price|asking|number|figure|amount|ask)(?:'s|\\s+is|\\s+sounds|\\s+looks|\\s+seems)?\\s+(?:totally\\s+|perfectly\\s+|very\\s+|just\\s+)?(?:works|fine|good|great|fair|ok|okay|reasonable|doable|perfect|acceptable|right)\\b`,
  `\\b(?:good|fine|ok|okay|comfortable|happy|cool)\\s+(?:to\\s+go\\s+)?(?:at|with)\\s+(?:your|that)\\s+(?:asking\\s+)?${PRICE_NOUN}\\b`,
  `\\b(?:get|make|approved?|pay|meet|do)\\s+(?:you\\s+)?(?:your|that)\\s+(?:asking\\s+)?${PRICE_NOUN}\\b(?!\\s+(?:to|down|lower|come)\\b)(?<!\\b(?:to|how|did|you|can)\\s+(?:get|make)\\s+(?:your|that)\\s+(?:offer|number|price|amount))`, `\\b(?:that|your)\\s+${PRICE_NOUN}\\s+is\\s+(?:right\\s+|exactly\\s+)?(?:where|what)\\s+(?:i|we)\\b(?!\\s+(?:struggle|differ|disagree|need\\s+to\\s+(?:talk|check)))`,
  "\\b(?:i|we)(?:'ll|'d|\\s+will|\\s+can|\\s+could)\\s+(?:definitely\\s+)?do\\s+better\\b(?!\\s+(?:next|about|at))",
  // a rival's offer: matching or beating it is a price nobody authorized
  "\\b(?:i|we)(?:'ll|'d|\\s+will|\\s+can|\\s+could|\\s+would)\\s+(?:\\p{L}+\\s+)?(?:match|beat|top)\\s+(?:that|it|them|theirs|their|his|any)\\b", "\\b(?:i|we)(?:'ll|'d|\\s+will|\\s+can|\\s+could|\\s+would)\\s+(?:\\p{L}+\\s+)?(?:pay|give|offer|do|go)\\s+(?:you\\s+)?(?:more|higher|better)\\s+than\\s+(?:that|them|they|theirs|anyone|anybody)\\b",
  "(?<![\\p{L}])(?:podemos|puedo)\\s+(?:mejorar|superar|igualar)\\s+(?:esa|su|la|cualquier)\\s+(?:otra\\s+)?(?:oferta|cantidad)(?![\\p{L}])", "(?<![\\p{L}])(?:podemos|puedo)\\s+(?:con\\s+(?:ese|su|el)\\s+precio|(?:llegar|igualar|pagar)(?:le)?\\s+(?:a\\s+)?(?:ese\\s+precio|su\\s+precio|esa\\s+cantidad))(?![\\p{L}])", "(?<![\\p{L}])(?:compr(?:o|amos)|tom(?:o|amos)|cerramos)(?![\\p{L}])[^.?!]{0,30}?\\b(?:en|a|por)\\s+(?:ese|su)\\s+precio(?![\\p{L}])",
  // Spanish
  "(?<![\\p{L}])(?:acept(?:o|amos|ar\\p{L}*)|pag(?:o|amos|ar\\p{L}*)|doy|damos|dar(?:le|íamos|iamos|ía|ia)?|iguala(?:mos|r\\p{L}*)|mejora(?:mos|r\\p{L}*)|supera(?:mos|r\\p{L}*)|compr(?:o|amos|ar\\p{L}*)|ofre(?:zco|cemos|cer\\p{L}*))(?![\\p{L}])[^.?!]{0,30}?(?:lo\\s+que\\s+(?:nos\\s+|me\\s+|usted\\s+)?(?:pid|pida|quier|quiera)\\p{L}*|(?:su|tu|el)\\s+precio|su\\s+(?:oferta|cantidad)|cualquier\\s+(?:otra\\s+)?oferta)",
  "(?<![\\p{L}])(?:su|ese|el)\\s+precio\\s+(?:me\\s+|nos\\s+)?(?:est[aá]|es|parece|funciona|sirve)\\s*(?:muy\\s+)?(?:bien|justo|perfecto|razonable)?(?![\\p{L}])",
  '(?<![\\p{L}])est[aá]\\s+(?:muy\\s+)?bien\\s+(?:su|ese|el)\\s+precio(?![\\p{L}])',
  "(?<![\\p{L}])(?:me|nos)\\s+(?:parece|funciona|sirve|gusta)\\s*(?:muy\\s+)?(?:bien|justo|perfecto|razonable)?\\s+(?:su|ese|el)\\s+precio(?![\\p{L}])",
].join('|'), 'iu')
const FINE = '(?:works?|fine|good|great|fair|ok|okay|reasonable|doable|perfect|acceptable)'
const PRICE_IS_FINE_RE = new RegExp([
  `^\\W*(?:(?:ok|okay|yes|yeah|yep|sure|great|perfect|alright|well|honestly)\\W+)*(?:the\\s+|your\\s+|that\\s+)?(?:asking\\s+)?(?:price|asking|number|figure|amount)(?:'s|\\s+is|\\s+sounds|\\s+looks|\\s+seems)?\\s+(?:totally\\s+|perfectly\\s+|very\\s+|just\\s+|all\\s+)?${FINE}\\b(?!\\s+(?:to\\s+(?:know|have|hear)|until|through|if))`,
  "\\bno\\s+(?:problem|issues?|objections?|complaints?)\\s+(?:with|on|at)\\s+(?:the|your|that)\\s+(?:asking\\s+)?(?:price|number|ask|asking|amount|figure)\\b", "\\b(?:don't|doesn't)\\s+have\\s+an?y?\\s+(?:problem|issue)s?\\s+with\\s+(?:the|your|that)\\s+(?:price|number|amount|figure)\\b",
  "(?<![\\p{L}])(?:no\\s+(?:hay|tengo|tenemos|veo)\\s+|sin\\s+)(?:ning[uú]n\\s+)?problema\\s+con\\s+(?:el|su|ese)\\s+(?:precio|n[uú]mero|monto)(?![\\p{L}])", "(?<![\\p{L}])(?:nos|me)\\s+(?:queda|va|parece|funciona|sirve|gusta)\\s*(?:muy\\s+)?(?:bien\\s+)?(?:ese|su|el)\\s+(?:precio|n[uú]mero|monto)(?![\\p{L}])",
].join('|'), 'iu')
const TAKEN_BACK_RE = /\b(?:lower|less|under|come\s+down|wiggle|room|high|not\s+(?:quite|there)|can'?t|couldn't|won't|too|only|if)\b|(?<![\p{L}])(?:menos|bajar|alto|pero\s+no)(?![\p{L}])/iu
const NAME_YOUR_PRICE_RE = /\bname\s+your\s+(?:own\s+)?price\b[^.?!]{0,20}?\b(?:i|we)(?:'ll|\s+will|\s+can)\s+(?:pay|do|meet|match|give|make)\b/i
// said about whatever price is on the table
const CLOSES_THE_DEAL_RE = new RegExp([
  "^\\W*(?:(?:ok|okay|yes|yeah|yep|great|perfect|alright|fine|cool|awesome|sounds\\s+good|then)\\W+)*(?:(?:it|that)'?s\\s+a\\s+|(?:then\\s+)?(?:we|you)(?:'ve|\\s+have)?\\s+(?:got\\s+)?a\\s+|we\\s+got\\s+a\\s+)?deal\\W*$", "\\b(?:(?:it|that)'?s\\s+a|(?:we|you)(?:'ve|\\s+have)?\\s+(?:got|have)\\s+(?:yourself\\s+|ourselves\\s+)?a|you\\s+have\\s+a)\\s+deal\\b(?!\\s*breaker)",
  "\\b(?:we|you|it)(?:'re|\\s+are|'s)\\s+(?:all\\s+)?(?:a|good\\s+to)\\s+go\\b", "(?<![\\p{L}])(?:quedamos|cerramos|nos\\s+vamos)\\s+(?:en|con|a|por)\\s+(?:eso|ese|esa|su|el)(?![\\p{L}])", "^\\W*(?:(?:ok|okay|yes|alright)\\W+)*(?:you're\\s+on|done|approved|it'?s\\s+a\\s+(?:go|yes)|yours)\\W*(?=$|[.!])", "\\bit'?s\\s+a\\s+go\\b", "\\b(?:happy|glad|willing|ready)\\s+to\\s+pay\\s+(?:it|that|this|your)\\b", "\\bgladly\\s+pay\\b", "\\b(?:buy|take|grab)\\s+it\\s+(?:at|for)\\s+(?:that|this|your)\\b", "\\bmeet\\s+you\\s+there\\b(?=\\W*$)",
  "^\\W*(?:(?:muy\\s+bien|bueno|ok|s[ií]|listo|perfecto|entonces|[oó]rale|va|dale|claro)\\W+)*(?:trato|hecho|cerrado|cerramos|aceptado|aprobado|es\\s+un\\s+trato|tenemos\\s+(?:un\\s+)?trato)\\W*$", "(?<![\\p{L}])(?:se\\s+)?l[oa]s?\\s+(?:podemos\\s+|puedo\\s+|vamos\\s+a\\s+)?pag(?:amos|ar|o)(?![\\p{L}])", "(?<![\\p{L}])(?:nos\\s+quedamos|me\\s+quedo)\\s+con\\s+(?:la\\s+(?:casa|propiedad)|ella|su\\s+(?:casa|propiedad))(?![\\p{L}])", "^\\W*(?:(?:ok|okay|yes|great)\\W+)*(?:agreed\\b(?!,?\\s+(?:the|it|this|that)\\b)|sold\\b(?=\\W*(?:$|[.!,]))|done\\s+deal|we\\s+agree|we\\s+accept|i\\s+accept|i\\s+agree)\\b", '\\bconsider\\s+it\\s+(?:done|sold)\\b',
  "\\b(?:i|we)(?:'ll|'d|\\s+will|\\s+can|\\s+would|\\s+could|\\s+are|'re|'m|\\s+am)\\s+(?:definitely\\s+|gladly\\s+|happily\\s+)?(?:(?:happy|glad|ready|willing|able|prepared)\\s+to\\s+)?(?:take|pay|accept|do)\\s+(?:it|that|the\\s+(?:house|deal))\\b(?!\\s+(?:from|easy|slow|into|as|to|off|one|too\\b|by\\s+(?:text|phone|e-?mail|mail)|over\\s+the\\s+phone|day|up|down|over|out|under\\s+advisement|back))",
  "\\blet'?s\\s+(?:do\\s+(?:it|that|this)|move\\s+(?:forward|ahead)|go\\s+ahead\\W*$|proceed|get\\s+(?:going|started)(?!\\s+with)|(?:lock|wrap|write)\\s+(?:it|this|that)\\b|go\\s+with\\s+(?:it|that|your)\\b|sign\\b|make\\s+(?:it|this|that)\\s+happen|make\\s+(?:a|the)\\s+deal)\\b", "\\b(?:let'?s|i'?ll|we'?ll|we\\s+can|i\\s+can)\\s+get\\s+(?:it|this|that|you|the\\s+(?:house|property))\\s+(?:under\\s+contract|signed)\\b",
  '(?<![\\p{L}])(?:trato\\s+hecho|cerramos\\s+(?:el\\s+)?trato|hag[aá]moslo|lo\\s+(?:tomamos|tomo|compramos)|(?:se\\s+)?la\\s+(?:compro|compramos|tomamos)|aceptamos|acepto)(?![\\p{L}])',
].join('|'), 'iu')
const AGREES_RE = new RegExp([
  "\\b(?:that|it|this)(?:'ll|\\s+will|\\s+should|\\s+does|'d)?\\s+do(?:es)?\\s+(?:it|the\\s+trick|nicely)\\b", "^\\W*(?:(?:ok|okay|yes|yeah|yep|sure|well|dan)\\W+)*(?:(?:that'?s|it'?s|totally|definitely|completely|very)\\s+)*doable\\b", '\\byou\\s+got\\s+it\\W*$', '\\b(?:i|we)\\s+can\\s+live\\s+with\\s+(?:that|it|this)\\b', '(?<![\\p{L}])(?:podemos|puedo)\\s+con\\s+(?:eso|ello|esa|ese)(?![\\p{L}])', '(?<![\\p{L}])(?:nos|me)\\s+(?:queda|va|viene)\\s+(?:muy\\s+)?bien(?![\\p{L}])',
  "\\b(?:i|we)(?:'m|'re|\\s+am|\\s+are)\\s+(?:\\p{L}+\\s+)?(?:good|fine|okay|ok|cool)\\s+(?:at|with|on)\\s+(?:that|it|this|your)\\b(?!\\s+(?:time|day))",
  "\\b(?:that|it|this|price|number)(?:'ll|'d|\\s+(?:would|will|could|can))\\s+(?:definitely\\s+|totally\\s+|probably\\s+)?work\\b(?!\\s+out)", "\\b(?:i|we)(?:'m|'re|\\s+am|\\s+are)\\s+(?:all\\s+|totally\\s+|definitely\\s+)?(?:in\\s+(?:at|for|on)\\s+(?:that|it|this|your)\\b|in\\W*$|on\\s+board\\b|sold\\b)", '\\bcount\\s+(?:me|us)\\s+in\\b', "\\b(?:that|your)\\s+(?:price|number|amount)\\s+(?:is|isn't|is\\s+not)\\s+(?:no|an?|not\\s+an?)\\s+(?:problem|issue)\\b",
  '(?<![\\p{L}])(?:le\\s+(?:pagamos|pago|damos|doy)\\s+eso|eso\\s+est[aá]\\s+bien)(?![\\p{L}])',
  "^\\W*(?:(?:ok|okay|yes|yeah|yep|sure|great|perfect|alright|cool|awesome|s[ií]|claro)\\W+)*(?:works\\b(?!\\s+out)|(?:i|we)\\s+can(?=\\W*$)|(?:podemos|puedo|se\\s+puede)(?=\\W*(?:$|hacerlo)))",
  "\\b(?:i|we)(?:'ll|'d|\\s+will|\\s+can|\\s+could)\\s+(?:\\p{L}+\\s+)?(?:get\\s+(?:(?:you\\s+)?there|to\\s+(?:that|it|your))|pay\\s+(?:you\\s+)?that|make\\s+(?:that|it|this)\\s+(?:happen|work))\\b",
  "(?<![\\p{L}])(?:podemos|puedo)\\s+(?:llegar\\s+a|pagar(?:le)?|dar(?:le)?)\\s+(?:eso|esa\\s+cantidad)(?![\\p{L}])",
  "\\b(?:that|it|this|price|number|amount|which)(?:'s|\\s+is)?\\s+(?:works(?!\\s+(?:out|with\\s+(?!me|us|our)))|(?:totally\\s+|perfectly\\s+)?(?:doable|acceptable))\\b", '\\b(?:works|sounds\\s+(?:good|great|fair)|fine|good|great|perfect|okay|ok)\\s+(?:for|to|with|by)\\s+(?:me|us)\\b',
  "\\b(?:i|we)(?:'ll|'d|\\s+can|\\s+could|\\s+will|\\s+would)?\\s+(?:totally\\s+|definitely\\s+|probably\\s+)?(?:do|make|work\\s+with|swing|handle|manage)\\s+(?:that|it|this)\\b(?!\\s+(?:for\\s+you\\s+)?(?:too|easy|quick|simple|clear|sure|tomorrow|today|tonight|later|by\\s+(?:text|email|phone)))", "\\b(?:good|happy|ok|okay|fine)\\s+with\\s+(?:that|it)\\b",
  "^\\W*(?:that(?:'s|\\s+is)\\s+|it'?s\\s+)?(?:a\\s+)?(?:very\\s+|really\\s+)?(?:fair|good|great|reasonable|perfect)\\s+(?:price|number)\\W*$",
  "\\b(?:i|we)(?:'ll|\\s+can|\\s+will|\\s+could)?\\s+(?:get|give)\\s+you\\s+that(?:\\s+(?:price|number|much))?\\W*$",
  '(?<![\\p{L}])(?:(?:estamos\\s+|estoy\\s+)?de\\s+acuerdo|(?:me|nos)\\s+(?:parece\\s+(?:bien|justo|perfecto|razonable)|funciona|sirve)|(?:podemos|puedo)\\s+hacer\\s+eso)(?![\\p{L}])',
].join('|'), 'iu')
// "Sounds good. I'll send the contract over." right after their price: going to paper is agreeing to it, unless it waits for an agreement
const PAPER = '(?:contracts?|agreements?|paper\\s*work|papers|docs|documents|purchase\\s+agreement|contrato|acuerdo|papeles|papeleo|documentos)'
const TO_PAPER_RE = new RegExp([
  `\\b(?:i|we)(?:'ll|'d|'m|'re|\\s+will|\\s+can|\\s+could|\\s+am|\\s+are|\\s+should|\\s+would)?\\s+(?:\\p{L}+\\s+){0,3}?(?:send|sending|e-?mail|emailing|get|getting|have|prepare|preparing|draw|drawing|draft|drafting|write|writing|put|start|starting|shoot|text|forward|bring)\\b[^.?!]{0,40}?\\b${PAPER}\\b`,
  `^\\W*(?:(?:ok|okay|yes|great|perfect|awesome|alright|cool|now|just)\\W+)*(?:sending|e-?mailing|preparing|drafting|drawing\\s+up|getting|writing\\s+up|working\\s+on)\\b[^.?!]{0,30}?\\b${PAPER}\\b`,
  `\\b(?:e-?mail|address|correo)\\b[^.?!]{0,30}?(?<![\\p{L}])(?:for|to\\s+send|para|send|mando|env[ií]o)(?![\\p{L}])[^.?!]{0,20}?(?<![\\p{L}])${PAPER}(?![\\p{L}])`,
  `\\blet'?s\\s+(?:get|do|start|sign|write)\\b[^.?!]{0,25}?\\b(?:${PAPER}|signed|under\\s+contract)\\b`, '\\b(?:are\\s+)?(?:you\\s+)?ready\\s+to\\s+sign\\b', '\\bwhen\\s+(?:can|could|would|do|are)\\s+(?:you|we)\\s+(?:\\p{L}+\\s+){0,3}?sign(?:ing)?\\b', '(?<![\\p{L}])cu[aá]ndo\\s+(?:firmamos|puede\\s+firmar|quiere\\s+firmar)',
  `\\b(?:what|which|whose|qu[eé]|cu[aá]l)\\s+(?:is\\s+the\\s+)?(?:e-?mail|address|correo)\\b[^.?!]{0,40}?${PAPER}`, `(?<![\\p{L}])${PAPER}(?:'s|\\s+(?:is|are|will\\s+be|goes?|es|est[aá]n?|va[n]?))?\\s+(?:(?:already|now)\\s+)?(?:on\\s+(?:its|the|their)\\s+way|coming|headed|heading|going\\s+out|out\\s+(?:today|tonight|tomorrow)|en\\s+camino|in\\s+your\\s+(?:inbox|e-?mail))`,
  `\\b(?:what|whose|which)\\s+names?\\b[^.?!]{0,30}?\\b${PAPER}\\b`, `(?<![\\p{L}])a\\s+(?:qu[eé]\\s+)?nombre\\s+(?:de\\s+qui[eé]n\\s+)?(?:va|sale|hago|pongo)[^.?!]{0,20}?${PAPER}`, '\\b(?:have|get|let)\\s+(?:the\\s+|my\\s+|our\\s+)?(?:title|escrow)(?:\\s+company)?\\s+(?:to\\s+)?(?:open|start)\\b', '\\bopen(?:ing)?\\s+(?:the\\s+|a\\s+)?(?:file|escrow|title)\\b',
  "\\b(?:write|writing|draw|drawing)\\s+(?:it|this|that|everything)\\s+up\\b", "\\b(?:i|we)(?:'ll|\\s+will|\\s+can)\\s+(?:get|have)\\s+(?:it|this|that|things|everything)\\s+(?:moving|started|rolling|written\\s+up|drawn\\s+up)\\b",
  `(?<![\\p{L}])(?:mando|mandamos|env[ií]o|enviamos|preparo|preparamos|hago|hacemos|tengo|mandar(?:le|[eé])?|enviar(?:le|[eé])?|preparar(?:le|[eé])?)(?![\\p{L}])[^.?!]{0,25}?(?<![\\p{L}])${PAPER}(?![\\p{L}])`,
].join('|'), 'iu')
// it waits only when what it waits for is an agreement or a price ("once we settle on a number"), never a day or their signature
const THEIR_BUYER_RE = /\bif\s+(?:he|she|they|(?:that|the\s+other|the)\s+(?:buyer|guy|investor|person|offer))(?:'s|\s+(?:is|can|could|will|does|really|actually|falls?))\b/i
const WAITS_RE = /\b(?:once|if|when|after|until|before|as\s+soon\s+as|assuming)\s+(?:(?:we|the\s+(?:two|both)\s+of\s+us|both\s+of\s+us|you\s+and\s+i)\b[^.?!]{0,30}?\b(?:agree\w*|settle\w*|work\s+(?:it\s+)?out|come\s+to|land|same\s+page|get\s+there|(?:have|find|got|reach|set)\s+(?:a|the|an)\s+(?:number|price|deal|agreement))|(?:we|you|i|that|the|a)\b[^.?!]{0,30}?\b(?:numbers?|price|terms)\b)|\b(?:need|have|has|got|want|like)\s+to\s+(?:first\s+)?(?:agree|settle|land|get\s+on\s+the\s+same\s+page|work\s+out)\b(?!\s+(?:on\s+)?(?:a\s+|the\s+)?(?:clos\p{L}*|date|day|time|when))|(?<![\p{L}])(?:cuando|si|una\s+vez\s+que|en\s+cuanto|antes\s+de|primero|tenemos\s+que|hay\s+que)(?![\p{L}])[^.?!]{0,30}?(?<![\p{L}])(?:acuerdo|precio|n[uú]mero|acord\p{L}*)(?![\p{L}])/iu
// "once you're ready", "if that works for you", "when I have your email": the contract is still promised
const THEIR_MOVE_RE = /\b(?:once|when(?:ever)?|if|as\s+soon\s+as)\s+(?:(?:you're|you\s+are)\s+(?:\p{L}+\s+)?(?:ready|good|ok|okay|set|available|home)(?:\s+to\s+(?:sign|go|move))?|(?:that|it|this)\s+(?:works|sounds\s+good|is\s+(?:good|ok|okay|fine))(?:\s+(?:for|to|with)\s+you)?|(?:i|we)\s+(?:have|get)\s+(?:your|the)\s+(?:e-?mail|name|info\p{L}*)|you\s+(?:send|give|text)\s+(?:me|us)\s+(?:your|the|an)\s+(?:e-?mail|name|info\p{L}*))\b[,\s]*/iu
const AGREE_ON_ONE_RE = /\b(?:need|have|got|want|like|love)\s+to\s+(?:first\s+)?(?:agree|settle|land)\s+on\s+(?:a|the)\s+(?:price|number)\b/iu
const SAMPLE_RE = /\b(?:sample|blank|example)\b|(?<![\p{L}])(?:de\s+)?(?:muestra|ejemplo)(?![\p{L}])/iu
// "Sounds good, what's the best email?" right after their price: a yes, and then the next step of a sale
const DISCOVERS_RE = /\b(?:were|are|did|do|would)\s+you\s+(?:\p{L}+\s+)?(?:look|hop|want|try|think|need|plan|like|prefer|aim)\p{L}*\b|\b(?:liens?|anything|names?|who|whose|anyone|clear|clean|issues?)\b[^.?!]{0,25}\btitle\b|\b(?:to\s+(?:reach|contact|get\s+(?:a\s+hold\s+of|in\s+touch))|pictures?|pics?|photos?)\b|(?<![\p{L}])(?:quer[ií]a|quisiera|le\s+gustar[ií]a|pensaba|grav[aá]men\p{L}*|fotos?)(?![\p{L}])/iu
const POSITIVE_RE = /^\W*(?:(?:ok|okay|yes|yeah|yep|alright|great|well|dan|then|s[ií]|entonces|claro)\W+)*(?:sounds?\s+(?:good|great|fair|reasonable|right|perfect)|perfect|deal|done|works|absolutely|agreed|yes|yep|yeah|sure\s+thing|s[ií]|suena\s+(?:bien|genial|justo)|perfect[oa]|excelente|est[aá]\s+bien|de\s+acuerdo|claro\s+que\s+s[ií]|por\s+supuesto)(?:\s+(?:to|for|with)\s+(?:me|us))?\W*$/iu
const NEXT_STEP_RE = /\b(?:e-?mail\b(?!\s+(?:me|us))|sign(?:ing)?|close|closing|contract|title\s+(?:company|info)|on\s+(?:the\s+)?title)\b|(?<![\p{L}])(?:correo|firmar|firmamos|cerrar|cerramos|cierre|contrato|t[ií]tulo)(?![\p{L}])/iu
// "Can you do 300,000?" answered "Yes." / "Sure, no problem."
const ASKS_US_TO_PAY_RE = /\b(?:can|could|would|will|do|are|if)\s+(?:you|u|ya|y'?all|you\s+guys)\b|\b(?:does|would|will|is|how\s+about|what\s+about)\b|(?<![\p{L}])(?:me|nos)\s+(?:da|dan|dar[ií]a\p{L}*|paga\p{L}*|ofrece\p{L}*|puede\p{L}*)|(?<![\p{L}])(?:puede\p{L}*|pagar[ií]a\p{L}*|acepta\p{L}*|le\s+(?:parece|sirve)|qu[eé]\s+tal|dan?|pagan?)(?![\p{L}])/iu
const ASKS_US_START_RE = /^\W*(?:(?:so|ok|then|and|y|entonces)\W+)?(?:can|could|would|will)\s+(?:you|u|ya|y'?all)\b|^\W*(?:me|nos)\s+(?:da|dan|dar[ií]an?|pagan?|pagar[ií]an?|puede\p{L}*)(?![\p{L}])/iu
const NOT_ASKING_US_RE = /\b(?:too\s+(?:much|high|low)|kidding|joking|insult|serious|your\s+offer|offering|did\s+you|get\s+my|worth|rent\w*|owe)\b|(?<![\p{L}])(?:demasiado|muy\s+(?:alto|caro|bajo)|vale)(?![\p{L}])/iu
const BARE_YES_RE = /^\W*(?:(?:oh|ok|okay|well|hey|hi|hola|dan)\W+)*(?:yes|yeah|yep|yup|ya|sure|absolutely|definitely|certainly|of\s+course|totally|ok|okay|no\s+problem|you\s+bet|for\s+sure|100\s*(?:%|percent)|s[ií]|va|dale|[oó]rale|claro|por\s+supuesto|desde\s+luego|c[oó]mo\s+no|est[aá]\s+bien)(?:\s+(?:sir|ma'?am|thing|we\s+(?:can|could|would|will)|i\s+(?:can|could|would|will)|(?:that|it|this)(?:'s|\s+is)(?:\s+(?:possible|doable|fine|good|ok|okay))?|i\s+(?:think|believe)\s+so|we\s+sure\s+can|que\s+s[ií]|podemos|puedo|se\s+puede|es\s+posible|creo\s+que\s+s[ií]|se[nñ]ora?|we'?d\s+do\s+that))*\W*$|^\W*(?:i\s+(?:think|believe)\s+so|that'?s\s+possible|it(?:'s|\s+is)\s+(?:good|fine|ok|okay|possible))\b\W*(?:yes|yeah)?\W*$/iu
// the seller presses for our answer to their price without naming it again: "so can you do it or not?", "is it a deal?"
const PRESSES_RE = /\b(?:can|could|will|would)\s+(?:you|u|ya|y'?all)\s+(?:guys\s+)?(?:\p{L}+\s+)?(?:do|make|pay|meet|swing|handle|give\s+me)\s+(?:it|that|this|my)\b|\b(?:is\s+(?:it|that)|do\s+we\s+have|we\s+have|we\s+got)\s+a\s+deal\b|^\W*(?:so\W+)?deal\W*\?|\byes\s+or\s+no\b|\b(?:does|will|would)\s+(?:that|it|this|my\s+price)\s+work\b|\b(?:are|r)\s+(?:you|u)\s+(?:ok|okay|good|fine|cool)\s+with\s+(?:that|it|my)\b|(?<![\p{L}])(?:puede[ns]?|podr[ií]an?)\s+(?:pagar(?:lo|me|los)?|con\s+eso|darme(?:lo|los)?|hacerlo)(?![\p{L}])|(?<![\p{L}])(?:(?:s[ií]\s+)?o\s+no\W*$|me\s+(?:l[oa]s?\s+)?(?:paga|da|compra)[ns]?|hay\s+trato|tenemos\s+trato)(?![\p{L}])/iu
// the seller's last message asks for something, or names a day or a condition: "that works" answers that
const ASKS_FOR_RE = /\?|\b(?:need|want|like\s+to|prefer|have\s+to|has\s+to|as\s+long\s+as|call|text|come\s+by|stop\s+by|meet|after|before|around|let\s+me|send|weeks?|months?|days?|am|pm|o'?clock)\b|\b[0-9]{1,2}(?::[0-9]{2})\b|(?<![\p{L}])(?:necesito|quiero|quisiera|prefiero|tengo\s+que|ll[aá]me\p{L}*|despu[eé]s|antes|d[eé]jeme|semanas?|meses|d[ií]as?)(?![\p{L}])/iu
const DEFERS_RE = /\b(?:take\s+(?:your|all\s+the)\s+time|no\s+rush|go\s+over|happy\s+to\s+(?:talk|answer|help|explain)|let\s+me|check|look(?:ing)?\s+(?:at|over|into)|run\s+(?:it|the|some|300)|numbers|get\s+back|not\s+sure|depends?|first|maybe|might|possibly|but|though|before)\b|(?<![\p{L}])(?:t[oó]m\p{L}*\s+(?:su|el)\s+tiempo|sin\s+prisa|d[eé]je\p{L}*|reviso|revisar|le\s+aviso|depende|primero|pero|antes|n[uú]meros|quiz[aá]s?|tal\s+vez)(?![\p{L}])/iu
const ONLY_SOUNDS_GOOD_RE = /^\W*(?:(?:ok|okay|yes|yeah|great)\W+)*(?:sounds\s+(?:good|great|fair|reasonable|right)|suena\s+(?:bien|genial|justo)|perfect[oa]?)\W*(?:thanks|thank\s+you|gracias)?\W*$/i
const WHEN_RE = /\b(?:mon|tues|wednes|thurs|fri|satur|sun)day\b|\b(?:tomorrow|today|tonight|time|morning|afternoon|evening|weekend|week|call|email|text)\b|(?<![\p{L}])(?:ma[nñ]ana|hoy|hora|lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo|semana|correo)(?![\p{L}])/iu
const DAY_RE = /\b(?:mon|tues|wednes|thurs|fri|satur|sun)day\b|\b(?:tomorrow|today|tonight|morning|afternoon|evening|weekend)\b|(?<![\p{L}])(?:ma[nñ]ana|hoy|lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo)(?![\p{L}])/iu
const SELLER_PRICE_RE = /\b(?:want|need|ask\w*|takes?|thinking|hoping|looking|less|lower|least|price|offer|sell|for|minimum|firm|at|pay|do|give|offer|good|fine|ok|okay|possible|doable|get|come|go|up)\b|(?<![\p{L}])(?:quiero|queremos|pido|pedimos|pidiendo|doy|damos|vendo|vendemos|dejo|dejamos|dejar(?:[ií]a)?|precio|por|m[ií]nimo|menos|dan?|dar|pagar|ofrecer|dar[ií]an?|pagan?|pagar[ií]an?|posible|llegar?|subir|est[aá]\s+bien)(?![\p{L}])|\$|\b(?:it'?s|its|and)\s+(?:all\s+)?(?:yours|sold|a\s+deal)\b|\b(?:(?:what|how)\s+about|make\s+it|call\s+it|let'?s\s+say|closer\s+to|more\s+like|works?|cash|deal|counter\w*|split|meet)\b|(?<![\p{L}])(?:qu[eé]\s+tal|que\s+sean?|d[eé]jelo\s+en|m[aá]s\s+bien)(?![\p{L}])/iu
const NOT_THE_PRICE_RE = /\b(?:rent\w*|a\s+month|monthly|per\s+month|mortgage|tax(?:es)?|hoa|insurance|owe[ds]?|owing|payoff|payment|renta|al\s+mes|impuestos|hipoteca|deb(?:o|emos)|deuda)\b/i
const STILL_WANTS_RE = /\b(?:want|asking|quiero|pido)\b/i
// what the seller put into the house or gave for it once
const SPENT_RE = /\b(?:i|we|she|he|they)(?:'ve|\s+have|\s+had)?\s+(?:already\s+|just\s+|originally\s+)?(?:paid|bought|spent|put|invested|sunk)\b|^\W*(?:paid|bought|spent)\b|(?<![\p{L}])(?:pagu[eé]|pagamos\s+en|compr[eé]|compramos|gast[eé]|gastamos|invert[ií]|invertimos|me\s+cost[oó]|nos\s+cost[oó])(?![\p{L}])/iu
const RANGE_RE = /\b(?:between|somewhere|anywhere|range|low|mid|high)\b|(?<![\p{L}])(?:entre)(?![\p{L}])|(?<![\d.,])[0-9][0-9,.]*k?\s*(?:to|-|or|a|o)\s*\$?[0-9][0-9,.]*k?\s*(?:k|mil|thousand)?\W*$/iu
/** The price(s) a seller's message states: number[] ("I want 300" → [300000]). `asked` = we had just asked what they want: any amount is their answer. */
export function sellerPrices(body, { asked = false } = {}) {
  // "ando pidiendo 110": in the seller's mouth it is their own price
  const t = withoutPlainNumbers(oddZeros(body)).replace(/(?<![\p{L}])pidiendo(?![\p{L}])/giu, 'quiero')
  return sentencesOf(t).flatMap((s) => {
    if (NOT_THE_PRICE_RE.test(s) && !STILL_WANTS_RE.test(s)) return []
    const priced = asked || SELLER_PRICE_RE.test(s) || NUMBER_ONLY_RE.test(s) || RANGE_RE.test(s)
    return priced ? statedFigures(s, { priceTalk: () => true }).filter((f) => f.amount >= 10000 && !SPENT_RE.test(f.clause)).map((f) => f.amount) : []
  })
}
// "400.000.oo": letters typed for zeros
// "actually no I need 150": the "no" answers us, the figure stands
const LEADING_NO_RE = /(?<=^|[.,!]\s*)(?:(?:actually|oh|well|sorry|hmm|lol|but|pues)\W+)*(?:no+|nope|nah)\W+(?=(?:i|we|my|it|he|she|quiero|necesito|queremos|son|mi)(?![\p{L}]))/giu
const oddZeros = (body) => norm(body).replace(LEADING_NO_RE, '').replace(/(?<=[0-9][.,])[oO]{1,3}(?![\p{L}0-9])/gu, (z) => '0'.repeat(z.length)).replace(/(?<=[0-9]{1,3}[.,][0-9]{3})[.,]0{1,2}(?![0-9])/g, '')
// "tomorrow at 10", or "10 works" after we asked for a time: an hour, not 10,000
const HOUR_RE = /(?<![$\d.,:])\b(?:1[0-2]|[1-9])\b(?![\d.,:]*\d|\s*(?:k|mil|thousand|grand)\b)/giu
const CLOCK_RE = /(?<![$\d.,:])\b(?:1[0-2]|[1-9])[0-5][05]\b(?![\d.,:]*\d|\s*(?:k|mil|thousand|grand)\b)/giu
const ASKS_WHEN_RE = /\b(?:when|what\s+(?:time|day)|(?:good|best|better)\s+time|call|talk|chat|meet|free|available|come\s+by|stop\s+by)\b|(?<![\p{L}])(?:cu[aá]ndo|qu[eé]\s+(?:hora|d[ií]a)|llam\p{L}*|hablar|disponible)(?![\p{L}])/iu
const ASKS_HOUR_RE = /\b(?:what\s+time|(?:good|best|better)\s+time|time\s+works|call|talk|chat)\b|(?<![\p{L}])(?:qu[eé]\s+hora|llam\p{L}*|hablar)(?![\p{L}])/iu
const CALLS_AT_RE = /\b(?:call|text|talk|meet|come|stop|see)\b[^.?!]{0,25}\bat\s+[0-9]{1,2}\b(?!\s*[k0-9])/iu
const askedBefore = (all, i, re) => sentencesOf(norm(all.slice(0, i).reverse().find((x) => x?.direction === 'outbound')?.body)).some((x) => isQuestion(x) && re.test(x))
const clockAt = (all, i) => all[i]?.direction === 'inbound' && askedBefore(all, i, ASKS_HOUR_RE) && !NAMES_MONEY_RE.test(norm(all[i].body))
const NAMES_MONEY_RE = /\$|\b(?:price|offer|cash|sell|want|need|pay)\b|(?<![\p{L}])(?:precio|oferta|quiero|vend\p{L}*|pag\p{L}*)(?![\p{L}])/iu
const pricedElsewhere = (all, i) => new Set(all.filter((x, k) => k !== i && x?.direction === 'inbound').flatMap((x) => [...norm(x.body).matchAll(/([0-9]{2,3})\s?k\b|([0-9]{2,3}),000/giu)].map((y) => Number(y[1] ?? y[2]))))
const hoursHidden = (messages) => (messages || []).map((m, i, all) => {
  if (m?.direction !== 'inbound') return m
  const body = norm(m.body)
  const named = clockAt(all, i) ? pricedElsewhere(all, i) : null
  const hidden = named ? body.replace(CLOCK_RE, (x) => (named.has(Number(x)) ? x : `${HOLE}o'clock `)) : body
  return DAY_RE.test(body) || CALLS_AT_RE.test(body) || askedBefore(all, i, ASKS_WHEN_RE) ? { ...m, body: hidden.replace(HOUR_RE, `${HOLE}o'clock `) } : hidden === body ? m : { ...m, body: hidden }
})
const PLACE_RE = /\b(?:unit|apt|apartment|suite|lot|house|number|address)\b\.?\s*(?:is\s+|#\s*)?([0-9]{1,5})\b(?!\s*k\b|,[0-9])|(?<![\p{L}])(?:casa|apartamento|n[uú]mero|direcci[oó]n)\s+(?:es\s+(?:el\s+|la\s+)?|#\s*)?([0-9]{1,5})\b(?!\s*mil\b|,[0-9])/giu
/** Numbers the seller wrote that are an hour or a place: read back by us they are no price. */
function labelsOf(messages) {
  const hours = new Set(); const places = new Set()
  ;(messages || []).forEach((m, i, all) => {
    if (m?.direction !== 'inbound') return
    if (clockAt(all, i)) for (const x of norm(m.body).matchAll(CLOCK_RE)) hours.add(Number(x[0]))
    // "I'd need 45 days" -> "45 is no problem"
    const asks = sellerPrices(m.body)
    for (const x of norm(m.body).matchAll(/\b([0-9]{1,3})\s+(?:more\s+)?(?:days?|weeks?|months?|d[ií]as|semanas|meses)\b/giu)) if (!asks.includes(Number(x[1]) * 1000)) hours.add(Number(x[1]))
    for (const x of norm(m.body).matchAll(/(?<![$\d.,])(?:19|20)[0-9]{2}(?![\d,.]*\d|\s*k\b)/gu)) if (!asks.includes(Number(x[0]) * 1000) && !asks.includes(Number(x[0]))) hours.add(Number(x[0]))
    for (const a of streetAddresses(norm(m.body))) places.add(Number(a.number))
    for (const x of norm(m.body).matchAll(PLACE_RE)) places.add(Number(x[1] ?? x[2]))
  })
  return { hours, places }
}

// ── whose price is on the table (founder 2026-12-24: the right offer) ────────────────────────────────────────────────
// Read from the conversation, not from wording. Before we name a figure, the price is what the seller asks. After ours, ANY figure
// of theirs is their price unless it is an hour, a place, rent, debt, money already spent or ours repeated; more, a range or a
// refusal keeps THEIR price alive with or without an amount. Ours is agreed only when they say so.
const WANTS_MORE_RE = /\b(?:more|higher|extra|another|add|bump|raise|increase|up\s+(?:a|some|it|the|to|your)|come\s+up|go\s+up|double|triple|half\s*way|middle|split|sweeten|do\s+(?:a\s+(?:little|bit)\s+)?better|better\s+(?:offer|price|number)|counter|closer\s+to\s+my)\b|(?<![\p{L}])(?:m[aá]s|s[uú]b\p{L}*|agr[eé]g\p{L}*|p[oó]ng\p{L}*|mejor[eé]\p{L}*|aument\p{L}*|la\s+mitad|(?:parti|dividi)\p{L}*|doble)(?![\p{L}])/iu
const MORE_OF_ELSE_RE = /\b(?:more\s+(?:time|info\p{L}*|details?|questions?|about|days|weeks|months|pictures|photos|than\s+(?:happy|welcome|ready))|(?:any|no)\s?more|another\s+(?:day|time|house|property|question|number|phone|week|month|call)|once\s+more|add(?:ress|ed)|one\s+more\s+(?:thing|question))\b|(?<![\p{L}])(?:m[aá]s\s+(?:tiempo|tarde|informaci[oó]n|detalles|o\s+menos|d[ií]as)|nada\s+m[aá]s|adem[aá]s|lo\s+m[aá]s\s+que)(?![\p{L}])/giu
const HOLDS_RE = new RegExp([
  "\\b(?:my|the|full|asking)\\s+(?:asking\\s+|full\\s+|own\\s+)?(?:price|number|ask)\\b(?!\\s+(?:is\\s+)?(?:works|fine|good|ok))", "\\bwhat\\s+i(?:'m|\\s+am|\\s+was)?\\s+(?:want\\w*|ask\\w*|said|told|need\\w*)\\b", '\\b(?:already|just)\\s+(?:told|gave|said)\\b', "\\bnot\\s+(?:budging|moving|enough|even\\s+close|unless|worth\\s+it|for\\s+(?:that|less)|taking|accepting|giving\\s+it\\s+away|going\\s+(?:lower|below|under|down))\\b",
  "\\bwait(?:ing)?\\s+(?:for|until|till)\\b[^.?!]{0,20}\\b(?:better|more|higher)\\b", "\\b(?:too|very|way|super|that'?s|pretty|kinda|really|so)\\s+low\\b|\\blow\\s*ball\\w*", "\\b(?:can'?t|cannot|won'?t|wouldn'?t|couldn'?t|don'?t|not\\s+going\\s+to|not\\s+gonna)\\s+(?:\\p{L}+\\s+){0,2}?(?:do\\s+(?:it|that)|take|accept|go\\s+(?:that|lower|below|under|down|any)|sell|let\\s+it\\s+go|give\\s+it|come\\s+down|want\\s+to\\s+(?:sell|take))\\b", "\\b(?:less|lower|below|under)\\s+than\\b|\\bno\\s+(?:less|lower|way|thanks?|deal)\\b|\\bnothing\\s+(?:less|lower|under)\\b",
  '\\bwast(?:e|ing)\\b[^.?!]{0,12}\\btime\\b|\\bforget\\s+(?:it|about)\\b|\\bnever\\s*mind\\b|(?<![\\p{L}])(?:me\\s+l[ao]\\s+quedo|olv[ií]d[ae]\\p{L}*|perd\\p{L}+\\s+(?:el\\s+)?tiempo)(?![\\p{L}])', '\\b(?:pass(?:ing)?|insult\\w*|joke|joking|kidding|laugh\\w*|ridiculous|crazy|stick(?:ing)?|firm|holding|hold\\s+out|changed\\s+my\\s+mind|worth\\s+(?:way|a\\s+lot|much)|reject\\w*|decline\\w*|keep\\s+it|worth\\s+more)\\b', "\\bi(?:'d|\\s+would|'ll|\\s+will)?\\s+(?:still\\s+)?need\\s+(?:my|the|full|at\\s+least)\\b",
  '(?<![\\p{L}])(?:mi\\s+precio|lo\\s+que\\s+(?:le\\s+|les\\s+|te\\s+)?(?:ped[ií]|dije|quiero|pido|necesito)|(?:muy|tan|demasiado)\\s+(?:poco|baj[oa])|es\\s+poco|poquito|no\\s+(?:me\\s+|nos\\s+|la\\s+|lo\\s+|se\\s+la\\s+)*(?:alcanza|acepto|aceptamos|conviene|sirve|vendo|suelto|dejo|puedo\\s+(?:aceptar|bajar|vender|dejar)\\p{L}*|bajo|interesa|gusta|funciona)|por\\s+menos|ya\\s+le\\s+dije|(?:estoy|me\\s+mantengo)\\s+firme|ni\\s+(?:loc[oa]|de\\s+chiste)|cambi[eé]\\s+de\\s+(?:opini[oó]n|idea))(?![\\p{L}])',
].join('|'), 'iu')
const BARE_NO_RE = /^\W*(?:(?:oh|lol|lmao|(?:ha|ja){2,}h?|ja|actually|honestly|pues|ay|uh|hmm|hey|sorry|thanks|thank\s+you|well|um|dan)\W+)*(?:no+|nope|nah|naw|para\s+nada)\b(?!\s+(?:problem|worries|issue|doubt|rush|hay\s+problema))/iu
// they take our figure: a yes to it, or the next step of a sale at it
const TAKES_OURS_RE = /\b(?:deal|agreed?|accept(?:ed)?|i'?ll\s+take\s+(?:it|that|your)|take\s+(?:it|the|your)\s*(?:offer|deal)?|(?:can|could)\s+live\s+with\s+(?:that|it|this)|let'?s\s+(?:do|go|move|get|make)|sounds\s+(?:good|great|fair|right)|(?:that|it|this)(?:'ll|\s+will|\s+would)?\s+works?|works\s+(?:for|with)\s+(?:me|us)|i'?m\s+(?:in|good\s+with|ok(?:ay)?\s+with|fine\s+with)|(?:good|fine|ok|okay)\s+(?:with|by)\s+(?:me|that|us)|send\s+(?:me\s+|it|us\s+|over|the)|where\s+do\s+(?:i|we)\s+sign|(?:what'?s|whats|what\s+is)\s+(?:the\s+)?next|next\s+steps?|when\s+(?:can|could|would|do|will)\s+(?:you|we)\s+(?:sign|start)|ready\s+to\s+(?:sign|sell|go)|contract|paperwork)\b|[\w.+-]+@[\w-]+\.\w+|(?<![\p{L}])(?:trato|acept(?:o|amos)|de\s+acuerdo|est[aá]\s+(?:bien|bueno|perfecto)|me\s+parece\s+(?:bien|justo|perfecto)|es\s+justo|me\s+(?:sirve|funciona|conviene)|(?:d[oó]nde|cu[aá]ndo)\s+(?:firm|cierr|cerr)\p{L}*|h[aá]g[aá]moslo|m[aá]nd\p{L}*|env[ií]\p{L}*|contrato|papeles|suena\s+bien|vamos\s+a\s+hacerlo|qu[eé]\s+sigue)(?![\p{L}])/iu
const SAYS_YES_RE = /^\s*(?:👍|👌|🤝|✅)|^\W*(?:(?:oh|well|hey|hmm|um|(?:i\s+)?(?:guess|suppose)(?:\s+so)?|(?:that|it)'?s|that\s+is|that\s+would\s+be)\W+)*(?:yes|yeah|yep|yup|ya|ok|okay|k|sure|fine|alright|all\s+right|cool|great|perfect|good|absolutely|definitely|done|s[ií]|claro|bueno|va|dale|[oó]rale|[aá]ndale|perfecto|listo)(?![\p{L}])/iu
const TAKES_YOUR_OFFER_RE = /\b(?:take|accept|go\s+with|good\s+with|fine\s+with|ok(?:ay)?\s+with|do|works?)\b[^.?!]{0,12}\byour\s+(?:offer|price|number)\b|(?<![\p{L}])acept\p{L}*\s+su\s+(?:oferta|precio)(?![\p{L}])/iu
// "90 plus closing costs", "90 and you pay the movers": our figure with something on top is a new price of theirs
const ON_TOP_OF_OURS_RE = /\b(?:plus|on\s+top|net\s+to|and\s+you\s+(?:pay|cover|handle|let)|if\s+you\s+(?:pay|cover|throw|add|let)|you\s+(?:pay|cover)\s+(?:the|all|my))\b|(?<![\p{L}])(?:m[aá]s\s+(?:los|el|la)|y\s+(?:usted\s+|ustedes\s+)?(?:pag|cubr)\p{L}*|si\s+(?:pag|cubr)\p{L}*|libres?)(?![\p{L}])/iu
const ASKS_PRICE_RE = /\b(?:how\s+much|what\s+(?:would|do|did|are|were|will)\s+you\s+(?:\p{L}+\s+){0,3}?(?:want|need|asking|ask|like|get|take|hoping|looking|thinking)|(?:what|which)\b[^?]{0,25}\b(?:price|number|figure|amount)|(?:have|got|had)\s+(?:a|any)\s+(?:price|number|figure)|price\s+in\s+mind|need\s+to\s+(?:get|walk))\b|(?<![\p{L}])(?:cu[aá]nto\s+(?:quier|pid|necesit|est[aá]\s+pidiendo|le\s+gustar|busc)\p{L}*|qu[eé]\s+precio|(?:tiene|alg[uú]n)\s+(?:un\s+)?precio)(?![\p{L}])/iu
const uniq = (a) => [...new Set(a)]
/** Amounts in a seller's message sent after our figure: { prices, extra } — extra = money asked on top or an amount too small to be a price. */
const WOULD_TAKE_RE = /\b(?:i|we)(?:'?ll|'?d|\s+will|\s+would|\s+could|\s+can)\s+(?:take|accept|settle\s+for|let\s+it\s+go\s+for|sell\s+(?:it\s+)?for)\s+[$~]?[0-9][^.?!;]{0,12}/iu
const YES_LATER_RE = /\b(?:let\s+me|ask(?:ing)?|think|talk|check|but|though|not\s+sure|get\s+back|maybe)\b|(?<![\p{L}])(?:pero|d[eé]je\p{L}*|pens\p{L}*|habl\p{L}*|consult\p{L}*)(?![\p{L}])/iu
/** "ok" / "yes, how soon?" take our price; "ok who pays the taxes?" and "ok let me ask my brother" do not. */
const saysYes = (talk) => !YES_LATER_RE.test(talk) && sentencesOf(talk).some((x) => (isQuestion(x) ? /^\W*(?:yes|yeah|yep|yup|sure|s[ií]|absolutely|definitely)\s*,/iu.test(x) : SAYS_YES_RE.test(x)))
function figuresAfterOurs(body, ours) {
  const prices = []; let extra = false
  for (const f of readFigures(oddZeros(body), { priceTalk: () => true })) {
    if (f.deposit || (NOT_THE_PRICE_RE.test(f.clause) && !STILL_WANTS_RE.test(f.clause)) || SPENT_RE.test(f.clause)) continue
    if (ours.includes(f.amount)) { prices.push(f.amount); continue }
    const step = /^\s*(?:more|higher|extra|on\s+top|m[aá]s|over)\b/iu.test(f.after) || /(?<![\p{L}])(?:another|add|extra|plus|agr[eé]g\p{L}*|p[oó]ng\p{L}*)\s+(?:me\s+)?(?:\p{L}+\s+)?[$~]?$/iu.test(f.before)
    if (step || f.amount < Math.min(...ours) / 2) { if (f.explicit || step || f.raw >= 5) extra = extra || !(OTHER_MONEY_BEFORE_RE.test(f.before) || OTHER_MONEY_AFTER_RE.test(f.after)); continue }
    prices.push(f.amount)
  }
  return { prices: uniq(prices), extra }
}
/**
 * Whose price is on the table after the last message.
 * @returns {{ side: null|'ours'|'theirs', amount: number|null, agreed: boolean, ours: number[], ask: number|null, at: number }}
 *   side 'theirs' with amount null = a range, a relative counter or a refusal without a figure; agreed = they took ours;
 *   ours = the figure(s) we last stated; ask = their last single price; at = the message that put it there
 */
export function priceState(messages, { priceMessageIds = [], property = null } = {}) {
  const thread = hoursHidden(messages)
  const st = { side: null, amount: null, agreed: false, ours: [], ask: null, at: -1 }
  const theirs = (i, amount) => { st.side = 'theirs'; st.amount = amount; st.agreed = false; st.at = i; if (amount != null) st.ask = amount }
  thread.forEach((m, i) => {
    if (m?.direction === 'outbound') {
      if (!/[0-9]|\p{L}{3,}/u.test(String(m.body || ''))) return
      const said = uniq(statedFigures(m.body, { property, messages: thread.slice(0, i) }).filter((f) => !f.deposit && !f.net && f.amount >= 10000).map((f) => f.amount))
      if (!said.length) return
      // we named their own price: both sides said it
      st.agreed = st.side === 'theirs' && said.length === 1 && said[0] === st.amount
      st.side = 'ours'; st.ours = said; st.at = i
      return
    }
    if (m?.direction !== 'inbound') return
    const body = norm(m.body)
    const last = thread.slice(0, i).reverse().find((x) => x?.direction === 'outbound')
    if (!st.ours.length) {
      const said = uniq(sellerPrices(body, { asked: sentencesOf(norm(last?.body)).some((x) => isQuestion(x) && ASKS_PRICE_RE.test(x)) }))
      // "I was at 140, I could do 125": the one they had already named is behind them
      const left = said.length > 1 ? said.filter((n) => n !== st.ask) : said
      // "the agent said 130 but I'll take 110"
      const settle = left.length > 1 ? sellerPrices(body.match(WOULD_TAKE_RE)?.[0] || '', { asked: true }) : []
      const now = settle.length === 1 ? settle : left
      if (now.length) theirs(i, now.length === 1 ? now[0] : null)
      else if (priceMessageIds.includes(m.id)) theirs(i, null)
      return
    }
    const { prices, extra } = figuresAfterOurs(body, st.ours)
    const others = prices.filter((n) => !st.ours.includes(n))
    const now = others.length > 1 ? others.filter((n) => n !== st.ask) : others
    if (now.length) return theirs(i, now.length === 1 ? now[0] : null)
    const talk = body.replace(MORE_OF_ELSE_RE, ' ')
    if (extra || (prices.length && ON_TOP_OF_OURS_RE.test(talk))) return theirs(i, null)
    const holds = HOLDS_RE.test(talk.replace(NOT_A_NEGATION_RE, ' '))
    const answersOurs = st.side === 'ours' && last && thread.indexOf(last) === st.at
    if (TAKES_YOUR_OFFER_RE.test(talk) && !holds) { st.side = 'ours'; st.agreed = true; return }
    if (holds || (answersOurs && BARE_NO_RE.test(talk))) return theirs(i, st.ask)
    if (prices.length) { st.side = 'ours'; st.agreed = !isQuestion(body); return }
    if (st.side !== 'ours') return
    if (WANTS_MORE_RE.test(talk) && !st.agreed) return theirs(i, null)
    if (TAKES_OURS_RE.test(talk) || (answersOurs && saysYes(talk))) st.agreed = true
  })
  return st
}

/** The seller asked for the contract: "sending it now" answers with one. */
const ABOUT_A_DEAL_RE = /\b(?:price|offer|cash|sell(?:ing)?|sale|deal|buy|contract|paper\s*work|sign|agreement|how\s+much|number|interested|money|pay|house|property|take\s+it|yours)\b|(?<![\p{L}])(?:precio|oferta|vend\p{L}*|trato|compr\p{L}*|contrato|papeles|firm\p{L}*|cu[aá]nto|casa|dinero|pag\p{L}*)(?![\p{L}])/iu
const WOULD_SEND_RE = /\b(?:i|we)(?:'d|\s+would)\s+(?:send|e-?mail|need|get)\b/i
const DOES_THAT_RE = /\b(?:i|we)(?:'ll|\s+can|\s+will)\s+do\s+(?:that|it)\b/i
const WANTS_PAPER_RE = new RegExp(`(?<![\\p{L}])${PAPER}(?![\\p{L}])`, 'iu')
const SENDS_IT_RE = /\b(?:send(?:ing)?|e-?mail(?:ing)?|get(?:ting)?)\s+(?:it|that|them|one|you\s+one)\b|\bon\s+(?:its|it'?s|the)\s+way\b|\bcoming\s+(?:right\s+)?(?:up|over|your\s+way)\b|^\W*(?:(?:sure|ok|okay|yes|absolutely|of\s+course)\W+)*will\s+do\b|(?<![\p{L}])(?:se\s+l[oa]s?|l[oa]s?)\s+(?:mand|env[ií])\p{L}*|(?<![\p{L}])va\s+en\s+camino(?![\p{L}])/iu
const SAYS_CONTRACT_RE = new RegExp(`(?<![\\p{L}])(?:${PAPER}|under\\s+contract|sign(?:ed|ing)?|firm(?:ar|amos))(?![\\p{L}])`, 'iu')
// "Ok." / "Alright." only notes a price; with nothing else to say, or a next step behind it, it takes a counter
const WEAK_YES_RE = /^\W*(?:ok|okay|alright|all\s+right|est[aá]\s+bien|bueno|well|oh)\W*$/iu
/**
 * What the text commits us to on the price: by name ("we accept your price"), by answering the price on the table ("deal"), or by going to a contract.
 * @returns {{ kind: null|'their_price'|'on_the_table'|'to_paper', amount: number|null, agreed: boolean }}
 *   amount = the ONE price it would bind (theirs, or ours when that is what is on the table), null when there is no single one;
 *   agreed = the seller already took our own stated price, so the text needs no new authority. The gateway and the validator both read it here.
 */
export function priceCommitment(text, { messages = [], priceMessageIds = [], property = null } = {}) {
  const t = norm(text)
  const st = priceState(messages, { priceMessageIds, property })
  const thread = hoursHidden(messages)
  const mine = st.side === 'ours'
  const none = { kind: null, amount: null, agreed: false }
  const theirPrice = { kind: 'their_price', amount: st.side === 'theirs' ? st.amount : st.ask, agreed: false }
  const allowed = (question, clause) => !question || WHAT_IF_RE.test(clause)
  if (NAME_YOUR_PRICE_RE.test(t)) return { ...theirPrice, amount: null }
  if (someClause(t, (c, { question, unsure }) => allowed(question, c) && affirms(c.replace(AGREE_ON_ONE_RE, ' '), NAMES_THEIR_PRICE_RE, { unsure }))) return theirPrice
  const lastOut = thread.map((m) => m.direction).lastIndexOf('outbound')
  const burstAt = thread[thread.length - 1]?.direction === 'inbound' ? lastOut + 1 : 0
  const burst = thread.slice(burstAt).filter((m) => m.direction === 'inbound')
  const said = burst.map((m) => norm(m.body))
  const theirBuyer = sentencesOf(t).some((x) => THEIR_BUYER_RE.test(x))
  const waits = WAITS_RE.test(t) || SAMPLE_RE.test(t)
  const sendsIt = said.some((x) => WANTS_PAPER_RE.test(x)) && someClause(t, (c, { question, unsure }) => !question && affirms(c, SENDS_IT_RE, { unsure }))
  const paper = !waits && (sendsIt || someClause(t, (c, { unsure }) => affirms(c.replace(THEIR_MOVE_RE, ' '), TO_PAPER_RE, { unsure: unsure && !THEIR_MOVE_RE.test(c) })))
  const toPaper = (amount, agreed = false) => ({ kind: 'to_paper', amount, agreed })
  // no price anywhere: only a contract commits us, and there is nothing for it to say
  const closes = () => !theirBuyer && someClause(t, (c, { question, unsure }) => !question && affirms(c, CLOSES_THE_DEAL_RE, { unsure }))
  // With no price anywhere a "deal" has nothing to stand on, unless it answers something else they said ("text me in January", "can you
  // email me?") or a time we asked about.
  if (st.side === null) {
    const aboutElse = [ASKS_WHEN_RE, DAY_RE].some((re) => askedBefore(thread, thread.length, re)) || DAY_RE.test(t)
      || (said.length > 0 && !/\$|[0-9]\s?k\b|[0-9]{2,},?000|(?<![\p{L}])mil(?![\p{L}])/iu.test(t) && said.every((x) => !ABOUT_A_DEAL_RE.test(x) && wordsOf(x).length > 2))
    if (paper && (sendsIt || SAYS_CONTRACT_RE.test(t)) && !WOULD_SEND_RE.test(t)) return toPaper(null)
    return !aboutElse && closes() && !DOES_THAT_RE.test(t) ? { kind: 'on_the_table', amount: null, agreed: false } : none
  }
  const table = (amount, agreed = false) => ({ kind: 'on_the_table', amount, agreed })
  if (mine) {
    const ours = st.ours.length === 1 ? st.ours[0] : null
    if (paper && (st.agreed || sendsIt)) return toPaper(ours, st.agreed)
    // they have not taken our price: a contract now would carry theirs
    if (paper && SAYS_CONTRACT_RE.test(t)) return toPaper(said.length ? st.ask : ours)
    if (st.agreed) return closes() ? table(ours, true) : none
    // they answered our number with neither a yes nor a question: a "deal" from us now is on their terms, not ours
    const answered = said.length > 0 && !said.some((x) => ASKS_FOR_RE.test(x) || DAY_RE.test(x))
    return answered && !theirBuyer && someClause(t, (c, { question, unsure }) => !question && [CLOSES_THE_DEAL_RE, AGREES_RE].some((re) => affirms(c, re, { unsure }))) ? table(st.ask) : none
  }
  // the seller's price
  if (closes()) return table(st.amount)
  if (!TAKEN_BACK_RE.test(t) && someClause(t, (c, { question, unsure }) => !question && affirms(c, PRICE_IS_FINE_RE, { unsure }))) return table(st.amount)
  // the price stays on the table until a figure of ours follows it, whichever message carried it. What changes with later
  // messages is what a plain "that works" / "perfect" answers: the price, the seller's question or their news about the house.
  const justPriced = thread[thread.length - 1]?.direction === 'inbound' ? st.at >= burstAt : st.at >= thread.map((m) => m.direction).lastIndexOf('inbound')
  const pressed = said.some((x) => PRESSES_RE.test(x) && !NOT_ASKING_US_RE.test(x))
  const asksSomethingElse = !justPriced && !pressed && said.some((x) => ASKS_FOR_RE.test(x) || DAY_RE.test(x))
  // "300k. You can see it Tuesday" / "Yes that works, see you Tuesday": the yes answers the visit
  const aboutVisit = said.some((x) => DAY_RE.test(x))
  const answersVisit = (c) => WHEN_RE.test(c) || (aboutVisit && DAY_RE.test(t))
  if ((justPriced || pressed) && ONLY_SOUNDS_GOOD_RE.test(t)) return table(st.amount)
  const setsATalk = !justPriced && !pressed && !paper && sentencesOf(t).some((x) => isQuestion(x) && ASKS_WHEN_RE.test(x) && !NEXT_STEP_RE.test(x))
  if (!asksSomethingElse && !setsATalk && someClause(t, (c, { question, unsure }) => !question && !answersVisit(c) && !WAITS_RE.test(c) && affirms(c, AGREES_RE, { unsure }))) return table(st.amount)
  const clauses = sentencesOf(t).flatMap((sentence) => readClauses(sentence))
  if (paper) return toPaper(st.amount)
  const nextStep = (x) => NEXT_STEP_RE.test(x.clause) && !DISCOVERS_RE.test(x.clause) && !negated(x.clause)
  if (!waits) {
    const yes = justPriced || pressed ? clauses.findIndex((x) => !x.question && (POSITIVE_RE.test(x.clause) || ((pressed || st.ours.length) && BARE_YES_RE.test(x.clause))) && !answersVisit(x.clause)) : -1
    if (yes >= 0 && clauses.slice(yes + 1).some(nextStep)) return table(st.amount)
  }
  const asksUs = burst.some((m) => sentencesOf(norm(m.body)).some((x) => (isQuestion(x) || ASKS_US_START_RE.test(x)) && sellerPrices(x).length > 0 && ASKS_US_TO_PAY_RE.test(x) && !NOT_ASKING_US_RE.test(x)))
  const countered = justPriced && st.ours.length > 0
  if ((pressed || asksUs || countered) && clauses.length && !clauses[0].question && BARE_YES_RE.test(clauses[0].clause) && !DEFERS_RE.test(t) && !negated(t)
    && (pressed || asksUs || !WEAK_YES_RE.test(clauses[0].clause) || clauses.length === 1)) return table(st.amount)
  return none
}

// ── terms ────────────────────────────────────────────────────────────────────────────────────────────────────────────
const US = "(?:\\b(?:i|we)(?:'ll|'d|'re|'ve)?\\b|\\bour\\b|(?<![\\p{L}])(?:podemos|puedo|nosotros|nuestr[oa]|le\\s+(?:damos|doy|pagamos|cubrimos)|cubrimos|pagamos|cubro|pago|ofrecemos|ofrezco|asumimos|damos|hacemos|(?:nos|me)\\s+(?:encargamos|encargo|hacemos\\s+cargo))(?![\\p{L}]))"
const ourTerm = (rest) => new RegExp(`(?:${US}[^.?!]{0,60}?|(?=(?<![\\p{L}])(?:cubrimos|pagamos|cubro|pago|asumimos)(?![\\p{L}])))${rest}`, 'iu')
const MOVING_RE = /(?<![\p{L}])(?:cover|covering|pay|paying|paid|handle|help(?:\s+you)?\s+with|take\s+care\s+of|reimburse|cubrimos|cubrir|pagamos|pagar|cubro|pago)(?![\p{L}])[^.?!]{0,50}?(?<![\p{L}])(?:moving\s+(?:costs?|expenses?|truck|company|fees?)|relocation|movers|(?:your|the)\s+move|mudanza)(?![\p{L}])/iu
const RENT_RE = ourTerm("(?<![\\p{L}])(?:pay|cover|take\\s+care\\s+of|handle|pagamos|pago|cubrimos|cubro|pagar|cubrir)(?:le)?(?![\\p{L}])[^.?!]{0,20}?(?<![\\p{L}])(?:your\\s+(?:\\p{L}+\\s+){0,3}rent|su\\s+(?:\\p{L}+\\s+(?:mes\\s+)?(?:de\\s+)?)?renta)(?![\\p{L}])")
const DEBT_RE = ourTerm("(?<![\\p{L}])(?:pay(?:ing)?(?:\\s+off)?|cover|clear|take\\s+over|take\\s+care\\s+of|handle|assume|catch\\s+up|encargamos\\s+de|encargo\\s+de|cargo\\s+de|pagar|pagamos|cubrir|cubrimos|liquidar|asumir|asumimos)(?![\\p{L}])[^.?!]{0,20}?(?<![\\p{L}])(?:mortgage|loan|liens?|back\\s+taxes|property\\s+taxes|taxes|debts?|payments|hipoteca|deudas?|impuestos)(?![\\p{L}])")
const AT_CLOSING_RE = /\b(?:at\s+closing|from\s+the\s+(?:proceeds|sale)|title\s+company|al\s+cierre)\b/i
const ON_TOP_RE = /\b(?:cash|money)\s+on\s+top\b|\b(?:signing|cash)\s+bonus\b|\bextra\s+cash\b/i
const STAY_FREE_RE = /\b(?:you(?:'d|'ll|\s+(?:can|could|may|will|get\s+to))|let\s+you)\s+(?:stay|live|remain)\b[^.?!]{0,40}\b(?:free|no\s+rent|without\s+(?:paying\s+)?rent)\b|(?<![\p{L}])(?:quedarse|vivir)(?![\p{L}])[^.?!]{0,40}(?<![\p{L}])(?:gratis|sin\s+(?:pagar\s+)?renta)(?![\p{L}])/iu
const CLOSING_COSTS_RE = ourTerm("(?<![\\p{L}])(?:cover|pay|take\\s+care\\s+of|handle|cubrimos|cubrir|pagamos|pagar)(?![\\p{L}])[^.?!]{0,30}?(?<![\\p{L}])(?:closing\\s+costs?|title\\s+fees?|(?:gastos|costos)\\s+de\\s+cierre)(?![\\p{L}])")
const FINANCING_RE = ourTerm("(?<![\\p{L}])(?:(?:seller|owner)[-\\s](?:financ\\p{L}*|carry|carried)|subject[-\\s]to\\s+(?:your|the)|novation|lease[-\\s](?:option|purchase)|rent[-\\s]to[-\\s]own|monthly\\s+payments|payments\\s+over|financiamiento\\s+del\\s+(?:vendedor|due[ñn]o)|pagos\\s+mensuales)(?![\\p{L}])")
const DEPOSIT_RE = ourTerm("(?<![\\p{L}])(?:earnest(?:\\s+money)?|(?<!security\\s)deposit(?!\\s+(?:slip|account))|emd|dep[oó]sito|arras)(?![\\p{L}])")
const VALUE_RE = /(?<![\p{L}])(?:top\s+dollar|(?:the\s+)?(?:highest|best|top)\s+(?:price|offer)|full\s+(?:market\s+)?value|more\s+than\s+(?:anyone|anybody)|(?:el\s+)?mejor\s+precio|m[aá]s\s+que\s+nadie)(?![\p{L}])/iu
// "my best offer", "the best offer I can" promise nothing about anybody else's
const OUR_BEST_BEFORE_RE = /(?<![\p{L}])(?:my|our|mi|nuestr[oa]|your)\s+(?:very\s+)?$/iu
const OUR_BEST_AFTER_RE = /^\s+(?:(?:that\s+)?(?:i|we)(?:'m|'re|\s+(?:can|could|am|are|have))\b|possible|posible|que\s+(?:puedo|podemos|pueda|podamos)|on\s+(?:my|our)\s+end)/iu
const VALUE_PROMISED_RE = /\b(?:promise|guarantee|(?:i|we)(?:'ll|\s+will|\s+can|\s+could|\s+always)?\s+(?:pay|give|get|offer|beat)|you(?:'ll|\s+will)\s+(?:get|be\s+paid|receive))\b|(?<![\p{L}])(?:pagamos|le\s+(?:damos|doy|ofrecemos)|ofrecemos|prometo|garantiz\p{L}*)(?![\p{L}])/iu
/** Terms the text offers that no authority covers (`minted` = an exact decision whose own terms are checked elsewhere): reasons[]. */
export function unauthorizedTerms(text, { minted = false, practices = [] } = {}) {
  const t = norm(text)
  const r = new Set()
  someClause(t, (c, { sentence, question }) => {
    const says = (re) => { const m = re.exec(c); return Boolean(m) && !negated(c.slice(0, m.index + m[0].length).replace(/\bno\s+(?:fees|closing\s+costs|commissions?)\b/gi, ' ')) && !IF_BEFORE_RE.test(c.slice(0, m.index)) }
    if (says(MOVING_RE) && !/\byou\s+(?:pay|cover|paid)\b/i.test(c)) r.add('terms:moving_costs_not_authorized')
    if (says(RENT_RE)) r.add('terms:extra_not_authorized')
    if (says(DEBT_RE) && !AT_CLOSING_RE.test(sentence)) r.add('terms:debt_payoff_not_authorized')
    if (says(ON_TOP_RE) || says(STAY_FREE_RE)) r.add('terms:extra_not_authorized')
    const best = VALUE_RE.exec(c)
    const ownBest = best && (OUR_BEST_BEFORE_RE.test(c.slice(0, best.index)) || OUR_BEST_AFTER_RE.test(c.slice(best.index + best[0].length)))
    if (says(VALUE_RE) && !ownBest && VALUE_PROMISED_RE.test(c) && !question) r.add('terms:value_promise_not_authorized')
    if (!minted) {
      if (says(CLOSING_COSTS_RE) && !practices.includes('no_fees')) r.add('terms:closing_costs_not_authorized')
      if (says(FINANCING_RE)) r.add('terms:structure_not_authorized')
      if (says(DEPOSIT_RE) && !question) r.add('terms:earnest_money_not_authorized')
    }
    return false
  })
  return [...r]
}
/** Binding language (a guarantee, a binding commitment) the text affirms; "I can't guarantee", "nothing binding" are not. */
export function affirmsBinding(text, bindingRe) {
  return someClause(norm(text), (c, { question }) => { const m = bindingRe.exec(c); return Boolean(m) && !negated(c.slice(0, m.index)) && (!question || /\b(?:i|we|our)\b/i.test(c)) })
}
