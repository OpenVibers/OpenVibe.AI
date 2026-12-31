// ov-test: own-process
'use strict';
const { bodyOf } = require('./helpers');
/**
 * BA2: the native batcher, end to end against a stub provider (no real key, no real provider).
 *
 * The stub speaks OpenAI's batch API (POST /v1/files, POST /v1/batches, GET /v1/batches/:id and the
 * content of an output or error file), so the whole path is exercised: the queue, the group, the
 * provider's file, the answers, the failure of one request, the re-route of a batch that misses its
 * deadline, and the money of a customer batch settled at half the price.
 */
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { boot, request, token, suite, ALL, closeSharedDatabase, trimProviders, resetTables } = require('./helpers');
const { createOpenAiCompatibleAdapter } = require('../server/batch/providers/openai-compatible');
const { createAnthropicAdapter } = require('../server/batch/providers/anthropic');
const { createBatcher } = require('../server/batch/batcher');
const textStatus = require('../server/providers/text-status');

const t = suite('batch-native');
const MODEL = 'gpt-5-nano';
const PRINCIPAL = { kind: 'service', sub: 'svc:test', subject: { type: 'service', id: 'test' }, onBehalfOf: null };

/** One stub provider server for the file; each test resets its state and uses the same base URL (the batcher caches adapters). */
let stubServer = null;
let stubState = null;
let stubUrl = null;
async function stubProvider() {
    stubState = { files: new Map(), batches: new Map(), seq: 0, calls: [] };
    if (!stubServer) {
        stubServer = http.createServer((req, res) => {
            let raw = '';
            req.on('data', (c) => { raw += c; });
            req.on('end', () => {
                const state = stubState;
                const path = new URL(req.url, 'http://x').pathname;
                let body = {};
                body = bodyOf(raw, req.headers['content-type']);
                state.calls.push({ path, method: req.method, body });
                const send = (status, out, type) => {
                    // No kept-alive socket: the server is shared by every boot in this file, and a reused socket the
                    // server is closing just then resets the next call (ECONNRESET) depending on the timing.
                    res.writeHead(status, { 'Content-Type': type || 'application/json', Connection: 'close' });
                    res.end(typeof out === 'string' ? out : JSON.stringify(out));
                };
                if (path === '/v1/files' && req.method === 'POST') { if (!String(req.headers['content-type'] || '').startsWith('multipart/form-data')) return send(415, { error: { message: 'Invalid Content-Type header (application/json), expected multipart/form-data' } });
                    const id = `file_${++state.seq}`;
                    state.files.set(id, body.file || '');
                    return send(200, { id, object: 'file', bytes: (body.file || '').length });
                }
                if (path === '/v1/batches' && req.method === 'POST') {
                    const id = `batch_${++state.seq}`;
                    state.batches.set(id, { input_file_id: body.input_file_id, status: 'in_progress', output_file_id: null, error_file_id: null });
                    // A test may act while the provider takes the batch, before it answers.
                    const during = state.onBatch;
                    state.onBatch = null;
                    const answer = () => send(200, { id, object: 'batch', status: 'in_progress' });
                    const reply = state.failBatches ? () => send(500, { error: { message: 'the provider is down' } }) : answer;
                    // A slow provider: it has the batch, and answers when the test opens the gate.
                    if (state.gate) { const gate = state.gate; state.gate = null; gate.arrived(); return void gate.open.then(reply); }
                    return Promise.resolve(during && during(id)).then(reply);
                }
                if (path.startsWith('/v1/batches/')) {
                    const id = path.split('/')[3];
                    const b = state.batches.get(id);
                    if (!b) return send(404, { error: { message: 'no such batch' } });
                    return send(200, { id, object: 'batch', status: b.status, output_file_id: b.output_file_id, error_file_id: b.error_file_id });
                }
                if (path.startsWith('/v1/files/') && path.endsWith('/content')) {
                    const id = path.split('/')[3];
                    return send(200, state.files.get(id) || '', 'application/x-ndjson');
                }
                if (path === '/v1/chat/completions') {
                    return send(200, { id: 'cmpl_1', object: 'chat.completion', model: body.model || MODEL, choices: [{ index: 0, message: { role: 'assistant', content: 'the ordinary path answered' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } });
                }
                return send(404, { error: { message: 'not found' } });
            });
        });
        await new Promise((resolve) => stubServer.listen(0, '127.0.0.1', resolve));
        stubUrl = `http://127.0.0.1:${stubServer.address().port}`;
    }
    return {
        url: stubUrl,
        get state() { return stubState; },
        close: async () => {},
        /** The provider's answers for a batch: one line per request, plus the errors of the refused ones. */
        answer(id, { text = null, error = null, finish = 'stop' } = {}) {
            const state = stubState;
            const b = state.batches.get(id);
            const file = state.files.get(b.input_file_id) || '';
            const lines = file.split('\n').filter(Boolean).map((l) => JSON.parse(l));
            const out = [];
            const errs = [];
            for (const line of lines) {
                if (error && error.custom_id === line.custom_id) {
                    errs.push(JSON.stringify({ id: 'req_x', custom_id: line.custom_id, response: null, error: { code: error.code || 'server_error', message: error.message || 'the provider failed this request' } }));
                    continue;
                }
                out.push(JSON.stringify({
                    id: 'req_1', custom_id: line.custom_id,
                    response: { status_code: 200, body: { id: 'cmpl_1', object: 'chat.completion', model: line.body.model, choices: [{ index: 0, message: { role: 'assistant', content: (text && text[line.custom_id]) || `answer for ${line.custom_id}` }, finish_reason: finish }], usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } } },
                    error: null,
                }));
            }
            const outId = `file_out_${++state.seq}`;
            state.files.set(outId, out.join('\n'));
            b.output_file_id = outId;
            if (errs.length) {
                const errId = `file_err_${++state.seq}`;
                state.files.set(errId, errs.join('\n'));
                b.error_file_id = errId;
            }
            b.status = 'completed';
            return id;
        },
    };
}

/** One booted default-env service for the same-env batch tests; each test gets its own empty batch tables. */
let sharedH = null;
let sharedStop = null;
async function getShared(stub) {
    if (!sharedH) {
        sharedH = await boot({ env: { AI_BATCH_NATIVE_MAX_ITEMS: '2', AI_BATCH_NATIVE_MAX_AGE_MS: '60000' } });
        await trimProviders(sharedH, ['shared', 'local', 'stub']);
        sharedStop = sharedH.stop.bind(sharedH);
    }
    await resetTables(sharedH, ['batch_items', 'batch_queue', 'provider_batches', 'batches', 'runs', 'requests', 'usage_daily']);
    await sharedH.registry.upsertProvider({ key: 'shared', base_url: `${stub.url}/v1`, provider_access: 'OWN_DEPLOYMENT' }, { actor: 'test' });
    await sharedH.registry.upsertModel({ provider_key: 'shared', model_key: MODEL, type: 'chat', cost: { in_per_mtok: 1, out_per_mtok: 2, source: 'urn:openvibe:ai:test', verified_at: '2026-01-01' } }, { actor: 'test' });
    return { ...sharedH, stop: async () => {} };
}

/** A booted service whose shared provider is the stub, with a price card for the model. */
async function bootWith(stub, env = {}, dir = undefined) {
    if (dir === undefined && Object.keys(env).length === 0) return await getShared(stub);
    const h = await boot({ dir, env: { AI_BATCH_NATIVE_MAX_ITEMS: '2', AI_BATCH_NATIVE_MAX_AGE_MS: '60000', ...env } });
    await trimProviders(h, ['shared', 'local', 'stub']);
    await h.registry.upsertProvider({ key: 'shared', base_url: `${stub.url}/v1`, provider_access: 'OWN_DEPLOYMENT' }, { actor: 'test' });
    await h.registry.upsertModel({ provider_key: 'shared', model_key: MODEL, type: 'chat', cost: { in_per_mtok: 1, out_per_mtok: 2, source: 'urn:openvibe:ai:test', verified_at: '2026-01-01' } }, { actor: 'test' });
    return h;
}

t.test('the JSONL file has the provider\'s own shape, and the provider\'s own limits', () => {
    const adapter = createOpenAiCompatibleAdapter({ baseUrl: 'http://x/v1', apiKey: 'k', limits: { maxItems: 3, maxBytes: 400, oneModelPerFile: true } });
    const file = adapter.buildFile([{ customId: 'bni_1', body: { model: 'm1', messages: [{ role: 'user', content: 'hi' }] } }]);
    assert.deepStrictEqual(JSON.parse(file.lines[0]), {
        custom_id: 'bni_1', method: 'POST', url: '/v1/chat/completions',
        body: { model: 'm1', messages: [{ role: 'user', content: 'hi' }] },
    });
    assert.ok(file.bytes > 0);
    // The provider's own limits: too many requests, two models in one file, a file that is too big.
    assert.throws(() => adapter.buildFile([1, 2, 3, 4].map((n) => ({ customId: `bni_${n}`, body: { model: 'm1', messages: [] } }))), /at most 3 requests/);
    assert.throws(() => adapter.buildFile([{ customId: 'a', body: { model: 'm1', messages: [] } }, { customId: 'b', body: { model: 'm2', messages: [] } }]), /one model per file/);
    assert.throws(() => adapter.buildFile([{ customId: 'a', body: { model: 'm1', messages: [{ role: 'user', content: 'x'.repeat(500) }] } }]), /file limit/);
});

t.test('a full group is submitted to the provider as one batch', async () => {
    const stub = await stubProvider();
    const h = await bootWith(stub);
    try {
        await h.batcher.enqueue({ principal: PRINCIPAL, provider: 'shared', model: MODEL, prompt: 'one' });
        // Not full yet (the limit is two).
        await h.batcher.submitOnce();
        assert.strictEqual(stub.state.calls.filter((c) => c.path === '/v1/batches').length, 0);
        // The second item makes the group full: one file, one batch.
        await h.batcher.enqueue({ principal: PRINCIPAL, provider: 'shared', model: MODEL, prompt: 'two' });
        const res = await h.batcher.submitOnce();
        assert.strictEqual(res.sent, 1);
        const files = stub.state.calls.filter((c) => c.path === '/v1/files');
        const batches = stub.state.calls.filter((c) => c.path === '/v1/batches');
        assert.strictEqual(files.length, 1);
        assert.strictEqual(batches.length, 1);
        const lines = files[0].body.file.split('\n').filter(Boolean);
        assert.strictEqual(lines.length, 2);          // the group is two items, the third waits
        assert.strictEqual(batches[0].body.completion_window, '24h');
        assert.strictEqual(batches[0].body.endpoint, '/v1/chat/completions');
    } finally { await h.stop(); await stub.close(); }
});

t.test('an old group is submitted even when it is not full', async () => {
    const stub = await stubProvider();
    const h = await bootWith(stub);
    try {
        const item = await h.batcher.enqueue({ principal: PRINCIPAL, provider: 'shared', model: MODEL, prompt: 'lonely' });
        // The group is two minutes old: past the shared boot's one-minute age limit.
        await h.db.prepare('UPDATE batch_queue SET created_at = ? WHERE id = ?').run(new Date(Date.now() - 120000).toISOString(), item.id);
        const res = await h.batcher.submitOnce();
        assert.strictEqual(res.sent, 1);
        assert.strictEqual(stub.state.calls.filter((c) => c.path === '/v1/batches').length, 1);
    } finally { await h.stop(); await stub.close(); }
});

t.test('the answers are mapped back onto their own runs by custom_id', async () => {
    const stub = await stubProvider();
    const h = await bootWith(stub);
    try {
        const a = await h.batcher.enqueue({ principal: PRINCIPAL, provider: 'shared', model: MODEL, prompt: 'first' });
        const b = await h.batcher.enqueue({ principal: PRINCIPAL, provider: 'shared', model: MODEL, prompt: 'second' });
        await h.batcher.submitOnce();
        const batchId = stub.state.batches.keys().next().value;
        stub.answer(batchId, { text: { [a.id]: 'the answer for a', [b.id]: 'the answer for b' } });
        await h.batcher.pollOnce();
        const runA = await h.db.prepare('SELECT * FROM runs WHERE id = ?').get(a.runId);
        const runB = await h.db.prepare('SELECT * FROM runs WHERE id = ?').get(b.runId);
        assert.strictEqual(runA.status, 'succeeded');
        assert.strictEqual(runB.status, 'succeeded');
        assert.strictEqual(JSON.parse(runA.output).text, 'the answer for a');
        assert.strictEqual(JSON.parse(runB.output).text, 'the answer for b');
        // The tokens are the provider's own, and the cost is the provider's batch price (half of its list price).
        assert.strictEqual(Number(runA.tokens_in), 100);
        assert.strictEqual(Number(runA.tokens_out), 50);
        // 100 input tokens at 1 USD per million, halved by the provider's batch price, plus the output.
        const expected = (100n * 1000000000n / 2n / 1000000n) + (50n * 2000000000n / 2n / 1000000n);
        assert.strictEqual(String(runA.cost_usd), String(Number(expected) / 1e9));
    } finally { await h.stop(); await stub.close(); }
});

t.test('a partial failure fails only its own item', async () => {
    const stub = await stubProvider();
    const h = await bootWith(stub);
    try {
        const a = await h.batcher.enqueue({ principal: PRINCIPAL, provider: 'shared', model: MODEL, prompt: 'first' });
        const b = await h.batcher.enqueue({ principal: PRINCIPAL, provider: 'shared', model: MODEL, prompt: 'second' });
        await h.batcher.submitOnce();
        const batchId = stub.state.batches.keys().next().value;
        stub.answer(batchId, { error: { custom_id: b.id, code: 'server_error', message: 'the provider refused this one' } });
        await h.batcher.pollOnce();
        const runA = await h.db.prepare('SELECT * FROM runs WHERE id = ?').get(a.runId);
        const runB = await h.db.prepare('SELECT * FROM runs WHERE id = ?').get(b.runId);
        assert.strictEqual(runA.status, 'succeeded');
        assert.strictEqual(runB.status, 'failed');
        assert.strictEqual(runB.error_code, 'server_error');
        const items = await h.db.prepare('SELECT status FROM batch_queue WHERE id IN (?, ?) ORDER BY id').all(a.id, b.id);
        assert.deepStrictEqual(items.map((i) => i.status).sort(), ['failed', 'succeeded']);
    } finally { await h.stop(); await stub.close(); }
});

t.test('a batch the provider cannot finish in time is re-routed to the ordinary path', async () => {
    const stub = await stubProvider();
    const h = await bootWith(stub);
    try {
        const item = await h.batcher.enqueue({ principal: PRINCIPAL, provider: 'shared', model: MODEL, prompt: 'late' });
        await h.batcher.enqueue({ principal: PRINCIPAL, provider: 'shared', model: MODEL, prompt: 'later' });
        // The deadline is already gone: the provider cannot meet it.
        await h.db.prepare('UPDATE batch_queue SET deadline_at = ? WHERE status = ?').run(new Date(Date.now() - 1000).toISOString(), 'queued');
        await h.batcher.submitOnce();
        await h.batcher.pollOnce();
        const row = await h.db.prepare('SELECT status, error_code FROM batch_queue WHERE id = ?').get(item.id);
        assert.strictEqual(row.status, 'rerouted');
        assert.strictEqual(row.error_code, 'batch.rerouted');
        // The run went back to the ordinary path: it is not waiting for the provider any more.
        const run = await h.db.prepare('SELECT status FROM runs WHERE id = ?').get(item.runId);
        assert.notStrictEqual(run.status, 'queued');
    } finally { await h.stop(); await stub.close(); }
});

t.test('with several provider batches in flight, each is polled in turn: a newer one the provider answered settles', async () => {
    const stub = await stubProvider();
    const h = await bootWith(stub);
    try {
        // Two provider batches of two prompts each: the first is older and the provider is still working on it.
        const older = await h.batcher.enqueue({ principal: PRINCIPAL, provider: 'shared', model: MODEL, prompt: 'older one' });
        await h.batcher.enqueue({ principal: PRINCIPAL, provider: 'shared', model: MODEL, prompt: 'older two' });
        await h.batcher.submitOnce();
        const newer = await h.batcher.enqueue({ principal: PRINCIPAL, provider: 'shared', model: MODEL, prompt: 'newer one' });
        await h.batcher.enqueue({ principal: PRINCIPAL, provider: 'shared', model: MODEL, prompt: 'newer two' });
        await h.batcher.submitOnce();
        const jobs = await h.db.prepare("SELECT id FROM provider_batches WHERE status = 'submitted' ORDER BY submitted_at").all();
        assert.strictEqual(jobs.length, 2, 'two batches are at the provider');
        // Both were submitted a while ago, the older first; neither has been polled yet.
        const ago = (s) => new Date(Date.now() - s * 1000).toISOString();
        await h.db.prepare('UPDATE provider_batches SET submitted_at = ?, updated_at = ? WHERE id = ?').run(ago(20), ago(20), jobs[0].id);
        await h.db.prepare('UPDATE provider_batches SET submitted_at = ?, updated_at = ? WHERE id = ?').run(ago(10), ago(10), jobs[1].id);
        const [, newerBatch] = [...stub.state.batches.keys()];
        stub.answer(newerBatch);

        const first = await h.batcher.pollOnce();
        assert.strictEqual(first.job, jobs[0].id, 'the batch looked at longest ago is polled first');
        assert.strictEqual(first.status, 'in_progress');
        const second = await h.batcher.pollOnce();
        assert.strictEqual(second.job, jobs[1].id, 'the next poll takes the other batch, not the same one again');
        assert.strictEqual(second.status, 'completed');
        const row = await h.db.prepare('SELECT status FROM batch_queue WHERE id = ?').get(newer.id);
        assert.strictEqual(row.status, 'succeeded', 'the newer batch\'s answer is settled');
        assert.strictEqual((await h.db.prepare('SELECT status FROM runs WHERE id = ?').get(newer.runId)).status, 'succeeded');
        assert.strictEqual((await h.db.prepare('SELECT status FROM batch_queue WHERE id = ?').get(older.id)).status, 'submitted', 'the older one still waits for its provider');
        const third = await h.batcher.pollOnce();
        assert.strictEqual(third.job, jobs[0].id, 'the older batch has its turn again');
    } finally { await h.stop(); await stub.close(); }
});

t.test('two pollers never settle the same item twice', async () => {
    const stub = await stubProvider();
    const h = await bootWith(stub);
    try {
        const a = await h.batcher.enqueue({ principal: PRINCIPAL, provider: 'shared', model: MODEL, prompt: 'first' });
        await h.batcher.enqueue({ principal: PRINCIPAL, provider: 'shared', model: MODEL, prompt: 'second' });
        await h.batcher.submitOnce();
        const batchId = stub.state.batches.keys().next().value;
        stub.answer(batchId, { text: { [a.id]: 'only once' } });
        await h.batcher.pollOnce();
        await h.batcher.pollOnce();          // the second poller finds the batch settled
        const row = await h.db.prepare('SELECT status, cost_nano_usd FROM batch_queue WHERE id = ?').get(a.id);
        assert.strictEqual(row.status, 'succeeded');
        const run = await h.db.prepare('SELECT status, tokens_in, tokens_out FROM runs WHERE id = ?').get(a.runId);
        assert.strictEqual(run.status, 'succeeded');
        assert.strictEqual(Number(run.tokens_in), 100);
        assert.strictEqual(Number(run.tokens_out), 50);
    } finally { await h.stop(); await stub.close(); }
});

t.test('a customer batch runs on the native route and is settled at half the price', async () => {
    const stub = await stubProvider();
    const billing = await fakeBilling();
    const h = await bootWith(stub, {
        AI_CREDITS: '1', USAGE_SAMPLES: 'off',
        OV_BILLING_INTERNAL_URL: billing.url, OV_NETWORK_INTERNAL_URL: billing.url,
        OV_OAUTH_CLIENT_SECRET: 'test-secret', OV_OAUTH_CLIENT_ID: 'ai',
    });
    try {
        const ULID = '01JAB2C3D4E5F6G7H8J9K0MNPQ';
        const PRJ = `prj_${ULID}`;
        const appTok = token('app', ['ai.app.run'], { sub: `app:app_${ULID}`, actorType: 'app', ns: [PRJ, `app.${PRJ}.*`], extra: { project_id: PRJ, env: 'production' } });
        const res = await request(h.base, 'POST', '/api/v1/batches', { tok: appTok, body: { items: [{ prompt: 'a customer prompt' }], model: MODEL } });
        assert.strictEqual(res.status, 201);
        const batchId = res.body.batch.id;
        // The capacity: the native batch route of the shared provider is eligible, and it costs at most half.
        const model = await h.registry.listModels().then((rows) => rows.find((r) => r.model_key === MODEL));
        const capacity = await h.batcher.cardsFor('shared', MODEL);
        assert.ok(capacity.batch, 'the provider has a batch card');
        assert.ok(BigInt(capacity.batch.nano_usd_per_m.input) <= BigInt(String(Math.floor(1000000000 / 2))), 'the batch price is at most half the list price');
        // The batch worker puts the item on the native route.
        const run = await h.batches.runOnce();
        assert.ok(run.route === 'native-batch', JSON.stringify(run));
        assert.strictEqual(run.queued, true);
        // The provider answers it. The group is one item and not full, so it goes out when it is old.
        await h.db.prepare("UPDATE batch_queue SET created_at = ? WHERE status = 'queued'").run(new Date(Date.now() - 60000).toISOString());
        await h.batcher.submitOnce();
        const providerBatch = stub.state.batches.keys().next().value;
        stub.answer(providerBatch, { text: {} });
        await h.batcher.pollOnce();
        // The customer is charged half the retail price, and the network's real cost is the batch price.
        const settle = billing.state.settlements[0];
        assert.ok(settle, 'the customer was charged');
        assert.strictEqual(settle.body.retail.nano_usd_per_m.input, String(Math.floor(1000000000 / 2)));
        assert.strictEqual(settle.body.retail.nano_usd_per_m.output, String(Math.floor(2000000000 / 2)));
        const item = await h.db.prepare('SELECT status, answer, charged_nano_usd FROM batch_items WHERE batch_id = ?').get(batchId);
        assert.strictEqual(item.status, 'succeeded');
        assert.strictEqual(String(item.charged_nano_usd), String(settle.body.supply_cost_nano_usd));
    } finally { await h.stop(); await stub.close(); await billing.close(); }
});

const PERSON = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2B3';

/** A person's batch whose prompts wait on the shared provider's own batch API: → the batch id and the item rows. */
async function personNativeBatch(h, prompts) {
    const tok = token('dana', ALL, { sub: PERSON, actorType: 'user' });
    const made = await request(h.base, 'POST', '/api/v1/batches', { tok, body: { items: prompts, model: MODEL } });
    assert.strictEqual(made.status, 201, made.text);
    for (let i = 0; i < prompts.length; i++) {
        const queued = await h.batches.runOnce();
        assert.strictEqual(queued.route, 'native-batch', JSON.stringify(queued));
        assert.strictEqual(queued.queued, true, JSON.stringify(queued));
    }
    const items = await h.db.prepare('SELECT * FROM batch_items WHERE batch_id = ? ORDER BY idx').all(made.body.batch.id);
    for (const item of items) assert.strictEqual(item.status, 'running', 'the prompt waits with its run');
    return { tok, id: made.body.batch.id, items };
}

t.test('a run cancelled before it was sent cancels its batch item, uncharged, and the batch closes', async () => {
    const stub = await stubProvider();
    const h = await bootWith(stub);
    try {
        const { tok, id, items } = await personNativeBatch(h, ['a prompt nobody needs now']);
        const cancel = await request(h.base, 'POST', `/api/v1/runs/${items[0].run_id}/cancel`, { tok });
        assert.strictEqual(cancel.status, 200, cancel.text);
        assert.ok(!h.runs.inflight.has(items[0].run_id), 'the cancelled run stops waiting, so a shutdown is not held by it');
        const got = await request(h.base, 'GET', `/api/v1/batches/${id}`, { tok });
        const item = got.body.batch.items[0];
        assert.strictEqual(item.status, 'cancelled', 'the item is cancelled with its run');
        assert.strictEqual(String(item.charged_nano_usd), '0', 'and nothing is charged for it');
        assert.match(String(item.reason), /before it was sent.*not charged/i, 'and the answer says so');
        assert.strictEqual(got.body.batch.status, 'cancelled', 'nothing is left in flight: the batch closes');
        assert.ok(got.body.batch.finished_at, 'and says when');
        // The provider is never given the work, and a second pass changes nothing.
        await h.db.prepare('UPDATE batch_queue SET created_at = ?').run(new Date(Date.now() - 120000).toISOString());
        await h.batcher.submitOnce();
        assert.strictEqual(stub.state.calls.filter((c) => c.path === '/v1/batches').length, 0, 'nothing was sent');
        assert.strictEqual(await h.batches.closeCancelledRuns(), 0, 'an item is cancelled once');
    } finally { await h.stop(); await stub.close(); }
});

t.test('a deleted account\'s batches keep no prompt or answer, and a late answer stays off them; another person\'s batch is answered', async () => {
    const stub = await stubProvider();
    const h = await bootWith(stub);
    try {
        const ada = token('dana', ALL, { sub: PERSON, actorType: 'user' });
        const bo = token('bo', ALL, { sub: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2C5', actorType: 'user' });
        const make = async (tok, items) => {
            const made = await request(h.base, 'POST', '/api/v1/batches', { tok, body: { items, model: MODEL } });
            assert.strictEqual(made.status, 201, made.text);
            return made.body.batch.id;
        };
        // Ada's prompt and Bo's go to the provider in one group (two items fill it).
        const sent = await make(ada, ['a private question']);
        const kept = await make(bo, ['a question of his own']);
        for (let i = 0; i < 2; i++) assert.strictEqual((await h.batches.runOnce()).queued, true);
        await h.batcher.submitOnce();
        const providerBatch = stub.state.batches.keys().next().value;
        assert.ok(providerBatch, 'the provider has the group');
        // Ada's second batch: one prompt queued for the provider but not sent yet, one that never ran.
        const later = await make(ada, ['a private draft', 'another private draft']);
        assert.strictEqual((await h.batches.runOnce()).queued, true);
        const adaItem = await h.db.prepare('SELECT * FROM batch_items WHERE batch_id = ?').get(sent);
        const adaRuns = (await h.db.prepare('SELECT run_id FROM batch_items WHERE batch_id IN (?, ?) AND run_id IS NOT NULL').all(sent, later)).map((r) => r.run_id);
        const boRun = (await h.db.prepare('SELECT run_id FROM batch_items WHERE batch_id = ?').get(kept)).run_id;
        assert.strictEqual(adaRuns.length, 2);
        for (const id of [...adaRuns, boRun]) assert.ok(h.runs.deferred.has(id), 'each run waits in this process for its answer');

        const quiet = { warn() {}, log() {}, info() {}, error() {} };
        await require('../server/account-data').create({ db: h.db, log: quiet, runs: h.runs }).erase([PERSON]);
        // Her runs no longer wait in this process with her prompts in memory; Bo's still does.
        for (const id of adaRuns) assert.ok(!h.runs.deferred.has(id) && !h.runs.inflight.has(id), `her run ${id} is let go`);
        assert.ok(h.runs.deferred.has(boRun), 'his run still waits for its answer');

        const text = "(prompt LIKE '%private%' OR answer LIKE '%private%')";
        assert.strictEqual((await h.db.prepare(`SELECT COUNT(*)::int AS n FROM batch_items WHERE ${text}`).get()).n, 0, 'no prompt of hers is left on an item');
        assert.strictEqual((await h.db.prepare(`SELECT COUNT(*)::int AS n FROM batch_queue WHERE ${text} OR request_body LIKE '%private%' OR plan LIKE '%private%'`).get()).n, 0,
            'nor in the provider queue');
        const items = await h.db.prepare('SELECT batch_id, idx, status, reason, charged_nano_usd FROM batch_items WHERE batch_id IN (?, ?) ORDER BY batch_id = ? DESC, idx').all(sent, later, sent);
        assert.deepStrictEqual(items.map((i) => i.status), ['cancelled', 'cancelled', 'cancelled'], 'nothing of hers waits');
        for (const i of items) assert.match(String(i.reason), /account .* was deleted/);
        assert.strictEqual(String(items[2].charged_nano_usd), '0', 'the prompt that never ran is not charged');
        const batches = await h.db.prepare('SELECT id, status FROM batches WHERE id IN (?, ?)').all(sent, later);
        assert.deepStrictEqual(batches.map((b) => b.status), ['cancelled', 'cancelled'], 'her batches stay, as money records, and are closed');
        const queue = await h.db.prepare('SELECT status, error_code FROM batch_queue WHERE batch_id IN (?, ?)').all(sent, later);
        assert.deepStrictEqual(queue, [{ status: 'failed', error_code: 'account.erased' }], 'the unsent row is gone; the sent one has ended');

        // The provider answers the group: Bo's prompt is answered as before; Ada's answer is not written anywhere.
        stub.answer(providerBatch, { text: {} });
        await h.batcher.pollOnce();
        const boItem = await h.db.prepare('SELECT status, prompt, answer FROM batch_items WHERE batch_id = ?').get(kept);
        assert.strictEqual(boItem.status, 'succeeded');
        assert.strictEqual(boItem.prompt, 'a question of his own');
        assert.match(String(boItem.answer), /^answer for /);
        assert.strictEqual((await h.db.prepare('SELECT status FROM batches WHERE id = ?').get(kept)).status, 'succeeded');
        const adaAfter = await h.db.prepare('SELECT status, answer FROM batch_items WHERE batch_id = ?').get(sent);
        assert.deepStrictEqual(adaAfter, { status: 'cancelled', answer: null });
        const row = await h.db.prepare('SELECT status, answer, receipt FROM batch_queue WHERE batch_id = ?').get(sent);
        assert.deepStrictEqual(row, { status: 'failed', answer: null, receipt: null }, 'the late answer is not kept in the queue either');
        // What the provider charged for her answer is still the network's cost: measured and kept, without the answer.
        const boCost = await h.db.prepare('SELECT q.cost_nano_usd AS q, i.cost_nano_usd AS i FROM batch_queue q JOIN batch_items i ON i.batch_id = q.batch_id AND i.idx = q.idx WHERE q.batch_id = ?').get(kept);
        assert.ok(BigInt(boCost.q) > 0n, 'his answer cost something');
        const paid = await h.db.prepare('SELECT cost_nano_usd, usage FROM batch_queue WHERE batch_id = ?').get(sent);
        assert.strictEqual(String(paid.cost_nano_usd), String(boCost.q), 'her row keeps what the provider charged (the same usage as his)');
        assert.strictEqual(JSON.parse(paid.usage).output, 50, 'and the measured usage');
        const paidItem = await h.db.prepare('SELECT cost_nano_usd, charged_nano_usd FROM batch_items WHERE batch_id = ?').get(sent);
        assert.strictEqual(String(paidItem.cost_nano_usd), String(boCost.i), 'her item keeps the cost');
        assert.strictEqual(BigInt(paidItem.charged_nano_usd || 0), 0n, 'and nobody is charged for it');
        // A re-routed run written back late leaves her item as it is, and nothing of hers is claimed again.
        await h.batcher.writeRunOnto({ batchId: sent, idx: 0, runId: adaItem.run_id, detail: 'late' });
        assert.strictEqual((await h.db.prepare('SELECT status FROM batch_items WHERE batch_id = ?').get(sent)).status, 'cancelled');
        assert.strictEqual((await h.batches.runOnce()).skipped, 'no item');
    } finally { await h.stop(); await stub.close(); }
});

const QUIET = { warn() {}, log() {}, info() {}, error() {} };
const BO = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2C5';
const eraseAccount = (h, subject, wired = true) => require('../server/account-data').create({ db: h.db, log: QUIET, ...(wired ? { runs: h.runs } : {}) }).erase([subject]);

t.test('an account deleted while the provider\'s answer is being settled: what it cost is kept, the answer is not', async () => {
    const stub = await stubProvider();
    const h = await bootWith(stub);
    const completeBatch = h.runs.completeBatch;
    try {
        const tok = token('dana', ALL, { sub: PERSON, actorType: 'user' });
        const made = await request(h.base, 'POST', '/api/v1/batches', { tok, body: { items: ['a private question', 'another private question'], model: MODEL } });
        assert.strictEqual(made.status, 201, made.text);
        const id = made.body.batch.id;
        for (let i = 0; i < 2; i++) assert.strictEqual((await h.batches.runOnce()).queued, true);
        await h.batcher.submitOnce();
        stub.answer(stub.state.batches.keys().next().value, { text: {} });
        // The account goes while the first answer is written onto its run: its receipt is written, its row is settling.
        let erased = 0;
        h.runs.completeBatch = async (...args) => {
            if (!erased++) await eraseAccount(h, PERSON);
            return completeBatch.apply(h.runs, args);
        };
        await h.batcher.pollOnce();
        h.runs.completeBatch = completeBatch;
        assert.strictEqual(erased, 1, 'the erase landed during the settle');
        const rows = await h.db.prepare('SELECT status, error_code, answer, receipt, usage, cost_nano_usd FROM batch_queue WHERE batch_id = ? ORDER BY idx').all(id);
        assert.strictEqual(rows.length, 2);
        const items = await h.db.prepare('SELECT status, answer, cost_nano_usd, charged_nano_usd FROM batch_items WHERE batch_id = ? ORDER BY idx').all(id);
        rows.forEach((r, i) => {
            assert.deepStrictEqual([r.status, r.error_code, r.answer, r.receipt], ['failed', 'account.erased', null, null], `row ${i}: ended, no answer kept`);
            assert.ok(BigInt(r.cost_nano_usd) > 0n, `row ${i}: what the provider charged is kept`);
            assert.strictEqual(JSON.parse(r.usage).output, 50, `row ${i}: with its measured usage`);
            assert.deepStrictEqual([items[i].status, items[i].answer, String(items[i].cost_nano_usd), BigInt(items[i].charged_nano_usd || 0)],
                ['cancelled', null, String(r.cost_nano_usd), 0n], `item ${i}: the cost, no answer and no charge`);
        });
        assert.strictEqual((await h.db.prepare("SELECT COUNT(*)::int AS n FROM runs WHERE output LIKE '%answer for%'").get()).n, 0, 'no run keeps her answer');
    } finally { h.runs.completeBatch = completeBatch; await h.stop(); await stub.close(); }
});

/**
 * The account goes after the worker made the item's run (it waits here for the provider answer) and before the item
 * names it. wired: the erase is given this process's runs (as server/index.js does); without it, the batch worker's
 * own forgetRun lets the run go.
 */
async function eraseAfterRunMade(wired) {
    const stub = await stubProvider();
    const h = await bootWith(stub);
    const create = h.runs.create;
    let made = null;
    let held = null;
    let stuck = false;
    try {
        const ada = token('dana', ALL, { sub: PERSON, actorType: 'user' });
        const mine = await request(h.base, 'POST', '/api/v1/batches', { tok: ada, body: { items: ['a private question'], model: MODEL } });
        assert.strictEqual(mine.status, 201, mine.text);
        h.runs.create = async (...args) => {
            const out = await create.apply(h.runs, args);
            if (!made) {
                made = out.run.id;
                await eraseAccount(h, PERSON, wired);
                held = h.runs.deferred.has(made);
                if (wired && held) throw new Error('the erase left the run in memory');
            }
            return out;
        };
        // forgetRun would wait on a run that still waits here for an answer that is never written: for ever.
        h.runs.inflight.get = function (k) {
            const v = Map.prototype.get.call(this, k);
            if (k === made && v && h.runs.deferred.has(k)) { stuck = true; return undefined; }
            return v;
        };
        const res = await h.batches.runOnce();
        h.runs.create = create;
        assert.ok(made, 'the run was made');
        if (wired) assert.strictEqual(held, false, 'the erase let go of her run, with her prompt');
        assert.strictEqual(stuck, false, 'nothing waits on her run for ever');
        assert.ok(!h.runs.deferred.has(made) && !Map.prototype.has.call(h.runs.inflight, made), 'her run is not held in this process');
        assert.notStrictEqual(res.queued, true, JSON.stringify(res));
        assert.strictEqual((await h.db.prepare('SELECT COUNT(*)::int AS n FROM batch_queue').get()).n, 0, 'nothing of hers waits for the provider');
        assert.strictEqual((await h.db.prepare('SELECT COUNT(*)::int AS n FROM runs WHERE on_behalf_of LIKE ?').get(`%${PERSON}%`)).n, 0, 'and no run is kept for her');
        const item = await h.db.prepare('SELECT status, prompt, run_id FROM batch_items WHERE batch_id = ?').get(mine.body.batch.id);
        assert.deepStrictEqual(item, { status: 'cancelled', prompt: '', run_id: null });
        // The worker goes on serving everyone else.
        const bo = token('bo', ALL, { sub: BO, actorType: 'user' });
        const his = await request(h.base, 'POST', '/api/v1/batches', { tok: bo, body: { items: ['a question of his own'], model: MODEL } });
        assert.strictEqual(his.status, 201, his.text);
        assert.strictEqual((await h.batches.runOnce()).queued, true, 'his prompt is queued next');
        assert.strictEqual((await h.db.prepare('SELECT prompt FROM batch_queue WHERE batch_id = ?').get(his.body.batch.id)).prompt, 'a question of his own');
    } finally { h.runs.create = create; delete h.runs.inflight.get; await h.stop(); await stub.close(); }
}

t.test('an account deleted after its prompt\'s run was made, before its item names it: the erase lets the run go, and the worker serves the next batch', () => eraseAfterRunMade(true));

t.test('the same, with an erase that cannot reach the runs: the worker lets the run go itself and never waits for it', () => eraseAfterRunMade(false));

/** Two queued customer items, Ada's and Bo's, turned into standalone batch-class rows that were answered. */
async function answeredStandaloneRows(h) {
    const make = async (sub, prompt) => {
        const made = await request(h.base, 'POST', '/api/v1/batches', { tok: token('x', ALL, { sub, actorType: 'user' }), body: { items: [prompt], model: MODEL } });
        assert.strictEqual(made.status, 201, made.text);
        assert.strictEqual((await h.batches.runOnce()).queued, true);
        const row = await h.db.prepare('SELECT id, run_id FROM batch_queue WHERE batch_id = ?').get(made.body.batch.id);
        if (typeof h.runs.dropDeferred === 'function') await h.runs.dropDeferred(row.run_id);
        else { h.runs.deferred.delete(row.run_id); h.runs.inflight.delete(row.run_id); }
        await h.db.prepare("UPDATE batch_queue SET batch_id = NULL, idx = NULL, kind = 'service', status = 'succeeded', answer = ?, usage = ?, cost_nano_usd = 1234 WHERE id = ?")
            .run(`the answer to ${prompt}`, JSON.stringify({ input: 100, output: 50 }), row.id);
        return row;
    };
    // His prompt names her id: only the plan's own fields say whose a row is.
    return { ada: await make(PERSON, 'a private question'), bo: await make(BO, `a question of his own about ${PERSON}`) };
}

t.test('an account deleted after its standalone batch-class run was pruned: the provider-queue row is found by its plan', async () => {
    const stub = await stubProvider();
    const h = await bootWith(stub);
    try {
        const { ada, bo } = await answeredStandaloneRows(h);
        // An earlier prune took both runs and left their rows (the rows have no batch, and no run to match).
        await h.db.prepare('DELETE FROM runs WHERE id IN (?, ?)').run(ada.run_id, bo.run_id);
        await eraseAccount(h, PERSON);
        const hers = await h.db.prepare('SELECT prompt, request_body, plan, answer, status, usage, cost_nano_usd FROM batch_queue WHERE id = ?').get(ada.id);
        assert.deepStrictEqual({ ...hers, cost_nano_usd: String(hers.cost_nano_usd) },
            { prompt: '', request_body: '{}', plan: null, answer: null, status: 'succeeded', usage: JSON.stringify({ input: 100, output: 50 }), cost_nano_usd: '1234' },
            'her prompt and answer go; what it cost stays');
        const his = await h.db.prepare('SELECT prompt, answer FROM batch_queue WHERE id = ?').get(bo.id);
        assert.deepStrictEqual(his, { prompt: `a question of his own about ${PERSON}`, answer: `the answer to a question of his own about ${PERSON}` }, 'his row stays as it was');
    } finally { await h.stop(); await stub.close(); }
});

t.test('a pruned standalone batch-class run takes its provider-queue row\'s prompt and answer with it', async () => {
    const stub = await stubProvider();
    const h = await bootWith(stub);
    try {
        const { ada, bo } = await answeredStandaloneRows(h);
        // His row stays a customer item's row: its batch keeps its own record, and the prune leaves it alone.
        const boBatch = (await h.db.prepare("SELECT id FROM batches WHERE owner_id = ?").get(BO)).id;
        await h.db.prepare('UPDATE batch_queue SET batch_id = ?, idx = 0 WHERE id = ?').run(boBatch, bo.id);
        await h.db.prepare("UPDATE runs SET status = 'succeeded', finished_at = ? WHERE id IN (?, ?)").run('2020-01-01T00:00:00.000Z', ada.run_id, bo.run_id);
        assert.strictEqual(await h.runs.prune(30), 2, 'both runs are pruned');
        const hers = await h.db.prepare('SELECT prompt, request_body, plan, answer, receipt, status, usage, cost_nano_usd FROM batch_queue WHERE id = ?').get(ada.id);
        assert.deepStrictEqual({ ...hers, cost_nano_usd: String(hers.cost_nano_usd) },
            { prompt: '', request_body: '{}', plan: null, answer: null, receipt: null, status: 'succeeded', usage: JSON.stringify({ input: 100, output: 50 }), cost_nano_usd: '1234' },
            'its prompt and answer go with the run; what it cost stays');
        assert.strictEqual((await h.db.prepare('SELECT prompt FROM batch_queue WHERE id = ?').get(bo.id)).prompt, `a question of his own about ${PERSON}`);
    } finally { await h.stop(); await stub.close(); }
});

t.test('an account deleted while its prompt is being queued for the provider: nothing of it is queued, sent or kept', async () => {
    const stub = await stubProvider();
    const h = await bootWith(stub);
    const create = h.runs.create;
    try {
        const tok = token('dana', ALL, { sub: PERSON, actorType: 'user' });
        const made = await request(h.base, 'POST', '/api/v1/batches', { tok, body: { items: ['a private question'], model: MODEL } });
        assert.strictEqual(made.status, 201, made.text);
        // The worker has taken the item and is making its run (a slow Balance probe, say) when the account goes.
        let erased = 0;
        h.runs.create = async (...args) => {
            if (!erased++) await require('../server/account-data').create({ db: h.db, log: { warn() {}, log() {}, info() {}, error() {} } }).erase([PERSON]);
            return create.apply(h.runs, args);
        };
        const res = await h.batches.runOnce();
        h.runs.create = create;
        assert.strictEqual(erased, 1, 'the run was made after the erase');
        assert.notStrictEqual(res.queued, true, JSON.stringify(res));
        assert.strictEqual((await h.db.prepare('SELECT COUNT(*)::int AS n FROM batch_queue').get()).n, 0, 'nothing of hers waits for the provider');
        assert.strictEqual((await h.db.prepare(`SELECT COUNT(*)::int AS n FROM runs WHERE on_behalf_of LIKE ?`).get(`%${PERSON}%`)).n, 0, 'and no run is kept for her');
        const item = await h.db.prepare('SELECT status, prompt, run_id FROM batch_items WHERE batch_id = ?').get(made.body.batch.id);
        assert.deepStrictEqual(item, { status: 'cancelled', prompt: '', run_id: null });
        await h.db.prepare('UPDATE batch_queue SET created_at = ?').run(new Date(Date.now() - 120000).toISOString());
        await h.batcher.submitOnce();
        assert.ok(!stub.state.calls.some((c) => JSON.stringify(c.body).includes('private')), 'the provider is never given her prompt');
    } finally { h.runs.create = create; await h.stop(); await stub.close(); }
});

t.test('an account deleted while its queued prompt re-routes: the provider-queue row stays ended', async () => {
    const stub = await stubProvider();
    const h = await bootWith(stub);
    const completeBatch = h.runs.completeBatch;
    try {
        const tok = token('dana', ALL, { sub: PERSON, actorType: 'user' });
        const made = await request(h.base, 'POST', '/api/v1/batches', { tok, body: { items: ['a private question'], model: MODEL } });
        assert.strictEqual(made.status, 201, made.text);
        assert.strictEqual((await h.batches.runOnce()).queued, true);
        // Its deadline passed before the provider took it: it re-routes, and the account goes meanwhile.
        await h.db.prepare('UPDATE batch_queue SET deadline_at = ?').run(new Date(Date.now() - 1000).toISOString());
        h.runs.completeBatch = async (...args) => {
            await require('../server/account-data').create({ db: h.db, log: { warn() {}, log() {}, info() {}, error() {} } }).erase([PERSON]);
            return completeBatch.apply(h.runs, args);
        };
        await h.batcher.submitOnce();
        h.runs.completeBatch = completeBatch;
        const row = await h.db.prepare('SELECT status, error_code, prompt FROM batch_queue WHERE batch_id = ?').get(made.body.batch.id);
        assert.deepStrictEqual(row, { status: 'failed', error_code: 'account.erased', prompt: '' });
        const item = await h.db.prepare('SELECT status, answer FROM batch_items WHERE batch_id = ?').get(made.body.batch.id);
        assert.deepStrictEqual(item, { status: 'cancelled', answer: null });
    } finally { h.runs.completeBatch = completeBatch; await h.stop(); await stub.close(); }
});

/** One prompt of Ada's on the native route, sent to the provider, which has answered it. */
async function hersAnswered(h, stub) {
    const tok = token('dana', ALL, { sub: PERSON, actorType: 'user' });
    const made = await request(h.base, 'POST', '/api/v1/batches', { tok, body: { items: ['a private question'], model: MODEL } });
    assert.strictEqual(made.status, 201, made.text);
    assert.strictEqual((await h.batches.runOnce()).queued, true);
    await h.db.prepare("UPDATE batch_queue SET created_at = ? WHERE status = 'queued'").run(new Date(Date.now() - 120000).toISOString());
    assert.strictEqual((await h.batcher.submitOnce()).sent, 1);
    const providerBatch = [...stub.state.batches.keys()].at(-1);
    stub.answer(providerBatch);
    return { batchId: made.body.batch.id, providerBatch };
}

t.test('an account deleted after a settle stopped with its receipt saved: the receipt\'s measured cost is kept, also once the provider\'s file is gone', async () => {
    const stub = await stubProvider();
    const h = await bootWith(stub);
    const prepare = h.db.prepare;
    try {
        const { batchId, providerBatch } = await hersAnswered(h, stub);
        // The worker stops after it wrote the receipt, at the run's terminal write.
        let refused = 0;
        h.db.prepare = function (sql, ...rest) {
            const stmt = prepare.call(this, sql, ...rest);
            if (/UPDATE runs SET status = 'succeeded'/.test(sql)) return { ...stmt, run: async () => { refused++; throw new Error('fixture: the worker stopped'); } };
            return stmt;
        };
        try { await h.batcher.pollOnce(); } finally { h.db.prepare = prepare; }
        assert.ok(refused >= 1, 'the settle reached the run\'s terminal write');
        const held = await h.db.prepare('SELECT status, receipt, usage FROM batch_queue WHERE batch_id = ?').get(batchId);
        assert.deepStrictEqual([held.status, held.usage], ['settling', null]);
        const measured = String(JSON.parse(held.receipt).nano);
        assert.ok(BigInt(measured) > 0n, 'the receipt holds what the provider charged');

        await eraseAccount(h, PERSON);
        // The provider's file is gone by the time anyone looks again, and every claim has expired.
        stub.state.files.set(stub.state.batches.get(providerBatch).output_file_id, '');
        const old = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
        await h.db.prepare('UPDATE batch_queue SET claimed_until = ?, updated_at = ?').run(old, old);
        await h.db.prepare('UPDATE provider_batches SET claimed_until = NULL').run();
        await h.batcher.pollOnce();
        await h.batcher.pollOnce();

        const row = await h.db.prepare('SELECT status, error_code, prompt, answer, receipt, usage, cost_nano_usd FROM batch_queue WHERE batch_id = ?').get(batchId);
        assert.deepStrictEqual([row.status, row.error_code, row.prompt, row.answer, row.receipt], ['failed', 'account.erased', '', null, null], 'her row ended, with nothing of hers on it');
        assert.strictEqual(String(row.cost_nano_usd), measured, 'what the provider charged stays on the row');
        assert.strictEqual(JSON.parse(row.usage).output, 50, 'with its measured usage');
        const item = await h.db.prepare('SELECT status, answer, cost_nano_usd FROM batch_items WHERE batch_id = ?').get(batchId);
        assert.deepStrictEqual([item.status, item.answer, String(item.cost_nano_usd)], ['cancelled', null, measured], 'and on her item, without the answer');
    } finally { h.db.prepare = prepare; await h.stop(); await stub.close(); }
});

t.test('a deleted account\'s late answer whose item-cost write was interrupted: the retry keeps the cost on the row and the item together', async () => {
    const stub = await stubProvider();
    const h = await bootWith(stub);
    const prepare = h.db.prepare;
    try {
        const { batchId } = await hersAnswered(h, stub);
        await eraseAccount(h, PERSON);
        // The worker stops at the item's cost, after the row's usage.
        let refused = 0;
        h.db.prepare = function (sql, ...rest) {
            const stmt = prepare.call(this, sql, ...rest);
            if (/^UPDATE batch_items SET cost_nano_usd = \?/.test(sql) && !refused) return { ...stmt, run: async () => { refused++; throw new Error('fixture: the worker stopped'); } };
            return stmt;
        };
        try { await h.batcher.pollOnce(); } finally { h.db.prepare = prepare; }
        assert.strictEqual(refused, 1, 'the item-cost write was interrupted');
        // The poll is tried again once its claim is gone.
        await h.db.prepare('UPDATE provider_batches SET claimed_until = NULL').run();
        await h.batcher.pollOnce();
        const row = await h.db.prepare('SELECT status, error_code, usage, cost_nano_usd FROM batch_queue WHERE batch_id = ?').get(batchId);
        assert.deepStrictEqual([row.status, row.error_code], ['failed', 'account.erased']);
        assert.ok(BigInt(row.cost_nano_usd) > 0n, 'the row keeps what the provider charged');
        assert.strictEqual(JSON.parse(row.usage).output, 50);
        const item = await h.db.prepare('SELECT cost_nano_usd, answer FROM batch_items WHERE batch_id = ?').get(batchId);
        assert.deepStrictEqual([String(item.cost_nano_usd), item.answer], [String(row.cost_nano_usd), null], 'and so does her item');
    } finally { h.db.prepare = prepare; await h.stop(); await stub.close(); }
});

/**
 * Ada's erase, with a settle's write landing inside it just before her queue rows are cleared (on PostgreSQL another
 * connection, here run through the erase's own handle). A row lock the erase already took holds that write back until
 * the erase commits, as PostgreSQL does: write(t, locked) is then told so, and does not run inside.
 */
function eraseWithWrite(h, write) {
    let locked = false;
    let done = false;
    const hook = (t) => ({
        ...t,
        many: async (sql, args) => {
            if (/FROM batch_queue[\s\S]*FOR UPDATE/.test(sql)) locked = true;
            return t.many(sql, args);
        },
        exec: async (sql, args) => {
            if (!done && /^UPDATE batch_queue SET prompt = ''/.test(String(sql).trim())) { done = true; await write(t, locked); }
            return t.exec(sql, args);
        },
    });
    const db = { ...h.db, tx: (fn, opts) => h.db.tx((t) => fn(hook(t)), opts) };
    return require('../server/account-data').create({ db, log: QUIET, runs: h.runs }).erase([PERSON]).then(() => done);
}

t.test('an account deleted while a settle saves its receipt: the erase locks her rows first, so the measured cost is kept once the provider\'s file is gone', async () => {
    const stub = await stubProvider();
    const h = await bootWith(stub);
    const prepare = h.db.prepare;
    try {
        const { batchId, providerBatch } = await hersAnswered(h, stub);
        // The worker saves the receipt while the account goes: after the erase looked at her rows, before it clears them.
        // Unless the erase's lock holds the write back, the receipt lands and the worker then stops.
        let reached = false;
        let landed = false;
        h.db.prepare = function (sql, ...rest) {
            const stmt = prepare.call(this, sql, ...rest);
            if (!reached && /^UPDATE batch_queue SET receipt = \?/.test(sql)) {
                return { ...stmt, run: async (receipt, id, who) => {
                    reached = await eraseWithWrite(h, async (t, locked) => {
                        if (locked) return;
                        landed = true;
                        await t.exec("UPDATE batch_queue SET receipt = $1 WHERE id = $2 AND claimed_by = $3 AND status = 'settling' AND receipt IS NULL", [receipt, id, who]);
                    });
                    if (landed) throw new Error('fixture: the worker stopped');
                    return stmt.run(receipt, id, who);
                } };
            }
            return stmt;
        };
        try { await h.batcher.pollOnce(); } finally { h.db.prepare = prepare; }
        assert.strictEqual(reached, true, 'the erase ran while the receipt was being saved');
        // The provider's file is gone by the time anyone looks again, and every claim has expired.
        stub.state.files.set(stub.state.batches.get(providerBatch).output_file_id, '');
        const old = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
        await h.db.prepare('UPDATE batch_queue SET claimed_until = ?, updated_at = ?').run(old, old);
        await h.db.prepare('UPDATE provider_batches SET claimed_until = NULL').run();
        await h.batcher.pollOnce();

        const row = await h.db.prepare('SELECT status, error_code, prompt, answer, receipt, usage, cost_nano_usd FROM batch_queue WHERE batch_id = ?').get(batchId);
        assert.deepStrictEqual([row.status, row.error_code, row.prompt, row.answer, row.receipt], ['failed', 'account.erased', '', null, null], 'her row ended, with nothing of hers on it');
        assert.ok(BigInt(row.cost_nano_usd) > 0n, 'what the provider charged stays on the row');
        assert.strictEqual(JSON.parse(row.usage).output, 50, 'with its measured usage');
        const item = await h.db.prepare('SELECT status, answer, cost_nano_usd FROM batch_items WHERE batch_id = ?').get(batchId);
        assert.deepStrictEqual([item.status, item.answer, String(item.cost_nano_usd)], ['cancelled', null, String(row.cost_nano_usd)], 'and on her item, without the answer');
        assert.strictEqual(landed, false, 'the erase had locked her row before it read it, so the receipt waited for it');
    } finally { h.db.prepare = prepare; await h.stop(); await stub.close(); }
});

t.test('an account deleted after a settle finished its row and before it wrote the item: the item keeps the settled cost and charge, not the answer', async () => {
    const stub = await stubProvider();
    const h = await bootWith(stub);
    const prepare = h.db.prepare;
    try {
        const { batchId } = await hersAnswered(h, stub);
        // The row is settled (its usage and cost written, the run charged); the account goes as the item is to be written.
        let erased = 0;
        h.db.prepare = function (sql, ...rest) {
            const stmt = prepare.call(this, sql, ...rest);
            if (!erased && /^SELECT status, answer, usage, cost_nano_usd, error_code, error_detail FROM batch_queue WHERE id = \?/.test(sql)) {
                return { ...stmt, get: async (...args) => { erased++; await eraseAccount(h, PERSON); return stmt.get(...args); } };
            }
            return stmt;
        };
        try { await h.batcher.pollOnce(); } finally { h.db.prepare = prepare; }
        assert.strictEqual(erased, 1, 'the erase landed between the row and the item');
        const row = await h.db.prepare('SELECT status, answer, usage, cost_nano_usd FROM batch_queue WHERE batch_id = ?').get(batchId);
        assert.deepStrictEqual([row.status, row.answer], ['succeeded', null], 'the row settled; its answer is gone');
        assert.ok(BigInt(row.cost_nano_usd) > 0n, 'the provider charged for it');
        assert.strictEqual(JSON.parse(row.usage).output, 50);
        const item = await h.db.prepare('SELECT status, prompt, answer, cost_nano_usd, charged_nano_usd, reason FROM batch_items WHERE batch_id = ?').get(batchId);
        assert.deepStrictEqual([item.status, item.prompt, item.answer, String(item.cost_nano_usd), String(item.charged_nano_usd)],
            ['succeeded', '', null, String(row.cost_nano_usd), String(row.cost_nano_usd)], 'her item keeps what it cost and what she was charged, without her prompt or answer');
        assert.match(String(item.reason), /account .* was deleted/);
        assert.strictEqual((await h.db.prepare("SELECT COUNT(*)::int AS n FROM batch_items WHERE answer LIKE '%answer for%'").get()).n, 0, 'no answer of hers is kept');
    } finally { h.db.prepare = prepare; await h.stop(); await stub.close(); }
});

t.test('cancelled-item-parent-finish-retry: a batch whose finish failed after its last unsent item was cancelled closes on the next tick', async () => {
    const stub = await stubProvider();
    const h = await bootWith(stub);
    try {
        const { tok, id, items } = await personNativeBatch(h, ['a prompt nobody needs now']);
        // The item is cancelled, then the batch's own finish fails once.
        const prepare = h.db.prepare;
        let refused = false;
        h.db.prepare = function (sql, ...rest) {
            const stmt = prepare.call(this, sql, ...rest);
            if (!refused && /^UPDATE batches SET status = \?, claimed_until = NULL/.test(sql)) {
                refused = true;
                return { ...stmt, run: async () => { throw new Error('the database went away for a moment'); } };
            }
            return stmt;
        };
        let cancel;
        try { cancel = await request(h.base, 'POST', `/api/v1/runs/${items[0].run_id}/cancel`, { tok }); } finally { h.db.prepare = prepare; }
        assert.strictEqual(cancel.status, 200, cancel.text);
        assert.ok(refused, 'the batch finish was the write that failed');
        const half = await request(h.base, 'GET', `/api/v1/batches/${id}`, { tok });
        assert.strictEqual(half.body.batch.items[0].status, 'cancelled', 'the item was cancelled');
        assert.notStrictEqual(half.body.batch.status, 'cancelled', 'and its batch was left open');
        // The worker's next tick has no item left to cancel, and still closes the batch.
        await h.batches.runOnce();
        const got = await request(h.base, 'GET', `/api/v1/batches/${id}`, { tok });
        assert.strictEqual(got.body.batch.status, 'cancelled', 'the next tick closes the batch');
        assert.ok(got.body.batch.finished_at, 'and says when');
        assert.strictEqual(String(got.body.batch.items[0].charged_nano_usd), '0', 'nothing was charged');
        assert.strictEqual(await h.batches.closeCancelledRuns(), 0, 'and a later sweep changes nothing');
    } finally { await h.stop(); await stub.close(); }
});

t.test('a cancelled run whose work was already sent keeps its batch item open, to be settled and charged', async () => {
    const stub = await stubProvider();
    const h = await bootWith(stub);
    try {
        // Two prompts fill the group (the limit is two), so the provider takes both.
        const { tok, id, items } = await personNativeBatch(h, ['first', 'second']);
        const sent = await h.batcher.submitOnce();
        assert.strictEqual(sent.sent, 1, JSON.stringify(sent));
        await request(h.base, 'POST', `/api/v1/runs/${items[0].run_id}/cancel`, { tok });
        await h.batches.runOnce();
        const got = await request(h.base, 'GET', `/api/v1/batches/${id}`, { tok });
        for (const item of got.body.batch.items) {
            assert.strictEqual(item.status, 'running', 'the provider has it: the item stays open');
            assert.doesNotMatch(String(item.reason || ''), /not charged/i, 'and nobody is told it was not charged');
        }
        assert.notStrictEqual(got.body.batch.status, 'cancelled', 'the batch waits for the answers');
    } finally { await h.stop(); await stub.close(); }
});

t.test('an item left running by an older release, with its unsent run cancelled, closes on the next tick', async () => {
    const stub = await stubProvider();
    const h = await bootWith(stub);
    try {
        const { tok, id, items } = await personNativeBatch(h, ['one', 'two']);
        // What the older release left: the run cancelled and its unsent queue row gone, the item still running.
        for (const item of items) {
            await h.db.prepare("UPDATE runs SET status = 'cancelled' WHERE id = ?").run(item.run_id);
            await h.db.prepare('DELETE FROM batch_queue WHERE run_id = ?').run(item.run_id);
        }
        // Two workers at once: each item is cancelled exactly once.
        const [a, b] = await Promise.all([h.batches.closeCancelledRuns(), h.batches.closeCancelledRuns()]);
        assert.strictEqual(a + b, 2, `two items, cancelled once each (${a} + ${b})`);
        const got = await request(h.base, 'GET', `/api/v1/batches/${id}`, { tok });
        assert.deepStrictEqual(got.body.batch.items.map((i) => i.status), ['cancelled', 'cancelled']);
        assert.strictEqual(got.body.batch.status, 'cancelled');
        // The worker's own tick does the same for one that is left.
        await h.db.prepare("UPDATE batch_items SET status = 'running', reason = NULL WHERE batch_id = ? AND idx = 1").run(id);
        await h.db.prepare("UPDATE batches SET status = 'running', finished_at = NULL WHERE id = ?").run(id);
        await h.batches.runOnce();
        const again = await request(h.base, 'GET', `/api/v1/batches/${id}`, { tok });
        assert.strictEqual(again.body.batch.items[1].status, 'cancelled', 'the tick closes it');
        assert.strictEqual(again.body.batch.status, 'cancelled');
    } finally { await h.stop(); await stub.close(); }
});

t.test('a run cancelled while its group is being sent stays with the provider: it is not told it was not charged', async () => {
    const stub = await stubProvider();
    const h = await bootWith(stub);
    try {
        const { tok, id, items } = await personNativeBatch(h, ['a prompt the provider is taking']);
        await h.db.prepare('UPDATE batch_queue SET created_at = ?').run(new Date(Date.now() - 120000).toISOString());
        // The provider is slow to answer the batch it was given: the owner cancels the run meanwhile.
        let arrived;
        let open;
        stub.state.gate = { arrived: () => arrived(), open: new Promise((r) => { open = r; }) };
        const there = new Promise((r) => { arrived = r; });
        const sending = h.batcher.submitOnce();
        await there;
        const cancel = await request(h.base, 'POST', `/api/v1/runs/${items[0].run_id}/cancel`, { tok });
        assert.strictEqual(cancel.status, 200, cancel.text);
        open();
        const sent = await sending;
        assert.strictEqual(sent.sent, 1, JSON.stringify(sent));
        await h.batches.runOnce();
        const row = await h.db.prepare('SELECT status, job_id FROM batch_queue WHERE run_id = ?').get(items[0].run_id);
        assert.ok(row && row.status === 'submitted' && row.job_id, `the provider has the work, and the queue keeps it to settle (${JSON.stringify(row)})`);
        const got = await request(h.base, 'GET', `/api/v1/batches/${id}`, { tok });
        assert.strictEqual(got.body.batch.items[0].status, 'running', 'the item stays open until the answer comes');
        assert.doesNotMatch(String(got.body.batch.items[0].reason || ''), /not charged/i, 'and nobody is told it was not charged');
        assert.notStrictEqual(got.body.batch.status, 'cancelled');
    } finally { await h.stop(); await stub.close(); }
});

t.test('another worker\'s pass while a cancelled run\'s group is being sent leaves its row to the provider', async () => {
    const stub = await stubProvider();
    const h = await bootWith(stub);
    // A second worker on the same database.
    const other = createBatcher({ db: h.db, runs: h.runs, registry: h.registry, config: h.config, log: { warn() {}, log() {} } });
    try {
        const { tok, id, items } = await personNativeBatch(h, ['a prompt the provider is taking']);
        await h.db.prepare('UPDATE batch_queue SET created_at = ?').run(new Date(Date.now() - 120000).toISOString());
        // While the provider takes the batch, the owner cancels the run, and the other worker runs a pass.
        stub.state.onBatch = async () => {
            const cancel = await request(h.base, 'POST', `/api/v1/runs/${items[0].run_id}/cancel`, { tok });
            assert.strictEqual(cancel.status, 200, cancel.text);
            await other.submitOnce();
        };
        assert.strictEqual((await h.batcher.submitOnce()).sent, 1);
        const row = await h.db.prepare('SELECT status, job_id FROM batch_queue WHERE run_id = ?').get(items[0].run_id);
        assert.ok(row && row.status === 'submitted' && row.job_id, `the provider has the work, and the queue keeps it to settle (${JSON.stringify(row)})`);
        await h.batches.runOnce();
        const got = await request(h.base, 'GET', `/api/v1/batches/${id}`, { tok });
        assert.strictEqual(got.body.batch.items[0].status, 'running', 'the item stays open until the answer comes');
        assert.doesNotMatch(String(got.body.batch.items[0].reason || ''), /not charged/i, 'and nobody is told it was not charged');
    } finally { await h.stop(); await stub.close(); }
});

t.test('a run cancelled while the provider refused its group is never sent later, and its item closes uncharged', async () => {
    const stub = await stubProvider();
    // This test intentionally opens the worker's pause; keep that worker separate from the other cases.
    const h = await bootWith(stub, { AI_BATCH_NATIVE_MAX_ITEMS: '2' });
    try {
        const { tok, id, items } = await personNativeBatch(h, ['a prompt the provider refuses']);
        await h.db.prepare('UPDATE batch_queue SET created_at = ?').run(new Date(Date.now() - 120000).toISOString());
        // The provider takes its time, then fails: the owner cancels the run while it waits.
        let arrived;
        let open;
        stub.state.gate = { arrived: () => arrived(), open: new Promise((r) => { open = r; }) };
        const there = new Promise((r) => { arrived = r; });
        stub.state.failBatches = true;
        const sending = h.batcher.submitOnce();
        await there;
        await request(h.base, 'POST', `/api/v1/runs/${items[0].run_id}/cancel`, { tok });
        open();
        assert.strictEqual((await sending).sent, 0, 'the provider refused the group');
        stub.state.failBatches = false;
        const before = stub.state.calls.filter((c) => c.path === '/v1/batches').length;
        await h.batcher.submitOnce();
        assert.strictEqual(stub.state.calls.filter((c) => c.path === '/v1/batches').length, before, 'the cancelled run is never sent again');
        await h.batches.runOnce();
        const got = await request(h.base, 'GET', `/api/v1/batches/${id}`, { tok });
        assert.strictEqual(got.body.batch.items[0].status, 'cancelled', 'its item closes');
        assert.strictEqual(String(got.body.batch.items[0].charged_nano_usd), '0');
        assert.strictEqual(got.body.batch.status, 'cancelled');
    } finally { await h.stop(); await stub.close(); }
});

t.test('a cancelled run whose queue row was left behind is neither re-routed nor sent when its deadline passes', async () => {
    const stub = await stubProvider();
    const h = await bootWith(stub);
    try {
        const { tok, id, items } = await personNativeBatch(h, ['a prompt nobody needs now']);
        // The run's cancel could not delete its queue row (the database failed for a moment), and the deadline passes.
        await h.db.prepare("UPDATE runs SET status = 'cancelled', error_code = 'run.cancelled' WHERE id = ?").run(items[0].run_id);
        await h.db.prepare('UPDATE batch_queue SET deadline_at = ?').run(new Date(Date.now() - 1000).toISOString());
        const pass = await h.batcher.submitOnce();
        assert.ok(!pass.rerouted, `a cancelled run is not re-routed to the ordinary path (${JSON.stringify(pass)})`);
        await h.batches.runOnce();
        assert.strictEqual(stub.state.calls.filter((c) => c.path === '/v1/chat/completions' || c.path === '/v1/batches').length, 0, 'nothing was sent');
        const got = await request(h.base, 'GET', `/api/v1/batches/${id}`, { tok });
        assert.strictEqual(got.body.batch.items[0].status, 'cancelled', 'its item closes');
        assert.strictEqual(String(got.body.batch.items[0].charged_nano_usd), '0');
        assert.strictEqual(got.body.batch.status, 'cancelled');
    } finally { await h.stop(); await stub.close(); }
});

t.test('a cancelled run of the ordinary path does not make its waiting item "cancelled before it was sent"', async () => {
    const stub = await stubProvider();
    const h = await bootWith(stub);
    try {
        const tok = token('dana', ALL, { sub: PERSON, actorType: 'user' });
        const made = await request(h.base, 'POST', '/api/v1/batches', { tok, body: { items: ['an ordinary prompt'], model: MODEL } });
        assert.strictEqual(made.status, 201, made.text);
        const id = made.body.batch.id;
        // The ordinary path's run (runItem): it went to the provider at once and its owner cancelled it.
        const ran = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok, body: { workflow: 'ai.complete', input: { messages: [{ role: 'user', content: 'an ordinary prompt' }] } } });
        assert.ok(ran.body && ran.body.run && ran.body.run.id, ran.text);
        const runId = ran.body.run.id;
        await h.db.prepare("UPDATE runs SET status = 'cancelled', error_code = 'run.cancelled' WHERE id = ?").run(runId);
        // An ordinary item that waits again with its run's id (a refused route or a restart, see settleItem).
        await h.db.prepare("UPDATE batch_items SET status = 'waiting', run_id = ?, error_code = 'run.cancelled' WHERE batch_id = ?").run(runId, id);
        assert.strictEqual(await h.batches.closeCancelledRuns(), 0, 'its work was sent: it is not closed as never sent');
        const item = await h.db.prepare('SELECT * FROM batch_items WHERE batch_id = ?').get(id);
        assert.strictEqual(item.status, 'waiting', 'it waits to be tried again, as before');
        assert.doesNotMatch(String(item.reason || ''), /not charged/i, 'and nobody is told it was not charged');
    } finally { await h.stop(); await stub.close(); }
});

t.test('a slow ordinary run the worker still checks is left to that check when it is cancelled, never called unsent', async () => {
    const stub = await stubProvider();
    const h = await bootWith(stub);
    try {
        const tok = token('dana', ALL, { sub: PERSON, actorType: 'user' });
        const made = await request(h.base, 'POST', '/api/v1/batches', { tok, body: { items: ['a slow ordinary prompt'], model: MODEL } });
        assert.strictEqual(made.status, 201, made.text);
        const id = made.body.batch.id;
        // runItem's run outlasted one wait: the item is 'running' with its run and run_check, and the owner cancels the run.
        // Its class is 'batch' and it has no queue row, so only run_check says the worker owns it.
        const ran = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok, body: { workflow: 'ai.complete', input: { messages: [{ role: 'user', content: 'a slow ordinary prompt' }] } } });
        assert.ok(ran.body && ran.body.run && ran.body.run.id, ran.text);
        const runId = ran.body.run.id;
        await h.db.prepare("UPDATE runs SET status = 'cancelled', error_code = 'run.cancelled', latency_class = 'batch' WHERE id = ?").run(runId);
        await h.db.prepare("UPDATE batch_items SET status = 'running', run_id = ?, run_check = true, capacity = 'low-cost' WHERE batch_id = ?").run(runId, id);
        assert.strictEqual(await h.batches.closeCancelledRuns(), 0, 'the sweep leaves it to the worker\'s check');
        const pass = await h.batches.runOnce();
        assert.ok(pass.checked && pass.checked.length === 1, JSON.stringify(pass));
        const item = await h.db.prepare('SELECT * FROM batch_items WHERE batch_id = ?').get(id);
        assert.strictEqual(item.status, 'failed', 'the check writes the run\'s own outcome onto it');
        assert.strictEqual(item.run_check, false);
        assert.doesNotMatch(String(item.reason || ''), /not charged/i, 'and nobody is told it was never sent');
    } finally { await h.stop(); await stub.close(); }
});

