'use strict';
// What is left on each provider account, read live (plan §AB.21: "the gift credits on all the providers need to be
// detectable"): DeepSeek's gift and topped-up balance, OpenRouter's credits less usage, Moonshot's vouchers; a provider
// without a key, a refused key and a provider that does not answer each say so in words (never a zero it did not read);
// answers are kept ten minutes; the key goes only to the provider's own address; the route is the owner's. Every other
// linked account is listed with its basis (plan 42): OpenVibe's estimate from recorded credits, or "no balance read".
const assert = require('node:assert/strict');
const { boot, request, token, suite } = require('./helpers');
const { createProviderBalances, KEEP_MS } = require('../server/providers/balances');
const t = suite('provider-balances');
const owner = token('network', ['ai.config.manage']);
const denied = token('chat', ['ai.usage.read']);

t.test('balances: gift and paid where the provider says, words where it does not', async () => {
    let now = Date.parse('2026-11-14T15:00:00Z');
    const asked = [];
    const providers = { deepseek: { key: null, secret_ref: 'env:DS_KEY' }, openrouter: { key: null, secret_ref: 'env:OR_KEY' } };
    const registry = { getProvider: async (k) => providers[k] || null };
    let orStatus = 200;
    const fetchImpl = async (url, opts) => {
        asked.push([url, opts.headers.Authorization]);
        const json = (b, status = 200) => ({ ok: status < 400, status, json: async () => b });
        if (url === 'https://api.deepseek.com/user/balance') return json({ is_available: true, balance_infos: [{ currency: 'USD', total_balance: '12.50', granted_balance: '10.00', topped_up_balance: '2.50' }] });
        if (url === 'https://openrouter.ai/api/v1/credits') return json({ data: { total_credits: 20, total_usage: 7.255 } }, orStatus);
        throw new Error('unexpected ' + url);
    };
    const b = createProviderBalances({ registry, fetchImpl, clock: { now: () => now }, env: { DS_KEY: 'sk-ds', OR_KEY: 'sk-or' }, log: { warn() {} } });
    let rows = await b.list();
    const by = (k) => rows.find((r) => r.provider === k);
    assert.deepEqual([by('deepseek').balance, by('deepseek').gift, by('deepseek').paid, by('deepseek').state], [12.5, 10, 2.5, 'read'], 'DeepSeek: the gift credits apart');
    assert.deepEqual([by('openrouter').balance, by('openrouter').paid, by('openrouter').state], [12.75, 20, 'read'], 'OpenRouter: credits less usage');
    assert.deepEqual([by('kimi').state, by('kimi').balance, by('kimi').note], ['not_set_up', null, 'Not set up here'], 'a provider not set up says so, with no zero');
    assert.deepEqual(asked.map(([u, a]) => [new URL(u).host, a]), [['api.deepseek.com', 'Bearer sk-ds'], ['openrouter.ai', 'Bearer sk-or']], 'each key only to its own provider');
    asked.length = 0;
    rows = await b.list();
    assert.equal(asked.length, 0, 'kept ten minutes');
    now += KEEP_MS + 1; orStatus = 401;
    rows = await b.list();
    assert.deepEqual([by('openrouter').state, by('openrouter').balance, by('openrouter').note], ['key_refused', null, 'The provider refused the key']);
    const noKey = createProviderBalances({ registry, fetchImpl, clock: { now: () => now }, env: {}, log: { warn() {} } });
    assert.equal((await noKey.list()).find((r) => r.provider === 'deepseek').state, 'no_key', 'no key yet: says so');
});

