'use strict';
const { closeFixtureServer } = require('./helpers/waits');

// The owner console's Models read pages on AI (config-agent 12-05: the whole catalogue timed out before Exchange
// could page it). ?per_page= returns one provider's page, waiting prices first; without it the full list, as before.
// A page is ranked and cut in the database, so it reads only its own rows however many models the chosen provider has;
// a malformed size is refused (never "the whole catalogue"), a registered provider with no model is shown as asked,
// and waiting prices are counted completely or said to be unknown.
const assert = require('assert');
const express = require('express');
const { createServer } = require('http');
const { boot, suite, token, request } = require('./helpers');
const { consoleDataRouter } = require('../server/api/console-data');
const { perPageOf, rankOf } = require('../server/console/models-page');
const { routeOf } = require('../server/exchange/offers');

const t = suite('console-models-page');
const priced = { in_per_mtok: 1, out_per_mtok: 2 };
const provider = (key) => ({ key, status: 'active', auth_mode: 'none', provider_access: 'RESELL_ALLOWED', metadata: {} });
const model = (provider_key, model_key, extra = {}) => ({ provider_key, model_key, display_name: model_key, type: 'chat', status: 'active', cost: priced, metadata: {}, supports: {}, ...extra });

/** The router over an in-memory registry that records what it was asked to read. Its modelPage is the reference
 * ranking (offers.routeOf + rankOf, ties in key order); the SQL one is checked against it in the database tests. */
