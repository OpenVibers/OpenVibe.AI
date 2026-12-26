'use strict';
// Plan 238: the public catalogue, metrics and prices reads have a largest page (500 rows) and a largest answer
// (8 MiB, AI_PUBLIC_MAX_ANSWER_BYTES). A read that does not page gets the same full answer as before; a page over the
// bound is a 422; an answer over the ceiling is a 503 that says how to ask for less, never a cut list.
const assert = require('assert');
const express = require('express');
const { boot, request, suite } = require('./helpers');
const { pageOf, pageList, cursorOf, MAX_PAGE } = require('../server/transfer-limit');

const t = suite('public-transfer-limit');
const quiet = () => { const lines = []; return { lines, log() {}, info() {}, error() {}, warn(line) { lines.push(String(line)); } }; };
const sizes = {};

t.test('a page is 1 to 500 rows, and no page asked means the whole list', () => {
    assert.equal(pageOf({}), null);
    assert.equal(pageOf({ limit: '', cursor: '' }), null);
    assert.deepStrictEqual(pageOf({ limit: '5' }), { limit: 5, after: null, cursor: null });
    const c = cursorOf('meta/muse-spark-1.3');
    assert.deepStrictEqual(pageOf({ cursor: c }), { limit: 100, after: 'meta/muse-spark-1.3', cursor: c });
    assert.deepStrictEqual(pageOf({ limit: String(MAX_PAGE) }), { limit: 500, after: null, cursor: null });
    for (const bad of [{ limit: '501' }, { limit: '0' }, { limit: '-1' }, { limit: '2.5' }, { limit: ['1', '2'] }, { cursor: 'x' }, { cursor: '1e3' }, { cursor: 'a+b/' }, { cursor: [c, c] }]) {
        assert.throws(() => pageOf(bad), (e) => e.status === 422 && e.code === 'exchange.page_invalid', JSON.stringify(bad));
    }
});

t.test('with the default limit the catalogue reads as before, and pages add up to it', async () => {
    const h = await boot({ log: quiet() });
    try {
        const full = await request(h.base, 'GET', '/api/v1/exchange/catalog');
        assert.equal(full.status, 200, full.text.slice(0, 200));
        assert(full.body.models.length >= 2, 'the seeded catalogue has models to page');
        assert.equal(full.body.count, full.body.models.length);
        assert(!('next_cursor' in full.body) && !('limit' in full.body), 'a read that does not page has the same shape as before');

        const slugs = [];
        let cursor = '';
        let first = null;
        while (cursor !== null) {
            const page = await request(h.base, 'GET', `/api/v1/exchange/catalog?limit=1&cursor=${cursor}`);
            assert.equal(page.status, 200, page.text.slice(0, 200));
            assert.equal(page.body.models.length, 1);
            assert.equal(page.body.count, full.body.count, 'count is the whole catalogue');
            if (!first) first = page;
            slugs.push(page.body.models[0].slug);
            cursor = page.body.next_cursor;
        }
        assert.deepStrictEqual(slugs, full.body.models.map((m) => m.slug).sort(), 'a page is in slug order');
        const past = await request(h.base, 'GET', `/api/v1/exchange/catalog?limit=5&cursor=${cursorOf(slugs[slugs.length - 1])}`);
        assert.deepStrictEqual([past.status, past.body.models, past.body.next_cursor], [200, [], null]);

        for (const q of ['limit=501', 'limit=0', 'cursor=abc', 'cursor=0', 'limit=1&limit=2']) {
            const bad = await request(h.base, 'GET', `/api/v1/exchange/catalog?${q}`);
            assert.equal(bad.status, 422, q);
            assert.equal(bad.body.code, 'exchange.page_invalid', q);
        }
        sizes.full = Buffer.byteLength(full.text);
        sizes.page = Buffer.byteLength(first.text);
        const status = await request(h.base, 'GET', '/api/v1/exchange/metrics/status');
        assert.equal(status.status, 200);
    } finally { await h.stop(); }
});

