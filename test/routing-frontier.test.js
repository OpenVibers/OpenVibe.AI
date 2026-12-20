'use strict';
// Routing value-frontier matrix (item 116), scoped to this entry point only: pool.execute alias
// dispatch (aliasPolicy on the test.frontier alias). Exact dispatch, credential routes and
// planOnly/dryRun ranking are NOT claimed here.
//
// Three deployments, three different predetermined winners (each policy flips to its own):
//   cheaplist      list 1, placed primary, TTFT 200, mostly failing  -> measured CPS 1u/0.2 = 5u, BALANCED winner
//   measuredcheap  list 2, TTFT 900, always ok                       -> measured CPS 2u, CHEAPEST winner (list-cheapest is cheaplist at 1u, so this reverses list price)
//   fastpricey     list 10, TTFT 100, always ok                      -> FASTEST winner
// The SDK comparator is pairwise: cost per success decides unless the latency advantage
// (weights.latency x normalised TTFT gap) exceeds 0.05. Balanced (0.3 latency weight): cheaplist
// flips measuredcheap (gap (900-200)/900 x 0.3 = .23) but NOT fastpricey ((200-100)/900 x 0.3 = .033
// <= .05, so cost decides for cheaplist 5u < 10u) — cheaplist wins balanced, distinct from both others.
// Every dispatch asserts which fake seam was actually called. Sparse cases (zero / below / at the
// sample floor) run isolated with metrics and incumbents cleared between them and no baseline
// dispatch writing samples into a case. The evidence-off control uses the same alias and seeds,
// pre-seeded incumbent rows, and byte-identical snapshots.
const assert = require('assert');
const { boot, request, token, suite, seamServer, fixedClock, trimProviders, ALL } = require('./helpers');
const { createProviderMetrics } = require('../server/providers/metrics');

const t = suite('routing-frontier');
const tok = token('live', ALL);
const clock = fixedClock('2026-11-13T10:00:30.000Z');
const KEYS = ['cheaplist', 'measuredcheap', 'fastpricey'];
let h = null;
let seams = [];
let fakes = {};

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
    fakes = {};
    for (const key of KEYS) {
        const s = await seamServer(() => ({ text: `${key} answer`, model: 'm-x', usage: { input: 10, output: 5 } }));
        seams.push(s);
        fakes[key] = s;
    }
    const save = h; h = hh;
    await provider({ key: 'cheaplist', base_url: fakes.cheaplist.url, capabilities: ['chat'] });
    await provider({ key: 'measuredcheap', base_url: fakes.measuredcheap.url, capabilities: ['chat'] });
    await provider({ key: 'fastpricey', base_url: fakes.fastpricey.url, capabilities: ['chat'] });
    await model('cheaplist', 'm-x', 1);
    await model('measuredcheap', 'm-x', 2);
    await model('fastpricey', 'm-x', 10);
    const r = await request(hh.base, 'POST', '/api/v1/routes/test.frontier/versions', { tok, body: { capability: 'chat', primary: { provider: 'cheaplist', model: 'm-x' }, fallbacks: [{ provider: 'measuredcheap', model: 'm-x' }, { provider: 'fastpricey', model: 'm-x' }] } });
    assert.strictEqual(r.status, 201, r.text);
    h = save;
    return hh;
}
// Execute and prove which fake seam was called (exactly one, matching the dispatched provider).
async function execCalled(hh, policy) {
    const beforeCalls = Object.fromEntries(Object.entries(fakes).map(([k, s]) => [k, s.calls]));
    const route = await hh.registry.resolveRoute('test.frontier');
    const e = await hh.pool.execute(route, 'chat', { messages: [{ role: 'user', content: 'hi' }], timeoutMs: 2000 },
        { routeKey: 'test.frontier', routeVersion: route.version, ...(policy ? { aliasPolicy: policy } : {}), logRequest: () => {} });
    const called = KEYS.filter((k) => fakes[k].calls > beforeCalls[k]);
    assert.deepStrictEqual(called, [e.provider], `${policy || '(no policy)'}: exactly the dispatched provider's seam was called (called: ${called.join(',') || 'none'}, dispatched: ${e.provider})`);
    for (const k of KEYS) assert.ok(fakes[k].calls - beforeCalls[k] <= 1, `${policy}: ${k} seam called at most once`);
    return e;
}
async function seed(hh, providerKey, { ttft, latency, ok = true, n = 5 }) {
    const metrics = createProviderMetrics({ db: hh.db, clock });
    for (let i = 0; i < n; i++) await metrics.record({ provider: providerKey, model: 'm-x', ok, ttftMs: ttft, latencyMs: latency, inputTokens: 1000, cachedTokens: 0, outputTokens: 500 });
}
// The reversed-evidence seed: the list-cheapest primary mostly fails (EWMA success 0.2 after the
// late ok), the mid-list deployment never fails, the pricey one is fastest. Failures carry TTFT
// observations, so every TTFT is measured, not sparse-null.
async function seedReversed(hh) {
    await seed(hh, 'cheaplist', { ttft: 200, latency: 2500, ok: false, n: 9 });
    await seed(hh, 'cheaplist', { ttft: 200, latency: 2500, ok: true, n: 1 });
    await seed(hh, 'measuredcheap', { ttft: 900, latency: 4000, ok: true, n: 5 });
    await seed(hh, 'fastpricey', { ttft: 100, latency: 800, ok: true, n: 5 });
}
const ours = (e) => e.explain.evidence.candidates.filter((c) => KEYS.includes(c.provider));
const candIds = (e) => ours(e).map((c) => `${c.provider}:${c.model}`).sort();
const selectedIds = (e) => e.explain.evidence.candidates.filter((c) => c.selected).map((c) => `${c.provider}:${c.model}`);
const OUR_IDS = ['cheaplist:m-x', 'fastpricey:m-x', 'measuredcheap:m-x'];
async function clearEvidence(hh) {
    await hh.db.prepare('DELETE FROM provider_metrics').run();
    await hh.db.prepare('DELETE FROM routing_incumbents').run();
}
const snapshot = async (hh) => ({
    metrics: await hh.db.prepare('SELECT * FROM provider_metrics ORDER BY provider_key, model_key').all(),
    incumbents: await hh.db.prepare('SELECT * FROM routing_incumbents ORDER BY decision_key').all(),
});
const cps = (c) => Number(c.cost_per_success_nano_usd.replace(/[^0-9.]/g, ''));

