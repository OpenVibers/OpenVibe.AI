'use strict';
// "Stop at $X a day" on a person's own provider key (change list 14):
//   - a key without a limit behaves as before; the key list read carries the limit and today's use;
//   - the limit stops the next request, never the one running, and is not handed to the network instead;
//   - two requests at once near the limit: only one goes, so the key never goes past it by more than one request;
//   - one notice at 80 percent; the day is the person's own and turns over at their midnight, not UTC's;
//   - re-saving the key keeps its limit, and the key is never in an answer or a log line.
const assert = require('assert');
const { boot, request, token, suite, ALL, fixedClock } = require('./helpers');
const { dayWindow, createKeyDayLimit } = require('../server/key-day-limit');

const t = suite('key-day-limit');
const KEY = 'ef'.repeat(32);
const API_KEY = 'sk-test-limit-0123456789QRST';
const people = { erin: 'usr_01JAB2C3D4E5F6G7H8J9K0MNQ1', dana: 'usr_01JAB2C3D4E5F6G7H8J9K0MNQ2', fred: 'usr_01JAB2C3D4E5F6G7H8J9K0MNQ3', gina: 'usr_01JAB2C3D4E5F6G7H8J9K0MNQ4',
    hank: 'usr_01JAB2C3D4E5F6G7H8J9K0MNQ5', ivy: 'usr_01JAB2C3D4E5F6G7H8J9K0MNQ6' };
