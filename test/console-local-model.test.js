'use strict';
// The operator's view of the shared local model (plan new 243): GET /api/v1/admin/console/local-model answers, per
// caller, the calls, seconds and refusals since the start, this window's seconds against its budget, what is left and
// its state, from the provider pool's own account (pool.localShare()). Callers named in the budget appear before their
// first call, a restart reads the window's time back before answering, and with budgets off nothing is budgeted.
// The route runs behind the real service-token check: only Exchange, naming the owner it verified, reads every caller's
// budget; any other service with ai.usage.read, Exchange without the owner, an app and no token are refused.
const assert = require('assert');
const crypto = require('node:crypto');
const express = require('express');
const { createServer } = require('http');
const { serviceAuth } = require('openvibe-contracts');
const { createAuth } = require('../server/auth');
const { consoleDataRouter } = require('../server/api/console-data');
const { createLocalShare } = require('../server/budget/local-share');
const { createProviderPool } = require('../server/providers');
const { load } = require('../server/config');

const quiet = { log() {}, info() {}, warn() {}, error() {} };
const START = Date.parse('2026-11-13T10:00:30.000Z');

/** The ledger table only, as the pool's local share reads and writes it. */
function ledgerDb(store) {
    return { prepare(sql) {
        return {
            async all(windowMs, from) {
                if (store.down) throw new Error('fictional database outage');
                return [...store.rows.values()].filter((r) => r.window_ms === windowMs && r.window_start >= from).map((r) => ({ ...r }));
            },
            async run(caller, windowMs, windowStart, heldMs) {
                if (!sql.startsWith('INSERT INTO ai_local_model_usage')) return { changes: 0 };
                const key = `${caller}|${windowMs}|${windowStart}`;
                const row = store.rows.get(key) || { caller, window_ms: windowMs, window_start: windowStart, held_ms: 0 };
                row.held_ms = Math.max(row.held_ms, heldMs);   // as the SQL: GREATEST(held_ms, excluded.held_ms)
                store.rows.set(key, row);
                return { changes: 1 };
            },
        };
    } };
}

