'use strict';
/**
 * Days and moments as a page writes them, for server/search/find-agree.js.
 *
 * A day is whole only where its own year is written with it, in one of the ways dates are written ("December 23, 2026",
 * "23. Dezember 2026", "2026年12月23日", "2026-12-23"). A year of the sentence before or after, of the page's foot or of the
 * page's own date is a guess. An hour is the day's whose mention it stands right beside, with nothing unexplained between
 * them ("Dec 21, 2026 deadline. Dec 22 at 10:00 JST" says no hour of the 21st), and a moment needs the zone written there.
 *
 *   dateOf(raw)                  a day or a moment as the model is asked to write them, or null
 *   supportDate(v, page)         what a page says of it: null, or { value, whole }
 */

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

/** Zones a page may write beside an hour, as minutes east of UTC: only the ones that mean one thing, in capitals ("est" is
 *  French for "is", "wet" a word). BST, CST, IST and AST are several places' zones, and none here. */
const ZONES = { UTC: 0, GMT: 0, CET: 60, CEST: 120, EET: 120, EEST: 180, MSK: 180, ICT: 420, WIB: 420, SGT: 480, HKT: 480, AWST: 480, PHT: 480,
    JST: 540, KST: 540, AEST: 600, AEDT: 660, NZST: 720, NZDT: 780, EST: -300, EDT: -240, CDT: -300, MST: -420, MDT: -360, PST: -480, PDT: -420, AKST: -540, HST: -600,
    日本時間: 540, 北京时间: 480 };
const NAMED = `(${Object.keys(ZONES).join('|')})(?![A-Za-z\\d])`, OFFSET = '(?:UTC|GMT)\\s?([+\\-\u2212])\\s?(\\d{1,2})(?::?(\\d{2}))?(?!\\d)';
const ZONE_AFTER = new RegExp(`^[\\s(]{0,3}(?:${OFFSET}|${NAMED})`), ZONE_BEFORE = new RegExp(`(?<![A-Za-z\\d])(?:${OFFSET}|${NAMED})[\\s:)]{0,3}$`);
const BARE = /^(?::\d{2}(?:\.\d+)?)?\s?(?:([+\-\u2212])(\d{2}):?(\d{2})|(Z))(?![\w:])/;
/** The zone written right after (or right before) an hour, as minutes east of UTC; undefined when none is. "10:00-12:00" is a
 *  stretch of time: an offset without a name counts only after a date written as computers do. */
function zoneBeside(after, before) {
    const bare = /\d{4}-\d{2}-\d{2}[T ]$/.test(before) && BARE.exec(after);
    if (bare) return bare[4] ? 0 : (bare[1] === '+' ? 1 : -1) * (Number(bare[2]) * 60 + Number(bare[3]));
    const m = ZONE_AFTER.exec(after.replace(/^:\d{2}(?!\d)/, '').replace(/^\s?[-\u2013~\u301c]\s?\d{1,2}[:.]\d{2}/, '')) || ZONE_BEFORE.exec(before);
    if (!m) return undefined;
    return m[4] ? ZONES[m[4]] : (m[1] === '+' ? 1 : -1) * (Number(m[2]) * 60 + Number(m[3] || 0));
}

// The months in English, German, French, Spanish, Italian, Portuguese and Dutch, without their accents: whole names and
// their usual short forms, never the beginning of another word (market, general).
const MONTHS = ['jan|january|januar|janvier|janv|enero|ene|gennaio|gen|janeiro|januari', 'feb|february|februar|fevrier|fevr|fev|febrero|febbraio|fevereiro|februari', 'mar|march|marz|maerz|mars|marzo|marco|maart|mrt',
    'apr|april|avril|avr|abril|abr|aprile', 'may|mai|mayo|maggio|mag|maio|mei', 'jun|june|juni|juin|junio|giugno|giu|junho', 'jul|july|juli|juillet|juil|julio|luglio|lug|julho',
    'aug|august|aout|agosto|ago|augustus', 'sep|sept|september|septembre|septiembre|settembre|set|setembro', 'oct|october|oktober|okt|octobre|octubre|ottobre|ott|outubro|out', 'nov|november|novembre|noviembre|novembro',
    'dec|december|dezember|dez|decembre|diciembre|dic|dicembre|dezembro'];
const YEAR = '((?:19|20)\\d{2})(?!\\d)', NTH = '(?:st|nd|rd|th|er|\\.)?', WEEKDAY = '(?:\\s?\\([^)\\d]{1,12}\\))?';

