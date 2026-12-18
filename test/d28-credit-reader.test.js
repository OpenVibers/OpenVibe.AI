'use strict';
const assert = require('node:assert/strict');
const { createCreditReader } = require('../server/budget/credit-reader');
const { createBudgetAccounts } = require('../server/budget/accounts');
const { paceGrant } = require('../server/budget/pace');
const now = Date.parse('2026-12-17T21:00:00Z');
const snapshot = { account_id: 'org-a', observed_at: '2026-12-17T20:00:00Z', month_start: '2026-12-01T00:00:00.000Z', month_cost_usd: '12',
    grants: [{ grant_id: 'plan', kind: 'plan', remaining_usd: '200', expires_at: '2027-01-01T00:00:00Z' },
        { grant_id: 'gift', kind: 'gift', remaining_usd: '2.50', expires_at: '2026-12-18T00:00:00Z' },
        { grant_id: 'expired', kind: 'promo', remaining_usd: '300', expires_at: '2026-12-17T00:00:00Z' }] };
(async () => {
    const calls = [];
    const reader = createCreditReader({ clock: { now: () => now }, secret: (ref) => ({ 'env:TEST_A': 'fixture-a', 'env:TEST_B': 'fixture-b' })[ref], fetchImpl: async (url, options) => {
        const u = new URL(url);
        calls.push([u, options]);
        assert.equal(options.redirect, 'error');
        if (u.hostname === 'api.anthropic.com') {
            assert.equal(options.headers['x-api-key'], 'fixture-a');
            if (u.pathname.endsWith('/usage')) return Response.json({ data: [{ usage: { total_tokens: 50 } }], has_more: false });
            const next = u.searchParams.get('page');
            return Response.json({ data: [{ cost: { currency: 'USD', amount: next ? '125' : '75' } }], has_more: !next, next_page: next ? null : 'p2' });
        }
        assert.equal(u.hostname, 'api.openai.com');
        assert.equal(options.headers.Authorization, 'Bearer fixture-b');
        if (u.pathname.endsWith('/costs')) return Response.json({ data: [{ results: [{ amount: { currency: 'usd', value: 3 } }] }], has_more: false });
        return Response.json({ data: [{ results: [{ input_tokens: 3, output_tokens: 1 }] }], has_more: false });
    } });
    const a = await reader.read({ provider: 'anthropic', account_id: 'org-a', admin_key_ref: 'env:TEST_A', manual: snapshot });
    assert.equal(a.cost_micros, 2000000);
    assert.equal(a.total_tokens, 50);
    assert.deepEqual(a.grants.map((g) => [g.grant_id, g.remaining_micros]), [['gift', 2500000], ['plan', 200000000]]);
    const b = await reader.read({ provider: 'openai', account_id: 'org-b', admin_key_ref: 'env:TEST_B' });
    assert.equal(b.cost_micros, 3000000);
    assert.equal(b.total_tokens, 4);
    assert.equal(b.grants, null);
    assert.equal(calls.length, 5);
    await assert.rejects(reader.read({ provider: 'anthropic', account_id: 'org-b', manual: snapshot }), /invalid credit snapshot/);
    const failed = createCreditReader({ clock: { now: () => now }, secret: () => 'fixture', fetchImpl: async (url) => {
        if (url.searchParams.has('page')) return new Response('', { status: 503 });
        return Response.json({ data: [], has_more: true, next_page: 'partial' });
    } });
    const f = await failed.read({ provider: 'anthropic', account_id: 'org-a', admin_key_ref: 'env:TEST_A', manual: snapshot });
    assert.equal(f.cost_source, 'manual');
    assert.equal(f.cost_micros, 12000000);
    assert.equal(f.total_tokens, null);
    const day = 86400000;
    const start = Date.UTC(2026, 11, 1);
    const g = { observedAt: start, expiresAt: start + 30 * day, remaining: 30000000 };
    assert.equal(paceGrant({ ...g, now: start }).allowance, 950000);
    assert.equal(paceGrant({ ...g, now: start + 6 * day, debitBeforeToday: 0 }).allowance, 1187500);
    assert.equal(paceGrant({ ...g, now: start + 6 * day, debitToday: 1187500 }).allowance, 0);
    assert.equal(paceGrant({ ...g, now: start + 30 * day }).allowance, 0);
    assert.equal(paceGrant({ ...g, now: start, expiresAt: start + day }).allowance, 28500000);
    let current = now;
    let reads = 0;
    const accounts = [{ provider: 'anthropic', account_id: 'org-a', admin_key_ref: 'env:TEST_A' },
        { provider: 'anthropic', account_id: 'org-b', admin_key_ref: 'env:TEST_B' }];
    const opts = { env: { AI_BUDGET_ACCOUNTS: JSON.stringify(accounts) }, ttlMs: 60000, clock: { now: () => current },
        reader: { read: async ({ account_id }) => {
            reads++;
            if (account_id === 'org-b') throw new Error('private fixture');
            return { account_id, grants: current < now + 1000 ? [{ expires_at: new Date(now + 1000).toISOString() }] : [] };
        } } };
    const observed = createBudgetAccounts(opts);
    const [x, y] = await Promise.all([observed.list(), observed.list()]);
    assert.deepEqual(x, y);
    assert.equal(reads, 2);
    assert.deepEqual(x[1], { provider: 'anthropic', account_id: 'org-b', balance_source: 'unknown', cost_source: 'unknown', usage_source: 'unknown', grants: null });
    current += 1000;
    assert.deepEqual((await observed.list())[0].grants, []);
    assert.equal(reads, 4);
    accounts[1].admin_key_ref = accounts[0].admin_key_ref;
    assert.throws(() => createBudgetAccounts({ env: { AI_BUDGET_ACCOUNTS: JSON.stringify(accounts) } }), /duplicate/);
    console.log('D28 account cache, credit reader and pacing fixture tests passed');

})().catch((err) => { console.error(err); process.exitCode = 1; });
