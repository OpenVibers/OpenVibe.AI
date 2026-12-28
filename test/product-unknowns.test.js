'use strict';
// Deals and Coupons keep an unknown unknown (plan 85, server/workflows/product-unknowns.js): a fake model behind the
// HTTP seam answers deals.enrich_deal and coupons.extract_coupon the way a careless model might, and the run that
// OpenVibe.Deals or OpenVibe.Coupons gets back through POST /api/v1/runs carries no price, code or expiry that no
// given source backs, says so in gaps, and still names its workflow version, model and cost. A caller without the
// capability or the namespace is refused before any model call.
const assert = require('assert');
const { boot, request, seamServer, suite, token } = require('./helpers');

const t = suite('product-unknowns');
const DEALS = token('deals', ['ai.run.create', 'ai.run.read'], { ns: ['deals.*'] });
const COUPONS = token('coupons', ['ai.run.create', 'ai.run.read'], { ns: ['coupons.*'] });
const SRC = (n) => Array.from({ length: n }, (_, i) => ({ source_type: 'merchant.page', source_id: `p${i}`, title: `Page ${i}`, url: `https://shop.example/${i}`, content: `Widget page ${i}.` }));
const dealAnswer = (price) => ({
    title: 'Widget 50% off', product: { name: 'Widget', brand: null, model: null }, category: 'tools', price,
    shipping: null, condition: 'new', availability: 'unknown', summary: 'A widget.', citations: [0], gaps: [],
});

let seam = null;
let answer = null;
let h = null;

async function run(tok, workflow, input, status = 'succeeded') {
    const r = await request(h.base, 'POST', '/api/v1/runs?wait=10000', { tok, body: { workflow, input } });
    assert.strictEqual(r.status, 201, r.text.slice(0, 300));
    assert.strictEqual(r.body.run.status, status, JSON.stringify(r.body.run.error));
    return r.body.run;
}

t.test('boot with a fake model as the only JSON provider', async () => {
    seam = await seamServer(async () => ({ json: answer }));
    h = await boot({ env: { AI_HTTP_SEAM_URL: seam.url, AI_USER_MODULES: 'off', AI_FREE_PROVIDERS: 'http-seam', AI_FREE_DAILY_TOKENS: '100000' } });
    await h.registry.upsertProvider({ key: 'http-seam', capabilities: ['chat', 'generate', 'json'], default_model: 'deals-fake', billing_profile: 'free', provider_access: 'OWN_DEPLOYMENT' }, { actor: 'test' });
    await h.registry.upsertModel({ provider_key: 'http-seam', model_key: 'deals-fake', type: 'chat', status: 'active', supports: { json: true }, cost: { in_per_mtok: 0, out_per_mtok: 0, cached_per_mtok: 0 } }, { actor: 'test' });
    await h.registry.upsertProvider({ key: 'stub', status: 'disabled' }, { actor: 'test' });
});

t.test('Deals: a price no source is cited for comes back empty, with the reason in gaps', async () => {
    answer = dealAnswer({ amount: 19.99, currency: 'USD', observed_at: '2026-12-20', citations: [] });
    const r = await run(DEALS, 'deals.enrich_deal', { offer: { title: 'Widget 50% off', merchant: 'Shop' }, sources: SRC(1) });
    assert.strictEqual(seam.calls, 1, 'the real model answered');
    assert.strictEqual(r.synthetic, false);
    assert.deepStrictEqual(r.output.price, { amount: null, currency: null, observed_at: null, citations: [] });
    assert.ok(r.output.gaps.includes('No cited source states the price, so it is left empty.'), JSON.stringify(r.output.gaps));
    assert.ok(r.grounding.gaps.includes('No cited source states the price, so it is left empty.'), 'the run grounding says so too');
    // The evidence a caller keeps beside the draft: which workflow version and model, and what it cost.
    assert.strictEqual(r.provenance.workflow, 'deals.enrich_deal');
    assert.ok(Number.isInteger(r.provenance.workflow_version));
    assert.strictEqual(r.provenance.model, 'deals-fake');
    assert.strictEqual(typeof r.usage.cost_usd, 'number');

    // The same request again: the private cache answers with the checked draft, and the model is not asked twice.
    const again = await run(DEALS, 'deals.enrich_deal', { offer: { title: 'Widget 50% off', merchant: 'Shop' }, sources: SRC(1) }, 'cached');
    assert.strictEqual(seam.calls, 1, 'no second model call');
    assert.strictEqual(again.provenance.cached_from, r.id);
    assert.deepStrictEqual(again.output.price, r.output.price);
});

