'use strict';
// Actual API routes and native Gemini request serialization. The provider,
// catalog and service data are inert; unexpected fetches are denied.
const assert = require('node:assert/strict');
const { boot, request, token, ALL, suite } = require('./helpers');
const { llmOutputLimit } = require('../server/workflows/engine');
const { createChoices } = require('../server/choices');
const t = suite('task category effort and replay');
const model = 'gemini-3-flash-fixture';
const provider = 'fixture-effort-gemini';
const choice = { model: 'google/' + model, source: 'openvibe' };
const tok = token('style-test', ALL);
const subject = 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const owner = token('owner', [], { actorType: 'user', sub: subject, extra: { subject_id: subject, role: 'owner' } });
const calls = [];
let h;
const api = (body) => request(h.base, 'POST', '/api/v1/runs?wait=15000', { tok, body });
const setWriting = (quality) => request(h.base, 'PUT', '/api/v1/admin/category-defaults', {
    tok: owner, headers: { 'Sec-Fetch-Site': 'same-origin' }, body: { defaults: { writing: { model: choice.model, quality } } },
});
async function recorded(id) {
    const row = await h.db.prepare('SELECT options FROM runs WHERE id = ?').get(id);
    return JSON.parse(row.options).effort_policy;
}
function assertCode(result, status, code) {
    assert.equal(result.status, status, result.text);
    if (code) assert.equal(result.body.code, code, result.text);
}
function geminiSize(start, thinking, output) {
    assert.equal(calls.length, start + 1, 'one inert provider payload');
    assert.equal(calls[start].thinkingConfig.thinkingLevel, thinking);
    assert.equal(calls[start].maxOutputTokens, output);
}

t.test('boot only an in-process fake Gemini transport', async () => {
    h = await boot({ env: { AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0' },
        fetchImpl: async (url, args) => {
            const u = new URL(String(url));
            if (u.hostname !== 'effort.fixture.invalid') return new Response('{}', { status: 404 });
            assert.equal(u.pathname, '/v1beta/models/' + model + ':generateContent');
            const body = JSON.parse(args.body);
            calls.push(body.generationConfig);
            const json = { title: 'Fixture draft', dek: 'Fixture', body_markdown: 'A short fictional draft.', tags: [], citations: [], gaps: [] };
            return Response.json({
                candidates: [{ content: { parts: [{ text: body.generationConfig.responseMimeType === 'application/json' ? JSON.stringify(json) : 'A synthetic answer.' }] }, finishReason: 'STOP' }],
                usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3, thoughtsTokenCount: 1 }, modelVersion: model,
            });
        },
    });
    await h.registry.upsertProvider({ key: provider, kind: 'openai', provider_access: 'AUTHORIZED_WHOLESALE', base_url: 'https://effort.fixture.invalid/v1beta', auth_mode: 'none', default_model: model,
        capabilities: ['chat', 'generate', 'json'] });
    // Exercise the supported native transport with a local fixture row; the
    // administrative provider API does not offer native Gemini registration.
    await h.db.prepare("UPDATE providers SET kind = 'gemini' WHERE key = ?").run(provider);
    await h.registry.upsertModel({ provider_key: provider, model_key: model, type: 'chat', supports: { json: true }, metadata: { id: choice.model } });
});

t.test('implicit Max and 16k output belong only to the two Blog drafts', async () => {
    const store = createChoices({ db: h.db, registry: h.registry });
    const output = (wf, input, prepared, quality, effort = 'max') =>
        llmOutputLimit(wf, input, prepared, { max_tokens: wf === 'blog.changelog.tag' ? 2200 : 800 }, {},
            { effortPolicy: { effort_resolved: effort }, taskChoice: { quality } });
    for (const [name, wf] of [['blog.draft_post', 'blog.draft_post'], ['blog.devblog.write', 'content.devblog'], ['content.devblog', 'content.devblog']]) {
        const plan = await store.resolve(name);
        assert.equal(plan.quality, 'max', name);
        assert.equal(output(wf, {}, {}, plan.quality), 16000, name);
        assert.equal(output(wf, { max_tokens: 64 }, { max_tokens: 500 }, plan.quality), 64, name);
        assert.equal(output(wf, {}, { max_tokens: 500 }, plan.quality), 500, name);
        assert.equal(output(wf, {}, {}, plan.quality, 'low'), 800, name);
    }
    const classifier = await store.resolve('blog.changelog.tag');
    assert.equal(classifier.max_cost_usd, 0.1);
    assert.equal(output('blog.changelog.tag', {}, {}, 'max'), 2200);
    assert.equal(output('ai.generate', { max_tokens: 64 }, {}, 'max'), 64);
    assert.equal(output('ai.generate', {}, {}, 'max'), 800);
    const start = calls.length;
    const actual = await api({ task: 'blog.draft_post', input: { topic: 'Fixture topic' }, choice, options: { cache: false } });
    assertCode(actual, 201);
    assert.equal(actual.body.run.status, 'succeeded', actual.text);
    geminiSize(start, 'HIGH', 16000 + 8192);
    const board = await request(h.base, 'GET', '/api/v1/task-categories');
    assert.equal(board.body.categories.find((x) => x.category === 'writing').quality, null, 'do not advertise a whole-category built-in Max');
});

