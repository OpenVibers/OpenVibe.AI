'use strict';
/**
 * When sources agree (server/search/find.js). A model reads the pages and says which page gives which value; everything
 * after that is decided here, in code:
 *
 *   1. A value is read into its type ("¥39,600", "39,600 yen" and "JPY 39600" are one price).
 *   2. A page counts for a value only when the page's own text has it, whole, in one place: the amount with its sign and
 *      the currency written beside it, the day with its year beside it, its hour beside that day in the zone the page
 *      writes there, the whole code, the whole address. Nothing is filled in from elsewhere: not a currency the page names
 *      at its top, not a "$" taken for US dollars, not a year from the page's date. A page that leaves a part out is a
 *      source for the part it says, never a voice that confirms the whole; one that says another sign, currency, year,
 *      hour or zone there does not count, nor does a number that is a piece of a range or a code (10-30, TB-30).
 *   3. Pages of one site are one voice, and so are two pages that carry the same text, however short.
 *   4. A value is `confirmed` by the maker's or the shop's own site saying all of it, or by `agree` separate voices that do (2 unless asked);
 *      else it is `reported`. A value that is not a whole fact itself (a price without its currency, an hour without its
 *      zone) is never confirmed, however many pages give it. When pages give different values every one is kept, the best supported first; a vague one
 *      ("39,600", "December 21") joins the exact one it fits, and never two that contradict each other. Prices in two
 *      currencies are two facts, not a dispute; an amount whose currency no page tells is one more, marked unknown.
 */
const { siteOf, words } = require('./fusion');

const { numberOf, moneyOf, unitOf, supportAmount, tidy, withoutPrices } = require('./find-amounts');
const { dateOf, supportDate } = require('./find-dates');
const { kanaOf, inKana, startBefore } = require('./find-kana');

const flat = (s) => String(s == null ? '' : s).normalize('NFKC').toLowerCase();
const bare = (s) => flat(s).normalize('NFD').replace(/\p{M}+/gu, '');
const plain = (s) => bare(s).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

const TRACKING = /^(utm_\w+|gclid|fbclid|msclkid|igshid|mc_[a-z]+|ref|ref_src|si)$/i;
/** An address as a key: its site, its path and what it asks for, without the parts that only follow a visitor. */
function urlKey(u) {
    const asks = [...u.searchParams].filter(([k]) => !TRACKING.test(k)).map(([k, v]) => `${k}=${v}`).sort().join('&');
    return `${u.host.replace(/^www\./, '')}${u.pathname.replace(/\/+$/, '')}${asks ? `?${asks}` : ''}${u.hash.length > 1 && !u.hash.startsWith('#:~:') ? u.hash : ''}`;
}
function urlOf(raw) {
    try { const u = new URL(String(raw).trim()); return u.protocol === 'https:' || u.protocol === 'http:' ? u : null; } catch { return null; }
}

// A code: its letters and digits, with a "-" where a separator stands between two digits or two letters (A1-12 is no A11-2;
// TB-0A2X and TB0A2X are one), and with its "+" (QX200+ is no QX200).
const JOIN = '[-\u2010-\u2015\u2212\ufe58\ufe63\uff0d_./]', kind = (c) => (/\p{N}/u.test(c) ? 'n' : /\p{L}/u.test(c) ? 'l' : 'x');
function codeKey(raw) {
    const t = bare(tidy(raw)).trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}+]+$/gu, '');
    return t.replace(new RegExp(`(?:\\s|${JOIN})+`, 'gu'), (sep, i) => (kind(t[i - 1]) === kind(t[i + sep.length]) ? '-' : '')).replace(/[^\p{L}\p{N}+-]/gu, '');
}
const CJK = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}', ALNUM = `(?:(?![${CJK}])[\\p{L}\\p{N}])`;
const LABEL = /^(?:sku|ref|id|no|upc|ean|mpn|gtin|pn|art|nr|cod|the|and|for|new|our)$/i;
/**
 * A code is whole on the page, never a piece of a longer one: TB0A2X is not in TB0A2XYZ, TB0A2X-001, TB0A2X+ nor
 * TB0A2X 001. Beside another word that reads like a part of a code or a model name (TB 0A2X, QX200 Pro) it is a guess.
 */
