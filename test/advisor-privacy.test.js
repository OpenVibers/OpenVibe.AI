'use strict';
/**
 * The advisor keeps the run's data policy (audit 12-24). A run made with data_policy 'private' (or the private
 * preset) and advisor: true asks for advice: the advice is chosen only from offers that keep nothing and train on
 * nothing, its own run carries the same preset and its receipt is labelled private. When the route has no such
 * offer, the call is refused with the plain privacy refusal. The offer that keeps prompts is the dearest, so the
 * advisor's "strongest offer" fallback would pick it; its upstream counts its calls and must stay at zero.
 */
const assert = require('assert');
const http = require('http');
const { boot, request, token, suite, ALL, trimProviders } = require('./helpers');

const t = suite('advisor-privacy');
const service = token('exchange', [...ALL]);
const messages = [{ role: 'user', content: 'My private notes: change the failing test.' }];
const upstreams = {};

async function fakeUpstream(name) {
    const state = { calls: 0, url: null };
    const server = http.createServer((req, res) => {
        req.on('data', () => {});
        req.on('end', () => {
            state.calls += 1;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                id: 'chatcmpl-test', object: 'chat.completion', created: 1762400000, model: 'm',
                choices: [{ index: 0, message: { role: 'assistant', content: `${name} says: run the test again with the fixed input.` }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 10, completion_tokens: 9, total_tokens: 19 },
            }));
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    state.url = `http://127.0.0.1:${server.address().port}`;
    state.close = () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); });
    upstreams[name] = state;
}

async function makeProvider(key, dataPolicy, cost) {
    const made = await request(h.base, 'POST', '/api/v1/providers', {
        tok: service,
        body: {
            key, kind: 'openai', base_url: `${upstreams[key].url}/v1`, auth_mode: 'none',
            capabilities: ['chat', 'complete', 'tools', 'json'], default_model: 'm',
            provider_access: 'OWN_DEPLOYMENT', metadata: { data_policy: dataPolicy },
        },
    });
    assert.strictEqual(made.status, 201, made.text);
    const model = await request(h.base, 'POST', '/api/v1/models', {
        tok: service,
        body: {
            provider_key: key, model_key: 'm', type: 'chat', status: 'active', context_window: 32768, max_output: 4096,
            supports: { json: true, tools: true, streaming: true, vision: false },
            cost: { in_per_mtok: cost[0], out_per_mtok: cost[1], cached_per_mtok: cost[0] / 10, source: 'https://example.com/pricing', verified_at: '2026-11-01' },
            metadata: { org: 'acme', model: 'm', tier: 'balanced', listed: true, synced_at: '2026-11-01T00:00:00.000Z' },
        },
    });
    assert.strictEqual(model.status, 201, model.text);
}

async function privateRun(body) {
    const r = await request(h.base, 'POST', '/api/v1/runs?wait=10000', { tok: service, body: { workflow: 'ai.complete', input: { messages }, advisor: true, ...body } });
    assert.strictEqual(r.status, 201, r.text);
    assert.strictEqual(r.body.run.status, 'succeeded', JSON.stringify(r.body.run.error));
    assert.strictEqual(r.body.run.provenance.provider, 'private', 'the private run itself is answered privately');
    return r.body.run;
}

const advise = (id) => request(h.base, 'POST', `/api/v1/runs/${id}/advice`, { tok: service, body: { transcript: messages, question: 'What now?' } });

let h;

