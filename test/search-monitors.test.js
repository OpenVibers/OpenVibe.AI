'use strict';
// Search monitors (12-04, Exa's Monitors): a search on a schedule as its owner. Made with an Exchange key, each run is
// held and settled on that key's cap (never past its max_cost_usd); each run keeps only what no earlier run returned;
// new results go to the owner's webhooks as `search.monitor`; paused monitors wait; a new search starts over.
const assert = require('node:assert/strict');
const { boot, request } = require('./helpers');
const { createKeys } = require('../server/platform/keys');
const { searchOf } = require('../server/search/monitors');

const json = (body) => new Response(JSON.stringify(body));
const OWNER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';

(async () => {
    let pass = 0;
    const ok = (m) => { pass++; console.log(`  ✓ ${m}`); };
    assert.throws(() => searchOf({ q: 'x', depth: 'bottomless' }), /depth must be one of/);
    assert.deepEqual(searchOf({ q: 'x', stream: true, search_id: 'abcdefgh1', cache: true }), { q: 'x', depth: 'fast' }, 'never a stream, a fixed id or the cache');
    ok('a monitor\'s search is checked as /v1/search checks it');

    let round = 0;
    const h = await boot({
        env: { SEARCH_BRAVE_KEY: 'shared-brave-fixture', SEARCH_SERPER_KEY: 'shared-serper-fixture' },
        searchFetch: async (url) => {
            const host = new URL(url).hostname;
            // Each round of the engines finds what it found before, plus one new page.
            const extra = { title: `New lantern story ${round}`, link: `https://news.example.org/lantern-${round}`, snippet: 'A new lantern in Lisbon' };
            if (host === 'google.serper.dev') return json({ organic: [{ title: 'Lantern', link: 'https://www.example.org/article/', snippet: 'A new lantern in Lisbon for winter visitors' }, extra] });
            if (host === 'api.search.brave.com') return json(require('./fixtures/search/brave.json').response);
            return json({ results: [] });
        },
    });
    try {
        const keys = createKeys({ db: h.db });
        const made = await keys.create(OWNER, { name: 'Monitors', monthly_cap_usd: 1, allowed_models: ['openvibe'], expires_at: new Date(Date.now() + 600000).toISOString() });
        const month = () => h.db.prepare('SELECT spent,reserved FROM exchange_key_months WHERE key_id = ?').get(made.key.id);
        await h.webhooks.create({ owner: OWNER, input: { url: 'https://hooks.example.com/monitor', events: ['search.monitor'] } });

        const bad = await request(h.base, 'POST', '/v1/search/monitors', { tok: made.secret, body: { name: 'x', search: { q: 'lantern' }, every: '5m' } });
        assert.equal(bad.status, 422);
        assert.match(JSON.stringify(bad.body), /every must be one of 1h, 6h, 12h, 1d, 1w, 30d/);
        const res = await request(h.base, 'POST', '/v1/search/monitors', { tok: made.secret, body: { name: 'Lisbon lanterns', search: { q: 'lantern makers Lisbon', depth: 'fast' }, every: '1d', max_cost_usd: 0.05 } });
        assert.equal(res.status, 201, JSON.stringify(res.body));
        const mon = res.body;
        assert.match(mon.id, /^mon_/);
        assert.deepEqual([mon.every, mon.billing, mon.status, mon.max_cost_usd], ['1d', 'key', 'active', 0.05]);
        ok('a key makes a monitor: a search, a schedule, a cap per run; a schedule it cannot keep is refused');

        round = 1;
        const first = await request(h.base, 'POST', `/v1/search/monitors/${mon.id}/run`, { tok: made.secret });
        assert.equal(first.status, 200, JSON.stringify(first.body));
        assert.equal(first.body.status, 'ok');
        assert.ok(first.body.new_count >= 2, 'the first run: everything it found is new');
        assert.ok(first.body.cost_usd > 0 && first.body.cost_usd <= 0.05);
        const m1 = await month();
        assert.equal(Number(m1.reserved), 0, 'the hold is released');
        assert.ok(Math.abs(Number(m1.spent) - first.body.cost_usd) < 1e-9, `the key pays what the run cost (${m1.spent})`);
        round = 2;
        const second = await request(h.base, 'POST', `/v1/search/monitors/${mon.id}/run`, { tok: made.secret });
        assert.deepEqual(second.body.results.map((r) => r.url), ['https://news.example.org/lantern-2'], 'the second run: only what no earlier run returned');
        ok('each run is billed to the key and keeps only the new results');

        const deliveries = await h.db.prepare("SELECT payload FROM exchange_webhook_deliveries WHERE event_type = 'search.monitor' ORDER BY created_at").all();
        assert.equal(deliveries.length, 2, 'a search.monitor event for each run that found something new');
        const payload = typeof deliveries[1].payload === 'string' ? JSON.parse(deliveries[1].payload) : deliveries[1].payload;
        assert.deepEqual([payload.type, payload.data.monitor.name, payload.data.run.new_count, payload.data.results[0].url], ['search.monitor', 'Lisbon lanterns', 1, 'https://news.example.org/lantern-2']);
        ok('new results go to the owner\'s webhooks as search.monitor');

        const runs = await request(h.base, 'GET', `/v1/search/monitors/${mon.id}/runs`, { tok: made.secret });
        assert.deepEqual(runs.body.data.map((r) => r.new_count), [1, first.body.new_count], 'newest first');
        const list = await request(h.base, 'GET', '/v1/search/monitors', { tok: made.secret });
        assert.equal(list.body.data.length, 1);
        const one = await request(h.base, 'GET', `/v1/search/monitors/${mon.id}`, { tok: made.secret });
        assert.equal(one.body.runs, 2);
        assert.equal(one.body.last_runs.length, 2);
        ok('the monitor and its runs can be read back');

        // The schedule: a due monitor runs on the tick, a paused one waits, a new search starts over.
        await h.db.prepare('UPDATE search_monitors SET next_run_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), mon.id);
        const paused = await request(h.base, 'PATCH', `/v1/search/monitors/${mon.id}`, { tok: made.secret, body: { status: 'paused' } });
        assert.equal(paused.body.status, 'paused');
        assert.equal(await h.app.locals.searchMonitors.tick(), 0, 'a paused monitor does not run');
        await request(h.base, 'PATCH', `/v1/search/monitors/${mon.id}`, { tok: made.secret, body: { status: 'active', search: { q: 'lantern workshops Porto', depth: 'fast' } } });
        round = 3;
        assert.equal(await h.app.locals.searchMonitors.tick(), 1, 'the due monitor runs once');
        assert.equal(await h.app.locals.searchMonitors.tick(), 0, 'and not again until its next time');
        const after = await request(h.base, 'GET', `/v1/search/monitors/${mon.id}`, { tok: made.secret });
        assert.ok(after.body.last_runs[0].new_count >= 2, 'a new search starts over: what the old one saw no longer counts');
        assert.ok(Date.parse(after.body.next_run_at) > Date.now() + 23 * 3600 * 1000, 'next run a day on');
        ok('due monitors run on the tick, once; paused ones wait; a new search starts over');

        const other = await keys.create('usr_01JAB2C3D4E5F6G7H8J9K0MNPR', { name: 'Other', monthly_cap_usd: 1, allowed_models: ['openvibe'], expires_at: new Date(Date.now() + 600000).toISOString() });
        assert.equal((await request(h.base, 'GET', `/v1/search/monitors/${mon.id}`, { tok: other.secret })).status, 404, 'another person\'s key never sees it');
        const gone = await request(h.base, 'DELETE', `/v1/search/monitors/${mon.id}`, { tok: made.secret });
        assert.deepEqual(gone.body, { id: mon.id, removed: true });
        assert.equal((await request(h.base, 'GET', '/v1/search/monitors', { tok: made.secret })).body.data.length, 0);
        ok('a monitor is its owner\'s alone, and goes with its runs');
    } finally { await h.stop(); }
    console.log(`search monitors: ${pass} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
