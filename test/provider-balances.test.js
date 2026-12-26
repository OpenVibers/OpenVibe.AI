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
const vaultKeys = require('../server/vault')._keys;
const DAY = 86400000;
/** Keys held in the vault, as production holds them (pool-seed: secret_ref vault:<key>), each linked at `at`: runs `fn`
 *  with a vault that says so, then takes the keys out again. */
async function inVault(keys, at, fn) {
    for (const [k, v] of Object.entries(keys)) vaultKeys.set(k, v);
    try { return await fn({ linkedSince: async () => new Map(Object.keys(keys).map((k) => [k, new Date(at).toISOString()])) }); }
    finally { for (const k of Object.keys(keys)) vaultKeys.delete(k); }
}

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
    assert.deepEqual([by('deepseek').balance, by('deepseek').gift, by('deepseek').paid, by('deepseek').state, by('deepseek').basis], [12.5, 10, 2.5, 'read', 'verified'], 'DeepSeek: the gift credits apart');
    assert.deepEqual([by('openrouter').balance, by('openrouter').paid, by('openrouter').state, by('openrouter').basis], [12.75, 20, 'read', 'estimated'], 'OpenRouter: credits less usage');
    assert.deepEqual([by('kimi').state, by('kimi').balance, by('kimi').note, by('kimi').basis], ['not_set_up', null, 'Not set up here', 'unread'], 'a provider not set up says so, with no zero');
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
        { key: 'anthropic', display_name: 'Anthropic', status: 'active', auth_mode: 'x-api-key', secret_ref: 'vault:anthropic' },
        { key: 'openai', display_name: 'OpenAI', status: 'active', auth_mode: 'bearer', secret_ref: 'vault:openai' },
        { key: 'groq', display_name: 'Groq', status: 'active', auth_mode: 'bearer', secret_ref: 'env:GQ_KEY' },
        { key: 'groq-fast', display_name: 'Groq fast', status: 'active', auth_mode: 'bearer', secret_ref: 'env:GQ_KEY' },
        { key: 'together', display_name: 'Together', status: 'active', auth_mode: 'bearer', secret_ref: 'env:TG_KEY' },
        { key: 'mistral', display_name: 'Mistral', status: 'disabled', auth_mode: 'bearer', secret_ref: 'env:MI_KEY' },
        { key: 'stub', display_name: 'Stub', status: 'active', auth_mode: 'none', secret_ref: null },
    ];
    const registry = { getProvider: async (k) => list.find((p) => p.key === k) || null, listProviders: async () => list };
    const recorded_at = new Date(now - DAY).toISOString();
    const creditGrants = { values: () => [
        { provider: 'anthropic', promotional: 40.004, purchased: 9.5, source: 'Admin API', at: now - 60000, recorded_at },
        { provider: 'openai', promotional: 0, purchased: 0, source: "OpenVibe's own metering", at: now - 60000, recorded_at },
    ] };
    const fetchImpl = async (url) => {
        asked.push(new URL(url).host);
        return { ok: true, status: 200, json: async () => ({ balance_infos: [{ currency: 'USD', total_balance: '3.00', granted_balance: '1.00', topped_up_balance: '2.00' }] }) };
    };
    const rows = await inVault({ anthropic: 'sk-an', openai: 'sk-oa' }, now - 2 * DAY, (vault) => createProviderBalances({ registry, creditGrants, vault, fetchImpl,
        clock: { now: () => now }, env: { DS_KEY: 'sk-ds', GQ_KEY: 'sk-gq', MI_KEY: 'sk-mi' }, log: { warn() {} } }).list());
    const by = (k) => rows.find((r) => r.provider === k);
    assert.deepEqual([by('deepseek').state, by('deepseek').basis, by('deepseek').balance], ['read', 'verified', 3], 'a provider\'s own answer is verified');
    assert.deepEqual([by('kimi').basis, by('kimi').balance], ['unread', null], 'a read that did not happen has no number');
    const an = by('anthropic');
    assert.deepEqual([an.name, an.state, an.basis, an.balance, an.gift, an.paid], ['Anthropic', 'estimated', 'estimated', 49.5, 40, 9.5], 'recorded credits less measured spend: an estimate');
    assert.equal(an.note, 'About $49.50 left (estimated from your recorded credits and the provider\'s spend report)', 'the words say it is an estimate');
    assert.deepEqual([by('openai').state, by('openai').balance, by('openai').basis], ['estimated', 0, 'estimated'], 'a measured zero is still marked an estimate');
    assert.match(by('openai').note, /OpenVibe's metering/);
    const gq = by('groq');
    assert.deepEqual([gq.state, gq.basis, gq.balance, gq.gift, gq.paid, gq.note], ['unsupported', 'unread', null, null, null, 'No balance read from this provider'], 'no read: words, never a zero');
    assert.equal(by('groq-fast'), undefined, 'two provider rows on one key are one account');
    assert.equal(by('deepseek-r'), undefined, 'a read account is not listed twice');
    assert.equal(by('together'), undefined, 'no key: not a linked account');
    assert.equal(by('mistral'), undefined, 'a disabled provider is not listed');
    assert.equal(by('stub'), undefined, 'a provider without an account is not listed');
    assert.deepEqual(asked, ['api.deepseek.com'], 'only a provider that publishes a balance read is asked');
    for (const r of rows) {
        assert.ok(r.basis === 'verified' ? r.state === 'read' : r.basis === 'estimated' ? ['estimated', 'read'].includes(r.state) : r.balance === null && r.gift === null && r.paid === null, `${r.provider}: its basis matches its number`);
    }
    assert.ok(!JSON.stringify(rows).includes('sk-'), 'never a key');
    const broken = createProviderBalances({ registry: { getProvider: async () => null, listProviders: async () => { throw new Error('db down'); } },
        creditGrants: { values: () => { throw new Error('x'); } }, fetchImpl, clock: { now: () => now }, env: {}, log: { warn() {} } });
    assert.deepEqual((await broken.list()).map((r) => r.provider), ['deepseek', 'openrouter', 'kimi', null], 'the live reads still answer when the rest cannot be listed, and the rest says so');
});

