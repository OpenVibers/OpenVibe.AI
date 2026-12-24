'use strict';
// GET /api/v1/ai-companies: the AI companies OpenVibe sends work to now, built from the provider records the router
// may use. A provider switched on with its key is listed with what it keeps and whether it trains, each with its
// page; one that declares nothing says "we don't know"; one switched off or without its key leaves the list; a
// failed read is a 503, never an empty list; no key, base URL, price or internal name leaves it.
const assert = require('assert');
const { boot, request, suite } = require('./helpers');
const { companiesFrom } = require('../server/companies');

const t = suite('ai-companies');
let h;
// A made-up key, built at run time: it must never appear in the list.
const SECRET = ['not', 'a', 'real', 'key', String(process.pid)].join('-');
const get = async () => {
    const r = await request(h.base, 'GET', '/api/v1/ai-companies', { headers: { Origin: 'https://openvibe.network' } });
    assert.strictEqual(r.status, 200, r.text);
    return r;
};
const named = (r, company) => r.body.companies.find((c) => c.company === company);
const provider = (key, extra = {}) => ({
    key, kind: 'openai', status: 'active', base_url: `https://${key}.internal.example/v1`, auth_mode: 'bearer',
    secret_ref: 'env:ACME_KEY', default_model: `${key}-chat`, capabilities: ['chat'], timeout_ms: 5000, priority: 50, ...extra,
});

t.test('boot', async () => { h = await boot({ env: { ACME_KEY: SECRET } }); });

t.test('a provider switched on with its key is listed, each fact with its page', async () => {
    await h.registry.upsertProvider(provider('acme', { display_name: 'Acme AI', metadata: {
        data_policy: { trains: false, training: false, retention: 'limited', retention_days: 30, terms_url: 'https://acme.example/privacy', source: 'https://acme.example/data', checked: '2026-12-01' },
        privacy: { label: 'anonymized', terms_url: 'https://acme.example/privacy', wording: 'API data is kept for 30 days for abuse checks and never used for training.', checked: '2026-12-01' },
        pool_key: 'internal-pool',
    } }), { origin: 'admin' });
    await h.registry.upsertModel({ provider_key: 'acme', model_key: 'acme-large', display_name: 'Acme Large', type: 'chat', cost: {} });
    await h.registry.upsertModel({ provider_key: 'acme', model_key: 'acme-ears', display_name: 'Acme Ears', type: 'stt', cost: {} });
    const r = await get();
    assert.strictEqual(r.headers.get('cache-control'), 'public, max-age=300');
    assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
    assert.strictEqual(r.body.count, r.body.companies.length);
    assert.deepStrictEqual(named(r, 'Acme AI'), {
        id: 'acme-ai', company: 'Acme AI', label: 'anonymized',
        says: 'Keeps what you send for 30 days, and does not train on it.',
        uses: ['chat and writing', 'speech to text'], models: ['Acme Ears', 'Acme Large'],
        keeps: { answer: 'yes', days: 30, source: 'https://acme.example/data' },
        trains: { answer: 'no', source: 'https://acme.example/data' },
        region: null, wording: 'API data is kept for 30 days for abuse checks and never used for training.',
        policy_url: 'https://acme.example/privacy', checked_on: '2026-12-01',
    });
    for (const leak of [SECRET, 'ACME_KEY', 'internal.example', 'internal-pool', '"acme"', 'cost', 'secret']) assert.ok(!r.text.includes(leak), `no ${leak} in the list`);
});

t.test('a provider that declares nothing says it is unknown', async () => {
    await h.registry.upsertProvider(provider('quiet', { display_name: 'Quiet Labs', metadata: {} }), { origin: 'admin' });
    const r = await get();
    const q = named(r, 'Quiet Labs');
    assert.ok(q, 'listed');
    assert.strictEqual(q.says, 'We don\'t know if it keeps what you send or trains on it.');
    assert.deepStrictEqual(q.keeps, { answer: 'unknown', days: null, source: null });
    assert.deepStrictEqual(q.trains, { answer: 'unknown', source: null });
    assert.strictEqual(q.label, 'anonymized');
    assert.strictEqual(q.checked_on, null);
    assert.deepStrictEqual(q.models, ['quiet-chat'], 'with no model rows, the model it answers with');
});

t.test('switched off, or without its key, it leaves the list; a hidden one stays', async () => {
    await h.registry.upsertProvider(provider('keyless', { display_name: 'Keyless Co', secret_ref: 'env:NOT_SET_ANYWHERE' }), { origin: 'admin' });
    await h.registry.upsertProvider(provider('shy', { display_name: 'Shy Inc', metadata: { hidden: true } }), { origin: 'admin' });
    let r = await get();
    assert.ok(!named(r, 'Keyless Co'), 'no key: the router cannot send it anything');
    assert.ok(named(r, 'Shy Inc'), 'hidden from the catalog is not hidden from the router');
    assert.ok(named(r, 'Acme AI'));
    await h.registry.upsertProvider({ key: 'acme', status: 'disabled' }, { origin: 'admin' });
    r = await get();
    assert.ok(!named(r, 'Acme AI'), 'switched off: gone');
    await h.registry.upsertProvider({ key: 'acme', status: 'active' }, { origin: 'admin' });
    await h.registry.upsertModel({ provider_key: 'acme', model_key: 'acme-ears', status: 'disabled' });
    r = await get();
    assert.deepStrictEqual(named(r, 'Acme AI').models, ['Acme Large'], 'a model switched off leaves the line');
});

t.test('a failed read is a 503, never an empty list', async () => {
    const real = h.registry.listProviders;
    h.registry.listProviders = async () => { throw new Error('connection reset'); };
    try {
        const r = await request(h.base, 'GET', '/api/v1/ai-companies');
        assert.strictEqual(r.status, 503);
        assert.strictEqual(r.body.code, 'ai.companies_unavailable');
        assert.strictEqual(r.headers.get('cache-control'), 'no-store');
    } finally { h.registry.listProviders = real; }
});

t.test('two records of one company: the weaker reading wins', () => {
    const rec = (key, data_policy) => ({ key, display_name: 'Twin AI', kind: 'openai', status: 'active', auth_mode: 'none', capabilities: ['chat'], metadata: { data_policy } });
    const [c] = companiesFrom({ providers: [
        rec('twin-a', { trains: false, training: false, retention: 'none', retention_days: 0, terms_url: 'https://twin.example/a', checked: '2026-12-10' }),
        rec('twin-b', { trains: null, retention_days: 7, terms_url: 'https://twin.example/b', checked: '2026-11-02' }),
    ], env: {} });
    assert.strictEqual(c.company, 'Twin AI');
    assert.deepStrictEqual(c.keeps, { answer: 'yes', days: 7, source: 'https://twin.example/b' });
    assert.deepStrictEqual(c.trains, { answer: 'unknown', source: 'https://twin.example/b' });
    assert.strictEqual(c.label, 'anonymized');
    assert.strictEqual(c.checked_on, '2026-11-02', 'the older check day');
    assert.strictEqual(c.says, 'Keeps what you send for 7 days, and we don\'t know if it trains on it.');
});

t.test('stop', async () => { await h.stop(); });

t.run();
