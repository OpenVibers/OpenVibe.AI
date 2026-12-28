'use strict';
// "Stop at $X a day" on a person's own provider key (change list 14):
//   - a key without a limit behaves as before; the key list read carries the limit and today's use;
//   - the limit stops the next request, never the one running, and is not handed to the network instead;
//   - on a key with a limit requests take turns, so it never goes past the limit by more than one request, whatever
//     each costs (two at once beside $9 of $10 never both go);
//   - a service using the person's key learns only that the limit is reached: never their amounts, limit or time zone;
//   - an answer whose log row could not be written still counts, and a day's use that cannot be read refuses the
//     request: neither is counted as nothing, and neither is handed to the network;
//   - a service naming the person uses their key only for a provider they allowed that service (L55 C3);
//   - one notice at 80 percent; the day is the person's own and turns over at their midnight, not UTC's;
//   - re-saving the key keeps its limit, and the key is never in an answer or a log line.
const assert = require('assert');
const { boot, request, token, suite, ALL, fixedClock } = require('./helpers');
const { dayWindow, createKeyDayLimit } = require('../server/key-day-limit');

const t = suite('key-day-limit');
const KEY = 'ef'.repeat(32);
const API_KEY = 'sk-test-limit-0123456789QRST';
const people = { erin: 'usr_01JAB2C3D4E5F6G7H8J9K0MNQ1', dana: 'usr_01JAB2C3D4E5F6G7H8J9K0MNQ2', fred: 'usr_01JAB2C3D4E5F6G7H8J9K0MNQ3', gina: 'usr_01JAB2C3D4E5F6G7H8J9K0MNQ4',
    hank: 'usr_01JAB2C3D4E5F6G7H8J9K0MNQ5', ivy: 'usr_01JAB2C3D4E5F6G7H8J9K0MNQ6', jo: 'usr_01JAB2C3D4E5F6G7H8J9K0MNQ7', kim: 'usr_01JAB2C3D4E5F6G7H8J9K0MNQ8',
    lou: 'usr_01JAB2C3D4E5F6G7H8J9K0MNQ9' };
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
// The person's key, and (unless told not to) their yes for Live, the service the runs below come from (L55 C3).
const addKey = async (who, { allowLive = true } = {}) => {
    const r = await request(h.base, 'PUT', '/api/v1/me/credentials/openai', { tok: tok(who), body: { provider: 'openai', key: API_KEY, models: { chat: 'm-one' } } });
    assert.strictEqual(r.status, 200, r.text);
    if (allowLive) await allow(who);
};
const allow = async (who) => {
    const r = await request(h.base, 'PUT', '/api/v1/me/key-apps/live', { tok: tok(who), body: { provider: 'openai' } });
    assert.strictEqual(r.status, 200, r.text);
};
// The person's own run, with their own token: their key, no grant needed.
const ownRun = (who) => request(h.base, 'POST', '/api/v1/runs?wait=8000', { tok: tok(who), body: { workflow: 'ai.complete', input: { messages: [{ role: 'user', content: 'say hi' }] } } });
const onKey = async (who, runId) => (await h.db.prepare("SELECT count(*)::int AS n FROM requests WHERE run_id = ? AND provider_key = ? AND status = 'ok'").get(runId, `byo:self:${people[who]}:openai`)).n;
const onNetwork = async (runId) => (await h.db.prepare("SELECT count(*)::int AS n FROM requests WHERE run_id = ? AND provider_key NOT LIKE 'byo:%' AND status = 'ok'").get(runId)).n;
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
    // Live asked: it learns that the limit is reached, not what Dana spent, her limit or her time zone.
    assert.match(r.body.run.error.detail, /^The daily limit on this key is reached for today\./);
    for (const secret of ['4.00', '2.00', 'America/New_York', 'used_usd_today', 'usd_per_day', 'time_zone', 'resets_at']) {
        assert.ok(!r.text.includes(secret), `the service's answer carries ${secret}: ${r.text.slice(0, 900)}`);
    }
    const seen = await request(h.base, 'GET', `/api/v1/runs/${r.body.run.id}`, { tok: serviceTok() });
    for (const secret of ['4.00', 'America/New_York', 'used_usd_today']) assert.ok(!seen.text.includes(secret), `the run read carries ${secret}`);
    assert.strictEqual(answered.length, before, 'nothing was sent on the key');
    assert.ok(!r.body.run.explain || r.body.run.explain.paid_by !== 'openvibe', 'not answered by the network instead');
    const fallback = await h.db.prepare("SELECT count(*)::int AS n FROM requests WHERE run_id = ? AND provider_key NOT LIKE 'byo:%' AND status = 'ok'").get(r.body.run.id);
    assert.strictEqual(fallback.n, 0, 'no network request answered it');
    key = await keyOf('dana');
    assert.deepStrictEqual([key.limit.reached, key.limit.usd_per_day], [true, 2]);
    assert.ok(near(key.limit.used_usd_today, 4));
    // Dana's own run, with her own token: she is told how much and when it starts again.
    r = await ownRun('dana');
    assert.strictEqual(r.body.run.status, 'failed', r.text.slice(0, 600));
    assert.match(r.body.run.error.detail, /^Your daily limit for this key is reached: \$4\.00 of \$2\.00 today\. It starts again at midnight \(America\/New_York\)/);
    assert.strictEqual(answered.length, before, 'nothing was sent on the key');
});

