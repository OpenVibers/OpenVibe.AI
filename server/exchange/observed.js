'use strict';
/**
 * What the Exchange catalog measures: uptime, p50/p95 and request counts from the provider attempts
 * that actually happened, never from a rollup keyed by a different model id.
 *
 * A registry model row names the model ("gpt-5-nano"); a run records the id its upstream resolved
 * ("gpt-5-nano-2025-08-07"). A run belongs to the longest registry key it extends by a revision —
 * a date, a version or a tag. `gpt-5` therefore never collects `gpt-5-mini-2025-08-07`; the mini row
 * does, by exact name. Cached answers carry no provider of their own, so they follow the run they
 * reused (`cached_from`).
 *
 * Uptime is per real provider attempt, not per run status. A failed run counts against an offer only
 * when an attempt row names that provider and model; a run refused before routing, over quota or by
 * validation has no such row and counts against nothing. An attempt is a success only when it produced
 * output: an ok row whose run ended `output.empty`, or a text attempt that spent every output token
 * (tokens_out = 0, e.g. all of max_tokens went to reasoning), is a failure of that provider and model.
 * A skipped or cancelled row was never an answer and is not a sample.
 *
 * Uptime and speed are the standard tier's: a run that ran on the Flex tier (runs.service_tier = 'flex', background
 * work that waits for a cheaper, slower slot and may time out by design) is not a sample of the model as people call
 * it. On 11-14 the background routes' Flex timeouts made gpt-5-nano's public uptime read 55%.
 *
 * The latency of an answer is its time to the first token when the receipt recorded one (a streamed
 * answer), else the total provider latency of the attempt that answered. Uptime and speed need enough
 * samples: 20 real attempts in the window. Below that both are null while `requests_7d` still says how
 * many attempts there were. No samples means null, not 0.
 * Nothing here is per person, and neither a prompt nor an answer is read.
 *
 * Beside the week, the last 24 hours (rolling, not the UTC day): `uptime_24h` and `requests_24h` (the owner, 11-16: "add 1
 * day's errors, like 1 day instead of 7 days"). gpt-5-nano answered empty on half its calls from 11-10 to 11-13 and none
 * since; its week read 50.6% while its day read 99%. The day says how it is now; the week still says what happened.
 */
const hourly = require('./observed-hourly');
const DAY_MS = 86400000;
const HOUR_MS = 3600000;
const MIN_SAMPLES = 20;
// sha256(''): what the router stores as a request's output_hash when the provider produced no content.
const EMPTY_OUTPUT_HASH = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
// An attempt the provider refused for its account's state (out of credit, or a usage limit "until" a date: Anthropic's
// "You have reached your specified workspace API usage limits. You will regain access on …") says nothing about the
// model, so it is no sample of its uptime: from 12-18 those answers made claude-sonnet-5-5 read 49%. Rows logged before
// the router knew that answer carry error_class 'request', so its words are matched too.
const NOT_ACCOUNT_STATE = `NOT (q.status = 'error' AND (COALESCE(q.error_class, '') = 'balance'
              OR COALESCE(q.error, '') ILIKE '%regain access%' OR COALESCE(q.error, '') ILIKE '%API usage limit%'))`;   // NULL must not drop a row

// What an upstream appends to a registry name: -2025-08-07, -v3-0324, -4-5-20251001, :free, @rev.
const REVISION = /^(?:-\d{4}-\d{2}-\d{2}(?:[-.][A-Za-z0-9]+)*|-[vV]\d+(?:[.-][A-Za-z0-9]+)*|-\d+(?:[.-]\d+)*(?:-[A-Za-z0-9]+)*|:[A-Za-z0-9._-]+|@[A-Za-z0-9._-]+)$/;

const leafOf = (key) => {
    const s = String(key || '');
    return s.includes('/') ? s.slice(s.lastIndexOf('/') + 1) : s;
};

