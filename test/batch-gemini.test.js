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
    const state = { batches: new Map(), files: new Map(), seq: 0, paths: [] };
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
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

t.run();
