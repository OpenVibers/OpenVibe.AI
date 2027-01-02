'use strict';
// The model-class decision used by waiting jobs; never contact a provider, web search, or capture.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createLlm } = require('../server/deep-dive/llm');
const latency = require('../server/latency');

(async () => {
    const routes = {
        'default.json': { key: 'default.json', version: 1, timeout_ms: 60000, constraints: { latency_class: 'interactive' } },
    };
    const calls = [];
    const llm = createLlm({ registry: { resolveRoute: async (key) => routes[key] }, pool: {
        execute: async (route, op, req, ctx) => {
            calls.push([route.key, req.timeoutMs, ctx.latencyClass]);
            return { result: { json: calls.length === 1 ? { wrong: true } : { answer: 'ok' } } };
        },
    } });
    const schema = { type: 'object', required: ['answer'], properties: { answer: { type: 'string' } } };
    const outer = { latencyClass: 'interactive' };
    const result = await llm.call({ routeKey: 'default.json', user: 'ordinary invented text', schema, options: { latency: 'background' }, ctx: outer });
    assert.equal(result.json.answer, 'ok');
    assert.equal(outer.latencyClass, 'interactive', 'do not rewrite the surrounding work class');
    assert.deepEqual(calls, Array(2).fill(['default.json', 180000, 'background']), 'the background class and full deadline hold on both attempts, without changing the route key');
    await llm.call({ routeKey: 'default.json', user: 'ordinary text', options: { latency: 'background' } });
    await llm.call({ routeKey: 'default.json', user: 'ordinary text' });
    await llm.call({ routeKey: 'default.json', user: 'ordinary text', options: { latency: 'background' }, ctx: { latencyClass: 'batch' } });
    assert.deepEqual(calls.slice(2), [['default.json', 180000, 'background'], ['default.json', 60000, undefined], ['default.json', 600000, 'batch']]);
    assert.equal(latency.timeoutMs('background'), 180000);

    // The explicit caller routes, not the shared helper's interactive default. All these jobs run after admission.
    const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    for (const [file, count] of Object.entries({
        'server/deep-dive/index.js': 4, 'server/deep-dive/research.js': 3, 'server/search/lists.js': 1, 'server/search/research.js': 1,
    })) {
        const calls = read(file).split('\n').filter(line => line.includes('llm.call(') && line.includes("'default.json'"));
        assert.equal(calls.length, count, `${file} caller count`);
        for (const line of calls) assert.match(line, /options: \{ latency: 'background' \}/, `${file} must explicitly allow background JSON work`);
    }
    assert.match(read('server/deep-dive/sheets.js'), /llm\.call\(\{ routeKey: vision, options: \{ latency: 'background' \}/);
    for (const file of ['server/search/contents.js', 'server/search/find.js', 'server/search/multi.js']) {
        const calls = read(file).split('\n').filter(line => line.includes("routeKey: 'default.json'"));
        assert.ok(calls.length, `${file} still serves synchronous requests`);
        for (const line of calls) assert.doesNotMatch(line, /latency: 'background'/);
    }
    console.log('background-json-callers: direct helper and caller route decisions passed');
})().catch((err) => { console.error(err); process.exitCode = 1; });
