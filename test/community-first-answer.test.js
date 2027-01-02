'use strict';
// Community machines get the same first-answer limit as network offers (#1083's next step): a person who waits is not
// kept on a machine measured slow while the network can take the run. Scaled down: the machine answers in 0.8 s, the
// limit is 0.3 s, a quick network provider answers at once. The machine keeps its whole time for a background run and
// when the network cannot answer, or when no network model can do the job (its context window too small); a late answer
// of a cut machine is never recorded; a Stop asks no one, and a machine answer that arrives after Stop is dropped.
const assert = require('assert');
const { boot, request, token, suite, seamServer, ALL } = require('./helpers');
const { createCommunity } = require('../server/community');

const t = suite('community-first-answer');
const admin = token('live', ALL);
const owner = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2A1';
const machine = 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2D1';
const ANSWER_MS = 800;
let answerMs = ANSWER_MS;   // how long the machine takes to answer the person's prompt
let verificationMs = 0;
let verificationAborts = 0;
let ignoreStop = false;     // a machine that answers whatever its call's signal says: at once after an abort
let onPrompt = null;        // called when the person's prompt reaches the machine
let h, real, quick, route;
const seen = [];   // each prompt the machine got: { signal, aborted, answered }

const offer = { offer_id: `ai:${machine}`, machine_id: machine, owner, models: ['slow-model'], hours: { start: '00:00', end: '00:00', tz: 'UTC' },
    concurrency: 4, price: { in_per_million: 0, out_per_million: 0 }, audience: 'everyone', group: null, ready: true, health: { status: 'up' } };
let offered = offer;

const machines = { enabled: true, chat: async (req) => {
    const said = req.messages.at(-1).content;
    // Normally canaries answer at once. The cold-verification test holds the dummy reply.
    if (verificationMs && (said.includes('OPENVIBE-CANARY') || said.includes('17 + 25') || said.includes('canary-ok'))) {
        await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, verificationMs);
            req.signal.addEventListener('abort', () => {
                clearTimeout(timer);
                verificationAborts++;
                reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            }, { once: true });
        });
    }
    if (said.includes('OPENVIBE-CANARY')) return { text: 'OPENVIBE-CANARY-7F3A', model: req.model, usage: { input: 1, output: 1 } };
    if (said.includes('17 + 25')) return { text: '42', model: req.model, usage: { input: 1, output: 1 } };
    if (said.includes('canary-ok')) return { text: 'canary-ok', model: req.model, usage: { input: 1, output: 1 } };
    const one = { aborted: false, answered: false };
    seen.push(one);
    if (onPrompt) onPrompt();
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { one.answered = true; resolve(); }, answerMs);
        req.signal.addEventListener('abort', () => {
            one.aborted = true;
            if (ignoreStop) { clearTimeout(timer); setImmediate(() => { one.answered = true; resolve(); }); return; }
            clearTimeout(timer);
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        }, { once: true });
    });
    return { text: 'from a slow machine', model: req.model, usage: { input: 10, output: 5 } };
} };

async function ask(runId, { latencyClass = 'interactive', signal, content = 'hello' } = {}) {
    const t0 = Date.now();
    const out = await h.pool.execute(route, 'chat', { messages: [{ role: 'user', content }], maxTokens: 20 },
        { routeKey: route.key, latencyClass, communityOptIn: true, communityFree: true, runId, ...(signal ? { signal } : {}) });
    return { ms: Date.now() - t0, provider: out.provider, tried: out.tried || [] };
}
const usageOf = async (runId) => (await h.db.prepare('SELECT COUNT(*)::int AS n FROM community_usage WHERE request_id = ?').get(runId)).n;

t.test('boot: a community machine that answers in 0.8 s, a quick network provider, a 0.3 s first-answer limit', async () => {
    quick = await seamServer(() => ({ text: 'quick answer', model: 'quick-sim', usage: { input: 3, output: 2 } }));
    h = await boot({ env: { AI_STUB_FALLBACK: 'false', AI_FIRST_ANSWER_MS: '300' },
        community: { execute: (args) => real.execute(args), kudosBonus: async () => 0 } });
    real = createCommunity({ db: h.db, config: { ...h.config, networkInternalUrl: 'http://network.test', community: { enabled: true, refreshMs: 1, spotRate: 0 } },
        env: {}, tokens: { getToken: async () => 'test-token' }, machines, log: { warn() {} }, random: () => 0,
        fetchImpl: async (url) => {
            const asked = new URL(String(url));
            if (asked.pathname === '/internal/identity/resolve') return { ok: true, json: async () => ({ subject: { id: asked.searchParams.get('subject_id') } }) };
            return { ok: true, json: async () => ({ offers: [offered] }) };
        } });
    const p = await request(h.base, 'POST', '/api/v1/providers', { tok: admin, body: { key: 'quick', kind: 'http', auth_mode: 'none', base_url: quick.url, capabilities: ['chat', 'generate'], timeout_ms: 2000 } });
    assert.strictEqual(p.status, 201, p.text);
    const r = await request(h.base, 'POST', '/api/v1/routes/default.chat/versions', { tok: admin, body: { primary: { provider: 'quick' }, timeout_ms: 2000 } });
    assert.strictEqual(r.status, 201, r.text);
    route = await h.registry.resolveRoute('default.chat');
});

