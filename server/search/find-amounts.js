'use strict';
/**
 * Numbers and prices as a page writes them, for server/search/find-agree.js.
 *
 * A page is read, never searched: every number on it becomes one whole expression, from its sign to its unit
 * ("-US$1,299.50/month", "3万9600円", "30.50 €"), and only then is it compared with a value. So a value is never found
 * inside something longer (30 in "30k", "30.5", "TB30", "10:30", "30th").
 *
 * An expression is `sure` only when nothing around it is left unexplained. The rule is the allowed list, not the forbidden
 * one: known brackets, sentence marks, a currency, a unit. A bound or a range ("up to 30", "30+", "US$30 to US$40"), an
 * old price ("was $30"), a footnote mark, a number that touches another one, or a separator that can mean two things
 * ("1.299" without a currency that settles it) leave it unsure: the page is a source for it, and never confirms it.
 *
 *   amountsIn(text, { loose })     → [{ readings: [n…], sure, marks: [[currencies]…], unit, start, end }]
 *                                    loose: a value a model wrote (lower-case currency codes; spaces between thousands)
 *   numberOf(raw), moneyOf(raw), unitOf(raw)   one value; null when it holds none, or more than one
 *   supportAmount(type, v, page, { earlier, url })   what a page says of it: null, or { value, whole, unit, marked, told? }.
 *                                  "was 30" speaks only for a field marked earlier (find-profiles.js), never for the price now;
 *                                  url: the page's own address, whose country can narrow "$" or "¥"
 *   localCurrency(url)             the currency of the country a page's address names (timberland.co.jp, …/en-us/…)
 *   plainNumber(v)                 a value a model gave for a number field: the number, or null when it says none
 *   withoutPrices(text, gap?)      the text with every amount a currency is written beside taken out (a model's number is none)
 */
const DOLLARS = ['USD', 'CAD', 'AUD', 'NZD', 'HKD', 'SGD', 'TWD', 'MXN'], KRONER = ['SEK', 'NOK', 'DKK'];
/** What a currency is written as, and which ones it can mean. */
const CURRENCY = [
    [/^(?:us ?\$|usd|u\.s\. dollars?|us dollars?)$/, ['USD']], [/^(?:ca?\$|cad)$/, ['CAD']], [/^(?:au?\$|aud)$/, ['AUD']], [/^(?:nz\$|nzd)$/, ['NZD']], [/^(?:hk\$|hkd)$/, ['HKD']],
    [/^(?:s\$|sgd)$/, ['SGD']], [/^(?:nt\$|twd|ntd)$/, ['TWD']], [/^(?:mx\$|mxn)$/, ['MXN']], [/^(?:r\$|brl)$/, ['BRL']], [/^(?:\$|dollars?)$/, DOLLARS],
    [/^(?:円|jpy|yen)$/, ['JPY']], [/^(?:cny|rmb|yuan)$/, ['CNY']], [/^元$/, ['CNY', 'TWD', 'HKD']], [/^¥$/, ['JPY', 'CNY']], [/^(?:₩|원|krw|won)$/, ['KRW']],
    [/^(?:€|eur|euros?)$/, ['EUR']], [/^(?:£|gbp|pounds?|quid)$/, ['GBP']], [/^(?:chf|sfr)$/, ['CHF']], [/^sek$/, ['SEK']], [/^nok$/, ['NOK']], [/^dkk$/, ['DKK']], [/^kr$/, KRONER],
    [/^(?:₹|inr|rs|rupees?)$/, ['INR']], [/^(?:pln|zł|zl)$/, ['PLN']], [/^(?:฿|thb|baht)$/, ['THB']], [/^(?:₱|php)$/, ['PHP']], [/^(?:₫|vnd)$/, ['VND']], [/^idr$/, ['IDR']], [/^(?:₺|try)$/, ['TRY']], [/^(?:₪|ils)$/, ['ILS']],
];
const CODES = 'usd|cad|aud|nzd|hkd|sgd|twd|ntd|mxn|brl|jpy|cny|rmb|krw|eur|gbp|chf|sek|nok|dkk|inr|pln|thb|php|vnd|idr|try|ils';
const MARK = `(?:(?<![a-z])(?:us ?|hk|nz|nt|ca|au|mx|[acsr])?\\$|[€£¥円元₩원₹฿₱₫₺₪]|(?<![a-z])(?:u\\.s\\. dollars?|us dollars?|dollars?|yen|yuan|won|euros?|pounds?|quid|sfr|kr|rs|rupees?|zł|zl|baht|${CODES})(?![a-z]))`;
const CODE = new RegExp(`^(?:${CODES})$`, 'i');
/** Words that are a currency and something else as well (thirty pounds of rope, a team that won): they settle nothing. */
const SOFT = /^(?:pounds?|won|quid)$/i;
/** The currencies that write 1.299 for one thousand two hundred and ninety-nine; the others write a decimal there. */
const DOTTED = new Set(['EUR', 'DKK', 'NOK', 'BRL', 'TRY', 'IDR', 'VND', 'PLN']);

