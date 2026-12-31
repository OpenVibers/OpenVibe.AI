// ov-test: own-process — owns its tiny synthetic schema, not the shared service baseline.
'use strict';
// Setup's read-only display uses the calendar aggregate, but counts individual rows and keeps the
// last 30 days independent. This is a synthetic local schema, not an AI service or a billing ledger.
const assert = require('node:assert/strict');
const { createDb } = require('openvibe-sdk/db');
const { setupRouter } = require('../server/api/setup');

(async () => {
    const db = createDb({ pglite: true, service: 'setup-month-spend-fixture', log: { log() {}, warn() {}, error() {} } });
    const queries = [];
    let now = Date.parse('2026-12-31T12:00:00Z');
    try {
        // Only the columns the read-side projection needs, with exclusively invented rows.
        for (const sql of [
            'CREATE TABLE runs (route_key text, created_at text, status text, cost_usd numeric)',
            'CREATE TABLE requests (provider_key text, model_key text, created_at text, run_id text, cost_usd numeric)',
            'CREATE TABLE routes (key text, alias_of text)',
            'CREATE TABLE run_route_month_spend (month text, route_key text, cost_usd numeric)',
            'CREATE TABLE task_kind_caps (task_kind text, monthly_cap_usd numeric)',
            'CREATE TABLE provider_circuits (provider_key text, model_key text, state text, key_stamp text, failure_class text, last_error text, last_success_at bigint)',
            'CREATE TABLE provider_health (provider_key text, state text)',
        ]) await db.exec(sql);
        const run = (route, at, status, cost) => db.prepare('INSERT INTO runs VALUES (?,?,?,?)').run(route, at, status, cost);
        const req = (provider, model, at, linked, cost) => db.prepare('INSERT INTO requests VALUES (?,?,?,?,?)').run(provider, model, at, linked, cost);
        const total = (month, route, cost) => db.prepare('INSERT INTO run_route_month_spend VALUES (?,?,?)').run(month, route, cost);
        await db.prepare('INSERT INTO routes VALUES (?,?)').run('retired.chat.fixture', 'default.chat');
        // December 1 morning is in the calendar month but outside the rolling 30 days on December 31 afternoon.
        await run('default.chat', '2026-12-01T00:00:00.000Z', 'succeeded', 10);
        await run('retired.chat.fixture', '2026-12-01T12:00:00.000Z', 'succeeded', 2);
        await run('chat.member', '2026-12-30T00:00:00.000Z', 'cached', 3);
        await run('default.chat', '2026-12-30T00:00:00.000Z', 'failed', 90);
        await run('default.json', '2026-12-30T00:00:00.000Z', 'succeeded', 4);
        await run('decide.fallback', '2026-12-30T00:00:00.000Z', 'succeeded', 0.4);
        await req('gemini', 'gemini-decision-1', '2026-12-31T00:00:00.000Z', null, 0.5);
        await req('gemini', 'gemini-decision-1', '2026-12-31T00:00:00.000Z', 'fixture-linked', 99);
        // Distinguishable synthetic aggregate values deliberately prove which read supplies the display.
        await total('2026-12', 'default.chat', 11);
        await total('2026-12', 'retired.chat.fixture', 2);
        await total('2026-12', 'chat.member', 3);
        await total('2026-12', 'default.json', 4);
        await total('2026-12', 'decide.fallback', 0.7);
        await total('2026-12', 'gemini/gemini-decision-1', 0.8);
        await total('2026-11', 'default.chat', 99);
        await total('2027-01', 'default.chat', 7);
        // Only the local GET renderer runs. Registry/provider list rows are inert; no real auth, HTTP or provider.
        let failAggregate = false;
        const readDb = { prepare(sql) {
            queries.push(sql);
            if (failAggregate && /FROM run_route_month_spend\b/.test(sql)) throw new Error('synthetic aggregate unavailable');
            return db.prepare(sql);
        } };
        const router = setupRouter({ db: readDb, registry: { listProviders: async () => [], listModels: async () => [], listRoutes: async () => [] },
            auth: { requireCap: () => () => { throw new Error('the isolated display fixture does not implement authorization'); } },
            clock: { now: () => now }, env: {}, fetchImpl: () => { throw new Error('external fetch forbidden in display fixture'); },
            log: { log() {}, warn() {}, error() {} } });
        const handler = router.stack.find(x => x.route?.path === '/api/v1/setup' && x.route.methods.get).route.stack.at(-1).handle;
        const read = async () => {
            queries.length = 0;
            let out;
            await handler({}, { json(v) { out = v; }, status(code) { throw new Error(`setup fixture returned ${code}`); } });
            assert.equal(out.ok, true);
            return out;
        };
        const step = (page, id) => page.steps.find(s => s.id === id);
        let p = await read();
        // First distinguish the old/month-sum implementation, while preserving historical alias membership and counts.
        assert.deepEqual(step(p, 'chat').spend, { calls_30d: 2, cost_30d: 5, calls_month: 3, cost_month: 16 });
        assert.equal(step(p, 'chat').month_usd, 16);
        assert.equal(p.defaults.find(s => s.id === 'chat').month_usd, 16);
        assert.deepEqual(step(p, 'decide').spend, { calls_30d: 2, cost_30d: 0.9, calls_month: 2, cost_month: 1.5 });
        assert.deepEqual(step(p, 'vision').spend, { calls_30d: 1, cost_30d: 4, calls_month: 1, cost_month: 4 });
        assert.deepEqual(step(p, 'speech').spend, { calls_30d: 0, cost_30d: 0, calls_month: 0, cost_month: 0 });
        assert.deepEqual(step(p, 'search').spend, { calls_30d: 0, cost_30d: 0, calls_month: 0, cost_month: 0 });
        assert.ok(queries.some(s => /FROM run_route_month_spend\b/.test(s)), 'calendar amount comes from the aggregate');
        const monthRuns = queries.filter(s => /FROM runs\b/.test(s));
        assert.equal(monthRuns.filter(s => /SUM\(cost_usd\)/.test(s)).length, 8, 'one rolling sum per step with a route, no calendar run sum');
        const requestSums = queries.filter(s => /FROM requests\b/.test(s) && /SUM\(cost_usd\)/.test(s));
        assert.equal(requestSums.length, 1, 'Decisions has only one rolling requests sum');
        now = Date.parse('2027-01-01T12:00:00Z');
        await run('default.chat', '2027-01-01T00:00:00.000Z', 'cached', 7);
        p = await read();
        assert.deepEqual(step(p, 'chat').spend, { calls_30d: 2, cost_30d: 10, calls_month: 1, cost_month: 7 }, 'calendar reset independent of rolling window');
        assert.deepEqual(step(p, 'decide').spend, { calls_30d: 2, cost_30d: 0.9, calls_month: 0, cost_month: 0 }, 'no duplicate no-run spend in next month');
        failAggregate = true;
        const errorResponse = { statusCode: 200, setHeader() {}, json(v) { this.body = v; }, end(v) { this.body = JSON.parse(v); } };
        await handler({}, errorResponse);
        assert.equal(errorResponse.statusCode, 500, 'an unread calendar total is not displayed as zero');
        assert.equal(errorResponse.body.code, 'ai.internal');
        failAggregate = false;
        assert.equal(step(await read(), 'chat').month_usd, 7, 'the display recovers on the next readable summary');
        console.log('setup-month-spend-read: calendar/rolling amounts, counts, historical alias, Decisions, month boundary and failed-read recovery passed');
    } finally { await db.close(); }
})().catch(err => { console.error(err); process.exitCode = 1; });
