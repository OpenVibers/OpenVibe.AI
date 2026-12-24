'use strict';
// GET /api/v1/ai-companies: the AI companies OpenVibe sends work to now, built from the provider records the router
// may use. A provider switched on with its key is listed with what it keeps and whether it trains, each with its
// page; one that declares nothing says "we don't know"; one switched off or without its key leaves the list; a
// failed read is a 503, never an empty list; no key, base URL, price or internal name leaves it.
const assert = require('assert');
const { boot, request, suite, token } = require('./helpers');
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

// Google's Decisions API, stubbed: what POST /api/v1/decisions sends it.
const google = [];
const fetchImpl = async (url, opts) => {
    if (String(url).startsWith('https://generativelanguage.googleapis.com/v1beta/decisions')) {
        google.push(JSON.parse(opts.body).input);
        return { ok: true, status: 200, json: async () => ({ answers: { is_spam: { type: 'noul', noul: 0.04, confidence: 0.96 } }, usage: { total_input_tokens: 10 } }) };
    }
    return globalThis.fetch(url, opts);
};

t.test('boot', async () => { h = await boot({ fetchImpl, env: { ACME_KEY: SECRET, GEMINI_DECIDE_TEST_KEY: 'g-key', AI_USER_MODULES: 'off' } }); });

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

t.test('Google is listed whenever the Decisions API can be sent words, even with its record switched off', async () => {
    let r = await get();
    assert.ok(!r.body.companies.some((c) => c.models.includes('gemini-decision-1')), 'no Gemini key: not listed');
    await h.registry.upsertProvider({ key: 'gemini', secret_ref: 'env:GEMINI_DECIDE_TEST_KEY' }, { origin: 'admin' });
    const row = await h.registry.getProvider('gemini');
    assert.strictEqual(row.status, 'disabled', 'the record is off: the router sends it nothing');
    const CAP = token('network', ['ai.run.create'], { sub: 'svc:network' });
    const d = await request(h.base, 'POST', '/api/v1/decisions', { tok: CAP, body: { input: 'a person\'s words', questions: { is_spam: { type: 'noul', instructions: 'Spam?' } } } });
    assert.strictEqual(d.status, 200, d.text);
    assert.deepStrictEqual(google, ['a person\'s words'], 'yet the Decisions API is sent their words');
    r = await get();
    const g = named(r, row.display_name);
    assert.ok(g, 'so the list names the company that got them');
    assert.deepStrictEqual([g.models, g.uses], [['gemini-decision-1'], ['answering yes/no and multiple-choice questions']]);
    // With no gemini record, the Decisions API takes GEMINI_API_KEY: still listed, and every fact unknown.
    const [only] = companiesFrom({ providers: [], env: { GEMINI_API_KEY: 'k' } });
    assert.deepStrictEqual([only.company, only.models, only.says], ['Google Gemini', ['gemini-decision-1'], 'We don\'t know if it keeps what you send or trains on it.']);
    assert.deepStrictEqual(companiesFrom({ providers: [], env: {} }), []);
});

t.test('a provider\'s name never folds it into OpenVibe\'s own line, the community line or the unnamed one', () => {
    const rec = (key, display_name, metadata = {}) => ({ key, display_name, kind: 'openai', status: 'active', auth_mode: 'none', capabilities: ['chat'], default_model: `${key}-m`, metadata });
    const keeps = { data_policy: { trains: true, training: true, retention: 'standard', retention_days: 30 } };
    const whisper = { key: 'whisper', display_name: 'whisper.cpp', kind: 'whisper', status: 'active', auth_mode: 'none', capabilities: ['transcribe'], default_model: 'whisper.cpp', metadata: {} };
    const list = companiesFrom({ providers: [
        whisper, rec('x', 'Own', keeps), rec('c', 'Community', keeps), rec('m', 'Box', { community: true }),
        rec('zh', '深度求索', { data_policy: { trains: false, training: false, retention: 'none' } }),
        { ...rec('shared', 'shared'), base_url: 'https://proxy.example/v1' }, rec('long', 'A'.repeat(120)),
    ], env: {} });
    const by = new Map(list.map((c) => [c.company, c]));
    assert.deepStrictEqual(by.get('OpenVibe (its own machines)').models, ['whisper.cpp'], 'only OpenVibe\'s own machines on its line');
    assert.deepStrictEqual([by.get('Own').id, by.get('Own').says], ['own-provider', 'Keeps what you send for 30 days, and trains on it.']);
    assert.deepStrictEqual([by.get('Community').id, by.get('Community').label], ['community-provider', 'anonymized']);
    assert.deepStrictEqual(by.get('Community machines').models, ['m-m']);
    assert.deepStrictEqual(by.get('A provider we have not named').models, ['shared-m'], 'the unnamed upstream stays unnamed');
    assert.deepStrictEqual([by.get('深度求索').models, by.get('深度求索').says], [['zh-m'], 'Keeps nothing you send, and does not train on it.']);
    assert.strictEqual(new Set(list.map((c) => c.id)).size, list.length, 'one line per id');
    for (const c of list) assert.ok(/^[a-z0-9-]{1,80}$/.test(c.id), `id ${c.id} fits the published pattern`);
});

t.test('the merged reading does not depend on which record was read first', () => {
    const rec = (key, data_policy) => ({ key, display_name: 'Twin AI', kind: 'openai', status: 'active', auth_mode: 'none', capabilities: ['chat'], metadata: { data_policy } });
    const short = rec('twin-short', { trains: false, retention: 'limited' });
    const year = rec('twin-year', { trains: false, retention_days: 365 });
    const says = (providers) => companiesFrom({ providers, env: {} })[0].says;
    assert.strictEqual(says([short, year]), 'Keeps what you send, and does not train on it.', 'a year beside "a short time" is not a short time');
    assert.strictEqual(says([year, short]), says([short, year]));
    assert.strictEqual(says([short, rec('twin-short2', { trains: false, retention: 'limited' })]), 'Keeps what you send for a short time, and does not train on it.');
});

t.test('stop', async () => { await h.stop(); });

t.run();
