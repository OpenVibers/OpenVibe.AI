'use strict';
// End to end (12-09): with the model catalog on, a person searching on Exchange's own search page (their Network
// session, forwarded by Exchange's server with Exchange's Origin) gets an answer written by an UNVERIFIED provider:
// that is OpenVibe's own product, not resale. The same person's token sent without Exchange's Origin is API access,
// and the resale gate keeps that provider away from it. A Network session names AI's audience as well as Network's;
// on 12-08 only a Network-only audience was marked, so with the catalog on every signed-in search lost its answer.
//
//   node test/search-site-session-answer.test.js
const assert = require('node:assert/strict');
const http = require('http');
const crypto = require('crypto');
const { boot, request, token, suite, ALL, privateKey, ISSUER } = require('./helpers');

const t = suite('search-site-session-answer');
const service = token('live', [...ALL]);
const PERSON = 'usr_01JAB2C3D4E5F6G7H8J9K0MNP7';
const EXCHANGE = 'https://openvibe.exchange';
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function sessionToken(aud) {
    const now = Math.floor(Date.now() / 1000);
    const input = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: ISSUER, sub: PERSON, subject_id: PERSON, aud, iat: now, exp: now + 3600, jti: `tok_${crypto.randomBytes(8).toString('hex')}` })}`;
    return `${input}.${crypto.sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')}`;
}
const json = (body) => new Response(JSON.stringify(body));
let h, upstream;

t.test('boot: the catalog on, one search engine, one UNVERIFIED model that writes answers', async () => {
    h = await boot({
        env: { AI_MODEL_CATALOG: '1', AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0', AI_LOCAL_LLM_URL: '', SEARCH_BRAVE_KEY: 'brave-fixture' },
        searchFetch: async (url) => {
            const host = new URL(url).hostname;
            if (host === 'api.search.brave.com') return json(require('./fixtures/search/brave.json').response);
            return json({});
        },
    });
    upstream = { calls: 0 };
    const server = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            upstream.calls += 1;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ id: 'x', object: 'chat.completion', created: 1, model: 'm',
                choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify({ answer: 'It is in Lisbon [1].', cited: [1], queries: [] }) }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 30, completion_tokens: 12, total_tokens: 42 } }));
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    upstream.server = server;
    const made = await request(h.base, 'POST', '/api/v1/providers', { tok: service, body: {
        key: 'unverified', kind: 'openai', base_url: `http://127.0.0.1:${server.address().port}/v1`, auth_mode: 'none',
        capabilities: ['chat', 'complete', 'json'], default_model: 'm', provider_access: 'UNVERIFIED' } });
    assert.equal(made.status, 201, made.text);
    const model = await request(h.base, 'POST', '/api/v1/models', { tok: service, body: {
        provider_key: 'unverified', model_key: 'm', type: 'chat', status: 'active', context_window: 8192, max_output: 1024,
        supports: { json: true, tools: false, streaming: true, vision: false },
        cost: { in_per_mtok: 0.1, out_per_mtok: 0.2, source: 'https://example.com/pricing', verified_at: '2026-11-01' },
        metadata: { org: 'acme', model: 'm', listed: true } } });
    assert.equal(model.status, 201, model.text);
});

const ask = (headers) => request(h.base, 'POST', '/v1/search', {
    tok: sessionToken(['openvibe.network', 'openvibe.ai']), headers,
    body: { q: `lantern ${crypto.randomBytes(4).toString('hex')}`, depth: 'fast', output: 'answer', engines: ['brave'] },
});

t.test('on Exchange\'s own search page (its Origin): the answer is written', async () => {
    const before = upstream.calls;
    const r = await ask({ Origin: EXCHANGE });
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 400));
    assert.ok(upstream.calls > before, `the model was asked (steps: ${JSON.stringify(r.body.receipt && r.body.receipt.steps)})`);
    assert.ok(r.body.answer && /Lisbon/.test(r.body.answer.text), `an answer: ${JSON.stringify(r.body.answer)}`);
});

t.test('the same token without Exchange\'s Origin is API access: never answered by the UNVERIFIED model', async () => {
    const before = upstream.calls;
    const r = await ask({});
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 400));
    assert.equal(upstream.calls, before, 'the UNVERIFIED model was not asked');
});

t.test('shutdown', async () => {
    await new Promise((r) => { upstream.server.closeAllConnections?.(); upstream.server.close(() => r()); });
    await h.stop();
});

t.run();