const meant = (mark) => { const m = mark.toLowerCase().replace(/\s+/g, ' ').replace(/^us \$/, 'us$'), hit = CURRENCY.find(([re]) => re.test(m)); return hit ? hit[1] : []; };
const shared = (lists) => lists.reduce((a, b) => a.filter((c) => b.includes(c)));
/** The one currency some marks say together ("$" and "CAD" are CAD); null when they contradict each other or leave it open. */
const currencyOf = (lists) => { const said = lists.length ? shared(lists) : []; return said.length === 1 ? said[0] : null; };
const contradict = (lists) => lists.length > 0 && !shared(lists).length;

/** NFKC, with what it would melt into a number taken apart first: "30½" is no 301, "150²" no 1502, "①30" no 130. */
const tidy = (s) => String(s == null ? '' : s).replace(/[\u00bc-\u00be\u2150-\u215f\u2189]/g, '\u2044').replace(/[\u00b2\u00b3\u00b9\u2070-\u209c\u2460-\u24ff\u2776-\u2793\u3251-\u325f\u32b1-\u32bf]/g, ' ')
    .replace(/[\u00ad\u200b-\u200f\u2060\ufeff]/g, '').normalize('NFKC').replace(/[\t\f\v \u2028]+/g, ' ');

const DASH = '[-\u2010-\u2015\u2212\ufe58\ufe63\uff0d]', TILDE = '[~\u301c\uff5e]';
const JOINS = `(?:${DASH}|${TILDE}|\\/|to|or|and|through|thru|till|until|bis|oder|und|ou|et|à|a|o|y|e|から|または|か)`;
const re = (source, flags = 'iu') => new RegExp(source, flags);
const BEFORE_MARK = re(`(?<!\\d\\s?)(${MARK})(?:(?<=rs)\\.)?(?:\\)?:?\\s{0,2}|\\s?\\()([-\u2212+]?)$`);
const AFTER_MARK = re(`^(?:\\s{0,2}\\(?(${MARK})\\)?(?!\\s*\\d)|\\s?(円|元|원))`);
const SIGN = re(`(${DASH}|[+±∓])(\\s*)$`), MINUS_WORD = re('(?:(?<![a-z])(?:minus|negative)|マイナス)\\s*$');
const NAME_BEFORE = re('(?:[a-z\u00c0-\u024f]|[a-z\u00c0-\u024f\\d][_./:#*×⁄])$');   // TB30, No.30, v1.30, 10:30, 1/30
const CLEAN_BEFORE = re('(?:^|[\\s([{"\'“‘«「『【:=;,|・、。!?！？\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}])$', 'u');
const CLEAN_AFTER = re('^(?:$|[(\\[](?!\\d)|[\\s)\\]}"\'”’»」』】.,;:!?…、。|\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}])', 'u');
/** A limit, a guess or a no, said right before a number: it is not that number. */
const BOUND_BEFORE = re(`(?:(?<![a-z\u00c0-\u024f])(?:up to|over|under|about|around|above|below|approx(?:\\.|imately)?|nearly|almost|at least|at most|more than|less than|fewer than|starting (?:at|from)|from|as low as|roughly|circa|ca\\.?|c\\.|max(?:\\.|imum)?(?: of)?|min(?:\\.|imum)?(?: of)?|not|never|no|no longer|save|ab|über|unter|etwa|rund|bis zu|mindestens|höchstens|nicht|plus de|moins de|environ|jusqu'à|dès|à partir de|hasta|desde|más de|menos de|unos|cerca de|oltre|fino a)|[~≈<>≤≥\u301c]|約|およそ|最大|最低|最多|最少)\\s*$`);
/** An earlier price, said right before it: not the price now, and the very words of a field that holds one (a deal's was). */
const EARLIER_BEFORE = re(`(?:(?<![a-z\u00c0-\u024f])(?:instead of|rather than|was|were|formerly|originally|usually|statt)|通常)\\s*$`);
/** …or right after it. */
const BOUND_AFTER = re(`^\\s?(?:\\+|${TILDE}|(?:or|and) (?:more|less|fewer|so|up|above|under|over)(?![a-z])|plus(?![a-z])|oder mehr|ou plus|o más|以上|以下|未満|超|前後|ほど|程度|より|から)`);
/** An amount ends right before: "20", "20円", "20 USD", "20 €" (the first of "20 USD — 30 USD"). */
const AMOUNT_END = `\\d\\S{0,6}(?:\\s{0,2}${MARK})?\\s*`;
const RANGE_BEFORE = re(`${AMOUNT_END}(?<![a-z])${JOINS}\\s*$`), RANGE_AFTER = re(`^\\s*${JOINS}\\s*(?:${MARK}\\s?)?\\d`);
const AMOUNT_BEFORE = re(`${AMOUNT_END}$`);

