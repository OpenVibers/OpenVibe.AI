'use strict';
// Gemini 3.x and Google's -latest aliases count thinking against maxOutputTokens (12-05: a 64-token limit came back
// with 61 thought tokens and no text, so every vision test said "the provider answered with nothing"). The adapter
// defaults to the newest-Flash alias, gives thinking room on top of the caller's limit with a LOW level when none is
// set, and asks once more with four times the room when an answer is still cut off before any text. The fake below
// behaves like Gemini: thoughts are taken from the limit first.
const assert = require('assert');
const { createGeminiProvider } = require('../server/providers/gemini');

const sent = [];
function fakeGemini({ thoughts = 600 } = {}) {
    return async (url, init) => {
        const body = JSON.parse(init.body);
        sent.push({ url, body });
        const limit = (body.generationConfig && body.generationConfig.maxOutputTokens) || 8192;
        const left = limit - thoughts;
        const parts = left > 5 ? [{ thought: true, text: 'thinking' }, { text: 'Four equal sides, vivid red.' }] : [];
        const json = { candidates: [{ content: { parts }, finishReason: left > 5 ? 'STOP' : 'MAX_TOKENS' }],
            usageMetadata: { promptTokenCount: 9, candidatesTokenCount: left > 5 ? 7 : 0, thoughtsTokenCount: Math.min(thoughts, limit) }, modelVersion: 'gemini-3.8-flash' };
        return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify(json), json: async () => json };
    };
}

(async () => {
    // Nothing names a model: the newest-Flash alias, with thinking room on top of the caller's 64 tokens.
    const p = createGeminiProvider({ key: 'gemini' }, { apiKey: 'k', fetchImpl: fakeGemini() });
    const r = await p.chat({ messages: [{ role: 'user', content: 'Describe a red square.' }], maxTokens: 64 });
    assert.strictEqual(r.text, 'Four equal sides, vivid red.', 'an answer, not nothing');
    assert.match(sent[0].url, /\/models\/gemini-flash-latest:generateContent$/, 'the default is the newest-Flash alias');
    assert.strictEqual(sent[0].body.generationConfig.maxOutputTokens, 64 + 1024, 'thinking room on top of the limit');
    assert.strictEqual(sent[0].body.generationConfig.thinkingConfig.thinkingLevel, 'LOW', 'a low level when none was set');
    assert.strictEqual(sent.length, 1);

    // Thinking that outgrows the room: once more with four times as much.
    sent.length = 0;
    const big = createGeminiProvider({ key: 'gemini' }, { apiKey: 'k', fetchImpl: fakeGemini({ thoughts: 2000 }) });
    const r2 = await big.chat({ messages: [{ role: 'user', content: 'Think hard.' }], maxTokens: 64 });
    assert.strictEqual(r2.text, 'Four equal sides, vivid red.');
    assert.strictEqual(sent.length, 2, 'asked once more');
    assert.deepStrictEqual([r2.usage.input, r2.usage.output, r2.usage.reasoning], [18, 7, 1088 + 2000]);
    assert.strictEqual(sent[1].body.generationConfig.maxOutputTokens, (64 + 1024) * 4);

    // The retry after a measured, cut-off first call fails: the failure is the provider's own, and it carries the first
    // call's spend for the pool to log once.
    let calls = 0;
    const cutOff = { candidates: [{ content: { parts: [] }, finishReason: 'MAX_TOKENS' }], usageMetadata: { promptTokenCount: 31, candidatesTokenCount: 0, thoughtsTokenCount: 4 }, modelVersion: 'gemini-3.8-flash-0412' };
    const broken = createGeminiProvider({ key: 'gemini' }, { apiKey: 'k', fetchImpl: async () => (++calls === 1
        ? { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify(cutOff), json: async () => cutOff }
        : { ok: false, status: 503, headers: new Map(), text: async () => '{"error":{"message":"overloaded"}}', json: async () => ({ error: { message: 'overloaded' } }) }) });
    const failed = await broken.chat({ messages: [{ role: 'user', content: 'Think hard.' }], maxTokens: 64 }).then(() => null, (e) => e);
    assert.ok(failed, 'the failed retry is still a failure');
    assert.strictEqual(calls, 2);
    assert.strictEqual(failed.status, 503, 'the provider\'s own error, not a masked one');
    assert.deepStrictEqual([failed.measuredUsage.input, failed.measuredUsage.output, failed.measuredUsage.reasoning], [31, 0, 4]);
    assert.strictEqual(failed.measuredUsage.model, 'gemini-3.8-flash-0412', 'the measured call keeps the model that answered it');

    // Another model answers the second call (the alias moved): each call keeps its own usage and model, never one sum.
    const moved = { candidates: [{ content: { parts: [{ text: 'Four equal sides.' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 31, candidatesTokenCount: 5, thoughtsTokenCount: 2 }, modelVersion: 'gemini-3.9-flash' };
    let turns = 0;
    const hop = createGeminiProvider({ key: 'gemini' }, { apiKey: 'k', fetchImpl: async () => {
        const json = ++turns === 1 ? cutOff : moved;
        return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify(json), json: async () => json };
    } });
    const both = await hop.chat({ messages: [{ role: 'user', content: 'Think hard.' }], maxTokens: 64 });
    assert.strictEqual(turns, 2);
    assert.deepStrictEqual([both.model, both.usage.input, both.usage.output, both.usage.reasoning], ['gemini-3.9-flash', 31, 5, 2]);
    assert.deepStrictEqual([both.measuredUsage.model, both.measuredUsage.input, both.measuredUsage.output, both.measuredUsage.reasoning], ['gemini-3.8-flash-0412', 31, 0, 4]);

    // A 2.x model is left as it was (no added room).
    sent.length = 0;
    const old = createGeminiProvider({ key: 'gemini', default_model: 'gemini-2.0-flash' }, { apiKey: 'k', fetchImpl: fakeGemini({ thoughts: 0 }) });
    await old.chat({ messages: [{ role: 'user', content: 'Hi' }], maxTokens: 64 });
    assert.strictEqual(sent[0].body.generationConfig.maxOutputTokens, 64);

    // The effort policy reads the -latest aliases as the current family.
    const effort = require('../server/effort/providers');
    const body = {};
    effort.apply(body, { model: 'gemini-flash-latest', effort: 'medium' }, { kind: 'gemini' });
    assert.ok(body.generationConfig && body.generationConfig.thinkingConfig && body.generationConfig.thinkingConfig.thinkingLevel, 'a thinking level for the alias');

    console.log('gemini thinking room: newest-Flash default, room for thinking, one retry when cut off, aliases think by level');
})().catch((e) => { console.error(e); process.exit(1); });
