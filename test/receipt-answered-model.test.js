'use strict';
/**
 * The receipt names the model that answered (12-07, found by the Exchange key probe): openvibe/auto answered from the
 * host's own Llama 3.2 1B (local2), while the disclosure said resolved_model "local2/deepseek-flash", a model local2
 * has no record of. The facts are set before the call; a provider that reports another model corrects them when the
 * registry knows nothing of the requested one. A model the registry knows keeps its own id.
 */
const assert = require('assert');
const { boot, suite, seamServer } = require('./helpers');

const t = suite('receipt-answered-model');
let h;
let seam;

const provider = (body) => h.registry.upsertProvider({ kind: 'http', auth_mode: 'none', status: 'active', capabilities: ['chat', 'generate'], priority: 50, timeout_ms: 5000, ...body });

t.test('boot with a provider that answers as another model', async () => {
    seam = await seamServer(() => ({ text: 'hello', model: 'llama3.2:1b', usage: { input: 3, output: 1 } }));
    h = await boot({ env: { AI_STUB_FALLBACK: 'false' } });
    await provider({ key: 'ghost', base_url: seam.url });
    await provider({ key: 'known', base_url: seam.url });
    await h.registry.upsertModel({ provider_key: 'known', model_key: 'known-1', status: 'active', cost: { in_per_mtok: 0, out_per_mtok: 0 }, metadata: {}, supports: { streaming: true } });
});

t.test('a model the provider has no record of: the receipt names the one that answered, and keeps the request', async () => {
    const route = { key: 'receipt-ghost', primary: { provider: 'ghost', model: 'deepseek-flash' }, fallbacks: [] };
    const run = await h.pool.execute(route, 'chat', { messages: [{ role: 'user', content: 'hi' }], maxTokens: 5 });
    assert.strictEqual(run.provider, 'ghost');
    const o = run.explain.openvibe;
    assert.strictEqual(o.resolved_model, 'ghost/llama3.2:1b', 'the model that answered');
    assert.strictEqual(o.requested_model, 'ghost/deepseek-flash', 'and what was asked for');
});

t.test('a model the registry knows keeps its own id', async () => {
    const route = { key: 'receipt-known', primary: { provider: 'known', model: 'known-1' }, fallbacks: [] };
    const run = await h.pool.execute(route, 'chat', { messages: [{ role: 'user', content: 'hi' }], maxTokens: 5 });
    assert.strictEqual(run.explain.openvibe.resolved_model, 'known/known-1');
    assert.strictEqual(run.explain.openvibe.requested_model, undefined);
});

t.run(() => h && h.stop());
