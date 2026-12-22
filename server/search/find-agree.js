'use strict';
/**
 * When sources agree (server/search/find.js). A model reads the pages and says which page gives which value; everything
 * after that is decided here, in code:
 *
 *   1. A value is read into its type ("¥39,600", "39,600 yen" and "JPY 39600" are one price).
 *   2. A page counts for a value only when the page's own text has it, whole: the amount with its sign and currency, the day
 *      with its year, its hour beside it in the zone the page writes, the whole code, the whole address. A page that leaves
 *      a part out is a source for the part it says, never a voice that confirms the whole; one that says another sign,
 *      currency, year, hour or zone there does not count.
 *   3. Pages of one site are one voice, and so are two pages that carry the same text, however short.
 *   4. A value is `confirmed` by the maker's or the shop's own site saying all of it, or by `agree` separate voices that do (2 unless asked);
 *      else it is `reported`. When pages give different values every one is kept, the best supported first; a vague one
 *      ("39,600", "December 21") joins the exact one it fits, and never two that contradict each other.
 */
const { siteOf, words } = require('./fusion');

const DOLLARS = ['USD', 'CAD', 'AUD', 'NZD', 'HKD', 'SGD', 'TWD', 'MXN'], KRONER = ['SEK', 'NOK', 'DKK'];
/** What a currency is written as, and which ones it can mean; the first is meant when a value has nothing else. */
const CURRENCY = [
    [/^(?:us ?\$|usd|u\.s\. dollars?|us dollars?)$/, ['USD']], [/^(?:ca?\$|cad)$/, ['CAD']], [/^(?:au?\$|aud)$/, ['AUD']], [/^(?:nz\$|nzd)$/, ['NZD']], [/^(?:hk\$|hkd)$/, ['HKD']],
    [/^(?:s\$|sgd)$/, ['SGD']], [/^(?:nt\$|twd|ntd)$/, ['TWD']], [/^(?:mx\$|mxn)$/, ['MXN']], [/^(?:r\$|brl)$/, ['BRL']], [/^(?:\$|dollars?)$/, DOLLARS],
    [/^(?:円|jpy|yen)$/, ['JPY']], [/^(?:cny|rmb|yuan)$/, ['CNY']], [/^元$/, ['CNY', 'TWD', 'HKD']], [/^¥$/, ['JPY', 'CNY']], [/^(?:₩|원|krw|won)$/, ['KRW']],
    [/^(?:€|eur|euros?)$/, ['EUR']], [/^(?:£|gbp|pounds?|quid)$/, ['GBP']], [/^(?:chf|sfr)$/, ['CHF']], [/^sek$/, ['SEK']], [/^nok$/, ['NOK']], [/^dkk$/, ['DKK']], [/^kr$/, KRONER],
    [/^(?:₹|inr|rs|rupees?)$/, ['INR']], [/^(?:pln|zł|zl)$/, ['PLN']], [/^(?:฿|thb|baht)$/, ['THB']], [/^(?:₱|php)$/, ['PHP']], [/^(?:₫|vnd)$/, ['VND']], [/^idr$/, ['IDR']], [/^(?:₺|try)$/, ['TRY']], [/^(?:₪|ils)$/, ['ILS']],
];
const MARK = "(?:(?<![a-z])(?:us ?|hk|nz|nt|ca|au|mx|[acsr])?\\$|[€£¥円元₩원₹฿₱₫₺₪]|(?<![a-z])(?:u\\.s\\. dollars?|us dollars?|usd|cad|aud|nzd|hkd|sgd|twd|ntd|mxn|brl|dollars?|jpy|yen|cny|rmb|yuan|krw|won|eur|euros?|gbp|pounds?|quid|chf|sfr|sek|nok|dkk|kr|inr|rs|rupees?|pln|zł|zl|thb|baht|php|vnd|idr|try|ils)(?![a-z]))";
const meant = (mark) => { const hit = CURRENCY.find(([re]) => re.test(mark)); return hit ? hit[1] : []; };
/**
 * The one currency some marks say together: what every one of them allows ("$" and "CAD" are CAD; "¥" and "USD" are none).
 * A mark that can mean several ("$", "¥", "kr") is the one the text names elsewhere on its own, else the first it means;
 * two named there leave it open. null when they contradict each other or stay open.
 */
