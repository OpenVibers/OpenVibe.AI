'use strict';
// Plan 241: one placement reads usage_daily once for all its candidate providers, not once per provider, and
// sharing that read keeps each rate card's own period: a day card counts today only, a month card this month,
// a provider's rows never reach another. Built over a real migrated database (the query runs as written)
// wrapped to count the usage reads.
const assert = require('assert');
const { suite } = require('./helpers');
const { createProviderPool } = require('../server/providers');
const rates = require('../server/providers/rate-cards');
const { testDb } = require('./db');

const t = suite('provider-state-usage');
const NOW = Date.parse('2026-10-15T12:00:00Z');
let rdb = null;

/** A pool over the real database whose usage_daily reads are counted; the registry is a fixed map. */
function poolOver(db, reads) {
    const counted = Object.create(db);
    counted.prepare = (sql) => {
        const stmt = db.prepare(sql);
        if (!/FROM usage_daily/.test(sql)) return stmt;
        const wrapped = Object.create(stmt);
        wrapped.all = async (...args) => { reads.push(args); return stmt.all(...args); };
        return wrapped;
    };
    const registry = { getProvider: async (key) => ({ key, kind: 'openai', status: 'active', metadata: {} }), audit: async () => {} };
    const config = { breaker: { failureThreshold: 3, cooldownMs: 1000 }, pricing: { table: {} } };
    return createProviderPool({ db: counted, registry, config, env: {}, clock: { now: () => NOW } });
}

/** The three cards the router hands providerStates for one model (input, cached input, output). */
function cardsOf(provider, model, reset_period) {
    const c = rates.buildCards({ providerKey: provider, model, pricing: { table: {} },
        row: { cost: { in_per_mtok: 1, out_per_mtok: 1, cached_per_mtok: null, free_allowance: 0, reset_period, source: null, verified_at: null, effective_from: null } } });
    return [c.in, c.cached, c.out];
}

t.test('one usage read serves every candidate, and each card keeps its own period', async () => {
    rdb = await testDb();
    const insert = rdb.db.prepare(`INSERT INTO usage_daily (day, requester, attribution, workflow_key, provider_key, model_key, requests, tokens_in, tokens_out, tokens_cached, cost_usd)
        VALUES (?, 'service:live', '', 'test', ?, ?, 1, ?, 0, 0, 0)`);
    for (const [day, provider, model, n] of [
        ['2026-10-15', 'daily', 'd', 10], ['2026-10-14', 'daily', 'd', 100], ['2026-10-02', 'daily', 'd', 1000],
        ['2026-10-15', 'monthly', 'm', 1], ['2026-10-03', 'monthly', 'm', 20], ['2026-09-30', 'monthly', 'm', 300],
        ['2026-10-15', 'other', 'o', 5000],
    ]) await insert.run(day, provider, model, n);

    const reads = [];
    const pool = poolOver(rdb.db, reads);
    const states = await pool.providerStates({ daily: cardsOf('daily', 'd', 'day'), monthly: cardsOf('monthly', 'm', 'month') }, { readOnly: true });
    assert.strictEqual(reads.length, 1, `one usage_daily read for two providers, got ${reads.length}`);
    assert.deepStrictEqual([...reads[0][0]].sort(), ['daily', 'monthly'], 'the read names only the candidates');
    assert.strictEqual(reads[0][1], '2026-10-01', 'bounded by the earliest period any card counts');

    const by = Object.fromEntries(states.map((s) => [s.provider, s]));
    assert.strictEqual(by.daily.usage['input-tokens:d'], 10, 'a day card counts today only');
    assert.strictEqual(by.monthly.usage['input-tokens:m'], 21, 'a month card counts this month only');
    assert.strictEqual(by.daily.period_start, '2026-10-15T00:00:00.000Z');
    assert.strictEqual(by.monthly.period_start, '2026-10-01T00:00:00.000Z');
    assert.ok(!('input-tokens:o' in by.daily.usage) && !('input-tokens:o' in by.monthly.usage), 'another provider\'s rows stay out');

    // A single provider still reads once, from its own period start.
    reads.length = 0;
    const [only] = await pool.providerStates({ daily: cardsOf('daily', 'd', 'day') }, { readOnly: true });
    assert.strictEqual(reads.length, 1);
    assert.strictEqual(reads[0][1], '2026-10-15');
    assert.strictEqual(only.usage['input-tokens:d'], 10);

    // No candidates with cards: no read at all.
    reads.length = 0;
    assert.deepStrictEqual(await pool.providerStates({}, { readOnly: true }), []);
    assert.strictEqual(reads.length, 0);
});

t.test('shutdown', async () => { if (rdb) await rdb.close(); });

t.run();
