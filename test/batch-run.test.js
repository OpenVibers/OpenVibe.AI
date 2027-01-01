'use strict';
const { bodyOf } = require('./helpers');
/**
 * BA3: a run whose latency class is 'batch' waits for a provider's own batch API.
 *
 *   - the run is created at once (202, status queued, latency_class 'batch') and takes no provider call;
 *   - the provider's batch answer finishes the same run, at the provider's batch price;
 *   - a restart while it waits leaves it queued, and the answer still finishes it;
 *   - ?wait= is answered at once with the queued run, never held for hours;
 *   - past deadline_hours the item re-routes to the background class once, and the run says it was clamped;
 *   - a route with no batch provider runs in the background class at once and says it was clamped.
 */
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { boot, request, token, suite, ALL, trimProviders, resetTables } = require('./helpers');
const { AiError } = require('../server/util');
const { createBatcher } = require('../server/batch/batcher');

const t = suite('batch-run');
const MODEL = 'gpt-4o-mini';

/** A stub provider that speaks the OpenAI batch API and answers an ordinary chat call too. */
function stubProvider() {
    const state = { files: new Map(), batches: new Map(), seq: 0, calls: [] };
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            const p = new URL(req.url, 'http://x').pathname;
            let body = {};
            body = bodyOf(raw, req.headers['content-type']);
            state.calls.push({ path: p, method: req.method, body });
            const send = (status, out, type) => {
                res.writeHead(status, { 'Content-Type': type || 'application/json' });
                res.end(typeof out === 'string' ? out : JSON.stringify(out));
            };
            if (p === '/v1/files' && req.method === 'POST') { if (!String(req.headers['content-type'] || '').startsWith('multipart/form-data')) return send(415, { error: { message: 'Invalid Content-Type header (application/json), expected multipart/form-data' } });
                const id = `file_${++state.seq}`;
                state.files.set(id, body.file || '');
                return send(200, { id, object: 'file', bytes: (body.file || '').length });
            }
            if (p === '/v1/batches' && req.method === 'POST') {
                const id = `batch_${++state.seq}`;
                state.batches.set(id, { input_file_id: body.input_file_id, status: 'in_progress', output_file_id: null });
                // A test may act while the provider is taking the batch (before it answers the send), and may
                // have the provider refuse the batch after all (a 5xx: it never took it).
                return Promise.resolve(state.onBatch ? state.onBatch() : null)
                    .then(() => (state.refuseBatch ? (state.batches.delete(id), send(503, { error: { message: 'overloaded' } }))
                        : send(200, { id, object: 'batch', status: 'in_progress' })));
            }
            if (p.startsWith('/v1/batches/')) {
                const b = state.batches.get(p.split('/')[3]);
                if (!b) return send(404, { error: { message: 'no such batch' } });
                return send(200, { id: p.split('/')[3], object: 'batch', status: b.status, output_file_id: b.output_file_id, error_file_id: null });
            }
            if (p.startsWith('/v1/files/') && p.endsWith('/content')) {
                return send(200, state.files.get(p.split('/')[3]) || '', 'application/x-ndjson');
            }
            if (p === '/v1/chat/completions') {
                return send(200, { id: 'cmpl_1', object: 'chat.completion', model: body.model || MODEL,
                    choices: [{ index: 0, message: { role: 'assistant', content: 'the ordinary path answered' }, finish_reason: 'stop' }],
                    usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } });
            }
            return send(404, { error: { message: 'not found' } });
        });
    });
    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
            const url = `http://127.0.0.1:${server.address().port}`;
            resolve({
                url, state,
                close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
                /** The provider answers every request in its file. */
                answer(id, { text = 'the batch answer' } = {}) {
                    const b = state.batches.get(id);
                    const lines = (state.files.get(b.input_file_id) || '').split('\n').filter(Boolean).map((l) => JSON.parse(l));
                    const out = lines.map((line) => {
                        const outputTokens = Math.min(Number(line.body.max_completion_tokens || line.body.max_tokens) || 50, 50);
                        return JSON.stringify({
                        id: 'req_1', custom_id: line.custom_id,
                        response: { status_code: 200, body: { id: 'cmpl_1', object: 'chat.completion', model: line.body.model,
                            choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
                            usage: { prompt_tokens: 100, completion_tokens: outputTokens, total_tokens: 100 + outputTokens } } },
                        error: null,
                    }); });
                    const outId = `file_out_${++state.seq}`;
                    state.files.set(outId, out.join('\n'));
                    b.output_file_id = outId;
                    b.status = 'completed';
                    return id;
                },
            });
        });
    });
}

/** A booted service whose shared provider is the stub, with a price card for the model. */
async function bootWith(stub, { env = {}, dir = undefined, priced = true, clock = undefined } = {}) {
    const h = await boot({ dir, clock, env: { AI_BATCH_NATIVE_MAX_ITEMS: '2', AI_BATCH_NATIVE_MAX_AGE_MS: '60000', ...env } });
    await trimProviders(h, ['shared', 'local', 'stub']);
    await h.registry.upsertProvider({ key: 'shared', base_url: `${stub.url}/v1`, auth_mode: 'none', provider_access: 'OWN_DEPLOYMENT' }, { actor: 'test' });
    if (priced) await h.registry.upsertModel({ provider_key: 'shared', model_key: MODEL, type: 'chat', cost: { in_per_mtok: 1, out_per_mtok: 2, source: 'urn:openvibe:ai:test', verified_at: '2026-01-01' } }, { actor: 'test' });
    return h;
}

// One booted service for the same-env tests: the queue tables are emptied between tests, so no
// run or batch leaks into the next. The stub server is also shared (its state reset per test):
// the batcher builds its provider adapter once with the stub's URL and keeps it, so a fresh stub
// per test would leave the shared boot submitting to the first test's closed server.
let theStub = null;
async function sharedStub() {
    if (!theStub) {
        theStub = await stubProvider();
        const realClose = theStub.close;
        theStub.close = async () => {};
        theStub.realClose = realClose;
    }
    theStub.state.files.clear(); theStub.state.batches.clear(); theStub.state.calls.length = 0; theStub.state.seq = 0; theStub.state.onBatch = null; theStub.state.refuseBatch = false;
    return theStub;
}
let sharedH = null;
let sharedStop = null;
async function bootShared(stub) {
    if (!sharedH) {
        sharedH = await bootWith(stub);
        sharedStop = sharedH.stop.bind(sharedH);
    }
    await resetTables(sharedH, ['batch_queue', 'batches', 'batch_items', 'runs', 'requests', 'citations', 'cache_entries', 'usage_daily', 'usage_counters', 'event_outbox', 'usage_sample_outbox', 'provider_health', 'provider_circuits', 'audit_log']);
    await sharedH.registry.upsertProvider({ key: 'shared', base_url: `${stub.url}/v1`, auth_mode: 'none', provider_access: 'OWN_DEPLOYMENT' }, { actor: 'test' });
    await sharedH.registry.upsertModel({ provider_key: 'shared', model_key: MODEL, type: 'chat', cost: { in_per_mtok: 1, out_per_mtok: 2, source: 'urn:openvibe:ai:test', verified_at: '2026-01-01' } }, { actor: 'test' });
    return { ...sharedH, stop: async () => {} };
}