/** A customer batch of one prompt, put on the native route and sent to the provider; its run id and item. */
async function customerItemSent(h, stub) {
    const ULID = '01JAB2C3D4E5F6G7H8J9K0MNPQ';
    const PRJ = `prj_${ULID}`;
    const appTok = token('app', ['ai.app.run'], { sub: `app:app_${ULID}`, actorType: 'app', ns: [PRJ, `app.${PRJ}.*`], extra: { project_id: PRJ, env: 'production' } });
    const res = await request(h.base, 'POST', '/api/v1/batches', { tok: appTok, body: { items: [{ prompt: 'a customer prompt' }], model: MODEL } });
    assert.strictEqual(res.status, 201, res.text);
    const queued = await h.batches.runOnce();
    assert.strictEqual(queued.route, 'native-batch', JSON.stringify(queued));
    await h.db.prepare("UPDATE batch_queue SET created_at = ? WHERE status = 'queued'").run(new Date(Date.now() - 60000).toISOString());
    assert.strictEqual((await h.batcher.submitOnce()).sent, 1);
    const item = await h.db.prepare('SELECT * FROM batch_items WHERE batch_id = ?').get(res.body.batch.id);
    return { batchId: res.body.batch.id, runId: item.run_id, appTok, providerBatch: [...stub.state.batches.keys()].at(-1) };
}

