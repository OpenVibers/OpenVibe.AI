'use strict';
/**
 * The resale gate (provider_access, migrations/0024) judges outside callers only. With the catalog on, an UNVERIFIED
 * provider may not answer a person, an app or an Exchange key: that would resell it. OpenVibe's own services use a
 * provider inside our products (integrated use), so the gate does not apply to them. Until 2026-12-07 it applied to
 * every route: switching the catalog on cut Live, Chat and the other sites off from every UNVERIFIED provider.
 *
 *   node test/resale-gate-callers.test.js
 */
const assert = require('assert');
const http = require('http');
const { boot, request, token, suite, ALL } = require('./helpers');

const t = suite('resale-gate-callers');
const service = token('live', [...ALL]);
const PRJ = 'prj_01JAB2C3D4E5F6G7H8J9K0MNPR';
const app = token('key', ['ai.app.run', 'ai.run.create'], { sub: 'app:app_01JAB2C3D4E5F6G7H8J9K0MNPR', actorType: 'app', ns: [PRJ, `app.${PRJ}.*`], extra: { project_id: PRJ, env: 'production' } });
let h, upstream;

t.test('boot: one provider whose resale is UNVERIFIED', async () => {
    h = await boot({ env: { AI_MODEL_CATALOG: '1', AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0', AI_LOCAL_LLM_URL: '' } });
    upstream = { calls: 0 };
    const server = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            upstream.calls += 1;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ id: 'x', object: 'chat.completion', created: 1, model: 'm',
                choices: [{ index: 0, message: { role: 'assistant', content: 'unverified answered' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }));
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    upstream.server = server;
    const made = await request(h.base, 'POST', '/api/v1/providers', { tok: service, body: {
        key: 'unverified', kind: 'openai', base_url: `http://127.0.0.1:${server.address().port}/v1`, auth_mode: 'none',
        capabilities: ['chat', 'complete', 'json'], default_model: 'm', provider_access: 'UNVERIFIED' } });
    assert.strictEqual(made.status, 201, made.text);
    const model = await request(h.base, 'POST', '/api/v1/models', { tok: service, body: {
        provider_key: 'unverified', model_key: 'm', type: 'chat', status: 'active', context_window: 8192, max_output: 1024,
        supports: { json: true, tools: false, streaming: true, vision: false },
        cost: { in_per_mtok: 0.1, out_per_mtok: 0.2, source: 'https://example.com/pricing', verified_at: '2026-11-01' },
        metadata: { org: 'acme', model: 'm', listed: true } } });
    assert.strictEqual(model.status, 201, model.text);
});

t.test('OpenVibe’s own service gets an answer from it (integrated use)', async () => {
    const before = upstream.calls;
    const r = await request(h.base, 'POST', '/v1/chat/completions', { tok: service, body: { messages: [{ role: 'user', content: 'hello' }] } });
    assert.strictEqual(r.status, 200, r.text);
    assert.ok(upstream.calls > before, 'the UNVERIFIED provider answered the first-party service');
});

t.test('an outside caller (an app key) is never answered by it', async () => {
    const before = upstream.calls;
    const r = await request(h.base, 'POST', '/v1/chat/completions', { tok: app, body: { messages: [{ role: 'user', content: 'hello' }] } });
    assert.notStrictEqual(r.status, 200, `an app was answered by an UNVERIFIED provider: ${r.text}`);
    assert.strictEqual(upstream.calls, before, 'the UNVERIFIED provider was not called for the app');
});

// Search's model steps reach the pool directly (server/search/multi.js), saying who asked (12-08).
async function poolAsk(ctx) {
    const r = await request(h.base, 'POST', '/api/v1/routes/gate.search/versions', { tok: service, body: { capability: 'chat', timeout_ms: 3000 } });
    assert.ok(r.status === 201 || r.status === 200, r.text);
    const before = upstream.calls;
    try {
        await h.pool.execute(r.body.route, 'chat', { messages: [{ role: 'user', content: 'hello' }], timeoutMs: 3000 }, { routeKey: r.body.route.key, routeVersion: r.body.route.version, ...ctx });
    } catch { /* nothing cleared may answer: refused is the expected outcome for an outside caller */ }
    return upstream.calls > before;
}

t.test('a person on Exchange\'s own search page (their forwarded site session) is answered by it: first-party use', async () => {
    assert.equal(await poolAsk({ requesterType: 'user', siteSession: true }), true, 'the UNVERIFIED provider answered the site session');
});

t.test('the same person without the site session (their own AI token, an Exchange key) is not', async () => {
    assert.equal(await poolAsk({ requesterType: 'user' }), false, 'a person\'s API access reached the UNVERIFIED provider');
});

t.test('shutdown', async () => {
    await new Promise((r) => { upstream.server.closeAllConnections?.(); upstream.server.close(() => r()); });
    await h.stop();
});

t.run();
