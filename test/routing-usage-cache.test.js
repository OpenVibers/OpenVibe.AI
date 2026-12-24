'use strict';
// Plan 241 (next): with AI_ROUTING_USAGE_CACHE_MS set, routing decisions close together reuse each provider's usage
// totals instead of rereading usage_daily. An entry is keyed by provider and period start, so a card with another
// period reads again and each card keeps its own total; a recorded run (quotas.account) clears it, and the entry
// expires after the configured time. Off (the default), every decision reads as before.
const assert = require('assert');
const { suite } = require('./helpers');
const { createProviderPool } = require('../server/providers');
const { createQuotas } = require('../server/quota');
const { load } = require('../server/config');
const rates = require('../server/providers/rate-cards');
const { testDb } = require('./db');

const t = suite('routing-usage-cache');
const START = Date.parse('2026-10-15T12:00:00Z');
const clock = { at: START, now() { return this.at; } };
let rdb = null;

/** A pool over the real database whose usage_daily reads (all and get) are counted; the registry is a fixed map. */
function poolOver(db, reads, usageCacheMs) {
    const counted = Object.create(db);
    counted.prepare = (sql) => {
        const stmt = db.prepare(sql);
        if (!/\bFROM usage_daily\b|JOIN usage_daily\b/.test(sql)) return stmt;
        const wrapped = Object.create(stmt);
        wrapped.all = async (...args) => { reads.push(args); return await stmt.all(...args); };
        wrapped.get = async (...args) => { reads.push(args); return await stmt.get(...args); };
        return wrapped;
    };
    const registry = { getProvider: async (key) => ({ key, kind: 'openai', status: 'active', metadata: {} }), audit: async () => {} };
    const config = { breaker: { failureThreshold: 3, cooldownMs: 1000 }, pricing: { table: {} }, routing: { maxAttempts: 3, usageCacheMs } };
    return createProviderPool({ db: counted, registry, config, env: {}, clock });
}

function cardsOf(provider, model, reset_period) {
    const c = rates.buildCards({ providerKey: provider, model, pricing: { table: {} },
        row: { cost: { in_per_mtok: 1, out_per_mtok: 1, cached_per_mtok: null, free_allowance: 0, reset_period, source: null, verified_at: null, effective_from: null } } });
    return [c.in, c.cached, c.out];
}
const inputOf = (states, provider, model) => states.find((s) => s.provider === provider).usage[`input-tokens:${model}`];
const ctx = { requesterType: 'service', requesterId: 'live', workflowKey: 'test', attributionKey: '' };

t.test('the switch is off unless set, and bounded', async () => {
    assert.strictEqual(load({}).routing.usageCacheMs, 0);
    assert.strictEqual(load({ AI_ROUTING_USAGE_CACHE_MS: '5000' }).routing.usageCacheMs, 5000);
    assert.strictEqual(load({ AI_ROUTING_USAGE_CACHE_MS: '999999' }).routing.usageCacheMs, 60000);
});

t.test('decisions close together read usage once, and a new candidate reads only itself', async () => {
    rdb = await testDb();
    const insert = rdb.db.prepare(`INSERT INTO usage_daily (day, requester, attribution, workflow_key, provider_key, model_key, requests, tokens_in, tokens_out, tokens_cached, cost_usd)
        VALUES (?, 'service:live', '', 'seed', ?, ?, 1, ?, 0, 0, 0)`);
    for (const [day, provider, model, n] of [
        ['2026-10-15', 'uc-a', 'a', 10], ['2026-10-03', 'uc-a', 'a', 200],
        ['2026-10-15', 'uc-b', 'b', 3], ['2026-10-02', 'uc-b', 'b', 40],
    ]) await insert.run(day, provider, model, n);

    const reads = [];
    const pool = poolOver(rdb.db, reads, 5000);
    const first = await pool.providerStates({ 'uc-a': cardsOf('uc-a', 'a', 'month') }, { readOnly: true });
    assert.strictEqual(reads.length, 1);
    assert.strictEqual(inputOf(first, 'uc-a', 'a'), 210);

    clock.at += 1000;
    const second = await pool.providerStates({ 'uc-a': cardsOf('uc-a', 'a', 'month'), 'uc-b': cardsOf('uc-b', 'b', 'day') }, { readOnly: true });
    assert.strictEqual(reads.length, 2, 'only the new candidate is read');
    assert.deepStrictEqual([reads[1][0], reads[1][1]], [['uc-b'], ['2026-10-15']]);
    assert.strictEqual(inputOf(second, 'uc-a', 'a'), 210, 'the kept total is the same total');
    assert.strictEqual(inputOf(second, 'uc-b', 'b'), 3, 'a day card counts today only');

    await pool.providerStates({ 'uc-a': cardsOf('uc-a', 'a', 'month'), 'uc-b': cardsOf('uc-b', 'b', 'day') }, { readOnly: true });
    assert.strictEqual(reads.length, 2, 'a third decision reads nothing');
});

