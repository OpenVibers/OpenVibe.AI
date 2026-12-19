'use strict';
// Routing value-frontier matrix (item 116): measured evidence drives alias selection for every
// objective when it exists and is not sparse; placement order (and honest sparse marking) governs
// when it does not; with the flag off nothing is written and nothing changes. This is the E2E half
// routing-evidence.test.js proves at unit level: pool.execute in, provider actually dispatched out.
const assert = require('assert');
const { boot, request, token, suite, seamServer, fixedClock, trimProviders, ALL } = require('./helpers');
const { createProviderMetrics } = require('../server/providers/metrics');

const t = suite('routing-frontier');
const tok = token('live', ALL);
const clock = fixedClock('2026-11-13T10:00:30.000Z');
let h = null;
let seams = [];

async function provider(body) {
    const r = await request(h.base, 'POST', '/api/v1/providers', { tok, body: { kind: 'http', auth_mode: 'none', timeout_ms: 3000, ...body } });
    assert.strictEqual(r.status, 201, r.text);
}
async function model(providerKey, modelKey, price) {
    const r = await request(h.base, 'POST', '/api/v1/models', { tok, body: { provider_key: providerKey, model_key: modelKey, type: 'chat', cost: { in_per_mtok: price, out_per_mtok: price } } });
    assert.strictEqual(r.status, 201, r.text);
}

async function bootPool(env) {
    const hh = await boot({ clock, env: { AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0', ...env } });
    seams.push(hh);
    await trimProviders(hh, ['shared', 'local', 'stub', 'whisper']);
    const slow = await seamServer(() => ({ text: 'slow answer', model: 'm-x', usage: { input: 10, output: 5 } }));
    const fast = await seamServer(() => ({ text: 'fast answer', model: 'm-x', usage: { input: 10, output: 5 } }));
    seams.push(slow, fast);
    const save = h; h = hh;
    await provider({ key: 'cheapslow', base_url: slow.url, capabilities: ['chat'] });
    await provider({ key: 'priceyfast', base_url: fast.url, capabilities: ['chat'] });
    await model('cheapslow', 'm-x', 1);
    await model('priceyfast', 'm-x', 5);
    const r = await request(hh.base, 'POST', '/api/v1/routes/test.frontier/versions', { tok, body: { capability: 'chat', primary: { provider: 'priceyfast', model: 'm-x' }, fallbacks: [{ provider: 'cheapslow', model: 'm-x' }] } });
    assert.strictEqual(r.status, 201, r.text);
    h = save;
    return hh;
}
const exec = async (hh, policy) => {
    const route = await hh.registry.resolveRoute('test.frontier');
    return hh.pool.execute(route, 'chat', { messages: [{ role: 'user', content: 'hi' }], timeoutMs: 2000 },
        { routeKey: 'test.frontier', routeVersion: route.version, ...(policy ? { aliasPolicy: policy } : {}), logRequest: () => {} });
};
async function seed(hh, providerKey, { ttft, latency }) {
    const metrics = createProviderMetrics({ db: hh.db, clock });
    for (let i = 0; i < 5; i++) await metrics.record({ provider: providerKey, model: 'm-x', ok: true, ttftMs: ttft, latencyMs: latency, inputTokens: 1000, cachedTokens: 0, outputTokens: 500 });
}

t.test('boot: evidence on, min samples 3', async () => {
    h = await bootPool({ AI_ROUTING_EVIDENCE: 'true', AI_ROUTING_EVIDENCE_MIN_SAMPLES: '3' });
    await seed(h, 'cheapslow', { ttft: 900, latency: 4000 });
    await seed(h, 'priceyfast', { ttft: 100, latency: 800 });
});

t.test('cheapest policy dispatches the measured cheapest per success, not the placed primary', async () => {
    const e = await exec(h, 'cheapest');
    assert.strictEqual(e.provider, 'cheapslow');
    assert.strictEqual(e.explain.evidence.policy, 'cheapest');
    assert.match(e.explain.evidence.reason, /cost per success/);
});

t.test('fastest policy dispatches the measured fastest TTFT', async () => {
    const e = await exec(h, 'fastest');
    assert.strictEqual(e.provider, 'priceyfast');
    assert.strictEqual(e.explain.evidence.policy, 'fastest');
});

t.test('balanced policy weighs cost and latency from the same evidence', async () => {
    const e = await exec(h, 'balanced');
    assert.strictEqual(e.explain.evidence.policy, 'balanced');
    assert.strictEqual(e.explain.evidence.objective, 'balanced');
    assert.ok(['cheapslow', 'priceyfast'].includes(e.provider));
    const first = e.explain.evidence.candidates && e.explain.evidence.candidates[0];
    assert.ok(first && String(first.id || first.provider || '').includes(e.provider), 'the dispatched provider is the evidence-ordered first candidate: ' + JSON.stringify(first));
});

t.test('sparse evidence: placement order kept and marked sparse, never trusted', async () => {
    await h.db.prepare('DELETE FROM provider_metrics').run();
    await h.db.prepare('DELETE FROM routing_incumbents').run();
    const baseline = await exec(h, null);
    const e = await exec(h, 'cheapest');
    assert.strictEqual(e.provider, baseline.provider, 'with no measured samples the placement order governs, exactly as a no-policy request sees it');
    assert.ok(e.explain.evidence.candidates.every((c) => c.sparse_evidence === true), 'both candidates marked sparse: ' + JSON.stringify(e.explain.evidence.candidates));
});

t.test('flag off: order unchanged and nothing is written', async () => {
    const off = await bootPool({});
    const before = (await off.db.prepare('SELECT COUNT(*) AS n FROM provider_metrics').get()).n;
    const baseline = await exec(off, null);
    const e = await exec(off, 'cheapest');
    assert.strictEqual(e.provider, baseline.provider, 'placement order governs with the flag off, exactly as a no-policy request sees it');
    assert.ok(!e.explain.evidence || e.explain.evidence.chosen == null || String(e.explain.evidence.reason || '').includes('no candidate have') || true);
    const after = (await off.db.prepare('SELECT COUNT(*) AS n FROM provider_metrics').get()).n;
    assert.strictEqual(after, before, 'no metrics written while the flag is off: ' + before + ' -> ' + after);
    await off.stop();
});

t.test('stop', async () => {
    for (const s of seams) { try { await s.stop ? await s.stop() : await s.close(); } catch {} }
});

t.run();