t.test('a missing total is unknown, never a verified $0; a real zero stays a read', async () => {
    const now = Date.parse('2026-12-22T10:00:00Z');
    const list = [
        { key: 'deepseek', display_name: 'DeepSeek', status: 'active', auth_mode: 'bearer', secret_ref: 'env:DS_KEY' },
        { key: 'openrouter', display_name: 'OpenRouter', status: 'active', auth_mode: 'bearer', secret_ref: 'env:OR_KEY' },
        { key: 'kimi', display_name: 'Moonshot', status: 'active', auth_mode: 'bearer', secret_ref: 'env:KM_KEY' },
        { key: 'anthropic', display_name: 'Anthropic', status: 'active', auth_mode: 'x-api-key', secret_ref: 'vault:anthropic' },
    ];
    const registry = { getProvider: async (k) => list.find((p) => p.key === k) || null, listProviders: async () => list };
    const env = { DS_KEY: 'sk-ds', OR_KEY: 'sk-or', KM_KEY: 'sk-km' };
    const answer = (bodies) => async (url) => ({ ok: true, status: 200, json: async () => bodies[new URL(url).host] });
    const rowsFor = async (bodies, estimate) => {
        const rows = await inVault({ anthropic: 'sk-an' }, now - 2 * DAY, (vault) => createProviderBalances({ registry, vault,
            creditGrants: { values: () => [{ ...estimate, recorded_at: new Date(now - DAY).toISOString() }] }, fetchImpl: answer(bodies), clock: { now: () => now }, env, log: { warn() {} } }).list());
        return (k) => rows.find((r) => r.provider === k);
    };
    const unknown = await rowsFor({
        'api.deepseek.com': { balance_infos: [{ currency: 'USD', total_balance: null, granted_balance: null, topped_up_balance: '' }] },
        'openrouter.ai': { data: { total_credits: 20 } },
        'api.moonshot.ai': { data: { available_balance: '', voucher_balance: null, cash_balance: null } },
    }, { provider: 'anthropic', purchased: 12, source: 'Admin API', at: now - 60000 });
    for (const k of ['deepseek', 'openrouter', 'kimi']) {
        const r = unknown(k);
        assert.deepEqual([r.state, r.basis, r.balance, r.gift, r.paid, r.note], ['unavailable', 'unread', null, null, null, 'The provider sent no balance'], `${k}: a missing total is not a verified $0`);
    }
    const an = unknown('anthropic');
    assert.deepEqual([an.basis, an.balance, an.gift, an.paid], ['unread', null, null, null], 'an estimate missing an amount has no number');
    const zero = await rowsFor({
        'api.deepseek.com': { balance_infos: [{ currency: 'USD', total_balance: '0.00', granted_balance: '0', topped_up_balance: 0 }] },
        'openrouter.ai': { data: { total_credits: 20, total_usage: 20 } },
        'api.moonshot.ai': { data: { available_balance: 0, voucher_balance: 0, cash_balance: 0 } },
    }, { provider: 'anthropic', promotional: 0, purchased: 0, source: 'Admin API', at: now - 60000 });
    for (const k of ['deepseek', 'kimi']) {
        assert.deepEqual([zero(k).state, zero(k).basis, zero(k).balance], ['read', 'verified', 0], `${k}: a zero the provider said is a verified zero`);
    }
    assert.deepEqual([zero('openrouter').state, zero('openrouter').basis, zero('openrouter').balance], ['read', 'estimated', 0], 'OpenRouter: credits less usage of zero is a read, marked estimated (main\'s rule)');
    assert.deepEqual([zero('anthropic').basis, zero('anthropic').balance], ['estimated', 0], 'a measured zero is an estimated zero');
});

