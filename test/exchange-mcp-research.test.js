'use strict';
// The Exchange MCP server's Exa-like tools (12-04): exchange_contents reads many pages, exchange_research and
// exchange_list start a run and wait for it (or answer its id to read later with { id }). A fake Exchange answers; no
// test reaches the network, and every call carries the person's token.
const assert = require('node:assert/strict');
const { createExchangeMcp } = require('../server/mcp/exchange');

const TOKEN = 'ovk_test_person_token_0123456789';
const RID = 'sres_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const LID = 'slst_01JAB2C3D4E5F6G7H8J9K0MNPQ';

(async () => {
    let pass = 0;
    const ok = (m) => { pass++; console.log(`  ✓ ${m}`); };
    const calls = [];
    let reads = 0;
    const json = (v, s = 200) => new Response(JSON.stringify(v), { status: s, headers: { 'content-type': 'application/json' } });
    const fetchImpl = async (url, init = {}) => {
        const u = new URL(url);
        const body = init.body ? JSON.parse(init.body) : null;
        calls.push({ method: init.method || 'GET', path: u.pathname + u.search, body, auth: init.headers.Authorization });
        if (u.pathname === '/v1/contents') return json({ results: [{ url: 'https://example.org/', title: 'Lanterns', text: 'x'.repeat(70000) }], statuses: [{ url: 'https://example.org/', status: 'ok' }], receipt: { id: 'rcpt_c', cost_usd: 0.001 } });
        if (u.pathname === '/v1/search/research' && init.method === 'POST') return json({ id: RID, status: 'queued', events: [{ type: 'queued' }] }, 201);
        if (u.pathname === `/v1/search/research/${RID}`) {
            reads++;
            return json(reads < 2 ? { id: RID, status: 'searching', events: [{ type: 'queued' }, { type: 'plan' }] }
                : { id: RID, status: 'done', output: { content: 'Five workshops [1].', citations: [{ n: 1, url: 'https://example.org/' }] }, events: [{ type: 'queued' }, { type: 'plan' }, { type: 'finding' }, { type: 'writing' }, { type: 'output' }, { type: 'done' }] });
        }
        if (u.pathname === '/v1/find') return json({ things: [], sources: [], gaps: [], receipt: { engine: 'find', cost_usd: 0.02 } });
        if (u.pathname === '/v1/search/lists' && init.method === 'POST') return json({ id: LID, status: 'queued' }, 201);
        if (u.pathname === `/v1/search/lists/${LID}`) return json({ id: LID, status: 'verifying', matched: 1, items: [{ name: 'Alfama Lanterns', status: 'match' }] });
        return json({ detail: 'no' }, 404);
    };
    const mcp = createExchangeMcp({ token: TOKEN, baseUrl: 'https://api.example.test', fetchImpl });
    const callTool = async (name, args) => {
        const r = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
        assert.ok(!r.result.isError, JSON.stringify(r.result));
        return JSON.parse(r.result.content[0].text);
    };

    const listed = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const names = listed.result.tools.map((t) => t.name);
    for (const n of ['exchange_search', 'exchange_contents', 'exchange_research', 'exchange_list']) assert.ok(names.includes(n), `${n} is listed`);
    // The list asked for find's profiles (a 404 here, so the built-in ones): the tool calls below are counted from here.
    assert.deepEqual(calls.splice(0).map((c) => c.path), ['/v1/find/profiles']);
    ok('the tools: search, contents, research and lists, as Exa\'s MCP server has');

    const pages = await callTool('exchange_contents', { urls: ['https://example.org/'], highlights: { query: 'lanterns' }, as_of: '2025-01-01', nope: 1 });
    assert.deepEqual(calls[0].body, { urls: ['https://example.org/'], highlights: { query: 'lanterns' }, as_of: '2025-01-01' }, 'only the fields it knows');
    assert.equal(calls[0].auth, `Bearer ${TOKEN}`);
    assert.equal(pages.results[0].text.length, 60000);
    assert.equal(pages.results[0].cut, true, 'a long page is cut, and says so');
    ok('exchange_contents: many pages, only known fields, long text cut');

    calls.length = 0;
    const done = await callTool('exchange_research', { instructions: 'Where are lanterns made in Lisbon?', effort: 'low', wait_s: 30 });
    assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), ['POST /v1/search/research', `GET /v1/search/research/${RID}`, `GET /v1/search/research/${RID}`]);
    assert.equal(done.status, 'done');
    assert.equal(done.output.content, 'Five workshops [1].');
    assert.deepEqual(done.steps, ['queued', 'plan', 'finding', 'writing', 'output', 'done']);
    ok('exchange_research: starts a run and waits for its cited report');

    calls.length = 0;
    const going = await callTool('exchange_list', { query: 'lantern makers in Lisbon', criteria: ['Based in Lisbon'], candidates: ['Alfama Lanterns'], wait_s: 0 });
    assert.equal(going.status, 'queued');
    assert.match(going.note, new RegExp(`\\{ "id": "${LID}" \\}`), 'a list still building says how to read it later');
    const later = await callTool('exchange_list', { id: LID, rejected: true, wait_s: 0 });
    assert.equal(calls.pop().path, `/v1/search/lists/${LID}?rejected=1`);
    assert.deepEqual(later.items, [{ name: 'Alfama Lanterns', status: 'match' }]);
    const bad = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'exchange_list', arguments: { criteria: ['x'] } } });
    assert.ok(bad.result.isError && /query says what the list is of/.test(bad.result.content[0].text));
    ok('exchange_list: answers its id while building, reads it later with { id }; a list needs a query');
    // exchange_find waits longer than a find may run (12-23): a find answers within FIND_TIME_MS with what it has, and a tool
    // that gave up before that left its caller with nothing and the key charged.
    {
        const { FIND_TIME_MS } = require('../server/search/find-profiles');
        const waits = [], timeout = AbortSignal.timeout;
        AbortSignal.timeout = (ms) => { waits.push(ms); return timeout.call(AbortSignal, ms); };
        let found;
        try { calls.length = 0; found = await callTool('exchange_find', { q: 'Sonic Timberland boot', profile: 'shoe_release' }); }
        finally { AbortSignal.timeout = timeout; }
        assert.deepEqual([calls.map((c) => `${c.method} ${c.path}`), found.receipt.engine], [['POST /v1/find'], 'find']);
        assert.equal(waits.length, 1);
        assert.ok(waits[0] > FIND_TIME_MS && waits[0] < 180000, `the tool waits ${waits[0]} ms: more than a find's ${FIND_TIME_MS}, less than nginx's 180 s`);
    }
    ok('exchange_find waits longer than a find may run');
    console.log(`exchange-mcp-research: ${pass} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