/** A small fake Billing: the hold and the settle, and what they were told. */
async function fakeBilling() {
    const state = { balance: 1000000000000n, held: 0n, holds: new Map(), settlements: [], seq: 0 };
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            const p = new URL(req.url, 'http://x').pathname;
            let body = {};
            body = bodyOf(raw, req.headers['content-type']);
            const send = (status, out) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(out)); };
            if (p === '/internal/credits/holds') {
                const want = BigInt(String(body.max_nano_usd || '0'));
                if (want > state.balance - state.held) return send(402, { detail: 'not enough balance', title: 'Insufficient funds' });
                const id = `hld_${++state.seq}`;
                state.holds.set(body.idempotency_key, { hold_id: id, held_nano_usd: String(body.max_nano_usd), subject: body.subject, project_id: body.project_id || null });
                state.held += want;
                return send(201, { hold_id: id, held_nano_usd: String(body.max_nano_usd), available_nano_usd: String(state.balance - state.held), lease_expires_at: new Date(Date.now() + 300000).toISOString() });
            }
            if (p.startsWith('/internal/credits/holds/') && p.endsWith('/settle')) {
                state.settlements.push({ path: p, body });
                const hold = [...state.holds.values()].find((x) => x.hold_id === decodeURIComponent(p.split('/')[4]));
                const use = body.usage;
                const rates = body.retail.nano_usd_per_m;
                const amount = [[use.input_tokens, rates.input], [use.cached_read_tokens, rates.cached_read],
                    [use.cache_write_tokens, rates.cache_write], [use.output_tokens, rates.output]]
                    .reduce((sum, [n, rate]) => sum + (BigInt(n) * BigInt(rate) + 999999n) / 1000000n, BigInt(body.retail.per_request_nano_usd));
                return send(201, { hold_id: hold.hold_id, subject: hold.subject, project_id: hold.project_id, charge_nano_usd: String(amount),
                    released_nano_usd: '0', journal_id: `txn_${state.settlements.length}`, shortfall_nano_usd: '0' });
            }
            if (p.startsWith('/internal/credits/holds/') && p.endsWith('/release')) return send(200, { released: true });
            if (p === '/oauth/token') return send(200, { access_token: 'test-token', token_type: 'Bearer', expires_in: 300, scope: '' });
            if (p === '/api/v1/usage') return send(201, { ok: true });
            return send(404, { error: 'not found' });
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${server.address().port}`;
    return { url, state, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) };
}

async function ageGroup(h) {
    await h.db.prepare("UPDATE batch_queue SET created_at = ? WHERE status = 'queued'").run(new Date(Date.now() - 60000).toISOString());
}

const tok = () => token('all', ALL, { sub: 'svc:test' });
const body = (extra = {}) => ({ workflow: 'ai.generate', input: { prompt: 'take your time' }, options: { latency: 'batch', cache: false }, ...extra });
// What a cancel of a batch-class run says about its work (server/runs.js).
const UNSENT = 'Cancelled before it was sent to the provider. You were not charged.';
const SENT = 'Cancelled, but it was already sent to the provider\'s batch: the provider still answers it, and that answer is charged.';
const SENDING = 'Cancelled while it was being sent to the provider\'s batch: if the provider takes it, its answer is charged; if the send fails, you are not charged.';

t.test('a batch-class run is queued, answered by the provider\'s batch, and charged the batch price', async () => {
    const stub = await sharedStub();
    const h = await bootShared(stub);
    try {
        const started = Date.now();
        // A batch run never holds the caller: with a 20 s wait it answers well before it (a loaded machine is slow, not 20 s).
        const res = await request(h.base, 'POST', '/api/v1/runs?wait=20000', { tok: tok(), body: body() });
        const took = Date.now() - started;
        assert.strictEqual(res.status, 202, `the queued run is 202 (${res.text})`);
        assert.strictEqual(res.body.run.status, 'queued');
        assert.strictEqual(res.body.run.latency_class, 'batch');
        assert.strictEqual(res.body.run.latency_clamped, null);
        assert.ok(took < 10000, `?wait= did not hold the caller (${took} ms)`);
        // The run has no provider call and waits in the database.
        const requests = await h.db.prepare('SELECT COUNT(*) AS n FROM requests WHERE run_id = ?').get(res.body.run.id);
        assert.strictEqual(Number(requests.n), 0);
        const item = await h.db.prepare('SELECT * FROM batch_queue WHERE run_id = ?').get(res.body.run.id);
        assert.ok(item, 'the run waits in the batch queue');
        assert.strictEqual(item.kind, 'service');
        assert.strictEqual(JSON.parse(item.plan).runLevel, true, `the plan is a run-level plan: ${item.plan}`);
        assert.strictEqual(JSON.parse(item.plan).stepKind, 'llm');
        assert.strictEqual(stub.state.calls.filter((c) => c.path === '/v1/batches').length, 0);

        await ageGroup(h);
        const submitted = await h.batcher.submitOnce();
        assert.strictEqual(submitted.sent, 1);
        const providerBatch = stub.state.batches.keys().next().value;
        stub.answer(providerBatch, { text: 'the batch answer' });
        await h.batcher.pollOnce();

        const run = await h.db.prepare('SELECT * FROM runs WHERE id = ?').get(res.body.run.id);
        assert.strictEqual(run.status, 'succeeded');
        assert.strictEqual(run.latency_class, 'batch', 'the run it was created as');
        assert.strictEqual(run.service_tier, 'batch', 'the tier the provider really ran');
        assert.strictEqual(JSON.parse(run.output).text, 'the batch answer');
        // 100 input tokens at 1 USD/M and 50 output at 2 USD/M, both at the provider's half-price batch.
        const expected = Number((100n * 500000000n + 50n * 1000000000n) / 1000000n) / 1e9;
        assert.strictEqual(Number(run.cost_usd), expected, 'the run cost is the batch price');
        assert.ok(Number(run.cost_usd) > 0);
    } finally { await h.stop(); await stub.close(); }
});

t.test('a malformed batch viewer reply fails and retains its batch spend exactly once', async () => {
    const stub = await sharedStub();
    const h = await bootShared(stub);
    try {
        const res = await request(h.base, 'POST', '/api/v1/runs', { tok: tok(), body: body({
            workflow: 'live.viewers.reply', input: { stable: 'roster', bot: 'goose', streamer_line: 'hey' },
            attribution: { service: 'live', type: 'user', id: '42' },
        }) });
        assert.strictEqual(res.status, 202, res.text);
        await ageGroup(h);
        assert.strictEqual((await h.batcher.submitOnce()).sent, 1);
        stub.answer(stub.state.batches.keys().next().value, { text: 'Reply: NULL' });
        await h.batcher.pollOnce();
        await h.batcher.pollOnce();
        const run = await h.runs.get(res.body.run.id);
        assert.strictEqual(run.status, 'failed', JSON.stringify(run.output));
        assert.strictEqual(run.output, null);
        assert.deepStrictEqual([run.usage.tokens_in, run.usage.tokens_out, run.usage.cost_usd], [100, 50, 0.0001]);
        assert.strictEqual(run.usage.attempts, 1);
    } finally { await h.stop(); await stub.close(); }
});

t.test('an ai.complete run is answered by the provider\'s batch with its choices intact', async () => {
    const stub = await sharedStub();
    const h = await bootShared(stub);
    try {
        const res = await request(h.base, 'POST', '/api/v1/runs?wait=5000', {
            tok: tok(),
            body: { workflow: 'ai.complete', input: { messages: [{ role: 'user', content: 'hello' }] }, options: { latency: 'batch', cache: false } },
        });
        assert.strictEqual(res.status, 202, res.text);
        await ageGroup(h);
        await h.batcher.submitOnce();
        stub.answer(stub.state.batches.keys().next().value, { text: 'the complete batch answer' });
        await h.batcher.pollOnce();
        const run = await h.db.prepare('SELECT * FROM runs WHERE id = ?').get(res.body.run.id);
        assert.strictEqual(run.status, 'succeeded');
        const out = JSON.parse(run.output);
        assert.strictEqual(out.choices[0].message.content, 'the complete batch answer');
        assert.strictEqual(Number(run.tokens_in), 100);
        assert.strictEqual(Number(run.tokens_out), 50);
    } finally { await h.stop(); await stub.close(); }
});

t.test('a restart while the run waits leaves it queued, and the batch answer still finishes it', async () => {
    const stub = await stubProvider();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-batch-run-restart-'));
    const h1 = await bootWith(stub, { dir });
    let runId;
    try {
        const res = await request(h1.base, 'POST', '/api/v1/runs?wait=5000', { tok: tok(), body: body() });
        assert.strictEqual(res.status, 202, res.text);
        runId = res.body.run.id;
        await h1.stop();

        const h2 = await bootWith(stub, { dir });
        try {
            const left = await h2.db.prepare('SELECT status, latency_class FROM runs WHERE id = ?').get(runId);
            assert.strictEqual(left.status, 'queued', 'the restart did not fail the waiting run');
            assert.strictEqual(left.latency_class, 'batch');
            await ageGroup(h2);
            await h2.batcher.submitOnce();
            stub.answer(stub.state.batches.keys().next().value, { text: 'the answer after the restart' });
            await h2.batcher.pollOnce();
            const done = await h2.db.prepare('SELECT status, output, cost_usd FROM runs WHERE id = ?').get(runId);
            assert.strictEqual(done.status, 'succeeded');
            assert.strictEqual(JSON.parse(done.output).text, 'the answer after the restart');
            assert.ok(Number(done.cost_usd) > 0, 'the batch cost is on the run');
        } finally { await h2.stop(); }
    } finally { await stub.close(); }
});

t.test('past deadline_hours the run re-routes to the background class once, and says it was clamped', async () => {
    const stub = await sharedStub();
    const h = await bootShared(stub);
    try {
        const res = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: tok(), body: body({ options: { latency: 'batch', deadline_hours: 1, cache: false } }) });
        assert.strictEqual(res.status, 202, res.text);
        // The deadline passes while the item still waits for a group.
        await h.db.prepare('UPDATE batch_queue SET deadline_at = ? WHERE run_id = ?').run(new Date(Date.now() - 1000).toISOString(), res.body.run.id);
        await h.batcher.submitOnce();
        // It was never handed to the provider: it re-routed instead.
        assert.strictEqual(stub.state.calls.filter((c) => c.path === '/v1/batches').length, 0);
        const item = await h.db.prepare('SELECT status FROM batch_queue WHERE run_id = ?').get(res.body.run.id);
        assert.strictEqual(item.status, 'rerouted');
        const run = await h.db.prepare('SELECT * FROM runs WHERE id = ?').get(res.body.run.id);
        assert.strictEqual(run.status, 'succeeded', 'the background path answered it');
        assert.strictEqual(run.latency_class, 'background');
        assert.deepStrictEqual(JSON.parse(run.options).latency_clamped, { asked: 'batch', used: 'background' });
        assert.strictEqual(JSON.parse(run.output).text, 'the ordinary path answered');
        // Once: another pass does not send it or run it again.
        await h.batcher.submitOnce();
        await h.batcher.pollOnce();
        assert.strictEqual(stub.state.calls.filter((c) => c.path === '/v1/batches').length, 0);
        const after = await h.db.prepare('SELECT status FROM batch_queue WHERE run_id = ?').get(res.body.run.id);
        assert.strictEqual(after.status, 'rerouted');
    } finally { await h.stop(); await stub.close(); }
});

t.test('a route with no batch provider runs in the background class at once and says it was clamped', async () => {
    const stub = await sharedStub();
    const h = await bootShared(stub);
    await h.db.prepare('UPDATE models SET cost_in_per_mtok = NULL, cost_out_per_mtok = NULL, cost_cached_per_mtok = NULL WHERE provider_key = ? AND model_key = ?').run('shared', MODEL);
    try {
        const res = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: tok(), body: body() });
        assert.strictEqual(res.status, 201, `no provider can batch, so the run answers (${res.text})`);
        assert.strictEqual(res.body.run.latency_class, 'background');
        assert.deepStrictEqual(res.body.run.latency_clamped, { asked: 'batch', used: 'background' });
        assert.strictEqual((await h.db.prepare('SELECT COUNT(*) AS n FROM batch_queue').get()).n, 0, 'nothing waits for a batch');
        assert.strictEqual(JSON.parse(JSON.stringify(res.body.run.output)).text, 'the ordinary path answered');
    } finally { }
});

t.test('the ordinary payer is charged the batch price, and the Balance is checked when the run is queued', async () => {
    const stub = await stubProvider();
    const billing = await fakeBilling();
    const h = await bootWith(stub, {
        env: {
            AI_CREDITS: '1', USAGE_SAMPLES: 'off',
            OV_BILLING_INTERNAL_URL: billing.url, OV_NETWORK_INTERNAL_URL: billing.url,
            OV_OAUTH_CLIENT_SECRET: 'test-secret', OV_OAUTH_CLIENT_ID: 'ai',
        },
    });
    try {
        const person = token('dana', ALL, { sub: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2B3', actorType: 'user' });
        const res = await request(h.base, 'POST', '/api/v1/runs?wait=5000', {
            tok: person,
            body: { workflow: 'ai.complete', input: { messages: [{ role: 'user', content: 'hello' }] }, options: { latency: 'batch', cache: false } },
        });
        assert.strictEqual(res.status, 202, res.text);
        // BA2's probe checked the person's Balance when the run was queued (under its own key).
        assert.ok([...billing.state.holds.keys()].some((k) => String(k).includes(':probe:')), 'the queued run probed the Balance');
        await ageGroup(h);
        await h.batcher.submitOnce();
        stub.answer(stub.state.batches.keys().next().value, { text: 'the paid batch answer' });
        await h.batcher.pollOnce();

        const settle = billing.state.settlements[0];
        assert.ok(settle, 'the ordinary payer was charged');
        assert.strictEqual(settle.body.retail.nano_usd_per_m.input, '500000000', 'half the retail input price');
        assert.strictEqual(settle.body.retail.nano_usd_per_m.output, '1000000000', 'half the retail output price');
        const run = await h.db.prepare('SELECT status, cost_usd, service_tier FROM runs WHERE id = ?').get(res.body.run.id);
        assert.strictEqual(run.status, 'succeeded');
        assert.strictEqual(run.service_tier, 'batch');
        assert.strictEqual(String(settle.body.supply_cost_nano_usd), String(Math.round(Number(run.cost_usd) * 1e9)));
    } finally { await h.stop(); await stub.close(); await billing.close(); }
});

t.test('a discounted queued batch stores and sends only the affordable token cap', async () => {
    const stub = await stubProvider();
    const billing = await fakeBilling();
    const h = await bootWith(stub, {
        env: { AI_CREDITS: '1', USAGE_SAMPLES: 'off', OV_BILLING_INTERNAL_URL: billing.url,
            OV_NETWORK_INTERNAL_URL: billing.url, OV_OAUTH_CLIENT_SECRET: 'test-secret', OV_OAUTH_CLIENT_ID: 'ai' },
    });
    try {
        const person = token('dana', ALL, { sub: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2B3', actorType: 'user' });
        await h.registry.upsertModel({ provider_key: 'shared', model_key: MODEL, type: 'chat',
            cost: { in_per_mtok: 0, out_per_mtok: 0.002, source: 'urn:openvibe:ai:test', verified_at: '2026-01-01' } }, { actor: 'test' });
        const out = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: person, body: {
            workflow: 'ai.complete', input: { messages: [{ role: 'user', content: 'hello' }], max_tokens: 100 },
            max_cost_usd: '0.00000004', options: { latency: 'batch', cache: false },
        } });
        assert.equal(out.status, 202, out.text);
        const id = out.body.run.id;
        const row = await h.db.prepare('SELECT request_body, plan FROM batch_queue WHERE run_id = ?').get(id);
        assert.equal(JSON.parse(row.request_body).max_tokens, 40);
        assert.equal(JSON.parse(row.plan).maxTokens, 40);
        await ageGroup(h);
        assert.equal((await h.batcher.submitOnce()).sent, 1);
        const batch = stub.state.batches.keys().next().value;
        const providerBody = JSON.parse(stub.state.files.get(stub.state.batches.get(batch).input_file_id)).body;
        assert.equal(providerBody.max_tokens, 40);
        stub.answer(batch);
        await h.batcher.pollOnce();
        const run = await h.db.prepare('SELECT status,cost_usd FROM runs WHERE id = ?').get(id);
        assert.equal(run.status, 'succeeded');
        assert.equal(Number(run.cost_usd), 0.00000004);
        assert.equal(billing.state.settlements[0].body.usage.output_tokens, 40);
    } finally { await h.stop(); await billing.close(); await stub.close(); }
});

t.test('an account deleted after its batch-class run was stored and before its prompt was queued: nothing of it is queued, sent, run or held', async () => {
    const stub = await sharedStub();
    const h = await bootShared(stub);
    const audit = h.registry.audit;
    const ADA = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2D7';
    const BO = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2D8';
    const quiet = { warn() {}, log() {}, info() {}, error() {} };
    // Each person's own token: the run is theirs (on_behalf_of), and paid by them, so it is a batch-class run.
    const ask = (sub, content) => request(h.base, 'POST', '/api/v1/runs', { tok: token('dana', ALL, { sub, actorType: 'user' }), body: {
        workflow: 'ai.complete', input: { messages: [{ role: 'user', content }] }, options: { latency: 'batch', cache: false } } });
    try {
        // The run is stored, and the account goes while its creation is audited (before it is queued for the provider).
        let made = null;
        let failed = null;
        h.registry.audit = async function (sub, action, type, id, ...rest) {
            if (action === 'run.create' && !made) {
                made = id;
                try { await require('../server/account-data').create({ db: h.db, log: quiet, runs: h.runs }).erase([ADA]); }
                catch (err) { failed = err; }
            }
            return audit.call(this, sub, action, type, id, ...rest);
        };
        const res = await ask(ADA, 'a private question');
        h.registry.audit = audit;
        assert.ok(made, 'the erase landed while the run was made');
        assert.strictEqual(failed, null, 'the erase went through');
        assert.deepStrictEqual([res.status, res.body && res.body.code], [404, 'run.not_found'], String(res.text).slice(0, 300));
        assert.ok(!h.runs.deferred.has(made) && !h.runs.inflight.has(made), 'her run is not held in this process');
        assert.strictEqual((await h.db.prepare('SELECT COUNT(*)::int AS n FROM batch_queue').get()).n, 0, 'her prompt is not queued for the provider');
        assert.strictEqual((await h.db.prepare('SELECT COUNT(*)::int AS n FROM runs').get()).n, 0, 'no run is kept for her, in any class');
        await ageGroup(h);
        await h.batcher.submitOnce();
        assert.ok(!stub.state.calls.some((c) => JSON.stringify(c.body || '').includes('private')), 'the provider is never given her prompt');
        // Anyone else's batch-class run is queued as before.
        const his = await ask(BO, 'a question of his own');
        assert.strictEqual(his.status, 202, his.text.slice(0, 300));
        assert.strictEqual(his.body.run.latency_class, 'batch', 'a person\'s own run is a batch-class run');
        assert.strictEqual((await h.db.prepare('SELECT prompt FROM batch_queue WHERE run_id = ?').get(his.body.run.id)).prompt, 'a question of his own', 'his run waits in the queue');
    } finally { h.registry.audit = audit; await h.stop(); await stub.close(); }
});

t.test('cancelling a batch run before it is sent: cancelled, never sent, and it says it was not charged', async () => {
    const stub = await sharedStub();
    const h = await bootShared(stub);
    try {
        const res = await request(h.base, 'POST', '/api/v1/runs', { tok: tok(), body: body() });
        assert.strictEqual(res.status, 202, res.text);
        const cancel = await request(h.base, 'POST', `/api/v1/runs/${res.body.run.id}/cancel`, { tok: tok() });
        assert.strictEqual(cancel.status, 200, cancel.text);
        assert.strictEqual(cancel.body.run.status, 'cancelled');
        assert.strictEqual(cancel.body.run.error.detail, UNSENT);
        assert.strictEqual((await h.db.prepare('SELECT COUNT(*) AS n FROM batch_queue WHERE run_id = ?').get(res.body.run.id)).n, 0, 'it left the queue');
        await ageGroup(h);
        await h.batcher.submitOnce();
        assert.strictEqual(stub.state.calls.filter((c) => c.path === '/v1/batches').length, 0, 'the provider was never given it');
    } finally { await h.stop(); await stub.close(); }
});

t.test('cancelling a batch run already sent says so plainly: it stays cancelled and the answer the provider returns is charged', async () => {
    const stub = await sharedStub();
    const h = await bootShared(stub);
    try {
        await h.db.prepare('DELETE FROM provider_batches').run();
        const res = await request(h.base, 'POST', '/api/v1/runs', { tok: tok(), body: body() });
        assert.strictEqual(res.status, 202, res.text);
        await ageGroup(h);
        assert.strictEqual((await h.batcher.submitOnce()).sent, 1);
        const cancel = await request(h.base, 'POST', `/api/v1/runs/${res.body.run.id}/cancel`, { tok: tok() });
        assert.strictEqual(cancel.status, 200, cancel.text);
        assert.strictEqual(cancel.body.run.status, 'cancelled');
        assert.strictEqual(cancel.body.run.error.detail, SENT);
        assert.doesNotMatch(cancel.body.run.error.detail, /not charged/);
        const audit = await h.db.prepare("SELECT metadata FROM audit_log WHERE action = 'run.cancel' AND target_id = ?").get(res.body.run.id);
        assert.strictEqual(JSON.parse(audit.metadata).batch, 'sent');
        stub.answer(stub.state.batches.keys().next().value, { text: 'the answer it paid for' });
        await h.batcher.pollOnce();
        const run = await h.db.prepare('SELECT status, error_detail, cost_usd FROM runs WHERE id = ?').get(res.body.run.id);
        assert.strictEqual(run.status, 'cancelled', 'it stays cancelled');
        assert.strictEqual(run.error_detail, SENT, 'the settle keeps what the cancel said');
        assert.ok(Number(run.cost_usd) > 0, 'the batch cost the provider charged is on the run');
    } finally { await h.stop(); await stub.close(); }
});

t.test('cancelling a batch run while it is being sent says both outcomes: the provider took it, so it is charged', async () => {
    const stub = await sharedStub();
    const h = await bootShared(stub);
    try {
        const res = await request(h.base, 'POST', '/api/v1/runs', { tok: tok(), body: body() });
        assert.strictEqual(res.status, 202, res.text);
        let cancel = null;
        stub.state.onBatch = async () => { cancel = await request(h.base, 'POST', `/api/v1/runs/${res.body.run.id}/cancel`, { tok: tok() }); };
        await ageGroup(h);
        assert.strictEqual((await h.batcher.submitOnce()).sent, 1);
        assert.ok(cancel, 'the cancel ran while the provider took the batch');
        assert.strictEqual(cancel.status, 200, cancel.text);
        assert.strictEqual(cancel.body.run.status, 'cancelled');
        assert.strictEqual(cancel.body.run.error.detail, SENDING);
        assert.notStrictEqual(cancel.body.run.error.detail, UNSENT, 'work the provider may take is never called free');
        const item = await h.db.prepare('SELECT status FROM batch_queue WHERE run_id = ?').get(res.body.run.id);
        assert.strictEqual(item.status, 'submitted', 'the item the provider has is tracked to its answer');
    } finally { await h.stop(); await stub.close(); }
});

t.test('a cancel made while the send fails: the run stays cancelled, is never sent again, and is not charged', async () => {
    const stub = await sharedStub();
    const h = await bootWith(stub); // this refusal opens a pause; other tests use a different worker
    try {
        const res = await request(h.base, 'POST', '/api/v1/runs', { tok: tok(), body: body() });
        assert.strictEqual(res.status, 202, res.text);
        let cancel = null;
        stub.state.onBatch = async () => { cancel = await request(h.base, 'POST', `/api/v1/runs/${res.body.run.id}/cancel`, { tok: tok() }); };
        stub.state.refuseBatch = true;
        await ageGroup(h);
        assert.strictEqual((await h.batcher.submitOnce()).sent, 0, 'the provider refused the batch');
        assert.ok(cancel, 'the cancel ran while the provider took the batch');
        assert.strictEqual(cancel.status, 200, cancel.text);
        assert.strictEqual(cancel.body.run.error.detail, SENDING, 'while the send is open nobody knows it was taken');
        const run = await h.db.prepare('SELECT status, cost_usd FROM runs WHERE id = ?').get(res.body.run.id);
        assert.strictEqual(run.status, 'cancelled');
        assert.ok(!(Number(run.cost_usd) > 0), 'nothing is charged');
        assert.strictEqual((await h.db.prepare('SELECT COUNT(*) AS n FROM batch_queue WHERE run_id = ?').get(res.body.run.id)).n, 0, 'it left the queue');
        stub.state.onBatch = null;
        stub.state.refuseBatch = false;
        await ageGroup(h);
        await h.batcher.submitOnce();
        assert.strictEqual(stub.state.calls.filter((c) => c.path === '/v1/batches').length, 1, 'it was never sent again');
    } finally { await h.stop(); await stub.close(); }
});

t.test('a cancel made during a send cut off by a restart: the run is never sent when the claim is released', async () => {
    const stub = await sharedStub();
    const h = await bootShared(stub);
    try {
        await h.db.prepare('DELETE FROM provider_batches').run();
        const res = await request(h.base, 'POST', '/api/v1/runs', { tok: tok(), body: body() });
        assert.strictEqual(res.status, 202, res.text);
        // The service stopped while it was sending: the item is claimed for a provider batch still 'submitting'.
        const old = new Date(Date.now() - 3600 * 1000).toISOString();
        await h.db.prepare(`INSERT INTO provider_batches (id, provider, model, adapter, status, item_count, discount, created_at, updated_at)
            VALUES ('pb_cut', 'shared', ?, 'openai-compatible', 'submitting', 1, 0.5, ?, ?)`).run(MODEL, old, old);
        await h.db.prepare("UPDATE batch_queue SET job_id = 'pb_cut' WHERE run_id = ?").run(res.body.run.id);
        const cancel = await request(h.base, 'POST', `/api/v1/runs/${res.body.run.id}/cancel`, { tok: tok() });
        assert.strictEqual(cancel.status, 200, cancel.text);
        assert.strictEqual(cancel.body.run.error.detail, SENDING);
        await ageGroup(h);
        await h.batcher.submitOnce();
        assert.strictEqual((await h.db.prepare('SELECT status FROM runs WHERE id = ?').get(res.body.run.id)).status, 'cancelled');
        assert.strictEqual((await h.db.prepare('SELECT COUNT(*) AS n FROM batch_queue WHERE run_id = ?').get(res.body.run.id)).n, 0, 'it left the queue');
        assert.strictEqual(stub.state.calls.filter((c) => c.path === '/v1/batches').length, 0, 'it was never sent');
    } finally { await h.stop(); await stub.close(); }
});

t.test('a send that fails with no cancel gives the run back to the queue, and it is sent later', async () => {
    const stub = await sharedStub();
    let now = Date.now();
    const h = await bootWith(stub, { clock: { now: () => now } });
    try {
        const res = await request(h.base, 'POST', '/api/v1/runs', { tok: tok(), body: body() });
        assert.strictEqual(res.status, 202, res.text);
        stub.state.refuseBatch = true;
        await ageGroup(h);
        assert.strictEqual((await h.batcher.submitOnce()).sent, 0);
        stub.state.refuseBatch = false;
        await ageGroup(h);
        assert.strictEqual((await h.batcher.submitOnce()).sent, 0, 'a transient refusal waits before sending again');
        now += 64_000; // one-minute pause and its positive jitter, without sleeping
        assert.strictEqual((await h.batcher.submitOnce()).sent, 1, 'it was sent on the next due pass');
        const item = await h.db.prepare('SELECT status, error_code FROM batch_queue WHERE run_id = ?').get(res.body.run.id);
        assert.strictEqual(item.status, 'submitted');
        assert.strictEqual(item.error_code, null);
    } finally { await h.stop(); await stub.close(); }
});

t.test('a cancel whose batch lookup fails changes nothing: nobody is told work was free that may be charged', async () => {
    const stub = await sharedStub();
    const h = await bootShared(stub);
    const realPrepare = h.db.prepare.bind(h.db);
    try {
        // Only this test's provider batch is polled (the shared boot keeps the batches earlier tests sent).
        await h.db.prepare('DELETE FROM provider_batches').run();
        const res = await request(h.base, 'POST', '/api/v1/runs', { tok: tok(), body: body() });
        assert.strictEqual(res.status, 202, res.text);
        await ageGroup(h);
        assert.strictEqual((await h.batcher.submitOnce()).sent, 1);
        // The batch queue cannot be read for this one request (a lock timeout, a dropped connection).
        h.db.prepare = (sql) => (/batch_queue WHERE run_id/.test(sql)
            ? (() => { const boom = () => Promise.reject(new Error('canceling statement due to lock timeout')); return { all: boom, get: boom, run: boom }; })()
            : realPrepare(sql));
        let cancel;
        try { cancel = await request(h.base, 'POST', `/api/v1/runs/${res.body.run.id}/cancel`, { tok: tok() }); } finally { h.db.prepare = realPrepare; }
        assert.strictEqual(cancel.status, 503, cancel.text);
        assert.strictEqual(cancel.body.code, 'run.cancel_unavailable');
        assert.doesNotMatch(cancel.body.detail, /not charged/);
        assert.strictEqual((await h.db.prepare('SELECT status FROM runs WHERE id = ?').get(res.body.run.id)).status, 'queued', 'nothing was cancelled');
        // The provider answers the work it was given: the run finishes and carries the cost.
        stub.answer(stub.state.batches.keys().next().value, { text: 'the answer it paid for' });
        await h.batcher.pollOnce();
        const run = await h.db.prepare('SELECT status, cost_usd FROM runs WHERE id = ?').get(res.body.run.id);
        assert.strictEqual(run.status, 'succeeded');
        assert.ok(Number(run.cost_usd) > 0, 'the batch cost is on the run');
    } finally { h.db.prepare = realPrepare; await h.stop(); await stub.close(); }
});

t.test('a send the provider refused, cut off before its items were released: they are sent on a later pass', async () => {
    const stub = await sharedStub();
    const h = await bootShared(stub);
    try {
        await h.db.prepare('DELETE FROM provider_batches').run();
        const res = await request(h.base, 'POST', '/api/v1/runs', { tok: tok(), body: body() });
        assert.strictEqual(res.status, 202, res.text);
        const at = new Date().toISOString();
        await h.db.prepare(`INSERT INTO provider_batches (id, provider, model, adapter, status, item_count, discount, error_code, created_at, updated_at, finished_at)
            VALUES ('pb_refused', 'shared', ?, 'openai-compatible', 'failed', 1, 0.5, 'batch.provider_error', ?, ?, ?)`).run(MODEL, at, at, at);
        await h.db.prepare("UPDATE batch_queue SET job_id = 'pb_refused' WHERE run_id = ?").run(res.body.run.id);
        await ageGroup(h);
        assert.strictEqual((await h.batcher.submitOnce()).sent, 1, 'it was sent on the next pass');
        const item = await h.db.prepare('SELECT status, job_id FROM batch_queue WHERE run_id = ?').get(res.body.run.id);
        assert.strictEqual(item.status, 'submitted');
        assert.notStrictEqual(item.job_id, 'pb_refused', 'it belongs to the batch the provider took');
    } finally { await h.stop(); await stub.close(); }
});

// 12-24 review point 3: a batch run the person's yes pays, finished after a restart, counts what it spent on their caps
// and gives back its hold, whether its plan was stored with the payer (this release) or without it (the one before).
t.test('a batch run their yes pays, finished after a restart, counts its spend on their caps and holds nothing more', async () => {
    const stub = await stubProvider();
    const billing = await fakeBilling();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-batch-run-consent-'));
    const env = { AI_CREDITS: '1', USAGE_SAMPLES: 'off', OV_BILLING_INTERNAL_URL: billing.url, OV_NETWORK_INTERNAL_URL: billing.url,
        OV_OAUTH_CLIENT_SECRET: 'test-secret', OV_OAUTH_CLIENT_ID: 'ai' };
    const PERSON = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2C4';
    const jtiOf = (t) => JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString()).jti;
    const h1 = await bootWith(stub, { dir, env });
    const tasks = [token('live', ALL), token('live', ALL)];
    const ids = [];
    try {
        await h1.spendConsents.put(PERSON, 'live', { task_cap_vibes: 100 });
        for (const tok of tasks) {
            const res = await request(h1.base, 'POST', '/api/v1/runs?wait=5000', { tok, body: {
                workflow: 'ai.complete', input: { messages: [{ role: 'user', content: 'review this' }] }, on_behalf_of: { type: 'user', id: PERSON }, pay: 'person',
                options: { latency: 'batch', cache: false } } });
            assert.strictEqual(res.status, 202, res.text);
            assert.strictEqual(res.body.run.latency_class, 'batch', res.text.slice(0, 300));
            ids.push(res.body.run.id);
        }
        const plan = JSON.parse((await h1.db.prepare('SELECT plan FROM batch_queue WHERE run_id = ?').get(ids[0])).plan);
        assert.deepStrictEqual([plan.ctx.paidBy, plan.ctx.spendService], ['consent', 'live'], 'the plan a restart rebuilds the run from says who pays');
        assert.strictEqual(Number((await h1.db.prepare('SELECT COUNT(*) AS n FROM spend_task_holds').get()).n), 2, 'each waiting run holds its limit');
        // The second run's plan as the release before this one stored it: no payer in it.
        const old = JSON.parse((await h1.db.prepare('SELECT plan FROM batch_queue WHERE run_id = ?').get(ids[1])).plan);
        delete old.ctx.paidBy; delete old.ctx.spendService; delete old.ctx.spendConsentOn;
        await h1.db.prepare('UPDATE batch_queue SET plan = ? WHERE run_id = ?').run(JSON.stringify(old), ids[1]);
        await h1.stop();

        const h2 = await bootWith(stub, { dir, env });
        try {
            await ageGroup(h2);
            await h2.batcher.submitOnce();
            stub.answer(stub.state.batches.keys().next().value, { text: 'the paid answer after the restart' });
            await h2.batcher.pollOnce();
            for (const [i, id] of ids.entries()) {
                const done = await h2.db.prepare('SELECT status, cost_usd FROM runs WHERE id = ?').get(id);
                assert.strictEqual(done.status, 'succeeded', `run ${i}`);
                assert.ok(Number(done.cost_usd) > 0, `run ${i} cost something`);
                assert.strictEqual(Number((await h2.db.prepare('SELECT COUNT(*) AS n FROM spend_task_holds WHERE run_id = ?').get(id)).n), 0, `run ${i}: its hold is settled`);
                assert.strictEqual(await h2.spendConsents.taskSpent(jtiOf(tasks[i]), PERSON), BigInt(Math.ceil(Number(done.cost_usd) * 1.05 * 1e9)), `run ${i}: the task counts what it spent`);
            }
        } finally { await h2.stop(); }
    } finally { await stub.close(); await billing.close(); }
});

// A batch run their yes pays, stopped before its group went to the provider: it stops waiting (its promise ends, so a
// shutdown is not held by it), the provider never gets it, and its hold on their caps goes back at once, counting nothing.
t.test('a batch run their yes pays, cancelled before it was sent, gives its hold back at once and spends nothing', async () => {
    const stub = await stubProvider();
    const billing = await fakeBilling();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-batch-run-consent-cancel-'));
    const h = await bootWith(stub, { dir, env: { AI_CREDITS: '1', USAGE_SAMPLES: 'off', OV_BILLING_INTERNAL_URL: billing.url, OV_NETWORK_INTERNAL_URL: billing.url,
        OV_OAUTH_CLIENT_SECRET: 'test-secret', OV_OAUTH_CLIENT_ID: 'ai' } });
    try {
        const PERSON = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2C6';
        await h.spendConsents.put(PERSON, 'live', { task_cap_vibes: 100 });
        const tok = token('live', ALL);
        const res = await request(h.base, 'POST', '/api/v1/runs', { tok, body: {
            workflow: 'ai.complete', input: { messages: [{ role: 'user', content: 'review this' }] }, on_behalf_of: { type: 'user', id: PERSON }, pay: 'person',
            options: { latency: 'batch', cache: false } } });
        assert.strictEqual(res.status, 202, res.text.slice(0, 300));
        assert.strictEqual(res.body.run.latency_class, 'batch', res.text.slice(0, 300));
        const id = res.body.run.id;
        assert.ok(h.runs.deferred.has(id), 'the run waits for a batch answer');
        assert.strictEqual(Number((await h.db.prepare('SELECT COUNT(*) AS n FROM spend_task_holds WHERE run_id = ?').get(id)).n), 1, 'the waiting run holds its limit');
        const stopped = await request(h.base, 'POST', `/api/v1/runs/${id}/cancel`, { tok });
        assert.strictEqual(stopped.body.run.status, 'cancelled', stopped.text.slice(0, 300));
        assert.ok(!h.runs.inflight.has(id) && !h.runs.deferred.has(id), 'the cancelled run stops waiting');
        assert.strictEqual(await h.db.prepare('SELECT run_id FROM batch_queue WHERE run_id = ?').get(id), undefined, 'the unsent run left the queue');
        assert.strictEqual(Number((await h.db.prepare('SELECT COUNT(*) AS n FROM spend_task_holds WHERE run_id = ?').get(id)).n), 0, 'its hold is given back now, not ten minutes later');
        assert.strictEqual(await h.spendConsents.taskSpent(JSON.parse(Buffer.from(tok.split('.')[1], 'base64url').toString()).jti, PERSON), 0n, 'the task counts nothing');
        assert.strictEqual(await h.spendConsents.daySpent(PERSON, 'live'), 0n, 'the day counts nothing');
        await ageGroup(h);
        await h.batcher.submitOnce();
        assert.strictEqual(stub.state.batches.size, 0, 'the provider is never given it');
    } finally { await h.stop(); await stub.close(); await billing.close(); }
});

// AI#1300 review: the yes is read again right before a queued run starts, but not for a run waiting in the provider's batch
// queue. (A) Its deadline passes after the person took their yes back: the re-route asked a provider on the ordinary path
// and held and charged their Balance. (B) Its group is sent after the yes was taken back: the provider was given the work,
// and its answer was charged to them. Both now stop the run uncharged, and the other runs of the group still go.
async function consentBatchBoot(stub, billing, label, { clock = undefined, env = {} } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ov-batch-run-consent-${label}-`));
    return bootWith(stub, { dir, clock, env: { AI_CREDITS: '1', USAGE_SAMPLES: 'off', OV_BILLING_INTERNAL_URL: billing.url, OV_NETWORK_INTERNAL_URL: billing.url,
        OV_OAUTH_CLIENT_SECRET: 'test-secret', OV_OAUTH_CLIENT_ID: 'ai', ...env } });
}
const consentRun = (h, person, tok, options = {}) => request(h.base, 'POST', '/api/v1/runs', { tok, body: {
    workflow: 'ai.complete', input: { messages: [{ role: 'user', content: 'review this' }] }, on_behalf_of: { type: 'user', id: person }, pay: 'person',
    options: { latency: 'batch', cache: false, ...options } } });
