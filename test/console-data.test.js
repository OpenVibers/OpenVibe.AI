'use strict';

const assert = require('assert');
const express = require('express');
const { createServer } = require('http');
const { consoleDataRouter } = require('../server/api/console-data');

const secret = 'sk-console-secret-not-in-json';
const saved = [];
const audit = [];
const logged = [];
// partial-usage-outage: the usage aggregate (quotas.usage) is healthy; db has no prepare(), so the Billing readings
// panel fails, and the free allowance panel answers or fails as `freeDown` says.
let freeDown = false;
// delayed-panel-and-late-result: `billing` makes the readings panel fail (as above), answer, or stall; `freeStall`,
// when set, is a promise the free allowance panel waits on, settled by the test only after the answer was given.
let billing = 'down';
let freeStall = null;
const FREE_ROW = { subject: 's1', provider: 'seam', metric: 'output-tokens:m1', free_used: 10, free_allowance: 100, remaining: 90, resets: 'day' };
const deferred = () => { let resolve; let reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const billingStall = deferred();
const db = { prepare() {
    if (billing === 'down') throw new TypeError('db.prepare is not a function');
    if (billing === 'stall') return { get: () => billingStall.promise, all: () => billingStall.promise };
    return { async get() { return { sent: 4, failed: 0, queued: 1, retrying: 0 }; }, async all() { return []; } };
} };
const quotas = {
    async usage() { return [{ day: '2026-12-21', requester: 'service:live', workflow_key: 'ai.generate', provider_key: 'seam', model_key: 'm1', requests: 3, tokens_in: 30, tokens_out: 60, tokens_cached: 0, cost_usd: 0.25 }]; },
    freeAllowance: { async current() { if (freeDown) throw new Error('free_allowance_usage read failed'); if (freeStall) return freeStall.promise; return billing === 'down' ? [] : [FREE_ROW]; } },
};
const unhandled = [];
process.on('unhandledRejection', (err) => { unhandled.push(String(err && err.message || err)); });
const app = express();
const auth = { requireCap: () => (req, _res, next) => { req.principal = { sub: 'svc:exchange' }; req.ov = { traceId: 'trace-test' }; next(); } };
app.use(consoleDataRouter({
    db, usagePanelMs: 200, registry: {
        async listProviders() { return [{ key: 'openai', secret_ref: 'vault:openai' }]; },
        async listModels() { return []; },
        async getProvider(key) { return key === 'openai' ? { key, base_url: 'https://api.openai.com/v1' } : null; },
        async upsertProvider(provider) { return provider; }, async audit(...args) { audit.push(args); },
    }, pool: {}, quotas, cache: {}, runs: {}, auth,
    log: { log() {}, info() {}, warn() {}, error(m) { logged.push(String(m)); } },
        ops: { async providerView(p) { return { key: p.key, credentials: 'configured', secret_ref: p.secret_ref }; } },
    vault: { async put(key, value) { saved.push([key, value]); } },
    settings: { providerKeys: { async setOrigin() {} } },
    fetchImpl: async () => new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'content-type': 'application/json' } }),
}));