function currencyOf(lists, named = new Set()) {
    if (!lists.length) return null;
    let said = lists.reduce((a, b) => a.filter((c) => b.includes(c)));
    if (said.length > 1) { const narrowed = said.filter((c) => named.has(c)); said = narrowed.length ? narrowed : [said[0]]; }
    return said.length === 1 ? said[0] : null;
}
/** The currencies a text names on their own (US$, CAD, 円), never the ones a mark only may mean. */
const namedIn = (text) => new Set([...text.matchAll(new RegExp(MARK, 'gu'))].map((m) => meant(m[0])).filter((x) => x.length === 1).map((x) => x[0]));
// A minus written as a sign: right before the number or its currency, never inside a word or a range (TB-30, 10-30).
const SIGN = '(?<![\\p{L}\\p{N}])[-\u2212]';
const SIGNED_BEFORE = new RegExp(`(?:${SIGN}(?:${MARK})?|(?:${MARK})\\s?[-\u2212])$`, 'u');
/** The currencies written right beside a number: before it (never the last number's own), or after it (never the next one's). */
const BESIDE = { before: new RegExp(`(?<!\\d\\s?)(${MARK})[\\s():.-]*$`, 'u'), after: new RegExp(`^[\\s(]*(${MARK})(?!\\s*\\d)`, 'u') };
// How months begin in English, German, French, Spanish, Italian and Dutch, without their accents.
const MONTHS = ['jan|ene|gen', 'feb|fev', 'mar|mae|maa', 'apr|abr|avr', 'may|mai|mag|mei', 'jun|juin|giu', 'jul|juil|lug', 'aug|ago|aou', 'sep|set', 'oct|okt|ott', 'nov', 'dec|dez|dic'];
const flat = (s) => String(s == null ? '' : s).normalize('NFKC').toLowerCase();
/** Text with the separators inside numbers gone: "39,600" is 39600. A space or a point is one too in some languages, but
 *  "December 23 150 pairs" is not 23150, so those are only tried beside the first reading. */
const joined = (s, separators = "[,'’]") => flat(s).replace(new RegExp(`(\\d)${separators}(?=\\d{3}(?!\\d))`, 'g'), '$1');
const readings = (s) => [joined(s), joined(s, "[,'’ ]"), joined(s, "[.'’]")];
const bare = (s) => flat(s).normalize('NFD').replace(/\p{M}+/gu, '');
const plain = (s) => bare(s).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** One amount out of a value: "150 pairs" → 150, "1.5k" → 1500. Null when it holds none, or more than one. */
function numberOf(raw) {
    const find = (text) => [...text.matchAll(new RegExp(`(?<![\\d.])(${SIGN})?(\\d+(?:\\.\\d+)?)(?:\\s*(million|billion|万|[kmb])(?![a-z\\d]))?`, 'gu'))];
    const all = [find(joined(raw)), find(joined(raw, "[,'’ ]"))].find((x) => x.length === 1);
    if (!all) return null;
    const by = { k: 1e3, m: 1e6, million: 1e6, b: 1e9, billion: 1e9, 万: 1e4 }[all[0][3]] || 1;
    return (all[0][1] ? -1 : 1) * Math.round(Number(all[0][2]) * by * 1e6) / 1e6 || 0;
}
/** An amount and its currency: "-$30" is minus thirty dollars, "$30 CAD" is Canadian; "¥30 USD" says two, and is none. */
function moneyOf(raw) {
    let amount = numberOf(raw);
    if (amount == null) return null;
    const text = flat(raw), lists = [...text.matchAll(new RegExp(MARK, 'gu'))].map((m) => meant(m[0])).filter((x) => x.length);
    const currency = currencyOf(lists, namedIn(text));
    if (lists.length && !currency) return null;
    if (amount > 0 && new RegExp(`(?:${SIGN}\\s?(?:${MARK})\\s?|(?:${MARK})\\s?[-\u2212])\\d`, 'u').test(text)) amount = -amount;
    return { amount, currency };
}
/** A day ("2026-12-23") or a moment with its zone ("2026-12-21T10:00+09:00"), as the model is asked to write them. */
function dateOf(raw) {
    const m = /^(\d{4})-(\d{2})(?:-(\d{2})(?:[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?)?)?$/.exec(String(raw).trim());
    if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) return null;
    const day = m[3] ? `${m[1]}-${m[2]}-${m[3]}` : `${m[1]}-${m[2]}`;
    const real = m[3] ? new Date(`${day}T00:00:00Z`) : null;
    if (real && (Number.isNaN(real.getTime()) || real.toISOString().slice(0, 10) !== day)) return null;   // "2026-12-45", "2026-02-31"
    if (m[4] == null) return { day, at: null };
    if (!m[3] || Number(m[4]) > 23 || Number(m[5]) > 59) return null;   // an hour needs its day; "24:00" and "10:60" are none
    const zone = m[6] ? (m[6] === 'Z' || m[6].includes(':') ? m[6] : `${m[6].slice(0, 3)}:${m[6].slice(3)}`) : '';
    if (zone && zone !== 'Z' && (Number(zone.slice(1, 3)) > 14 || Number(zone.slice(4, 6)) % 15)) return null;   // no place is +15:00 or +09:07
    const text = `${day}T${m[4]}:${m[5]}${zone}`;
    if (Number.isNaN(Date.parse(zone ? text : `${text}Z`))) return null;
    return { day, at: text, zone: Boolean(zone), offset: zone ? offsetOf(zone) : null };
}
/** Minutes east of UTC of a written offset: "Z" 0, "+09:00" 540, "-05:30" -330. */
const offsetOf = (z) => (z === 'Z' ? 0 : (z[0] === '-' ? -1 : 1) * (Number(z.slice(1, 3)) * 60 + Number(z.slice(4, 6))));
/** Zones a page may write beside an hour, as minutes east of UTC (only the ones that mean one thing). */
const ZONES = { utc: 0, gmt: 0, wet: 0, cet: 60, cest: 120, bst: 60, eet: 120, eest: 180, msk: 180, ict: 420, wib: 420, sgt: 480, hkt: 480, awst: 480, pht: 480,
    jst: 540, kst: 540, aest: 600, aedt: 660, nzst: 720, nzdt: 780, est: -300, edt: -240, cdt: -300, mst: -420, mdt: -360, pst: -480, pdt: -420, akst: -540, hst: -600,
    '日本時間': 540, '北京时间': 480 };