const CREDIT_ENV = (billing) => ({
    AI_CREDITS: '1', USAGE_SAMPLES: 'off',
    OV_BILLING_INTERNAL_URL: billing.url, OV_NETWORK_INTERNAL_URL: billing.url,
    OV_OAUTH_CLIENT_SECRET: 'test-secret', OV_OAUTH_CLIENT_ID: 'ai',
});

t.test('a customer item the provider truncated is charged, and its item and run both say it was truncated', async () => {
    const stub = await stubProvider();
    const billing = await fakeBilling();
    const h = await bootWith(stub, CREDIT_ENV(billing));
    try {
        const sent = await customerItemSent(h, stub);
        stub.answer(sent.providerBatch, { finish: 'length' });
        await h.batcher.pollOnce();
        const detail = 'the provider stopped before the answer was complete: truncated (length)';
        const item = await h.db.prepare('SELECT status, error_code, error_detail, charged_nano_usd FROM batch_items WHERE batch_id = ?').get(sent.batchId);
        assert.deepStrictEqual([item.status, item.error_code, item.error_detail], ['succeeded', 'batch.incomplete', detail]);
        assert.ok(Number(item.charged_nano_usd) > 0, 'the truncated answer is still charged');
        assert.strictEqual(billing.state.settlements.length, 1);
        const run = await h.db.prepare('SELECT status, output FROM runs WHERE id = ?').get(sent.runId);
        assert.strictEqual(run.status, 'succeeded');
        const output = JSON.parse(run.output);
        assert.deepStrictEqual([output.incomplete, output.stop_reason, output.completion.choices[0].finish_reason], [true, detail, 'length']);
        // A whole answer carries no such mark.
        const whole = await customerItemSent(h, stub);
        stub.answer(whole.providerBatch);
        await h.batcher.pollOnce();
        const fine = await h.db.prepare('SELECT status, error_code, error_detail FROM batch_items WHERE batch_id = ?').get(whole.batchId);
        assert.deepStrictEqual([fine.status, fine.error_code, fine.error_detail], ['succeeded', null, null]);
        assert.strictEqual(JSON.parse((await h.db.prepare('SELECT output FROM runs WHERE id = ?').get(whole.runId)).output).incomplete, undefined);
    } finally { await h.stop(); await stub.close(); await billing.close(); }
});

