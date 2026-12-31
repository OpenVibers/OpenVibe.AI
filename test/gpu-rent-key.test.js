// ov-test: own-process
'use strict';
/**
 * A shared GPU rent asks for a key of its own (server/gpu/rent-key.js): the llama-server AI rents for the catalogue
 * starts with --api-key, the health check and the router send that key as a Bearer token, and the registered offer
 * names it only by reference (gpu-rent:<row id>). Only the provisioner may write that reference, and a record that
 * holds it cannot be moved to another host. The marketplace is the recorded Vast.ai (test/fixtures/gpu-fetch.js).
 */
const assert = require('assert');
const { boot, request, token, suite, closeSharedDatabase } = require('./helpers');
const { createGpuFetch } = require('./fixtures/gpu-fetch');
const { GPU_ORIGINS } = require('../server/settings');

const T0 = Date.parse('2026-12-31T12:00:00Z');
const OWNER = { type: 'user', id: 'usr_' + 'A'.repeat(26) };
const CREDENTIALS_KEY = 'cd'.repeat(32);
const PROVIDER = 'gpu.deepseek-r1-32b';

const t = suite('gpu-rent-key');

let sharedH = null;
let now = T0;
let api = null;
let seen = [];   // every request to an instance: { url, auth }

/** The recorded marketplace, plus the instance's chat answer; every request to an instance is noted with its Authorization. */
function instanceFetch(url, opts = {}) {
    const u = String(url);
    if (/gw\.vast\.ai/.test(u)) seen.push({ url: u, auth: (opts.headers && (opts.headers.Authorization || opts.headers.authorization)) || null });
    if (/gw\.vast\.ai.*\/v1\/chat\/completions$/.test(u)) {
        const body = { id: 'c1', object: 'chat.completion', model: 'deepseek-r1-32b', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'hello' } }], usage: { prompt_tokens: 3, completion_tokens: 1 } };
        return Promise.resolve({ ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify(body), json: async () => body });
    }
    return api.fetchImpl(url, opts);
}

async function harness({ credentialsKey = CREDENTIALS_KEY } = {}) {
    api = createGpuFetch();
    seen = [];
    now = T0;
    if (sharedH) { await sharedH.stop(); sharedH = null; }
    sharedH = await boot({ clock: { now: () => now }, fetchImpl: (url, opts) => instanceFetch(url, opts), env: credentialsKey ? { AI_CREDENTIALS_KEY: credentialsKey } : {} });
    const store = sharedH.settings.gpus.store;
    await store.apply({ ...Object.fromEntries(Object.entries(GPU_ORIGINS).map(([n, o]) => [`${n}.origin`, o])), monthly_cap: 50000000000, costs_bounded: true, extra_hourly_nano: 0 },
        { merge: true, actor: OWNER, reason: 'the test' });
    await store.setSecret('vast.key', 'vast-test-key', { actor: OWNER, reason: 'the test' });
    return sharedH;
}

/** Rent the catalogue model and let the next pass find, check and register it. */
async function rentAndRegister(h) {
    const res = await h.gpus.launch('deepseek-r1-32b');
    assert.ok(res.ok, res.reason);
    now += 60_000;
    await h.gpus.tick();
    return h.db.prepare("SELECT * FROM gpu_instances WHERE model_key = 'deepseek-r1-32b' AND status = 'running' ORDER BY created_at DESC").get();
}

t.test('a shared rent starts with its own key, and the health check and the router send it', async () => {
    const h = await harness();
    const row = await rentAndRegister(h);
    assert.ok(row, 'the instance is running');
    const key = h.gpus.rentKey(row);
    assert.match(String(key), /^[A-Za-z0-9_-]{43}$/, 'a key of its own');
    const args = String(api.calls.create[0].body.args);
    assert.ok(args.endsWith(' --api-key ' + key), "the GPU's llama-server asks for that key: " + args.replace(key, '<key>'));

    const health = seen.filter((s) => s.url.endsWith('/v1/models'));
    assert.ok(health.length >= 1, 'the endpoint was health-checked');
    assert.ok(health.every((s) => s.auth === 'Bearer ' + key), 'every health check sends the key');

    const provider = await h.registry.getProvider(PROVIDER);
    assert.strictEqual(provider.status, 'active');
    assert.strictEqual(provider.auth_mode, 'bearer');
    assert.strictEqual(provider.secret_ref, 'gpu-rent:' + row.id, 'the offer names the key by reference');
    assert.ok(!JSON.stringify(provider).includes(key), 'the provider record never holds the key');
    const listed = await request(h.base, 'GET', '/api/v1/providers/' + PROVIDER, { tok: token('network', ['ai.provider.manage']) });
    assert.strictEqual(listed.status, 200, listed.text);
    assert.ok(!listed.text.includes(key), 'the admin view never shows the key');
    assert.strictEqual(listed.body.provider.credentials, 'configured');

    // the router: the adapter it builds for the offer sends the key to the instance, and nothing else does
    const { adapter } = await h.pool.adapter(PROVIDER);
    seen = [];
    const out = await adapter.chat({ model: 'deepseek-r1-32b', messages: [{ role: 'user', content: 'hi' }], timeoutMs: 3000 });
    assert.ok(out, 'the instance answered');
    const chat = seen.filter((s) => s.url.endsWith('/v1/chat/completions'));
    assert.strictEqual(chat.length, 1, 'one call reached the instance');
    assert.strictEqual(chat[0].url, 'https://gw.vast.ai:12345/v1/chat/completions');
    assert.strictEqual(chat[0].auth, 'Bearer ' + key, 'the router sends the rent key as a Bearer token');
});