const jtiOfTok = (tok) => JSON.parse(Buffer.from(tok.split('.')[1], 'base64url').toString()).jti;
const realHolds = (billing) => [...billing.state.holds.keys()].filter((k) => !String(k).includes(':probe:')).length;

t.test('a batch run their yes pays, re-routed after they took the yes back, never asks a provider and is not charged', async () => {
    const stub = await stubProvider();
    const billing = await fakeBilling();
    const h = await consentBatchBoot(stub, billing, 'withdrawn-reroute');
    try {
        const PERSON = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2D1';
        await h.spendConsents.put(PERSON, 'live', { task_cap_vibes: 100 });
        const tok = token('live', ALL);
        const res = await consentRun(h, PERSON, tok, { deadline_hours: 1 });
        assert.strictEqual(res.status, 202, res.text.slice(0, 300));
        const id = res.body.run.id;
        const holdsBefore = realHolds(billing);
        await h.spendConsents.remove(PERSON, 'live');
        await h.db.prepare('UPDATE batch_queue SET deadline_at = ? WHERE run_id = ?').run(new Date(Date.now() - 1000).toISOString(), id);
        await h.batcher.submitOnce();
        const run = await h.db.prepare('SELECT status, error_code FROM runs WHERE id = ?').get(id);
        assert.deepStrictEqual({ status: run.status, code: run.error_code }, { status: 'failed', code: 'ai.spend_not_allowed' }, 'the re-routed run stops');
        const item = await h.db.prepare('SELECT status, error_code FROM batch_queue WHERE run_id = ?').get(id);
        assert.deepStrictEqual({ status: item.status, code: item.error_code }, { status: 'failed', code: 'ai.spend_not_allowed' }, 'its queue row says why, not that it re-routed');
        assert.strictEqual(stub.state.calls.filter((c) => c.path === '/v1/chat/completions').length, 0, 'no provider is asked on the ordinary path');
        assert.strictEqual(stub.state.batches.size, 0, 'nor in a batch');
        assert.strictEqual(realHolds(billing), holdsBefore, 'their Balance is never held for it');
        assert.strictEqual(Number((await h.db.prepare('SELECT COUNT(*) AS n FROM spend_task_holds WHERE run_id = ?').get(id)).n), 0, 'its hold on the cap goes back');
        assert.strictEqual(await h.spendConsents.taskSpent(jtiOfTok(tok), PERSON), 0n, 'the task counts nothing');
    } finally { await h.stop(); await stub.close(); await billing.close(); }
});

