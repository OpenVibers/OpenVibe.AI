'use strict';
/**
 * "Stop at $X a day" on one of a person's own provider keys (change list 14).
 *
 * The limit is budget_usd_day on the key's subject_credentials row (null or 0: no limit, and the key behaves as it
 * always did). Today's use is what the provider's answers on that key said was used: the request log's cost_usd for
 * the key's spend key (tokens from the answer's usage, priced by AI_PRICING_JSON), counted from midnight in the time
 * zone the person saved with the limit (budget_tz; a row saved before it has none and counts the UTC day). An answer
 * from a model AI_PRICING_JSON does not price (no entry, no default) is never taken for free: the limit counts its
 * tokens at the standard rates (AI_INPUT_COST_PER_MTOK / AI_OUTPUT_COST_PER_MTOK); a model priced at 0 counts 0.
 *
 * hold() is taken right before a request is sent on the key and given back once its answer is logged. Its place among
 * the running requests is taken before today's use is read, so a request that ends while that read is out is in the
 * read or counted as running, never neither:
 *   - at or over the limit, the request is refused with "Your daily limit for this key is reached" (429);
 *   - a request already running is never stopped: the limit stops the next one;
 *   - several at once: a request may start beside running ones only while the day's use plus every running request,
 *     each counted as the largest single request seen on the key this week, stays under the limit. Otherwise only one
 *     runs at a time, so at most one request ever goes past the limit.
 * At 80 percent of the limit the key is marked once for that day (limit_notice_day), which the key list shows; when a
 * request ends the day's use is read again, so requests that ran side by side are all in it.
 * The running count lives in this process: OpenVibe.AI runs as one service process (openvibe-ai.service).
 */
const { AiError } = require('./util');
const { tableEntry } = require('./providers/rate-cards');

const NOTICE_SHARE = 0.8;
const WEEK_MS = 7 * 86400000;
const iso = (ms) => new Date(ms).toISOString();

