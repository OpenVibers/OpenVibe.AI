'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { CAP_NANO, casesOf, openHarness, runStudy, spendGuard } = require('../scripts/rundown-blind-eval');

const endpoint = 'https://api.openai.com/v1/chat/completions';
const model = 'gpt-4.1-mini-2025-04-14';
const card = { endpoint, model, input: 1, output: 4, maxInputTokens: 20000 };
const segments = Array.from({ length: 10 }, (_, j) => ({ streamer: 'Fixture', lines: [{ t: j, text: `Made a repair ${j}.` }] }));
const topics = Array.from({ length: 5 }, (_, j) => ({ topic: `Repair ${j}`, takes: [{ streamer: 'Fixture', what: 'Fixed it.' }] }));
const init = { method: 'POST', body: JSON.stringify({ model, messages: [{ role: 'user', content: 'fixture' }], max_tokens: 100 }) };

test('30 paired runs; per-pair random labels and independent call order; receipts remain private', async () => {
    let flip = 0;
    const calls = [];
    const { blinded, audit } = await runStudy({ segments, topics }, async (workflow, route, data) => {
        calls.push([workflow, route, data]);
        return { output: { text: 'ok' }, receipt: { status: 'succeeded', model } };
    }, () => (++flip % 3 ? 1 : 0));
    assert.equal(calls.length, 30);
    assert.equal(audit.length, 30);
    assert.equal(blinded.length, 15);
    for (let i = 0; i < calls.length; i += 2) {
        assert.equal(calls[i][0], calls[i + 1][0]);
        assert.notEqual(calls[i][1], calls[i + 1][1]);
        assert.equal(calls[i][2], calls[i + 1][2]);
    }
    assert.ok(audit.some(x => x.label === 'A' && x.route === 'background.creative'));
    assert.ok(audit.some(x => x.label === 'A' && x.route === 'background.json'));
    assert.ok(!JSON.stringify(blinded).match(/background|gpt-|Made a repair/));
    assert.throws(() => casesOf({ segments, topics: [] }), /exactly/);
});

test('guard refuses unknown and oversize calls before fetch and retains reserve on missing usage', async () => {
    const guard = spendGuard([card], async (_url, opts) => {
        assert.equal(opts.redirect, 'error');
        return new Response('{}', { status: 429 });
    }, 1_800_000);
    await assert.rejects(guard.fetch('https://api.openai.com.invalid/v1/chat/completions', init), /refused/);
    await assert.rejects(guard.fetch(endpoint, { ...init, body: init.body.replace(model, 'unpriced-model') }), /refused/);
    await assert.rejects(guard.fetch(endpoint, { ...init, body: init.body.replace('fixture', 'a'.repeat(22000)) }), /refused/);
    assert.equal(guard.snapshot().wire_calls, 0);
    assert.equal((await guard.fetch(endpoint, init)).status, 429);
    await assert.rejects(guard.fetch(endpoint, init), /budget/);
    assert.equal(guard.snapshot().wire_calls, 1);
    assert.equal(guard.snapshot().reserved_nano_usd, guard.snapshot().held_unknown_nano_usd);
    assert.throws(() => spendGuard([card], undefined, CAP_NANO + 1), /cap/);
});

test('metered replies lower the reserve; an upstream bound violation locks the gate', async () => {
    const guard = spendGuard([card], async () => new Response(JSON.stringify({ usage: { prompt_tokens: 50, completion_tokens: 10 } })), 1_800_000);
    for (let n = 0; n < 2; n++) assert.equal((await guard.fetch(endpoint, init)).status, 200);
    assert.equal(guard.snapshot().reserved_nano_usd, 180000);
    const bad = spendGuard([card], async () => new Response(JSON.stringify({ usage: { prompt_tokens: 50, completion_tokens: 101 } })));
    await assert.rejects(bad.fetch(endpoint, init), /exceeded/);
    await assert.rejects(bad.fetch(endpoint, init), /refused/);
    assert.equal(bad.snapshot().wire_calls, 1);
});

