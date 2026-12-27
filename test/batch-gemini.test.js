'use strict';
/**
 * BA2: the Gemini Batch API through the batcher, against a fake that answers the way the API does.
 *
 * GET {base}/batches/N is a long-running operation: the state is metadata.state, the answers are in
 * response.inlinedResponses.inlinedResponses or in response.responsesFile, downloaded from
 * {origin}/download{base path}/{file}:download?alt=media. Every terminal state ends the batch, every
 * answer finds its item by key, and its run is charged the measured usage at the batch price.
 */
const assert = require('assert');
const http = require('http');
const { boot, suite, trimProviders } = require('./helpers');

const t = suite('batch-gemini');
const MODEL = 'gemini-3-flash';
const PRINCIPAL = { kind: 'service', sub: 'svc:test', subject: { type: 'service', id: 'test' }, onBehalfOf: null };
// 120 prompt tokens (20 of them cached), 30 answer tokens and 10 thought tokens.
const USAGE = { promptTokenCount: 120, cachedContentTokenCount: 20, candidatesTokenCount: 30, thoughtsTokenCount: 10 };
const answer = (text) => ({ candidates: [{ content: { parts: [{ thought: true, text: 'hm' }, { text }] }, finishReason: 'STOP' }], usageMetadata: USAGE });
const refused = { code: 13, message: 'fixture internal error' };

function fakeGemini() {
    // onSubmit: what happens while the provider takes a batch, before it answers with the batch's name.
    const state = { batches: new Map(), files: new Map(), seq: 0, paths: [], onSubmit: null };
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', async () => {
            const p = new URL(req.url, 'http://x').pathname;
            state.paths.push(`${req.method} ${p}`);
            const send = (status, out, type) => {
                res.writeHead(status, { 'Content-Type': type || 'application/json' });
                res.end(typeof out === 'string' ? out : JSON.stringify(out));
            };
            if (req.method === 'POST' && /^\/v1beta\/models\/[^/]+:batchGenerateContent$/.test(p)) {
                const body = JSON.parse(raw || '{}');
                const name = `batches/b${++state.seq}`;
                const keys = body.batch.input_config.requests.requests.map((r) => r.metadata.key);
                state.batches.set(name, { keys, op: { name, metadata: { state: 'BATCH_STATE_PENDING' }, done: false } });
                if (state.onSubmit) await state.onSubmit(name);
                return send(200, state.batches.get(name).op);
            }
            const download = p.match(/^\/download\/v1beta\/(files\/[^/]+):download$/);
            if (req.method === 'GET' && download) return send(200, state.files.get(download[1]) || '', 'application/jsonl');
            const b = state.batches.get(p.replace(/^\/v1beta\//, ''));
            if (req.method === 'GET' && b) return send(200, b.op);
            return send(404, { error: { message: 'not found' } });
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
        url: `http://127.0.0.1:${server.address().port}`, state,
        close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
    })));
}