t.test('a customer run cancelled after the provider took it settles the provider\'s answer once and stays cancelled', async () => {
    const stub = await stubProvider();
    const billing = await fakeBilling();
    const h = await bootWith(stub, CREDIT_ENV(billing));
    try {
        const sent = await customerItemSent(h, stub);
        const admin = { sub: 'svc:test', subject: { type: 'service', id: 'test' } };
        const cancelled = await h.runs.cancel(sent.runId, admin, { principalHas: () => true });
        assert.strictEqual(cancelled.status, 'cancelled');
        assert.strictEqual(h.runs.inflight.has(sent.runId), false, 'nothing waits on the cancelled run any more');
        stub.answer(sent.providerBatch);
        await h.batcher.pollOnce();
        // The batch price of 100 input and 50 output tokens at $1 and $2 per million.
        const cost = (100 * 1000 + 50 * 2000) / 2 / 1e9;
        const read = async () => h.db.prepare('SELECT status, output, tokens_in, tokens_out, cost_usd, attempts FROM runs WHERE id = ?').get(sent.runId);
        const run = await read();
        assert.deepStrictEqual([run.status, run.output, Number(run.tokens_in), Number(run.tokens_out), Number(run.cost_usd), Number(run.attempts)],
            ['cancelled', null, 100, 50, cost, 1]);
        assert.strictEqual(billing.state.settlements.length, 1, 'the provider\'s charge is settled');
        const requests = await h.db.prepare("SELECT status, tokens_in, tokens_out, cost_usd FROM requests WHERE run_id = ?").all(sent.runId);
        assert.deepStrictEqual(requests.map((r) => [r.status, Number(r.tokens_in), Number(r.tokens_out), Number(r.cost_usd)]), [['ok', 100, 50, cost]]);
        // The same answer again (a second poller, a replay): nothing is settled twice and the run stays cancelled.
        const queued = await h.db.prepare('SELECT * FROM batch_queue WHERE run_id = ?').get(sent.runId);
        await h.runs.completeBatch(sent.runId, { ok: true, output: { text: 'again' }, usage: { input: 100, output: 50 }, cost, provider: 'shared', model: MODEL }, { plan: JSON.parse(queued.plan) });
        assert.deepStrictEqual(await read(), run);
        assert.strictEqual(billing.state.settlements.length, 1);
        assert.strictEqual((await h.db.prepare('SELECT COUNT(*) AS n FROM requests WHERE run_id = ?').get(sent.runId)).n * 1, 1);
    } finally { await h.stop(); await stub.close(); await billing.close(); }
});

