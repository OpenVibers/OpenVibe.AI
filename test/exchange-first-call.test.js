'use strict';
// 12-28, measured as a new user: the first call on the Exchange was harder than elsewhere. GET /v1/models with no key now
// answers the public list as openrouter.ai does (public fields, price, context, availability, `free`), cached and limited
// per address, while a key's answer stays as it was (server/api/models.js createPublicList). A key's paid call while
// payments are closed (402 billing.unavailable, code, type and status unchanged) says so in one sentence with the free
// models this key may call now, from the live list, and the list's address (server/providers/free-chat.js).
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const { boot, request, token, suite, ALL, privateKey, ISSUER, trimProviders } = require('./helpers');

const t = suite('exchange-first-call');
const service = token('live', ALL);
const PERSON = 'usr_01JAB2C3D4E5F6G7H8J9K0MNP9';
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function personToken() {
    const now = Math.floor(Date.now() / 1000);
    const input = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: ISSUER, sub: PERSON, subject_id: PERSON, aud: ['openvibe.ai'], iat: now, exp: now + 3600, jti: `tok_${crypto.randomBytes(8).toString('hex')}` })}`;
    return `${input}.${crypto.sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')}`;
}
function serve(handler) {
    return new Promise((resolve) => {
        const server = http.createServer((req, res) => {
            let raw = '';
            req.on('data', (c) => { raw += c; });
            req.on('end', () => handler(req, res, raw));
        });
        server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) }));
    });
}
const send = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
/** Billing whose token service refuses AI the Billing scopes: payments are closed (12-28). */
async function closedBilling() {
    const state = { asked: 0 };
    const s = await serve((req, res) => { state.asked++; send(res, 400, { error: 'invalid_scope' }); });
    return Object.assign(state, s);
}
async function upstream() {
    const state = { calls: 0 };
    const s = await serve((req, res) => {
        state.calls++;
        send(res, 200, { id: 'c', object: 'chat.completion', created: 1, model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } });
    });
    return Object.assign(state, s, { url: `${s.url}/v1` });
}
async function bootWith(billing) {
    const h = await boot({ env: {
        AI_CREDITS: '1', AI_MODEL_CATALOG: '1', AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0',
        OV_BILLING_INTERNAL_URL: billing.url, OV_NETWORK_INTERNAL_URL: billing.url, OV_OAUTH_CLIENT_SECRET: 'test-secret', OV_OAUTH_CLIENT_ID: 'ai', USAGE_SAMPLES: 'off',
    } });
    await trimProviders(h, ['stub']);
    return h;
}
/** A model that costs something, on a provider we may resell. */
async function paid(h, up) {
    const made = await request(h.base, 'POST', '/api/v1/providers', { tok: service, body: {
        key: 'paid', kind: 'openai', base_url: up.url, auth_mode: 'none', default_model: 'paid-m', capabilities: ['chat'], provider_access: 'OWN_DEPLOYMENT', billing_profile: 'metered' } });
    assert.ok(made.status < 300, made.text);
    const model = await request(h.base, 'POST', '/api/v1/models', { tok: service, body: { provider_key: 'paid', model_key: 'paid-m', type: 'chat', context_window: 32768, cost: { in_per_mtok: 1, out_per_mtok: 2 }, metadata: { internal_note: 'not for the public' } } });
    assert.ok(model.status < 300, model.text);
}
/** Our own node's free chat model, as seed.js makes `local` (no model row of its own). */
async function ownFree(h, up, key = 'local', status = 'active') {
    const made = await request(h.base, 'POST', '/api/v1/providers', { tok: service, body: {
        key, kind: 'openai', base_url: up.url, auth_mode: 'none', default_model: 'qwen2.5-1.5b', capabilities: ['chat'], provider_access: 'OWN_DEPLOYMENT',
        billing_profile: 'free', status, metadata: { local: true, paid: false, billing_profile: 'free' } } });
    assert.ok(made.status < 300, made.text);
}
async function exchangeKey(h, allowed = []) {
    const r = await request(h.base, 'POST', '/api/v1/exchange/keys', { tok: personToken(), body: { name: 'first call', monthly_cap_usd: 5, allowed_models: allowed } });
    assert.strictEqual(r.status, 201, r.text);
    return r.body.secret;
}
const chat = (h, model, tok) => request(h.base, 'POST', '/v1/chat/completions', { tok, body: { model, max_tokens: 50, messages: [{ role: 'user', content: 'hello' }] } });
const LIST = 'https://api.openvibe.exchange/v1/models?available=1';