t.test('Wiki keeps native reasoning and output caps unless the caller or owner opts in', async () => {
    const matrix = [
        [64, undefined, 'MEDIUM', 4096],
        [undefined, undefined, 'MEDIUM', 4096],
        [64, 'low', 'LOW', 1024],
        [undefined, 'max', 'HIGH', 8192],
    ];
    for (const [cap, effort, level, thinking] of matrix) {
        const start = calls.length;
        const result = await api({ task: 'wiki.article.write', input: { prompt: 'Fixture Wiki', ...(cap ? { max_tokens: cap } : {}) },
            ...(effort ? { effort } : {}), choice, options: { cache: false } });
        assertCode(result, 201);
        assert.equal(result.body.run.status, 'succeeded', result.text);
        geminiSize(start, level, (cap || 800) + thinking);
    }
    // A Blog-labelled task running a different workflow must not enlarge it.
    const start = calls.length;
    assertCode(await api({ task: 'blog.draft_post', workflow: 'ai.generate', input: { prompt: 'Fixture workflow override' }, choice, options: { cache: false } }), 201);
    geminiSize(start, 'MEDIUM', 800 + 4096);
});

t.test('a real category change affects new work, never an unchanged idempotency key', async () => {
    assertCode(await setWriting('low'), 200);
    const payload = { task: 'wiki.article.write', input: { prompt: 'Fixture repeated article', max_tokens: 64 },
        idempotency_key: 'wiki-category-replay-test', choice, options: { cache: false } };
    const explicitPayload = { ...payload, idempotency_key: 'wiki-explicit-replay-test', effort: 'high' };
    const { choice: _, ...unpinned } = payload;
    const pinPayload = { ...unpinned, idempotency_key: 'wiki-pin-replay-test', route: { provider, model } };
    const first = await api(payload);
    const explicit = await api(explicitPayload);
    const pinned = await api(pinPayload);
    for (const result of [first, explicit, pinned]) assertCode(result, 201);
    assert.equal((await recorded(first.body.run.id)).effort_resolved, 'low');
    assert.equal((await recorded(explicit.body.run.id)).effort_resolved, 'high');
    const sent = calls.length;
    assertCode(await setWriting('max'), 200);
    for (const [body, original] of [[payload, first], [explicitPayload, explicit], [pinPayload, pinned]]) {
        const repeat = await api(body);
        assertCode(repeat, 200);
        assert.equal(repeat.body.replayed, true);
        assert.equal(repeat.body.run.id, original.body.run.id);
    }
    assert.equal((await recorded(first.body.run.id)).effort_resolved, 'low');
    for (const changed of [
        { ...payload, input: { ...payload.input, prompt: 'Different fixture' } },
        { ...payload, effort: 'high' },
        { ...explicitPayload, effort: 'low' },
        { ...unpinned, route: { provider, model } },
        { ...pinPayload, route: { provider, model: 'another-model' } },
        { ...payload, choice: { model: 'openvibe/auto', source: 'openvibe' } },
    ]) assertCode(await api(changed), 409, 'idempotency.conflict');
    assert.equal(calls.length, sent, 'all six conflicts and three replays dispatch nothing');
    const next = await api({ ...payload, idempotency_key: 'wiki-category-new-request' });
    assertCode(next, 201);
    geminiSize(sent, 'HIGH', 64 + 8192);
});

t.test('workflow rollout keeps the original identity and schema for an unchanged replay', async () => {
    const firstWorkflow = await h.registry.activeWorkflow('ai.generate');
    const payload = { workflow: 'ai.generate', input: { prompt: 'Fixture before a workflow rollout' }, choice,
        idempotency_key: 'workflow-rollout-replay-test', options: { cache: false } };
    const first = await api(payload);
    assertCode(first, 201);
    const sent = calls.length;
    const next = await h.registry.createWorkflowVersion(firstWorkflow.key, {
        metadata: { ...firstWorkflow.metadata, effort: 'low' },
        input_schema: { ...firstWorkflow.input_schema, required: [...(firstWorkflow.input_schema.required || []), 'temperature'] },
    });
    assert.notEqual(next.version, firstWorkflow.version);
    const repeat = await api(payload);
    assertCode(repeat, 200);
    assert.equal(repeat.body.run.id, first.body.run.id);
    assertCode(await api({ ...payload, version: next.version }), 409, 'idempotency.conflict');
    assertCode(await api({ ...payload, idempotency_key: 'new-key-requires-current-schema' }), 422);
    assert.equal(calls.length, sent);
});

t.test('finish', async () => { if (h) await h.stop(); });
t.run();
