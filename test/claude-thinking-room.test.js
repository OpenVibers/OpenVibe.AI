'use strict';
// Claude thinks out of max_tokens (12-13: The Rundown's topic pages, max_tokens 400, came back empty from Claude Opus 5.5
// every time after ~4.4 s, so the router fell through to the next offer; the segments, at 1400, answered). An answer cut off
// at the cap (stop_reason max_tokens) with no text and no tool call is asked once more with room; a second empty answer is
// not asked again (the router counts it a failed attempt), and an answer that stopped for another reason is not retried.
const assert = require('assert');
const { createAnthropicProvider } = require('../server/providers/anthropic');

const reply = (body) => ({ ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify(body), json: async () => body });
const thinking = (max) => ({ id: 'm', type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'max_tokens',
    content: [{ type: 'thinking', thinking: 'Weighing the takes…' }], usage: { input_tokens: 900, output_tokens: max } });
const answer = { id: 'm', type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn',
    content: [{ type: 'text', text: '{"headline":"Shrimp take the tank","summary":"Two streamers argued about shrimp."}' }], usage: { input_tokens: 900, output_tokens: 40 } };

(async () => {
    const sent = [];
    const p = createAnthropicProvider({ key: 'anthropic', base_url: 'https://api.anthropic.com/v1' }, { apiKey: 'k',
        fetchImpl: async (url, init) => { const b = JSON.parse(init.body); sent.push(b); return reply(b.max_tokens > 1000 ? answer : thinking(b.max_tokens)); } });
    const r = await p.chat({ model: 'claude-opus-5-5', maxTokens: 400, messages: [{ role: 'user', content: 'The takes…' }] });
    assert.ok(/Shrimp take the tank/.test(r.text), 'an answer, not nothing');
    assert.deepStrictEqual(sent.map((b) => b.max_tokens), [400, 400 + 4096], 'cut off at 400, asked once more with room');

    // Still nothing with room: not asked a third time.
    const again = [];
    const q = createAnthropicProvider({ key: 'anthropic', base_url: 'https://api.anthropic.com/v1' }, { apiKey: 'k',
        fetchImpl: async (url, init) => { const b = JSON.parse(init.body); again.push(b); return reply(thinking(b.max_tokens)); } });
    const empty = await q.chat({ model: 'claude-opus-5-5', maxTokens: 400, messages: [{ role: 'user', content: 'x' }] });
    assert.strictEqual(empty.text, '');
    assert.strictEqual(again.length, 2, 'two asks at most');

    // An empty answer that did not stop at the cap is not retried.
    const once = [];
    const s = createAnthropicProvider({ key: 'anthropic', base_url: 'https://api.anthropic.com/v1' }, { apiKey: 'k',
        fetchImpl: async (url, init) => { once.push(JSON.parse(init.body)); return reply({ ...answer, stop_reason: 'refusal', content: [] }); } });
    await s.chat({ model: 'claude-opus-5-5', maxTokens: 400, messages: [{ role: 'user', content: 'x' }] });
    assert.strictEqual(once.length, 1, 'a refusal is not asked again');
    console.log('claude-thinking-room: an empty answer cut off at the cap is asked once more with room; nothing else is retried');
})().catch((e) => { console.error(e); process.exit(1); });
