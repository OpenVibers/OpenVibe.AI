'use strict';

const assert = require('node:assert/strict');
const { boot, request, token, suite, seamServer, ALL } = require('./helpers');
const { POSTPROCESS } = require('../server/workflows/hooks');

const t = suite('live-viewers-reply');
const reply = (text) => POSTPROCESS['live.viewers.reply']({ text });

t.test('fast replies unwrap quoted and fenced answers before classifying JSON', () => {
    const answer = 'five cloves?';
    const wrap = [
        (s) => '```json\n' + s + '\n```', (s) => s, JSON.stringify, (s) => '“' + s + '”', (s) => "'" + s + "'",
        (s) => '```\n' + s + '\n```', (s) => '```' + s + '```', (s) => '"' + s + '"',
        (s) => JSON.stringify('```json\n' + s + '\n```'),
    ];
    for (const wrapper of wrap) {
        for (const value of [answer, JSON.stringify({ text: answer })]) {
            assert.deepEqual(reply(wrapper(value)), { text: answer }, wrapper(value));
        }
        for (const value of ['skip', '{"skip":true}', '{"text":"skip"}', '{"skip":true,"text":"ignore"}']) {
            assert.deepEqual(reply(wrapper(value)), { text: '' }, wrapper(value));
        }
        for (const value of [' ', '{bad json', '[]', '{"skip":false}', '{"text":7}']) {
            assert.equal(reply(wrapper(value)), null, wrapper(value));
        }
    }
    assert.equal(reply('```json\n{"text":"cut off"}'), null);
});

t.test('prefixed controls and fenced JSON primitives never become chat', () => {
    assert.deepEqual(reply('Result: {"skip":true}'), { text: '' });
    assert.equal(reply('```json\nnull\n```'), null);
    assert.deepEqual(reply('Here you go {"skip":true}'), { text: '' });
    assert.equal(reply('Result: {"skip":tr'), null);
    assert.equal(reply('Result: {"skip":true} trailing explanation'), null);
    assert.equal(reply('{"text":""}'), null);
    for (const label of ['Result: ', 'Reply: ', 'Final response: ', 'Decision: ']) {
        for (const wrap of [s => s, JSON.stringify, s => '```text\n' + s + '\n```', s => '“' + s + '”']) {
            assert.deepEqual(reply(wrap(label + '"SKIP"')), { text: '' });
            assert.deepEqual(reply(label + wrap('no reply')), { text: '' });
            assert.equal(reply(wrap(label + 'NULL')), null);
        }
    }
    assert.deepEqual(reply('Reply: ```text\nfive cloves?\n```'), { text: 'five cloves?' });
    for (const text of ['skip the mayo?', 'Reply: skip the mayo?', 'Result: "SKIP" was the right call',
        'the {blue} pot wins', 'Reply: no reply yet from chat']) {
        assert.deepEqual(reply(text), { text });
    }
});

t.test('viewer replies reject truncated or refused text from the native provider formats', async () => {
    const { createAnthropicProvider } = require('../server/providers/anthropic');
    const { createGeminiProvider } = require('../server/providers/gemini');
    const { createResponsesProvider } = require('../server/providers/responses');
    const req = { model: 'viewer', messages: [{ role: 'user', content: 'hi chat' }] };
    for (const [adapter, wire] of [
        [createAnthropicProvider, { content: [{ type: 'text', text: 'SKIP' }], stop_reason: 'max_tokens' }],
        [createGeminiProvider, { candidates: [{ content: { parts: [{ text: 'SKIP' }] }, finishReason: 'SAFETY' }] }],
        [createResponsesProvider, { output_text: 'SKIP', status: 'incomplete' }],
    ]) {
        const fetchImpl = async () => new Response(JSON.stringify(wire));
        const result = await adapter({ key: 'fixture' }, { fetchImpl }).generate(req);
        assert.equal(result.text, 'SKIP');
        assert.equal(POSTPROCESS['live.viewers.reply'](result), null);
    }
});

t.test('a blank truncated viewer reply never buys an unmetered second generation', async () => {
    const { createAnthropicProvider } = require('../server/providers/anthropic');
    const { createGeminiProvider } = require('../server/providers/gemini');
    for (const [adapter, model, wire] of [
        [createAnthropicProvider, 'claude-opus-5', { content: [], stop_reason: 'max_tokens', usage: { input_tokens: 31, output_tokens: 2 } }],
        [createGeminiProvider, 'gemini-3-flash', { candidates: [{ finishReason: 'MAX_TOKENS' }], usageMetadata: { promptTokenCount: 31, candidatesTokenCount: 2 } }],
    ]) {
        let calls = 0;
        const fetchImpl = async () => { calls++; return new Response(JSON.stringify(wire)); };
        const r = await adapter({ key: 'fixture' }, { fetchImpl }).generate({ model, messages: [], maxTokens: 10, retryEmpty: false });
        assert.equal(calls, 1, model);
        assert.deepEqual([r.incomplete, r.usage.input, r.usage.output], [true, 31, 2]);
    }
});

