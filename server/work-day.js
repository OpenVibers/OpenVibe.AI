'use strict';
/** Public aggregates of the sites' work. Fixed UTC workflow/hour cells with fewer than five
 * runs never contribute to any total, comparison or statistic, and inside a cell a fact (timed, own, lent) of one to four
 * runs is dropped before any sum. Own and lent need evidence of the hardware: the host's own model, a community machine or
 * pool; who paid alone is not. No run-level data leaves here. */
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

/** The finished runs of [from, to), one row per hour, workflow and calling site. */
async function readCells(db, from, to) {
    return await db.prepare(`SELECT workflow_key, source_service, substr(created_at, 1, 13) AS hour, COUNT(*) AS n,
        COUNT(*) FILTER (WHERE started_at IS NOT NULL AND finished_at::timestamptz >= started_at::timestamptz) AS timed,
        SUM(CASE WHEN started_at IS NOT NULL AND finished_at::timestamptz >= started_at::timestamptz
            THEN EXTRACT(EPOCH FROM (finished_at::timestamptz - started_at::timestamptz)) * 1000 ELSE 0 END) AS elapsed,
        COUNT(*) FILTER (WHERE cached_from IS NULL AND explain::jsonb->>'provider_local' = 'true' AND COALESCE(explain::jsonb->>'paid_by', '') <> 'community') AS own,
        COUNT(*) FILTER (WHERE cached_from IS NULL AND explain::jsonb->>'paid_by' = 'community'
            AND explain::jsonb #>> '{openvibe,community,kind}' IN ('machine', 'pool')) AS lent
        FROM runs WHERE workflow_key IN (${WORK.map(() => '?').join(', ')})
        AND status = 'succeeded' AND requester_type = 'service' AND on_behalf_of IS NULL AND synthetic = 0
        AND created_at >= ? AND created_at < ? GROUP BY 1, 2, 3`).all(...WORK, stamp(from), stamp(to));
}

const DAY = 24 * HOUR;
const FIELDS = ['n', 'timed', 'elapsed', 'own', 'lent'];
const dayStart = (ms) => Math.floor(ms / DAY) * DAY;
/**
 * The cells of [from, to) from the days kept in work_day_cells and the runs of the last day and a half. A day is kept once
 * it ended half a day ago (its last runs have finished) and is never read from the runs again: reading sixty days of them
 * took longer than the caller waits, so the page had no counts (12-27). Runs go after thirty days and kept days stay, so
 * the month before a month fills in with time; until a day is known, nothing says it was empty.
 * → { rows, knownFrom }: every hour from knownFrom on is known.
 */
