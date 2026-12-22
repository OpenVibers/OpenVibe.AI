'use strict';
/**
 * Every setup offer says why it is not ready (plan new 38): a disabled provider, missing
 * credentials, and a keyless provider waiting for its own address are distinct states, while
 * a ready keyless offer has no unavailable reason.
 */
const assert = require('assert');
const { boot, request, token, suite } = require('./helpers');

const t = suite('setup-unavailable-reasons');
const owner = token('network', ['ai.provider.manage', 'ai.usage.read']);

t.test('a disabled provider, missing credentials and missing keyless address are explained', async () => {
    const h = await boot({ env: { AI_USER_MODULES: 'off' } });
    try {
        const state = async () => (await request(h.base, 'GET', '/api/v1/setup', { tok: owner })).body;
        const offer = (body, stepId, provider) => {
            const step = body.steps.find((s) => s.id === stepId);
            return [step.recommended, ...step.alternatives, ...step.options].find((o) => o && o.provider === provider);
        };

        let body = await state();
        let chat = offer(body, 'chat', 'deepseek');
        assert.strictEqual(chat.configured, false);
        assert.strictEqual(chat.unavailable_reason, 'provider_disabled', 'the seeded provider is switched off');
        const search = offer(body, 'search', 'openvibe');
        assert.strictEqual(search.configured, true);
        assert.strictEqual(search.unavailable_reason, null, 'a ready keyless offer has no unavailable reason');
        const whisper = offer(body, 'stt', 'whisper');
        assert.strictEqual(whisper.configured, true, 'the local whisper.cpp offer needs no address or key');
        assert.strictEqual(whisper.unavailable_reason, null);

        await h.registry.upsertProvider({ key: 'deepseek', status: 'active', auth_mode: 'bearer', secret_ref: 'env:OV_SETUP_UNSET_KEY', base_url: 'https://api.deepseek.com' }, { actor: 'test' });
        body = await state();
        chat = offer(body, 'chat', 'deepseek');
        assert.strictEqual(chat.configured, false);
        assert.strictEqual(chat.unavailable_reason, 'missing_credentials', 'an active provider without its key is a credential problem');

        await h.registry.upsertProvider({ key: 'searxng', status: 'active', auth_mode: 'none', base_url: null }, { actor: 'test' });
        body = await state();
        let searx = offer(body, 'search', 'searxng');
        assert.strictEqual(searx.configured, false, 'a keyless engine that needs an address is not ready without one');
        assert.strictEqual(searx.unavailable_reason, 'missing_address');

        await h.registry.upsertProvider({ key: 'searxng', status: 'active', auth_mode: 'none', base_url: 'https://searx.test' }, { actor: 'test' });
        body = await state();
        searx = offer(body, 'search', 'searxng');
        assert.strictEqual(searx.configured, true, 'once its address is set the keyless engine is ready');
        assert.strictEqual(searx.unavailable_reason, null);

        await h.registry.upsertProvider({ key: 'deepseek', status: 'disabled' }, { actor: 'test' });
        body = await state();
        chat = offer(body, 'chat', 'deepseek');
        assert.strictEqual(chat.unavailable_reason, 'provider_disabled', 'turning the provider off overrides its key state');
    } finally {
        await h.stop();
    }
});

t.run();
