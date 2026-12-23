'use strict';
// POST /v1/contents (12-04, Exa's Contents API): many pages read at once through the same readers as /v1/fetch — their
// text, the passages that answer a query, summaries, links and pictures, same-site subpages, a page as the Internet
// Archive kept it, and a read kept here answered again for free within max_age_hours. Over a fake web and a fake model.
const assert = require('node:assert/strict');
const { createSearch, CHARGE } = require('../server/search');
const { inputOf } = require('../server/search/contents');

const html = (title, body, extra = '') => `<html><head><title>${title}</title>${extra}</head><body>${body}</body></html>`;
const PAGES = {
    'example.org/lisbon': html('Lantern makers of Lisbon', '<p>Five lantern makers in Lisbon open their workshops to visitors this winter.</p><p>The oldest, in Alfama, has made brass lanterns since 1932.</p><a href="/lisbon/tours">Workshop tours</a> <a href="/lisbon/shop">Shop</a> <a href="https://other.org/x">Elsewhere</a><img src="/img/lantern.jpg">', '<meta property="article:published_time" content="2026-11-08T12:00:00Z">'),
    'example.org/lisbon/tours': html('Tours', '<p>Workshop tours run at 11:00 and 15:00, five euros.</p>'),
    'example.org/lisbon/shop': html('Shop', '<p>Buy a lantern.</p>'),
    'www.example.com/porto': html('Porto lanterns', '<p>Porto has two lantern workshops, both near the river.</p>'),
};