t.test('a cancel that lands while the provider\'s answer starts its run still settles that answer once, and the run stays cancelled', async () => {
    const stub = await stubProvider();
    const billing = await fakeBilling();
    const h = await bootWith(stub, CREDIT_ENV(billing));
    try {
        const sent = await customerItemSent(h, stub);
        stub.answer(sent.providerBatch);
        const admin = { sub: 'svc:test', subject: { type: 'service', id: 'test' } };
        // The caller's cancel arrives after the run was read for the answer and before it is started.
        const prepare = h.db.prepare;
        let cancelled = 0;
        h.db.prepare = function (sql, ...rest) {
            const stmt = prepare.call(this, sql, ...rest);
            if (!cancelled && /UPDATE runs SET status = 'running', started_at = \? WHERE id = \? AND status = 'queued'/.test(sql)) {
                return { ...stmt, run: async (...args) => {
                    cancelled++;
                    assert.strictEqual((await h.runs.cancel(sent.runId, admin, { principalHas: () => true })).status, 'cancelled');
                    return stmt.run(...args);
                } };
            }
            return stmt;
        };
        try { assert.strictEqual((await h.batcher.pollOnce()).status, 'completed'); } finally { h.db.prepare = prepare; }
        assert.strictEqual(cancelled, 1, 'the cancel landed between the read and the start');
        const cost = (100 * 1000 + 50 * 2000) / 2 / 1e9;
        const run = await h.db.prepare('SELECT status, output, tokens_in, tokens_out, cost_usd, attempts FROM runs WHERE id = ?').get(sent.runId);
        assert.deepStrictEqual([run.status, run.output, Number(run.tokens_in), Number(run.tokens_out), Number(run.cost_usd), Number(run.attempts)],
            ['cancelled', null, 100, 50, cost, 1]);
        assert.strictEqual(billing.state.settlements.length, 1, 'the provider\'s charge is settled');
        const requests = await h.db.prepare('SELECT status, tokens_in, tokens_out, cost_usd FROM requests WHERE run_id = ?').all(sent.runId);
        assert.deepStrictEqual(requests.map((r) => [r.status, Number(r.tokens_in), Number(r.tokens_out), Number(r.cost_usd)]), [['ok', 100, 50, cost]]);
    } finally { await h.stop(); await stub.close(); await billing.close(); }
});

t.test('a cancelled run whose settle failed for a moment is settled by the replay, once, and stays cancelled', async () => {
    const stub = await stubProvider();
    const billing = await fakeBilling();
    const h = await bootWith(stub, CREDIT_ENV(billing));
    try {
        const sent = await customerItemSent(h, stub);
        const admin = { sub: 'svc:test', subject: { type: 'service', id: 'test' } };
        assert.strictEqual((await h.runs.cancel(sent.runId, admin, { principalHas: () => true })).status, 'cancelled');
        stub.answer(sent.providerBatch);
        // The database refuses the write of the cancelled run's usage once (a failover, a dropped connection).
        const prepare = h.db.prepare;
        let refused = 0;
        h.db.prepare = function (sql, ...rest) {
            const stmt = prepare.call(this, sql, ...rest);
            if (!refused && /UPDATE runs SET attempts = \?, tokens_in = \?/.test(sql) && /status = 'cancelled'/.test(sql)) {
                return { ...stmt, run: async () => { refused++; throw new Error('fixture: the database went away'); } };
            }
            return stmt;
        };
        try { await h.batcher.pollOnce(); } finally { h.db.prepare = prepare; }
        assert.strictEqual(refused, 1, 'the settle reached the write and it failed');
        const read = async () => h.db.prepare('SELECT status, output, tokens_in, tokens_out, cost_usd, attempts FROM runs WHERE id = ?').get(sent.runId);
        const after = await read();
        assert.deepStrictEqual([after.status, Number(after.tokens_in), Number(after.attempts)], ['cancelled', 0, 0], 'nothing was marked settled');
        assert.strictEqual((await h.db.prepare('SELECT COUNT(*) AS n FROM requests WHERE run_id = ?').get(sent.runId)).n * 1, 0);
        assert.strictEqual(billing.state.settlements.length, 0);
        // The batcher's replay: the item's settle claim and the batch's poll claim have expired.
        const old = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
        await h.db.prepare("UPDATE batch_queue SET claimed_until = ?, updated_at = ? WHERE status = 'settling'").run(old, old);
        await h.db.prepare('UPDATE provider_batches SET claimed_until = NULL').run();
        assert.strictEqual((await h.batcher.pollOnce()).status, 'completed');
        const cost = (100 * 1000 + 50 * 2000) / 2 / 1e9;
        const run = await read();
        assert.deepStrictEqual([run.status, run.output, Number(run.tokens_in), Number(run.tokens_out), Number(run.cost_usd), Number(run.attempts)],
            ['cancelled', null, 100, 50, cost, 1]);
        assert.strictEqual(billing.state.settlements.length, 1, 'the provider\'s charge is settled once');
        const requests = await h.db.prepare('SELECT status, tokens_in, tokens_out, cost_usd FROM requests WHERE run_id = ?').all(sent.runId);
        assert.deepStrictEqual(requests.map((r) => [r.status, Number(r.tokens_in), Number(r.tokens_out), Number(r.cost_usd)]), [['ok', 100, 50, cost]]);
        // A later replay of the same answer settles nothing more.
        const queued = await h.db.prepare('SELECT * FROM batch_queue WHERE run_id = ?').get(sent.runId);
        await h.runs.completeBatch(sent.runId, { ok: true, output: { text: 'again' }, usage: { input: 100, output: 50 }, cost, provider: 'shared', model: MODEL }, { plan: JSON.parse(queued.plan) });
        assert.deepStrictEqual(await read(), run);
        assert.strictEqual(billing.state.settlements.length, 1);
        assert.strictEqual((await h.db.prepare('SELECT COUNT(*) AS n FROM requests WHERE run_id = ?').get(sent.runId)).n * 1, 1);
    } finally { await h.stop(); await stub.close(); await billing.close(); }
});