t.test('a reader who pages while traffic reorders the catalogue sees every model once', async () => {
    let nowMs = Date.now();
    const h = await boot({ log: quiet(), clock: { now: () => nowMs } });
    try {
        const before = (await request(h.base, 'GET', '/api/v1/exchange/catalog')).body.models;
        assert(before.length >= 3, 'the seeded catalogue has three models');
        const first = await request(h.base, 'GET', '/api/v1/exchange/catalog?limit=1');
        assert.equal(first.status, 200);
        const seen = first.body.models.map((m) => m.slug);
        // Between two pages the model that was read first in slug order is outrun by traffic on the last one, and
        // the half-minute catalogue cache runs out: the full list's order is not the one the first page came from.
        const last = [...before].sort((a, b) => (a.slug < b.slug ? 1 : -1))[0];
        const offer = last.offers[0];
        const at = new Date(nowMs).toISOString();
        for (let i = 0; i < 30; i++) {
            await h.db.prepare(`INSERT INTO runs (id, workflow_key, workflow_version, status, requester_type, requester_id, input, input_hash,
                synthetic, provider_key, model_key, created_at) VALUES (?, 'ai.complete', 1, 'succeeded', 'service', 'svc:test', '{}', 'h', 0, ?, ?, ?)`)
                .run(`run_reorder_${i}`, offer.provider, offer.model, at);
            await h.db.prepare(`INSERT INTO requests (run_id, seq, operation, provider_key, model_key, status, tokens_out, latency_ms, created_at)
                VALUES (?, 0, 'chat', ?, ?, 'ok', 1, 100, ?)`).run(`run_reorder_${i}`, offer.provider, offer.model, at);
        }
        nowMs += 301_000;
        const after = (await request(h.base, 'GET', '/api/v1/exchange/catalog')).body.models.map((m) => m.slug);
        assert.equal(after[0], last.slug, 'the traffic moved the last model to the top of the full list');
        assert.notDeepStrictEqual(after, before.map((m) => m.slug));
        let cursor = first.body.next_cursor;
        while (cursor !== null) {
            const page = await request(h.base, 'GET', `/api/v1/exchange/catalog?limit=1&cursor=${cursor}`);
            assert.equal(page.status, 200, page.text.slice(0, 200));
            seen.push(...page.body.models.map((m) => m.slug));
            cursor = page.body.next_cursor;
        }
        assert.deepStrictEqual(seen, before.map((m) => m.slug).sort(), 'no model twice, none skipped');
    } finally { await h.stop(); }
});

t.test('a page of a list keeps going after the last key sent, whatever moved before it', () => {
    const rows = ['c', 'a', 'd', 'b'].map((slug) => ({ slug }));
    const one = pageList(rows, { limit: 2, after: null });
    assert.deepStrictEqual(one.rows.map((r) => r.slug), ['a', 'b']);
    // 'b' is gone and 'aa' arrived before the cursor: the next page is still c, d.
    const two = pageList([{ slug: 'd' }, { slug: 'aa' }, { slug: 'a' }, { slug: 'c' }], pageOf({ limit: '2', cursor: one.next_cursor }));
    assert.deepStrictEqual([two.rows.map((r) => r.slug), two.next_cursor], [['c', 'd'], null]);
});

