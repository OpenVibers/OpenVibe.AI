'use strict';

// Exercise the real workflow engine but never a DB, external HTTP, provider or balance.
const assert = require('node:assert/strict');
const { validate } = require('../server/schemas');
const { createEngine } = require('../server/workflows/engine');
const { workflows, templates } = require('../server/workflows/live');
const { KEY, scheduled } = require('./fixtures/viewer-plan-v3');

const wf = { ...workflows.find((item) => item.key === KEY), version: 1 };
const tpl = { ...templates.find((item) => item.key === KEY), version: 1 };
const run = { template_key: KEY, template_version: 1 };
const output = { skip: false, notes: '', lines: [{
    bot: 'goosebot', target: 'ambient', reply_to: null, thread: null, topic: null,
    delay_ms: 800, text: 'it compiled!', reason: 'new speech',
}], threads_close: [] };
const quiet = { skip: true, notes: '', lines: [], threads_close: [] };
const resumed = { ok: true, resume: true, stepKind: 'llm', provider: 'fixture-batch', model: 'fixture-model',
    output: { text: JSON.stringify(output) }, usage: { input: 1, output: 1 }, cost: 0 };

(async () => {
    let routed = 0, sent = 0;
    const engine = createEngine({
        registry: {
            async getTemplate(key, version) {
                assert.equal(key, KEY);
                assert.equal(version, 1);
                return tpl;
            },
            async resolveRoute(key) {
                assert.equal(key, 'background.director');
                routed++;
                return { key, version: 1 };
            },
        },
        pool: {
            async execute(route, operation, request) {
                assert.equal(route.key, 'background.director');
                assert.equal(operation, 'generate');
                assert.match(request.messages[0].content, /"moment":/);
                sent++;
                return { result: { json: output }, usage: { input: 1, output: 1 }, cost: 0,
                    provider: 'fixture-live', model: 'fixture-model', synthetic: true };
            },
        },
    });
    const matrix = [];
    for (const mode of ['normal', 'economy', 'replies_only', 'streamer_only']) {
        const input = { ...scheduled, volatile: { ...scheduled.volatile, budget: { ...scheduled.volatile.budget, mode } } };
        assert.ok(input.max_lines > 0 && input.volatile.moment);
        assert.equal(validate(wf.input_schema, input).valid, true, mode);
        const routesBefore = routed, sentBefore = sent;
        const direct = await engine.execute(wf, run, input, {});
        const candidate = await engine.prepareBatch(wf, run, input);
        if (candidate) assert.match(candidate.prompt, new RegExp('"mode":"' + mode + '"'));
        const back = await engine.execute(wf, run, input, { batchAnswer: resumed });
        assert.equal(sent - sentBefore, direct.provider ? 1 : 0, mode + ': no repeat submission on resume');
        assert.equal(direct.cost, 0);
        assert.equal(back.cost, 0);
        assert.deepEqual(direct.output, direct.provider ? output : quiet);
        assert.deepEqual(back.output, back.provider ? output : quiet);
        if (!direct.provider) assert.deepEqual([direct.usage.input, direct.usage.output, back.usage.input, back.usage.output], [0, 0, 0, 0]);
        matrix.push([mode, direct.provider, candidate?.route.key ?? null, back.provider, routed - routesBefore]);
    }
    // A null candidate leaves runs' batch admission with nothing to offer, price, or enqueue.
    assert.deepEqual(matrix, [
        ['normal', 'fixture-live', 'background.director', 'fixture-batch', 3],
        ['economy', 'fixture-live', 'background.director', 'fixture-batch', 3],
        ['replies_only', null, null, null, 0],
        ['streamer_only', null, null, null, 0],
    ]);
    console.log('viewer-plan-v3-modes: normal/economy run, restricted modes stay quiet before routing (direct, batch admission, batch resume)');
})().catch((error) => { console.error(error); process.exitCode = 1; });
