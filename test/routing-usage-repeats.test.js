'use strict';
// Plan 241 (next): before anyone sets AI_ROUTING_USAGE_CACHE_MS, production counts how many of the router's usage
// reads a cache of 1, 5, 15 or 60 seconds would have skipped. Counted with the cache off too, by the cache's own rule:
// the same provider and period start, read that recently, with no run recorded since (nor during the read). A failed
// read is counted as failed and never as a repeat. The counts are /metrics gauges.
const assert = require('assert');
const { suite } = require('./helpers');
const { createRegistry } = require('openvibe-shared/metrics');
const { createProviderPool } = require('../server/providers');
const { createQuotas } = require('../server/quota');
const { registerAiGauges } = require('../server/observability');
const rates = require('../server/providers/rate-cards');
const { testDb } = require('./db');

const t = suite('routing-usage-repeats');
const START = Date.parse('2026-10-15T12:00:00Z');
const clock = { at: START, now() { return this.at; } };
let rdb = null;

/** A pool over the real database; hooks.during runs inside each usage_daily read, hooks.fail makes it reject. */
function poolOver(db, hooks, usageCacheMs = 0) {
    const wrappedDb = Object.create(db);
    wrappedDb.prepare = (sql) => {
        const stmt = db.prepare(sql);
        if (!/\bFROM usage_daily\b|JOIN usage_daily\b/.test(sql)) return stmt;
        const wrapped = Object.create(stmt);
        const around = (fn) => async (...args) => {
            if (hooks.during) await hooks.during();
            if (hooks.fail) throw new Error('usage_daily unavailable');
            return await fn(...args);
        };
        wrapped.all = around((...args) => stmt.all(...args));
        wrapped.get = around((...args) => stmt.get(...args));
        return wrapped;
    };
    const registry = { getProvider: async (key) => ({ key, kind: 'openai', status: 'active', metadata: {} }), audit: async () => {} };
    const config = { breaker: { failureThreshold: 3, cooldownMs: 1000 }, pricing: { table: {} }, routing: { maxAttempts: 3, usageCacheMs } };
    return createProviderPool({ db: wrappedDb, registry, config, env: {}, clock });
}
function cardsOf(provider, model, reset_period) {
    const c = rates.buildCards({ providerKey: provider, model, pricing: { table: {} },
        row: { cost: { in_per_mtok: 1, out_per_mtok: 1, cached_per_mtok: null, free_allowance: 0, reset_period, source: null, verified_at: null, effective_from: null } } });
    return [c.in, c.cached, c.out];
}
const stateOf = (pool) => pool.usageReadStats().find((u) => u.kind === 'state');
const allowanceOf = (pool) => pool.usageReadStats().find((u) => u.kind === 'allowance');
const ctx = { requesterType: 'service', requesterId: 'live', workflowKey: 'test', attributionKey: '' };
const A = { 'rr-a': cardsOf('rr-a', 'a', 'month') };
const AB = { 'rr-a': cardsOf('rr-a', 'a', 'month'), 'rr-b': cardsOf('rr-b', 'b', 'day') };
const ALLOWANCE = { key: 'rr-a', metadata: { traits: { free_allowance: { tokens: 1000, period: 'month' } } } };