t.test('over the ceiling the catalogue is refused with a way to ask for less, and a page still reads', async () => {
    const maxBytes = Math.max(1024, sizes.page + 256);
    assert(maxBytes < sizes.full, `the seeded catalogue (${sizes.full} B) is over a one-model page (${sizes.page} B)`);
    const log = quiet();
    const h = await boot({ env: { AI_PUBLIC_MAX_ANSWER_BYTES: String(maxBytes) }, log });
    try {
        for (const headers of [{}, { 'If-None-Match': '*' }]) {
            const big = await request(h.base, 'GET', '/api/v1/exchange/catalog', { headers });
            assert.equal(big.status, 503, 'never a 304 or a cut list: ' + big.text.slice(0, 200));
            assert.equal(big.body.code, 'exchange.answer_too_large');
            assert.match(big.body.detail, /\?limit=/);
            assert.equal(big.body.max_bytes, maxBytes);
            assert.equal(big.headers.get('cache-control'), 'no-store');
            assert.equal(big.headers.get('etag'), null);
        }
        const head = await fetch(h.base + '/api/v1/exchange/catalog', { method: 'HEAD' });
        assert.equal(head.status, 503);
        assert(log.lines.some((l) => /\[transfer\] GET \/api\/v1\/exchange\/catalog: a \d+-byte answer is over the \d+-byte limit/.test(l)), log.lines.join('\n'));

        const page = await request(h.base, 'GET', '/api/v1/exchange/catalog?limit=1');
        assert.equal(page.status, 200);
        assert.match(String(page.headers.get('etag')), /^W\//, 'a page that fits is tagged as before');
        const status = await request(h.base, 'GET', '/api/v1/exchange/metrics/status');
        assert.equal(status.status, 200, 'a small metrics read is untouched');
    } finally { await h.stop(); }
});

/** One router on a local port; fn(base) runs against it. */
async function serve(router, fn, mount = '/') {
    const app = express();
    app.use(mount, router);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    try { return await fn(`http://127.0.0.1:${server.address().port}`); } finally { await new Promise((resolve) => server.close(resolve)); }
}

t.test('a metrics series over the ceiling is refused; the same read under it is sent whole', async () => {
    const cell = (i) => ({ day: '2026-12-01', model: 'openai/gpt-test', provider: `p${i}`, task_kind: 'chat', runs: 20, metrics: { success_rate: 1, samples: {} }, computed_at: '2026-12-02T00:00:00Z' });
    const rows = Array.from({ length: 400 }, (_, i) => cell(i));
    const db = { prepare: () => ({ all: async () => rows, get: async () => ({ day: '2026-12-01' }) }) };
    const clock = { now: () => Date.parse('2026-12-20T00:00:00Z') };
    const { measuredMetricsRouter } = require('../server/api/measured-metrics');
    const path = '/api/v1/exchange/metrics/models/openai%2Fgpt-test?days=90';
    const whole = await serve(measuredMetricsRouter({ db, clock, log: quiet() }), (base) => request(base, 'GET', path));
    assert.equal(whole.status, 200);
    assert.equal(whole.body.series.length, 400);
    const log = quiet();
    const refused = await serve(measuredMetricsRouter({ db, clock, log, maxBytes: Buffer.byteLength(whole.text) - 1 }), (base) => request(base, 'GET', path));
    assert.equal(refused.status, 503);
    assert.equal(refused.body.code, 'exchange.answer_too_large');
    assert.match(refused.body.detail, /\?days=30/);
    assert.equal(refused.headers.get('cache-control'), 'no-store');
    assert.equal(log.lines.length, 1);
    const exact = await serve(measuredMetricsRouter({ db, clock, log: quiet(), maxBytes: Buffer.byteLength(whole.text) }), (base) => request(base, 'GET', path));
    assert.equal(exact.status, 200, 'an answer exactly at the ceiling is sent');
});

t.test('the prices have the same ceiling', async () => {
    const opts = { fetchImpl: async () => { throw new Error('offline'); }, clock: { now: () => Date.parse('2026-12-22T10:00:00Z') }, log: quiet() };
    const { pricesRouter } = require('../server/api/prices');
    const whole = await serve(pricesRouter(opts), (base) => request(base, 'GET', '/api/v1/prices/gpus'), '/api/v1/prices');
    assert.equal(whole.status, 200);
    // A repeat read says cached: true, a byte shorter than the first, so the ceiling sits well under both.
    const refused = await serve(pricesRouter({ ...opts, maxBytes: Buffer.byteLength(whole.text) - 16 }), (base) => request(base, 'GET', '/api/v1/prices/gpus'), '/api/v1/prices');
    assert.equal(refused.status, 503);
    assert.equal(refused.body.code, 'exchange.answer_too_large');
});

t.run();