const ZONE_RE = `(?:(utc|gmt)\\s?([+\\-\u2212])\\s?(\\d{1,2})(?::?(\\d{2}))?|([+\\-\u2212])(\\d{2}):?(\\d{2})(?!\\d)|(${Object.keys(ZONES).join('|')}))(?![a-z\\d])`;
const ZONE_AFTER = new RegExp(`^[\\s(（]{0,3}${ZONE_RE}`, 'u'), ZONE_BEFORE = new RegExp(`(?<![a-z\\d])${ZONE_RE}[\\s:：]{0,3}$`, 'u');
/** The zone written right after (or right before) an hour, as minutes east of UTC; undefined when none is. */
function zoneBeside(after, before) {
    const m = ZONE_AFTER.exec(after) || ZONE_BEFORE.exec(before);
    if (!m) return undefined;
    if (m[8]) return ZONES[m[8]];
    const [sign, h, mi] = m[1] ? [m[2], m[3], m[4]] : [m[5], m[6], m[7]];
    return (sign === '+' ? 1 : -1) * (Number(h) * 60 + Number(mi || 0));
}
const TRACKING = /^(utm_\w+|gclid|fbclid|msclkid|igshid|mc_[a-z]+|ref|ref_src|si)$/i;
/** An address as a key: its site, its path and what it asks for, without the parts that only follow a visitor. */
function urlKey(u) {
    const asks = [...u.searchParams].filter(([k]) => !TRACKING.test(k)).map(([k, v]) => `${k}=${v}`).sort().join('&');
    return `${u.host.replace(/^www\./, '')}${u.pathname.replace(/\/+$/, '')}${asks ? `?${asks}` : ''}`;
}
function urlOf(raw) {
    try { const u = new URL(String(raw).trim()); return u.protocol === 'https:' || u.protocol === 'http:' ? u : null; } catch { return null; }
}

