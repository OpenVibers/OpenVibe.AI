'use strict';
// One local model shared by every app (plan new 243): each caller's time on it is counted on /metrics, and with
// AI_LOCAL_LLM_CALLER_BUDGETS a caller that has used its seconds is skipped on the local offer while others are served.
// The budget is decided when the slot is claimed (queued work and hand-offs too), counts a sibling still holding a lane,
// splits a hold across fixed windows, survives a restart, and calls are counted per request sent to the model.
const assert = require('assert');
const nodeHttp = require('http');
const { boot, request, token, suite, seamServer, fixedClock, tmpDir } = require('./helpers');
const { createProviderPool } = require('../server/providers');
const { load } = require('../server/config');
const { createLocalShare, parseBudgets, callerOf } = require('../server/budget/local-share');

const t = suite('local-share');
const games = token('games', ['ai.run.create', 'ai.run.read'], { ns: ['ai.*'] });
// A Network-shaped developer-app token (test/app-access.test.js): its runs are its project's.
const PRJ = 'prj_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const app = token('app', ['ai.app.run'], { sub: `app:app_${PRJ.slice(4)}`, actorType: 'app', ns: [PRJ, `app.${PRJ}.*`], extra: { project_id: PRJ, env: 'production' } });
const chat = token('chat', ['ai.run.create', 'ai.run.read'], { ns: ['ai.*'] });
const answer = { model: 'qwen-test', choices: [{ message: { content: 'a hero' } }], usage: { prompt_tokens: 3, completion_tokens: 2 } };
const GAMES = { requesterType: 'service', requesterId: 'games' };
const CHAT = { requesterType: 'service', requesterId: 'chat' };

