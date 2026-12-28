'use strict';
// Search lists (12-04, Exa's Websets): "find me a list of …", each candidate checked against criteria with its sources,
// columns filled in, built in the background a step at a time. Over a migrated test database, a fake search and a fake
// model: what is asked, what is kept (match, partial, rejected and why), what the key pays, the CSV.
const assert = require('node:assert/strict');
const { testDb } = require('./db');
const { createKeys } = require('../server/platform/keys');
const { CHARGE } = require('../server/search');
const { createLists, specOf } = require('../server/search/lists');

const OWNER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const MAKERS = [
    { name: 'Alfama Lanterns', url: 'https://alfama-lanterns.example/', city: 'Lisbon', founded: 2021, staff: 4 },
    { name: 'Tejo Light Works', url: 'https://tejo.example/', city: 'Lisbon', founded: 2015, staff: 9 },
    { name: 'Porto Lamps', url: 'https://portolamps.example/', city: 'Porto', founded: 2022, staff: 3 },
    { name: 'Mouraria Glass', url: null, city: 'Lisbon', founded: null, staff: null },
];

(async () => {
    let pass = 0;
    const ok = (m) => { pass++; console.log(`  ✓ ${m}`); };
    assert.throws(() => specOf({ query: '' }), /query must say what the list is of/);
    assert.throws(() => specOf({ query: 'x', criteria: ['a', 'b', 'c', 'd', 'e', 'f'] }), /up to 5 conditions/);
    assert.throws(() => specOf({ query: 'x', enrichments: [{ name: 'a b', instructions: 'x' }] }), /letters, digits and _/);
    assert.throws(() => specOf({ query: 'x', enrichments: [{ name: 'kind', type: 'choice', instructions: 'x', options: ['one'] }] }), /2–10 choices/);
    assert.throws(() => specOf({ query: 'x', count: 50 }, { person: true }), /count must be 5–25/);
    assert.equal(specOf({ query: 'x' }).count, 25);
    assert.throws(() => specOf({ query: 'x', candidates: [] }), /1–100 names/);
    assert.deepEqual(specOf({ query: 'x', candidates: ['A', { name: 'B', url: 'https://b.example/' }], exclude: [' C '] }), { query: 'x', entity: 'other', criteria: [], enrichments: [], count: 2,
        candidates: [{ name: 'A', url: null }, { name: 'B', url: 'https://b.example/' }], exclude: ['C'], max_cost_usd: null });
    ok('a list\'s ask is checked: what it is of, up to 5 criteria, up to 10 columns, how many');

    const dbh = await testDb();
    const asked = [];
    let tally = 0;   // what every search and model step cost upstream, whoever was charged
    const search = { search: async (kind, body) => {
        asked.push(body);
        tally += body.free_only ? 0 : 0.002;
        const hit = MAKERS.find((m) => body.q.startsWith(m.name));
        const results = hit
            ? [{ title: `${hit.name}, lantern makers`, url: hit.url || 'https://directory.example/mouraria', excerpt: `${hit.name} is a lantern workshop in ${hit.city}${hit.founded ? `, founded in ${hit.founded}` : ''}.` }]
            : [{ title: 'Lantern makers of Portugal: a directory', url: 'https://directory.example/portugal', snippet: MAKERS.map((m) => m.name).join(', ') }];
        return Object.defineProperty({ results }, CHARGE, { value: body.free_only ? 0 : 0.002 });
    } };
    const prompts = [];
    let gate = null;   // { on: schemaName, reached, wait }: that model step waits until the test lets it go
    const pause = (on) => { let reached, go; const r = new Promise((y) => { reached = y; }); const w = new Promise((y) => { go = y; }); gate = { on, reached, wait: w }; return { reached: r, go }; };
    const llm = { call: async (req) => { const out = await answer(req); tally += out.cost_usd; return out; } };
    const answer = async (req) => {
        prompts.push(req);
        if (gate && gate.on === req.schemaName) { const g = gate; gate = null; g.reached(); await g.wait; }
        if (req.schemaName === 'list_queries') return { json: { queries: ['lantern workshop Lisbon', 'Lisbon lantern makers directory'] }, cost_usd: 0.0005 };
        if (req.schemaName === 'list_candidates') return { json: { candidates: [...MAKERS.map((m) => ({ name: m.name, url: m.url, source: 1 })), { name: 'alfama  lanterns', source: 1 }] }, cost_usd: 0.001 };
        if (req.schemaName === 'list_item') {
            const m = MAKERS.find((x) => req.user.includes(`Candidate: ${x.name}`));
            assert.ok(req.schema.properties.enrichments.properties.staff, 'the columns are in the answer\'s shape');
            const yes = (b) => (b === null ? 'unknown' : b ? 'yes' : 'no');
            return { json: {
                criteria: { c1: { value: yes(m.city === 'Lisbon'), reason: `In ${m.city}.`, cited: [1] }, c2: { value: yes(m.founded == null ? null : m.founded >= 2020), reason: m.founded ? `Founded ${m.founded}.` : 'The sources do not say.', cited: [1, 9] } },
                // A count the sources do not give comes back blank (" "), as models do: it is unknown, never 0.
                enrichments: { staff: m.staff == null ? ' ' : m.staff, kind: m.staff > 5 ? 'workshop' : 'studio' },
            }, cost_usd: 0.001 };
        }
        throw new Error('unexpected ' + req.schemaName);
    };
    const keys = createKeys({ db: dbh.db });
    const made = await keys.create(OWNER, { name: 'Lists', monthly_cap_usd: 1, allowed_models: ['openvibe'], expires_at: new Date(Date.now() + 600000).toISOString() });
    const lists = createLists({ db: dbh.db, search, llm, keys, log: { warn() {}, log() {}, error() {} }, CHARGE });
    try {
        const spec = { query: 'lantern makers in Lisbon', entity: 'company', criteria: ['Based in Lisbon', 'Founded in 2020 or later'],
            enrichments: [{ name: 'staff', type: 'number', instructions: 'How many people work there' }, { name: 'kind', type: 'choice', instructions: 'A workshop or a studio', options: ['workshop', 'studio'] }], count: 10, max_cost_usd: 0.5 };
        const made1 = await lists.create(OWNER, spec, { keyId: made.key.id });
        assert.deepEqual([made1.status, made1.billing, made1.count], ['queued', 'key', 10]);
        await lists.drain();
        const done = await lists.get(OWNER, made1.id);
        assert.equal(done.status, 'done', JSON.stringify(done));
        assert.equal(done.candidates, 4, 'the same name twice is one candidate');
        assert.deepEqual(done.items.map((i) => [i.name, i.status]), [['Alfama Lanterns', 'match'], ['Mouraria Glass', 'partial']], 'matches first, then partials; rejected left out');
        const alfama = done.items[0];
        assert.deepEqual([alfama.criteria['Based in Lisbon'].value, alfama.criteria['Founded in 2020 or later'].citations.map((c) => c.n), alfama.enrichments], ['yes', [1], { staff: 4, kind: 'studio' }], 'a source that does not exist is dropped');
        assert.equal(alfama.url, 'https://alfama-lanterns.example/');
        assert.deepEqual(done.items[1].enrichments, { staff: null, kind: 'studio' }, 'a blank number column is unknown (null), never 0');
        const all = await lists.get(OWNER, made1.id, { rejected: true });
        assert.deepEqual(all.items.filter((i) => i.status === 'rejected').map((i) => [i.name, i.criteria[i.name === 'Porto Lamps' ? 'Based in Lisbon' : 'Founded in 2020 or later'].reason]), [['Tejo Light Works', 'Founded 2015.'], ['Porto Lamps', 'In Porto.']], 'what was thrown away, and why');
        assert.ok(asked.some((b) => b.category === 'company'), 'a company list searches as a company search');
        ok('discover, then verify each candidate: matches, partials, and the rejected with their reasons');

        const m = await dbh.db.prepare('SELECT spent,reserved FROM exchange_key_months WHERE key_id = ?').get(made.key.id);
        assert.equal(Number(m.reserved), 0, 'the hold is released');
        assert.ok(Math.abs(Number(m.spent) - done.cost_usd) < 1e-9 && done.cost_usd > 0, `the key pays what the list cost (${m.spent} / ${done.cost_usd})`);
        ok('a key\'s list: its hold settled at what the searches and model steps cost');

        const csv = await lists.csv(OWNER, made1.id);
        const [head, first] = csv.trim().split('\n');
        assert.equal(head, 'name,url,status,Based in Lisbon,Founded in 2020 or later,staff,kind,sources');
        assert.equal(first, 'Alfama Lanterns,https://alfama-lanterns.example/,match,yes,yes,4,studio,https://directory.example/portugal https://alfama-lanterns.example/');
        ok('the items as CSV: each criterion and each column');

        asked.length = 0;
        const mine = await lists.create(OWNER, { query: 'lantern makers in Lisbon', criteria: ['Based in Lisbon'], count: 5 });
        assert.equal(mine.billing, 'free_only');
        await lists.drain();
        assert.ok(asked.length && asked.every((b) => b.free_only === true), 'a person\'s own list searches free engines only');
        // Imports: your own names checked and filled in, none searched for; an excluded name is never checked.
        const before = prompts.length;
        const given = await lists.create(OWNER, { query: 'lantern makers in Lisbon', criteria: ['Based in Lisbon', 'Founded in 2020 or later'], enrichments: spec.enrichments,
            candidates: ['Alfama Lanterns', { name: 'Porto Lamps', url: 'https://portolamps.example/' }, 'alfama lanterns', 'Tejo Light Works'], exclude: ['Tejo Light Works'] });
        await lists.drain();
        const checked = await lists.get(OWNER, given.id, { rejected: true });
        assert.deepEqual(checked.items.map((i) => [i.name, i.status]), [['Alfama Lanterns', 'match'], ['Porto Lamps', 'rejected']]);
        assert.ok(!prompts.slice(before).some((p) => p.schemaName === 'list_queries' || p.schemaName === 'list_candidates'), 'nothing searched for: the names were given');
        assert.equal(checked.candidates, 2, 'a name twice is one; an excluded one is left out');
        assert.deepEqual([checked.imported, checked.excluded], [4, 1], 'what it was given, as counts');
        ok('imports: your own names checked and filled in; exclusions never checked');

        const stop = await lists.create(OWNER, { query: 'lantern makers in Porto', count: 5 });
        const cancelled = await lists.cancel(OWNER, stop.id);
        assert.equal(cancelled.status, 'cancelled');
        await assert.rejects(() => lists.get('usr_01JAB2C3D4E5F6G7H8J9K0MNPR', made1.id), /no list/);
        assert.deepEqual(await lists.remove(OWNER, made1.id), { id: made1.id, removed: true });
        ok('a person\'s list is free engines only; cancel stops it; a list is its owner\'s alone');

        // Cancelled while discovering: the step that was running when the person cancelled stops there, the list
        // stays cancelled, no second hold is taken, and the key pays once: what the list had cost when it was cancelled
        // (the step then under way is on us).
        const key2 = await keys.create(OWNER, { name: 'Cancel', monthly_cap_usd: 1, allowed_models: ['openvibe'], expires_at: new Date(Date.now() + 600000).toISOString() });
        const usageOf = async (k) => ({ ...(await dbh.db.prepare('SELECT spent,reserved FROM exchange_key_months WHERE key_id = ?').get(k)),
            holds: Number((await dbh.db.prepare('SELECT count(*)::int AS n FROM exchange_key_usage WHERE key_id = ?').get(k)).n) });
        const waiting = pause('list_queries');
        const busy = await lists.create(OWNER, { query: 'lantern makers in Lisbon', criteria: ['Based in Lisbon'], count: 5, max_cost_usd: 0.3 }, { keyId: key2.key.id });
        const ticking = lists.tick();
        await waiting.reached;
        assert.equal((await lists.cancel(OWNER, busy.id)).status, 'cancelled');
        const searchesBefore = asked.length;
        waiting.go();
        await ticking;
        for (let i = 0; i < 5; i++) await lists.tick();
        const after = await lists.get(OWNER, busy.id);
        assert.equal(after.status, 'cancelled', 'the running step did not reopen it');
        assert.equal(asked.length, searchesBefore, 'nothing searched after the cancel');
        const u = await usageOf(key2.key.id);
        assert.equal(u.holds, 1, 'one hold on the key, never a second');
        assert.equal(Number(u.reserved), 0, 'the hold is released');
        assert.ok(after.cost_usd > 0 && Number(u.spent) <= after.cost_usd + 1e-9, `the key never pays more than the list cost (${u.spent} / ${after.cost_usd})`);
        ok('cancelled while discovering: stays cancelled, one hold, and the key never pays twice');

        // Removed while verifying: the running step stops, and its hold is settled at what was spent.
        const key3 = await keys.create(OWNER, { name: 'Remove', monthly_cap_usd: 1, allowed_models: ['openvibe'], expires_at: new Date(Date.now() + 600000).toISOString() });
        const gone = await lists.create(OWNER, { query: 'lantern makers in Lisbon', criteria: ['Based in Lisbon'], enrichments: spec.enrichments, count: 5, max_cost_usd: 0.3 }, { keyId: key3.key.id });
        await lists.tick();
        assert.equal((await lists.get(OWNER, gone.id)).status, 'verifying');
        const spentSoFar = Number((await dbh.db.prepare('SELECT cost_usd FROM search_lists WHERE id = ?').get(gone.id)).cost_usd);
        const tallyBefore = tally;
        const checking = pause('list_item');
        const ticking2 = lists.tick();
        await checking.reached;
        await lists.remove(OWNER, gone.id);
        checking.go();
        await ticking2;
        const u3 = await usageOf(key3.key.id);
        assert.equal(Number(u3.reserved), 0, 'a removed list\'s hold is released');
        const whole = spentSoFar + (tally - tallyBefore);
        assert.ok(Number(u3.spent) >= spentSoFar - 1e-9 && Number(u3.spent) <= whole + 1e-9, `the key pays what the list had cost when it was removed (${spentSoFar} <= ${u3.spent} <= ${whole})`);
        ok('removed while verifying: the step stops and the hold is settled at what was spent');

        // The read after a cancelled step fails once: the hold is not left reserved, the next tick settles it.
        let failOnce = false;
        const flakyDb = { prepare: (sql) => {
            const q = dbh.db.prepare(sql);
            if (sql !== 'SELECT status FROM search_lists WHERE id = ?') return q;
            return { get: (...a) => { if (failOnce) { failOnce = false; return Promise.reject(new Error('the database did not answer')); } return q.get(...a); }, run: (...a) => q.run(...a), all: (...a) => q.all(...a) };
        } };
        const flaky = createLists({ db: flakyDb, search, llm, keys, log: { warn() {}, log() {}, error() {} }, CHARGE });
        const key4 = await keys.create(OWNER, { name: 'Flaky', monthly_cap_usd: 1, allowed_models: ['openvibe'], expires_at: new Date(Date.now() + 600000).toISOString() });
        const shaky = await flaky.create(OWNER, { query: 'lantern makers in Lisbon', criteria: ['Based in Lisbon'], enrichments: spec.enrichments, count: 5, max_cost_usd: 0.3 }, { keyId: key4.key.id });
        await flaky.tick();
        const checking4 = pause('list_item');
        const ticking4 = flaky.tick();
        await checking4.reached;
        await flaky.cancel(OWNER, shaky.id);
        failOnce = true;   // the next status read (the one after the step) fails
        checking4.go();
        await ticking4;
        await flaky.tick();
        const u4 = await usageOf(key4.key.id);
        const cost4 = (await flaky.get(OWNER, shaky.id)).cost_usd;
        assert.equal(Number(u4.reserved), 0, 'a failed read does not leave the hold reserved');
        assert.ok(cost4 > 0 && Number(u4.spent) <= cost4 + 1e-9, `the key never pays more than the list cost (${u4.spent} / ${cost4})`);
        ok('a failed read after a cancelled step: the next tick settles the hold');
    } finally { await dbh.close(); }
    console.log(`search lists: ${pass} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