t.test('Gemini batch results settle by item in every terminal state, inline and from a file, at measured usage', async () => {
    const fake = await fakeGemini();
    const h = await boot({ env: { AI_BATCH_NATIVE_MAX_ITEMS: '2', AI_BATCH_NATIVE_MAX_AGE_MS: '60000' } });
    try {
        await trimProviders(h, ['gemini', 'local', 'stub']);
        await h.registry.upsertProvider({ key: 'gemini', kind: 'openai', status: 'active', base_url: `${fake.url}/v1beta`, auth_mode: 'none', provider_access: 'OWN_DEPLOYMENT' }, { actor: 'test' });
        await h.registry.upsertModel({ provider_key: 'gemini', model_key: MODEL, type: 'chat', status: 'active',
            cost: { in_per_mtok: 1, cached_per_mtok: 0.5, out_per_mtok: 2, source: 'urn:openvibe:ai:test', verified_at: '2026-01-01' } }, { actor: 'test' });

        const pair = async (tag) => {
            const a = await h.batcher.enqueue({ principal: PRINCIPAL, provider: 'gemini', model: MODEL, prompt: `${tag} a` });
            const b = await h.batcher.enqueue({ principal: PRINCIPAL, provider: 'gemini', model: MODEL, prompt: `${tag} b` });
            assert.strictEqual((await h.batcher.submitOnce()).sent, 1, 'one batch of both items');
            const name = [...fake.state.batches.keys()].at(-1);
            assert.deepStrictEqual(fake.state.batches.get(name).keys, [a.id, b.id], 'each request carries its item id as the key');
            return { a, b, batch: fake.state.batches.get(name) };
        };
        const runOf = async (item) => h.db.prepare('SELECT status, output, error_code, tokens_in, tokens_out, cost_usd FROM runs WHERE id = ?').get(item.runId);
        const jobOf = async (item) => h.db.prepare('SELECT p.status, p.error_code FROM provider_batches p JOIN batch_queue q ON q.job_id = p.id WHERE q.id = ?').get(item.id);
        // The batch price is half the card: 100 uncached input at $1, 20 cached at $0.50 and 40 output at $2 per million.
        const charged = (100 * 1000 + 20 * 500 + 40 * 2000) / 2 / 1e9;
        const answered = async (item, text) => {
            const run = await runOf(item);
            assert.strictEqual(run.status, 'succeeded', JSON.stringify(run));
            assert.strictEqual(JSON.parse(run.output).text, text);
            assert.deepStrictEqual([Number(run.tokens_in), Number(run.tokens_out), Number(run.cost_usd)], [120, 40, charged]);
        };
        const unanswered = async (item, code) => {
            const run = await runOf(item);
            assert.strictEqual(run.status, 'failed');
            assert.strictEqual(run.error_code, code);
            assert.deepStrictEqual([Number(run.tokens_in), Number(run.tokens_out), Number(run.cost_usd)], [0, 0, 0]);
        };

        // Still running: the poll leaves it waiting.
        const inline = await pair('inline');
        inline.batch.op = { name: inline.batch.op.name, metadata: { state: 'BATCH_STATE_RUNNING' }, done: false };
        assert.strictEqual((await h.batcher.pollOnce()).status, 'in_progress');
        // Inline: one answer and one failed request, out of order, each found by its key.
        inline.batch.op = { name: inline.batch.op.name, metadata: { state: 'BATCH_STATE_SUCCEEDED' }, done: true,
            response: { inlinedResponses: { inlinedResponses: [{ metadata: { key: inline.b.id }, error: refused }, { metadata: { key: inline.a.id }, response: answer('inline answer') }] } } };
        assert.strictEqual((await h.batcher.pollOnce()).status, 'completed');
        await answered(inline.a, 'inline answer');
        await unanswered(inline.b, '13');

        // A responses file: downloaded, and read line by line by key.
        const file = await pair('file');
        fake.state.files.set('files/out-1', [JSON.stringify({ key: file.b.id, error: refused }), JSON.stringify({ key: file.a.id, response: answer('file answer') })].join('\n'));
        file.batch.op = { name: file.batch.op.name, metadata: { state: 'JOB_STATE_SUCCEEDED' }, done: true, response: { responsesFile: 'files/out-1' } };
        assert.strictEqual((await h.batcher.pollOnce()).status, 'completed');
        assert.ok(fake.state.paths.includes('GET /download/v1beta/files/out-1:download'));
        await answered(file.a, 'file answer');
        await unanswered(file.b, '13');

        // Cancelled after one answer: that answer is settled at its usage, the other fails at no charge.
        const cancelled = await pair('cancelled');
        cancelled.batch.op = { name: cancelled.batch.op.name, metadata: { state: 'BATCH_STATE_CANCELLED', output: { inlinedResponses: { inlinedResponses: [{ metadata: { key: cancelled.a.id }, response: answer('before the cancel') }] } } }, done: true };
        assert.strictEqual((await h.batcher.pollOnce()).status, 'cancelled');
        assert.deepStrictEqual(await jobOf(cancelled.a), { status: 'failed', error_code: 'cancelled' });
        await answered(cancelled.a, 'before the cancel');
        await unanswered(cancelled.b, 'batch.provider_failed');

        // Expired: no answers, every item fails at no charge.
        const expired = await pair('expired');
        expired.batch.op = { name: expired.batch.op.name, metadata: { state: 'BATCH_STATE_EXPIRED' }, done: true };
        assert.strictEqual((await h.batcher.pollOnce()).status, 'expired');
        assert.deepStrictEqual(await jobOf(expired.a), { status: 'failed', error_code: 'expired' });
        await unanswered(expired.a, 'batch.provider_failed');
        await unanswered(expired.b, 'batch.provider_failed');

        // Each answer was charged once: two items per answered batch, nothing for the rest.
        const total = await h.db.prepare("SELECT COUNT(*) AS n, SUM(cost_nano_usd) AS nano FROM batch_queue WHERE status = 'succeeded'").get();
        assert.deepStrictEqual([Number(total.n), Number(total.nano)], [3, 3 * charged * 1e9]);
    } finally { await h.stop(); await fake.close(); }
});