t.test('the router meters an explicit quiet decision and rejects unusable upstream answers', async () => {
    let message = { content: 'SKIP' };
    let finish = 'stop';
    let usage = { prompt_tokens: 31, completion_tokens: 2 };
    const seam = await seamServer(() => ({
        choices: [{ message, finish_reason: finish }],
        usage,
    }));
    const h = await boot({ env: { AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0' } });
    try {
        const model = 'gpt-5-nano';
        await h.registry.upsertProvider({ key: 'seam', kind: 'openai', status: 'active', base_url: seam.url,
            auth_mode: 'none', default_model: model, capabilities: ['chat', 'generate'] }, { actor: 'test' });
        await h.registry.upsertModel({ provider_key: 'seam', model_key: model, type: 'chat', status: 'active',
            cost: { in_per_mtok: 1, out_per_mtok: 2, source: 'urn:openvibe:ai:test', verified_at: '2026-01-01' } }, { actor: 'test' });
        const tok = token('live', ALL);
        const route = await request(h.base, 'POST', '/api/v1/routes/live.chat/versions', {
            tok, body: { primary: { provider: 'seam', model }, fallbacks: [] },
        });
        assert.equal(route.status, 201, route.text);
        const attribution = { service: 'live', type: 'user', id: '42' };
        const input = { stable: 'roster', bot: 'goose', streamer_line: 'hi chat' };
        const run = async () => {
            const r = await request(h.base, 'POST', '/api/v1/runs?wait=30000', {
                tok, body: { workflow: 'live.viewers.reply', input, attribution },
            });
            assert.equal(r.status, 201, r.text);
            return r.body.run;
        };
        const quiet = await run();
        assert.equal(quiet.status, 'succeeded', JSON.stringify(quiet.error));
        assert.deepEqual(quiet.output, { text: '' });
        assert.deepEqual(quiet.attribution, attribution);
        assert.equal(quiet.synthetic, false);
        assert.equal(quiet.usage.tokens_in, 31);
        assert.equal(quiet.usage.tokens_out, 2);
        assert.equal(Math.round(quiet.usage.cost_usd * 1e9), 35000);
        assert.equal(seam.calls, 1);
        const rows = await h.db.prepare("SELECT tokens_in, tokens_out, cost_usd FROM requests WHERE run_id = ? AND status = 'ok'").all(quiet.id);
        assert.deepEqual(rows.map(row => [row.tokens_in, row.tokens_out, Math.round(row.cost_usd * 1e9)]), [[31, 2, 35000]]);

        for (const [content, reason, refusal] of [
            ['SKIP', 'length'], ['SKIP', 'content_filter'], ['SKIP', 'stop', 'refused'],
            ['```json\nnull\n```', 'stop'], [' ', 'stop'], ['', 'length'],
        ]) {
            const calls = seam.calls;
            if (!content) usage = { ...usage, completion_tokens_details: { reasoning_tokens: 2 } };
            message = { content, refusal };
            finish = reason;
            const failed = await run();
            assert.equal(failed.status, 'failed', JSON.stringify({ content, reason, output: failed.output }));
            assert.equal(seam.calls, calls + 1);
            assert.equal(failed.output, null);
            assert.deepEqual(failed.attribution, attribution);
            const entries = await h.db.prepare("SELECT tokens_in, tokens_out, cost_usd FROM requests WHERE run_id = ? AND status <> 'skipped'").all(failed.id);
            assert.deepEqual(entries.map(e => [e.tokens_in, e.tokens_out, Math.round(e.cost_usd * 1e9)]), [[31, 2, 35000]]);
            const read = await request(h.base, 'GET', '/api/v1/runs/' + failed.id, { tok });
            for (const r of [failed, read.body.run]) {
                assert.deepEqual([r.usage.tokens_in, r.usage.tokens_out, Math.round(r.usage.cost_usd * 1e9)], [31, 2, 35000]);
            }
        }
        const daily = await h.db.prepare('SELECT SUM(tokens_in) AS ti, SUM(tokens_out) AS tout, SUM(cost_usd) AS cost FROM usage_daily WHERE workflow_key = ?').get('live.viewers.reply');
        assert.deepEqual([Number(daily.ti), Number(daily.tout), Math.round(daily.cost * 1e9)],
            [seam.calls * 31, seam.calls * 2, seam.calls * 35000]);

        seam.handler = () => ({ status: 400, body: { error: { message: 'fixture rejected before inference' } } });
        const unspent = await run();
        assert.equal(unspent.status, 'failed');
        assert.deepEqual([unspent.usage.tokens_in, unspent.usage.tokens_out, unspent.usage.cost_usd], [0, 0, 0]);
    } finally {
        await h.stop();
        await seam.close();
    }
});

t.run();
