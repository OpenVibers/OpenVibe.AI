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

t.test('whole assistant controls are quiet and sentences that mention them remain chat', () => {
    for (const text of ['Assistant: "SKIP"', 'Assistant: “SKIP”.', 'No reply.', 'Assistant: “No reply.”', '{"text":"No reply."}']) {
        assert.deepEqual(reply(text), { text: '' }, text);
    }
    for (const text of ['No reply. Guess we wait?', 'Assistant: "SKIP" was the right call.', 'No reply yet.', 'Assistant: "skip the mayo".']) {
        assert.deepEqual(reply(text), { text }, text);
    }
});

t.test('chat lines with an emoticon or quoted words stay chat, as written', () => {
    for (const text of ['nooo :[', 'that face :{', 'ok but :[ why', 'mood: [crying]', 'Reply: rip :{',
        '"spicy mayo" or "regular"', '“blue pot” and “blue lid”', "'cause it's hot, it's 'fine'"]) {
        assert.deepEqual(reply(text), { text }, text);
    }
    // JSON after prose is still read as JSON, and a broken one is still unusable.
    assert.deepEqual(reply('Here you go: {"skip":true}'), { text: '' });
    assert.equal(reply('Output JSON: [{"text":"x"}]'), null);
    assert.equal(reply('Here you go: {"text":"cut'), null);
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

async function viewerRoute(h, seam, tok, kind, model) {
    await h.registry.upsertProvider({ key: 'seam', kind, status: 'active', base_url: seam.url,
        auth_mode: 'none', default_model: model, capabilities: ['chat', 'generate'] }, { actor: 'test' });
    await h.registry.upsertModel({ provider_key: 'seam', model_key: model, type: 'chat', status: 'active',
        cost: { in_per_mtok: 1, out_per_mtok: 2, source: 'urn:openvibe:ai:test', verified_at: '2026-01-01' } }, { actor: 'test' });
    const route = await request(h.base, 'POST', '/api/v1/routes/live.chat/versions', {
        tok, body: { primary: { provider: 'seam', model }, fallbacks: [] },
    });
    assert.equal(route.status, 201, route.text);
}

t.test('the router meters an explicit quiet decision and rejects unusable upstream answers', async () => {
    let message = { content: 'SKIP' };
    let finish = 'stop';
    let usage = { prompt_tokens: 31, completion_tokens: 2, completion_tokens_details: { reasoning_tokens: 1 } };
    const seam = await seamServer(() => ({
        choices: [{ message, finish_reason: finish }],
        usage,
    }));
    const h = await boot({ env: { AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0' } });
    try {
        const records = [];
        h.webhooks.usage = async ({ record }) => records.push(record);
        const model = 'gpt-5-nano';
        const tok = token('live', ALL);
        await viewerRoute(h, seam, tok, 'openai', model);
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
        assert.deepEqual(records.map(r => [r.tokens_output, r.tokens_reasoning, r.list_cost_usd]), [[1, 1, 0.000035]]);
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
            const reasoning = usage.completion_tokens_details.reasoning_tokens;
            const record = records.at(-1);
            assert.deepEqual([record.run_id, record.tokens_output, record.tokens_reasoning, record.list_cost_usd],
                [failed.id, 2 - reasoning, reasoning, 0.000035]);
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

t.test('a failed Gemini retry after a measured cut-off answer keeps that spend once and its own failure', async () => {
    const cutOff = { candidates: [{ content: { parts: [] }, finishReason: 'MAX_TOKENS' }], usageMetadata: { promptTokenCount: 31, candidatesTokenCount: 0, thoughtsTokenCount: 4 } };
    const answer = { candidates: [{ content: { parts: [{ thought: true, text: 'hm' }, { text: 'You type in lowercase.' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 31, candidatesTokenCount: 5, thoughtsTokenCount: 2 } };
    // Each adapter call asks twice when the first is cut off; the script answers in this order.
    let script = [];
    const seam = await seamServer(() => script.shift() || { status: 500, body: { error: { message: 'unscripted' } } });
    const overloaded = { status: 503, body: { error: { message: 'fixture overloaded' } } };
    for (const retries of ['0', '1']) {
        const h = await boot({ env: { AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: retries, AI_PROVIDER_RETRY_DELAY_MS: '0' } });
        try {
            const tok = token('live', ALL);
            await viewerRoute(h, seam, tok, 'openai', 'gemini-3-flash');
            // The registry's API does not offer the native kind; a stored row is how the pool builds that adapter.
            await h.db.prepare("UPDATE providers SET kind = 'gemini' WHERE key = 'seam'").run();
            script = retries === '0' ? [cutOff, overloaded] : [cutOff, overloaded, answer];
            const calls = seam.calls;
            const res = await request(h.base, 'POST', '/api/v1/runs?wait=30000', { tok,
                body: { workflow: 'live.viewers.clone', input: { name: 'goose' }, attribution: { service: 'live', type: 'user', id: '42' } } });
            assert.equal(res.status, 201, res.text);
            const run = res.body.run;
            assert.deepEqual([seam.calls - calls, script.length], [retries === '0' ? 2 : 3, 0]);
            const rows = await h.db.prepare("SELECT status, tokens_in, tokens_out, cost_usd, error FROM requests WHERE run_id = ? AND status <> 'skipped' ORDER BY seq").all(run.id);
            // The cut-off call: 31 prompt tokens and 4 thought tokens at $1 and $2 per million.
            assert.deepEqual([rows[0].status, rows[0].tokens_in, rows[0].tokens_out, Math.round(rows[0].cost_usd * 1e9)], ['error', 31, 4, 39000]);
            assert.match(rows[0].error, /fixture overloaded/, 'the row keeps the provider\'s own failure');
            const read = (await request(h.base, 'GET', '/api/v1/runs/' + run.id, { tok })).body.run;
            const daily = await h.db.prepare('SELECT SUM(tokens_in) AS ti, SUM(tokens_out) AS tout, SUM(cost_usd) AS cost FROM usage_daily WHERE workflow_key = ?').get('live.viewers.clone');
            if (retries === '0') {
                assert.equal(rows.length, 1);
                assert.equal(run.status, 'failed');
                assert.notEqual(run.error && run.error.code, 'output.empty', 'the failure is not masked as an empty answer');
                assert.match(JSON.stringify(run.error), /fixture overloaded/);
                for (const r of [run, read]) assert.deepEqual([r.usage.tokens_in, r.usage.tokens_out, Math.round(r.usage.cost_usd * 1e9)], [31, 4, 39000]);
                assert.deepEqual([Number(daily.ti), Number(daily.tout), Math.round(daily.cost * 1e9)], [31, 4, 39000]);
            } else {
                // The pool's own retry answers: the run counts both attempts, each once, as their rows do.
                assert.equal(run.status, 'succeeded', JSON.stringify(run.error));
                assert.deepEqual(run.output, { text: 'You type in lowercase.' });
                assert.deepEqual(rows.slice(1).map(r => [r.status, r.tokens_in, r.tokens_out, Math.round(r.cost_usd * 1e9)]), [['ok', 31, 7, 45000]]);
                for (const r of [run, read]) assert.deepEqual([r.usage.tokens_in, r.usage.tokens_out, Math.round(r.usage.cost_usd * 1e9)], [62, 11, 84000]);
                assert.deepEqual([Number(daily.ti), Number(daily.tout), Math.round(daily.cost * 1e9)], [62, 11, 84000]);
            }
        } finally { await h.stop(); }
    }
    await seam.close();
});

t.test('each measured Gemini call is priced at the model that answered it, failed retry or not', async () => {
    const ran = 'gemini-3.8-flash';
    const cutOff = { modelVersion: ran, candidates: [{ content: { parts: [] }, finishReason: 'MAX_TOKENS' }], usageMetadata: { promptTokenCount: 31, candidatesTokenCount: 0, thoughtsTokenCount: 4 } };
    const answer = { modelVersion: 'gemini-3-flash', candidates: [{ content: { parts: [{ text: 'You type in lowercase.' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 31, candidatesTokenCount: 5, thoughtsTokenCount: 2 } };
    let script = [];
    const seam = await seamServer(() => script.shift() || { status: 500, body: { error: { message: 'unscripted' } } });
    const h = await boot({ env: { AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0' } });
    try {
        const tok = token('live', ALL);
        await viewerRoute(h, seam, tok, 'openai', 'gemini-3-flash');
        // The model Google says answered the cut-off call costs four times the route's model.
        await h.registry.upsertModel({ provider_key: 'seam', model_key: ran, type: 'chat', status: 'active',
            cost: { in_per_mtok: 4, out_per_mtok: 8, source: 'urn:openvibe:ai:test', verified_at: '2026-01-01' } }, { actor: 'test' });
        await h.db.prepare("UPDATE providers SET kind = 'gemini' WHERE key = 'seam'").run();
        const run = async () => {
            const res = await request(h.base, 'POST', '/api/v1/runs?wait=30000', { tok,
                body: { workflow: 'live.viewers.clone', input: { name: 'goose' }, attribution: { service: 'live', type: 'user', id: '42' } } });
            assert.equal(res.status, 201, res.text);
            const rows = await h.db.prepare("SELECT status, model_key, tokens_in, tokens_out, cost_usd FROM requests WHERE run_id = ? AND status <> 'skipped' ORDER BY seq").all(res.body.run.id);
            return { run: res.body.run, rows: rows.map(r => [r.status, r.model_key, r.tokens_in, r.tokens_out, Math.round(r.cost_usd * 1e9)]) };
        };
        // 31 prompt tokens and 4 thought tokens at $4 and $8 per million: the model that ran, not the one asked for.
        const cut = ['error', ran, 31, 4, 156000];

        script = [cutOff, { status: 503, body: { error: { message: 'fixture overloaded' } } }];
        const failed = await run();
        assert.equal(failed.run.status, 'failed');
        assert.deepEqual(failed.rows, [cut]);
        assert.deepEqual([failed.run.usage.tokens_in, failed.run.usage.tokens_out, Math.round(failed.run.usage.cost_usd * 1e9)], [31, 4, 156000]);

        // The retry is answered by the route's own model: each call has its own row at its own price.
        script = [cutOff, answer];
        const answered = await run();
        assert.equal(answered.run.status, 'succeeded', JSON.stringify(answered.run.error));
        assert.deepEqual(answered.rows, [cut, ['ok', 'gemini-3-flash', 31, 7, 45000]]);
        assert.deepEqual([answered.run.usage.tokens_in, answered.run.usage.tokens_out, Math.round(answered.run.usage.cost_usd * 1e9)], [62, 11, 201000]);
        assert.equal(script.length, 0);

        // The retry comes back blank too: still two billed calls, each on its own row at the model that ran it, and the
        // attempt stays a blank answer (provider.empty), not a transport failure.
        const blank = (version, thoughts) => ({ modelVersion: version, candidates: [{ content: { parts: [] }, finishReason: 'MAX_TOKENS' }],
            usageMetadata: { promptTokenCount: 31, candidatesTokenCount: 0, thoughtsTokenCount: thoughts } });
        script = [cutOff, blank('gemini-3-flash', 6)];
        const empty = await run();
        assert.equal(empty.run.status, 'failed');
        assert.equal(script.length, 0);
        // 31 prompt tokens and 6 thought tokens at $1 and $2 per million.
        assert.deepEqual(empty.rows, [cut, ['error', 'gemini-3-flash', 31, 6, 43000]]);
        const emptyErrors = await h.db.prepare("SELECT error FROM requests WHERE run_id = ? AND status = 'error' ORDER BY seq").all(empty.run.id);
        assert.match(emptyErrors[1].error, /answered with nothing/);
        assert.deepEqual([empty.run.usage.tokens_in, empty.run.usage.tokens_out, Math.round(empty.run.usage.cost_usd * 1e9)], [62, 10, 199000]);

        // Both blank calls by the route's own model: one row with both calls, at that model's price.
        script = [{ ...cutOff, modelVersion: 'gemini-3-flash' }, blank('gemini-3-flash', 6)];
        const same = await run();
        assert.equal(same.run.status, 'failed');
        assert.deepEqual(same.rows, [['error', 'gemini-3-flash', 62, 10, 82000]]);
        assert.deepEqual([same.run.usage.tokens_in, same.run.usage.tokens_out, Math.round(same.run.usage.cost_usd * 1e9)], [62, 10, 82000]);
    } finally { await h.stop(); await seam.close(); }
});

t.test('cancelling after a measured response keeps one matching run, receipt and usage record', async () => {
    const seam = await seamServer(() => ({
        choices: [{ message: { content: 'five cloves?' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 31, completion_tokens: 5, completion_tokens_details: { reasoning_tokens: 2 } },
    }));
    const h = await boot({ env: { AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0' } });
    try {
        const records = [];
        h.webhooks.usage = async ({ record }) => records.push(record);
        const tok = token('live', ALL);
        await viewerRoute(h, seam, tok, 'openai', 'gpt-5-nano');
        let measured;
        const afterAttempt = new Promise(resolve => { measured = resolve; });
        const execute = h.engine.execute;
        h.engine.execute = async (wf, row, input, ctx) => {
            const result = await execute(wf, row, input, ctx);
            measured();
            await new Promise(resolve => ctx.signal.addEventListener('abort', resolve, { once: true }));
            return result;
        };
        const res = await request(h.base, 'POST', '/api/v1/runs', { tok,
            body: { workflow: 'live.viewers.reply', input: { stable: 'roster', bot: 'goose', streamer_line: 'hi chat' } } });
        assert.equal(res.status, 202, res.text);
        const path = '/api/v1/runs/' + res.body.run.id;
        const finished = h.runs.inflight.get(res.body.run.id).promise;
        await Promise.race([afterAttempt, finished.then(() => assert.fail('run ended before the measured attempt'))]);
        const cancel = await request(h.base, 'POST', path + '/cancel', { tok });
        await finished;
        const read = await request(h.base, 'GET', path, { tok });
        for (const { body: { run } } of [cancel, read]) {
            assert.deepEqual([run.status, run.output, run.usage.tokens_in, run.usage.tokens_out, run.usage.cost_usd],
                ['cancelled', null, 31, 5, 0.000041]);
        }
        assert.equal((await request(h.base, 'POST', path + '/cancel', { tok })).status, 409);
        assert.deepEqual(records.map(r => [r.outcome, r.tokens_input, r.tokens_output, r.tokens_reasoning, r.list_cost_usd]),
            [['cancelled', 31, 3, 2, 0.000041]]);
        const daily = await h.db.prepare('SELECT SUM(tokens_out) AS tokens, SUM(cost_usd) AS cost FROM usage_daily WHERE workflow_key = ?').get('live.viewers.reply');
        assert.deepEqual([Number(daily.tokens), Number(daily.cost)], [5, 0.000041]);
        const receipt = await require('../server/exchange/receipts').createReceipts({ db: h.db }).forRun(res.body.run.id);
        assert.deepEqual([receipt.cost_usd, receipt.usage.tokens_out, receipt.usage.tokens_reasoning], [0.000041, 3, 2]);
        assert.equal(seam.calls, 1);
    } finally { await h.stop(); await seam.close(); }
});

// Merged with main's second-ask accounting (providers/usage.js withFirst): an OpenAI-shaped answer cut off with nothing
// in it is asked again with more room, and when that second ask fails, the first answer's billed tokens (usageSoFar) stay
// on the attempt's row and in the run's totals, as a Gemini one's do.
t.test('a failed second ask after a measured empty OpenAI answer keeps that spend on its row and its run', async () => {
    const empty = { choices: [{ message: { content: '' }, finish_reason: 'length' }],
        usage: { prompt_tokens: 31, completion_tokens: 2, completion_tokens_details: { reasoning_tokens: 2 } } };
    let script = [];
    const seam = await seamServer(() => script.shift() || { status: 500, body: { error: { message: 'unscripted' } } });
    const h = await boot({ env: { AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0' } });
    try {
        const tok = token('live', ALL);
        await viewerRoute(h, seam, tok, 'openai', 'gpt-5-nano');
        script = [empty, { status: 503, body: { error: { message: 'fixture overloaded' } } }];
        const res = await request(h.base, 'POST', '/api/v1/runs?wait=30000', { tok,
            body: { workflow: 'live.viewers.clone', input: { name: 'goose' }, attribution: { service: 'live', type: 'user', id: '42' } } });
        assert.equal(res.status, 201, res.text);
        const run = res.body.run;
        assert.deepEqual([run.status, seam.calls, script.length], ['failed', 2, 0]);
        assert.match(JSON.stringify(run.error), /fixture overloaded/, 'the provider\'s own failure, not a masked one');
        const rows = await h.db.prepare("SELECT status, tokens_in, tokens_out, cost_usd, error FROM requests WHERE run_id = ? AND status <> 'skipped' ORDER BY seq").all(run.id);
        // 31 prompt tokens at $1 and 2 reasoning tokens at $2 per million, priced once.
        assert.deepEqual(rows.map(r => [r.status, r.tokens_in, r.tokens_out, Math.round(r.cost_usd * 1e9)]), [['error', 31, 2, 35000]]);
        assert.match(rows[0].error, /fixture overloaded/);
        const read = (await request(h.base, 'GET', '/api/v1/runs/' + run.id, { tok })).body.run;
        for (const r of [run, read]) assert.deepEqual([r.usage.tokens_in, r.usage.tokens_out, Math.round(r.usage.cost_usd * 1e9)], [31, 2, 35000]);
    } finally { await h.stop(); await seam.close(); }
});

// Merged with main's spend cap (ctx.onFailedSpend, providers/spend-cap.js): a Gemini attempt whose first, cut-off call
// was answered by another model tells the cap both calls, each at the model that ran it.
t.test('a failed attempt tells a spend cap both measured Gemini calls, each at its own model', async () => {
    const ran = 'gemini-3.8-flash';
    const cutOff = { modelVersion: ran, candidates: [{ content: { parts: [] }, finishReason: 'MAX_TOKENS' }], usageMetadata: { promptTokenCount: 31, candidatesTokenCount: 0, thoughtsTokenCount: 4 } };
    const blank = { modelVersion: 'gemini-3-flash', candidates: [{ content: { parts: [] }, finishReason: 'MAX_TOKENS' }], usageMetadata: { promptTokenCount: 31, candidatesTokenCount: 0, thoughtsTokenCount: 6 } };
    let script = [];
    const seam = await seamServer(() => script.shift() || { status: 500, body: { error: { message: 'unscripted' } } });
    const h = await boot({ env: { AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0' } });
    try {
        const tok = token('live', ALL);
        await viewerRoute(h, seam, tok, 'openai', 'gemini-3-flash');
        await h.registry.upsertModel({ provider_key: 'seam', model_key: ran, type: 'chat', status: 'active',
            cost: { in_per_mtok: 4, out_per_mtok: 8, source: 'urn:openvibe:ai:test', verified_at: '2026-01-01' } }, { actor: 'test' });
        await h.db.prepare("UPDATE providers SET kind = 'gemini' WHERE key = 'seam'").run();
        const route = await h.registry.createRouteVersion('test.viewer-gemini', { capability: 'chat', primary: { provider: 'seam', model: 'gemini-3-flash' }, fallbacks: [], timeout_ms: 3000 }, { actor: 'test' });
        script = [cutOff, blank];
        const told = [];
        await assert.rejects(h.pool.execute(route, 'chat', { messages: [{ role: 'user', content: 'hi chat' }], maxTokens: 64, timeoutMs: 3000 },
            { routeKey: route.key, routeVersion: route.version, onFailedSpend: (x) => told.push(x) }));
        assert.equal(script.length, 0);
        // 31 + 4 tokens at $4 and $8 (the model that ran the first call), and 31 + 6 at $1 and $2.
        assert.deepEqual([told.length, Math.round(told.reduce((n, x) => n + x.cost_usd, 0) * 1e9)], [1, 156000 + 43000]);
    } finally { await h.stop(); await seam.close(); }
});

t.run();
