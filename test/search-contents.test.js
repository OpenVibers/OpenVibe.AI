'use strict';
// POST /v1/contents (12-04, Exa's Contents API): many pages read at once through the same readers as /v1/fetch — their
// text, the passages that answer a query, summaries, links and pictures, same-site subpages, a page as the Internet
// Archive kept it, and a read kept here answered again for free within max_age_hours. Over a fake web and a fake model.
const assert = require('node:assert/strict');
const { createSearch, CHARGE } = require('../server/search');
const { inputOf, createContents } = require('../server/search/contents');
const { LATE, OPEN, settledCharge } = require('../server/search/late-read');
const { createPublicTarget } = require('../server/search/transport');

// The paid reader's address check runs as in production, over this file's own name lookup: the test machines' sandbox
// has no network and no DNS, and a real lookup of example.org failed there before the fake reader was ever asked.
// An answer inside the network is still refused (below).
const looked = [];
const lookup = (host, opts, cb) => { looked.push(host); cb(null, [{ address: host === 'inside.example.org' ? '10.0.0.7' : '93.184.215.14', family: 4 }]); };
const targetGuard = createPublicTarget({ lookup });

const html = (title, body, extra = '') => `<html><head><title>${title}</title>${extra}</head><body>${body}</body></html>`;
const PAGES = {
    'example.org/lisbon': html('Lantern makers of Lisbon', '<p>Five lantern makers in Lisbon open their workshops to visitors this winter.</p><p>The oldest, in Alfama, has made brass lanterns since 1932.</p><a href="/lisbon/tours">Workshop tours</a> <a href="/lisbon/shop">Shop</a> <a href="https://other.org/x">Elsewhere</a><img src="/img/lantern.jpg">', '<meta property="article:published_time" content="2026-11-08T12:00:00Z">'),
    'example.org/lisbon/tours': html('Tours', '<p>Workshop tours run at 11:00 and 15:00, five euros.</p>'),
    'example.org/lisbon/shop': html('Shop', '<p>Buy a lantern.</p>'),
    'www.example.com/porto': html('Porto lanterns', '<p>Porto has two lantern workshops, both near the river.</p>'),
};

