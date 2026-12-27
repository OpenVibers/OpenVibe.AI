'use strict';
// No provider/service boot: real schema on an in-memory synthetic database, fake clock and generated rows.
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { createDb } = require('openvibe-sdk/db');
const { MIGRATIONS } = require('../server/db');
const { createObserved, fold, answered, percentile } = require('../server/exchange/observed');
const H = require('../server/exchange/observed-hourly');
const { HOUR, iso, hourOf } = H;
const silent = { log() {}, warn() {}, error() {} };
const db = createDb({ pglite: true, service: 'observed-hourly-test', log: silent });
let now = Date.parse('2026-12-26T00:17:30.000Z');
const clock = { now: () => now };
const observed = () => createObserved({ db, clock, ttlMs: 0 });
const raw = () => createObserved({ db, clock, ttlMs: 0, useRollups: false });
const base = hourOf(now);
const draft = () => ({ providerKey: 'fixture', modelKey: 'model', offer: {} });
const compare = async (days = 1) => {
    const [exact, roll] = [await raw().read({ days }), await observed().read({ days })];
    const a = draft(), b = draft();
    fold(exact, [a]); fold(roll, [b]);
    const { speed: rawSpeed, ...counts } = a.offer;
    const { speed, ...rolledCounts } = b.offer;
    assert.deepEqual(rolledCounts, counts, 'counts, uptime, UTC today, rolling day and prompt cache share exact');
    assert.deepEqual(answered(roll, [b]).get(b), answered(exact, [a]).get(a), 'rolling hour evidence exact');
    const within = (x, y) => x === null ? assert.equal(y, null) : assert.ok(Number.isFinite(y) && Math.abs(y - x) <= Math.max(0.01, Math.abs(x) * 0.05), `${x} vs ${y}`);
    within(rawSpeed.p50_ms, speed.p50_ms); within(rawSpeed.p95_ms, speed.p95_ms);
    const rt = H.catalogTimes(exact), st = H.catalogTimes(roll);
    within(rt.median_reply_ms, st.median_reply_ms); within(rt.median_ttft_ms, st.median_ttft_ms);
    return { exact, roll, counts };
};

async function fixture() {
    await db.migrate({ dir: MIGRATIONS, log: silent });
    // 12,000 generated attempts across two days, including multiple outcomes, providers and
    // a day edge. The raw source joins, exclusions and sample rules are unchanged.
    await db.prepare(`INSERT INTO runs(id, workflow_key, workflow_version, status, requester_type, requester_id,
        input, input_hash, provider_key, model_key, synthetic, error_code, service_tier, created_at)
        SELECT 'fake-' || i, 'fixture', 1, CASE WHEN i % 13 = 0 THEN 'failed' ELSE 'succeeded' END,
            'service', 'fixture-' || (i % 2), '{}', 'fake', 'fixture', 'model',
            CASE WHEN i % 29 = 0 THEN 1 ELSE 0 END, CASE WHEN i % 17 = 0 THEN 'output.empty' END,
            CASE WHEN i % 31 = 0 THEN 'flex' END,
            to_char((?::timestamptz + i * interval '14 seconds') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        FROM generate_series(0,11999) i`).run(iso(base - 47 * HOUR));
    await db.prepare(`INSERT INTO requests(run_id,seq,operation,provider_key,model_key,status,tokens_in,tokens_out,tokens_cached,latency_ms,created_at)
        SELECT id,0,'chat','fixture','model',CASE WHEN (split_part(id,'-',2)::int % 11)=0 THEN 'error' ELSE 'ok' END,
        100,7,25, 100 + (split_part(id,'-',2)::int % 4500), created_at FROM runs WHERE id LIKE 'fake-%'`).run();
    await db.prepare(`INSERT INTO ai_receipts(id,run_id,body)
        SELECT 'receipt-' || id,id,jsonb_build_object('ttft_ms', 60 + split_part(id,'-',2)::int % 800)
        FROM runs WHERE id LIKE 'fake-%' AND split_part(id,'-',2)::int % 5 = 0`).run();
    // Explicit UTC midnight and last-24h first partial hour: left edge and exact midnight.
    for (const [i, at] of [[0, base - 24 * HOUR + 17 * 60000], [1, base - 24 * HOUR + 18 * 60000], [2, base - 1], [3, base], [4, now]]) {
        await db.prepare(`INSERT INTO runs(id,workflow_key,workflow_version,status,requester_type,requester_id,input,input_hash,created_at)
            VALUES (?, 'fixture',1,'succeeded','service','fixture','{}','fixture',?)`).run('edge-' + i, iso(at));
        await db.prepare(`INSERT INTO requests(run_id,seq,operation,provider_key,model_key,status,tokens_out,latency_ms,created_at)
            VALUES (?,0,'chat','fixture','model','ok',1,200,?)`).run('edge-' + i, iso(at));
    }
    // Legacy ISO text without milliseconds still belongs to the whole finished hour.
    const legacy = iso(base - 1000).replace('.000Z', 'Z');
    await db.prepare(`INSERT INTO runs(id,workflow_key,workflow_version,status,requester_type,requester_id,input,input_hash,created_at)
        VALUES ('legacy','fixture',1,'succeeded','service','fixture','{}','fixture',?)`).run(legacy);
    await db.prepare(`INSERT INTO requests(run_id,seq,operation,provider_key,model_key,status,tokens_out,latency_ms,created_at)
        VALUES ('legacy',0,'chat','fixture','model','ok',1,200,?)`).run(legacy);
    await db.prepare('ANALYZE runs').run(); await db.prepare('ANALYZE requests').run(); await db.prepare('ANALYZE ai_receipts').run();
}