t.test('estimates only for current linked accounts, each account once', async () => {
    const now = Date.parse('2026-12-22T10:00:00Z');
    const list = [
        { key: 'deepseek', display_name: 'DeepSeek', status: 'active', auth_mode: 'bearer', secret_ref: 'env:DS_KEY' },
        { key: 'deepseek-r', display_name: 'DeepSeek Reasoner', status: 'active', auth_mode: 'bearer', secret_ref: 'env:DS_KEY' },
        { key: 'anthropic', display_name: 'Anthropic', status: 'active', auth_mode: 'x-api-key', secret_ref: 'vault:anthropic' },
        { key: 'anthropic-batch', display_name: 'Anthropic batch', status: 'active', auth_mode: 'x-api-key', secret_ref: 'vault:anthropic' },
        { key: 'anthropic-eu', display_name: 'Anthropic EU', status: 'active', auth_mode: 'x-api-key', secret_ref: 'env:AN_EU_KEY' },
        { key: 'mistral', display_name: 'Mistral', status: 'disabled', auth_mode: 'bearer', secret_ref: 'env:MI_KEY' },
        { key: 'together', display_name: 'Together', status: 'active', auth_mode: 'bearer', secret_ref: 'env:TG_KEY' },
        { key: 'local', display_name: 'Local', status: 'active', auth_mode: 'none', secret_ref: null },
    ];
    const registry = { getProvider: async (k) => list.find((p) => p.key === k) || null, listProviders: async () => list };
    const e = (provider, usdLeft) => ({ provider, promotional: 0, purchased: usdLeft, source: 'Admin API', at: now - 60000, recorded_at: new Date(now - DAY).toISOString() });
    const creditGrants = { values: () => [e('anthropic', 10), e('anthropic-batch', 10), e('anthropic-eu', 10), e('deepseek-r', 7),
        e('mistral', 5), e('together', 4), e('local', 3), e('removed', 2)] };
    const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ balance_infos: [{ currency: 'USD', total_balance: '3.00' }] }) });
    const rows = await inVault({ anthropic: 'sk-an' }, now - 2 * DAY, (vault) => createProviderBalances({ registry, creditGrants, vault, fetchImpl,
        clock: { now: () => now }, env: { DS_KEY: 'sk-ds', AN_EU_KEY: 'sk-an', MI_KEY: 'sk-mi' }, log: { warn() {} } }).list());
    const estimated = rows.filter((r) => r.basis === 'estimated');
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
        { key: 'anthropic', display_name: 'Anthropic', status: 'active', auth_mode: 'x-api-key', secret_ref: 'vault:anthropic' },
    ];
    const registry = { getProvider: async (k) => list.find((p) => p.key === k) || null, listProviders: async () => list };
    const env = { DS_KEY: 'sk-old-account' };
    const balances = { 'Bearer sk-old-account': '50.00', 'Bearer sk-new-account': '1.25' };
    const asked = [];
    const fetchImpl = async (url, opts) => {
        asked.push(opts.headers.Authorization);
        return { ok: true, status: 200, json: async () => ({ balance_infos: [{ currency: 'USD', total_balance: balances[opts.headers.Authorization] }] }) };
    };
    let estimate = { provider: 'anthropic', promotional: 20, purchased: 5, source: 'Admin API', at: now - 60000, grants: [], plans: [], recorded_at: new Date(now - DAY).toISOString() };
    vaultKeys.set('anthropic', 'sk-an-old');
    try {
        const vault = { linkedSince: async () => new Map([['anthropic', '2026-12-20T10:00:00.000Z']]) };
        const b = createProviderBalances({ registry, creditGrants: { values: () => [estimate] }, vault, fetchImpl, clock: { now: () => now }, env, log: { warn() {} } });
        const at = async (k) => (await b.list()).find((r) => r.provider === k);
        assert.equal((await at('deepseek')).balance, 50);
        assert.equal((await at('anthropic')).balance, 25);
        env.DS_KEY = 'sk-new-account'; now += 1000;
        assert.deepEqual([(await at('deepseek')).balance, asked.length], [1.25, 2], 'a new key is read at once, not the former account\'s kept answer');
        delete env.DS_KEY; now += 1000;
        assert.deepEqual([(await at('deepseek')).state, (await at('deepseek')).balance], ['no_key', null], 'unlinked: no number');
        env.DS_KEY = 'sk-old-account'; now += 1000;
        assert.deepEqual([(await at('deepseek')).balance, asked.length], [50, 3], 'linked again: read again, never the answer kept from before');
        vaultKeys.set('anthropic', 'sk-an-new'); now += 1000;
        const relinked = await at('anthropic');
        assert.deepEqual([relinked.state, relinked.basis, relinked.balance], ['stale', 'unread', null], 'an estimate made before the relink is not this account\'s');
        estimate = { ...estimate, at: now + 1, recorded_at: new Date(now + 1).toISOString() }; now += 2;
        assert.equal((await at('anthropic')).balance, 25, 'an estimate made after the relink, from credits recorded after it, shows');
        estimate = { ...estimate, grants: [{ kind: 'promotional', amount_usd: 20, expires_at: new Date(now + 5000).toISOString() }] };
        assert.equal((await at('anthropic')).balance, 25, 'a credit that has not yet expired still counts');
        now += 6000;
        const expired = await at('anthropic');
        assert.deepEqual([expired.state, expired.basis, expired.balance, expired.gift], ['stale', 'unread', null, null], 'a credit expired since the estimate: stale, no number');
        assert.match(expired.note, /out of date/);
        estimate = { ...estimate, grants: [], plans: [], at: now - ESTIMATE_MAX_AGE_MS - 1 };
        const old = await at('anthropic');
        assert.deepEqual([old.state, old.basis, old.balance], ['stale', 'unread', null], 'an estimate older than two credit checks is stale');
        vaultKeys.set('anthropic', 'sk-an-vault');
        const fresh = { provider: 'anthropic', promotional: 3, purchased: 0, source: 'Admin API', at: now - 60000 };
        const v = createProviderBalances({ registry, creditGrants: { values: () => [fresh] }, fetchImpl, clock: { now: () => now }, env,
            vault: { linkedSince: async () => new Map([['anthropic', new Date(now - 1000).toISOString()]]) }, log: { warn() {} } });
        const r = (await v.list()).find((x) => x.provider === 'anthropic');
        assert.deepEqual([r.state, r.balance], ['stale', null], 'a key linked in the vault after the estimate: stale, even on a fresh process');
    } finally { vaultKeys.delete('anthropic'); }
});

