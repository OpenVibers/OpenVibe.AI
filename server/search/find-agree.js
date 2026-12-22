'use strict';
/**
 * When sources agree (server/search/find.js). A model reads the pages and says which page gives which value; everything
 * after that is decided here, in code:
 *
 *   1. A value is read into its type ("¥39,600", "39,600 yen" and "JPY 39600" are one price).
 *   2. A page counts for a value only when the page's own text has it (numbers, prices, days, codes, addresses).
 *   3. Pages of one site are one voice, and so are two pages that carry the same text.
 *   4. A value is `confirmed` by the maker's or the shop's own site, or by `agree` separate voices (2 unless asked);
 *      else it is `reported`. When pages give different values every one is kept, the best supported first.
 */
const { siteOf, words } = require('./fusion');

const CURRENCY = [
    ['JPY', /¥|￥|円|\bjpy\b|\byen\b/i], ['CNY', /\bcny\b|\brmb\b|元/i], ['KRW', /₩|원|\bkrw\b/i], ['EUR', /€|\beur\b|\beuros?\b/i], ['GBP', /£|\bgbp\b|\bpounds?\b/i],
    ['CAD', /\bcad\b|\bca\$|\bc\$/i], ['AUD', /\baud\b|\bau?\$/i], ['USD', /\$|\busd\b|\bdollars?\b/i],
];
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
    const find = (text) => [...text.matchAll(/(?<![\d.])(\d+(?:\.\d+)?)(?:\s*(million|billion|万|[kmb])(?![a-z\d]))?/g)];
    const all = [find(joined(raw)), find(joined(raw, "[,'’ ]"))].find((x) => x.length === 1);
    if (!all) return null;
    const by = { k: 1e3, m: 1e6, million: 1e6, b: 1e9, billion: 1e9, 万: 1e4 }[all[0][2]] || 1;
    return Math.round(Number(all[0][1]) * by * 1e6) / 1e6;
}
function moneyOf(raw) {
    const amount = numberOf(raw);
    if (amount == null) return null;
    const hit = CURRENCY.find(([, re]) => re.test(String(raw)));
    return { amount, currency: hit ? hit[0] : null };
}
/** A day ("2026-12-23") or a moment with its zone ("2026-12-21T10:00+09:00"), as the model is asked to write them. */
function dateOf(raw) {
    const m = /^(\d{4})-(\d{2})(?:-(\d{2})(?:[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?)?)?$/.exec(String(raw).trim());
    if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) return null;
    const day = m[3] ? `${m[1]}-${m[2]}-${m[3]}` : `${m[1]}-${m[2]}`;
    if (m[3] && new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day) return null;
    if (m[4] == null) return { day, at: null };
    const zone = m[6] ? (m[6] === 'Z' || m[6].includes(':') ? m[6] : `${m[6].slice(0, 3)}:${m[6].slice(3)}`) : '';
    const text = `${day}T${m[4]}:${m[5]}${zone}`;
    if (Number.isNaN(Date.parse(zone ? text : `${text}Z`))) return null;
    return { day, at: text, zone: Boolean(zone) };
}
function urlOf(raw) {
    try { const u = new URL(String(raw).trim()); return u.protocol === 'https:' || u.protocol === 'http:' ? u : null; } catch { return null; }
}

/** What the model wrote, as its field's type: { value (answered), key (what equal values share) }; null when it is not one. */
function read(type, raw) {
    const text = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim().slice(0, 300);
    if (!text) return null;
    if (type === 'number') { const n = numberOf(text); return n == null ? null : { value: n, key: String(n), text }; }
    if (type === 'money') { const m = moneyOf(text); return m && { value: m, key: `${m.currency || ''}:${m.amount}`, text }; }
    if (type === 'date') { const d = dateOf(text); return d && { value: d.at || d.day, key: d.at && d.zone ? new Date(d.at).toISOString() : d.at || d.day, day: d.day, text }; }
    if (type === 'url') { const u = urlOf(text); return u && { value: u.href, key: `${u.hostname.replace(/^www\./, '')}${u.pathname.replace(/\/$/, '')}`, text }; }
    if (type === 'code') { const key = plain(text).replace(/ /g, ''); return key && { value: text, key, text }; }
    const key = plain(text);
    return key ? { value: text, key, text } : null;
}

/** Whether two values of a field say the same thing. */
function same(type, a, b) {
    if (a.key === b.key) return true;
    if (type === 'money') return a.value.amount === b.value.amount && (!a.value.currency || !b.value.currency);   // one page left the currency out
    if (type === 'date') return (!a.value.includes('T') || !b.value.includes('T')) && (a.day.startsWith(b.day) || b.day.startsWith(a.day));   // a day, and an hour of it
    if (type !== 'text') return false;
    const x = new Set(a.key.split(' ')), y = new Set(b.key.split(' '));
    const [small, big] = x.size <= y.size ? [x, y] : [y, x];
    // "Timberland" and "Timberland Japan" are one; "Air Max 1" and "Air Max 90" are not.
    if ([...small].every((w) => big.has(w))) return ![...big].some((w) => /\d/.test(w) && !small.has(w)) && small.size / big.size >= 0.34;
    return false;
}

