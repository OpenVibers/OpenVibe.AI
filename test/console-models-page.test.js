'use strict';

// The owner console's Models read pages on AI (config-agent 12-05: the whole catalogue timed out before Exchange
// could page it). ?per_page= returns one provider's page, waiting prices first; without it the full list, as before.
const assert = require('assert');
const express = require('express');
const { createServer } = require('http');
const { consoleDataRouter } = require('../server/api/console-data');
const { pageModels, perPageOf } = require('../server/console/models-page');

const providers = ['alpha', 'beta', 'gamma'].map((key) => ({ key, status: 'active', auth_mode: 'none', provider_access: 'RESELL_ALLOWED', metadata: {} }));
const priced = { in_per_mtok: 1, out_per_mtok: 2 };
const models = [];
for (let i = 0; i < 200; i++) models.push({ provider_key: 'alpha', model_key: `a-${String(i).padStart(3, '0')}`, display_name: `Alpha ${i}`, type: 'chat', status: 'active', cost: priced, metadata: {}, supports: {} });
for (let i = 0; i < 40; i++) models.push({ provider_key: 'beta', model_key: `b-${String(i).padStart(3, '0')}`, display_name: i === 7 ? 'Beta Needle' : `Beta ${i}`, type: 'chat', status: i === 30 ? 'disabled' : 'active', cost: priced, metadata: {}, supports: {} });
for (let i = 0; i < 10; i++) models.push({ provider_key: 'gamma', model_key: `g-${i}`, display_name: `Gamma ${i}`, type: 'chat', status: 'active', cost: priced, metadata: {}, supports: {} });
const syncReads = [];

const app = express();
const auth = { requireCap: () => (req, _res, next) => { req.principal = { sub: 'svc:exchange' }; req.ov = { traceId: 'trace-test' }; next(); } };
app.use(consoleDataRouter({
    db: {}, auth, pool: {}, quotas: {}, cache: {}, runs: {}, ops: {},
    registry: {
        async listProviders() { return providers; },
        async listModels({ provider } = {}) { return models.filter((m) => !provider || m.provider_key === provider); },
    },
    // One price waiting for the owner, on beta's b-020.
    priceBook: { async pending() { return [{ provider_key: 'beta', model_key: 'b-020' }]; } },
    modelSync: { async read(provider) { syncReads.push(provider); return []; } },
    env: {},
}));

(async () => {
    assert.strictEqual(perPageOf(undefined), null);
    assert.strictEqual(perPageOf('0'), null);
    assert.strictEqual(perPageOf('500'), 100);
    assert.deepStrictEqual(pageModels([], { perPage: 60 }).models, []);

    const server = createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = async (query) => { const res = await fetch(`${base}/api/v1/admin/console/models${query}`); assert.strictEqual(res.status, 200); return res.json(); };
    try {
        // Without per_page: the whole catalogue, unchanged for today's Exchange.
        const all = await get('');
        assert.strictEqual(all.models.length, 250);
        assert.strictEqual(all.page, undefined);

        // No provider named: the first with a price waiting (beta), that one first, the model switched off next.
        const first = await get('?per_page=10');
        assert.strictEqual(first.provider, 'beta');
        assert.deepStrictEqual(first.providers, [{ key: 'alpha', count: 200, waiting: false }, { key: 'beta', count: 40, waiting: true }, { key: 'gamma', count: 10, waiting: false }]);
        assert.deepStrictEqual([first.total, first.found, first.page, first.pages, first.per_page], [40, 40, 1, 4, 10]);
        assert.strictEqual(first.models.length, 10);
        assert.deepStrictEqual(first.models.slice(0, 2).map((m) => m.model_key), ['b-020', 'b-030']);
        assert.strictEqual(first.models[0].route.pending_prices, 1);
        assert.ok(first.models.every((m) => m.provider_key === 'beta'));
        assert.deepStrictEqual(syncReads.slice(-1), ['beta']);

        // A named provider, a later page, a page past the end, and the size cap.
        const third = await get('?per_page=60&provider=alpha&page=3');
        assert.deepStrictEqual([third.provider, third.page, third.pages, third.models.length], ['alpha', 3, 4, 60]);
        assert.strictEqual(third.models[0].model_key, 'a-120');
        const last = await get('?per_page=60&provider=alpha&page=99');
        assert.deepStrictEqual([last.page, last.models.length, last.models[0].model_key], [4, 20, 'a-180']);
        assert.strictEqual((await get('?per_page=1000&provider=alpha')).models.length, 100);

        // A name search narrows the provider before the page is cut.
        const found = await get('?per_page=10&provider=beta&q=needle');
        assert.deepStrictEqual([found.total, found.found, found.pages, found.q], [40, 1, 1, 'needle']);
        assert.deepStrictEqual(found.models.map((m) => m.model_key), ['b-007']);

        // An unknown provider falls back to the default pick rather than an empty page.
        assert.strictEqual((await get('?per_page=10&provider=nope')).provider, 'beta');

        // One page is a small fraction of the catalogue.
        const fullBytes = JSON.stringify(all).length;
        assert.ok(JSON.stringify(third).length * 3 < fullBytes, 'a page of 60 is well under the full read');
    } finally { await new Promise((resolve) => server.close(resolve)); }
    process.stdout.write('console-models-page: the Models read pages by provider, waiting prices first\n');
})().catch((err) => { process.stderr.write(`${err.stack || err}\n`); process.exitCode = 1; });
