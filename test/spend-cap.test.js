'use strict';
// What one model call may cost is a hard limit over every offer it tries, and what a failed attempt cost is counted
// (12-21, the review of /v1/find: "admits model calls on fixed estimates with no hard cap, and a failed call charges
// nothing"). The real pool and the real model caller, over a fake provider that answers what the test says.
const assert = require('assert');
const { boot, suite, seamServer } = require('./helpers');
const { createLlm } = require('../server/deep-dive/llm');
const { createSpendCap, bothRoutes, tokensAtMost } = require('../server/providers/spend-cap');
const { buildBody, buildCompleteBody } = require('../server/providers/openai');

const t = suite('spend-cap');
const SCHEMA = { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } };
const said = (content, usage = {}) => ({ model: 'm', choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100, ...usage } });
const near = (a, b, why) => assert.ok(Math.abs(a - b) < 1e-9, `${why || ''} ${a} is not ${b}`);
let h, dear, cheap, llm, say = {}, asked = [];

t.test('the arithmetic: the output is cut to what the money buys, and an offer that could write under half of it is skipped', async () => {
    const meta = { paid: true, maxTokens: 1000, retail: { input_nano_usd_per_m: '1000000000', output_nano_usd_per_m: '10000000000' } };   // $1 and $10 a million
    const cap = (usd, inputTokens = 1000) => createSpendCap(usd, { inputTokens });
    assert.deepStrictEqual(await cap(1).onRoute({}, meta), { maxTokens: 1000, hard: true }, 'enough for all of it, and not one token more');
    assert.deepStrictEqual(await cap(0.009).onRoute({}, meta), { maxTokens: 800, hard: true }, '$0.001 of input leaves $0.008: 800 tokens');
    const low = cap(0.004);
    assert.deepStrictEqual(await low.onRoute({}, meta), { skip: 'over_budget' });
    assert.strictEqual(low.refused(), true);
    assert.strictEqual(await low.onRoute({}, { ...meta, paid: false }), null, 'a free offer always may');
    assert.strictEqual(low.refused(), false);
    assert.deepStrictEqual(await cap(1).onRoute({}, { ...meta, retail: null }), { skip: 'over_budget' }, 'a paid offer without a price is never tried inside a limit');
    const later = cap(0.02);
    later.failed({ cost_usd: 0.012 });
    assert.deepStrictEqual(await later.onRoute({}, meta), { maxTokens: 700, hard: true }, 'what a failed attempt cost is gone');
    assert.strictEqual(await createSpendCap(null).onRoute({}, { ...meta, retail: null }), null, 'no limit asked, none kept');
    const both = bothRoutes(async () => ({ maxTokens: 500 }), cap(0.0045).onRoute);
    assert.deepStrictEqual(await both({}, meta), { maxTokens: 350, hard: true }, 'the smaller of two limits');
    assert.deepStrictEqual(await bothRoutes(async () => ({ skip: 'x' }), cap(1).onRoute)({}, meta), { skip: 'x' });
    assert.ok(tokensAtMost('六インチブーツ') >= 7 && tokensAtMost('a'.repeat(300)) === 100, 'a letter of another script is a token or more');
});

t.test('a hard limit is all a model may write, its thinking included: no room on top', async () => {
    const req = { model: 'gpt-5-mini', system: [], messages: [{ role: 'user', content: 'x' }], maxTokens: 700 };
    assert.strictEqual(buildBody(req, null).max_completion_tokens, 700 + 4096, 'without a limit a reasoning model gets room to think');
    assert.strictEqual(buildBody({ ...req, hardMaxTokens: 700 }, null).max_completion_tokens, 700);
    assert.strictEqual(buildBody({ ...req, hardMaxTokens: 100 }, null).max_completion_tokens, 100, 'not even the usual floor of 256');
    assert.strictEqual(buildBody({ ...req, model: 'deepseek-v4-flash', thinkRoom: 4096, hardMaxTokens: 700 }, null).max_tokens, 700);
    assert.strictEqual(buildCompleteBody({ model: 'gpt-5-mini', openai: { messages: [] }, maxTokens: 700, hardMaxTokens: 700 }).max_completion_tokens, 700);
});

