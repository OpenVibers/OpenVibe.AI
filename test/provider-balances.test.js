'use strict';
// What is left on each provider account, read live (plan §AB.21: "the gift credits on all the providers need to be
// detectable"): DeepSeek's gift and topped-up balance, OpenRouter's credits less usage, Moonshot's vouchers; a provider
// without a key, a refused key and a provider that does not answer each say so in words (never a zero it did not read);
// answers are kept ten minutes; the key goes only to the provider's own address; the route is the owner's. Every other
// linked account is listed with its basis (plan 42): OpenVibe's estimate from recorded credits, or "no balance read".
const assert = require('node:assert/strict');
const { boot, request, token, suite } = require('./helpers');
const { createProviderBalances, KEEP_MS, ESTIMATE_MAX_AGE_MS } = require('../server/providers/balances');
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
        { key: 'openai', display_name: 'OpenAI', status: 'active', auth_mode: 'bearer', secret_ref: 'env:OA_KEY' },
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
    const b = createProviderBalances({ registry, creditGrants, fetchImpl, clock: { now: () => now }, env: { DS_KEY: 'sk-ds', AN_KEY: 'sk-an', OA_KEY: 'sk-oa', GQ_KEY: 'sk-gq', MI_KEY: 'sk-mi' }, log: { warn() {} } });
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

t.test('a missing total is unknown, never a verified $0; a real zero stays a read', async () => {
    const now = Date.parse('2026-12-22T10:00:00Z');
    const list = [
        { key: 'deepseek', display_name: 'DeepSeek', status: 'active', auth_mode: 'bearer', secret_ref: 'env:DS_KEY' },
        { key: 'openrouter', display_name: 'OpenRouter', status: 'active', auth_mode: 'bearer', secret_ref: 'env:OR_KEY' },
        { key: 'kimi', display_name: 'Moonshot', status: 'active', auth_mode: 'bearer', secret_ref: 'env:KM_KEY' },
        { key: 'anthropic', display_name: 'Anthropic', status: 'active', auth_mode: 'x-api-key', secret_ref: 'env:AN_KEY' },
    ];
    const registry = { getProvider: async (k) => list.find((p) => p.key === k) || null, listProviders: async () => list };
    const env = { DS_KEY: 'sk-ds', OR_KEY: 'sk-or', KM_KEY: 'sk-km', AN_KEY: 'sk-an' };
    const answer = (bodies) => async (url) => ({ ok: true, status: 200, json: async () => bodies[new URL(url).host] });
    const rowsFor = async (bodies, estimate) => {
        const b = createProviderBalances({ registry, creditGrants: { values: () => [estimate] }, fetchImpl: answer(bodies), clock: { now: () => now }, env, log: { warn() {} } });
        const rows = await b.list();
        return (k) => rows.find((r) => r.provider === k);
    };
    const unknown = await rowsFor({
        'api.deepseek.com': { balance_infos: [{ currency: 'USD', total_balance: null, granted_balance: null, topped_up_balance: '' }] },
        'openrouter.ai': { data: { total_credits: 20 } },
        'api.moonshot.ai': { data: { available_balance: '', voucher_balance: null, cash_balance: null } },
    }, { provider: 'anthropic', purchased: 12, source: 'Admin API', at: now - 60000 });
    for (const k of ['deepseek', 'openrouter', 'kimi']) {
        const r = unknown(k);
        assert.deepEqual([r.state, r.basis, r.balance, r.gift, r.paid, r.note], ['unavailable', 'none', null, null, null, 'The provider sent no balance'], `${k}: a missing total is not a verified $0`);
    }
    const an = unknown('anthropic');
    assert.deepEqual([an.basis, an.balance, an.gift, an.paid], ['none', null, null, null], 'an estimate missing an amount has no number');
    const zero = await rowsFor({
        'api.deepseek.com': { balance_infos: [{ currency: 'USD', total_balance: '0.00', granted_balance: '0', topped_up_balance: 0 }] },
        'openrouter.ai': { data: { total_credits: 20, total_usage: 20 } },
        'api.moonshot.ai': { data: { available_balance: 0, voucher_balance: 0, cash_balance: 0 } },
    }, { provider: 'anthropic', promotional: 0, purchased: 0, source: 'Admin API', at: now - 60000 });
    for (const k of ['deepseek', 'openrouter', 'kimi']) {
        assert.deepEqual([zero(k).state, zero(k).basis, zero(k).balance], ['read', 'verified', 0], `${k}: a zero the provider said is a verified zero`);
    }
    assert.deepEqual([zero('anthropic').basis, zero('anthropic').balance], ['estimate', 0], 'a measured zero is an estimated zero');
});

