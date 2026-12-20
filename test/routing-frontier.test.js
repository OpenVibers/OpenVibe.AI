'use strict';
// Routing value-frontier matrix (item 116), scoped to this entry point only: pool.execute alias
// dispatch (aliasPolicy on the test.frontier alias). Exact dispatch, credential routes and
// planOnly/dryRun ranking are NOT claimed here. The E2E half of routing-evidence.test.js:
// pool.execute in, provider actually dispatched out.
//
// The setup is built so list price and measured evidence DISAGREE: the placed primary is the
// cheap-list, slow, mostly-failing provider; the fallback is the pricey-list, fast, always-ok
// one. Evidence-on policies must therefore flip the dispatch away from both placement and list
// price, and the same alias with evidence off must stay on the placed primary — that control is
// what proves the flips came from evidence. Sparse cases (zero / below / at the sample floor)
// run isolated: metrics and incumbents are cleared between them and no baseline dispatch is
// allowed to write samples into a case.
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

// Placed primary: cheapslow (list price 1, slow TTFT). Fallback: priceyfast (list price 5, fast TTFT).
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
    const r = await request(hh.base, 'POST', '/api/v1/routes/test.frontier/versions', { tok, body: { capability: 'chat', primary: { provider: 'cheapslow', model: 'm-x' }, fallbacks: [{ provider: 'priceyfast', model: 'm-x' }] } });
    assert.strictEqual(r.status, 201, r.text);
    h = save;
    return hh;
}
const exec = async (hh, policy) => {
    const route = await hh.registry.resolveRoute('test.frontier');
    return hh.pool.execute(route, 'chat', { messages: [{ role: 'user', content: 'hi' }], timeoutMs: 2000 },
        { routeKey: 'test.frontier', routeVersion: route.version, ...(policy ? { aliasPolicy: policy } : {}), logRequest: () => {} });
};
async function seed(hh, providerKey, { ttft, latency, ok = true, n = 5 }) {
    const metrics = createProviderMetrics({ db: hh.db, clock });
    for (let i = 0; i < n; i++) await metrics.record({ provider: providerKey, model: 'm-x', ok, ttftMs: ttft, latencyMs: latency, inputTokens: 1000, cachedTokens: 0, outputTokens: 500 });
}
// The reversed-evidence seed: priceyfast always succeeds fast; cheapslow always fails slow
// (failures still carry TTFT observations, so its TTFT is measured, not sparse-null).
async function seedReversed(hh) {
    await seed(hh, 'priceyfast', { ttft: 100, latency: 800, ok: true, n: 5 });
    await seed(hh, 'cheapslow', { ttft: 900, latency: 4000, ok: false, n: 10 });
}
// The seeded shared provider's models also appear as chat candidates (sparse, never selected here);
// assertions name exactly our two deployments and that no other candidate was selected.
const ours = (e) => e.explain.evidence.candidates.filter((c) => c.provider === 'cheapslow' || c.provider === 'priceyfast');
const candIds = (e) => ours(e).map((c) => `${c.provider}:${c.model}`).sort();
const selectedIds = (e) => e.explain.evidence.candidates.filter((c) => c.selected).map((c) => `${c.provider}:${c.model}`);
async function clearEvidence(hh) {
    await hh.db.prepare('DELETE FROM provider_metrics').run();
    await hh.db.prepare('DELETE FROM routing_incumbents').run();
}
const snapshot = async (hh) => ({
    metrics: await hh.db.prepare('SELECT * FROM provider_metrics ORDER BY provider_key, model_key').all(),
    incumbents: await hh.db.prepare('SELECT * FROM routing_incumbents ORDER BY decision_key').all(),
});

t.test('boot: evidence on, min samples 3, reversed seeds', async () => {
    h = await bootPool({ AI_ROUTING_EVIDENCE: 'true', AI_ROUTING_EVIDENCE_MIN_SAMPLES: '3' });
    await seedReversed(h);
});

t.test('cheapest: measured cost per success reverses list price (5x list wins by never failing)', async () => {
    const e = await exec(h, 'cheapest');
    assert.strictEqual(e.provider, 'priceyfast', 'the 5x-list-price provider dispatches because its measured cost per success is lower');
    assert.strictEqual(e.explain.evidence.policy, 'cheapest');
    assert.match(e.explain.evidence.reason, /cost per success/);
    assert.deepStrictEqual(candIds(e), ['cheapslow:m-x', 'priceyfast:m-x'], 'both candidates are explained');
    assert.deepStrictEqual(selectedIds(e), ['priceyfast:m-x'], 'exactly the dispatched candidate is selected');
    const byId = Object.fromEntries(e.explain.evidence.candidates.map((c) => [c.provider, c]));
    assert.strictEqual(byId.priceyfast.measured_success_rate, 1);
    assert.strictEqual(byId.cheapslow.measured_success_rate, 0);
    assert.ok(Number(byId.priceyfast.cost_per_success_nano_usd.replace(/[^0-9.]/g, '')) < Number(byId.cheapslow.cost_per_success_nano_usd.replace(/[^0-9.]/g, '')), 'measured cost per success is reversed vs list price');
});