function validTimeZone(tz) {
    if (typeof tz !== 'string' || !/^[A-Za-z0-9_+/-]{1,64}$/.test(tz)) return false;
    try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

const formats = new Map();
function partsAt(ms, tz) {
    let f = formats.get(tz);
    if (!f) {
        f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
        formats.set(tz, f);
    }
    const p = {};
    for (const x of f.formatToParts(new Date(ms))) p[x.type] = x.value;
    return { y: Number(p.year), m: Number(p.month), d: Number(p.day), h: Number(p.hour) % 24, mi: Number(p.minute), s: Number(p.second) };
}
const offsetAt = (ms, tz) => {
    const p = partsAt(ms, tz);
    return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000;
};
function startOfDay(ms, tz) {
    const p = partsAt(ms, tz);
    const midnight = Date.UTC(p.y, p.m - 1, p.d);
    let start = midnight - offsetAt(ms, tz);
    start = midnight - offsetAt(start, tz);   // the offset at midnight itself, on a day the clocks change
    return { day: `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`, start };
}
/** The person's day around `ms`: { day: 'YYYY-MM-DD', zone, startMs, endMs }. An unknown zone counts the UTC day. */
function dayWindow(ms, tz) {
    const zone = validTimeZone(tz) ? tz : 'UTC';
    const { day, start } = startOfDay(ms, zone);
    return { day, zone, startMs: start, endMs: startOfDay(start + 26 * 3600000, zone).start };
}

const money = (n) => `$${Number(n).toFixed(2)}`;
const round6 = (n) => Math.round(Number(n) * 1e6) / 1e6;

function createKeyDayLimit({ db, clock = { now: () => Date.now() }, keyOf, pricing = {} }) {
    const running = new Map();   // spend key -> requests on it that hold() let start and that have not ended
    const limitOf = (row) => (row && row.budget_usd_day != null && Number(row.budget_usd_day) > 0 ? Number(row.budget_usd_day) : null);
    // The rates an answer from an unpriced model counts at (per million tokens), and whether a model has a price at all.
    const flatIn = Number(pricing.inputPerMtok) || 0;
    const flatOut = Number(pricing.outputPerMtok) || 0;
    const priced = (model) => Boolean(tableEntry(pricing.table, model));

    /** Today's use on the key. A failed read throws: it never counts as nothing used. */
    async function usage(row) {
        const now = clock.now();
        const w = dayWindow(now, row.budget_tz);
        const today = iso(w.startMs);
        // Per model, so an unpriced model's answers (cost 0) are counted at the standard rates and a priced one's as logged.
        const flat = '(tokens_in * CAST(? AS double precision) + tokens_out * CAST(? AS double precision)) / 1000000.0';
        const rows = await db.prepare(`SELECT model_key,
                COALESCE(SUM(CASE WHEN created_at >= ? THEN cost_usd ELSE 0 END), 0) AS used,
                COALESCE(SUM(CASE WHEN created_at >= ? AND cost_usd = 0 THEN ${flat} ELSE 0 END), 0) AS used_flat,
                COALESCE(MAX(cost_usd), 0) AS largest,
                COALESCE(MAX(CASE WHEN cost_usd > 0 THEN cost_usd ELSE ${flat} END), 0) AS largest_flat,
                COALESCE(SUM(CASE WHEN created_at >= ? AND cost_usd = 0 AND tokens_in + tokens_out > 0 THEN 1 ELSE 0 END), 0) AS unpriced
            FROM requests WHERE provider_key = ? AND status = 'ok' AND created_at >= ? AND created_at < ? GROUP BY model_key`)
            .all(today, today, flatIn, flatOut, flatIn, flatOut, today, keyOf(row), iso(Math.min(w.startMs, now - WEEK_MS)), iso(w.endMs));
        if (!Array.isArray(rows)) throw new Error('the day\'s use of the key could not be read');
        let used = 0; let largest = 0; let unpriced = 0;
        for (const r of rows) {
            const has = priced(r.model_key);
            used += (Number(r.used) || 0) + (has ? 0 : Number(r.used_flat) || 0);
            largest = Math.max(largest, Number(has ? r.largest : r.largest_flat) || 0);
            if (!has) unpriced += Number(r.unpriced) || 0;
        }
        return { ...w, used, largest, unpriced };
    }

    function refuse(row, u, limit, busy) {
        const resets = new Date(u.endMs).toISOString();
        return new AiError(429, 'quota.exceeded', busy
            ? 'Your daily limit for this key is nearly reached and another request on it is still running. Try again in a moment.'
            : `Your daily limit for this key is reached: ${money(u.used)} of ${money(limit)} today. It starts again at midnight (${u.zone}).`, {
            retry_after_seconds: busy ? 5 : Math.max(60, Math.ceil((u.endMs - clock.now()) / 1000)),
            quota: { scope: 'credential' },
            limit: { provider: row.provider, usd_per_day: limit, used_usd_today: round6(u.used), time_zone: u.zone, resets_at: resets, busy: Boolean(busy) },
        });
    }

    /** Marks the key's 80 percent notice for this day; true only for the one call that marked it. */
    async function noticeOnce(row, u, limit) {
        if (u.used < NOTICE_SHARE * limit) return false;
        const r = await db.prepare('UPDATE subject_credentials SET limit_notice_day = ? WHERE owner = ? AND subject = ? AND provider = ? AND (limit_notice_day IS NULL OR limit_notice_day <> ?)')
            .run(u.day, row.owner, row.subject, row.provider, u.day);
        return r.changes > 0;
    }

    /** The admission check (no hold): throws at the limit. */
    async function check(row) {
        const limit = limitOf(row);
        if (limit == null) return null;
        const u = await usage(row);
        if (u.used >= limit) throw refuse(row, u, limit, false);
        return u;
    }

    /** Right before a request is sent: null without a limit, else { done() } to give back once its answer is logged. */
    async function hold(row) {
        const limit = limitOf(row);
        if (limit == null) return null;
        const key = keyOf(row);
        // The place is taken before today's use is read: a request that ends while the read is out has its cost in the
        // read or is counted as running here, never neither (two requests at once never both pass the limit).
        const before = running.get(key) || 0;
        running.set(key, before + 1);
        let ended = false;
        const release = () => {
            if (ended) return;
            ended = true;
            const left = (running.get(key) || 1) - 1;
            if (left > 0) running.set(key, left); else running.delete(key);
        };
        let u;
        try {
            u = await usage(row);
            if (u.used >= limit) throw refuse(row, u, limit, false);
            if (before > 0 && !(u.largest > 0 && u.used + (before + 1) * u.largest < limit)) throw refuse(row, u, limit, true);
        } catch (err) {
            release();
            throw err;
        }
        await noticeOnce(row, u, limit).catch(() => false);
        return {
            async done() {
                if (ended) return;
                release();
                // Read again: requests that ran beside this one are in the day's use too.
                await usage(row).then((now) => noticeOnce(row, now, limit)).catch(() => false);
            },
        };
    }

    /** What the key list shows beside a key: the limit, today's use and the day's notice. */
    async function view(row) {
        const limit = limitOf(row);
        const u = await usage(row);
        return {
            usd_per_day: limit, used_usd_today: round6(u.used), time_zone: u.zone, day: u.day, resets_at: iso(u.endMs),
            reached: limit != null && u.used >= limit,
            notice: limit != null && row.limit_notice_day === u.day ? `You have used ${Math.round(Math.min(u.used / limit, 1) * 100)}% of today's limit for this key.` : null,
            unpriced_today: u.unpriced,
        };
    }

    return { check, hold, view, usage, limitOf };
}

module.exports = { createKeyDayLimit, dayWindow, validTimeZone, NOTICE_SHARE };