const BIG = { 億: 1e8, 亿: 1e8, 万: 1e4, 萬: 1e4, 千: 1e3 };
const LARGE = { k: 1e3, thousand: 1e3, m: 1e6, mn: 1e6, mio: 1e6, million: 1e6, b: 1e9, bn: 1e9, mrd: 1e9, billion: 1e9, trillion: 1e12 };
const PER = { mo: 'month', monat: 'month', mois: 'month', mes: 'month', yr: 'year', jahr: 'year', an: 'year', año: 'year', hr: 'hour', h: 'hour', stunde: 'hour', wk: 'week', d: 'day', tag: 'day', jour: 'day', min: 'minute', pr: 'pair' };
const UNITS = 'percent|per cent|gb|tb|mb|kb|gib|tib|mib|kg|mg|lbs?|oz|mm|cm|km|miles?|inch(?:es)?|ft|k?hz|mhz|ghz|kwh?|mah|hours?|hrs?|minutes?|mins?|seconds?|secs?|days?|weeks?|months?|years?|yrs?';
const UNIT = re(`^\\s?(?:(%|パーセント)|(${UNITS})(?![a-z]))`);
const PER_UNIT = re('^\\s?(?:\\/\\s?|(?:per|each|pro|par|por)\\s)([a-z\u00c0-\u024f]+)'), A_UNIT = re('^\\s(?:an?)\\s(month|year|week|day|hour|minute|pair|piece|person|seat|user)(?![a-z])');
const OFF = re('^\\s?(?:off(?![a-z])|discount|rabatt|引き?|オフ|割引)');
const sameUnit = (u) => { const w = u.toLowerCase().replace(/^per ?cent$/, '%').replace(/^パーセント$/, '%').replace(/^inches$/, 'inch').replace(/(?<=[a-z]{2})s$/, ''); return PER[w] || w; };

