'use strict';
// This test sends a generated 2x2 PNG only to the service's local test server and fake providers.
const assert = require('node:assert/strict');
const { boot, request, token, seamServer, ALL, closeSharedDatabase } = require('./helpers');
const { POSTPROCESS } = require('../server/workflows/hooks');
const { createHttpSeamProvider } = require('../server/providers/http');

const KEY = 'live.stream.describe_frame';
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP4z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==';
const live = token('live', ALL);
const l = 'full-length-texture-'.repeat(8) + 'Z';
const tags = ['one', 'two', 'three', 'four', 'five', 'six', l, '  Punctuation: intact!  ', 'one'];
const description = 'Synthetic frame observation.';
const json = (data) => JSON.stringify({ description, worthy: true, title: 'Synthetic title', ...data });
const fixtures = [
    { name: 'full long and extra tags', text: json({ tags }), status: 'valid', scene: tags, legacy: tags.slice(0, 6) },
    { name: 'explicit empty', text: json({ tags: [] }), status: 'valid', scene: [], legacy: [] },
    { name: 'complete markdown JSON', text: '```json\n' + json({ tags: [l] }) + '\n```', status: 'valid', scene: [l], legacy: [l] },
    { name: 'omitted', text: json({}), status: 'missing', scene: null, legacy: [] },
    { name: 'null', text: json({ tags: null }), status: 'malformed', scene: null, legacy: [] },
    { name: 'wrong container', text: json({ tags: '[]' }), status: 'malformed', scene: null, legacy: [] },
    { name: 'mixed types not coerced into scene tags', text: json({ tags: ['a', 7, true, null, {}, [], 'last'] }),
        status: 'malformed', scene: null, legacy: ['a', '7', 'true', 'null', '[object Object]', ''] },
    { name: 'blank member', text: json({ tags: ['a', ' \n ', 'z'] }), status: 'malformed', scene: null, legacy: ['a', ' \n ', 'z'] },
    { name: 'control-only member', text: json({ tags: ['a', '\x00', 'z'] }), status: 'malformed', scene: null, legacy: ['a', '\x00', 'z'] },
    { name: 'legacy tag repair does not certify scene tags', text: '{"description":"Synthetic frame observation.","tags":["first",],"worthy":true,"title":"Synthetic title"}',
        status: 'malformed', scene: null, legacy: ['first'] },
    { name: 'cut before closing array', text: '{"description":"Synthetic frame observation.","tags":["first","half',
        status: 'truncated', scene: null, legacy: ['first', 'half'] },
    { name: 'duplicate top-level tags is not genuine empty', text: '{"description":"Synthetic frame observation.","tags":["first"],"t\\u0061gs":[]}',
        status: 'malformed', scene: null, legacy: [] },
    { name: 'nested tags is not a top-level declaration', text: json({ tags: ['outer'], other: { tags: [] } }),
        status: 'valid', scene: ['outer'], legacy: ['outer'] },
    { name: 'provider stopped mid-array', text: '{"description":"Synthetic frame observation.","tags":["first","half', finish: 'max_tokens',
        status: 'truncated', scene: null, legacy: ['first', 'half'] },
    { name: 'provider stopped despite tidy JSON', text: json({ tags: [] }), finish: 'length', status: 'truncated', scene: null, legacy: [] },
];

function assertOutput(output, fixture) {
    const { name, status, scene, legacy } = fixture;
    assert.equal(output.description, description, name);
    assert.equal(output.scene_tags_status, status, name);
    assert.deepEqual(output.scene_tags, scene, name);
    assert.equal(JSON.stringify(output.tags), JSON.stringify(legacy), name + ' retains legacy bytes');
}

