'use strict';
const assert = require('assert');
const { createBackgroundBackoff, retryAfterMs } = require('../server/background-backoff');
const { boot, suite, trimProviders, token, request } = require('./helpers');

const t = suite('provider-background-backoff');
const MINUTE = 60_000;
const T0 = Date.now();
const fakeJson = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const fakeAnswers = ids => new Response(ids.map(id => JSON.stringify({ custom_id: id, response: { status_code: 200, body: {
    choices: [{ message: { role: 'assistant', content: 'answer for ' + id }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
} }, error: null })).join('\n'), { status: 200, headers: { 'content-type': 'application/x-ndjson' } });


t.test('backoff uses the requested pauses, reports once an hour, respects retry-after and resets', () => {
    let now = T0;
    const lines = [];
    const p = createBackgroundBackoff({ clock: { now: () => now }, random: () => 0, label: 'fixture', log: { warn: (s) => lines.push(s), log: (s) => lines.push(s) } });
    for (const m of [1, 2, 5, 15, 30, 60, 60]) {
        assert.ok(p.begin('closed'));
        const at = p.failed('closed', {});
        p.end('closed');
        assert.equal(at, now + m * MINUTE);
        now = at - 1; assert.equal(p.due('closed'), false);
        now++; assert.equal(p.due('closed'), true);
    }
    assert.equal(lines.filter((s) => s.includes('unavailable (1 failure)')).length, 1);
    assert.equal(lines.filter((s) => s.includes('still unavailable (')).length, 2, 'at most one report per hour while failing');
    assert.ok(p.begin('closed'));
    p.succeeded('closed'); p.end('closed');
    assert.ok(lines.some((s) => s.includes('recovered after 7 failures')));
    assert.ok(p.begin('closed'));
    const start = now;
    assert.equal(p.failed('closed', { retryAfter: '600' }), start + 10 * MINUTE);
    p.end('closed');
    assert.equal(p.due('closed'), false);
    assert.equal(p.due('independent'), true);
    now += 10 * MINUTE;
    assert.ok(p.begin('closed')); p.succeeded('closed'); p.end('closed');
    assert.ok(p.begin('closed')); assert.equal(p.failed('closed', {}), now + MINUTE); p.end('closed');
    assert.equal(retryAfterMs(new Date(now + 120_000).toUTCString(), Math.floor(now / 1000) * 1000), 120_000);
    assert.equal(retryAfterMs('invalid', now), 0);
    assert.equal(retryAfterMs('999999999', now), 60 * MINUTE, 'absurd seconds cannot pause a worker for years');
    assert.equal(retryAfterMs(new Date(now + 3 * 60 * MINUTE).toUTCString(), now), 60 * MINUTE, 'dates obey the same cap');
    const capped = createBackgroundBackoff({ clock: { now: () => now }, random: () => 0, label: 'fixture', log: {} });
    const end = capped.failed('closed', { retryAfter: '999999999' });
    assert.equal(end, now + 60 * MINUTE);
    now = end - 1; assert.equal(capped.due('closed'), false);
    now++; assert.equal(capped.due('closed'), true, 'exactly one hour, not a permanent pause');
    const spread = createBackgroundBackoff({ clock: { now: () => now }, random: () => 1, label: 'fixture', log: {} });
    assert.equal(spread.failed('x', {}), now + 63_000);
});

t.test('synthetic batch refusal is paced, 429 pauses both endpoints, and 400/404 are terminal only when sending', async () => {
    let now = T0;
    let status = 500;
    let retry = null;
    let calls = 0;
    let pollCalls = 0;
    let pollStatus = 200;
    let pollRetry = null;
    let answerIds = [];
    const logLines = [];
    const fetchImpl = async (url, opts = {}) => {
        const u = new URL(url);
        if (u.hostname !== 'batch.fixture.invalid') return fakeJson({}, 503);
        if (u.pathname.endsWith('/files') && opts.method === 'POST') return fakeJson({ id: 'file_fixture', bytes: 10 });
        if (u.pathname.endsWith('/batches') && opts.method === 'POST') {
            calls++;
            return status === 200 ? fakeJson({ id: 'batch_fixture', status: 'in_progress' })
                : fakeJson({ error: { message: 'fixture refusal' } }, status, retry == null ? {} : { 'Retry-After': retry });
        }
        if (u.pathname.endsWith('/batches/batch_fixture') && opts.method === 'GET') {
            pollCalls++;
            return pollStatus === 200 ? fakeJson({ id: 'batch_fixture', status: answerIds.length ? 'completed' : 'in_progress', output_file_id: answerIds.length ? 'answers_fixture' : null })
                : fakeJson({}, pollStatus, pollRetry == null ? {} : { 'Retry-After': pollRetry });
        }
        if (u.pathname.endsWith('/files/answers_fixture/content') && opts.method === 'GET') return fakeAnswers(answerIds);
        return fakeJson({}, 404);
    };
    const h = await boot({ clock: { now: () => now }, fetchImpl, env: { AI_BATCH_NATIVE_MAX_ITEMS: '1', AI_BATCH_NATIVE_MAX_AGE_MS: '60000' },
        log: { log: (s) => logLines.push(String(s)), warn: (s) => logLines.push(String(s)), error() {}, info() {} } });
    try {
        await trimProviders(h, ['shared', 'local', 'stub']);
        await h.registry.upsertProvider({ key: 'shared', base_url: 'https://batch.fixture.invalid/v1', provider_access: 'OWN_DEPLOYMENT' }, { actor: 'test' });
        await h.registry.upsertModel({ provider_key: 'shared', model_key: 'gpt-5-nano', type: 'chat', cost: { in_per_mtok: 1, out_per_mtok: 2, source: 'urn:openvibe:ai:test', verified_at: '2026-01-01' } }, { actor: 'test' });
        const enqueue = () => h.batcher.enqueue({ principal: { kind: 'service', sub: 'svc:test', subject: { type: 'service', id: 'test' }, onBehalfOf: null }, provider: 'shared', model: 'gpt-5-nano', prompt: 'synthetic' });
        const first = await enqueue();
        assert.equal((await h.batcher.submitOnce()).sent, 0); assert.equal(calls, 1);
        now += 59_000; await h.batcher.submitOnce(); assert.equal(calls, 1);
        now += 4_001; await h.batcher.submitOnce(); assert.equal(calls, 2);
        now += 119_000; await h.batcher.submitOnce(); assert.equal(calls, 2);
        now += 7_001; status = 429; retry = '600'; await h.batcher.submitOnce(); assert.equal(calls, 3);
        now += 599_000; await h.batcher.submitOnce(); assert.equal(calls, 3);
        now += 1_001; status = 200; retry = null; assert.equal((await h.batcher.submitOnce()).sent, 1); assert.equal(calls, 4);
        assert.ok(logLines.some((s) => s.includes('[batch] submission shared: recovered after 3 failures')));
        // A provider-wide Retry-After from one batch endpoint also rests the other endpoint.
        // Its accepted item is kept; no provider call is made until that time.
        const other = await enqueue();
        status = 429; retry = '120'; await h.batcher.submitOnce(); assert.equal(calls, 5);
        await h.batcher.pollOnce(); assert.equal(pollCalls, 0);
        now += 119_000; await h.batcher.pollOnce(); assert.equal(pollCalls, 0);
        now += 1_001; pollStatus = 429; pollRetry = '180';
        await h.batcher.pollOnce(); assert.equal(pollCalls, 1);
        await h.batcher.submitOnce(); assert.equal(calls, 5);
        now += 179_000; await h.batcher.pollOnce(); assert.equal(pollCalls, 1);
        now += 1_001; pollStatus = 404; pollRetry = null; await h.batcher.pollOnce(); assert.equal(pollCalls, 2);
        assert.deepEqual(await h.db.prepare('SELECT status, receipt FROM batch_queue WHERE id = ?').get(first.id),
            { status: 'submitted', receipt: null }, 'a failed read cannot say a sent item failed');
        now += 119_000; await h.batcher.pollOnce(); assert.equal(pollCalls, 2);
        now += 7_001; pollStatus = 200; answerIds = [first.id];
        assert.equal((await h.batcher.pollOnce()).status, 'completed'); assert.equal(pollCalls, 3);
        assert.equal((await h.db.prepare('SELECT status FROM batch_queue WHERE id = ?').get(first.id)).status, 'succeeded');
        status = 200; retry = null; await h.batcher.submitOnce(); assert.equal(calls, 6);
        answerIds = [other.id];
        assert.equal((await h.batcher.pollOnce()).status, 'completed'); assert.equal(pollCalls, 4);
        assert.equal((await h.db.prepare('SELECT status FROM batch_queue WHERE id = ?').get(other.id)).status, 'succeeded');
        await h.batcher.pollOnce(); assert.equal(pollCalls, 4);
        for (const code of [404, 400]) {
            status = code;
            const item = await enqueue();
            const before = calls;
            await h.batcher.submitOnce();
            assert.equal(calls, before + 1);
            const row = await h.db.prepare('SELECT status, error_detail, receipt FROM batch_queue WHERE id = ?').get(item.id);
            assert.equal(row.status, 'failed');
            assert.match(row.error_detail, new RegExp(String(code)));
            assert.equal(JSON.parse(row.receipt).ok, false);
            const run = await h.db.prepare('SELECT status, error_detail, cost_usd FROM runs WHERE id = ?').get(item.runId);
            assert.equal(run.status, 'failed');
            assert.match(run.error_detail, new RegExp(String(code)));
            assert.equal(Number(run.cost_usd || 0), 0);
            now += 2 * MINUTE + 10_000;
            await h.batcher.submitOnce();
            assert.equal(calls, before + 1, 'rejected item does not go out again');
        }
        // A worker interrupted just after the durable refusal cannot make the item sendable again.
        status = 404;
        const interrupted = await enqueue();
        const before = calls;
        const prepare = h.db.prepare.bind(h.db);
        let pauseOnce = true;
        h.db.prepare = (sql) => {
            const stmt = prepare(sql);
            if (pauseOnce && sql.includes("SET status = 'settling', claimed_by = ?, claimed_until = ?, updated_at = ?") && sql.includes('RETURNING id, receipt')) {
                pauseOnce = false;
                return { ...stmt, get: async () => null };
            }
            return stmt;
        };
        try { await h.batcher.submitOnce(); } finally { h.db.prepare = prepare; }
        assert.equal(calls, before + 1);
        const saved = await h.db.prepare('SELECT status, receipt FROM batch_queue WHERE id = ?').get(interrupted.id);
        assert.equal(saved.status, 'settling');
        assert.equal(JSON.parse(saved.receipt).ok, false);
        now += 6 * MINUTE;
        await h.batcher.submitOnce();
        assert.equal(calls, before + 1, 'a durable refused item cannot be submitted while settlement is interrupted');
        await h.batcher.pollOnce();
        const finished = await h.db.prepare('SELECT status FROM batch_queue WHERE id = ?').get(interrupted.id);
        assert.equal(finished.status, 'failed', 'the saved rejection settles without a provider call');
        assert.equal(calls, before + 1);
    } finally { await h.stop(); }
});

t.test('an accepted two-item batch survives a missing batch and then a missing answer file', async () => {
    let now = T0;
    let sends = 0, polls = 0, downloads = 0;
    let pollStatus = 404, fileStatus = 404;
    let ids = [];
    const fetchImpl = async (url, opts = {}) => {
        const u = new URL(url);
        if (u.hostname !== 'batch.fixture.invalid') return fakeJson({}, 503);
        if (u.pathname.endsWith('/files') && opts.method === 'POST') return fakeJson({ id: 'file_fixture' });
        if (u.pathname.endsWith('/batches') && opts.method === 'POST') { sends++; return fakeJson({ id: 'batch_fixture' }); }
        if (u.pathname.endsWith('/batches/batch_fixture') && opts.method === 'GET') {
            polls++;
            return pollStatus === 200 ? fakeJson({ status: 'completed', output_file_id: 'answers_fixture' }) : fakeJson({}, pollStatus);
        }
        if (u.pathname.endsWith('/files/answers_fixture/content') && opts.method === 'GET') {
            downloads++;
            return fileStatus === 200 ? fakeAnswers(ids) : fakeJson({}, fileStatus);
        }
        return fakeJson({}, 404);
    };
    const h = await boot({ clock: { now: () => now }, fetchImpl, env: { AI_BATCH_NATIVE_MAX_ITEMS: '2', AI_BATCH_NATIVE_MAX_AGE_MS: '60000' } });
    try {
        await trimProviders(h, ['shared', 'local', 'stub']);
        await h.registry.upsertProvider({ key: 'shared', base_url: 'https://batch.fixture.invalid/v1', provider_access: 'OWN_DEPLOYMENT' }, { actor: 'test' });
        await h.registry.upsertModel({ provider_key: 'shared', model_key: 'gpt-5-nano', type: 'chat', cost: { in_per_mtok: 1, out_per_mtok: 2, source: 'urn:openvibe:ai:test', verified_at: '2026-01-01' } }, { actor: 'test' });
        const enqueue = () => h.batcher.enqueue({ principal: { kind: 'service', sub: 'svc:test', subject: { type: 'service', id: 'test' }, onBehalfOf: null }, provider: 'shared', model: 'gpt-5-nano', prompt: 'synthetic' });
        const items = [await enqueue(), await enqueue()]; ids = items.map(i => i.id);
        await h.batcher.submitOnce(); assert.equal(sends, 1);
        const retained = async () => {
            const rows = await h.db.prepare('SELECT status, receipt FROM batch_queue WHERE job_id IS NOT NULL').all();
            assert.equal(rows.length, 2); assert.ok(rows.every(r => r.status === 'submitted' && r.receipt == null), 'accepted items remain open, with no fabricated failure receipt');
            const job = await h.db.prepare('SELECT status, provider_batch_id, claimed_by FROM provider_batches WHERE provider_batch_id IS NOT NULL').get();
            assert.deepEqual(job, { status: 'submitted', provider_batch_id: 'batch_fixture', claimed_by: null });
            for (const i of items) {
                const r = await h.db.prepare('SELECT status, cost_usd FROM runs WHERE id = ?').get(i.runId);
                assert.ok(!['succeeded', 'failed', 'cancelled'].includes(r.status), 'no terminal run result while answer unavailable');
                assert.equal(Number(r.cost_usd || 0), 0);
            }
        };
        await h.batcher.pollOnce(); assert.equal(polls, 1); assert.equal(downloads, 0); await retained();
        now += 59_000; await h.batcher.pollOnce(); assert.equal(polls, 1);
        now += 4_001; pollStatus = 200;
        await h.batcher.pollOnce(); assert.equal(polls, 2); assert.equal(downloads, 1); await retained();
        now += 119_000; await h.batcher.pollOnce(); assert.equal(polls, 2); assert.equal(downloads, 1);
        now += 7_001; fileStatus = 200;
        assert.equal((await h.batcher.pollOnce()).status, 'completed');
        assert.deepEqual([sends, polls, downloads], [1, 3, 2]);
        const snapshot = async () => {
            const result = [];
            for (const i of items) {
                const row = await h.db.prepare('SELECT status, answer, receipt, cost_nano_usd FROM batch_queue WHERE id = ?').get(i.id);
                const run = await h.db.prepare('SELECT status, output, cost_usd FROM runs WHERE id = ?').get(i.runId);
                const receipts = await h.db.prepare('SELECT COUNT(*) AS n FROM ai_receipts WHERE run_id = ?').get(i.runId);
                assert.equal(row.status, 'succeeded'); assert.equal(row.answer, 'answer for ' + i.id);
                assert.equal(JSON.parse(row.receipt).ok, true);
                assert.equal(run.status, 'succeeded'); assert.equal(JSON.parse(run.output).text, row.answer);
                assert.ok(Number(row.cost_nano_usd) > 0); assert.equal(Number(run.cost_usd), Number(row.cost_nano_usd) / 1e9);
                assert.equal(Number(receipts.n), 1, 'each accepted item has one actual completion receipt');
                result.push({ row, run, receipts });
            }
            return result;
        };
        const finished = await snapshot();
        now += 60 * MINUTE; await h.batcher.submitOnce(); await h.batcher.pollOnce();
        assert.deepEqual([sends, polls, downloads], [1, 3, 2], 'neither item is sent, read or settled again');
        assert.deepEqual(await snapshot(), finished);
    } finally { await h.stop(); }
});

t.test('failed instance listing rests; the existing manual price refresh still reads immediately', async () => {
    let now = T0;
    let calls = 0;
    let manualReads = 0;
    let listStatus = 503;
    const fetchImpl = async (url) => {
        const u = new URL(url);
        if (u.pathname === '/api/v1/instances') {
            calls++;
            return fakeJson(listStatus === 200 ? { instances: [] } : {}, listStatus);
        }
        // All other calls are sealed fixtures too; no provider, account or rental is contacted.
        manualReads++;
        return fakeJson({}, 503);
    };
    const h = await boot({ clock: { now: () => now }, fetchImpl });
    try {
        const settings = h.settings.gpus.store;
        const actor = { type: 'user', id: 'usr_' + 'A'.repeat(26) };
        await settings.apply({ monthly_cap: 0, costs_bounded: true, extra_hourly_nano: 0 }, { merge: true, actor, reason: 'fixture' });
        await settings.setSecret('vast.key', 'fixture-key', { actor, reason: 'fixture' });
        await h.gpus.tick(); assert.equal(calls, 1);
        now += 59_000; await h.gpus.tick(); assert.equal(calls, 1);
        const before = manualReads;
        const refreshed = await request(h.base, 'POST', '/api/v1/admin/console/gpus/prices/refresh', { tok: token('console', ['ai.provider.manage']) });
        assert.equal(refreshed.status, 200, refreshed.text);
        assert.ok(manualReads > before, 'admin price refresh did not wait on background list failure');
        assert.equal(calls, 1, 'a public price refresh does not reconcile private instances');
        now += 4_001; await h.gpus.tick(); assert.equal(calls, 2);
        now += 119_000; await h.gpus.tick(); assert.equal(calls, 2);
        now += 7_001; listStatus = 200; await h.gpus.tick(); assert.equal(calls, 3);
        await h.gpus.tick(); assert.equal(calls, 4, 'success returns to the usual cadence');
        const rows = await h.db.prepare('SELECT COUNT(*) AS n FROM gpu_instances').get();
        assert.equal(Number(rows.n), 0, 'no rental or paid instance was created');
    } finally { await h.stop(); }
});

t.run();
