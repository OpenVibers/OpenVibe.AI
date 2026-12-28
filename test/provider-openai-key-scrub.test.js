'use strict';
// The OpenAI-compatible adapter (kind 'openai') never lets the caller's key into a thrown error: an upstream that
// echoes the key in its refusal, in a raw error page or in the body it answered has it replaced with [redacted] in
// the message, the stack and the saved body, for every operation (chat, complete with and without streaming, embed,
// transcribe, image). A balance refusal keeps its body, so it is still recognised as out of money.
// The review of 12-22: the upstream's words are redacted before they are cut to length (a key cut in half no longer
// matched, so its first part was kept), every failure keeps its retry and failure class, and an error the adapter wrote
// itself is never rewritten (the Gemini safety refusal, under a one-letter test key, read "bloc[redacted]ed").
// The review of b60bd6f: what an error keeps of the upstream is a bounded typed summary, never the provider's body (a key
// 25 levels deep, a masked key and an echoed prompt were kept); the failure class is read from the raw words, apart from
// what is shown; and the last net fails closed on every field (a cause, a detail) while the app's own errors stay as
// they were written.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { suite } = require('./helpers');
const { createOpenAiProvider } = require('../server/providers/openai');
const { createResponsesProvider } = require('../server/providers/responses');
const { createAnthropicProvider } = require('../server/providers/anthropic');
const { AiError } = require('../server/util');
const { ProviderError, insufficientBalance, scrubKey, retryable, postJson, limitUntil } = require('../server/providers/common');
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

