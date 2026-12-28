'use strict';
/**
 * Plan 210: a search's write step on a route that pins a model the pool serves, but that cannot answer, asks the
 * route's other models once (AI_SEARCH_PIN_FALLBACK), as the pool already does when nothing serves the pin at all.
 * Before, one pinned model that failed (an error, or the wrong shape twice) left every Standard Search with sources
 * but no answer.
 *   - the pool alone: the pinned route tries only the pin and fails; with ctx.pinFallback the other model answers,
 *     the pin goes last, and the explain says so with the pin's price ceiling (4x its output price, at least $2/Mtok);
 *   - the search model helper: off by default (the step fails as before); on, a write step (pinFallback) answers from
 *     the other model; a step that does not ask, and a cancelled one, still fail;
 *   - Standard Search's answer, whose retry main's search owns (retry: false, #995): the pin is asked once, and the
 *     search's own second write is the one that may ask the route's other models; off, it finds no other writer;
 *   - one spend limit over the whole call (providers/spend-cap.js, from main): the fallback spends what the pin's
 *     attempts left of the step's maxCostUsd, never a new limit, and its cost_usd counts the pin's paid attempts too.
 */
const assert = require('assert');
const { boot, suite, seamServer, trimProviders } = require('./helpers');
const { createLlm } = require('../server/deep-dive/llm');

const t = suite('search-pin-fallback');
let h; let pinSrv; let pin2Srv; let pin3Srv; let pin4Srv; let otherSrv; let dearSrv; let route;
const ANSWER = { type: 'object', required: ['answer'], properties: { answer: { type: 'string', minLength: 1 } } };
const quiet = { log() {}, warn() {}, error() {} };
const step = (extra = {}) => ({ routeKey: 'test.search-pin', schemaName: 'search_answer', schema: ANSWER, maxTokens: 200, system: 'Answer from the sources.', user: 'Question: when does it open?', ...extra });