t.test('estimates only for current linked accounts, each account once', async () => {
    const now = Date.parse('2026-12-22T10:00:00Z');
    const list = [
        { key: 'deepseek', display_name: 'DeepSeek', status: 'active', auth_mode: 'bearer', secret_ref: 'env:DS_KEY' },
        { key: 'deepseek-r', display_name: 'DeepSeek Reasoner', status: 'active', auth_mode: 'bearer', secret_ref: 'env:DS_KEY' },
        { key: 'anthropic', display_name: 'Anthropic', status: 'active', auth_mode: 'x-api-key', secret_ref: 'env:AN_KEY' },
        { key: 'anthropic-batch', display_name: 'Anthropic batch', status: 'active', auth_mode: 'x-api-key', secret_ref: 'env:AN_KEY' },
        { key: 'anthropic-eu', display_name: 'Anthropic EU', status: 'active', auth_mode: 'x-api-key', secret_ref: 'env:AN_EU_KEY' },
        { key: 'mistral', display_name: 'Mistral', status: 'disabled', auth_mode: 'bearer', secret_ref: 'env:MI_KEY' },
        { key: 'together', display_name: 'Together', status: 'active', auth_mode: 'bearer', secret_ref: 'env:TG_KEY' },
        { key: 'local', display_name: 'Local', status: 'active', auth_mode: 'none', secret_ref: null },
    ];
    const registry = { getProvider: async (k) => list.find((p) => p.key === k) || null, listProviders: async () => list };
    const e = (provider, usdLeft) => ({ provider, promotional: 0, purchased: usdLeft, source: 'Admin API', at: now - 60000 });
    const creditGrants = { values: () => [e('anthropic', 10), e('anthropic-batch', 10), e('anthropic-eu', 10), e('deepseek-r', 7),
        e('mistral', 5), e('together', 4), e('local', 3), e('removed', 2)] };
    const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ balance_infos: [{ currency: 'USD', total_balance: '3.00' }] }) });
    const b = createProviderBalances({ registry, creditGrants, fetchImpl, clock: { now: () => now }, env: { DS_KEY: 'sk-ds', AN_KEY: 'sk-an', AN_EU_KEY: 'sk-an', MI_KEY: 'sk-mi' }, log: { warn() {} } });
    const rows = await b.list();
    const estimated = rows.filter((r) => r.basis === 'estimate');
    assert.deepEqual(estimated.map((r) => [r.provider, r.balance]), [['anthropic', 10]], 'one Anthropic account: its aliases and a second reference to the same key count once');
    assert.equal(estimated.reduce((a, r) => a + r.balance, 0), 10, 'the total left counts each account once');
    for (const k of ['anthropic-batch', 'anthropic-eu', 'deepseek-r', 'mistral', 'together', 'local', 'removed']) {
        assert.equal(rows.find((r) => r.provider === k), undefined, `${k}: not a current linked account of its own`);
    }
    assert.deepEqual(rows.map((r) => r.provider), ['deepseek', 'openrouter', 'kimi', 'anthropic']);
});