// 17:30 on 24 December in New York (UTC-5): the person's day began at 05:00 UTC and ends at 05:00 UTC tomorrow.
const clock = fixedClock('2026-12-24T22:30:00.000Z');
// Some checks read the service's clock (which the test moves past midnight) and some the wall clock: valid on both.
const onClock = () => {
    const [a, b] = [clock.now(), Date.now()].map((ms) => Math.floor(ms / 1000));
    return { exp: Math.max(a, b) + 300, extra: { iat: Math.min(a, b) - 60 } };
};
const tok = (who) => token(who, ALL, { sub: people[who], actorType: 'user', ...onClock() });
const serviceTok = () => token('live', [...ALL, 'ai.credential.manage'], onClock());
const logs = [];
const capture = { log: (...a) => logs.push(a.join(' ')), info: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')), error: (...a) => logs.push(a.join(' ')) };
let h;

// The provider: each answer says it used `tokens` prompt tokens, priced at $0.01 each. `gate` holds answers back.
let tokens = 100;
let answerModel = 'm-one';   // the model the provider says answered (what the answer is priced as)
let gate = null;
let arrived = [];
const answered = [];
const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const credentialFetch = async (url) => {
    if (String(url).endsWith('/models')) return json({ data: [{ id: 'm-one' }] });
    answered.push(String(url));
    const used = tokens;
    const said = answerModel;
    const wait = gate;
    for (const notify of arrived.splice(0)) notify();
    if (wait) await wait;
    return json({ model: said, choices: [{ message: { role: 'assistant', content: 'from your own key' } }], usage: { prompt_tokens: used, completion_tokens: 0 } });
};
const nextArrival = () => new Promise((resolve) => arrived.push(resolve));
let release = () => {};
const hold = () => { let open; gate = new Promise((r) => { open = r; }); release = () => { gate = null; open(); }; return release; };
// A failed assertion must not leave a request held: the run would never end, and neither would the suite.
const test = (title, fn) => t.test(title, async () => { try { await fn(); } finally { release(); } });

const run = (who) => request(h.base, 'POST', '/api/v1/runs?wait=8000', { tok: serviceTok(), body: { workflow: 'live.viewers.line', input: { role: 'chat', user: 'say hi' }, on_behalf_of: { type: 'user', id: people[who] } } });
const keyOf = async (who) => {
    const r = await request(h.base, 'GET', '/api/v1/me/credentials', { tok: tok(who) });
    assert.strictEqual(r.status, 200, r.text);
    return r.body.credentials.find((c) => c.provider === 'openai');
};
const addKey = async (who) => {
    const r = await request(h.base, 'PUT', '/api/v1/me/credentials/openai', { tok: tok(who), body: { provider: 'openai', key: API_KEY, models: { chat: 'm-one' } } });
    assert.strictEqual(r.status, 200, r.text);
};
const setLimit = (who, body) => request(h.base, 'PUT', '/api/v1/me/credentials/openai/limit', { tok: tok(who), body });
const near = (a, b) => Math.abs(a - b) < 1e-9;

t.test('boot', async () => {
    h = await boot({ env: { AI_CREDENTIALS_KEY: KEY, AI_FREE_PROVIDERS: 'stub', AI_PRICING_JSON: JSON.stringify({ 'm-one': { in: 10000, out: 0 }, 'm-zero': { in: 0, out: 0 } }), AI_INPUT_COST_PER_MTOK: '3', AI_OUTPUT_COST_PER_MTOK: '15' }, credentialFetch, clock, log: capture });
});

t.test('the person\'s day is counted from their own midnight', () => {
    const w = dayWindow(clock.now(), 'America/New_York');
    assert.deepStrictEqual([w.day, new Date(w.startMs).toISOString(), new Date(w.endMs).toISOString()], ['2026-12-24', '2026-12-24T05:00:00.000Z', '2026-12-25T05:00:00.000Z']);
    const summer = dayWindow(Date.parse('2026-03-08T12:00:00Z'), 'America/New_York');   // the clocks go forward that night
    assert.deepStrictEqual([summer.day, new Date(summer.startMs).toISOString(), new Date(summer.endMs).toISOString()], ['2026-03-08', '2026-03-08T05:00:00.000Z', '2026-03-09T04:00:00.000Z']);
    assert.strictEqual(dayWindow(clock.now(), 'Not/AZone').zone, 'UTC', 'an unknown zone counts the UTC day');
});

t.test('a key without a limit behaves as before, and the list read shows its use', async () => {
    await addKey('erin');
    for (let i = 0; i < 3; i++) {
        const r = await run('erin');
        assert.strictEqual(r.status, 201, r.text);
        assert.strictEqual(r.body.run.status, 'succeeded', JSON.stringify(r.body.run).slice(0, 600));
        assert.strictEqual(r.body.run.output.text, 'from your own key');
    }
    const key = await keyOf('erin');
    assert.deepStrictEqual([key.limit.usd_per_day, key.limit.reached, key.limit.notice, key.limit.time_zone], [null, false, null, 'UTC']);
    assert.ok(near(key.limit.used_usd_today, 3), JSON.stringify(key.limit));
});

test('the limit stops the next request, not the one running, and never falls back to the network', async () => {
    await addKey('dana');
    let r = await setLimit('dana', { usd_per_day: 3.5, time_zone: 'America/New_York' });
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual([r.body.limit.usd_per_day, r.body.limit.time_zone, r.body.limit.day], [3.5, 'America/New_York', '2026-12-24']);
    for (let i = 0; i < 2; i++) assert.strictEqual((await run('dana')).body.run.status, 'succeeded');
    assert.strictEqual((await keyOf('dana')).limit.notice, null, 'no notice below 80 percent');
    // The third request ($3 of $3.50) passes 80 percent: one notice.
    assert.strictEqual((await run('dana')).body.run.status, 'succeeded');
    let key = await keyOf('dana');
    assert.strictEqual(key.limit.notice, "You have used 86% of today's limit for this key.");
    const marked = await h.db.prepare('SELECT limit_notice_day FROM subject_credentials WHERE owner = ? AND subject = ? AND provider = ?').get('self', people.dana, 'openai');
    assert.strictEqual(marked.limit_notice_day, '2026-12-24');
    // A request already running is not stopped when the limit is lowered under it; it answers, and the next is refused.
    const open = hold();
    const arrival = nextArrival();
    const running = run('dana');
    await arrival;
    r = await setLimit('dana', { usd_per_day: 2 });
    assert.strictEqual(r.status, 200, r.text);
    open();
    r = await running;
    assert.strictEqual(r.body.run.status, 'succeeded', 'the request that was running answers');
    const before = answered.length;
    r = await run('dana');
    assert.strictEqual(r.body.run.status, 'failed', JSON.stringify(r.body.run).slice(0, 600));
    assert.strictEqual(r.body.run.error.code, 'quota.exceeded');
    assert.match(r.body.run.error.detail, /^Your daily limit for this key is reached: \$4\.00 of \$2\.00 today/);
    assert.strictEqual(answered.length, before, 'nothing was sent on the key');
    assert.ok(!r.body.run.explain || r.body.run.explain.paid_by !== 'openvibe', 'not answered by the network instead');
    const fallback = await h.db.prepare("SELECT count(*)::int AS n FROM requests WHERE run_id = ? AND provider_key NOT LIKE 'byo:%' AND status = 'ok'").get(r.body.run.id);
    assert.strictEqual(fallback.n, 0, 'no network request answered it');
    key = await keyOf('dana');
    assert.deepStrictEqual([key.limit.reached, key.limit.usd_per_day], [true, 2]);
    assert.ok(near(key.limit.used_usd_today, 4));
});

t.test('the day turns over at the person\'s midnight, not UTC\'s', async () => {
    clock.advance(2 * 3600000);   // 00:30 UTC: still 19:30 on the 24th in New York
    let r = await run('dana');
    assert.strictEqual(r.body.run.status, 'failed');
    assert.match(r.body.run.error.detail, /Your daily limit for this key is reached/);
    clock.advance(5 * 3600000);   // 05:30 UTC: 00:30 on the 25th in New York
    let key = await keyOf('dana');
    assert.deepStrictEqual([key.limit.day, key.limit.used_usd_today, key.limit.reached, key.limit.notice], ['2026-12-25', 0, false, null]);
    r = await run('dana');
    assert.strictEqual(r.body.run.status, 'succeeded', JSON.stringify(r.body.run.error));
    key = await keyOf('dana');
    assert.ok(near(key.limit.used_usd_today, 1));
});

test('two requests at once near the limit: only one goes past it', async () => {
    await addKey('fred');
    assert.strictEqual((await setLimit('fred', { usd_per_day: 10, time_zone: 'Europe/Berlin' })).status, 200);
    tokens = 900;   // $9 of $10
    assert.strictEqual((await run('fred')).body.run.status, 'succeeded');
    const open = hold();
    const arrival = nextArrival();
    const first = run('fred');
    await arrival;
    const second = await run('fred');
    assert.strictEqual(second.body.run.status, 'failed', 'the second waits for none: it is refused while the first runs');
    assert.match(second.body.run.error.detail, /nearly reached and another request on it is still running/);
    open();
    assert.strictEqual((await first).body.run.status, 'succeeded');
    const third = await run('fred');
    assert.match(third.body.run.error.detail, /Your daily limit for this key is reached: \$18\.00 of \$10\.00/);
    const sent = await h.db.prepare("SELECT count(*)::int AS n FROM requests WHERE provider_key = ? AND status = 'ok'").get(`byo:self:${people.fred}:openai`);
    assert.strictEqual(sent.n, 2, 'one request before the limit, one past it, none more');
    tokens = 100;
});

test('far from the limit, requests on one key still run side by side', async () => {
    await addKey('gina');
    assert.strictEqual((await setLimit('gina', { usd_per_day: 100 })).status, 200);
    assert.strictEqual((await run('gina')).body.run.status, 'succeeded');
    const open = hold();
    const both = [nextArrival(), nextArrival()];
    const runs = [run('gina'), run('gina')];
    await Promise.all(both);
    open();
    for (const r of await Promise.all(runs)) assert.strictEqual(r.body.run.status, 'succeeded');
});

t.test('a key a service stored for the person: refused when the run is asked for, and its day without a zone is UTC\'s', async () => {
    const erin = people.erin;
    let r = await request(h.base, 'PUT', `/api/v1/credentials/${erin}/openai`, { tok: serviceTok(), body: { provider: 'openai', key: API_KEY, models: { chat: 'm-one' }, budget_usd_per_day: 1.5 } });
    assert.strictEqual(r.status, 200, r.text);
    const ask = () => request(h.base, 'POST', '/api/v1/runs?wait=8000', { tok: serviceTok(), body: { workflow: 'live.viewers.line', input: { role: 'chat', user: 'say hi' }, credential: { subject: erin, provider: 'openai' } } });
    for (let i = 0; i < 2; i++) assert.strictEqual((await ask()).body.run.status, 'succeeded');
    r = await ask();
    assert.deepStrictEqual([r.status, r.body.code], [429, 'quota.exceeded'], r.text);
    assert.match(r.body.detail, /^Your daily limit for this key is reached: \$2\.00 of \$1\.50 today\. It starts again at midnight \(UTC\)/);
    r = await request(h.base, 'GET', `/api/v1/credentials/${erin}/openai`, { tok: serviceTok() });
    assert.ok(near(r.body.spent_usd_today, 2), r.text);
    clock.advance(Date.parse('2026-12-26T00:00:30Z') - clock.now());
    assert.strictEqual((await ask()).body.run.status, 'succeeded', 'a new UTC day');
});

t.test('re-saving the key keeps its limit; an empty limit means none; bad input is refused', async () => {
    let r = await request(h.base, 'PUT', '/api/v1/me/credentials/openai', { tok: tok('dana'), body: { provider: 'openai', models: { chat: 'm-one' } } });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.body.budget_usd_per_day, 2, 'the limit survives a save that leaves it out');
    for (const body of [{ usd_per_day: -1 }, { usd_per_day: 5000 }, { usd_per_day: 'ten' }, { usd_per_day: 1, time_zone: 'Mars/Olympus' }]) {
        r = await setLimit('dana', body);
        assert.strictEqual(r.status, 422, JSON.stringify(body));
    }
    r = await request(h.base, 'PUT', '/api/v1/me/credentials/openai/limit', { tok: serviceTok(), body: { usd_per_day: 1 } });
    assert.ok([401, 403].includes(r.status), 'only the person sets it');
    r = await setLimit('dana', { usd_per_day: '' });
    assert.deepStrictEqual([r.status, r.body.limit.usd_per_day], [200, null]);
    assert.strictEqual((await run('dana')).body.run.status, 'succeeded');
});

