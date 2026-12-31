'use strict';
// GET /api/v1/ai-companies: the AI companies OpenVibe sends work to now, built from the provider records the router
// may use. A provider switched on with its key is listed with what it keeps and whether it trains, each with its
// page; one that declares nothing says "we don't know"; one switched off or without its key leaves the list; a
// failed read is a 503, never an empty list; no key, base URL, price or internal name leaves it.
const assert = require('assert');
const { boot, request, suite, token } = require('./helpers');
const { companiesFrom } = require('../server/companies');
const pool = require('../server/providers/pool-providers');
const poolSeed = require('../server/providers/pool-seed');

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

t.test('boot', async () => { h = await boot({ fetchImpl, env: { ACME_KEY: SECRET, GEMINI_DECIDE_TEST_KEY: 'g-key', DEEPSEEK_API_KEY: 'ds-key', AI_USER_MODULES: 'off' } }); });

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
        trains: { answer: 'no', source: 'https://acme.example/data' }, our_account: [],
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
    const g = named(r, 'Google');
    assert.ok(g, 'so the list names the company that got them, by its name, not the record\'s');
    assert.deepStrictEqual([g.models, g.uses], [['gemini-decision-1'], ['answering yes/no and multiple-choice questions']]);
    // With no gemini record, the Decisions API takes GEMINI_API_KEY: still listed, and every fact unknown.
    const [only] = companiesFrom({ providers: [], env: { GEMINI_API_KEY: 'k' } });
    assert.deepStrictEqual([only.company, only.models, only.says], ['Google', ['gemini-decision-1'], 'We don\'t know if it keeps what you send or trains on it.']);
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

// A catalogued record as the registry keeps it: on, with its key, and the catalogue's own facts.
const catalogued = (key, extra = {}) => {
    const p = pool.byKey.get(key);
    return { key, display_name: p.display_name, kind: p.kind, status: 'active', auth_mode: 'none', capabilities: p.capabilities,
        default_model: p.default_model || null, metadata: { data_policy: p.data_policy, privacy: p.privacy }, ...extra };
};
const voice = (key, display_name) => ({ key, display_name, kind: key, status: 'active', auth_mode: 'none', capabilities: ['speak'], default_model: `${key}-voice`, metadata: {} });