async function run() {
    for (const f of fixtures) assertOutput(POSTPROCESS[KEY]({ text: f.text, finishReason: f.finish }), f);
    assert.equal(POSTPROCESS[KEY]({ text: '' }), null, 'no usable output still fails normally');

    let next;
    let mode;
    const upstream = await seamServer((req, http) => {
        assert.equal(http.method, 'POST');
        assert.equal(req.model, 'scene-test-model');
        assert.ok(JSON.stringify(req).includes('data:image/') || JSON.stringify(req).includes('base64'), 'inert image reached the real provider adapter');
        const text = next.text;
        const cut = Boolean(next.finish);
        const usage = { prompt_tokens: 11, completion_tokens: 21, input_tokens: 11, output_tokens: 21 };
        if (mode === 'anthropic') {
            assert.match(http.url, /\/messages$/);
            return { status: 200, body: { type: 'message', model: req.model, content: [{ type: 'text', text }], stop_reason: cut ? 'max_tokens' : 'end_turn', usage } };
        }
        if (mode === 'responses') {
            assert.match(http.url, /\/responses$/);
            return { status: 200, body: { status: cut ? 'incomplete' : 'completed', model: req.model,
                ...(cut ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
                output: [{ type: 'message', content: [{ type: 'output_text', text }] }], usage } };
        }
        if (mode === 'http') {
            // The local HTTP seam: a reason under either name, or none at all from an older server.
            assert.equal(http.url, '/v1');
            const reason = next.legacySeam ? {} : next.finish === 'max_tokens' ? { stop_reason: next.finish } : { finish_reason: next.finish || 'stop' };
            return { text, ...(next.noModel ? {} : { model: req.model }), usage: { input: 11, output: 21 }, ...reason };
        }
        assert.match(http.url, /\/chat\/completions$/);
        return { status: 200, body: { model: req.model, choices: [{ message: { role: 'assistant', content: text }, finish_reason: cut ? 'length' : 'stop' }], usage } };
    });
    let h;
    try {
        h = await boot();
        // A real existing registry row is closed and lacks the new properties. Active/admin-pinned
        // definitions must still run, not silently go red according to the old output schema.
        const active = await h.registry.activeWorkflow(KEY);
        const oldSchema = structuredClone(active.output_schema);
        delete oldSchema.properties.scene_tags;
        delete oldSchema.properties.scene_tags_status;
        await h.db.prepare('UPDATE workflows SET output_schema = ? WHERE key = ? AND version = ?')
            .run(JSON.stringify(oldSchema), KEY, active.version);
        const refreshed = await h.registry.activeWorkflow(KEY);
        assert.equal(refreshed.output_schema.additionalProperties, false);
        assert.deepEqual(refreshed.output_schema.properties.tags, oldSchema.properties.tags);
        assert.deepEqual(refreshed.output_schema.properties.scene_tags.type, ['array', 'null']);
        assert.ok(!(await h.registry.activeWorkflow('live.stream.summarize')).output_schema.properties.scene_tags);

        async function classify(f) {
            next = f;
            const result = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: live, body: {
                workflow: KEY, input: { image: { data_url: PNG } }, options: { cache: false },
            } });
            assert.equal(result.status, 201, result.text);
            assert.equal(result.body.run.status, 'succeeded', result.text);
            assert.equal(result.body.run.provenance.provider, 'scene-test-' + mode, result.text);
            assertOutput(result.body.run.output, f);
            const polled = await request(h.base, 'GET', '/api/v1/runs/' + result.body.run.id, { tok: live });
            assert.equal(polled.status, 200, polled.text);
            assert.deepEqual(polled.body.run.output, result.body.run.output, 'persisted form still includes scene provenance');
        }
        // An HTTP seam server older than the reason field: the adapter's result keeps its old shape,
        // plus the model name the server reported, and nothing more when it reports none.
        mode = 'http';
        next = { text: fixtures[0].text, legacySeam: true };
        const seam = createHttpSeamProvider({ key: 'scene-seam', base_url: upstream.url + '/v1' });
        const legacyReply = await seam.generate({ model: 'scene-test-model', image: { mediaType: 'image/png', base64: PNG.split(',')[1] } });
        assert.deepEqual(Object.keys(legacyReply).sort(), ['json', 'model', 'reportedModel', 'synthetic', 'text', 'usage', 'vectors']);
        assert.equal(legacyReply.reportedModel, 'scene-test-model');
        next = { text: fixtures[0].text, legacySeam: true, noModel: true };
        const unnamedReply = await seam.generate({ model: 'scene-test-model', image: { mediaType: 'image/png', base64: PNG.split(',')[1] } });
        assert.deepEqual(Object.keys(unnamedReply).sort(), ['json', 'model', 'synthetic', 'text', 'usage', 'vectors']);
        assert.equal(unnamedReply.model, 'scene-test-model', 'the fallback name stays for accounting');
        next = { text: fixtures[0].text, finish: 'length' };
        assert.equal((await seam.generate({ model: 'scene-test-model', image: { mediaType: 'image/png', base64: 'x' } })).finishReason, 'length');

        const byName = (name) => fixtures.find((f) => f.name === name);
        const seamCases = [
            byName('full long and extra tags'), { ...byName('full long and extra tags'), legacySeam: true }, byName('explicit empty'),
            byName('omitted'), byName('wrong container'), byName('legacy tag repair does not certify scene tags'),
            byName('provider stopped despite tidy JSON'), byName('provider stopped mid-array'),
        ];
        for (mode of ['openai', 'anthropic', 'responses', 'http']) {
            const provider = 'scene-test-' + mode;
            const created = await request(h.base, 'POST', '/api/v1/providers', { tok: live, body: {
                key: provider, kind: mode, base_url: upstream.url + '/v1', auth_mode: 'none', capabilities: ['chat', 'generate', 'vision'],
            } });
            assert.ok([200, 201].includes(created.status), created.text);
            await h.registry.upsertModel({ provider_key: provider, model_key: 'scene-test-model', type: 'vision' });
            const route = await request(h.base, 'POST', '/api/v1/routes/background.vision/versions', { tok: live, body: {
                primary: { provider, model: 'scene-test-model' }, fallbacks: [],
            } });
            assert.equal(route.status, 201, route.text);
            const cases = mode === 'openai' ? fixtures : mode === 'http' ? seamCases : [fixtures[0], fixtures.at(-1)];
            const before = upstream.calls;
            for (const f of cases) await classify(f);
            assert.equal(upstream.calls - before, cases.length, 'exactly one fake provider call per run');
        }
    } finally {
        if (h) await h.stop();
        await upstream.close();
        await closeSharedDatabase();
    }
    console.log('scene tags: strict full/unknown provenance through actual workflow, stored schema and runs HTTP');
}

run().catch((err) => { console.error(err); process.exitCode = 1; });
