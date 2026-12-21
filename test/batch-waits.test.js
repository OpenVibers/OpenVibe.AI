'use strict';
// AI-WAIT worker behaviour (review FIX on #971): config values alone prove nothing — the batch
// workers must honour 10 ms test values in their timers, claims and recovery, and a group sends
// exactly at its age limit. Reverting the worker floors (5000 ms timers, 1000 ms claims) makes
// every case here fail while test/config-waits.test.js still passes. Production floors stay in
// config (test/config-waits.test.js); one case below drives a worker from production config.
const assert = require('assert');
const { load } = require('../server/config');
const { createBatcher } = require('../server/batch/batcher');
const { createBatchService } = require('../server/batch/service');
const { suite } = require('./helpers');

const t = suite('batch-waits');
const NOW = Date.parse('2026-12-20T10:00:00.000Z');
const clock = { now: () => NOW };
const iso = (ms) => new Date(ms).toISOString();

function fakeDb({ get = null, all = null } = {}) {
    const calls = [];
    return {
        calls,
        prepare(sql) {
            return {
                get: async (...params) => { calls.push({ sql, params, op: 'get' }); return get ? get(sql, params) : null; },
                run: async (...params) => { calls.push({ sql, params, op: 'run' }); return {}; },
                all: async (...params) => { calls.push({ sql, params, op: 'all' }); return all ? all(sql, params) : []; },
            };
        },
    };
}
const findCall = (db, needle) => db.calls.find((c) => c.sql.includes(needle));
const batcherWith = (db, native) => createBatcher({
    db, runs: {}, registry: { getProvider: async () => null }, clock, log: console,
    config: { batches: { native } },
});

t.test('batcher claim and stale-settlement recovery honour a 10 ms claim TTL', async () => {
    const db = fakeDb({ get: () => null });
    const b = batcherWith(db, { claimTtlMs: 10, pollMs: 10, maxAgeMs: 10 });
    assert.deepStrictEqual(await b.pollOnce(), { skipped: 'no batch' });
    const recovery = findCall(db, "status = CASE WHEN job_id IS NULL");
    assert.ok(recovery, 'the settling recovery ran');
    assert.equal(recovery.params[1], iso(NOW - 10), 'stale cutoff is now - claimTtlMs (10 ms), not 1 s');

    const db2 = fakeDb({ get: () => ({ id: 'pb_1', provider: 'p1', provider_batch_id: 'ext-1' }) });
    const b2 = batcherWith(db2, { claimTtlMs: 10, pollMs: 10, maxAgeMs: 10 });
    await b2.pollOnce().catch(() => {});   // no adapter in the fake: the claim is what is captured
    const claim = findCall(db2, 'UPDATE provider_batches SET claimed_until');
    assert.ok(claim, 'the claim ran');
    assert.equal(claim.params[0], iso(NOW + 10), 'claimed_until is now + claimTtlMs (10 ms), not 1 s');
});

t.test('batch service claim honours a 10 ms claim TTL', async () => {
    const db = fakeDb({ get: () => ({ batch_id: 'b1', idx: 0 }) });
    const svc = createBatchService({ db, runs: {}, clock, config: { batches: { claimTtlMs: 10, tickMs: 10 } } });
    const row = await svc.claimNext();
    assert.equal(row.batch_id, 'b1');
    const claim = findCall(db, 'UPDATE batch_items SET claimed_until');
    assert.equal(claim.params[0], iso(NOW + 10), 'claimed_until is now + claimTtlMs (10 ms), not 1 s');
});

t.test('both worker timers schedule at the configured interval and stop clears them', () => {
    const realSet = global.setInterval;
    const realClear = global.clearInterval;
    const scheduled = [];
    const cleared = [];
    global.setInterval = (fn, ms) => { const h = { ms, unref() {} }; scheduled.push(h); return h; };
    global.clearInterval = (h) => { cleared.push(h); };
    try {
        const b = batcherWith(fakeDb(), { pollMs: 10, claimTtlMs: 10, maxAgeMs: 10 });
        const bt = b.start();
        assert.equal(scheduled.at(-1).ms, 10, 'batcher poller ticks at pollMs (10 ms), not the old 5 s floor');
        b.stop();
        assert.ok(cleared.includes(bt), 'batcher stop clears its timer');

        const svc = createBatchService({ db: fakeDb(), runs: {}, clock, config: { batches: { tickMs: 10 } } });
        const st = svc.start();
        assert.equal(scheduled.at(-1).ms, 10, 'batch service ticks at tickMs (10 ms), not the old 5 s floor');
        svc.stop();
        assert.ok(cleared.includes(st), 'service stop clears its timer');

        // Production config still floors a worker built from it: env asks 10 ms, config holds 5000 ms.
        const prod = load({ NODE_ENV: 'production', AI_BATCH_TICK_MS: '10' });
        const svcProd = createBatchService({ db: fakeDb(), runs: {}, clock, config: prod });
        svcProd.start();
        assert.equal(scheduled.at(-1).ms, 5000, 'production tick floor preserved end to end');
        svcProd.stop();
    } finally {
        global.setInterval = realSet;
        global.clearInterval = realClear;
    }
});

t.test('a group sends exactly at its age limit, not before', async () => {
    const mk = (ageMs) => {
        const db = fakeDb({
            all: (sql) => {
                if (sql.includes('GROUP BY')) return [{ provider: 'p1', model: 'm1', n: 1, oldest: iso(NOW - ageMs) }];
                if (sql.includes('FROM batch_queue WHERE provider')) return [];
                return [];
            },
        });
        return { db, b: batcherWith(db, { maxAgeMs: 10, pollMs: 10, claimTtlMs: 10 }) };
    };
    const young = mk(9);
    await young.b.submitOnce();
    assert.ok(!findCall(young.db, 'FROM batch_queue WHERE provider'), 'age 9 < maxAgeMs 10: not sent');

    const ripe = mk(10);
    const out = await ripe.b.submitOnce();
    assert.ok(findCall(ripe.db, 'FROM batch_queue WHERE provider'), 'age 10 == maxAgeMs: sent (boundary)');
    assert.equal(out.sent, 0, 'the fake group holds no items to send');
});

t.run();
