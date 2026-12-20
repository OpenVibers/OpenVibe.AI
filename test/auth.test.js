'use strict';
// Service-token auth and capability denial: no token, a bad signature, the wrong audience and an
// expired token are 401; a token without the capability is 403 capability.denied; family grants
// (ai.*) work; namespace-limited tokens cannot run other products' workflows; admin routes need the
// manage capabilities; provider responses never contain a secret value; runs are private to the
// requester.

const assert = require('assert');
const crypto = require('crypto');
const { boot, request, token, suite, seamServer, ALL } = require('./helpers');

const t = suite('auth');
let h;
const SECRET = 'sk-test-THIS-MUST-NEVER-BE-RETURNED-0123456789';
const body = { workflow: 'ai.generate', input: { prompt: 'hi' } };

t.test('boot with a secret in the environment', async () => {
    h = await boot({ env: { AI_API_KEY: SECRET, AI_PROVIDER: 'openai', AI_BASE_URL: 'http://127.0.0.1:1/v1', AI_STUB_FALLBACK: 'true' } });
});

t.test('missing, forged, wrong-audience and expired tokens are 401', async () => {
    let r = await request(h.base, 'POST', '/api/v1/runs', { body });
    assert.strictEqual(r.status, 401);
    assert.strictEqual(r.body.code, 'token.missing');
    assert.match(r.headers.get('content-type'), /application\/problem\+json/);
    const forgedKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    r = await request(h.base, 'POST', '/api/v1/runs', { tok: token('live', ALL, { key: forgedKey }), body });
    assert.strictEqual(r.body.code, 'token.bad_signature');
    r = await request(h.base, 'POST', '/api/v1/runs', { tok: token('live', ALL, { aud: 'openvibe.events' }), body });
    assert.strictEqual(r.status, 401);
    assert.strictEqual(r.body.code, 'token.wrong_audience');
    r = await request(h.base, 'POST', '/api/v1/runs', { tok: token('live', ALL, { exp: Math.floor(Date.now() / 1000) - 3600 }), body });
    assert.strictEqual(r.body.code, 'token.expired');
});

t.test('a token without the capability is 403 capability.denied', async () => {
    const readOnly = token('live', ['ai.run.read']);
    let r = await request(h.base, 'POST', '/api/v1/runs', { tok: readOnly, body });
    assert.strictEqual(r.status, 403);
    assert.strictEqual(r.body.code, 'capability.denied');
    r = await request(h.base, 'POST', '/api/v1/summarize', { tok: token('live', ['events.event.publish']), body: { text: 'x' } });
    assert.strictEqual(r.status, 403);
    const runner = token('live', ['ai.run.create']);
    for (const [m, p] of [['GET', '/api/v1/providers'], ['POST', '/api/v1/providers'], ['POST', '/api/v1/templates/ai.generate/versions'], ['GET', '/api/v1/usage'], ['GET', '/api/v1/audit'], ['POST', '/api/v1/quotas'], ['DELETE', '/api/v1/cache'], ['GET', '/internal/config'], ['POST', '/internal/config/ai.exchange']]) {
        const x = await request(h.base, m, p, { tok: runner, body: m === 'GET' || m === 'DELETE' ? undefined : {} });
        assert.strictEqual(x.status, 403, `${m} ${p}`);
    }
    const wf = await request(h.base, 'GET', '/api/v1/workflows', { tok: runner });
    assert.strictEqual(wf.status, 200, 'callers can discover workflow schemas');
});

t.test('family grants (ai.*) and exact grants both work', async () => {
    // ?wait= returns as soon as the run is done; 20 s only matters on a loaded machine (the forge's shared node).
    assert.strictEqual((await request(h.base, 'POST', '/api/v1/runs?wait=20000', { tok: token('live', ['ai.*']), body })).status, 201);
    assert.strictEqual((await request(h.base, 'POST', '/api/v1/runs?wait=20000', { tok: token('live', ['ai.run.create']), body })).status, 201);
    assert.strictEqual((await request(h.base, 'POST', '/api/v1/runs', { tok: token('live', ['ai.run.*x']), body })).status, 403);
});

t.test('a namespace-limited token may only run workflows in its namespaces', async () => {
    const liveOnly = token('live', ['ai.run.create'], { ns: ['live.*'] });
    assert.strictEqual((await request(h.base, 'POST', '/api/v1/runs?wait=3000', { tok: liveOnly, body: { workflow: 'live.translate', input: { text: 'bonjour tout le monde', from: 'fr', to: 'en' } } })).status, 201);
    const r = await request(h.base, 'POST', '/api/v1/runs', { tok: liveOnly, body: { workflow: 'wiki.generate_page', input: { title: 'x', sources: [{ source_type: 'web.page' }] } } });
    assert.strictEqual(r.status, 403);
    assert.strictEqual(r.body.code, 'capability.namespace_denied');
});

