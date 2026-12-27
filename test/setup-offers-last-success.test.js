'use strict';
const assert = require('node:assert/strict');
const { boot, request, token, suite } = require('./helpers');
const { sha256 } = require('../server/util');
const t = suite('setup-offers-last-success');
const owner = token('network', ['ai.usage.read']);

t.test('only the exact real offer that answered has a last successful answer', async () => {
    const h = await boot({ env: { AI_USER_MODULES: 'off' } });
    try {
        const read = async () => {
            const r = await request(h.base, 'GET', '/api/v1/setup', { tok: owner });
            assert.equal(r.status, 200);
            return r.body;
        };
        const ds = (list, model) => list.find(o => o.provider === 'deepseek' && o.model === model);
        const now = Date.now(), when = now - 42 * 86400000, iso = new Date(when).toISOString();
        await h.registry.upsertProvider({ key: 'deepseek', status: 'active', auth_mode: 'none' }, { actor: 'test' });
        const insert = h.db.prepare('INSERT INTO provider_circuits (provider_key, model_key, state, last_success_at, last_failure_at, key_stamp) VALUES (?, ?, ?, ?, ?, ?)');
        await insert.run('deepseek', 'deepseek-flash', 'closed', when, now - 1000, null);
        await insert.run('deepseek', 'deepseek-chat', 'closed', null, now - 500, null);
        await insert.run('deepseek', '', 'closed', now - 100, null, null);
        const first = await read(), chat = first.steps.find(s => s.id === 'chat');
        assert.equal(chat.recommended.last_success_at, iso, 'historical answer, not the newer failure or provider-wide stamp');
        assert.equal(ds(chat.alternatives, 'deepseek-chat').last_success_at, null, 'a failed sibling has never answered');
        assert.equal(ds(chat.options, 'deepseek-flash').last_success_at, iso);
        assert.equal(ds(first.defaults.find(s => s.id === 'chat').options, 'deepseek-flash').last_success_at, iso);
        assert.equal(ds(chat.offers, 'deepseek-flash').last_success_at, iso, 'the routed offer has the same evidence');
        assert.equal(chat.spend.calls_30d, 0, 'no route calls were needed to supply the timestamp');
        await h.db.prepare("UPDATE provider_circuits SET key_stamp = ? WHERE provider_key = 'deepseek'").run(sha256('old-fixture'));
        assert.equal((await read()).steps.find(s => s.id === 'chat').recommended.last_success_at, null, 'another key is not evidence');
        await h.db.prepare("UPDATE provider_circuits SET key_stamp = NULL, last_success_at = ? WHERE provider_key = 'deepseek'").run(now + 86400000);
        assert.equal((await read()).steps.find(s => s.id === 'chat').recommended.last_success_at, null, 'a future stamp is not evidence');
    } finally { await h.stop(); }
});
t.test('key-rotates-during-answer: an answer sent with key A that lands after key B is saved is not B\'s evidence', async () => {
    // A fake DeepSeek that holds each answer until the test lets it go, and names the key each call carried.
    const completion = require('./fixtures/deepseek-flash.json').completion;
    const sent = [];
    let gate = null;
    const fetchImpl = async (url, opts) => {
        if (!String(url).startsWith('https://ds-rotate.example/')) return globalThis.fetch(url, opts);
        const call = { auth: opts.headers && (opts.headers.Authorization || opts.headers.authorization) };
        sent.push(call);
        const g = gate;
        if (g) { g.started(); await g.release; }
        const status = g && g.status || 200;
        return new Response(status === 200 ? JSON.stringify(completion) : JSON.stringify({ error: { message: 'Authentication Fails, Your api key is invalid' } }),
            { status, headers: { 'content-type': 'application/json' } });
    };
    const hold = (status = 200) => {
        let started, release;
        const g = { status, began: new Promise((r) => { started = r; }), release: new Promise((r) => { release = r; }) };
        g.started = started; g.go = release;
        gate = g;
        return g;
    };
    const h = await boot({ fetchImpl, env: { AI_USER_MODULES: 'off', AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0', OV_LS_DS_KEY: 'ls-rotate-key-A' } });
    try {
        await h.registry.upsertProvider({ key: 'deepseek', kind: 'openai', status: 'active', auth_mode: 'bearer', secret_ref: 'env:OV_LS_DS_KEY',
            base_url: 'https://ds-rotate.example/v1', default_model: 'deepseek-flash', capabilities: ['chat'], timeout_ms: 3000 }, { actor: 'test', origin: 'admin' });
        const route = await h.registry.createRouteVersion('test.ls-rotate', { capability: 'chat', primary: { provider: 'deepseek', model: 'deepseek-flash' }, fallbacks: [], timeout_ms: 3000 }, { actor: 'test' });
        const run = () => h.pool.execute(route, 'chat', { messages: [{ role: 'user', content: 'hi' }], maxTokens: 400, timeoutMs: 3000 }, { routeKey: route.key, routeVersion: route.version });
        const recommended = async () => {
            const r = await request(h.base, 'GET', '/api/v1/setup', { tok: owner });
            assert.equal(r.status, 200, r.text);
            return r.body.steps.find(s => s.id === 'chat').recommended;
        };

        // Sent with A; B is saved while the answer is pending; A's answer then arrives.
        let g = hold();
        const pending = run();
        await g.began;
        assert.equal(sent.at(-1).auth, 'Bearer ls-rotate-key-A', 'the call was dispatched with key A');
        h.env.OV_LS_DS_KEY = 'ls-rotate-key-B';
        g.go();
        const out = await pending;
        assert.equal(out.provider, 'deepseek', 'the caller still gets the answer it paid for');
        let rec = await recommended();
        assert.deepEqual([rec.provider, rec.model], ['deepseek', 'deepseek-flash']);
        assert.equal(rec.last_success_at, null, 'B has never answered: A\'s late answer is not B\'s last success');
        const rows = await h.db.prepare("SELECT key_stamp, last_success_at FROM provider_circuits WHERE provider_key = 'deepseek'").all();
        assert.ok(rows.every(r => r.key_stamp !== sha256('ls-rotate-key-B')), 'no circuit row is stamped with B for A\'s answer');

        // B answers for itself: now B has evidence.
        gate = null;
        const before = Date.now();
        await run();
        assert.equal(sent.at(-1).auth, 'Bearer ls-rotate-key-B');
        rec = await recommended();
        assert.ok(typeof rec.last_success_at === 'string' && Date.parse(rec.last_success_at) >= before - 1000, String(rec.last_success_at));

        // The twin: a refusal of B that lands after C is saved neither marks C failing nor rewrites B's evidence as C's.
        g = hold(401);
        const refused = run().then(() => null, (err) => err);
        await g.began;
        assert.equal(sent.at(-1).auth, 'Bearer ls-rotate-key-B');
        h.env.OV_LS_DS_KEY = 'ls-rotate-key-C';
        g.go();
        assert.ok(await refused, 'the refused run fails for its caller');
        rec = await recommended();
        assert.deepEqual([rec.failing, rec.working, rec.last_success_at], [false, true, null], 'C is neither refused nor proven by B\'s outcome');
        const open = await h.db.prepare("SELECT COUNT(*) AS n FROM provider_circuits WHERE provider_key = 'deepseek' AND state = 'open'").get();
        assert.equal(Number(open.n), 0, 'no circuit was opened for a key that has been replaced');
    } finally { await h.stop(); }
});
t.run();
