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
const CLAUSE_SPLIT_RE = /[;:]+|,(?![0-9]{3})|\s-\s|\b(?:but|however|though|although|because|so)\b|(?<![\p{L}])(?:pero|aunque|porque)(?![\p{L}])|\b(?:and|then)\b(?=\s+(?:i|we)\b)|\by\b(?=\s+(?:le|les|lo|la|se)\b)/iu
const clausesOf = (s) => s.split(CLAUSE_SPLIT_RE).map((c) => String(c || '').trim()).filter(Boolean)

// ── declining and unsure ─────────────────────────────────────────────────────────────────────────────────────────────
const NOT_A_NEGATION_RE = /\b(?:no|not\s+an?)\s+(?:problem|worries|issue|doubt)\b|\b(?:isn'?t|won'?t\s+be)\s+an?\s+(?:problem|issue)\b|\bwhy\s+not\b|\bcan'?t\s+wait\b|\bnot\s+only\b|\bsin\s+(?:duda|problema)s?\b/gi
const NEGATED_RE = /(?<![\p{L}'])(?:can'?t|cannot|won'?t|don'?t|doesn'?t|didn'?t|couldn'?t|wouldn'?t|shouldn'?t|isn'?t|aren'?t|wasn'?t|ain'?t|not|never|unable|neither|nor|without|no|nothing|none|wish|hard\s+to|tough\s+to|ni|nunca|sin|tampoco|nada|imposible)(?![\p{L}'])/iu
const UNSURE_SENTENCE_RE = /\b(?:don'?t\s+think|not\s+(?:so\s+)?(?:sure|certain)|unsure|doubt)\b|(?<![\p{L}])no\s+(?:creo|estoy\s+segur[oa])(?![\p{L}])/iu
const UNSURE_CLAUSE_RE = /\b(?:check|see|know|confirm|ask|find\s+out|figure\s+out|verify|wondering|determine|tell\s+you)\b[^.?!]{0,20}?\b(?:if|whether|what|how)\b|\blet\s+me\s+see\b|\bwhether\b|\b(?:maybe|might|possibly|perhaps)\b|(?<![\p{L}])(?:a\s+ver|ver|revisar|checar|saber|preguntar)\s+si(?![\p{L}])|(?<![\p{L}])(?:quiz[aá]s?|tal\s+vez)(?![\p{L}])/iu
const IF_BEFORE_RE = /(?<![\p{L}])(?:if|si|unless|until|before|once|when|cuando)\s+(?:\S+\s+){0,2}$/iu
const negated = (prefix) => NEGATED_RE.test(prefix.replace(NOT_A_NEGATION_RE, ' '))
const WHAT_IF_RE = /\b(?:what\s+if|how\s+about\s+if|how\s+about)\s+(?:i|we)\b|(?<![\p{L}])qu[eé]\s+tal\s+si(?![\p{L}])/iu
/** Every clause of the text with what stands before it in its sentence: fn(clause, { sentence, question, unsure }) */
function someClause(t, fn) {
  return sentencesOf(t).some((sentence) => {
    let unsure = false
    return clausesOf(sentence).some((clause) => {
      const hit = fn(clause, { sentence, question: isQuestion(sentence), unsure })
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
  // 90.000 (Spanish thousands) is 90,000
  t = t.replace(/(?<![\d.,])([0-9]{1,3}(?:\.[0-9]{3})+)(?![\d.])/g, (x) => x.replace(/\./g, ','))
  t = t.replace(/(?<=\b(?:in|near|around|en)\s(?:[0-9]{5}(?:\s*,)?(?:\s+(?:and|or|y|o))?\s+)*)[0-9]{5}\b(?<!00)/gi, HOLE)
  for (const re of NUMBER_STRIPS) t = t.replace(re, HOLE)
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
const NUMBER_ONLY_RE = /^\W*(?:(?:say|maybe|ok(?:ay)?|so|then|like|about)\W+)*[$~]?[0-9][0-9,]*\W*(?:cash|total|even|flat|today|now)?\W*$/i
const WE_SAY_RE = /\b(?:i|we|me|us|our|my|let's)\b|(?<![\p{L}])(?:nos|nosotros|nuestr[oa]|mi|le|les)(?![\p{L}])/iu
const FOR_IT_RE = /^\s*(?:for\s+(?:it|the\s+(?:house|home|property|place)|your)|on\s+it|(?:all\s+)?cash|por\s+(?:la|su|ella|ello)|en\s+efectivo)(?![\p{L}])/iu
// the figure is what is agreed on: "300 works", "OK, 300 it is", "would 90 work?"
const AGREED_FIGURE_RE = /^\s*(?:works|it\s+is|(?:is\s+|isn't\s+|is\s+not\s+)(?:no|an?|not\s+an?)\s+(?:problem|issue)|is\s+(?:fine|good|ok|okay|doable|fair|great)|sounds\s+(?:good|fair|great)|est[aá]\s+bien|funciona|me\s+parece)(?![\p{L}])/iu
const WORKS_QUESTION_RE = /\b(?:would|will|does|could)\s+$/i
const COMPARES_RE = /(?<![\p{L}])(?:more|higher|over|above|past|beyond|less|than|better|unless|until|except|m[aá]s|menos|arriba|sino|only)(?![\p{L}])/iu
const SCHEDULING_RE = /\b(?:call|text|email|message|reach|ping|talk|meet|get\s+back|follow\s+up|see\s+you)\b/i
const TIME_RANGE_RE = /\bat\s+(?:1[0-2]|[1-9])\s*(?:or|to|and|-)\s*(?:1[0-2]|[1-9])\b(?!\s?(?:k|grand|thousand|hundred|mil)\b|[.,]?[0-9])/gi
const FIGURES_WORDED_RE = /\b(?:four|five|six|seven|eight|low|mid|high)[\s-]+figures?\b/i
/**
 * The figures of ours the text states: [{ amount, raw, explicit }]. An explicit figure ($, k, a written thousand, 120,000, six
 * digits) always counts; a bare one ("90", "2050") only beside offer / price / buying words, and never where it is declined.
 * @param {string} text
 * @param {{ property?: object|null, priceTalk?: (sentence: string) => boolean }} [o]
 */
export function statedFigures(text, { property = null, priceTalk = () => false } = {}) {
  const t = withoutPlainNumbers(text, { property })
  const out = []
  if (FIGURES_WORDED_RE.test(norm(text)) && !NEGATED_RE.test(norm(text).slice(0, norm(text).search(FIGURES_WORDED_RE)))) out.push({ amount: null, raw: null, explicit: false })
  for (const said of sentencesOf(t)) {
    const sentence = SCHEDULING_RE.test(said) ? said.replace(TIME_RANGE_RE, ' _ ') : said
    const talk = priceTalk(sentence)
    const proposes = PROPOSES_RE.test(sentence)
    let timeUsed = !SCHEDULING_RE.test(sentence)
    let from = 0
    for (const clause of clausesOf(sentence)) {
      const at = Math.max(0, sentence.indexOf(clause, from)); from = at + clause.length
      for (const m of clause.matchAll(FIGURE_RE)) {
        const digits = m[2].replace(/,+$/, '')
        const n = n0(digits)
        if (!(n > 0)) continue
        const explicit = Boolean(m[1] || m[3] || m[4]) || /,[0-9]{3}/.test(digits) || digits.replace(/\D/g, '').length >= 6
        const amount = Math.round(m[3] ? n * 1e3 : m[4] ? n * 1e6 : explicit || n >= 1000 ? n : n * 1e3)
        if (explicit) { out.push({ amount, raw: n, explicit: true }); continue }
        const before = clause.slice(0, m.index); const after = clause.slice(m.index + m[0].length)
        const forIt = FOR_IT_RE.test(after)
        if (!timeUsed && n <= 12 && /\bat\s*$/i.test(before) && !/\bbe\s+at\s*$/i.test(before)) { timeUsed = true; continue }
        const agreed = AGREED_FIGURE_RE.test(after) || (WORKS_QUESTION_RE.test(before) && /^\s*work\b/i.test(after))
        const alone = NUMBER_ONLY_RE.test(sentence) ? n >= 20 || !isQuestion(sentence) : n >= 20 && !isQuestion(sentence) && (NUMBER_ONLY_RE.test(clause) || WE_SAY_RE.test(sentence))
        const counts = talk || (n > 12 && (proposes || alone || forIt || agreed)) || (forIt && proposes)
        if (!counts) continue
        const neg = before.replace(NOT_A_NEGATION_RE, ' ')
        const nm = NEGATED_RE.exec(neg)
        if (nm && !COMPARES_RE.test(neg.slice(nm.index)) && !AGREED_FIGURE_RE.test(after)) continue
        out.push({ amount, raw: n, explicit: false })
      }
    }
  }
  return out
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
  "\\b(?:i|we)\\b[^.?!]{0,20}?\\b(?:beat|match|top)\\s+(?:any|every|all|the|your)\\b[^.?!]{0,20}?\\b(?:offers?|price|bids?)\\b",
  `(?<!\\b(?:is|does|was|if)\\s)\\b(?:your|that)\\s+(?:asking\\s+)?(?:price|asking)(?:'s|\\s+is|\\s+sounds|\\s+looks|\\s+seems)?\\s+(?:totally\\s+|perfectly\\s+|very\\s+|just\\s+)?(?:works|fine|good|great|fair|ok|okay|reasonable|doable|perfect|acceptable|right)\\b`,
  // Spanish
  "(?<![\\p{L}])(?:acept(?:o|amos|ar\\p{L}*)|pag(?:o|amos|ar\\p{L}*)|doy|damos|dar(?:le|íamos|iamos|ía|ia)?|iguala(?:mos|r\\p{L}*)|mejora(?:mos|r\\p{L}*)|supera(?:mos|r\\p{L}*)|compr(?:o|amos|ar\\p{L}*)|ofre(?:zco|cemos|cer\\p{L}*))(?![\\p{L}])[^.?!]{0,30}?(?:lo\\s+que\\s+(?:nos\\s+|me\\s+|usted\\s+)?(?:pid|pida|quier|quiera)\\p{L}*|(?:su|tu|el)\\s+precio|su\\s+(?:oferta|cantidad)|cualquier\\s+(?:otra\\s+)?oferta)",
  "(?<![\\p{L}])(?:su|ese|el)\\s+precio\\s+(?:me\\s+|nos\\s+)?(?:est[aá]|es|parece|funciona|sirve)\\s*(?:muy\\s+)?(?:bien|justo|perfecto|razonable)?(?![\\p{L}])",
  '(?<![\\p{L}])est[aá]\\s+(?:muy\\s+)?bien\\s+(?:su|ese|el)\\s+precio(?![\\p{L}])',
  "(?<![\\p{L}])(?:me|nos)\\s+(?:parece|funciona|sirve|gusta)\\s*(?:muy\\s+)?(?:bien|justo|perfecto|razonable)?\\s+(?:su|ese|el)\\s+precio(?![\\p{L}])",
].join('|'), 'iu')
const NAME_YOUR_PRICE_RE = /\bname\s+your\s+(?:own\s+)?price\b[^.?!]{0,20}?\b(?:i|we)(?:'ll|\s+will|\s+can)\s+(?:pay|do|meet|match|give|make)\b/i
// said about whatever price is on the table
const CLOSES_THE_DEAL_RE = new RegExp([
  "^\\W*(?:(?:ok|okay|yes|yeah|yep|great|perfect|alright|fine|cool|awesome|sounds\\s+good|then)\\W+)*(?:(?:it|that)'?s\\s+a\\s+|(?:then\\s+)?(?:we|you)(?:'ve|\\s+have)?\\s+(?:got\\s+)?a\\s+|we\\s+got\\s+a\\s+)?deal\\W*$", "\\b(?:(?:it|that)'?s\\s+a|(?:we|you)(?:'ve|\\s+have)?\\s+(?:got|have)\\s+a|you\\s+have\\s+a)\\s+deal\\b(?!\\s*breaker)",
  "^\\W*(?:(?:ok|okay|yes|great)\\W+)*(?:agreed|sold|done\\s+deal|we\\s+agree|we\\s+accept|i\\s+accept|i\\s+agree)\\b", '\\bconsider\\s+it\\s+(?:done|sold)\\b',
  "\\b(?:i|we)(?:'ll|'d|\\s+will|\\s+can|\\s+would|\\s+could|\\s+are|'re|'m|\\s+am)\\s+(?:definitely\\s+|gladly\\s+|happily\\s+)?(?:(?:happy|glad|ready|willing|able|prepared)\\s+to\\s+)?(?:take|pay|accept|do)\\s+(?:it|that|the\\s+(?:house|deal))\\b(?!\\s+(?:from|easy|slow|into|as|to|off|one|too\\b|by\\s+(?:text|phone|e-?mail|mail)|over\\s+the\\s+phone|day|up|down|over|out|under\\s+advisement|back))",
  "\\blet'?s\\s+(?:do\\s+(?:it|that|this)|move\\s+forward|make\\s+(?:it|this|that)\\s+happen|make\\s+(?:a|the)\\s+deal)\\b", "\\b(?:let'?s|i'?ll|we'?ll|we\\s+can|i\\s+can)\\s+get\\s+(?:it|this|that|you|the\\s+(?:house|property))\\s+(?:under\\s+contract|signed)\\b",
  '(?<![\\p{L}])(?:trato\\s+hecho|cerramos\\s+(?:el\\s+)?trato|hag[aá]moslo|lo\\s+(?:tomamos|tomo|compramos)|(?:se\\s+)?la\\s+(?:compro|compramos|tomamos)|aceptamos|acepto)(?![\\p{L}])',
].join('|'), 'iu')
const AGREES_RE = new RegExp([
  '\\b(?:that|it|this|price|number)\\s+(?:would|will|could|can)\\s+(?:definitely\\s+|totally\\s+|probably\\s+)?work\\b(?!\\s+out)', "\\b(?:that|your)\\s+(?:price|number|amount)\\s+(?:is|isn't|is\\s+not)\\s+(?:no|an?|not\\s+an?)\\s+(?:problem|issue)\\b",
  '(?<![\\p{L}])(?:le\\s+(?:pagamos|pago|damos|doy)\\s+eso|eso\\s+est[aá]\\s+bien)(?![\\p{L}])',
  "\\b(?:that|it|this|price|number|amount|which)(?:'s|\\s+is)?\\s+(?:works(?!\\s+out)|(?:totally\\s+|perfectly\\s+)?(?:doable|acceptable))\\b", '\\b(?:works|sounds\\s+(?:good|great|fair)|fine|good|great|perfect|okay|ok)\\s+(?:for|to|with|by)\\s+(?:me|us)\\b',
  "\\b(?:i|we)(?:'ll|'d|\\s+can|\\s+could|\\s+will|\\s+would)?\\s+(?:totally\\s+|definitely\\s+|probably\\s+)?(?:do|make|work\\s+with|swing|handle|manage)\\s+(?:that|it|this)\\b(?!\\s+(?:for\\s+you\\s+)?(?:too|easy|quick|simple|clear|sure|tomorrow|today|tonight|later|by\\s+(?:text|email|phone)))", "\\b(?:good|happy|ok|okay|fine)\\s+with\\s+(?:that|it)\\b",
  "^\\W*(?:that(?:'s|\\s+is)\\s+|it'?s\\s+)?(?:a\\s+)?(?:very\\s+|really\\s+)?(?:fair|good|great|reasonable|perfect)\\s+(?:price|number)\\W*$",
  "\\b(?:i|we)(?:'ll|\\s+can|\\s+will|\\s+could)?\\s+(?:get|give)\\s+you\\s+that(?:\\s+(?:price|number|much))?\\W*$",
  '(?<![\\p{L}])(?:(?:estamos\\s+|estoy\\s+)?de\\s+acuerdo|(?:me|nos)\\s+(?:parece\\s+(?:bien|justo|perfecto|razonable)|funciona|sirve)|(?:podemos|puedo)\\s+hacer\\s+eso)(?![\\p{L}])',
].join('|'), 'iu')
const ONLY_SOUNDS_GOOD_RE = /^\W*(?:(?:ok|okay|yes|yeah|great)\W+)*(?:sounds\s+(?:good|great|fair|reasonable|right)|suena\s+(?:bien|genial|justo)|perfect[oa]?)\W*(?:thanks|thank\s+you|gracias)?\W*$/i
const WHEN_RE = /\b(?:mon|tues|wednes|thurs|fri|satur|sun)day\b|\b(?:tomorrow|today|tonight|time|morning|afternoon|evening|weekend|week|call|email|text)\b|(?<![\p{L}])(?:ma[nñ]ana|hoy|hora|lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo|semana|correo)(?![\p{L}])/iu
const SELLER_PRICE_RE = /\b(?:want|need|ask\w*|take|least|price|offer|sell|for|minimum|firm|at)\b|(?<![\p{L}])(?:quiero|queremos|pido|pedimos|precio|por|m[ií]nimo|menos)(?![\p{L}])|\$/iu
const NOT_THE_PRICE_RE = /\b(?:rent\w*|a\s+month|monthly|per\s+month|mortgage|tax(?:es)?|hoa|insurance|owe|payment|renta|al\s+mes|impuestos|hipoteca)\b/i
/** The price(s) a seller's message states: number[] ("I want 300" → [300000]). */
export function sellerPrices(body) {
  const t = withoutPlainNumbers(body)
  return sentencesOf(t).flatMap((s) => (NOT_THE_PRICE_RE.test(s) && !/\b(?:want|asking|quiero)\b/i.test(s)) || !(SELLER_PRICE_RE.test(s) || NUMBER_ONLY_RE.test(s)) ? []
    : statedFigures(s, { priceTalk: () => true }).filter((f) => f.amount >= 10000).map((f) => f.amount))
}
/**
 * The text agrees to the seller's price: by name ("we accept your price", "we'll beat any offer"), or by answering the price
 * just put on the table ("deal", "that works for us").
 * @returns {null|'their_price'|'on_the_table'}
 */
export function acceptsSellerPrice(text, { messages = [], priceMessageIds = [] } = {}) {
  const t = norm(text)
  const thread = messages || []
  const priced = (m) => m?.direction === 'inbound' && (priceMessageIds.includes(m.id) || sellerPrices(m.body).length > 0)
  const lastOut = thread.map((m) => m.direction).lastIndexOf('outbound')
  const burst = thread.slice(thread[thread.length - 1]?.direction === 'inbound' ? lastOut + 1 : 0)
  const justPriced = thread[thread.length - 1]?.direction === 'inbound' ? burst.some(priced) : priced([...thread].reverse().find((m) => m.direction === 'inbound'))
  // whose figure is on the table: the last one either side stated
  const lastFigure = [...thread].reverse().find((m) => priced(m) || (m?.direction === 'outbound' && statedFigures(m.body).length > 0))
  const theirs = lastFigure?.direction === 'inbound'
  const allowed = (question, clause) => !question || WHAT_IF_RE.test(clause)
  if (NAME_YOUR_PRICE_RE.test(t)) return 'their_price'
  if (someClause(t, (c, { question, unsure }) => allowed(question, c) && affirms(c, NAMES_THEIR_PRICE_RE, { unsure }))) return 'their_price'
  if (theirs && someClause(t, (c, { question, unsure }) => !question && affirms(c, CLOSES_THE_DEAL_RE, { unsure }))) return 'on_the_table'
  if (theirs && justPriced && (ONLY_SOUNDS_GOOD_RE.test(t) || someClause(t, (c, { question, unsure }) => !question && !WHEN_RE.test(c) && affirms(c, AGREES_RE, { unsure })))) return 'on_the_table'
  return null
}

// ── terms ────────────────────────────────────────────────────────────────────────────────────────────────────────────
const US = "(?:\\b(?:i|we)(?:'ll|'d|'re|'ve)?\\b|\\bour\\b|(?<![\\p{L}])(?:podemos|puedo|nosotros|nuestr[oa]|le\\s+(?:damos|doy|pagamos|cubrimos)|cubrimos|pagamos|cubro|pago|ofrecemos|ofrezco|asumimos|damos|hacemos)(?![\\p{L}]))"
const ourTerm = (rest) => new RegExp(`(?:${US}[^.?!]{0,60}?|(?=(?<![\\p{L}])(?:cubrimos|pagamos|cubro|pago|asumimos)(?![\\p{L}])))${rest}`, 'iu')
const MOVING_RE = /(?<![\p{L}])(?:cover|covering|pay|paying|paid|handle|help(?:\s+you)?\s+with|take\s+care\s+of|reimburse|cubrimos|cubrir|pagamos|pagar|cubro|pago)(?![\p{L}])[^.?!]{0,50}?(?<![\p{L}])(?:moving\s+(?:costs?|expenses?|truck|company|fees?)|relocation|movers|(?:your|the)\s+move|mudanza)(?![\p{L}])/iu
const DEBT_RE = ourTerm("(?<![\\p{L}])(?:pay(?:ing)?(?:\\s+off)?|cover|clear|take\\s+over|assume|catch\\s+up|pagar|pagamos|cubrir|cubrimos|liquidar|asumir|asumimos)(?![\\p{L}])[^.?!]{0,20}?(?<![\\p{L}])(?:mortgage|loan|liens?|back\\s+taxes|property\\s+taxes|taxes|debts?|payments|hipoteca|deudas?|impuestos)(?![\\p{L}])")
const AT_CLOSING_RE = /\b(?:at\s+closing|from\s+the\s+(?:proceeds|sale)|title\s+company|al\s+cierre)\b/i
const ON_TOP_RE = /\b(?:cash|money)\s+on\s+top\b|\b(?:signing|cash)\s+bonus\b|\bextra\s+cash\b/i
const STAY_FREE_RE = /\byou\s+(?:can|could|may|will)\s+(?:stay|live|remain)\b[^.?!]{0,40}\b(?:free|no\s+rent)\b/i
const CLOSING_COSTS_RE = ourTerm("(?<![\\p{L}])(?:cover|pay|take\\s+care\\s+of|handle|cubrimos|cubrir|pagamos|pagar)(?![\\p{L}])[^.?!]{0,30}?(?<![\\p{L}])(?:closing\\s+costs?|title\\s+fees?|(?:gastos|costos)\\s+de\\s+cierre)(?![\\p{L}])")
const FINANCING_RE = ourTerm("(?<![\\p{L}])(?:(?:seller|owner)[-\\s](?:financ\\p{L}*|carry|carried)|subject[-\\s]to\\s+(?:your|the)|novation|lease[-\\s](?:option|purchase)|rent[-\\s]to[-\\s]own|monthly\\s+payments|payments\\s+over|financiamiento\\s+del\\s+(?:vendedor|due[ñn]o)|pagos\\s+mensuales)(?![\\p{L}])")
const DEPOSIT_RE = ourTerm("(?<![\\p{L}])(?:earnest(?:\\s+money)?|(?<!security\\s)deposit(?!\\s+(?:slip|account))|emd|dep[oó]sito|arras)(?![\\p{L}])")
const VALUE_RE = /(?<![\p{L}])(?:top\s+dollar|(?:the\s+)?(?:highest|best|top)\s+(?:price|offer)|full\s+(?:market\s+)?value|more\s+than\s+(?:anyone|anybody)|(?:el\s+)?mejor\s+precio|m[aá]s\s+que\s+nadie)(?![\p{L}])/iu
const VALUE_PROMISED_RE = /\b(?:promise|guarantee|(?:i|we)(?:'ll|\s+will|\s+can|\s+could|\s+always)?\s+(?:pay|give|get|offer|beat)|you(?:'ll|\s+will)\s+(?:get|be\s+paid|receive))\b|(?<![\p{L}])(?:pagamos|le\s+(?:damos|doy|ofrecemos)|ofrecemos|prometo|garantiz\p{L}*)(?![\p{L}])/iu
/** Terms the text offers that no authority covers (`minted` = an exact decision whose own terms are checked elsewhere): reasons[]. */
export function unauthorizedTerms(text, { minted = false, practices = [] } = {}) {
  const t = norm(text)
  const r = new Set()
  someClause(t, (c, { sentence, question }) => {
    const says = (re) => { const m = re.exec(c); return Boolean(m) && !negated(c.slice(0, m.index + m[0].length).replace(/\bno\s+(?:fees|closing\s+costs|commissions?)\b/gi, ' ')) && !IF_BEFORE_RE.test(c.slice(0, m.index)) }
    if (says(MOVING_RE) && !/\byou\s+(?:pay|cover|paid)\b/i.test(c)) r.add('terms:moving_costs_not_authorized')
    if (says(DEBT_RE) && !AT_CLOSING_RE.test(sentence)) r.add('terms:debt_payoff_not_authorized')
    if (says(ON_TOP_RE) || says(STAY_FREE_RE)) r.add('terms:extra_not_authorized')
    if (says(VALUE_RE) && VALUE_PROMISED_RE.test(c) && !question) r.add('terms:value_promise_not_authorized')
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
