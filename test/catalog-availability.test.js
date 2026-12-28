'use strict';
// GET /v1/models lists a model as available only when managed routing may answer with it. Every API caller runs on
// managed routing, which uses only offers the network may resell (OWN_DEPLOYMENT, AUTHORIZED_WHOLESALE): on 12-07 the
// catalog listed 867 models as available and 27 of 29 provider-pinned requests answered 404 ai.model_not_found,
// because their providers were UNVERIFIED.
//
// 12-28: and only when its provider holds a key (or needs none). The anthropic/* models were listed as available with no
// key, and every one answered ai.model_unavailable: the list and the run now read one check (model-catalog offerSkip).
//
//   node test/catalog-availability.test.js
const assert = require('node:assert/strict');
const modelCatalog = require('../server/providers/model-catalog');

const providers = [
    { key: 'own', kind: 'openai', status: 'active', auth_mode: 'none', provider_access: 'OWN_DEPLOYMENT', metadata: {} },
    { key: 'wholesale', kind: 'openai', status: 'active', auth_mode: 'none', provider_access: 'AUTHORIZED_WHOLESALE', metadata: {} },
    { key: 'unverified', kind: 'openai', status: 'active', auth_mode: 'none', provider_access: 'UNVERIFIED', metadata: {} },
    { key: 'unset', kind: 'openai', status: 'active', auth_mode: 'none', metadata: {} },
    { key: 'restricted', kind: 'openai', status: 'active', auth_mode: 'none', provider_access: 'RESTRICTED', metadata: {} },
    { key: 'off', kind: 'openai', status: 'disabled', auth_mode: 'none', provider_access: 'AUTHORIZED_WHOLESALE', metadata: {} },
    // Like anthropic on 12-28: may be resold, active, and no key to answer with.
    { key: 'nokey', kind: 'anthropic', status: 'active', auth_mode: 'x-api-key', secret_ref: 'env:TEST_NOKEY_API_KEY', provider_access: 'AUTHORIZED_WHOLESALE', metadata: {} },
    // A free server needs no key of ours.
    { key: 'freeserver', kind: 'openai', status: 'active', auth_mode: 'bearer', billing_profile: 'free', provider_access: 'OWN_DEPLOYMENT', metadata: {} },
];
const row = (provider_key) => ({ provider_key, model_key: `m-${provider_key}`, display_name: provider_key, type: 'chat', status: 'active',
    supports: { tools: false, json: true, vision: false, streaming: true }, metadata: {}, context_window: 8192, max_output: 1024,
    cost_in_per_mtok: 0.1, cost_out_per_mtok: 0.2 });
const registry = { listProviders: async () => providers, listModels: async () => providers.map((p) => row(p.key)) };

(async () => {
    const got = Object.fromEntries((await modelCatalog.entries({ registry })).map((x) => [x.row.provider_key, x.entry.availability]));
    assert.equal(got.own, 'available', 'our own deployment');
    assert.equal(got.wholesale, 'available', 'an offer the network may resell');
    assert.equal(got.unverified, 'unavailable', 'an UNVERIFIED provider cannot answer an API caller');
    assert.equal(got.unset, 'unavailable', 'no recorded access is UNVERIFIED');
    assert.equal(got.restricted, 'unavailable', 'a RESTRICTED provider');
    assert.equal(got.off, 'unavailable', 'a provider that is switched off');
    assert.equal(got.nokey, 'unavailable', 'a provider with no key cannot answer');
    assert.equal(got.freeserver, 'available', 'a free server needs no key');
    const keyed = Object.fromEntries((await modelCatalog.entries({ registry, env: { TEST_NOKEY_API_KEY: 'sk-test' } })).map((x) => [x.row.provider_key, x.entry.availability]));
    assert.equal(keyed.nokey, 'available', 'with its key it answers');
    // The run's skip reads the same check.
    assert.equal(modelCatalog.offerSkip(providers.find((p) => p.key === 'nokey'), row('nokey'), {}), 'no_credentials');
    assert.equal(modelCatalog.offerSkip(providers.find((p) => p.key === 'nokey'), row('nokey'), { TEST_NOKEY_API_KEY: 'sk-test' }), null);
    console.log('catalog-availability: 11/11 passed');
})().catch((e) => { console.error(e); process.exit(1); });