function supportCode(v, page) {
    const cased = tidy(page).normalize('NFD').replace(/\p{M}+/gu, '').replace(/[™®©]/g, ' '), chars = [...v.key];
    const wrote = [...bare(tidy(v.text))].join('');
    const pattern = (spaces) => chars.map((c, i) => {
        if (c === '-') return `(?:\\s|${JOIN})`;
        const next = chars[i + 1], change = next && next !== '-' && next !== '+' && kind(c) !== kind(next);
        return c.replace(/[+]/g, '\\+') + (change ? `(?:${spaces ? '\\s|' : ''}${JOIN})?` : '');
    }).join('');
    const find = (spaces) => [...cased.matchAll(new RegExp(`(?<!${ALNUM}|${ALNUM}${JOIN})${pattern(spaces)}(?!${ALNUM}|${JOIN}${ALNUM}|\\+|\\s\\d)`, 'giu'))];
    const spaced = /[\p{L}\p{N}]\s[\p{L}\p{N}]|[\p{L}\p{N}][^\p{L}\p{N}\s][\p{L}\p{N}]/u.test(wrote);   // a value written in parts may be so on the page
    const strict = find(spaced), hits = strict.length ? strict : find(true);
    if (!hits.length) return null;
    const whole = strict.some((hit) => {
        const after = cased.slice(hit.index + hit[0].length, hit.index + hit[0].length + 24), before = cased.slice(Math.max(0, hit.index - 24), hit.index);
        if (!new RegExp(`^(?:$|[\\s)\\]}"'”’»」』】.,;:!?…、。|${CJK}])`, 'u').test(after)) return false;
        const next = /^\s?\(?([\p{L}\p{N}]+)/u.exec(after), prev = /(?:^|[^\p{L}\p{N}])([\p{L}\p{N}]+)\s$/u.exec(before);
        const part = (w) => (/\d/.test(w) && /[a-z]/i.test(w)) || (/^[A-Z]{1,3}$/.test(w) && !LABEL.test(w));
        if (next && (part(next[1]) || /^\d/.test(next[1]) || /^(?:plus|pro|max|ultra|lite|mini|se|ii|iii|iv)$/i.test(next[1]))) return false;
        return !(prev && (kind(v.key[0]) === 'n' ? part(prev[1]) || /\d/.test(prev[1]) : /\d/.test(prev[1]) && /[a-z]/i.test(prev[1])));
    });
    return { value: v, whole };
}

/** What the model wrote, as its field's type: { value (answered), key (what equal values share) }; null when it is not one. */
function read(type, raw) {
    if (typeof raw !== 'string' && !(typeof raw === 'number' && Number.isFinite(raw))) return null;   // an object or a list is no value
    const text = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim().slice(0, 300);
    if (!text) return null;
    if (type === 'number') { const n = numberOf(text); return n == null ? null : { value: n, key: String(n), unit: unitOf(text), text }; }
    if (type === 'money') { const m = moneyOf(text); return m && { value: m, key: `${m.currency || ''}:${m.amount}`, unit: unitOf(text), text }; }
    if (type === 'date') { const d = dateOf(text); return d && { value: d.at || d.day, key: d.at && d.zone ? new Date(d.at).toISOString() : d.at || d.day, day: d.day, zone: d.zone === true, ...(d.zone ? { offset: d.offset } : {}), text }; }
    if (type === 'url') { const u = urlOf(text); return u && !u.username && !u.password && { value: u.href, key: urlKey(u), text }; }
    if (type === 'code') { const key = codeKey(text); return key && { value: text, key, text }; }
    const key = plain(text);
    return key ? { value: text, key, text } : null;
}

/** Whether two values of a field say the same thing. */
function same(type, a, b) {
    if (a.unit && b.unit && a.unit !== b.unit) return false;   // 30 GB and 30 TB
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

/**
 * What a page's own words say of a value: null, or { value, whole }. value is what the page carries of it (an amount
 * without its currency, a day without its hour); whole is false when a part of it is the model's reading, not the page's.
 * Text is judged by the model alone: a Japanese page and an English value.
 */
function support(type, v, { title = '', text = '', url = '', published = null } = {}, field = null) {
    if (type === 'text') return { value: v, whole: true };
    const page = `${title || ''}\n${text || ''}`;
    if (type === 'number' || type === 'money') return supportAmount(type, v, page, { earlier: Boolean(field && field.earlier), url });
    if (type === 'date') return supportDate(v, page, published);
    if (type === 'url') {
        const said = [url, ...(page.match(/(?:https?:\/\/)?(?:[\p{L}\p{N}-]+\.)+\p{L}{2,}(?::\d+)?(?:[/?][^\s"'<>）)\]]*)?/giu) || [])]
            .map((x) => urlOf(/^https?:\/\//i.test(x) ? x : `https://${x}`) || urlOf(`https://${x}`)).filter(Boolean);
        return said.some((u) => urlKey(u) === v.key || urlKey(urlOf(u.href.replace(/[.,;:!?]+$/, '')) || u) === v.key) ? { value: v, whole: true } : null;
    }
    return supportCode(v, page);
}
const carries = (type, v, page) => Boolean(support(type, v, typeof page === 'string' ? { text: page } : page));
/** Whether a value is a whole fact by itself: a price with its currency, a moment with its zone. */
const complete = (type, v) => (type === 'money' ? Boolean(v.value.currency) : type === 'date' ? !String(v.value).includes('T') || v.zone === true : true);

/** A text's words, with two-letter pieces where a script writes none between them. */
function piecesOf(text) {
    const t = String(text || '').slice(0, 4000), out = new Set(words(t));
    for (const [run] of t.matchAll(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]{2,}/gu)) for (let i = 0; i + 2 <= run.length; i++) out.add(run.slice(i, i + 2));
    return out;
}
const RUN = /\p{N}+|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]+|\p{L}+/gu;
const NOT_A_NAME = new Set(['the', 'an', 'and', 'or', 'of', 'by', 'for', 'with', 'new', 'de', 'la', 'le', 'el', 'und', 'der', 'die']);
/** A name's pieces in order: its words and numbers, two-letter pieces where a script writes no spaces ("6-inch" is 6, inch). */
function namePieces(text) {
    const out = [];
    for (const [w] of plain(String(text || '').slice(0, 8000)).matchAll(RUN)) {
        if (/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u.test(w)) for (let i = 0; i + 2 <= Math.max(2, w.length); i++) out.push(w.slice(i, i + 2));
        else if ((/\d/.test(w) || w.length > 1) && !NOT_A_NAME.has(w)) out.push(w);
    }
    return out;
}
/**
 * Whether what was given (a page's words, what a photo shows, the asker's words) names a thing: at least half of its own
 * name (not its maker's) is there, and none of its numbers meets another one in the same place ("Air Max 90" is not named
 * by "Air Max 1"; "Moc Toe Mid" is not by a post that only says "timberland"; "6-inch Premium Waterproof Boots" is not by
 * one about the Sonic × Timberland 6-inch boot). A word of the name written in katakana is there as well (find-kana.js):
 * a Japanese post that writes "ウォータープルーフブーツ" says "Waterproof Boots". A price is none of its numbers: the 2 of
 * "¥2,000" is no Sonic Boots 2, nor is a count: the 2 of "（2色）" is two colours.
 */
function namedBy(name, maker, given) {
    const theirs = new Set(namePieces(maker)), all = namePieces(name), has = new Set(namePieces(withoutAmounts(given))), kana = kanaOf(given);
    const own = [...new Set(all)].filter((w) => !theirs.has(w));
    if (!own.length) return false;
    return !clashes(name, given) && own.filter((w) => has.has(w) || inKana(w, kana)).length * 2 >= own.length;
}
// Where clashes took a price or a count out (withoutAmounts): a number after it is not the one written next after the words
// before it ("ソニック ブーツ ¥1,000（2色）" writes no 2 after ブーツ; the 2 is a count of colours).
const GAP = '\ue000';
// A count is no model number either, wherever the price is, or with none: a number a counter follows ("2色", "3 サイズ",
// "2足"), in any script, and one an opening bracket holds before a word that counts ("(2 colours)", "(90 sizes)"). Outside a
// bracket an English count word is left alone, since it may be the model's own ("the Air Max 90 colourways"). Outside a
// bracket, a counter word a colon and a value follow labels a field and counts nothing: the 2 of "Sonic Boots 2 サイズ:
// 26cm" is the model's. Inside one the number is a count whatever follows: the 2 of "（2色：赤・黒）" is two colours.
const COUNTER = '(?:色|カラー|サイズ|種類|種|足|点|個|枚|着)';
const COUNTED = new RegExp(`(?<=[([]\\s?(?:全\\s?)?)\\p{N}+\\s?${COUNTER}|(?<!\\p{N})\\p{N}+\\s?${COUNTER}(?!\\p{L}*\\s?[:：]\\s*[\\p{L}\\p{N}])`
    + '|(?<=[([]\\s?)\\p{N}+\\s?(?:colou?r(?:way)?s?|sizes?|pairs?|pcs|pieces?|styles?|variants?)(?!\\p{L})', 'giu');
/** A text with its prices and counts taken out (withoutPrices, COUNTED); gap stands where one was (a space unless asked). */
const withoutAmounts = (raw, gap = ' ') => withoutPrices(raw, gap).replace(COUNTED, gap);
/** namePieces of a text, with null where a price was taken out. */
const gapped = (text) => String(text || '').split(GAP).flatMap((s, k) => (k ? [null, ...namePieces(s)] : namePieces(s)));
/**
 * A text in order for clashes: its pieces (namePieces) between katakana words, and each katakana word as one, with its
 * outline (kanaOf) and the number written next after it ("ソニック ブーツ 3" is sonic, then ブーツ with 3). Where a price was
 * taken out stands a word that is no word of any name, and no number is written next across it.
 */
function kanaWritten(text) {
    const t = String(text || '').normalize('NFKC').slice(0, 8000), out = [];
    const add = (s) => { for (const piece of gapped(s)) out.push(piece === null ? { kana: null, next: null } : { piece }); };
    let at = 0;
    for (const m of t.matchAll(/[\u30a1-\u30fa\u30fc]+/gu)) {
        add(t.slice(at, m.index));
        at = m.index + m[0].length;
        const next = /^[^\p{L}\p{N}\ue000]*(\p{N}+)/u.exec(t.slice(at));
        out.push({ kana: kanaOf(m[0])[0] || null, next: next ? next[1] : null });
    }
    add(t.slice(at));
    return out;
}
/**
 * How many words of the name, from all[i - 1] back, a text in kanaWritten order writes in a row, when all[i - 1] is
 * written in the katakana word els[j] from cut: the words before it in that word ("ウォータープルーフ" of
 * "ウォータープルーフブーツ"), then in the pieces and katakana words before ("ソニック ブーツ" is two of "Sonic Boots 2").
 * When all[i - 1] is the piece els[j] itself, cut is 0 and the walk starts at the element before it ("ソニック Boots").
 */
function phraseBack(all, i, els, j, cut) {
    let n = 1;
    for (let w = i - 2; w >= 0; w--, n++) {
        if (cut <= 0) {
            j -= 1;
            const e = els[j];
            if (!e) break;
            if ('piece' in e) { if (e.piece !== all[w]) break; continue; }
            cut = e.kana ? e.kana.key.length : -1;
        }
        cut = startBefore(all[w], els[j].kana, cut);
        if (cut < 0) break;
    }
    return n;
}
/**
 * Whether a text writes another number where the name has one: right after the words before it, in Latin letters or in
 * katakana, it writes a number and not the name's own ("Air Max 1" for "Air Max 90"; "ソニック ブーツ 3" for "Sonic Boots 2").
 * Only the places that write the most of the name's words before that number in a row decide, so a number is the same
 * model's: "ソニック ブーツ 3 / マリオ ブーツ 2" is a Sonic Boots 3 and a Mario Boots 2, no Sonic Boots 2, while a text that
 * writes the name's own number after the same words as well is no clash ("Air Max 1 and Air Max 90"). The same number
 * elsewhere on the page is none either (the 2 of "ソニック ブーツ 3（全2色）", two colours, is no Sonic Boots 2), nor a price
 * after the same words, in either script: "ソニック ブーツ ¥2,000" and "Sonic Boots $2,000" write no 2 after Boots, nor does
 * a count, before a price, after one or with none ("ソニック ブーツ（2色） ¥1,000", "Sonic Boots (2 colours)": two colours).
 */
function clashes(name, given) {
    const text = withoutAmounts(given, GAP).slice(0, 8000), all = namePieces(name), there = gapped(text), els = kanaWritten(text);
    return all.some((w, i) => {
        if (!/^\d+$/.test(w) || i === 0) return false;
        const seen = [];   // [how many of the name's words before w are written in a row there, the number written next]
        there.forEach((x, j) => {
            if (x !== all[i - 1] || !/^\d+$/.test(there[j + 1] || '')) return;
            let n = 1;
            while (n < i && there[j - n] === all[i - 1 - n]) n++;
            seen.push([n, there[j + 1]]);
        });
        els.forEach((e, j) => {
            // A Latin word before the number is walked back the same way as a katakana one: "ソニック ブーツ 3 / ソニック Boots 2"
            // writes two of the name's words before 2 as well as before 3.
            if ('piece' in e) {
                const after = els[j + 1];
                if (e.piece === all[i - 1] && after && /^\d+$/.test(after.piece || '')) seen.push([phraseBack(all, i, els, j, 0), after.piece]);
                return;
            }
            if (!e.kana || !/^\d+$/.test(e.next || '')) return;
            const from = startBefore(all[i - 1], e.kana, e.kana.key.length);
            if (from >= 0) seen.push([phraseBack(all, i, els, j, from), e.next]);
        });
        if (!seen.length) return false;
        const most = Math.max(...seen.map(([n]) => n));
        return !seen.some(([n, x]) => n === most && x === w);
    });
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
                    const s = Number.isInteger(n) && sources[n - 1] && support(field.type, v, sources[n - 1], field);
                    // part: the page carries only a piece of the value (the amount without its currency, the hour without its zone);
                    // told: it carries more (the currency the model left out), and speaks for that.
                    if (s) { said.push({ v: s.value, n, whole: s.whole, part: s.value !== v && !s.told, unit: s.unit || '' }); any = true; }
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
            // Only a page that says the whole value, in its own words, speaks for it: a piece of it is listed, never counted;
            // and a value that is no whole fact (a price without its currency, an hour without its zone) has no voice at all.
            // What it is an amount of goes with it: "30%" and "30 days" are no two voices for 30.
            const speak = complete(field.type, best) ? g.filter((x) => x.whole && !x.part && x.v.key === best.key) : [];
            const { full, n, own } = [...new Set(speak.map((x) => x.unit))].map((unit) => {
                const pages = [...new Set(speak.filter((x) => x.unit === unit).map((x) => x.n))].sort((a, b) => a - b);
                return { full: pages, n: voices(pages, sources), own: pages.some(isOfficial) };
            }).sort((a, b) => Number(b.own) - Number(a.own) || b.n - a.n)[0] || { full: [], n: 0, own: false };
            return { value: best.value, status: full.length && (own || n >= agree) ? 'confirmed' : 'reported', sources: cited, ...(own ? { official: true } : {}), n, vague: g.vague };
        }).sort((a, b) => Boolean(b.official) - Boolean(a.official) || b.n - a.n || b.sources.length - a.sources.length);
        const clean = ({ n: _n, vague: _vague, ...x }) => x;
        if (!shaped.length) continue;
        if (field.many) for (const x of shaped) facts.push({ field: field.name, ...clean(x) });
        else {
            // Prices in two currencies are two facts, never a dispute: each currency is answered on its own, and amounts whose
            // currency no page tells are one more, which says so. One that fits several of the others (39,600 beside two
            // currencies) is no answer of its own.
            const money = field.type === 'money', kept = money ? shaped.filter((x) => !x.vague) : shaped;
            const lists = money ? [...new Set(kept.map((x) => x.value.currency))].map((c) => kept.filter((x) => x.value.currency === c)) : [kept];
            for (const [first, ...more] of lists) {
                const rest = more.filter((x) => !x.vague);
                // Two answers with the same standing: neither is confirmed over the other.
                const tie = rest.length && Boolean(rest[0].official) === Boolean(first.official) && rest[0].n === first.n;
                facts.push({ field: field.name, ...clean(first), ...(tie ? { status: 'disputed' } : {}), ...(rest.length ? { others: rest.map(clean) } : {}), ...(money && !first.value.currency ? { unknown: ['currency'] } : {}) });
            }
        }
    }
    return { facts, dropped };
}

/**
 * Whether the pages are about the thing at all. A text value is the model's reading and no page is checked for it, so
 * a thing stands only when a page the model cites for it names it (half of its name's words, on that page), or writes one
 * of its numbers, prices, days, codes or addresses whole in its own words. Not by being at that address (the link given is
 * no proof of what it shows), and not by a bare number where the value is a price ("bake at 250 degrees" is no US$250).
 * A page about something else names nothing, nor one that writes another number where the name has one ("Air Max 1" for
 * "Air Max 90", "ソニック ブーツ 3" for "Sonic Boots 2"). A word of the name it writes in katakana it names, as namedBy counts it.
 * rows: what the model says of the thing, [{ field, value, cited }].
 */
function aboutIt(name, rows, { fields, sources, cited = [] }) {
    const want = [...piecesOf(name)], textOf = (n) => (Number.isInteger(n) && sources[n - 1] ? `${sources[n - 1].title || ''}\n${sources[n - 1].text || ''}` : '');
    // A page that writes another number where the name has one is about another thing, in any script, as namedBy says of the
    // link given: it neither names this one nor speaks for it with a price it writes.
    const other = new Set([...new Set([...cited, ...(Array.isArray(rows) ? rows : []).flatMap((r) => (r && Array.isArray(r.cited) ? r.cited : []))])].filter((n) => clashes(name, textOf(n))));
    const named = want.length && [...new Set(cited)].some((n) => {
        if (other.has(n)) return false;
        const page = textOf(n), have = piecesOf(withoutAmounts(page)), kana = kanaOf(page.slice(0, 4000));
        return want.filter((w) => have.has(w) || inKana(w, kana)).length * 2 >= want.length;
    });
    if (named) return true;
    const checked = new Map(fields.filter((f) => f.type !== 'text').map((f) => [f.name, f]));
    return (Array.isArray(rows) ? rows : []).some((row) => {
        const field = row && checked.get(row.field);
        if (!field) return false;
        try {
            const v = read(field.type, row.value);
            return Boolean(v) && [...new Set(Array.isArray(row.cited) ? row.cited : [])].some((n) => {
                const page = Number.isInteger(n) && !other.has(n) && sources[n - 1];
                const s = page && support(field.type, v, { title: page.title, text: page.text, published: page.published }, field);
                return Boolean(s && s.whole && (field.type !== 'money' || s.marked));
            });
        } catch { return false; }
    });
}

module.exports = { read, same, support, carries, complete, voices, ownSite, agreeOn, aboutIt, namedBy, numberOf, moneyOf, dateOf };
