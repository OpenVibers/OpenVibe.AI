'use strict';
/**
 * Billing's price book is the authority on margins (the owner, 12-08: locked prices, "transparent and straight
 * forward … the good guys"). A provider's markup may be lowered freely, and raised up to the book's published AI margin;
 * above it the change is refused until the owner adds a new row to the book. When Billing cannot be read, the setting
 * is not blocked (the refusal would only stop the owner's own work).
 */
const assert = require('assert');
const express = require('express');
const { createServer } = require('http');
const { adminRouter } = require('../server/api/admin');
const { createPriceBook } = require('../server/price-book');

const state = { provider: { key: 'groq', kind: 'openai', status: 'active', base_url: 'https://api.groq.com/openai/v1', metadata: { markup_percent: 0 }, priority: 40, provider_access: 'UNVERIFIED' } };
const registry = {
    async getProvider(key) { return key === state.provider.key ? state.provider : null; },
    async upsertProvider(row) { state.provider = { ...state.provider, ...row }; return state.provider; },
};
let billingUp = true;
const reads = [];
const fetchImpl = async (url) => {
    reads.push(String(url));
    if (!billingUp) throw new Error('connect ECONNREFUSED');
    return new Response(JSON.stringify({ rule: 'x', current: [{ item: 'ai.credits', kind: 'margin_percent', unit: null, value: '3' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
};
const priceBook = createPriceBook({ billingUrl: 'http://billing.test', fetchImpl, log: { warn() {} } });

const app = express();
app.use(express.json());
app.use((req, _res, next) => { req.principal = { sub: 'usr_01JAB2C3D4E5F6G7H8J9K0MNPX' }; req.ov = { traceId: 't' }; next(); });
const auth = { requireCap: () => (_req, _res, next) => next() };
app.use(adminRouter({ config: {}, db: {}, registry, pool: { stats: {} }, quotas: {}, cache: {}, runs: {}, auth, priceBook,
    ops: { async providerView(provider) { return provider; } } }));

(async () => {
    const server = createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const set = (body) => fetch(`${base}/api/v1/providers/groq`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    try {
        let r = await set({ markup_percent: 3 });
        assert.strictEqual(r.status, 200, await r.text());
        assert.strictEqual(state.provider.metadata.markup_percent, 3, 'up to the published 3 % is fine');
        assert.ok(reads[0].endsWith('/api/v1/prices'), 'read from Billing\'s public price list');

        r = await set({ markup_percent: 5 });
        assert.strictEqual(r.status, 422);
        const body = await r.json();
        assert.match(JSON.stringify(body), /published AI margin of 3 %/);
        assert.strictEqual(state.provider.metadata.markup_percent, 3, 'a rise above the book is refused and nothing changes');

        r = await set({ metadata: { markup_percent: 7 } });
        assert.strictEqual(r.status, 422, 'the same through metadata (how Network\'s admin page sends it)');

        r = await set({ markup_percent: 2 });
        assert.strictEqual(r.status, 200, 'lowering is always allowed');
        assert.strictEqual(state.provider.metadata.markup_percent, 2);

        billingUp = false; priceBook.reset();
        r = await set({ markup_percent: 3 });
        assert.strictEqual(r.status, 200, 'Billing unreadable: the owner\'s work is not blocked');
        console.log('markup price book: all checks passed');
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
})().catch((e) => { console.error(e); process.exit(1); });
