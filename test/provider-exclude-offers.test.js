'use strict';
// A caller that retries on another writer (Standard Search's answer, review of d74b421f) names the offers that already
// wrote in ctx.excludeOffers. Unlike avoidOffers (last, never out), an excluded offer is never asked again: the request
// goes to another eligible offer, or fails provider.no_other_offer before any provider is called.
const assert = require('node:assert/strict');
const { createProviderPool } = require('../server/providers');
const { load } = require('../server/config');

function fixture({ answeredAs = (m) => m, failing = [] } = {}) {
    const offers = new Map(), calls = new Map();
    const epoch = '2026-11-13T10:00:30.000Z';
    const db = { prepare() { return { async get() { return undefined; }, async all() { return []; }, async run() { return { changes: 1 }; } }; } };
    const registry = {
        async getProvider(key) { return offers.get(key); },
        async getModel(provider, model) { return { provider_key: provider, model_key: model, status: 'active', type: 'chat', metadata: {} }; },
        async listProviders() { return [...offers.values()]; },
        async getRoute() { return null; },
        async resolveRoute() { return route; },
        async audit() {},
    };
    const env = { NODE_ENV: 'test', AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0', AI_PROVIDER_RETRY_DELAY_MS: '0' };
    const pool = createProviderPool({
        db, registry, env, config: load(env), clock: { now: () => Date.parse(epoch) }, log: { warn() {}, error() {} },
        async fetchImpl(url, init) {
            const key = new URL(url).pathname.slice(1);
            assert.equal(new URL(url).origin, 'https://provider.fixture.invalid');
            calls.set(key, (calls.get(key) || 0) + 1);
            if (failing.includes(key)) return new Response(JSON.stringify({ error: { message: 'fictional outage' } }), { status: 503 });
            // The provider may answer with its own name for the model (an alias resolved to a dated release).
            return new Response(JSON.stringify({ text: 'fictional answer from ' + key, model: answeredAs(JSON.parse(init.body).model) }), { status: 200 });
        },
    });
    for (const key of ['first', 'second']) {
        offers.set(key, { key, status: 'active', kind: 'http', auth_mode: 'none', capabilities: ['chat'], default_model: key + '-model',
            billing_profile: 'free', timeout_ms: 8000, base_url: 'https://provider.fixture.invalid/' + key, updated_at: epoch, metadata: {} });
    }
    const route = { key: 'test.exclude-offers', primary: { provider: 'first', model: 'first-model' }, fallbacks: [{ provider: 'second', model: 'second-model' }] };
    return { calls, registry, pool, run: (ctx = {}) => pool.execute(route, 'chat', { messages: [{ role: 'user', content: 'fictional request' }] }, ctx) };
}

(async () => {
    {
        const f = fixture();
        const out = await f.run({ excludeModels: ['vendor/FIRST-MODEL'] });
        assert.equal(out.provider, 'second', 'the writer model is excluded irrespective of provider prefix or case');
        assert.equal(f.calls.get('first') || 0, 0);
        // The writer's name as another service spells it: padded, a vendor path, a routing suffix or a dated release.
        for (const spelt of ['  first-model  ', ' Vendor/First-Model ', 'first-model:free', 'first_model', 'first-model-2026-01-02']) {
            const padded = fixture();
            assert.equal((await padded.run({ excludeModels: [spelt] })).provider, 'second', `${JSON.stringify(spelt)} names the writer`);
            assert.equal(padded.calls.get('first') || 0, 0, `${JSON.stringify(spelt)} is never asked`);
        }
        const blocked = fixture();
        const err = await blocked.run({ excludeModels: ['first-model', 'second-model'] }).then(() => null, (e) => e);
        assert.equal(err && err.code, 'provider.no_other_offer');
        assert.equal(blocked.calls.size, 0, 'no alternate model means no self-review or provider spend');
        console.log('  ✓ automatic publication selects a different model or fails closed');
    }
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
    {
        // canonical-attempts (review of fb363d7c, point 2): the provider answers with its own name for the model
        // (first-model resolved to first-model-2026-12-01). The offer that wrote is the router's stable
        // 'provider:model', on the answer, on every attempt and on the model call's error, so excluding it reaches the
        // same offer: the next write goes to a distinct eligible one, or to none.
        const f = fixture({ answeredAs: (m) => `${m}-2026-12-01` });
        const out = await f.run();
        assert.equal(out.model, 'first-model-2026-12-01', 'the receipt keeps the name the provider answered with');
        assert.equal(out.offer, 'first:first-model', 'the offer is the router\'s own id');
        assert.equal(out.explain.attempts.find((a) => a.status === 'ok').offer, 'first:first-model');
        const { createLlm } = require('../server/deep-dive/llm');
        const llm = createLlm({ registry: f.registry, pool: f.pool });
        // Not JSON, so each write is unusable and the error names the offer that wrote it.
        const one = await llm.call({ system: 's', user: 'fictional request', retry: false }).then(() => null, (e) => e);
        assert.deepEqual([one && one.code, one.offers], ['output.invalid', ['first:first-model']]);
        const two = await llm.call({ system: 's', user: 'fictional request', retry: false, exclude: one.offers }).then(() => null, (e) => e);
        assert.deepEqual(two.offers, ['second:second-model'], 'the second write is a distinct offer');
        assert.deepEqual([f.calls.get('first'), f.calls.get('second')], [2, 1], 'the excluded alias-resolved offer is never asked again');
        const three = await llm.call({ system: 's', user: 'fictional request', retry: false, exclude: [...one.offers, ...two.offers] }).then(() => null, (e) => e);
        assert.equal(three.code, 'provider.no_other_offer', 'with both excluded there is none');
        assert.deepEqual([f.calls.get('first'), f.calls.get('second')], [2, 1], 'and nobody is called');

        // A failed attempt is named the same way, and a caller that owns its retry gets one provider call.
        const g = fixture({ answeredAs: (m) => `${m}-2026-12-01`, failing: ['first'] });
        const down = await createLlm({ registry: g.registry, pool: g.pool }).call({ system: 's', user: 'fictional request', retry: false }).then(() => null, (e) => e);
        assert.equal(down && down.code, 'provider.unavailable');
        assert.deepEqual(down.offers, ['first:first-model']);
        assert.equal(g.calls.get('second') || 0, 0, 'retry: false is one provider call: the pool does not fall over behind the caller');
        console.log('  ✓ canonical-attempts: the stable offer id is excluded, so the retry is a distinct offer or none');
    }
    {
        // Fitted to main's spend cap (ctx.onRoute, providers/spend-cap.js): an offer the cap skips asked nobody, so under
        // ctx.singleAttempt the one call goes to the next offer the cap lets in, and still no further.
        const f = fixture({ failing: ['second'] });
        const skipFirst = async (facts, meta) => (meta && meta.provider === 'first' ? { skip: 'over_budget' } : null);
        const err = await f.run({ singleAttempt: true, onRoute: skipFirst }).then(() => null, (e) => e);
        assert.equal(f.calls.get('first') || 0, 0, 'the skipped offer is not called');
        assert.equal(f.calls.get('second'), 1, 'the one call goes to the offer the cap lets in');
        assert.equal(err && err.code, 'provider.unavailable');
        const g = fixture();
        const out = await g.run({ singleAttempt: true, onRoute: skipFirst });
        assert.equal(out.provider, 'second');
        assert.ok(out.explain.attempts.some((a) => a.provider === 'first' && a.status === 'skipped' && a.error === 'over_budget' && a.offer === 'first:first-model'));
        console.log('  ✓ singleAttempt: an offer the spend cap skips does not use up the one call');
    }
    console.log('provider-exclude-offers: all passed');
})().catch((e) => { console.error(e); process.exit(1); });