t.test('company names, not record names: one line per company', () => {
    const list = companiesFrom({ providers: [
        catalogued('gemini'), voice('gemini-tts', 'Gemini voices'), voice('google-tts', 'Google Cloud Text-to-Speech'),
        { ...catalogued('gemini', { key: 'shared', display_name: 'shared' }), metadata: { provider_name: 'google' } },
        catalogued('openrouter'), catalogued('cloudflare'), voice('polly', 'Amazon Polly'),
        { key: 'clip', display_name: 'CLIP on the shared node (Link)', kind: 'machine-embed', status: 'active', auth_mode: 'none', provider_access: 'OWN_DEPLOYMENT', capabilities: ['embed_image'], default_model: 'clip-vit-b-32', metadata: {} },
        { key: 'clip2', display_name: 'CLIP on Sam\'s node (Link)', kind: 'machine-embed', status: 'active', auth_mode: 'none', provider_access: 'UNVERIFIED', capabilities: ['embed_image'], default_model: 'clip-sam', metadata: {} },
    ], env: {} });
    assert.deepStrictEqual(list.map((c) => c.company), ['Amazon', 'Cloudflare', 'Community machines', 'Google', 'OpenRouter', 'OpenVibe (its own machines)']);
    const by = new Map(list.map((c) => [c.company, c]));
    assert.deepStrictEqual(by.get('Google').models, ['gemini-tts-voice', 'google-tts-voice']);
    assert.deepStrictEqual(by.get('Google').uses, ['chat and writing', 'matching search', 'reading aloud', 'reading pictures'], 'the Gemini key, its voices, Cloud voices and a shared key that resolves to Google');
    assert.strictEqual(by.get('Google').id, 'google');
    assert.deepStrictEqual([by.get('Amazon').uses, by.get('Amazon').models], [['reading aloud'], ['polly-voice']]);
    assert.deepStrictEqual(by.get('OpenVibe (its own machines)').models, ['clip-vit-b-32'], 'CLIP on OpenVibe\'s own node is one of our machines');
    assert.deepStrictEqual([by.get('Community machines').models, by.get('Community machines').uses], [['clip-sam'], ['matching pictures']], 'one on a person\'s node is a community machine');
    for (const c of list.filter((x) => !['own', 'community'].includes(x.id))) assert.ok(!/\(|CLIP|voices|Polly|Workers AI/.test(c.company), `${c.company}: a company's name`);
});

t.test('a record with no model rows gets its use in plain words, or leaves the list when nothing can send it work', () => {
    const list = companiesFrom({ providers: [
        catalogued('deepgram'), catalogued('exa'), catalogued('tavily'), catalogued('voyage'),
        { key: 'quiet-tools', display_name: 'Tools Only', kind: 'openai', status: 'active', auth_mode: 'none', capabilities: ['json', 'tools'], metadata: {} },
    ], env: {} });
    const uses = Object.fromEntries(list.map((c) => [c.company, c.uses]));
    assert.deepStrictEqual(uses, {
        Deepgram: ['speech to text'], Exa: ['searching the web'], Tavily: ['searching the web'],
        'Voyage AI': ['matching search', 'ranking search results'],
    }, 'and the record that can do nothing on its own is not listed');
});

t.test('what the companies\' own pages answer, read 12-23, with the page; what they do not say stays unknown', () => {
    const by = new Map(companiesFrom({ providers: [catalogued('anthropic'), catalogued('deepseek'), catalogued('cloudflare')], env: {} }).map((c) => [c.company, c]));
    const a = by.get('Anthropic');
    assert.deepStrictEqual([a.says, a.keeps, a.trains.answer, a.checked_on, a.policy_url], ['Keeps what you send for 30 days, and does not train on it.',
        { answer: 'yes', days: 30, source: 'https://privacy.claude.com/en/articles/7996866-how-long-do-you-store-my-organization-s-data' }, 'no', '2026-12-23', 'https://www.anthropic.com/legal/commercial-terms']);
    const d = by.get('DeepSeek');
    assert.deepStrictEqual([d.says, d.region, d.keeps.answer, d.trains, d.checked_on], ['Keeps what you send, and trains on it. It keeps it in China.', 'china', 'yes',
        { answer: 'yes', source: 'https://cdn.deepseek.com/policies/en-US/deepseek-privacy-policy.html' }, '2026-12-23']);
    const c = by.get('Cloudflare');
    assert.deepStrictEqual([c.says, c.label, c.keeps.source, c.checked_on], ['Keeps nothing you send, and does not train on it.', 'anonymized',
        'https://developers.cloudflare.com/workers-ai/platform/data-usage/', '2026-12-23'], 'Workers AI\'s own model; the router\'s label is unchanged');
    // A model Cloudflare passes on is not covered by Workers AI's page: its maker has a separate line.
    const gateway = new Map(companiesFrom({ providers: [catalogued('cloudflare')], env: {}, models: [
        { provider_key: 'cloudflare', model_key: '@cf/black-forest-labs/flux-1-schnell', display_name: 'FLUX.1 schnell', type: 'image', status: 'active' },
        { provider_key: 'cloudflare', model_key: 'google/nano-banana', display_name: 'Nano Banana', type: 'image', status: 'active' },
    ] }).map((c) => [c.company, c]));
    assert.deepStrictEqual([gateway.get('Cloudflare').says, gateway.get('Cloudflare').models], [c.says, ['FLUX.1 schnell']]);
    assert.deepStrictEqual([gateway.get('Google').says, gateway.get('Google').models], ['We don\'t know if it keeps what you send or trains on it.', ['Nano Banana']]);
    assert.strictEqual(gateway.get('Google').policy_url, 'https://developers.cloudflare.com/ai/models/google/nano-banana/');
    // Half known: what the page says is said, and only the other half is "we don't know".
    const half = (data_policy) => companiesFrom({ providers: [{ key: 'half', display_name: 'Half Co', kind: 'openai', status: 'active', auth_mode: 'none', capabilities: ['chat'], metadata: { data_policy } }], env: {} })[0];
    assert.strictEqual(half({ trains: false }).says, 'We don\'t know if it keeps what you send, and does not train on it.');
    assert.deepStrictEqual([half({ region: 'singapore' }).says, half({ trains: true, region: 'china' }).says], ['We don\'t know if it keeps what you send or trains on it.', 'We don\'t know if it keeps what you send, and trains on it.'], 'a place is named only when it is said to be kept');
    assert.deepStrictEqual([half({ retention_days: 30, region: 'eu' }).says, half({ retention_days: 30 }).trains.answer], ['Keeps what you send for 30 days, and we don\'t know if it trains on it. It keeps it in the European Union.', 'unknown']);
});

t.test('rows made before this change get the reading: the key\'s own DeepSeek row, and a Setup row holding the old placeholder', async () => {
    const r = await get();
    assert.strictEqual(named(r, 'DeepSeek').says, 'Keeps what you send, and trains on it. It keeps it in China.', 'the row DEEPSEEK_API_KEY seeds carries it');
    // Setup made these rows the owner's (origin admin) while they held the catalogue's placeholder.
    const placeholder = { trains: null, training: null, retention: null, retention_days: null, region: null, anonymized: null, trust: null, checked: '2026-11-10' };
    const own = { trains: false, training: false, retention: 'none', checked: '2026-12-01' };
    const rows = new Map([
        ['anthropic', { ...catalogued('anthropic'), origin: 'admin', metadata: { data_policy: placeholder, privacy: { label: 'anonymized', wording: 'not verified', checked: '2026-11-10' } } }],
        ['cloudflare', { ...catalogued('cloudflare'), origin: 'admin', metadata: { data_policy: own, privacy: { label: 'private', wording: 'the owner\'s own', checked: '2026-12-01' } } }],
    ]);
    const registry = {
        listProviders: async () => [...rows.values()], listModels: async () => [],
        getProvider: async (key) => rows.get(key) || null, getModel: async () => null,
        upsertProvider: async (row, o) => rows.set(row.key, { ...(rows.get(row.key) || {}), ...row, origin: o.origin }),
        upsertModel: async () => {},
    };
    await poolSeed.seedPoolProviders({ registry, env: {} });
    const [a] = companiesFrom({ providers: [rows.get('anthropic')], env: {} });
    assert.deepStrictEqual([a.says, rows.get('anthropic').origin], ['Keeps what you send for 30 days, and does not train on it.', 'admin']);
    assert.match(a.wording, /within 30 days/);
    const kept = rows.get('cloudflare').metadata;
    assert.deepStrictEqual([kept.data_policy, kept.privacy], [own, { label: 'private', wording: 'the owner\'s own', checked: '2026-12-01' }], 'an owner\'s own reading stays');
});

t.test('stop', async () => { await h.stop(); });

t.run();
