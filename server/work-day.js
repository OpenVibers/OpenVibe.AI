'use strict';
/** Public aggregates of the sites' work. Fixed UTC workflow/hour cells with fewer than five
 * runs never contribute to any total, comparison or statistic. No run-level data leaves here. */
const HOUR = 3_600_000;
const MIN_SHOWN = 5;
const WORK = Object.freeze([
    'live.stream.describe_frame', 'live.stream.summarize', 'live.stream.titles', 'live.stream.recap', 'live.complete',
    'live.moments.pick', 'live.moments.rank', 'live.hero.slogans', 'live.home.star', 'live.media.overview', 'live.translate',
    'live.rundown.segment', 'live.rundown.topic', 'live.rundown.episode', 'live.rundown.today',
    'ai.embed', 'ai.summarize',
    'trade.summarize_market_context', 'food.suggest_recipes',
    'blog.changelog.tag', 'blog.draft_post', 'blog.write_digest', 'blog.write_satire', 'publishing.review_cited',
    'news.review_brief', 'news.summarize_story',
]);
// Two shared workflows serve everybody: only the sites' own use of them counts (the search index, the travel guide).
const SHARED = Object.freeze({ 'ai.embed': ['search'], 'ai.summarize': ['tours'] });

// runs.created_at is the ISO text util.iso() writes: compared as text, and its first 13 letters are the UTC hour.
const stamp = (ms) => new Date(ms).toISOString();
const listOf = (counts) => [...counts].map(([workflow, n]) => ({ workflow, n }))
    .sort((a, b) => (b.n || 0) - (a.n || 0) || a.workflow.localeCompare(b.workflow));

async function count(db, now) {
    const to = Math.floor(now / HOUR) * HOUR;
    // Sixty days supplies the previous period for a thirty-day comparison. Only thirty leave this service.
    const rows = await db.prepare(`SELECT workflow_key, source_service, substr(created_at, 1, 13) AS hour, COUNT(*) AS n,
        COUNT(*) FILTER (WHERE started_at IS NOT NULL AND finished_at::timestamptz >= started_at::timestamptz) AS timed,
        SUM(CASE WHEN started_at IS NOT NULL AND finished_at::timestamptz >= started_at::timestamptz
            THEN EXTRACT(EPOCH FROM (finished_at::timestamptz - started_at::timestamptz)) * 1000 ELSE 0 END) AS elapsed,
        COUNT(*) FILTER (WHERE cached_from IS NULL AND explain::jsonb->>'provider_local' = 'true' AND COALESCE(explain::jsonb->>'paid_by', '') <> 'community') AS own,
        COUNT(*) FILTER (WHERE cached_from IS NULL AND explain::jsonb->>'paid_by' = 'community') AS lent,
        COUNT(*) FILTER (WHERE cached_from IS NULL AND (explain::jsonb->>'provider_local' = 'true'
            OR explain::jsonb->>'paid_by' IN ('community', 'openvibe'))) AS located
        FROM runs WHERE workflow_key IN (${WORK.map(() => '?').join(', ')})
        AND status = 'succeeded' AND requester_type = 'service' AND on_behalf_of IS NULL AND synthetic = 0
        AND created_at >= ? AND created_at < ? GROUP BY 1, 2, 3`).all(...WORK, stamp(to - 1440 * HOUR), stamp(to));
    const cells = new Map();
    for (const r of rows) {
        if (SHARED[r.workflow_key] && !SHARED[r.workflow_key].includes(r.source_service)) continue;
        const key = `${r.hour}/${r.workflow_key}`;
        const cell = cells.get(key) || { workflow: r.workflow_key, hour: r.hour, n: 0, timed: 0, elapsed: 0, own: 0, lent: 0, located: 0 };
        for (const k of ['n', 'timed', 'elapsed', 'own', 'lent', 'located']) cell[k] += Number(r[k] || 0);
        cells.set(key, cell);
    }
    const selected = [...cells.values()];
    function period(hours, end = to) {
        const from = end - hours * HOUR, counts = new Map();
        let timed = 0, elapsed = 0, own = 0, lent = 0, located = 0;
        for (const c of selected) {
            const at = Date.parse(c.hour + ':00:00.000Z');
            if (at < from || at >= end) continue;
            if (!counts.has(c.workflow)) counts.set(c.workflow, null);
            if (c.n < MIN_SHOWN) continue;
            counts.set(c.workflow, (counts.get(c.workflow) || 0) + c.n);
            timed += c.timed; elapsed += c.elapsed; own += c.own; lent += c.lent; located += c.located;
        }
        const work = listOf(counts);
        const safe = (n) => n === 0 || n >= MIN_SHOWN ? n : null;
        return { total: work.reduce((n, x) => n + (x.n || 0), 0), work,
            facts: { average_ms: timed >= MIN_SHOWN ? Math.round(elapsed / timed) : null,
                timed_runs: safe(timed), own_runs: safe(own), lent_runs: safe(lent), located_runs: safe(located) } };
    }
    const history = Array.from({ length: 720 }, (_, i) => {
        const at = to - (720 - i) * HOUR, hour = stamp(at);
        const work = listOf(new Map(selected.filter((c) => c.hour === hour.slice(0, 13) && c.n >= MIN_SHOWN).map((c) => [c.workflow, c.n])));
        return { hour, n: work.reduce((n, x) => n + x.n, 0), work };
    });
    const day = period(24);
    return { as_of: stamp(to), from: stamp(to - 24 * HOUR), hours: 24, ...day,
        by_hour: history.slice(-24), history,
        comparisons: { previous_day: period(24, to - 24 * HOUR), previous_week: period(24, to - 168 * HOUR) },
        periods: { week: { ...period(168), previous: period(168, to - 168 * HOUR) },
            month: { ...period(720), previous: period(720, to - 720 * HOUR) } } };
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