t.test('outcome-types: a turn that ends in a tool call is complete; a cut or refused one says why', async () => {
    // The live adapters' status: a tool call is how the turn finished, not an early stop.
    assert.deepStrictEqual(textStatus.openAi({ finish_reason: 'tool_calls', message: { tool_calls: [{ id: 'c1' }] } }), {});
    assert.deepStrictEqual(textStatus.openAi({ finish_reason: 'function_call', message: {} }), {});
    assert.deepStrictEqual(textStatus.anthropic({ stop_reason: 'tool_use' }), {});
    assert.deepStrictEqual(textStatus.openAi({ finish_reason: 'length' }), { incomplete: true });
    assert.deepStrictEqual(textStatus.openAi({ finish_reason: 'content_filter' }), { incomplete: true });
    assert.deepStrictEqual(textStatus.anthropic({ stop_reason: 'max_tokens' }), { incomplete: true });
    assert.deepStrictEqual(textStatus.anthropic({ stop_reason: 'refusal' }), { incomplete: true });
    // The batch adapters' answers: a tool call carries no stop reason; a cut one does.
    const openai = createOpenAiCompatibleAdapter({ baseUrl: 'http://x/v1', apiKey: 'k' });
    const line = (id, finish) => JSON.stringify({ custom_id: id, response: { status_code: 200, body: { choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }] }, finish_reason: finish }], usage: { prompt_tokens: 3, completion_tokens: 2 } } }, error: null });
    const [called, cut] = openai.parseResults([line('a', 'tool_calls'), line('b', 'length')].join('\n'));
    assert.deepStrictEqual([called.ok, called.incomplete, called.stop_reason], [true, undefined, undefined]);
    assert.deepStrictEqual([cut.incomplete, cut.stop_reason], [true, 'truncated (length)']);
    const anthropic = createAnthropicAdapter({ baseUrl: 'http://x/v1', apiKey: 'k' });
    const msg = (id, stop) => JSON.stringify({ custom_id: id, result: { type: 'succeeded', message: { content: [{ type: 'tool_use', id: 't1', name: 'f', input: {} }], stop_reason: stop, usage: { input_tokens: 3, output_tokens: 2 } } } });
    const [used, capped] = anthropic.parseResults([msg('a', 'tool_use'), msg('b', 'max_tokens')].join('\n'));
    assert.deepStrictEqual([used.ok, used.incomplete, used.stop_reason], [true, undefined, undefined]);
    assert.deepStrictEqual([capped.incomplete, capped.stop_reason], [true, 'truncated (max_tokens)']);
    // End to end: the item and its run say nothing about an early stop.
    const stub = await stubProvider();
    const h = await bootWith(stub);
    try {
        const a = await h.batcher.enqueue({ principal: PRINCIPAL, provider: 'shared', model: MODEL, prompt: 'call a tool' });
        await h.batcher.enqueue({ principal: PRINCIPAL, provider: 'shared', model: MODEL, prompt: 'call another' });
        await h.batcher.submitOnce();
        stub.answer(stub.state.batches.keys().next().value, { finish: 'tool_calls' });
        await h.batcher.pollOnce();
        const item = await h.db.prepare('SELECT status, error_code, error_detail FROM batch_queue WHERE id = ?').get(a.id);
        assert.deepStrictEqual([item.status, item.error_code, item.error_detail], ['succeeded', null, null]);
        const run = await h.db.prepare('SELECT status, output FROM runs WHERE id = ?').get(a.runId);
        assert.strictEqual(run.status, 'succeeded');
        assert.deepStrictEqual([JSON.parse(run.output).incomplete, JSON.parse(run.output).stop_reason], [undefined, undefined]);
    } finally { await h.stop(); await stub.close(); }
});

t.test('ack-and-settlement-orders: a dispatch under a current claim is sent once, and a late acknowledgement never revives a released batch', async () => {
    const stub = await stubProvider();
    const h = await bootWith(stub);
    // A second worker on the same database.
    const other = createBatcher({ db: h.db, runs: h.runs, registry: h.registry, config: h.config, log: { warn() {}, log() {} } });
    const old = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const sends = () => stub.state.calls.filter((c) => c.path === '/v1/batches').length;
    try {
        // 1. A slow upload: while the provider takes the file, the dispatch's last write is long past (its worker
        //    keeps the claim itself current), and the other worker looks for lost dispatches.
        const a = await h.batcher.enqueue({ principal: PRINCIPAL, provider: 'shared', model: MODEL, prompt: 'first' });
        const b = await h.batcher.enqueue({ principal: PRINCIPAL, provider: 'shared', model: MODEL, prompt: 'second' });
        stub.state.onBatch = async () => {
            await h.db.prepare("UPDATE provider_batches SET updated_at = ? WHERE status = 'submitting'").run(old);
            await other.submitOnce();
        };
        assert.strictEqual((await h.batcher.submitOnce()).sent, 1);
        assert.strictEqual(sends(), 1, 'the items were sent to the provider once');
        const jobs = await h.db.prepare('SELECT id, status FROM provider_batches').all();
        assert.deepStrictEqual(jobs.map((j) => j.status), ['submitted']);
        const owned = await h.db.prepare('SELECT status, job_id FROM batch_queue WHERE id IN (?, ?)').all(a.id, b.id);
        assert.deepStrictEqual(owned.map((i) => [i.status, i.job_id]), [['submitted', jobs[0].id], ['submitted', jobs[0].id]]);
        stub.answer([...stub.state.batches.keys()][0]);
        await h.batcher.pollOnce();

        // 2. A stalled worker: its claim really expired, the other worker released the items and sent them in its
        //    own batch. The stalled worker's late acknowledgement leaves the released batch failed, says why and
        //    keeps the provider's id; the items are the other batch's, and each run is settled once.
        const c = await h.batcher.enqueue({ principal: PRINCIPAL, provider: 'shared', model: MODEL, prompt: 'third' });
        const d = await h.batcher.enqueue({ principal: PRINCIPAL, provider: 'shared', model: MODEL, prompt: 'fourth' });
        let late = null;
        stub.state.onBatch = async (providerId) => {
            late = providerId;
            await h.db.prepare("UPDATE provider_batches SET claimed_until = ?, updated_at = ? WHERE status = 'submitting'").run(old, old);
            assert.strictEqual((await other.submitOnce()).sent, 1);
        };
        assert.strictEqual((await h.batcher.submitOnce()).sent, 0, 'the late acknowledgement is not a sent batch');
        assert.strictEqual(sends(), 3);
        const stalled = await h.db.prepare('SELECT status, error_code, provider_batch_id FROM provider_batches WHERE provider_batch_id = ?').get(late);
        assert.deepStrictEqual([stalled.status, stalled.error_code], ['failed', 'batch.ack_lost']);
        const live = await h.db.prepare("SELECT id FROM provider_batches WHERE status = 'submitted'").all();
        assert.strictEqual(live.length, 1);
        const items = await h.db.prepare('SELECT status, job_id FROM batch_queue WHERE id IN (?, ?)').all(c.id, d.id);
        assert.deepStrictEqual(items.map((i) => [i.status, i.job_id]), [['submitted', live[0].id], ['submitted', live[0].id]]);
        for (const id of [...stub.state.batches.keys()].slice(1)) stub.answer(id);
        await h.batcher.pollOnce();
        await h.batcher.pollOnce();
        for (const it of [a, b, c, d]) {
            const run = await h.db.prepare('SELECT status, tokens_in, tokens_out FROM runs WHERE id = ?').get(it.runId);
            assert.deepStrictEqual([run.status, Number(run.tokens_in), Number(run.tokens_out)], ['succeeded', 100, 50]);
            assert.strictEqual((await h.db.prepare('SELECT COUNT(*) AS n FROM requests WHERE run_id = ?').get(it.runId)).n * 1, 1);
        }
    } finally { await h.stop(); await stub.close(); }
});

t.test('ack-and-settlement-orders: a settle that stopped after its run started is finished from its receipt, once, with the provider\'s file gone', async () => {
    const stub = await stubProvider();
    const billing = await fakeBilling();
    const h = await bootWith(stub, CREDIT_ENV(billing));
    try {
        const sent = await customerItemSent(h, stub);
        stub.answer(sent.providerBatch);
        // The worker stops after the run started and before its terminal status committed.
        const prepare = h.db.prepare;
        let refused = 0;
        h.db.prepare = function (sql, ...rest) {
            const stmt = prepare.call(this, sql, ...rest);
            if (/UPDATE runs SET status = 'succeeded'/.test(sql) || /UPDATE runs SET status = \?, error_code = \?/.test(sql)) {
                return { ...stmt, run: async () => { refused++; throw new Error('fixture: the worker stopped'); } };
            }
            return stmt;
        };
        try { await h.batcher.pollOnce(); } finally { h.db.prepare = prepare; }
        assert.ok(refused >= 1, 'the settle reached the run\'s terminal write');
        const read = async () => h.db.prepare('SELECT status, tokens_in, tokens_out, cost_usd, attempts FROM runs WHERE id = ?').get(sent.runId);
        assert.strictEqual((await read()).status, 'running');
        // Nothing of the stopped settle is counted: no request row, no Billing settle. The receipt is kept.
        assert.strictEqual((await h.db.prepare('SELECT COUNT(*) AS n FROM requests WHERE run_id = ?').get(sent.runId)).n * 1, 0);
        assert.strictEqual(billing.state.settlements.length, 0);
        const held = await h.db.prepare('SELECT status, receipt FROM batch_queue WHERE run_id = ?').get(sent.runId);
        assert.strictEqual(held.status, 'settling');
        assert.ok(held.receipt, 'the measured answer was written before the run was touched');
        // The provider's file is gone by the time the claim expires.
        const b = stub.state.batches.get(sent.providerBatch);
        stub.state.files.set(b.output_file_id, '');
        const old = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
        await h.db.prepare("UPDATE batch_queue SET claimed_until = ?, updated_at = ? WHERE status = 'settling'").run(old, old);
        await h.db.prepare('UPDATE provider_batches SET claimed_until = NULL').run();
        await h.batcher.pollOnce();
        const cost = (100 * 1000 + 50 * 2000) / 2 / 1e9;
        const run = await read();
        assert.deepStrictEqual([run.status, Number(run.tokens_in), Number(run.tokens_out), Number(run.cost_usd)], ['succeeded', 100, 50, cost]);
        const requests = await h.db.prepare('SELECT status, tokens_in, tokens_out, cost_usd FROM requests WHERE run_id = ?').all(sent.runId);
        assert.deepStrictEqual(requests.map((r) => [r.status, Number(r.tokens_in), Number(r.tokens_out), Number(r.cost_usd)]), [['ok', 100, 50, cost]]);
        assert.strictEqual(billing.state.settlements.length, 1, 'the customer is charged once');
        const done = await h.db.prepare('SELECT status, claimed_by, cost_nano_usd FROM batch_queue WHERE run_id = ?').get(sent.runId);
        assert.deepStrictEqual([done.status, done.claimed_by, Number(done.cost_nano_usd)], ['succeeded', null, 100000]);
        const item = await h.db.prepare('SELECT status, charged_nano_usd FROM batch_items WHERE batch_id = ?').get(sent.batchId);
        assert.deepStrictEqual([item.status, Number(item.charged_nano_usd)], ['succeeded', 100000]);
        // Another pass and another replay of the same answer change nothing.
        await h.batcher.pollOnce();
        const queued = await h.db.prepare('SELECT * FROM batch_queue WHERE run_id = ?').get(sent.runId);
        await h.runs.completeBatch(sent.runId, { ok: true, output: { text: 'again' }, usage: { input: 100, output: 50 }, cost, provider: 'shared', model: MODEL }, { plan: JSON.parse(queued.plan), replay: true });
        assert.deepStrictEqual(await read(), run);
        assert.strictEqual(billing.state.settlements.length, 1);
        assert.strictEqual((await h.db.prepare('SELECT COUNT(*) AS n FROM requests WHERE run_id = ?').get(sent.runId)).n * 1, 1);
    } finally { await h.stop(); await stub.close(); await billing.close(); }
});

t.test('ack-and-settlement-orders: a hold Billing refuses after the provider answered fails the run with its measured spend', async () => {
    const stub = await stubProvider();
    const billing = await fakeBilling();
    const h = await bootWith(stub, CREDIT_ENV(billing));
    try {
        const sent = await customerItemSent(h, stub);
        // The payer's Balance is gone by the time the provider answers.
        billing.state.balance = 0n;
        stub.answer(sent.providerBatch);
        await h.batcher.pollOnce();
        const cost = (100 * 1000 + 50 * 2000) / 2 / 1e9;
        const run = await h.db.prepare('SELECT status, tokens_in, tokens_out, cost_usd FROM runs WHERE id = ?').get(sent.runId);
        assert.deepStrictEqual([run.status, Number(run.tokens_in), Number(run.tokens_out), Number(run.cost_usd)], ['failed', 100, 50, cost]);
        const requests = await h.db.prepare('SELECT status, tokens_in, tokens_out, cost_usd FROM requests WHERE run_id = ?').all(sent.runId);
        assert.deepStrictEqual(requests.map((r) => [r.status, Number(r.tokens_in), Number(r.tokens_out), Number(r.cost_usd)]), [['ok', 100, 50, cost]]);
    } finally { await h.stop(); await stub.close(); await billing.close(); }
});

/** The Report records (ai.call.recorded) of one run. */
async function recordsOf(h, runId) {
    const rows = await h.db.prepare("SELECT envelope FROM event_outbox WHERE envelope->>'event_type' = 'ai.call.recorded'").all();
    return rows.map((x) => (typeof x.envelope === 'string' ? JSON.parse(x.envelope) : x.envelope).payload).filter((x) => x.run_id === runId);
}

/**
 * A credits-on service whose Report records stay in the outbox (publishing on, Events unreachable), as
 * credits-run does; stop() also puts the environment back.
 */
async function bootRecording(stub, billing) {
    const saved = { url: process.env.EVENTS_URL, secret: process.env.OV_OAUTH_CLIENT_SECRET };
    process.env.EVENTS_URL = 'http://127.0.0.1:9';
    process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';
    const restore = () => {
        for (const [k, v] of [['EVENTS_URL', saved.url], ['OV_OAUTH_CLIENT_SECRET', saved.secret]]) {
            if (v === undefined) delete process.env[k]; else process.env[k] = v;
        }
    };
    let h;
    try { h = await bootWith(stub, CREDIT_ENV(billing)); }
    catch (err) { restore(); throw err; }
    const stop = h.stop;
    h.stop = async () => { try { await stop(); } finally { restore(); } };
    return h;
}

/**
 * Run one poll and stop it where a worker could stop: Billing has the settle in hand and never answers. Returns
 * what the database holds at that moment (what a stopped worker leaves), then lets the poll end as if the
 * worker were gone (Billing never took the settle).
 */