/** Where a page writes a clock time: 10:00, 10時, 10 am, 午前10時 → [[start, end]]. */
function clocksAt(text, hour, minute) {
    const mi = String(minute).padStart(2, '0'), h12 = hour % 12 || 12, am = hour < 12, half = am ? 'a' : 'p', other = am ? 'p' : 'a';
    const seconds = '(?::\\d\\d)?', not12 = hour <= 12 ? `(?!${seconds}\\s*${other}\\.?m)` : '', here = `(?<![\\d:.])(?<![$€£¥]\\s?)(?<!${am ? '午後' : '午前'}\\s?)`;   // $10.00 is no hour
    const forms = [`${here}0?${hour}(?:[:h時]\\s?|\\.)${mi}分?(?![\\d%])${not12}`, `(?<![\\d:.$€£¥])0?${h12}${minute ? `[:.]${mi}` : `(?:[:.]${mi})?`}${seconds}\\s*${half}\\.?m(?![a-z])`,
        `午${am ? '前' : '後'}\\s?0?${hour % 12}(?:時${minute ? `${mi}分` : '(?!\\d)'}|:${mi}(?!\\d))`];
    if (!minute) forms.push(`${here}0?${hour}\\s*(?:時(?!\\d)|uhr|h(?![a-z\\d])|o'clock)`);
    return forms.flatMap((f) => [...text.matchAll(new RegExp(f, 'g'))].map((x) => [x.index, x.index + x[0].length]));
}

// Any day a page writes, whichever it is; and what may stand between a day and its hour.
const ANY = MONTHS.join('|');
const MENTIONS = new RegExp(`(?<![a-z\\d])(?:${ANY})(?![a-z])\\.?[\\s,-]+\\d{1,2}(?![\\d:])|(?<![\\d:.])\\d{1,2}${NTH}[\\s-]+(?:(?:of|de|del)\\s)?(?:${ANY})(?![a-z])|\\d{1,2}月\\s?\\d{1,2}(?!\\d)日?|(?<!\\d)(?:\\d{4}[./-])?\\d{1,2}[/-]\\d{1,2}(?![\\d:])|(?<![\\d.])\\d{1,2}\\.\\d{1,2}\\.(?:\\d{4})?(?!\\d)`, 'g');
const WEEKDAYS = '(?:mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun|mo|di|mi|do|fr|sa|so|lun|mar|mer|jeu|ven|sam|dim)(?:day|sday|nesday|rsday|urday|di|edi|credi|dredi|manche|tag|ntag|enstag|ttwoch|nnerstag|eitag|mstag|nntag)?\\.?|[月火水木金土日](?:曜日?)?';
const BETWEEN = `[\\s,、・:|()\\-\u2013\u2014]|${YEAR}年?|日|${WEEKDAYS}|${Object.keys(ZONES).join('|').toLowerCase()}|gmt|午前|午後|[ap]\\.?m\\.?`;
const TO_HOUR = new RegExp(`^(?:${BETWEEN}|st|nd|rd|th|t|at|from|starts?|starting|opens?|opening|begins?|by|until|till|um|ab|uhr|a|à|las|les|alle|às|om|\\d{1,2}[:.]\\d{2}(?=\\s?[-\u2013~\u301c]))*$`);
const TO_DAY = new RegExp(`^(?:${BETWEEN}|on|of|the|am|den|le|el|il|del|uhr|[+-]\\d{1,2}(?::?\\d{2})?)*$`);

/** The day on a page: null, or { whole, spots }: whether the page writes its year with it, and where it writes that day
 *  ([[start, end, whole]]), for the hour beside it. */
