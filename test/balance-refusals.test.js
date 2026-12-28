'use strict';
// 12-28, measured with a real Exchange key: when a person's Balance cannot pay, the answer is a plain 402 that names a free
// model, never a 503 or "internal error". An alias passes over an offer whose price is only half known (credits.js onRoute);
// with no whole price anywhere the run ends 402 billing.rate_unavailable (providers/index.js); a Balance too low and a token
// service that refuses AI the Billing scopes (400 invalid_scope) say so in one sentence naming the free model our own nodes
// serve (providers/free-chat.js). Nothing is asked, held or charged for a refusal.
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const { boot, request, token, suite, ALL, privateKey, ISSUER, trimProviders } = require('./helpers');

const t = suite('balance-refusals');
const service = token('live', ALL);
const PERSON = 'usr_01JAB2C3D4E5F6G7H8J9K0MNP7';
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
        server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) }));
    });
}
const send = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
async function fakeBilling(mode) {
    const state = { holds: 0, mode };
    const s = await serve((req, res, raw) => {
        const path = new URL(req.url, 'http://x').pathname;
        if (path === '/oauth/token') {
            if (state.mode === 'invalid_scope') return send(res, 400, { error: 'invalid_scope', error_description: 'scope not granted' });
            return send(res, 200, { access_token: 't', token_type: 'Bearer', expires_in: 300 });
        }
        if (path === '/internal/credits/holds') {
            state.holds++;
            if (state.mode === 'short') return send(res, 402, { code: 'billing.insufficient_funds' });
            return send(res, 201, { hold_id: `hld_${state.holds}`, held_nano_usd: JSON.parse(raw).max_nano_usd });
        }
        if (/\/settle$/.test(path)) return send(res, 201, { charge_nano_usd: '1', released_nano_usd: '0', journal_id: 'txn_1', shortfall_nano_usd: '0' });
        if (/\/release$/.test(path)) return send(res, 200, { released_nano_usd: '0' });
        if (/^\/internal\/credits\/prices\//.test(path)) return send(res, 200, { prices: [] });
        return send(res, 404, { code: 'not_found' });
    });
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
        AI_GOVERN_TIERS: '1', AI_GOVERN_POLICY_JSON: JSON.stringify({ 'ai-token': { free: {} }, 'ai-usd': { free: {} } }),
        OV_BILLING_INTERNAL_URL: billing.url, OV_NETWORK_INTERNAL_URL: billing.url, OV_OAUTH_CLIENT_SECRET: 'test-secret', OV_OAUTH_CLIENT_ID: 'ai', USAGE_SAMPLES: 'off',
    } });
    await trimProviders(h, ['stub']);
    return h;
}
async function offer(h, key, up, cost, kind = 'openai') {
    const made = await request(h.base, 'POST', '/api/v1/providers', { tok: service, body: {
        key, kind, base_url: up.url, auth_mode: 'none', default_model: `${key}-m`, capabilities: ['chat'], provider_access: 'OWN_DEPLOYMENT', billing_profile: 'metered' } });
    assert.ok(made.status < 300, made.text);
    const model = await request(h.base, 'POST', '/api/v1/models', { tok: service, body: { provider_key: key, model_key: `${key}-m`, type: 'chat', cost, metadata: {} } });
    assert.ok(model.status < 300, model.text);
}
/** Our own node's free chat model, as seed.js makes `local`: kind openai, OWN_DEPLOYMENT, the free profile. */
async function ownFree(h, up) {
    const made = await request(h.base, 'POST', '/api/v1/providers', { tok: service, body: {
        key: 'own', kind: 'openai', base_url: up.url, auth_mode: 'none', default_model: 'own-chat', capabilities: ['chat'], provider_access: 'OWN_DEPLOYMENT',
        billing_profile: 'free', metadata: { local: true, paid: false, billing_profile: 'free' } } });
    assert.ok(made.status < 300, made.text);
    const model = await request(h.base, 'POST', '/api/v1/models', { tok: service, body: { provider_key: 'own', model_key: 'own-chat', type: 'chat', cost: {}, metadata: {} } });
    assert.ok(model.status < 300, model.text);
}
async function exchangeKey(h) {
    const r = await request(h.base, 'POST', '/api/v1/exchange/keys', { tok: personToken(), body: { name: 'balance test', monthly_cap_usd: 5, allowed_models: [] } });
    assert.strictEqual(r.status, 201, r.text);
    return r.body.secret;
}
const chat = (h, model, tok = personToken()) => request(h.base, 'POST', '/v1/chat/completions', { tok, body: { model, max_tokens: 50, messages: [{ role: 'user', content: 'hello' }] } });
const FREE = 'own/own-chat is free for everyone, so use that model instead.';

