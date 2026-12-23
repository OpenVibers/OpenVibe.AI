'use strict';
/**
 * A gateway's access is per model (plan 37, provider-access-terms-1213.md:12). OpenRouter and Cloudflare serve other
 * companies' models under each one's own terms, so an agreement with the gateway does not make its whole list
 * resellable. With the catalogue on, an outside caller (an app, a person's own token, an Exchange key) gets a
 * gateway's model only when that model row carries its own evidence (metadata.access_evidence: an https source and
 * the day it was read). OpenVibe's own services keep using the gateway as before (integrated use, not resale).
 *
 *   node test/gateway-model-access.test.js
 */
const assert = require('assert');
const http = require('http');
const { boot, request, token, suite, ALL } = require('./helpers');
const modelCatalog = require('../server/providers/model-catalog');

const t = suite('gateway-model-access');
const service = token('live', [...ALL]);
const PRJ = 'prj_01JAB2C3D4E5F6G7H8J9K0MNPR';
const app = token('key', ['ai.app.run', 'ai.run.create'], { sub: 'app:app_01JAB2C3D4E5F6G7H8J9K0MNPR', actorType: 'app', ns: [PRJ, `app.${PRJ}.*`], extra: { project_id: PRJ, env: 'production' } });
const EVIDENCE = { source: 'https://example.com/terms/model-proven', checked: '2026-12-01' };
let h, upstream;

t.test('the access rule: a gateway model without its own evidence is UNVERIFIED', () => {
    const now = Date.parse('2026-12-23T00:00:00Z');
    const gw = { key: 'openrouter', kind: 'openai', status: 'active', provider_access: 'AUTHORIZED_WHOLESALE', metadata: {} };
    const plain = { key: 'deepseek', kind: 'openai', status: 'active', provider_access: 'AUTHORIZED_WHOLESALE', metadata: {} };
    const row = (metadata = {}) => ({ provider_key: 'openrouter', model_key: 'x', status: 'active', type: 'chat', metadata,
        supports: { tools: false, json: true, vision: false, streaming: true } });
    assert.strictEqual(modelCatalog.offerAccessOf(gw, row(), now), 'UNVERIFIED', 'no evidence');
    assert.strictEqual(modelCatalog.offerAccessOf(gw, null, now), 'UNVERIFIED', 'no model row at all');
    assert.strictEqual(modelCatalog.offerAccessOf(gw, row({ access_evidence: EVIDENCE }), now), 'AUTHORIZED_WHOLESALE', 'with evidence');
    assert.strictEqual(modelCatalog.offerAccessOf(gw, row({ access_evidence: { ...EVIDENCE, source: 'http://example.com/terms' } }), now), 'UNVERIFIED', 'not https');
    assert.strictEqual(modelCatalog.offerAccessOf(gw, row({ access_evidence: { ...EVIDENCE, checked: '2027-01-05' } }), now), 'UNVERIFIED', 'read in the future');
    assert.strictEqual(modelCatalog.offerAccessOf(gw, row({ access_evidence: { source: EVIDENCE.source } }), now), 'UNVERIFIED', 'no day');
    assert.strictEqual(modelCatalog.offerAccessOf({ ...gw, key: 'cf', kind: 'cloudflare' }, row(), now), 'UNVERIFIED', 'Cloudflare by kind');
    assert.strictEqual(modelCatalog.offerAccessOf({ ...plain, metadata: { access_per_model: true } }, row(), now), 'UNVERIFIED', 'marked per model');
    assert.strictEqual(modelCatalog.offerAccessOf(plain, row(), now), 'AUTHORIZED_WHOLESALE', 'an ordinary provider is unchanged');
    assert.strictEqual(modelCatalog.offerAccessOf({ ...gw, provider_access: 'RESTRICTED' }, row({ access_evidence: EVIDENCE }), now), 'RESTRICTED',
        'model evidence never raises a provider that may not be resold');
    // The model list says available only where the API answers.
    assert.strictEqual(modelCatalog.entryOf(row(), gw).availability, 'unavailable');
    assert.strictEqual(modelCatalog.entryOf(row({ access_evidence: EVIDENCE }), gw).availability, 'available');
});

