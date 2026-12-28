'use strict';
// The model list says what answers, and the API says so too (measured 12-28 with a real Exchange key on
// api.openvibe.exchange): the list called the anthropic/* models available while their provider had no key, every
// one of them answered 400 ai.model_unavailable with the router's explain JSON inside the message, embeddings answered
// an unknown model 503, and every person's picture search stopped at 404 "Unknown search engine" because
// searchapi-images asks for the shared key `searchapi`.
//
//   - GET /v1/models lists what can answer first; ?available=1 lists only that; a model whose provider has no key is
//     not available (model-catalog offerSkip: the same check the run skips an offer by);
//   - an unknown or unavailable model is 404 model_not_found with one sentence on chat completions (streamed too),
//     embeddings and /v1/messages (Anthropic's shape); the explain is a field of its own; an Exchange key is charged 0;
//   - picture search answers from an engine that is set up, and an engine that is not says so in a 503.
const assert = require('assert');
const http = require('http');
const { boot, request, token, suite, ALL } = require('./helpers');
const { createKeys } = require('../server/platform/keys');

const t = suite('exchange-list-honest');
const service = token('live', ALL);
const ALICE = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPX';
const LIVE_ID = 'acme/live@r1';
const KEYLESS_ID = 'anthropic/claude-x@r1';
const ANTHROPIC = { 'anthropic-version': '2023-06-01' };
const sample = (id) => require('./fixtures/search/' + id + '.json').response;

const upstream = { calls: 0, url: null };
const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
        upstream.calls++;
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch { body = {}; }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'chatcmpl-up', object: 'chat.completion', model: body.model,
            choices: [{ index: 0, message: { role: 'assistant', content: 'Hello' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1 } }));
    });
});
const listening = new Promise((resolve) => server.listen(0, '127.0.0.1', () => { upstream.url = `http://127.0.0.1:${server.address().port}/v1`; resolve(); }));

// The free picture engines answer from their fixtures; nothing else is reachable.
const searchFetch = async (url) => {
    const host = new URL(String(url)).hostname;
    const id = host === 'api.openverse.org' ? 'openverse' : host === 'commons.wikimedia.org' ? 'commons' : host === 'images-api.nasa.gov' ? 'nasa' : null;
    return id ? new Response(JSON.stringify(sample(id)), { status: 200 }) : new Response('{}', { status: 500 });
};

let h;
let keys;
const chat = (model, extra = {}, tok = service) => request(h.base, 'POST', '/v1/chat/completions', { tok, body: { model, messages: [{ role: 'user', content: 'hi' }], ...extra } });
const oneSentence = (message) => typeof message === 'string' && !/[{}]/.test(message) && message.split(/[.;]\s/).length <= 2;

t.test('boot: one provider that answers, one active and resold with no key (like anthropic on 12-28)', async () => {
    await listening;
    h = await boot({ env: { AI_MODEL_CATALOG: '1', AI_STUB_FALLBACK: 'false', AI_CREDENTIALS_KEY: 'ef'.repeat(32) }, searchFetch });
    keys = createKeys({ db: h.db });
    const mk = (path, body) => request(h.base, 'POST', path, { tok: service, body });
    assert.strictEqual((await mk('/api/v1/providers', { key: 'live', kind: 'openai', base_url: upstream.url, auth_mode: 'none', capabilities: ['chat', 'complete'], default_model: 'live-1', provider_access: 'OWN_DEPLOYMENT' })).status, 201);
    assert.strictEqual((await mk('/api/v1/providers', { key: 'keyless', kind: 'openai', base_url: upstream.url, auth_mode: 'bearer', secret_ref: 'env:TEST_KEYLESS_API_KEY', capabilities: ['chat', 'complete'], default_model: 'claude-x', provider_access: 'AUTHORIZED_WHOLESALE' })).status, 201);
    const cost = { in_per_mtok: 1, out_per_mtok: 2, source: 'https://example.com/pricing', verified_at: '2026-12-01' };
    const model = (provider_key, model_key, metadata) => mk('/api/v1/models', { provider_key, model_key, type: 'chat', status: 'active', context_window: 8192, max_output: 1024,
        supports: { json: true, tools: true, streaming: true, vision: false }, cost, metadata });
    assert.strictEqual((await model('live', 'live-1', { org: 'acme', model: 'live', revision: 'r1' })).status, 201);
    assert.strictEqual((await model('keyless', 'claude-x', { org: 'anthropic', model: 'claude-x', revision: 'r1' })).status, 201);
    assert.strictEqual((await model('keyless', 'claude-plain', {})).status, 201);
});

