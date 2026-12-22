'use strict';
// Routing value-frontier matrix (item 116), scoped to this entry point only: pool.execute alias
// dispatch (aliasPolicy on the test.frontier alias). Exact dispatch, credential routes and
// planOnly/dryRun ranking are NOT claimed here.
//
// Four deployments. Without measurements every policy dispatches cheaplist (list-cheapest, placed
// primary, first by id); with the reversed seeds each policy flips to its own, distinct winner:
//   cheaplist      list 1, placed primary, TTFT 1000, mostly failing -> measured CPS 1u/0.2 = 5u, nobody's winner
//   measuredcheap  list 2, TTFT 900, always ok                       -> measured CPS 2u, CHEAPEST winner (reverses list price)
//   steady         list 3, TTFT 200, always ok                       -> measured CPS 3u, BALANCED winner
//   fastpricey     list 10, TTFT 100, always ok                      -> FASTEST winner
// The SDK comparator is pairwise: cost per success decides unless the latency advantage
// (weights.latency x TTFT gap / max TTFT) exceeds 0.05. Balanced (0.3 latency weight, max TTFT
// 1000): steady flips measuredcheap ((900-200)/1000 x 0.3 = .21) and cheaplist (.24), and
// fastpricey cannot flip steady ((200-100)/1000 x 0.3 = .03 <= .05, so cost decides 3u < 10u):
// steady beats every other candidate pairwise.
// Every policy trial is isolated: metrics and incumbents cleared, the same seeds written fresh, a
// prompt of its own (no warm-cache carry-over), and a no-measurement control on the same boot that
// must dispatch a different provider, so a trial cannot pass with its evidence gone. Every
// dispatch asserts which fake seam was actually called, and every explanation's whole candidate
// list is asserted (no filtering), so an extra or duplicated row fails. The evidence-off control
// uses the same alias and seeds, pre-seeded incumbent rows, and compares both tables after every
// single call, so a write that a later call undoes is still caught.
const assert = require('assert');
const { boot, request, token, suite, seamServer, fixedClock, trimProviders, ALL } = require('./helpers');
const { createProviderMetrics } = require('../server/providers/metrics');