t.test('a batch run their yes pays is not sent to the provider once they took the yes back; the rest of its group still is', async () => {
    const stub = await stubProvider();
    const billing = await fakeBilling();
    const h = await consentBatchBoot(stub, billing, 'withdrawn-send');
    try {
        const GONE = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2D2';
        const STAYS = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2D3';
        await h.spendConsents.put(GONE, 'live', { task_cap_vibes: 100 });
        await h.spendConsents.put(STAYS, 'live', { task_cap_vibes: 100 });
        const goneTok = token('live', ALL);
        const a = await consentRun(h, GONE, goneTok);
        const b = await consentRun(h, STAYS, token('live', ALL));
        assert.strictEqual(a.status, 202, a.text.slice(0, 300));
        assert.strictEqual(b.status, 202, b.text.slice(0, 300));
        const holdsBefore = realHolds(billing);
        await h.spendConsents.remove(GONE, 'live');
        await ageGroup(h);
        const sent = await h.batcher.submitOnce();
        assert.strictEqual(realHolds(billing), holdsBefore, 'their Balance is never held for it');
        assert.strictEqual(sent.sent, 1, JSON.stringify(sent));
        const file = stub.state.files.get(stub.state.batches.values().next().value.input_file_id) || '';
        const lines = file.split('\n').filter(Boolean).map((l) => JSON.parse(l).custom_id);
        const itemOf = async (runId) => h.db.prepare('SELECT id, status, error_code FROM batch_queue WHERE run_id = ?').get(runId);
        assert.deepStrictEqual(lines, [(await itemOf(b.body.run.id)).id], 'only the run whose yes is still there is sent');
        const run = await h.db.prepare('SELECT status, error_code FROM runs WHERE id = ?').get(a.body.run.id);
        assert.deepStrictEqual({ status: run.status, code: run.error_code }, { status: 'failed', code: 'ai.spend_not_allowed' }, 'the run whose yes was taken back stops');
        const item = await itemOf(a.body.run.id);
        assert.deepStrictEqual({ status: item.status, code: item.error_code }, { status: 'failed', code: 'ai.spend_not_allowed' }, 'its queue row says why');
        assert.ok(!h.runs.deferred.has(a.body.run.id) && !h.runs.inflight.has(a.body.run.id), 'nothing waits on it');
        assert.strictEqual(Number((await h.db.prepare('SELECT COUNT(*) AS n FROM spend_task_holds WHERE run_id = ?').get(a.body.run.id)).n), 0, 'its hold on the cap goes back');
        assert.strictEqual(await h.spendConsents.taskSpent(jtiOfTok(goneTok), GONE), 0n, 'the task counts nothing');
        // A later pass never sends it either.
        await ageGroup(h);
        await h.batcher.submitOnce();
        assert.strictEqual(stub.state.batches.size, 1, 'it is never sent later');
    } finally { await h.stop(); await stub.close(); await billing.close(); }
});