t.test('another period never reuses a kept total', async () => {
    const reads = [];
    const pool = poolOver(rdb.db, reads, 5000);
    const day = await pool.providerStates({ 'uc-b': cardsOf('uc-b', 'b', 'day') }, { readOnly: true });
    assert.strictEqual(inputOf(day, 'uc-b', 'b'), 3);
    const month = await pool.providerStates({ 'uc-b': cardsOf('uc-b', 'b', 'month') }, { readOnly: true });
    assert.strictEqual(reads.length, 2, 'a month card for the same provider reads from its own period start');
    assert.strictEqual(reads[1][1][0], '2026-10-01');
    assert.strictEqual(inputOf(month, 'uc-b', 'b'), 43, 'the month card counts the whole month, not the day it was kept for');
});

t.test('a recorded run clears the totals, and the next decision sees it', async () => {
    const reads = [];
    const pool = poolOver(rdb.db, reads, 5000);
    const quotas = createQuotas(rdb.db, { clock, onUsage: pool.forgetUsage });
    const card = { 'uc-a': cardsOf('uc-a', 'a', 'month') };
    assert.strictEqual(inputOf(await pool.providerStates(card, { readOnly: true }), 'uc-a', 'a'), 210);
    const allowance = { key: 'uc-a', metadata: { traits: { free_allowance: { tokens: 1000, period: 'month' } } } };
    assert.strictEqual(await pool.allowanceUsed('uc-a', allowance), 210);
    assert.strictEqual(await pool.allowanceUsed('uc-a', allowance), 210);
    assert.strictEqual(reads.length, 2, 'the allowance total is kept too');

    await quotas.account(ctx, [], { provider: 'uc-a', model: 'a', tokensIn: 5, tokensOut: 0 });
    assert.strictEqual(inputOf(await pool.providerStates(card, { readOnly: true }), 'uc-a', 'a'), 215, 'the run\'s tokens count at once');
    assert.strictEqual(await pool.allowanceUsed('uc-a', allowance), 215);
    assert.strictEqual(reads.length, 4);
});

// A batch answer's accounting commits inside the caller's transaction (deferTiers): the totals are dropped when it is
// recorded and again once that transaction has committed, so a decision read in between is never kept.
t.test('an account inside a caller\'s transaction clears the totals again after its commit', async () => {
    const reads = [];
    const pool = poolOver(rdb.db, reads, 5000);
    let forgets = 0;
    const quotas = createQuotas(rdb.db, { clock, onUsage: () => { forgets++; pool.forgetUsage(); } });
    const card = { 'uc-a': cardsOf('uc-a', 'a', 'month') };
    const before = inputOf(await pool.providerStates(card, { readOnly: true }), 'uc-a', 'a');
    const deferred = await quotas.account(ctx, [], { provider: 'uc-a', model: 'a', tokensIn: 5, tokensOut: 0, deferTiers: true });
    assert.strictEqual(forgets, 1, 'dropped when recorded');
    await pool.providerStates(card, { readOnly: true });
    assert.strictEqual(reads.length, 2);
    await deferred.settleTiers();
    assert.strictEqual(forgets, 2, 'and again after the commit');
    assert.strictEqual(inputOf(await pool.providerStates(card, { readOnly: true }), 'uc-a', 'a'), before + 5);
    assert.strictEqual(reads.length, 3, 'the read made before the commit was not kept');
});

t.test('a kept total expires', async () => {
    const reads = [];
    const pool = poolOver(rdb.db, reads, 5000);
    const card = { 'uc-b': cardsOf('uc-b', 'b', 'day') };
    await pool.providerStates(card, { readOnly: true });
    clock.at += 4999;
    await pool.providerStates(card, { readOnly: true });
    assert.strictEqual(reads.length, 1);
    clock.at += 1;
    await pool.providerStates(card, { readOnly: true });
    assert.strictEqual(reads.length, 2, 'read again once the time is up');
});

t.test('off (the default): every decision reads', async () => {
    const reads = [];
    const pool = poolOver(rdb.db, reads, 0);
    const card = { 'uc-a': cardsOf('uc-a', 'a', 'month') };
    await pool.providerStates(card, { readOnly: true });
    await pool.providerStates(card, { readOnly: true });
    const allowance = { key: 'uc-a', metadata: { traits: { free_allowance: { tokens: 1000, period: 'month' } } } };
    await pool.allowanceUsed('uc-a', allowance);
    await pool.allowanceUsed('uc-a', allowance);
    assert.strictEqual(reads.length, 4);
});

t.test('shutdown', async () => { if (rdb) await rdb.close(); });

t.run();
