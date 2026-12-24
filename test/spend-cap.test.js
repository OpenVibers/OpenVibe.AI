'use strict';
// What one model call may cost is a hard limit over every offer it tries, and what a failed attempt cost is counted
// (12-21, the review of /v1/find: "admits model calls on fixed estimates with no hard cap, and a failed call charges
// nothing"). The real pool and the real model caller, over a fake provider that answers what the test says.
const assert = require('assert');
const { boot, suite, seamServer } = require('./helpers');
const { createLlm } = require('../server/deep-dive/llm');
const { createSpendCap, bothRoutes, tokensAtMost } = require('../server/providers/spend-cap');
const { buildBody, buildCompleteBody } = require('../server/providers/openai');
const responses = require('../server/providers/responses');
const rates = require('../server/providers/rate-cards');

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
    assert.ok(tokensAtMost('六インチブーツ') >= 7 && tokensAtMost('a'.repeat(300)) === 300, 'never more tokens than bytes');
});

// Every billable token is in the estimate and in the cost (the review of 4c09aec7: "budget estimates omit billable reasoning
// and cache writes"): a prompt marked for the cache can be written to it whole, and reasoning is billed as output.
t.test('the estimate prices the prompt at the cache-write rate when that is dearer, and an embedding at its input', async () => {
    const meta = { paid: true, maxTokens: 1000, retail: { input_nano_usd_per_m: '1000000000', cache_write_nano_usd_per_m: '2000000000', output_nano_usd_per_m: '10000000000' } };   // $1, $2 written, $10
    assert.deepStrictEqual(await createSpendCap(0.009, { inputTokens: 1000 }).onRoute({}, meta), { maxTokens: 700, hard: true }, '$0.002 of a cache write leaves $0.007: 700 tokens, not 800');
    const cheapWrite = { ...meta, retail: { ...meta.retail, cache_write_nano_usd_per_m: '500000000' } };
    assert.deepStrictEqual(await createSpendCap(0.009, { inputTokens: 1000 }).onRoute({}, cheapWrite), { maxTokens: 800, hard: true }, 'a cheaper write card never lowers the estimate');
    const embed = (usd) => createSpendCap(usd, { inputTokens: 1000, writes: false });
    assert.strictEqual(await embed(0.0021).onRoute({}, meta), null, 'an embedding that fits runs, with no output limit');
    const short = embed(0.0019);
    assert.deepStrictEqual(await short.onRoute({}, meta), { skip: 'over_budget' }, 'its input alone is over the limit');
    assert.strictEqual(short.refused(), true);
});

t.test('a call\'s cost counts its reasoning as output and its cache writes at their rate (an unpriced write card as input)', async () => {
    const card = (price) => ({ unit_size: 1e6, unit_price_usd: price });
    const cards = { in: card(1), cached: card(0.1), cache_write: card(1.25), out: card(10) };
    near(rates.costOfUsage(cards, { input: 3000, cached: 1000, cache_write: 1000, output: 100, reasoning: 400 }), 1000e-6 + 1000 * 0.1e-6 + 1000 * 1.25e-6 + 500 * 10e-6, 'every billed token');
    near(rates.costOfUsage({ ...cards, cache_write: card(0) }, { input: 2000, cache_write: 1000 }), 2000e-6, 'a write nobody priced is never free');
    near(rates.costOfUsage(cards, { input: 1000, output: 100 }), 1000e-6 + 100 * 10e-6, 'the plain case is unchanged');
});

t.test('the Responses API is held to a hard limit too: no reasoning room, no floor', async () => {
    const req = { model: 'gpt-5-mini', system: [], messages: [{ role: 'user', content: 'x' }], maxTokens: 100 };
    assert.strictEqual(responses.buildBody(req, null).max_output_tokens, 256 + 512, 'without a limit a reasoning model gets room to think');
    assert.strictEqual(responses.buildBody({ ...req, hardMaxTokens: 100 }, null).max_output_tokens, 100);
    assert.strictEqual(responses.buildBody({ ...req, model: 'gpt-4.1-mini', maxTokens: 700, hardMaxTokens: 300 }, null).max_output_tokens, 300);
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
    const answer = (name) => (body, req) => { asked.push([name, body.max_tokens]); return say[name](body, req); };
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
    await assert.rejects(call({ maxCostUsd: 0.0002 }), (e) => e.code === 'ai.over_budget' && e.status === 402 && e.cost_usd === 0);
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
    await assert.rejects(call(), (e) => e.code !== 'ai.over_budget' && e.cost_usd === 0);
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
    near(r.cost_usd, bill(thoughts[0]), 'what it cost is what the provider billed, its reasoning included');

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
    near(r.cost_usd, 2000 * 1e-6 + (500 + 100) * 10e-6, 'both answers, the first one\'s reasoning included');
});

