'use strict';
/**
 * Plan 210: a search's write step on a route that pins a model the pool serves, but that cannot answer, asks the
 * route's other models once (AI_SEARCH_PIN_FALLBACK), as the pool already does when nothing serves the pin at all.
 * Before, one pinned model that failed (an error, or the wrong shape twice) left every Standard Search with sources
 * but no answer.
 *   - the pool alone: the pinned route tries only the pin and fails; with ctx.pinFallback the other model answers,
 *     the pin goes last, and the explain says so with the pin's price ceiling (4x its output price, at least $2/Mtok);
 *   - the search model helper: off by default (the step fails as before); on, a write step (pinFallback) answers from
 *     the other model; a step that does not ask, and a cancelled one, still fail.
 */
const assert = require('assert');
const { boot, suite, seamServer, trimProviders } = require('./helpers');
const { createLlm } = require('../server/deep-dive/llm');

const t = suite('search-pin-fallback');
let h; let pinSrv; let otherSrv; let route;
const ANSWER = { type: 'object', required: ['answer'], properties: { answer: { type: 'string', minLength: 1 } } };
const quiet = { log() {}, warn() {}, error() {} };
const step = (extra = {}) => ({ routeKey: 'test.search-pin', schemaName: 'search_answer', schema: ANSWER, maxTokens: 200, system: 'Answer from the sources.', user: 'Question: when does it open?', ...extra });

t.test('boot: a route pinned to a model whose provider fails, and another model that answers', async () => {
    pinSrv = await seamServer(() => ({ status: 500, body: { error: 'the pinned model is down' } }));
    otherSrv = await seamServer(() => ({ text: '{"answer":"It opens at 10:00 [1]."}', model: 'other-m', usage: { input: 5, output: 7 } }));
    h = await boot({ env: { AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0', AI_USER_MODULES: 'off' } });
    await trimProviders(h, ['pinp', 'otherp']);
    const r = h.registry;
    await r.upsertProvider({ key: 'pinp', kind: 'http', status: 'active', base_url: pinSrv.url, auth_mode: 'none', timeout_ms: 3000, capabilities: ['chat', 'json'], default_model: 'pin-m' });
    await r.upsertProvider({ key: 'otherp', kind: 'http', status: 'active', base_url: otherSrv.url, auth_mode: 'none', timeout_ms: 3000, capabilities: ['chat', 'json'] });
    await r.upsertModel({ provider_key: 'pinp', model_key: 'pin-m', type: 'chat', status: 'active', cost: { in_per_mtok: 0.1, out_per_mtok: 0.4 } });
    await r.upsertModel({ provider_key: 'otherp', model_key: 'other-m', type: 'chat', status: 'active', cost: { in_per_mtok: 0.2, out_per_mtok: 0.5 } });
    route = await r.createRouteVersion('test.search-pin', { capability: 'chat', primary: { provider: 'pinp', model: 'pin-m' },
        constraints: { model: 'pin-m', authority: 'pinp:pin-m', objective: 'correctness' }, timeout_ms: 3000 }, { actor: 'test' });
});

t.test('the pool: the pin alone fails; ctx.pinFallback asks the other model, the pin last, within its price', async () => {
    const req = { messages: [{ role: 'user', content: 'when?' }], json: { name: 'a', schema: ANSWER }, maxTokens: 200, timeoutMs: 3000 };
    const ctx = { routeKey: route.key, routeVersion: route.version };
    const before = otherSrv.calls;
    await assert.rejects(h.pool.execute(route, 'chat', req, ctx), (err) => err.status >= 500 && err.code !== 'route.unavailable');
    assert.strictEqual(otherSrv.calls, before, 'a pinned route never asks the other model on its own');
    const out = await h.pool.execute(route, 'chat', req, { ...ctx, pinFallback: true });
    assert.strictEqual(out.provider, 'otherp');
    assert.strictEqual(out.model, 'other-m');
    assert.deepStrictEqual(out.explain.pin_fallback, { model: 'pin-m', ceiling_usd_per_mtok: 2 });
    assert.strictEqual(out.explain.pin_gone, undefined, 'the pin is not gone, it did not answer');
});

t.test('the search helper: off by default, the write step fails as before', async () => {
    const llm = createLlm({ registry: h.registry, pool: h.pool, config: h.config, log: quiet });
    assert.strictEqual(h.config.searchPinFallback, false, 'off unless the operator turns it on');
    await assert.rejects(llm.call(step({ pinFallback: true })), (err) => err.status >= 500 && err.code !== 'route.unavailable');
});

t.test('the search helper, on: the write step answers from the route\'s other model', async () => {
    const warned = [];
    const llm = createLlm({ registry: h.registry, pool: h.pool, config: { ...h.config, searchPinFallback: true }, log: { ...quiet, warn: (m) => warned.push(m) } });
    const before = pinSrv.calls;
    const got = await llm.call(step({ pinFallback: true }));
    assert.strictEqual(got.json.answer, 'It opens at 10:00 [1].');
    assert.strictEqual(got.provider, 'otherp');
    assert.strictEqual(got.model, 'other-m');
    assert.ok(pinSrv.calls > before, 'the pin was asked first');
    assert.match(warned.join(' '), /pins pin-m, which did not answer search_answer/);
    // A step that does not ask for it (a variant, a follow-up), and a cancelled one, still fail.
    await assert.rejects(llm.call(step({ schemaName: 'search_variants' })), (err) => err.status >= 500 && err.code !== 'route.unavailable');
    const halt = new AbortController(); halt.abort();
    await assert.rejects(llm.call(step({ pinFallback: true, signal: halt.signal })));
});

t.test('close', async () => {
    if (h) await h.stop();
    if (pinSrv) await pinSrv.close();
    if (otherSrv) await otherSrv.close();
});
t.run();
