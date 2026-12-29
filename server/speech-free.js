'use strict';
/**
 * Free speech (12-28, the owner: "the google and amazon tts and etc should work"). A line a service reads aloud for a
 * person without their own key (free use, ai.speak) may use the voices' own providers (AI_FREE_SPEECH_PROVIDERS,
 * server/free-tier.js) on the network's accounts. Every such provider call is held here first, in one transaction under
 * one lock, so two lines at once never both pass what is left:
 *
 *   - the speech day/month cap (kind_spend_caps kind `speech`, seeded at $1.00 a day; no row refuses);
 *   - the provider's own caps (provider_spend_caps), counted as usage_daily plus the lines still held on it;
 *   - the person's share of a day, in characters (AI_FREE_SPEECH_CHARS_PER_DAY) and in money (AI_FREE_SPEECH_USD_PER_DAY,
 *     so a dear voice cannot use up everybody's day), except for a rank with no daily cap.
 *
 * The day is the one at the moment the lock is held, not when the line began to wait for it. A line that runs over
 * midnight counts on the day it was held; until it ends it also counts toward its provider's cap of the new day (or
 * month), because the provider's own count (usage_daily) books it on the day it ends.
 *
 * The estimate is the voice's list price per million characters (server/providers/speech.js) in whole nano-USD; a
 * voice with no price is refused. A line's hold becomes its spend when the run answers and goes back when it fails.
 * The rows (speech_free_holds) are the ledger of the day and month caps and of the share.
 */
const { AiError } = require('./util');
const { VOICES } = require('./providers/speech');
const { speechSourcesOf } = require('./free-tier');

const LOCK = "SELECT pg_advisory_xact_lock(hashtext('ai.speech-free'))";
const nano = (usd) => (usd == null ? null : Math.round(Number(usd) * 1e9));
const nextDay = (t) => { const d = new Date(t); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1); };
const dayBefore = (day) => new Date(Date.parse(`${day}T00:00:00.000Z`) - 86400000).toISOString().slice(0, 10);
const nextMonth = (t) => { const d = new Date(t); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1); };
const lang = (v) => String((v && v.locale) || '').split('-')[0].toLowerCase();
const estimateNano = (v, chars) => {
    const price = Number(v && v.price_per_million_chars_usd);
    return Number.isFinite(price) && price >= 0 ? Math.ceil(price * chars * 1000) : null;
};

