'use strict';
// Billing lookup across every advertised client path (plan 242): Chat Completions, Messages, Responses and Gemini, each
// as a plain answer and as a stream, read the id the way that client's SDK does (chatcmpl- / msg_ / resp_ / Gemini
// responseId), and GET /v1/generation with that exact id answers its own run's accounting. Another caller's lookup of
// the same id, and an id that names no run, are 404. Chat and Messages run with an Exchange key and with a service
// token; Responses and Gemini with a service token (an Exchange key is not yet admitted there). Deterministic stub.
const assert = require('assert');
const { boot, request, token, suite, ALL } = require('./helpers');
const { createKeys } = require('../server/platform/keys');

const t = suite('generation-lookup-clients');
let h;
const callers = { key: null, service: { mine: token('live', ALL), theirs: token('blog', ALL) } };

const call = (path, body, tok, headers = {}) => fetch(`${h.base}${path}`, { method: 'POST',
    headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01', ...headers },
    body: JSON.stringify(body) });

/** data: lines of an SSE body, [DONE] dropped. */
const dataOf = (text) => text.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6).trim()).filter((d) => d !== '[DONE]').map((d) => JSON.parse(d));

const chat = { model: 'openvibe', messages: [{ role: 'user', content: 'Say hello' }] };
const messages = { model: 'openvibe', max_tokens: 32, messages: [{ role: 'user', content: 'Say hello' }] };
const responses = { model: 'openvibe', input: 'Say hello' };
const gemini = { contents: [{ role: 'user', parts: [{ text: 'Say hello' }] }] };

// [label, path, body, how the client reads its id from the answer text, the callers that may use the path]
const BOTH = ['key', 'service'];
const PATHS = [
    ['chat', '/v1/chat/completions', chat, (text) => JSON.parse(text).id, BOTH],
    ['chat stream', '/v1/chat/completions', { ...chat, stream: true }, (text) => dataOf(text)[0].id, BOTH],
    ['messages', '/v1/messages', messages, (text) => JSON.parse(text).id, BOTH],
    ['messages stream', '/v1/messages', { ...messages, stream: true }, (text) => dataOf(text).find((d) => d.type === 'message_start').message.id, BOTH],
    ['responses', '/v1/responses', responses, (text) => JSON.parse(text).id, ['service']],
    ['responses stream', '/v1/responses', { ...responses, stream: true }, (text) => dataOf(text).find((d) => d.type === 'response.created').response.id, ['service']],
    ['responses item', '/v1/responses', responses, (text) => JSON.parse(text).output[0].id, ['service']],
    ['gemini', '/v1beta/models/gemini-2.0-flash:generateContent', gemini, (text) => JSON.parse(text).responseId, ['service']],
    ['gemini sse', '/v1beta/models/gemini-2.0-flash:streamGenerateContent?alt=sse', gemini, (text) => dataOf(text)[0].responseId, ['service']],
    ['gemini array', '/v1beta/models/gemini-2.0-flash:streamGenerateContent', gemini, (text) => JSON.parse(text)[0].responseId, ['service']],
];

t.test('boot', async () => {
    h = await boot({ env: { AI_FREE_PROVIDERS: 'stub' } });
    const keys = createKeys({ db: h.db });
    callers.key = {
        mine: (await keys.create('usr_01JAB2C3D4E5F6G7H8J9K0MNPQ', { name: 'mine', monthly_cap_usd: 2, allowed_models: [] })).secret,
        theirs: (await keys.create('usr_01JAB2C3D4E5F6G7H8J9K0MNP1', { name: 'theirs', monthly_cap_usd: 2, allowed_models: [] })).secret,
    };
});

for (const [label, path, body, idOf, who] of PATHS) for (const caller of who) {
    t.test(`${label} (${caller}): the id the client got looks up its own generation, and only for its owner`, async () => {
        const { mine, theirs } = callers[caller];
        const res = await call(path, body, mine);
        const text = await res.text();
        assert.strictEqual(res.status, 200, `${label}: ${text}`);
        const runId = res.headers.get('x-openvibe-run-id');
        assert.match(runId || '', /^run_/, `${label}: the run header`);
        const id = idOf(text);
        assert.ok(typeof id === 'string' && id.length, `${label}: the client sees an id`);
        // Gemini repeats one responseId on every stream chunk, as Google's clients expect.
        if (label === 'gemini sse' || label === 'gemini array') {
            const chunks = label === 'gemini array' ? JSON.parse(text) : dataOf(text);
            assert.ok(chunks.length > 1 && chunks.every((c) => c.responseId === id), `${label}: one responseId on every chunk`);
        }
        const lookup = await request(h.base, 'GET', `/v1/generation?id=${encodeURIComponent(id)}`, { tok: mine });
        assert.strictEqual(lookup.status, 200, `${label} ${id}: ${lookup.text}`);
        assert.strictEqual(lookup.body.data.id, runId, `${label}: the lookup is the run that answered`);
        assert.ok(lookup.body.data.tokens_prompt > 0 && lookup.body.data.tokens_completion > 0, `${label}: its usage`);
        assert.strictEqual(typeof lookup.body.data.total_cost, 'number');
        assert.strictEqual(lookup.headers.get('cache-control'), 'no-store');
        assert.ok(!('output' in lookup.body.data) && !('input' in lookup.body.data), 'no prompt or output in the lookup');
        const other = await request(h.base, 'GET', `/v1/generation?id=${encodeURIComponent(id)}`, { tok: theirs });
        assert.strictEqual(other.status, 404, `${label}: another key never reads it`);
    });
}

t.test('an id that names no run is 404, whatever its prefix', async () => {
    const { mine } = callers.key;
    for (const id of ['resp_run_00000000000000000000000000', 'msg_nothing', 'chatcmpl-nothing', 'run_nothing', 'resp_']) {
        const r = await request(h.base, 'GET', `/v1/generation?id=${encodeURIComponent(id)}`, { tok: mine });
        assert.strictEqual(r.status, 404, `${id}: ${r.text}`);
    }
});

t.test('close', async () => { await h.stop(); });
t.run();
