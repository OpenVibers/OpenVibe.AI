'use strict';

// Reader windows retain their inclusive ISO bounds; completed hours use a half-open ISO range. The oldest partial hour (when the rolling
// window does not start on an hour) and the current hour remain raw; a whole-hour sum cannot recover
// an exact count on either edge. Missing/dirty hours are raw too, including history beyond backfill.
const HOUR = 3600000;
const DAY = 24 * HOUR;
const HORIZON = 90 * DAY;
const iso = (ms) => new Date(ms).toISOString();
const hourOf = (ms) => Math.floor(ms / HOUR) * HOUR;

// Fixed logarithmic histogram: 4% multiplicative buckets, representative geometric midpoint,
// exact zero and integer ms up to EXACT_MS. Sparse representation, bounded by JS finite exponent range.
// A bucketed endpoint is within 2%, but the reading is rounded to whole ms: with lo exact and hi
// bucketed, the result is r = lo + f(hi - lo) and the two roundings can differ by 1 ms, which is
// more than 5% of a small r. 19 zeros and one 110 ms gave p95 5 ms rolled vs 6 ms raw (16.7%).
// r >= f * hi, and the integer difference stays within 5% once r >= 35 ms; the offer's p50/p95
// fractions are 0.5 or a multiple of 0.05, so hi > 1000 ms gives r >= 50 ms. Below that every
// endpoint is exact and so is the reading.
const EXACT_MS = 1000;
const STEP = Math.log(1.04);
function bucket(v) {
    if (v === 0 || (Number.isInteger(v) && Math.abs(v) <= EXACT_MS)) return v;
    const k = Math.floor(Math.log(Math.abs(v)) / STEP);
    const middle = Math.exp((k + 0.5) * STEP);
    return Math.sign(v) * (Number.isFinite(middle) && middle > 0 ? middle : Math.abs(v));
}
function add(hist, value, n = 1) {
    if (!Number.isFinite(value)) return;
    hist.set(value, (hist.get(value) || 0) + n);
}
function merge(hist, entries) { for (const [value, n] of entries || []) add(hist, Number(value), Number(n)); }
function count(hist) { return [...hist.values()].reduce((sum, n) => sum + n, 0); }
function rank(hist, index) {
    for (const [value, n] of [...hist].sort((a, b) => a[0] - b[0])) {
        if (index < n) return value;
        index -= n;
    }
    return null;
}
function percentile(hist, p) {
    const n = count(hist);
    if (!n) return null;
    const at = (n - 1) * p, lo = Math.floor(at), hi = Math.ceil(at);
    const a = rank(hist, lo), b = rank(hist, hi);
    return Math.round(a + (b - a) * (at - lo));
}
function upperMedian(hist, min = 20) {
    const n = count(hist);
    return n >= min ? rank(hist, Math.floor(n / 2)) : null;
}

// Match each existing reader's semantics (upper median of total and first-token for the catalog;
// nonnegative first-token when present, else total, for the offer's interpolated percentiles).
function timing(row) {
    const total = row.latency_ms == null ? null : Number(row.latency_ms);
    const first = row.ttft_ms == null ? null : Number(row.ttft_ms);
    const ttft = row.ttft_ms == null || row.ttft_ms === '' ? null : first;
    const effective = Number.isFinite(ttft) && ttft >= 0 ? ttft : Number.isFinite(total) && total >= 0 ? total : null;
    return { total, first, effective };
}
function histograms(rows) {
    const pairs = new Map();
    for (const row of rows) {
        const key = JSON.stringify([row.provider_key, row.model_key]);
        let pair = pairs.get(key);
        if (!pair) {
            pair = { provider_key: row.provider_key, model_key: row.model_key, total: new Map(), first: new Map(), effective: new Map() };
            pairs.set(key, pair);
        }
        for (const [kind, value] of Object.entries(timing(row))) if (Number.isFinite(value)) add(pair[kind], bucket(value));
    }
    return [...pairs.values()].map(p => ({ ...p, total: [...p.total], first: [...p.first], effective: [...p.effective] }));
}
function catalogTimes(observed) {
    const total = new Map(), first = new Map();
    for (const pair of observed.latencyHistograms || []) { merge(total, pair.total); merge(first, pair.first); }
    for (const row of observed.latencies || []) {
        const t = timing(row);
        add(total, t.total); add(first, t.first);
    }
    return { median_ttft_ms: upperMedian(first), median_reply_ms: upperMedian(total) };
}

