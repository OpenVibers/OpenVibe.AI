'use strict';

// The owner console's Models read pages on AI (config-agent 12-05: the whole catalogue timed out before Exchange
// could page it). ?per_page= returns one provider's page, waiting prices first; without it the full list, as before.
// A page reads only its provider's models, a malformed size is refused (never "the whole catalogue"), a registered
// provider with no model is shown as asked, and waiting prices are counted completely or said to be unknown.
const assert = require('assert');
const express = require('express');
const { createServer } = require('http');
const { boot, suite, token, request } = require('./helpers');
const { consoleDataRouter } = require('../server/api/console-data');
const { pageModels, perPageOf } = require('../server/console/models-page');

const t = suite('console-models-page');
const priced = { in_per_mtok: 1, out_per_mtok: 2 };
const provider = (key) => ({ key, status: 'active', auth_mode: 'none', provider_access: 'RESELL_ALLOWED', metadata: {} });
const model = (provider_key, model_key, extra = {}) => ({ provider_key, model_key, display_name: model_key, type: 'chat', status: 'active', cost: priced, metadata: {}, supports: {}, ...extra });

/** The router over an in-memory registry that records what it was asked to read. */
async function serve({ providers, models, priceBook }) {
    const reads = { listModels: [], rows: 0, syncs: [] };
    const app = express();
    const auth = { requireCap: () => (req, _res, next) => { req.principal = { sub: 'svc:exchange' }; req.ov = { traceId: 'trace-test' }; next(); } };
    app.use(consoleDataRouter({
        db: {}, auth, pool: {}, quotas: {}, cache: {}, runs: {}, ops: {},
        registry: {
            async listProviders() { return providers; },
            async listModels({ provider: p } = {}) {
                reads.listModels.push(p || '*');
                const rows = models.filter((m) => !p || m.provider_key === p);
                reads.rows += rows.length;
                return rows;
            },
            async modelCounts() {
                const by = new Map();
                for (const m of models) by.set(m.provider_key, (by.get(m.provider_key) || 0) + 1);
                return [...by].map(([provider_key, count]) => ({ provider_key, count }));
            },
        },
        priceBook,
        modelSync: { async read(p) { reads.syncs.push(p); return []; } },
        env: {}, log: { log() {}, warn() {}, error() {} },
    }));
    const server = createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const raw = (query) => fetch(`${base}/api/v1/admin/console/models${query}`);
    const get = async (query) => { const res = await raw(query); assert.strictEqual(res.status, 200, query); return res.json(); };
    return { reads, raw, get, close: () => new Promise((resolve) => server.close(resolve)) };
}

// 250 models across three providers; one price waits for the owner, on beta's b-020; beta's b-030 is switched off.
function catalogue() {
    const models = [];
    for (let i = 0; i < 200; i++) models.push(model('alpha', `a-${String(i).padStart(3, '0')}`, { display_name: `Alpha ${i}` }));
    for (let i = 0; i < 40; i++) models.push(model('beta', `b-${String(i).padStart(3, '0')}`, { display_name: i === 7 ? 'Beta Needle' : `Beta ${i}`, status: i === 30 ? 'disabled' : 'active' }));
    for (let i = 0; i < 10; i++) models.push(model('gamma', `g-${i}`, { display_name: `Gamma ${i}` }));
    return { providers: ['alpha', 'beta', 'gamma'].map(provider), models, priceBook: { async pending() { return [{ provider_key: 'beta', model_key: 'b-020' }]; } } };
}