t.test('GET /v1/models with no key: the public list with price, context, availability and free; ?available=1; cached; a key\'s answer unchanged', async () => {
    const billing = await closedBilling();
    const up = await upstream();
    const h = await bootWith(billing);
    try {
        await paid(h, up);
        await ownFree(h, up);
        const secret = await exchangeKey(h);
        const keyed = await request(h.base, 'GET', '/v1/models', { tok: secret });
        assert.strictEqual(keyed.status, 200, keyed.text);

        const open = await request(h.base, 'GET', '/v1/models');
        assert.strictEqual(open.status, 200, open.text);
        assert.strictEqual(open.body.object, 'list');
        assert.match(open.headers.get('cache-control'), /^public, max-age=60$/);
        assert.deepStrictEqual(open.body.data.map((m) => m.id), keyed.body.data.map((m) => m.id), 'the same models in the same order');
        const p = open.body.data.find((m) => m.id === 'paid/paid-m');
        assert.deepStrictEqual(p.pricing, { prompt: String(1 / 1e6), completion: String(2 / 1e6) });
        assert.strictEqual(p.context_length, 32768);
        assert.strictEqual(p.availability, 'available');
        assert.strictEqual(p.free, false);
        assert.strictEqual(p.metadata, undefined, 'no row metadata in public');
        assert.ok(!open.text.includes('not for the public'));
        const f = open.body.data.find((m) => m.id === 'local/qwen2.5-1.5b');
        assert.deepStrictEqual([f.free, f.availability, f.pricing], [true, 'available', { prompt: '0', completion: '0' }]);
        assert.ok(open.body.data.filter((m) => m.dynamic).every((m) => m.free === false), 'an alias is not free');

        // A key's answer is what it was: the full entries, no `free` field added.
        const k = keyed.body.data.find((m) => m.id === 'paid/paid-m');
        assert.strictEqual(k.free, undefined);
        assert.deepStrictEqual(k.metadata, { internal_note: 'not for the public' });
        // A wrong key is still refused: it is a key, not the public list.
        assert.strictEqual((await request(h.base, 'GET', '/v1/models', { tok: 'ovx_' + 'a'.repeat(43) })).status, 401);

        // ?available=1: only what answers now.
        await ownFree(h, up, 'local2', 'disabled');
        const avail = await request(h.base, 'GET', '/v1/models?available=1');
        assert.strictEqual(avail.status, 200, avail.text);
        assert.ok(avail.body.data.every((m) => m.availability === 'available'), avail.text);
        assert.ok(!avail.body.data.some((m) => m.id === 'local2/qwen2.5-1.5b'));
        // Cached: a model added a moment ago is not in the public list yet (a key sees it at once).
        const added = await request(h.base, 'POST', '/api/v1/models', { tok: service, body: { provider_key: 'paid', model_key: 'paid-n', type: 'chat', cost: { in_per_mtok: 1, out_per_mtok: 2 }, metadata: {} } });
        assert.ok(added.status < 300, added.text);
        const again = await request(h.base, 'GET', '/v1/models');
        assert.deepStrictEqual(again.body.data.map((m) => m.id), open.body.data.map((m) => m.id));
        assert.ok((await request(h.base, 'GET', '/v1/models', { tok: secret })).body.data.some((m) => m.id === 'paid/paid-n'));
        assert.strictEqual(up.calls + billing.asked, 0, 'a list asks nothing and holds nothing');
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

t.test('GET /v1/models with no key is limited per address: 60 a minute, then 429 with Retry-After', async () => {
    const billing = await closedBilling();
    const h = await bootWith(billing);
    try {
        for (let i = 0; i < 60; i++) assert.strictEqual((await request(h.base, 'GET', '/v1/models')).status, 200, `call ${i + 1}`);
        const over = await request(h.base, 'GET', '/v1/models');
        assert.strictEqual(over.status, 429, over.text);
        assert.ok(Number(over.headers.get('retry-after')) >= 1);
        assert.strictEqual(over.body.error.code, 'rate_limited', 'in OpenAI\'s error shape');
        const secret = await exchangeKey(h);
        assert.strictEqual((await request(h.base, 'GET', '/v1/models', { tok: secret })).status, 200, 'a key is not counted against the address');
    } finally { await h.stop(); await billing.close(); }
});

t.test('a key\'s paid call while payments are closed: 402 billing.unavailable that says so, names the free models it may call now and the list', async () => {
    const billing = await closedBilling();
    const up = await upstream();
    const h = await bootWith(billing);
    try {
        await paid(h, up);
        const none = await chat(h, 'paid/paid-m', await exchangeKey(h));
        assert.strictEqual(none.status, 402, none.text);
        assert.deepStrictEqual([none.body.error.code, none.body.error.type], ['billing.unavailable', 'insufficient_quota']);
        assert.strictEqual(none.body.error.message, `Payments are closed for now, and no free model works with this key right now (the list: ${LIST}).`);

        await ownFree(h, up);
        await ownFree(h, up, 'local2', 'disabled');
        const secret = await exchangeKey(h);
        const r = await chat(h, 'paid/paid-m', secret);
        assert.strictEqual(r.status, 402, r.text);
        assert.deepStrictEqual([r.body.error.code, r.body.error.type], ['billing.unavailable', 'insufficient_quota']);
        assert.strictEqual(r.body.error.message, `Payments are closed for now, so this key can only use the free models right now: local/qwen2.5-1.5b (the list: ${LIST}).`,
            'the live one only: a switched-off node is not named');

        // The key's own model list decides which free models it may call.
        const listed = await chat(h, 'paid/paid-m', await exchangeKey(h, ['paid/paid-m']));
        assert.strictEqual(listed.status, 402, listed.text);
        assert.strictEqual(listed.body.error.message, `Payments are closed for now, and no free model works with this key right now (the list: ${LIST}).`);

        // The named model does answer the same key.
        assert.strictEqual((await chat(h, 'local/qwen2.5-1.5b', secret)).status, 200);
        // A person's own token (not a key) keeps the sentence it had.
        const person = await chat(h, 'paid/paid-m', personToken());
        assert.strictEqual(person.status, 402, person.text);
        assert.strictEqual(person.body.error.message, 'Balance cannot be used on this server right now; local/qwen2.5-1.5b is free for everyone, so use that model instead.');
        assert.strictEqual(up.calls, 1, 'only the free call was sent');
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

/** A token service that gives AI its token, and a Billing whose holds answer `hold` (or a token service answering `token`). */
async function brokenBilling({ token = 200, hold = 503 } = {}) {
    const state = { holds: 0 };
    const s = await serve((req, res) => {
        const path = new URL(req.url, 'http://x').pathname;
        if (path === '/oauth/token') return token === 200 ? send(res, 200, { access_token: 't', token_type: 'Bearer', expires_in: 300 }) : send(res, token, { error: 'temporarily_unavailable' });
        if (path === '/internal/credits/holds') { state.holds++; return send(res, hold, { detail: 'down for a moment' }); }
        if (/^\/internal\/credits\/prices\//.test(path)) return send(res, 200, { prices: [] });
        return send(res, 404, {});
    });
    return Object.assign(state, s);
}

t.test('a Billing that is down or answers 5xx for a moment is not "payments are closed": the key keeps the sentence that says why', async () => {
    const TRANSIENT = 'Balance cannot be used on this server right now; local/qwen2.5-1.5b is free for everyone, so use that model instead.';
    for (const [label, opts] of [['Billing answers 503', { hold: 503 }], ['the token service answers 503', { token: 503 }]]) {
        const billing = await brokenBilling(opts);
        const up = await upstream();
        const h = await bootWith(billing);
        try {
            await paid(h, up);
            await ownFree(h, up);
            const r = await chat(h, 'paid/paid-m', await exchangeKey(h));
            assert.strictEqual(r.status, 402, `${label}: ${r.text}`);
            assert.deepStrictEqual([r.body.error.code, r.body.error.type], ['billing.unavailable', 'insufficient_quota'], label);
            assert.strictEqual(r.body.error.message, TRANSIENT, label);
            assert.strictEqual(up.calls, 0, `${label}: nothing was sent`);
        } finally { await h.stop(); await up.close(); await billing.close(); }
    }
    // Billing not reachable at all: the reason stays in the sentence.
    const gone = await serve((req, res) => send(res, 200, { access_token: 't', token_type: 'Bearer', expires_in: 300 }));
    const up = await upstream();
    const h = await boot({ env: {
        AI_CREDITS: '1', AI_MODEL_CATALOG: '1', AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0',
        OV_BILLING_INTERNAL_URL: 'http://127.0.0.1:9', OV_NETWORK_INTERNAL_URL: gone.url, OV_OAUTH_CLIENT_SECRET: 'test-secret', OV_OAUTH_CLIENT_ID: 'ai', USAGE_SAMPLES: 'off',
    } });
    try {
        await trimProviders(h, ['stub']);
        await paid(h, up);
        await ownFree(h, up);
        const r = await chat(h, 'paid/paid-m', await exchangeKey(h));
        assert.strictEqual(r.status, 402, r.text);
        assert.strictEqual(r.body.error.message, 'Balance cannot be used on this server right now (Billing could not be reached); local/qwen2.5-1.5b is free for everyone, so use that model instead.');
    } finally { await h.stop(); await up.close(); await gone.close(); }
});

t.test('payments closed and the live list cannot be read: no "no free model works", the list instead; a stream says the same', async () => {
    const billing = await closedBilling();
    const up = await upstream();
    const h = await bootWith(billing);
    const modelCatalog = require('../server/providers/model-catalog');
    const entries = modelCatalog.entries;
    try {
        await paid(h, up);
        await ownFree(h, up);
        const secret = await exchangeKey(h);
        // Streamed, the same sentence (the run's own detail).
        const streamed = await request(h.base, 'POST', '/v1/chat/completions', { tok: secret, body: { model: 'paid/paid-m', stream: true, max_tokens: 50, messages: [{ role: 'user', content: 'hello' }] } });
        assert.ok(streamed.text.includes(`Payments are closed for now, so this key can only use the free models right now: local/qwen2.5-1.5b (the list: ${LIST}).`), streamed.text);
        // Only the refusal's reading of the live list fails (the run's own routing reads it as before).
        modelCatalog.entries = function (...a) {
            if (new Error().stack.includes('freeChatModels')) return Promise.reject(new Error('the registry did not answer'));
            return entries.apply(this, a);
        };
        const r = await chat(h, 'paid/paid-m', secret);
        assert.strictEqual(r.status, 402, r.text);
        assert.deepStrictEqual([r.body.error.code, r.body.error.type], ['billing.unavailable', 'insufficient_quota']);
        assert.strictEqual(r.body.error.message, `Payments are closed for now, so this key can only use the free models right now (the list: ${LIST}).`);
        assert.strictEqual(up.calls, 0);
    } finally { modelCatalog.entries = entries; await h.stop(); await up.close(); await billing.close(); }
});

t.run();