t.test('every linked account: a read, an estimate, or words; never a zero it does not know', async () => {
    const now = Date.parse('2026-12-22T10:00:00Z');
    const asked = [];
    const list = [
        { key: 'deepseek', display_name: 'DeepSeek', status: 'active', auth_mode: 'bearer', secret_ref: 'env:DS_KEY' },
        { key: 'deepseek-r', display_name: 'DeepSeek Reasoner', status: 'active', auth_mode: 'bearer', secret_ref: 'env:DS_KEY' },
        { key: 'anthropic', display_name: 'Anthropic', status: 'active', auth_mode: 'x-api-key', secret_ref: 'env:AN_KEY' },
        { key: 'groq', display_name: 'Groq', status: 'active', auth_mode: 'bearer', secret_ref: 'env:GQ_KEY' },
        { key: 'groq-fast', display_name: 'Groq fast', status: 'active', auth_mode: 'bearer', secret_ref: 'env:GQ_KEY' },
        { key: 'together', display_name: 'Together', status: 'active', auth_mode: 'bearer', secret_ref: 'env:TG_KEY' },
        { key: 'mistral', display_name: 'Mistral', status: 'disabled', auth_mode: 'bearer', secret_ref: 'env:MI_KEY' },
        { key: 'stub', display_name: 'Stub', status: 'active', auth_mode: 'none', secret_ref: null },
    ];
    const registry = { getProvider: async (k) => list.find((p) => p.key === k) || null, listProviders: async () => list };
    const creditGrants = { values: () => [
        { provider: 'anthropic', promotional: 40.004, purchased: 9.5, source: 'Admin API', at: now - 60000 },
        { provider: 'openai', promotional: 0, purchased: 0, source: "OpenVibe's own metering", at: now - 60000 },
    ] };
    const fetchImpl = async (url) => {
        asked.push(new URL(url).host);
        return { ok: true, status: 200, json: async () => ({ balance_infos: [{ currency: 'USD', total_balance: '3.00', granted_balance: '1.00', topped_up_balance: '2.00' }] }) };
    };
    const b = createProviderBalances({ registry, creditGrants, fetchImpl, clock: { now: () => now }, env: { DS_KEY: 'sk-ds', AN_KEY: 'sk-an', GQ_KEY: 'sk-gq', MI_KEY: 'sk-mi' }, log: { warn() {} } });
    const rows = await b.list();
    const by = (k) => rows.find((r) => r.provider === k);
    assert.deepEqual([by('deepseek').state, by('deepseek').basis, by('deepseek').balance], ['read', 'verified', 3], 'a provider\'s own answer is verified');
    assert.deepEqual([by('kimi').basis, by('kimi').balance], ['none', null], 'a read that did not happen has no number');
    const an = by('anthropic');
    assert.deepEqual([an.name, an.state, an.basis, an.balance, an.gift, an.paid], ['Anthropic', 'estimated', 'estimate', 49.5, 40, 9.5], 'recorded credits less measured spend: an estimate');
    assert.equal(an.note, 'About $49.50 left (estimated from your recorded credits and the provider\'s spend report)', 'the words say it is an estimate');
    assert.deepEqual([by('openai').state, by('openai').balance, by('openai').basis], ['estimated', 0, 'estimate'], 'a measured zero is still marked an estimate');
    assert.match(by('openai').note, /OpenVibe's metering/);
    const gq = by('groq');
    assert.deepEqual([gq.state, gq.basis, gq.balance, gq.gift, gq.paid, gq.note], ['unsupported', 'none', null, null, null, 'No balance read from this provider'], 'no read: words, never a zero');
    assert.equal(by('groq-fast'), undefined, 'two provider rows on one key are one account');
    assert.equal(by('deepseek-r'), undefined, 'a read account is not listed twice');
    assert.equal(by('together'), undefined, 'no key: not a linked account');
    assert.equal(by('mistral'), undefined, 'a disabled provider is not listed');
    assert.equal(by('stub'), undefined, 'a provider without an account is not listed');
    assert.deepEqual(asked, ['api.deepseek.com'], 'only a provider that publishes a balance read is asked');
    for (const r of rows) {
        assert.ok(r.basis === 'verified' ? r.state === 'read' : r.basis === 'estimate' ? r.state === 'estimated' : r.balance === null && r.gift === null && r.paid === null, `${r.provider}: its basis matches its number`);
    }
    assert.ok(!JSON.stringify(rows).includes('sk-'), 'never a key');
    const broken = createProviderBalances({ registry: { getProvider: async () => null, listProviders: async () => { throw new Error('db down'); } },
        creditGrants: { values: () => { throw new Error('x'); } }, fetchImpl, clock: { now: () => now }, env: {}, log: { warn() {} } });
    assert.deepEqual((await broken.list()).map((r) => r.provider), ['deepseek', 'openrouter', 'kimi'], 'the live reads still answer when the rest cannot be listed');
});

t.test('the route is the owner\'s (ai.config.manage)', async () => {
    const h = await boot({ env: { AI_USER_MODULES: 'off' } });
    try {
        assert.equal((await request(h.base, 'GET', '/api/v1/admin/console/provider-balances', { tok: denied })).status, 403);
        const r = await request(h.base, 'GET', '/api/v1/admin/console/provider-balances', { tok: owner });
        assert.equal(r.status, 200, r.text);
        assert.ok(Array.isArray(r.body.providers) && r.body.providers.some((p) => p.provider === 'deepseek'), 'every provider with a balance read is listed');
        assert.ok(!JSON.stringify(r.body).includes('sk-'), 'never a key');
    } finally { await h.close(); }
});

t.run();