// The run itself reads the yes again when a re-route reaches it (the batcher's read and the run's start are apart, and a
// restart finishes it from the row): a yes taken back by then stops it before any provider or Balance.
t.test('a re-route that reaches a batch run their yes pays after they took the yes back stops it uncharged', async () => {
    const stub = await stubProvider();
    const billing = await fakeBilling();
    const h = await consentBatchBoot(stub, billing, 'withdrawn-reroute-run');
    try {
        const PERSON = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2D4';
        await h.spendConsents.put(PERSON, 'live', { task_cap_vibes: 100 });
        const tok = token('live', ALL);
        const res = await consentRun(h, PERSON, tok);
        assert.strictEqual(res.status, 202, res.text.slice(0, 300));
        const id = res.body.run.id;
        const plan = JSON.parse((await h.db.prepare('SELECT plan FROM batch_queue WHERE run_id = ?').get(id)).plan);
        const holdsBefore = realHolds(billing);
        await h.spendConsents.remove(PERSON, 'live');
        await h.runs.completeBatch(id, { reroute: true }, { plan });
        const run = await h.db.prepare('SELECT status, error_code FROM runs WHERE id = ?').get(id);
        assert.deepStrictEqual({ status: run.status, code: run.error_code }, { status: 'failed', code: 'ai.spend_not_allowed' });
        assert.strictEqual(stub.state.calls.filter((c) => c.path === '/v1/chat/completions').length, 0, 'no provider is asked');
        assert.strictEqual(realHolds(billing), holdsBefore, 'their Balance is never held for it');
        assert.strictEqual(Number((await h.db.prepare('SELECT COUNT(*) AS n FROM spend_task_holds WHERE run_id = ?').get(id)).n), 0, 'its hold on the cap goes back');
    } finally { await h.stop(); await stub.close(); await billing.close(); }
});

