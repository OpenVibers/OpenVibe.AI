'use strict';
/**
 * "Stop at $X a day" on one of a person's own provider keys (change list 14).
 *
 * The limit is budget_usd_day on the key's subject_credentials row (null or 0: no limit, and the key behaves as it
 * always did). Today's use is what the provider's answers on that key said was used: the request log's cost_usd for
 * the key's spend key (tokens from the answer's usage, priced by AI_PRICING_JSON; a model it does not price, by the
 * cost the provider reported or the catalog's price: server/providers/index.js ownKeyCost), counted from midnight in
 * the time zone the person saved with the limit (budget_tz; a row saved before it has none and counts the UTC day). An
 * answer still logged at 0 from a model AI_PRICING_JSON does not price (no entry, no default) is never taken for free:
 * the limit counts its tokens at the standard rates (AI_INPUT_COST_PER_MTOK / AI_OUTPUT_COST_PER_MTOK); a model
 * AI_PRICING_JSON prices at 0 counts 0, and so does an answer whose provider reported it cost $0 (an OpenRouter ':free'
 * model: requests.cost_reported). A 0 the provider did not report (a row from before that column) is not free.
 *
 * hold() is taken right before a request is sent on the key and given back once its answer is logged:
 *   - at or over the limit, the request is refused with "Your daily limit for this key is reached" (429);
 *   - a request already running is never stopped: the limit stops the next one;
 *   - on a key with a limit, requests take turns: the next one waits until the running one's answer is in the day's
 *     use, then reads it. Nothing known before an answer bounds what it costs, so this is the only way that at most
 *     one request ever goes past the limit (a key without a limit runs requests side by side, as before);
 *   - the day's use that cannot be read refuses the request (503, credential.limit_unavailable): never counted as
 *     nothing used, and, like the limit, never handed to the network instead;
 *   - an answer whose request-log row could not be written is still counted, from this process's memory, for its day.
 * Only the person sees their amounts, their limit and their time zone in a refusal (disclose: true for their own run
 * and for a service's own key, whose limit that service set); a service using the person's key reads only that the
 * limit is reached.
 * At 80 percent of the limit the key is marked once for that day (limit_notice_day), which the key list shows.
 * The turns and the unlogged answers live in this process: OpenVibe.AI runs as one service process
 * (openvibe-ai.service).
 */
const { AiError } = require('./util');
const { tableEntry } = require('./providers/rate-cards');

const NOTICE_SHARE = 0.8;
// The longest a request waits for its turn on a limited key before it is refused (a running request's own timeouts
// end it well before this).
const TURN_WAIT_MS = 5 * 60000;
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

/** The refusal when the day's use of the key cannot be read: nothing is sent on it, and nothing else is tried. */
const unreadable = () => new AiError(503, 'credential.limit_unavailable',
    'Your daily limit for this key could not be checked, so nothing was sent on it. Try again in a moment.',
    { retry_after_seconds: 30, quota: { scope: 'credential' } });
/** Any refusal that belongs to the key's daily limit (the limit reached, its turn, its read). */
const isLimitRefusal = (err) => Boolean(err && err.extra && err.extra.quota && err.extra.quota.scope === 'credential');

