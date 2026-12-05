'use strict';
// A pin that names its provider ("gemini:gemini-flash-latest", the AI setup's pin) is that provider's model. Another
// provider that keeps a model list without it stays a failover with its own default model instead of being asked
// for the pinned name (12-05: Mistral got "gemini-flash-latest" on every vision call and answered 400 "Invalid
// model"). A provider with no model list at all keeps the old reading.
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('pin-authority-provider');
let h;

t.test('the pinned name goes to its provider; a listed provider without it fails over with its own model', async () => {
    h = await boot({ env: { PA_KEY: 'a', PB_KEY: 'b', AI_USER_MODULES: 'off' } });
    const r = h.registry;
    await r.upsertProvider({ key: 'pa', kind: 'openai', status: 'active', base_url: 'https://pa.example/v1', auth_mode: 'bearer', secret_ref: 'env:PA_KEY', capabilities: ['chat'] });
    await r.upsertProvider({ key: 'pb', kind: 'openai', status: 'active', base_url: 'https://pb.example/v1', auth_mode: 'bearer', secret_ref: 'env:PB_KEY', capabilities: ['chat'], default_model: 'pb-small' });
    await r.upsertProvider({ key: 'pc', kind: 'openai', status: 'active', base_url: 'https://pc.example/v1', auth_mode: 'bearer', secret_ref: 'env:PB_KEY', capabilities: ['chat'] });
    await r.upsertModel({ provider_key: 'pa', model_key: 'gm-latest', type: 'chat', status: 'active' });
    await r.upsertModel({ provider_key: 'pb', model_key: 'pb-small', type: 'chat', status: 'disabled' });   // pb lists models, none active
    const route = await r.createRouteVersion('test.pinned', { capability: 'chat', primary: { provider: 'pa', model: 'gm-latest' },
        fallbacks: [{ provider: 'pb' }, { provider: 'pc' }],
        constraints: { model: 'gm-latest', authority: 'pa:gm-latest', objective: 'correctness' } }, { actor: 'test' });
    const placed = await h.pool.candidates(route, ['chat'], 'chat');
    const list = placed.explain.candidates.map((c) => `${c.provider}:${c.model || ''}`);
    assert.ok(list.includes('pa:gm-latest'), `the pinned provider has the pinned model (${list})`);
    assert.ok(!list.includes('pb:gm-latest'), 'a provider that lists its models is never asked for the pinned name');
    assert.ok(list.includes('pb:pb-small'), 'it stays a failover with its own model');
    assert.ok(list.includes('pc:gm-latest'), 'a provider with no model list keeps the old reading');
});

t.test('close', async () => { if (h) await h.stop(); });
t.run();
