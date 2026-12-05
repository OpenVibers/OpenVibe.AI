'use strict';
// Production's gemini provider runs through Gemini's OpenAI-compatible endpoint (kind openai). Gemini 3.x and the
// -latest aliases think out of max_tokens there too: 32 tokens came back finish 'length' with no text (12-05). They are
// reasoning models now: max_completion_tokens with thinking room and a low reasoning_effort, like gpt-5.
const assert = require('assert');
const { createOpenAiProvider } = require('../server/providers/openai');

const sent = [];
const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    sent.push(body);
    const room = body.max_completion_tokens || body.max_tokens || 0;
    const content = room > 600 ? 'A solid coral square.' : '';
    const json = { choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: content ? 'stop' : 'length' }],
        usage: { prompt_tokens: 10, completion_tokens: Math.min(room, 600), completion_tokens_details: { reasoning_tokens: 590 } } };
    return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify(json), json: async () => json };
};

(async () => {
    const p = createOpenAiProvider({ key: 'gemini', kind: 'openai', base_url: 'https://generativelanguage.googleapis.com/v1beta/openai' }, { apiKey: 'k', fetchImpl });
    for (const model of ['gemini-flash-latest', 'gemini-3.8-flash', 'gemini-flash-lite-latest']) {
        sent.length = 0;
        const r = await p.chat({ model, maxTokens: 32, temperature: 0, messages: [{ role: 'user', content: 'What is in this picture?' }] });
        assert.strictEqual(r.text, 'A solid coral square.', `${model}: an answer`);
        assert.ok(sent[0].max_completion_tokens > 32 + 1000, `${model}: thinking room on top of the 32 asked`);
        assert.strictEqual(sent[0].max_tokens, undefined);
        assert.strictEqual(sent[0].reasoning_effort, 'low');
    }
    // An older Gemini that does not think keeps max_tokens.
    sent.length = 0;
    await p.chat({ model: 'gemini-2.0-flash', maxTokens: 900, messages: [{ role: 'user', content: 'Hi' }] });
    assert.strictEqual(sent[0].max_tokens, 900);
    console.log('gemini openai-compat thinking: 3.x and -latest get thinking room through the OpenAI-compatible endpoint');
})().catch((e) => { console.error(e); process.exit(1); });

// Gemma 4 writes its reasoning into the answer (12-05: "<thought>The user wants to know…"): the block is not the answer.
(async () => {
    const { withoutThoughts } = require('../server/providers/openai');
    assert.strictEqual(withoutThoughts('<thought>The user wants...\nI see pink.</thought>\nA pink square.'), 'A pink square.');
    assert.strictEqual(withoutThoughts('<thought>cut off in the middle'), '', 'an answer cut off inside its thoughts is empty');
    assert.strictEqual(withoutThoughts('Plain answer.'), 'Plain answer.');
    const calls = [];
    const fetchImpl = async (url, init) => {
        const body = JSON.parse(init.body);
        calls.push(body);
        const content = body.max_completion_tokens > 3000 ? '<thought>Looking at it.</thought>\nA pink square.' : '<thought>Looking at it carefully and';
        const json = { choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: body.max_completion_tokens > 3000 ? 'stop' : 'length' }], usage: { prompt_tokens: 5, completion_tokens: 20 } };
        return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify(json), json: async () => json };
    };
    const p = createOpenAiProvider({ key: 'gemini', kind: 'openai', base_url: 'https://generativelanguage.googleapis.com/v1beta/openai' }, { apiKey: 'k', fetchImpl });
    const r = await p.chat({ model: 'gemma-4-26b-a4b-it', maxTokens: 32, messages: [{ role: 'user', content: 'What is in this picture?' }] });
    assert.strictEqual(r.text, 'A pink square.', 'the thoughts are stripped from the answer');
    assert.ok(calls.every((c) => c.reasoning_effort === undefined), 'Gemma takes no thinking level (Gemini answers 400)');
    assert.ok(calls[0].max_completion_tokens > 32, 'but it gets room to think');
    console.log('gemma thoughts: the <thought> block is stripped; Gemma 4 gets thinking room');
})().catch((e) => { console.error(e); process.exit(1); });