t.test('boot: evidence on, min samples 3, reversed three-provider seeds', async () => {
    h = await bootPool({ AI_ROUTING_EVIDENCE: 'true', AI_ROUTING_EVIDENCE_MIN_SAMPLES: '3' });
    await seedReversed(h);
});

t.test('cheapest: measuredcheap wins — measured cost per success reverses list price (list 2 beats list 1 by never failing)', async () => {
    const e = await execCalled(h, 'cheapest');
    assert.strictEqual(e.provider, 'measuredcheap');
    assert.strictEqual(e.explain.evidence.policy, 'cheapest');
    assert.match(e.explain.evidence.reason, /cost per success/);
    assert.deepStrictEqual(candIds(e), OUR_IDS, 'all three candidates are explained');
    assert.deepStrictEqual(selectedIds(e), ['measuredcheap:m-x'], 'exactly the dispatched candidate is selected');
    const byId = Object.fromEntries(ours(e).map((c) => [c.provider, c]));
    assert.strictEqual(byId.measuredcheap.measured_success_rate, 1);
    assert.strictEqual(byId.cheaplist.measured_success_rate, 0.2);
    assert.ok(cps(byId.measuredcheap) < cps(byId.cheaplist), `measured CPS reversed vs list price: measuredcheap ${byId.measuredcheap.cost_per_success_nano_usd} < cheaplist ${byId.cheaplist.cost_per_success_nano_usd}`);
});

t.test('fastest: fastpricey wins over the placed primary', async () => {
    const e = await execCalled(h, 'fastest');
    assert.strictEqual(e.provider, 'fastpricey');
    assert.strictEqual(e.explain.evidence.policy, 'fastest');
    assert.deepStrictEqual(candIds(e), OUR_IDS);
    assert.deepStrictEqual(selectedIds(e), ['fastpricey:m-x']);
    const byId = Object.fromEntries(ours(e).map((c) => [c.provider, c]));
    assert.strictEqual(byId.fastpricey.ttft_ms, 100);
    assert.strictEqual(byId.cheaplist.ttft_ms, 200);
    assert.strictEqual(byId.measuredcheap.ttft_ms, 900);
    assert.ok(ours(e).every((c) => c.sparse_evidence === false), 'none sparse at 5+ samples');
});

t.test('balanced: cheaplist is the predetermined winner, distinct from cheapest and fastest', async () => {
    const e = await execCalled(h, 'balanced');
    assert.strictEqual(e.explain.evidence.policy, 'balanced');
    assert.strictEqual(e.explain.evidence.objective, 'balanced');
    assert.strictEqual(e.provider, 'cheaplist', 'balanced pairwise: cheaplist flips measuredcheap on latency, and fastpricey cannot flip cheaplist back (gap .033 <= .05)');
    assert.deepStrictEqual(candIds(e), OUR_IDS);
    assert.deepStrictEqual(selectedIds(e), ['cheaplist:m-x']);
    assert.strictEqual(ours(e)[0].provider, 'cheaplist', 'evidence-ordered first candidate is the dispatched provider');
});