t.test('normal paging, search, ranking and the unpaged read', async () => {
    assert.strictEqual(perPageOf(undefined), null);
    assert.strictEqual(perPageOf('500'), 100);
    assert.deepStrictEqual(pageModels([], { perPage: 60, routeOf: () => null }).models, []);
    const s = await serve(catalogue());
    try {
        // Without per_page: the whole catalogue, unchanged for today's Exchange.
        const all = await s.get('');
        assert.strictEqual(all.models.length, 250);
        assert.strictEqual(all.page, undefined);

        // No provider named: the first with a price waiting (beta), that one first, the model switched off next.
        const first = await s.get('?per_page=10');
        assert.strictEqual(first.provider, 'beta');
        assert.deepStrictEqual(first.providers, [{ key: 'alpha', count: 200, waiting: false }, { key: 'beta', count: 40, waiting: true }, { key: 'gamma', count: 10, waiting: false }]);
        assert.deepStrictEqual([first.total, first.found, first.page, first.pages, first.per_page, first.pending_known], [40, 40, 1, 4, 10, true]);
        assert.strictEqual(first.models.length, 10);
        assert.deepStrictEqual(first.models.slice(0, 2).map((m) => m.model_key), ['b-020', 'b-030']);
        assert.strictEqual(first.models[0].route.pending_prices, 1);
        assert.ok(first.models.every((m) => m.provider_key === 'beta'));
        assert.deepStrictEqual(s.reads.syncs.slice(-1), ['beta']);

        // A named provider, a later page, a page past the end, and the size cap.
        const third = await s.get('?per_page=60&provider=alpha&page=3');
        assert.deepStrictEqual([third.provider, third.page, third.pages, third.models.length], ['alpha', 3, 4, 60]);
        assert.strictEqual(third.models[0].model_key, 'a-120');
        const last = await s.get('?per_page=60&provider=alpha&page=99');
        assert.deepStrictEqual([last.page, last.models.length, last.models[0].model_key], [4, 20, 'a-180']);
        assert.strictEqual((await s.get('?per_page=1000&provider=alpha')).models.length, 100);

        // A name search narrows the provider before the page is cut.
        const found = await s.get('?per_page=10&provider=beta&q=needle');
        assert.deepStrictEqual([found.total, found.found, found.pages, found.q], [40, 1, 1, 'needle']);
        assert.deepStrictEqual(found.models.map((m) => m.model_key), ['b-007']);

        // An unknown (unregistered) provider falls back to the default pick rather than an empty page.
        assert.strictEqual((await s.get('?per_page=10&provider=nope')).provider, 'beta');

        // One page is a small fraction of the catalogue.
        assert.ok(JSON.stringify(third).length * 3 < JSON.stringify(all).length, 'a page of 60 is well under the full read');
    } finally { await s.close(); }
});

t.test('bounded-read-and-size: a 50-row page reads only its provider, and a malformed size is refused', async () => {
    const models = [];
    for (let i = 0; i < 12000; i++) models.push(model('bulk', `bulk-${i}`));
    for (let i = 0; i < 50; i++) models.push(model('small', `small-${i}`));
    const s = await serve({ providers: ['bulk', 'small'].map(provider), models, priceBook: { async pendingCounts() { return []; }, async pendingProviders() { return []; } } });
    try {
        const page = await s.get('?per_page=50&provider=small');
        assert.deepStrictEqual([page.provider, page.models.length, page.total], ['small', 50, 50]);
        assert.deepStrictEqual(page.providers, [{ key: 'bulk', count: 12000, waiting: false }, { key: 'small', count: 50, waiting: false }]);
        assert.deepStrictEqual(s.reads.listModels, ['small'], 'only the chosen provider is read, never the whole catalogue');
        assert.strictEqual(s.reads.rows, 50, 'the 12,000 rows of the other provider are not read');

        // A size that is not a whole number from 1 up is refused, never answered with the whole catalogue.
        for (const bad of ['abc', '0', '-5', '1e3', '2.5', '', ' 10', '10abc', '9999999']) {
            const res = await s.raw(`?per_page=${encodeURIComponent(bad)}`);
            assert.strictEqual(res.status, 422, `per_page=${JSON.stringify(bad)} is refused`);
            assert.strictEqual((await res.json()).code, 'ai.invalid');
        }
        const twice = await s.raw('?per_page=10&per_page=20');
        assert.strictEqual(twice.status, 422, 'a repeated per_page is refused');
        assert.deepStrictEqual(s.reads.listModels, ['small'], 'no refused request read a model');
    } finally { await s.close(); }
});