test('disposable AI keeps both real routes, Anthropic static blocks and native cache counts', async () => {
    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'rundown-eval-test-'));
    const anthropicEndpoint = 'https://api.anthropic.com/v1/messages', creativeModel = 'claude-sonnet-5-5';
    let runner;
    const calls = [];
    const topicAnswer = JSON.stringify({ headline: 'Fixture headline', summary: 'Fixture summary.' });
    const segmentAnswer = JSON.stringify({ others: [], segments: [] });
    const guard = spendGuard([card, { ...card, endpoint: anthropicEndpoint, model: creativeModel }], async (url, opts) => {
        const body = JSON.parse(opts.body);
        const isClaude = String(url) === anthropicEndpoint;
        const isSegment = JSON.stringify(body.messages).includes('Transcript lines');
        const content = isSegment ? segmentAnswer : topicAnswer;
        calls.push(body);
        const cold = calls.length === 1 || calls.length === 4;
        return Response.json(isClaude ? { model: creativeModel, content: [{ type: 'text', text: content }], stop_reason: 'end_turn',
            usage: { input_tokens: 180, output_tokens: 20, ...(cold ?
                { cache_creation_input_tokens: 512 } : { cache_read_input_tokens: 512 }) } } : {
            model, choices: [{ message: { content }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 180, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 80 } },
        });
    });
    try {
        runner = await openHarness({ env: { EVAL_CREATIVE_MODEL: creativeModel, EVAL_JSON_MODEL: model,
            EVAL_ANTHROPIC_API_KEY: 'synthetic-fixture', EVAL_OPENAI_API_KEY: 'synthetic-fixture', EVAL_RUNDOWN_CACHE_TTL: '1h',
            AI_PRICING_JSON: JSON.stringify({ [creativeModel]: { in: 0.5, cached: 0.1, cache_write: 1, out: 4 },
                [model]: { in: 0.5, cached: 0.1, cache_write: 0, out: 4 } }) }, fetchImpl: guard.fetch, scratch });
        runner.validate({ segments, topics });
        const cold = await runner.execute('live.rundown.topic', 'background.creative', topics[0]);
        const warm = await runner.execute('live.rundown.topic', 'background.creative', topics[1]);
        const cheap = await runner.execute('live.rundown.topic', 'background.json', topics[0]);
        for (const r of [cold, warm, cheap]) {
            assert.equal(r.receipt.status, 'succeeded', JSON.stringify(r.receipt));
            assert.equal(r.output.headline, 'Fixture headline');
        }
        assert.equal(calls.length, 3);
        assert.deepEqual(calls[0].system, calls[1].system);
        assert.notDeepEqual(calls[0].messages, calls[1].messages);
        assert.deepEqual(calls[1].system[0].cache_control, { type: 'ephemeral', ttl: '1h' });
        assert.equal(cold.receipt.attempts.find(r => r.status === 'ok').tokens_cache_write, 512);
        assert.equal(warm.receipt.run_tokens_cached, 512);
        assert.equal(cheap.receipt.run_tokens_cached, 80);
        assert.ok(Number(warm.receipt.run_cost_usd) > 0);
        const segmentCold = await runner.execute('live.rundown.segment', 'background.creative', segments[0]);
        const segmentWarm = await runner.execute('live.rundown.segment', 'background.creative', segments[1]);
        assert.equal(segmentCold.receipt.status, 'succeeded');
        assert.equal(segmentWarm.receipt.status, 'succeeded');
        assert.equal(segmentWarm.receipt.run_tokens_cached, 512);
        assert.deepEqual(calls[3].system, calls[4].system);
        assert.notDeepEqual(calls[3].messages, calls[4].messages);
        assert.deepEqual(calls[4].system[0].cache_control, { type: 'ephemeral', ttl: '1h' });
    } finally {
        try { if (runner) await runner.close(); } finally { await fs.rm(scratch, { recursive: true, force: true }); }
    }
});