/** Whether a page's own words carry a value. Text is judged by the model alone: a Japanese page and an English value. */
function carries(type, v, page) {
    if (type === 'text') return true;
    if (type === 'number' || type === 'money') {
        const amount = type === 'money' ? v.value.amount : v.value;
        const forms = [String(amount)];
        if (amount >= 1000 && amount % 100 === 0) forms.push(`${amount / 1000}k`, `${amount / 1000} k`);
        if (amount >= 1e4 && amount % 1000 === 0) forms.push(`${amount / 1e4}万`);
        if (amount >= 1e5 && amount % 1e4 === 0) forms.push(`${amount / 1e6}m`, `${amount / 1e6} million`);
        const texts = readings(page);
        return forms.some((x) => { const re = new RegExp(`(?<!\\d[.,'’]?)${x.replace(/\./g, '\\.')}(?:\\.0+)?(?!\\d|[.,'’]\\d)`); return texts.some((t) => re.test(t)); });
    }
    if (type === 'date') {
        const [y, m, d] = v.day.split('-').map(Number);
        const month = `(?:(?:${MONTHS[m - 1]})[a-z]*\\.?|0?${m})`, text = bare(page);
        if (!d) return text.includes(String(y)) && new RegExp(`(?<!\\d)${month}(?!\\d)`).test(text);
        return new RegExp(`(?<!\\d)0?${d}(?:st|nd|rd|th)?[\\s,./-]+(?:of\\s+)?${month}(?![\\d])|(?<!\\d)${month}[\\s,./月-]+0?${d}(?!\\d)`).test(text);
    }
    if (type === 'url') { const u = urlOf(v.value); return page.toLowerCase().includes(u.hostname.replace(/^www\./, '')); }
    return plain(page).replace(/ /g, '').includes(v.key);
}

/** The voices among pages: one per site, and pages that carry the same text are one voice wherever they are. */
function voices(numbers, sources) {
    const kept = [];
    for (const n of numbers) {
        const s = sources[n - 1], site = siteOf(s.url), w = s.words || (s.words = words(String(s.text || '').slice(0, 4000)));
        const copy = kept.some((k) => {
            if (k.site === site) return true;
            if (w.size < 40 || k.words.size < 40) return false;
            let both = 0;
            for (const x of w) if (k.words.has(x)) both++;
            return both / Math.min(w.size, k.words.size) >= 0.85;
        });
        if (!copy) kept.push({ site, words: w });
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
        const groups = [];
        for (const row of rows) {
            if (!row || row.field !== field.name) continue;
            const v = read(field.type, row.value);
            const cited = [...new Set((Array.isArray(row.cited) ? row.cited : []).filter((n) => Number.isInteger(n) && n >= 1 && n <= sources.length))]
                .filter((n) => v && carries(field.type, v, `${sources[n - 1].title || ''}\n${sources[n - 1].text || ''}\n${field.type === 'url' ? sources[n - 1].url : ''}`));
            if (!v || !cited.length) { dropped++; continue; }
            const g = groups.find((x) => x.values.some((y) => same(field.type, y, v)));
            if (g) { g.values.push(v); g.cited = [...new Set([...g.cited, ...cited])]; } else groups.push({ values: [v], cited });
        }
        const shaped = groups.map((g) => {
            const n = voices(g.cited, sources), own = g.cited.some(isOfficial);
            // The most telling way of saying it: a price with its currency, a day with its hour, the name most pages use.
            const best = g.values.slice().sort((a, b) => (field.type === 'money' ? Boolean(b.value.currency) - Boolean(a.value.currency)
                : field.type === 'date' ? b.text.length - a.text.length
                    : g.values.filter((x) => x.key === b.key).length - g.values.filter((x) => x.key === a.key).length))[0];
            return { value: best.value, status: own || n >= agree ? 'confirmed' : 'reported', sources: g.cited.sort((a, b) => a - b), ...(own ? { official: true } : {}), n };
        }).sort((a, b) => Boolean(b.official) - Boolean(a.official) || b.n - a.n || b.sources.length - a.sources.length);
        const clean = ({ n: _n, ...x }) => x;
        if (!shaped.length) continue;
        if (field.many) for (const x of shaped) facts.push({ field: field.name, ...clean(x) });
        else {
            const [first, ...rest] = shaped;
            // Two answers with the same standing: neither is confirmed over the other.
            const tie = rest.length && Boolean(rest[0].official) === Boolean(first.official) && rest[0].n === first.n;
            facts.push({ field: field.name, ...clean(first), ...(tie ? { status: 'disputed' } : {}), ...(rest.length ? { others: rest.map(clean) } : {}) });
        }
    }
    return { facts, dropped };
}

module.exports = { read, same, carries, voices, ownSite, agreeOn, numberOf, moneyOf, dateOf };
