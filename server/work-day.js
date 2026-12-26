'use strict';
/**
 * GET /api/v1/work-day: what AI did for OpenVibe in the last 24 completed hours, as counts (openvibe.network/ai draws it).
 *
 *   { as_of, from, hours: 24, total, work: [{ workflow, n }], by_hour: [{ hour, n }] }
 *
 * Counts of finished runs and nothing else: no person, prompt, answer, model, target or cost. Only the workflows named in
 * WORK are counted, the sites' own work (streams, the Rundown, search, prices, news); what a person asks
 * for themselves (a chat, a completion, their own picture or profile) is not in the list, and a listed workflow run on
 * somebody's behalf (their own recipe idea, their own draft) is left out: neither is in any number here.
 * A workflow with one to four runs is `n: null`, there but not counted out, and it is not in the total or its hour, so no
 * difference between two numbers says how many it was. Read at most once in `ttlMs`; an answer that fails keeps the last one.
 */
const HOUR = 3_600_000;
const MIN_SHOWN = 5;
const WORK = Object.freeze([
    'live.stream.describe_frame', 'live.stream.summarize', 'live.stream.titles', 'live.stream.recap', 'live.complete',
    'live.moments.pick', 'live.moments.rank', 'live.hero.slogans', 'live.home.star', 'live.media.overview', 'live.translate',
    'live.rundown.segment', 'live.rundown.topic', 'live.rundown.episode', 'live.rundown.today',
    'ai.embed', 'ai.summarize', 'chat.global',
    'trade.summarize_market_context', 'food.suggest_recipes',
    'blog.changelog.tag', 'blog.draft_post', 'blog.write_digest', 'blog.write_satire', 'publishing.review_cited',
    'news.review_brief', 'news.summarize_story',
]);
// Two shared workflows serve everybody: only the sites' own use of them counts (the search index, the travel guide).
const SHARED = Object.freeze({ 'ai.embed': ['search'], 'ai.summarize': ['tours'] });

// runs.created_at is the ISO text util.iso() writes: compared as text, and its first 13 letters are the UTC hour.
const stamp = (ms) => new Date(ms).toISOString();
const shown = (n) => (n >= MIN_SHOWN ? n : null);

async function count(db, now) {
    const to = Math.floor(now / HOUR) * HOUR, from = to - 24 * HOUR;
    const rows = await db.prepare(`SELECT workflow_key, source_service, substr(created_at, 1, 13) AS hour, COUNT(*) AS n FROM runs
        WHERE workflow_key IN (${WORK.map(() => '?').join(', ')}) AND status = 'succeeded' AND on_behalf_of IS NULL AND created_at >= ? AND created_at < ?
        GROUP BY 1, 2, 3`).all(...WORK, stamp(from), stamp(to));
    const work = new Map(), hours = new Map();
    for (const r of rows) {
        const only = SHARED[r.workflow_key];
        if (only && !only.includes(r.source_service)) continue;
        work.set(r.workflow_key, (work.get(r.workflow_key) || 0) + Number(r.n));
    }
    for (const r of rows) {
        const only = SHARED[r.workflow_key];
        if ((only && !only.includes(r.source_service)) || shown(work.get(r.workflow_key)) == null) continue;
        hours.set(r.hour, (hours.get(r.hour) || 0) + Number(r.n));
    }
    const list = WORK.filter((w) => work.has(w)).map((workflow) => ({ workflow, n: shown(work.get(workflow)) }));
    return {
        as_of: new Date(to).toISOString(), from: new Date(from).toISOString(), hours: 24,
        total: list.reduce((a, x) => a + (x.n || 0), 0),
        work: list.sort((a, b) => (b.n || 0) - (a.n || 0) || a.workflow.localeCompare(b.workflow)),
        by_hour: Array.from({ length: 24 }, (_, i) => {
            const at = from + i * HOUR;
            return { hour: new Date(at).toISOString(), n: hours.get(stamp(at).slice(0, 13)) || 0 };
        }),
    };
}

function workDayRoute({ db, clock = { now: () => Date.now() }, log = console, ttlMs = 5 * 60_000 }) {
    let kept = null, reading = null;
    /** The current hours' counts. While a read is under way or fails, the last answer stands. */
    async function read() {
        if (kept && clock.now() - kept.at < ttlMs) return kept.data;
        reading ||= count(db, clock.now()).then((data) => { kept = { at: clock.now(), data }; return data; }).finally(() => { reading = null; });
        try { return await reading; } catch (err) {
            log.warn(`[work-day] ${err.message}`);
            return kept ? kept.data : null;
        }
    }
    return async (req, res, next) => {
        try {
            const data = await read();
            if (!data) return res.set('Cache-Control', 'no-store').status(503).json({ error: 'The counts cannot be read right now', code: 'ai.work_day_unavailable' });
            return res.set('Cache-Control', 'public, max-age=300').json(data);
        } catch (err) { return next(err); }
    };
}

module.exports = { workDayRoute, count, WORK, SHARED, MIN_SHOWN };