function dayOn(v, text, published) {
    const [y, m, d] = v.day.split('-').map(Number);
    const word = `(?<![a-z\\d])(?:${MONTHS[m - 1]})(?![a-z])\\.?`, of = '(?:(?:of|de|del)\\s)?';
    const years = new Set([...text.matchAll(new RegExp(`(?<!\\d)${YEAR}`, 'g'))].map((x) => Number(x[1])));
    if (!d) {
        if (new RegExp(`${word}[\\s,/-]{0,2}${of}${y}(?!\\d)|(?<!\\d)${y}(?:[\\s/-]|年\\s?)${word}|(?<![\\d./-])${y}(?:[/-]|年\\s?)0?${m}(?!\\d)(?![/.-]\\d)|(?<![\\d./-])0?${m}[./-]${y}(?!\\d)`).test(text)) return { whole: true };
        return years.has(y) && new RegExp(word).test(text) ? { whole: false } : null;
    }
    // Each way of writing a day, and how its year goes before or after it.
    const named = { before: `${YEAR},?\\s$`, after: `^${WEEKDAY}(?:,?\\s${of}|[/-])${YEAR}` };
    const digits = { before: `(?<![\\d./-])${YEAR}(?:[./-]\\s?|\\s?年\\s?)$`, after: `^[./-]\\s?${YEAR}` };
    const forms = [
        [`(?<![\\d.,:/])0?${d}${NTH}[\\s/-]+${of}${word}(?!\\d)`, named, 'day'], [`${word}[\\s,/-]+0?${d}(?:st|nd|rd|th)?(?![\\d%]|[.,:]\\d)`, named], [`(?<!\\d)0?${d}\\.${word}(?!\\d)`, { ...named, after: `^\\.?\\s?${YEAR}` }, 'day'],
        [`(?<!\\d)0?${m}月\\s?0?${d}(?!\\d)日?`, { before: `${YEAR}\\s?年\\s?$`, after: `^${WEEKDAY}\\s?${YEAR}` }],
        [`(?<!\\d)0?${m}[./-]\\s?0?${d}(?!\\d)`, digits, 'month first'], [`(?<!\\d)0?${d}[./-]\\s?0?${m}(?!\\d)`, digits, 'day first'],
    ];
    let best = null;
    const spots = [];
    for (const [form, year, order] of forms) for (const hit of text.matchAll(new RegExp(form, 'g'))) {
        const lead = text.slice(Math.max(0, hit.index - 10), hit.index), rest = text.slice(hit.index + hit[0].length, hit.index + hit[0].length + 28);
        const before = new RegExp(year.before).exec(lead), after = new RegExp(year.after).exec(rest);
        const said = before ? Number(before[1]) : after ? Number(after[1]) : null;
        if (said != null && said !== y) continue;               // that day of another year
        if (before && order === 'day first') continue;          // after a year comes the month
        if (year === digits && !before && /\d[./-]\s?$/.test(lead)) continue;   // the end of a longer number: 1.12.23
        const either = year === digits && !before && d <= 12 && d !== m;   // 5/12 is May 12th to some and December 5th to others
        if (said == null) {
            const wrote = published ? Date.parse(String(published).slice(0, 10)) : NaN;
            const days = Number.isNaN(wrote) ? null : Math.abs(Date.parse(v.day) - wrote) / 864e5;
            if (days != null && days > 370) continue;            // "December 23" in a page two years old
            if (days == null && years.size && !years.has(y)) continue;
        }
        const ends = order === 'day' && /\d\s?(?:[-\u2010-\u2015\u2212~\u301c/]|to|bis|au|al|a|and|und|et|y|e)\s?$/.test(lead);   // 20-23 December 2026
        const whole = said === y && !either && !ends;            // only the year written with the day makes it whole
        best = { whole: Boolean((best && best.whole) || whole), spots };
        spots.push([hit.index, hit.index + hit[0].length, whole]);
    }
    return best;
}

/** What a page says of a day or a moment; value is what it carries of it (a day without its hour, an hour without its zone). */
function supportDate(v, page, published = null) {
    const cased = String(page).normalize('NFKC').normalize('NFD').replace(/\p{M}+/gu, ''), words = cased.toLowerCase();
    const day = dayOn(v, words, published);
    if (!day || !v.value.includes('T')) return day && { value: v, whole: day.whole };
    const zones = cased.length === words.length ? cased : '';   // a letter that grows when it is made small: no zone is read then
    const [hour, minute] = v.value.slice(11, 16).split(':').map(Number);
    let local = null, match = null;
    const touches = ([a, b], [x, y]) => a < y && x < b;
    const mentions = [...day.spots, ...[...words.matchAll(MENTIONS)].map((x) => [x.index, x.index + x[0].length]).filter((x) => !day.spots.some((y) => touches(x, y)))];
    for (const [c, e] of clocksAt(words, hour, minute)) {
        // The hour is the day's it stands beside: the one before it, else the one after it. With words between them that are
        // not explained it is a guess, and with another day's mention nearer it is that day's.
        const before = mentions.filter((x) => x[1] <= c).reduce((x, y) => (x && x[1] >= y[1] ? x : y), null), after = mentions.filter((x) => x[0] >= e).reduce((x, y) => (x && x[0] <= y[0] ? x : y), null);
        const beside = before && TO_HOUR.test(words.slice(before[1], c)) ? before : after && TO_DAY.test(words.slice(e, after[0])) ? after : null;
        const its = beside || (before && c - before[1] <= 32 ? before : after && after[0] - e <= 24 ? after : null);
        const mine = its ? day.spots.filter((x) => touches(x, its)) : [];
        if (!mine.length) continue;
        const whole = Boolean(beside) && mine.some((x) => x[2]);
        const zone = v.zone ? zoneBeside(zones.slice(e, e + 24), zones.slice(Math.max(0, c - 14), c)) : undefined;
        if (!v.zone || zone === v.offset) { match = { whole: Boolean((match && match.whole) || whole) }; continue; }
        if (zone === undefined) local = { whole: Boolean((local && local.whole) || whole) };
    }
    if (match) return { value: v, whole: match.whole };
    const at = local ? v.value.slice(0, 16) : v.day;   // the hour without its zone, or the day alone
    return { value: { value: at, key: at, day: v.day, zone: false, text: at }, whole: local ? local.whole : day.whole };
}

module.exports = { dateOf, supportDate };
