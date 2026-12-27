'use strict';
const assert = require('node:assert/strict');
const { boot, request, token, suite } = require('./helpers');
const { sha256 } = require('../server/util');
const { createProviderPool } = require('../server/providers');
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
// A second pool on the same database whose circuit statements can be held: a call sent with key A passes its key check,
// then its database work waits while key B is saved and answers through the service's own pool.
async function rotationRig() {
    const completion = require('./fixtures/deepseek-flash.json').completion;
    const KEY_A = 'ls-check-key-A', KEY_B = 'ls-check-key-B';
    const T0 = Date.now() - 60000;
    let now = T0;
    const clock = { now: () => now };
    const refuse = new Set();
    let armed = null;          // { match(sql, args), started, release }
    const fetchImpl = async (url, opts) => {
        if (!String(url).startsWith('https://ds-check.example/')) return globalThis.fetch(url, opts);
        const auth = opts.headers && (opts.headers.Authorization || opts.headers.authorization);
        const refused = refuse.has(auth);
        const asked = JSON.parse(opts.body).model;
        if (refused && rig.onRefusal) rig.onRefusal();
        return new Response(refused ? JSON.stringify({ error: { message: 'Authentication Fails, Your api key is invalid' } }) : JSON.stringify({ ...completion, model: asked }),
            { status: refused ? 401 : 200, headers: { 'content-type': 'application/json' } });
    };
    const h = await boot({ clock, fetchImpl, env: { AI_USER_MODULES: 'off', AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0', OV_LS_CHECK_KEY: KEY_A } });
    const hold = (match) => {
        let started, release;
        const g = { match, began: new Promise((r) => { started = r; }), gate: new Promise((r) => { release = r; }) };
        g.started = started; g.go = release;
        armed = g;
        return g;
    };
    const held = (sql, stmt) => new Proxy(stmt, { get(target, name) {
        const v = target[name];
        if (typeof v !== 'function') return v;
        return async (...args) => {
            const g = armed;
            if (g && g.match(String(sql), args)) { armed = null; g.started(); await g.gate; }
            return v.apply(target, args);
        };
    } });
    const db = new Proxy(h.db, { get(target, name) {
        if (name === 'prepare') return (sql) => held(sql, target.prepare(sql));
        const v = target[name];
        return typeof v === 'function' ? v.bind(target) : v;
    } });
    const told = [];
    const lagging = createProviderPool({ db, registry: h.registry, config: h.config, env: h.env, clock, fetchImpl, log: { log() {}, warn() {}, error() {} },
        ownerNotify: async (n) => { told.push(n); return true; } });
    await h.registry.upsertProvider({ key: 'deepseek', kind: 'openai', status: 'active', auth_mode: 'bearer', secret_ref: 'env:OV_LS_CHECK_KEY',
        base_url: 'https://ds-check.example/v1', default_model: 'deepseek-flash', capabilities: ['chat'], timeout_ms: 3000 }, { actor: 'test', origin: 'admin' });
    const routes = {};
    for (const model of ['deepseek-flash', 'ls-check-second']) {
        // Pinned to the one offer (no capability: the pool would pick its own model).
        routes[model] = await h.registry.createRouteVersion(`test.ls-check-${model}`, { primary: { provider: 'deepseek', model }, fallbacks: [], timeout_ms: 3000 }, { actor: 'test' });
    }
    const run = (pool, model) => pool.execute(routes[model], 'chat', { messages: [{ role: 'user', content: 'hi' }], maxTokens: 400, timeoutMs: 3000 },
        { routeKey: routes[model].key, routeVersion: routes[model].version });
    const recommended = async () => {
        const r = await request(h.base, 'GET', '/api/v1/setup', { tok: owner });
        assert.equal(r.status, 200, r.text);
        return r.body.steps.find(s => s.id === 'chat').recommended;
    };
    const rows = () => h.db.prepare("SELECT model_key, state, key_stamp, last_success_at FROM provider_circuits WHERE provider_key = 'deepseek' ORDER BY model_key").all();
    const rig = { h, lagging, run, recommended, rows, hold, refuse, told, T0, KEY_A, KEY_B, stampA: sha256(KEY_A), stampB: sha256(KEY_B), onRefusal: null,
        at: (ms) => { now = T0 + ms; } };
    return rig;
}

// B answers at `tick` ms: 101 is after A's key check (100), 100 is the same clock tick, where no time can tell the
// replaced key's late outcome from the new key's own row.
async function rotationAfterStampCheck(tick) {
    const rig = await rotationRig();
    const { h } = rig;
    try {
        rig.at(100);
        // A's answer: its key check passes (A is still the key), then its circuit write is held.
        const g = rig.hold((sql, args) => sql.startsWith('INSERT INTO provider_circuits') && args[0] && args[0].key_stamp === rig.stampA);
        const pendingA = rig.run(rig.lagging, 'deepseek-flash');
        await g.began;
        // B is saved and answers on its own.
        h.env.OV_LS_CHECK_KEY = rig.KEY_B;
        rig.at(tick);
        assert.equal((await rig.run(h.pool, 'deepseek-flash')).provider, 'deepseek');
        const iso = new Date(rig.T0 + tick).toISOString();
        let rec = await rig.recommended();
        assert.equal(rec.last_success_at, iso, 'before A\'s write: B\'s own answer');
        // A's held write lands now, in the same tick as B's answer.
        g.go();
        assert.equal((await pendingA).provider, 'deepseek', 'A\'s caller still gets its answer');
        rec = await rig.recommended();
        assert.equal(rec.last_success_at, iso, 'after A\'s write: B\'s answer is still B\'s last success');
        const after = await rig.rows();
        assert.deepEqual(after.map(r => [r.model_key, r.key_stamp, Number(r.last_success_at)]), [['deepseek-flash', rig.stampB, rig.T0 + tick]], 'one row, B\'s');
    } finally { await h.stop(); }
}
t.test('rotation-after-stamp-check: A\'s answer passed its key check, B answers before A\'s write lands; B keeps its date', () => rotationAfterStampCheck(101));
t.test('rotation-after-stamp-check, same tick: B answers in the millisecond of A\'s check; A\'s late write removes nothing of B', () => rotationAfterStampCheck(100));

async function lateRefusalPreservesNewKeyRows(tick) {
    const rig = await rotationRig();
    const { h } = rig;
    try {
        rig.refuse.add(`Bearer ${rig.KEY_A}`);
        rig.at(100);
        // A is refused; the circuit work after its key check (the key-change read, its reset and write) is held.
        const armed = new Promise((resolve) => {
            rig.onRefusal = () => { rig.onRefusal = null; resolve(rig.hold((sql) => sql.startsWith('SELECT * FROM provider_circuits WHERE provider_key = ? ORDER BY model_key'))); };
        });
        const pendingA = rig.run(rig.lagging, 'deepseek-flash').then(() => null, (err) => err);
        const g = await armed;
        await g.began;
        h.env.OV_LS_CHECK_KEY = rig.KEY_B;
        rig.at(tick);
        await rig.run(h.pool, 'deepseek-flash');
        await rig.run(h.pool, 'ls-check-second');
        const iso = new Date(rig.T0 + tick).toISOString();
        assert.equal((await rig.rows()).filter(r => r.key_stamp === rig.stampB).length, 2, 'B answered on two models: ' + JSON.stringify(await rig.rows()));
        g.go();
        assert.ok(await pendingA, 'A\'s caller still hears the refusal');
        const after = await rig.rows();
        const currentRows = after.filter(r => r.key_stamp === rig.stampB && Number(r.last_success_at) === rig.T0 + tick).length;
        const staleOpened = after.some(r => r.state === 'open' || r.key_stamp !== rig.stampB);
        assert.deepEqual({ currentRows, staleOpened }, { currentRows: 2, staleOpened: false }, JSON.stringify(after));
        const rec = await rig.recommended();
        assert.deepEqual([rec.failing, rec.working, rec.last_success_at], [false, true, iso], 'B is working and keeps its date');
        assert.equal(rig.told.length, 0, 'the owner is not told B\'s key was refused');
    } finally { await h.stop(); }
}
t.test('late-refusal-preserves-new-key-rows: A\'s refusal passed its key check, B answers on two models meanwhile; both stay, nothing opens', () => lateRefusalPreservesNewKeyRows(101));
t.test('late-refusal-preserves-new-key-rows, same tick: B answers on two models in the millisecond of A\'s check; both stay, nothing opens, no alert', () => lateRefusalPreservesNewKeyRows(100));

t.test('late-claim-taken-back: A\'s outcome names A as current after B answered; it re-reads the key, writes nothing and gives the claim back', async () => {
    const rig = await rotationRig();
    const { h } = rig;
    try {
        rig.at(100);
        // A's answer read A as the key; its claim of A is held until B has been saved and has answered.
        const g = rig.hold((sql, args) => sql.startsWith('INSERT INTO provider_key_current') && args[0] && args[0].stamp === rig.stampA);
        const pendingA = rig.run(rig.lagging, 'deepseek-flash');
        await g.began;
        h.env.OV_LS_CHECK_KEY = rig.KEY_B;
        await rig.run(h.pool, 'deepseek-flash');
        await rig.run(h.pool, 'ls-check-second');
        g.go();
        assert.equal((await pendingA).provider, 'deepseek');
        const after = await rig.rows();
        assert.deepEqual(after.map(r => [r.model_key, r.key_stamp, Number(r.last_success_at)]),
            [['deepseek-flash', rig.stampB, rig.T0 + 100], ['ls-check-second', rig.stampB, rig.T0 + 100]], 'B\'s two rows, untouched');
        const cur = await h.db.prepare("SELECT key_stamp FROM provider_key_current WHERE provider_key = 'deepseek'").get();
        assert.equal(cur.key_stamp, rig.stampB, 'the current key is B again, so B\'s next writes land');
    } finally { await h.stop(); }
});

t.test('stale-health-read-keeps-new-key-rows: a routing check that read key A runs its reset after B answered; B\'s rows stay', async () => {
    // The twin of the outcome path: health() resets the circuits of a changed key with the key its caller read.
    const rig = await rotationRig();
    const { h } = rig;
    try {
        rig.at(100);
        await rig.run(h.pool, 'deepseek-flash');            // A's own row
        h.env.OV_LS_CHECK_KEY = rig.KEY_B;
        rig.at(101);
        await rig.run(h.pool, 'deepseek-flash');            // B replaces it
        await rig.run(h.pool, 'ls-check-second');
        rig.at(102);
        // A check that read A before the rotation reaches its reset only now.
        await rig.lagging.health('deepseek', 'deepseek-flash', { stamp: rig.stampA });
        const after = await rig.rows();
        assert.deepEqual(after.map(r => [r.model_key, r.key_stamp, Number(r.last_success_at)]),
            [['deepseek-flash', rig.stampB, rig.T0 + 101], ['ls-check-second', rig.stampB, rig.T0 + 101]], JSON.stringify(after));
        assert.equal((await rig.recommended()).last_success_at, new Date(rig.T0 + 101).toISOString());
    } finally { await h.stop(); }
});

t.run();