const t = suite('routing-frontier');
const tok = token('live', ALL);
const clock = fixedClock('2026-11-13T10:00:30.000Z');
const KEYS = ['cheaplist', 'measuredcheap', 'steady', 'fastpricey'];
const POLICIES = ['cheapest', 'fastest', 'balanced'];
let h = null;
let seams = [];
let fakes = {};
let prompts = 0;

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
    // A policy alias ranks every active chat offer in the pool, not only the route's list: the seeded
    // shared provider's catalogue models would sit in the frontier unmeasured. Only the four
    // deployments below are claimed, so shared is trimmed and the candidate list is exactly them.
    await trimProviders(hh, ['local', 'stub', 'whisper']);
    fakes = {};
    for (const key of KEYS) {
        const s = await seamServer(() => ({ text: `${key} answer`, model: 'm-x', usage: { input: 10, output: 5 } }));
        seams.push(s);
        fakes[key] = s;
    }
    const save = h; h = hh;
    for (const key of KEYS) await provider({ key, base_url: fakes[key].url, capabilities: ['chat'] });
    await model('cheaplist', 'm-x', 1);
    await model('measuredcheap', 'm-x', 2);
    await model('steady', 'm-x', 3);
    await model('fastpricey', 'm-x', 10);
    const r = await request(hh.base, 'POST', '/api/v1/routes/test.frontier/versions', { tok, body: { capability: 'chat', primary: { provider: 'cheaplist', model: 'm-x' },
        fallbacks: [{ provider: 'measuredcheap', model: 'm-x' }, { provider: 'steady', model: 'm-x' }, { provider: 'fastpricey', model: 'm-x' }] } });
    assert.strictEqual(r.status, 201, r.text);
    h = save;
    return hh;
}
// Execute and prove which fake seam was called (exactly one, matching the dispatched provider).
// Each call has a prompt of its own, so no warm prompt-prefix (cache affinity) links two calls.
async function execCalled(hh, policy) {
    const beforeCalls = Object.fromEntries(Object.entries(fakes).map(([k, s]) => [k, s.calls]));
    const route = await hh.registry.resolveRoute('test.frontier');
    prompts += 1;
    const e = await hh.pool.execute(route, 'chat', { messages: [{ role: 'user', content: `frontier call ${prompts}` }], timeoutMs: 2000 },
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
// late ok) and is the slowest; the others never fail. Failures carry TTFT observations, so every
// TTFT is measured, not sparse-null.
async function seedReversed(hh) {
    await seed(hh, 'cheaplist', { ttft: 1000, latency: 2500, ok: false, n: 9 });
    await seed(hh, 'cheaplist', { ttft: 1000, latency: 2500, ok: true, n: 1 });
    await seed(hh, 'measuredcheap', { ttft: 900, latency: 4000, ok: true, n: 5 });
    await seed(hh, 'steady', { ttft: 200, latency: 1500, ok: true, n: 5 });
    await seed(hh, 'fastpricey', { ttft: 100, latency: 800, ok: true, n: 5 });
}
// The whole explained candidate list, unfiltered: a row for any other deployment, or a duplicate, fails.
const cands = (e) => e.explain.evidence.candidates;
const candIds = (e) => cands(e).map((c) => `${c.provider}:${c.model}`).sort();
const selectedIds = (e) => cands(e).filter((c) => c.selected).map((c) => `${c.provider}:${c.model}`);
const ALL_IDS = ['cheaplist:m-x', 'fastpricey:m-x', 'measuredcheap:m-x', 'steady:m-x'];
function assertCandidates(e, label) {
    assert.ok(Array.isArray(cands(e)), `${label}: the explanation lists its candidates`);
    assert.deepStrictEqual(candIds(e), ALL_IDS, `${label}: exactly the four route deployments are explained, each once: ${JSON.stringify(cands(e).map((c) => `${c.provider}:${c.model}`))}`);
}
async function clearEvidence(hh) {
    await hh.db.prepare('DELETE FROM provider_metrics').run();
    await hh.db.prepare('DELETE FROM routing_incumbents').run();
}
const snapshot = async (hh) => ({
    metrics: await hh.db.prepare('SELECT * FROM provider_metrics ORDER BY provider_key, model_key').all(),
    incumbents: await hh.db.prepare('SELECT * FROM routing_incumbents ORDER BY decision_key').all(),
});
const cps = (c) => Number(c.cost_per_success_nano_usd.replace(/[^0-9.]/g, ''));
const byProvider = (e) => Object.fromEntries(cands(e).map((c) => [c.provider, c]));

// One isolated policy trial: a no-measurement control, then the reversed seeds, on cleared tables
// each time. The evidence must move the dispatch away from the control's provider.
async function trial(policy) {
    await clearEvidence(h);
    const bare = await execCalled(h, policy);
    assert.strictEqual(bare.provider, 'cheaplist', `${policy} control: without measurements the list-cheapest placed primary dispatches`);
    assertCandidates(bare, `${policy} control`);
    assert.ok(cands(bare).every((c) => c.sparse_evidence === true && c.samples === 0), `${policy} control: every candidate is unmeasured`);
    await clearEvidence(h);
    await seedReversed(h);
    const e = await execCalled(h, policy);
    assert.notStrictEqual(e.provider, bare.provider, `${policy}: the measurements change the dispatched provider`);
    assert.strictEqual(e.explain.evidence.policy, policy);
    assertCandidates(e, policy);
    assert.deepStrictEqual(selectedIds(e), [`${e.provider}:m-x`], `${policy}: exactly the dispatched candidate is selected`);
    assert.strictEqual(e.explain.evidence.affinity, null, `${policy}: no cache affinity decided it`);
    assert.strictEqual(e.explain.evidence.exploration.used, false, `${policy}: no exploration pick decided it`);
    assert.ok(cands(e).every((c) => c.sparse_evidence === false), `${policy}: none sparse at 5+ samples`);
    return e;
}

t.test('boot: evidence on, min samples 3', async () => {
    h = await bootPool({ AI_ROUTING_EVIDENCE: 'true', AI_ROUTING_EVIDENCE_MIN_SAMPLES: '3' });
});

t.test('cheapest: measuredcheap wins — measured cost per success reverses list price (list 2 beats list 1 by never failing)', async () => {
    const e = await trial('cheapest');
    assert.strictEqual(e.provider, 'measuredcheap');
    assert.match(e.explain.evidence.reason, /cost per success/);
    const byId = byProvider(e);
    assert.strictEqual(byId.measuredcheap.measured_success_rate, 1);
    assert.strictEqual(byId.cheaplist.measured_success_rate, 0.2);
    assert.ok(cps(byId.measuredcheap) < cps(byId.cheaplist), `measured CPS reversed vs list price: measuredcheap ${byId.measuredcheap.cost_per_success_nano_usd} < cheaplist ${byId.cheaplist.cost_per_success_nano_usd}`);
    assert.ok(cps(byId.measuredcheap) < cps(byId.steady), 'measuredcheap is also cheaper per success than steady');
});

t.test('fastest: fastpricey wins over the placed primary', async () => {
    const e = await trial('fastest');
    assert.strictEqual(e.provider, 'fastpricey');
    const byId = byProvider(e);
    assert.strictEqual(byId.fastpricey.ttft_ms, 100);
    assert.strictEqual(byId.steady.ttft_ms, 200);
    assert.strictEqual(byId.measuredcheap.ttft_ms, 900);
    assert.strictEqual(byId.cheaplist.ttft_ms, 1000);
});

t.test('balanced: steady is the predetermined winner, distinct from cheapest, fastest and placement', async () => {
    const e = await trial('balanced');
    assert.strictEqual(e.explain.evidence.objective, 'balanced');
    assert.strictEqual(e.provider, 'steady', 'balanced pairwise: steady flips measuredcheap and cheaplist on latency, and fastpricey cannot flip steady back (gap .03 <= .05)');
    const byId = byProvider(e);
    assert.strictEqual(byId.steady.ttft_ms, 200);
    assert.ok(cps(byId.steady) < cps(byId.fastpricey) && cps(byId.measuredcheap) < cps(byId.steady), 'steady sits between the cost and latency winners');
});

t.test('sparse, zero samples: all four marked sparse, placement (primary) dispatches', async () => {
    await clearEvidence(h);
    const e = await execCalled(h, 'cheapest');
    assert.strictEqual(e.provider, 'cheaplist', 'with no measured samples the placed primary governs');
    assertCandidates(e, 'n=0');
    assert.ok(cands(e).every((c) => c.sparse_evidence === true && c.samples === 0), 'every candidate sparse at n=0');
    assert.deepStrictEqual(selectedIds(e), ['cheaplist:m-x']);
});

t.test('sparse, below threshold (2 < 3): TTFT untrusted, placement dispatches', async () => {
    await clearEvidence(h);
    await seed(h, 'fastpricey', { ttft: 100, latency: 800, ok: true, n: 2 });
    await seed(h, 'cheaplist', { ttft: 200, latency: 2500, ok: true, n: 2 });
    await seed(h, 'steady', { ttft: 500, latency: 1500, ok: true, n: 2 });
    await seed(h, 'measuredcheap', { ttft: 900, latency: 4000, ok: true, n: 2 });
    const e = await execCalled(h, 'fastest');
    assert.strictEqual(e.provider, 'cheaplist', 'below the sample floor the fast measured TTFT is not trusted');
    assertCandidates(e, 'n=2');
    assert.ok(cands(e).every((c) => c.sparse_evidence === true && c.samples === 2), 'all sparse at n=2');
    assert.ok(cands(e).every((c) => c.ttft_ms == null), 'no measured TTFT is exposed below the floor');
    assert.deepStrictEqual(selectedIds(e), ['cheaplist:m-x']);
});

t.test('at threshold (3 = 3): evidence trusted, fastest measured TTFT dispatches', async () => {
    await clearEvidence(h);
    await seed(h, 'fastpricey', { ttft: 100, latency: 800, ok: true, n: 3 });
    await seed(h, 'cheaplist', { ttft: 200, latency: 2500, ok: true, n: 3 });
    await seed(h, 'steady', { ttft: 500, latency: 1500, ok: true, n: 3 });
    await seed(h, 'measuredcheap', { ttft: 900, latency: 4000, ok: true, n: 3 });
    const e = await execCalled(h, 'fastest');
    assert.strictEqual(e.provider, 'fastpricey', 'at the floor the measured TTFT governs');
    assertCandidates(e, 'n=3');
    assert.ok(cands(e).every((c) => c.sparse_evidence === false && c.samples === 3), 'none sparse at n=3');
    const byId = byProvider(e);
    assert.strictEqual(byId.fastpricey.ttft_ms, 100);
    assert.strictEqual(byId.cheaplist.ttft_ms, 200);
    assert.deepStrictEqual(selectedIds(e), ['fastpricey:m-x']);
});

t.test('same alias, evidence off: placement dispatches, no explanation, metrics and incumbents unchanged after every call', async () => {
    const off = await bootPool({});
    await seedReversed(off);
    // Pre-seed one incumbent row per policy, so the snapshot comparison can catch deletions as well as writes.
    for (const policy of POLICIES) {
        await off.db.prepare(`INSERT INTO routing_incumbents (decision_key, provider_key, model_key, challenger_provider, challenger_model, challenger_streak, updated_at)
            VALUES (?, 'cheaplist', 'm-x', 'fastpricey', 'm-x', 1, ?)`).run(`test.frontier|${policy}`, new Date(clock.now()).toISOString());
    }
    const before = await snapshot(off);
    assert.deepStrictEqual(before.metrics.map((m) => m.provider_key), ['cheaplist', 'fastpricey', 'measuredcheap', 'steady'], 'seeded metrics present for all four deployments');
    assert.deepStrictEqual(before.incumbents.map((r) => r.decision_key), POLICIES.map((p) => `test.frontier|${p}`).sort(), 'seeded incumbents present for every policy');
    // Compared after each call, not once at the end: a write that a later call undoes still fails here.
    for (const policy of [...POLICIES, null]) {
        const e = await execCalled(off, policy);
        const label = policy || '(no policy)';
        assert.strictEqual(e.provider, 'cheaplist', `${label} with evidence off stays on the placed primary (same alias, same seeds)`);
        assert.strictEqual(e.explain.evidence ?? null, null, `${label}: no evidence explanation is produced while off`);
        assert.deepStrictEqual(await snapshot(off), before, `${label}: provider_metrics and routing_incumbents are unchanged by this flag-off call`);
    }
    await off.stop();
});

t.test('stop: every fixture close is attempted and any teardown error fails the suite', async () => {
    const errors = [];
    for (const s of seams) { try { await s.stop ? await s.stop() : await s.close(); } catch (err) { errors.push(err); } }
    assert.deepStrictEqual(errors.map((e) => e.message), [], 'all fixtures closed cleanly');
});

t.run();