// A yes that cannot be read is never taken for one: the run is not sent on that pass, waits in the queue, and is sent once
// the yes is read again.
t.test('a batch run whose payer\'s yes cannot be read is not sent on that pass, and is sent once it can be', async () => {
    const stub = await stubProvider();
    const billing = await fakeBilling();
    const h = await consentBatchBoot(stub, billing, 'unread-send');
    const real = h.runs.consentWithdrawn;
    try {
        const PERSON = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2D5';
        await h.spendConsents.put(PERSON, 'live', { task_cap_vibes: 100 });
        const res = await consentRun(h, PERSON, token('live', ALL));
        assert.strictEqual(res.status, 202, res.text.slice(0, 300));
        h.runs.consentWithdrawn = async () => { throw new Error('the database is not answering'); };
        await ageGroup(h);
        assert.strictEqual((await h.batcher.submitOnce()).sent, 0);
        assert.strictEqual(stub.state.batches.size, 0, 'nothing is sent while the yes cannot be read');
        const item = await h.db.prepare('SELECT status, job_id FROM batch_queue WHERE run_id = ?').get(res.body.run.id);
        assert.deepStrictEqual({ status: item.status, job: item.job_id }, { status: 'queued', job: null }, 'it waits in the queue');
        assert.strictEqual((await h.db.prepare('SELECT status FROM runs WHERE id = ?').get(res.body.run.id)).status, 'queued');
        h.runs.consentWithdrawn = real;
        assert.strictEqual((await h.batcher.submitOnce()).sent, 1, 'the next pass sends it');
    } finally { h.runs.consentWithdrawn = real; await h.stop(); await stub.close(); await billing.close(); }
});

