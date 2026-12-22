'use strict';
// Universal penalties + matched quality-effort curves (plan item 124).
// offerPenalty: truncation grows with context overage, quantization by declared level, unknowns unpenalized.
// Evidence prepare: measured p_success is scaled once (never twice) and the prior path scales in choose.
// Curves: a point exists only where Bench fidelity AND 30-day receipts both measured.
const assert = require('assert');
const { suite, silent } = require('./helpers');
const { testDb } = require('./db');
const { offerPenalty, quantFactorOf } = require('../server/providers/penalties');
const { createRoutingEvidence, combineEvidence } = require('../server/providers/evidence');
const { createAnalytics } = require('../server/effort/analytics');

const t = suite('routing-penalties');
let tdb;

t.test('a migrated database', async () => { tdb = await testDb(); });

t.test('quantization factors: q4-class discounted, q8 lightly, methods and unknowns untouched', async () => {
    assert.strictEqual(quantFactorOf('q4_k_m'), 0.92);
    assert.strictEqual(quantFactorOf('Q5_K_S'), 0.95);
    assert.strictEqual(quantFactorOf('q8_0'), 0.98);
    assert.strictEqual(quantFactorOf('awq-int4'), 1, 'AWQ is a method, not a q-level fact');
    assert.strictEqual(quantFactorOf('gptq'), 1);
    assert.strictEqual(quantFactorOf(null), 1);
    assert.strictEqual(quantFactorOf('fp16'), 1);
});

t.test('truncation penalty grows with overage and is bounded', async () => {
    const inside = offerPenalty({ promptTokens: 1000, outputTokens: 500, contextWindow: 8192, quant: null });
    assert.strictEqual(inside.multiplier, 1);
    const slight = offerPenalty({ promptTokens: 8000, outputTokens: 1000, contextWindow: 8192, quant: null });
    assert.ok(slight.overageRatio > 1 && slight.truncation < 1 && slight.truncation > 0.9, JSON.stringify(slight));
    const twice = offerPenalty({ promptTokens: 15000, outputTokens: 1000, contextWindow: 8192, quant: null });
    assert.ok(Math.abs(twice.truncation - 0.75) < 0.02, `2x overage ~0.75: ${twice.truncation}`);
    const huge = offerPenalty({ promptTokens: 500000, outputTokens: 1000, contextWindow: 8192, quant: 'q4' });
    assert.strictEqual(huge.truncation, 0.5, 'cut is capped at 50%');
    assert.strictEqual(huge.multiplier, 0.5 * 0.92);
    const unknownWindow = offerPenalty({ promptTokens: 999999, outputTokens: 1, contextWindow: null, quant: null });
    assert.strictEqual(unknownWindow.multiplier, 1, 'no known window, no invented penalty');
});

t.test('evidence prepare scales measured p_success exactly once; choose does not scale it again', async () => {
    await tdb.db.prepare('DELETE FROM provider_metrics').run();
    const retail = { input_nano_usd_per_m: '1000000', cached_read_nano_usd_per_m: '1000000', cache_write_nano_usd_per_m: '0', output_nano_usd_per_m: '2000000', per_request_nano_usd: '0' };
    const offer = (id, extra) => ({ id: `${id}:m`, provider: id, model: 'm', exactId: null, free: false, retail, cards: null, ...extra });
    const offers = new Map([
        ['full', offer('full', { quant: 'q8_0', contextWindow: 100000 })],
        ['small-q4', offer('small-q4', { quant: 'q4_k_m', contextWindow: 4096 })],
    ]);
    const ev = createRoutingEvidence({
        db: tdb.db, clock: { now: () => Date.parse('2026-11-04T00:00:00Z') }, log: silent,
        config: { routingEvidence: { enabled: true, alpha: 0.5, minSamples: 2, prior: 0.9, successFloor: 0.1 }, placement: {} },
        resolveOffer: async (c) => offers.get(c.provider) || null,
    });
    // Seed measured evidence: both succeed 90% over 3 samples.
    for (const id of ['full', 'small-q4']) {
        for (let i = 0; i < 3; i++) await ev.record({ provider: id, model: 'm', ok: true, inputTokens: 1000, cachedTokens: 0, outputTokens: 500, latencyMs: 1000 });
    }
    const decision = await ev.choose({
        list: [{ provider: 'full', model: 'm' }, { provider: 'small-q4', model: 'm' }],
        // ~8000 prompt tokens (chars/4) + 6000 wanted output: over small-q4's 4096 window, inside full's.
        policy: 'cheapest', ctx: {}, req: { messages: [{ role: 'user', content: 'x'.repeat(32000) }], maxTokens: 6000 },
        dryRun: true,
    }).catch((err) => ({ error: err }));
    assert.ok(decision && !decision.error, decision && decision.error && decision.error.stack);
    const view = decision.view || decision;
    const cands = view.candidates || [];
    const byProvider = new Map(cands.map((c) => [c.provider, c]));
    const full = byProvider.get('full');
    const small = byProvider.get('small-q4');
    assert.ok(full && small, JSON.stringify(cands.map((c) => c.provider)));
    assert.ok(small.penalty && small.penalty.multiplier < 0.8, `small-q4 penalized: ${JSON.stringify(small.penalty)}`);
    assert.ok(full.penalty && full.penalty.multiplier > 0.95, `q8 full-context barely penalized: ${JSON.stringify(full.penalty)}`);
    // 0.9 measured * penalty once — not squared: p_success in the view is the planner's (may equal measured penalized).
    assert.ok(small.p_success < full.p_success, `penalized candidate scores lower (${small.p_success} < ${full.p_success})`);
    assert.ok(Math.abs(small.p_success - small.measured_success_rate * small.penalty.multiplier) < 1e-5, `measured p_success scaled by penalty once (${small.p_success} vs ${small.measured_success_rate} * ${small.penalty.multiplier})`);
    assert.strictEqual(view.chosen, 'full:m', `the unpenalized identical-price candidate wins: chosen=${view.chosen}`);
});