t.test('a request whose read of the day is slow still sees one that ended meanwhile: two at once never both pass', async () => {
    // The service's own database, with one read held back after it has read: it answers what was there when it asked.
    let slow = null;
    const slowDb = { prepare: (sql) => {
        const st = h.db.prepare(sql);
        const late = (method) => async (...args) => {
            const out = await st[method](...args);
            const wait = slow;
            slow = null;
            if (wait) { wait.read(); await wait.gate; }
            return out;
        };
        return { get: late('get'), all: late('all'), run: (...args) => st.run(...args) };
    } };
    const spendKey = `byo:self:${people.hank}:race`;
    const lim = createKeyDayLimit({ db: slowDb, clock, keyOf: () => spendKey, pricing: { table: {}, inputPerMtok: 3, outputPerMtok: 15 } });
    const row = { owner: 'self', subject: people.hank, provider: 'openai', budget_usd_day: 10, budget_tz: 'UTC' };
    const logged = (cost) => h.db.prepare("INSERT INTO requests (operation, provider_key, model_key, status, tokens_in, tokens_out, cost_usd, created_at) VALUES ('chat', ?, 'm-one', 'ok', 900, 0, ?, ?)")
        .run(spendKey, cost, new Date(clock.now()).toISOString());
    await logged(9);                                  // $9 of $10 today
    const first = await lim.hold(row);                // none running: it goes
    let open;
    let read;
    slow = { gate: new Promise((r) => { open = r; }), read: () => read() };
    const asked = new Promise((r) => { read = r; });
    const second = lim.hold(row).then(() => 'went', (err) => err);
    await asked;                                      // the second has read $9 while the first still runs
    await logged(9);                                  // the first answers ($9) ...
    await first.done();                               // ... and ends
    open();                                           // only now does the second's read come back
    const out = await second;
    assert.ok(out instanceof Error, 'the second must not start: the first was running when it asked');
    assert.strictEqual(out.code, 'quota.exceeded');
});