t.test('GET /v1/models lists what answers first, and ?available=1 lists only that', async () => {
    for (const headers of [{}, ANTHROPIC]) {
        const all = await request(h.base, 'GET', '/v1/models', { tok: service, headers });
        assert.strictEqual(all.status, 200, all.text);
        const ids = all.body.data.map((m) => m.id);
        const byId = new Map(all.body.data.map((m) => [m.id, m]));
        assert.strictEqual(byId.get(LIVE_ID).availability, 'available');
        assert.strictEqual(byId.get(KEYLESS_ID).availability, 'unavailable', 'a provider with no key cannot answer, so its model is not available');
        assert.strictEqual(byId.get('keyless/claude-plain').availability, 'unavailable');
        const firstOther = all.body.data.findIndex((m) => m.availability !== 'available');
        assert.ok(firstOther > 0 && all.body.data.slice(firstOther).every((m) => m.availability !== 'available'), `available first: ${ids.join(', ')}`);
        assert.ok(ids.indexOf('openvibe/auto') < ids.indexOf(KEYLESS_ID));

        const only = await request(h.base, 'GET', '/v1/models?available=1', { tok: service, headers });
        assert.strictEqual(only.status, 200, only.text);
        const onlyIds = only.body.data.map((m) => m.id);
        assert.ok(onlyIds.includes(LIVE_ID) && onlyIds.includes('openvibe/auto'), onlyIds.join(', '));
        assert.ok(!onlyIds.includes(KEYLESS_ID) && !onlyIds.includes('keyless/claude-plain'), onlyIds.join(', '));
        assert.ok(only.body.data.every((m) => m.availability === 'available'));
    }
    const one = await request(h.base, 'GET', `/v1/models/${encodeURIComponent(KEYLESS_ID)}`, { tok: service });
    assert.deepStrictEqual([one.status, one.body.availability], [200, 'unavailable'], 'the one-model answer agrees');
});