t.test('boot a dear offer and a cheap one', async () => {
    const answer = (name) => (body) => { asked.push([name, body.max_tokens]); return say[name](body); };
    dear = await seamServer(answer('dear'));
    cheap = await seamServer(answer('cheap'));
    h = await boot({ env: { AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0' } });
    let priority = 1;
    for (const [key, srv, cost] of [['dear', dear, { in_per_mtok: 5, out_per_mtok: 20 }], ['cheap', cheap, { in_per_mtok: 0.5, out_per_mtok: 1 }]]) {
        await h.registry.upsertProvider({ key, display_name: key, kind: 'openai', status: 'active', base_url: `${srv.url}/v1`, auth_mode: 'none', capabilities: ['chat', 'generate', 'json'], default_model: 'm', timeout_ms: 3000, priority: priority++ }, { actor: 'test', origin: 'admin' });
        await h.registry.upsertModel({ provider_key: key, model_key: 'm', display_name: key, type: 'chat', supports: { json: true }, cost }, { actor: 'test' });
    }
    await h.registry.createRouteVersion('test.capped', { capability: 'chat', timeout_ms: 3000, constraints: { order: 'fixed' } }, { actor: 'test' });
    llm = createLlm({ registry: h.registry, pool: h.pool });
});
const call = (over = {}) => { asked = []; return llm.call({ routeKey: 'test.capped', system: 's', user: 'u'.repeat(3000), schema: SCHEMA, maxTokens: 1000, ...over }); };

t.test('inside a limit the dear offer is passed over, and nothing is called when no offer fits', async () => {
    say = { dear: () => said('{"ok":true}'), cheap: () => said('{"ok":true}') };
    const r = await call({ maxCostUsd: 0.004 });
    assert.deepStrictEqual([r.provider, r.json.ok, asked.map((x) => x[0])], ['cheap', true, ['cheap']]);
    near(r.cost_usd, 1000 * 0.5e-6 + 100 * 1e-6);
    assert.ok(r.cost_usd <= 0.004);
    asked = [];
    await assert.rejects(call({ maxCostUsd: 0.0002 }), (e) => e.code === 'ai.over_budget' && e.status === 402 && e.cost_usd === undefined);
    assert.deepStrictEqual(asked, [], 'no provider was called');
});

t.test('an answer that cannot be used is paid for: it counts in the cost, in the limit and on the error', async () => {
    say = { dear: () => said('no idea'), cheap: () => said('still no idea') };
    const one = (name) => (name === 'dear' ? 1000 * 5e-6 + 100 * 20e-6 : 1000 * 0.5e-6 + 100 * 1e-6);
    await assert.rejects(call(), (e) => {
        assert.strictEqual(e.code, 'output.invalid');
        near(e.cost_usd, asked.reduce((n, [name]) => n + one(name), 0), 'both answers');
        return asked.length === 2;
    });
    say = { dear: () => said(''), cheap: () => said('{"ok":true}') };   // the dear one answers with nothing, and counts its tokens
    const r = await call();
    if (asked.some(([name]) => name === 'dear')) near(r.cost_usd, asked.reduce((n, [name]) => n + one(name), 0), 'the empty answer and the good one');
    else near(r.cost_usd, one('cheap'));
});

t.test('a caller that leaves in the middle pays what the model had read; a provider\'s own error costs nothing', async () => {
    const ac = new AbortController();
    const slow = () => { setTimeout(() => ac.abort('cancelled'), 50); return new Promise((ok) => setTimeout(() => ok(said('{"ok":true}')), 1500).unref()); };
    say = { dear: slow, cheap: slow };
    await assert.rejects(call({ signal: ac.signal }), (e) => e.code === 'run.cancelled' && e.cost_usd > 0 && e.cost_usd < 0.02);
    const down = () => { throw new Error('down'); };
    say = { dear: down, cheap: down };
    await assert.rejects(call(), (e) => e.code !== 'ai.over_budget' && e.cost_usd === undefined);
});

// A reasoning model that bills every token it was allowed (12-21, the review of 3faab0dd: "simulated reasoning spend exceeded
// the cap, retries lost the first charge"). What the provider bills is prompt and completion, the thinking included.
let thinker = null, thoughts = [];
const bill = ([prompt, completion]) => prompt * 1e-6 + completion * 10e-6;   // $1 and $10 a million
t.test('a capped step on a reasoning model: the provider is allowed no more than the money buys, and asked once', async () => {
    let empty = false;
    thinker = await seamServer((body) => {
        const allowed = Number(body.max_completion_tokens) || 0;
        thoughts.push([1000, allowed]);
        if (empty) return { model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'length' }], usage: { prompt_tokens: 1000, completion_tokens: allowed, total_tokens: 1000 + allowed, completion_tokens_details: { reasoning_tokens: allowed } } };
        return { model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: '{"ok":true}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1000, completion_tokens: allowed, total_tokens: 1000 + allowed, completion_tokens_details: { reasoning_tokens: allowed - 10 } } };
    });
    await h.registry.upsertProvider({ key: 'thinker', display_name: 'thinker', kind: 'openai', status: 'active', base_url: `${thinker.url}/v1`, auth_mode: 'none', capabilities: ['chat', 'generate', 'json'], default_model: 'gpt-5-mini', timeout_ms: 3000, priority: 9 }, { actor: 'test', origin: 'admin' });
    await h.registry.upsertModel({ provider_key: 'thinker', model_key: 'gpt-5-mini', display_name: 'thinker', type: 'chat', supports: { json: true }, cost: { in_per_mtok: 1, out_per_mtok: 10 } }, { actor: 'test' });
    await h.registry.createRouteVersion('test.thinker', { capability: 'chat', primary: { provider: 'thinker', model: 'gpt-5-mini' }, fallbacks: [], timeout_ms: 3000 }, { actor: 'test' });
    const ask = (over = {}) => llm.call({ routeKey: 'test.thinker', system: 's', user: 'u'.repeat(3000), schema: SCHEMA, maxTokens: 1000, ...over });

    thoughts = [];
    const r = await ask({ maxCostUsd: 0.01 });
    assert.strictEqual(r.json.ok, true);
    assert.strictEqual(thoughts.length, 1);
    assert.ok(thoughts[0][1] >= 500 && thoughts[0][1] <= 1000, `allowed ${thoughts[0][1]} tokens`);
    assert.ok(bill(thoughts[0]) <= 0.01, `the provider billed ${bill(thoughts[0])}, over the 0.01 cap`);

    empty = true;
    thoughts = [];
    await assert.rejects(ask({ maxCostUsd: 0.01 }), (e) => e.code !== 'ai.over_budget');
    assert.strictEqual(thoughts.length, 1, 'an empty answer under a limit is not asked again with more room');
    assert.ok(bill(thoughts[0]) <= 0.01);
});

t.test('without a limit, a second ask with more room keeps the first answer\'s charge', async () => {
    let n = 0;
    thinker.handler = (body) => {
        const allowed = Number(body.max_completion_tokens) || 0;
        thoughts.push([1000, allowed]);
        if (n++ === 0) return { model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'length' }], usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500, completion_tokens_details: { reasoning_tokens: 500 } } };
        return { model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: '{"ok":true}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 } };
    };
    thoughts = [];
    const r = await llm.call({ routeKey: 'test.thinker', system: 's', user: 'u'.repeat(3000), schema: SCHEMA, maxTokens: 1000 });
    assert.strictEqual(thoughts.length, 2, 'asked again with more room');
    assert.strictEqual(r.tokens_in, 2000, 'both answers\' prompts are counted');
    near(r.cost_usd, 2000 * 1e-6 + 100 * 10e-6, 'both answers');
});

t.test('close', async () => { await h.close(); await dear.close(); await cheap.close(); if (thinker) await thinker.close(); });
t.run();
