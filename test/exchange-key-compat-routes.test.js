'use strict';
// An Exchange key opens every model route the API lists (12-28: /v1/responses, /v1/moderations, /v1/rerank and
// /v1/audio/transcriptions answered 403 exchange.key_scope), with the same hold, ceiling, idempotency and settlement as
// /v1/chat/completions:
//   - each settles the key's hold at what its runs really cost, to the nano-USD (a /v1/responses stream too);
//   - moderation's runs share the request's max_cost_usd, and an Idempotency-Key replays all of them without a charge;
//   - a key's replay holds nothing, so it may only hand back runs that exist: it never makes one (runs.create, 409);
//   - a transcription's run is held to the key's hold, though its body is a form;
//   - a key that lists its models cannot call a route that picks its own model.
const assert = require('node:assert/strict');
const { boot, suite } = require('./helpers');
const { createKeys } = require('../server/platform/keys');

const t = suite('exchange-key-compat-routes');
const OWNER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNRS';
// What each run costs: an amount a rounding to the micro-dollar would lose.
const COST = 0.000000123;
let h, keys;
const created = [];
// A test may hold one run's creation back, or refuse it, by its idempotency key.
let gate = null;

const call = (secret, path, body, headers = {}) => fetch(`${h.base}${path}`, { method: 'POST',
    headers: { authorization: `Bearer ${secret}`, ...(body instanceof FormData ? {} : { 'content-type': 'application/json' }), ...headers },
    body: body instanceof FormData ? body : JSON.stringify(body) });
