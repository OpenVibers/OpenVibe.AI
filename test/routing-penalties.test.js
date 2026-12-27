'use strict';
// Universal penalties + matched quality-effort curves (plan item 124).
// offerPenalty: truncation grows with context overage, quantization by declared level, unknowns unpenalized.
// Evidence prepare: measured p_success is scaled once (never twice) and the prior path scales in choose.
// Curves: a point exists only where Bench fidelity AND 30-day receipts both measured.
const assert = require('assert');
const { suite, silent, boot, request, token, trimProviders, ALL } = require('./helpers');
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

t.test('the pool\'s own offer resolver reads the price book\'s metadata.quantization: a declared Q4 offer loses the equal-price tie', async () => {
    // The real resolver (server/providers/index.js), not a mock: the price book writes metadata.quantization
    // (server/pricebook/propose.js). "aq4" sorts first, so without the penalty it would win the tie.
    const h = await boot({ env: { AI_STUB_FALLBACK: 'false' } });
    try {
        await trimProviders(h, ['stub']);
        const tok = token('live', ALL);
        for (const key of ['aq4', 'plain']) {
            const r = await request(h.base, 'POST', '/api/v1/providers', { tok, body: { key, kind: 'http', auth_mode: 'none', base_url: 'http://127.0.0.1:9', timeout_ms: 1000, capabilities: ['chat'] } });
            assert.strictEqual(r.status, 201, r.text);
        }
        await h.registry.upsertModel({ provider_key: 'aq4', model_key: 'm-x', type: 'chat', status: 'active', context_window: 100000, cost: { in_per_mtok: 1, out_per_mtok: 2 }, supports: {}, metadata: { catalog: 'pricebook-proposal', quantization: 'Q4_K_M' } });
        await h.registry.upsertModel({ provider_key: 'plain', model_key: 'm-x', type: 'chat', status: 'active', context_window: 100000, cost: { in_per_mtok: 1, out_per_mtok: 2 }, supports: {}, metadata: {} });
        const offer = await h.pool.routingEvidence.prepare({ provider: 'aq4', model: 'm-x' }, { promptTokens: 10, outputTokens: 10 });
        assert.ok(offer, 'the aq4 offer resolves');
        assert.strictEqual(offer.quant, 'Q4_K_M', 'the declared quantization reaches the offer');
        assert.strictEqual(offer.penalty.quant, 0.92, `declared Q4 is penalized: ${JSON.stringify(offer.penalty)}`);
        const decision = await h.pool.routingEvidence.choose({
            list: [{ provider: 'aq4', model: 'm-x' }, { provider: 'plain', model: 'm-x' }],
            policy: 'cheapest', ctx: {}, req: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 100 }, dryRun: true,
        });
        const byProvider = new Map(decision.view.candidates.map((c) => [c.provider, c]));
        assert.strictEqual(byProvider.get('aq4').penalty.quant, 0.92);
        assert.strictEqual(byProvider.get('plain').penalty.multiplier, 1);
        assert.strictEqual(decision.view.chosen, 'plain:m-x', `the unquantized equal-price offer wins: ${decision.view.chosen}`);
    } finally { await h.stop(); }
});

t.test('tool schemas count toward the prompt: a short message with a 32,000-character schema is truncated on a 4,096 window', async () => {
    const retail = { input_nano_usd_per_m: '1000000', cached_read_nano_usd_per_m: '1000000', cache_write_nano_usd_per_m: '0', output_nano_usd_per_m: '2000000', per_request_nano_usd: '0' };
    const offers = new Map([['small', { id: 'small:m', provider: 'small', model: 'm', exactId: null, free: false, retail, cards: null, quant: null, contextWindow: 4096 }]]);
    const ev = createRoutingEvidence({
        db: tdb.db, clock: { now: () => Date.parse('2026-11-04T00:00:00Z') }, log: silent,
        config: { routingEvidence: { enabled: true, minSamples: 20, prior: 0.9, successFloor: 0.1 }, placement: {} },
        resolveOffer: async (c) => offers.get(c.provider) || null,
    });
    const schema = [{ type: 'function', function: { name: 'big', description: 'x'.repeat(32000), parameters: { type: 'object', properties: {} } } }];
    // The two shapes server/workflows/engine.js forwards: OpenAI's req.openai.tools and the Messages API's req.tools.
    for (const req of [
        { openai: { messages: [{ role: 'user', content: 'hi' }], tools: schema }, maxTokens: 100 },
        { messages: [{ role: 'user', content: 'hi' }], tools: [{ name: 'big', description: 'x'.repeat(32000), input_schema: { type: 'object' } }], maxTokens: 100 },
    ]) {
        const decision = await ev.choose({ list: [{ provider: 'small', model: 'm' }], policy: 'cheapest', ctx: {}, req, dryRun: true });
        assert.ok(decision.view.prompt_tokens >= 8000, `the schema is counted: prompt_tokens=${decision.view.prompt_tokens}`);
        const small = decision.view.candidates.find((c) => c.provider === 'small');
        assert.ok(small.penalty.truncation < 1 && small.penalty.overage_ratio > 1.9, `the 4,096 window is penalized: ${JSON.stringify(small.penalty)}`);
    }
});