async function keptCells(db, from, to) {
    const open = dayStart(to - 12 * HOUR), first = dayStart(from);
    const kept = new Set((await db.prepare('SELECT day FROM work_day_days WHERE day >= ? AND day < ?').all(stamp(first).slice(0, 10), stamp(open).slice(0, 10))).map((r) => r.day));
    const oldest = (await db.prepare('SELECT MIN(created_at) AS at FROM runs').get())?.at;
    const readable = oldest ? dayStart(Date.parse(oldest)) + DAY : open;
    let knownFrom = open;
    for (let day = open - DAY; day >= first; day -= DAY) {
        const name = stamp(day).slice(0, 10);
        if (!kept.has(name)) {
            // Runs go from the oldest end: the oldest day there is may be a part of itself, unless the day before it is kept.
            if (day < readable && !kept.has(stamp(day - DAY).slice(0, 10))) break;
            const cells = await readCells(db, day, day + DAY);
            await db.tx(async () => {
                const marked = await db.prepare('INSERT INTO work_day_days (day, read_at) VALUES (?, ?) ON CONFLICT (day) DO NOTHING').run(name, stamp(Date.now()));
                if (!marked.changes) return;   // another process kept it in the meantime
                for (const c of cells) {
                    await db.prepare(`INSERT INTO work_day_cells (hour, workflow_key, source_service, ${FIELDS.join(', ')}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
                        .run(c.hour, c.workflow_key, c.source_service || '', ...FIELDS.map((k) => Number(c[k] || 0)));
                }
            });
        }
        knownFrom = day;
    }
    const past = await db.prepare(`SELECT hour, workflow_key, source_service, ${FIELDS.join(', ')} FROM work_day_cells WHERE hour >= ? AND hour < ?`)
        .all(stamp(Math.max(from, knownFrom)).slice(0, 13), stamp(open).slice(0, 13));
    return { rows: [...past, ...await readCells(db, Math.max(from, open), to)], knownFrom: Math.max(from, knownFrom) };
}

async function count(db, now, read = async (d, from, to) => ({ rows: await readCells(d, from, to), knownFrom: from })) {
    const to = Math.floor(now / HOUR) * HOUR;
    // Sixty days supplies the previous period for a thirty-day comparison. Only thirty leave this service.
    const { rows, knownFrom } = await read(db, to - 1440 * HOUR, to);
    const cells = new Map();
    for (const r of rows) {
        if (SHARED[r.workflow_key] && !SHARED[r.workflow_key].includes(r.source_service)) continue;
        const key = `${r.hour}/${r.workflow_key}`;
        const cell = cells.get(key) || { workflow: r.workflow_key, hour: r.hour, n: 0, timed: 0, elapsed: 0, own: 0, lent: 0 };
        for (const k of ['n', 'timed', 'elapsed', 'own', 'lent']) cell[k] += Number(r[k] || 0);
        cells.set(key, cell);
    }
    // Every released window is a union of these fixed cells, so a fact of one to four in a cell is dropped here, before
    // any sum: no two windows (a day and its week, or two answers an hour apart) differ by it. The located runs are the
    // own and lent ones as released, so located minus own minus lent never names a dropped count either.
    const selected = [...cells.values()].map((c) => {
        const kept = (n) => (n >= MIN_SHOWN ? n : 0);
        const timed = kept(c.timed), own = kept(c.own), lent = kept(c.lent);
        return { ...c, timed, elapsed: timed ? c.elapsed : 0, own, lent, located: own + lent };
    });
    /** A period to compare with is unknown (null) when a part of it is: never a smaller number. */
    const before = (hours, end) => (end - hours * HOUR < knownFrom ? null : period(hours, end));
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
        return { total: work.reduce((n, x) => n + (x.n || 0), 0), work,
            facts: { average_ms: timed >= MIN_SHOWN ? Math.round(elapsed / timed) : null,
                timed_runs: timed, own_runs: own, lent_runs: lent, located_runs: located } };
    }
    const history = Array.from({ length: 720 }, (_, i) => {
        const at = to - (720 - i) * HOUR, hour = stamp(at);
        const work = listOf(new Map(selected.filter((c) => c.hour === hour.slice(0, 13) && c.n >= MIN_SHOWN).map((c) => [c.workflow, c.n])));
        return { hour, n: work.reduce((n, x) => n + x.n, 0), work };
    });
    const day = period(24);
    return { as_of: stamp(to), from: stamp(to - 24 * HOUR), hours: 24, ...day,
        by_hour: history.slice(-24), history,
        comparisons: { previous_day: before(24, to - 24 * HOUR), previous_week: before(24, to - 168 * HOUR) },
        periods: { week: { ...period(168), previous: before(168, to - 168 * HOUR) },
            month: { ...period(720), previous: before(720, to - 720 * HOUR) } } };
}

function workDayRoute({ db, clock = { now: () => Date.now() }, log = console, ttlMs = 5 * 60_000 }) {
    let kept = null, reading = null;
    /** The current hours' counts. While a read is under way or fails, the last answer stands. */
    async function read() {
        if (kept && clock.now() - kept.at < ttlMs) return kept.data;
        reading ||= count(db, clock.now(), keptCells).then((data) => { kept = { at: clock.now(), data }; return data; }).finally(() => { reading = null; });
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

module.exports = { workDayRoute, count, keptCells, WORK, SHARED, MIN_SHOWN };