(async () => {
    let pass = 0;
    const ok = (m) => { pass++; console.log(`  ✓ ${m}`); };

    assert.throws(() => inputOf({ urls: [] }), /urls must be a list of 1–20/);
    assert.throws(() => inputOf({ urls: ['ftp://example.org/x'] }), /is not a public https address/);
    assert.throws(() => inputOf({ urls: ['https://example.org'], highlights: true }), /highlights need a query/);
    assert.throws(() => inputOf({ urls: ['https://example.org'], as_of: '1990-01-01' }), /after 1996/);
    assert.throws(() => inputOf({ urls: ['https://example.org'], subpages: 11 }), /subpages must be a whole number 0–10/);
    const v = inputOf({ urls: ['http://example.org/a#x', 'https://example.org/a'] });
    assert.deepEqual([v.urls, v.text, v.maxAge], [['https://example.org/a'], { max: 10000 }, 24], 'http read as https, the same page once, text by default, a day of keeping');
    ok('the request is checked: addresses, a query for highlights, the archive\'s years, subpages');

    let reads = 0;
    const archived = [];
    const fetchImpl = async (url, init = {}) => {
        const u = new URL(url);
        if (u.hostname === 'archive.org') {
            archived.push(u.searchParams.get('timestamp'));
            const ts = u.searchParams.get('url').includes('porto') ? '20250101000000' : '20990101000000';
            return new Response(JSON.stringify({ archived_snapshots: { closest: { available: true, timestamp: ts, url: `http://web.archive.org/web/${ts}/${u.searchParams.get('url')}` } } }), { status: 200 });
        }
        reads++;
        const key = u.hostname === 'web.archive.org' ? decodeURIComponent(u.pathname.replace(/^\/web\/\d+id_\//, '')).replace(/^https:\/\//, '') : `${u.hostname}${u.pathname}`;
        const page = PAGES[key.replace(/\/$/, '')];
        if (!page) return new Response('no', { status: 404 });
        return new Response(page, { status: 200, headers: { 'content-type': 'text/html' } });
    };
    const llm = { call: async (req) => {
        assert.equal(req.schemaName, 'contents_summaries');
        assert.equal(req.maxCostUsd, 0.008, 'the summaries step may spend what it holds, a retry included, and no more');
        assert.match(req.system, /about: tours/);
        const n = (req.user.match(/^\[\d+\]/gm) || []).length;
        return { json: { items: Array.from({ length: n }, (_, i) => ({ n: i + 1, summary: `Page ${i + 1} in short.` })) }, model: 'fake', cost_usd: 0.001 };
    } };
    const s = createSearch({ fetchImpl, llm, env: {}, log: { warn() {}, log() {}, error() {} } });

    const out = await s.contents({ urls: ['https://example.org/lisbon', 'https://www.example.com/porto', 'https://example.org/missing'], query: 'lantern workshops', highlights: { max_characters: 300 }, links: 5, images: 3, summary: { query: 'tours' } });
    assert.deepEqual(out.statuses.map((x) => [x.url, x.status]), [['https://example.org/lisbon', 'ok'], ['https://www.example.com/porto', 'ok'], ['https://example.org/missing', 'error']]);
    const lis = out.results[0];
    assert.deepEqual([lis.title, lis.published], ['Lantern makers of Lisbon', '2026-11-08T12:00:00Z']);
    assert.ok(lis.highlights.length >= 1 && lis.highlights.join(' ').length <= 300 && lis.highlights.some((h) => /workshops/.test(h)), JSON.stringify(lis.highlights));
    assert.deepEqual(lis.links.map((l) => [l.url, l.text]), [['https://example.org/lisbon/tours', 'Workshop tours'], ['https://example.org/lisbon/shop', 'Shop'], ['https://other.org/x', 'Elsewhere']]);
    assert.deepEqual(lis.images, ['https://example.org/img/lantern.jpg']);
    assert.ok(!('text' in lis), 'only what was asked');
    assert.deepEqual(out.results.map((r) => r.summary), ['Page 1 in short.', 'Page 2 in short.']);
    assert.equal(out.receipt.engine, 'contents');
    assert.equal(out[CHARGE], out.receipt.cost_usd);
    ok('several pages at once: title, date, passages, links, pictures and a summary each; a page that is not there says so');

    const before = reads;
    const again = await s.contents({ urls: ['https://example.org/lisbon'] });
    assert.equal(reads, before, 'a read kept here is answered again without reading');
    assert.ok(again.results[0].read_at && /Five lantern makers/.test(again.results[0].text));
    await s.contents({ urls: ['https://example.org/lisbon'], max_age_hours: 0 });
    assert.equal(reads, before + 1, 'max_age_hours 0 reads it now');
    const only = await s.contents({ urls: ['https://example.org/lisbon/shop'], max_age_hours: -1 }).catch((e) => e);
    assert.match(String(only.message), /None of the pages could be read/);
    ok('max_age_hours: a kept read is free; 0 reads now; -1 never reads');

    const subs = await s.contents({ urls: ['https://example.org/lisbon'], subpages: 1, subpage_target: ['tour'], text: { max_characters: 400 }, max_age_hours: 0 });
    assert.deepEqual(subs.results[0].subpages.map((x) => [x.url, x.title]), [['https://example.org/lisbon/tours', 'Tours']], 'the same site\'s link that matches the target, not another site');
    assert.match(subs.results[0].subpages[0].text, /11:00 and 15:00/);
    ok('subpages: links of the same site followed, the target words first');

    const old = await s.contents({ urls: ['https://www.example.com/porto', 'https://example.org/lisbon'], as_of: '2025-06-01' });
    assert.equal(archived.at(-1).slice(0, 8), '20250601');
    assert.deepEqual(old.results.map((r) => [r.url, r.snapshot && r.snapshot.at]), [['https://www.example.com/porto', '2025-01-01T00:00:00Z']]);
    assert.equal(old.results[0].snapshot.url, 'https://web.archive.org/web/20250101000000id_/https://www.example.com/porto');
    assert.deepEqual(old.statuses[1], { url: 'https://example.org/lisbon', status: 'error', reason: 'no_snapshot' }, 'a snapshot from after the day asked is not the page as it was');
    ok('as_of: the Internet Archive\'s newest snapshot at or before the day, read without its toolbar');

    const plan = await s.prepare('contents', { urls: ['https://example.org/a', 'https://example.org/b'], subpages: 2, summary: true });
    assert.equal(plan.ceiling, 0.008, 'free reads; the hold is the model step');
    const capped = await s.prepare('contents', { urls: ['https://example.org/a'], summary: true, max_cost_usd: 0.001 });
    assert.equal(capped.ceiling, 0.001);
    ok('the hold: every read\'s ceiling and the model step, capped by max_cost_usd');

    console.log(`search contents: ${pass} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
