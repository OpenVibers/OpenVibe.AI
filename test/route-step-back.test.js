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
let down = false;   // the quick ones answer 500

async function routeTo(key) {
    const r = await request(h.base, 'POST', `/api/v1/routes/${key}/versions`, { tok: admin, body: { primary: { provider: 'slowfree', model: 'gemma-sim' }, fallbacks: [{ provider: 'quick' }], timeout_ms: 2000 } });
    assert.strictEqual(r.status, 201, r.text);
    return await h.registry.resolveRoute(key);
}
async function ask(route, latencyClass = 'interactive', more = {}) {
    const before = slow.calls;
    const t0 = Date.now();
    const out = await h.pool.execute(route, 'generate', { messages: [{ role: 'user', content: 'hi' }], maxTokens: 20 }, { routeKey: route.key, latencyClass, ...more });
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
    fast = await seamServer(() => (down ? { status: 500, body: { error: 'down' } } : { text: 'quick answer', model: 'quick-sim', usage: { input: 3, output: 2 } }));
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

t.test('a pause shorter than a call: the trial still holds the place until it ends', async () => {
    const route = await routeTo('test.held-trial');
    await makeSlow(route);
    const was = h.config.routing.stepBackPauseMs;
    h.config.routing.stepBackPauseMs = 1000;
    try {
        mode = 'late';
        clock.advance(PAUSE + 1000);
        assert.strictEqual((await ask(route)).provider, 'slowfree', 'late again: behind for one second now');
        clock.advance(1001);
        mode = 'held';
        let reached;
        const atSlow = new Promise((ok) => { reached = ok; });
        onSlowCall = () => reached();
        const trial = ask(route);
        await atSlow;
        onSlowCall = null;
        clock.advance(1000);   // the pause is over again while the trial, with its limit of two seconds, is still out
        const during = await ask(route);
        assert.deepStrictEqual([during.provider, during.slowCalls], ['quick', 0], 'no second caller beside the trial');
        mode = 'quick';
        letGo();
        await trial;
    } finally { h.config.routing.stepBackPauseMs = was; }
});

t.test('one attempt asked for is one: no second call to the one that stepped back', async () => {
    const route = await routeTo('test.one-call');
    await makeSlow(route);
    mode = 'quick';
    down = true;
    try {
        const before = slow.calls;
        await assert.rejects(ask(route, 'interactive', { singleAttempt: true }));
        assert.strictEqual(slow.calls, before, 'the slow one was not asked as well');
        assert.strictEqual((await ask(route)).provider, 'slowfree', 'an ordinary call still reaches it after the others failed');
    } finally { down = false; }
});

t.test('measured per route: the same model on another route keeps its place', async () => {
    mode = 'quick';
    const r = await ask(await routeTo('test.other-route'));
    assert.strictEqual(r.provider, 'slowfree');
});

t.test('stepped back, and the quick ones ahead of it use up the three attempts: it is still asked, as it was before', async () => {
    // 2027-01-01 review: the chain stops after three attempts. Behind three quick offers that all answered 500, the
    // stepped-back one was never asked and the caller got provider.unavailable; in its own place it was asked first.
    const more = [];
    for (const key of ['quick2', 'quick3']) {
        const up = await seamServer(() => (down ? { status: 500, body: { error: 'down' } } : { text: 'quick answer', model: 'quick-sim', usage: { input: 3, output: 2 } }));
        more.push(up);
        const p = await request(h.base, 'POST', '/api/v1/providers', { tok: admin, body: { key, kind: 'http', auth_mode: 'none', base_url: up.url, capabilities: ['chat', 'generate', 'json'], timeout_ms: 2000 } });
        assert.strictEqual(p.status, 201, p.text);
    }
    try {
        const r = await request(h.base, 'POST', '/api/v1/routes/test.budget/versions', { tok: admin, body: { primary: { provider: 'slowfree', model: 'gemma-sim' }, fallbacks: [{ provider: 'quick' }, { provider: 'quick2' }, { provider: 'quick3' }], timeout_ms: 2000 } });
        assert.strictEqual(r.status, 201, r.text);
        const route = await h.registry.resolveRoute('test.budget');
        await makeSlow(route);
        mode = 'quick';
        const behind = await ask(route);
        assert.strictEqual(behind.slowCalls, 0, 'stepped back');
        down = true;
        const out = await ask(route).then((x) => x, (e) => ({ error: e.code || e.message }));
        assert.strictEqual(out.provider, 'slowfree', JSON.stringify(out.error || (out.out && out.out.tried)));
        assert.strictEqual(out.slowCalls, 1);
    } finally {
        down = false;
        for (const up of more) await up.close();
    }
});

t.test('What it cost: an attempt a later one of the same call answered after is stepped_in; anything else is failed', async () => {
    const at = new Date(clock.now() - 60000).toISOString();
    const run = (id, status) => h.db.prepare(`INSERT INTO runs (id, workflow_key, workflow_version, status, requester_type, requester_id, input, input_hash, created_at)
        VALUES (?, 'test.wf', 1, ?, 'service', 'live', '{}', 'h', ?)`).run(id, status, at);
    const req = (runId, seq, provider, model, status, prompt = 'p1', operation = 'generate') => h.db.prepare(`INSERT INTO requests (run_id, seq, operation, provider_key, model_key, route_key, prompt_hash, status, latency_ms, created_at)
        VALUES (?, ?, ?, ?, ?, 'default.json', ?, ?, 30042, ?)`).run(runId, seq, operation, provider, model, prompt, status, at);
    await run('run_stepped', 'succeeded');
    await req('run_stepped', 0, 'gemsim', 'gemma-a', 'timeout');   // stepped in: seq 2 answered the same call
    await req('run_stepped', 1, 'gemsim', 'gemma-b', 'error');     // stepped in
    await req('run_stepped', 2, 'othersim', 'm', 'ok');
    await run('run_failed', 'failed');
    await req('run_failed', 0, 'othersim', 'm', 'ok');   // an earlier step answered; the last attempt nobody answered after
    await req('run_failed', 1, 'gemsim', 'gemma-a', 'timeout');     // failed
    await req(null, 0, 'gemsim', 'gemma-a', 'error');    // an old row with no run: failed
    // A deep dive: several calls on one route in one run, a failed one left as a warning, three read at once, capture rows.
    await run('run_dive', 'succeeded');
    await req('run_dive', 0, 'gemsim', 'gemma-a', 'timeout', 'choose');   // failed: call "choose" got an error
    await req('run_dive', 1, 'othersim', 'm', 'error', 'choose');         // failed: nothing answered "choose"
    await req('run_dive', 2, 'gemsim', 'gemma-a', 'ok', 'page-1');        // the next call answered, not this one
    await req('run_dive', 3, 'gemsim', 'gemma-a', 'timeout', 'page-2');   // failed: read at once with page-3
    await req('run_dive', 4, 'othersim', 'm', 'ok', 'page-3');
    await req('run_dive', 5, 'gemsim', 'gemma-b', 'timeout', 'page-4');   // stepped in: the same call asked again
    await req('run_dive', 6, 'gemsim', 'gemma-b', 'ok', 'page-4');
    await req('run_dive', 7, 'gemsim', 'gemma-a', 'error', null);         // no prompt hash: cannot be tied to its call
    await req('run_dive', 8, 'othersim', 'm', 'ok', null);
    await req('run_dive', 100000, 'capture', null, 'ok', null, 'capture');
    const costs = await createOwnerConfig({ db: h.db, registry: h.registry, clock }).costs('24h');
    const gem = costs.by_provider.find((p) => p.provider === 'gemsim');
    assert.ok(gem, JSON.stringify(costs.by_provider));
    // `failures` is what the owner's page shows as "failed": only what the caller got as an error.
    const pick = (x) => ({ failures: x.failures, failed: x.failed, stepped_in: x.stepped_in, attempts_failed: x.attempts_failed });
    assert.deepStrictEqual(pick(gem), { failures: 5, failed: 5, stepped_in: 3, attempts_failed: 8 });
    assert.deepStrictEqual(pick(gem.by_model.find((m) => m.model === 'gemma-a')), { failures: 5, failed: 5, stepped_in: 1, attempts_failed: 6 });
    assert.deepStrictEqual(pick(gem.by_model.find((m) => m.model === 'gemma-b')), { failures: 0, failed: 0, stepped_in: 2, attempts_failed: 2 });
    const other = costs.by_provider.find((p) => p.provider === 'othersim');
    assert.deepStrictEqual(pick(other), { failures: 1, failed: 1, stepped_in: 0, attempts_failed: 1 });
});

t.test('shutdown', async () => { await h.stop(); await slow.close(); await fast.close(); });

t.run();