t.test('curves join each fidelity pair to its own catalog offer: no other provider\'s receipts, mixed case kept', async () => {
    await tdb.db.prepare('DELETE FROM ai_receipts').run();
    await tdb.db.prepare("DELETE FROM runs WHERE id LIKE 'run_curve_%'").run();
    const now = Date.parse('2026-11-04T00:00:00Z');
    let i = 0;
    async function receipts(provider, model, effort, count) {
        for (let k = 0; k < count; k++) {
            const id = `run_curve_${i++}`;
            await tdb.db.prepare(`INSERT INTO runs (id, workflow_key, workflow_version, status, requester_type, requester_id, input, input_hash, synthetic, created_at)
                VALUES (?, 'ai.generate', 1, 'succeeded', 'service', 'live', '{}', 'h', 0, ?)`).run(id, new Date(now - 3600000).toISOString());
            await tdb.db.prepare('INSERT INTO ai_receipts (id, run_id, body, created_at) VALUES (?, ?, ?::jsonb, ?)').run(`rcpt_${id}`, id,
                JSON.stringify({ offer: { provider, model }, effort_applied: effort, usage: { tokens_in: 1000, tokens_out: 100 } }), new Date(now - 3600000).toISOString());
        }
    }
    // provB's receipts on the same model: the catalog slug is "prova/m1", the very string the old join matched.
    await receipts('provb', 'm1', 'high', 20);
    // A mixed-case endpoint with enough receipts at medium: its fidelity key is lowercased.
    await receipts('MixCo', 'Llama-X', 'medium', 20);
    const fidelity = { async read() { return new Map([['prova\0m1', { score: 0.81, n: 120 }], ['mixco\0llama-x', { score: 0.7, n: 50 }]]); } };
    const price = { in: 1, out: 2, cached: 1 };
    const catalog = { async models() { return { models: [
        { slug: 'prova/m1', canonical: 'prova/m1', offers: [{ provider: 'prova', model: 'm1', price }, { provider: 'provb', model: 'm1', price }] },
        // The slug names the model's maker, not the serving provider: only the offer itself names MixCo.
        { slug: 'meta/llama-x', canonical: 'Meta/Llama-X', offers: [{ provider: 'MixCo', model: 'Llama-X', price }] },
    ] }; } };
    const analytics = createAnalytics({ db: tdb.db, catalog, clock: { now: () => now }, fidelity });
    const out = await analytics.curves();
    assert.deepStrictEqual(out.points.map((p) => [p.provider, p.model, p.effort, p.receipts_n]), [['mixco', 'llama-x', 'medium', 20]],
        `only the mixed-case endpoint's own receipts make a point: ${JSON.stringify(out.points)}`);
    assert.strictEqual(out.points[0].quality_score, 0.7);
    assert.strictEqual(out.points[0].cost_low_usd, 0.0012, '(1000 x 1 + 100 x 2) / 1e6');
    assert.strictEqual(out.basis.unmatched_points, 7, 'prova has no receipts of its own (4) and mixco has none at low/high/max (3)');
    await tdb.db.prepare('DELETE FROM ai_receipts').run();
    await tdb.db.prepare("DELETE FROM runs WHERE id LIKE 'run_curve_%'").run();
});

t.test('stop', async () => { await tdb.close(); });
t.run();
