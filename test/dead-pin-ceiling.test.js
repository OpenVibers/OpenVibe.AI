'use strict';
/**
 * A route pinned to a model that is gone falls back within the pin's price (12-13: OpenAI shut down gpt-5-mini and
 * gpt-5-nano on 12-11; 14 routes still pinned them, and background.creative's fallback, ranked strong tier first for a
 * heavy job, took Claude Opus 5.5 at $20/Mtok out: $0.70 of the day's $1 cap in 39 requests, then 237 refusals).
 *   - pinned to a disabled $0.40/Mtok model, a heavy job takes the capable model within 4x that (min $2), not the
 *     $50 strong tier, and the explain says why (pin_gone);
 *   - with nothing cheaper the dear model still answers (a last resort, never a refusal);
 *   - a route with no pin keeps the strong tier for a heavy job, as before.
 */
const assert = require('assert');
const { boot, request, token, suite, seamServer, ALL } = require('./helpers');

const t = suite('dead-pin-ceiling');
const tok = token('live', ALL);
let h;
let srv;
const DESCRIBED = { listed: true, synced_at: '2026-10-31T00:00:00.000Z' };
const HEAVY = { messages: [{ role: 'user', content: 'write the long piece' }], reasoning: true, maxTokens: 8000, timeoutMs: 3000 };

async function provider(body) {
    const r = await request(h.base, 'POST', '/api/v1/providers', { tok, body: { kind: 'http', auth_mode: 'none', timeout_ms: 3000, ...body } });
    assert.strictEqual(r.status, 201, r.text);
}
async function model(providerKey, modelKey, body) {
    const r = await request(h.base, 'POST', '/api/v1/models', { tok, body: { provider_key: providerKey, model_key: modelKey, type: 'chat', status: 'active', ...body } });
    assert.strictEqual(r.status, 201, r.text);
}
async function route(key, body) {
    const r = await request(h.base, 'POST', '/api/v1/routes/' + key + '/versions', { tok, body });
    assert.strictEqual(r.status, 201, r.text);
    return r.body.route;
}
const run = (r) => h.pool.execute(r, 'chat', HEAVY, { routeKey: r.key, routeVersion: r.version, workflowKey: 'test.creative' });

t.test('a dead pin falls back within its price, not to the strong tier', async () => {
    srv = await seamServer(() => ({ text: 'a piece', model: 'm', usage: { input: 3, output: 1 } }));
    h = await boot({ env: { AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0' } });
    await provider({ key: 'gone', base_url: srv.url, capabilities: ['chat', 'generate'], default_model: 'gone-m' });
    await model('gone', 'gone-m', { status: 'disabled', cost: { in_per_mtok: 0.05, out_per_mtok: 0.4 }, metadata: { tier: 'fast', ...DESCRIBED } });
    await provider({ key: 'cheap', base_url: srv.url, capabilities: ['chat', 'generate'], default_model: 'cheap-m' });
    await model('cheap', 'cheap-m', { cost: { in_per_mtok: 0.26, out_per_mtok: 0.38 }, metadata: { tier: 'balanced', ...DESCRIBED } });
    await provider({ key: 'dear', base_url: srv.url, capabilities: ['chat', 'generate'], default_model: 'dear-m' });
    await model('dear', 'dear-m', { cost: { in_per_mtok: 4, out_per_mtok: 20 }, metadata: { tier: 'strong', reasoning: true, ...DESCRIBED } });

    const pinned = await route('test.dead-pin', { capability: 'chat', constraints: { model: 'gone-m', authority: 'gone:gone-m', objective: 'correctness' }, timeout_ms: 3000 });
    const out = await run(pinned);
    assert.strictEqual(out.explain.task.weight, 'heavy', 'a heavy job (where the strong tier leads)');
    assert.strictEqual(out.provider, 'cheap', `within the pin's price, not the $20 strong tier: ${JSON.stringify(out.explain.ranked)}`);
    assert.deepStrictEqual(out.explain.pin_gone, { authority: 'gone:gone-m', ceiling_usd_per_mtok: 2 }, 'the explain says the pin is gone and what it allows');

    const plain = await route('test.no-pin', { capability: 'chat', constraints: { objective: 'correctness' }, timeout_ms: 3000 });
    const strong = await run(plain);
    assert.strictEqual(strong.provider, 'dear', 'a route with no pin keeps the strong tier for a heavy job');
    assert.strictEqual(strong.explain.pin_gone, undefined);
});

t.test('with nothing within the price, the dear model still answers', async () => {
    const r1 = await request(h.base, 'PATCH', '/api/v1/models/cheap/cheap-m', { tok, body: { status: 'disabled' } });
    if (r1.status >= 400) await model('cheap', 'cheap-m', { status: 'disabled', cost: { in_per_mtok: 0.26, out_per_mtok: 0.38 } }).catch(() => {});
    const pinned = await route('test.dead-pin-2', { capability: 'chat', constraints: { model: 'gone-m', authority: 'gone:gone-m', objective: 'correctness' }, timeout_ms: 3000 });
    const out = await run(pinned);
    assert.strictEqual(out.provider, 'dear', 'a last resort, never a refusal');
});

t.test('close', async () => { if (h) await h.stop(); if (srv) await srv.close(); });
t.run();