t.test('boot: a route pinned to a model whose provider fails, and another model that answers', async () => {
    pinSrv = await seamServer(() => ({ status: 500, body: { error: 'the pinned model is down' } }));
    otherSrv = await seamServer(() => ({ text: '{"answer":"It opens at 10:00 [1].","report":"It opens at 10:00 [1]."}', model: 'other-m', usage: { input: 5, output: 7 } }));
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

t.test('the pool: the fallback stays within the pin\'s price; a dearer model is skipped, not a last resort', async () => {
    // Only a $25/Mtok model is left beside the $0.40 pin (ceiling $2/Mtok): before, the fallback answered from it and the
    // search's caller paid many times what the write step held.
    dearSrv = await seamServer(() => ({ text: '{"answer":"dear"}', model: 'dear-m', usage: { input: 5, output: 7 } }));
    const r = h.registry;
    await r.upsertProvider({ key: 'dearp', kind: 'http', status: 'active', base_url: dearSrv.url, auth_mode: 'none', timeout_ms: 3000, capabilities: ['chat', 'json'], default_model: 'dear-m' });
    await r.upsertModel({ provider_key: 'dearp', model_key: 'dear-m', type: 'chat', status: 'active', cost: { in_per_mtok: 5, out_per_mtok: 25 } });
    const other = (status) => r.upsertProvider({ key: 'otherp', kind: 'http', status, base_url: otherSrv.url, auth_mode: 'none', timeout_ms: 3000, capabilities: ['chat', 'json'] });
    await other('disabled');
    const req = { messages: [{ role: 'user', content: 'when?' }], json: { name: 'a', schema: ANSWER }, maxTokens: 200, timeoutMs: 3000 };
    const ctx = { routeKey: route.key, routeVersion: route.version, pinFallback: true };
    try {
        await assert.rejects(h.pool.execute(route, 'chat', req, ctx), (err) => err.status >= 500);
        assert.strictEqual(dearSrv.calls, 0, 'the dearer model is never asked');
        // A model within the price still answers beside it.
        await other('active');
        const out = await h.pool.execute(route, 'chat', req, ctx);
        assert.strictEqual(out.provider, 'otherp');
        assert.strictEqual(dearSrv.calls, 0);
    } finally {
        await other('active');
        await r.upsertProvider({ key: 'dearp', kind: 'http', status: 'disabled', base_url: dearSrv.url, auth_mode: 'none', timeout_ms: 3000, capabilities: ['chat', 'json'], default_model: 'dear-m' });
    }
});

t.test('research: a run cancelled while its pin is asked gets no other model\'s call, and the check fails closed', async () => {
    const { createResearch } = require('../server/search/research');
    // Its own pinned provider, so the earlier failures' circuit does not keep the pin from being asked.
    let onPin = null;
    pin2Srv = await seamServer(async () => { if (onPin) { const f = onPin; onPin = null; await f(); } return { status: 500, body: { error: 'the pinned model is down' } }; });
    await h.registry.upsertProvider({ key: 'pin2p', kind: 'http', status: 'active', base_url: pin2Srv.url, auth_mode: 'none', timeout_ms: 3000, capabilities: ['chat', 'json'], default_model: 'pin2-m' });
    await h.registry.upsertModel({ provider_key: 'pin2p', model_key: 'pin2-m', type: 'chat', status: 'active', cost: { in_per_mtok: 0.1, out_per_mtok: 0.4 } });
    await h.registry.createRouteVersion('default.json', { capability: 'chat', primary: { provider: 'pin2p', model: 'pin2-m' },
        constraints: { model: 'pin2-m', authority: 'pin2p:pin2-m', objective: 'correctness' }, timeout_ms: 3000 }, { actor: 'test' });
    const llm = createLlm({ registry: h.registry, pool: h.pool, config: { ...h.config, searchPinFallback: true }, log: quiet });
    const search = { search: async () => ({ answer: { text: 'It opens at 10:00 [1].', citations: [{ n: 1, url: 'https://a.example/', title: 'A' }] }, results: [] }) };
    const research = createResearch({ db: h.db, search, llm, log: quiet, CHARGE: Symbol('charge') });
    const owner = 'person:pin-fallback';
    const writing = async () => {
        const run = await research.create(owner, { instructions: 'When does the museum open?', effort: 'minimal' });
        await research.tick(); await research.tick();
        assert.strictEqual((await research.get(owner, run.id)).status, 'writing');
        return run;
    };
    const run = await writing();
    const before = otherSrv.calls;
    // The owner cancels while the pinned model is being asked; the pin then fails.
    const asked = pin2Srv.calls;
    onPin = () => research.cancel(owner, run.id);
    await research.tick();
    assert.strictEqual(pin2Srv.calls, asked + 1, 'the pin was asked, and the run cancelled meanwhile');
    assert.strictEqual(otherSrv.calls, before, 'no other model is asked after the cancel');
    assert.ok(!(await research.get(owner, run.id)).output, 'nothing was written for a cancelled run');
    // Still open, the write step answers from the other model.
    const run2 = await writing();
    await research.tick();
    const done = await research.get(owner, run2.id);
    assert.strictEqual(done.status, 'done');
    assert.match(done.output.content, /10:00/);
    // A lookup that fails counts as no: the fallback is not made.
    const failing = createLlm({ registry: h.registry, pool: h.pool, config: { ...h.config, searchPinFallback: true }, log: quiet });
    const n = otherSrv.calls;
    await assert.rejects(failing.call(step({ pinFallback: true, stillWanted: async () => { throw new Error('db down'); } })), (err) => err.status >= 500);
    assert.strictEqual(otherSrv.calls, n);
});

t.test('one limit over the call: the fallback spends what the pin left of maxCostUsd, and its cost counts the pin', async () => {
    // A pin that answers a shape the step cannot use, twice, and is billed for both (3000 tokens out at $2/Mtok each).
    pin3Srv = await seamServer(() => ({ text: 'no idea', model: 'pin3-m', usage: { input: 10, output: 3000 } }));
    const r = h.registry;
    await r.upsertProvider({ key: 'pin3p', kind: 'http', status: 'active', base_url: pin3Srv.url, auth_mode: 'none', timeout_ms: 3000, capabilities: ['chat', 'json'], default_model: 'pin3-m' });
    await r.upsertModel({ provider_key: 'pin3p', model_key: 'pin3-m', type: 'chat', status: 'active', cost: { in_per_mtok: 1, out_per_mtok: 2 } });
    await r.createRouteVersion('test.search-pin3', { capability: 'chat', primary: { provider: 'pin3p', model: 'pin3-m' },
        constraints: { model: 'pin3-m', authority: 'pin3p:pin3-m', objective: 'correctness' }, timeout_ms: 3000 }, { actor: 'test' });
    const llm = createLlm({ registry: r, pool: h.pool, config: { ...h.config, searchPinFallback: true }, log: quiet });
    const pinPart = 2 * (10 * 1e-6 + 3000 * 2e-6);
    const otherPart = 5 * 0.2e-6 + 7 * 0.5e-6;
    const near = (a, b, what) => assert.ok(Math.abs(a - b) < 1e-9, `${what}: ${a} vs ${b}`);
    // Without a limit the other model answers, and the call's cost is all of it: the pin's two paid answers beside it.
    let asked = pin3Srv.calls;
    const got = await llm.call(step({ routeKey: 'test.search-pin3', pinFallback: true }));
    assert.strictEqual(got.provider, 'otherp');
    assert.strictEqual(pin3Srv.calls, asked + 2, 'the pin answered twice');
    near(got.cost_usd, pinPart + otherPart, 'the pin\'s paid attempts are in the cost');
    // With a limit the pin's attempts nearly used up, the fallback gets only what is left: no offer fits, nothing more is
    // asked, and the error says what the call cost. (A new limit of its own would have let the other model answer.)
    asked = pin3Srv.calls;
    const before = otherSrv.calls;
    await assert.rejects(llm.call(step({ routeKey: 'test.search-pin3', pinFallback: true, maxCostUsd: pinPart + 0.00001 })), (err) => {
        near(err.cost_usd, pinPart, 'the error carries what the pin cost');
        return err.cost_usd <= pinPart + 0.00001;
    });
    assert.strictEqual(pin3Srv.calls, asked + 2, 'the pin was asked within the limit');
    assert.strictEqual(otherSrv.calls, before, 'the fallback is never asked past the limit');
    // Inside a limit that leaves room, the fallback answers and the whole call stays within it.
    const fits = await llm.call(step({ routeKey: 'test.search-pin3', pinFallback: true, maxCostUsd: 0.05 }));
    assert.strictEqual(fits.provider, 'otherp');
    near(fits.cost_usd, pinPart + otherPart, 'all of it, within the limit');
    await r.upsertProvider({ key: 'pin3p', kind: 'http', status: 'disabled', base_url: pin3Srv.url, auth_mode: 'none', timeout_ms: 3000, capabilities: ['chat', 'json'], default_model: 'pin3-m' });
});

t.test('Standard Search: the search owns the retry; its second write asks the other models, the pin asked once', async () => {
    const { createSearch } = require('../server/search');
    const r = h.registry;
    // The pin answers a shape the answer cannot use; the earlier pins are off, so the only other model is otherp's.
    pin4Srv = await seamServer(() => ({ text: 'no idea', model: 'pin4-m', usage: { input: 10, output: 5 } }));
    await r.upsertProvider({ key: 'pin4p', kind: 'http', status: 'active', base_url: pin4Srv.url, auth_mode: 'none', timeout_ms: 3000, capabilities: ['chat', 'json'], default_model: 'pin4-m' });
    await r.upsertModel({ provider_key: 'pin4p', model_key: 'pin4-m', type: 'chat', status: 'active', cost: { in_per_mtok: 0.1, out_per_mtok: 0.4 } });
    for (const [key, url, model] of [['pinp', pinSrv.url, 'pin-m'], ['pin2p', pin2Srv.url, 'pin2-m']]) {
        await r.upsertProvider({ key, kind: 'http', status: 'disabled', base_url: url, auth_mode: 'none', timeout_ms: 3000, capabilities: ['chat', 'json'], default_model: model });
    }
    await r.createRouteVersion('default.json', { capability: 'chat', primary: { provider: 'pin4p', model: 'pin4-m' },
        constraints: { model: 'pin4-m', authority: 'pin4p:pin4-m', objective: 'correctness' }, timeout_ms: 3000 }, { actor: 'test' });
    const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), { status });
    const fetchImpl = async (url) => {
        const host = new URL(url).hostname;
        if (host === 'api.search.brave.com') return jsonRes({ web: { results: [{ title: 'The museum', url: 'https://example.org/museum', description: 'The museum opens at 10:00 every day' }] } });
        if (host === 'google.serper.dev') return jsonRes({ organic: [{ title: 'The museum', link: 'https://example.org/museum', snippet: 'The museum opens at 10:00 every day' }] });
        return jsonRes({}, 503);
    };
    const env = { SEARCH_BRAVE_KEY: 'k', SEARCH_SERPER_KEY: 'k' };
    const searchWith = (on) => createSearch({ env, fetchImpl, log: quiet,
        llm: createLlm({ registry: r, pool: h.pool, config: { ...h.config, searchPinFallback: on }, log: quiet }) });
    const ask = (s) => s.search('web', { q: 'when does the museum open', depth: 'fast', output: 'answer', cache: false });
    // Off: the second write excludes the pin, and a pinned route has no other writer, as before.
    let pinAsked = pin4Srv.calls; let otherAsked = otherSrv.calls;
    const off = await ask(searchWith(false));
    assert.ok(!off.answer, JSON.stringify(off.receipt.steps));
    assert.strictEqual(otherSrv.calls, otherAsked, 'off: no other model is asked');
    assert.ok(off.receipt.steps.some((x) => x.step === 'answer' && x.reason === 'no_other_writer'), JSON.stringify(off.receipt.steps));
    // On: one write on the pin (one provider call, no retry behind the search's back), then the search's own second write
    // answers from the route's other model.
    pinAsked = pin4Srv.calls; otherAsked = otherSrv.calls;
    const on = await ask(searchWith(true));
    assert.ok(on.answer && /10:00/.test(on.answer.text), JSON.stringify(on.receipt.steps));
    assert.strictEqual(pin4Srv.calls, pinAsked + 1, 'the pin is asked once: the search is the only retry owner');
    assert.strictEqual(otherSrv.calls, otherAsked + 1);
    const writes = on.receipt.steps.filter((x) => x.step === 'answer');
    assert.deepStrictEqual(writes.map((x) => [x.status, x.reason || null, x.attempt || 1]), [['error', 'output.invalid', 1], ['ok', null, 2]]);
    assert.strictEqual(writes[1].model, 'other-m');
});

t.test('close', async () => {
    if (h) await h.stop();
    if (pinSrv) await pinSrv.close();
    if (otherSrv) await otherSrv.close();
    if (dearSrv) await dearSrv.close();
    if (pin2Srv) await pin2Srv.close();
    if (pin3Srv) await pin3Srv.close();
    if (pin4Srv) await pin4Srv.close();
});
t.run();