t.test('the day turns over at the person\'s midnight, not UTC\'s', async () => {
    clock.advance(2 * 3600000);   // 00:30 UTC: still 19:30 on the 24th in New York
    let r = await run('dana');
    assert.strictEqual(r.body.run.status, 'failed');
    assert.strictEqual(r.body.run.error.code, 'quota.exceeded');
    clock.advance(5 * 3600000);   // 05:30 UTC: 00:30 on the 25th in New York
    let key = await keyOf('dana');
    assert.deepStrictEqual([key.limit.day, key.limit.used_usd_today, key.limit.reached, key.limit.notice], ['2026-12-25', 0, false, null]);
    r = await run('dana');
    assert.strictEqual(r.body.run.status, 'succeeded', JSON.stringify(r.body.run.error));
    key = await keyOf('dana');
    assert.ok(near(key.limit.used_usd_today, 1));
});

test('two requests at once near the limit: the second waits its turn, then the limit stops it', async () => {
    await addKey('fred');
    assert.strictEqual((await setLimit('fred', { usd_per_day: 10, time_zone: 'Europe/Berlin' })).status, 200);
    tokens = 900;   // $9 of $10
    assert.strictEqual((await run('fred')).body.run.status, 'succeeded');
    const open = hold();
    const arrival = nextArrival();
    const first = run('fred');
    await arrival;
    const second = run('fred');
    open();
    assert.strictEqual((await first).body.run.status, 'succeeded');
    const late = await second;
    assert.strictEqual(late.body.run.status, 'failed', 'the second read the day after the first was in it');
    assert.strictEqual(late.body.run.error.code, 'quota.exceeded');
    const own = await ownRun('fred');
    assert.match(own.body.run.error.detail, /^Your daily limit for this key is reached: \$18\.00 of \$10\.00/);
    const sent = await h.db.prepare("SELECT count(*)::int AS n FROM requests WHERE provider_key = ? AND status = 'ok'").get(`byo:self:${people.fred}:openai`);
    assert.strictEqual(sent.n, 2, 'one request before the limit, one past it, none more');
    tokens = 100;
});

