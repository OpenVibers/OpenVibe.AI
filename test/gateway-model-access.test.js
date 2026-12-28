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
    // auth_mode none: the key check (model-catalog offerSkip) is not what this test is about.
    const gw = { key: 'openrouter', kind: 'openai', status: 'active', auth_mode: 'none', provider_access: 'AUTHORIZED_WHOLESALE', metadata: {} };
    const plain = { key: 'deepseek', kind: 'openai', status: 'active', auth_mode: 'none', provider_access: 'AUTHORIZED_WHOLESALE', metadata: {} };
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
    // The gateway is who the record calls, whatever its key: Live's `shared` record with AI_PROVIDER=openrouter, a second
    // OpenRouter account under its own key, Cloudflare's OpenAI-compatible endpoint under another key.
    const sharedOr = { ...plain, key: 'shared', base_url: 'http://127.0.0.1:9/v1', metadata: { provider_name: 'openrouter' } };
    assert.strictEqual(modelCatalog.offerAccessOf(sharedOr, row(), now), 'UNVERIFIED', 'shared pointed at OpenRouter');
    assert.strictEqual(modelCatalog.offerAccessOf(sharedOr, row({ access_evidence: EVIDENCE }), now), 'AUTHORIZED_WHOLESALE', 'shared on OpenRouter, with evidence');
    assert.strictEqual(modelCatalog.offerAccessOf({ ...plain, key: 'or-team', base_url: 'https://openrouter.ai/api/v1' }, row(), now), 'UNVERIFIED', 'OpenRouter by its host');
    assert.strictEqual(modelCatalog.offerAccessOf({ ...plain, key: 'workers-ai', base_url: 'https://api.cloudflare.com/client/v4/accounts/a/ai/v1' }, row(), now), 'UNVERIFIED', 'Cloudflare by its host');
    assert.strictEqual(modelCatalog.offerAccessOf({ ...plain, key: 'shared', base_url: 'https://api.openai.com/v1', metadata: { provider_name: 'openai' } }, row(), now),
        'AUTHORIZED_WHOLESALE', 'shared on a direct provider is unchanged');
    // The host in any spelling DNS reads as the gateway's (12-26 review): the fully qualified name with its trailing
    // dot, an escaped dot, upper case, a port. The adapter fetches the stored base_url verbatim, so each is that gateway.
    for (const url of ['https://openrouter.ai./api/v1', 'https://OPENROUTER.AI../api/v1', 'https://openrouter.ai%2E:443/api/v1',
        'https://api.cloudflare.com./client/v4/accounts/a/ai/v1']) {
        assert.strictEqual(modelCatalog.offerAccessOf({ ...plain, key: 'or-team', base_url: url }, row(), now), 'UNVERIFIED', url);
        assert.strictEqual(modelCatalog.offerAccessOf({ ...plain, key: 'shared', base_url: url, metadata: { provider_name: '' } }, row(), now),
            'UNVERIFIED', `shared with no AI_PROVIDER on ${url}`);
        assert.strictEqual(modelCatalog.entryOf(row(), { ...plain, key: 'or-team', base_url: url }).availability, 'unavailable', `listed on ${url}`);
        assert.strictEqual(modelCatalog.offerAccessOf({ ...plain, key: 'or-team', base_url: url }, row({ access_evidence: EVIDENCE }), now),
            'AUTHORIZED_WHOLESALE', `with evidence on ${url}`);
    }
    // A base_url nobody can read is no proof the record is not a gateway; an absent one is the adapter's own default.
    assert.strictEqual(modelCatalog.offerAccessOf({ ...plain, base_url: 'https://openrouter.ai:99999/api/v1' }, row(), now), 'UNVERIFIED', 'unreadable base_url');
    assert.strictEqual(modelCatalog.offerAccessOf({ ...plain, base_url: null }, row(), now), 'AUTHORIZED_WHOLESALE', 'no base_url');
    assert.strictEqual(modelCatalog.offerAccessOf({ ...plain, base_url: 'https://api.deepseek.com./v1' }, row(), now), 'AUTHORIZED_WHOLESALE',
        'a trailing dot on a direct provider changes nothing');
    // access_per_model is on unless it plainly says off (12-26 review: the string "true" ungated the record).
    for (const on of ['true', ' TRUE ', 1, '1', 'yes', 'on', {}]) {
        assert.strictEqual(modelCatalog.offerAccessOf({ ...plain, metadata: { access_per_model: on } }, row(), now), 'UNVERIFIED', `access_per_model ${JSON.stringify(on)}`);
    }
    for (const off of [false, 'false', 'off', 'no', 0, '0', '', null]) {
        assert.strictEqual(modelCatalog.offerAccessOf({ ...plain, metadata: { access_per_model: off } }, row(), now), 'AUTHORIZED_WHOLESALE', `access_per_model ${JSON.stringify(off)}`);
    }
    // A day that does not exist is no day the page was read.
    assert.strictEqual(modelCatalog.offerAccessOf(gw, row({ access_evidence: { ...EVIDENCE, checked: '2026-02-30' } }), now), 'UNVERIFIED', 'no such day');
    assert.strictEqual(modelCatalog.offerAccessOf(gw, row({ access_evidence: { ...EVIDENCE, checked: '2024-02-29' } }), now), 'AUTHORIZED_WHOLESALE', 'a leap day is a day');
    // The model list says available only where the API answers.
    assert.strictEqual(modelCatalog.entryOf(row(), gw).availability, 'unavailable');
    assert.strictEqual(modelCatalog.entryOf(row({ access_evidence: EVIDENCE }), gw).availability, 'available');
});