t.test('sparse offers apply the penalty in the authoritative planner ranking below minSamples', async () => {
    await tdb.db.prepare('DELETE FROM provider_metrics').run();
    const retail = { input_nano_usd_per_m: '1000000', cached_read_nano_usd_per_m: '1000000', cache_write_nano_usd_per_m: '0', output_nano_usd_per_m: '2000000', per_request_nano_usd: '0' };
    const offer = (id, extra) => ({ id: `${id}:m`, provider: id, model: 'm', exactId: null, free: false, retail, cards: null, ...extra });
    const offers = new Map([
        ['penalized', offer('penalized', { quant: 'q4_k_m', contextWindow: 100000 })],
        ['plain', offer('plain', { quant: null, contextWindow: 100000 })],
    ]);
    const ev = createRoutingEvidence({
        db: tdb.db, clock: { now: () => Date.parse('2026-11-04T00:00:00Z') }, log: silent,
        config: { routingEvidence: { enabled: true, alpha: 0.5, minSamples: 20, prior: 0.9, successFloor: 0.1 }, placement: {} },
        resolveOffer: async (c) => offers.get(c.provider) || null,
    });
    const decision = await ev.choose({
        list: [{ provider: 'penalized', model: 'm' }, { provider: 'plain', model: 'm' }],
        policy: 'cheapest', ctx: {}, req: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 100 }, dryRun: true,
    }).catch((err) => ({ error: err }));
    assert.ok(decision && !decision.error, decision && decision.error && decision.error.stack);
    const view = decision.view || decision;
    const byProvider = new Map(view.candidates.map((c) => [c.provider, c]));
    const pen = byProvider.get('penalized');
    const plain = byProvider.get('plain');
    assert.ok(pen && plain);
    assert.strictEqual(pen.sparse_evidence, true, 'below minSamples stays sparse');
    assert.ok(Math.abs(pen.p_success - 0.9 * pen.penalty.multiplier) < 1e-6, `penalized sparse prior (${pen.p_success} vs ${pen.penalty.multiplier})`);
    assert.ok(Math.abs(plain.p_success - 0.9) < 1e-6, `unpenalized sparse prior (${plain.p_success})`);
    assert.strictEqual(view.chosen, 'plain:m', `penalty flips the otherwise tied authoritative choice, got ${view.chosen}`);
});

t.test('matched curves join fidelity to receipt-backed costs and count the unmatched', async () => {
    const fidelity = {
        async read() {
            return new Map([
                ['prov\0model-a', { score: 0.81, n: 120 }],
                ['prov\0model-b', { score: 0.77, n: 40 }],
            ]);
        },
    };
    const catalog = { async models() { return { models: [] }; } };
    const analytics = createAnalytics({ db: tdb.db, catalog, clock: { now: () => Date.parse('2026-11-04T00:00:00Z') }, fidelity });
    const out = await analytics.curves();
    assert.strictEqual(out.basis.fidelity_models, 2);
    assert.strictEqual(out.basis.models_considered, 2);
    assert.strictEqual(out.points.length, 0, 'no receipts in this database: no invented points');
    assert.strictEqual(out.basis.unmatched_points, 8, 'both models x four efforts counted unmatched');
});

t.test('stop', async () => { await tdb.close(); });
t.run();