t.test('unmeasured, the machine keeps its whole time and answers', async () => {
    for (let i = 0; i < 4; i++) {
        const r = await ask(`warm-${i}`);
        assert.match(r.provider, /^community:/, JSON.stringify(r.tried));
        assert.ok(r.ms >= ANSWER_MS - 50, `${r.ms} ms`);
    }
});

t.test('measured slow, a person gets the network after the limit; the late answer is dropped, nothing recorded', async () => {
    const calls = quick.calls;
    const r = await ask('cut-1');
    assert.strictEqual(r.provider, 'quick', `the network answers once the machine is measured slow: ${JSON.stringify(r.tried)}`);
    assert.strictEqual(quick.calls, calls + 1);
    assert.ok(r.ms < ANSWER_MS - 100, `a person waited ${r.ms} ms, not the machine's ${ANSWER_MS} ms`);
    const tried = r.tried.find((x) => x.provider === 'community');
    assert.ok(tried, JSON.stringify(r.tried));
    assert.match(tried.error, /while a person waits/);
    assert.strictEqual(seen.at(-1).aborted, true, 'the call to the machine was ended');
    await new Promise((resolve) => setTimeout(resolve, ANSWER_MS));
    assert.strictEqual(seen.at(-1).answered, false, 'no late answer');
    assert.strictEqual(await usageOf('cut-1'), 0, 'a cut answer earns and charges nothing');
    console.log(`community machine measured slow: a person waited ${r.ms} ms for the network (limit 300 ms, machine ${ANSWER_MS} ms)`);
});

t.test('a background run keeps the machine and its whole time', async () => {
    const r = await ask('bg-1', { latencyClass: 'background' });
    assert.match(r.provider, /^community:/, JSON.stringify(r.tried));
    assert.ok(r.ms >= ANSWER_MS - 50, `${r.ms} ms`);
    assert.strictEqual(await usageOf('bg-1'), 1);
});

t.test('context-edge: the network counts only a model that can do the job (1535/1536/1537 tokens of window)', async () => {
    // One 4095-character user message and no system: 1024 tokens of prompt plus 512 for the answer (task.js min_context)
    // needs a window of 1536. A 1535-token model is dropped by the ranking, so it is no one to cut the machine for.
    const content = 'x'.repeat(4095);
    const pin = async (primary) => {
        const v = await request(h.base, 'POST', '/api/v1/routes/default.chat/versions', { tok: admin, body: { primary, timeout_ms: 2000 } });
        assert.strictEqual(v.status, 201, v.text);
        route = await h.registry.resolveRoute('default.chat');
    };
    await pin({ provider: 'quick', model: 'quick-sim' });
    try {
        for (const [window, expected] of [[1535, 'community'], [1536, 'quick'], [1537, 'quick']]) {
            await h.registry.upsertModel({ provider_key: 'quick', model_key: 'quick-sim', type: 'chat', status: 'active', context_window: window }, { actor: 'test' });
            const calls = quick.calls;
            const r = await ask(`edge-${window}`, { content });
            if (expected === 'community') {
                assert.match(r.provider, /^community:/, `window ${window}: ${JSON.stringify(r.tried)}`);
                assert.ok(r.ms >= ANSWER_MS - 50, `window ${window}: the machine kept its whole time, ${r.ms} ms`);
                assert.strictEqual(seen.at(-1).aborted, false, `window ${window}: the machine was not cut`);
                assert.strictEqual(quick.calls, calls);
                assert.strictEqual(await usageOf(`edge-${window}`), 1);
            } else {
                assert.strictEqual(r.provider, 'quick', `window ${window}: ${JSON.stringify(r.tried)}`);
                assert.strictEqual(seen.at(-1).aborted, true, `window ${window}: the machine was cut`);
                assert.strictEqual(quick.calls, calls + 1);
                assert.strictEqual(await usageOf(`edge-${window}`), 0);
            }
        }
    } finally {
        await h.registry.upsertModel({ provider_key: 'quick', model_key: 'quick-sim', type: 'chat', status: 'active', context_window: 8192 }, { actor: 'test' });
        await pin({ provider: 'quick' });
    }
});

t.test('a Stop during the cut attempt ends the run and asks no network model', async () => {
    const calls = quick.calls;
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 100);
    await assert.rejects(() => ask('stop-1', { signal: stop.signal }), (err) => err.code === 'run.cancelled');
    assert.strictEqual(quick.calls, calls, 'no network model was asked after Stop');
    assert.strictEqual(await usageOf('stop-1'), 0);
});