t.test('sparse, zero samples: all three marked sparse, placement (primary) dispatches', async () => {
    await clearEvidence(h);
    const e = await execCalled(h, 'cheapest');
    assert.strictEqual(e.provider, 'cheaplist', 'with no measured samples the placed primary governs');
    assert.deepStrictEqual(candIds(e), OUR_IDS, 'all three candidates present, none silently dropped');
    assert.ok(ours(e).every((c) => c.sparse_evidence === true && c.samples === 0), 'every candidate sparse at n=0');
    assert.deepStrictEqual(selectedIds(e), ['cheaplist:m-x']);
});

t.test('sparse, below threshold (2 < 3): TTFT untrusted, placement dispatches', async () => {
    await clearEvidence(h);
    await seed(h, 'fastpricey', { ttft: 100, latency: 800, ok: true, n: 2 });
    await seed(h, 'cheaplist', { ttft: 200, latency: 2500, ok: true, n: 2 });
    await seed(h, 'measuredcheap', { ttft: 900, latency: 4000, ok: true, n: 2 });
    const e = await execCalled(h, 'fastest');
    assert.strictEqual(e.provider, 'cheaplist', 'below the sample floor the fast measured TTFT is not trusted');
    assert.deepStrictEqual(candIds(e), OUR_IDS);
    assert.ok(ours(e).every((c) => c.sparse_evidence === true && c.samples === 2), 'all sparse at n=2');
    assert.ok(ours(e).every((c) => c.ttft_ms == null), 'no measured TTFT is exposed below the floor');
    assert.deepStrictEqual(selectedIds(e), ['cheaplist:m-x']);
});

t.test('at threshold (3 = 3): evidence trusted, fastest measured TTFT dispatches', async () => {
    await clearEvidence(h);
    await seed(h, 'fastpricey', { ttft: 100, latency: 800, ok: true, n: 3 });
    await seed(h, 'cheaplist', { ttft: 200, latency: 2500, ok: true, n: 3 });
    await seed(h, 'measuredcheap', { ttft: 900, latency: 4000, ok: true, n: 3 });
    const e = await execCalled(h, 'fastest');
    assert.strictEqual(e.provider, 'fastpricey', 'at the floor the measured TTFT governs');
    assert.deepStrictEqual(candIds(e), OUR_IDS);
    assert.ok(ours(e).every((c) => c.sparse_evidence === false && c.samples === 3), 'none sparse at n=3');
    const byId = Object.fromEntries(ours(e).map((c) => [c.provider, c]));
    assert.strictEqual(byId.fastpricey.ttft_ms, 100);
    assert.strictEqual(byId.cheaplist.ttft_ms, 200);
    assert.deepStrictEqual(selectedIds(e), ['fastpricey:m-x']);
});

t.test('same alias, evidence off: placement dispatches, no explanation, seeded metrics and incumbents byte-identical', async () => {
    const off = await bootPool({});
    await seedReversed(off);
    // Pre-seed one incumbent row per policy, so the snapshot comparison can catch deletions as well as writes.
    for (const policy of ['cheapest', 'fastest', 'balanced']) {
        await off.db.prepare(`INSERT INTO routing_incumbents (decision_key, provider_key, model_key, challenger_provider, challenger_model, challenger_streak, updated_at)
            VALUES (?, 'cheaplist', 'm-x', 'fastpricey', 'm-x', 1, ?)`).run(`test.frontier|${policy}`, new Date(clock.now()).toISOString());
    }
    const before = await snapshot(off);
    assert.strictEqual(before.metrics.length, 3, 'seeded metrics present for all three deployments: ' + JSON.stringify(before.metrics.map((m) => m.provider_key)));
    assert.strictEqual(before.incumbents.length, 3, 'seeded incumbents present for every policy');
    for (const policy of ['cheapest', 'fastest', 'balanced']) {
        const e = await execCalled(off, policy);
        assert.strictEqual(e.provider, 'cheaplist', `${policy} with evidence off stays on the placed primary (same alias, same seeds)`);
        assert.strictEqual(e.explain.evidence ?? null, null, `${policy}: no evidence explanation is produced while off`);
    }
    const after = await snapshot(off);
    assert.deepStrictEqual(after, before, 'provider_metrics and routing_incumbents are unchanged while the flag is off');
    await off.stop();
});

t.test('stop: every fixture close is attempted and any teardown error fails the suite', async () => {
    const errors = [];
    for (const s of seams) { try { await s.stop ? await s.stop() : await s.close(); } catch (err) { errors.push(err); } }
    assert.deepStrictEqual(errors.map((e) => e.message), [], 'all fixtures closed cleanly');
});

t.run();
