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
                    res.writeHead(status, { 'Content-Type': type || 'application/json' });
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
                    const answer = () => send(200, { id, object: 'batch', status: 'in_progress' });
                    // A slow provider: it has the batch, and answers when the test opens the gate.
                    const reply = state.failBatches ? () => send(500, { error: { message: 'the provider is down' } }) : answer;
                    if (state.gate) { const gate = state.gate; state.gate = null; gate.arrived(); return void gate.open.then(reply); }
                    if (state.failBatches) return reply();
                    return answer();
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
        answer(id, { text = null, error = null } = {}) {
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
                    response: { status_code: 200, body: { id: 'cmpl_1', object: 'chat.completion', model: line.body.model, choices: [{ index: 0, message: { role: 'assistant', content: (text && text[line.custom_id]) || `answer for ${line.custom_id}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } } },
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

t.test('a run cancelled while the provider refused its group is never sent later, and its item closes uncharged', async () => {
    const stub = await stubProvider();
    const h = await bootWith(stub);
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
    const state = { balance: BigInt(balance), held: 0n, holds: new Map(), settlements: [], seq: 0 };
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
                state.holds.set(body.idempotency_key, { hold_id: id, held_nano_usd: String(body.max_nano_usd) });
                state.held += BigInt(String(body.max_nano_usd));
                return send(201, { hold_id: id, held_nano_usd: String(body.max_nano_usd), available_nano_usd: String(state.balance - state.held), lease_expires_at: new Date(Date.now() + 300000).toISOString() });
            }
            if (path.startsWith('/internal/credits/holds/') && path.endsWith('/settle')) {
                state.settlements.push({ path, body });
                const hold = [...state.holds.values()].find((x) => x.hold_id === decodeURIComponent(path.split('/')[4]));
                const held = hold ? BigInt(hold.held_nano_usd) : 0n;
                return send(201, { charge_nano_usd: '0', released_nano_usd: String(held), journal_id: `txn_${state.settlements.length}`, shortfall_nano_usd: '0' });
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