t.test('Deals: a citation outside the given sources does not count; a cited price without a time says its age is unknown', async () => {
    answer = dealAnswer({ amount: 19.99, currency: 'USD', observed_at: '2026-12-20', citations: [3] });
    let r = await run(DEALS, 'deals.enrich_deal', { offer: { title: 'Widget A' }, sources: SRC(1) });
    assert.strictEqual(r.output.price.amount, null, 'source 3 was never given');

    answer = dealAnswer({ amount: 19.99, currency: 'USD', observed_at: null, citations: [0] });
    r = await run(DEALS, 'deals.enrich_deal', { offer: { title: 'Widget B' }, sources: SRC(1) });
    assert.deepStrictEqual(r.output.price, { amount: 19.99, currency: 'USD', observed_at: null, citations: [0] });
    assert.ok(r.output.gaps.includes('The sources do not say when the price was seen, so how old it is is unknown.'));
});

t.test('Coupons: an uncited code is left out and an expiry that is not a stated date is unknown', async () => {
    answer = {
        coupons: [
            { code: 'SAVE10', description: '10% off', restrictions: ['orders over $50'], expires_at: '2026-12-31', expiry_known: true, min_spend: '$50', citations: [0] },
            { code: 'MADEUP', description: 'free shipping', restrictions: [], expires_at: null, expiry_known: false, min_spend: null, citations: [] },
            { code: 'SOON', description: '5% off', restrictions: [], expires_at: 'end of the month', expiry_known: true, min_spend: null, citations: [1] },
            { code: 'MAYBE', description: '15% off', restrictions: [], expires_at: '2027-01-15', expiry_known: false, min_spend: null, citations: [1] },
        ],
        citations: [0, 1], gaps: [],
    };
    const r = await run(COUPONS, 'coupons.extract_coupon', { merchant: { name: 'Shop', domain: 'shop.example' }, sources: SRC(2) });
    assert.deepStrictEqual(r.output.coupons.map((c) => c.code), ['SAVE10', 'SOON', 'MAYBE'], 'MADEUP has no source');
    assert.deepStrictEqual([r.output.coupons[0].expires_at, r.output.coupons[0].expiry_known], ['2026-12-31', true], 'a stated, cited date stays');
    assert.deepStrictEqual([r.output.coupons[1].expires_at, r.output.coupons[1].expiry_known], [null, false], 'not a date');
    assert.deepStrictEqual([r.output.coupons[2].expires_at, r.output.coupons[2].expiry_known], [null, false], 'the answer itself says the expiry is not known');
    assert.ok(r.output.gaps.includes('A code no cited source states was left out.'), JSON.stringify(r.output.gaps));
    assert.ok(r.output.gaps.includes('The expiry of SOON is not a stated date, so it is unknown.'));
    assert.ok(!JSON.stringify(r.output).includes('MADEUP'), 'the left-out code is not repeated anywhere');
});

t.test('only an ISO date is a stated expiry or observation time; "12/31", "Expires 5" or 2026-02-30 is not', async () => {
    const coupon = (code, expires_at) => ({ code, description: 'off', restrictions: [], expires_at, expiry_known: true, min_spend: null, citations: [0] });
    answer = { coupons: [coupon('A1', '12/31'), coupon('A2', 'Expires 5'), coupon('A3', '2026-02-30'), coupon('A4', '1'), coupon('A5', '2026-12-31T23:59:00Z')], citations: [0], gaps: [] };
    let r = await run(COUPONS, 'coupons.extract_coupon', { merchant: { name: 'Shop D' }, sources: SRC(1) });
    // V8 reads the first, second and fourth as days of 2001 and the third as March 2: Coupons would show them as known.
    assert.deepStrictEqual(r.output.coupons.map((c) => [c.code, c.expires_at, c.expiry_known]),
        [['A1', null, false], ['A2', null, false], ['A3', null, false], ['A4', null, false], ['A5', '2026-12-31T23:59:00Z', true]]);
    assert.ok(r.output.gaps.includes('The expiry of A2 is not a stated date, so it is unknown.'), JSON.stringify(r.output.gaps));

    answer = dealAnswer({ amount: 19.99, currency: 'USD', observed_at: 'recently', citations: [0] });
    r = await run(DEALS, 'deals.enrich_deal', { offer: { title: 'Widget D' }, sources: SRC(1) });
    assert.deepStrictEqual(r.output.price, { amount: 19.99, currency: 'USD', observed_at: null, citations: [0] }, '"recently" is not a time');
    assert.ok(r.output.gaps.includes('The sources do not say when the price was seen, so how old it is is unknown.'), JSON.stringify(r.output.gaps));
});