function get(base, p) {
    return new Promise((resolve, reject) => nodeHttp.get(base + p, (res) => {
        let body = ''; res.on('data', (c) => { body += c; }); res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject));
}
const metric = (text, re) => { const m = text.match(re); return m ? Number(m[1]) : null; };

function gate() {
    let release;
    const promise = new Promise((resolve) => { release = resolve; });
    return { promise, release };
}

/** Waits for an event of a request still in flight; a request that ends first, or 5 s, fails the test. */
async function reached(event, run, label) {
    let timer;
    try {
        await Promise.race([
            event.promise,
            run.then(() => { throw new Error('request finished before ' + label); }, (err) => { throw new Error(`request failed before ${label}: ${err.message}`); }),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timed out waiting for ' + label)), 5000); }),
        ]);
    } finally { clearTimeout(timer); }
}

/** An abort signal that says when the request first listens to it: a request waiting for the local slot does. */
function queueSignal() {
    const queued = gate();
    const signal = new AbortController().signal;
    const add = signal.addEventListener.bind(signal);
    signal.addEventListener = (type, fn, opts) => { if (type === 'abort') queued.release(); return add(type, fn, opts); };
    return { signal, queued };
}

/**
 * A real provider pool over a fake registry and database (the ledger table only), local model offers whose answers
 * the test holds, and a clock that moves only when the test moves it. `store` is the database: pass one pool's to
 * the next to restart over the same ledger.
 */
function fixture({ budgets = 'games=10', concurrency = 2, windowS = 3600, retries = 0, store = new Map() } = {}) {
    const offers = new Map(), responses = new Map(), calls = new Map();
    let time = Date.parse('2026-11-13T10:00:30.000Z');
    const db = { prepare(sql) {
        return {
            async get() { return undefined; },
            async all(windowMs, from) {
                if (!sql.startsWith('SELECT caller, window_start, held_ms FROM ai_local_model_usage')) return [];
                return [...store.values()].filter((r) => r.window_ms === windowMs && r.window_start >= from).map((r) => ({ ...r }));
            },
            async run(...args) {
                if (sql.startsWith('INSERT INTO ai_local_model_usage')) {
                    const [caller, windowMs, windowStart, heldMs] = args;
                    const key = `${caller}|${windowMs}|${windowStart}`;
                    const row = store.get(key) || { caller, window_ms: windowMs, window_start: windowStart, held_ms: 0 };
                    row.held_ms += heldMs;
                    store.set(key, row);
                }
                return { changes: 1 };
            },
        };
    } };
    const registry = {
        async getProvider(key) { return offers.get(key); },
        async getModel(provider, model) { return { provider_key: provider, model_key: model, status: 'active', type: 'chat', metadata: {} }; },
        async listProviders() { return [...offers.values()]; },
        async getRoute() { return null; },
        async audit() {},
    };
    const env = { NODE_ENV: 'test', AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: String(retries), AI_PROVIDER_RETRY_DELAY_MS: '0',
        AI_LOCAL_LLM_CONCURRENCY: String(concurrency), AI_LOCAL_LLM_CALLER_BUDGETS: budgets, AI_LOCAL_LLM_BUDGET_WINDOW_S: String(windowS) };
    const pool = createProviderPool({
        db, registry, env, config: load(env), clock: { now: () => time }, log: { warn() {}, error() {}, info() {} },
        async fetchImpl(url, init) {
            const key = new URL(url).pathname.slice(1);
            calls.set(key, (calls.get(key) || 0) + 1);
            const body = JSON.parse(init.body);
            const status = await responses.get(key)(body);
            return new Response(JSON.stringify(status === 200 ? { text: 'fictional answer', model: body.model }
                : { error: { message: 'fictional provider failure' } }), { status });
        },
    });
    let sequence = 0;
    const f = {
        pool, store, calls,
        advance: (ms) => { time += ms; },
        at: () => time,
        provider(key, respond, { local = true } = {}) {
            offers.set(key, { key, status: 'active', kind: 'http', auth_mode: 'none', capabilities: ['chat'],
                default_model: key + '-model', billing_profile: 'free', timeout_ms: 8000,
                base_url: 'https://provider.fixture.invalid/' + key, updated_at: '2026-11-13T10:00:30.000Z', metadata: local ? { local: true } : {} });
            responses.set(key, respond);
        },
        /** One request for the local model only (private work: it waits for its turn when the lanes are full). */
        run(ctx, extra = {}) {
            const route = { key: 'test.local-share', primary: { provider: 'local' }, fallbacks: [], constraints: { provider_scope: 'local' } };
            return pool.execute(route, 'chat', { messages: [{ role: 'user', content: 'fictional request ' + ++sequence }] }, { ...ctx, ...extra });
        },
        row: (caller) => pool.localShare().find((r) => r.caller === caller),
    };
    return f;
}

/** The local offer answers at once unless the test holds the next call: hold() → { arrived, release }. */
function heldModel(f) {
    const holds = [];
    f.provider('local', async () => {
        const h = holds.shift();
        if (!h) return 200;
        h.arrived.release();
        await h.done.promise;
        return h.status || 200;
    });
    return {
        hold(status) {
            const h = { arrived: gate(), done: gate(), status };
            holds.push(h);
            return { arrived: h.arrived, release: () => h.done.release() };
        },
    };
}

const refusedForBudget = (err) => {
    const tried = (err && err.extra && err.extra.tried) || [];
    return tried.some((x) => x.provider === 'local' && x.skipped === 'local_budget');
};

t.test('the budget spec and callers', () => {
    assert.deepStrictEqual([...parseBudgets('search=600, live=1.5,*=30,bad,=4,x=y')], [['search', 600], ['live', 1.5], ['*', 30]]);
    assert.strictEqual(callerOf({ requesterType: 'service', requesterId: 'Search' }), 'search');
    assert.strictEqual(callerOf({ requesterType: 'user', requesterId: 'usr_123' }), 'person', 'a person is never named');
    assert.strictEqual(callerOf({ requesterType: 'app', requesterId: 'app:app_1' }), 'app');
    // A developer app's run over HTTP or from the queue is its project's (server/auth.js, server/runs.js).
    assert.strictEqual(callerOf({ requesterType: 'project', requesterId: 'prj_01JAB2C3D4E5F6G7H8J9K0MNPQ', appRun: true }), 'app', 'an app run is `app`');
    assert.strictEqual(callerOf({ requesterType: 'project', requesterId: 'prj_01JAB2C3D4E5F6G7H8J9K0MNPQ' }), 'app', 'a project is `app`, never its id');
    assert.strictEqual(callerOf({}), 'other');

    let now = 0;
    const off = createLocalShare({ now: () => now });
    assert.strictEqual(off.enabled, false);
    const held = off.claim(GAMES);
    now += 10 ** 9;
    off.settle(held.ticket);
    assert.strictEqual(off.claim(GAMES).ok, true, 'no budget: everyone is admitted');
});

t.test('a queued call handed the slot after its sibling settled over the cap is refused, and the slot goes on', async () => {
    const f = fixture();
    const model = heldModel(f);
    const a = model.hold(), x = model.hold();
    const first = f.run(GAMES);
    await reached(a.arrived, first, 'games holding one lane');
    const other = f.run(CHAT);
    await reached(x.arrived, other, 'chat holding the other lane');
    f.advance(4000);
    const q = queueSignal();
    const queued = f.run(GAMES, { signal: q.signal });
    await reached(q.queued, queued, 'the second games call waiting for its turn');
    f.advance(7000);                       // games has now held the model 11 s of its 10
    a.release();
    await first;
    await assert.rejects(queued, (err) => refusedForBudget(err), 'handed the slot over its cap, it is refused');
    assert.strictEqual(f.calls.get('local'), 2, 'the queued games call never reached the model');
    x.release();
    await other;
    assert.strictEqual((await f.run(CHAT)).provider, 'local', 'the refused call gave its slot back');
    assert.strictEqual(f.row('games').refused, 1);
});

t.test('a queued call handed the slot while its sibling still holds the other lane counts that sibling', async () => {
    const f = fixture();
    const model = heldModel(f);
    const a = model.hold(), x = model.hold();
    const first = f.run(GAMES);
    await reached(a.arrived, first, 'games holding one lane');
    const other = f.run(CHAT);
    await reached(x.arrived, other, 'chat holding the other lane');
    f.advance(4000);
    const q = queueSignal();
    const queued = f.run(GAMES, { signal: q.signal });
    await reached(q.queued, queued, 'the second games call waiting for its turn');
    f.advance(7000);
    x.release();                           // chat ends first: the slot goes to games while its sibling still runs
    await other;
    await assert.rejects(queued, (err) => refusedForBudget(err), 'the active sibling\'s 11 s count');
    assert.strictEqual(f.calls.get('local'), 2);
    a.release();
    await first;
    assert.strictEqual(f.row('games').window_seconds, 11);
});

t.test('a spare lane does not admit a caller whose running call is over its cap; within it, it does', async () => {
    const f = fixture();
    const model = heldModel(f);
    const a = model.hold();
    const first = f.run(GAMES);
    await reached(a.arrived, first, 'games holding one lane');
    f.advance(4000);
    assert.strictEqual((await f.run(GAMES)).provider, 'local', '4 s of 10: the second lane is games\'s');
    f.advance(7000);
    await assert.rejects(f.run(GAMES), (err) => refusedForBudget(err), '11 s of 10, held by the running call: refused');
    assert.strictEqual((await f.run(CHAT)).provider, 'local', 'other callers are still served');
    a.release();
    await first;
    assert.strictEqual(f.calls.get('local'), 3);
});

t.test('a hold across a window boundary is split between the two windows', async () => {
    const f = fixture({ windowS: 60 });          // windows on the minute; the clock starts at 10:00:30
    const model = heldModel(f);
    f.advance(25000);                            // 10:00:55
    const a = model.hold();
    const first = f.run(GAMES);
    await reached(a.arrived, first, 'games holding the model');
    f.advance(12000);                            // 10:01:07: 5 s in the old window, 7 s in this one
    a.release();
    await first;
    assert.strictEqual(f.row('games').window_seconds, 7);
    assert.strictEqual(f.row('games').seconds, 12);
    assert.strictEqual((await f.run(GAMES)).provider, 'local', '7 s of this window\'s 10: admitted');
    const old = [...f.store.values()].map((r) => [r.window_start - Date.parse('2026-11-13T10:00:00.000Z'), r.held_ms]).sort((p, q) => p[0] - q[0]);
    assert.deepStrictEqual(old, [[0, 5000], [60000, 7000]], 'each part is written to its own window');
});

t.test('a restart reads the window\'s time back: a caller over its cap stays refused', async () => {
    const f = fixture();
    const model = heldModel(f);
    const a = model.hold();
    const first = f.run(GAMES);
    await reached(a.arrived, first, 'games holding the model');
    f.advance(11000);
    a.release();
    await first;
    const again = fixture({ store: f.store });   // the same database, a new process
    heldModel(again);
    again.advance(f.at() - again.at());
    await assert.rejects(again.run(GAMES), (err) => refusedForBudget(err), 'the restart did not hand games a fresh window');
    assert.strictEqual((await again.run(CHAT)).provider, 'local');
    assert.strictEqual(again.calls.get('local'), 1);

    const off = fixture({ budgets: '' });        // budgets off: nothing is written
    heldModel(off);
    assert.strictEqual((await off.run(GAMES)).provider, 'local');
    assert.strictEqual(off.store.size, 0);
});

t.test('calls are requests sent to the model: not a refusal before sending, each retry one', async () => {
    const f = fixture({ budgets: '', retries: 1 });
    const model = heldModel(f);
    await assert.rejects(f.run(GAMES, { onRoute: async () => ({ skip: 'payer_required' }) }));
    assert.strictEqual(f.calls.get('local') || 0, 0);
    assert.strictEqual(f.row('games').calls, 0, 'refused before it was sent: no call');
    model.hold(500).release();
    assert.strictEqual((await f.run(GAMES)).provider, 'local');
    assert.strictEqual(f.calls.get('local'), 2);
    assert.strictEqual(f.row('games').calls, 2, 'a failed send and its retry are two calls');
});

t.test('no retry on the local model once the caller\'s budget is spent', async () => {
    const f = fixture({ retries: 1 });
    const model = heldModel(f);
    const a = model.hold(500);
    const first = f.run(GAMES);
    await reached(a.arrived, first, 'games holding the model');
    f.advance(11000);
    a.release();
    await assert.rejects(first);
    assert.strictEqual(f.calls.get('local'), 1, 'the failed call was not sent again');
    assert.strictEqual(f.row('games').calls, 1);
});

// Main's rule (#1083): a person who waits is not kept on a model that timed out while another offer can take the run.
// A local offer the caller has no budget left for cannot take it, so the timed-out model keeps its retry.
t.test('a timed-out model keeps its retry when the only next offer is a local model the caller has no budget for', async () => {
    const f = fixture({ budgets: 'games=0', retries: 1 });
    let remoteCalls = 0;
    f.provider('remote', async () => {
        remoteCalls += 1;
        if (remoteCalls % 2 === 1) throw Object.assign(new Error('fictional timeout'), { name: 'TimeoutError' });
        return 200;
    }, { local: false });
    heldModel(f);
    const route = { key: 'test.local-share-wait', primary: { provider: 'remote', model: 'remote-model' }, fallbacks: [{ provider: 'local', model: 'local-model' }] };
    // The local model goes after the network one (avoidOffers puts an offer last, never out of the list).
    const run = (ctx) => f.pool.execute(route, 'chat', { messages: [{ role: 'user', content: 'fictional request' }] }, { ...ctx, latencyClass: 'interactive', avoidOffers: ['local:local-model'] });

    const out = await run(GAMES);
    assert.strictEqual(out.provider, 'remote', `the retry answered: ${JSON.stringify(out.tried)}`);
    assert.strictEqual(remoteCalls, 2, 'the timed-out model was asked again');
    assert.strictEqual(f.calls.get('local') || 0, 0, 'the local model was not asked');
    assert.strictEqual((f.row('games') || { refused: 0 }).refused, 0, 'the look ahead counts no refusal');

    const served = await run(CHAT);   // no budget for chat: the local model can take the run, so no retry
    assert.strictEqual(served.provider, 'local', JSON.stringify(served.tried));
    assert.strictEqual(remoteCalls, 3, 'chat\'s timed-out attempt was not retried');
});

// The real service over the real database: the ledger table, /metrics, and a restart.
let h; let llm; const dir = tmpDir(); const clock = fixedClock(); const holds = [];
const env = () => ({
    AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0',
    AI_LOCAL_LLM_URL: `${llm.url}/v1`, AI_LOCAL_LLM_MODEL: 'qwen-test', AI_LOCAL_LLM_CALLER_BUDGETS: 'games=10,app=0',
});
t.test('boot with one local model and a budget for games', async () => {
    llm = await seamServer(async () => {
        const held = holds.shift();
        if (held) { held.arrived.release(); await held.done.promise; }
        return answer;
    });
    h = await boot({ env: env(), dir, clock });
});

const pinned = (tok, prompt) => request(h.base, 'POST', '/api/v1/generate?wait=5000', { tok, body: {
    prompt, route: { provider: 'local', model: 'qwen-test' }, max_tokens: 20, options: { cache: false },
} });

t.test('a caller over its budget is skipped on the local model; another caller is still served', async () => {
    const held = { arrived: gate(), done: gate() };
    holds.push(held);
    const firstReq = pinned(games, 'pick a hero');
    await reached(held.arrived, firstReq, 'games holding the local model');
    clock.advance(11000);
    held.done.release();
    const first = await firstReq;
    assert.strictEqual(first.status, 201, first.text);
    assert.strictEqual(first.body.run.provenance.provider, 'local');
    const calls = llm.calls;

    const second = await pinned(games, 'pick another hero');
    assert.strictEqual(llm.calls, calls, 'the local model was not called for games again');
    assert.notStrictEqual(second.body.run && second.body.run.status, 'succeeded', second.text);
    assert.match(JSON.stringify(second.body), /games has used its 10 s of the local model/);

    const other = await pinned(chat, 'name this chat');
    assert.strictEqual(other.status, 201, other.text);
    assert.strictEqual(other.body.run.provenance.provider, 'local');
    assert.strictEqual(llm.calls, calls + 1);
});

t.test('/metrics counts each caller’s local model time and refusals', async () => {
    const m = await get(h.base, '/metrics');
    assert.strictEqual(m.status, 200);
    assert.strictEqual(metric(m.body, /\nai_local_model_calls\{caller="games"\} (\d+)\n/), 1);
    assert.strictEqual(metric(m.body, /\nai_local_model_calls\{caller="chat"\} (\d+)\n/), 1);
    assert.strictEqual(metric(m.body, /\nai_local_model_seconds\{caller="games"\} ([\d.]+)\n/), 11);
    assert.strictEqual(metric(m.body, /\nai_local_model_budget_refused\{caller="games"\} (\d+)\n/), 1);
    assert.strictEqual(metric(m.body, /\nai_local_model_budget_refused\{caller="chat"\} (\d+)\n/), 0);
});

t.test('after a restart over the same database games is still over its budget', async () => {
    await h.stop();
    h = await boot({ env: env(), dir, clock });
    const calls = llm.calls;
    const again = await pinned(games, 'one more hero');
    assert.strictEqual(llm.calls, calls, 'the restart did not give games a fresh window');
    assert.match(JSON.stringify(again.body), /games has used its 10 s of the local model/);
});

// An app may not pin a route; the routing pool sends its run to the local model, where `app=0` holds it.
t.test('a developer app is counted as `app`, and a budget for apps holds on its runs', async () => {
    const calls = llm.calls;
    const r = await request(h.base, 'POST', '/api/v1/generate?wait=5000', { tok: app, body: { prompt: 'name this app', max_tokens: 20, options: { cache: false } } });
    assert.strictEqual(llm.calls, calls, `the local model was not called for the app: ${r.text}`);
    assert.match(JSON.stringify(r.body), /app has used its 0 s of the local model/);
    const m = await get(h.base, '/metrics');
    assert.strictEqual(metric(m.body, /\nai_local_model_budget_refused\{caller="app"\} (\d+)\n/), 1);
    assert.doesNotMatch(m.body, /caller="(other|prj_[^"]*)"/, 'the app is neither `other` nor named by its project');
});

t.test('shutdown', async () => {
    await h.stop();
    await llm.close();
});

t.run();
