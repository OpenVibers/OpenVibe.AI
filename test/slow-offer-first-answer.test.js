'use strict';
// 12-23 (the owner): Gemini's free Gemma 4 26B answered 829 times in a week and ran into the 30 s timeout 1,230 times
// (median answer 23 s), and a timeout was retried, so a person waited a minute before the next model was asked.
// Scaled down here: the provider's timeout is 2 s, the slow offer answers in 1.5 s or hangs, the first-answer limit is
// 0.3 s. A person who waits is never kept a whole timeout (nor a retried one) on a model measured slow while another
// can answer; a background run keeps its room; real timeouts in a row rest the offer for minutes, not 30 s; and our own
// cut never opens the circuit for everyone.
const assert = require('assert');
const { boot, request, token, suite, seamServer, ALL } = require('./helpers');
const { createSpendCap, bothRoutes } = require('../server/providers/spend-cap');

const t = suite('slow-offer-first-answer');
const admin = token('live', ALL);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let h, slow, fast;
let mode = 'answer';   // the slow offer: 'answer' (in 1.5 s) | 'hang' (past the 2 s timeout) | 'error' (503)
let onSlowCall = null;   // called when the slow offer receives a request (the run is waiting on it)

async function routeTo(key, model) {
    const r = await request(h.base, 'POST', `/api/v1/routes/${key}/versions`, { tok: admin, body: { primary: { provider: 'slowfree', model }, fallbacks: [{ provider: 'quick' }], timeout_ms: 2000 } });
    assert.strictEqual(r.status, 201, r.text);
    return await h.registry.resolveRoute(key);
}
async function ask(route, latencyClass = 'interactive') {
    const before = slow.calls;
    const t0 = Date.now();
    const out = await h.pool.execute(route, 'generate', { messages: [{ role: 'user', content: 'hi' }], maxTokens: 20 }, { routeKey: route.key, latencyClass });
    return { ms: Date.now() - t0, provider: out.provider, slowCalls: slow.calls - before, tried: out.tried };
}

t.test('boot: a slow free offer first, a quick one next', async () => {
    slow = await seamServer(async () => {
        if (onSlowCall) onSlowCall();
        if (mode === 'error') return { status: 503, body: { error: { message: 'overloaded' } } };
        await wait(mode === 'hang' ? 2600 : 1500);
        return { text: 'slow answer', model: 'gemma-sim', usage: { input: 3, output: 2 } };
    });
    fast = await seamServer(() => ({ text: 'quick answer', model: 'quick-sim', usage: { input: 3, output: 2 } }));
    // The route step back (test/route-step-back.test.js) is off here: it would put the slow offer behind the quick one
    // before the first-answer limit this file measures is ever reached.
    h = await boot({ env: { AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '1', AI_PROVIDER_RETRY_DELAY_MS: '50', AI_BREAKER_FAILURES: '3', AI_FIRST_ANSWER_MS: '300', AI_STEP_BACK_PAUSE_MS: '0' } });
    for (const [key, up] of [['slowfree', slow], ['quick', fast]]) {
        const p = await request(h.base, 'POST', '/api/v1/providers', { tok: admin, body: { key, kind: 'http', auth_mode: 'none', base_url: up.url, capabilities: ['chat', 'generate', 'json'], timeout_ms: 2000 } });
        assert.strictEqual(p.status, 201, p.text);
    }
});

t.test('a person who waits is not kept on a model that timed out: the next model answers, no retry', async () => {
    const route = await routeTo('default.chat', 'gemma-sim');
    mode = 'hang';
    const r = await ask(route);
    assert.strictEqual(r.provider, 'quick', 'the next model answered');
    assert.strictEqual(r.slowCalls, 1, 'the timed-out model was not asked again');
    assert.ok(r.ms < 3500, `one timeout, not two (${r.ms} ms)`);
    console.log(`timeout: answered by the next model in ${r.ms} ms after one 2 s timeout`);
});