t.test('a connection that never left: the key is redacted and the error still says nothing was sent', async () => {
    // main's unreachable() (common.js) marks a request that never left (ECONNREFUSED, ENOTFOUND …) notSent, so the pool
    // does not count it as possibly billed; this branch keeps the runtime's words clean of the key. Both hold together.
    const refused = async () => { throw Object.assign(new Error(`fetch failed for https://x.invalid/v1?key=${KEY} with ${KEY}`), { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) }); };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-scrub-'));
    const file = path.join(dir, 'a.wav');
    fs.writeFileSync(file, Buffer.from('RIFF....WAVEfmt '));
    try {
        const p = createOpenAiProvider({ key: 'o' }, { apiKey: KEY, fetchImpl: refused });
        const calls = {
            chat: () => p.chat(req()),
            streamed: () => p.complete(req({ openai: {}, onDelta: () => {} })),
            transcribe: () => p.transcribe({ filePath: file, model: 'whisper-1', timeoutMs: 3000 }),
            postJson: () => postJson('https://x.invalid/v1', { Authorization: `Bearer ${KEY}` }, {}, { fetchImpl: refused, timeoutMs: 3000 }),
        };
        for (const [label, call] of Object.entries(calls)) {
            const e = await call().then(() => null, x => x);
            assertClean(e, label);
            assert.equal(e.code, 'provider.unreachable', label);
            assert.equal(e.notSent, true, `${label}: a refused connection never left`);
            assert.match(e.message, /^connection failed: .*\[redacted\]/, label);
            assert.equal(retryable(e), true, label);
        }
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

/** A value nested this many levels deep, with the key at the bottom. */
function nest(depth, leaf) { let v = { leak: leaf }; for (let i = 0; i < depth; i += 1) v = { n: v }; return v; }

/** Every own field of an error (also cause, detail, extra and the stack), read through as text. */
function everything(e) {
    return Object.getOwnPropertyNames(e).map((n) => {
        const v = e[n];
        if (typeof v === 'string') return v;
        try { return JSON.stringify(v, (k, x) => (x instanceof Error ? { message: x.message, stack: x.stack, cause: x.cause, ...x } : x)); } catch { return '<unreadable>'; }
    }).join('\n');
}

t.test('canonical app refusals and typed upstream outcomes across adapters, fail-closed retention: typed upstream outcomes across adapters', async () => {
    const masked = `sk-proj-****************${KEY.slice(-4)}`;
    const loud = { error: {
        message: `Incorrect API key provided: ${masked}. ${'More words. '.repeat(200)}`,
        type: 'invalid_request_error', code: 'invalid_api_key', param: null,
        key: KEY, prompt: 'the caller asked about their diagnosis', deep: nest(25, KEY),
    } };
    // 1. Typed upstream outcomes, across every adapter that reaches postJson (and the stream's own refusals).
    const anth = (fetchImpl) => createAnthropicProvider({ key: 'anthropic', base_url: 'https://api.anthropic.com/v1' }, { apiKey: KEY, fetchImpl });
    const calls = {
        'openai chat': () => createOpenAiProvider({ key: 'o' }, { apiKey: KEY, fetchImpl: answer(401, loud) }).chat(req()),
        'openai streamed': () => createOpenAiProvider({ key: 'o' }, { apiKey: KEY, fetchImpl: answer(401, loud) }).complete(req({ openai: {}, onDelta: () => {} })),
        'openai stream event': () => createOpenAiProvider({ key: 'o' }, { apiKey: KEY, fetchImpl: streamOf([loud]) }).complete(req({ openai: {}, onDelta: () => {} })),
        responses: () => createResponsesProvider({ key: 'r' }, { apiKey: KEY, fetchImpl: answer(401, loud) }).chat(req()),
        anthropic: () => anth(answer(401, { type: 'error', ...loud })).chat(req({ model: 'claude-haiku-4-5' })),
    };
    for (const [label, call] of Object.entries(calls)) {
        const e = await call().then(() => null, x => x);
        assert.ok(e instanceof ProviderError, `${label}: ${e}`);
        const all = everything(e);
        for (const leak of [KEY, KEY.slice(0, 12), masked, 'diagnosis']) assert.ok(!all.includes(leak), `${label}: kept ${leak === KEY ? 'the key' : leak}`);
        assert.ok(e.message.length <= 500, `${label}: message of ${e.message.length} characters`);
        assert.match(e.message, /^Incorrect API key provided: \[redacted\]/, label);
        assert.deepEqual(Object.keys(e.body), ['error'], label);
        assert.deepEqual(Object.keys(e.body.error).sort(), ['code', 'message', 'type'], `${label}: only the typed summary is kept`);
        assert.equal(e.body.error.code, 'invalid_api_key', label);
        assert.equal(e.body.error.type, 'invalid_request_error', label);
        assert.ok(e.body.error.message.length <= 500, label);
        assert.equal(e.failureClass, 'auth', label);
        assert.equal(classifyFailure(e).class, 'auth', label);
        assert.equal(e.status, label === 'openai stream event' ? null : 401, label);
    }
});

t.test('canonical app refusals and typed upstream outcomes across adapters, fail-closed retention: the class is read apart from what is shown', async () => {
    // 2. The class is read from the provider's raw words, apart from what is shown: words past the 500-character cut
    //    still say the model is gone, or the account is out of money.
    const far = (words) => ({ error: { message: `${'Context. '.repeat(80)}${words} (key ${KEY})` } });
    const gone = await createOpenAiProvider({ key: 'o' }, { apiKey: KEY, fetchImpl: answer(404, far('The model gpt-x does not exist')) }).chat(req()).then(() => null, x => x);
    assert.ok(gone.message.length <= 500 && !/does not exist/.test(gone.message), 'the shown message is cut');
    assert.equal(classifyFailure(gone).class, 'gone');
    const broke = await createOpenAiProvider({ key: 'o' }, { apiKey: KEY, fetchImpl: answer(429, far('You exceeded your current quota')) }).chat(req()).then(() => null, x => x);
    assert.ok(broke.message.length <= 500 && !/quota/.test(broke.message));
    assert.ok(insufficientBalance(broke), 'still out of money');
    assert.equal(classifyFailure(broke).class, 'balance');
    // ... and a scrub of what is shown never changes it.
    scrubKey(Object.assign(broke, { message: `${broke.message} ${KEY}` }), KEY);
    assert.equal(classifyFailure(broke).class, 'balance');
});

t.test('canonical app refusals and typed upstream outcomes across adapters, fail-closed retention: canonical app refusals', async () => {
    // 3. The app's own refusals come out exactly as written: the Gemini sentence keeps only Gemini's machine word, and an
    //    AiError (a localized message, its code, status, detail and extra) passes through untouched, the same object.
    const gemini = { key: 'gemini', kind: 'openai', base_url: 'https://generativelanguage.googleapis.com/v1beta/openai' };
    const odd = await createOpenAiProvider(gemini, { apiKey: KEY, fetchImpl: answer(200, { promptFeedback: { blockReason: `blocked for ${KEY}: see the console` }, candidates: [] }) })
        .image({ model: 'gemini-2.5-flash-image', prompt: 'x' }).then(() => null, x => x);
    assert.equal(odd.message, 'the picture was blocked by Gemini\'s safety rules');
    assert.equal(odd.code, 'provider.refused');
    const app = new AiError(422, 'input.invalid', 'Nommez le modèle comme votre ordinateur le liste', { field: 'model' });
    const before = { message: app.message, stack: app.stack, status: app.status, code: app.code, detail: app.detail, extra: app.extra, name: app.name };
    assert.equal(scrubKey(app, 'mod'), app);   // a short key inside its words (modèle) is not the key
    assert.deepEqual({ message: app.message, stack: app.stack, status: app.status, code: app.code, detail: app.detail, extra: app.extra, name: app.name }, before);
    const effort = await createOpenAiProvider({ key: 'o' }, { apiKey: 'k', fetchImpl: answer(200, {}) }).chat(req({ effort: 'bogus' })).then(() => null, x => x);
    assert.ok(effort instanceof AiError, `${effort}`);
    assert.equal(effort.status, 422);
    assert.equal(effort.code, 'input.invalid');
    assert.match(effort.message, /^effort must be /);
});

t.test('canonical app refusals and typed upstream outcomes across adapters, fail-closed retention: fail-closed retention', async () => {
    // 4. The last net fails closed on every field it keeps: a body too deep to walk, one that cannot be read, a cause,
    //    a detail. Status, code and class stay.
    const deep = new ProviderError('upstream said no', { status: 400, code: 'provider.http', body: { error: { code: 'bad', message: 'no', deep: nest(25, KEY) } } });
    scrubKey(deep, KEY);
    assert.deepEqual(deep.body, { error: { code: 'bad', message: 'no' } });
    assert.equal(deep.message, 'upstream said no');
    const cyclic = { error: { message: `no ${KEY}` } };
    cyclic.self = cyclic;
    const loop = new ProviderError('no', { status: 502, body: cyclic });
    scrubKey(loop, KEY);
    assert.ok(!everything(loop).includes(KEY) && !everything(loop).includes('<unreadable>'));
    assert.equal(loop.body.error.message, 'no [redacted]');
    const caused = Object.assign(new Error('fetch failed', { cause: new Error(`connect refused https://x.invalid/?key=${KEY}`) }), { code: 'provider.unreachable', status: null });
    scrubKey(caused, KEY);
    assert.ok(!everything(caused).includes(KEY), 'cause');
    assert.equal(caused.message, 'fetch failed');
    assert.equal(caused.code, 'provider.unreachable');
    const detailed = new AiError(502, 'provider.http', 'the provider refused', { raw: `Bearer ${KEY}` });
    detailed.detail = `refused for ${KEY}`;
    scrubKey(detailed, KEY);
    assert.ok(!everything(detailed).includes(KEY), 'detail and extra');
    assert.equal(detailed.status, 502);
    assert.equal(detailed.code, 'provider.http');
    assert.equal(detailed.message, 'the provider refused');
});

t.test('a hostile refusal page is redacted in linear time (a person\'s own endpoint may answer 8 MB)', async () => {
    // The masked-echo shape ran as /\b(?:sk|rk|pk|ak)-[A-Za-z0-9_-]*\*{3,}…/ over the whole upstream text and was tried
    // again from every "sk-" to the end of the run: 120 KB of "sk-sk-…" held the event loop for seconds (quadratic),
    // where the release before took a millisecond. It must stay linear, and still redact a masked echo.
    const masked = `sk-proj-****************${KEY.slice(-4)}`;
    const flood = 'sk-'.repeat(40000);
    const provider = (payload) => createOpenAiProvider({ key: 'own', kind: 'openai', capabilities: ['chat'] }, { apiKey: KEY, fetchImpl: answer(400, payload) });
    for (const [label, payload] of [['page', `Incorrect API key provided: ${masked} ${flood}`], ['json', { error: { message: `Incorrect API key provided: ${masked} ${flood}`, code: 'invalid_api_key' } }]]) {
        const t0 = Date.now();
        const e = await provider(payload).chat(req()).catch(x => x);
        const took = Date.now() - t0;
        assert.ok(e instanceof ProviderError, `${label}: ${e}`);
        assert.ok(took < 1500, `${label}: a 120 KB refusal took ${took} ms to redact`);
        assert.ok(!everything(e).includes(masked) && !everything(e).includes(KEY), `${label}: kept the masked key`);
        assert.ok(e.message.includes('Incorrect API key provided: [redacted]'), `${label}: ${e.message.slice(0, 80)}`);
        assert.ok(e.message.length <= 510, `${label}: the message is cut`);
        assert.equal(classifyFailure(e).class, 'auth', label);
    }
});

t.test('a usage limit that echoes the key is still a dated pause (main\'s limitUntil, fitted to the class read from raw words)', async () => {
    // origin/main (#1081) reads a usage limit's date ("You will regain access on …") into the balance class's `until`, and
    // the circuit stays open until it. The class an upstream refusal carries (failureClass) returned before that and lost
    // the date, so a key echoed in a limit answer was retried after the hour's cooldown instead of paused until the date.
    const LIMIT = `You have reached your specified workspace API usage limits for ${KEY}. You will regain access on 2027-01-01 at 00:00 UTC.`;
    const body = { type: 'error', error: { type: 'invalid_request_error', message: LIMIT } };
    const openai = createOpenAiProvider({ key: 'own', kind: 'openai', capabilities: ['chat'] }, { apiKey: KEY, fetchImpl: answer(400, body) });
    const anth = createAnthropicProvider({ key: 'anthropic', base_url: 'https://api.anthropic.com/v1' }, { apiKey: KEY, fetchImpl: answer(400, body) });
    for (const [label, call] of [['openai chat', () => openai.chat(req())], ['anthropic chat', () => anth.chat(req({ model: 'claude-haiku-5-5' }))]]) {
        const e = await call().catch(x => x);
        assert.ok(e instanceof ProviderError, `${label}: ${e}`);
        assert.ok(!everything(e).includes(KEY), `${label}: kept the key`);
        assert.equal(e.failureClass, 'balance', label);
        const c = classifyFailure(e);
        assert.equal(c.class, 'balance', label);
        assert.equal(c.until, Date.UTC(2027, 0, 1), `${label}: the named date is lost`);
        // What the circuit keeps as last_error (providers/index.js) still names the date, so pausedUntil() agrees.
        assert.equal(limitUntil({ message: String(c.message).slice(0, 500) }), Date.UTC(2027, 0, 1), label);
    }
});

t.run();