t.test('keyless inline answers settle by their place, and an unreadable answer fails only its own item', async () => {
    const fake = await fakeGemini();
    const h = await boot({ env: { AI_BATCH_NATIVE_MAX_ITEMS: '2', AI_BATCH_NATIVE_MAX_AGE_MS: '60000' } });
    try {
        await trimProviders(h, ['gemini', 'local', 'stub']);
        await h.registry.upsertProvider({ key: 'gemini', kind: 'openai', status: 'active', base_url: `${fake.url}/v1beta`, auth_mode: 'none', provider_access: 'OWN_DEPLOYMENT' }, { actor: 'test' });
        await h.registry.upsertModel({ provider_key: 'gemini', model_key: MODEL, type: 'chat', status: 'active',
            cost: { in_per_mtok: 1, cached_per_mtok: 0.5, out_per_mtok: 2, source: 'urn:openvibe:ai:test', verified_at: '2026-01-01' } }, { actor: 'test' });
        // Both items are queued in the same millisecond: the order they are sent in is still the order they are read in.
        const created = new Date(Date.now() - 1000).toISOString();
        const pair = async (tag) => {
            const a = await h.batcher.enqueue({ principal: PRINCIPAL, provider: 'gemini', model: MODEL, prompt: `${tag} a` });
            const b = await h.batcher.enqueue({ principal: PRINCIPAL, provider: 'gemini', model: MODEL, prompt: `${tag} b` });
            await h.db.prepare('UPDATE batch_queue SET created_at = ? WHERE id IN (?, ?)').run(created, a.id, b.id);
            assert.strictEqual((await h.batcher.submitOnce()).sent, 1);
            const batch = [...fake.state.batches.values()].at(-1);
            const [first, second] = batch.keys;
            const byKey = { [a.id]: a, [b.id]: b };
            return { first: byKey[first], second: byKey[second], batch };
        };
        const runOf = async (item) => h.db.prepare('SELECT status, output, error_code, tokens_in, tokens_out, cost_usd FROM runs WHERE id = ?').get(item.runId);
        const queueOf = async (item) => h.db.prepare('SELECT status, error_code, error_detail FROM batch_queue WHERE id = ?').get(item.id);
        const charged = (100 * 1000 + 20 * 500 + 40 * 2000) / 2 / 1e9;
        const answered = async (item, text) => {
            const run = await runOf(item);
            assert.strictEqual(run.status, 'succeeded', JSON.stringify(run));
            assert.strictEqual(JSON.parse(run.output).text, text);
            assert.deepStrictEqual([Number(run.tokens_in), Number(run.tokens_out), Number(run.cost_usd)], [120, 40, charged]);
        };
        const unanswered = async (item, code) => {
            const run = await runOf(item);
            assert.strictEqual(run.status, 'failed', JSON.stringify(run));
            assert.strictEqual(run.error_code, code);
            assert.deepStrictEqual([Number(run.tokens_in), Number(run.tokens_out), Number(run.cost_usd)], [0, 0, 0]);
        };

        // Inline answers with no key: matched by their place in the request list.
        const keyless = await pair('keyless');
        keyless.batch.op = { name: keyless.batch.op.name, metadata: { state: 'BATCH_STATE_SUCCEEDED' }, done: true,
            response: { inlinedResponses: { inlinedResponses: [{ response: answer('first answer') }, { response: answer('second answer') }] } } };
        assert.strictEqual((await h.batcher.pollOnce()).status, 'completed');
        await answered(keyless.first, 'first answer');
        await answered(keyless.second, 'second answer');

        // One answer the adapter cannot read: its own item fails uncharged, the healthy one beside it settles.
        const broken = await pair('broken');
        broken.batch.op = { name: broken.batch.op.name, metadata: { state: 'BATCH_STATE_SUCCEEDED' }, done: true,
            response: { inlinedResponses: { inlinedResponses: [
                { metadata: { key: broken.first.id }, response: { candidates: [{ content: { parts: 'not a list' } }], usageMetadata: USAGE } },
                { metadata: { key: broken.second.id }, response: answer('healthy answer') }] } } };
        assert.strictEqual((await h.batcher.pollOnce()).status, 'completed');
        await unanswered(broken.first, 'batch.item_unreadable');
        await answered(broken.second, 'healthy answer');

        // Cancelled with keyless inline answers: matched by place too, the refused one fails on its own.
        const cancelled = await pair('cancelled-keyless');
        cancelled.batch.op = { name: cancelled.batch.op.name, metadata: { state: 'BATCH_STATE_CANCELLED' }, done: true,
            response: { inlinedResponses: { inlinedResponses: [{ error: refused }, { response: answer('finished before the cancel') }] } } };
        assert.strictEqual((await h.batcher.pollOnce()).status, 'cancelled');
        await unanswered(cancelled.first, '13');
        await answered(cancelled.second, 'finished before the cancel');

        // A failed batch with a responses file: a line that is not JSON is skipped, the keyed answer still settles.
        const file = await pair('file-failed');
        fake.state.files.set('files/out-2', ['{not json', JSON.stringify({ key: file.second.id, response: answer('kept from the file') })].join('\n'));
        file.batch.op = { name: file.batch.op.name, metadata: { state: 'BATCH_STATE_FAILED' }, done: true, response: { responsesFile: 'files/out-2' } };
        assert.strictEqual((await h.batcher.pollOnce()).status, 'failed');
        await unanswered(file.first, 'batch.provider_failed');
        await answered(file.second, 'kept from the file');

        // A truncated answer is still an answer, and still charged, but it says so on its run and its queue row.
        const cut = await pair('truncated');
        const truncated = { ...answer('half a sent'), candidates: [{ content: { parts: [{ text: 'half a sent' }] }, finishReason: 'MAX_TOKENS' }] };
        cut.batch.op = { name: cut.batch.op.name, metadata: { state: 'BATCH_STATE_SUCCEEDED' }, done: true,
            response: { inlinedResponses: { inlinedResponses: [{ response: truncated }, { response: answer('whole') }] } } };
        assert.strictEqual((await h.batcher.pollOnce()).status, 'completed');
        const cutRun = await runOf(cut.first);
        assert.strictEqual(cutRun.status, 'succeeded');
        assert.deepStrictEqual(JSON.parse(cutRun.output), { text: 'half a sent', incomplete: true, stop_reason: 'the provider stopped before the answer was complete: truncated (MAX_TOKENS)' });
        assert.deepStrictEqual(await queueOf(cut.first), { status: 'succeeded', error_code: 'batch.incomplete', error_detail: 'the provider stopped before the answer was complete: truncated (MAX_TOKENS)' });
        assert.deepStrictEqual(await queueOf(cut.second), { status: 'succeeded', error_code: null, error_detail: null });
        assert.deepStrictEqual(JSON.parse((await runOf(cut.second)).output), { text: 'whole' });
    } finally { await h.stop(); await fake.close(); }
});

