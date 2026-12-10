'use strict';
// A chat completion's prompt counts (12-10, found while building the route plan): /v1/chat/completions carries its messages
// in req.openai.messages, and leadingText read only req.messages, so every chat completion was a 1-token prompt: a long
// one never weighed heavy (detectTask's min_context stayed 1024), the warm-cache key was the same for all of them and
// routing evidence priced each at one token.
const assert = require('assert');
const { suite } = require('./helpers');
const { leadingText, detectTask, tokensOf } = require('../server/providers/task');

const t = suite('task-openai-prompt');
const long = 'word '.repeat(40000);   // 200,000 characters, about 50,000 tokens

t.test('an OpenAI-shaped request: its messages are the prompt, text parts included', () => {
    const req = { openai: { messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: [{ type: 'text', text: 'Look at this' }, { type: 'image_url', image_url: { url: 'https://example.com/a.png' } }] },
        { role: 'assistant', content: 'Sure.' },
    ] } };
    const text = leadingText(req);
    assert.ok(text.includes('Be brief.') && text.includes('Look at this') && text.includes('Sure.'), text);
    assert.ok(tokensOf(text) > 1);
});

t.test('a long chat completion weighs heavy and asks for the context it needs', () => {
    const task = detectTask({ operation: 'chat', req: { openai: { messages: [{ role: 'user', content: long }] } }, ctx: {}, route: null });
    assert.ok(task.min_context > 32000, `min_context ${task.min_context}`);
    assert.strictEqual(task.weight, 'heavy');
});

t.test('the direct shape is read as before, and wins when both are there', () => {
    assert.ok(leadingText({ messages: [{ role: 'user', content: 'direct words' }] }).includes('direct words'));
    const both = leadingText({ messages: [{ role: 'user', content: 'direct' }], openai: { messages: [{ role: 'user', content: 'openai' }] } });
    assert.ok(both.includes('direct') && !both.includes('openai'));
    assert.strictEqual(leadingText({}).trim(), '');
});

t.run();