test('an answer from a model with no price is counted at the standard rates, never as free', async () => {
    await addKey('ivy');
    assert.strictEqual((await setLimit('ivy', { usd_per_day: 0.5 })).status, 200);
    answerModel = 'gpt-nobody-priced';
    tokens = 100000;                                   // $0.30 a request at $3 a million input tokens
    try {
        for (let i = 0; i < 2; i++) assert.strictEqual((await run('ivy')).body.run.status, 'succeeded');
        const key = await keyOf('ivy');
        assert.ok(near(key.limit.used_usd_today, 0.6), JSON.stringify(key.limit));
        assert.deepStrictEqual([key.limit.unpriced_today, key.limit.reached], [2, true]);
        const r = await run('ivy');
        assert.strictEqual(r.body.run.status, 'failed', 'the limit stops an unpriced model too');
        assert.match(r.body.run.error.detail, /^Your daily limit for this key is reached: \$0\.60 of \$0\.50 today/);
        // A model the owner priced at 0 costs 0: it is not counted at the standard rates.
        assert.strictEqual((await setLimit('ivy', { usd_per_day: 1000 })).status, 200);
        answerModel = 'm-zero';
        assert.strictEqual((await run('ivy')).body.run.status, 'succeeded');
        assert.ok(near((await keyOf('ivy')).limit.used_usd_today, 0.6));
    } finally {
        answerModel = 'm-one';
        tokens = 100;
    }
});

test('two requests side by side that pass 80 percent between them give the day\'s notice', async () => {
    await addKey('hank');
    assert.strictEqual((await setLimit('hank', { usd_per_day: 10 })).status, 200);
    for (let i = 0; i < 6; i++) assert.strictEqual((await run('hank')).body.run.status, 'succeeded');   // $6 of $10, $1 each
    const open = hold();
    const both = [nextArrival(), nextArrival()];
    const runs = [run('hank'), run('hank')];
    await Promise.all(both);
    assert.strictEqual((await keyOf('hank')).limit.notice, null, 'not at 80 percent yet');
    open();
    for (const r of await Promise.all(runs)) assert.strictEqual(r.body.run.status, 'succeeded');
    const key = await keyOf('hank');
    assert.ok(near(key.limit.used_usd_today, 8), JSON.stringify(key.limit));
    assert.strictEqual(key.limit.notice, "You have used 80% of today's limit for this key.");
});

t.test('the key is never in an answer or a log line', async () => {
    const r = await request(h.base, 'GET', '/api/v1/me/credentials', { tok: tok('dana') });
    assert.ok(!r.text.includes(API_KEY));
    assert.ok(!logs.join('\n').includes(API_KEY));
});

t.test('shutdown', async () => { await h.stop(); });

t.run();