async function stopAtSettle(h, billing, runId) {
    billing.state.holdSettle = true;
    const arrived = new Promise((resolve) => { billing.state.onSettle = resolve; });
    const poll = h.batcher.pollOnce();
    const inFlight = await arrived;
    const run = await h.db.prepare('SELECT status, tokens_in, tokens_out, cost_usd, attempts FROM runs WHERE id = ?').get(runId);
    const owed = (await h.db.prepare('SELECT id, status, settle_body FROM credit_settle_queue ORDER BY id').all())
        .map((r) => ({ id: r.id, status: r.status, body: typeof r.settle_body === 'string' ? JSON.parse(r.settle_body) : r.settle_body }));
    const receipts = await h.db.prepare('SELECT body FROM ai_receipts WHERE run_id = ?').all(runId);
    const records = await recordsOf(h, runId);
    billing.state.holdSettle = false;
    inFlight.res.destroy();
    await poll;
    return { inFlight, run, owed, receipts, records };
}

t.test('settle-assurance: a worker that stops while Billing takes a batch settle leaves it owed with the run, its receipt and its record, and it is charged once', async () => {
    const stub = await stubProvider();
    const billing = await fakeBilling();
    const h = await bootRecording(stub, billing);
    try {
        const sent = await customerItemSent(h, stub);
        stub.answer(sent.providerBatch);
        const cost = (100 * 1000 + 50 * 2000) / 2 / 1e9;
        const at = await stopAtSettle(h, billing, sent.runId);
        // What the stopped worker leaves: the run finished, and everything it owes and records with it.
        assert.deepStrictEqual([at.run.status, Number(at.run.tokens_in), Number(at.run.tokens_out), Number(at.run.cost_usd)], ['succeeded', 100, 50, cost]);
        assert.deepStrictEqual(at.owed.map((o) => [o.id, o.status]), [[at.inFlight.body.idempotency_key, 'queued']], 'the settle is owed before Billing hears of it');
        assert.deepStrictEqual(at.owed[0].body, at.inFlight.body, 'the owed settle is the one Billing was sent');
        assert.strictEqual(at.receipts.length, 1, 'the receipt committed with the run');
        const receipt = typeof at.receipts[0].body === 'string' ? JSON.parse(at.receipts[0].body) : at.receipts[0].body;
        assert.strictEqual(Number(receipt.cost_usd), cost);
        assert.strictEqual(at.records.length, 1, 'the Report record committed with the run');
        assert.deepStrictEqual([at.records[0].input, at.records[0].output], [100, 50]);
        // Billing never took it; the outbox delivers the same body under the same key, once.
        assert.strictEqual(billing.state.settlements.length, 0);
        assert.strictEqual((await h.credits.drainSettlements({ force: true })).sent, 1);
        assert.strictEqual(billing.state.settlements.length, 1);
        assert.deepStrictEqual(billing.state.settlements[0].body, at.inFlight.body);
        assert.strictEqual((await h.credits.drainSettlements({ force: true })).sent, 0);
        // The item finished, and a replay of the same answer charges and records nothing more.
        const queued = await h.db.prepare('SELECT * FROM batch_queue WHERE run_id = ?').get(sent.runId);
        assert.strictEqual(queued.status, 'succeeded');
        await h.runs.completeBatch(sent.runId, { ok: true, output: { text: 'again' }, usage: { input: 100, output: 50 }, cost, provider: 'shared', model: MODEL }, { plan: JSON.parse(queued.plan), replay: true });
        assert.strictEqual(billing.state.settlements.length, 1);
        assert.strictEqual((await h.db.prepare('SELECT COUNT(*) AS n FROM ai_receipts WHERE run_id = ?').get(sent.runId)).n * 1, 1);
        assert.strictEqual((await recordsOf(h, sent.runId)).length, 1);
        assert.strictEqual((await h.db.prepare('SELECT COUNT(*) AS n FROM credit_settle_queue').get()).n * 1, 1);

        // A settle Billing takes at once closes its owed row: the outbox never sends it again.
        const next = await customerItemSent(h, stub);
        stub.answer(next.providerBatch);
        await h.batcher.pollOnce();
        assert.strictEqual(billing.state.settlements.length, 2);
        const rows = await h.db.prepare('SELECT id, status FROM credit_settle_queue ORDER BY created_at').all();
        assert.deepStrictEqual(rows.map((r) => r.status), ['sent', 'sent']);
        assert.strictEqual((await h.credits.drainSettlements({ force: true })).sent, 0);
    } finally { await h.stop(); await stub.close(); await billing.close(); }
});

t.test('settle-assurance: a cancelled run\'s measured batch answer is owed with its claim, its receipt and its record when the worker stops at the settle', async () => {
    const stub = await stubProvider();
    const billing = await fakeBilling();
    const h = await bootRecording(stub, billing);
    try {
        const sent = await customerItemSent(h, stub);
        const admin = { sub: 'svc:test', subject: { type: 'service', id: 'test' } };
        assert.strictEqual((await h.runs.cancel(sent.runId, admin, { principalHas: () => true })).status, 'cancelled');
        stub.answer(sent.providerBatch);
        const cost = (100 * 1000 + 50 * 2000) / 2 / 1e9;
        const at = await stopAtSettle(h, billing, sent.runId);
        assert.deepStrictEqual([at.run.status, Number(at.run.tokens_in), Number(at.run.tokens_out), Number(at.run.cost_usd), Number(at.run.attempts)], ['cancelled', 100, 50, cost, 1]);
        assert.deepStrictEqual(at.owed.map((o) => [o.id, o.status]), [[at.inFlight.body.idempotency_key, 'queued']]);
        assert.deepStrictEqual(at.owed[0].body, at.inFlight.body);
        assert.strictEqual(at.receipts.length, 1);
        assert.strictEqual(at.records.length, 1);
        assert.strictEqual((await h.credits.drainSettlements({ force: true })).sent, 1);
        assert.strictEqual(billing.state.settlements.length, 1);
        assert.deepStrictEqual(billing.state.settlements[0].body, at.inFlight.body);
    } finally { await h.stop(); await stub.close(); await billing.close(); }
});

t.test('settle-assurance: a batch answer whose receipt cannot be written commits nothing of its finish, and the replay finishes it once with its receipt', async () => {
    const stub = await stubProvider();
    const billing = await fakeBilling();
    const h = await bootRecording(stub, billing);
    try {
        const sent = await customerItemSent(h, stub);
        stub.answer(sent.providerBatch);
        const cost = (100 * 1000 + 50 * 2000) / 2 / 1e9;
        // The receipt's write fails (a fixture), after its row went in, so the finish is interrupted at the receipt.
        // (A fixture in code: the test database's user does not own its tables, so it cannot rename or alter them.)
        const record = h.receipts.record;
        let refused = 0;
        h.receipts.record = async (...args) => { await record(...args); refused += 1; throw new Error('the receipt could not be written (fixture)'); };
        try { await h.batcher.pollOnce(); }
        finally { h.receipts.record = record; }
        assert.strictEqual(refused, 1, 'the finish reached the receipt');
        assert.strictEqual((await h.db.prepare('SELECT COUNT(*) AS n FROM ai_receipts WHERE run_id = ?').get(sent.runId)).n * 1, 0, 'the receipt row rolled back with the finish');
        const read = async () => h.db.prepare('SELECT status, tokens_in, tokens_out, cost_usd FROM runs WHERE id = ?').get(sent.runId);
        // Nothing of the finish committed: no terminal status, request row, owed settle or record; Billing was not told.
        assert.strictEqual((await read()).status, 'running');
        assert.strictEqual((await h.db.prepare('SELECT COUNT(*) AS n FROM requests WHERE run_id = ?').get(sent.runId)).n * 1, 0);
        assert.strictEqual((await h.db.prepare('SELECT COUNT(*) AS n FROM credit_settle_queue').get()).n * 1, 0);
        assert.strictEqual((await recordsOf(h, sent.runId)).length, 0);
        assert.strictEqual(billing.state.settlements.length, 0);
        const held = await h.db.prepare('SELECT status, receipt FROM batch_queue WHERE run_id = ?').get(sent.runId);
        assert.deepStrictEqual([held.status, Boolean(held.receipt)], ['settling', true]);
        // The replay, once the settle claim has expired, finishes it from the batch receipt.
        const old = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
        await h.db.prepare("UPDATE batch_queue SET claimed_until = ?, updated_at = ? WHERE status = 'settling'").run(old, old);
        await h.db.prepare('UPDATE provider_batches SET claimed_until = NULL').run();
        await h.batcher.pollOnce();
        const run = await read();
        assert.deepStrictEqual([run.status, Number(run.tokens_in), Number(run.tokens_out), Number(run.cost_usd)], ['succeeded', 100, 50, cost]);
        assert.strictEqual((await h.db.prepare('SELECT COUNT(*) AS n FROM ai_receipts WHERE run_id = ?').get(sent.runId)).n * 1, 1, 'the run has its receipt');
        assert.strictEqual((await h.db.prepare('SELECT COUNT(*) AS n FROM requests WHERE run_id = ?').get(sent.runId)).n * 1, 1);
        assert.strictEqual((await recordsOf(h, sent.runId)).length, 1);
        assert.strictEqual(billing.state.settlements.length, 1, 'the customer is charged once');
        const done = await h.db.prepare('SELECT status FROM batch_queue WHERE run_id = ?').get(sent.runId);
        assert.strictEqual(done.status, 'succeeded');
    } finally { await h.stop(); await stub.close(); await billing.close(); }
});