// A ranking step has the same hard limit as a model call (the review of 4c09aec7: "nested reranking lacks the cap").
let embedder = null;
t.test('an embedding under a limit: a paid offer it does not fit is never called, one it fits is', async () => {
    let n = 0;
    embedder = await seamServer((body) => { n++; return { model: body.model, data: body.input.map((_, index) => ({ index, embedding: [1, 0] })), usage: { prompt_tokens: 4000, total_tokens: 4000 } }; });
    await h.registry.upsertProvider({ key: 'embedder', display_name: 'embedder', kind: 'openai', status: 'active', base_url: `${embedder.url}/v1`, auth_mode: 'none', capabilities: ['embed'], default_model: 'e', timeout_ms: 3000, priority: 1 }, { actor: 'test', origin: 'admin' });
    await h.registry.upsertModel({ provider_key: 'embedder', model_key: 'e', display_name: 'embedder', type: 'embedding', cost: { in_per_mtok: 1, out_per_mtok: 0 } }, { actor: 'test' });
    await h.registry.createRouteVersion('default.embedding', { capability: 'embed', primary: { provider: 'embedder', model: 'e' }, fallbacks: [], timeout_ms: 3000 }, { actor: 'test' });
    const texts = ['u'.repeat(3000), 'v'.repeat(3000)];   // at most 2000 tokens: $0.002 at $1 a million
    await assert.rejects(llm.embed(texts, { maxCostUsd: 0.0005 }), (e) => e.code === 'ai.over_budget' && e.status === 402);
    assert.strictEqual(n, 0, 'no provider was called');
    const r = await llm.embed(texts, { maxCostUsd: 0.01 });
    assert.deepStrictEqual([n, r.vectors.length], [1, 2]);
    near(r.cost_usd, 4000 * 1e-6, 'what the provider counted');
});

// Two providers of its own: broken lines make the pool rest a provider for a while.
let broken = null, whole = null;
t.test('a line that breaks before the count stays booked at the most it could cost, and says so', async () => {
    const cut = (name) => (body, req) => { asked.push([name, body.max_tokens]); req.socket.destroy(); return new Promise(() => {}); };
    broken = await seamServer(cut('broken'));
    whole = await seamServer((body) => { asked.push(['whole', body.max_tokens]); return said('{"ok":true}'); });
    for (const [key, srv] of [['broken', broken], ['whole', whole]]) {
        await h.registry.upsertProvider({ key, display_name: key, kind: 'openai', status: 'active', base_url: `${srv.url}/v1`, auth_mode: 'none', capabilities: ['chat', 'generate', 'json'], default_model: 'm', timeout_ms: 3000 }, { actor: 'test' });
        await h.registry.upsertModel({ provider_key: key, model_key: 'm', display_name: key, type: 'chat', supports: { json: true }, cost: { in_per_mtok: 0.5, out_per_mtok: 1 } }, { actor: 'test' });
    }
    await h.registry.createRouteVersion('test.broken', { capability: 'chat', primary: { provider: 'broken', model: 'm' }, fallbacks: [{ provider: 'whole', model: 'm' }], timeout_ms: 3000 }, { actor: 'test' });
    const r = await call({ routeKey: 'test.broken', maxCostUsd: 0.05 });
    assert.deepStrictEqual(asked.map((x) => x[0]), ['broken', 'whole'], 'the next one answers');
    assert.ok(r.unresolved_usd > 3000 * 0.5e-6, `the prompt and the answer it was allowed are booked: ${r.unresolved_usd}`);
    near(r.cost_usd, r.unresolved_usd + 1000 * 0.5e-6 + 100 * 1e-6, 'beside what the answer cost');
    assert.ok(r.cost_usd <= 0.05, 'and the limit holds over the two');
    for (const srv of [whole, dear, cheap, thinker]) srv.handler = cut('any');   // and when every line breaks
    await assert.rejects(call({ routeKey: 'test.broken', maxCostUsd: 0.05 }), (e) => {
        assert.ok(asked.length >= 1, 'a provider had the request');
        assert.ok(e.cost_usd > 3000 * 0.5e-6 && e.cost_usd <= 0.05, `booked on the error too: ${e.cost_usd}`);
        near(e.unresolved_usd, e.cost_usd, 'none of it confirmed by a provider');
        return true;
    });
});

t.test('close', async () => { await h.close(); await dear.close(); await cheap.close(); if (thinker) await thinker.close(); if (embedder) await embedder.close(); if (broken) await broken.close(); if (whole) await whole.close(); });
t.run();