t.test('with the cache off, decisions close together are counted by how close they came', async () => {
    rdb = await testDb();
    const pool = poolOver(rdb.db, {});
    clock.at = START;
    await pool.providerStates(A, { readOnly: true });
    assert.deepStrictEqual(stateOf(pool), { kind: 'state', reads: 1, failed: 0, cached: 0, rereads: { '1s': 0, '5s': 0, '15s': 0, '60s': 0 } });
    clock.at += 1000;
    await pool.providerStates(A, { readOnly: true });
    assert.deepStrictEqual(stateOf(pool).rereads, { '1s': 0, '5s': 1, '15s': 1, '60s': 1 }, 'one second later: a 5 s cache would have answered it, a 1 s one not');
    clock.at += 10000;
    await pool.providerStates(A, { readOnly: true });
    assert.deepStrictEqual(stateOf(pool).rereads, { '1s': 0, '5s': 1, '15s': 2, '60s': 2 });
    assert.strictEqual(stateOf(pool).reads, 3, 'the cache is off: every decision still reads');

    clock.at += 500;
    await pool.providerStates(AB, { readOnly: true });
    assert.deepStrictEqual(stateOf(pool).rereads, { '1s': 0, '5s': 1, '15s': 2, '60s': 2 }, 'a read that also needs a provider not read lately is not a repeat');

    clock.at = START - 1000; // behind every read so far: a cache whose total is from the future drops it and reads
    await pool.providerStates(A, { readOnly: true });
    assert.deepStrictEqual(stateOf(pool).rereads, { '1s': 0, '5s': 1, '15s': 2, '60s': 2 }, 'a clock that moved back counts nothing');
    clock.at = START + 60000;
    await pool.allowanceUsed('rr-a', ALLOWANCE);
    clock.at += 200;
    await pool.allowanceUsed('rr-a', ALLOWANCE);
    assert.deepStrictEqual(allowanceOf(pool), { kind: 'allowance', reads: 2, failed: 0, cached: 0, rereads: { '1s': 1, '5s': 1, '15s': 1, '60s': 1 } });
});

t.test('another period of the same provider is not a repeat', async () => {
    const pool = poolOver(rdb.db, {});
    clock.at = START;
    await pool.providerStates({ 'rr-b': cardsOf('rr-b', 'b', 'day') }, { readOnly: true });
    clock.at += 100;
    await pool.providerStates({ 'rr-b': cardsOf('rr-b', 'b', 'month') }, { readOnly: true });
    assert.deepStrictEqual(stateOf(pool).rereads, { '1s': 0, '5s': 0, '15s': 0, '60s': 0 });
});

t.test('a run recorded between two reads, or while one was in flight, makes the next read new', async () => {
    const hooks = {};
    const pool = poolOver(rdb.db, hooks);
    const quotas = createQuotas(rdb.db, { clock, onUsage: pool.forgetUsage });
    clock.at = START;
    await pool.providerStates(A, { readOnly: true });
    await quotas.account(ctx, [], { provider: 'rr-a', model: 'a', tokensIn: 5, tokensOut: 0 });
    clock.at += 100;
    await pool.providerStates(A, { readOnly: true });
    assert.strictEqual(stateOf(pool).rereads['1s'], 0, 'the run changed the totals: a cache would have read again');

    hooks.during = () => { hooks.during = null; return quotas.account(ctx, [], { provider: 'rr-a', model: 'a', tokensIn: 5, tokensOut: 0 }); };
    clock.at += 100;
    await pool.providerStates(A, { readOnly: true });
    assert.strictEqual(stateOf(pool).rereads['1s'], 1, 'this read came 100 ms after the last one');
    clock.at += 100;
    await pool.providerStates(A, { readOnly: true });
    assert.strictEqual(stateOf(pool).rereads['1s'], 1, 'the read before it overlapped a recorded run, so a cache would not have kept it');
    assert.strictEqual(stateOf(pool).reads, 4);
});

t.test('two decisions at once both read, and neither is a repeat: no cache could have answered them', async () => {
    const pool = poolOver(rdb.db, {});
    clock.at = START;
    await Promise.all([pool.providerStates(A, { readOnly: true }), pool.providerStates(A, { readOnly: true })]);
    assert.deepStrictEqual(stateOf(pool), { kind: 'state', reads: 2, failed: 0, cached: 0, rereads: { '1s': 0, '5s': 0, '15s': 0, '60s': 0 } });
});

t.test('a failed read is counted as failed, never as a read or a repeat', async () => {
    const hooks = {};
    const pool = poolOver(rdb.db, hooks);
    clock.at = START;
    hooks.fail = true;
    await assert.rejects(pool.providerStates(A, { readOnly: true }), /usage_daily unavailable/);
    assert.strictEqual(await pool.allowanceUsed('rr-a', ALLOWANCE), 0);
    hooks.fail = false;
    clock.at += 100;
    await pool.providerStates(A, { readOnly: true });
    await pool.allowanceUsed('rr-a', ALLOWANCE);
    assert.deepStrictEqual(stateOf(pool), { kind: 'state', reads: 1, failed: 1, cached: 0, rereads: { '1s': 0, '5s': 0, '15s': 0, '60s': 0 } });
    assert.deepStrictEqual(allowanceOf(pool), { kind: 'allowance', reads: 1, failed: 1, cached: 0, rereads: { '1s': 0, '5s': 0, '15s': 0, '60s': 0 } });
});