t.test('measured slow, a person gets the next model after the first-answer limit; the cut opens no circuit', async () => {
    const route = await h.registry.resolveRoute('default.chat');
    mode = 'answer';
    for (let i = 0; i < 3; i++) {
        const r = await ask(route);   // unmeasured: it gets its whole time and answers (23 s at Gemini's scale)
        assert.strictEqual(r.provider, 'slowfree', JSON.stringify(r.tried));
        assert.ok(r.ms >= 1400, `${r.ms} ms`);
    }
    const times = [];
    for (let i = 0; i < 4; i++) {
        const r = await ask(route);
        assert.strictEqual(r.provider, 'quick', `the next model answers once the first is measured slow: ${JSON.stringify(r.tried)}`);
        assert.strictEqual(r.slowCalls, 1, 'the cut attempt is not retried');
        assert.ok(r.ms < 1000, `a person waited ${r.ms} ms, not the slow model's 1.5 s`);
        assert.match(r.tried[0].error, /while a person waits/);
        times.push(r.ms);
    }
    const health = await h.pool.health('slowfree', 'gemma-sim');
    assert.strictEqual(health.state, 'closed', 'our own cut is not the provider failing');
    console.log(`slow offer: a person waited ${times.join(', ')} ms for the next model's answer (limit 300 ms)`);
});

t.test('measured slow, but the only other offer is excluded: the slow model keeps its whole time and answers', async () => {
    // A caller retrying on another writer (deep-dive/llm.js, Standard Search's answer) excludes the offers that already
    // wrote: an excluded offer is no other model, so the slow one is not cut short for it.
    const route = await h.registry.resolveRoute('default.chat');
    mode = 'answer';
    const before = slow.calls, quickBefore = fast.calls;
    const out = await h.pool.execute(route, 'generate', { messages: [{ role: 'user', content: 'hi' }], maxTokens: 20 }, { routeKey: route.key, latencyClass: 'interactive', excludeOffers: ['quick:'] });
    assert.strictEqual(out.provider, 'slowfree', JSON.stringify(out.tried));
    assert.strictEqual(slow.calls - before, 1);
    assert.strictEqual(fast.calls, quickBefore, 'the excluded offer is never asked');
});

t.test('Stop during a cut attempt cancels the run: the next model is never asked', async () => {
    const route = await h.registry.resolveRoute('default.chat');
    const quickBefore = fast.calls;
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 100);
    await assert.rejects(h.pool.execute(route, 'generate', { messages: [{ role: 'user', content: 'hi' }], maxTokens: 20 }, { routeKey: route.key, latencyClass: 'interactive', signal: stop.signal }),
        (e) => e.code === 'run.cancelled');
    await wait(400);   // past the first-answer limit: nothing moves on after the person left
    assert.strictEqual(fast.calls, quickBefore, 'a stopped run asks no next model');
});

t.test('a background run of the same slow model keeps its room and is answered by it', async () => {
    const route = await h.registry.resolveRoute('default.chat');
    const r = await ask(route, 'background');
    assert.strictEqual(r.provider, 'slowfree', JSON.stringify(r.tried));
    assert.ok(r.ms >= 1400, `${r.ms} ms`);
});

// The next model "can take the run" only when the loop would really call it. A next offer at its concurrency cap (another
// request holds it) or over the person's price ceiling is skipped by the loop, so cutting the slow one there left the
// person with no answer at all where the slow model would have given one.
async function slowThen(key, fallback) {
    const r = await request(h.base, 'POST', `/api/v1/routes/${key}/versions`, { tok: admin, body: { primary: { provider: 'slowfree', model: 'gemma-sim' }, fallbacks: [{ provider: fallback }], timeout_ms: 2000 } });
    assert.strictEqual(r.status, 201, r.text);
    return await h.registry.resolveRoute(key);
}
const askHi = (route, ctx = {}) => h.pool.execute(route, 'generate', { messages: [{ role: 'user', content: 'hi' }], maxTokens: 20 }, { routeKey: route.key, latencyClass: 'interactive', ...ctx });

