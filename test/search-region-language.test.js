'use strict';
// Region and language on search (12-23, plan new 91: a Find feed for a release in Japan needs Japan's pages):
//   - both are checked and lower-cased, on /v1/search, on search v2 and on a monitor's search when it is made;
//   - each engine call is asked them (Serper and Google: gl and hl; SearXNG: ja or ja-JP), and an engine that cannot
//     honour them is never asked (named, it is refused), so results from elsewhere never mix in;
//   - a cached answer for one region never answers another;
//   - a monitor (the schedule a Find feed runs on) keeps them and every run searches with them.
const assert = require('node:assert/strict');
const { boot, request } = require('./helpers');
const { createKeys } = require('../server/platform/keys');
const { localeOf } = require('../server/search/locale');
const { searchOf } = require('../server/search/monitors');
const { keyOf } = require('../server/search/cache');
const searxng = require('../server/search/adapters/searxng');
const google = require('../server/search/adapters/google');

const json = (body) => new Response(JSON.stringify(body));
const OWNER = 'usr_01JAB2C3D4E5F6G7H8J9K0RGLN';

(async () => {
    let pass = 0;
    const ok = (m) => { pass++; console.log(`  ✓ ${m}`); };

    assert.deepEqual(localeOf({ region: ' JP ', language: 'JA' }), { region: 'jp', language: 'ja' });
    assert.deepEqual(localeOf({}), {});
    for (const region of ['Japan', 'jpn', 'ZZ', 'EU', 'QQ', 81, 'XA', 'xb', 'UK', 'DD', 'SU', 'YU']) assert.throws(() => localeOf({ region }), /region must be a country's two-letter code/, String(region));
    for (const language of ['japanese', 'jp', 'xx', 'jpn', true]) assert.throws(() => localeOf({ language }), /language must be a language's two-letter code/, String(language));
    // Every country Intl knows is still one (249 of ISO 3166-1, and Kosovo).
    for (const region of ['gb', 'de', 'ru', 'rs', 'cw', 'mm', 'xk', 'us', 're']) assert.equal(localeOf({ region }).region, region);
    ok('a region is a country\'s current code (not a pseudo-region, not a retired one) and a language a language\'s, lower-cased');

    assert.deepEqual(searchOf({ q: 'sonic timberland boot', region: 'jp', language: 'ja' }), { q: 'sonic timberland boot', region: 'jp', language: 'ja', depth: 'fast' });
    assert.throws(() => searchOf({ q: 'sonic timberland boot', region: 'Japan' }), /region must be/);
    assert.throws(() => searchOf({ q: 'sonic timberland boot', language: 'japanese' }), /language must be/);
    ok('a monitor\'s search takes them, and a wrong one is refused when it is made, not on its first run');

    const base = { scope: 'shared', engine: 'serper', kind: 'web', purpose: 'interactive_display' };
    const jp = keyOf({ ...base, body: { q: 'boot', limit: 10, region: 'jp' } });
    assert.notEqual(jp, keyOf({ ...base, body: { q: 'boot', limit: 10, region: 'us' } }));
    assert.notEqual(jp, keyOf({ ...base, body: { q: 'boot', limit: 10 } }));
    assert.notEqual(keyOf({ ...base, body: { q: 'boot', limit: 10, language: 'ja' } }), keyOf({ ...base, body: { q: 'boot', limit: 10, language: 'en' } }));
    ok('an engine\'s cached answer for one region or language never answers another');

    const asked = [];
    const fetchImpl = async (url) => { asked.push(url); return json({ results: [{ title: 'Boot', url: 'https://example.jp/boot', content: '' }] }); };
    await searxng.search({ q: 'boot', limit: 5, language: 'ja', region: 'jp' }, { fetchImpl, env: { EXCHANGE_SEARXNG_URL: 'https://searx.example.org' } });
    await searxng.search({ q: 'boot', limit: 5, language: 'ja' }, { fetchImpl, env: { EXCHANGE_SEARXNG_URL: 'https://searx.example.org' } });
    await searxng.search({ q: 'boot', limit: 5 }, { fetchImpl, env: { EXCHANGE_SEARXNG_URL: 'https://searx.example.org' } });
    assert.deepEqual(asked.map((u) => new URL(u).searchParams.get('language')), ['ja-JP', 'ja', null]);
    assert.deepEqual(searxng.locale({ region: 'jp' }), [], 'a country alone SearXNG cannot ask for');
    asked.length = 0;
    await google.search({ q: 'boot', limit: 5, region: 'jp', language: 'ja' }, { fetchImpl: async (url) => { asked.push(url); return json({ items: [] }); }, key: 'k', env: { SEARCH_GOOGLE_CX: 'cx' } });
    assert.deepEqual(['gl', 'hl'].map((k) => new URL(asked[0]).searchParams.get(k)), ['jp', 'ja']);
    ok('SearXNG is asked a language, or a language in a country; Google gl and hl');

    const calls = [];
    let serperDown = false;
    const h = await boot({
        env: { SEARCH_BRAVE_KEY: 'shared-brave-fixture', SEARCH_SERPER_KEY: 'shared-serper-fixture' },
        searchFetch: async (url, init = {}) => {
            const host = new URL(url).hostname;
            calls.push({ host, body: init.body ? JSON.parse(init.body) : null });
            if (host === 'google.serper.dev' && serperDown) return new Response('{}', { status: 502 });
            if (host === 'google.serper.dev') return json({ organic: [{ title: 'Sonic x Timberland 6-inch boot', link: `https://www.example.jp/sonic-${calls.length}`, snippet: '150 pairs, JPY 39,600' }] });
            if (host === 'api.search.brave.com') return json(require('./fixtures/search/brave.json').response);
            return json({ results: [] });
        },
    });
    try {
        const keys = createKeys({ db: h.db });
        const made = await keys.create(OWNER, { name: 'Region', monthly_cap_usd: 1, allowed_models: ['openvibe'], expires_at: new Date(Date.now() + 600000).toISOString() });
        const hosts = () => calls.map((c) => c.host);
        const serper = () => calls.filter((c) => c.host === 'google.serper.dev').map((c) => c.body);

        const plain = await request(h.base, 'POST', '/v1/search', { tok: made.secret, body: { q: 'sonic timberland boot', depth: 'fast', cache: false } });
        assert.equal(plain.status, 200, JSON.stringify(plain.body));
        assert.ok(hosts().includes('api.search.brave.com') && hosts().includes('google.serper.dev'), 'without a region both engines are asked');
        assert.equal(serper()[0].gl, undefined);

        calls.length = 0;
        const res = await request(h.base, 'POST', '/v1/search', { tok: made.secret, body: { q: 'sonic timberland boot', depth: 'fast', region: 'JP', language: 'ja', cache: false } });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.ok(!hosts().includes('api.search.brave.com'), `Brave cannot honour a region, so it is not asked (${hosts().join(', ')})`);
        assert.ok(serper().length >= 1 && serper().every((b) => b.gl === 'jp' && b.hl === 'ja'), JSON.stringify(serper()));
        assert.deepEqual([res.body.receipt.region, res.body.receipt.language], ['jp', 'ja']);
        assert.ok(res.body.results.length >= 1);
        ok('search v2 asks every engine for the region and language, and only engines that can honour them');

        calls.length = 0;
        const one = await request(h.base, 'POST', '/v1/search', { tok: made.secret, body: { q: 'sonic timberland boot', region: 'jp' } });
        assert.equal(one.status, 200, JSON.stringify(one.body));
        assert.equal(one.body.receipt.engine, 'serper');
        assert.equal(serper()[0].gl, 'jp');
        const named = await request(h.base, 'POST', '/v1/search', { tok: made.secret, body: { q: 'sonic timberland boot', engine: 'brave', region: 'jp' } });
        assert.equal(named.status, 422);
        assert.match(JSON.stringify(named.body), /brave cannot honour region/);
        const wrong = await request(h.base, 'POST', '/v1/search', { tok: made.secret, body: { q: 'sonic timberland boot', depth: 'fast', region: 'Japan' } });
        assert.equal(wrong.status, 422);
        const images = await request(h.base, 'POST', '/v1/search/images', { tok: made.secret, body: { q: 'boot', region: 'jp' } });
        assert.equal(images.status, 422);
        assert.match(JSON.stringify(images.body), /region and language are for web search/);
        ok('a plain search honours a region too; an engine that cannot is refused when named; images refuse it');

        const bad = await request(h.base, 'POST', '/v1/search/monitors', { tok: made.secret, body: { name: 'Japan drops', search: { q: 'sneaker release', region: 'Japan' }, every: '1d' } });
        assert.equal(bad.status, 422);
        const mon = await request(h.base, 'POST', '/v1/search/monitors', { tok: made.secret, body: { name: 'Japan drops', search: { q: 'sonic timberland boot', region: 'jp', language: 'ja' }, every: '1d', max_cost_usd: 0.05 } });
        assert.equal(mon.status, 201, JSON.stringify(mon.body));
        assert.deepEqual([mon.body.search.region, mon.body.search.language], ['jp', 'ja']);
        calls.length = 0;
        const run = await request(h.base, 'POST', `/v1/search/monitors/${mon.body.id}/run`, { tok: made.secret });
        assert.equal(run.status, 200, JSON.stringify(run.body));
        assert.equal(run.body.status, 'ok', JSON.stringify(run.body));
        assert.ok(!hosts().includes('api.search.brave.com'));
        assert.ok(serper().length >= 1 && serper().every((b) => b.gl === 'jp' && b.hl === 'ja'), JSON.stringify(serper()));
        ok('a monitor keeps its region and language, and its run searches with them');

        // A monitor saved before this change could keep any region, unread. Its run now says what is wrong, and the
        // key pays nothing for it.
        await h.db.prepare('UPDATE search_monitors SET search = ? WHERE id = ?').run(JSON.stringify({ q: 'sonic timberland boot', depth: 'fast', region: 'Japan' }), mon.body.id);
        const spent = async () => Number((await h.db.prepare('SELECT spent FROM exchange_key_months WHERE key_id = ?').get(made.key.id)).spent);
        const before = await spent();
        calls.length = 0;
        const old = await request(h.base, 'POST', `/v1/search/monitors/${mon.body.id}/run`, { tok: made.secret });
        assert.equal(old.status, 200, JSON.stringify(old.body));
        assert.equal(old.body.status, 'error');
        assert.match(old.body.error, /region must be/);
        assert.deepEqual([calls.length, await spent()], [0, before], 'no engine asked, nothing spent');
        ok('a monitor saved earlier with a wrong region fails its run with the reason, and costs nothing');

        // Serper can honour a region; resting for a minute after a failure (its breaker) or above the caller's price, it
        // is not "no engine can honour region": a 503 that a caller may try again, never a 422 that says the request is wrong.
        const cheap = await request(h.base, 'POST', '/v1/search', { tok: made.secret, body: { q: 'sonic timberland boot', region: 'jp', max_cost_usd: 0.000001 } });
        assert.equal(cheap.status, 503, JSON.stringify(cheap.body));
        assert.doesNotMatch(JSON.stringify(cheap.body), /cannot honour|can honour/);
        serperDown = true;
        const failed = await request(h.base, 'POST', '/v1/search', { tok: made.secret, body: { q: 'sonic timberland boot', region: 'jp', cache: false } });
        assert.equal(failed.status, 503, JSON.stringify(failed.body));
        serperDown = false;
        for (const body of [{ q: 'sonic timberland boot', region: 'jp' }, { q: 'sonic timberland boot', depth: 'fast', region: 'jp', language: 'ja' }]) {
            const resting = await request(h.base, 'POST', '/v1/search', { tok: made.secret, body });
            assert.equal(resting.status, 503, JSON.stringify(resting.body));
            assert.equal(resting.body.code, 'search.unavailable');
            assert.doesNotMatch(JSON.stringify(resting.body), /cannot honour|can honour/);
        }
        await h.db.prepare('UPDATE search_monitors SET search = ? WHERE id = ?').run(JSON.stringify({ q: 'sonic timberland boot', depth: 'fast', region: 'jp', language: 'ja' }), mon.body.id);
        const later = await request(h.base, 'POST', `/v1/search/monitors/${mon.body.id}/run`, { tok: made.secret });
        assert.equal(later.body.status, 'error', JSON.stringify(later.body));
        assert.doesNotMatch(later.body.error, /cannot honour|can honour/);
        // Brave stays out all along: a region search never falls back to an engine that cannot honour it.
        assert.ok(!hosts().includes('api.search.brave.com'), hosts().join(', '));
        ok('an engine that can honour a region but rests after a failure, or costs more than allowed, answers 503, not "cannot honour"');
    } finally {
        await h.close();
    }
    console.log(`search-region-language: ${pass} passed`);
})().catch((err) => { console.error(err); process.exit(1); });