/** What the model wrote, as its field's type: { value (answered), key (what equal values share) }; null when it is not one. */
function read(type, raw) {
    if (typeof raw !== 'string' && !(typeof raw === 'number' && Number.isFinite(raw))) return null;   // an object or a list is no value
    const text = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim().slice(0, 300);
    if (!text) return null;
    if (type === 'number') { const n = numberOf(text); return n == null ? null : { value: n, key: String(n), text }; }
    if (type === 'money') { const m = moneyOf(text); return m && { value: m, key: `${m.currency || ''}:${m.amount}`, text }; }
    if (type === 'date') { const d = dateOf(text); return d && { value: d.at || d.day, key: d.at && d.zone ? new Date(d.at).toISOString() : d.at || d.day, day: d.day, zone: d.zone === true, ...(d.zone ? { offset: d.offset } : {}), text }; }
    if (type === 'url') { const u = urlOf(text); return u && { value: u.href, key: urlKey(u), text }; }
    if (type === 'code') { const key = plain(text).replace(/ /g, ''); return key && { value: text, key, text }; }
    const key = plain(text);
    return key ? { value: text, key, text } : null;
}

/** Whether two values of a field say the same thing. */
function same(type, a, b) {
    if (a.key === b.key) return true;
    if (type === 'money') return a.value.amount === b.value.amount && (!a.value.currency || !b.value.currency);   // one page left the currency out
    if (type === 'date') {
        if (a.value.includes('T') && b.value.includes('T')) return !(a.zone && b.zone) && a.value.slice(0, 16) === b.value.slice(0, 16);   // one page left the zone out
        return a.day.startsWith(b.day) || b.day.startsWith(a.day);   // a day, and an hour of it
    }
    if (type !== 'text') return false;
    const x = new Set(a.key.split(' ')), y = new Set(b.key.split(' '));
    const [small, big] = x.size <= y.size ? [x, y] : [y, x];
    // "Timberland" and "Timberland Japan" are one; "Air Max 1" and "Air Max 90" are not.
    if ([...small].every((w) => big.has(w))) return ![...big].some((w) => /\d/.test(w) && !small.has(w)) && small.size / big.size >= 0.34;
    return false;
}

const YEAR = '((?:19|20)\\d{2})';
const AFTER_DAY = new RegExp(`^(?:[\\s,./()-]|st\\b|nd\\b|rd\\b|th\\b|日|\\([^)\\d]{1,12}\\)|(?:of|de)\\s)*${YEAR}(?!\\d)`), BEFORE_DAY = new RegExp(`(?<!\\d)${YEAR}[\\s,./年-]*$`);
/** Where a page writes a clock time: 10:00, 10時, 10 am, 午前10時 → [[start, end]]. */
function clocksAt(text, hour, minute) {
    const mi = String(minute).padStart(2, '0'), h12 = hour % 12 || 12, half = hour < 12 ? 'a' : 'p', other = hour < 12 ? 'p' : 'a';
    const forms = [`(?<![\\d:.])0?${hour}[:.h時]\\s?${mi}分?(?![\\d%])${hour <= 12 ? `(?!(?::\\d\\d)?\\s*${other}\\.?m)` : ''}`, `(?<![\\d:.])0?${h12}${minute ? `[:.]${mi}` : `(?:[:.]${mi})?`}\\s*${half}\\.?m(?![a-z])`, `午${hour < 12 ? '前' : '後'}\\s?0?${hour % 12}時${minute ? `${mi}分` : '(?!\\d)'}`];
    if (!minute) forms.push(`(?<![\\d:.]|午後\\s?)0?${hour}\\s*(?:時(?!\\d)|uhr|h(?![a-z\\d])|o'clock)`);
    return forms.flatMap((f) => [...text.matchAll(new RegExp(f, 'g'))].map((x) => [x.index, x.index + x[0].length]));
}
/** The day on a page: null, or { whole, spots }: whether the page says its year as well (beside the day, or as its only
 *  year), and where it writes that day ([[start, end]]), for the hour beside it. */