// Read only clean, full, finished hours as sums. Coalesce adjacent missing hours to raw ranges.
// Partial oldest and running hours are read raw; absent history is not silently turned into zero.
function partition(from, to, rows) {
    const ready = new Map(rows.filter(r => r.ready).map(r => [Date.parse(r.hour), r.sums]));
    const clean = [], raw = [];
    for (let start = from; start <= to;) {
        const hour = hourOf(start), end = Math.min(to, hour + HOUR - 1);
        if (start === hour && end === hour + HOUR - 1 && hour < hourOf(to) && ready.has(hour)) {
            clean.push(ready.get(hour));
        } else if (raw.length && raw.at(-1)[1] + 1 === start) {
            raw.at(-1)[1] = end;
        } else raw.push([start, end]);
        start = end + 1;
    }
    return { clean, raw };
}

function createHourlyRollup({ db, raw, clock = { now: () => Date.now() }, log = console, enabled = true, batchHours = 24 }) {
    let timer = null, pending = null, stopped = true;
    // Per-hour transactions mean interruption never advances past an incomplete hour. A marker
    // row is selected FOR UPDATE, and the source write triggers lock that same row. New data
    // committed after our snapshot marks it dirty; a subsequent reader uses raw until rebuilt.
    const take = db.prepare(`SELECT hour FROM exchange_observed_hourly
        WHERE NOT ready AND hour >= ? AND hour < ?
        ORDER BY (computed_at IS NOT NULL) DESC, hour DESC LIMIT 1 FOR UPDATE SKIP LOCKED`);
    const ensure = db.prepare(`INSERT INTO exchange_observed_hourly(hour)
        SELECT to_char(h AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:00:00.000"Z"')
        FROM generate_series(?::timestamptz, ?::timestamptz, interval '1 hour') AS h
        ON CONFLICT (hour) DO NOTHING`);
    const write = db.prepare('UPDATE exchange_observed_hourly SET sums = ?::jsonb, ready = ?, computed_at = ? WHERE hour = ?');
    async function rebuild(hour, now, finished) {
        const start = Date.parse(hour), end = finished ? start + HOUR : now;
        const value = await raw(iso(start), iso(end), false, finished);
        const sums = { runs: value.runs, tokens: value.tokens, latencyHistograms: histograms(value.latencies) };
        await write.run(JSON.stringify(sums), finished, iso(now), hour);
    }
    async function tick() {
        if (!enabled) return { skipped: 'disabled' };
        const now = clock.now(), current = hourOf(now), oldest = current - HORIZON;
        await ensure.run(iso(oldest), iso(current));
        let finished = 0;
        for (; finished < batchHours; finished++) {
            const did = await db.tx(async () => {
                const row = await take.get(iso(oldest), iso(current));
                if (!row) return false;
                await rebuild(row.hour, now, true);
                return true;
            });
            if (!did) break;
        }
        // Running hour is updated each pass but never eligible for a rolled read until a later
        // complete rebuild; this prevents the last instant before midnight from being lost.
        await db.tx(async () => {
            const row = await db.prepare('SELECT hour FROM exchange_observed_hourly WHERE hour = ? FOR UPDATE SKIP LOCKED').get(iso(current));
            if (row) await rebuild(row.hour, now, false);
        });
        await db.prepare('DELETE FROM exchange_observed_hourly WHERE hour < ?').run(iso(oldest));
        return { finished };
    }
    function start() {
        if (!enabled || !stopped) return;
        stopped = false;
        const schedule = delay => { timer = setTimeout(run, delay); timer.unref?.(); };
        const run = () => { pending = tick().catch(() => log.warn('[ai] hourly observed rollup failed')).finally(() => {
            pending = null; if (!stopped) schedule(60000);
        }); };
        schedule(5000);
    }
    async function stop() { stopped = true; clearTimeout(timer); if (pending) await pending; }
    return { tick, start, stop };
}

module.exports = { HOUR, EXACT_MS, HORIZON, iso, hourOf, partition, bucket, timing, add, merge, count, rank, percentile, upperMedian, histograms, catalogTimes, createHourlyRollup };
