'use strict';
// Research runs (12-04, Exa's Agent): instructions in; questions planned, each searched with a sourced answer, gaps
// searched (more effort, more rounds), then a report with every claim cited against one source list, or the asker's
// schema filled with each field's sources. Over a migrated test database, a fake search and a fake model.
const assert = require('node:assert/strict');
const { testDb } = require('./db');
const { createKeys } = require('../server/platform/keys');
const { CHARGE } = require('../server/search');
const { createResearch, specOf, renumber } = require('../server/search/research');

const OWNER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const PAGES = {
    'lantern makers Lisbon': { text: 'Five workshops make lanterns in Lisbon [1], most in Alfama [2].', cites: [['Lisbon crafts', 'https://crafts.example/lisbon'], ['Alfama guide', 'https://alfama.example/guide']] },
    'lantern prices Lisbon': { text: 'A hand-made lantern costs 40 to 120 euros [1].', cites: [['Lisbon crafts', 'https://crafts.example/lisbon']] },
    'lantern workshop visits': { text: 'Two workshops take visitors on Saturdays [1].', cites: [['Visit Lisbon', 'https://visit.example/lanterns']] },
};

(async () => {
    let pass = 0;
    const ok = (m) => { pass++; console.log(`  ✓ ${m}`); };
    assert.throws(() => specOf({ instructions: '' }), /instructions must say what to find out/);
    assert.throws(() => specOf({ instructions: 'x', effort: 'ultra' }), /effort must be one of minimal, low, medium, high/);
    assert.throws(() => specOf({ instructions: 'x', output_schema: { type: 'array' } }), /JSON schema of an object/);
    assert.equal(specOf({ instructions: ' x ' }).effort, 'low');
    const pool = [{ title: 'A', url: 'https://a.example/' }];
    assert.equal(renumber('One [1]. Two [2]. Three [7].', [{ n: 1, title: 'B', url: 'https://b.example/' }, { n: 2, title: 'A', url: 'https://a.example/' }], pool), 'One [2]. Two [1]. Three .');
    assert.deepEqual(pool.map((p) => p.url), ['https://a.example/', 'https://b.example/'], 'one source list across findings, by address');
    ok('the ask is checked; each finding\'s marks are renumbered against one source list');

    const dbh = await testDb();
    const asked = [], prompts = [];
    let gate = null;   // { on, reached, wait }: that model step (or search) waits until the test lets it go
    const pause = (on) => { let reached, go; const r = new Promise((y) => { reached = y; }); const w = new Promise((y) => { go = y; }); gate = { on, reached, wait: w }; return { reached: r, go }; };
    const hold = async (name) => { if (gate && gate.on === name) { const g = gate; gate = null; g.reached(); await g.wait; } };
    const search = { search: async (kind, body) => {
        asked.push(body);
        await hold('search');
        const p = PAGES[body.q] || { text: null, cites: [] };
        return Object.defineProperty({ results: p.cites.map(([title, url]) => ({ title, url })), answer: p.text ? { text: p.text, citations: p.cites.map(([title, url], i) => ({ n: i + 1, title, url })) } : null }, CHARGE, { value: body.free_only ? 0 : 0.003 });
    } };
    const llm = { call: async (req) => {
        prompts.push(req);
        await hold(req.schemaName);
        if (req.schemaName === 'research_plan') return { json: { questions: ['lantern makers Lisbon', 'lantern prices Lisbon'] }, cost_usd: 0.0004 };
        if (req.schemaName === 'research_gaps') return { json: { questions: ['lantern workshop visits', 'lantern makers Lisbon'] }, cost_usd: 0.0004 };
        if (req.schemaName === 'research_report') {
            assert.match(req.user, /\[1\] Lisbon crafts — https:\/\/crafts\.example\/lisbon\n\[2\] Alfama guide/);
            assert.match(req.user, /costs 40 to 120 euros \[1\]/, 'the second finding\'s [1] is the same source as the first\'s');
            assert.match(req.user, /visitors on Saturdays \[3\]/);
            return { json: { report: 'Five workshops make lanterns in Lisbon [1], most in Alfama [2]. You can visit two on Saturdays [3]. Prices run 40 to 120 euros [1][9].' }, cost_usd: 0.002 };
        }
        if (req.schemaName === 'research_structured') return { json: { value: { workshops: 5, price_range: '40–120 EUR' }, grounding: [{ field: 'workshops', cited: [1, 12], confidence: 0.8 }] }, cost_usd: 0.002 };
        throw new Error('unexpected ' + req.schemaName);
    } };
    const keys = createKeys({ db: dbh.db });
    const made = await keys.create(OWNER, { name: 'Research', monthly_cap_usd: 1, allowed_models: ['openvibe'], expires_at: new Date(Date.now() + 600000).toISOString() });
    const research = createResearch({ db: dbh.db, search, llm, keys, log: { warn() {}, log() {}, error() {} }, CHARGE });
    try {
        const run = await research.create(OWNER, { instructions: 'Where can I buy a hand-made lantern in Lisbon, and what does it cost?', effort: 'medium' }, { keyId: made.key.id });
        assert.deepEqual([run.status, run.billing, run.max_cost_usd], ['queued', 'key', 0.4]);
        await research.drain();
        const done = await research.get(OWNER, run.id);
        assert.equal(done.status, 'done', JSON.stringify(done));
        assert.deepEqual(done.events.map((e) => e.type), ['queued', 'plan', 'finding', 'finding', 'gaps', 'finding', 'writing', 'output', 'done']);
        assert.deepEqual(done.events[4].questions, ['lantern workshop visits'], 'a gap already asked is not asked again');
        assert.equal(done.rounds, 1);
        assert.equal(done.output.content, 'Five workshops make lanterns in Lisbon [1], most in Alfama [2]. You can visit two on Saturdays [3]. Prices run 40 to 120 euros [1].', 'a mark with no source is dropped');
        assert.deepEqual(done.output.citations.map((c) => [c.n, c.url]), [[1, 'https://crafts.example/lisbon'], [2, 'https://alfama.example/guide'], [3, 'https://visit.example/lanterns']]);
        assert.ok(asked.every((b) => b.output === 'answer' && b.depth === 'standard' && b.max_cost_usd > 0 && /hand-made lantern/.test(b.objective)), 'each question a sourced search at the effort\'s depth, on the key');
        ok('plan, search, a round for the gaps, then a report cited against one source list');

        const m = await dbh.db.prepare('SELECT spent,reserved FROM exchange_key_months WHERE key_id = ?').get(made.key.id);
        assert.equal(Number(m.reserved), 0, 'the hold is released');
        assert.ok(Math.abs(Number(m.spent) - done.cost_usd) < 1e-9 && done.cost_usd > 0.009, `the key pays what the run cost (${m.spent} / ${done.cost_usd})`);
        ok('a key\'s run: its hold settled at what the searches and model steps cost');

        asked.length = 0;
        const shaped = await research.create(OWNER, { instructions: 'Lantern workshops in Lisbon: how many, and the price range', effort: 'low', output_schema: { type: 'object', properties: { workshops: { type: 'integer' }, price_range: { type: 'string' } } } });
        assert.equal(shaped.billing, 'free_only');
        await research.drain();
        const filled = await research.get(OWNER, shaped.id);
        assert.deepEqual(filled.output.structured, { workshops: 5, price_range: '40–120 EUR' });
        assert.deepEqual(filled.output.grounding, [{ field: 'workshops', citations: [{ n: 1, title: 'Lisbon crafts', url: 'https://crafts.example/lisbon' }], confidence: 0.8 }]);
        assert.ok(!filled.events.some((e) => e.type === 'gaps'), 'low effort: no second round');
        assert.ok(asked.length && asked.every((b) => b.free_only === true && b.depth === 'fast'), 'a person\'s run searches free engines only');
        const plan = prompts.filter((p) => p.schemaName === 'research_plan').pop();
        assert.match(plan.user, /fill this JSON schema/, 'the plan knows the schema it must fill');
        ok('a schema filled from the findings, each field with its sources and how sure; a person\'s run is free engines only');

        const since = await research.eventsSince(OWNER, shaped.id, 3);
        assert.equal(since.ended, true);
        assert.equal(since.events[0].type, filled.events[3].type, 'events from where the stream left off');
        const stop = await research.create(OWNER, { instructions: 'lantern history', effort: 'minimal' });
        const cancelled = await research.cancel(OWNER, stop.id);
        assert.equal(cancelled.status, 'cancelled');
        assert.equal(cancelled.events.pop().type, 'cancelled');
        await assert.rejects(() => research.get('usr_01JAB2C3D4E5F6G7H8J9K0MNPR', run.id), /no research run/);
        assert.equal((await research.list(OWNER)).data.length, 3);
        ok('events from any point; cancel stops a run; a run is its owner\'s alone');

        // Cancelled while planning, and while searching: the step that was running stops there, the run stays
        // cancelled, no second hold is taken, and the key pays what the run cost, once.
        for (const on of ['research_plan', 'search']) {
            const key = await keys.create(OWNER, { name: `Cancel ${on}`, monthly_cap_usd: 1, allowed_models: ['openvibe'], expires_at: new Date(Date.now() + 600000).toISOString() });
            const waiting = pause(on);
            const busy = await research.create(OWNER, { instructions: 'Where can I buy a hand-made lantern in Lisbon?', effort: 'medium' }, { keyId: key.key.id });
            const ticking = (async () => { while ((await research.get(OWNER, busy.id)).status !== 'cancelled' && gate) await research.tick(); })();
            await waiting.reached;
            assert.equal((await research.cancel(OWNER, busy.id)).status, 'cancelled');
            const before = [asked.length, prompts.length];
            waiting.go();
            await ticking;
            for (let i = 0; i < 6; i++) await research.tick();
            const after = await research.get(OWNER, busy.id);
            assert.equal(after.status, 'cancelled', `${on}: the running step did not reopen it`);
            assert.equal(after.events.filter((e) => e.type === 'cancelled').length, 1);
            assert.equal(after.events[after.events.length - 1].type, 'cancelled', `${on}: no step's event after the cancel`);
            assert.deepEqual([asked.length, prompts.length], before, `${on}: nothing searched or asked after the cancel`);
            const u = await dbh.db.prepare('SELECT spent,reserved FROM exchange_key_months WHERE key_id = ?').get(key.key.id);
            const n = Number((await dbh.db.prepare('SELECT count(*)::int AS n FROM exchange_key_usage WHERE key_id = ?').get(key.key.id)).n);
            assert.equal(n, 1, `${on}: one hold on the key, never a second`);
            assert.equal(Number(u.reserved), 0, `${on}: the hold is released`);
            assert.ok(after.cost_usd > 0 && Math.abs(Number(u.spent) - after.cost_usd) < 1e-9, `${on}: the key pays what the run cost, once (${u.spent} / ${after.cost_usd})`);
        }
        ok('cancelled while planning or searching: stays cancelled, one hold, the key pays the run\'s cost once');

        // The read after a cancelled step fails once: the hold is not left reserved, the next tick settles it.
        let failOnce = false;
        const flakyDb = { prepare: (sql) => {
            const q = dbh.db.prepare(sql);
            if (sql !== 'SELECT status FROM search_research WHERE id = ?') return q;
            return { get: (...a) => { if (failOnce) { failOnce = false; return Promise.reject(new Error('the database did not answer')); } return q.get(...a); }, run: (...a) => q.run(...a), all: (...a) => q.all(...a) };
        } };
        const flaky = createResearch({ db: flakyDb, search, llm, keys, log: { warn() {}, log() {}, error() {} }, CHARGE });
        const fkey = await keys.create(OWNER, { name: 'Flaky', monthly_cap_usd: 1, allowed_models: ['openvibe'], expires_at: new Date(Date.now() + 600000).toISOString() });
        const planning = pause('research_plan');
        const shaky = await flaky.create(OWNER, { instructions: 'Where can I buy a hand-made lantern in Lisbon?', effort: 'medium' }, { keyId: fkey.key.id });
        const ticking = flaky.tick();
        await planning.reached;
        await flaky.cancel(OWNER, shaky.id);
        failOnce = true;   // the next status read (the one after the step) fails
        planning.go();
        await ticking;
        await flaky.tick();
        const fu = await dbh.db.prepare('SELECT spent,reserved FROM exchange_key_months WHERE key_id = ?').get(fkey.key.id);
        const fcost = (await flaky.get(OWNER, shaky.id)).cost_usd;
        assert.equal(Number(fu.reserved), 0, 'a failed read does not leave the hold reserved');
        assert.ok(fcost > 0 && Math.abs(Number(fu.spent) - fcost) < 1e-9, `the key pays what the run cost (${fu.spent} / ${fcost})`);
        ok('a failed read after a cancelled step: the next tick settles the hold');
    } finally { await dbh.close(); }
    console.log(`search research: ${pass} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