async function main() {
    await fixture();
    const rawReader = raw();
    const original = await compare();
    assert.equal(original.roll.latencies.length, original.exact.latencies.length, 'unbuilt hours use original source read');
    const worker = (budget, rawFn = rawReader.raw) => H.createHourlyRollup({ db, raw: rawFn, clock, log: silent, batchHours: budget });
    // Force an interruption after one hour was committed and before the next. New instance resumes.
    let calls = 0;
    await assert.rejects(worker(5, async (...args) => { if (++calls === 2) throw new Error('fixture interruption'); return rawReader.raw(...args); }).tick(), /fixture interruption/);
    const state = () => db.prepare('SELECT count(*)::int AS n FROM exchange_observed_hourly WHERE ready').get();
    assert.equal((await state()).n, 1);
    assert.equal((await worker(60).tick()).finished, 60);
    assert.equal((await state()).n, 61);
    assert.equal((await db.prepare('SELECT ready FROM exchange_observed_hourly WHERE hour = ?').get(iso(base))).ready, false, 'running hour recomputed but not eligible');
    const result = await compare();
    assert.ok(result.roll.latencyHistograms.length > 0);
    assert.ok(result.roll.latencies.length < result.exact.latencies.length / 10, 'finished hours do not return individual timing rows');
    const stored = await db.prepare('SELECT sums FROM exchange_observed_hourly WHERE hour = ?').get(iso(base-HOUR));
    const hourCount = await db.prepare(`SELECT COUNT(*)::int AS n FROM requests q JOIN runs r ON r.id=q.run_id
        WHERE r.created_at >= ? AND r.created_at < ? AND q.status IN ('ok','error','timeout')
          AND r.status IN ('succeeded','failed') AND r.synthetic=0 AND COALESCE(r.service_tier,'') <> 'flex'`).get(iso(base-HOUR), iso(base));
    assert.equal(stored.sums.runs.filter(r => r.status !== 'cached').reduce((n, r) => n + Number(r.n), 0), hourCount.n,
        'stored finished hour agrees with straight count');

    assert.ok(!JSON.stringify(stored.sums).includes('fixture-'), 'no per-person or run rows kept');

    // Re-pass next hours, not already complete ones; a late row/receipt invalidates its older hour.
    await worker(3).tick();
    const again = await db.prepare('SELECT sums FROM exchange_observed_hourly WHERE hour = ?').get(iso(base-HOUR));
    assert.deepEqual(again.sums, stored.sums, 'a repeated pass never adds counts to a clean hour');
    const late = iso(base - 2 * HOUR + 5000);
    await db.prepare(`INSERT INTO runs(id,workflow_key,workflow_version,status,requester_type,requester_id,input,input_hash,created_at)
        VALUES ('late','fixture',1,'succeeded','service','fixture','{}','fixture',?)`).run(late);
    await db.prepare(`INSERT INTO requests(run_id,seq,operation,provider_key,model_key,status,tokens_out,latency_ms,created_at)
        VALUES ('late',0,'chat','fixture','model','ok',1,200,?)`).run(late);
    assert.equal((await db.prepare('SELECT ready FROM exchange_observed_hourly WHERE hour = ?').get(iso(base-2*HOUR))).ready, false);
    assert.equal((await compare()).counts.requests, result.counts.requests + 1, 'late row counted even before rebuild');
    await worker(1).tick();
    assert.equal((await db.prepare('SELECT ready FROM exchange_observed_hourly WHERE hour = ?').get(iso(base-2*HOUR))).ready, true, 'late hour priority');
    assert.equal((await compare()).counts.requests, result.counts.requests + 1, 'late row not doubled after rebuild');
    await db.prepare("INSERT INTO ai_receipts(id,run_id,body) VALUES ('late-receipt','late','{\"ttft_ms\":50}'::jsonb)").run();
    assert.equal((await db.prepare('SELECT ready FROM exchange_observed_hourly WHERE hour = ?').get(iso(base-2*HOUR))).ready, false);
    await worker(1).tick(); await compare();
    // An updated old request (including a removal) invalidates the same hour.
    await db.prepare("UPDATE requests SET status='skipped' WHERE run_id='late'").run();
    assert.equal((await compare()).counts.requests, result.counts.requests, 'old attempt update is reflected immediately');
    await worker(1).tick();
    await db.prepare("UPDATE requests SET status='ok' WHERE run_id='late'").run();
    await worker(1).tick();
    await db.prepare("DELETE FROM requests WHERE run_id='late'").run();
    assert.equal((await compare()).counts.requests, result.counts.requests, 'retired source row no longer counts');
    await worker(1).tick();
    // Cached answers with unset provider/model follow their source; changing/retiring a source
    // invalidates dependent hours instead of freezing a stale attribution.
    const cachedAt = iso(base - 3 * HOUR + 1000);
    await db.prepare(`INSERT INTO runs(id,workflow_key,workflow_version,status,requester_type,requester_id,input,input_hash,provider_key,model_key,created_at)
        VALUES ('source','fixture',1,'succeeded','service','fixture','{}','fixture','fixture','model',?)`).run(iso(base - 4 * HOUR));
    await db.prepare(`INSERT INTO runs(id,workflow_key,workflow_version,status,requester_type,requester_id,input,input_hash,cached_from,created_at)
        VALUES ('cached','fixture',1,'cached','service','fixture','{}','fixture','source',?)`).run(cachedAt);
    await worker(4).tick();
    assert.equal((await compare()).counts.cached, 1);
    await db.prepare("UPDATE runs SET model_key='different' WHERE id='source'").run();
    assert.equal((await db.prepare('SELECT ready FROM exchange_observed_hourly WHERE hour = ?').get(iso(base-3*HOUR))).ready, false);
    assert.equal((await compare()).counts.cached, 0, 'updated source attribution not retained');
    await worker(4).tick();
    // Clock moves past midnight/hour boundary. Whole finished hours, including prior current, become eligible.
    now += HOUR;
    await worker(2).tick();
    await compare();
    assert.equal((await db.prepare('SELECT ready FROM exchange_observed_hourly WHERE hour = ?').get(iso(base))).ready, true);

    // Explain both old named SQL statements and their replacement read on the filled fixture.
    const sqls = [];
    const probe = { prepare(sql) { sqls.push(sql); return db.prepare(sql); } };
    createObserved({ db: probe, clock, useRollups: false });
    for (const [name, sql] of [['day attempts', sqls.find(s => /CASE\s+WHEN q.status/.test(s))], ['speed rows', sqls.find(s => /q.latency_ms, rc.body/.test(s))]]) {
        const rows = await db.prepare('EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) ' + sql).all(iso(now-24*HOUR), iso(now));
        console.log(name + ' original plan:\n' + rows.map(r => r['QUERY PLAN']).join('\n'));
    }
    const plan = await db.prepare('EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) SELECT hour, ready, sums FROM exchange_observed_hourly WHERE hour >= ? AND hour <= ? AND ready').all(iso(hourOf(now-24*HOUR)), iso(hourOf(now)));
    console.log('hourly read plan:\n' + plan.map(r => r['QUERY PLAN']).join('\n'));
    const measure = async reader => { const t = performance.now(); await reader.read({ days: 1 }); return (performance.now()-t).toFixed(2); };
    console.log('24h complete reader (ms), raw=' + await measure(raw()) + ', hourly=' + await measure(observed()));
    // zero-heavy-p95-tolerance: 19 zero-ms answers and one 110 ms answer in one finished hour.
    // p95 interpolates 5% of the way to the outlier (5.5 -> 6 ms raw); a bucketed 110 ms read 5 ms.
    const zeroHour = hourOf(now) - 5 * HOUR;
    for (let i = 0; i < 20; i++) {
        const at = iso(zeroHour + 60000 + i * 1000), id = 'zero-' + i;
        await db.prepare(`INSERT INTO runs(id,workflow_key,workflow_version,status,requester_type,requester_id,input,input_hash,created_at)
            VALUES (?,'fixture',1,'succeeded','service','fixture','{}','fixture',?)`).run(id, at);
        await db.prepare(`INSERT INTO requests(run_id,seq,operation,provider_key,model_key,status,tokens_out,latency_ms,created_at)
            VALUES (?,0,'chat','zero','heavy','ok',1,?,?)`).run(id, i === 19 ? 110 : 0, at);
    }
    await worker(1).tick();
    assert.equal((await db.prepare('SELECT ready FROM exchange_observed_hourly WHERE hour = ?').get(iso(zeroHour))).ready, true);
    const zeroDraft = () => ({ providerKey: 'zero', modelKey: 'heavy', offer: {} });
    const [zeroRaw, zeroRoll] = [zeroDraft(), zeroDraft()];
    fold(await raw().read({ days: 1 }), [zeroRaw]);
    const zeroRead = await observed().read({ days: 1 });
    assert.ok(zeroRead.latencyHistograms.some(p => p.provider_key === 'zero'), 'zero-heavy hour read from its sums');
    assert.ok(!zeroRead.latencies.some(r => r.provider_key === 'zero'), 'no raw timing rows for the zero-heavy hour');
    fold(zeroRead, [zeroRoll]);
    assert.deepEqual(zeroRaw.offer.speed, { p50_ms: 0, p95_ms: 6 });
    assert.deepEqual(zeroRoll.offer.speed, zeroRaw.offer.speed, 'zero-heavy p95 within 5% of raw');
    // The same arithmetic over outliers on both sides of the exact range, for the offer's p50/p95.
    for (let n = 20; n <= 60; n++) for (const lo of [0, 1, 5]) for (let hi = 101; hi < 60000; hi = Math.ceil(hi * 1.07)) {
        const values = [...Array(n - 1).fill(lo), hi], hist = new Map();
        for (const v of values) H.add(hist, H.bucket(v));
        for (const p of [0.5, 0.95]) {
            const x = percentile(values, p), y = H.percentile(hist, p);
            assert.ok(Math.abs(y - x) <= Math.max(0.01, x * 0.05), `n=${n} lo=${lo} hi=${hi} p=${p}: ${x} vs ${y}`);
        }
    }
    assert.equal(H.bucket(0), 0);
    assert.equal(H.bucket(1), 1);
    assert.equal(H.bucket(H.EXACT_MS), H.EXACT_MS);
    for (let v = 1; v <= 3600000; v *= 1.17) assert.ok(Math.abs(H.bucket(v) - v) / v < 0.02);
    console.log('hourly observed: generated counts/percentiles, repeat/late/deletion/restart/midnight pass');
}
main().catch(err => { console.error(err); process.exitCode = 1; }).finally(() => db.close());