t.test('fastest: measured TTFT reverses placement order (the fallback is fastest)', async () => {
    const e = await exec(h, 'fastest');
    assert.strictEqual(e.provider, 'priceyfast', 'the placed fallback dispatches over the slow primary');
    assert.strictEqual(e.explain.evidence.policy, 'fastest');
    assert.deepStrictEqual(candIds(e), ['cheapslow:m-x', 'priceyfast:m-x']);
    assert.deepStrictEqual(selectedIds(e), ['priceyfast:m-x']);
    const byId = Object.fromEntries(e.explain.evidence.candidates.map((c) => [c.provider, c]));
    assert.strictEqual(byId.priceyfast.ttft_ms, 100);
    assert.strictEqual(byId.cheapslow.ttft_ms, 900);
    assert.strictEqual(byId.priceyfast.sparse_evidence, false);
    assert.strictEqual(byId.cheapslow.sparse_evidence, false);
});

t.test('balanced: the predetermined winner is priceyfast on both cost and latency', async () => {
    const e = await exec(h, 'balanced');
    assert.strictEqual(e.explain.evidence.policy, 'balanced');
    assert.strictEqual(e.explain.evidence.objective, 'balanced');
    // Predetermined by the seeds: priceyfast cost/success ≈ 5u/1.0 vs cheapslow ≈ 1u/~0, and TTFT 100 vs 900.
    assert.strictEqual(e.provider, 'priceyfast');
    assert.deepStrictEqual(candIds(e), ['cheapslow:m-x', 'priceyfast:m-x']);
    assert.deepStrictEqual(selectedIds(e), ['priceyfast:m-x']);
    assert.strictEqual(ours(e)[0].provider, 'priceyfast', 'evidence-ordered first of our candidates is the dispatched provider');
});

t.test('sparse, zero samples: both candidates marked sparse, placement (primary) dispatches', async () => {
    await clearEvidence(h);
    const e = await exec(h, 'cheapest');
    assert.strictEqual(e.provider, 'cheapslow', 'with no measured samples the placed primary governs');
    assert.deepStrictEqual(candIds(e), ['cheapslow:m-x', 'priceyfast:m-x'], 'both candidates present, none silently dropped');
    assert.ok(ours(e).every((c) => c.sparse_evidence === true), 'every candidate marked sparse');
    assert.ok(ours(e).every((c) => c.samples === 0), 'zero samples on both');
    assert.deepStrictEqual(selectedIds(e), ['cheapslow:m-x']);
});

t.test('sparse, below threshold (2 < 3): TTFT untrusted, placement dispatches', async () => {
    await clearEvidence(h);
    await seed(h, 'priceyfast', { ttft: 100, latency: 800, ok: true, n: 2 });
    await seed(h, 'cheapslow', { ttft: 900, latency: 4000, ok: true, n: 2 });
    const e = await exec(h, 'fastest');
    assert.strictEqual(e.provider, 'cheapslow', 'below the sample floor the fast measured TTFT is not trusted');
    assert.deepStrictEqual(candIds(e), ['cheapslow:m-x', 'priceyfast:m-x']);
    assert.ok(ours(e).every((c) => c.sparse_evidence === true && c.samples === 2), 'both sparse at n=2');
    assert.ok(ours(e).every((c) => c.ttft_ms == null), 'no measured TTFT is exposed below the floor');
    assert.deepStrictEqual(selectedIds(e), ['cheapslow:m-x']);
});

t.test('at threshold (3 = 3): evidence trusted, fastest measured TTFT dispatches', async () => {
    await clearEvidence(h);
    await seed(h, 'priceyfast', { ttft: 100, latency: 800, ok: true, n: 3 });
    await seed(h, 'cheapslow', { ttft: 900, latency: 4000, ok: true, n: 3 });
    const e = await exec(h, 'fastest');
    assert.strictEqual(e.provider, 'priceyfast', 'at the floor the measured TTFT governs');
    assert.deepStrictEqual(candIds(e), ['cheapslow:m-x', 'priceyfast:m-x']);
    assert.ok(ours(e).every((c) => c.sparse_evidence === false && c.samples === 3), 'neither candidate sparse at n=3');
    const byId = Object.fromEntries(e.explain.evidence.candidates.map((c) => [c.provider, c]));
    assert.strictEqual(byId.priceyfast.ttft_ms, 100);
    assert.strictEqual(byId.cheapslow.ttft_ms, 900);
    assert.deepStrictEqual(selectedIds(e), ['priceyfast:m-x']);
});

t.test('same alias, evidence off: placement dispatches, no explanation, metrics and incumbents byte-identical', async () => {
    const off = await bootPool({});
    await seedReversed(off);
    const before = await snapshot(off);
    assert.ok(before.metrics.length === 2, 'the reversed seeds are in place: ' + JSON.stringify(before.metrics.map((m) => m.provider_key)));
    for (const policy of ['cheapest', 'fastest', 'balanced']) {
        const e = await exec(off, policy);
        assert.strictEqual(e.provider, 'cheapslow', `${policy} with evidence off stays on the placed primary (same alias, same seeds)`);
        assert.strictEqual(e.explain.evidence ?? null, null, `${policy}: no evidence explanation is produced while off`);
    }
    const after = await snapshot(off);
    assert.deepStrictEqual(after, before, 'provider_metrics and routing_incumbents are unchanged while the flag is off');
    await off.stop();
});

t.test('stop', async () => {
    for (const s of seams) { try { await s.stop ? await s.stop() : await s.close(); } catch {} }
});

t.run();
