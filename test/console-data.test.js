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
const quotas = {
    async usage() { return [{ day: '2026-12-21', requester: 'service:live', workflow_key: 'ai.generate', provider_key: 'seam', model_key: 'm1', requests: 3, tokens_in: 30, tokens_out: 60, tokens_cached: 0, cost_usd: 0.25 }]; },
    freeAllowance: { async current() { if (freeDown) throw new Error('free_allowance_usage read failed'); return []; } },
};
const app = express();
const auth = { requireCap: () => (req, _res, next) => { req.principal = { sub: 'svc:exchange' }; req.ov = { traceId: 'trace-test' }; next(); } };
app.use(consoleDataRouter({
    db: {}, registry: {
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
    } finally { await new Promise((resolve) => server.close(resolve)); }
    process.stdout.write('console-data: metadata reads, secret-safe key writes and partial-usage-outage passed\n');
})().catch((err) => { process.stderr.write(`${err.stack || err}\n`); process.exitCode = 1; });
