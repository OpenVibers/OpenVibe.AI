'use strict';
// The /v1/find profile list in /openapi.json and in the MCP exchange_find tool is the running finder's set: a profile given
// to the finder as data (createSearch's findProfiles) is documented and offered too, and without one both are exactly the
// built-in profiles, as before. The MCP server reads the set from the Exchange it calls (GET /v1/find/profiles): once, shared
// by two lists at once, and the built-in set when that read fails, is late, or answers a list it cannot use.
const assert = require('node:assert/strict');
const H = require('./helpers');
const { PROFILES, listProfiles, profileSet } = require('../server/search/find-profiles');
const { createExchangeMcp, TOOLS } = require('../server/mcp/exchange');

const BUILT_IN = Object.keys(PROFILES);
const BOARD_GAME = { board_game: { about: 'a board game', kinds: ['board_game'], fields: [
    { name: 'publisher', type: 'text', about: 'who publishes it', owner: true }, { name: 'players', type: 'text', about: 'how many can play' },
] } };
const enumOf = (doc) => doc.paths['/v1/find'].post.requestBody.content['application/json'].schema.properties.profile.enum;
const findTool = (list) => list.result.tools.find((t) => t.name === 'exchange_find');
const listOf = (mcp, id = 1) => mcp.handle({ jsonrpc: '2.0', id, method: 'tools/list' });
const answer = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// A run that stops before its last check fails: a wait nothing holds open (AbortSignal.timeout's timer is unref'd) would
// otherwise end the process early with code 0 and the checks after it unrun.
let finished = false;
process.on('exit', () => { if (!finished) { console.error('the test ended before its last check'); process.exitCode = 1; } });