t.test('an answer that already fills every gap does not push out why its price was removed', async () => {
    answer = { ...dealAnswer({ amount: 5, currency: 'USD', observed_at: '2026-12-20', citations: [] }), gaps: Array.from({ length: 20 }, (_, i) => `model gap ${i}`) };
    const r = await run(DEALS, 'deals.enrich_deal', { offer: { title: 'Widget E' }, sources: SRC(1) });
    assert.strictEqual(r.output.price.amount, null);
    assert.strictEqual(r.output.gaps.length, 20);
    assert.ok(r.output.gaps.includes('No cited source states the price, so it is left empty.'), JSON.stringify(r.output.gaps));
});

t.test('a version whose step does not name the check (pinned, queued before, or admin-edited) is checked too, and its cache is not served', async () => {
    const active = await h.registry.activeWorkflow('deals.enrich_deal');
    // The step as the previous release seeded it, before it named the hook; an admin edit looks the same.
    const old = await h.registry.createWorkflowVersion('deals.enrich_deal', { steps: active.steps.map(({ postprocess, ...s }) => s) }, { actor: 'admin' });
    assert.ok(!old.steps.some((s) => s.postprocess));
    const uncited = dealAnswer({ amount: 9.99, currency: 'USD', observed_at: '2026-12-20', citations: [] });
    answer = uncited;
    const body = { workflow: 'deals.enrich_deal', version: old.version, input: { offer: { title: 'Widget F' }, sources: SRC(1) } };
    let r = await request(h.base, 'POST', '/api/v1/runs?wait=10000', { tok: DEALS, body });
    assert.strictEqual(r.body.run.status, 'succeeded', JSON.stringify(r.body.run.error));
    assert.strictEqual(r.body.run.provenance.workflow_version, old.version);
    assert.deepStrictEqual(r.body.run.output.price, { amount: null, currency: null, observed_at: null, citations: [] }, 'the pinned version is checked too');
    assert.ok(r.body.run.output.gaps.includes('No cited source states the price, so it is left empty.'));

    // An unchecked draft the previous release cached for this version and input is never served.
    const row = await h.db.prepare('SELECT input_hash, template_version, route_key, route_version FROM runs WHERE id = ?').get(r.body.run.id);
    const { scope } = await h.db.prepare("SELECT scope FROM cache_entries WHERE workflow_key = 'deals.enrich_deal' LIMIT 1").get();
    const entry = { scope, workflowKey: 'deals.enrich_deal', workflowVersion: old.version, templateVersion: row.template_version, routeKey: row.route_key, routeVersion: row.route_version, inputHash: row.input_hash };
    await h.cache.put({ ...entry, key: h.cache.keyFor(entry), privacy: 'private', model: 'deals-fake', output: uncited, runId: r.body.run.id, ttlSec: 3600 });
    const calls = seam.calls;
    r = await request(h.base, 'POST', '/api/v1/runs?wait=10000', { tok: DEALS, body });
    assert.strictEqual(r.body.run.status, 'succeeded', 'not answered from the cache');
    assert.strictEqual(seam.calls, calls + 1);
    assert.strictEqual(r.body.run.output.price.amount, null);
    await h.registry.setStatus('workflow', 'deals.enrich_deal', old.version, 'archived', { actor: 'test' });
});

t.test('a malformed answer still fails; it never reads as "no price" or "no coupons"', async () => {
    answer = { title: 'Widget', summary: 'A widget.', citations: [0], gaps: [] };
    let r = await request(h.base, 'POST', '/api/v1/runs?wait=10000', { tok: DEALS, body: { workflow: 'deals.enrich_deal', input: { offer: { title: 'Widget C' }, sources: SRC(1) } } });
    assert.strictEqual(r.body.run.status, 'failed', JSON.stringify(r.body.run.output));
    answer = { citations: [0], gaps: [] };
    r = await request(h.base, 'POST', '/api/v1/runs?wait=10000', { tok: COUPONS, body: { workflow: 'coupons.extract_coupon', input: { merchant: { name: 'Shop C' }, sources: SRC(1) } } });
    assert.strictEqual(r.body.run.status, 'failed', JSON.stringify(r.body.run.output));
});

t.test('refused before any model call: no capability, or another product\'s namespace', async () => {
    const before = seam.calls;
    const input = { offer: { title: 'Widget' }, sources: SRC(1) };
    let r = await request(h.base, 'POST', '/api/v1/runs', { tok: token('deals', ['ai.run.read'], { ns: ['deals.*'] }), body: { workflow: 'deals.enrich_deal', input } });
    assert.strictEqual(r.status, 403, r.text);
    r = await request(h.base, 'POST', '/api/v1/runs', { tok: COUPONS, body: { workflow: 'deals.enrich_deal', input } });
    assert.strictEqual(r.status, 403, r.text);
    assert.strictEqual(seam.calls, before, 'no model was called');
});

t.test('shutdown', async () => { await h.stop(); await seam.close(); });
t.run();