/** Does one registry model key name the model a run records? Exact, or a revision of it. */
function modelMatches(rowModel, runModel) {
    if (!rowModel || !runModel) return false;
    const row = String(rowModel);
    const run = String(runModel);
    if (row === run) return true;
    const rowLeaf = leafOf(row);
    const runLeaf = leafOf(run);
    if (rowLeaf === runLeaf) return true;
    for (const [a, b] of [[rowLeaf, runLeaf], [row, run]]) {
        if (b.startsWith(a) && REVISION.test(b.slice(a.length))) return true;
    }
    return false;
}

/** Linear-interpolated percentile (the same reading as PostgreSQL's percentile_cont), whole ms. */
function percentile(values, p) {
    if (!values || !values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const at = (sorted.length - 1) * p;
    const lo = Math.floor(at);
    const hi = Math.ceil(at);
    const v = lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (at - lo);
    return Math.round(v);
}

// runs.created_at is text, written as toISOString() (every one of 119,679 rows on 11-20), so the window compares as text
// and idx_runs_status (status, created_at) serves it; a cast to timestamptz on each row made every read a sequential
// scan of runs (four such reads, in parallel workers, every catalog rebuild: 0.5-0.9 s each in the slow-query log).
// A window's read is shared for READ_TTL_MS by every catalog that asks (per kind, per window, Decisions): a week's
// uptime and speed do not move in five minutes. One read of a window at a time.
const READ_TTL_MS = 5 * 60 * 1000;
function createObserved({ db, clock = { now: () => Date.now() }, ttlMs = READ_TTL_MS, useRollups = true }) {
    const reads = new Map();   // days -> { at, value } | { at, pending }
    const byBounds = sql => {
        const closed = db.prepare(sql);
        let halfOpen;
        return { all(from, to, exclusive = false) {
            if (!exclusive) return closed.all(from, to);
            halfOpen ||= db.prepare(sql.replace('r.created_at <= ?', 'r.created_at < ?'));
            return halfOpen.all(from, to);
        } };
    };
    // One sample per real provider attempt: ok with output is a success; error, timeout, an empty run
    // and a text attempt that spent every token are failures. Skipped and cancelled rows are not samples
    // (no provider was tried, or the caller left). The run's own provider and model are not used here: a
    // fallback run can name several offers, and a failed run keeps none.
    const attemptRows = byBounds(`SELECT to_char(r.created_at::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
            CASE
                WHEN q.status <> 'ok' THEN 'failed'
                WHEN r.error_code = 'output.empty' THEN 'failed'
                WHEN q.operation IN ('chat', 'generate', 'summarize', 'classify', 'extract', 'enrich', 'complete', 'messages')
                     AND COALESCE(q.tokens_out, 0) = 0
                     AND (q.output_hash IS NULL OR q.output_hash = '${EMPTY_OUTPUT_HASH}') THEN 'failed'
                ELSE 'succeeded'
            END AS status,
            q.provider_key AS provider_key, q.model_key AS model_key,
            COUNT(*)::bigint AS n
        FROM requests q
        JOIN runs r ON r.id = q.run_id
        WHERE q.status IN ('ok', 'error', 'timeout')
          AND r.status IN ('succeeded', 'failed')
          AND r.synthetic = 0
          AND COALESCE(r.service_tier, '') <> 'flex'
          AND ${NOT_ACCOUNT_STATE}
          AND r.created_at >= ? AND r.created_at <= ?
        GROUP BY 1, 2, 3, 4`);
    // A cached answer called no provider; it follows the run it reused (`cached_from`).
    const cachedRows = byBounds(`SELECT to_char(r.created_at::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
            'cached' AS status,
            COALESCE(r.provider_key, src.provider_key) AS provider_key,
            COALESCE(r.model_key, src.model_key) AS model_key,
            COUNT(*)::bigint AS n
        FROM runs r
        LEFT JOIN runs src ON src.id = r.cached_from
        WHERE r.status = 'cached' AND r.synthetic = 0
          AND r.created_at >= ? AND r.created_at <= ?
        GROUP BY 1, 2, 3, 4`);
    // The prompt tokens provider attempts reported, and how many of them the provider served from its own prompt
    // cache (server/providers/*.js record usage.cached per attempt). Only attempts that reached the provider count;
    // a cached answer made no call and is not a sample here.
    const tokenRows = byBounds(`SELECT q.provider_key AS provider_key, q.model_key AS model_key,
            SUM(COALESCE(q.tokens_in, 0))::bigint AS tokens_in,
            SUM(COALESCE(q.tokens_cached, 0))::bigint AS tokens_cached
        FROM requests q
        JOIN runs r ON r.id = q.run_id
        WHERE q.status = 'ok'
          AND r.status IN ('succeeded', 'failed')
          AND r.synthetic = 0
          AND r.created_at >= ? AND r.created_at <= ?
        GROUP BY 1, 2`);
    const latencyRows = byBounds(`SELECT q.provider_key AS provider_key,
            q.model_key AS model_key,
            q.latency_ms, rc.body->>'ttft_ms' AS ttft_ms
        FROM requests q
        JOIN runs r ON r.id = q.run_id
        LEFT JOIN ai_receipts rc ON rc.run_id = r.id
        WHERE q.status = 'ok' AND q.latency_ms IS NOT NULL
          AND r.status IN ('succeeded', 'failed')
          AND r.synthetic = 0
          AND COALESCE(r.service_tier, '') <> 'flex'
          AND (r.error_code IS NULL OR r.error_code <> 'output.empty')
          AND NOT (q.operation IN ('chat', 'generate', 'summarize', 'classify', 'extract', 'enrich', 'complete', 'messages')
                   AND COALESCE(q.tokens_out, 0) = 0
                   AND (q.output_hash IS NULL OR q.output_hash = '${EMPTY_OUTPUT_HASH}'))
          AND r.created_at >= ? AND r.created_at <= ?`);

    /** The real attempts and cached answers of the window, and the UTC day that is "today" (shared for ttlMs). */
    async function read({ days = 7 } = {}) {
        const span = Math.max(1, Number(days) || 7);
        const hit = reads.get(span);
        if (hit && clock.now() - hit.at < ttlMs) return hit.pending || hit.value;
        const entry = { at: clock.now() };
        entry.pending = readFresh(span).then((value) => { reads.set(span, { at: entry.at, value }); return value; },
            (err) => { if (reads.get(span) === entry) reads.delete(span); throw err; });
        reads.set(span, entry);
        return entry.pending;
    }

    async function raw(from, to, attemptsOnly = false, exclusive = false) {
        if (attemptsOnly) return { runs: await attemptRows.all(from, to, exclusive), latencies: [], tokens: [] };
        const [attempts, cached, latencies, tokens] = await Promise.all([
            attemptRows.all(from, to, exclusive), cachedRows.all(from, to, exclusive), latencyRows.all(from, to, exclusive), tokenRows.all(from, to, exclusive),
        ]);
        return { runs: [...attempts, ...cached], latencies, tokens };
    }

    async function readWindow(from, to, rows, attemptsOnly = false) {
        const { clean, raw: ranges } = hourly.partition(from, to, rows);
        const sum = { runs: [], latencies: [], tokens: [], latencyHistograms: [] };
        for (const data of clean) {
            for (const row of data.runs) if (!attemptsOnly || row.status !== 'cached') sum.runs.push(row);
            if (!attemptsOnly) {
                for (const row of data.tokens) sum.tokens.push(row);
                for (const pair of data.latencyHistograms) sum.latencyHistograms.push(pair);
            }
        }
        for (const [a, b] of ranges) {
            // Finished ranges end at the next ISO hour, exclusive. Subtracting
            // a millisecond could omit an old ISO string without fractions at :59.
            const exclusive = b < to;
            const value = await raw(hourly.iso(a), hourly.iso(exclusive ? b + 1 : b), attemptsOnly, exclusive);
            for (const row of value.runs) sum.runs.push(row);
            for (const row of value.latencies) sum.latencies.push(row);
            for (const row of value.tokens) sum.tokens.push(row);
        }
        return sum;
    }

    async function readFresh(span) {
        const now = clock.now(), start = now - span * DAY_MS, from = hourly.iso(start), to = hourly.iso(now);
        // Source and ready markers share one snapshot: no gap or double count when a late write
        // invalidates an hour, or a backfill commits while a catalog read is in progress.
        const read = async () => {
            const rows = useRollups ? await db.prepare(
                'SELECT hour, ready, sums FROM exchange_observed_hourly WHERE hour >= ? AND hour <= ? AND ready'
            ).all(hourly.iso(hourly.hourOf(Math.min(start, now - DAY_MS))), hourly.iso(hourly.hourOf(now))) : [];
            const [main, day, hour] = await Promise.all([
                readWindow(start, now, rows), readWindow(now - DAY_MS, now, rows, true), readWindow(now - HOUR_MS, now, rows, true),
            ]);
            return { from, to, today: dayOf(now), ...main, runs24: day.runs, runsHour: hour.runs };
        };
        return useRollups ? db.tx(read, { isolation: 'repeatable read', readOnly: true }) : read();
    }

    return { read, raw };
}

const EMPTY = () => ({ succeeded: 0, failed: 0, cached: 0, succeeded_today: 0, failed_today: 0, cached_today: 0, succeeded_24h: 0, failed_24h: 0, tokens_in: 0, tokens_cached: 0, p50: null, p95: null });

/** The draft a measured row belongs to: the longest matching model key of its provider (null when none). */
function pickerOf(drafts) {
    const byProvider = new Map();
    for (const d of drafts) {
        if (!byProvider.has(d.providerKey)) byProvider.set(d.providerKey, []);
        byProvider.get(d.providerKey).push(d);
    }
    // Once per (provider, model) pair: a week holds ~21,000 latency rows over a dozen pairs, and matching each row against
    // every registry model of its provider stalled the event loop 250-480 ms every few minutes (11-18, on ov-hil1).
    const picked = new Map();
    return (providerKey, modelKey) => {
        const key = `${providerKey}\u0000${modelKey}`;
        if (picked.has(key)) return picked.get(key);
        let best = null;
        for (const d of byProvider.get(providerKey) || []) {
            if (!modelMatches(d.modelKey, modelKey)) continue;
            if (!best || d.modelKey.length > best.modelKey.length) best = d;
        }
        picked.set(key, best);
        return best;
    };
}

/**
 * The evidence that an offer answers now, from one read (a week's, whatever window the catalog shows): the successful,
 * non-empty provider answers of the window, and the last 24 hours' and the last hour's successes and failures by the
 * same rule as uptime. A cached answer made no provider call and is not evidence. Reads nothing into the offers.
 */
function answered(observed, drafts) {
    const pick = pickerOf(drafts);
    const out = new Map(drafts.map((d) => [d, { succeeded: 0, succeeded_24h: 0, failed_24h: 0, succeeded_hour: 0, failed_hour: 0 }]));
    for (const row of observed.runs || []) {
        if (row.status !== 'succeeded') continue;
        const d = pick(row.provider_key, row.model_key);
        if (d) out.get(d).succeeded += Number(row.n) || 0;
    }
    for (const [rows, suffix] of [[observed.runs24, '24h'], [observed.runsHour, 'hour']]) {
        for (const row of rows || []) {
            const d = pick(row.provider_key, row.model_key);
            if (!d) continue;
            const n = Number(row.n) || 0;
            if (row.status === 'succeeded') out.get(d)[`succeeded_${suffix}`] += n;
            else if (row.status === 'failed') out.get(d)[`failed_${suffix}`] += n;
        }
    }
    return out;
}

/**
 * Does this evidence (from answered()) show an offer that answers now? It answered in the week, and the latest window
 * that had attempts (the last hour, else the last 24 hours) holds at least one success. A quiet hour is no evidence
 * either way: it does not hide a day whose attempts all failed.
 */
function answersNow(e) {
    if (!e || !(e.succeeded > 0)) return false;
    for (const [ok, failed] of [[e.succeeded_hour, e.failed_hour], [e.succeeded_24h, e.failed_24h]]) {
        if (ok > 0) return true;
        if (failed > 0) return false;
    }
    return true;
}

/**
 * Fold the measured rows into the catalog's offers. `drafts` are `{ providerKey, modelKey, offer }`,
 * where providerKey is the router's record (`shared`) and modelKey is the registry's name; the offer's
 * `provider` stays the real upstream. A row goes to the longest matching model key of its provider.
 */
function fold(observed, drafts) {
    const pick = pickerOf(drafts);
    const stats = new Map(drafts.map((d) => [d, EMPTY()]));
    for (const row of observed.runs) {
        const d = pick(row.provider_key, row.model_key);
        if (!d) continue;
        const s = stats.get(d);
        const n = Number(row.n) || 0;
        if (row.status === 'succeeded') s.succeeded += n;
        else if (row.status === 'failed') s.failed += n;
        else if (row.status === 'cached') s.cached += n;
        if (row.day === observed.today) {
            if (row.status === 'succeeded') s.succeeded_today += n;
            else if (row.status === 'failed') s.failed_today += n;
            else if (row.status === 'cached') s.cached_today += n;
        }
    }
    // The rolling last day, from the same attempt rows over the last 24 hours.
    for (const row of observed.runs24 || []) {
        const d = pick(row.provider_key, row.model_key);
        if (!d) continue;
        const s = stats.get(d);
        const n = Number(row.n) || 0;
        if (row.status === 'succeeded') s.succeeded_24h += n;
        else if (row.status === 'failed') s.failed_24h += n;
    }
    const samples = new Map(drafts.map((d) => [d, new Map()]));
    for (const pair of observed.latencyHistograms || []) {
        const d = pick(pair.provider_key, pair.model_key);
        if (d) hourly.merge(samples.get(d), pair.effective);
    }
    for (const row of observed.latencies || []) {
        const d = pick(row.provider_key, row.model_key);
        if (d) hourly.add(samples.get(d), hourly.timing(row).effective);
    }
    for (const row of observed.tokens || []) {
        const d = pick(row.provider_key, row.model_key);
        if (!d) continue;
        const s = stats.get(d);
        s.tokens_in += Number(row.tokens_in) || 0;
        s.tokens_cached += Number(row.tokens_cached) || 0;
    }
    for (const [d, values] of samples) {
        const s = stats.get(d);
        s.p50 = hourly.percentile(values, 0.5);
        s.p95 = hourly.percentile(values, 0.95);
    }
    for (const [d, s] of stats) {
        const real = s.succeeded + s.failed;
        // A measured number needs enough samples to mean something: below 20 real attempts the catalog
        // says "not measured yet" (null) but still reports how many attempts there were.
        const enough = real >= MIN_SAMPLES;
        d.offer.speed = { p50_ms: enough ? s.p50 : null, p95_ms: enough ? s.p95 : null };
        d.offer.uptime = enough ? s.succeeded / real : null;
        // 2026-11-16: the window's own counts, whatever the window (the catalog's ?window=); requests_7d and cached_7d
        // keep their names on the default week and are left out on another window.
        d.offer.requests = real;
        d.offer.cached = s.cached;
        d.offer.requests_7d = real;
        d.offer.requests_today = s.succeeded_today + s.failed_today;
        const real24 = s.succeeded_24h + s.failed_24h;
        d.offer.uptime_24h = real24 >= MIN_SAMPLES ? s.succeeded_24h / real24 : null;
        d.offer.requests_24h = real24;
        d.offer.cached_7d = s.cached;
        d.offer.cached_today = s.cached_today;
        // The share of the prompt tokens these attempts reported that the provider served from its own prompt cache
        // (0.4 is 40 %), from the cached token counts each attempt records. null below 20 attempts and when no
        // attempt reported input tokens: a missing measurement is not zero.
        d.offer.cache_hit_share_7d = enough && s.tokens_in > 0 ? Math.min(1, Math.max(0, Math.round((s.tokens_cached / s.tokens_in) * 10000) / 10000)) : null;
    }
    return stats;
}

module.exports = { createObserved, fold, answered, answersNow, modelMatches, percentile, MIN_SAMPLES };
