'use strict';
// DeepSeek's V4 models think out of max_tokens (12-13: The Rundown's segments, 1400 + the 1536 registry reserve, came back
// empty 43 times a day on deepseek-flash after ~11 s of thinking, and each one fell through to Claude Opus: $0.72 a day).
// The first ask is the caller's cap (with the router's reserve, deepseek-flash.test.js); an empty answer cut off at the cap
// is asked once more with room to think, in max_tokens (DeepSeek's own field), as the other reasoning models are. A
// DeepSeek model that does not think (deepseek-chat) is never asked again.
const assert = require('assert');
const { createOpenAiProvider, buildBody, buildCompleteBody } = require('../server/providers/openai');

(async () => {
    // The bodies: max_tokens as asked on the first call; room on top only for the second ask; never OpenAI's fields.
    const first = buildBody({ model: 'deepseek-flash', maxTokens: 5496, temperature: 1, messages: [{ role: 'user', content: 'x' }] });
    assert.strictEqual(first.max_tokens, 5496, 'the first ask is the cap the router computed');
    assert.strictEqual(first.max_completion_tokens, undefined, 'DeepSeek takes max_tokens');
    assert.strictEqual(first.reasoning_effort, undefined, 'and no OpenAI reasoning_effort');
    assert.strictEqual(first.temperature, 1, 'its temperature is kept');
    assert.strictEqual(buildBody({ model: 'deepseek-flash', maxTokens: 1400, thinkRoom: 12288, messages: [] }).max_tokens, 1400 + 12288, 'the second ask has room');
    assert.strictEqual(buildCompleteBody({ model: 'deepseek-v4-pro', maxTokens: 300, thinkRoom: 12288, openai: { messages: [] } }).max_tokens, 300 + 12288);
    assert.strictEqual(buildBody({ model: 'deepseek-chat', maxTokens: 900, thinkRoom: 12288, messages: [] }).max_tokens, 900, 'deepseek-chat does not think');

    // A fake DeepSeek that thinks 6,000 tokens before it answers.
    const sent = [];
    const fake = async (url, init) => {
        const body = JSON.parse(init.body);
        sent.push(body);
        const content = body.max_tokens > 6000 ? '{"segments":[],"others":[1,2,3]}' : '';
        const json = { choices: [{ index: 0, message: { role: 'assistant', content, reasoning_content: 'thinking…' }, finish_reason: content ? 'stop' : 'length' }],
            usage: { prompt_tokens: 900, completion_tokens: Math.min(body.max_tokens, 6040), completion_tokens_details: { reasoning_tokens: Math.min(body.max_tokens, 6000) } } };
        return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify(json), json: async () => json };
    };
    const p = createOpenAiProvider({ key: 'deepseek', kind: 'openai', base_url: 'https://api.deepseek.com' }, { apiKey: 'k', fetchImpl: fake });

    const chat = await p.chat({ model: 'deepseek-flash', maxTokens: 2936, temperature: 1, messages: [{ role: 'user', content: 'The transcript…' }] });
    assert.strictEqual(chat.text, '{"segments":[],"others":[1,2,3]}', 'an answer, not nothing');
    assert.deepStrictEqual(sent.map((b) => b.max_tokens), [2936, 2936 + 12288], 'empty at the cap, then once more with room');

    sent.length = 0;
    const done = await p.complete({ model: 'deepseek-flash', maxTokens: 2936, openai: { messages: [{ role: 'user', content: 'x' }] } });
    assert.strictEqual(done.text, '{"segments":[],"others":[1,2,3]}', 'complete() asks again the same way');
    assert.strictEqual(sent.length, 2);

    // deepseek-chat answering nothing is not asked again (it was not thinking).
    sent.length = 0;
    const plain = await p.chat({ model: 'deepseek-chat', maxTokens: 100, messages: [{ role: 'user', content: 'x' }] });
    assert.strictEqual(plain.text, '');
    assert.strictEqual(sent.length, 1, 'one call');
    console.log('deepseek-thinking-room: an empty DeepSeek V4 answer cut off at the cap is asked once more with room; deepseek-chat unchanged: passed');
})().catch((e) => { console.error(e); process.exit(1); });
