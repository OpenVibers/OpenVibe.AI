'use strict';
// A provider without a model list (Parallel, a search API) is tested with its own free key check, never /models
// (12-06: a good Parallel key showed Not working on Setup because the test asked https://api.parallel.ai/models).
const assert = require('node:assert/strict');
const { testProviderKey } = require('../server/owner-inputs');
const pool = require('../server/providers/pool-providers');

(async () => {
    const entry = pool.byKey.get('parallel');
    assert.ok(entry && entry.key_check && entry.key_check.url, 'Parallel names its key check');
    const parallel = { key: 'parallel', kind: 'http', display_name: 'Parallel', base_url: entry.base_url, auth_mode: entry.auth_mode, metadata: { key_check: entry.key_check } };
    const asked = [];
    const answer = (good) => async (url, init) => {
        asked.push(String(url));
        assert.ok(!/\/models$/.test(String(url)), 'never the model list');
        return new Response(JSON.stringify(good ? { error: { message: 'Run not found' } } : { error: { message: 'Invalid API key' } }), { status: good ? 404 : 401 });
    };
    const ok = await testProviderKey(parallel, 'par-good-key', { fetchImpl: async (url, init) => {
        assert.equal(init.headers['x-api-key'], 'par-good-key', 'the key goes in x-api-key');
        return answer(true)(url, init);
    } });
    assert.equal(ok.ok, true, ok.message);
    assert.match(ok.message, /accepted the key/);
    const bad = await testProviderKey(parallel, 'par-bad-key', { fetchImpl: answer(false) });
    assert.equal(bad.ok, false);
    assert.match(bad.message, /refused the key \(401\)/);
    assert.ok(!bad.message.includes('par-bad-key'), 'the answer never carries the key');
    const down = await testProviderKey(parallel, 'par-good-key', { fetchImpl: async () => new Response('{}', { status: 503 }) });
    assert.equal(down.ok, false, 'a server error is not a pass');
    // a row stored before key_check existed (no metadata) still uses the pool entry's check
    const seenOld = [];
    const legacy = await testProviderKey({ key: 'parallel', kind: 'http', display_name: 'Parallel', base_url: entry.base_url, auth_mode: entry.auth_mode, metadata: {} }, 'par-good-key', { fetchImpl: async (url, init) => { seenOld.push(String(url)); return answer(true)(url, init); } });
    assert.equal(legacy.ok, true, legacy.message);
    assert.equal(seenOld[0], entry.key_check.url, 'the pool entry\'s check, not /models');
    // a key check on another origin is never sent the key
    const elsewhere = await testProviderKey({ ...parallel, metadata: { key_check: { url: 'https://evil.example/check' } } }, 'k', { fetchImpl: async () => { throw new Error('must not be called'); } });
    assert.equal(elsewhere.ok, false);
    assert.equal(asked[0], entry.key_check.url);
    // You.com: a search with no query is free and answers 422 to a good key
    // Serper (12-06): a good key answered 404 to /models and was called not working; every path answers 403 to a bad one
    const sp = require('../server/providers/pool-providers').byKey.get('serper'); const spRow = { key: 'serper', kind: 'http', display_name: 'Serper', base_url: sp.base_url, auth_mode: sp.auth_mode, metadata: { key_check: sp.key_check } };
    const serper = async (url, init) => { assert.equal(String(url), 'https://google.serper.dev/account'); return new Response('{}', { status: init.headers['x-api-key'] === 'sp-good' ? 200 : 403 }); };
    assert.equal((await testProviderKey(spRow, 'sp-good', { fetchImpl: serper })).ok, true); assert.equal((await testProviderKey(spRow, 'sp-bad', { fetchImpl: serper })).ok, false);
    const you = pool.byKey.get('you');
    assert.ok(you && you.key_check && you.key_check.url.startsWith(you.base_url), 'You.com names its key check on its own origin');
    const yok = await testProviderKey({ key: 'you', kind: 'http', display_name: 'You.com', base_url: you.base_url, auth_mode: you.auth_mode, metadata: {} }, 'you-good', { fetchImpl: async (url, init) => {
        assert.equal(String(url), you.key_check.url); assert.equal(init.headers['x-api-key'], 'you-good');
        return new Response(JSON.stringify({ error: 'invalid request parameter(s)' }), { status: 422 }); } });
    assert.equal(yok.ok, true, yok.message);
    // UplinkSwitch's catalogue address resolves (api.uplinkswitch.com, not .ai)
    assert.ok(/api\.uplinkswitch\.com/.test(pool.byKey.get('uplinkswitch').base_url), 'UplinkSwitch points at api.uplinkswitch.com');
    // 12-06: Deepgram ("Token" scheme), Tavily, Exa (POST), Voyage (POST with a body), ArliAI each name a check on their
    // own origin; the scheme, method and body reach the request
    for (const [k, want] of [['deepgram', { scheme: 'Token' }], ['tavily', {}], ['exa', { method: 'POST' }], ['voyage', { method: 'POST' }], ['arliai', {}]]) {
        const e = pool.byKey.get(k);
        assert.ok(e && e.key_check && new URL(e.key_check.url).origin === new URL(e.base_url).origin, `${k} names a key check on its own origin`);
        let seen = null;
        const res = await testProviderKey({ key: k, kind: e.kind || 'http', display_name: e.display_name, base_url: e.base_url, auth_mode: e.auth_mode, metadata: {} }, `${k}-good`,
            { fetchImpl: async (url, init) => { seen = { url: String(url), init }; return new Response('{"error":"missing query"}', { status: 400 }); } });
        assert.equal(res.ok, true, `${k}: ${res.message}`);
        assert.equal(seen.url, e.key_check.url);
        assert.equal(seen.init.method, want.method || 'GET', `${k} method`);
        if (want.method === 'POST') assert.ok(seen.init.body, `${k} sends its body`);
        const auth = seen.init.headers.Authorization || seen.init.headers['x-api-key'];
        assert.ok(auth && auth.endsWith(`${k}-good`), `${k} sends the key`);
        if (want.scheme) assert.equal(seen.init.headers.Authorization, `${want.scheme} ${k}-good`, `${k} scheme`);
        const bad = await testProviderKey({ key: k, kind: e.kind || 'http', display_name: e.display_name, base_url: e.base_url, auth_mode: e.auth_mode, metadata: {} }, 'bad', { fetchImpl: async () => new Response('{}', { status: 401 }) });
        assert.equal(bad.ok, false, `${k}: a 401 is a refusal`);
    }
    // 12-07: fal.ai's good key showed Not working (404 from fal.run/models), and seven more had the same test. Each sends the key the way its own
    // adapter does, to an address that answers differently to a bad one (tried with a made-up key on that day).
    for (const [k, sent] of [['brave', (u, h) => h['x-subscription-token']], ['jina', (u, h) => h.Authorization === 'Bearer jina-good' && 'jina-good'], ['serpapi', (u) => u.searchParams.get('api_key')],
        ['kagi', (u, h) => h.Authorization === 'Bot kagi-good' && 'kagi-good'], ['dataforseo', (u, h) => Buffer.from(String(h.Authorization).replace(/^Basic /, ''), 'base64').toString()],
        ['fal', (u, h) => h.Authorization === 'Key fal-good' && 'fal-good'], ['bfl', (u, h) => h['x-key']], ['recraft', (u, h) => h.Authorization === 'Bearer recraft-good' && 'recraft-good']]) {
        const e = pool.byKey.get(k);
        const row = { key: k, kind: e.kind || 'http', display_name: e.display_name, base_url: e.base_url, auth_mode: e.auth_mode, metadata: { auth_header: e.auth_header } };
        let got = null;
        const good = await testProviderKey(row, `${k}-good`, { fetchImpl: async (url, init) => { const u = new URL(String(url)); got = sent(u, init.headers); assert.ok(!/\/models$/.test(u.pathname) || u.hostname === 'api.fal.ai', `${k}: not the model list it does not have`); return new Response('{}', { status: 200 }); } });
        assert.equal(good.ok, true, `${k}: ${good.message}`);
        assert.equal(got, `${k}-good`, `${k} sends the key as its adapter does`);
        const no = await testProviderKey(row, `${k}-bad`, { fetchImpl: async () => new Response('{"error":{"message":"no"}}', { status: 401 }) });
        assert.equal(no.ok, false, `${k}: a refusal is a refusal`);
        assert.ok(!no.message.includes(`${k}-bad`), `${k}: the answer never carries the key`);
    }
    const braveRow = { key: 'brave', kind: 'http', display_name: 'Brave', base_url: pool.byKey.get('brave').base_url, auth_mode: 'bearer', metadata: {} };
    assert.equal((await testProviderKey(braveRow, 'x', { fetchImpl: async () => new Response('{"error":{"code":"SUBSCRIPTION_TOKEN_INVALID","detail":"The provided API key is invalid."}}', { status: 422 }) })).ok, false, 'Brave says 422 to a bad key');
    assert.equal((await testProviderKey(braveRow, 'x', { fetchImpl: async () => new Response('{"error":{"code":"VALIDATION"}}', { status: 422 }) })).ok, true, 'and 422 to a good key with no question');
    const stolen = await testProviderKey({ key: 'fal', kind: 'fal', display_name: 'fal.ai', base_url: 'https://fal.run', auth_mode: 'bearer', metadata: { key_check: { url: 'https://evil.example/v1', also: 'https://evil.example' } } }, 'k', { fetchImpl: async () => { throw new Error('must not be called'); } });
    assert.equal(stolen.ok, false, 'a stored row cannot name a second address for the key');

    // The rule, so this cannot come back: a provider that takes a key has a model list, its own key check, a kind this file tests in its own way,
    // or says here why nothing can be asked for free.
    const OWN_TEST = new Set(['polly', 'google-tts', 'gemini', 'gemini-tts', 'anthropic']);
    for (const e of pool.byKey.values()) {
        if (e.auth_mode === 'none' || !e.base_url || e.models_endpoint || e.key_check || OWN_TEST.has(e.kind)) continue;
        assert.ok(e.no_free_check, `${e.key} has no model list and no key_check: a good key would show Not working. Give it a key_check (server/providers/pool-providers.js), tried with a made-up key, or no_free_check with the reason.`);
        const r = await testProviderKey({ key: e.key, kind: e.kind, display_name: e.display_name, base_url: e.base_url, auth_mode: e.auth_mode, metadata: {} }, 'k', { fetchImpl: async () => { throw new Error('nothing to ask'); } });
        assert.ok(r.ok && r.unproven && r.message.includes(e.no_free_check), `${e.key} says why it cannot be checked`);
    }

    // The control (12-07): twelve providers show their list to everyone, and passed with a made-up key. A public list proves nothing, so a question that
    // costs nothing and needs a key decides. Every request says who asks.
    const world = ({ publicList = true, looksAt = 'key', good = 'real-key', balance = true } = {}) => {
        const seen = [];
        return { seen, fetchImpl: async (url, init) => {
            assert.match(init.headers['User-Agent'], /^OpenVibe\.AI/, 'not "node", which some refuse');
            const k = String(init.headers.Authorization).replace('Bearer ', ''), u = String(url), b = init.body ? JSON.parse(init.body) : null;
            seen.push([u.replace('https://x.example/v1', ''), k === good ? 'real' : 'made up', b && b.model]);
            const no = new Response('{"error":{"message":"bad key"}}', { status: 401 });
            if (u.endsWith('/models')) return publicList || k === good ? new Response('{"data":[{"id":"m-1"},{"id":"m-2"}]}') : no;
            if (looksAt === 'model' && b.model !== 'm-1') return new Response('{"error":{"message":"no such model"}}', { status: 404 });
            if (looksAt === 'nothing') return new Response('{"error":{"message":"say something"}}', { status: 400 });
            if (k !== good) return no;
            assert.ok(b.model === 'openvibe-key-check' || b.messages.length === 0, 'a question that can never run, so it never costs');
            return new Response('{"error":{"message":"x"}}', { status: balance ? 404 : 402 });
        } };
    };
    const row = { key: 'x', kind: 'openai', display_name: 'X', base_url: 'https://x.example/v1', auth_mode: 'bearer', metadata: {} };
    const tell = async (opts, key) => { const w = world(opts); const r = await testProviderKey(row, key, { fetchImpl: w.fetchImpl }); return { ...r, seen: w.seen }; };
    assert.deepEqual([(await tell({}, 'real-key')).ok, (await tell({}, 'wrong')).ok], [true, false], 'a public list: the key is asked elsewhere');
    assert.match((await tell({}, 'wrong')).message, /refused the key \(401\)/);
    assert.deepEqual([(await tell({ looksAt: 'model' }, 'real-key')).ok, (await tell({ looksAt: 'model' }, 'wrong')).ok], [true, false], 'one that looks at the model first');
    const blind = await tell({ looksAt: 'nothing' }, 'wrong');
    assert.ok(blind.ok && blind.unproven && /nothing free tells whether this key works/.test(blind.message), 'one that answers both alike is not called working');
    assert.match((await tell({ balance: false }, 'real-key')).message, /no balance yet \(402\)/);
    const closed = await tell({ publicList: false }, 'real-key');
    assert.equal(closed.message, 'X accepted the key and lists 2 models.');
    assert.equal(closed.seen.length, 2, 'a list that needs a key: one more request, the control');
    // a model list sent as a bare array is a model list; Gemini's voices use the Gemini model list with the key
    const arr = await testProviderKey({ key: 'x', kind: 'http', display_name: 'X', base_url: 'https://x.example/v1', metadata: {} }, 'k', { fetchImpl: async () => new Response('[{"id":"a"},{"id":"b"}]', { status: 200 }) });
    assert.equal(arr.ok, true, arr.message);
    let gurl = null, gh = null;
    const gm = await testProviderKey({ key: 'gemini-tts', kind: 'gemini-tts', display_name: 'Gemini voices', base_url: 'https://generativelanguage.googleapis.com', auth_mode: 'x-api-key', metadata: {} }, 'gm-key',
        { fetchImpl: async (url, init) => { gurl = String(url); gh = init.headers; return new Response('{"models":[{"name":"models/gemini-2.5-flash"}]}', { status: 200 }); } });
    assert.equal(gm.ok, true, gm.message);
    assert.equal(gurl, 'https://generativelanguage.googleapis.com/v1beta/models');
    assert.equal(gh['x-goog-api-key'], 'gm-key');
    console.log('key check: a search provider is tested with its own free check, never /models: passed');
})().catch((e) => { console.error(e); process.exit(1); });
