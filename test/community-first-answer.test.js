'use strict';
// Community machines get the same first-answer limit as network offers (#1083's next step): a person who waits is not
// kept on a machine measured slow while the network can take the run. Scaled down: the machine answers in 0.8 s, the
// limit is 0.3 s, a quick network provider answers at once. The machine keeps its whole time for a background run and
// when the network cannot answer; a late answer of a cut machine is never recorded; a Stop during the cut asks no one.
const assert = require('assert');
const { boot, request, token, suite, seamServer, ALL } = require('./helpers');
const { createCommunity } = require('../server/community');

const t = suite('community-first-answer');
const admin = token('live', ALL);
const owner = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2A1';
const machine = 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2D1';
const ANSWER_MS = 800;
let h, real, quick, route;
const seen = [];   // each prompt the machine got: { signal, aborted, answered }

const offer = { offer_id: `ai:${machine}`, machine_id: machine, owner, models: ['slow-model'], hours: { start: '00:00', end: '00:00', tz: 'UTC' },
    concurrency: 4, price: { in_per_million: 0, out_per_million: 0 }, audience: 'everyone', group: null, ready: true, health: { status: 'up' } };

const machines = { enabled: true, chat: async (req) => {
    const said = req.messages.at(-1).content;
    // Canaries answer at once, so only the person's prompt is slow.
    if (said.includes('OPENVIBE-CANARY')) return { text: 'OPENVIBE-CANARY-7F3A', model: req.model, usage: { input: 1, output: 1 } };
    if (said.includes('17 + 25')) return { text: '42', model: req.model, usage: { input: 1, output: 1 } };
    if (said.includes('canary-ok')) return { text: 'canary-ok', model: req.model, usage: { input: 1, output: 1 } };
    const one = { aborted: false, answered: false };
    seen.push(one);
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { one.answered = true; resolve(); }, ANSWER_MS);
        req.signal.addEventListener('abort', () => { one.aborted = true; clearTimeout(timer); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true });
    });
    return { text: 'from a slow machine', model: req.model, usage: { input: 10, output: 5 } };
} };

async function ask(runId, { latencyClass = 'interactive', signal } = {}) {
    const t0 = Date.now();
    const out = await h.pool.execute(route, 'chat', { messages: [{ role: 'user', content: 'hello' }], maxTokens: 20 },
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
            return { ok: true, json: async () => ({ offers: [offer] }) };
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

t.test('a Stop during the cut attempt ends the run and asks no network model', async () => {
    const calls = quick.calls;
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 100);
    await assert.rejects(() => ask('stop-1', { signal: stop.signal }), (err) => err.code === 'run.cancelled');
    assert.strictEqual(quick.calls, calls, 'no network model was asked after Stop');
    assert.strictEqual(await usageOf('stop-1'), 0);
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

t.test('stop', async () => { await h.stop(); await quick.close(); });

t.run();