t.test('registered-empty: a registered provider with no model is shown as asked, not swapped', async () => {
    const c = catalogue();
    const s = await serve({ ...c, providers: [...c.providers, provider('empty')] });
    try {
        const page = await s.get('?per_page=10&provider=empty');
        assert.deepStrictEqual([page.provider, page.models, page.total, page.found, page.page, page.pages], ['empty', [], 0, 0, 1, 1]);
        assert.deepStrictEqual(page.providers.find((p) => p.key === 'empty'), { key: 'empty', count: 0, waiting: false });
        assert.deepStrictEqual(s.reads.syncs.slice(-1), ['empty']);
        // With no provider named, the default pick still prefers one with a price waiting.
        assert.strictEqual((await s.get('?per_page=10')).provider, 'beta');
    } finally { await s.close(); }
});

t.test('waiting-over-cap-and-unavailable: waiting counts are complete, or unknown, never "none"', async () => {
    const models = [model('flood', 'f-1'), model('capped', 'old-one'), model('capped', 'quiet')];
    // 600 newer waiting changes on flood's model push capped/old-one's one change past a list cut at 500.
    const rows = [...Array.from({ length: 600 }, () => ({ provider_key: 'flood', model_key: 'f-1' })), { provider_key: 'capped', model_key: 'old-one' }];
    const providers = ['capped', 'flood'].map(provider);

    // A price book that only lists, cut at the limit: the count past it is unknown, not 0.
    const listed = await serve({ providers, models, priceBook: { async pending(limit) { return rows.slice(0, limit); } } });
    try {
        const page = await listed.get('?per_page=10&provider=capped');
        assert.strictEqual(page.pending_known, false);
        assert.ok(page.models.every((m) => m.route.pending_prices === null), 'the waiting count past the cap is unknown');
        assert.ok(page.providers.every((p) => p.waiting === null), 'no chip says nothing is waiting');
        const legacy = await listed.get('?provider=capped');
        assert.ok(legacy.models.every((m) => m.route.pending_prices === null), 'the unpaged read says unknown too');
    } finally { await listed.close(); }

    // A price book that counts: every waiting change is counted, and the waiting one ranks first.
    const counted = await serve({ providers, models, priceBook: {
        async pending() { throw new Error('the capped list is not read'); },
        async pendingCounts({ provider: p } = {}) {
            return [{ provider_key: 'flood', model_key: 'f-1', count: 600 }, { provider_key: 'capped', model_key: 'old-one', count: 1 }].filter((r) => !p || r.provider_key === p);
        },
        async pendingProviders() { return [{ provider_key: 'flood', models: 1 }, { provider_key: 'capped', models: 1 }]; },
    } });
    try {
        const page = await counted.get('?per_page=10&provider=capped');
        assert.strictEqual(page.pending_known, true);
        assert.deepStrictEqual(page.models.map((m) => [m.model_key, m.route.pending_prices]), [['old-one', 1], ['quiet', 0]]);
        assert.deepStrictEqual(page.providers, [{ key: 'capped', count: 2, waiting: true }, { key: 'flood', count: 1, waiting: true }]);
    } finally { await counted.close(); }

    // A price book that cannot be read: unknown, never "nothing waiting".
    const down = await serve({ providers, models, priceBook: {
        async pending() { throw Object.assign(new Error('down'), { code: 'db.unavailable' }); },
        async pendingCounts() { throw Object.assign(new Error('down'), { code: 'db.unavailable' }); },
        async pendingProviders() { throw Object.assign(new Error('down'), { code: 'db.unavailable' }); },
    } });
    try {
        const page = await down.get('?per_page=10');
        assert.strictEqual(page.pending_known, false);
        assert.ok(page.providers.every((p) => p.waiting === null));
        assert.ok(page.models.length > 0 && page.models.every((m) => m.route.pending_prices === null));
        const legacy = await down.get('');
        assert.ok(legacy.models.every((m) => m.route.pending_prices === null));
    } finally { await down.close(); }
});

