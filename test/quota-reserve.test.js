'use strict';
// Dollar reservations (10:13): reserve(ctx, { costUsd }) atomically holds estimated dollars
// in every counter, so concurrent reservations cannot spend the same budget twice;
// account() reconciles the delta (actual - estimate) and writes the actual to usage_daily.
const assert = require('node:assert/strict');
const { testDb } = require('./db');
const { createQuotas } = require('../server/quota');
const { suite, fixedClock } = require('./helpers');

const t = suite('quota-reserve');
const clock = fixedClock();
let h;
const ctx = { requesterType: 'service', requesterId: 'live', workflowKey: 'audio.stream' };

t.test('a migrated database', async () => { h = await testDb(); });

t.test('concurrent dollar reservations see each other; settle reconciles to actual and writes daily spend', async () => {
    const quotas = createQuotas(h.db, { clock });
    await quotas.upsert({ scope_type: 'service', scope_id: 'live', window: 'day', max_cost_usd: 1 });
    const r1 = await quotas.reserve(ctx, { costUsd: 0.6 });
    await assert.rejects(() => quotas.reserve(ctx, { costUsd: 0.6 }),
        (e) => e.status === 429, 'a second 0.6 reservation against a $1 cap is refused before dispatch');
    await quotas.account(ctx, r1, { provider: 'deepgram', model: 'nova-3', cost: 0.4, reservedCostUsd: 0.6 });
    const rows = await quotas.counters(ctx);
    const svc = rows.find((r) => r.quota.scope_type === 'service' && r.quota.window === 'day');
    assert.ok(svc, 'the service day counter exists');
    assert.ok(Math.abs(Number(svc.used.cost_usd) - 0.4) < 1e-9, `counter reconciles to the actual 0.4, got ${svc.used.cost_usd}`);
    const daily = await h.db.prepare("SELECT COALESCE(SUM(cost_usd), 0) AS c, COUNT(*) AS n FROM usage_daily WHERE workflow_key = 'audio.stream'").get();
    assert.ok(Math.abs(Number(daily.c) - 0.4) < 1e-9 && Number(daily.n) === 1, `daily spend carries the actual cost (got ${daily.c} over ${daily.n} rows)`);
});

t.test('a plain reserve without an estimate keeps the old request-count semantics', async () => {
    const quotas = createQuotas(h.db, { clock });
    const ctx2 = { requesterType: 'service', requesterId: 'chat', workflowKey: 'ai.complete' };
    const r = await quotas.reserve(ctx2);
    await quotas.account(ctx2, r, { provider: 'deepgram', model: 'nova-3', cost: 0.25 });
    const row = await h.db.prepare("SELECT requests, cost_usd FROM usage_counters WHERE scope_type = 'service' AND scope_id = 'chat' AND \"window\" = 'day'").get();
    assert.ok(row && Math.abs(Number(row.cost_usd) - 0.25) < 1e-9 && Number(row.requests) >= 1, `no-estimate reserves account the full actual cost as before (got ${row && row.cost_usd}/${row && row.requests})`);
});

t.test('two concurrent dollar reservations against a $1 cap: exactly one lands (10:40)', async () => {
    const quotas = createQuotas(h.db, { clock });
    await quotas.upsert({ scope_type: 'service', scope_id: 'stream', window: 'day', max_cost_usd: 1 });
    const ctxS = { requesterType: 'service', requesterId: 'stream', workflowKey: 'audio.stream' };
    const settled = await Promise.allSettled([quotas.reserve(ctxS, { costUsd: 0.6 }), quotas.reserve(ctxS, { costUsd: 0.6 })]);
    assert.strictEqual(settled.filter((r) => r.status === 'fulfilled').length, 1, 'exactly one concurrent reservation lands');
    const denied = settled.filter((r) => r.status === 'rejected');
    assert.strictEqual(denied.length, 1, 'the other is refused before dispatch');
    assert.strictEqual(denied[0].reason.status, 429);
    const row = await h.db.prepare("SELECT cost_usd FROM usage_counters WHERE scope_type = 'service' AND scope_id = 'stream' AND \"window\" = 'day'").get();
    assert.ok(Math.abs(Number(row.cost_usd) - 0.6) < 1e-9, `the counter carries one reservation only (got ${row.cost_usd})`);
});

t.test('a confirmed-unbilled account releases the tier hold instead of settling it (10:40)', async () => {
    const calls = [];
    const tiers = {
        settle: async () => { calls.push('settle'); },
        release: async () => { calls.push('release'); },
    };
    const quotas = createQuotas(h.db, { clock, tiers });
    const ctx3 = { requesterType: 'service', requesterId: 'chat', workflowKey: 'ai.complete' };
    const r1 = await quotas.reserve(ctx3);
    await quotas.account(ctx3, r1, { provider: 'mixed', model: '', cost: 0, attempts: [], hold: { ids: { 'ai-token': [], 'ai-usd': [] } }, unbilled: true });
    assert.deepStrictEqual(calls, ['release'], 'unbilled releases the hold');
    const r2 = await quotas.reserve(ctx3);
    await quotas.account(ctx3, r2, { provider: 'mixed', model: '', cost: 0, attempts: [], hold: { ids: { 'ai-token': [], 'ai-usd': [] } } });
    assert.deepStrictEqual(calls, ['release', 'settle'], 'a billed zero-cost account still settles');
});

t.test('overlapping exact and wildcard caps apply the strictest (10:56)', async () => {
    const quotas = createQuotas(h.db, { clock });
    await quotas.upsert({ scope_type: 'service', scope_id: 'strict1', window: 'day', max_cost_usd: 1 });
    await quotas.upsert({ scope_type: 'service', scope_id: '*', window: 'day', max_cost_usd: 0.5 });
    const ctxS = { requesterType: 'service', requesterId: 'strict1', workflowKey: 'audio.stream' };
    await quotas.reserve(ctxS, { costUsd: 0.4 });
    await assert.rejects(() => quotas.reserve(ctxS, { costUsd: 0.4 }),
        (e) => e.code === 'quota.exceeded' && /\$0\.5 per day/.test(e.message), 'the second 0.4 is refused against the strictest $0.5 wildcard cap, not the exact $1');
    const row = await h.db.prepare("SELECT cost_usd FROM usage_counters WHERE scope_type = 'service' AND scope_id = 'strict1' AND \"window\" = 'day'").get();
    assert.ok(Number(row.cost_usd) <= 0.5, `the counter never exceeds the strictest cap (got ${row.cost_usd})`);
});

t.test('close', async () => { await h.close(); });

t.run();
