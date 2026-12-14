'use strict';
/**
 * 12-13 (Codex's row:ai cloudflare; the owner, 12-11: "implement all the image models we can, and interconnected with
 * OpenVibe.exchange"): Cloudflare was connected and made pictures, yet AI held 1 of the 12 Cloudflare models its setup
 * catalog lists, so Exchange said "No models yet". After a test of a provider passes, every model the catalog lists for
 * it is in the models table with the catalog's price; a model already there keeps its own row; a failed test adds none.
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, request, token, seamServer, suite } = require('./helpers');
const { STEPS, offersOf } = require('../server/setup/catalog');

const t = suite('setup-seed-offers');
const owner = token('network', ['ai.provider.manage']);
const keys = { OV_CONFIG_KEKS: `test:${crypto.randomBytes(32).toString('base64')}`, OV_CONFIG_KEK_CURRENT: 'test', AI_USER_MODULES: 'off' };
const PICTURE = Buffer.alloc(600, 7).toString('base64');
const SCHNELL = '@cf/black-forest-labs/flux-1-schnell';
const catalogModels = (provider) => [...new Set(STEPS.flatMap((s) => (s.modelType && s.id !== 'search' ? offersOf(s) : []))
    .filter((o) => o.provider === provider).map((o) => o.model))];
let h;
let seam;
let fail = false;

t.test('a passing Cloudflare test adds every Cloudflare model of the catalog, priced', async () => {
    seam = await seamServer(() => (fail ? { status: 403, body: { success: false, errors: [{ message: 'bad token' }] } } : { success: true, result: { image: PICTURE } }));
    h = await boot({ env: keys });
    await h.registry.upsertProvider({
        key: 'cloudflare', display_name: 'Cloudflare AI', kind: 'cloudflare', status: 'disabled',
        base_url: `${seam.url}/client/v4/accounts/0123456789abcdef0123456789abcdef`, auth_mode: 'bearer', secret_ref: 'vault:cloudflare',
        default_model: SCHNELL, capabilities: ['image'],
    }, { actor: 'test' });
    // One catalog model is already there with its own price: it is left as it is.
    await h.registry.upsertModel({ provider_key: 'cloudflare', model_key: 'pruna/p-image', display_name: 'Pruna (own row)', type: 'image', status: 'active',
        metadata: { price_per_image_usd: 0.123 } }, { actor: 'test' });
    let r = await request(h.base, 'PUT', '/api/v1/setup/providers/cloudflare/key', { tok: owner, body: { key: 'cf-test-token-abcd1234' } });
    assert.strictEqual(r.status, 200, r.text);

    const listed = catalogModels('cloudflare');
    assert.ok(listed.length >= 10, `the catalog lists Cloudflare's models (${listed.length})`);
    r = await request(h.base, 'POST', '/api/v1/setup/test/image', { tok: owner, body: { provider: 'cloudflare', model: SCHNELL } });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.body.ok, true);
    const expected = listed.filter((m) => m !== SCHNELL && m !== 'pruna/p-image').sort();
    assert.deepStrictEqual([...r.body.models_added].sort(), expected, 'every other catalog model is added, and only those');

    for (const m of listed) {
        const row = await h.registry.getModel('cloudflare', m);
        assert.ok(row, `${m} is in the models table`);
        assert.strictEqual(row.type, 'image', m);
        assert.strictEqual(row.status, 'active', m);
        assert.ok(Number(row.metadata.price_per_image_usd) > 0, `${m} has its per-picture price`);
    }
    assert.strictEqual(Number((await h.registry.getModel('cloudflare', 'google/nano-banana')).metadata.price_per_image_usd), 0.039, 'the catalog price');
    const own = await h.registry.getModel('cloudflare', 'pruna/p-image');
    assert.strictEqual(Number(own.metadata.price_per_image_usd), 0.123, 'a model already there keeps its own price');
    assert.strictEqual(own.display_name, 'Pruna (own row)');

    // A second passing test adds nothing new.
    r = await request(h.base, 'POST', '/api/v1/setup/test/image', { tok: owner, body: { provider: 'cloudflare', model: SCHNELL } });
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual(r.body.models_added, []);
});

t.test('a failed test adds no models', async () => {
    await h.registry.upsertProvider({
        key: 'replicate', display_name: 'Replicate', kind: 'replicate', status: 'disabled', base_url: seam.url,
        auth_mode: 'bearer', secret_ref: 'vault:replicate', default_model: 'black-forest-labs/flux-schnell', capabilities: ['image'],
    }, { actor: 'test' });
    let r = await request(h.base, 'PUT', '/api/v1/setup/providers/replicate/key', { tok: owner, body: { key: 'r8-test-token-abcd1234' } });
    assert.strictEqual(r.status, 200, r.text);
    fail = true;
    r = await request(h.base, 'POST', '/api/v1/setup/test/image', { tok: owner, body: { provider: 'replicate', model: 'black-forest-labs/flux-schnell' } });
    assert.notStrictEqual(r.status, 200, 'the test failed');
    for (const m of catalogModels('replicate').filter((x) => x !== 'black-forest-labs/flux-schnell')) {
        assert.strictEqual(await h.registry.getModel('replicate', m), null, `${m} was not added`);
    }
    fail = false;
});

t.run();