t.test('a next model at its concurrency cap cannot take the run: the slow model keeps its time and answers', async () => {
    mode = 'answer';
    let release, entered;
    const inside = new Promise((r) => { entered = r; });
    const held = new Promise((r) => { release = r; });
    const capped = await seamServer(async () => { entered(); await held; return { text: 'capped answer', model: 'capped-sim', usage: { input: 3, output: 2 } }; });
    const p = await request(h.base, 'POST', '/api/v1/providers', { tok: admin, body: { key: 'capped', kind: 'http', auth_mode: 'none', base_url: capped.url, capabilities: ['chat', 'generate', 'json'], timeout_ms: 2000, metadata: { traits: { concurrency: 1 } } } });
    assert.strictEqual(p.status, 201, p.text);
    const only = await request(h.base, 'POST', '/api/v1/routes/test.capped-only/versions', { tok: admin, body: { primary: { provider: 'capped' }, timeout_ms: 2000 } });
    assert.strictEqual(only.status, 201, only.text);
    const busy = askHi(await h.registry.resolveRoute('test.capped-only'));   // another person's request holds the one slot
    await inside;
    try {
        const out = await askHi(await slowThen('test.slow-capped', 'capped'));
        assert.strictEqual(out.provider, 'slowfree', JSON.stringify(out.tried));
        assert.strictEqual(out.result.text, 'slow answer');
    } finally { release(); }
    assert.strictEqual((await busy).provider, 'capped');
    await capped.close();
});

t.test('a next model over the person\'s price ceiling cannot take the run: the slow model keeps its time and answers', async () => {
    mode = 'answer';
    const p = await request(h.base, 'POST', '/api/v1/providers', { tok: admin, body: { key: 'pricey', kind: 'http', auth_mode: 'none', base_url: fast.url, capabilities: ['chat', 'generate', 'json'], timeout_ms: 2000, default_model: 'pricey-m' } });
    assert.strictEqual(p.status, 201, p.text);
    const m = await request(h.base, 'POST', '/api/v1/models', { tok: admin, body: { provider_key: 'pricey', model_key: 'pricey-m', type: 'chat', status: 'active', cost: { in_per_mtok: 2, out_per_mtok: 30 } } });
    assert.strictEqual(m.status, 201, m.text);
    const quickBefore = fast.calls;
    const out = await askHi(await slowThen('test.slow-pricey', 'pricey'), { selfSubject: 'user:1', selfPreferences: { only_my_keys: false, free_first: false, price_ceiling_usd_per_mtok: 20 } })
        .catch((e) => { throw new Error(`${e.message}: ${JSON.stringify(e.extra && e.extra.explain && e.extra.explain.attempts)}`); });
    assert.strictEqual(out.provider, 'slowfree', JSON.stringify(out.tried));
    assert.strictEqual(fast.calls, quickBefore, 'the model over the ceiling was never called');
});

// The loop also skips an offer the request's money hook refuses (ctx.onRoute: a spend cap's over_budget, a Balance hold
// that cannot be extended). That cannot be asked ahead (it holds money), so a paid next offer under such a hook cannot
// be counted on: the slow model keeps its time. A hook that never refuses (Exchange's disclosure) keeps the cut.
t.test('a next model the request\'s money cannot cover cannot take the run: the slow model keeps its time and answers', async () => {
    mode = 'answer';
    const m = await request(h.base, 'POST', '/api/v1/models', { tok: admin, body: { provider_key: 'slowfree', model_key: 'gemma-sim', type: 'chat', status: 'active', cost: { in_per_mtok: 0.1, out_per_mtok: 1 } } });
    assert.ok([200, 201].includes(m.status), m.text);
    const route = await slowThen('test.slow-spend', 'pricey');
    const money = createSpendCap(0.0001, { inputTokens: 10 });   // the slow model's 20 words fit; pricey's at 30/Mtok do not
    const quickBefore = fast.calls;
    const out = await askHi(route, { onRoute: bothRoutes(null, money.onRoute) })
        .catch((e) => { throw new Error(`${e.message}: ${JSON.stringify(e.extra && e.extra.explain && e.extra.explain.attempts)}`); });
    assert.strictEqual(out.provider, 'slowfree', JSON.stringify(out.tried));
    assert.strictEqual(out.result.text, 'slow answer');
    assert.strictEqual(fast.calls, quickBefore, 'the model over the budget was never called');

    // A hook that says it never refuses an offer (the run's disclosure without a Balance session) keeps the cut.
    const disclose = Object.assign(async () => null, { mayRefuse: false });
    const cut = await askHi(route, { onRoute: disclose });
    assert.strictEqual(cut.provider, 'pricey', JSON.stringify(cut.tried));
    assert.match(cut.tried[0].error, /while a person waits/);
});