function dayOn(v, text, published) {
    const [y, m, d] = v.day.split('-').map(Number);
    const word = `(?<![a-z\\d])(?:${MONTHS[m - 1]})[a-z]*\\.?`, digits = `(?<![\\d])0?${m}`;
    const years = new Set([...text.matchAll(new RegExp(`(?<!\\d)${YEAR}(?!\\d)`, 'g'))].map((x) => Number(x[1])));
    const onlyYear = years.has(y) && years.size === 1;
    if (!d) {
        if (new RegExp(`${word}[\\s,./-]*(?:de\\s)?${y}(?!\\d)|(?<!\\d)${y}[\\s,./年-]*(?:${word}|0?${m}(?!\\d))|(?<!\\d)0?${m}[./-]${y}(?!\\d)`).test(text)) return { whole: true };
        return years.has(y) && new RegExp(word).test(text) ? { whole: onlyYear } : null;
    }
    const forms = [
        [new RegExp(`(?<!\\d)0?${d}(?:st|nd|rd|th)?[\\s,./-]+(?:(?:of|de)\\s+)?(?:${word})(?!\\d)`, 'g'), false], [new RegExp(`${word}[\\s,./-]+0?${d}(?:st|nd|rd|th)?(?!\\d)`, 'g'), false],
        [new RegExp(`${digits}月\\s?0?${d}(?!\\d)`, 'g'), false], [new RegExp(`${digits}[./-]\\s?0?${d}(?!\\d)`, 'g'), 'month first'], [new RegExp(`(?<!\\d)0?${d}[./-]\\s?0?${m}(?!\\d)`, 'g'), 'day first'],
    ];
    let best = null;
    const spots = [];
    for (const [re, order] of forms) for (const hit of text.matchAll(re)) {
        const before = BEFORE_DAY.exec(text.slice(Math.max(0, hit.index - 8), hit.index)), after = AFTER_DAY.exec(text.slice(hit.index + hit[0].length, hit.index + hit[0].length + 24));
        const said = before ? Number(before[1]) : after ? Number(after[1]) : null;
        if (said != null && said !== y) continue;               // that day of another year
        if (before && order === 'day first') continue;          // after a year comes the month
        const either = order && !before && d <= 12 && d !== m;   // 5/12 is May 12th to some and December 5th to others
        let whole = said === y;
        if (said == null) {
            const wrote = published ? Date.parse(String(published).slice(0, 10)) : NaN;
            const days = Number.isNaN(wrote) ? null : Math.abs(Date.parse(v.day) - wrote) / 864e5;
            if (days != null && days > 370) continue;            // "December 23" in a page two years old
            if (days == null && years.size && !years.has(y)) continue;
            whole = onlyYear || (days != null && days <= 183);
        }
        best = { whole: Boolean((best && best.whole) || (whole && !either)), spots };
        spots.push([hit.index, hit.index + hit[0].length]);
    }
    return best;
}

/**
 * What a page's own words say of a value: null, or { value, whole }. value is what the page carries of it (an amount
 * without its currency, a day without its hour); whole is false when a part of it is the model's reading, not the page's.
 * Text is judged by the model alone: a Japanese page and an English value.
 */
