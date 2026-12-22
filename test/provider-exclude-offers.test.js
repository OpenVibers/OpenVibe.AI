'use strict';
// A caller that retries on another writer (Standard Search's answer, review of d74b421f) names the offers that already
// wrote in ctx.excludeOffers. Unlike avoidOffers (last, never out), an excluded offer is never asked again: the request
// goes to another eligible offer, or fails provider.no_other_offer before any provider is called.
const assert = require('node:assert/strict');
const { createProviderPool } = require('../server/providers');
const { load } = require('../server/config');

function fixture() {
    const offers = new Map(), calls = new Map();
    const epoch = '2026-11-13T10:00:30.000Z';
    const db = { prepare() { return { async get() { return undefined; }, async all() { return []; }, async run() { return { changes: 1 }; } }; } };
    const registry = {
        async getProvider(key) { return offers.get(key); },
        async getModel(provider, model) { return { provider_key: provider, model_key: model, status: 'active', type: 'chat', metadata: {} }; },
        async listProviders() { return [...offers.values()]; },
        async getRoute() { return null; },
        async audit() {},
    };
    const env = { NODE_ENV: 'test', AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0', AI_PROVIDER_RETRY_DELAY_MS: '0' };
    const pool = createProviderPool({
        db, registry, env, config: load(env), clock: { now: () => Date.parse(epoch) }, log: { warn() {}, error() {} },
        async fetchImpl(url, init) {
            const key = new URL(url).pathname.slice(1);
            assert.equal(new URL(url).origin, 'https://provider.fixture.invalid');
            calls.set(key, (calls.get(key) || 0) + 1);
            return new Response(JSON.stringify({ text: 'fictional answer from ' + key, model: JSON.parse(init.body).model }), { status: 200 });
        },
    });
    for (const key of ['first', 'second']) {
        offers.set(key, { key, status: 'active', kind: 'http', auth_mode: 'none', capabilities: ['chat'], default_model: key + '-model',
            billing_profile: 'free', timeout_ms: 8000, base_url: 'https://provider.fixture.invalid/' + key, updated_at: epoch, metadata: {} });
    }
    const route = { key: 'test.exclude-offers', primary: { provider: 'first', model: 'first-model' }, fallbacks: [{ provider: 'second', model: 'second-model' }] };
    return { calls, run: (ctx = {}) => pool.execute(route, 'chat', { messages: [{ role: 'user', content: 'fictional request' }] }, ctx) };
}

(async () => {
    {
        const f = fixture();
        assert.equal((await f.run()).provider, 'first', 'without exclusion the first offer answers');
    }
    {
        const f = fixture();
        const out = await f.run({ excludeOffers: ['first:first-model'] });
        assert.equal(out.provider, 'second');
        assert.equal(f.calls.get('first') || 0, 0, 'the excluded offer is never asked');
        assert.ok(out.explain.attempts.some((a) => a.provider === 'first' && a.status === 'skipped' && a.error === 'excluded'));
        console.log('  ✓ an excluded offer is never asked; another eligible one writes');
    }
    {
        const f = fixture();
        const out = await f.run({ excludeOffers: ['first:'] });
        assert.equal(out.provider, 'second', '"provider:" excludes every model of that provider');
    }
    {
        const f = fixture();
        const err = await f.run({ excludeOffers: ['first:first-model', 'second:second-model'] }).then(() => null, (e) => e);
        assert.equal(err && err.code, 'provider.no_other_offer');
        assert.equal((f.calls.get('first') || 0) + (f.calls.get('second') || 0), 0, 'nothing is called, so nothing is spent');
        console.log('  ✓ with every eligible offer excluded the pool says provider.no_other_offer and calls nobody');
    }
    {
        const f = fixture();
        const err = await f.run({ excludeOffers: ['first:first-model'], credential: { id: 'cred_fictional', provider: 'first' } }).then(() => null, (e) => e);
        assert.equal(err && err.code, 'provider.no_other_offer', 'a named key is one writer: there is no other');
        assert.equal(f.calls.get('first') || 0, 0);
        console.log('  ✓ a request on one named key has no other writer');
    }
    console.log('provider-exclude-offers: all passed');
})().catch((e) => { console.error(e); process.exit(1); });
