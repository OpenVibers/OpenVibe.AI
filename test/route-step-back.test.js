'use strict';
// 2027-01-01 (the owner, on the admin's "What it cost": "so many failed"). On default.json Gemini's free Gemma 4 answered
// 175 times in a day in 21 to 24 s and ran into the 30 s limit 160 times; each time the caller waited half a minute and
// then another provider answered. Scaled down here: the limit is 2 s, the slow offer answers late (1.7 s, over 80 % of
// it), in time (50 ms) or hangs past it. A candidate that is often too slow on a route goes behind the ones that answer
// in time for a caller who waits, stays first for a call that may wait, and comes back by itself through one trial at a
// time after a pause. The admin's costs count an attempt another one answered after as stepped_in, not failed.
const assert = require('assert');
const { boot, request, token, suite, seamServer, fixedClock, ALL } = require('./helpers');
const { createOwnerConfig } = require('../server/owner-config');

const t = suite('route-step-back');
const admin = token('live', ALL);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const PAUSE = 60000;
const clock = fixedClock('2027-01-01T10:00:00.000Z');
let h, slow, fast;
let mode = 'late';   // the slow offer: 'late' (1.7 s) | 'quick' (50 ms) | 'hang' (past the 2 s limit) | 'held' (until let go)
let onSlowCall = null;
let letGo = null;

async function routeTo(key) {
    const r = await request(h.base, 'POST', `/api/v1/routes/${key}/versions`, { tok: admin, body: { primary: { provider: 'slowfree', model: 'gemma-sim' }, fallbacks: [{ provider: 'quick' }], timeout_ms: 2000 } });
    assert.strictEqual(r.status, 201, r.text);
    return await h.registry.resolveRoute(key);
}
async function ask(route, latencyClass = 'interactive') {
    const before = slow.calls;
    const t0 = Date.now();
    const out = await h.pool.execute(route, 'generate', { messages: [{ role: 'user', content: 'hi' }], maxTokens: 20 }, { routeKey: route.key, latencyClass });
    return { ms: Date.now() - t0, provider: out.provider, slowCalls: slow.calls - before, out };
}
/** Four interactive attempts, two of them late (one answered late, one ran into the limit): half → it steps back. */
async function makeSlow(route) {
    for (const m of ['quick', 'late', 'quick']) {
        mode = m;
        assert.strictEqual((await ask(route)).provider, 'slowfree');
    }
    mode = 'hang';
    const still = await ask(route);   // 1 late of 3 so far: still first; this one runs into the limit
    assert.strictEqual(still.slowCalls, 1, 'still asked first before half of its attempts were late');
    assert.strictEqual(still.provider, 'quick', 'the quick one answered after the timeout');
}

