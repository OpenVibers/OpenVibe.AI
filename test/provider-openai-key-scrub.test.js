'use strict';
// The OpenAI-compatible adapter (kind 'openai') never lets the caller's key into a thrown error: an upstream that
// echoes the key in its refusal, in a raw error page or in the body it answered has it replaced with [redacted] in
// the message, the stack and the saved body, for every operation (chat, complete with and without streaming, embed,
// transcribe, image). A balance refusal keeps its body, so it is still recognised as out of money.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { suite } = require('./helpers');
const { createOpenAiProvider } = require('../server/providers/openai');
const { ProviderError, insufficientBalance, scrubKey } = require('../server/providers/common');

const t = suite('provider-openai-key-scrub');
// A made-up key, built at run time so no key-shaped literal sits in the file (not a secret).
const KEY = ['sk', 'compat', 'placeholder', String(1234567890)].join('-');
const req = (extra = {}) => ({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 50, timeoutMs: 3000, model: 'gpt-4.1-mini', ...extra });

/** A fetchImpl that answers every call with this status and payload (an object as JSON, a string as is). */
function answer(status, payload) {
    return async () => {
        const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
        return { ok: status >= 200 && status < 300, status, text: async () => text };
    };
}

function assertClean(e, label) {
    assert.ok(e instanceof ProviderError, `${label}: ${e}`);
    assert.ok(!e.message.includes(KEY), `${label} message: ${e.message}`);
    assert.ok(!String(e.stack).includes(KEY), `${label} stack`);
    assert.ok(!JSON.stringify(e.body || {}).includes(KEY), `${label} body`);
}

const echo = { error: { message: `Incorrect API key provided: ${KEY}. You can find your API key at https://platform.openai.com.`, code: 'invalid_api_key', key: KEY } };

t.test('chat, complete, embed and image: an echoed key is redacted in the message, stack and body', async () => {
    const p = createOpenAiProvider({ key: 'o' }, { apiKey: KEY, fetchImpl: answer(401, echo) });
    const calls = {
        chat: () => p.chat(req()),
        summarize: () => p.summarize(req()),
        complete: () => p.complete(req({ openai: {} })),
        embed: () => p.embed({ model: 'text-embedding-3-small', input: ['hi'], timeoutMs: 3000 }),
        image: () => p.image({ model: 'gpt-image-1', prompt: 'a cat', timeoutMs: 3000 }),
    };
    for (const [label, call] of Object.entries(calls)) {
        const e = await call().then(() => null, x => x);
        assertClean(e, label);
        assert.equal(e.code, 'provider.auth', label);
        assert.match(e.message, /Incorrect API key provided: \[redacted\]/, label);
        assert.equal(e.body.error.code, 'invalid_api_key', `${label}: the rest of the body is kept`);
    }
});

t.test('a raw error page and a streamed refusal are redacted too', async () => {
    const raw = createOpenAiProvider({ key: 'o' }, { apiKey: KEY, fetchImpl: answer(502, `<html>bad gateway for Bearer ${KEY}</html>`) });
    const e = await raw.chat(req()).then(() => null, x => x);
    assertClean(e, 'raw');
    assert.equal(e.status, 502);
    const streamed = await raw.complete(req({ openai: {}, onDelta: () => {} })).then(() => null, x => x);
    assertClean(streamed, 'streamed');
    const auth = createOpenAiProvider({ key: 'o' }, { apiKey: KEY, fetchImpl: answer(401, echo) });
    const e2 = await auth.complete(req({ openai: {}, onDelta: () => {} })).then(() => null, x => x);
    assertClean(e2, 'streamed json');
});

t.test('transcribe: the upstream text in the error is redacted', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-scrub-'));
    const file = path.join(dir, 'a.wav');
    fs.writeFileSync(file, Buffer.from('RIFF....WAVEfmt '));
    try {
        const p = createOpenAiProvider({ key: 'o' }, { apiKey: KEY, fetchImpl: answer(401, `invalid key ${KEY}`) });
        const e = await p.transcribe({ filePath: file, model: 'whisper-1', timeoutMs: 3000 }).then(() => null, x => x);
        assertClean(e, 'transcribe');
        assert.match(e.message, /\[redacted\]/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

t.test('a balance refusal that echoes the key is still a balance refusal', async () => {
    const p = createOpenAiProvider({ key: 'o' }, { apiKey: KEY, fetchImpl: answer(429, { error: { message: `key ${KEY}: You exceeded your current quota`, code: 'insufficient_quota' } }) });
    const e = await p.chat(req()).then(() => null, x => x);
    assertClean(e, 'balance');
    assert.ok(insufficientBalance(e));
});

t.test('scrubKey leaves an error alone without a key, and a call without a key still fails plainly', async () => {
    const plain = new ProviderError('nope', { status: 400, body: { error: { message: 'nope' } } });
    assert.equal(scrubKey(plain, ''), plain);
    assert.equal(plain.message, 'nope');
    const p = createOpenAiProvider({ key: 'o' }, { fetchImpl: answer(400, { error: { message: 'bad request' } }) });
    const e = await p.chat(req()).then(() => null, x => x);
    assert.equal(e.message, 'bad request');
});

t.run();
