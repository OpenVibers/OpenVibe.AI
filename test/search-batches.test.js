'use strict';
// Search batches (12-04, Exa's Batch API): many /v1/search and /v1/contents requests in one call, run in the
// background, answered later as JSON Lines. Made with an Exchange key, each item is billed to that key at its own cost
// and none starts past the batch's cap; each item is checked as its endpoint checks it; cancel skips what had not run.
const assert = require('node:assert/strict');
const { boot, request } = require('./helpers');
const { createKeys } = require('../server/platform/keys');
const { requestsOf } = require('../server/search/batches');

const json = (body) => new Response(JSON.stringify(body));
const OWNER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';

(async () => {
    let pass = 0;
    const ok = (m) => { pass++; console.log(`  ✓ ${m}`); };
    assert.throws(() => requestsOf([]), /1–100 requests/);
    assert.throws(() => requestsOf([{ path: '/v1/chat/completions', body: {} }]), /must be \/v1\/search or \/v1\/contents/);
    assert.throws(() => requestsOf([{ custom_id: 'a', body: { q: 'x' } }, { custom_id: 'a', body: { q: 'y' } }]), /used twice/);
    assert.throws(() => requestsOf([{ body: { q: 'x', depth: 'bottomless' } }]), /requests\[0\] \(item-1\): depth must be one of/);
    assert.throws(() => requestsOf([{ path: '/v1/contents', body: { urls: ['ftp://x'] } }]), /not a public https address/);
    assert.deepEqual(requestsOf([{ body: { q: 'x', stream: true } }]).map((x) => [x.custom_id, x.path, x.body]), [['item-1', '/v1/search', { q: 'x' }]]);
    ok('each request is checked as its endpoint checks it; names are unique; never a stream');

    const h = await boot({
        env: { SEARCH_BRAVE_KEY: 'shared-brave-fixture', SEARCH_SERPER_KEY: 'shared-serper-fixture' },
        searchFetch: async (url) => {
            const host = new URL(url).hostname;
            if (host === 'google.serper.dev') return json({ organic: [{ title: 'Lantern', link: 'https://www.example.org/article/', snippet: 'A new lantern in Lisbon' }] });
            if (host === 'api.search.brave.com') return json(require('./fixtures/search/brave.json').response);
            if (host === 'www.example.org' || host === 'example.org') return new Response('<html><head><title>Lanterns</title></head><body><p>Five lantern makers in Lisbon open their workshops this winter.</p></body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
            return json({ results: [] });
        },
    });
    try {
        const keys = createKeys({ db: h.db });
        const made = await keys.create(OWNER, { name: 'Batches', monthly_cap_usd: 1, allowed_models: ['openvibe'], expires_at: new Date(Date.now() + 600000).toISOString() });
        const month = () => h.db.prepare('SELECT spent,reserved FROM exchange_key_months WHERE key_id = ?').get(made.key.id);
        const res = await request(h.base, 'POST', '/v1/search/batches', { tok: made.secret, body: { requests: [
            { custom_id: 'lisbon', body: { q: 'lantern makers Lisbon', depth: 'fast', cache: false } },
            { custom_id: 'page', path: '/v1/contents', body: { urls: ['https://www.example.org/'], text: { max_characters: 300 } } },
            { custom_id: 'porto', body: { q: 'lantern makers Porto', depth: 'fast', cache: false } },
        ], max_cost_usd: 0.5 } });
        assert.equal(res.status, 201, JSON.stringify(res.body));
        assert.deepEqual([res.body.status, res.body.total, res.body.billing], ['queued', 3, 'key']);
        await h.app.locals.searchBatches.drain();
        const done = await request(h.base, 'GET', `/v1/search/batches/${res.body.id}`, { tok: made.secret });
        assert.deepEqual([done.body.status, done.body.done, done.body.failed], ['done', 3, 0], JSON.stringify(done.body));
        assert.deepEqual(done.body.items.map((x) => [x.custom_id, x.status]), [['lisbon', 'ok'], ['page', 'ok'], ['porto', 'ok']]);
        const m = await month();
        assert.equal(Number(m.reserved), 0, 'every hold released');
        assert.ok(Math.abs(Number(m.spent) - done.body.cost_usd) < 1e-9 && done.body.cost_usd > 0, `the key pays what the items cost (${m.spent} / ${done.body.cost_usd})`);
        ok('a key\'s batch runs in the background; each item billed to the key at what it cost');

        const out = await fetch(`${h.base}/v1/search/batches/${res.body.id}/results`, { headers: { authorization: `Bearer ${made.secret}` } });
        assert.match(out.headers.get('content-type'), /application\/x-ndjson/);
        const lines = (await out.text()).trim().split('\n').map((l) => JSON.parse(l));
        assert.deepEqual(lines.map((l) => l.custom_id), ['lisbon', 'page', 'porto'], 'in the order asked');
        assert.equal(lines[0].result.receipt.engine, 'multi');
        assert.match(lines[1].result.results[0].text, /Five lantern makers/);
        ok('the answers as JSON Lines, one per request, in order');

        const capped = await request(h.base, 'POST', '/v1/search/batches', { tok: made.secret, body: { requests: [
            { custom_id: 'a', body: { q: 'lantern shops Faro', depth: 'fast', cache: false } }, { custom_id: 'b', body: { q: 'lantern shops Braga', depth: 'fast', cache: false } },
        ], max_cost_usd: 0 } });
        await h.app.locals.searchBatches.drain();
        const free = await request(h.base, 'GET', `/v1/search/batches/${capped.body.id}`, { tok: made.secret });
        assert.equal(free.body.cost_usd, 0, 'a batch capped at 0 runs on free engines only');
        ok('a batch\'s cap: nothing paid past it (0: free engines only)');

        const big = await request(h.base, 'POST', '/v1/search/batches', { tok: made.secret, body: { requests: Array.from({ length: 6 }, (_, i) => ({ custom_id: `q${i}`, body: { q: `lantern ${i}` } })) } });
        const cancelled = await request(h.base, 'POST', `/v1/search/batches/${big.body.id}/cancel`, { tok: made.secret });
        assert.equal(cancelled.body.status, 'cancelled');
        assert.ok(cancelled.body.items.every((x) => x.status === 'skipped'), 'what had not run is skipped');
        ok('cancel skips what had not started');

        const other = await keys.create('usr_01JAB2C3D4E5F6G7H8J9K0MNPR', { name: 'Other', monthly_cap_usd: 1, allowed_models: ['openvibe'], expires_at: new Date(Date.now() + 600000).toISOString() });
        assert.equal((await request(h.base, 'GET', `/v1/search/batches/${res.body.id}`, { tok: other.secret })).status, 404);
        assert.equal((await request(h.base, 'GET', '/v1/search/batches', { tok: made.secret })).body.data.length, 3);
        ok('a batch is its owner\'s alone');

        // Cancelled while an item is running: the batch says cancelled at once and stays cancelled; the running item
        // ends and counts, what had not run is skipped.
        {
            const { createBatches } = require('../server/search/batches');
            const { CHARGE } = require('../server/search');
            let reached, go;
            const there = new Promise((y) => { reached = y; }), let_go = new Promise((y) => { go = y; });
            let first = true;
            const slow = { search: async () => { if (first) { first = false; reached(); await let_go; } return Object.defineProperty({ results: [] }, CHARGE, { value: 0 }); } };
            const own = createBatches({ db: h.db, search: slow, log: { warn() {} }, CHARGE });
            const who = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPS';
            const b = await own.create(who, { requests: Array.from({ length: 6 }, (_, i) => ({ custom_id: `c${i}`, body: { q: `lantern ${i}` } })) });
            const ticking = own.tick();
            await there;
            assert.equal((await own.cancel(who, b.id)).status, 'cancelled', 'cancel answers cancelled while an item still runs');
            go();
            await ticking;
            await own.drain();
            const after = await own.get(who, b.id);
            assert.equal(after.status, 'cancelled', 'the running item does not make it done');
            assert.deepEqual(after.items.map((x) => x.status), ['ok', 'ok', 'ok', 'skipped', 'skipped', 'skipped']);
            ok('a batch cancelled while an item runs stays cancelled');
        }

        // Cancelled during a tick, after the tick read the batch as queued and before it moved it to running: the
        // move finds it no longer queued and leaves it, so it stays cancelled, runs nothing and never ends done.
        {
            const { createBatches } = require('../server/search/batches');
            const { CHARGE } = require('../server/search');
            let sent = 0, own = null, b = null;
            const who = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPT';
            const db = {
                prepare(sql) {
                    const st = h.db.prepare(sql);
                    if (!/^UPDATE search_batches SET status = 'running'/.test(sql)) return st;
                    return { ...st, run: async (...args) => { await own.cancel(who, b.id); return st.run(...args); } };
                },
            };
            const counting = { search: async () => { sent++; return Object.defineProperty({ results: [] }, CHARGE, { value: 0 }); } };
            own = createBatches({ db, search: counting, log: { warn() {} }, CHARGE });
            b = await own.create(who, { requests: [{ custom_id: 'a', body: { q: 'lantern a' } }, { custom_id: 'b', body: { q: 'lantern b' } }] });
            assert.equal(await own.tick(), 0, 'the tick runs nothing of a batch cancelled under it');
            await own.drain();
            const after = await own.get(who, b.id);
            assert.equal(after.status, 'cancelled', 'the tick\'s queued -> running write does not reopen a cancelled batch');
            assert.ok(after.finished_at, 'it keeps the time it was cancelled');
            assert.deepEqual(after.items.map((x) => x.status), ['skipped', 'skipped']);
            assert.equal(sent, 0, 'no search is sent');
            ok('a batch cancelled during a tick, before it starts running, stays cancelled');
        }

        // Research runs share this door (server/search/research.js; its own test runs the steps): the SSE stream sends
        // every event so far, then the run, and ends once the run has ended.
        const rid = 'sres_01JAB2C3D4E5F6G7H8J9K0MNPQ';
        const at = new Date().toISOString();
        await h.db.prepare(`INSERT INTO search_research (id, owner_subject, key_id, status, spec, events, output, max_cost_usd, created_at, updated_at, finished_at) VALUES (?, ?, NULL, 'done', ?, ?, ?, 0, ?, ?, ?)`)
            .run(rid, OWNER, JSON.stringify({ instructions: 'lanterns', effort: 'minimal' }), JSON.stringify([{ at, type: 'queued' }, { at, type: 'plan', questions: ['lanterns'] }, { at, type: 'done' }]), JSON.stringify({ content: 'Lanterns [1].', citations: [{ n: 1, title: 'L', url: 'https://example.org/' }] }), at, at, at);
        const sse = await fetch(`${h.base}/v1/search/research/${rid}/events`, { headers: { authorization: `Bearer ${made.secret}` } });
        assert.match(sse.headers.get('content-type'), /text\/event-stream/);
        const text = await sse.text();
        assert.deepEqual([...text.matchAll(/^event: (\w+)$/gm)].map((x) => x[1]), ['queued', 'plan', 'done', 'run']);
        assert.match(text, /"content":"Lanterns \[1\]\."/);
        assert.equal((await fetch(`${h.base}/v1/search/research/${rid}/events`, { headers: { authorization: `Bearer ${other.secret}` } })).status, 404);
        ok('a research run\'s events stream (SSE), then the run; another person\'s is not found');
    } finally { await h.stop(); }
    console.log(`search batches: ${pass} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