t.test('waiting-over-cap-and-unavailable (database): counts past 500 waiting changes, the route read and the open', async () => {
    const READ = token('console', ['ai.usage.read']);
    const WRITE = token('console', ['ai.provider.manage']);
    const h = await boot({ env: { TEST_CAPPED_KEY: 'test-only-key' } });
    try {
        for (const key of ['capped', 'flood', 'emptyreg']) {
            await h.registry.upsertProvider({ key, display_name: `${key} test`, kind: 'openai', status: 'active', base_url: 'https://api.example.test/v1',
                auth_mode: 'bearer', secret_ref: 'env:TEST_CAPPED_KEY', capabilities: ['chat'], provider_access: 'UNVERIFIED' }, { actor: 'test' });
        }
        for (const [p, m] of [['capped', 'old-one'], ['capped', 'quiet'], ['flood', 'f-1']]) {
            await h.registry.upsertModel({ provider_key: p, model_key: m, display_name: m, type: 'chat', status: 'active',
                cost: { in_per_mtok: 1, out_per_mtok: 3, source: 'https://api.example.test/pricing', verified_at: '2026-12-01' },
                supports: { json: false, tools: false, streaming: true, vision: false }, metadata: {} }, { actor: 'test' });
        }
        await h.priceBook.store.record({ provider_key: 'capped', model_key: 'old-one', field: 'in_per_mtok', old_price: 1, new_price: 2,
            change_pct: 1, source: 'https://api.example.test/pricing', checked_at: '2026-12-01', status: 'pending' });
        // 600 newer waiting changes elsewhere, so the newest 500 do not include capped/old-one's.
        await h.db.prepare(`INSERT INTO price_changes (id, provider_key, model_key, field, old_price, new_price, change_pct, source, checked_at, status, created_at)
            SELECT 'pc_flood_' || g, 'flood', 'f-1', 'out_per_mtok', 3, 4, 0.33, 'https://api.example.test/pricing', '2026-12-01', 'pending', '2099-01-01T00:00:00Z'
            FROM generate_series(1, 600) AS g`).run();
        assert.ok(!(await h.priceBook.pending(500)).some((c) => c.provider_key === 'capped'), 'the setup puts the change past a list of 500');

        const page = await request(h.base, 'GET', '/api/v1/admin/console/models?per_page=10&provider=capped', { tok: READ });
        assert.strictEqual(page.status, 200, page.text);
        assert.strictEqual(page.body.pending_known, true);
        assert.deepStrictEqual(page.body.models.map((m) => [m.model_key, m.route.pending_prices]), [['old-one', 1], ['quiet', 0]]);
        assert.deepStrictEqual(page.body.providers.filter((p) => ['capped', 'flood', 'emptyreg'].includes(p.key)),
            [{ key: 'capped', count: 2, waiting: true }, { key: 'emptyreg', count: 0, waiting: false }, { key: 'flood', count: 1, waiting: true }]);
        const flood = await request(h.base, 'GET', '/api/v1/admin/console/models?per_page=10&provider=flood', { tok: READ });
        assert.strictEqual(flood.body.models[0].route.pending_prices, 600, 'every waiting change is counted');

        // registered-empty against the real registry.
        const empty = await request(h.base, 'GET', '/api/v1/admin/console/models?per_page=10&provider=emptyreg', { tok: READ });
        assert.deepStrictEqual([empty.status, empty.body.provider, empty.body.models, empty.body.total], [200, 'emptyreg', [], 0]);

        const route = await request(h.base, 'GET', '/api/v1/admin/console/models/capped/old-one/route', { tok: READ });
        assert.strictEqual(route.body.route.pending_prices, 1, 'the one route read counts past the cap');

        // Opening the offer approves its own waiting change, however many others wait.
        const opened = await request(h.base, 'POST', '/api/v1/admin/console/models/capped/old-one/open', { tok: WRITE, body: {} });
        assert.strictEqual(opened.status, 200, opened.text);
        assert.strictEqual(opened.body.route.price.in, 2, 'the waiting price was approved');
        assert.strictEqual(opened.body.route.pending_prices, 0);
        assert.strictEqual((await h.priceBook.changes({ status: 'pending', provider: 'capped', limit: 10 })).length, 0);
    } finally { await h.stop(); }
});

t.run();