t.test('a new instance moves the key reference with the base URL; no other writer may name or move it', async () => {
    const h = await harness();
    const first = await rentAndRegister(h);
    // the first instance dies; the replacement is another rent with another key, registered for its own address
    api.dead = true;
    for (let i = 0; i < 4; i++) { now += 60_000; await h.gpus.tick(); }
    const second = await h.db.prepare("SELECT * FROM gpu_instances WHERE model_key = 'deepseek-r1-32b' AND status = 'running' ORDER BY created_at DESC").get();
    assert.ok(second && second.id !== first.id, 'a replacement is running');
    const provider = await h.registry.getProvider(PROVIDER);
    assert.strictEqual(provider.base_url, 'https://gw.vast.ai:12346/v1', 'the router got the new endpoint');
    assert.strictEqual(provider.secret_ref, 'gpu-rent:' + second.id, 'and the new instance\'s key with it');
    assert.notStrictEqual(h.gpus.rentKey(second), h.gpus.rentKey(first));

    // an admin write may keep the reference on its own record (a status change), but not move it to another host
    const admin = { actor: 'admin:test', origin: 'admin' };
    await h.registry.upsertProvider({ key: PROVIDER, status: 'disabled' }, admin);
    assert.strictEqual((await h.registry.getProvider(PROVIDER)).secret_ref, 'gpu-rent:' + second.id);
    await assert.rejects(h.registry.upsertProvider({ key: PROVIDER, base_url: 'https://elsewhere.example/v1' }, admin),
        (err) => err.status === 422, 'a record holding a rent key cannot be moved to another host');
    await assert.rejects(h.registry.upsertProvider({ key: 'stolen', kind: 'openai', base_url: 'https://elsewhere.example/v1', auth_mode: 'bearer', secret_ref: 'gpu-rent:' + second.id, capabilities: ['chat'] }, admin),
        (err) => err.status === 422, 'no other writer may name a rent key');
    const res = await request(h.base, 'POST', '/api/v1/providers', { tok: token('network', ['ai.provider.manage']),
        body: { key: 'stolen2', kind: 'openai', base_url: 'https://elsewhere.example/v1', auth_mode: 'bearer', secret_ref: 'gpu-rent:' + second.id, capabilities: ['chat'] } });
    assert.strictEqual(res.status, 422, 'the admin API cannot name a rent key either: ' + res.text);
    assert.strictEqual(await h.registry.getProvider('stolen2'), null);
});

t.test('without AI_CREDENTIALS_KEY a shared rent starts as before, with no key', async () => {
    const h = await harness({ credentialsKey: null });
    const row = await rentAndRegister(h);
    assert.ok(row, 'the instance is running');
    assert.strictEqual(h.gpus.rentKey(row), null);
    assert.ok(!String(api.calls.create[0].body.args).includes('--api-key'), 'no key on the command');
    const provider = await h.registry.getProvider(PROVIDER);
    assert.strictEqual(provider.auth_mode, 'none');
    assert.strictEqual(provider.secret_ref, null);
    assert.ok(seen.every((s) => s.auth === null), 'nothing is sent as a key');
});

t.test('a shared rent on a marketplace that boots its own image, or the reserved box, has no key', async () => {
    const h = await harness();
    for (const marketplace of ['tensordock', 'verda', 'thunder', 'runpod_serverless', 'reserved']) {
        assert.strictEqual(h.gpus.rentKey({ id: 'openvibe-0123456789ab', marketplace }), null, marketplace);
    }
    assert.ok(h.gpus.rentKey({ id: 'openvibe-0123456789ab', marketplace: 'vast' }), 'vast runs the command');
    assert.ok(h.gpus.rentKey({ id: 'openvibe-0123456789ab', marketplace: 'tensordock', own_endpoint_id: 'oe_1' }), 'a private rent always has its key');
});

async function teardown() {
    const errors = [];
    if (sharedH) {
        const h = sharedH;
        sharedH = null;
        try { await h.stop(); } catch (err) { errors.push(err); }
    }
    try { await closeSharedDatabase(); } catch (err) { errors.push(err); }
    if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'teardown failed');
}
const realExit = process.exit.bind(process);
process.exit = (code) => {
    teardown().then(() => realExit(code), (err) => { console.error('teardown failed:', err && err.stack ? err.stack : err); realExit(code || 1); });
};
if (require.main === module) t.run();
module.exports = { suite: t };