t.test('stop-before-limit: a Stop before the limit is passed to the machine; its answer after Stop is dropped', async () => {
    // Stop 50 ms into the call to the machine, which would answer at 200 ms, and does (ignoring its signal) right after
    // the Stop: either way before the 300 ms cut. Timed from the prompt's arrival, not the run's start (canaries first).
    answerMs = 200;
    ignoreStop = true;
    const stop = new AbortController();
    try {
        const calls = quick.calls;
        onPrompt = () => setTimeout(() => stop.abort(), 50);
        await assert.rejects(() => ask('stop-2', { signal: stop.signal }), (err) => err.code === 'run.cancelled');
        assert.strictEqual(seen.at(-1).aborted, true, 'the Stop reached the call to the machine');
        assert.strictEqual(seen.at(-1).answered, true, 'the machine did answer, after Stop');
        assert.strictEqual(quick.calls, calls, 'no network model was asked after Stop');
        assert.strictEqual(await usageOf('stop-2'), 0, 'an answer after Stop earns and charges nothing');
        // The same call without Stop: the machine answers once, inside the limit.
        onPrompt = null;
        answerMs = 50;
        const r = await ask('stop-3');
        assert.match(r.provider, /^community:/, JSON.stringify(r.tried));
        assert.strictEqual(seen.at(-1).aborted, false);
        assert.strictEqual(quick.calls, calls);
        assert.strictEqual(await usageOf('stop-3'), 1);
    } finally {
        answerMs = ANSWER_MS;
        ignoreStop = false;
        onPrompt = null;
    }
});

t.test('late-success-after-cut: a machine that answers after the cut fired is still cut; the network answers once', async () => {
    // No Stop: only the 300 ms cut aborts the call, and the machine (ignoring its signal) answers right after it.
    ignoreStop = true;
    try {
        const calls = quick.calls;
        const r = await ask('late-1');
        assert.strictEqual(r.provider, 'quick', `the answer after the cut is not taken: ${JSON.stringify(r.tried)}`);
        assert.strictEqual(seen.at(-1).aborted, true, 'the cut reached the call to the machine');
        assert.strictEqual(seen.at(-1).answered, true, 'the machine did answer, after the cut');
        assert.strictEqual(quick.calls, calls + 1, 'the network answered once');
        assert.match(r.tried.find((x) => x.provider === 'community')?.error || '', /first-answer limit|while a person waits/);
        assert.strictEqual(await usageOf('late-1'), 0, 'an answer after the cut earns and charges nothing');
        // The same machine answering at 200 ms, inside the limit: it answers once, nothing cut.
        answerMs = 200;
        const ok = await ask('late-2');
        assert.match(ok.provider, /^community:/, JSON.stringify(ok.tried));
        assert.strictEqual(seen.at(-1).aborted, false);
        assert.strictEqual(quick.calls, calls + 1);
        assert.strictEqual(await usageOf('late-2'), 1);
    } finally {
        answerMs = ANSWER_MS;
        ignoreStop = false;
    }
});

t.test('measured slow, but the network cannot take the run: the machine keeps its whole time and answers', async () => {
    const off = await request(h.base, 'POST', '/api/v1/providers/quick/disable', { tok: admin });
    assert.strictEqual(off.status, 200, off.text);
    try {
        const r = await ask('alone-1');
        assert.match(r.provider, /^community:/, JSON.stringify(r.tried));
        assert.ok(r.ms >= ANSWER_MS - 50, `${r.ms} ms`);
        assert.strictEqual(seen.at(-1).aborted, false);
        assert.strictEqual(await usageOf('alone-1'), 1);
    } finally {
        await request(h.base, 'POST', '/api/v1/providers/quick/enable', { tok: admin });
    }
});

t.test('cold verification is bounded while someone waits, and a later verified answer still works', async () => {
    const coldMachine = 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2D2';
    // Give this case its own synthetic offer; earlier warm samples/verification are unchanged.
    offered = { ...offer, machine_id: coldMachine, offer_id: `ai:${coldMachine}` };
    const calls = quick.calls;
    const prompts = seen.length;
    verificationMs = 800;
    try {
        await new Promise((resolve) => setTimeout(resolve, 5)); // the fixture's 1 ms offer snapshot
        const r = await ask('cold-wait');
        assert.strictEqual(r.provider, 'quick', 'a cold verification must not hold the waiting person');
        assert.strictEqual(verificationAborts, 1, 'the unfinished verification received the cut');
        assert.strictEqual(seen.length, prompts, 'no unverified prompt went to the machine');
        assert.strictEqual(quick.calls, calls + 1);
        const state = await h.db.prepare('SELECT status FROM community_offers WHERE machine_id = ?').get(coldMachine);
        assert.notStrictEqual(state?.status, 'verified', 'the cut cannot be evidence of verification');
        assert.notStrictEqual(state?.status, 'failed', 'a deliberate wait limit is not a failed verification');
        verificationMs = 0;
        const r2 = await ask('cold-verified', { latencyClass: 'background' });
        assert.match(r2.provider, /^community:/, 'the full later verification is still required and can complete');
        assert.strictEqual(seen.length, prompts + 1);
        assert.strictEqual((await h.db.prepare('SELECT status FROM community_offers WHERE machine_id = ?').get(coldMachine)).status, 'verified');
    } finally {
        verificationMs = 0;
        offered = offer;
    }
});

t.test('stop', async () => { await h.stop(); await quick.close(); });

t.run();