// A check still waiting when the process ends (a promise nothing will settle) must fail the file, never pass it in silence.
let finished = false;
process.on('exit', (code) => { if (!finished && code === 0) { console.error('ended before its last check'); process.exitCode = 1; } });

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

    // A kept read is the account's own, for its own purpose (the review of 3faab0dd: "cached reads cross accounts or purposes").
    const first = reads;
    await s.contents({ urls: ['https://www.example.com/porto'] }, { subject: 'alice' });
    await s.contents({ urls: ['https://www.example.com/porto'] }, { subject: 'alice' });
    assert.equal(reads, first + 1, 'kept for its own account');
    await s.contents({ urls: ['https://www.example.com/porto'] }, { subject: 'bob' });
    assert.equal(reads, first + 2, 'never another account\'s');
    await s.contents({ urls: ['https://www.example.com/porto'], purpose: 'answer_grounding' }, { subject: 'alice' });
    assert.equal(reads, first + 3, 'never another purpose\'s');
    await assert.rejects(s.contents({ urls: ['https://www.example.com/porto'], summary: true, purpose: 'model_evaluation' }, { subject: 'alice' }), (e) => e.code === 'search.terms');
    assert.equal(reads, first + 3, 'a summary for a purpose no model\'s terms allow is refused before any read');
    ok('a kept read never answers another account or another purpose');

    // A read given up on for time still runs and may still be charged (the review of 3faab0dd: "timed-out reads settled at zero
    // despite later charges"): it costs its ceiling until it ends, and what it did cost when it ends before the answer.
    {
        const CH = Symbol('charge');
        const priced = (x, usd) => Object.defineProperty(x, CH, { value: usd });
        const near = (a, b, why) => assert.ok(Math.abs(a - b) < 1e-9, `${why}: ${a} is not ${b}`);
        let finish = null;
        const late = new Promise((done) => { finish = done; });
        const execute = (sub) => (sub.b.url.endsWith('/slow') ? late : sub.b.url.endsWith('/stuck') ? new Promise(() => {}) : Promise.resolve(priced({ text: 'A page that answered.', title: 'Fast' }, 0.0002)));
        const prepare = async (kind, b) => ({ candidates: [{ ceilingNano: 1000000n }], b });
        const summaries = { call: async () => {
            finish(priced({ text: 'late', title: 'Slow' }, 0.0004));   // the slow read ends while the summaries are written
            await new Promise((next) => setImmediate(next));
            return { json: { items: [] }, model: 'fake', cost_usd: 0.001 };
        } };
        const c = createContents({ prepare, execute, llm: summaries, CHARGE: CH, usdOf: (n) => Number(n) / 1e9, readTimeoutMs: 1, log: { warn() {} } });
        const ended = await c.executeContents(await c.prepareContents({ urls: ['https://a.example/slow', 'https://a.example/fast'], summary: true }));
        near(ended[CH], 0.0002 + 0.0004 + 0.001, 'what the late read did cost');
        const slow = ended.receipt.reads.find((r) => r.url.endsWith('/slow'));
        assert.deepEqual([slow.reason, slow.cost_usd, Boolean(slow.unresolved)], ['timeout', 0.0004, false]);
        const never = await c.executeContents(await c.prepareContents({ urls: ['https://a.example/stuck', 'https://a.example/fast-2'] }));
        near(never[CH], 0.0002 + 0.001, 'a read still running when the answer is settled costs its ceiling');
        assert.deepEqual(never.receipt.reads.filter((r) => r.unresolved).map((r) => [r.url, r.cost_usd]), [['https://a.example/stuck', 0.001]]);
    }
    ok('a read given up on for time is charged what it may cost, and what it did cost when it ends in time');

    // …and when it ends after the answer went out (the review of 4c09aec7: "late success or refusal cannot reconcile booked
    // spend after response"): the answer's charge follows it, and whoever settles the money waits for it (LATE).
    {
        const CH = Symbol('charge');
        const priced = (x, usd) => Object.defineProperty(x, CH, { value: usd });
        const near = (a, b, why) => assert.ok(Math.abs(a - b) < 1e-9, `${why}: ${a} is not ${b}`);
        const prepare = async (kind, b) => ({ candidates: [{ ceilingNano: 1000000n }], b });
        for (const [ending, cost, why] of [[(ok) => ok(priced({ text: 'late', title: 'Late' }, 0.0003)), 0.0003, 'a late success'], [(_, no) => no(priced(Object.assign(new Error('refused'), { status: 503 }), 0)), 0, 'a late refusal'],
            [(_, no) => no(new Error('the line broke')), 0.001, 'a late break with no count: its ceiling stays booked']]) {
            let ok = null, no = null;
            const execute = (sub) => (sub.b.url.endsWith('/late') ? new Promise((a, b) => { ok = a; no = b; }) : Promise.resolve(priced({ text: 'A page that answered.', title: 'Fast' }, 0.0002)));
            const c = createContents({ prepare, execute, CHARGE: CH, usdOf: (n) => Number(n) / 1e9, readTimeoutMs: 1, log: { warn() {} } });
            const out = await c.executeContents(await c.prepareContents({ urls: ['https://a.example/late', 'https://a.example/fast'] }));
            near(out[CH], 0.0002 + 0.001, `${why}: its ceiling is booked while it runs`);
            assert.ok(out[LATE] instanceof Promise, `${why}: the answer says work still runs`);
            const settling = settledCharge(out, CH);
            ending(ok, no);
            near(await settling, 0.0002 + cost, `${why}: settled at what it did cost`);
            near(out[CH], 0.0002 + cost, why);
            assert.deepEqual(out.receipt.reads.find((r) => r.url.endsWith('/late')).cost_usd, cost);
        }
    }
    ok('a read that ends after the answer: its late success or refusal settles the charge');

    // A paid reader that fails without a count is booked at its ceiling, and every receipt above says that nobody confirmed
    // it: on a read nobody answered, and on one another reader then did (the review of 3148d0ff).
    {
        const paid = createSearch({ targetGuard, env: { SEARCH_JINA_KEY: 'k' }, log: { warn() {}, log() {}, error() {} }, fetchImpl: async (url, init) => {
            if (new URL(url).hostname === 'r.jina.ai') throw Object.assign(new Error('took too long'), { name: 'TimeoutError' });
            return fetchImpl(url, init);
        } });
        const { receipt } = await paid.contents({ urls: ['https://example.org/lisbon', 'https://example.org/gone'] });
        assert.deepEqual([receipt.cost_usd, receipt.unresolved_usd], [0.005, 0.005], 'the most it may have cost, and that nobody confirmed it');
        assert.deepEqual(receipt.reads.map((r) => [r.status, r.cost_usd || 0, r.unresolved_usd || 0]).sort(), [['error', 0.005, 0.005], ['ok', 0, 0]]);
        assert.ok(looked.includes('example.org'), 'the address check asked this file\'s lookup, not the machine\'s');
        let asked = 0;
        const inside = createSearch({ targetGuard, env: { SEARCH_JINA_KEY: 'k' }, log: { warn() {}, log() {}, error() {} }, fetchImpl: async (url, init) => {
            if (new URL(url).hostname === 'r.jina.ai') asked++;
            return fetchImpl(url, init);
        } });
        await assert.rejects(inside.contents({ urls: ['https://inside.example.org/x'] }), /None of the pages could be read/);
        assert.equal(asked, 0, 'a host that answers a private address is never sent to the paid reader');

        const CH = Symbol('charge');
        const execute = async () => Object.defineProperties({ text: 'Read by the second reader.', title: 'Second' }, { [CH]: { value: 0.0051 }, [OPEN]: { value: 0.005 } });
        const c = createContents({ prepare: async (kind, b) => ({ candidates: [{ ceilingNano: 10000000n }], b }), execute, CHARGE: CH, usdOf: (n) => Number(n) / 1e9, log: { warn() {} } });
        const out = await c.executeContents(await c.prepareContents({ urls: ['https://a.example/second'] }));
        assert.deepEqual([out[CH], out.receipt.unresolved_usd, out.receipt.reads[0].status, out.receipt.reads[0].unresolved_usd], [0.0051, 0.005, 'ok', 0.005]);
    }
    ok('a paid reader that fails without a count stays unconfirmed on the receipt');

    // free_only: the paid reader is there and would answer; it is never asked, also when the free one cannot read the page.
    {
        let paidAsks = 0;
        const both = createSearch({ targetGuard, env: { SEARCH_JINA_KEY: 'k' }, log: { warn() {}, log() {}, error() {} }, fetchImpl: async (url, init) => {
            if (new URL(url).hostname === 'r.jina.ai') { paidAsks++; throw Object.assign(new Error('took too long'), { name: 'TimeoutError' }); }
            return fetchImpl(url, init);
        } });
        const urls = ['https://example.org/lisbon', 'https://example.org/gone'];
        const { receipt } = await both.contents({ urls, free_only: true });
        assert.deepEqual([paidAsks, receipt.cost_usd, receipt.unresolved_usd || 0, receipt.reads.map((r) => r.status).sort()], [0, 0, 0, ['error', 'ok']]);
        assert.equal((await both.prepare('contents', { urls, free_only: true })).ceiling, 0, 'nothing to hold');
        await both.contents({ urls });
        assert.ok(paidAsks > 0, 'without it, the paid reader does get the page the free one could not read');
        await assert.rejects(both.contents({ urls, free_only: 'yes' }), /free_only must be true or false/);
    }
    ok('free_only never falls back to a paid page reader');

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

    finished = true;
    console.log(`search contents: ${pass} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