t.test('boot: a gateway with resale access and two models, one with evidence', async () => {
    upstream = { calls: [] };
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            let model = null;
            try { model = JSON.parse(raw).model; } catch { /* not JSON */ }
            // Only a completion counts as a call; a model list or a key check from a background job does not.
            if (req.method === 'POST') upstream.calls.push(model);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ id: 'x', object: 'chat.completion', created: 1, model,
                choices: [{ index: 0, message: { role: 'assistant', content: 'gateway answered' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }));
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    upstream.server = server;
    // Live's shared key pointed at OpenRouter (AI_PROVIDER=openrouter), served here by the same stub upstream.
    h = await boot({ env: { AI_MODEL_CATALOG: '1', AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0', AI_LOCAL_LLM_URL: '',
        AI_PROVIDER: 'openrouter', AI_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`, AI_MODEL: 'acme/shared-model' } });
    const made = await request(h.base, 'POST', '/api/v1/providers', { tok: service, body: {
        key: 'gw', kind: 'openai', base_url: `http://127.0.0.1:${server.address().port}/v1`, auth_mode: 'none',
        capabilities: ['chat', 'complete', 'json'], default_model: 'listed', provider_access: 'AUTHORIZED_WHOLESALE',
        // Free to the caller, so an app's free-only run may reach it: only the access rule decides here.
        metadata: { access_per_model: true, paid: false } } });
    assert.strictEqual(made.status, 201, made.text);
    // Two more gateways an outside caller must not be resold (12-26 review): one marked per model with the JSON string
    // "true", and one whose base URL is OpenRouter's fully qualified name (trailing dot), which DNS reads as openrouter.ai.
    for (const [key, extra] of [['gw-str', { base_url: `http://127.0.0.1:${server.address().port}/v1`, metadata: { access_per_model: 'true', paid: false } }],
        ['gw-dot', { base_url: 'https://openrouter.ai./api/v1', metadata: { paid: false } }]]) {
        const other = await request(h.base, 'POST', '/api/v1/providers', { tok: service, body: {
            key, kind: 'openai', auth_mode: 'none', capabilities: ['chat', 'complete', 'json'], default_model: 'listed',
            provider_access: 'AUTHORIZED_WHOLESALE', ...extra } });
        assert.strictEqual(other.status, 201, other.text);
    }
    for (const [provider, key, extra] of [['gw', 'listed', {}], ['gw', 'proven', { access_evidence: EVIDENCE }], ['gw-str', 'listed', {}], ['gw-dot', 'listed', {}]]) {
        const model = await request(h.base, 'POST', '/api/v1/models', { tok: service, body: {
            provider_key: provider, model_key: key, type: 'chat', status: 'active', context_window: 8192, max_output: 1024,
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

t.test('the routing preview, sharing the compatible run\'s rule, lists only the model with evidence to an app', async () => {
    const preview = async (tok, model) => {
        const r = await request(h.base, 'POST', '/v1/routing/preview', { tok, body: { model, messages: [{ role: 'user', content: 'hello' }] } });
        assert.strictEqual(r.status, 200, r.text);
        return r.body;
    };
    const listed = await preview(app, 'gw/listed');
    assert.deepStrictEqual(listed.candidates, [], `an app's preview listed an unverified gateway model: ${JSON.stringify(listed)}`);
    assert.strictEqual(listed.empty_reason, 'model_not_found', 'as its run answers 404, no requested model is available');
    assert.deepStrictEqual((await preview(app, 'gw/proven')).candidates, [{ provider: 'gw', model: 'proven' }]);
    assert.deepStrictEqual((await preview(service, 'gw/listed')).candidates, [{ provider: 'gw', model: 'listed' }],
        'OpenVibe\'s own service still previews it');
});

t.test('a record marked per model with the string "true" is gated too: an app is not answered', async () => {
    const before = upstream.calls.length;
    const r = await ask(app, 'gw-str/listed');
    assert.notStrictEqual(r.status, 200, `an app was answered by a gateway marked "true": ${r.text}`);
    assert.strictEqual(upstream.calls.length, before, 'the gateway was not called');
    const { called, explain } = await poolAsk({ key: 'gate.gw-str-pin', body: { primary: { provider: 'gw-str', model: 'listed' } } }, { requesterType: 'user' });
    assert.deepStrictEqual(called, [], 'the pool resold it to a person');
    const entry = explain && explain.candidates.find((c) => c.provider === 'gw-str');
    assert.match(String(entry && entry.excluded_reason), /needs its own access evidence/, JSON.stringify(explain));
});

t.test('OpenRouter by its fully qualified name (trailing dot) is gated: an app\'s preview lists nothing, its model list says unavailable', async () => {
    const r = await request(h.base, 'POST', '/v1/routing/preview', { tok: app, body: { model: 'gw-dot/listed', messages: [{ role: 'user', content: 'hello' }] } });
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual(r.body.candidates, [], `an app's preview listed OpenRouter's model with no evidence: ${JSON.stringify(r.body)}`);
    const own = await request(h.base, 'POST', '/v1/routing/preview', { tok: service, body: { model: 'gw-dot/listed', messages: [{ role: 'user', content: 'hello' }] } });
    assert.deepStrictEqual(own.body.candidates, [{ provider: 'gw-dot', model: 'listed' }], 'OpenVibe\'s own service still previews it');
    const p = await h.registry.getProvider('gw-dot');
    const row = await h.registry.getModel('gw-dot', 'listed');
    assert.strictEqual(modelCatalog.entryOf(row, p).availability, 'unavailable');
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

t.test('Live\'s shared key on OpenRouter is a gateway too: its model needs its own evidence', async () => {
    // The owner raises the shared record (its seed has no access) to resale; its seeded model row has no evidence.
    const raised = await request(h.base, 'PATCH', '/api/v1/providers/shared', { tok: service, body: { provider_access: 'AUTHORIZED_WHOLESALE' } });
    assert.strictEqual(raised.status, 200, raised.text);
    const pinned = { key: 'gate.shared-or', body: { primary: { provider: 'shared', model: 'acme/shared-model' } } };
    const refused = await poolAsk(pinned, { requesterType: 'user' });
    assert.deepStrictEqual(refused.called, [], 'a person\'s API call was resold an OpenRouter model with no evidence of its own');
    const entry = refused.explain && refused.explain.candidates.find((c) => c.provider === 'shared');
    assert.match(String(entry && entry.excluded_reason), /needs its own access evidence/, JSON.stringify(refused.explain));
    assert.deepStrictEqual((await poolAsk(pinned, { requesterType: 'service' })).called, ['acme/shared-model'], 'OpenVibe\'s own service still uses it');
    const patched = await request(h.base, 'PATCH', '/api/v1/models/shared/acme%2Fshared-model', { tok: service, body: { metadata: { access_evidence: EVIDENCE } } });
    assert.strictEqual(patched.status, 200, patched.text);
    assert.deepStrictEqual((await poolAsk(pinned, { requesterType: 'user' })).called, ['acme/shared-model'], 'with its evidence a person reaches it');
});

t.test('shutdown', async () => {
    await new Promise((r) => { upstream.server.closeAllConnections?.(); upstream.server.close(() => r()); });
    await h.stop();
});

t.run();