t.test('chat completions: a model that cannot answer, or that nobody has, is 404 model_not_found in one sentence', async () => {
    const before = upstream.calls;
    for (const id of [KEYLESS_ID, 'keyless/claude-plain', 'claude-plain']) {
        const res = await chat(id);
        assert.strictEqual(res.status, 404, `${id}: ${res.text}`);
        assert.deepStrictEqual([res.body.error.code, res.body.error.type, res.body.error.reason], ['model_not_found', 'invalid_request_error', 'ai.model_unavailable'], res.text);
        assert.ok(oneSentence(res.body.error.message) && res.body.error.message.includes(id), res.body.error.message);
        assert.ok(/available=1/.test(res.body.error.message), 'it says where the models that answer are');
        const why = res.body.error.explain && res.body.error.explain.candidates;
        assert.ok(why && why.length && why.every((c) => /no_credentials/.test(c.excluded_reason)), `the explain is its own field: ${JSON.stringify(res.body.error)}`);
    }
    const unknown = await chat('nobody/nothing');
    assert.deepStrictEqual([unknown.status, unknown.body.error.code, unknown.body.error.reason], [404, 'model_not_found', 'ai.model_not_found'], unknown.text);
    assert.ok(oneSentence(unknown.body.error.message), unknown.body.error.message);
    // A stream is refused before it opens: JSON, not an SSE error after a 200.
    const stream = await fetch(`${h.base}/v1/chat/completions`, { method: 'POST', headers: { Authorization: `Bearer ${service}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: KEYLESS_ID, stream: true, messages: [{ role: 'user', content: 'hi' }] }) });
    assert.strictEqual(stream.status, 404);
    assert.match(stream.headers.get('content-type'), /application\/json/);
    assert.strictEqual((await stream.json()).error.code, 'model_not_found');
    assert.strictEqual(upstream.calls, before, 'no provider was called');
    // The model that answers still answers.
    const ok = await chat(LIVE_ID);
    assert.strictEqual(ok.status, 200, ok.text);
});

t.test('/v1/messages answers the same 404 in Anthropic\'s error shape', async () => {
    const res = await request(h.base, 'POST', '/v1/messages', { tok: service, headers: ANTHROPIC, body: { model: KEYLESS_ID, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] } });
    assert.strictEqual(res.status, 404, res.text);
    assert.strictEqual(res.body.type, 'error');
    assert.deepStrictEqual([res.body.error.type, res.body.error.code, res.body.error.reason], ['not_found_error', 'model_not_found', 'ai.model_unavailable']);
    assert.ok(oneSentence(res.body.error.message) && res.body.error.explain, JSON.stringify(res.body));
    const unknown = await request(h.base, 'POST', '/v1/messages', { tok: service, headers: ANTHROPIC, body: { model: 'nobody/nothing@r0', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] } });
    assert.deepStrictEqual([unknown.status, unknown.body.error.type, unknown.body.error.code, unknown.body.error.reason], [404, 'not_found_error', 'model_not_found', 'ai.model_not_found'], unknown.text);
});

t.test('embeddings: an unknown model is 404 model_not_found, not 503', async () => {
    const res = await request(h.base, 'POST', '/v1/embeddings', { tok: service, body: { model: 'nobody/embed-nothing', input: 'hello' } });
    assert.strictEqual(res.status, 404, res.text);
    assert.deepStrictEqual([res.body.error.code, res.body.error.reason], ['model_not_found', 'ai.model_not_found'], res.text);
    assert.ok(oneSentence(res.body.error.message), res.body.error.message);
});

t.test('an Exchange key asking for a model that cannot answer gets the 404 and is charged nothing', async () => {
    const key = await keys.create(ALICE, { name: 'Models', monthly_cap_usd: 1, allowed_models: [] });
    const res = await chat(KEYLESS_ID, {}, key.secret);
    assert.deepStrictEqual([res.status, res.body.error && res.body.error.code], [404, 'model_not_found'], res.text);
    let rows = [];
    for (let i = 0; i < 100; i++) {
        rows = (await keys.usage(ALICE)).rows;
        if (rows.length && rows.every((r) => r.status !== 'reserved')) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(rows.every((r) => Number(r.cost_usd) === 0), JSON.stringify(rows));
});

t.test('picture search answers from an engine that is set up; one that is not says so in a 503', async () => {
    const key = await keys.create(ALICE, { name: 'Pictures', monthly_cap_usd: 0, allowed_models: [] });
    const res = await request(h.base, 'POST', '/v1/search/images', { tok: key.secret, body: { q: 'cat' } });
    assert.strictEqual(res.status, 200, `12-28: 404 Unknown search engine before any engine ran: ${res.text}`);
    assert.ok(Array.isArray(res.body.results) && res.body.results.length > 0, res.text);
    const named = await request(h.base, 'POST', '/v1/search/images', { tok: key.secret, body: { q: 'cat', engine: 'searchapi-images' } });
    assert.strictEqual(named.status, 503, named.text);
    assert.match(JSON.stringify(named.body), /searchapi-images is not set up here: it has no key/);
});

t.test('stop', async () => {
    await h.stop();
    await new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });
});

t.run();