t.test('publishing.review_cited: Blog, Wiki and News can complete and read back a cited review; Live cannot', async () => {
    // A 201 can also be a failed run. Use a local model with a known decision and no synthetic fallback.
    const review = { decision: 'rejected', problems: [{ text: 'The source says two, not three.', citations: [0] }], note: 'Check the count.', citations: [0], gaps: [] };
    const model = await seamServer(() => ({
        choices: [{ message: { role: 'assistant', content: JSON.stringify(review) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 30 },
    }));
    let service;
    try {
        service = await boot({ env: { AI_PROVIDER: 'openai', AI_MODEL: 'gpt-4o-mini', AI_BASE_URL: `${model.url}/v1`, AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0' } });
        const run = (svc, ns, site, caps = ['ai.run.create']) => request(service.base, 'POST', '/api/v1/runs?wait=20000', {
            tok: token(svc, caps, { ns }),
            body: { workflow: 'publishing.review_cited', input: {
                site, kind: 'digest', title: 'Count', paragraphs: [{ text: 'Three items.', citations: [0] }],
                sources: [{ source_type: 'sources.item', title: 'Count', content: 'Two items.' }, { source_type: 'sources.item', title: 'Other', content: 'Another story.' }],
            } },
        });
        for (const [svc, ns, site] of [['blog', ['blog.*'], 'OpenVibe.Blog'], ['wiki', ['wiki.*', 'content.*'], 'OpenVibe.Wiki'], ['news', ['news.*'], 'OpenVibe.News']]) {
            const created = await run(svc, ns, site);
            assert.strictEqual(created.status, 201, `${svc}: ${created.text.slice(0, 300)}`);
            const { run: result } = created.body;
            assert.strictEqual(result.status, 'succeeded', `${svc}: ${JSON.stringify(result.error)}`);
            assert.deepStrictEqual(result.output, review);
            const saved = await request(service.base, 'GET', `/api/v1/runs/${result.id}`, { tok: token(svc, ['ai.run.read'], { ns }) });
            assert.strictEqual(saved.status, 200);
            assert.strictEqual(saved.body.run.workflow.key, 'publishing.review_cited');
            assert.deepStrictEqual(saved.body.run.output, review);
            assert.deepStrictEqual(saved.body.run.grounding.cited, [0]);
            assert.deepStrictEqual(saved.body.citations.map(c => [c.ordinal, c.title, c.provenance.cited]), [[0, 'Count', true], [1, 'Other', false]]);
        }
        assert.strictEqual(model.calls, 3, 'one model call per publication');
        const live = await run('live', ['live.*'], 'OpenVibe.Blog');
        assert.deepStrictEqual([live.status, live.body.code], [403, 'capability.namespace_denied'], 'claiming to be Blog in the input grants nothing');
        const readOnly = await run('blog', ['blog.*'], 'OpenVibe.Blog', ['ai.run.read']);
        assert.deepStrictEqual([readOnly.status, readOnly.body.code], [403, 'capability.denied'], 'the owner still needs ai.run.create');
        assert.strictEqual(model.calls, 3, 'denied requests never reach the model');
    } finally {
        await model.close();
        if (service) await service.stop();
    }
});

t.test('namespaces fail closed: a token without ns runs nothing (C-22/C-23 retired)', async () => {
    const run = async (tok, workflow, input) => await request(h.base, 'POST', '/api/v1/runs', { tok, body: { workflow, input } });
    const denied = (r, what) => { assert.strictEqual(r.status, 403, what); assert.strictEqual(r.body.code, 'capability.namespace_denied', what); };
    // No ns claim, or an empty one: nothing, not even the service's own namespace.
    denied(await run(token('games', ['ai.run.create'], { ns: null }), 'games.generate_lore', {}), 'svc:games without ns -> games.*');
    denied(await run(token('games', ['ai.run.create'], { ns: [] }), 'wiki.generate_page', { title: 'x', sources: [{ source_type: 'web.page' }] }), 'svc:games with ns [] -> wiki.*');
    const bare = token('live', ['ai.run.create'], { ns: null });
    denied(await run(bare, 'live.translate', { text: 'bonjour tout le monde', from: 'fr', to: 'en' }), 'svc:live without ns -> live.*');
    denied(await run(bare, 'network.site_copy', { sites: [], links: [] }), 'svc:live without ns -> network.site_copy');
    // Live's Network grant names its namespaces: live.*, network.site_copy and media.analyze, nothing else.
    const live = token('live', ['ai.run.create'], { ns: ['live.*', 'network.site_copy', 'media.analyze'] });
    assert.strictEqual((await request(h.base, 'POST', '/api/v1/runs?wait=3000', { tok: live, body: { workflow: 'live.translate', input: { text: 'bonjour tout le monde', from: 'fr', to: 'en' } } })).status, 201);
    assert.notStrictEqual((await run(live, 'network.site_copy', { sites: [], links: [] })).status, 403, 'svc:live -> network.site_copy');
    // A signed-out visitor's question (network-guest.js) is Network's to run: its own token (ns network.*), not Live's.
    denied(await run(live, 'network.guest_answer', { question: 'hi' }), 'svc:live -> network.guest_answer');
    const networkSvc = token('network', ['ai.run.create'], { ns: ['network.*'] });
    assert.notStrictEqual((await run(networkSvc, 'network.guest_answer', { question: 'How do I go live?', site: 'live' })).status, 403, 'svc:network -> network.guest_answer');
    denied(await run(live, 'ai.generate', { prompt: 'hi' }), 'svc:live -> ai.generate');
    denied(await run(live, 'network.other', {}), 'svc:live -> network.other');
    denied(await request(h.base, 'POST', '/api/v1/generate', { tok: live, body: { prompt: 'hi' } }), 'direct operations are ai.* runs');
    // A developer app token is refused on every first-party route whatever ids it carries: POST /api/v1/runs
    // is not one of ai.app.run's routes (the app routes are tested in app-access.test.js).
    const app = token('x', ['ai.run.create'], { ns: null, sub: 'app:app_01HZZZZZZZZZZZZZZZZZZZZZZZ', actorType: 'app', extra: { project_id: 'prj_01HZZZZZZZZZZZZZZZZZZZZZZZ', env: 'production' } });
    const appRuns = await run(app, 'ai.generate', { prompt: 'hi' });
    assert.strictEqual(appRuns.status, 403, 'app token on POST /api/v1/runs');
    assert.strictEqual(appRuns.body.code, 'capability.denied', 'app tokens are never first-party callers');
    const network = token('network', ['ai.run.create'], { ns: ['network.*'] });
    denied(await run(network, 'live.translate', { text: 'hola', from: 'es', to: 'en' }), 'svc:network ns network.* -> live.*');
    // The retired settings do nothing any more.
    const { load } = require('../server/config');
    const { namespaceAllowed } = require('../server/auth');
    assert.strictEqual(load({ AI_NS_REQUIRED: 'false', AI_NS_FALLBACK: 'games=ai.*' }).namespaces, undefined);
    assert.strictEqual(namespaceAllowed({ sub: 'svc:games', ns: [] }, 'ai.generate'), false);
    assert.strictEqual(namespaceAllowed(null, 'ai.generate'), false);
});

t.test('provider responses never contain a secret value', async () => {
    const admin = token('ops', ALL);
    const list = await request(h.base, 'GET', '/api/v1/providers', { tok: admin });
    assert.ok(!list.text.includes(SECRET), 'secret leaked in provider list');
    const shared = list.body.providers.find(p => p.key === 'shared');
    assert.strictEqual(shared.secret_ref, 'env:AI_API_KEY');
    assert.strictEqual(shared.credentials, 'configured');
    const one = await request(h.base, 'GET', '/api/v1/providers/shared', { tok: admin });
    assert.ok(!one.text.includes(SECRET));
    const bad = await request(h.base, 'POST', '/api/v1/providers', { tok: admin, body: { key: 'x', kind: 'openai', api_key: 'sk-raw' } });
    assert.strictEqual(bad.status, 422, 'raw secrets are refused');
    const bad2 = await request(h.base, 'POST', '/api/v1/providers', { tok: admin, body: { key: 'x', kind: 'openai', secret_ref: 'sk-raw-value' } });
    assert.strictEqual(bad2.status, 422, 'secret_ref must be a reference');
    const status = await request(h.base, 'GET', '/api/v1/status', { tok: admin });
    assert.ok(!status.text.includes(SECRET));
    const reqs = await request(h.base, 'GET', '/api/v1/requests?debug=1', { tok: admin });
    assert.ok(!reqs.text.includes(SECRET));
    const audit = await request(h.base, 'GET', '/api/v1/audit?limit=500', { tok: admin });
    assert.ok(!audit.text.includes(SECRET));
});

t.test("one service cannot read, cancel or retry another service's run", async () => {
    const mine = await request(h.base, 'POST', '/api/v1/runs?wait=3000', { tok: token('live', ALL), body });
    const id = mine.body.run.id;
    const other = token('games', ['ai.run.create', 'ai.run.read']);
    assert.strictEqual((await request(h.base, 'GET', `/api/v1/runs/${id}`, { tok: other })).status, 404);
    assert.strictEqual((await request(h.base, 'POST', `/api/v1/runs/${id}/retry`, { tok: other })).status, 404);
    const list = await request(h.base, 'GET', '/api/v1/runs', { tok: other });
    assert.ok(!list.body.runs.some(r => r.id === id));
    assert.strictEqual((await request(h.base, 'GET', `/api/v1/runs/${id}`, { tok: token('ops', ['ai.usage.read']) })).status, 200, 'usage readers can inspect');
});

t.test('health is public and says nothing secret', async () => {
    const r = await request(h.base, 'GET', '/api/health');
    assert.strictEqual(r.status, 200);
    const ready = await request(h.base, 'GET', '/api/ready');
    assert.strictEqual(ready.status, 200);
    assert.ok(!ready.text.includes(SECRET));
});

t.test('shutdown', async () => { await h.stop(); });

t.run();