const newKey = async (name, allowed = []) => {
    const made = await keys.create(OWNER, { name, monthly_cap_usd: 1, allowed_models: allowed });
    return { secret: made.secret, id: (await keys.resolve(made.secret)).id };
};
/** The key's usage rows once every hold has settled. */
async function settled(id) {
    for (let i = 0; i < 1500; i++) {
        const rows = await h.db.prepare('SELECT model, cost_usd, status, tokens_out FROM exchange_key_usage WHERE key_id = ? ORDER BY day').all(id);
        if (rows.length && rows.every((r) => r.status !== 'reserved')) return rows;
        await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('a hold never settled');
}
const month = (id) => h.db.prepare('SELECT spent, reserved FROM exchange_key_months WHERE key_id = ?').get(id);

t.test('boot, every run costing a known amount', async () => {
    h = await boot({ env: { AI_FREE_PROVIDERS: 'stub' } });
    keys = createKeys({ db: h.db });
    const wait = h.runs.wait, create = h.runs.create;
    h.runs.wait = async (...args) => {
        const run = await wait.apply(h.runs, args);
        return run && run.usage && ['succeeded', 'cached'].includes(run.status) ? { ...run, usage: { ...run.usage, cost_usd: COST } } : run;
    };
    h.runs.create = async (body, ...rest) => {
        if (gate) await gate(body);
        created.push(body);
        return create.call(h.runs, body, ...rest);
    };
});

t.test('/v1/responses answers a key and settles its hold at the run\'s cost, streamed or not', async () => {
    for (const stream of [false, true]) {
        const key = await newKey('responses ' + stream);
        const res = await call(key.secret, '/v1/responses', { model: 'openvibe/auto', input: 'Say hello', stream });
        const text = await res.text();
        assert.equal(res.status, 200, text);
        if (stream) assert.match(text, /event: response\.completed/);
        else assert.equal(JSON.parse(text).object, 'response');
        const rows = await settled(key.id);
        assert.deepEqual(rows.map((r) => [r.status, r.cost_usd]), [['settled', COST]], `stream ${stream}: ${JSON.stringify(rows)}`);
        assert.ok(rows[0].tokens_out > 0, `stream ${stream}: the tokens are the answer's, read from response.completed`);
        assert.deepEqual(await month(key.id), { spent: COST, reserved: 0 });
    }
});

t.test('a preset\'s system prompt reaches a /v1/responses call as its instructions', async () => {
    await require('../server/exchange/compat-presets').createCompatPresets(h.db).put(OWNER, { name: 'brief', model: 'openvibe/auto', system: 'Answer in one word.' });
    const key = await newKey('preset');
    const before = created.length;
    const res = await call(key.secret, '/v1/responses', { model: '@preset/brief', input: 'Say hello' });
    assert.equal(res.status, 200, await res.clone().text());
    const run = created.slice(before).find((b) => b.workflow === 'ai.complete');
    assert.deepEqual(run.input.messages[0], { role: 'system', content: 'Answer in one word.' });
});

t.test('/v1/rerank answers a key and settles at the embedding run\'s exact cost', async () => {
    const key = await newKey('rerank');
    const res = await call(key.secret, '/v1/rerank', { query: 'a cat', documents: ['a cat on a mat', 'a dog'] });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal((await res.json()).x_openvibe.cost_usd, COST, 'the answer says the exact cost');
    assert.deepEqual((await settled(key.id)).map((r) => [r.model, r.status, r.cost_usd]), [['rerank', 'settled', COST]]);
});

t.test('/v1/moderations: its runs share the ceiling, the hold settles at their sum, and a retry replays them all', async () => {
    const key = await newKey('moderations');
    const before = created.length;
    const body = { input: ['a friendly hello', 'another hello'], max_cost_usd: 0.000001 };
    const res = await call(key.secret, '/v1/moderations', body, { 'idempotency-key': 'moderate-request-0001' });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal((await res.json()).results.length, 2);
    const runs = created.slice(before).filter((b) => b.workflow === 'ai.moderate');
    assert.deepEqual(runs.map((b) => b.max_cost_usd), ['0.000001000', '0.000000877'], 'the second run gets what the first left');
    assert.equal(runs[0].idempotency_key, 'moderate-request-0001');
    assert.match(runs[1].idempotency_key, /^mod\.[0-9a-f]{40}\.1$/);
    const two = Number((2n * 123n).toString()) / 1e9;
    assert.deepEqual((await settled(key.id)).map((r) => [r.status, r.cost_usd]), [['settled', two]]);
    const again = await call(key.secret, '/v1/moderations', body, { 'idempotency-key': 'moderate-request-0001' });
    assert.equal(again.status, 200, await again.clone().text());
    assert.equal(again.headers.get('x-openvibe-replayed'), '1');
    assert.equal((await settled(key.id)).length, 1, 'a replay takes no second hold');
    assert.deepEqual(await month(key.id), { spent: two, reserved: 0 });
});

t.test('/v1/audio/transcriptions: a key\'s form call is held to its hold and settles at the run\'s cost', async () => {
    const key = await newKey('transcriptions');
    const form = new FormData();
    form.append('model', 'whisper-1');
    form.append('file', new Blob([Buffer.from('RIFF....WAVEfmt ')], { type: 'audio/wav' }), 'sample.wav');
    const before = created.length;
    const res = await call(key.secret, '/v1/audio/transcriptions', form);
    assert.equal(res.status, 200, await res.clone().text());
    const run = created.slice(before).find((b) => b.workflow === 'ai.transcribe');
    assert.equal(run.input.max_cost_usd, 0.1, 'a tenth of the $1 cap, the hold the key took');
    assert.deepEqual((await settled(key.id)).map((r) => [r.model, r.status, r.cost_usd]), [['audio/transcriptions', 'settled', COST]]);
});

t.test('a key that lists its models cannot call a route that picks its own, and takes no hold', async () => {
    const key = await newKey('listed', ['stub/stub']);
    for (const [path, body] of [['/v1/rerank', { query: 'q', documents: ['d'] }], ['/v1/moderations', { input: 'hello' }]]) {
        const res = await call(key.secret, path, body);
        assert.equal(res.status, 403, path);
        assert.match(await res.text(), /picks its own model/);
    }
    assert.equal((await h.db.prepare('SELECT id FROM exchange_key_usage WHERE key_id = ?').all(key.id)).length, 0);
});


t.test('/v1/moderations sent again while it runs: the retry holds nothing, so it makes no run, and the request that holds settles every run', async () => {
    const key = await newKey('moderations twice at once');
    let release, held;
    const released = new Promise((r) => { release = r; });
    const holding = new Promise((r) => { held = r; });
    let first = true;
    // The first request's second run waits until the retry has asked for that run itself.
    gate = async (body) => {
        if (!/^mod\..*\.1$/.test(String(body.idempotency_key || '')) || !first) return;
        first = false;
        held();
        await released;
    };
    const body = { input: ['hello one', 'hello two'] };
    const one = call(key.secret, '/v1/moderations', body, { 'idempotency-key': 'moderate-request-0002' });
    await holding;
    const before = created.length;
    const two = await call(key.secret, '/v1/moderations', body, { 'idempotency-key': 'moderate-request-0002' });
    assert.equal(two.status, 409, await two.clone().text());
    assert.equal((await two.json()).error.code, 'idempotency.incomplete');
    const asked = created.slice(before).filter((b) => b.workflow === 'ai.moderate').map((b) => b.idempotency_key);
    release();
    const answer = await one;
    gate = null;
    assert.equal(answer.status, 200, await answer.clone().text());
    assert.equal(answer.headers.get('x-openvibe-replayed'), null, 'it made its runs: not a replay');
    const runs = await h.db.prepare("SELECT idempotency_key FROM runs WHERE workflow_key = 'ai.moderate' AND idempotency_key IN (?, ?)").all(asked[0], asked[1]);
    assert.equal(runs.length, 2, 'two runs, both the first request\'s');
    const two246 = Number((2n * 123n).toString()) / 1e9;
    assert.deepEqual((await settled(key.id)).map((r) => [r.status, r.cost_usd]), [['settled', two246]]);
    assert.deepEqual(await month(key.id), { spent: two246, reserved: 0 });
});

t.test('/v1/moderations whose run 2 was refused: the retry with the same Idempotency-Key makes no unheld run', async () => {
    const key = await newKey('moderations refused then retried');
    const { AiError } = require('../server/util');
    gate = async (body) => {
        if (body.workflow === 'ai.moderate' && body.input.text === 'later refused') throw new AiError(429, 'quota.exceeded', 'too many');
    };
    const body = { input: ['first fine', 'later refused'] };
    const res = await call(key.secret, '/v1/moderations', body, { 'idempotency-key': 'moderate-request-0003' });
    gate = null;
    assert.equal(res.status, 429, await res.clone().text());
    assert.deepEqual((await settled(key.id)).map((r) => [r.status, r.cost_usd]), [['settled', COST]]);
    // The quota has room again; the same request is sent again with the same key. It holds nothing (a replay).
    const runsBefore = (await h.db.prepare("SELECT id FROM runs WHERE workflow_key = 'ai.moderate'").all()).length;
    const again = await call(key.secret, '/v1/moderations', body, { 'idempotency-key': 'moderate-request-0003' });
    assert.equal(again.status, 409, await again.clone().text());
    assert.equal((await again.json()).error.code, 'idempotency.incomplete');
    assert.equal((await h.db.prepare("SELECT id FROM runs WHERE workflow_key = 'ai.moderate'").all()).length, runsBefore, 'no new run');
    assert.deepEqual((await settled(key.id)).map((r) => [r.status, r.cost_usd]), [['settled', COST]], 'no second hold');
    assert.deepEqual(await month(key.id), { spent: COST, reserved: 0 });
    // A new Idempotency-Key is a new request: it holds, and pays for both runs.
    const fresh = await call(key.secret, '/v1/moderations', body, { 'idempotency-key': 'moderate-request-0004' });
    assert.equal(fresh.status, 200, await fresh.clone().text());
    assert.equal(fresh.headers.get('x-openvibe-replayed'), null);
});

t.test('/v1/moderations whose first run was made with the person\'s own token: the key\'s replay makes no run without a ceiling', async () => {
    const key = await newKey('moderations person first');
    const person = { kind: 'user', sub: OWNER, subject: { type: 'user', id: OWNER }, ns: ['ai.*'], claims: {} };
    const made = await h.runs.create({ workflow: 'ai.moderate', input: { text: 'person one' }, idempotency_key: 'moderate-request-0005' }, person);
    await h.runs.wait(made, 60000);
    const runsBefore = (await h.db.prepare("SELECT id FROM runs WHERE workflow_key = 'ai.moderate'").all()).length;
    const res = await call(key.secret, '/v1/moderations', { input: ['person one', 'person two'] }, { 'idempotency-key': 'moderate-request-0005' });
    assert.equal(res.status, 409, await res.clone().text());
    assert.equal((await res.json()).error.code, 'idempotency.incomplete');
    assert.equal((await h.db.prepare("SELECT id FROM runs WHERE workflow_key = 'ai.moderate'").all()).length, runsBefore, 'no new run');
    assert.equal((await h.db.prepare('SELECT id FROM exchange_key_usage WHERE key_id = ?').all(key.id)).length, 0);
});

t.test('/v1/audio/transcriptions: the same Idempotency-Key with another file is refused, never answered with the first transcript', async () => {
    const key = await newKey('transcriptions twice');
    const form = (bytes) => {
        const f = new FormData();
        f.append('model', 'whisper-1');
        f.append('file', new Blob([Buffer.from(bytes)], { type: 'audio/wav' }), 'sample.wav');
        return f;
    };
    const one = await call(key.secret, '/v1/audio/transcriptions', form('RIFF....WAVEfmt one'), { 'idempotency-key': 'transcribe-request-0001' });
    assert.equal(one.status, 200, await one.clone().text());
    const same = await call(key.secret, '/v1/audio/transcriptions', form('RIFF....WAVEfmt one'), { 'idempotency-key': 'transcribe-request-0001' });
    assert.equal(same.status, 200, await same.clone().text());
    assert.equal(same.headers.get('x-openvibe-replayed'), '1');
    const other = await call(key.secret, '/v1/audio/transcriptions', form('RIFF....WAVEfmt two'), { 'idempotency-key': 'transcribe-request-0001' });
    assert.equal(other.status, 409, await other.clone().text());
    assert.equal((await other.json()).error.code, 'idempotency.conflict');
    assert.deepEqual((await settled(key.id)).map((r) => [r.status, r.cost_usd]), [['settled', COST]]);
});

t.test('/v1/moderations whose later run is refused before it exists settles at the runs that ran, not at the hold', async () => {
    const key = await newKey('moderations refused');
    const { AiError } = require('../server/util');
    gate = async (body) => {
        if (body.workflow === 'ai.moderate' && body.input.text === 'refused') throw new AiError(402, 'billing.insufficient_funds', 'no funds');
    };
    const res = await call(key.secret, '/v1/moderations', { input: ['fine', 'refused'] });
    gate = null;
    assert.equal(res.status, 402, await res.clone().text());
    assert.deepEqual((await settled(key.id)).map((r) => [r.status, r.cost_usd]), [['settled', COST]]);
    assert.deepEqual(await month(key.id), { spent: COST, reserved: 0 });
});

t.test('a preset\'s max_tokens, seed and response_format bind a key\'s /v1/responses call as they bind its chat call', async () => {
    const format = { type: 'json_schema', json_schema: { name: 'answer', schema: { type: 'object', properties: { word: { type: 'string' } } } } };
    await require('../server/exchange/compat-presets').createCompatPresets(h.db).put(OWNER, { name: 'short', model: 'openvibe/auto', max_tokens: 7, seed: 5, response_format: format });
    const key = await newKey('preset short');
    const seen = {};
    for (const [path, body] of [['/v1/chat/completions', { model: '@preset/short', messages: [{ role: 'user', content: 'hi' }] }], ['/v1/responses', { model: '@preset/short', input: 'hi' }]]) {
        const before = created.length;
        const res = await call(key.secret, path, body);
        assert.equal(res.status, 200, await res.clone().text());
        const { input } = created.slice(before).find((b) => b.workflow === 'ai.complete');
        seen[path] = { max_tokens: input.max_tokens, seed: input.seed, response_format: input.response_format };
    }
    assert.equal(seen['/v1/responses'].max_tokens, 7);
    assert.equal(seen['/v1/responses'].seed, 5);
    assert.deepEqual(seen['/v1/responses'].response_format, format);
    assert.deepEqual(seen['/v1/responses'], seen['/v1/chat/completions']);
    // The call's own fields still win over the preset's.
    const before = created.length;
    const own = await call(key.secret, '/v1/responses', { model: '@preset/short', input: 'hi', max_output_tokens: 9, text: { format: { type: 'text' } } });
    assert.equal(own.status, 200, await own.clone().text());
    const { input } = created.slice(before).find((b) => b.workflow === 'ai.complete');
    assert.equal(input.max_tokens, 9);
    assert.equal(input.response_format, undefined);
});

t.test('close', async () => { await h.stop(); });
t.run();