t.test('a run cancelled while the provider takes its batch keeps its place, its charge and its healthy keyless sibling', async () => {
    const fake = await fakeGemini();
    const h = await boot({ env: { AI_BATCH_NATIVE_MAX_ITEMS: '2', AI_BATCH_NATIVE_MAX_AGE_MS: '60000' } });
    try {
        await trimProviders(h, ['gemini', 'local', 'stub']);
        await h.registry.upsertProvider({ key: 'gemini', kind: 'openai', status: 'active', base_url: `${fake.url}/v1beta`, auth_mode: 'none', provider_access: 'OWN_DEPLOYMENT' }, { actor: 'test' });
        await h.registry.upsertModel({ provider_key: 'gemini', model_key: MODEL, type: 'chat', status: 'active',
            cost: { in_per_mtok: 1, cached_per_mtok: 0.5, out_per_mtok: 2, source: 'urn:openvibe:ai:test', verified_at: '2026-01-01' } }, { actor: 'test' });
        const a = await h.batcher.enqueue({ principal: PRINCIPAL, provider: 'gemini', model: MODEL, prompt: 'first' });
        const b = await h.batcher.enqueue({ principal: PRINCIPAL, provider: 'gemini', model: MODEL, prompt: 'second' });
        const created = new Date(Date.now() - 1000).toISOString();
        await h.db.prepare('UPDATE batch_queue SET created_at = ? WHERE id IN (?, ?)').run(created, a.id, b.id);
        const owner = { sub: 'svc:test', subject: { type: 'service', id: 'test' } };
        // The first sent item's run is cancelled after the provider accepted the batch, before the batcher hears its name.
        let first = null;
        fake.state.onSubmit = async (name) => {
            first = fake.state.batches.get(name).keys[0] === a.id ? a : b;
            assert.strictEqual((await h.runs.cancel(first.runId, owner, { principalHas: () => true })).status, 'cancelled');
        };
        assert.strictEqual((await h.batcher.submitOnce()).sent, 1);
        fake.state.onSubmit = null;
        const second = first === a ? b : a;
        const sent = await h.db.prepare('SELECT id, status, job_id FROM batch_queue WHERE id IN (?, ?) ORDER BY created_at, id').all(a.id, b.id);
        assert.strictEqual(sent.length, 2, 'the cancelled item still belongs to the batch the provider took');
        assert.deepStrictEqual(sent.map((r) => r.status), ['submitted', 'submitted']);
        assert.strictEqual(sent[0].job_id, sent[1].job_id);
        // Gemini answers both, inline and with no key: each is read at its place in the batch as it was sent.
        const batch = [...fake.state.batches.values()].at(-1);
        batch.op = { name: batch.op.name, metadata: { state: 'BATCH_STATE_SUCCEEDED' }, done: true,
            response: { inlinedResponses: { inlinedResponses: [{ response: answer('for the cancelled run') }, { response: answer('for the healthy run') }] } } };
        assert.strictEqual((await h.batcher.pollOnce()).status, 'completed');
        const charged = (100 * 1000 + 20 * 500 + 40 * 2000) / 2 / 1e9;
        const runOf = async (item) => h.db.prepare('SELECT status, output, tokens_in, tokens_out, cost_usd FROM runs WHERE id = ?').get(item.runId);
        const cancelled = await runOf(first);
        assert.deepStrictEqual([cancelled.status, cancelled.output, Number(cancelled.tokens_in), Number(cancelled.tokens_out), Number(cancelled.cost_usd)],
            ['cancelled', null, 120, 40, charged], 'the provider charged the cancelled run\'s answer, and it is kept');
        const healthy = await runOf(second);
        assert.strictEqual(healthy.status, 'succeeded', JSON.stringify(healthy));
        assert.strictEqual(JSON.parse(healthy.output).text, 'for the healthy run');
        assert.deepStrictEqual([Number(healthy.tokens_in), Number(healthy.tokens_out), Number(healthy.cost_usd)], [120, 40, charged]);
        const requests = await h.db.prepare("SELECT run_id, COUNT(*) AS n FROM requests WHERE run_id IN (?, ?) AND status = 'ok' GROUP BY run_id").all(a.runId, b.runId);
        assert.deepStrictEqual(requests.map((r) => Number(r.n)), [1, 1], 'each answer is one request row');

        // A cancel before anything is sent still takes the item out of the queue: the provider never sees it.
        const early = await h.batcher.enqueue({ principal: PRINCIPAL, provider: 'gemini', model: MODEL, prompt: 'never sent' });
        await h.runs.cancel(early.runId, owner, { principalHas: () => true });
        assert.strictEqual((await h.db.prepare('SELECT COUNT(*) AS n FROM batch_queue WHERE id = ?').get(early.id)).n * 1, 0);
    } finally { await h.stop(); await fake.close(); }
});

t.run();