t.test('an alias passes over an offer whose price is only half known: the whole one answers', async () => {
    const billing = await fakeBilling('ok');
    const half = await upstream();
    const whole = await upstream();
    const h = await bootWith(billing);
    try {
        await offer(h, 'half', half, { in_per_mtok: 0.01 });
        await offer(h, 'whole', whole, { in_per_mtok: 1, out_per_mtok: 2 });
        const key = await exchangeKey(h);
        for (const alias of ['openvibe/economy', 'openvibe/balanced', 'openvibe/fast']) {
            const r = await chat(h, alias, key);
            assert.strictEqual(r.status, 200, `${alias}: ${r.text}`);
            assert.strictEqual(r.body.x_openvibe.provider, 'whole', alias);
        }
        assert.strictEqual(half.calls, 0, 'the half-known offer was never asked');
        assert.strictEqual(whole.calls, 3);
        assert.strictEqual(billing.holds, 3, 'each answer held Balance once, on the whole price');
    } finally { await h.stop(); await half.close(); await whole.close(); await billing.close(); }
});

t.test('no offer with a whole price: 402 billing.rate_unavailable in plain words, naming the free model when there is one', async () => {
    const billing = await fakeBilling('ok');
    const half = await upstream();
    const free = await upstream();
    const h = await bootWith(billing);
    try {
        await offer(h, 'half', half, { in_per_mtok: 0.01 });
        const key = await exchangeKey(h);
        const bare = await chat(h, 'openvibe/economy', key);
        assert.strictEqual(bare.status, 402, bare.text);
        assert.strictEqual(bare.body.error.code, 'billing.rate_unavailable');
        assert.strictEqual(bare.body.error.message, 'No model here has a whole price yet, so your Balance cannot pay for this');
        await ownFree(h, free);
        const r = await chat(h, 'half/half-m', key);
        assert.strictEqual(r.status, 402, r.text);
        assert.strictEqual(r.body.error.code, 'billing.rate_unavailable');
        assert.strictEqual(r.body.error.message, `No model here has a whole price yet, so your Balance cannot pay for this; ${FREE}`);
        assert.strictEqual(half.calls + free.calls, 0, 'nothing was asked');
        assert.strictEqual(billing.holds, 0, 'nothing was held');
    } finally { await h.stop(); await half.close(); await free.close(); await billing.close(); }
});

t.test('a Balance too low: 402 billing.insufficient_funds in one sentence naming the free model', async () => {
    const billing = await fakeBilling('short');
    const whole = await upstream();
    const free = await upstream();
    const h = await bootWith(billing);
    try {
        await offer(h, 'whole', whole, { in_per_mtok: 1, out_per_mtok: 2 });
        await ownFree(h, free);
        const r = await chat(h, 'whole/whole-m', await exchangeKey(h));
        assert.strictEqual(r.status, 402, r.text);
        assert.strictEqual(r.body.error.code, 'billing.insufficient_funds');
        assert.strictEqual(r.body.error.message, `Not enough Vibes for this; ${FREE}`);
        assert.strictEqual(whole.calls + free.calls, 0);
    } finally { await h.stop(); await whole.close(); await free.close(); await billing.close(); }
});

t.test('the token service refuses a hold (400 invalid_scope): the run ends billing.unavailable in plain words, a 402, never run.internal', async () => {
    const billing = await fakeBilling('invalid_scope');
    const whole = await upstream();
    const free = await upstream();
    const h = await bootWith(billing);
    try {
        await offer(h, 'whole', whole, { in_per_mtok: 1, out_per_mtok: 2 });
        const bare = await chat(h, 'openvibe/fast');
        assert.strictEqual(bare.status, 402, bare.text);
        assert.strictEqual(bare.body.error.code, 'billing.unavailable');
        assert.strictEqual(bare.body.error.message, 'Balance cannot be used on this server right now', 'no free model to name: the plain words alone');
        await ownFree(h, free);
        const r = await chat(h, 'whole/whole-m');
        assert.strictEqual(r.status, 402, r.text);
        assert.strictEqual(r.body.error.code, 'billing.unavailable');
        assert.strictEqual(r.body.error.message, `Balance cannot be used on this server right now; ${FREE}`);
        // An Exchange key is told payments are closed, with the free models it may call (test/exchange-first-call.test.js).
        const viaKey = await chat(h, 'whole/whole-m', await exchangeKey(h));
        assert.strictEqual(viaKey.status, 402, viaKey.text);
        assert.strictEqual(viaKey.body.error.code, 'billing.unavailable');
        assert.match(viaKey.body.error.message, /^Payments are closed for now, so this key can only use the free models right now: own\/own-chat \(the list: /);
        // The Anthropic-compatible route answers the same refusal as a 402, in Anthropic's shape.
        await offer(h, 'claude', whole, { in_per_mtok: 1, out_per_mtok: 2 }, 'anthropic');
        const viaMessages = await request(h.base, 'POST', '/v1/messages', { tok: personToken(), body: { model: 'claude/claude-m', max_tokens: 50, messages: [{ role: 'user', content: 'hello' }] } });
        assert.strictEqual(viaMessages.status, 402, viaMessages.text);
        assert.strictEqual(viaMessages.body.error.message, `Balance cannot be used on this server right now; ${FREE}`);
        const runs = await h.db.prepare("SELECT error_code FROM runs WHERE status = 'failed'").all();
        assert.deepStrictEqual(runs.map((x) => x.error_code), ['billing.unavailable', 'billing.unavailable', 'billing.unavailable', 'billing.unavailable']);
        assert.strictEqual(whole.calls + free.calls, 0);
        assert.strictEqual(billing.holds, 0);
    } finally { await h.stop(); await whole.close(); await free.close(); await billing.close(); }
});

t.run();