t.test('with the cache on, totals answered from memory are counted, and the gauges show it all', async () => {
    const pool = poolOver(rdb.db, {}, 5000);
    clock.at = START;
    await pool.providerStates(AB, { readOnly: true });
    clock.at += 1000;
    await pool.providerStates(AB, { readOnly: true });
    clock.at += 9000;
    await pool.providerStates(AB, { readOnly: true });
    assert.deepStrictEqual(stateOf(pool), { kind: 'state', reads: 2, failed: 0, cached: 2, rereads: { '1s': 0, '5s': 0, '15s': 1, '60s': 1 } });

    const metrics = createRegistry();
    registerAiGauges(metrics, {
        runs: { stats: () => ({ queued: 0, running: 0, max_concurrent: 1, max_queued: 10 }) },
        registry: { listProviders: async () => [], publicProvider: (p) => p }, pool,
    });
    const text = await metrics.metricsAsync();
    assert.match(text, /ai_routing_usage_reads_total\{kind="state",result="read"\} 2\n/);
    assert.match(text, /ai_routing_usage_reads_total\{kind="state",result="cached"\} 2\n/);
    assert.match(text, /ai_routing_usage_reads_total\{kind="allowance",result="failed"\} 0\n/);
    assert.match(text, /ai_routing_usage_rereads_total\{kind="state",within="15s"\} 1\n/);
    assert.match(text, /ai_routing_usage_rereads_total\{kind="state",within="5s"\} 0\n/);
});

t.test('steady traffic: each length predicts the reads that length of the real cache skips, not every read since the last', async () => {
    // A decision every 3 s for a minute. With the cache off, rereads{within} must equal what the real cache set to that
    // length saves: a 5 s cache still reads every second decision, a 15 s one every fifth, a 60 s one only the first.
    const windows = { '1s': 1000, '5s': 5000, '15s': 15000, '60s': 60000 };
    const DECISIONS = 20;
    const readsWith = async (usageCacheMs) => {
        const hooks = { reads: 0 };
        hooks.during = () => { hooks.reads++; };
        const pool = poolOver(rdb.db, hooks, usageCacheMs);
        for (let i = 0; i < DECISIONS; i++) {
            clock.at = START + i * 3000;
            await pool.providerStates(A, { readOnly: true });
            await pool.allowanceUsed('rr-a', ALLOWANCE);
        }
        return { pool, reads: hooks.reads / 2 };
    };
    const off = await readsWith(0);
    assert.strictEqual(stateOf(off.pool).reads, DECISIONS);
    for (const [label, ms] of Object.entries(windows)) {
        const saved = DECISIONS - (await readsWith(ms)).reads;
        assert.strictEqual(stateOf(off.pool).rereads[label], saved, `state: a ${label} cache saves ${saved} of ${DECISIONS}`);
        assert.strictEqual(allowanceOf(off.pool).rereads[label], saved, `allowance: a ${label} cache saves ${saved} of ${DECISIONS}`);
    }
    assert.deepStrictEqual(stateOf(off.pool).rereads, { '1s': 0, '5s': 10, '15s': 16, '60s': 19 });

    // With the cache on at 5 s (reads at 0, 6, 12 … 54 s, memory at 3, 9 … 57 s), a longer length's cache still follows
    // the memory hits: a 15 s cache filled at 0 refills at the 15 s and 45 s hits, so it skips every read but 0 and 30 s.
    const on = await readsWith(5000);
    assert.strictEqual(stateOf(on.pool).reads, 10);
    assert.strictEqual(stateOf(on.pool).cached, 10);
    assert.deepStrictEqual(stateOf(on.pool).rereads, { '1s': 0, '5s': 0, '15s': 8, '60s': 9 });
});

t.test('shutdown', async () => { if (rdb) await rdb.close(); });

t.run();
