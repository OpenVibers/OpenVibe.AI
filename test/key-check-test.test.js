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
    const you = pool.byKey.get('you');
    assert.ok(you && you.key_check && you.key_check.url.startsWith(you.base_url), 'You.com names its key check on its own origin');
    const yok = await testProviderKey({ key: 'you', kind: 'http', display_name: 'You.com', base_url: you.base_url, auth_mode: you.auth_mode, metadata: {} }, 'you-good', { fetchImpl: async (url, init) => {
        assert.equal(String(url), you.key_check.url); assert.equal(init.headers['x-api-key'], 'you-good');
        return new Response(JSON.stringify({ error: 'invalid request parameter(s)' }), { status: 422 }); } });
    assert.equal(yok.ok, true, yok.message);
    // UplinkSwitch's catalogue address resolves (api.uplinkswitch.com, not .ai)
    assert.ok(/api\.uplinkswitch\.com/.test(pool.byKey.get('uplinkswitch').base_url), 'UplinkSwitch points at api.uplinkswitch.com');
    console.log('key check: a search provider is tested with its own free check, never /models: passed');
})().catch((e) => { console.error(e); process.exit(1); });
