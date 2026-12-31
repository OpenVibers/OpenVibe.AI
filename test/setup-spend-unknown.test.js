// ov-test: own-process
'use strict';
// Read the real Setup payload with synthetic spend rows. No provider or live database.
const assert = require('node:assert/strict');
const { setupRouter } = require('../server/api/setup');
const { COUNTED_STATUSES } = require('../server/setup/caps');

const now = Date.parse('2026-12-31T12:00:00Z');
const unknown = { calls_30d: null, cost_30d: null, calls_month: null, cost_month: null };
const zero = { calls_30d: 0, cost_30d: 0, calls_month: 0, cost_month: 0 };
const bound = [];
let fault = null;
const db = {
    prepare(sql) {
        if (/FROM provider_(circuits|health)/.test(sql)) return { all: async () => [] };
        if (/FROM task_kind_caps/.test(sql)) return { get: async () => null };
        // The calendar month's cost comes from the monthly aggregate (its failure is main's 500, not this test's).
        if (/FROM run_route_month_spend/.test(sql)) return { get: async (month, ...args) => {
            assert.equal(month, '2026-12');
            return { cost: args.includes('default.chat') || args.includes('gemini/gemini-decision-1') ? 1.25 : 0 };
        } };
        const decisions = /FROM requests/.test(sql);
        if (!decisions) assert.match(sql, /FROM runs/);
        return { get: async (since, ...args) => {
            const period = since === '2026-12-01T00:00:00.000Z' ? 'month' : 'rolling';
            if (!decisions) bound.push(args.slice(-COUNTED_STATUSES.length));
            const group = decisions ? 'requests' : args.includes('default.chat') ? 'chat' : 'other';
            if (fault === group + ':' + period) throw new Error('fixture read unavailable');
            if (fault === group + ':missing') return undefined;
            if (group === 'other') return { calls: 0, cost: 0 };
            return period === 'month' ? { calls: 3, cost: 1.25 } : { calls: 2, cost: 0.5 };
        } };
    },
};
const none = async () => [];
const router = setupRouter({ db, registry: { listProviders: none, listModels: none, listRoutes: none },
    auth: { requireCap: () => () => { throw new Error('not an HTTP fixture'); } },
    clock: { now: () => now }, env: {}, fetchImpl: () => { throw new Error('no external calls'); },
    log: { log() {}, warn() {}, error() {} } });
const handler = router.stack.find(x => x.route?.path === '/api/v1/setup' && x.route.methods.get).route.stack.at(-1).handle;

async function read(failure) {
    fault = failure;
    bound.length = 0;
    let page;
    await handler({}, { json(v) { page = v; }, status(code) { throw new Error('GET setup: ' + code); } });
    assert.equal(page.ok, true);
    return page;
}
const spend = (page, id) => page.steps.find(s => s.id === id).spend;
(async () => {
    for (const [group, id] of [['chat', 'chat'], ['requests', 'decide']]) {
        for (const period of ['rolling', 'month', 'missing']) {
            const page = await read(group + ':' + period);
            assert.deepEqual(spend(page, id), unknown, group + ':' + period);
            const row = page.defaults.find(s => s.id === id);
            assert.deepEqual([row.estimated_month_usd, row.month_usd, row.calls_30d], [null, null, null]);
            assert.deepEqual(spend(page, 'vision'), zero, 'unrelated real zero stays zero');
        }
    }
    const page = await read(null);
    const recovered = { calls_30d: 2, cost_30d: 0.5, calls_month: 3, cost_month: 1.25 };
    assert.deepEqual(spend(page, 'chat'), recovered);
    assert.deepEqual(spend(page, 'decide'), recovered);
    assert.ok(bound.length >= 2);
    for (const statuses of bound) assert.deepEqual(statuses, COUNTED_STATUSES);
    console.log('setup-spend-unknown: failed reads, zero, recovery and counted statuses passed');
})().catch(err => { console.error(err); process.exitCode = 1; });