function createFreeSpeech({ db, config, clock = { now: () => Date.now() } }) {
    const sources = speechSourcesOf(config.freeUse);
    const charsPerDay = Math.max(0, Number(config.freeUse && config.freeUse.speechCharsPerDay) || 0);
    const nanoPerDay = nano(config.freeUse && config.freeUse.speechUsdPerDay);   // null: no share in money
    const enabled = sources.size > 0;

    /** What the caps hold now (inside the locked transaction). */
    async function state(day) {
        const month = day.slice(0, 7);
        const kindCap = await db.prepare("SELECT daily_usd, monthly_usd FROM kind_spend_caps WHERE kind = 'speech'").get();
        const held = async (where, ...args) => Number((await db.prepare(`SELECT COALESCE(SUM(usd_nano), 0)::bigint AS n FROM speech_free_holds WHERE state IN ('held', 'spent') AND ${where}`).get(...args)).n);
        // Speech the network paid for outside free use (a service's own budget) counts toward the day too. A line a person
        // paid for is theirs; the flag is read as JSON, as a run with history off has its options rewritten by Postgres
        // (runs.js), which writes `"person_pays": true`.
        const other = async (from) => nano((await db.prepare(`SELECT COALESCE(SUM(q.cost_usd), 0) AS c FROM requests q JOIN runs r ON r.id = q.run_id
            WHERE q.operation = 'speak' AND q.status = 'ok' AND q.created_at >= ? AND COALESCE(r.options::jsonb ->> 'person_pays', '') <> 'true'
              AND NOT EXISTS (SELECT 1 FROM speech_free_holds h WHERE h.run_id = q.run_id)`).get(from)).c);
        return {
            day, month, kindCap,
            kindDay: await held('day = ?', day) + await other(`${day}T00:00:00`),
            kindMonth: await held('substr(day, 1, 7) = ?', month) + await other(`${month}-01T00:00:00`),
            providers: new Map(),
        };
    }
    async function providerState(s, key) {
        if (s.providers.has(key)) return s.providers.get(key);
        const cap = await db.prepare('SELECT daily_usd, monthly_usd FROM provider_spend_caps WHERE provider_key = ?').get(key);
        const used = async (where, arg) => nano((await db.prepare(`SELECT COALESCE(SUM(cost_usd), 0) AS c FROM usage_daily WHERE provider_key = ? AND ${where}`).get(key, arg)).c)
            + Number((await db.prepare(`SELECT COALESCE(SUM(usd_nano), 0)::bigint AS n FROM speech_free_holds WHERE state = 'held' AND provider_key = ? AND (${where} OR day = ?)`).get(key, arg, dayBefore(s.day))).n);
        const out = { cap, today: await used('day = ?', s.day), month: await used('substr(day, 1, 7) = ?', s.month) };
        s.providers.set(key, out);
        return out;
    }
    /** The first cap this estimate would pass, or null: { cap, window } . */
    async function capPassed(s, provider, est) {
        const k = s.kindCap;
        if (!k) return { cap: 'speech', window: 'day' };
        if (k.daily_usd != null && s.kindDay + est > nano(k.daily_usd)) return { cap: 'speech', window: 'day' };
        if (k.monthly_usd != null && s.kindMonth + est > nano(k.monthly_usd)) return { cap: 'speech', window: 'month' };
        const p = await providerState(s, provider);
        if (p.cap && p.cap.daily_usd != null && p.today + est > nano(p.cap.daily_usd)) return { cap: provider, window: 'day' };
        if (p.cap && p.cap.monthly_usd != null && p.month + est > nano(p.cap.monthly_usd)) return { cap: provider, window: 'month' };
        return null;
    }
    /** A cheaper voice of the same language that every cap would let through now (it is named, never switched to). */
    async function cheaperVoice(s, voice, chars, left = Infinity) {
        const price = voice.price_per_million_chars_usd;
        const same = Object.values(VOICES).filter((v) => v.id !== voice.id && sources.has(v.provider) && v.price_per_million_chars_usd < price
            && (lang(v) === lang(voice) || lang(v) === 'multi')).sort((a, b) => a.price_per_million_chars_usd - b.price_per_million_chars_usd);
        for (const v of same) { const est = estimateNano(v, chars); if (est <= left && !(await capPassed(s, v.provider, est))) return v.id; }
        return null;
    }

    /**
     * One run's holds. `unlimited`: a rank with no daily cap (abuse admission exempt 'rank'), held by the caps only.
     * reserve() runs right before each provider call (the pool's onRoute) and throws the refusal; settle() runs once.
     */
    function begin({ runId, subject, unlimited = false }) {
        const ids = [];
        async function reserve(meta = {}) {
            const voice = VOICES[meta.model];
            if (!voice || !sources.has(String(meta.provider || '').toLowerCase())) return;   // stub, local: not network money
            const chars = Math.max(1, Number(meta.characters) || 0);
            const est = estimateNano(voice, chars);
            if (est == null) throw new AiError(503, 'provider.unavailable', `The voice ${voice.id} has no known price, so it cannot be read for free.`);
            const id = `${runId}:${ids.length + 1}`;
            await db.tx(async () => {
                await db.prepare(LOCK).get();
                const at = clock.now();   // inside the lock: a line that waited over midnight is the new day's
                const day = new Date(at).toISOString().slice(0, 10);
                if (!unlimited) {
                    const mine = await db.prepare("SELECT COALESCE(SUM(chars), 0)::bigint AS n, COALESCE(SUM(usd_nano), 0)::bigint AS usd FROM speech_free_holds WHERE subject = ? AND day = ? AND state IN ('held', 'spent')").get(subject, day);
                    const used = Number(mine.n), usd = Number(mine.usd);
                    if (used + chars <= charsPerDay && nanoPerDay != null && usd + est > nanoPerDay) {
                        const retry = nextDay(at);
                        const cheaper = await cheaperVoice(await state(day), voice, chars, nanoPerDay - usd);
                        throw new AiError(402, 'ai.allowance_spent', `Your free cloud voices for today are used. They start again at midnight UTC${cheaper ? '; a plainer voice lasts longer' : ''}.`,
                            { retry_after_seconds: Math.max(1, Math.ceil((retry - at) / 1000)), explain: { speech_free: { refused: 'share', used_usd: usd / 1e9, usd_per_day: nanoPerDay / 1e9,
                                retry_at: new Date(retry).toISOString(), ...(cheaper ? { cheaper_voice: cheaper } : {}) } } });
                    }
                    if (used + chars > charsPerDay) {
                        const retry = nextDay(at);
                        throw new AiError(402, 'ai.allowance_spent', `Your free cloud voice reading for today is used (${used} of ${charsPerDay} characters). It starts again at midnight UTC.`,
                            { retry_after_seconds: Math.max(1, Math.ceil((retry - at) / 1000)), explain: { speech_free: { refused: 'share', used_chars: used, chars_per_day: charsPerDay, retry_at: new Date(retry).toISOString() } } });
                    }
                }
                const s = await state(day);
                const passed = await capPassed(s, voice.provider, est);
                if (passed) {
                    const retry = passed.window === 'month' ? nextMonth(at) : nextDay(at);
                    const cheaper = await cheaperVoice(s, voice, chars);
                    const when = passed.window === 'month' ? 'on the 1st of next month (UTC)' : 'at midnight UTC';
                    throw new AiError(429, 'ai.speech_cap_reached', `Cloud voices have used what OpenVibe spends on them this ${passed.window}. They start again ${when}.`,
                        { retry_after_seconds: Math.max(1, Math.ceil((retry - at) / 1000)),
                            explain: { speech_free: { refused: 'cap', cap: passed.cap, window: passed.window, retry_at: new Date(retry).toISOString(), ...(cheaper ? { cheaper_voice: cheaper } : {}) } } });
                }
                await db.prepare(`INSERT INTO speech_free_holds (id, run_id, subject, provider_key, voice, day, chars, usd_nano, state, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'held', ?)`).run(id, runId, subject, voice.provider, voice.id, day, chars, est, new Date(at).toISOString());
            });
            ids.push(id);
        }
        /** The last held line answered (it is the spend); every other one goes back. Nothing answered: all go back. */
        async function settle(answered) {
            if (!ids.length) return;
            const spent = answered ? ids[ids.length - 1] : null;
            await db.prepare(`UPDATE speech_free_holds SET state = CASE WHEN id = ? THEN 'spent' ELSE 'released' END
                WHERE run_id = ? AND state = 'held'`).run(spent, runId);
        }
        return { reserve, settle };
    }

    /** The speech cap and what counts toward it today and this month (read only, for the console). */
    async function summary() {
        const s = await state(new Date(clock.now()).toISOString().slice(0, 10));
        const usd = (n) => Number(n) / 1e9;
        return { kind: 'speech', daily_usd: s.kindCap ? s.kindCap.daily_usd : null, monthly_usd: s.kindCap ? s.kindCap.monthly_usd : null,
            set: Boolean(s.kindCap), today_usd: usd(s.kindDay), month_usd: usd(s.kindMonth) };
    }

    return { enabled, begin, summary };
}

module.exports = { createFreeSpeech };