// Network's signing key for this file only: tokens are signed and verified for real, nothing is stubbed.
const KEYS = crypto.generateKeyPairSync('rsa', { modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const ISSUER = 'https://network.local-model.test';
const OWNER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
function sign(over = {}) {
    const now = Math.floor(Date.now() / 1000);
    return serviceAuth.signServiceToken({ iss: ISSUER, sub: 'svc:exchange', actor_type: 'service', aud: ['openvibe.ai'], cap: ['ai.usage.read'], ns: [],
        iat: now, exp: now + 300, jti: 'tok_local_model_' + crypto.randomBytes(6).toString('hex'), ...over }, KEYS.privateKey);
}
const OWNER_HEADERS = { 'x-ov-role': 'owner', 'x-ov-subject': OWNER };

async function serve(pool, config) {
    const app = express();
    const auth = createAuth({ config: { issuer: ISSUER, audience: 'openvibe.ai', networkPublicKey: KEYS.publicKey }, log: quiet });
    app.use(consoleDataRouter({ db: {}, registry: {}, pool, quotas: {}, cache: {}, runs: {}, ops: {}, auth, config, log: quiet }));
    const server = createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const exchange = sign();
    async function call(token, headers = {}) {
        const res = await fetch(`${base}/api/v1/admin/console/local-model`, { headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } });
        return { status: res.status, body: await res.json().catch(() => null) };
    }
    return {
        call,
        /** The owner's read through Exchange. */
        async read() {
            const { status, body } = await call(exchange, OWNER_HEADERS);
            assert.strictEqual(status, 200, JSON.stringify(body));
            return body;
        },
        close: () => new Promise((resolve) => server.close(resolve)),
    };
}

const GAMES = { requesterType: 'service', requesterId: 'games' };
const CHAT = { requesterType: 'service', requesterId: 'chat' };
const PERSON = { requesterType: 'user', requesterId: 'usr_01JFICTIONALPERSON00000000' };

(async () => {
    const config = load({ NODE_ENV: 'test', AI_LOCAL_LLM_URL: 'http://127.0.0.1:9/v1', AI_LOCAL_LLM_CALLER_BUDGETS: 'games=10,live=120,*=300' });
    let time = START;
    const store = { rows: new Map(), down: false };
    const open = () => createLocalShare({ budgets: config.localLlm.callerBudgets, windowSeconds: 3600, now: () => time, db: ledgerDb(store), log: quiet });
    let share = open();
    // The pool's own exports: the account /metrics reads, and the report built on it.
    const pool = { localShare: () => share.snapshot(), localShareReport: () => share.report() };
    const api = await serve(pool, config);
    try {
        // Who may read every caller's budget: Exchange for the owner it names, and nobody else (review of #1039, point 1).
        const refused = [
            ['no token', null, OWNER_HEADERS, 401],
            ['another service with ai.usage.read', sign({ sub: 'svc:search' }), OWNER_HEADERS, 403],
            ['Exchange naming nobody', sign(), {}, 403],
            ['Exchange for a staff member, not the owner', sign(), { 'x-ov-role': 'staff', 'x-ov-subject': OWNER }, 403],
            ['Exchange for the owner without a valid subject', sign(), { 'x-ov-role': 'owner', 'x-ov-subject': 'svc:exchange' }, 403],
            ['Exchange without ai.usage.read', sign({ cap: ['ai.run.read'] }), OWNER_HEADERS, 403],
            ['a developer app granted ai.usage.read', sign({ sub: 'app:app_01J8Z3Q4R5S6T7V8W9X0Y1Z2A1', actor_type: 'app', cap: ['ai.usage.read'],
                project_id: 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2P1', env: 'production' }), OWNER_HEADERS, 403],
        ];
        for (const [who, tok, headers, status] of refused) {
            const r = await api.call(tok, headers);
            assert.strictEqual(r.status, status, `${who}: ${r.status} ${JSON.stringify(r.body)}`);
            assert.ok(!JSON.stringify(r.body || {}).includes('"callers"'), `${who} sees no caller`);
        }
        assert.strictEqual((await api.call(sign({ sub: 'svc:search' }), OWNER_HEADERS)).body.code, 'local_model.owner_only');

        // Before any call: the budgeted callers are listed with all their time left; the window is the hour it falls in.
        let view = await api.read();
        assert.strictEqual(view.local_model, 'on');
        assert.deepStrictEqual(view.local_models, { local: 'on', local2: 'off' });
        assert.strictEqual(view.budgets, 'on');
        assert.strictEqual(view.ledger, 'read');
        assert.deepStrictEqual(view.window, { seconds: 3600, started_at: '2026-11-13T10:00:00.000Z', ends_at: '2026-11-13T11:00:00.000Z' });
        assert.strictEqual(view.other_callers_budget_seconds, 300);
        assert.strictEqual(view.counted_since, '2026-11-13T10:00:30.000Z');
        assert.deepStrictEqual(view.callers.map((r) => [r.caller, r.calls, r.window_seconds, r.budget_seconds, r.left_seconds, r.state]),
            [['games', 0, 0, 10, 10, 'within'], ['live', 0, 0, 120, 120, 'within']]);

        // games holds the model 4 s and is still holding it: its running time counts against its budget at once.
        const g = share.claim(GAMES);
        share.dispatched(g.ticket);
        time += 4000;
        view = await api.read();
        let games = view.callers.find((r) => r.caller === 'games');
        assert.deepStrictEqual([games.calls, games.seconds, games.window_seconds, games.left_seconds, games.state], [1, 0, 4, 6, 'within'],
            'a call still holding the model counts in this window before it settles');

        // It settles at 11 s: over its 10 s, so its next claim is refused, and the view says spent with nothing left.
        time += 7000;
        share.settle(g.ticket);
        assert.strictEqual(share.claim(GAMES).ok, false);
        const c = share.claim(CHAT);
        share.dispatched(c.ticket);
        time += 2500;
        share.settle(c.ticket);
        const p = share.claim(PERSON);
        share.dispatched(p.ticket);
        time += 500;
        share.settle(p.ticket);
        await share.flush();
        view = await api.read();
        assert.deepStrictEqual(view.callers.map((r) => [r.caller, r.calls, r.seconds, r.refused, r.window_seconds, r.budget_seconds, r.left_seconds, r.state]), [
            ['chat', 1, 2.5, 0, 2.5, 300, 297.5, 'within'],
            ['games', 1, 11, 1, 11, 10, 0, 'spent'],
            ['live', 0, 0, 0, 0, 120, 120, 'within'],
            ['person', 1, 0.5, 0, 0.5, 300, 299.5, 'within'],
        ]);
        assert.deepStrictEqual(view.totals, { calls: 3, seconds: 14, refused: 1 });
        assert.ok(!JSON.stringify(view).includes('usr_'), 'a person is counted as `person`, never by id');

        // A restart: the counts since the start begin again, but before answering the view reads the window's time back,
        // so games is still spent (it is still refused) and chat's 2.5 s are still used.
        share = open();
        view = await api.read();
        games = view.callers.find((r) => r.caller === 'games');
        assert.deepStrictEqual([games.calls, games.refused, games.window_seconds, games.left_seconds, games.state], [0, 0, 11, 0, 'spent']);
        assert.strictEqual(view.callers.find((r) => r.caller === 'chat').window_seconds, 2.5);
        assert.strictEqual(share.claim(GAMES).ok, false);

        // The next window starts afresh.
        time = Date.parse('2026-11-13T11:00:01.000Z');
        view = await api.read();
        games = view.callers.find((r) => r.caller === 'games');
        assert.deepStrictEqual([games.window_seconds, games.left_seconds, games.state], [0, 10, 'within']);
        assert.strictEqual(view.window.started_at, '2026-11-13T11:00:00.000Z');

        // A ledger that cannot be read: the budgeted callers are refused, and the view says unchecked, not within.
        store.down = true;
        share = open();
        view = await api.read();
        assert.strictEqual(view.ledger, 'unreadable');
        assert.deepStrictEqual(view.callers.map((r) => [r.caller, r.state]), [['games', 'unchecked'], ['live', 'unchecked']]);
        assert.strictEqual(share.claim(CHAT).ok, false);
    } finally { await api.close(); }

    // Budgets off (the default): callers are counted, nobody is budgeted, and nothing is read or written.
    {
        const off = load({ NODE_ENV: 'test' });
        let t = START;
        const rows = { rows: new Map(), down: true };
        const s = createLocalShare({ budgets: off.localLlm.callerBudgets, now: () => t, db: ledgerDb(rows), log: quiet });
        const api2 = await serve({ localShare: () => s.snapshot(), localShareReport: () => s.report() }, off);
        try {
            const k = s.claim(GAMES);
            s.dispatched(k.ticket);
            t += 1500;
            s.settle(k.ticket);
            const view = await api2.read();
            assert.deepStrictEqual([view.local_model, view.local_models, view.budgets, view.ledger, view.other_callers_budget_seconds],
                ['off', { local: 'off', local2: 'off' }, 'off', 'off', null]);
            assert.deepStrictEqual(view.callers, [{ caller: 'games', calls: 1, seconds: 1.5, refused: 0, window_seconds: 1.5, budget_seconds: null, left_seconds: null, state: 'no_budget' }]);
            assert.strictEqual(rows.rows.size, 0, 'nothing is written with budgets off');
        } finally { await api2.close(); }
    }

    // The view's `spent` is the refusal itself: a decimal budget (16.1 s) after exactly 16 100 ms is spent for both,
    // and a millisecond before it is within for both.
    {
        let t = START;
        const s = createLocalShare({ budgets: 'games=16.1', now: () => t, log: quiet });
        const k = s.claim(GAMES);
        t += 16099;
        let row = (await s.report()).callers[0];
        assert.deepStrictEqual([row.state, row.left_seconds, s.admit(GAMES).ok], ['within', 0.001, true]);
        t += 1;
        s.settle(k.ticket);
        row = (await s.report()).callers[0];
        assert.deepStrictEqual([row.state, row.left_seconds, s.claim(GAMES).ok], ['spent', 0, false], 'the view says spent exactly when the claim is refused');
    }

    // A developer app's run (auth gives its token the subject type `project`) is shown as `app`, against the `app` budget.
    {
        let t = START;
        const s = createLocalShare({ budgets: 'app=60', now: () => t, log: quiet });
        const k = s.claim({ requesterType: 'project', requesterId: 'prj_01JFICTIONALPROJECT000000' });
        s.dispatched(k.ticket);
        t += 2000;
        s.settle(k.ticket);
        const view = await s.report();
        assert.deepStrictEqual(view.callers.map((r) => [r.caller, r.calls, r.window_seconds, r.budget_seconds, r.state]), [['app', 1, 2, 60, 'within']]);
        assert.ok(!JSON.stringify(view).includes('prj_'), 'a project is never shown by id');
    }

    // One reading of the clock: a report taken as the hour turns shows the window its callers' time was read in.
    {
        let t = Date.parse('2026-11-13T10:59:59.000Z');
        let ticking = false;   // then each reading of the clock is a millisecond later than the one before
        const s = createLocalShare({ budgets: 'games=10', now: () => (ticking ? t++ : t), log: quiet });
        const k = s.claim(GAMES);
        t += 998;
        s.settle(k.ticket);
        t = Date.parse('2026-11-13T10:59:59.999Z');
        ticking = true;
        const view = await s.report();
        const games = view.callers.find((r) => r.caller === 'games');
        assert.deepStrictEqual([view.window.started_at, games.window_seconds, games.left_seconds], ['2026-11-13T10:00:00.000Z', 0.998, 9.002],
            'the window shown is the one the callers\' time belongs to');
    }

    // Only the second local model set (AI_LOCAL_LLM2_URL): it is seeded and budgeted like the first, so the model is on
    // (review of #1039, point 4).
    {
        const only2 = load({ NODE_ENV: 'test', AI_LOCAL_LLM2_URL: 'http://127.0.0.1:9/v1', AI_LOCAL_LLM_CALLER_BUDGETS: 'games=10' });
        const s = createLocalShare({ budgets: only2.localLlm.callerBudgets, now: () => START, log: quiet });
        const api4 = await serve({ localShare: () => s.snapshot(), localShareReport: () => s.report() }, only2);
        try {
            const view = await api4.read();
            assert.deepStrictEqual([view.local_model, view.local_models, view.budgets], ['on', { local: 'off', local2: 'on' }, 'on']);
        } finally { await api4.close(); }
    }

    // The real provider pool exports the report next to its account, over the configured budget.
    {
        const env = { NODE_ENV: 'test', AI_LOCAL_LLM_CALLER_BUDGETS: 'search=600' };
        const real = createProviderPool({ db: ledgerDb({ rows: new Map(), down: false }), env, config: load(env), clock: { now: () => START }, log: quiet,
            registry: { async getProvider() { return null; }, async listProviders() { return []; }, async getRoute() { return null; }, async audit() {} } });
        const api3 = await serve(real, load(env));
        try {
            const view = await api3.read();
            assert.strictEqual(view.budgets, 'on');
            assert.deepStrictEqual(view.callers.map((r) => [r.caller, r.budget_seconds, r.state]), [['search', 600, 'within']]);
        } finally { await api3.close(); }
    }
    process.stdout.write('console-local-model: per-caller calls, seconds, refusals and this window against each budget, across a restart, budgets off and an unreadable ledger passed\n');
})().catch((err) => { process.stderr.write(`${err.stack || err}\n`); process.exitCode = 1; });