test('far from the limit, two requests at once both answer; without a limit they run side by side', async () => {
    await addKey('gina');
    assert.strictEqual((await setLimit('gina', { usd_per_day: 100 })).status, 200);
    assert.strictEqual((await run('gina')).body.run.status, 'succeeded');
    let open = hold();
    const arrival = nextArrival();
    let runs = [run('gina'), run('gina')];
    await arrival;
    open();
    for (const r of await Promise.all(runs)) assert.strictEqual(r.body.run.status, 'succeeded', 'the second waited its turn, it was not refused');
    // Without a limit nothing waits: both reach the provider while the first is held.
    assert.strictEqual((await setLimit('gina', { usd_per_day: '' })).status, 200);
    open = hold();
    const both = [nextArrival(), nextArrival()];
    runs = [run('gina'), run('gina')];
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

t.test('two requests at once beside $9 of $10 never both go, whatever each costs (in memory)', async () => {
    // The day's use comes from this list, answered at once: what the request log holds for the key.
    const spent = Array(90).fill(0.1);                // $9 of $10, the largest single request $0.10
    const total = () => spent.reduce((a, b) => a + b, 0);
    const memDb = { prepare: (sql) => ({
        all: async () => (/FROM requests/.test(sql) ? [{ model_key: 'm-one', used: total(), used_flat: 0, largest: Math.max(...spent), largest_flat: Math.max(...spent), unpriced: 0 }] : []),
        get: async () => null,
        run: async () => ({ changes: 0 }),
    }) };
    const lim = createKeyDayLimit({ db: memDb, clock, keyOf: () => `byo:self:${people.jo}:mem`, pricing: { table: { 'm-one': { in: 10000, out: 0 } } } });
    const row = { owner: 'self', subject: people.jo, provider: 'openai', budget_usd_day: 10, budget_tz: 'UTC' };
    const first = await lim.hold(row);
    const second = lim.hold(row).then((x) => x, (err) => err);
    await new Promise(setImmediate);                  // every read the second could make has been answered
    spent.push(2);                                    // the first answers: $2, twenty times the largest before it
    await first.done();
    const out = await second;
    if (!(out instanceof Error)) { spent.push(2); await out.done(); }   // what the old admission let happen
    assert.ok(out instanceof Error, `the second went too: the key ended at $${total().toFixed(2)} of $10`);
    assert.strictEqual(out.code, 'quota.exceeded');
    assert.ok(near(total(), 11), 'one request past the limit, none more');
});

t.test('an answer whose log row was not written is counted all the same (in memory)', async () => {
    const memDb = { prepare: (sql) => ({ all: async () => (/FROM requests/.test(sql) ? [{ model_key: 'm-one', used: 1, used_flat: 0, largest: 1, largest_flat: 1, unpriced: 0 }] : []), get: async () => null, run: async () => ({ changes: 0 }) }) };
    const lim = createKeyDayLimit({ db: memDb, clock, keyOf: () => `byo:self:${people.jo}:unlogged`, pricing: { table: { 'm-one': { in: 10000, out: 0 } } } });
    const row = { owner: 'self', subject: people.jo, provider: 'openai', budget_usd_day: 2.5, budget_tz: 'UTC' };
    const first = await lim.hold(row);
    await first.done({ charge: { model: 'm-one', cost: 2, tokensIn: 200, tokensOut: 0 }, logged: false });
    assert.ok(near((await lim.usage(row)).used, 3), 'the $2 the log never got is in the day');
    await assert.rejects(lim.hold(row), (err) => err.code === 'quota.exceeded');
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
        const r = await ownRun('ivy');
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
    const arrival = nextArrival();
    const runs = [run('hank'), run('hank')];
    await arrival;
    assert.strictEqual((await keyOf('hank')).limit.notice, null, 'not at 80 percent yet');
    open();
    for (const r of await Promise.all(runs)) assert.strictEqual(r.body.run.status, 'succeeded');
    const key = await keyOf('hank');
    assert.ok(near(key.limit.used_usd_today, 8), JSON.stringify(key.limit));
    assert.strictEqual(key.limit.notice, "You have used 80% of today's limit for this key.");
});

t.test('an answer whose request-log row could not be written still counts against the limit', async () => {
    await addKey('kim');
    assert.strictEqual((await setLimit('kim', { usd_per_day: 1.5 })).status, 200);
    assert.strictEqual((await run('kim')).body.run.status, 'succeeded');   // $1, logged
    // The next answer's log row is refused by the database; the provider has charged for it all the same. The refusal
    // is a stand-in on the service's own handle, not a constraint on the table: on PostgreSQL the service's role is
    // not the table's owner and may not ALTER it (12-24: "must be owner of table requests"). runs.js prepares the
    // insert once at boot, and a prepared statement calls db.query on each run, so the stand-in sits there.
    const spendKey = `byo:self:${people.kim}:openai`;
    const query = h.db.query;
    let refused = 0;
    h.db.query = function (text, values) {
        if (/^\s*INSERT INTO requests\b/.test(String(text)) && Array.isArray(values) && values.includes(spendKey) && values.includes('ok')) {
            refused++;
            return Promise.reject(new Error('the request log refused the row (the test\'s stand-in)'));
        }
        return query.call(this, text, values);
    };
    let r;
    try {
        r = await run('kim');
    } finally {
        h.db.query = query;
    }
    assert.strictEqual(refused, 1, 'the answer\'s log row was refused once');
    assert.strictEqual(r.body.run.status, 'succeeded', 'the answer the provider gave is still the run\'s');
    assert.ok(logs.some((l) => /the request log has no row for an answer on a person's openai key with a daily limit/.test(l)), 'the lost row is said in the log');
    const before = answered.length;
    r = await run('kim');
    assert.strictEqual(r.body.run.status, 'failed', `the $1 the log never got was counted as nothing: ${JSON.stringify(r.body.run).slice(0, 400)}`);
    assert.strictEqual(r.body.run.error.code, 'quota.exceeded');
    assert.strictEqual(answered.length, before, 'nothing was sent on the key');
    assert.ok(near((await keyOf('kim')).limit.used_usd_today, 2));
});

t.test('a day\'s use that cannot be read refuses the request, and the network does not answer instead', async () => {
    await addKey('lou');
    assert.strictEqual((await setLimit('lou', { usd_per_day: 50 })).status, 200);
    const prepare = h.db.prepare;
    h.db.prepare = function (sql) {
        if (/AS used_flat/.test(String(sql))) throw new Error('connection reset while reading the day');
        return prepare.call(this, sql);
    };
    const before = answered.length;
    let r;
    try {
        r = await run('lou');
    } finally {
        h.db.prepare = prepare;
    }
    assert.strictEqual(r.body.run.status, 'failed', `a failed read was counted as nothing used: ${JSON.stringify(r.body.run).slice(0, 600)}`);
    assert.strictEqual(r.body.run.error.code, 'credential.limit_unavailable');
    assert.strictEqual(answered.length, before, 'nothing was sent on the key');
    assert.strictEqual(await onNetwork(r.body.run.id), 0, 'no network request answered it');
    assert.strictEqual((await run('lou')).body.run.status, 'succeeded', 'once the day can be read, the key answers again');
});

t.test('a service naming the person uses their key only once they allowed that service', async () => {
    await addKey('jo', { allowLive: false });
    const before = answered.length;
    // With only_my_keys on, a key she did not allow Live is not used, and the network does not answer instead.
    const prefs = (only) => request(h.base, 'PUT', '/api/v1/me/ai/preferences', { tok: tok('jo'), body: { only_my_keys: only, free_first: true, price_ceiling_usd_per_mtok: null, defaults: { text: 'auto', code: 'auto', vision: 'auto', image: 'auto' } } });
    assert.strictEqual((await prefs(true)).status, 200);
    let r = await run('jo');
    assert.strictEqual(r.body.run.status, 'failed', JSON.stringify(r.body.run).slice(0, 400));
    assert.strictEqual(r.body.run.error.code, 'ai.needs_key');
    assert.deepStrictEqual([await onKey('jo', r.body.run.id), await onNetwork(r.body.run.id), answered.length], [0, 0, before]);
    assert.strictEqual((await prefs(false)).status, 200);
    r = await run('jo');
    assert.strictEqual(await onKey('jo', r.body.run.id), 0, `Live used Jo's key without her yes: ${JSON.stringify(r.body.run.explain || {}).slice(0, 400)}`);
    assert.strictEqual(answered.length, before, 'nothing was sent on her key');
    assert.ok(!r.body.run.explain || !String(r.body.run.explain.paid_by || '').startsWith('your '), 'the run is not paid by her key');
    // Her own run, with her own token, needs no yes: it is hers.
    r = await ownRun('jo');
    assert.strictEqual(r.body.run.status, 'succeeded', r.text.slice(0, 400));
    assert.strictEqual(await onKey('jo', r.body.run.id), 1);
    // She allows Live for OpenAI: its runs use her key.
    await allow('jo');
    r = await run('jo');
    assert.strictEqual(r.body.run.status, 'succeeded');
    assert.strictEqual(await onKey('jo', r.body.run.id), 1);
    // She takes it back: the next run does not.
    const gone = await request(h.base, 'DELETE', '/api/v1/me/key-apps/live', { tok: tok('jo') });
    assert.strictEqual(gone.status, 204, gone.text);
    const sent = answered.length;
    r = await run('jo');
    assert.strictEqual(await onKey('jo', r.body.run.id), 0);
    assert.strictEqual(answered.length, sent);
});

t.test('the key is never in an answer or a log line', async () => {
    const r = await request(h.base, 'GET', '/api/v1/me/credentials', { tok: tok('dana') });
    assert.ok(!r.text.includes(API_KEY));
    assert.ok(!logs.join('\n').includes(API_KEY));
});

t.test('shutdown', async () => { await h.stop(); });

t.run();
