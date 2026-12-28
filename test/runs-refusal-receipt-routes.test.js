'use strict';
// The refusal receipt (test/runs-refusal-receipt.test.js) is written inside runs.create, so every route that makes a run
// can be refused with one. The caller only finds it by the X-OpenVibe-Receipt-Id header (or receipt_id in a problem), so
// each route that answers a refused run names it: the direct operations and research (problem+json), the
// OpenAI-compatible embeddings and images (problem+json), rerank and speech (OpenAI error shape), and the audio lines
// (transcribe, over this service's own runs with a stand-in Media).
// Before 12-23 only /api/v1/runs, /v1/chat/completions and /v1/messages did; the others wrote a receipt nobody could find.
const assert = require('assert');
const http = require('http');
const express = require('express');
const { audioLinesRouter } = require('../server/api/audio-lines');
const { boot, request, token, suite, ALL } = require('./helpers');

const t = suite('runs-refusal-receipt-routes');
const chat = token('chat', ['ai.run.create', 'ai.run.read']);
const staff = token('ops', ALL);
let h;

const post = (path, body, tok = chat) => fetch(`${h.base}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

async function named(res, label) {
    const text = await res.text();
    const id = res.headers.get('x-openvibe-receipt-id');
    assert.ok(res.status >= 400 && res.status < 500, `${label}: ${res.status} ${text.slice(0, 300)}`);
    assert.match(String(id), /^rcpt_[0-9A-HJKMNP-TV-Z]{26}$/, `${label}: no receipt header (${res.status} ${text.slice(0, 300)})`);
    const read = await request(h.base, 'GET', `/v1/receipts/${id}`, { tok: staff });
    assert.strictEqual(read.status, 200, `${label}: ${JSON.stringify(read.body)}`);
    assert.strictEqual(read.body.receipt.status, 'refused', label);
    assert.strictEqual(read.body.receipt.run_id, null, label);
    return { id, text };
}

t.test('boot', async () => { h = await boot(); });

t.test('the direct operations and research name the receipt in the header, as the problem does', async () => {
    const res = await post('/api/v1/chat?wait=5000', { messages: [] });
    const { id, text } = await named(res, '/api/v1/chat');
    assert.strictEqual(JSON.parse(text).receipt_id, id);
    const gen = await post('/api/v1/generate?wait=5000', { prompt: 7 });
    await named(gen, '/api/v1/generate');
});

t.test('the OpenAI-compatible embeddings and images routes name the receipt', async () => {
    await named(await post('/v1/embeddings', { model: 'openvibe', input: 123 }), '/v1/embeddings');
    await named(await post('/v1/images/generations', { model: 'openvibe', size: 'big', prompt: 'a cat' }), '/v1/images/generations');
});

t.test('rerank and speech (the OpenAI error shape) name the receipt', async () => {
    const rerank = await post('/v1/rerank', { query: 'cats', documents: ['a cat', 'a dog'], max_cost_usd: true });
    const r = await named(rerank, '/v1/rerank');
    assert.ok(JSON.parse(r.text).error, 'the OpenAI error shape is kept');
    const speech = await post('/v1/audio/speech', { model: 'tts-1', input: 'hello', voice: 'gm_puck', max_cost_usd: true });
    const s = await named(speech, '/v1/audio/speech');
    assert.ok(JSON.parse(s.text).error, 'the OpenAI error shape is kept');
});

t.test('the audio lines name the receipt of a run refused before it was made', async () => {
    // The router over this service's real runs; Media says the object reads, so the refusal is runs.create's own
    // (x_openvibe.on_behalf_of is not a SubjectRef: 422 once live.media.transcribe is known).
    const OID = 'med_0123456789ABCDEFGHJKMNPQRS';
    const app = express();
    app.use(express.json());
    const auth = { appOrCap: () => (req, _res, next) => { req.principal = { sub: 'svc:chat', subject: { type: 'service', id: 'chat' }, cap: ['ai.run.create'], ns: ['*'] }; req.ov = {}; next(); } };
    const mediaStore = { access: async (id) => id === OID, downloadUrl: async () => 'https://media.test/signed', object: async () => ({ id: OID, app_id: 'ai', owner: { subject: null } }) };
    app.use(audioLinesRouter({ runs: h.runs, auth, config: { runs: { maxWaitMs: 1000 } }, log: { warn: () => {} }, mediaStore }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/v1/audio/transcribe`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ object_id: OID, lang: 'auto', x_openvibe: { on_behalf_of: { type: 'user', id: 'nobody' } } }) });
        const r = await named(res, '/v1/audio/transcribe');
        assert.ok(JSON.parse(r.text).error, 'the OpenAI error shape is kept');
    } finally {
        await new Promise((r) => server.close(r));
    }
});

t.test('a refusal before the workflow is known still has no receipt header', async () => {
    const res = await post('/v1/embeddings', { model: 'openvibe', input: 'x', dimensions: 3 });
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.headers.get('x-openvibe-receipt-id'), null);
});

t.test('close', async () => { await h.stop(); });
t.run();
