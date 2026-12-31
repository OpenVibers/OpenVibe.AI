'use strict';
// Public company-list handler with invented catalogue rows only. No listening socket,
// keys, database, model execution or external services.
const assert = require('node:assert/strict');
const { companiesRoute, companiesFrom } = require('../server/companies');
const { byKey } = require('../server/providers/pool-providers');
const cloudflare = byKey.get('cloudflare');
const provider = { key: 'cloudflare', kind: 'cloudflare', display_name: cloudflare.display_name,
    status: 'active', auth_mode: 'none', capabilities: ['image'], default_model: cloudflare.default_model,
    metadata: { data_policy: cloudflare.data_policy, privacy: cloudflare.privacy } };
const model = (model_key, display_name, extra = {}) => ({ provider_key: 'cloudflare', model_key, display_name, type: 'image', status: 'active', ...extra });
const rows = [
    model('@cf/black-forest-labs/flux-1-schnell', 'FLUX Workers'),
    model('black-forest-labs/flux-3-image-klein', 'FLUX Gateway'),
    model('google/nano-banana', 'Nano Banana'),
    model('pruna/p-image', 'P-Image'),
    model('xai/grok-imagine-image', 'Grok Imagine'),
    model('bytedance/seedream-4.0', 'Seedream'),
    model('recraft/recraftv4-1-vector', 'Recraft SVG'),
    model('klingai/kling-v4-image', 'Kling Image'),
    model('recraft/disabled', 'Not active', { status: 'disabled' }),
    model('pruna/missing', 'Not present', { metadata: { missing_since: '2026-12-30' } }),
];
const unknown = "We don't know if it keeps what you send or trains on it.";
const by = (list) => new Map(list.map((c) => [c.company, c]));
(async () => {
    let body;
    const res = { setHeader() {}, json(value) { body = value; return value; } };
    const handler = companiesRoute({ registry: { listProviders: async () => [provider], listModels: async () => rows }, env: {}, clock: { now: () => 0 } });
    await handler({}, res);
    const list = by(body.companies);
    assert.deepEqual([...list.keys()], ['Black Forest Labs', 'ByteDance', 'Cloudflare', 'Google', 'Kling', 'Pruna AI', 'Recraft', 'xAI']);
    assert.equal(body.count, 8);
    assert.deepEqual(list.get('Cloudflare').models, ['FLUX Workers']);
    assert.equal(list.get('Cloudflare').says, 'Keeps nothing you send, and does not train on it.');
    const expected = { 'Black Forest Labs': 'FLUX Gateway', ByteDance: 'Seedream', Google: 'Nano Banana', Kling: 'Kling Image', 'Pruna AI': 'P-Image', Recraft: 'Recraft SVG', xAI: 'Grok Imagine' };
    for (const [maker, name] of Object.entries(expected)) {
        const c = list.get(maker);
        assert.deepEqual(c.models, [name]);
        assert.deepEqual(c.uses, ['making pictures']);
        assert.equal(c.says, unknown);
        assert.equal(c.label, 'anonymized');
        assert.equal(c.our_account.length, 0);
        assert.equal(c.keeps.answer, 'unknown');
        assert.equal(c.trains.answer, 'unknown');
        assert.ok(c.wording.includes('AI Gateway'));
        const modelId = rows.find((r) => r.display_name === name).model_key;
        assert.equal(c.policy_url, 'https://developers.cloudflare.com/ai/models/' + modelId + '/');
        assert.equal(c.keeps.source, null);
        assert.equal(c.trains.source, null);
    }
    assert.deepEqual(companiesFrom({ providers: [{ ...provider, status: 'disabled' }], models: rows, env: {} }), []);
    assert.deepEqual(companiesFrom({ providers: [provider], models: [...rows].reverse(), env: {} }), body.companies);
    // No model rows: the existing Workers AI default still has its own reading.
    const fallback = companiesFrom({ providers: [provider], env: {} });
    assert.deepEqual(fallback.map((c) => c.company), ['Cloudflare']);
    assert.equal(fallback[0].says, list.get('Cloudflare').says);
    // An unknown author does not invent a maker or borrow the Workers AI reading.
    const unnamed = companiesFrom({ providers: [provider], models: [model('unknown-author/picture', 'Mystery')], env: {} });
    assert.equal(unnamed[0].company, 'A provider we have not named');
    assert.equal(unnamed[0].says, unknown);
    // A known maker's not-yet-read model must not link to a different model's page.
    const future = companiesFrom({ providers: [provider], models: [model('google/future-picture', 'Future')], env: {} })[0];
    assert.equal(future.company, 'Google');
    assert.equal(future.policy_url, null);
    // A custom non-gateway record merely named Cloudflare is not split.
    const similarlyNamed = { ...provider, key: 'ordinary', kind: 'openai', display_name: 'Cloudflare' };
    const ordinary = companiesFrom({ providers: [similarlyNamed], models: [model('google/nano-banana', 'Same name', { provider_key: 'ordinary' })], env: {} });
    assert.deepEqual(ordinary.map((x) => x.company), ['Cloudflare']);
    // A direct maker's known reading must not turn an unverified gateway reading into certainty.
    const direct = { key: 'google', kind: 'openai', display_name: 'Google', status: 'active', auth_mode: 'none',
        capabilities: ['image'], default_model: 'Direct Google', metadata: { data_policy: { trains: false, training: false, retention: 'none', retention_days: 0 } } };
    const merged = by(companiesFrom({ providers: [direct, provider], models: [rows[2]], env: {} })).get('Google');
    assert.deepEqual(merged.models, ['Direct Google', 'Nano Banana']);
    assert.equal(merged.says, unknown);
    assert.equal(merged.keeps.answer, 'unknown');
    assert.deepEqual(merged, by(companiesFrom({ providers: [provider, direct], models: [rows[2]], env: {} })).get('Google'));
    assert.ok(merged.wording.includes('AI Gateway'));
    // Explicit per-model scoped evidence on the current catalogue can be shown, but not a sibling reading.
    const scoped = { ...provider, metadata: { ...provider.metadata, data_policy: { ...provider.metadata.data_policy,
        scoped: [...provider.metadata.data_policy.scoped, { model_prefix: 'pruna/p-image', trains: false, training: false,
            retention: 'limited', retention_days: 7, source: 'https://example.invalid/fixture-reading', checked: '2026-12-31' }] } } };
    const evidence = by(companiesFrom({ providers: [scoped], models: [rows[3], rows[4]], env: {} }));
    assert.equal(evidence.get('Pruna AI').says, 'Keeps what you send for 7 days, and does not train on it.');
    assert.equal(evidence.get('Pruna AI').keeps.source, 'https://example.invalid/fixture-reading');
    assert.equal(evidence.get('xAI').says, unknown);
    console.log('cloudflare-company-readings: ok');
})().catch((error) => { console.error(error); process.exitCode = 1; });
