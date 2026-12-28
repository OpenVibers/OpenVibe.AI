'use strict';
// 12-28: an Exchange key can always use the small chat models our own nodes serve for everyone at price 0 (providers like
// seed.js `local`: kind openai, OWN_DEPLOYMENT, the free profile, no model row of their own). They are listed as available
// at price 0 under their ids and answer a key on /v1/chat/completions, streamed or not, while Balance
// cannot be used here at all: no Balance hold, nothing on the key's monthly cap, the answer names the model and its usage
// costs 0. One call at a time per key; a key's call waits behind our own sites' calls on the node's one queue and gets a
// 429 with Retry-After when the node stays busy with one (providers/free-chat.js, providers/index.js localTurn).
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const { boot, request, token, suite, ALL, privateKey, ISSUER, trimProviders } = require('./helpers');

const t = suite('exchange-free-models');
const service = token('live', ALL);
const PERSON = 'usr_01JAB2C3D4E5F6G7H8J9K0MNP8';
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
/** Billing whose token service refuses AI the Billing scopes: Balance cannot be used on this server (12-28). */
async function closedBilling() {
    const state = { asked: 0 };
    const s = await serve((req, res) => { state.asked++; send(res, 400, { error: 'invalid_scope' }); });
    return Object.assign(state, s);
}
/** Billing that works and counts every hold asked of it: a free call asks for none. */
async function openBilling() {
    const state = { holds: 0 };
    const s = await serve((req, res, raw) => {
        const path = new URL(req.url, 'http://x').pathname;
        if (path === '/oauth/token') return send(res, 200, { access_token: 't', token_type: 'Bearer', expires_in: 300 });
        if (path === '/internal/credits/holds') { state.holds++; return send(res, 201, { hold_id: `hld_${state.holds}`, held_nano_usd: JSON.parse(raw).max_nano_usd }); }
        if (/^\/internal\/credits\/prices\//.test(path)) return send(res, 200, { prices: [] });
        return send(res, 404, { code: 'not_found' });
    });
    return Object.assign(state, s);
}
/** Our own node: answers as llama.cpp does (its own model name), streamed or not, after `state.delayMs`. */
async function node() {
    const state = { calls: 0, delayMs: 0 };
    const s = await serve((req, res, raw) => {
        state.calls++;
        const body = JSON.parse(raw || '{}');
        setTimeout(() => {
            if (!body.stream) return send(res, 200, { id: 'c', object: 'chat.completion', created: 1, model: 'qwen2.5-1.5b-instruct-q4_k_m.gguf', choices: [{ index: 0, message: { role: 'assistant', content: 'hi there' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } });
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            const chunk = (o) => res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'qwen2.5-1.5b-instruct-q4_k_m.gguf', ...o })}\n\n`);
            chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: 'hi ' }, finish_reason: null }] });
            chunk({ choices: [{ index: 0, delta: { content: 'there' }, finish_reason: 'stop' }] });
            chunk({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } });
            res.end('data: [DONE]\n\n');
        }, state.delayMs);
    });
    return Object.assign(state, s, { url: `${s.url}/v1` });
}
async function bootWith(billing, env = {}) {
    const h = await boot({ env: { ...env,
        AI_CREDITS: '1', AI_MODEL_CATALOG: '1', AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0',
        OV_BILLING_INTERNAL_URL: billing.url, OV_NETWORK_INTERNAL_URL: billing.url, OV_OAUTH_CLIENT_SECRET: 'test-secret', OV_OAUTH_CLIENT_ID: 'ai', USAGE_SAMPLES: 'off',
    } });
    await trimProviders(h, ['stub']);
    return h;
}
/** As seed.js writes `local`: no model row, the chat model is the provider's default. */
async function ownNode(h, up) {
    const made = await request(h.base, 'POST', '/api/v1/providers', { tok: service, body: {
        key: 'local', kind: 'openai', base_url: up.url, auth_mode: 'none', default_model: 'qwen2.5-1.5b', capabilities: ['chat', 'generate', 'summarize', 'classify', 'extract'],
        provider_access: 'OWN_DEPLOYMENT', billing_profile: 'free', metadata: { local: true, paid: false, billing_profile: 'free' } } });
    assert.ok(made.status < 300, made.text);
}
async function exchangeKey(h, allowed = []) {
    const r = await request(h.base, 'POST', '/api/v1/exchange/keys', { tok: personToken(), body: { name: 'free test', monthly_cap_usd: 1, allowed_models: allowed } });
    assert.strictEqual(r.status, 201, r.text);
    return r.body;
}
const FREE = 'local/qwen2.5-1.5b';
/** The code of a refusal: the key layer answers problem+json, a run's refusal the protocol's own error object. */
const codeOf = (r) => (r.body && r.body.error && r.body.error.code) || (r.body && r.body.code);
/**
 * The key's usage rows once no hold is left 'reserved'. The router settles a hold on the response's 'finish' without
 * holding the reply back (server/platform/router.js), so a read straight after the answer can still see it held: read
 * again after one turn of the event loop (no timer), for at most five seconds.
 */
async function settledUsage(h, keyId, count) {
    let rows = [];
    for (const until = Date.now() + 5000; Date.now() < until;) {
        rows = await h.db.prepare('SELECT cost_usd, tokens_in, tokens_out, status FROM exchange_key_usage WHERE key_id = ? ORDER BY tokens_in').all(keyId);
        if (rows.length >= count && rows.every((r) => r.status !== 'reserved')) return rows;
        await new Promise((r) => setImmediate(r));
    }
    throw new Error(`a hold never settled: ${JSON.stringify(rows)}`);
}
const chat = (h, tok, extra = {}) => request(h.base, 'POST', '/v1/chat/completions', { tok, body: { model: FREE, max_tokens: 50, messages: [{ role: 'user', content: 'hello' }], ...extra } });

t.test('the own node\'s chat model is listed at price 0 and answers a key, streamed or not, with no Balance hold and nothing on the cap', async () => {
    const billing = await openBilling();
    const up = await node();
    const h = await bootWith(billing);
    try {
        await ownNode(h, up);
        const { secret, key } = await exchangeKey(h);
        const list = await request(h.base, 'GET', '/v1/models?available=1', { tok: secret });
        assert.strictEqual(list.status, 200, list.text);
        const listed = list.body.data.find((m) => m.id === FREE);
        assert.ok(listed, `listed: ${list.body.data.map((m) => m.id).join(', ')}`);
        assert.strictEqual(listed.availability, 'available');
        assert.deepStrictEqual(listed.pricing, { prompt: '0', completion: '0' });

        const r = await chat(h, secret);
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.body.model, FREE, 'the answer names the model that answered by its id');
        assert.strictEqual(r.body.choices[0].message.content, 'hi there');
        assert.deepStrictEqual([r.body.usage.prompt_tokens, r.body.usage.completion_tokens], [5, 2]);
        assert.strictEqual(r.body.x_openvibe.cost_usd, 0);

        const streamed = await chat(h, secret, { stream: true });
        assert.strictEqual(streamed.status, 200, streamed.text);
        const chunks = streamed.text.split('\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6)));
        assert.strictEqual(chunks.map((c) => (c.choices && c.choices[0] && c.choices[0].delta.content) || '').join(''), 'hi there');
        assert.ok(chunks.filter((c) => c.choices && c.choices.length).every((c) => c.model === FREE), streamed.text);

        assert.strictEqual(up.calls, 2);
        assert.strictEqual(billing.holds, 0, 'no Balance hold');
        const usage = await settledUsage(h, key.id, 2);
        const month = await h.db.prepare('SELECT spent, reserved FROM exchange_key_months WHERE key_id = ?').get(key.id);
        assert.deepStrictEqual([Number(month.spent), Number(month.reserved)], [0, 0], 'the monthly cap is untouched');
        assert.strictEqual(usage.length, 2);
        for (const u of usage) assert.deepStrictEqual([Number(u.cost_usd), u.status], [0, 'settled']);
        assert.ok(usage.some((u) => Number(u.tokens_in) === 5 && Number(u.tokens_out) === 2), JSON.stringify(usage));
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

t.test('the key\'s own model list still decides', async () => {
    const billing = await closedBilling();
    const up = await node();
    const h = await bootWith(billing);
    try {
        await ownNode(h, up);
        const { secret } = await exchangeKey(h, ['deepseek/deepseek-chat']);
        const r = await chat(h, secret);
        assert.strictEqual(r.status, 403, r.text);
        assert.strictEqual(up.calls, 0);
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

t.test('Balance cannot be used here at all: the free model still answers; one call at a time per key, the second gets 429 with Retry-After', async () => {
    const billing = await closedBilling();
    const up = await node();
    const h = await bootWith(billing);
    try {
        await ownNode(h, up);
        const { secret } = await exchangeKey(h);
        up.delayMs = 1500;
        const first = chat(h, secret);
        first.catch(() => {});
        await new Promise((r) => setTimeout(r, 300));
        const second = await chat(h, secret);
        assert.strictEqual(second.status, 429, second.text);
        assert.strictEqual(codeOf(second), 'exchange.free_busy');
        assert.strictEqual(second.headers.get('retry-after'), '15');
        assert.strictEqual((await first).status, 200);
        up.delayMs = 0;
        assert.strictEqual((await chat(h, secret)).status, 200, 'the next call after it works');
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

t.test('the same limits on /v1/responses and /v1/completions, which become chat completions: free, one at a time per key, behind our own sites', async () => {
    // Balance is closed here: a hold would refuse the call, so each 200 is one without a hold.
    const billing = await closedBilling();
    const up = await node();
    const h = await bootWith(billing, { AI_LOCAL_LLM_WAIT_MS: '20000' });
    try {
        await ownNode(h, up);
        const { secret } = await exchangeKey(h);
        const other = { '/v1/responses': { model: FREE, max_output_tokens: 50, input: 'hello' }, '/v1/completions': { model: FREE, max_tokens: 50, prompt: 'hello' } };
        for (const [path, body] of Object.entries(other)) {
            const alone = await request(h.base, 'POST', path, { tok: secret, body });
            assert.strictEqual(alone.status, 200, `${path}: ${alone.text}`);
            up.delayMs = 1500;
            const first = chat(h, secret);
            first.catch(() => {});
            await new Promise((r) => setTimeout(r, 300));
            const second = await request(h.base, 'POST', path, { tok: secret, body });
            assert.strictEqual(second.status, 429, `${path}: ${second.text}`);
            assert.strictEqual(codeOf(second), 'exchange.free_busy', path);
            assert.strictEqual((await first).status, 200);
            up.delayMs = 6000;
            const site = request(h.base, 'POST', '/v1/chat/completions', { tok: service, body: { model: FREE, max_tokens: 50, messages: [{ role: 'user', content: 'a site asks' }] } });
            site.catch(() => {});
            await new Promise((r) => setTimeout(r, 300));
            const calls = up.calls;
            const waits = await request(h.base, 'POST', path, { tok: secret, body });
            assert.strictEqual(waits.status, 429, `${path} behind a site: ${waits.text}`);
            assert.strictEqual(up.calls, calls, `${path}: never sent while the node was busy with a site`);
            assert.strictEqual((await site).status, 200);
            up.delayMs = 0;
        }
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

t.test('a key waits behind our own site\'s call and gets 429 with Retry-After when the node stays busy with it', async () => {
    const billing = await closedBilling();
    const up = await node();
    // The production wait for the node (tests cap it at 2 s): the key's own few seconds are what it waits.
    const h = await bootWith(billing, { AI_LOCAL_LLM_WAIT_MS: '20000' });
    try {
        await ownNode(h, up);
        const { secret } = await exchangeKey(h);
        up.delayMs = 6000;
        const site = request(h.base, 'POST', '/v1/chat/completions', { tok: service, body: { model: FREE, max_tokens: 50, messages: [{ role: 'user', content: 'a site asks' }] } });
        site.catch(() => {});
        await new Promise((r) => setTimeout(r, 300));
        const started = Date.now();
        const key = await chat(h, secret);
        assert.strictEqual(key.status, 429, key.text);
        assert.strictEqual(codeOf(key), 'exchange.free_busy');
        assert.strictEqual(key.headers.get('retry-after'), '15');
        assert.ok(Date.now() - started >= 3500, 'it waited its few seconds first');
        assert.strictEqual(up.calls, 1, 'the key\'s call was never sent');
        assert.strictEqual((await site).status, 200);
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

t.test('the dynamic aliases keep leaving the own node\'s model out (#787), also with provider routing', async () => {
    const billing = await openBilling();
    const up = await node();
    const h = await bootWith(billing);
    try {
        await ownNode(h, up);
        const { secret } = await exchangeKey(h);
        for (const model of ['openvibe/auto', 'openvibe/economy']) {
            const r = await chat(h, secret, { model, provider: { sort: 'price' } });
            assert.notStrictEqual(r.status, 200, `${model}: ${r.text}`);
        }
        assert.strictEqual(up.calls, 0, 'no alias sent anything to our own node');
        const named = await chat(h, secret, { provider: { sort: 'price' } });
        assert.strictEqual(named.status, 200, named.text);
        assert.strictEqual(up.calls, 1, 'named, it answers');
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

t.run();