t.test('a customer item re-routed past its deadline keeps the answer and the charge of its one run', async () => {
    const stub = await stubProvider();
    const billing = await fakeBilling();
    const h = await bootWith(stub, {
        AI_CREDITS: '1', AI_MODEL_CATALOG: '1', USAGE_SAMPLES: 'off',
        OV_BILLING_INTERNAL_URL: billing.url, OV_NETWORK_INTERNAL_URL: billing.url,
        OV_OAUTH_CLIENT_SECRET: 'test-secret', OV_OAUTH_CLIENT_ID: 'ai',
    });
    try {
        // The ordinary path may use the shared provider too (it needs no key), so the re-routed run is paid.
        await h.registry.upsertProvider({ key: 'shared', base_url: `${stub.url}/v1`, auth_mode: 'none', default_model: MODEL, provider_access: 'OWN_DEPLOYMENT', billing_profile: 'metered' }, { actor: 'test' });
        await h.registry.upsertModel({ provider_key: 'shared', model_key: MODEL, type: 'chat', cost: { in_per_mtok: 1, out_per_mtok: 2, source: 'urn:openvibe:ai:test', verified_at: '2026-01-01' }, metadata: { rate_version: 'retail-1' } }, { actor: 'test' });
        const person = token('dana', ALL, { sub: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2B4', actorType: 'user' });
        const res = await request(h.base, 'POST', '/api/v1/batches', { tok: person, body: { items: [{ prompt: 'a customer prompt' }], model: MODEL } });
        assert.strictEqual(res.status, 201);
        const batchId = res.body.batch.id;
        const first = await h.batches.runOnce();
        assert.strictEqual(first.route, 'native-batch', JSON.stringify(first));
        await h.db.prepare("UPDATE batch_queue SET created_at = ? WHERE status = 'queued'").run(new Date(Date.now() - 60000).toISOString());
        await h.batcher.submitOnce();
        // The provider is still working, and the item's deadline has passed: the poll re-routes it.
        await h.db.prepare("UPDATE batch_queue SET deadline_at = ? WHERE status = 'submitted'").run(new Date(Date.now() - 1000).toISOString());
        const polled = await h.batcher.pollOnce();
        assert.strictEqual(polled.status, 'rerouted', JSON.stringify(polled));
        const ordinary = () => stub.state.calls.filter((c) => c.path === '/v1/chat/completions').length;
        assert.strictEqual(ordinary(), 1, 'the ordinary path answered once');
        const queued = await h.db.prepare('SELECT run_id FROM batch_queue WHERE batch_id = ?').all(batchId);
        assert.strictEqual(queued.length, 1);
        const run = await h.db.prepare('SELECT id, status, output, cost_usd FROM runs WHERE id = ?').get(queued[0].run_id);
        assert.strictEqual(run.status, 'succeeded');
        assert.ok(Number(run.cost_usd) > 0, 'the run has a cost');
        const charge = BigInt(Number(run.cost_usd).toFixed(9).replace('.', '')).toString();
        const settled = billing.state.settlements.length;
        assert.strictEqual(settled, 1, 'the customer was charged once');
        const item = await h.db.prepare('SELECT status, run_id, answer, cost_nano_usd, charged_nano_usd, capacity, claimed_until FROM batch_items WHERE batch_id = ?').get(batchId);
        assert.strictEqual(item.status, 'succeeded');
        assert.strictEqual(item.run_id, run.id);
        assert.strictEqual(item.answer, 'the ordinary path answered');
        assert.strictEqual(String(item.charged_nano_usd), charge);
        assert.strictEqual(String(item.cost_nano_usd), charge);
        assert.strictEqual(item.capacity, 'rerouted');
        const batch = await h.db.prepare('SELECT status FROM batches WHERE id = ?').get(batchId);
        assert.strictEqual(batch.status, 'succeeded');
        // A later pass of the batch worker finds nothing to do: no second run, no second charge.
        const later = await h.batches.runOnce();
        assert.strictEqual(later.skipped, 'no item', JSON.stringify(later));
        await h.batcher.runOnce();
        assert.strictEqual(ordinary(), 1);
        assert.strictEqual(billing.state.settlements.length, settled);
        const runs = await h.db.prepare("SELECT id FROM runs WHERE workflow_key = 'ai.complete'").all();
        assert.strictEqual(runs.length, 1, 'the item has one run');
        const after = await h.db.prepare('SELECT status, run_id, answer, charged_nano_usd FROM batch_items WHERE batch_id = ?').get(batchId);
        assert.deepStrictEqual({ ...after, charged_nano_usd: String(after.charged_nano_usd) },
            { status: 'succeeded', run_id: run.id, answer: 'the ordinary path answered', charged_nano_usd: charge });

        // An item the earlier release put back to waiting (no answer, nothing charged) while its run was
        // charged: the batch worker writes it from that run, and never runs it again.
        await h.db.prepare(`UPDATE batch_items SET status = 'waiting', answer = NULL, cost_nano_usd = 0, charged_nano_usd = 0,
            error_code = 'batch.rerouted', error_detail = 'the provider could not meet the deadline' WHERE batch_id = ?`).run(batchId);
        await h.db.prepare("UPDATE batches SET status = 'running', finished_at = NULL WHERE id = ?").run(batchId);
        const healed = await h.batches.runOnce();
        assert.strictEqual(healed.rerouted, true, JSON.stringify(healed));
        assert.strictEqual(ordinary(), 1, 'no second run on the ordinary path');
        assert.strictEqual(stub.state.calls.filter((c) => c.path === '/v1/batches').length, 1, 'no second provider batch');
        const fixed = await h.db.prepare('SELECT status, run_id, answer, charged_nano_usd, error_code FROM batch_items WHERE batch_id = ?').get(batchId);
        assert.deepStrictEqual({ ...fixed, charged_nano_usd: String(fixed.charged_nano_usd) },
            { status: 'succeeded', run_id: run.id, answer: 'the ordinary path answered', charged_nano_usd: charge, error_code: null });
        assert.strictEqual((await h.db.prepare('SELECT status FROM batches WHERE id = ?').get(batchId)).status, 'succeeded');
        assert.strictEqual((await h.batches.runOnce()).skipped, 'no item');
    } finally { await h.stop(); await stub.close(); await billing.close(); }
});

t.test('a cancel after the claim and before the native send gives the provider nothing', async () => {
    const stub = await stubProvider();
    const billing = await fakeBilling();
    const h = await bootWith(stub, {
        AI_CREDITS: '1', USAGE_SAMPLES: 'off',
        OV_BILLING_INTERNAL_URL: billing.url, OV_NETWORK_INTERNAL_URL: billing.url,
        OV_OAUTH_CLIENT_SECRET: 'test-secret', OV_OAUTH_CLIENT_ID: 'ai',
    });
    try {
        const ULID = '01JAB2C3D4E5F6G7H8J9K0MNPQ';
        const PRJ = `prj_${ULID}`;
        const appTok = token('app', ['ai.app.run'], { sub: `app:app_${ULID}`, actorType: 'app', ns: [PRJ, `app.${PRJ}.*`], extra: { project_id: PRJ, env: 'production' } });
        const res = await request(h.base, 'POST', '/api/v1/batches', { tok: appTok, body: { items: [{ prompt: 'a customer prompt' }], model: MODEL } });
        assert.strictEqual(res.status, 201, res.text);
        const batchId = res.body.batch.id;
        // The worker has claimed the item and looks its model up when the owner cancels the batch.
        const listModels = h.registry.listModels;
        h.registry.listModels = async (...args) => {
            h.registry.listModels = listModels;
            const c = await request(h.base, 'POST', `/api/v1/batches/${batchId}/cancel`, { tok: appTok });
            assert.strictEqual(c.status, 200, c.text);
            return listModels.apply(h.registry, args);
        };
        const run = await h.batches.runOnce();
        assert.notStrictEqual(run.queued, true, JSON.stringify(run));
        const item = await h.db.prepare('SELECT * FROM batch_items WHERE batch_id = ?').get(batchId);
        assert.strictEqual(item.status, 'cancelled', JSON.stringify(item));
        assert.strictEqual(item.run_id, null, 'no run was made');
        assert.strictEqual((await h.db.prepare('SELECT COUNT(*)::int AS n FROM batch_queue').get()).n, 0, 'nothing waits for the provider');
        assert.strictEqual((await h.db.prepare('SELECT status FROM batches WHERE id = ?').get(batchId)).status, 'cancelled');
    } finally { await h.stop(); await stub.close(); await billing.close(); }
});

/** A small fake Billing: the hold and the settle, and what they were told. */
async function fakeBilling({ balance = 1000000000000n } = {}) {
    const state = { balance: BigInt(balance), held: 0n, holds: new Map(), settlements: [], seq: 0, holdSettle: false, onSettle: null };
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            const path = new URL(req.url, 'http://x').pathname;
            let body = {};
            body = bodyOf(raw, req.headers['content-type']);
            const send = (status, out) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(out)); };
            if (path === '/internal/credits/holds') {
                const want = BigInt(String(body.max_nano_usd || '0'));
                if (want > state.balance - state.held) {
                    return send(402, { detail: 'not enough balance', title: 'Insufficient funds' });
                }
                const prev = state.holds.get(body.idempotency_key);
                if (prev) return send(201, { hold_id: prev.hold_id, held_nano_usd: prev.held_nano_usd, available_nano_usd: String(state.balance - state.held), lease_expires_at: new Date(Date.now() + 300000).toISOString() });
                const id = `hld_${++state.seq}`;
                state.holds.set(body.idempotency_key, { hold_id: id, held_nano_usd: String(body.max_nano_usd), subject: body.subject, project_id: body.project_id || null });
                state.held += BigInt(String(body.max_nano_usd));
                return send(201, { hold_id: id, held_nano_usd: String(body.max_nano_usd), available_nano_usd: String(state.balance - state.held), lease_expires_at: new Date(Date.now() + 300000).toISOString() });
            }
            if (path.startsWith('/internal/credits/holds/') && path.endsWith('/settle')) {
                // A test may stop the worker while Billing takes the settle: it is never answered, nor taken.
                if (state.holdSettle) {
                    const arrived = state.onSettle;
                    state.onSettle = null;
                    if (arrived) arrived({ res, body });
                    return;
                }
                state.settlements.push({ path, body });
                const hold = [...state.holds.values()].find((x) => x.hold_id === decodeURIComponent(path.split('/')[4]));
                const held = hold ? BigInt(hold.held_nano_usd) : 0n;
                // Billing's settlement names its hold, payer and project (OpenVibe.Billing presentSettlement).
                return send(201, { hold_id: hold ? hold.hold_id : null, subject: hold ? hold.subject : null, project_id: hold ? hold.project_id : null,
                    charge_nano_usd: '0', released_nano_usd: String(held), journal_id: `txn_${state.settlements.length}`, shortfall_nano_usd: '0' });
            }
            if (path.startsWith('/internal/credits/holds/') && path.endsWith('/release')) {
                return send(200, { released: true });
            }
            if (path === '/oauth/token') return send(200, { access_token: 'test-token', token_type: 'Bearer', expires_in: 300, scope: '' });
            if (path === '/api/v1/usage') return send(201, { ok: true });
            return send(404, { error: 'not found' });
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${server.address().port}`;
    return { url, state, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) };
}

t.test('a first-party service with the ai.batches.create grant may open a batch of the network\'s own', async () => {
    const stub = await stubProvider();
    const h = await bootWith(stub);
    try {
        // The grant: the batch is the network's own, and it names the service that asked.
        const granted = token('live', ['ai.run.create', 'ai.batches.create'], { sub: 'svc:live' });
        const res = await request(h.base, 'POST', '/api/v1/batches', { tok: granted, body: { items: [{ prompt: 'a service prompt' }], model: MODEL } });
        assert.strictEqual(res.status, 201, res.text);
        assert.strictEqual(res.body.batch.owner_type, 'service');
        assert.strictEqual(res.body.batch.owner_id, 'live');
        // A service without the grant may not open one.
        const plain = token('live', ['ai.run.create'], { sub: 'svc:live' });
        const refused = await request(h.base, 'POST', '/api/v1/batches', { tok: plain, body: { items: [{ prompt: 'a service prompt' }] } });
        assert.strictEqual(refused.status, 403);
        assert.strictEqual(refused.body.code, 'batch.no_grant');
    } finally { await h.stop(); await stub.close(); }
});

t.test('a restart while the batch waits leaves the run queued, and the answer still finishes it', async () => {
    const stub = await stubProvider();
    const billing = await fakeBilling();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-batch-restart-'));
    const env = {
        AI_CREDITS: '1', USAGE_SAMPLES: 'off',
        OV_BILLING_INTERNAL_URL: billing.url, OV_NETWORK_INTERNAL_URL: billing.url,
        OV_OAUTH_CLIENT_SECRET: 'test-secret', OV_OAUTH_CLIENT_ID: 'ai',
    };
    const h1 = await bootWith(stub, env, dir);
    try {
        const ULID = '01JAB2C3D4E5F6G7H8J9K0MNPQ';
        const PRJ = `prj_${ULID}`;
        const appTok = token('app', ['ai.app.run'], { sub: `app:app_${ULID}`, actorType: 'app', ns: [PRJ, `app.${PRJ}.*`], extra: { project_id: PRJ, env: 'production' } });
        const res = await request(h1.base, 'POST', '/api/v1/batches', { tok: appTok, body: { items: [{ prompt: 'a customer prompt' }], model: MODEL } });
        assert.strictEqual(res.status, 201, res.text);
        const run = await h1.batches.runOnce();
        assert.strictEqual(run.route, 'native-batch');
        assert.strictEqual(run.queued, true);
        const item = await h1.db.prepare('SELECT * FROM batch_items WHERE batch_id = ?').get(res.body.batch.id);
        // The group goes out to the provider.
        await h1.db.prepare("UPDATE batch_queue SET created_at = ? WHERE status = 'queued'").run(new Date(Date.now() - 60000).toISOString());
        await h1.batcher.submitOnce();
        assert.strictEqual(stub.state.calls.filter((c) => c.path === '/v1/batches').length, 1);
        // The service goes away with the run still waiting for the provider.
        await h1.stop();

        // A restart on the same database: the run is still waiting, so it is not interrupted.
        const h2 = await bootWith(stub, env, dir);
        try {
            const row = await h2.db.prepare('SELECT status FROM runs WHERE id = ?').get(item.run_id);
            assert.strictEqual(row.status, 'queued', 'the restart did not fail the waiting run');
            // The provider answers, and the run finishes on the ordinary path.
            const providerBatch = stub.state.batches.keys().next().value;
            stub.answer(providerBatch, { text: {} });
            await h2.batcher.pollOnce();
            const done = await h2.db.prepare('SELECT * FROM runs WHERE id = ?').get(item.run_id);
            assert.strictEqual(done.status, 'succeeded');
            assert.ok(String(done.output).includes('answer for'), 'the run carries the provider\'s answer');
            assert.ok(Number(done.cost_usd) > 0, 'the run carries the batch cost');
            assert.ok(billing.state.settlements.length >= 1, 'the customer was charged the ordinary way');
        } finally { await h2.stop(); }
    } finally { await stub.close(); await billing.close(); }
});

t.test('a customer who cannot pay is refused before the provider is given the work', async () => {
    const stub = await stubProvider();
    const billing = await fakeBilling({ balance: 1n });
    const h = await bootWith(stub, {
        AI_CREDITS: '1', USAGE_SAMPLES: 'off',
        OV_BILLING_INTERNAL_URL: billing.url, OV_NETWORK_INTERNAL_URL: billing.url,
        OV_OAUTH_CLIENT_SECRET: 'test-secret', OV_OAUTH_CLIENT_ID: 'ai',
    });
    try {
        const ULID = '01JAB2C3D4E5F6G7H8J9K0MNPQ';
        const PRJ = `prj_${ULID}`;
        const appTok = token('app', ['ai.app.run'], { sub: `app:app_${ULID}`, actorType: 'app', ns: [PRJ, `app.${PRJ}.*`], extra: { project_id: PRJ, env: 'production' } });
        const res = await request(h.base, 'POST', '/api/v1/batches', { tok: appTok, body: { items: [{ prompt: 'a customer prompt' }], model: MODEL } });
        assert.strictEqual(res.status, 201, res.text);
        const run = await h.batches.runOnce();
        assert.strictEqual(run.queued, false);
        assert.strictEqual(run.error, 'billing.insufficient_funds');
        // The provider was never asked to do the work: nobody owes it anything.
        assert.strictEqual(stub.state.calls.filter((c) => c.path === '/v1/batches').length, 0);
        const item = await h.db.prepare('SELECT * FROM batch_items WHERE batch_id = ?').get(res.body.batch.id);
        assert.strictEqual(item.status, 'failed');
        assert.strictEqual(item.error_code, 'billing.insufficient_funds');
    } finally { await h.stop(); await stub.close(); await billing.close(); }
});

t.test('a key’s strict privacy keeps its batch off a provider batch API that may keep or train on the prompt', async () => {
    const stub = await stubProvider();
    const billing = await fakeBilling();
    const h = await bootWith(stub, {
        AI_CREDITS: '1', USAGE_SAMPLES: 'off',
        OV_BILLING_INTERNAL_URL: billing.url, OV_NETWORK_INTERNAL_URL: billing.url,
        OV_OAUTH_CLIENT_SECRET: 'test-secret', OV_OAUTH_CLIENT_ID: 'ai',
    });
    try {
        const ULID = '01JAB2C3D4E5F6G7H8J9K0MNPQ';
        const PRJ = `prj_${ULID}`;
        const appTok = token('app', ['ai.app.run'], { sub: `app:app_${ULID}`, actorType: 'app', ns: [PRJ, `app.${PRJ}.*`], extra: { project_id: PRJ, env: 'production' } });
        // The key's strict-privacy switch, as the Exchange saves it: the project's "default" preset.
        const presets = require('../server/exchange/presets').createPresets({ db: h.db });
        await presets.put({ owner: { type: 'project', id: PRJ }, name: 'default', policy: { data_policy: 'private', community: false } });
        const res = await request(h.base, 'POST', '/api/v1/batches', { tok: appTok, body: { items: [{ prompt: 'a private customer prompt' }], model: MODEL } });
        assert.strictEqual(res.status, 201, res.text);
        const batchId = res.body.batch.id;
        // The shared provider declares no data policy (anonymized): its batch API may not take a strict key's prompt.
        const run = await h.batches.runOnce();
        assert.notStrictEqual(run.queued, true, JSON.stringify(run));
        assert.strictEqual((await h.db.prepare('SELECT COUNT(*)::int AS n FROM batch_queue').get()).n, 0, 'nothing waits for that provider');
        await h.batcher.submitOnce();
        assert.strictEqual(stub.state.calls.length, 0, 'the provider was given nothing');
        // The refused route was the only one: the item waits for one the preset allows (it does not spin on the refused
        // one under its claim), and nothing is charged.
        const item = await h.db.prepare('SELECT status, run_id, claimed_by, charged_nano_usd FROM batch_items WHERE batch_id = ?').get(batchId);
        assert.strictEqual(item.status, 'waiting', JSON.stringify(item));
        assert.strictEqual(item.claimed_by, null, 'the claim is given back');
        assert.strictEqual(item.run_id, null, 'no run was made for the refused route');
        assert.strictEqual(Number(item.charged_nano_usd || 0), 0, 'nothing was charged');
        assert.strictEqual(billing.state.settlements.length, 0, 'and no Balance was settled');
        assert.strictEqual((await h.db.prepare('SELECT COUNT(*)::int AS n FROM runs').get()).n, 0, 'and no run waits for it');

        // The same provider, declared private (keeps nothing, trains on nothing): the batch goes to it.
        await h.registry.upsertProvider({ key: 'shared', base_url: `${stub.url}/v1`, provider_access: 'OWN_DEPLOYMENT', metadata: { data_policy: { trains: false, training: false, retention: 'none', trust: 'first-party' } } }, { actor: 'test' });
        const again = await h.batches.runOnce();
        assert.strictEqual(again.route, 'native-batch', JSON.stringify(again));
        assert.strictEqual(again.queued, true, JSON.stringify(again));
        const queuedRun = await h.db.prepare('SELECT options FROM runs').get();
        assert.strictEqual(JSON.parse(queuedRun.options).preset.policy.data_policy, 'private', 'the queued run carries the key’s strict policy');
    } finally { await h.stop(); await stub.close(); await billing.close(); }
});

t.test('a key’s default preset that keeps community machines out holds on a batch item’s community route too', async () => {
    const stub = await stubProvider();
    const h = await bootWith(stub);
    const execute = h.community.execute;
    try {
        const ULID = '01JAB2C3D4E5F6G7H8J9K0MNPR';
        const PRJ = `prj_${ULID}`;
        const app = { kind: 'app', sub: `app:app_${ULID}`, subject: { type: 'app', id: `app_${ULID}` }, appId: `app_${ULID}`, projectId: PRJ, projectKey: PRJ, env: 'production' };
        const asked = [];
        h.community.execute = async (args) => { asked.push(args.ctx); return null; };
        const send = (prompt) => h.runs.create({ workflow: 'ai.complete', input: { messages: [{ role: 'user', content: prompt }] } }, app,
            { requestId: `batch-test-${asked.length}-${prompt.length}`, communityOfferId: 'off_community_test' }).then((c) => h.runs.wait(c, 10000));
        // No default saved: the batch's community route is asked first (the route the capacity rules named).
        await send('a prompt with no preset');
        assert.strictEqual(asked.length, 1, 'the community route is tried when the key allows it');
        // The key's owner saves a default that keeps community machines out: the batch's community route is not asked.
        const presets = require('../server/exchange/presets').createPresets({ db: h.db });
        await presets.put({ owner: { type: 'project', id: PRJ }, name: 'default', policy: { community: false } });
        const run = await send('a prompt the key keeps off community machines');
        assert.strictEqual(asked.length, 1, `no community machine was asked: ${JSON.stringify(run && run.error)}`);
        const row = await h.db.prepare('SELECT options FROM runs WHERE id = ?').get(run.id);
        assert.strictEqual(JSON.parse(row.options).community, undefined, 'the run is not marked as a community run');
    } finally { h.community.execute = execute; await h.stop(); await stub.close(); }
});

t.test('a token without ai.batches.create is refused even when it carries every other AI capability', async () => {
    const stub = await stubProvider();
    const h = await bootWith(stub);
    try {
        const every = token('live', ALL, { sub: 'svc:live' });
        const refused = await request(h.base, 'POST', '/api/v1/batches', { tok: every, body: { items: [{ prompt: 'a service prompt' }], model: MODEL } });
        assert.strictEqual(refused.status, 403);
        assert.strictEqual(refused.body.code, 'batch.no_grant');
    } finally { await h.stop(); await stub.close(); }
});

async function teardown() {
    const errors = [];
    if (sharedStop) {
        const stop = sharedStop;
        sharedStop = null;
        try { await stop(); } catch (err) { errors.push(err); }
    }
    if (stubServer) {
        const server = stubServer;
        stubServer = null;
        try {
            await new Promise((resolve, reject) => {
                server.closeAllConnections?.();
                server.close((err) => (err ? reject(err) : resolve()));
            });
        } catch (err) { errors.push(err); }
    }
    try { await closeSharedDatabase(); } catch (err) { errors.push(err); }
    if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'teardown failed');
}
const realExit = process.exit.bind(process);
process.exit = (code) => {
    teardown().then(
        () => realExit(code),
        (err) => {
            const flatten = (e) => (e && Array.isArray(e.errors) && e.errors.length ? e.errors.flatMap(flatten) : [e]);
            const causes = flatten(err);
            console.error(`teardown failed${causes.length > 1 ? ` (${causes.length} cleanup errors)` : ''}:`);
            for (const cause of causes) console.error(cause && cause.stack ? cause.stack : String(cause));
            realExit(code || 1);
        },
    );
};
t.run();