t.test('the next model\'s only slot taken while the slow one waits: no cut, the slow model answers', async () => {
    mode = 'answer';
    let release, entered;
    const inside = new Promise((r) => { entered = r; });
    const held = new Promise((r) => { release = r; });
    const capped = await seamServer(async () => { entered(); await held; return { text: 'capped answer', model: 'capped-sim', usage: { input: 3, output: 2 } }; });
    const p = await request(h.base, 'POST', '/api/v1/providers', { tok: admin, body: { key: 'capped2', kind: 'http', auth_mode: 'none', base_url: capped.url, capabilities: ['chat', 'generate', 'json'], timeout_ms: 2000, metadata: { traits: { concurrency: 1 } } } });
    assert.strictEqual(p.status, 201, p.text);
    const only = await request(h.base, 'POST', '/api/v1/routes/test.capped2-only/versions', { tok: admin, body: { primary: { provider: 'capped2' }, timeout_ms: 2000 } });
    assert.strictEqual(only.status, 201, only.text);
    const busyRoute = await h.registry.resolveRoute('test.capped2-only');
    const route = await slowThen('test.slow-capped2', 'capped2');
    // The slot is free when the slow call starts; another person's request takes it while this one waits for its first word.
    let busy = null;
    onSlowCall = () => { onSlowCall = null; busy = askHi(busyRoute); };
    try {
        const out = await askHi(route).catch((e) => { throw new Error(`${e.message}: ${JSON.stringify(e.extra && e.extra.explain && e.extra.explain.attempts)}`); });
        assert.strictEqual(out.provider, 'slowfree', JSON.stringify(out.tried));
        assert.strictEqual(out.result.text, 'slow answer');
    } finally { onSlowCall = null; await inside; release(); }
    assert.strictEqual((await busy).provider, 'capped2');
    await capped.close();
});

t.test('real timeouts in a row rest the model for minutes; other failures keep the 30 s pause', async () => {
    const route = await routeTo('default.json', 'gemma-31b-sim');
    mode = 'hang';
    for (let i = 0; i < 3; i++) assert.strictEqual((await ask(route)).provider, 'quick');
    const rested = await h.pool.health('slowfree', 'gemma-31b-sim');
    assert.strictEqual(rested.state, 'open');
    assert.strictEqual(rested.backoff_ms, 5 * 60000, 'three timeouts in a row rest it five minutes');
    const r = await ask(route);
    assert.strictEqual(r.slowCalls, 0, 'a resting model is not asked');
    assert.ok(r.ms < 500, `${r.ms} ms`);

    const errors = await routeTo('default.messages', 'gemma-err-sim');
    mode = 'error';
    for (let i = 0; i < 3; i++) assert.strictEqual((await ask(errors)).provider, 'quick');
    const paused = await h.pool.health('slowfree', 'gemma-err-sim');
    assert.strictEqual(paused.state, 'open');
    assert.strictEqual(paused.backoff_ms, 30000, 'a run of 5xx answers keeps the first 30 s pause');
});

t.test('shutdown', async () => { await h.stop(); await slow.close(); await fast.close(); });

t.run();