// AI#1300 review of b05e139a, C1: worker A took its send claim, then waited on the payer's yes past the claim's lifetime
// (the claim was only renewed once the upload began). Worker B released the claim and sent the item; A, resumed, sent it
// again. The claim is renewed from the moment it is taken now, and A checks it is still its own, unexpired, before the
// upload. The clock is the test's, and the claim lifetime long enough that no real-time renewal runs during the test.
t.test('expiry-during-consent: a send whose claim lapsed while the payer\'s yes was read is not sent a second time', async () => {
    const stub = await stubProvider();
    const billing = await fakeBilling();
    const TTL = 60000;
    let now = Date.now();
    const clock = { now: () => now };
    const h = await consentBatchBoot(stub, billing, 'expiry-during-consent', { clock, env: { AI_BATCH_NATIVE_CLAIM_TTL_MS: String(TTL) } });
    const other = createBatcher({ db: h.db, runs: h.runs, registry: h.registry, config: h.config, clock, log: { warn() {}, log() {} } });
    const real = h.runs.consentWithdrawn;
    try {
        const PERSON = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2D6';
        await h.spendConsents.put(PERSON, 'live', { task_cap_vibes: 100 });
        const res = await consentRun(h, PERSON, token('live', ALL));
        assert.strictEqual(res.status, 202, res.text.slice(0, 300));
        // Old enough to be sent by the test's clock (the batcher reads that one, not the wall clock).
        await h.db.prepare("UPDATE batch_queue SET created_at = ? WHERE status = 'queued'").run(new Date(now - 120000).toISOString());
        // Worker A's first read of the yes is held until the test lets it go; every other read is the real one.
        let reached; let release;
        const atRead = new Promise((r) => { reached = r; });
        const gate = new Promise((r) => { release = r; });
        let held = false;
        h.runs.consentWithdrawn = async (id) => {
            if (!held) { held = true; reached(); await gate; }
            return real(id);
        };
        const sendingA = h.batcher.submitOnce();
        await Promise.race([atRead, sendingA.then((r) => { throw new Error(`A finished before it read the yes: ${JSON.stringify(r)}`); })]);
        const started = now;
        now = started + TTL - 1;
        assert.strictEqual((await other.submitOnce()).sent, 0, 'one millisecond before the claim lapses, B takes nothing');
        assert.strictEqual(stub.state.batches.size, 0);
        now = started + TTL + 1;
        assert.strictEqual((await other.submitOnce()).sent, 1, 'once it lapsed, B releases it and sends the item');
        assert.strictEqual(stub.state.batches.size, 1);
        release();
        const a = await sendingA;
        assert.strictEqual(a.sent, 0, `A, whose claim lapsed, sends nothing (${JSON.stringify(a)})`);
        assert.strictEqual(stub.state.batches.size, 1, 'the provider is given the item once');
        assert.strictEqual(stub.state.calls.filter((c) => c.path === '/v1/files').length, 1, 'and one file');
        const item = await h.db.prepare('SELECT status, job_id FROM batch_queue WHERE run_id = ?').get(res.body.run.id);
        const job = await h.db.prepare('SELECT status FROM provider_batches WHERE id = ?').get(item.job_id);
        assert.deepStrictEqual({ item: item.status, job: job.status }, { item: 'submitted', job: 'submitted' }, 'the item is B\'s batch\'s');
    } finally { h.runs.consentWithdrawn = real; await h.stop(); await stub.close(); await billing.close(); }
});

// AI#1300 review of b05e139a, C2: the yes was there when the re-route read it, and taken back before the run started. The
// run refused to spend (runs.js), yet its queue row said it re-routed. It says why it ended now, and the pass does not count
// it as re-routed; a run whose yes stays re-routes as before.
t.test('withdraw-during-reroute: a yes taken back between the re-route\'s read and the run ends the item, not re-routes it', async () => {
    const stub = await stubProvider();
    const billing = await fakeBilling();
    const h = await consentBatchBoot(stub, billing, 'withdraw-during-reroute');
    const real = h.runs.consentWithdrawn;
    try {
        const GONE = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2D7';
        const STAYS = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2D8';
        await h.spendConsents.put(GONE, 'live', { task_cap_vibes: 100 });
        await h.spendConsents.put(STAYS, 'live', { task_cap_vibes: 100 });
        const goneTok = token('live', ALL);
        const a = await consentRun(h, GONE, goneTok, { deadline_hours: 1 });
        const b = await consentRun(h, STAYS, token('live', ALL), { deadline_hours: 1 });
        assert.strictEqual(a.status, 202, a.text.slice(0, 300));
        assert.strictEqual(b.status, 202, b.text.slice(0, 300));
        // The batcher's read finds GONE's yes; it is taken back right after, before the run starts.
        h.runs.consentWithdrawn = async (id) => {
            const out = await real(id);
            if (id === a.body.run.id) await h.spendConsents.remove(GONE, 'live');
            return out;
        };
        await h.db.prepare('UPDATE batch_queue SET deadline_at = ?').run(new Date(Date.now() - 1000).toISOString());
        const pass = await h.batcher.submitOnce();
        assert.strictEqual(pass.rerouted, 1, `only the run whose yes stays counts as re-routed (${JSON.stringify(pass)})`);
        const state = async (runId) => {
            const run = await h.db.prepare('SELECT status, error_code FROM runs WHERE id = ?').get(runId);
            const item = await h.db.prepare('SELECT status, error_code FROM batch_queue WHERE run_id = ?').get(runId);
            return { run: run.status, runCode: run.error_code, item: item.status, itemCode: item.error_code };
        };
        assert.deepStrictEqual(await state(a.body.run.id), { run: 'failed', runCode: 'ai.spend_not_allowed', item: 'failed', itemCode: 'ai.spend_not_allowed' },
            'the run and its queue row both say the yes was taken back');
        assert.deepStrictEqual(await state(b.body.run.id), { run: 'succeeded', runCode: null, item: 'rerouted', itemCode: 'batch.rerouted' },
            'the run whose yes stays re-routes');
        assert.strictEqual(stub.state.calls.filter((c) => c.path === '/v1/chat/completions').length, 1, 'only the re-routed run asks a provider');
        assert.strictEqual(Number((await h.db.prepare('SELECT COUNT(*) AS n FROM spend_task_holds WHERE run_id = ?').get(a.body.run.id)).n), 0, 'its hold on the cap goes back');
        assert.strictEqual(await h.spendConsents.taskSpent(jtiOfTok(goneTok), GONE), 0n, 'the task counts nothing');
    } finally { h.runs.consentWithdrawn = real; await h.stop(); await stub.close(); await billing.close(); }
});

// AI#960 review of 9c579e99, point 5: the queue-time Balance check of a batch run their yes pays held nobody's Balance (the
// service asked), so a person who could not pay was queued and the provider given the work anyway. It holds theirs now.
t.test('a batch run their yes pays probes the person\'s Balance when queued, and one they cannot cover is refused before the provider', async () => {
    const stub = await stubProvider();
    const billing = await fakeBilling();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-batch-run-consent-probe-'));
    const h = await bootWith(stub, { dir, env: { AI_CREDITS: '1', USAGE_SAMPLES: 'off', OV_BILLING_INTERNAL_URL: billing.url, OV_NETWORK_INTERNAL_URL: billing.url,
        OV_OAUTH_CLIENT_SECRET: 'test-secret', OV_OAUTH_CLIENT_ID: 'ai' } });
    try {
        const PERSON = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2C7';
        await h.spendConsents.put(PERSON, 'live', { task_cap_vibes: 100 });
        const ask = () => request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: token('live', ALL), body: {
            workflow: 'ai.complete', input: { messages: [{ role: 'user', content: 'review this' }] }, on_behalf_of: { type: 'user', id: PERSON }, pay: 'person',
            options: { latency: 'batch', cache: false } } });
        const ok = await ask();
        assert.strictEqual(ok.status, 202, ok.text.slice(0, 300));
        const probes = [...billing.state.holds.entries()].filter(([k]) => String(k).includes(':probe:')).map(([, v]) => v);
        assert.strictEqual(probes.length, 1, 'the queued run probed a Balance');
        assert.deepStrictEqual(probes[0].subject, { type: 'user', id: PERSON }, 'the person\'s, whose yes pays');

        billing.state.balance = 0n;
        const count = async (table) => Number((await h.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).n);
        const [queuedBefore, heldBefore] = [await count('batch_queue'), await count('spend_task_holds')];
        const broke = await ask();
        assert.strictEqual(broke.status, 402, broke.text.slice(0, 300));
        assert.strictEqual(await count('batch_queue'), queuedBefore, 'nothing more waits for the provider');
        assert.strictEqual(await count('spend_task_holds'), heldBefore, 'the refused run holds nothing of their caps');
    } finally { await h.stop(); await stub.close(); await billing.close(); }
});

