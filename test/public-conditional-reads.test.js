'use strict';
const { closeFixtureServer } = require('./helpers/waits');
// Plan 238: the public cached JSON reads (prices, the Exchange catalogue, the measured metrics) carry an ETag,
// and a reader who sends it back gets a 304 with no body, even through fetch(), which adds Cache-Control:
// no-cache to every conditional request. A field that only says when the answer was made never changes the tag.
const assert = require('assert');
const express = require('express');
const { boot, request, suite, fixedClock } = require('./helpers');
const { tagOf, matches } = require('../server/conditional');

const t = suite('public-conditional-reads');
let h;
const clock = fixedClock(new Date().toISOString());

/** A read, then the same read with its ETag back: the second moves no body. */
async function revalidates(base, path, { method = 'GET' } = {}) {
    const first = await request(base, 'GET', path);
    assert.equal(first.status, 200, `${path}: ${first.text.slice(0, 200)}`);
    const tag = first.headers.get('etag');
    assert.match(String(tag), /^W\/"[\w-]{27}"$/, `${path} is tagged`);
    const again = await fetch(base + path, { method, headers: { 'If-None-Match': tag } });
    assert.equal(again.status, 304, `${method} ${path} with its own tag`);
    assert.equal(await again.text(), '', `${path}: a 304 has no body`);
    assert.equal(again.headers.get('etag'), tag, `${path}: the 304 names the tag it confirms`);
    assert.equal(again.headers.get('cache-control'), first.headers.get('cache-control'), `${path}: the 304 keeps the cache window`);
    return { first, tag };
}

t.test('the tag leaves out when an answer was made, and nothing else', () => {
    const a = tagOf({ count: 1, rows: [1], generated_at: '2026-12-22T10:00:00Z', cached: false });
    assert.equal(a, tagOf({ count: 1, rows: [1], generated_at: '2026-12-22T11:00:00Z', cached: true }));
    assert.notEqual(a, tagOf({ count: 1, rows: [2], generated_at: '2026-12-22T10:00:00Z', cached: false }));
    assert.notEqual(tagOf({ rows: [{ generated_at: 1 }] }), tagOf({ rows: [{ generated_at: 2 }] }), 'only top-level fields are left out');
    assert.equal(tagOf([1, 2]), tagOf([1, 2]));
});

t.test('If-None-Match: weak comparison, a list, and *', () => {
    const tag = 'W/"abc"';
    assert.equal(matches('W/"abc"', tag), true);
    assert.equal(matches('"abc"', tag), true);
    assert.equal(matches('"x", W/"abc"', tag), true);
    assert.equal(matches('*', tag), true);
    assert.equal(matches('W/"abd"', tag), false);
    assert.equal(matches('', tag), false);
    assert.equal(matches(undefined, tag), false);
});

t.test('boot', async () => {
    h = await boot({ clock });
});

t.test('the Exchange catalogue answers 304 to GET and HEAD, and a stale tag gets the body', async () => {
    const { first } = await revalidates(h.base, '/api/v1/exchange/catalog');
    await revalidates(h.base, '/api/v1/exchange/catalog', { method: 'HEAD' });
    await revalidates(h.base, '/api/v1/exchange/directory');
    const stale = await request(h.base, 'GET', '/api/v1/exchange/catalog', { headers: { 'If-None-Match': 'W/"not-this-one"' } });
    assert.equal(stale.status, 200);
    assert.equal(stale.text, first.text);
});

t.test('the price changes match across reads although generated_at moves', async () => {
    const a = await request(h.base, 'GET', '/api/v1/exchange/price-changes');
    clock.advance(5);
    const b = await request(h.base, 'GET', '/api/v1/exchange/price-changes');
    assert.notEqual(a.body.generated_at, b.body.generated_at);
    assert.equal(a.headers.get('etag'), b.headers.get('etag'));
    await revalidates(h.base, '/api/v1/exchange/price-changes');
});

t.test('the measured metrics answer 304', async () => {
    await revalidates(h.base, '/api/v1/exchange/metrics/status');
    await revalidates(h.base, '/api/v1/exchange/metrics/leaderboard');
});

t.test('an error is never a 304, whatever the reader sends', async () => {
    const bad = await request(h.base, 'GET', '/api/v1/exchange/catalog?kind=nope', { headers: { 'If-None-Match': '*' } });
    assert.equal(bad.status, 422);
    assert(bad.text.length > 0);
});

t.test('the GPU and server prices answer 304', async () => {
    const app = express();
    const now = Date.parse('2026-12-22T10:00:00Z');
    app.use('/api/v1/prices', require('../server/api/prices').pricesRouter({
        fetchImpl: async () => { throw new Error('offline'); }, clock: { now: () => now }, log: { warn() {}, log() {} },
    }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    try {
        const base = `http://127.0.0.1:${server.address().port}`;
        await revalidates(base, '/api/v1/prices/gpus');
        await revalidates(base, '/api/v1/prices/servers');
    } finally { await closeFixtureServer(server); }
});

t.test('stop', async () => { if (h) await h.stop(); });
t.run();