(async () => {
    const server = createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const read = await fetch(`${base}/api/v1/admin/console/providers`);
        const body = await read.text();
        assert.strictEqual(read.status, 200);
        assert.ok(!body.includes(secret));
        const providerData = JSON.parse(body);
        assert.strictEqual(providerData.presets.length, require('../server/providers/pool-providers').PROVIDERS.length);
        assert.strictEqual(providerData.providers[0].key_present, true);
        const added = providerData.presets.filter((p) => ['venice', 'abliteratedmodels', 'uplinkswitch', 'chutes', 'siliconflow', 'nebius', 'together', 'fireworks', 'groq', 'cerebras', 'sambanova', 'baseten', 'hyperbolic'].includes(p.key));
        assert.ok(added.filter((p) => p.key !== 'together').every((p) => p.provider_access === 'UNVERIFIED'));
        assert.strictEqual(providerData.presets.find((p) => p.key === 'together').provider_access, 'RESTRICTED');
        const models = await fetch(`${base}/api/v1/admin/console/models`);
        assert.deepStrictEqual(await models.json(), { models: [], provider: null, sync_log: [] });
        const book = await fetch(`${base}/api/v1/admin/console/pricebook`);
        assert.ok(Array.isArray((await book.json()).pending));
        const write = await fetch(`${base}/api/v1/admin/console/providers/openai/key`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ api_key: secret }),
        });
        const answer = await write.text();
        assert.strictEqual(write.status, 200, answer);
        assert.ok(!answer.includes(secret));
        assert.deepStrictEqual(saved, [['openai', secret]]);
        assert.strictEqual(audit[0][1], 'provider.key_replaced');
        const created = await fetch(`${base}/api/v1/admin/console/providers`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ preset: 'custom', key: 'custom-ai', base_url: 'https://api.example.test/v1', api_key: secret }),
        });
        const createdText = await created.text();
        assert.strictEqual(created.status, 200, createdText);
        assert.ok(!createdText.includes(secret));
        assert.deepStrictEqual(saved[1], ['custom-ai', secret]);
        // partial-usage-outage: a failed supplemental panel never takes the usage totals down, and reads unavailable,
        // which an empty panel (no free allowance used) never does.
        let usage = await fetch(`${base}/api/v1/admin/console/usage`);
        let data = await usage.json();
        assert.strictEqual(usage.status, 200, JSON.stringify(data));
        assert.deepStrictEqual([data.total.requests, data.total.tokens_out, data.total.cost_usd], [3, 60, 0.25], 'the aggregate survives');
        assert.deepStrictEqual(data.panels, { billing_readings: 'unavailable', free_allowance: 'ok' });
        assert.deepStrictEqual([data.billing_readings, data.free_allowance], [null, []], 'unavailable is null; an empty panel is []');
        freeDown = true;
        usage = await fetch(`${base}/api/v1/admin/console/usage`);
        data = await usage.json();
        assert.strictEqual(usage.status, 200, JSON.stringify(data));
        assert.strictEqual(data.total.requests, 3);
        assert.deepStrictEqual([data.panels.free_allowance, data.free_allowance], ['unavailable', null]);
        assert.ok(logged.some((m) => m.includes('usage panel free_allowance failed')) && !logged.some((m) => m.includes('free_allowance_usage read failed')), JSON.stringify(logged));
        // delayed-panel-and-late-result: a panel that stalls is bounded on its own; the totals and the healthy sibling
        // answer beside it, it reads unavailable, and its late result is dropped (never merged, never unhandled).
        freeDown = false;
        billing = 'stall';
        const bounded = { signal: AbortSignal.timeout(5000) };
        usage = await fetch(`${base}/api/v1/admin/console/usage`, bounded);
        data = await usage.json();
        assert.strictEqual(usage.status, 200, JSON.stringify(data));
        assert.deepStrictEqual([data.total.requests, data.total.tokens_out, data.total.cost_usd], [3, 60, 0.25], 'the totals answer beside a stalled panel');
        assert.deepStrictEqual(data.panels, { billing_readings: 'unavailable', free_allowance: 'ok' });
        assert.deepStrictEqual([data.billing_readings, data.free_allowance], [null, [FREE_ROW]], 'the sibling panel is not held');
        assert.ok(logged.some((m) => m.includes('usage panel billing_readings timed out')), JSON.stringify(logged));
        billing = 'ok';
        freeStall = deferred();
        usage = await fetch(`${base}/api/v1/admin/console/usage`, bounded);
        data = await usage.json();
        assert.strictEqual(usage.status, 200, JSON.stringify(data));
        assert.strictEqual(data.total.requests, 3);
        assert.deepStrictEqual(data.panels, { billing_readings: 'ok', free_allowance: 'unavailable' });
        assert.deepStrictEqual([data.billing_readings.counts, data.free_allowance], [{ queued: 1, retrying: 0, sent: 4, failed: 0 }, null]);
        // The late results: the stalled free allowance answers, the stalled readings fail; neither is unhandled, and
        // the next answer is read fresh.
        const late = freeStall;
        freeStall = null;
        late.resolve([{ ...FREE_ROW, free_used: 99 }]);
        billingStall.reject(new Error('late readings failure'));
        await late.promise;
        await billingStall.promise.catch(() => {});
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepStrictEqual(unhandled, [], 'a late result is never an unhandled rejection');
        usage = await fetch(`${base}/api/v1/admin/console/usage`, bounded);
        data = await usage.json();
        assert.deepStrictEqual(data.panels, { billing_readings: 'ok', free_allowance: 'ok' });
        assert.deepStrictEqual(data.free_allowance, [FREE_ROW]);
    } finally { await new Promise((resolve) => server.close(resolve)); }
    process.stdout.write('console-data: metadata reads, secret-safe key writes and partial-usage-outage and delayed-panel-and-late-result passed\n');
})().catch((err) => { process.stderr.write(`${err.stack || err}\n`); process.exitCode = 1; });