function createKeyDayLimit({ db, clock = { now: () => Date.now() }, keyOf, pricing = {}, turnWaitMs = TURN_WAIT_MS }) {
    const turns = new Map();      // spend key -> { waiting: [] } while a request on it holds its turn
    const unlogged = new Map();   // spend key -> [{ at, usd }]: answers the request log has no row for
    const limitOf = (row) => (row && row.budget_usd_day != null && Number(row.budget_usd_day) > 0 ? Number(row.budget_usd_day) : null);
    // The rates an answer from an unpriced model counts at (per million tokens), and whether a model has a price at all.
    const flatIn = Number(pricing.inputPerMtok) || 0;
    const flatOut = Number(pricing.outputPerMtok) || 0;
    const priced = (model) => Boolean(tableEntry(pricing.table, model));
    /** What one answer counts for, the same way usage() counts a logged one. */
    function chargeOf({ model = null, cost = 0, reported = false, tokensIn = 0, tokensOut = 0 } = {}) {
        const c = Number(cost) || 0;
        if (c > 0 || reported === true || priced(model)) return c;
        return ((Number(tokensIn) || 0) * flatIn + (Number(tokensOut) || 0) * flatOut) / 1000000;
    }

    /** Today's use on the key. A failed read throws: it never counts as nothing used. */
    async function usage(row) {
        const now = clock.now();
        const w = dayWindow(now, row.budget_tz);
        const today = iso(w.startMs);
        const key = keyOf(row);
        // Per model, so an unpriced model's answers (cost 0) are counted at the standard rates and a priced one's as logged.
        // A 0 the provider reported (cost_reported) is a free model's answer, not an unpriced one.
        const flat = '(tokens_in * CAST(? AS double precision) + tokens_out * CAST(? AS double precision)) / 1000000.0';
        const rows = await db.prepare(`SELECT model_key,
                COALESCE(SUM(cost_usd), 0) AS used,
                COALESCE(SUM(CASE WHEN cost_usd = 0 AND cost_reported = 0 THEN ${flat} ELSE 0 END), 0) AS used_flat,
                COALESCE(SUM(CASE WHEN cost_usd = 0 AND cost_reported = 0 AND tokens_in + tokens_out > 0 THEN 1 ELSE 0 END), 0) AS unpriced
            FROM requests WHERE provider_key = ? AND status = 'ok' AND created_at >= ? AND created_at < ? GROUP BY model_key`)
            .all(flatIn, flatOut, key, today, iso(w.endMs));
        if (!Array.isArray(rows)) throw new Error('the day\'s use of the key could not be read');
        let used = 0; let unpriced = 0;
        for (const r of rows) {
            const has = priced(r.model_key);
            used += (Number(r.used) || 0) + (has ? 0 : Number(r.used_flat) || 0);
            if (!has) unpriced += Number(r.unpriced) || 0;
        }
        for (const e of unlogged.get(key) || []) if (e.at >= w.startMs && e.at < w.endMs) used += e.usd;
        return { ...w, used, unpriced };
    }
    /** usage(), with a failed read turned into the limit's own refusal (never an ordinary error the router routes around). */
    const usageOrRefuse = (row) => usage(row).catch(() => { throw unreadable(); });

    function refuse(row, u, limit, disclose) {
        if (!disclose) {
            // A service using the person's key learns that the limit is reached, nothing more: not what they spent, not
            // their limit, not their time zone (which the exact time it starts again would give away).
            return new AiError(429, 'quota.exceeded', 'The daily limit on this key is reached for today.', {
                retry_after_seconds: 3600, quota: { scope: 'credential' }, limit: { provider: row.provider },
            });
        }
        return new AiError(429, 'quota.exceeded', `Your daily limit for this key is reached: ${money(u.used)} of ${money(limit)} today. It starts again at midnight (${u.zone}).`, {
            retry_after_seconds: Math.max(60, Math.ceil((u.endMs - clock.now()) / 1000)),
            quota: { scope: 'credential' },
            limit: { provider: row.provider, usd_per_day: limit, used_usd_today: round6(u.used), time_zone: u.zone, resets_at: iso(u.endMs) },
        });
    }

    /** Marks the key's 80 percent notice for this day; true only for the one call that marked it. */
    async function noticeOnce(row, u, limit) {
        if (u.used < NOTICE_SHARE * limit) return false;
        const r = await db.prepare('UPDATE subject_credentials SET limit_notice_day = ? WHERE owner = ? AND subject = ? AND provider = ? AND (limit_notice_day IS NULL OR limit_notice_day <> ?)')
            .run(u.day, row.owner, row.subject, row.provider, u.day);
        return r.changes > 0;
    }

    /** The admission check (no hold): throws at the limit, and when the day's use cannot be read. */
    async function check(row, { disclose = false } = {}) {
        const limit = limitOf(row);
        if (limit == null) return null;
        const u = await usageOrRefuse(row);
        if (u.used >= limit) throw refuse(row, u, limit, disclose);
        return u;
    }

    /** Waits for the key's turn (the running request's answer logged); a cancelled run stops waiting. */
    function takeTurn(key, signal) {
        const t = turns.get(key);
        if (!t) { turns.set(key, { waiting: [] }); return Promise.resolve(); }
        return new Promise((resolve, reject) => {
            let timer = null;
            const w = {
                go: () => { cleanup(); resolve(); },
                fail: (err) => {
                    cleanup();
                    const at = t.waiting.indexOf(w);
                    if (at >= 0) t.waiting.splice(at, 1);
                    reject(err);
                },
            };
            const onAbort = () => w.fail(new AiError(409, 'run.cancelled', 'run was cancelled'));
            function cleanup() {
                if (timer) clearTimeout(timer);
                if (signal) signal.removeEventListener('abort', onAbort);
            }
            if (signal && signal.aborted) { reject(new AiError(409, 'run.cancelled', 'run was cancelled')); return; }
            t.waiting.push(w);
            if (signal) signal.addEventListener('abort', onAbort, { once: true });
            timer = setTimeout(() => w.fail(new AiError(429, 'quota.exceeded', 'Another request on this key is still running. Try again in a moment.', { retry_after_seconds: 5, quota: { scope: 'credential' }, limit: { busy: true } })), turnWaitMs);
            if (timer.unref) timer.unref();
        });
    }
    function giveTurn(key) {
        const t = turns.get(key);
        if (!t) return;
        const next = t.waiting.shift();
        if (next) next.go(); else turns.delete(key);
    }

    /**
     * Right before a request is sent: null without a limit, else { done(answer) } to give back once its answer is
     * logged. done({ charge: { model, cost, reported, tokensIn, tokensOut }, logged: false }) counts an answer whose log
     * row was not written (reported: cost is the provider's own report, so a 0 there counts 0).
     */
    async function hold(row, { disclose = false, signal = null } = {}) {
        const limit = limitOf(row);
        if (limit == null) return null;
        const key = keyOf(row);
        await takeTurn(key, signal);
        let ended = false;
        const release = () => { if (!ended) { ended = true; giveTurn(key); } };
        let u;
        try {
            u = await usageOrRefuse(row);
            if (u.used >= limit) throw refuse(row, u, limit, disclose);
        } catch (err) {
            release();
            throw err;
        }
        await noticeOnce(row, u, limit).catch(() => false);
        return {
            async done({ charge = null, logged = true } = {}) {
                if (ended) return;
                if (charge && !logged) {
                    const usd = chargeOf(charge);
                    if (usd > 0) {
                        const now = clock.now();
                        const today = dayWindow(now, 'UTC').startMs - 2 * 86400000;
                        const kept = (unlogged.get(key) || []).filter((e) => e.at >= today);   // two days back covers every zone's day
                        kept.push({ at: now, usd });
                        unlogged.set(key, kept);
                    }
                }
                release();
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

    return { check, hold, view, usage, limitOf, chargeOf };
}

module.exports = { createKeyDayLimit, dayWindow, validTimeZone, isLimitRefusal, unreadable, NOTICE_SHARE };