function support(type, v, { title = '', text = '', url = '', published = null } = {}) {
    if (type === 'text') return { value: v, whole: true };
    const page = `${title || ''}\n${text || ''}`;
    if (type === 'number' || type === 'money') {
        const amount = type === 'money' ? v.value.amount : v.value, size = Math.abs(amount), negative = amount < 0;
        const forms = [String(size)];
        if (size >= 1000 && size % 100 === 0) forms.push(`${size / 1000}k`, `${size / 1000} k`);
        if (size >= 1e4 && size % 1000 === 0) forms.push(`${size / 1e4}万`);
        if (size >= 1e5 && size % 1e4 === 0) forms.push(`${size / 1e6}m`, `${size / 1e6} million`);
        const currency = type === 'money' ? v.value.currency : null;
        const alone = { value: { value: { amount, currency: null }, key: `:${amount}`, text: String(amount) }, whole: true };   // the amount alone
        let found = null;
        for (const t of readings(page)) {
            const named = namedIn(t);
            for (const x of forms) for (const hit of t.matchAll(new RegExp(`(?<!\\d[.,'’]?)${x.replace(/\./g, '\\.')}(?:\\.0+)?(?!\\d|[.,'’]\\d)`, 'g'))) {
                const end = hit.index + hit[0].length, lead = t.slice(Math.max(0, hit.index - 24), hit.index);
                if (SIGNED_BEFORE.test(lead) !== negative) continue;   // -30 is not 30, nor 30 -30
                if (!currency) return { value: v, whole: true };
                const sides = [BESIDE.before.exec(lead), BESIDE.after.exec(t.slice(end, end + 24))].filter(Boolean).map((m) => meant(m[1]));
                if (!sides.length) { found = alone; continue; }
                if (!sides.reduce((x1, x2) => x1.filter((c) => x2.includes(c))).length) continue;   // "¥30 USD" says two, and neither
                const said = currencyOf(sides, named);
                if (said === currency) return { value: v, whole: true };
                if (!said) found = alone;   // "$30" on a page that names both US and Canadian dollars
            }
        }
        // A page that names one currency at its top or foot says it for all its prices.
        if (found) {
            const all = flat(page), lists = [...all.matchAll(new RegExp(MARK, 'gu'))].map((m) => meant(m[0])).filter((x) => x.length);
            if (currencyOf(lists, namedIn(all)) === currency) return { value: v, whole: true };
        }
        return found;
    }
    if (type === 'date') {
        const words = bare(page), day = dayOn(v, words, published);
        if (!day || !v.value.includes('T')) return day && { value: v, whole: day.whole };
        // The hour counts beside that day only, and a moment with its zone only where the page writes that zone.
        const [hour, minute] = v.value.slice(11, 16).split(':').map(Number);
        let local = false;
        for (const [c, e] of clocksAt(words, hour, minute)) {
            if (!day.spots.some(([a, b]) => c >= a - 24 && e <= b + 32)) continue;
            if (!v.zone) return { value: v, whole: day.whole };
            const zone = zoneBeside(words.slice(e, e + 16), words.slice(Math.max(0, c - 12), c));
            if (zone === v.offset) return { value: v, whole: day.whole };
            if (zone === undefined) local = true;
        }
        const at = local ? v.value.slice(0, 16) : v.day;   // the hour without its zone, or the day alone
        return { value: { value: at, key: at, day: v.day, zone: false, text: at }, whole: day.whole };
    }
    if (type === 'url') {
        const said = [url, ...(page.match(/(?:https?:\/\/)?(?:[\p{L}\p{N}-]+\.)+\p{L}{2,}(?::\d+)?(?:[/?][^\s"'<>）)\]]*)?/giu) || [])]
            .map((x) => urlOf(/^https?:\/\//i.test(x) ? x : `https://${x}`) || urlOf(`https://${x}`)).filter(Boolean);
        return said.some((u) => urlKey(u) === v.key || urlKey(urlOf(u.href.replace(/[.,;:!?]+$/, '')) || u) === v.key) ? { value: v, whole: true } : null;
    }
    // A code is whole on the page, never a piece of a longer one: TB0A2X is not in TB0A2XYZ nor in TB0A2X-001.
    const code = new RegExp(`(?<![\\p{L}\\p{N}]|[\\p{L}\\p{N}][-_./])${[...v.key].join('[\\s\\-_./]?')}(?![\\p{L}\\p{N}]|[-_./][\\p{L}\\p{N}])`, 'u');
    return code.test(bare(page)) ? { value: v, whole: true } : null;
}
const carries = (type, v, page) => Boolean(support(type, v, typeof page === 'string' ? { text: page } : page));

/** A text's words, with two-letter pieces where a script writes none between them. */
function piecesOf(text) {
    const t = String(text || '').slice(0, 4000), out = new Set(words(t));
    for (const [run] of t.matchAll(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]{2,}/gu)) for (let i = 0; i + 2 <= run.length; i++) out.add(run.slice(i, i + 2));
    return out;
}
/** The voices among pages: one per site, and pages that carry the same text are one voice wherever they are. */
function voices(numbers, sources) {
    const kept = [];
    for (const n of numbers) {
        const s = sources[n - 1], site = siteOf(s.url), w = s.pieces || (s.pieces = piecesOf(s.text)), same = plain(s.text);
        const copy = kept.some((k) => {
            if (k.site === site || k.same === same) return true;
            const [small, big] = w.size <= k.pieces.size ? [w, k.pieces] : [k.pieces, w];
            if (small.size < 12) return false;   // a few words prove no copy unless they are all the same
            let both = 0;
            for (const x of small) if (big.has(x)) both++;
            return both / small.size >= (small.size < 40 ? 0.92 : 0.85);
        });
        if (!copy) kept.push({ site, pieces: w, same });
    }
    return kept.length;
}

/** Sites a name may own: the exact name under a country's or the common endings, never a look-alike's (…-outlet.shop). */
const OWN_ENDING = /^(com|org|net|io|ai|dev|app|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$/;
function ownSite(url, names) {
    const site = siteOf(url), dot = site.indexOf('.');
    if (dot < 3 || !OWN_ENDING.test(site.slice(dot + 1))) return false;
    // A name counts only when another site gave it: a page can't make itself official by naming itself the maker.
    return names.some((n) => n.key === site.slice(0, dot).replace(/-/g, '') && n.sites.some((x) => x !== site));
}

/**
 * Facts out of what the model read: rows [{ field, value, cited: [source numbers] }] for one thing. names:
 * [{ name, cited }], the brands and shops whose own site settles a fact.
 *   → { facts: [{ field, value, status, sources, official?, others? }], dropped }
 */
function agreeOn(rows, { fields, sources, agree = 2, official = [], names = [] }) {
    const facts = [];
    let dropped = 0;
    const owners = names.map((n) => ({ key: plain(n.name).replace(/ /g, ''), sites: (n.cited || []).filter((i) => sources[i - 1]).map((i) => siteOf(sources[i - 1].url)) })).filter((n) => n.key.length >= 3);
    const isOfficial = (n) => official.includes(siteOf(sources[n - 1].url)) || ownSite(sources[n - 1].url, owners);
    for (const field of fields) {
        const said = [];
        for (const row of rows) {
            if (!row || row.field !== field.name) continue;
            let any = false;
            // A value nobody can read costs that value, never the answer.
            try {
                const v = read(field.type, row.value);
                for (const n of v ? new Set(Array.isArray(row.cited) ? row.cited : []) : []) {
                    const s = Number.isInteger(n) && sources[n - 1] && support(field.type, v, sources[n - 1]);
                    // part: the page carries only a piece of the value (the amount without its currency, the hour without its zone).
                    if (s) { said.push({ v: s.value, n, whole: s.whole, part: s.value !== v }); any = true; }
                }
            } catch { /* counted below */ }
            if (!any) dropped++;
        }
        // The most exact first: a vague one then joins the one it fits, and stands alone when it fits several.
        const exact = (v) => (field.type === 'money' ? Number(Boolean(v.value.currency)) : field.type === 'date' ? v.value.length + Number(v.zone) : field.type === 'text' ? v.key.split(' ').length : 0);
        const groups = [];
        for (const x of said.map((e, i) => ({ ...e, i })).sort((a, b) => exact(b.v) - exact(a.v) || a.i - b.i)) {
            const fits = groups.filter((g) => g.every((y) => same(field.type, y.v, x.v)));
            const g = fits.length === 1 ? fits[0] : fits.find((f) => f.some((y) => y.v.key === x.v.key));
            if (g) g.push(x); else groups.push(Object.assign([x], { vague: fits.length > 1 }));
        }
        const shaped = groups.map((g) => {
            const cited = [...new Set(g.map((x) => x.n))].sort((a, b) => a - b), values = g.map((x) => x.v);
            // The most telling way of saying it: a price with its currency, a day with its hour, the name most pages use.
            const best = field.type === 'text' ? values.slice().sort((a, b) => values.filter((x) => x.key === b.key).length - values.filter((x) => x.key === a.key).length)[0] : values[0];
            // Only a page that says the whole value, in its own words, speaks for it: a piece of it is listed, never counted.
            const full = [...new Set(g.filter((x) => x.whole && !x.part && x.v.key === best.key).map((x) => x.n))].sort((a, b) => a - b);
            const n = voices(full, sources), own = full.some(isOfficial);
            return { value: best.value, status: full.length && (own || n >= agree) ? 'confirmed' : 'reported', sources: cited, ...(own ? { official: true } : {}), n, vague: g.vague };
        }).sort((a, b) => Boolean(b.official) - Boolean(a.official) || b.n - a.n || b.sources.length - a.sources.length);
        const clean = ({ n: _n, vague: _vague, ...x }) => x;
        if (!shaped.length) continue;
        if (field.many) for (const x of shaped) facts.push({ field: field.name, ...clean(x) });
        else {
            // One that fits several of the others (39,600 beside two currencies) is no answer of its own.
            const [first, ...more] = shaped, rest = more.filter((x) => !x.vague);
            // Two answers with the same standing: neither is confirmed over the other.
            const tie = rest.length && Boolean(rest[0].official) === Boolean(first.official) && rest[0].n === first.n;
            facts.push({ field: field.name, ...clean(first), ...(tie ? { status: 'disputed' } : {}), ...(rest.length ? { others: rest.map(clean) } : {}) });
        }
    }
    return { facts, dropped };
}

module.exports = { read, same, support, carries, voices, ownSite, agreeOn, numberOf, moneyOf, dateOf };
