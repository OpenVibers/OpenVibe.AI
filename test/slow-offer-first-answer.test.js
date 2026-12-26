'use strict';
// 12-23 (the owner): Gemini's free Gemma 4 26B answered 829 times in a week and ran into the 30 s timeout 1,230 times
// (median answer 23 s), and a timeout was retried, so a person waited a minute before the next model was asked.
// Scaled down here: the provider's timeout is 2 s, the slow offer answers in 1.5 s or hangs, the first-answer limit is
// 0.3 s. A person who waits is never kept a whole timeout (nor a retried one) on a model measured slow while another
// can answer; a background run keeps its room; real timeouts in a row rest the offer for minutes, not 30 s; and our own
// cut never opens the circuit for everyone.
const assert = require('assert');
const { boot, request, token, suite, seamServer, ALL } = require('./helpers');

const t = suite('slow-offer-first-answer');
const admin = token('live', ALL);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let h, slow, fast;
let mode = 'answer';   // the slow offer: 'answer' (in 1.5 s) | 'hang' (past the 2 s timeout) | 'error' (503)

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
        if (mode === 'error') return { status: 503, body: { error: { message: 'overloaded' } } };
        await wait(mode === 'hang' ? 2600 : 1500);
        return { text: 'slow answer', model: 'gemma-sim', usage: { input: 3, output: 2 } };
    });
    fast = await seamServer(() => ({ text: 'quick answer', model: 'quick-sim', usage: { input: 3, output: 2 } }));
    h = await boot({ env: { AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '1', AI_PROVIDER_RETRY_DELAY_MS: '50', AI_BREAKER_FAILURES: '3', AI_FIRST_ANSWER_MS: '300' } });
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