t.test('boot: a slow free offer first, a quick one next', async () => {
    slow = await seamServer(async () => {
        if (onSlowCall) onSlowCall();
        if (mode === 'held') await new Promise((r) => { letGo = r; });
        else await wait(mode === 'hang' ? 2300 : mode === 'late' ? 1700 : 50);
        return { text: 'slow answer', model: 'gemma-sim', usage: { input: 3, output: 2 } };
    });
    fast = await seamServer(() => ({ text: 'quick answer', model: 'quick-sim', usage: { input: 3, output: 2 } }));
    // The first-answer limit is off here, so only the step back decides the order.
    h = await boot({ clock, env: { AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0', AI_BREAKER_FAILURES: '50', AI_FIRST_ANSWER_MS: '0', AI_STEP_BACK_PAUSE_MS: String(PAUSE) } });
    for (const [key, up] of [['slowfree', slow], ['quick', fast]]) {
        const p = await request(h.base, 'POST', '/api/v1/providers', { tok: admin, body: { key, kind: 'http', auth_mode: 'none', base_url: up.url, capabilities: ['chat', 'generate', 'json'], timeout_ms: 2000 } });
        assert.strictEqual(p.status, 201, p.text);
    }
});

t.test('half of its attempts late or timed out: a caller who waits gets the one that answers in time first', async () => {
    const route = await routeTo('default.json');
    await makeSlow(route);
    const times = [];
    for (let i = 0; i < 3; i++) {
        const r = await ask(route);
        assert.strictEqual(r.provider, 'quick', JSON.stringify(r.out.tried));
        assert.strictEqual(r.slowCalls, 0, 'the slow one is not asked while the quick one answers');
        assert.ok(r.ms < 1500, `the caller waited ${r.ms} ms, not the 2 s limit`);
        times.push(r.ms);
    }
    console.log(`stepped back: a caller waited ${times.join(', ')} ms (limit 2000 ms)`);
});

t.test('the answer says nothing new: no step-back field in the answer or its explain', async () => {
    const r = await ask(await h.registry.resolveRoute('default.json'));
    assert.ok(!/step|slow/i.test(JSON.stringify(Object.keys(r.out))), Object.keys(r.out).join(','));
    assert.ok(!/step_?back|stepped/i.test(JSON.stringify(r.out.explain || {})));
});

t.test('a call that may wait keeps it first, with its longer limit', async () => {
    mode = 'late';
    const r = await ask(await h.registry.resolveRoute('default.json'), 'background');
    assert.strictEqual(r.provider, 'slowfree', JSON.stringify(r.out.tried));
    assert.strictEqual(r.slowCalls, 1);
});

t.test('after the pause one trial at a time: an answer in time brings it back', async () => {
    const route = await h.registry.resolveRoute('default.json');
    clock.advance(PAUSE + 1000);
    mode = 'held';
    let reached;
    const atSlow = new Promise((r) => { reached = r; });
    onSlowCall = () => reached();
    const trial = ask(route);
    await atSlow;
    onSlowCall = null;
    const during = await ask(route);   // the trial is out: this caller is not a second one
    assert.strictEqual(during.provider, 'quick');
    assert.strictEqual(during.slowCalls, 0, 'one trial at a time');
    mode = 'quick';
    letGo();   // the trial answers now, well inside its limit
    const tr = await trial;
    assert.strictEqual(tr.provider, 'slowfree', 'the trial asked it in its own place');
    const back = await ask(route);
    assert.strictEqual(back.provider, 'slowfree', 'an answer in time brought it back first');
    assert.strictEqual(back.slowCalls, 1);
});

t.test('a late trial steps it back for another pause', async () => {
    const route = await routeTo('test.steps-again');
    await makeSlow(route);
    assert.strictEqual((await ask(route)).slowCalls, 0, 'stepped back');
    clock.advance(PAUSE + 1000);
    mode = 'late';
    const trial = await ask(route);
    assert.strictEqual(trial.provider, 'slowfree');
    assert.strictEqual(trial.slowCalls, 1, 'the trial asked it');
    const after = await ask(route);
    assert.strictEqual(after.provider, 'quick');
    assert.strictEqual(after.slowCalls, 0, 'late again: behind for another pause');
});

t.test('measured per route: the same model on another route keeps its place', async () => {
    mode = 'quick';
    const r = await ask(await routeTo('test.other-route'));
    assert.strictEqual(r.provider, 'slowfree');
});

t.test('What it cost: an attempt another one answered after is stepped_in; one nobody answered after is failed', async () => {
    const at = new Date(clock.now() - 60000).toISOString();
    const run = (id, status) => h.db.prepare(`INSERT INTO runs (id, workflow_key, workflow_version, status, requester_type, requester_id, input, input_hash, created_at)
        VALUES (?, 'test.wf', 1, ?, 'service', 'live', '{}', 'h', ?)`).run(id, status, at);
    const req = (runId, seq, provider, model, status) => h.db.prepare(`INSERT INTO requests (run_id, seq, operation, provider_key, model_key, status, latency_ms, created_at)
        VALUES (?, ?, 'generate', ?, ?, ?, 30042, ?)`).run(runId, seq, provider, model, status, at);
    await run('run_stepped', 'succeeded');
    await req('run_stepped', 0, 'gemsim', 'gemma-a', 'timeout');
    await req('run_stepped', 1, 'gemsim', 'gemma-b', 'error');
    await req('run_stepped', 2, 'othersim', 'm', 'ok');
    await run('run_failed', 'failed');
    await req('run_failed', 0, 'othersim', 'm', 'ok');   // an earlier step answered; the last attempt nobody answered after
    await req('run_failed', 1, 'gemsim', 'gemma-a', 'timeout');
    await req(null, 0, 'gemsim', 'gemma-a', 'error');    // an old row with no run is read as it is: failed
    const costs = await createOwnerConfig({ db: h.db, registry: h.registry, clock }).costs('24h');
    const gem = costs.by_provider.find((p) => p.provider === 'gemsim');
    assert.ok(gem, JSON.stringify(costs.by_provider));
    assert.deepStrictEqual({ failures: gem.failures, stepped_in: gem.stepped_in, failed: gem.failed }, { failures: 4, stepped_in: 2, failed: 2 });
    const a = gem.by_model.find((m) => m.model === 'gemma-a');
    assert.deepStrictEqual({ failures: a.failures, stepped_in: a.stepped_in, failed: a.failed }, { failures: 3, stepped_in: 1, failed: 2 });
    const other = costs.by_provider.find((p) => p.provider === 'othersim');
    assert.ok(!other || (other.failed === 0 && other.stepped_in === 0));
});

t.test('shutdown', async () => { await h.stop(); await slow.close(); await fast.close(); });

t.run();