t.test('relink-during-refresh: an answer or estimate is the current key\'s, or no number', async () => {
    let now = Date.parse('2026-12-22T10:00:00Z');
    const list = [
        { key: 'deepseek', display_name: 'DeepSeek', status: 'active', auth_mode: 'bearer', secret_ref: 'env:DS_KEY' },
        { key: 'anthropic', display_name: 'Anthropic', status: 'active', auth_mode: 'x-api-key', secret_ref: 'vault:anthropic' },
    ];
    const registry = { getProvider: async (k) => list.find((p) => p.key === k) || null, listProviders: async () => list };
    const env = { DS_KEY: 'sk-old-account' };
    const balances = { 'Bearer sk-old-account': '50.00', 'Bearer sk-new-account': '1.25' };
    const asked = [];
    let hold = null;   // a promise the next DeepSeek answer waits on: the read is on its way while the key changes
    const fetchImpl = async (url, opts) => {
        asked.push(opts.headers.Authorization);
        if (hold) await hold;
        return { ok: true, status: 200, json: async () => ({ balance_infos: [{ currency: 'USD', total_balance: balances[opts.headers.Authorization] }] }) };
    };
    let estimate = { provider: 'anthropic', promotional: 20, purchased: 5, source: 'Admin API', at: now - 60000, recorded_at: new Date(now - 3600000).toISOString() };
    vaultKeys.set('anthropic', 'sk-an-old');
    try {
        const vault = { linkedSince: async () => new Map([['anthropic', new Date(now - DAY).toISOString()]]) };
        const b = createProviderBalances({ registry, creditGrants: { values: () => [estimate] }, vault, fetchImpl, clock: { now: () => now }, env, log: { warn() {} } });
        const by = (rows, k) => rows.find((r) => r.provider === k);
        assert.equal(by(await b.list(), 'anthropic').balance, 25, 'before the relink: the estimate shows');

        // The read leaves with the old key; the owner links another account before the answer comes.
        now += KEEP_MS + 1;
        let release;
        hold = new Promise((r) => { release = r; });
        const late = b.list();
        while (asked.length < 2) await new Promise((r) => setImmediate(r));
        env.DS_KEY = 'sk-new-account';
        release(); hold = null;
        const ds = by(await late, 'deepseek');
        assert.deepEqual([ds.state, ds.basis, ds.balance, ds.gift, ds.paid], ['stale', 'unread', null, null, null], 'the former account\'s answer, come after the relink, has no number');
        assert.match(ds.note, /Linked again/);
        const next = by(await b.list(), 'deepseek');
        assert.deepEqual([next.state, next.basis, next.balance, asked.at(-1)], ['read', 'verified', 1.25, 'Bearer sk-new-account'], 'the next look reads the new key; the late answer was not kept');

        // Anthropic is linked to another account; the next credit check makes a new estimate, still from the former credits.
        vaultKeys.set('anthropic', 'sk-an-new'); now += 1000;
        assert.equal(by(await b.list(), 'anthropic').state, 'stale', 'the relink is seen');
        estimate = { ...estimate, at: now + 1 }; now += 2;
        const former = by(await b.list(), 'anthropic');
        assert.deepEqual([former.state, former.basis, former.balance, former.gift, former.paid], ['stale', 'unread', null, null, null], 'a new estimate from credits recorded before the relink is not this account\'s');
        assert.match(former.note, /record this account's credits/);
        estimate = { ...estimate, recorded_at: null };
        assert.equal(by(await b.list(), 'anthropic').balance, null, 'an estimate with no record time is not bound to this account either');
        estimate = { ...estimate, at: now + 1, recorded_at: new Date(now).toISOString() }; now += 2;
        const bound = by(await b.list(), 'anthropic');
        assert.deepEqual([bound.state, bound.basis, bound.balance], ['estimated', 'estimated', 25], 'credits recorded after the relink: an estimate again');
    } finally { vaultKeys.delete('anthropic'); }
});

t.test('relink-during-refresh: a credit check asked for while one runs gets its own, newer run', async () => {
    const { createCreditGrants } = require('../server/providers/credit-grants');
    let now = Date.parse('2026-12-22T10:00:00Z');
    const grants = [{ id: 1, provider_key: 'groq', kind: 'purchased', amount_usd: 10, as_of: '2026-12-01T00:00:00Z', expires_at: null, applies_to: null, created_at: '2026-12-01T00:00:00Z' }];
    const plans = [{ id: 7, provider_key: 'groq', active: 0, created_at: '2026-11-01T00:00:00Z' }];
    let gate = null;
    const db = { prepare(sql) {
        return {
            all: async (provider) => {
                if (/FROM provider_credit_plans/.test(sql)) return plans.filter((p) => !provider || p.provider_key === provider);
                if (/DISTINCT provider_key/.test(sql)) return [{ provider_key: 'groq' }];
                return grants.filter((g) => g.provider_key === provider);
            },
            get: async () => { if (gate && /SUM\(cost_usd\)/.test(sql)) await gate; return /SUM/.test(sql) ? { spent: 0 } : null; },
            run: async () => ({ changes: 0 }),
        };
    } };
    const credits = createCreditGrants({ db, env: {}, clock: { now: () => now } });
    let open;
    gate = new Promise((r) => { open = r; });
    const first = credits.poll();
    await new Promise((r) => setImmediate(r));
    // A credit recorded (and a refresh asked for) while the first check is still reading.
    now += 1000;
    grants.push({ id: 2, provider_key: 'groq', kind: 'promotional', amount_usd: 5, as_of: '2026-12-22T10:00:01Z', expires_at: null, applies_to: 'plan:7:2026-12-22', created_at: new Date(now).toISOString() });
    const second = credits.poll();
    gate = null; open();
    const a = (await first).find((x) => x.provider === 'groq');
    const b = (await second).find((x) => x.provider === 'groq');
    assert.equal(a.purchased + a.promotional, 10, 'the running check read the credits before the new one');
    assert.equal(b.purchased + b.promotional, 15, 'the refresh asked for during it counts the new credit');
    assert.ok(b.at > a.at, 'and is newer');
    assert.equal(b.recorded_at, '2026-11-01T00:00:00.000Z', 'a plan grant counts from when its plan was recorded, the earliest record still counting');
    assert.equal(a.recorded_at, '2026-12-01T00:00:00.000Z', 'a grant counts from when it was recorded');
    assert.equal(credits.values().find((x) => x.provider === 'groq').at, b.at, 'the newest check is the one kept');
});

t.test('active-aliases: one eligible account per key, shown by its best current evidence', async () => {
    const now = Date.parse('2026-12-22T10:00:00Z');
    const list = [
        { key: 'deepseek', display_name: 'DeepSeek', status: 'disabled', auth_mode: 'bearer', secret_ref: 'env:DS_KEY' },
        { key: 'deepseek-r', display_name: 'DeepSeek Reasoner', status: 'active', auth_mode: 'bearer', secret_ref: 'env:DS_KEY' },
        { key: 'anthropic', display_name: 'Anthropic', status: 'active', auth_mode: 'x-api-key', secret_ref: 'vault:anthropic' },
        { key: 'anthropic-batch', display_name: 'Anthropic batch', status: 'active', auth_mode: 'x-api-key', secret_ref: 'vault:anthropic' },
        { key: 'anthropic-old', display_name: 'Anthropic old', status: 'disabled', auth_mode: 'x-api-key', secret_ref: 'vault:anthropic' },
        { key: 'openai', display_name: 'OpenAI', status: 'active', auth_mode: 'bearer', secret_ref: 'vault:openai' },
        { key: 'openai-mini', display_name: 'OpenAI mini', status: 'active', auth_mode: 'bearer', secret_ref: 'vault:openai' },
    ];
    const registry = { getProvider: async (k) => list.find((p) => p.key === k) || null, listProviders: async () => list };
    const recorded_at = new Date(now - 86400000).toISOString();
    const e = (provider, usd, at) => ({ provider, promotional: 0, purchased: usd, source: 'Admin API', at, recorded_at });
    const creditGrants = { values: () => [
        e('anthropic', 10, now - 3 * ESTIMATE_MAX_AGE_MS),   // stale: older than two credit checks
        e('anthropic-batch', 6, now - 60000),                // current
        e('anthropic-old', 99, now - 1000),                  // a turned-off alias: never this account's evidence
        e('openai', 4, now - 5 * ESTIMATE_MAX_AGE_MS),       // both stale: the newer one speaks
        e('openai-mini', 3, now - 3 * ESTIMATE_MAX_AGE_MS),
    ] };
    const asked = [];
    const fetchImpl = async (url) => { asked.push(url); return { ok: true, status: 200, json: async () => ({ balance_infos: [{ currency: 'USD', total_balance: '3.00' }] }) }; };
    const rows = await inVault({ anthropic: 'sk-an', openai: 'sk-oa' }, now - 2 * DAY, (vault) => createProviderBalances({ registry, creditGrants, vault, fetchImpl,
        clock: { now: () => now }, env: { DS_KEY: 'sk-ds' }, log: { warn() {} } }).list());
    const by = (k) => rows.find((r) => r.provider === k);
    assert.deepEqual(asked, [], 'a turned-off DeepSeek is not read: its key is not sent');
    assert.deepEqual([by('deepseek').state, by('deepseek').basis, by('deepseek').balance], ['disabled', 'unread', null], 'a turned-off read provider has no number');
    assert.deepEqual([by('deepseek-r').state, by('deepseek-r').basis, by('deepseek-r').balance], ['unsupported', 'unread', null], 'its key\'s active alias is the one eligible account, listed once');
    const an = rows.filter((r) => r.provider.startsWith('anthropic'));
    assert.deepEqual(an.map((r) => [r.provider, r.state, r.basis, r.balance]), [['anthropic-batch', 'estimated', 'estimated', 6]], 'one Anthropic account, by its current estimate, not the stale one first in order nor the turned-off alias\'s');
    const oa = rows.filter((r) => r.provider.startsWith('openai'));
    assert.deepEqual(oa.map((r) => [r.provider, r.state, r.balance]), [['openai-mini', 'stale', null]], 'of two stale estimates the newer speaks, with no number');
    assert.deepEqual(rows.map((r) => r.provider), ['deepseek', 'openrouter', 'kimi', 'deepseek-r', 'anthropic-batch', 'openai-mini']);
});

t.test('key-link-time: another key saved keeps an estimate; a relink shows none', async () => {
    const { createCreditGrants } = require('../server/providers/credit-grants');
    const h = await boot({ env: { AI_USER_MODULES: 'off' } });
    try {
        await h.registry.upsertProvider({ key: 'anthropic', status: 'active' });
        await h.vault.put('anthropic', 'sk-ant-first-account-1');
        const linked = Date.parse((await h.vault.linkedSince()).get('anthropic'));
        let cnow = linked;
        const credits = createCreditGrants({ db: h.db, env: {}, clock: { now: () => cnow } });
        await credits.add({ provider_key: 'anthropic', kind: 'purchased', amount_usd: 50, as_of: new Date(cnow).toISOString() });
        await credits.poll();
        const quiet = { warn() {} };
        const fetchImpl = async () => { throw new Error('no balance reads here'); };
        const make = (vault) => createProviderBalances({ registry: h.registry, creditGrants: credits, vault, env: {}, fetchImpl, log: quiet });
        const an = async (b) => (await b.list()).find((r) => r.provider === 'anthropic');
        const b = make(h.vault);
        assert.deepEqual([(await an(b)).state, (await an(b)).balance], ['estimated', 50], 'credits recorded for the linked key: an estimate');
        // Every provider key and origin is one settings store: saving Groq's key is a new revision of all of them.
        await h.vault.put('groq', 'sk-groq-other-account-2');
        assert.equal(Date.parse((await h.vault.hints()).get('anthropic').updated_at) > linked, true, 'the store-wide set time moved');
        assert.equal(Date.parse((await h.vault.linkedSince()).get('anthropic')), linked, 'Anthropic\'s own link time did not');
        cnow = Date.now(); await credits.poll();
        const kept = await an(b);
        assert.deepEqual([kept.state, kept.basis, kept.balance], ['estimated', 'estimated', 50], 'another provider\'s key saved: the estimate stays');
        assert.deepEqual([(await an(make(h.vault))).state, (await an(make(h.vault))).balance], ['estimated', 50], 'on a fresh process too');
        await h.vault.put('anthropic', 'sk-ant-second-account-3');
        const relinkedAt = Date.parse((await h.vault.linkedSince()).get('anthropic'));
        assert.ok(relinkedAt > linked, 'a new key is a new link time');
        cnow = Date.now(); await credits.poll();
        const relinked = await an(make(h.vault));
        assert.deepEqual([relinked.state, relinked.basis, relinked.balance], ['stale', 'unread', null], 'the former account\'s credits after a relink: no number');
        await h.vault.put('anthropic', 'sk-ant-first-account-1');
        assert.ok(Date.parse((await h.vault.linkedSince()).get('anthropic')) > relinkedAt, 'back to the first key is a link again, not its first time');
    } finally { await h.close(); }
});

t.test('key-link-time: a vault that cannot say when its key was linked binds no estimate', async () => {
    const now = Date.parse('2026-12-23T10:00:00Z');
    const list = [{ key: 'anthropic', display_name: 'Anthropic', status: 'active', auth_mode: 'x-api-key', secret_ref: 'vault:anthropic' }];
    const registry = { getProvider: async (k) => list.find((p) => p.key === k) || null, listProviders: async () => list };
    // Credits recorded a day ago, for whichever account was linked then; the key in the vault now may be another's.
    const estimate = { provider: 'anthropic', promotional: 0, purchased: 50, source: 'Admin API', at: now - 60000, recorded_at: new Date(now - 86400000).toISOString() };
    const vaultKeys = require('../server/vault')._keys;
    vaultKeys.set('anthropic', 'sk-ant-in-the-vault');
    try {
        const broken = async () => { throw new Error('settings store down'); };
        const b = createProviderBalances({ registry, creditGrants: { values: () => [estimate] }, vault: { hints: broken, linkedSince: broken },
            fetchImpl: async () => { throw new Error('no reads'); }, clock: { now: () => now }, env: {}, log: { warn() {} } });
        const r = (await b.list()).find((x) => x.provider === 'anthropic');
        assert.deepEqual([r.state, r.basis, r.balance, r.gift, r.paid], ['stale', 'unread', null, null, null], 'a failed link-time look-up is not "never linked again": no number');
        assert.match(r.note, /Could not check when this key was linked/);
        const ok = createProviderBalances({ registry, creditGrants: { values: () => [estimate] }, vault: { linkedSince: async () => new Map([['anthropic', new Date(now - 2 * 86400000).toISOString()]]) },
            fetchImpl: async () => { throw new Error('no reads'); }, clock: { now: () => now }, env: {}, log: { warn() {} } });
        assert.equal((await ok.list()).find((x) => x.provider === 'anthropic').balance, 50, 'linked before the credits were recorded: the estimate shows');
    } finally { vaultKeys.delete('anthropic'); }
});

t.test('unknown-link-time: an env key on a fresh process binds no estimate', async () => {
    let now = Date.parse('2026-12-23T10:00:00Z');
    const list = [{ key: 'anthropic', display_name: 'Anthropic', status: 'active', auth_mode: 'x-api-key', secret_ref: 'env:AN_KEY' }];
    const registry = { getProvider: async (k) => list.find((p) => p.key === k) || null, listProviders: async () => list };
    // Credits recorded a day ago for the account linked then; the service has since restarted with another account's key.
    let estimate = { provider: 'anthropic', promotional: 0, purchased: 50, source: 'Admin API', at: now - 60000, recorded_at: new Date(now - DAY).toISOString() };
    const env = { AN_KEY: 'sk-ant-another-account' };
    const b = createProviderBalances({ registry, creditGrants: { values: () => [estimate] }, vault: { linkedSince: async () => new Map() },
        fetchImpl: async () => { throw new Error('no reads'); }, clock: { now: () => now }, env, log: { warn() {} } });
    const an = async () => (await b.list()).find((r) => r.provider === 'anthropic');
    const fresh = await an();
    assert.deepEqual([fresh.state, fresh.basis, fresh.balance, fresh.gift, fresh.paid], ['stale', 'unread', null, null, null], 'nothing records when an env key was linked: the former account\'s credits are not shown as this one\'s');
    assert.match(fresh.note, /Could not check when this key was linked/);
    // A change this process sees is a known link time: credits recorded after it are this key's.
    env.AN_KEY = 'sk-ant-third-account'; now += 1000;
    assert.equal((await an()).balance, null, 'linked again while running: the credits from before are still not this key\'s');
    estimate = { ...estimate, at: now + 1, recorded_at: new Date(now + 1).toISOString() }; now += 2;
    const bound = await an();
    assert.deepEqual([bound.state, bound.basis, bound.balance], ['estimated', 'estimated', 50], 'credits recorded after a change this process saw: an estimate');
});

t.test('link-time race: a key linked while the vault answers is not bound to the former key\'s link time', async () => {
    const now = Date.parse('2026-12-23T10:00:00Z');
    const list = [{ key: 'anthropic', display_name: 'Anthropic', status: 'active', auth_mode: 'x-api-key', secret_ref: 'vault:anthropic' }];
    const registry = { getProvider: async (k) => list.find((p) => p.key === k) || null, listProviders: async () => list };
    const estimate = { provider: 'anthropic', promotional: 0, purchased: 50, source: 'Admin API', at: now - 60000, recorded_at: new Date(now - DAY).toISOString() };
    vaultKeys.set('anthropic', 'sk-ant-first-account');
    try {
        // The store says when the first key was linked (two days ago); the owner saves another account's key before that
        // answer comes back.
        const vault = { linkedSince: async () => {
            const since = new Map([['anthropic', new Date(now - 2 * DAY).toISOString()]]);
            await null;
            vaultKeys.set('anthropic', 'sk-ant-second-account');
            return since;
        } };
        const b = createProviderBalances({ registry, creditGrants: { values: () => [estimate] }, vault, fetchImpl: async () => { throw new Error('no reads'); },
            clock: { now: () => now }, env: {}, log: { warn() {} } });
        const r = (await b.list()).find((x) => x.provider === 'anthropic');
        assert.deepEqual([r.state, r.basis, r.balance, r.gift, r.paid], ['stale', 'unread', null, null, null], 'the first account\'s credits are not shown for the key saved meanwhile');
    } finally { vaultKeys.delete('anthropic'); }
});

t.test('failed look-ups say so: not "not set up", not an empty list', async () => {
    let now = Date.parse('2026-12-23T10:00:00Z');
    const list = [
        { key: 'deepseek', display_name: 'DeepSeek', status: 'active', auth_mode: 'bearer', secret_ref: 'env:DS_KEY' },
        { key: 'groq', display_name: 'Groq', status: 'active', auth_mode: 'bearer', secret_ref: 'env:GQ_KEY' },
    ];
    let getFails = () => false;
    let listFails = false;
    let gets = 0;
    const registry = {
        getProvider: async (k) => { gets++; if (getFails(k)) throw new Error('db down'); return list.find((p) => p.key === k) || null; },
        listProviders: async () => { if (listFails) throw new Error('db down'); return list; },
    };
    let reads = 0;
    const fetchImpl = async () => { reads++; return { ok: true, status: 200, json: async () => ({ balance_infos: [{ currency: 'USD', total_balance: '3.00' }] }) }; };
    const b = createProviderBalances({ registry, fetchImpl, clock: { now: () => now }, env: { DS_KEY: 'sk-ds', GQ_KEY: 'sk-gq' }, log: { warn() {} } });
    const by = (rows, k) => rows.find((r) => r.provider === k);
    assert.equal(by(await b.list(), 'deepseek').balance, 3, 'read and kept');
    getFails = (k) => k === 'deepseek';
    const down = by(await b.list(), 'deepseek');
    assert.deepEqual([down.state, down.basis, down.balance, down.note], ['unavailable', 'unread', null, 'Could not check this account here'], 'a look-up that failed is not "not set up", and the key it could not check is not vouched for');
    // The look-up fails only when the answer comes: the answer is not shown, nor kept.
    getFails = () => false;
    now += KEEP_MS + 1;
    const before = gets;
    getFails = (k) => k === 'deepseek' && gets > before + 1;
    const late = by(await b.list(), 'deepseek');
    assert.deepEqual([late.state, late.balance, late.note], ['unavailable', null, 'Could not check this account here'], 'an answer whose key could not be checked again is not shown');
    getFails = () => false;
    const readsBefore = reads;
    assert.deepEqual([by(await b.list(), 'deepseek').balance, reads], [3, readsBefore + 1], 'nor kept: the next look reads again');
    listFails = true;
    const rows = await b.list();
    const rest = rows.at(-1);
    assert.deepEqual([rows.length, rest.provider, rest.state, rest.basis, rest.balance, rest.note], [4, null, 'unavailable', 'unread', null, 'Could not be listed right now'], 'a failed listing says the other accounts could not be listed, never an empty list');
    assert.equal(by(rows, 'groq'), undefined);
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
