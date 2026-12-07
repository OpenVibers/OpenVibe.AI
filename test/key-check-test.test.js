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