t.test('a batch run their yes pays that the queue cannot take and the quota refuses gives its hold back', async () => {
    const stub = await stubProvider();
    const billing = await fakeBilling();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-batch-run-consent-refused-'));
    const h = await bootWith(stub, { dir, env: { AI_CREDITS: '1', USAGE_SAMPLES: 'off', OV_BILLING_INTERNAL_URL: billing.url, OV_NETWORK_INTERNAL_URL: billing.url,
        OV_OAUTH_CLIENT_SECRET: 'test-secret', OV_OAUTH_CLIENT_ID: 'ai' } });
    const reserve = h.quotas.reserve;
    const prepare = h.db.prepare;
    try {
        const PERSON = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2C5';
        await h.spendConsents.put(PERSON, 'live', { task_cap_vibes: 100 });
        // The provider's batch table is unreachable, and the background class it falls back to is over its quota.
        // The queue's write fails as an unreachable table does; no DDL, which the PostgreSQL test role may not run.
        h.db.prepare = function (sql, ...rest) {
            if (/^\s*INSERT INTO batch_queue\b/.test(sql)) throw new Error('relation "batch_queue" does not exist');
            return prepare.call(this, sql, ...rest);
        };
        h.quotas.reserve = async () => { throw new AiError(429, 'quota.exceeded', 'over the quota'); };
        const res = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: token('live', ALL), body: {
            workflow: 'ai.complete', input: { messages: [{ role: 'user', content: 'review this' }] }, on_behalf_of: { type: 'user', id: PERSON }, pay: 'person',
            options: { latency: 'batch', cache: false } } });
        assert.strictEqual(res.status, 429, res.text.slice(0, 300));
        const run = await h.db.prepare("SELECT id, status FROM runs WHERE on_behalf_of LIKE ?").get(`%${PERSON}%`);
        assert.strictEqual(run.status, 'failed');
        assert.strictEqual(Number((await h.db.prepare('SELECT COUNT(*) AS n FROM spend_task_holds WHERE run_id = ?').get(run.id)).n), 0, 'it never ran: nothing stays held');
        assert.strictEqual(await h.spendConsents.daySpent(PERSON, 'live'), 0n);
    } finally {
        h.quotas.reserve = reserve;
        h.db.prepare = prepare;
        await h.stop(); await stub.close(); await billing.close();
    }
});

// The merge of main's holds on a person's caps (#1131) with this branch's settle of a cancelled batch run's answer (BA2):
// a run cancelled before the provider took its item gives its hold back at once; one cancelled after keeps its hold until
// the provider's answer, which then counts on their caps once and stays cancelled.
t.test('a batch run their yes pays, cancelled after the provider took it, holds its cap until the answer counts once', async () => {
    const stub = await stubProvider();
    const billing = await fakeBilling();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-batch-run-consent-cancel-'));
    const h = await bootWith(stub, { dir, env: { AI_CREDITS: '1', USAGE_SAMPLES: 'off', OV_BILLING_INTERNAL_URL: billing.url, OV_NETWORK_INTERNAL_URL: billing.url,
        OV_OAUTH_CLIENT_SECRET: 'test-secret', OV_OAUTH_CLIENT_ID: 'ai' } });
    const PERSON = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2C6';
    const jtiOf = (t) => JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString()).jti;
    const holds = async (id) => Number((await h.db.prepare('SELECT COUNT(*) AS n FROM spend_task_holds WHERE run_id = ?').get(id)).n);
    try {
        await h.spendConsents.put(PERSON, 'live', { task_cap_vibes: 100 });
        const make = async (tok) => {
            const res = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok, body: {
                workflow: 'ai.complete', input: { messages: [{ role: 'user', content: 'review this' }] }, on_behalf_of: { type: 'user', id: PERSON }, pay: 'person',
                options: { latency: 'batch', cache: false } } });
            assert.strictEqual(res.status, 202, res.text.slice(0, 300));
            return res.body.run.id;
        };
        const cancel = async (tok, id) => {
            const res = await request(h.base, 'POST', `/api/v1/runs/${id}/cancel`, { tok });
            assert.strictEqual(res.status, 200, res.text.slice(0, 300));
            assert.strictEqual(res.body.run.status, 'cancelled');
        };

        // Cancelled while it still waits for the queue: the provider never gets it, and the hold goes back now.
        const early = token('live', ALL);
        const earlyId = await make(early);
        assert.strictEqual(await holds(earlyId), 1, 'the waiting run holds its limit');
        await cancel(early, earlyId);
        assert.strictEqual(await holds(earlyId), 0, 'a run that will never run gives its hold back at once');
        assert.strictEqual(await h.spendConsents.taskSpent(jtiOf(early), PERSON), 0n);

        // Cancelled after the provider took it: the provider still answers and charges.
        const late = token('live', ALL);
        const lateId = await make(late);
        await ageGroup(h);
        await h.batcher.submitOnce();
        assert.strictEqual((await h.db.prepare('SELECT status FROM batch_queue WHERE run_id = ?').get(lateId)).status, 'submitted');
        await cancel(late, lateId);
        assert.strictEqual(await holds(lateId), 1, 'the provider may still charge it: the hold keeps the cap');
        assert.ok(await h.spendConsents.taskSpent(jtiOf(late), PERSON) > 0n, 'the held limit still counts on the task');

        stub.answer(stub.state.batches.keys().next().value, { text: 'the answer nobody waits for' });
        await h.batcher.pollOnce();
        const done = await h.db.prepare('SELECT status, cost_usd, attempts FROM runs WHERE id = ?').get(lateId);
        assert.strictEqual(done.status, 'cancelled');
        assert.ok(Number(done.cost_usd) > 0 && Number(done.attempts) >= 1, 'the answer was settled on the cancelled run');
        assert.strictEqual(await holds(lateId), 0, 'the answer replaced the hold');
        const counted = BigInt(Math.ceil(Number(done.cost_usd) * 1.05 * 1e9));
        assert.strictEqual(await h.spendConsents.taskSpent(jtiOf(late), PERSON), counted, 'the task counts what the answer cost');
        assert.strictEqual(await h.spendConsents.daySpent(PERSON, 'live'), counted, 'and so does the day, once');

        // The same answer again (a second poller, a replay): nothing is counted twice.
        const queued = await h.db.prepare('SELECT plan FROM batch_queue WHERE run_id = ?').get(lateId);
        await h.runs.completeBatch(lateId, { ok: true, output: { text: 'again' }, usage: { input: 100, output: 50 }, cost: Number(done.cost_usd), provider: 'shared', model: MODEL }, { plan: JSON.parse(queued.plan) });
        assert.strictEqual(await h.spendConsents.daySpent(PERSON, 'live'), counted);
        assert.strictEqual((await h.db.prepare('SELECT status FROM runs WHERE id = ?').get(lateId)).status, 'cancelled');
    } finally { await h.stop(); await stub.close(); await billing.close(); }
});

t.test('a run whose preset keeps the batch provider out is never queued on it', async () => {
    // The batch answer lands without the router's send-time check, so the preset must choose the batch offer:
    // the only provider declares no region, and the run asks for the EU.
    const stub = await sharedStub();
    const h = await bootShared(stub);
    const res = await request(h.base, 'POST', '/api/v1/runs?wait=10000', { tok: tok(), body: body({ options: { latency: 'batch', cache: false, preset: { name: 'eu only', policy: { region: ['eu'] } } } }) });
    const run = res.body.run;
    assert.ok(run, res.text);
    const item = await h.db.prepare('SELECT COUNT(*)::int n FROM batch_queue WHERE run_id = ?').get(run.id);
    assert.strictEqual(item.n, 0, 'the run is not queued on an offer its preset does not allow');
    assert.notStrictEqual(run.latency_class, 'batch');
    await ageGroup(h);
    await h.batcher.submitOnce();
    assert.deepStrictEqual(stub.state.calls.map((c) => c.path), [], 'the provider outside the region saw nothing');
});

t.test('deadline_hours is 1 to 72', async () => {
    const stub = await sharedStub();
    const h = await bootShared(stub);
    try {
        for (const hours of [0, 73, 'soon']) {
            const res = await request(h.base, 'POST', '/api/v1/runs', { tok: tok(), body: body({ options: { latency: 'batch', deadline_hours: hours } }) });
            assert.strictEqual(res.status, 422, `${hours}: ${res.text}`);
            assert.strictEqual(res.body.code, 'input.invalid');
        }
    } finally { await h.stop(); await stub.close(); }
});

// Strict cleanup: the shared boot and stub are stopped as a test, so a teardown failure fails
// the file (the suite runner's own exit path then closes the shared database, also strictly).
t.test('shutdown', async () => {
    if (sharedStop) { const stop = sharedStop; sharedStop = null; await stop(); }
    if (theStub && theStub.realClose) await theStub.realClose();
});
t.run();