/** What digits with separators can mean: { thousands, decimal }, either undefined when they can't be read so. */
function readingsOf(raw) {
    const parts = raw.split(/[.,'’]/), seps = raw.replace(/\d/g, ''), plain = Number(parts.join(''));
    if (!seps) return { exact: Number(raw), odd: raw.length > 1 && raw[0] === '0' };   // 007 is a name, not seven
    const last = parts[parts.length - 1], one = new Set(seps).size === 1;
    const grouped = (list) => list[0].length <= 3 && list[0] !== '0' && list.slice(1).every((p, i, a) => p.length === 3 || (i < a.length - 1 && p.length === 2));   // 1,50,000 as well
    if (one && grouped(parts) && last.length === 3) {
        if (seps.length > 1 || seps !== '.') return { exact: plain };
        return { thousands: plain, decimal: Number(parts.join('.')) };   // 1.299: which one, the currency says
    }
    const end = seps[seps.length - 1], whole = parts.slice(0, -1);
    if (end !== "'" && end !== '’' && (seps.length === 1 || (new Set(seps.slice(0, -1)).size === 1 && !seps.slice(0, -1).includes(end) && grouped(whole)))) {
        const n = Number(`${whole.join('')}.${last}`);
        return end === ',' && seps.length === 1 ? { comma: n } : { exact: n };   // 30,50 is a price, or two sizes
    }
    return {};
}

/** The expression whose digits stand at text[start…]: null when they are a piece of a name, a time, a range or a code. */
function expressionAt(text, start, digits, { loose = false, spaced = false } = {}) {
    let end = start + digits.length, sure = !spaced, sign = 1;
    let r = readingsOf(spaced ? digits.replace(/ /g, '') : digits);
    const isMark = (m) => m && (loose || !CODE.test(m) || m === m.toUpperCase());   // "only 30 try it" is no lira
    // How large: 3万9600, 1.5k, 2 million.
    let big = BIG[text[end]];
    if (big && r.exact !== undefined) {
        let total = 0, piece = r.exact;
        while (big) {
            total += piece * big; end += 1; piece = 0;
            const next = /^\d[\d,]*/.exec(text.slice(end));
            if (next) { piece = Number(next[0].replace(/,/g, '')); end += next[0].length; }
            big = next ? BIG[text[end]] : 0;
        }
        r = { exact: total + piece };
    } else {
        const by = /^(?:\s?(thousand|million|billion|trillion|mio|mrd|mn|bn)|( ?)([kmb]))(?![a-z\d])/i.exec(text.slice(end));
        const n = r.exact !== undefined ? r.exact : r.decimal !== undefined ? r.decimal : r.comma;
        if (by && n !== undefined && !(by[2] && by[3].toLowerCase() !== 'k' && !loose)) {   // "30 m" are metres
            const letter = (by[1] || by[3]).toLowerCase();
            r = { exact: Math.round(n * LARGE[letter] * 1e6) / 1e6, large: letter === 'm' || letter === 'b' };
            end += by[0].length;
        }
    }
    // What stands before: a currency, a sign.
    let lead = text.slice(Math.max(0, start - 40), start);
    const marks = [], mb = BEFORE_MARK.exec(lead);
    let markBefore = null;
    if (mb && isMark(mb[1])) {
        markBefore = mb[1]; marks.push(meant(mb[1])); lead = lead.slice(0, mb.index);
        if (mb[2]) sign = mb[2] === '+' ? 1 : -1;
        if (SOFT.test(mb[1])) sure = false;
    }
    let signed = Boolean(mb && markBefore && mb[2]);
    let s = signed ? null : SIGN.exec(lead);
    // "Trail Boot — CAD 240", "Boot — 240円": a spaced em dash (an en dash before a currency) after words is a pause, no sign;
    // after an amount ("20 USD — 30 USD", "$20 — $30") it is a range, and its end no price.
    if (s && s[2] && (/[\u2014\u2015]/.test(s[1]) || (markBefore && s[1] === '\u2013')) && !AMOUNT_BEFORE.test(lead.slice(0, s.index))) s = null;
    if (s) {
        const front = lead.slice(0, s.index);
        // TB-30, 10-30, 10 -30 are a code or a range; "- 30" is a sign or a list mark, "–30" a dash, "±30" a tolerance.
        if (/[\p{L}\p{N}]$/u.test(front) || /\d\s+$/.test(front) || s[2] || !/[-\u2212+]/.test(s[1])) return null;
        signed = true; sign = s[1] === '+' ? 1 : -1; lead = front;
    } else if (!signed && MINUS_WORD.test(lead)) { signed = true; sign = -1; lead = lead.replace(MINUS_WORD, ''); }
    if (!markBefore && !signed && NAME_BEFORE.test(lead)) return null;
    if (!CLEAN_BEFORE.test(lead)) sure = false;
    // What stands after: a currency, a unit, and then nothing that goes on.
    const ma = AFTER_MARK.exec(text.slice(end, end + 24)), after = ma && (ma[1] || ma[2]);
    if (after && isMark(after)) { marks.push(meant(after)); end += ma[0].length; if (SOFT.test(after)) sure = false; }
    let rest = text.slice(end, end + 48), unit = '';
    const u = UNIT.exec(rest), per = PER_UNIT.exec(rest) || (marks.length ? A_UNIT.exec(rest) : null), off = OFF.exec(rest);
    if (u) unit = sameUnit(u[1] || u[2]); else if (per) unit = `/${sameUnit(per[1])}`; else if (off) unit = 'off';
    if (unit) rest = rest.slice((u || per || off)[0].length);
    else if (/^(?:st|nd|rd|th|er|ème|e|º|ª)(?![a-z])/i.test(rest)) return null;   // the 30th
    if (!marks.length && (/^:\d/.test(rest) || /^\s?[/_]\s?\d/.test(rest))) return null;   // 10:30, 30/40
    if (re(`^\\s?${DASH}\\s?\\d`).test(rest)) return null;                                  // 30-40
    if (!CLEAN_AFTER.test(rest) || RANGE_AFTER.test(rest) || BOUND_AFTER.test(rest) || (!marks.length && /^\s+\d/.test(rest))) sure = false;
    if (RANGE_BEFORE.test(lead) || BOUND_BEFORE.test(lead) || (!marks.length && /\d\s$/.test(lead))) sure = false;
    const earlier = EARLIER_BEFORE.test(lead);
    if (!markBefore && /\d\s$/.test(lead) && digits.length === 3) sure = false;             // the 600 of "39 600 €"
    if (!signed && /\($/.test(lead) && /^\)/.test(rest)) sure = false;                      // (30) is minus thirty in accounts
    // Which reading: the currency settles what a separator means.
    const can = marks.length && !contradict(marks) ? shared(marks) : [];
    let readings;
    if (r.exact !== undefined) { readings = [r.exact]; if (r.odd || (r.large && !marks.length && !loose)) sure = false; }
    else if (r.comma !== undefined) { readings = [r.comma]; if (!marks.length) sure = false; }
    else if (r.thousands !== undefined) {
        const dotted = can.filter((c) => DOTTED.has(c)).length;
        if (can.length && dotted === can.length) readings = [r.thousands];
        else if (can.length && !dotted) readings = [r.decimal];
        else { readings = loose ? [r.decimal] : [r.thousands, r.decimal]; sure = false; }
    } else return null;
    return { readings: readings.map((n) => sign * n || 0), sure, earlier, marks, unit, start, end };
}

/** Every number a text writes, each as one whole expression. */
function amountsIn(raw, { loose = false } = {}) {
    const text = tidy(raw), out = [];
    let from = 0;
    for (const m of text.matchAll(/(?<!\d)\d{1,3}(?: \d{3})+(?!\d|[.,]\d{3})(?:[.,]\d{1,2}(?!\d))?/g)) {   // 39 600: one number to some, two to others
        const x = expressionAt(text, m.index, m[0], { loose, spaced: true });
        if (x) { out.push(x); if (loose) from = Math.max(from, x.end); }
    }
    for (const m of text.matchAll(/\d+(?:[.,'’]\d+)*/g)) {
        if (m.index < from) continue;
        const x = expressionAt(text, m.index, m[0], { loose });
        if (x) { out.push(x); from = x.end; }
    }
    return out;
}

// An amount with a currency written beside it: "¥2,000", "US$ 1,299.50", "3万9600円", "2,000 JPY". Every span a currency
// opens is taken first, whole, with one grammar: a bracket round the currency or not, a colon and up to two spaces or not,
// a bracket, a sign and a symbol before the amount or not, and a bracket after it ("JPY: 12000", "(JPY) : 12000",
// "(USD) 120", "USD (120)", "USD +120", "USD$120", "USD (US$120)", "USD -$120", "JPY ¥12,000"). Only then is a currency
// after an amount taken with it, when no other number follows ("2,000 JPY: tax included"). So a currency before an amount
// is never the last word of the number before it: the 2 of "Boots 2 (USD) 120" and of "Boots 2 ¥2,000" is the model's.
const MONEY_AMOUNT = "\\d+(?:[.,'\u2019]\\d+)*(?:[万千億]\\d+(?:[.,'\u2019]\\d+)*)*[万千億]?";
const SYMBOL = '(?:(?:us ?|hk|nz|nt|ca|au|mx|[acsr])?\\$|[€£¥円元₩원₹฿₱₫₺₪])';   // the "$" of "USD$120", which MARK reads after no letter
const SIGNED = `\\(?[-\u2212+]?(?:${SYMBOL}\\s{0,2}\\(?[-\u2212+]?)?${MONEY_AMOUNT}\\)?`;
const PRICE_AFTER_MARK = re(`\\(?(${MARK})\\)?(?:\\s{0,2}:)?\\s{0,2}${SIGNED}`, 'giu');
const MARK_AFTER_PRICE = re(`${MONEY_AMOUNT}\\s{0,2}\\(?(${MARK})\\)?(?!\\s*\\d)`, 'giu');
/** A mark withoutPrices reads: no lower-case code ("try it") and no word that is something else as well ("won"), as for amountsIn. */
const isPriceMark = (mark) => !((CODE.test(mark) && mark !== mark.toUpperCase()) || SOFT.test(mark));
/** text with every match of pattern whose mark is a price's replaced by gap; a match whose mark is none is passed over by one character. */
function replacePrices(text, pattern, gap) {
    let out = '', from = 0, m;
    pattern.lastIndex = 0;
    while ((m = pattern.exec(text))) {
        if (!isPriceMark(m[1])) { pattern.lastIndex = m.index + 1; continue; }
        out += text.slice(from, m.index) + gap;
        from = pattern.lastIndex;
    }
    return out + text.slice(from);
}
/**
 * A text with every price taken out, for the numbers of a thing's name (find-agree.js): "ソニック ブーツ ¥2,000" writes no 2
 * after ブーツ. A lower-case currency code or a word that is something else as well ("try it", "won") is no mark, as for amountsIn.
 * gap is what stands where a price was (a space unless asked); a gap the text itself already wrote is a space, so only a
 * removed price leaves one.
 */
const withoutPrices = (raw, gap = ' ') => replacePrices(replacePrices(tidy(raw).split(gap).join(' '), PRICE_AFTER_MARK, gap), MARK_AFTER_PRICE, gap);

const only = (raw) => { const all = amountsIn(raw, { loose: true }); return all.length === 1 ? all[0] : null; };
/** One amount out of a value: "150 pairs" → 150, "1.5k" → 1500. Null when it holds none, or more than one. */
const numberOf = (raw) => { const x = only(raw); return x ? x.readings[0] : null; };
/** What it is an amount of ("%", "gb", "/month"); '' when it does not say. */
const unitOf = (raw) => { const x = only(raw); return x ? x.unit : ''; };
/**
 * An amount and its currency: "-$30" is minus thirty dollars, "$30 CAD" is Canadian; "¥30 USD" says two, and is none.
 * "$30" says no one currency: it is thirty with its currency open (no whole price, never confirmed).
 */
function moneyOf(raw) {
    const x = only(raw);
    if (!x) return null;
    const lists = [...tidy(raw).matchAll(re(MARK, 'giu'))].map((m) => meant(m[0])).filter((l) => l.length);
    if (contradict(lists)) return null;
    return { amount: x.readings[0], currency: currencyOf(lists) };
}

// The currency of a country whose site it is: its own ending (.jp, .co.uk, .com.au) or the shop's country in the path
// (/en-us/, /ja_JP/). A site that names two countries (a .jp site's /en-us/ page) names neither.
const EURO = 'at be cy de ee es fi fr gr hr ie it lt lu lv mt nl pt si sk'.split(' ');
const LOCAL = { us: 'USD', ca: 'CAD', au: 'AUD', nz: 'NZD', hk: 'HKD', sg: 'SGD', tw: 'TWD', mx: 'MXN', br: 'BRL', jp: 'JPY', cn: 'CNY', kr: 'KRW', gb: 'GBP', uk: 'GBP',
    ch: 'CHF', se: 'SEK', no: 'NOK', dk: 'DKK', in: 'INR', pl: 'PLN', th: 'THB', ph: 'PHP', vn: 'VND', id: 'IDR', tr: 'TRY', il: 'ILS', ...Object.fromEntries(EURO.map((c) => [c, 'EUR'])) };
function localCurrency(raw) {
    let u;
    try { u = new URL(String(raw)); } catch { return null; }
    const end = u.hostname.toLowerCase().replace(/\.$/, '').split('.').pop(), path = /^\/[a-z]{2}[-_]([a-z]{2})(?:\/|$)/i.exec(u.pathname);
    const byHost = Object.hasOwn(LOCAL, end) ? LOCAL[end] : null, byPath = path && Object.hasOwn(LOCAL, path[1].toLowerCase()) ? LOCAL[path[1].toLowerCase()] : null;
    return byHost && byPath && byHost !== byPath ? null : byPath || byHost;
}

/**
 * What a page says of an amount: null, or { value, whole, unit, marked (a price: a currency is written beside it), told? }.
 * A price needs its currency beside it, and only one that can mean one: "$30" is open, unless the page's own site is of a
 * country whose currency the sign can mean ("¥" on a .jp site is yen, "$" on a .ca one Canadian) and the page names no
 * other currency the sign could be ("All prices in USD" leaves "$" open on a .ca site). The currency is the
 * page's, never dropped: when the model left it out the page's is answered (told). What the page names elsewhere may rule
 * a currency out ("Prices in CAD. $30" is no US price), and never fills it in; a bare amount on a site of one country is
 * that country's, as a source that confirms nothing and is no price written there (not marked).
 */
function supportAmount(type, v, page, { earlier = false, url = '' } = {}) {
    const money = type === 'money', amount = money ? v.value.amount : v.value, currency = money ? v.value.currency : null;
    const found = amountsIn(page).filter((x) => x.readings.includes(amount) && !(v.unit && x.unit && x.unit !== v.unit));
    if (!found.length) return null;
    const named = money ? [...tidy(page).matchAll(re(MARK, 'giu'))].filter((m) => !SOFT.test(m[0]) && (!CODE.test(m[0]) || m[0] === m[0].toUpperCase())).map((m) => meant(m[0])).filter((l) => l.length === 1).map((l) => l[0]) : [];
    const alone = (marked) => ({ value: { value: { amount, currency: null }, key: `:${amount}`, text: String(amount) }, whole: true, marked });
    const priced = (c, whole, unit, marked) => (c === currency ? { value: v, whole, unit, marked }
        : { value: { value: { amount, currency: c }, key: `${c}:${amount}`, unit: v.unit, text: `${c} ${amount}` }, whole, unit, marked, told: true });
    const local = money ? localCurrency(url) : null;
    let best = null;
    const rank = (x) => (x ? (x.value === v || x.told ? 2 : 0) + Number(x.whole) : -1);
    // marked: a currency is written beside the amount ("$549.99", "¥39,600"), so the page says a price there, not a bare number.
    const offer = (x) => { if (rank(x) > rank(best) || (best && rank(x) === rank(best) && x.marked && !best.marked)) best = x; };
    for (const x of found) {
        const whole = x.sure && (!x.earlier || earlier) && !(v.unit && !x.unit);
        if (!money) { offer({ value: v, whole: whole && !x.marks.length, unit: x.unit }); continue; }
        if (contradict(x.marks)) continue;   // "¥30 USD" says two, and neither
        let allowed = x.marks.length ? shared(x.marks) : null;
        // What the page names comes before its site's country: "All prices in USD. $30" on a .ca site is no Canadian price.
        const hint = named.filter((c) => !allowed || allowed.includes(c)), onlyLocal = hint.every((c) => c === local);
        if (allowed && allowed.length > 1 && allowed.includes(local) && onlyLocal) allowed = [local];   // "¥" on a Japanese site
        if (currency && allowed && !allowed.includes(currency)) continue;   // "$39,600" is no yen
        if (currency && hint.length && !hint.includes(currency)) continue;
        if (allowed && allowed.length === 1) offer(priced(allowed[0], whole, x.unit, true));
        else if (!allowed && local && onlyLocal && (!currency || currency === local)) offer(priced(local, false, x.unit, false));
        else offer(currency ? alone(x.marks.length > 0) : { value: v, whole, unit: x.unit, marked: x.marks.length > 0 });
    }
    return best;
}

/**
 * A value a model gave for a number field (a schema's { type: ['number', 'null'] }): a finite number, or a string that is
 * one plain decimal ("1,500", "1 500", "-3.5"). Anything else is no number, so null (unknown), never 0: blank or " " (which
 * Number() reads as 0), "N/A", "0x10", "1e3", "Infinity", "12,5" (a comma that can be a decimal mark or a thousands one),
 * true, [] and {}. Find feeds (find-feeds.js factsOf), search v2's decisions (extras.js decisionsAnswers) and search lists' number columns
 * (lists.js verify) all read it.
 */
function plainNumber(v) {
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (typeof v !== 'string') return null;
    const s = v.trim();
    if (!/^[+-]?(?:\d{1,3}([, \u00a0\u202f])\d{3}(?:\1\d{3})*|\d+)(?:\.\d+)?$/.test(s)) return null;
    const n = Number(s.replace(/[, \u00a0\u202f]/g, ''));
    return Number.isFinite(n) ? n : null;
}

module.exports = { amountsIn, numberOf, moneyOf, unitOf, supportAmount, localCurrency, tidy, plainNumber, withoutPrices, DOTTED };