async function serve({ providers, models, priceBook }) {
    const reads = { listModels: [], rows: 0, syncs: [], pages: [] };
    const app = express();
    const auth = { requireCap: () => (req, _res, next) => { req.principal = { sub: 'svc:exchange' }; req.ov = { traceId: 'trace-test' }; next(); } };
    const waitingOf = async (key) => {
        if (priceBook.pendingCounts) return (await priceBook.pendingCounts({ provider: key })).filter((r) => r.provider_key === key);
        return (await priceBook.pending(500)).filter((r) => r.provider_key === key).map((r) => ({ ...r, count: 1 }));
    };
    app.use(consoleDataRouter({
        db: {}, auth, pool: {}, quotas: {}, cache: {}, runs: {}, ops: {},
        registry: {
            async listProviders() { return providers; },
            async getProvider(key) { return providers.find((p) => p.key === key) || null; },
            async listModels({ provider: p } = {}) {
                reads.listModels.push(p || '*');
                const rows = models.filter((m) => !p || m.provider_key === p);
                reads.rows += rows.length;
                return rows;
            },
            async modelPage({ provider: p, q, page, perPage, open, waiting }) {
                reads.pages.push({ provider: p, q, page, perPage, open, waiting });
                const owner = providers.find((x) => x.key === p) || null;
                const counts = new Map();
                if (waiting) for (const r of await waitingOf(p)) counts.set(r.model_key, (counts.get(r.model_key) || 0) + Number(r.count));
                const needle = String(q || '').toLowerCase();
                const mine = models.filter((m) => m.provider_key === p);
                const found = mine.filter((m) => !needle || [m.display_name, m.model_key].some((v) => String(v || '').toLowerCase().includes(needle)))
                    .map((m) => ({ model: m, pending: waiting ? counts.get(m.model_key) || 0 : null }))
                    .sort((a, b) => rankOf(routeOf({ provider: owner, model: a.model, pending: a.pending, env: {} })) - rankOf(routeOf({ provider: owner, model: b.model, pending: b.pending, env: {} }))
                        || (a.model.model_key < b.model.model_key ? -1 : 1));
                const pages = Math.max(1, Math.ceil(found.length / perPage));
                const at = Math.min(pages, page);
                const rows = found.slice((at - 1) * perPage, at * perPage);
                reads.rows += rows.length;
                return { rows, total: mine.length, found: found.length, page: at, pages };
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
    return { reads, raw, get, close: () => closeFixtureServer(server) };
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
        assert.deepStrictEqual(s.reads.listModels, [], 'no model list is read, only the page');
        assert.deepStrictEqual(s.reads.pages.map((x) => [x.provider, x.page, x.perPage]), [['small', 1, 50]]);
        assert.strictEqual(s.reads.rows, 50, 'the 12,000 rows of the other provider are not read');

        // A size that is not a whole number from 1 up is refused, never answered with the whole catalogue.
        for (const bad of ['abc', '0', '-5', '1e3', '2.5', '', ' 10', '10abc', '9999999']) {
            const res = await s.raw(`?per_page=${encodeURIComponent(bad)}`);
            assert.strictEqual(res.status, 422, `per_page=${JSON.stringify(bad)} is refused`);
            assert.strictEqual((await res.json()).code, 'ai.invalid');
        }
        const twice = await s.raw('?per_page=10&per_page=20');
        assert.strictEqual(twice.status, 422, 'a repeated per_page is refused');
        assert.deepStrictEqual([s.reads.listModels, s.reads.pages.length], [[], 1], 'no refused request read a model');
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

t.test('large-selected-provider-first-later-search-ties (database): a 50-row page of a 12,000-model provider is ranked and cut in storage', async () => {
    const READ = token('console', ['ai.usage.read']);
    const h = await boot({ env: { TEST_HUGE_KEY: 'test-only-key' } });
    const db = h.db;
    const query = db.query;
    try {
        await h.registry.upsertProvider({ key: 'huge', display_name: 'Huge test', kind: 'openai', status: 'active', base_url: 'https://api.example.test/v1',
            auth_mode: 'bearer', secret_ref: 'env:TEST_HUGE_KEY', capabilities: ['chat'], provider_access: 'UNVERIFIED' }, { actor: 'test' });
        // 12,000 models; per thousand, one of each route gate: 003 switched off, 005 gone from the provider's list, 007 a
        // kind not offered, 013 no in price, 021 a negative out price and 017 an owner override with no out price (not
        // routed); 011 no in price but the owner's override supplies one and 019 an empty missing_since (both live).
        await db.prepare(`INSERT INTO models (provider_key, model_key, display_name, type, status, cost_in_per_mtok, cost_out_per_mtok, metadata, created_at, updated_at)
            SELECT 'huge', 'm-' || lpad(g::text, 5, '0'), 'Huge Model ' || g,
                CASE WHEN g % 1000 = 7 THEN 'video' ELSE 'chat' END,
                CASE WHEN g % 1000 = 3 THEN 'disabled' ELSE 'active' END,
                CASE WHEN g % 1000 IN (11, 13) THEN NULL ELSE 1 END,
                CASE WHEN g % 1000 = 21 THEN -1 ELSE 3 END,
                CASE g % 1000 WHEN 5 THEN '{"missing_since":"2026-12-01T00:00:00Z","listed":false}'
                    WHEN 11 THEN '{"owner_override":{"cost":{"in_per_mtok":2},"reason":"test"}}'
                    WHEN 17 THEN '{"owner_override":{"cost":{"out_per_mtok":null},"reason":"test"}}'
                    WHEN 19 THEN '{"missing_since":""}' ELSE '{}' END,
                '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'
            FROM generate_series(0, 11999) AS g`).run();
        // Waiting prices: late in key order (m-11995), on a switched-off model (m-00003) and three on one model (m-05000).
        await db.prepare(`INSERT INTO price_changes (id, provider_key, model_key, field, old_price, new_price, change_pct, source, checked_at, status, created_at)
            SELECT 'pc_huge_' || i, 'huge', k, 'in_per_mtok', 1, 2, 1, 'https://api.example.test/pricing', '2026-12-01', 'pending', '2026-12-02T00:00:00Z'
            FROM (VALUES (1, 'm-11995'), (2, 'm-00003'), (3, 'm-05000'), (4, 'm-05000'), (5, 'm-05000')) AS v(i, k)`).run();

        // What every statement hands back while the pages are read: the most model rows (rows with a model_key), and
        // the most rows of any kind (the provider list and the per-provider counts are small).
        let modelRows = 0;
        let anyRows = 0;
        let pageStatement = null;
        db.query = async function spied(...args) {
            if (!pageStatement && /pending_n/.test(String(args[0]))) pageStatement = args;
            const r = await query.apply(this, args);
            const rows = (r && r.rows) || [];
            anyRows = Math.max(anyRows, rows.length);
            if (rows.some((row) => row && Object.prototype.hasOwnProperty.call(row, 'model_key'))) modelRows = Math.max(modelRows, rows.length);
            return r;
        };
        const get = async (qs) => {
            const res = await request(h.base, 'GET', `/api/v1/admin/console/models?${qs}`, { tok: READ });
            assert.strictEqual(res.status, 200, res.text);
            return res.body;
        };
        const first = await get('per_page=50&provider=huge');
        const third = await get('per_page=50&provider=huge&page=3');
        const last = await get('per_page=50&provider=huge&page=999');
        const search = [];
        for (let at = 1; at <= 4; at++) search.push(await get(`per_page=4&provider=huge&q=${encodeURIComponent('HUGE model 1199')}&page=${at}`));
        db.query = query;
        assert.ok(modelRows > 0 && modelRows <= 50, `no statement read more models than the page (most ${modelRows})`);
        assert.ok(anyRows < 1000, `no statement read the provider's 12,000 rows (most ${anyRows})`);

        // The reference: every model's route (offers.routeOf), ranked (rankOf), ties in key order.
        const owner = await h.registry.getProvider('huge');
        const waiting = new Map([['m-11995', 1], ['m-00003', 1], ['m-05000', 3]]);
        const ranked = (await h.registry.listModels({ provider: 'huge' }))
            .map((m) => ({ key: m.model_key, name: m.display_name, rank: rankOf(routeOf({ provider: owner, model: m, pending: waiting.get(m.model_key) || 0, env: h.env })) }))
            .sort((a, b) => a.rank - b.rank || (a.key < b.key ? -1 : 1));
        assert.strictEqual(ranked.length, 12000);
        const keys = (body) => body.models.map((m) => m.model_key);

        // The first page: the waiting ones first (switched off or not), then the not-routed ones, in key order.
        assert.deepStrictEqual([first.provider, first.total, first.found, first.page, first.pages, first.per_page, first.pending_known], ['huge', 12000, 12000, 1, 240, 50, true]);
        assert.deepStrictEqual(keys(first), ranked.slice(0, 50).map((r) => r.key));
        assert.deepStrictEqual(keys(first).slice(0, 3), ['m-00003', 'm-05000', 'm-11995']);
        assert.deepStrictEqual(first.models.slice(0, 3).map((m) => m.route.pending_prices), [1, 3, 1]);
        assert.ok(first.models.slice(3).every((m) => !m.route.live && m.route.pending_prices === 0), 'then the models not routed');
        assert.deepStrictEqual(first.providers.find((p) => p.key === 'huge'), { key: 'huge', count: 12000, waiting: true });

        // A later page and the last one continue the same order, with no row repeated or dropped.
        assert.deepStrictEqual(keys(third), ranked.slice(100, 150).map((r) => r.key));
        assert.ok(third.models.every((m) => m.route.live), 'past the not-routed ones, the live ones');
        assert.deepStrictEqual([last.page, last.pages], [240, 240]);
        assert.deepStrictEqual(keys(last), ranked.slice(11950).map((r) => r.key));

        // A search (ASCII case-insensitive) narrows before the cut; its ties stay in key order across pages.
        const matching = ranked.filter((r) => r.name.toLowerCase().includes('huge model 1199'));
        assert.strictEqual(matching.length, 11);
        assert.deepStrictEqual(search.map((b) => [b.total, b.found, b.page, b.pages, b.q]), [[12000, 11, 1, 3, 'HUGE model 1199'], [12000, 11, 2, 3, 'HUGE model 1199'], [12000, 11, 3, 3, 'HUGE model 1199'], [12000, 11, 3, 3, 'HUGE model 1199']]);
        assert.deepStrictEqual(search.slice(0, 3).flatMap(keys), matching.map((r) => r.key));
        assert.strictEqual(keys(search[0])[0], 'm-11995', 'the waiting one leads the search too');
        assert.deepStrictEqual(keys(search[3]), keys(search[2]), 'a page past the end is the last page');

        // Each step of the rank (the metadata, the owner's prices, their number text, the trimmed text) is worked out
        // once per row: the planner must not copy one step's whole expression into every place the next reads it. Copied,
        // the price's array chain (one recursive CTE per price) was planned 50 times, the page's plan cost passed two
        // million on these 12,000 rows, and PostgreSQL's JIT compile of it took the page past its 15 s limit (500).
        assert.ok(pageStatement, 'the page statement was seen');
        const plan = await query.call(db, `EXPLAIN ${pageStatement[0]}`, pageStatement[1]);
        const chains = ((plan && plan.rows) || []).filter((r) => /WorkTable Scan/.test(Object.values(r)[0])).length;
        assert.strictEqual(chains, 2, `the array chain is planned once per price, not once per place that reads it (${chains})`);
    } finally {
        db.query = query;
        await h.stop();
    }
});

t.test('upstream-escapes (database): a model list string jsonb refuses never fails the page, and ranks as routeOf reads it', async () => {
    const READ = token('console', ['ai.usage.read']);
    const h = await boot({ env: { TEST_ESC_KEY: 'test-only-key' } });
    try {
        await h.registry.upsertProvider({ key: 'esc', display_name: 'Escapes test', kind: 'openai', status: 'active', base_url: 'https://api.example.test/v1',
            auth_mode: 'bearer', secret_ref: 'env:TEST_ESC_KEY', capabilities: ['chat'], provider_access: 'UNVERIFIED', metadata: { auto_list_new_models: true } }, { actor: 'test' });
        // The provider's own list answers a version with a NUL and one with a lone surrogate: valid JSON, kept in metadata.
        const pricing = { prompt: '0.000001', completion: '0.000002' };
        const listed = JSON.stringify({ data: [{ id: 'm-nul', version: 'v1\u0000', pricing }, { id: 'm-surrogate', version: 'v\ud800', pricing }, { id: 'm-plain', pricing }] });
        const synced = await require('../server/providers/catalog').sync({ registry: h.registry, provider: await h.registry.getProvider('esc'), apiKey: 'test-only-key',
            fetchImpl: async () => new Response(listed, { status: 200, headers: { 'content-type': 'application/json' } }) });
        assert.deepStrictEqual(synced.added.sort(), ['m-nul', 'm-plain', 'm-surrogate']);
        // The same escapes where the rank reads them: gone from the list (NUL, an escaped backslash, a surrogate pair), and an
        // owner's price beside a NUL elsewhere in the row.
        const insert = (key, metadata, cin = 1) => h.db.prepare(`INSERT INTO models (provider_key, model_key, display_name, type, status, cost_in_per_mtok, cost_out_per_mtok, metadata, created_at, updated_at)
            VALUES ('esc', ?, ?, 'chat', 'active', ?, 3, ?, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`).run(key, key, cin, metadata);
        await insert('g-gone-nul', JSON.stringify({ missing_since: '\u0000' }));
        await insert('g-gone-backslash', '{"missing_since":"\\\\u0000","note":"\\u0000"}');
        await insert('g-gone-pair', '{"missing_since":"\\ud83d\\ude00","note":"\\udc00"}');
        await insert('o-override-nul', JSON.stringify({ note: '\u0000', owner_override: { cost: { in_per_mtok: 2 }, reason: 'test' } }), null);

        const res = await request(h.base, 'GET', '/api/v1/admin/console/models?per_page=10&provider=esc', { tok: READ });
        assert.strictEqual(res.status, 200, res.text);
        const owner = await h.registry.getProvider('esc');
        const ranked = (await h.registry.listModels({ provider: 'esc' }))
            .map((m) => ({ key: m.model_key, rank: rankOf(routeOf({ provider: owner, model: m, pending: 0, env: h.env })) }))
            .sort((a, b) => a.rank - b.rank || (a.key < b.key ? -1 : 1));
        assert.deepStrictEqual(ranked.filter((r) => r.rank === 1).map((r) => r.key), ['g-gone-backslash', 'g-gone-nul', 'g-gone-pair'], 'the reference sees them gone');
        assert.deepStrictEqual(res.body.models.map((m) => m.model_key), ranked.map((r) => r.key), 'the page ranks as routeOf does');
        assert.strictEqual(res.body.models.find((m) => m.model_key === 'm-nul').metadata.version, 'v1\u0000', 'the row itself is answered as stored');
    } finally { await h.stop(); }
});


t.test('owner-price-not-a-number (database): a price Number() reads but jsonb does not is ranked as routeOf ranks it', async () => {
    const READ = token('console', ['ai.usage.read']);
    const WRITE = token('console', ['ai.provider.manage']);
    const h = await boot({ env: { TEST_ODD_KEY: 'test-only-key' } });
    try {
        await h.registry.upsertProvider({ key: 'odd', display_name: 'Odd prices test', kind: 'openai', status: 'active', base_url: 'https://api.example.test/v1',
            auth_mode: 'bearer', secret_ref: 'env:TEST_ODD_KEY', capabilities: ['chat'], provider_access: 'UNVERIFIED' }, { actor: 'test' });
        // The model PATCH merges `metadata` as sent, so an owner's price can be stored as a string, a boolean or an array.
        // routeOf (and billing) read it with Number(): "2", " 2 ", true, false, [2] and [] are prices; "abc", "" and
        // "Infinity" are not.
        const overrides = { 'p-string': { in_per_mtok: '2', out_per_mtok: '3' }, 'p-spaces': { in_per_mtok: ' 2 ', out_per_mtok: '0x10' },
            'p-bool': { in_per_mtok: true, out_per_mtok: false }, 'p-array': { in_per_mtok: [2], out_per_mtok: [] },
            'q-text': { in_per_mtok: 'abc', out_per_mtok: '3' }, 'q-empty': { in_per_mtok: '', out_per_mtok: '3' }, 'q-infinity': { in_per_mtok: 'Infinity', out_per_mtok: '3' } };
        for (const key of ['a-unpriced', 'z-live', ...Object.keys(overrides)]) {
            await h.registry.upsertModel({ provider_key: 'odd', model_key: key, display_name: key, type: 'chat', status: 'active',
                cost: key === 'z-live' ? { in_per_mtok: 1, out_per_mtok: 3 } : {}, supports: { json: false, tools: false, streaming: true, vision: false }, metadata: {} }, { actor: 'test' });
            if (!overrides[key]) continue;
            const res = await request(h.base, 'PATCH', `/api/v1/models/odd/${key}`, { tok: WRITE, body: { metadata: { owner_override: { cost: overrides[key], reason: 'test' } } } });
            assert.strictEqual(res.status, 200, res.text);
        }
        // Numbers a double cannot hold, written straight to the row: 1e400 parses to Infinity (no price), -1e-400 to -0
        // (a price), and a missing_since of 1e-400 to 0 (still listed).
        const insert = (key, metadata) => h.db.prepare(`INSERT INTO models (provider_key, model_key, display_name, type, status, cost_in_per_mtok, cost_out_per_mtok, metadata, created_at, updated_at)
            VALUES ('odd', ?, ?, 'chat', 'active', 1, 3, ?, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`).run(key, key, metadata);
        await insert('r-huge', '{"owner_override":{"cost":{"in_per_mtok":1e400},"reason":"test"}}');
        await insert('r-tiny-negative', '{"owner_override":{"cost":{"out_per_mtok":-1e-400},"reason":"test"}}');
        await insert('r-tiny-missing', '{"missing_since":1e-400}');

        const owner = await h.registry.getProvider('odd');
        const ranked = (await h.registry.listModels({ provider: 'odd' }))
            .map((m) => ({ key: m.model_key, rank: rankOf(routeOf({ provider: owner, model: m, pending: 0, env: h.env })) }))
            .sort((a, b) => a.rank - b.rank || (a.key < b.key ? -1 : 1));
        assert.deepStrictEqual(ranked.filter((r) => r.rank === 1).map((r) => r.key), ['a-unpriced', 'q-empty', 'q-infinity', 'q-text', 'r-huge'], 'the reference');
        const pages = [];
        for (let at = 1; at <= 4; at++) {
            const res = await request(h.base, 'GET', `/api/v1/admin/console/models?per_page=4&provider=odd&page=${at}`, { tok: READ });
            assert.strictEqual(res.status, 200, res.text);
            pages.push(res.body);
        }
        assert.deepStrictEqual(pages.slice(0, 3).flatMap((b) => b.models.map((m) => m.model_key)), ranked.map((r) => r.key), 'the pages rank as routeOf does');
        assert.ok(pages.slice(0, 3).flatMap((b) => b.models).every((m) => m.route.live === (ranked.find((r) => r.key === m.model_key).rank === 2)));
        assert.deepStrictEqual(pages[3].models.map((m) => m.model_key), pages[2].models.map((m) => m.model_key), 'a page past the end is the last page');
        const search = await request(h.base, 'GET', '/api/v1/admin/console/models?per_page=10&provider=odd&q=p-', { tok: READ });
        assert.deepStrictEqual(search.body.models.map((m) => m.model_key), ['p-array', 'p-bool', 'p-spaces', 'p-string'], 'a search keeps the same reading');
    } finally { await h.stop(); }
});


t.test('large-legacy-provider (database): 12,000 legacy rows with owner prices stored as text are ranked and cut in storage', async () => {
    const READ = token('console', ['ai.usage.read']);
    const h = await boot({ env: { TEST_LEGACY_KEY: 'test-only-key' } });
    const db = h.db;
    const query = db.query;
    try {
        await h.registry.upsertProvider({ key: 'legacy', display_name: 'Legacy test', kind: 'openai', status: 'active', base_url: 'https://api.example.test/v1',
            auth_mode: 'bearer', secret_ref: 'env:TEST_LEGACY_KEY', capabilities: ['chat'], provider_access: 'UNVERIFIED' }, { actor: 'test' });
        // 12,000 legacy rows with no in price of their own, so the owner's override decides; 600 of each of 20 forms that
        // routeOf reads with Number(). Live: "2", " 2 ", "0x10", "-1e-400" (-0), ["3"], true, "\u00a02\u2028" (JavaScript
        // white space), "2" beside a \u0000 note, "2" beside a reason cut through an emoji, "2" with a missing_since of
        // 1e-400 (0), and a repeated owner_override whose last price is white space (0). Not routed: "abc", "", "-1",
        // "1e400", [true], 1e999999 (which jsonb cannot hold), "2" gone from the list, a 1,024-digit 0b literal, and null.
        const over = (price, rest = '') => `'{"owner_override":{"cost":{"in_per_mtok":${price}},"reason":"legacy"}${rest}}'`;
        const forms = [over('"2"'), over('" 2 "'), over('"0x10"'), over('"abc"'), over('""'), over('"-1"'), over('"1e400"'), over('"-1e-400"'),
            over('["3"]'), over('true'), over('[true]'), over(String.raw`"\u00a02\u2028"`), over('1e999999'), over('"2"', String.raw`,"note":"x\u0000y"`),
            over('"2"', String.raw`,"why":"cut \ud83d"`), over('"2"', ',"missing_since":1e-400'), over('"2"', ',"missing_since":"2026-12-01T00:00:00Z"'),
            `'{"owner_override":{"cost":{"in_per_mtok":"0b' || repeat('1', 1024) || '"}}}'`, over('null'),
            String.raw`'{"owner_override":{"cost":{"in_per_mtok":"x"}},"owner_override":{"cost":{"in_per_mtok":" \t"}}}'`];
        assert.strictEqual(forms.length, 20);
        await db.prepare(`INSERT INTO models (provider_key, model_key, display_name, type, status, cost_in_per_mtok, cost_out_per_mtok, metadata, created_at, updated_at)
            SELECT 'legacy', 'l-' || lpad(g::text, 5, '0'), 'Legacy Model ' || g, 'chat', 'active', NULL, 3,
                CASE g % 20 ${forms.map((f, i) => `WHEN ${i} THEN ${f}`).join(' ')} END, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'
            FROM generate_series(0, 11999) AS g`).run();
        await db.prepare(`INSERT INTO price_changes (id, provider_key, model_key, field, old_price, new_price, change_pct, source, checked_at, status, created_at)
            SELECT 'pc_legacy_' || i, 'legacy', k, 'out_per_mtok', 3, 4, 0.33, 'https://api.example.test/pricing', '2026-12-01', 'pending', '2026-12-02T00:00:00Z'
            FROM (VALUES (1, 'l-11980'), (2, 'l-00003')) AS v(i, k)`).run();

        let modelRows = 0;
        db.query = async function spied(...args) {
            const r = await query.apply(this, args);
            const rows = (r && r.rows) || [];
            if (rows.some((row) => row && Object.prototype.hasOwnProperty.call(row, 'model_key'))) modelRows = Math.max(modelRows, rows.length);
            return r;
        };
        const get = async (qs) => {
            const res = await request(h.base, 'GET', `/api/v1/admin/console/models?${qs}`, { tok: READ });
            assert.strictEqual(res.status, 200, res.text);
            return res.body;
        };
        const at = {};
        for (const n of [1, 108, 109, 110, 240]) at[n] = await get(`per_page=50&provider=legacy&page=${n}`);
        const search = await get(`per_page=10&provider=legacy&q=${encodeURIComponent('legacy model 1198')}`);
        db.query = query;
        assert.ok(modelRows > 0 && modelRows <= 50, `no statement read more models than the page (most ${modelRows})`);

        // The reference: every row read whole (here only, after the reads above) and ranked by routeOf.
        const owner = await h.registry.getProvider('legacy');
        const waiting = new Map([['l-11980', 1], ['l-00003', 1]]);
        const ranked = (await h.registry.listModels({ provider: 'legacy' }))
            .map((m) => ({ key: m.model_key, name: m.display_name, route: routeOf({ provider: owner, model: m, pending: waiting.get(m.model_key) || 0, env: h.env }) }))
            .map((r) => ({ ...r, rank: rankOf(r.route) }))
            .sort((a, b) => a.rank - b.rank || (a.key < b.key ? -1 : 1));
        const notRouted = new Set([3, 4, 5, 6, 10, 12, 16, 17, 18]);
        for (const r of ranked) {
            if (r.rank === 0) continue;
            assert.strictEqual(r.rank, notRouted.has(Number(r.key.slice(2)) % 20) ? 1 : 2, `the reference reads ${r.key} as the forms say`);
        }
        assert.deepStrictEqual([0, 1, 2].map((n) => ranked.filter((r) => r.rank === n).length), [2, 5400 - 1, 6600 - 1]);
        const keys = (body) => body.models.map((m) => m.model_key);
        assert.deepStrictEqual([at[1].total, at[1].found, at[1].pages, at[1].pending_known], [12000, 12000, 240, true]);
        for (const n of [1, 108, 109, 110, 240]) assert.deepStrictEqual(keys(at[n]), ranked.slice((n - 1) * 50, n * 50).map((r) => r.key), `page ${n} ranks as routeOf does`);
        assert.deepStrictEqual(keys(at[1]).slice(0, 2), ['l-00003', 'l-11980'], 'the waiting ones lead');
        assert.ok(at[109].models.some((m) => m.route.live) && at[109].models.some((m) => !m.route.live), 'page 109 holds the edge between not routed and live');
        for (const n of [1, 108, 109, 110, 240]) {
            for (const m of at[n].models) assert.strictEqual(m.route.live, ranked.find((r) => r.key === m.model_key).route.live, `${m.model_key}'s route`);
        }
        assert.deepStrictEqual(keys(search), ranked.filter((r) => r.name.toLowerCase().includes('legacy model 1198')).slice(0, 10).map((r) => r.key));
    } finally {
        db.query = query;
        await h.stop();
    }
});

t.run();
