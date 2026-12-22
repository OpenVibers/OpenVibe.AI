'use strict';
// The OpenAI-compatible adapter (kind 'openai') never lets the caller's key into a thrown error: an upstream that
// echoes the key in its refusal, in a raw error page or in the body it answered has it replaced with [redacted] in
// the message, the stack and the saved body, for every operation (chat, complete with and without streaming, embed,
// transcribe, image). A balance refusal keeps its body, so it is still recognised as out of money.
// The review of 12-22: the upstream's words are redacted before they are cut to length (a key cut in half no longer
// matched, so its first part was kept), every failure keeps its retry and failure class, and an error the adapter wrote
// itself is never rewritten (the Gemini safety refusal, under a one-letter test key, read "bloc[redacted]ed").

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { suite } = require('./helpers');
const { createOpenAiProvider } = require('../server/providers/openai');
const { ProviderError, insufficientBalance, scrubKey, retryable, postJson } = require('../server/providers/common');
const { classifyFailure } = require('../server/providers/failure');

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

/** A fetchImpl whose answer is a stream of server-sent events (the body of a streamed completion). */
function streamOf(events) {
    return async () => ({
        ok: true, status: 200,
        body: new ReadableStream({ start(c) { for (const e of events) c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(e)}\n\n`)); c.close(); } }),
        text: async () => '',
    });
}

/** The first part of the key (half of it) is not anywhere in the error either. */
function assertNoPart(e, label) {
    const part = KEY.slice(0, 12);
    assert.ok(!e.message.includes(part), `${label}: part of the key in the message: ${e.message.slice(-60)}`);
    assert.ok(!String(e.stack).includes(part), `${label}: part of the key in the stack`);
    assert.ok(!JSON.stringify(e.body || {}).includes(part), `${label}: part of the key in the body`);
}

t.test('a key that straddles the cut is redacted before the text is cut', async () => {
    // postJson keeps 200 characters of a raw page, transcribe 300, a streamed error 300: each page puts the key across it.
    const page = (cut) => `${'x'.repeat(cut - 10)} Bearer ${KEY} rest of the page`;
    const p = createOpenAiProvider({ key: 'o' }, { apiKey: KEY, fetchImpl: answer(502, page(200)) });
    for (const [label, call] of Object.entries({ chat: () => p.chat(req()), streamed: () => p.complete(req({ openai: {}, onDelta: () => {} })), embed: () => p.embed({ model: 'm', input: ['hi'], timeoutMs: 3000 }) })) {
        const e = await call().then(() => null, x => x);
        assert.ok(e instanceof ProviderError, `${label}: ${e}`);
        assert.equal(e.status, 502, label);
        assertNoPart(e, label);
        assert.ok(retryable(e), `${label}: a 502 is still retried`);
        assert.equal(classifyFailure(e).class, 'transient', label);
    }

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-scrub-'));
    const file = path.join(dir, 'a.wav');
    fs.writeFileSync(file, Buffer.from('RIFF....WAVEfmt '));
    try {
        const tp = createOpenAiProvider({ key: 'o' }, { apiKey: KEY, fetchImpl: answer(503, page(300 - 'Transcribe HTTP 503: '.length)) });
        const e = await tp.transcribe({ filePath: file, model: 'whisper-1', timeoutMs: 3000 }).then(() => null, x => x);
        assert.equal(e.status, 503);
        assertNoPart(e, 'transcribe');
        assert.ok(retryable(e), 'transcribe: a 503 is still retried');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }

    const sp = createOpenAiProvider({ key: 'o' }, { apiKey: KEY, fetchImpl: streamOf([{ error: { message: page(300) } }]) });
    const e = await sp.complete(req({ openai: {}, onDelta: () => {} })).then(() => null, x => x);
    assert.equal(e.code, 'provider.http');
    assertNoPart(e, 'stream chunk');
});

t.test('postJson redacts the credential it sent (any auth header) before it cuts the page', async () => {
    const page = `${'y'.repeat(190)} ${KEY} and more`;
    for (const headers of [{ Authorization: `Bearer ${KEY}` }, { 'x-api-key': KEY }, { 'x-goog-api-key': KEY }]) {
        const e = await postJson('https://upstream.invalid/x', headers, {}, { fetchImpl: answer(500, page) }).then(() => null, x => x);
        assert.equal(e.status, 500);
        assertNoPart(e, Object.keys(headers)[0]);
        assert.ok(retryable(e));
    }
});

t.test('every failure keeps its class after redaction', async () => {
    const cases = [
        [429, { error: { message: `Rate limit reached for ${KEY}`, code: 'rate_limit_exceeded' } }, 'rate_limit', true],
        [402, { error: { message: `Insufficient Balance on ${KEY}` } }, 'balance', false],
        [401, echo, 'auth', false],
        [503, `<html>upstream down for ${KEY}</html>`, 'transient', true],
        [404, { error: { message: `The model gpt-x does not exist (key ${KEY})` } }, 'gone', false],
    ];
    for (const [status, payload, cls, retry] of cases) {
        const p = createOpenAiProvider({ key: 'o' }, { apiKey: KEY, fetchImpl: answer(status, payload) });
        const e = await p.chat(req()).then(() => null, x => x);
        assertClean(e, `${status}`);
        assert.equal(e.status, status);
        assert.equal(classifyFailure(e).class, cls, `${status}: ${e.message}`);
        assert.equal(retryable(e), retry, `${status} retry`);
    }
    // A gateway that refuses json_schema (and echoes the key) still steps down to json_object, then answers.
    let calls = 0;
    const steps = createOpenAiProvider({ key: 'o' }, { apiKey: KEY, fetchImpl: async (url, init) => {
        calls += 1;
        const body = JSON.parse(init.body);
        if (body.response_format && body.response_format.type === 'json_schema') return { ok: false, status: 400, text: async () => JSON.stringify({ error: { message: `response_format json_schema is not supported (key ${KEY})` } }) };
        return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: '{"a":1}' } }], usage: {} }) };
    } });
    const r = await steps.chat(req({ json: { schema: { type: 'object', properties: { a: { type: 'number' } } } } }));
    assert.equal(r.text, '{"a":1}');
    assert.ok(calls >= 2, 'it stepped down after the refusal');
});

t.test('a short (made-up) key never rewrites the words that classify a failure', async () => {
    // A streamed error has no status: its words alone say it was the key. Under the key "k" they read "[redacted]ey".
    const p = createOpenAiProvider({ key: 'o' }, { apiKey: 'k', fetchImpl: streamOf([{ error: { message: 'Incorrect API key provided: k' } }]) });
    const e = await p.complete(req({ openai: {}, onDelta: () => {} })).then(() => null, x => x);
    assert.equal(e.message, 'Incorrect API key provided: [redacted]');
    assert.equal(classifyFailure(e).class, 'auth');
});

t.test('an error the adapter wrote itself comes out exactly as it was written', async () => {
    const gemini = { key: 'gemini', kind: 'openai', base_url: 'https://generativelanguage.googleapis.com/v1beta/openai' };
    const blocked = createOpenAiProvider(gemini, { apiKey: 'k', fetchImpl: answer(200, { promptFeedback: { blockReason: 'SAFETY' }, candidates: [] }) });
    const e = await blocked.image({ model: 'gemini-2.5-flash-image', prompt: 'x' }).then(() => null, x => x);
    assert.ok(e instanceof ProviderError);
    assert.equal(e.message, 'the picture was blocked by Gemini\'s safety rules (SAFETY)');
    assert.equal(e.code, 'provider.refused');
    const empty = createOpenAiProvider({ key: 'o' }, { apiKey: 'a', fetchImpl: answer(200, { data: [] }) });
    const e2 = await empty.image({ model: 'gpt-image-1', prompt: 'x' }).then(() => null, x => x);
    assert.equal(e2.message, 'image response has no data');
    assert.equal(e2.code, 'provider.output');
    const own = new ProviderError('image model is not configured', { code: 'provider.model', body: { why: 'no model' } });
    const body = own.body;
    assert.equal(scrubKey(own, 'mo'), own);
    assert.equal(own.message, 'image model is not configured');
    assert.equal(own.body, body, 'the body is the same object when nothing was in it');
});

t.run();
