'use strict';
// GET /v1/models lists a model as available only when managed routing may answer with it. Every API caller runs on
// managed routing, which uses only offers the network may resell (OWN_DEPLOYMENT, AUTHORIZED_WHOLESALE): on 12-07 the
// catalog listed 867 models as available and 27 of 29 provider-pinned requests answered 404 ai.model_not_found,
// because their providers were UNVERIFIED.
//
//   node test/catalog-availability.test.js
const assert = require('node:assert/strict');
const modelCatalog = require('../server/providers/model-catalog');

const providers = [
    { key: 'own', kind: 'openai', status: 'active', provider_access: 'OWN_DEPLOYMENT', metadata: {} },
    { key: 'wholesale', kind: 'openai', status: 'active', provider_access: 'AUTHORIZED_WHOLESALE', metadata: {} },
    { key: 'unverified', kind: 'openai', status: 'active', provider_access: 'UNVERIFIED', metadata: {} },
    { key: 'unset', kind: 'openai', status: 'active', metadata: {} },
    { key: 'restricted', kind: 'openai', status: 'active', provider_access: 'RESTRICTED', metadata: {} },
    { key: 'off', kind: 'openai', status: 'disabled', provider_access: 'AUTHORIZED_WHOLESALE', metadata: {} },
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
    console.log('catalog-availability: 6/6 passed');
})().catch((e) => { console.error(e); process.exit(1); });