(async () => {
    // The app given an extra profile: its document lists it, and the hashed copy is the same bytes.
    const extra = await H.boot({ findProfiles: BOARD_GAME });
    let extraHash;
    try {
        const r = await H.request(extra.base, 'GET', '/openapi.json');
        assert.equal(r.status, 200);
        assert.deepEqual(enumOf(r.body), [...BUILT_IN, 'board_game'], 'the extra profile is documented beside the built-in ones');
        extraHash = r.headers.get('link');
        const hashed = /^<([^>]+)>/.exec(extraHash)[1];
        assert.deepEqual((await H.request(extra.base, 'GET', hashed)).body, r.body);
    } finally { await extra.stop(); }

    // The app as production runs it, booted after the other: the built-in profiles only, and another document.
    const plain = await H.boot();
    try {
        const r = await H.request(plain.base, 'GET', '/openapi.json');
        assert.deepEqual(enumOf(r.body), BUILT_IN, 'no extra profile: the built-in ones, as before');
        assert.notEqual(r.headers.get('link'), extraHash, 'the two documents are not the same bytes');
        assert.deepEqual(r.body.paths['/v1/find'], require('../server/search/openapi').paths['/v1/find'], 'nothing else about /v1/find changed');
    } finally { await plain.stop(); }
    console.log('ok: /openapi.json lists the running finder\'s profiles, and only the built-in ones by default');

    // The MCP server: the Exchange's own set.
    let asked = 0, reply = () => answer(200, { data: [...BUILT_IN, 'board_game'].map((id) => ({ id })) });
    const fetchImpl = async (url, init) => {
        assert.equal(new URL(url).pathname, '/v1/find/profiles');
        assert.equal(init.headers.Authorization, 'Bearer ovk_test');
        asked++;
        return reply(init);
    };
    const mcp = createExchangeMcp({ token: 'ovk_test', baseUrl: 'https://exchange.test', fetchImpl });
    const [one, two] = await Promise.all([listOf(mcp, 1), listOf(mcp, 2)]);
    assert.equal(asked, 1, 'two lists at once share one read');
    for (const list of [one, two]) assert.deepEqual(findTool(list).inputSchema.properties.profile.enum, [...BUILT_IN, 'board_game']);
    assert.deepEqual(one.result.tools.filter((t) => t.name !== 'exchange_find'), TOOLS.filter((t) => t.name !== 'exchange_find'), 'the other tools are as they were');
    await listOf(mcp, 3);
    assert.equal(asked, 1, 'read once a server');
    assert.deepEqual(TOOLS.find((t) => t.name === 'exchange_find').inputSchema.properties.profile.enum, BUILT_IN, 'the shared tool list is never changed');

    // A failed read is the built-in set, never an empty one, and the next list reads again.
    asked = 0;
    const flaky = createExchangeMcp({ token: 'ovk_test', baseUrl: 'https://exchange.test', fetchImpl });
    for (const bad of [() => answer(500, { detail: 'down' }), () => answer(401, { detail: 'bad token' }), () => { throw new TypeError('fetch failed'); },
        () => answer(200, { data: [] }), () => answer(200, { data: [{ id: 'board_game' }] }), () => answer(200, { data: [{ id: 'any' }, { id: 'Board Game' }] }),
        () => answer(200, { data: [{ id: 'any' }, { id: 'any' }] }), () => new Response('<html>', { status: 200 })]) {
        reply = bad;
        assert.deepEqual(findTool(await listOf(flaky)).inputSchema.properties.profile.enum, BUILT_IN, String(bad));
    }
    assert.equal(asked, 8, 'each failed read is tried again on the next list');
    reply = () => answer(200, { data: [{ id: 'any' }, { id: 'board_game' }] });
    assert.deepEqual(findTool(await listOf(flaky)).inputSchema.properties.profile.enum, ['any', 'board_game']);

    // A read that does not answer in time: the built-in set, and its late answer is not kept.
    let late = null;
    reply = (init) => new Promise((resolve, reject) => {
        late = () => resolve(answer(200, { data: [{ id: 'any' }, { id: 'board_game' }] }));
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    });
    const slow = createExchangeMcp({ token: 'ovk_test', baseUrl: 'https://exchange.test', fetchImpl });
    const started = Date.now();
    const hold = setInterval(() => {}, 60000); // keeps the process up while only the unref'd timeout is pending
    try { assert.deepEqual(findTool(await listOf(slow)).inputSchema.properties.profile.enum, BUILT_IN); } finally { clearInterval(hold); }
    assert.ok(Date.now() - started < 10000, 'tools/list does not wait long');
    late();
    await new Promise((r) => setImmediate(r));
    reply = () => answer(500, {});
    assert.deepEqual(findTool(await listOf(slow)).inputSchema.properties.profile.enum, BUILT_IN, 'the late answer was not kept');

    // Without a token nothing is asked.
    asked = 0;
    assert.deepEqual(findTool(await listOf(createExchangeMcp({ token: '', baseUrl: 'https://exchange.test', fetchImpl }))).inputSchema.properties.profile.enum, BUILT_IN);
    assert.equal(asked, 0);
    console.log('ok: the MCP exchange_find tool offers the Exchange finder\'s profiles, read once, the built-in ones when that read fails');

    // profile-count: the finder takes any number of profiles, and the document and the tool list the same ones, all of them.
    const copies = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${i + 1}`, BOARD_GAME.board_game]));
    const big = await H.boot({ findProfiles: copies(193) });
    try {
        assert.equal(enumOf((await H.request(big.base, 'GET', '/openapi.json')).body).length, 201, 'the document lists all 201');
    } finally { await big.stop(); }
    for (const n of [191, 192, 193]) {
        const ids = listProfiles(profileSet(copies(n))).data.map((p) => p.id);
        assert.equal(ids.length, n + BUILT_IN.length);
        reply = () => answer(200, listProfiles(profileSet(copies(n))));
        const counted = createExchangeMcp({ token: 'ovk_test', baseUrl: 'https://exchange.test', fetchImpl });
        assert.deepEqual(findTool(await listOf(counted)).inputSchema.properties.profile.enum, ids, `${ids.length} profiles: the tool lists every one`);
    }
    reply = () => { const body = listProfiles(profileSet(copies(193))); body.data.push({ id: 'p1' }); return answer(200, body); };
    assert.deepEqual(findTool(await listOf(createExchangeMcp({ token: 'ovk_test', baseUrl: 'https://exchange.test', fetchImpl }))).inputSchema.properties.profile.enum, BUILT_IN, 'a list with an id twice is the built-in set');
    console.log('ok: profile-count: 199, 200 and 201 profiles are each listed whole by the document and the tool');
    finished = true;
})().catch((err) => { console.error(err); process.exitCode = 1; });
