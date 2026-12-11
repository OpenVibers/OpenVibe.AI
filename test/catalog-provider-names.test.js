'use strict';
// A model by its provider's own name runs with the catalog on (12-11): Codes' goal check sent "deepseek-chat", hosted
// Claude Code always sends its own "claude-sonnet-5-5", and both answered ai.model_not_found once Exchange listed every
// model by its exact id. A name active providers serve (or "provider/model") resolves to those offers; a name nobody
// serves, or only a switched-off provider serves, is still refused; aliases and exact ids are unchanged.
//
//   node test/catalog-provider-names.test.js
const assert = require('node:assert/strict');
const modelCatalog = require('../server/providers/model-catalog');

const providers = [
    { key: 'deepseek', kind: 'openai', status: 'active', provider_access: 'AUTHORIZED_WHOLESALE', metadata: {} },
    { key: 'anthropic', kind: 'anthropic', status: 'active', provider_access: 'AUTHORIZED_WHOLESALE', metadata: {} },
    { key: 'openrouter', kind: 'openai', status: 'active', provider_access: 'AUTHORIZED_WHOLESALE', metadata: {} },
    { key: 'old', kind: 'openai', status: 'disabled', provider_access: 'AUTHORIZED_WHOLESALE', metadata: {} },
];
const row = (provider_key, model_key, status = 'active') => ({ provider_key, model_key, display_name: model_key, type: 'chat', status,
    supports: { tools: true, json: true, vision: false, streaming: true }, metadata: {}, context_window: 128000, max_output: 8192,
    cost_in_per_mtok: 0.1, cost_out_per_mtok: 0.2 });
const rows = [row('deepseek', 'deepseek-chat'), row('anthropic', 'claude-sonnet-5-5'), row('openrouter', 'claude-sonnet-5-5'),
    row('old', 'retired-model'), row('deepseek', 'deepseek-old', 'disabled')];
const registry = { listProviders: async () => providers, listModels: async () => rows };
const route = { key: 'default.chat', constraints: { objective: 'balanced' } };

(async () => {
    let r = await modelCatalog.select({ registry, model: 'deepseek-chat', route });
    assert.deepEqual([r.kind, r.offers.map((o) => `${o.provider}/${o.model}`)], ['exact', ['deepseek/deepseek-chat']]);

    r = await modelCatalog.select({ registry, model: 'claude-sonnet-5-5', route });
    assert.deepEqual(r.offers.map((o) => o.provider).sort(), ['anthropic', 'openrouter'], 'every active provider that serves it');

    r = await modelCatalog.select({ registry, model: 'anthropic/claude-sonnet-5-5', route });
    assert.deepEqual(r.offers.map((o) => o.provider), ['anthropic'], 'provider/model names that provider');

    for (const name of ['nobody-serves-this', 'retired-model', 'deepseek-old', '']) {
        await assert.rejects(modelCatalog.select({ registry, model: name, route }), (e) => e.code === 'ai.model_not_found', name || '(empty)');
    }
    r = await modelCatalog.select({ registry, model: 'openvibe/economy', route });
    assert.equal(r.kind, 'alias', 'aliases unchanged');
    console.log('catalog-provider-names: a provider\'s own model name runs with the catalog on');
})().catch((e) => { console.error(e); process.exit(1); });