t.test('a relink never shows the former balance; an expired estimate is stale', async () => {
    let now = Date.parse('2026-12-22T10:00:00Z');
    const list = [
        { key: 'deepseek', display_name: 'DeepSeek', status: 'active', auth_mode: 'bearer', secret_ref: 'env:DS_KEY' },
        { key: 'anthropic', display_name: 'Anthropic', status: 'active', auth_mode: 'x-api-key', secret_ref: 'env:AN_KEY' },
    ];
    const registry = { getProvider: async (k) => list.find((p) => p.key === k) || null, listProviders: async () => list };
    const env = { DS_KEY: 'sk-old-account', AN_KEY: 'sk-an-old' };
    const balances = { 'Bearer sk-old-account': '50.00', 'Bearer sk-new-account': '1.25' };
    const asked = [];
    const fetchImpl = async (url, opts) => {
        asked.push(opts.headers.Authorization);
        return { ok: true, status: 200, json: async () => ({ balance_infos: [{ currency: 'USD', total_balance: balances[opts.headers.Authorization] }] }) };
    };
    let estimate = { provider: 'anthropic', promotional: 20, purchased: 5, source: 'Admin API', at: now - 60000, grants: [], plans: [] };
    const b = createProviderBalances({ registry, creditGrants: { values: () => [estimate] }, fetchImpl, clock: { now: () => now }, env, log: { warn() {} } });
    const at = async (k) => (await b.list()).find((r) => r.provider === k);
    assert.equal((await at('deepseek')).balance, 50);
    assert.equal((await at('anthropic')).balance, 25);
    env.DS_KEY = 'sk-new-account'; now += 1000;
    assert.deepEqual([(await at('deepseek')).balance, asked.length], [1.25, 2], 'a new key is read at once, not the former account\'s kept answer');
    delete env.DS_KEY; now += 1000;
    assert.deepEqual([(await at('deepseek')).state, (await at('deepseek')).balance], ['no_key', null], 'unlinked: no number');
    env.DS_KEY = 'sk-old-account'; now += 1000;
    assert.deepEqual([(await at('deepseek')).balance, asked.length], [50, 3], 'linked again: read again, never the answer kept from before');
    env.AN_KEY = 'sk-an-new'; now += 1000;
    const relinked = await at('anthropic');
    assert.deepEqual([relinked.state, relinked.basis, relinked.balance], ['stale', 'none', null], 'an estimate made before the relink is not this account\'s');
    estimate = { ...estimate, at: now + 1 }; now += 2;
    assert.equal((await at('anthropic')).balance, 25, 'an estimate made after the relink shows');
    estimate = { ...estimate, grants: [{ kind: 'promotional', amount_usd: 20, expires_at: new Date(now + 5000).toISOString() }] };
    assert.equal((await at('anthropic')).balance, 25, 'a credit that has not yet expired still counts');
    now += 6000;
    const expired = await at('anthropic');
    assert.deepEqual([expired.state, expired.basis, expired.balance, expired.gift], ['stale', 'none', null, null], 'a credit expired since the estimate: stale, no number');
    assert.match(expired.note, /out of date/);
    estimate = { ...estimate, grants: [], plans: [], at: now - ESTIMATE_MAX_AGE_MS - 1 };
    const old = await at('anthropic');
    assert.deepEqual([old.state, old.basis, old.balance], ['stale', 'none', null], 'an estimate older than two credit checks is stale');
    const vaultKeys = require('../server/vault')._keys;
    list[1] = { ...list[1], secret_ref: 'vault:anthropic' };
    vaultKeys.set('anthropic', 'sk-an-vault');
    try {
        const fresh = { provider: 'anthropic', promotional: 3, purchased: 0, source: 'Admin API', at: now - 60000 };
        const v = createProviderBalances({ registry, creditGrants: { values: () => [fresh] }, fetchImpl, clock: { now: () => now }, env,
            vault: { hints: async () => new Map([['anthropic', { hint: '…ault', updated_at: new Date(now - 1000).toISOString() }]]) }, log: { warn() {} } });
        const r = (await v.list()).find((x) => x.provider === 'anthropic');
        assert.deepEqual([r.state, r.balance], ['stale', null], 'a key linked in the vault after the estimate: stale, even on a fresh process');
    } finally { vaultKeys.delete('anthropic'); }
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