t.test('boot: a gateway with resale access and two models, one with evidence', async () => {
    h = await boot({ env: { AI_MODEL_CATALOG: '1', AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0', AI_LOCAL_LLM_URL: '' } });
    upstream = { calls: [] };
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            let model = null;
            try { model = JSON.parse(raw).model; } catch { /* not JSON */ }
            upstream.calls.push(model);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ id: 'x', object: 'chat.completion', created: 1, model,
                choices: [{ index: 0, message: { role: 'assistant', content: 'gateway answered' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }));
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    upstream.server = server;
    const made = await request(h.base, 'POST', '/api/v1/providers', { tok: service, body: {
        key: 'gw', kind: 'openai', base_url: `http://127.0.0.1:${server.address().port}/v1`, auth_mode: 'none',
        capabilities: ['chat', 'complete', 'json'], default_model: 'listed', provider_access: 'AUTHORIZED_WHOLESALE',
        // Free to the caller, so an app's free-only run may reach it: only the access rule decides here.
        metadata: { access_per_model: true, paid: false } } });
    assert.strictEqual(made.status, 201, made.text);
    for (const [key, extra] of [['listed', {}], ['proven', { access_evidence: EVIDENCE }]]) {
        const model = await request(h.base, 'POST', '/api/v1/models', { tok: service, body: {
            provider_key: 'gw', model_key: key, type: 'chat', status: 'active', context_window: 8192, max_output: 1024,
            supports: { json: true, tools: false, streaming: true, vision: false },
            cost: { in_per_mtok: 0.1, out_per_mtok: 0.2, source: 'https://example.com/pricing', verified_at: '2026-11-01' },
            metadata: { org: 'acme', model: key, listed: true, ...extra } } });
        assert.strictEqual(model.status, 201, model.text);
    }
});

const ask = (tok, model) => request(h.base, 'POST', '/v1/chat/completions', { tok, body: { model, messages: [{ role: 'user', content: 'hello' }] } });

t.test('an app naming the model without evidence is never answered by the gateway', async () => {
    const before = upstream.calls.length;
    const r = await ask(app, 'gw/listed');
    assert.notStrictEqual(r.status, 200, `an app was answered by an unverified gateway model: ${r.text}`);
    assert.strictEqual(upstream.calls.length, before, 'the gateway was not called');
});

t.test('an app naming the model with evidence is answered', async () => {
    const before = upstream.calls.length;
    const r = await ask(app, 'gw/proven');
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual(upstream.calls.slice(before), ['proven']);
});

t.test('OpenVibe’s own service still gets the unverified model (integrated use)', async () => {
    const before = upstream.calls.length;
    const r = await ask(service, 'gw/listed');
    assert.strictEqual(r.status, 200, r.text);
    assert.ok(upstream.calls.slice(before).includes('listed'));
});

async function poolAsk(route, ctx) {
    const made = await request(h.base, 'POST', `/api/v1/routes/${route.key}/versions`, { tok: service, body: { timeout_ms: 3000, ...route.body } });
    assert.ok(made.status === 201 || made.status === 200, made.text);
    const before = upstream.calls.length;
    let explain = null;
    try {
        await h.pool.execute(made.body.route, 'chat', { messages: [{ role: 'user', content: 'hello' }], timeoutMs: 3000 },
            { routeKey: made.body.route.key, routeVersion: made.body.route.version, ...ctx });
    } catch (err) { explain = (err.extra && err.extra.explain) || null; }
    return { called: upstream.calls.slice(before), explain };
}

t.test('the pool: a person\'s own token is not routed to the default model without evidence, and says why', async () => {
    const { called, explain } = await poolAsk({ key: 'gate.gw-pool', body: { capability: 'chat' } }, { requesterType: 'user' });
    assert.deepStrictEqual(called, [], 'the unverified gateway model answered a person\'s API call');
    const entry = explain && explain.candidates.find((c) => c.provider === 'gw' && c.model === 'listed');
    assert.ok(entry, `explain names the excluded offer: ${JSON.stringify(explain)}`);
    assert.match(String(entry.excluded_reason), /needs its own access evidence/);
});

t.test('a pinned route to the model without evidence is refused for a person, answered with evidence', async () => {
    const pinned = (model) => ({ key: `gate.gw-pin-${model}`, body: { primary: { provider: 'gw', model } } });
    assert.deepStrictEqual((await poolAsk(pinned('listed'), { requesterType: 'user' })).called, []);
    assert.deepStrictEqual((await poolAsk(pinned('proven'), { requesterType: 'user' })).called, ['proven']);
});

t.test('recording the evidence on the model opens it to outside callers', async () => {
    const patched = await request(h.base, 'PATCH', '/api/v1/models/gw/listed', { tok: service, body: { metadata: { access_evidence: EVIDENCE } } });
    assert.strictEqual(patched.status, 200, patched.text);
    const before = upstream.calls.length;
    const r = await ask(app, 'gw/listed');
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual(upstream.calls.slice(before), ['listed']);
    const { called } = await poolAsk({ key: 'gate.gw-pool', body: { capability: 'chat' } }, { requesterType: 'user' });
    assert.deepStrictEqual(called, ['listed'], 'the pool now routes a person to it');
});

t.test('shutdown', async () => {
    await new Promise((r) => { upstream.server.closeAllConnections?.(); upstream.server.close(() => r()); });
    await h.stop();
});

t.run();