t.test('boot: a private offer, and a dearer one that keeps and trains on prompts', async () => {
    h = await boot({ env: { AI_MODEL_CATALOG: '1', AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0', AI_LOCAL_LLM_URL: '', AI_FREE_PROVIDERS: 'private,keeper', AI_FREE_MAX_OUTPUT_PRICE_USD_PER_MTOK: '50' } });
    for (const name of ['private', 'keeper']) await fakeUpstream(name);
    await makeProvider('private', { training: false, retention: 'none', trust: 'first-party' }, [0.5, 1.5]);
    await makeProvider('keeper', { training: true, retention: 'standard' }, [10, 30]);
    // Only these two answer, so the dearest offer on the route is the one that keeps prompts.
    await trimProviders(h, ['private', 'keeper']);
});

t.test('a private run\'s advice comes from the private offer, and its receipt says private', async () => {
    for (const body of [{ data_policy: 'private' }, { options: { preset: { name: 'private' } } }]) {
        const run = await privateRun(body);
        const before = upstreams.keeper.calls;
        const res = await advise(run.id);
        assert.strictEqual(res.status, 201, res.text);
        assert.strictEqual(res.body.model, 'private/m', `the advisor is the private offer, not the dearest one (${JSON.stringify(body)})`);
        assert.strictEqual(upstreams.keeper.calls, before, 'the offer that keeps prompts never saw the transcript');
        const child = await request(h.base, 'GET', `/api/v1/runs/${res.body.advice_run_id}`, { tok: service });
        assert.strictEqual(child.status, 200, child.text);
        assert.strictEqual(child.body.run.provenance.provider, 'private');
        assert.strictEqual(child.body.run.explain.preset.policy.data_policy, 'private', 'the advice run carries the preset');
        const receipt = await request(h.base, 'GET', `/api/v1/receipts/rcpt_${res.body.advice_run_id.replace(/^run_/, '')}`, { tok: service });
        assert.strictEqual(receipt.status, 200, receipt.text);
        assert.strictEqual(receipt.body.receipt.privacy.label, 'private', 'the advice run\'s receipt is labelled private');
    }
});

t.test('naming the offer that keeps prompts is refused for a private run', async () => {
    const run = await privateRun({ data_policy: 'private' });
    const before = upstreams.keeper.calls;
    const res = await request(h.base, 'POST', `/api/v1/runs/${run.id}/advice`, { tok: service, body: { transcript: messages, model: 'keeper/m' } });
    assert.strictEqual(res.status, 422, res.text);
    assert.strictEqual(upstreams.keeper.calls, before);
});

t.test('with no private offer left on the route, advice is the plain privacy refusal', async () => {
    const run = await privateRun({ data_policy: 'private' });
    const off = await request(h.base, 'POST', '/api/v1/providers/private/disable', { tok: service, body: {} });
    assert.strictEqual(off.status, 200, off.text);
    const before = upstreams.keeper.calls;
    const res = await advise(run.id);
    assert.strictEqual(res.status, 503, res.text);
    assert.strictEqual(res.body.code, 'policy.privacy_unavailable');
    assert.match(res.body.detail, /Strict privacy is on/);
    assert.strictEqual(upstreams.keeper.calls, before, 'nothing was sent to the offer that keeps prompts');
    const uses = await h.db.prepare('SELECT COUNT(*)::int n FROM run_advisor_uses WHERE run_id = ?').get(run.id);
    assert.strictEqual(uses.n, 0, 'a refusal is no advisor use');
    // A run without a data policy is not held to one: the same route advises it from the remaining offer.
    const plain = await request(h.base, 'POST', '/api/v1/runs?wait=10000', { tok: service, body: { workflow: 'ai.complete', input: { messages }, advisor: true } });
    assert.strictEqual(plain.status, 201, plain.text);
    const ok = await advise(plain.body.run.id);
    assert.strictEqual(ok.status, 201, ok.text);
    assert.strictEqual(ok.body.model, 'keeper/m');
});

t.test('every rule of the run\'s preset chooses the advisor, not only its data policy', async () => {
    // A third offer that keeps nothing and trains on nothing, but dearer than the run's hard max_price: the
    // private trait lets it through, so the old "dearest offer" pick chose it and the advice run was refused.
    const on = await request(h.base, 'POST', '/api/v1/providers/private/enable', { tok: service, body: {} });
    assert.strictEqual(on.status, 200, on.text);
    await fakeUpstream('vault');
    await makeProvider('vault', { training: false, retention: 'none', trust: 'first-party' }, [10, 30]);
    const capped = { options: { preset: { name: 'capped', policy: { data_policy: 'private', max_price: 5 } } } };
    const run = await privateRun(capped);
    const before = { vault: upstreams.vault.calls, keeper: upstreams.keeper.calls };
    const res = await advise(run.id);
    assert.strictEqual(res.status, 201, res.text);
    assert.strictEqual(res.body.model, 'private/m', 'the advisor is the private offer the max_price allows');
    assert.deepStrictEqual({ vault: upstreams.vault.calls, keeper: upstreams.keeper.calls }, before, 'no offer the preset keeps out was called');
    // Naming the offer over the cap is refused like an offer the route does not have.
    const named = await request(h.base, 'POST', `/api/v1/runs/${run.id}/advice`, { tok: service, body: { transcript: messages, model: 'vault/m' } });
    assert.strictEqual(named.status, 422, named.text);
    assert.strictEqual(named.body.code, 'advisor.model_unavailable');
    // With the only offer under the cap gone, the advice is the preset's own refusal, and nothing is recorded or sent.
    const off = await request(h.base, 'POST', '/api/v1/providers/private/disable', { tok: service, body: {} });
    assert.strictEqual(off.status, 200, off.text);
    const refused = await advise(run.id);
    assert.strictEqual(refused.status, 400, refused.text);
    assert.strictEqual(refused.body.code, 'ai.max_price_exceeded');
    assert.deepStrictEqual({ vault: upstreams.vault.calls, keeper: upstreams.keeper.calls }, before);
    const uses = await h.db.prepare('SELECT COUNT(*)::int n FROM run_advisor_uses WHERE run_id = ?').get(run.id);
    assert.strictEqual(uses.n, 1, 'only the advice that was answered is an advisor use');
});

t.test('shutdown', async () => {
    for (const u of Object.values(upstreams)) await u.close();
    if (h) await h.stop();
});
t.run();
