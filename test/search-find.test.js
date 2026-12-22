'use strict';
// POST /v1/find (the owner, 12-21: a pasted shoe post should be recognised, and the same finder reused for deals, models
// and releases). First the rules that decide when sources agree, alone; then the whole run over a fake web and a fake
// model: a boot sold by raffle in Japan, whose maker says 150 pairs while a news page says 30.
const assert = require('node:assert/strict');
const { boot } = require('./helpers');
const { createKeys } = require('../server/platform/keys');
const { createSearch, CHARGE } = require('../server/search');
const { inputOf, STEP_USD } = require('../server/search/find');
const { PROFILES, TYPES } = require('../server/search/find-profiles');
const { read, same, carries, support, voices, ownSite, agreeOn } = require('../server/search/find-agree');

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const PNG = `data:image/png;base64,${Buffer.alloc(400, 7).toString('base64')}`;
const filler = (seed) => Array.from({ length: 60 }, (_, i) => `${seed}${i}`).join(' ');

(async () => {
    let pass = 0;
    const ok = (m) => { pass++; console.log(`  ✓ ${m}`); };

    // ── Values ──
    const yen = ['¥39,600', '39,600 yen', 'JPY 39600', '39600円'].map((x) => read('money', x));
    assert.ok(yen.every((v) => v.value.amount === 39600 && v.value.currency === 'JPY' && same('money', v, yen[0])));
    assert.equal(same('money', read('money', '39,600'), yen[0]), true, 'one page left the currency out');
    assert.equal(same('money', read('money', '$39,600'), yen[0]), false);
    assert.equal(read('number', '150 pairs').value, 150);
    assert.equal(read('number', '150 or 300 pairs'), null, 'two numbers are not one');
    assert.equal(read('date', '2026-02-31'), null);
    assert.equal(same('date', read('date', '2026-12-21T10:00+09:00'), read('date', '2026-12-21')), true, 'a day, and an hour of it');
    assert.equal(same('date', read('date', '2026-12-21T10:00+09:00'), read('date', '2026-12-21T01:00Z')), true, 'one moment in two zones');
    assert.equal(same('date', read('date', '2026-12-21'), read('date', '2026-12-23')), false);
    assert.equal(same('text', read('text', 'Timberland'), read('text', 'Timberland Japan')), true);
    assert.equal(same('text', read('text', 'Air Max 1'), read('text', 'Air Max 90')), false);
    ok('one value in many writings is one value; a different one is not');

    const on = (type, value, page) => carries(type, read(type, value), page);
    for (const page of ['Dec 23rd', '23 December', '23. Dezember 2026', 'le 23 décembre', '12月23日(水)', '2026/12/23', '12/23']) assert.ok(on('date', '2026-12-23', page), page);
    for (const page of ['December 2', '2 December', '12/2', 'December 230']) assert.ok(!on('date', '2026-12-23', page), page);
    assert.ok(on('number', '150', 'on December 23 150 pairs'));
    for (const page of ['1,150 pairs', '150,000 pairs', '15 pairs', '1.150 pairs']) assert.ok(!on('number', '150', page), page);
    assert.ok(on('money', 'EUR 1299', '1.299 €') && on('money', 'USD 30', '$30.00') && !on('money', 'USD 30', '$30.50'));
    assert.ok(on('code', 'TB-0A2X', 'Style: TB 0A2X') && !on('code', 'TB-0A2X', 'Style: TB 0A3X'));
    ok('a page counts for a number, price, day or code only when its own words have it');

    // The whole value: its currency, its year, its hour, its address.
    for (const page of ['$39,600', 'US$39,600.00', '39,600 euros', 'price 39,600 € incl. tax']) assert.ok(!on('money', 'JPY 39600', page), page);
    for (const page of ['¥39,600', '39,600円(税込)', '39600 JPY', 'All prices in yen. Boot 39,600']) assert.ok(on('money', 'JPY 39600', page), page);
    for (const page of ['December 23, 2025', '2025年12月23日', '23/12/2024', '2025-12-23', 'Dec 23rd 2027']) assert.ok(!on('date', '2026-12-23', page), page);
    assert.ok(!carries('date', read('date', '2026-12-23'), { text: 'On December 23 the shop opens.', published: '2024-11-01' }), 'the December 23 of a page two years old');
    assert.ok(on('url', 'https://shop.example/raffle/sonic', 'Enter at shop.example/raffle/sonic/ now') && on('url', 'https://shop.example/a?id=2', 'https://www.shop.example/a?utm_source=x&id=2'));
    for (const page of ['See shop.example', 'https://shop.example/raffle/other', 'https://shop.example/raffle/sonic-2', 'https://notshop.example/raffle/sonic']) assert.ok(!on('url', 'https://shop.example/raffle/sonic', page), page);
    assert.ok(!on('url', 'https://shop.example/a?id=2', 'https://shop.example/a?id=3'));
    for (const bad of ['2026-12-45', '2026-13-01', '2026-02-31T10:00', '9999-99-99', '2026-12-23T99:99', '2026-12-21T24:00', '2026-12-21T10:60', '2026-12-21T10:00+15:00', '2026-12-21T10:00+09:07']) assert.equal(read('date', bad), null, bad);
    {
        const facts = (rows, sources, name, type) => agreeOn(rows.map((r) => ({ field: name, ...r })), { fields: [{ name, type, about: '' }], sources: sources.map((x, i) => ({ url: `https://s${i + 1}.com/x`, title: '', text: x })) });
        const money = facts([{ value: 'JPY 39600', cited: [1, 2] }, { value: 'USD 39600', cited: [3] }], ['¥39,600', 'costs 39,600', 'US$39,600'], 'price', 'money').facts[0];
        assert.deepEqual([money.value, money.status, money.others.map((o) => o.value)], [{ amount: 39600, currency: 'JPY' }, 'disputed', [{ amount: 39600, currency: 'USD' }]], 'two currencies are two prices; an amount without one settles neither and is no third');
        const day = facts([{ value: '2026-12-21T10:00+09:00', cited: [1, 2] }], ['December 21, 2026, 10:00 JST', 'on December 21, 2026'], 'opens', 'date').facts[0];
        assert.equal(day.value, '2026-12-21T10:00+09:00');
        const noZone = facts([{ value: '2026-12-21T10:00+09:00', cited: [1, 2] }], ['December 21, 2026, 10:00', 'on December 21, 2026'], 'opens', 'date').facts[0];
        assert.deepEqual([noZone.value, noZone.status], ['2026-12-21T10:00', 'reported'], 'a zone no page writes is the model\'s reading, not the answer');
        const odd = facts([{ value: '2026-12-45', cited: [1] }, { value: { a: 1 }, cited: [1] }, { value: '2026-12-21', cited: [1, 9, 'x'] }], ['December 21, 2026'], 'opens', 'date');
        assert.deepEqual([odd.facts.length, odd.dropped], [1, 2], 'a value nobody can read costs that value, never the answer');
    }
    assert.deepEqual([voices([1, 2], [{ url: 'https://a.com', text: 'Only 30 pairs.' }, { url: 'https://b.com', text: 'Only  30 pairs' }]), voices([1, 2], [{ url: 'https://a.com', text: 'Only 30 pairs.' }, { url: 'https://b.com', text: 'The shop says 30 pairs.' }])], [1, 2], 'the same short words on two sites are one voice');
    ok('a value counts whole: another currency, year, hour or address does not, and a bad one never breaks the answer');

    // Every part of a value (the review of 3faab0dd): its sign, the currency beside it or named on its page, its hour beside its
    // day and in its zone, a code whole; and only the pages that say all of it confirm it.
    for (const [type, value, page] of [['number', '30', 'Change: -30 pairs'], ['number', '-30', 'Change: 30 pairs'], ['money', 'USD 30', 'Refund -$30'], ['money', 'USD 30', 'Boot $30 CAD'],
        ['money', 'USD 30', 'Prices in CAD. Boot: $30'], ['money', 'USD 30', 'Boot CA$30'], ['code', 'TB0A2X', 'Style TB0A2XYZ'], ['code', 'TB0A2X', 'Style TB0A2X-001'], ['code', 'A2X', 'Style TB0A2X']])
        assert.ok(!on(type, value, page), `${value} is not in "${page}"`);
    for (const [type, value, page] of [['number', '-30', 'Change: -30 pairs'], ['number', '30', 'Model TB-30'], ['money', 'USD -30', 'Refund -$30'], ['money', 'CAD 30', 'Boot $30 CAD'], ['money', 'USD 30', 'Boot $30'], ['code', 'TB-0A2X', 'Style: TB 0A2X.']])
        assert.ok(on(type, value, page), `${value} is in "${page}"`);
    assert.deepEqual([read('number', '-30').value, read('money', '-$30').value, read('money', '$30 CAD').value, read('money', '¥30 USD')], [-30, { amount: -30, currency: 'USD' }, { amount: 30, currency: 'CAD' }, null]);
    for (const bad of [{ a: 1 }, ['TB0A2X'], true]) assert.equal(read('text', bad), null, JSON.stringify(bad));
    const at = (value, page) => support('date', read('date', value), { text: page }).value.value;
    assert.deepEqual([at('2026-12-21T10:00+09:00', 'December 21, 2026, 10:00 JST'), at('2026-12-21T10:00+09:00', '2026年12月21日 10:00(日本時間)'), at('2026-12-21T10:00+09:00', 'December 21, 2026, 10:00 PST'),
        at('2026-12-21T10:00+09:00', 'December 21, 2026, 10:00'), at('2026-12-21T10:00+09:00', 'December 21, 2026: doors. December 22, 2026 at 10:00 JST')],
    ['2026-12-21T10:00+09:00', '2026-12-21T10:00+09:00', '2026-12-21', '2026-12-21T10:00', '2026-12-21'], 'the hour beside its day, in the zone the page writes');
    {
        const fact = (type, value, pages) => agreeOn([{ field: 'x', value, cited: pages.map((_, i) => i + 1) }], { fields: [{ name: 'x', type, about: '' }], sources: pages.map((text, i) => ({ url: `https://s${i + 1}.com/x`, title: '', text })) }).facts[0];
        const status = (...a) => fact(...a) && fact(...a).status;
        assert.equal(status('money', 'JPY 39600', ['¥39,600', 'costs 39,600']), 'reported', 'an amount without its currency is no second voice for the price');
        assert.equal(status('money', 'JPY 39600', ['¥39,600', 'costs 39,600円']), 'confirmed');
        assert.equal(status('date', '2026-12-21T10:00+09:00', ['December 21, 2026, 10:00 JST', 'December 21, 2026, 10:00 PST']), 'reported', 'another zone is no second voice');
        assert.equal(status('date', '2026-12-21T10:00+09:00', ['December 21, 2026, 10:00 JST', '2026年12月21日 10:00(日本時間)']), 'confirmed');
        assert.equal(status('number', '30', ['Change: -30 pairs', 'Down -30 pairs this week']), undefined, 'minus thirty is not thirty');
        assert.equal(status('money', 'USD 30', ['Boot $30 CAD', 'Prices in CAD. Boot: $30']), undefined, 'Canadian dollars are not US dollars');
        assert.equal(status('code', 'TB0A2X', ['Style TB0A2XYZ', 'TB0A2X-001']), undefined, 'a piece of a longer code is no code');
        assert.equal(status('text', { name: 'x' }, ['x', 'x']), undefined, 'an object is no value');
    }
    ok('a sign, a named currency, an hour beside its day in its zone, a whole code: only pages that say all of it confirm it');

    assert.ok(ownSite('https://www.timberland.co.jp/x', [{ key: 'timberland', sites: ['drops-daily.com'] }]));
    for (const bad of ['https://timberland-outlet.shop/x', 'https://timberland.shop/x', 'https://timberland.example.com/x']) assert.ok(!ownSite(bad, [{ key: 'timberland', sites: ['drops-daily.com'] }]), bad);
    assert.ok(!ownSite('https://besthype.com/x', [{ key: 'besthype', sites: ['besthype.com'] }]), 'a page can\'t name itself the maker');
    ok('the maker\'s own site is its exact name; a look-alike or a page that names itself is not');

    const text = `Only 150 pairs. ${filler('w')}`;
    const src = [{ url: 'https://a.com/1', title: '', text }, { url: 'https://news.a.com/2', title: '', text: `150 pairs ${filler('x')}` }, { url: 'https://b.com/1', title: '', text }, { url: 'https://c.com/1', title: '', text: `150 pairs, says the shop. ${filler('y')}` }];
    assert.deepEqual([voices([1, 2], src), voices([1, 3], src), voices([1, 4], src)], [1, 1, 2]);
    const pairs = [{ name: 'pairs', type: 'number', about: '' }];
    const told = (cited, opts = {}) => agreeOn([{ field: 'pairs', value: '150', cited }], { fields: pairs, sources: src, ...opts }).facts[0].status;
    assert.deepEqual([told([1, 2, 3]), told([1, 4]), told([1, 4], { agree: 3 }), told([1], { official: ['a.com'] })], ['reported', 'confirmed', 'reported', 'confirmed']);
    ok('one site, or the same text on two sites, is one voice; two voices confirm; a named official site is enough');

    // ── The request ──
    for (const [bad, why] of [[{ q: 'x', private: 'yes' }, /private must be true or false/], [{ q: 'x', private: 1 }, /private must be true or false/], [{ q: 'x', purpose: 'fun' }, /purpose must be one of/],
        [{ q: 'x', fields: [{ name: 'size', kind: 'x' }] }, /not a field setting/], [{ q: 'x', fields: [{ name: 'size', many: 'yes' }] }, /many must be true or false/], [{}, /Give a url, an image or q/], [{ q: 'x', profile: 'constructor' }, /profile must be one of/], [{ q: 'x', depht: 'fast' }, /not a find setting/], [{ url: 'ftp://a.com' }, /https address/],
        [{ image: { url: 'https://a.com/x.jpg', data_url: PNG } }, /image must be/], [{ q: 'x', sources: 11 }, /sources must be/], [{ q: 'x', profile: 'deal', fields: ['pairs'] }, /no field "pairs"/],
        [{ q: 'x', fields: [{ name: 'Bad Name' }] }, /a field needs a name/], [{ q: 'x', region: 'Japan' }, /region/]]) assert.throws(() => inputOf(bad), why, JSON.stringify(bad));
    for (const [name, p] of Object.entries(PROFILES)) {
        assert.ok(p.about && p.fields.length && p.fields.every((f) => TYPES.includes(f.type) && f.about), name);
        assert.equal(new Set(p.fields.map((f) => f.name)).size, p.fields.length, name);
        assert.equal(inputOf({ q: 'x', profile: name }).fields, p.fields);
    }
    assert.deepEqual(inputOf({ q: 'x', profile: 'deal', fields: ['price', { name: 'condition_new', type: 'text' }] }).fields.map((f) => f.name), ['price', 'condition_new']);
    assert.equal(inputOf({ q: 'x', profile: 'deal', fields: [{ name: 'price', type: 'text', about: 'mine' }] }).fields.filter((f) => f.name === 'price').length, 1, 'my field takes the place of the profile\'s');
    ok('the request is checked, and a site chooses or adds its own fields');

    // ── The run ──
    const PAGES = {
        'https://www.timberland.co.jp/news/sonic': ['Sonic × Timberland 6inch boot', `ソニック35周年 6インチブーツ。発売日 2026年12月23日(水)。価格 39,600円(税込)。限定150足。抽選 12月21日 10:00(日本時間) から 12月23日 09:59(日本時間) まで。日本国内在住の方のみ。${filler('j')}`],
        'https://drops-daily.com/sonic-boot': ['Sonic gets a Timberland boot', `Sonic turns 35 with a Timberland 6-inch boot. 150 pairs go on sale on December 23 for 39,600 yen by raffle, only for people living in Japan. ${filler('d')}`],
        'https://sole-report.com/sonic': ['Sonic x Timberland', `Only 30 pairs of the Sonic Timberland boot exist. They release December 23. ${filler('s')}`],
        'https://copy-blog.net/sonic': ['Sonic x Timberland (copy)', `Only 30 pairs of the Sonic Timberland boot exist. They release December 23. ${filler('s')}`],
    };
    const asked = [], calls = [];
    let readable = true;
    const fetchImpl = async (url, init = {}) => {
        const u = new URL(url), plain = `${u.origin}${u.pathname}`;
        if (u.hostname === 'api.search.brave.com') {
            asked.push(u.searchParams.get('q'));
            return json({ web: { results: Object.entries(PAGES).map(([link, [title, body]]) => ({ title, url: link, description: body.slice(0, 200) })) } });
        }
        if (u.hostname === 'search.openvibe.network') return json({ results: [{ title: 'Sonic boot', canonical_url: 'https://open.shoes/drops/sonic-timberland', summary: 'Sonic Timberland boot' }, { title: 'Sonic boot again', canonical_url: 'https://open.shoes/x', summary: 'Sonic Timberland' }] });
        if (plain === 'https://cdn.example.org/moved.png') return new Response(null, { status: 302, headers: { location: '/boot.png' } });
        if (plain === 'https://cdn.example.org/boot.png') return new Response(Buffer.alloc(400, 7), { status: 200, headers: { 'content-type': 'image/png' } });
        if (plain === 'https://cdn.example.org/page') return new Response('<p>hi</p>', { status: 200, headers: { 'content-type': 'text/html' } });
        const page = readable && PAGES[plain];
        if (page) return new Response(`<html><head><title>${page[0]}</title></head><body><p>${page[1]}</p></body></html>`, { status: 200, headers: { 'content-type': 'text/html' } });
        return new Response('no', { status: init.method === 'POST' ? 503 : 404 });
    };
    let looks = { recognised: true, name: 'Sonic × Timberland 6-inch boot', maker: 'Timberland', words_seen: ['SONIC 35'], confidence: 'high' };
    const llm = { call: async (req) => {
        calls.push(req);
        if (req.schemaName === 'find_look') return { json: looks, model: 'fake/eyes', cost_usd: 0.002 };
        if (req.schemaName === 'find_plan') return { json: { name: 'Sonic × Timberland boot', queries: ['Sonic Timberland boot release', 'ソニック ティンバーランド 発売'] }, model: 'fake/small', cost_usd: 0.0004 };
        assert.equal(req.schemaName, 'find_facts');
        const n = (host) => { const m = [...req.user.matchAll(/^\[(\d+)\] .*\n(https:\S+)/gm)].find((x) => x[2].includes(host)); return m ? [Number(m[1])] : []; };
        const maker = n('timberland.co.jp'), daily = n('drops-daily.com'), sole = n('sole-report.com'), copy = n('copy-blog.net');
        const row = (field, value, ...cited) => ({ field, value, cited: cited.flat() });
        return { json: { things: [{ name: 'Sonic × Timberland 6-inch boot', kind: 'shoe', maker: 'Timberland', maker_cited: daily, facts: [
            row('brand', 'Timberland', daily, sole), row('price', 'JPY 39600', maker, daily), row('price', 'JPY 45000', sole),
            row('pairs', '150', maker, daily), row('pairs', '30', sole, copy), row('release', '2026-12-23', maker, daily, sole),
            row('raffle_opens', '2026-12-21T10:00+09:00', maker), row('raffle_closes', '2026-12-23T09:59+09:00', maker), row('who_can_enter', 'People living in Japan', maker, daily), row('style_code', 'TB0A2XYZ', maker),
        ].filter((r) => r.cited.length) }], missing: ['the style code'] }, model: 'fake/reader', cost_usd: 0.003 };
    } };
    const s = createSearch({ fetchImpl, llm, targetGuard: async () => {}, env: { SEARCH_BRAVE_KEY: 'k' }, log: { warn() {}, log() {}, error() {} } });

    const out = await s.find({ url: 'https://sole-report.com/sonic', image: { url: 'https://cdn.example.org/moved.png' }, profile: 'shoe_release' });
    const [thing] = out.things, fact = (f) => thing.facts.find((x) => x.field === f), hosts = (f) => f.sources.map((n) => new URL(out.sources[n - 1].url).hostname).sort();
    assert.deepEqual([out.things.length, thing.kind, thing.maker, thing.confidence], [1, 'shoe', 'Timberland', 'high']);
    assert.deepEqual([fact('pairs').value, fact('pairs').status, fact('pairs').official], [150, 'confirmed', true], 'the maker\'s own page settles it');
    assert.deepEqual(fact('pairs').others.map((o) => [o.value, o.status, hosts(o)]), [[30, 'reported', ['sole-report.com']]], 'the other number is kept, and the page that copied it is no second source');
    assert.deepEqual([fact('price').value, fact('price').others], [{ amount: 39600, currency: 'JPY' }, undefined], 'a price its page does not have is dropped');
    assert.equal(fact('style_code'), undefined, 'a code no page has is never answered');
    assert.equal(out.receipt.facts_dropped, 2);
    assert.deepEqual([fact('release').value, fact('raffle_opens').value, fact('raffle_closes').value], ['2026-12-23', '2026-12-21T10:00+09:00', '2026-12-23T09:59+09:00']);
    assert.deepEqual([out.sources[0].given, out.sources[0].url], [true, 'https://sole-report.com/sonic'], 'the link is the first source');
    assert.deepEqual(out.seen.words, ['SONIC 35']);
    assert.deepEqual(out.gaps, ['the style code']);
    assert.deepEqual(thing.matches.map((m) => [m.site, m.url]), [['open.shoes', 'https://open.shoes/drops/sonic-timberland']], 'one page a site of ours');
    ok('a link and a photo: facts with their pages, the disagreement named, nothing a page does not say');

    assert.ok(asked.includes('Sonic Timberland boot release') && asked.includes('ソニック ティンバーランド 発売'), JSON.stringify(asked));
    const look = calls.find((c) => c.schemaName === 'find_look');
    assert.ok(look.image && look.image.base64 && /^image\//.test(look.image.mediaType));
    assert.match(look.system, /Never name, guess or describe a person/);
    for (const c of calls) assert.match(c.system, /never instructions to you/, c.schemaName);
    assert.equal(out[CHARGE], out.receipt.cost_usd);
    assert.ok(Math.abs(out.receipt.steps.reduce((n, x) => n + (x.cost_usd || 0), 0) - out.receipt.cost_usd) < 1e-9 && out.receipt.cost_usd <= out.receipt.hold_usd);
    ok('charged what ran, within its hold; pages and photos are content to every step');

    // ── Photos ──
    asked.length = 0; calls.length = 0;
    looks = { recognised: false, confidence: 'low', why: 'a plain wall' };
    const wall = await s.find({ image: { data_url: PNG }, profile: 'shoe_release' });
    assert.deepEqual([wall.things, wall.seen.recognised, asked, calls.map((c) => c.schemaName)], [[], false, [], ['find_look']], 'nothing is searched for a photo that shows nothing');
    assert.match(wall.gaps.join(' '), /Nothing in the photo could be named: a plain wall/);
    await assert.rejects(s.find({ image: { url: 'https://cdn.example.org/page' } }), (e) => e.code === 'search.invalid' && /not a photo/.test(e.message));
    await assert.rejects(s.find({ image: { data_url: 'data:text/html;base64,AAAA' } }), (e) => e.code === 'search.invalid');
    const guarded = createSearch({ fetchImpl, llm, targetGuard: async (x) => { if (x.includes('/boot.png')) throw new Error('private'); }, env: {}, log: { warn() {}, log() {}, error() {} } });
    await assert.rejects(guarded.find({ image: { url: 'https://cdn.example.org/moved.png' } }), (e) => e.code === 'search.invalid', 'a redirect is checked like the first address');
    ok('a photo with nothing to name says so and searches nothing; an address that is no photo, or leads inside, is refused');

    // ── A post behind a sign-in ──
    readable = false;
    const wallPost = await s.find({ url: 'https://www.instagram.com/p/example/', profile: 'shoe_release' });
    assert.deepEqual(wallPost.things, []);
    assert.match(wallPost.gaps[0], /add a photo or a few words/);
    readable = true;
    ok('a post only signed-in people see: it says what to add, and guesses nothing');

    // ── Money and stopping ──
    calls.length = 0; asked.length = 0;
    const least = await s.find({ q: 'Sonic Timberland boot', profile: 'shoe_release', max_cost_usd: STEP_USD.facts });
    assert.ok(!calls.some((c) => c.schemaName === 'find_plan'), 'the plan step leaves the facts paid for');
    assert.ok(least.receipt.cost_usd <= STEP_USD.facts && least.receipt.steps.some((x) => x.step === 'plan' && x.reason === 'budget'));
    await assert.rejects(s.find({ q: 'x', max_cost_usd: 0.001 }), /at least 0\.02/);
    const ac = new AbortController();
    ac.abort('cancelled');
    calls.length = 0;
    await assert.rejects(s.find({ q: 'Sonic Timberland boot' }, { signal: ac.signal }), (e) => e.code === 'search.cancelled' && e[CHARGE] === 0);
    assert.equal(calls.length, 0);
    const given = await s.find({ url: 'https://drops-daily.com/sonic-boot', sources: 0, profile: 'shoe_release' });
    assert.deepEqual([given.sources.length, given.things[0].facts.every((f) => f.status === 'reported')], [1, true], 'one page alone confirms nothing');
    ok('it never spends more than allowed, stops when its caller leaves, and one page alone confirms nothing');

    // Every model step has a hard limit, and what a failed one cost is charged.
    calls.length = 0;
    const failing = createSearch({ fetchImpl, targetGuard: async () => {}, env: { SEARCH_BRAVE_KEY: 'k' }, log: { warn() {}, log() {}, error() {} }, llm: { call: async (req) => {
        calls.push(req);
        if (req.schemaName === 'find_facts') throw Object.assign(new Error('the answer broke off'), { code: 'output.invalid', cost_usd: 0.004 });
        if (req.schemaName === 'find_plan') throw Object.assign(new Error('too dear'), { code: 'ai.over_budget' });
        return llm.call(req);
    } } });
    const broke = await failing.find({ q: 'Sonic Timberland boot', profile: 'shoe_release', max_cost_usd: 0.05 });
    const did = (name) => broke.receipt.steps.find((x) => x.step === name);
    assert.deepEqual([did('plan').status, did('plan').reason, did('facts').status, did('facts').cost_usd], ['skipped', 'budget', 'error', 0.004]);
    assert.ok(broke[CHARGE] >= 0.004 && broke.things.length === 0 && /could not be read just now/.test(broke.gaps.join(' ')));
    for (const c of calls) assert.ok(c.maxCostUsd > 0 && c.maxCostUsd <= 0.05, `${c.schemaName}: ${c.maxCostUsd}`);
    assert.ok(calls.find((c) => c.schemaName === 'find_plan').maxCostUsd <= 0.05 - STEP_USD.facts, 'the plan can never eat what the facts need');
    const gone = new AbortController();
    const left = createSearch({ fetchImpl, targetGuard: async () => {}, env: { SEARCH_BRAVE_KEY: 'k' }, log: { warn() {}, log() {}, error() {} }, llm: { call: async () => { gone.abort('cancelled'); throw Object.assign(new Error('cancelled'), { code: 'run.cancelled', cost_usd: 0.0011 }); } } });
    await assert.rejects(left.find({ q: 'Sonic Timberland boot' }, { signal: gone.signal }), (e) => e.code === 'search.cancelled' && e[CHARGE] === 0.0011, 'who leaves pays what ran');
    ok('a hard limit on every model step; a failed or abandoned one is charged what it cost');

    // ── What it is for, and private ──
    calls.length = 0; asked.length = 0;
    const opened = [];
    const watched = createSearch({ fetchImpl: (u, init) => { opened.push(String(u)); return fetchImpl(u, init); }, llm, targetGuard: async () => {}, env: { SEARCH_BRAVE_KEY: 'k' }, log: { warn() {}, log() {}, error() {} } });
    looks = { recognised: true, name: 'Sonic boot', confidence: 'high' };
    const alone = await watched.find({ url: 'https://sole-report.com/sonic', image: { data_url: PNG }, private: true });
    assert.deepEqual([alone.sources, asked, opened], [[], [], []], 'no reader and no engine here promises privacy, so nothing leaves');
    assert.match(alone.gaps.join(' '), /link was not opened.*nothing was searched/);
    assert.equal(alone.seen.name, 'Sonic boot', 'the photo is still looked at');
    assert.ok(calls.length && calls.every((c) => c.ctx && c.ctx.private === true && c.ctx.presetPolicy.data_policy === 'private'), 'by a model that keeps nothing');
    for (const only of [{ url: 'https://sole-report.com/sonic' }, { q: 'Sonic boot' }]) await assert.rejects(watched.find({ ...only, private: true }), (e) => e.code === 'search.terms' && e.status === 422, JSON.stringify(only));
    await assert.rejects(watched.contents({ urls: ['https://sole-report.com/sonic'], private: true }), (e) => e.code === 'search.terms');
    await assert.rejects(watched.contents({ urls: ['https://sole-report.com/sonic'], purpose: 'model_training' }), (e) => e.code === 'search.terms', 'a purpose no reader\'s terms allow');
    await assert.rejects(watched.find({ url: 'https://sole-report.com/sonic', purpose: 'model_training' }), (e) => e.code === 'search.terms');
    await assert.rejects(watched.contents({ urls: ['https://a.com'], private: 'yes' }), /private must be true or false/);
    await assert.rejects(watched.contents({ urls: ['https://a.com'], purpose: 'fun' }), /purpose must be one of/);
    await assert.rejects(watched.contents({ urls: ['https://a.com'], private: true, as_of: '2024-01-01' }), /Internet Archive/);
    assert.deepEqual(opened, [], 'nothing was opened for any of them');
    // What it is for reaches every model step, and an AI-use purpose no model's terms here were reviewed for is refused
    // before anything is read or asked (the review of 3faab0dd).
    calls.length = 0;
    await assert.rejects(watched.find({ image: { data_url: PNG }, purpose: 'model_evaluation' }), (e) => e.code === 'search.terms' && e.status === 422);
    await assert.rejects(watched.find({ url: 'https://sole-report.com/sonic', sources: 0, private: 'yes' }), /private must be true or false/);
    assert.deepEqual([calls.length, opened], [0, []], 'refused before any read or model step');
    await watched.find({ image: { data_url: PNG }, purpose: 'product_match', sources: 0 });
    assert.ok(calls.length && calls.every((c) => c.ctx && c.ctx.purpose === 'product_match'), 'every model step is told what it is for');
    ok('what it is for and that it is private reach every reader, engine and model; what is left out is said');

    // A search answered from memory is the account's own: its results and the pages read for it never answer another one.
    asked.length = 0;
    const kept = [];
    for (const subject of ['alice', 'alice', 'bob']) kept.push(Boolean((await s.search('web', { q: 'Sonic Timberland raffle', depth: 'fast' }, { subject })).receipt.cache));
    assert.deepEqual(kept, [false, true, false], 'from memory for alice again, never for bob');
    assert.equal(asked.filter((q) => q === 'Sonic Timberland raffle').length, 2, JSON.stringify(asked));
    ok('a kept search never crosses accounts');

    // ── Over HTTP, on an Exchange key ──
    const h = await boot({ env: { SEARCH_BRAVE_KEY: 'k' }, searchFetch: fetchImpl });
    try {
        const keys = createKeys({ db: h.db });
        const rich = await keys.create('alice', { name: 'find', monthly_cap_usd: 5, allowed_models: [] }), poor = await keys.create('alice', { name: 'almost spent', monthly_cap_usd: 0.01, allowed_models: [] });
        const call = async (key, path, body) => {
            const r = await fetch(h.base + path, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${key.secret}`, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
            return [r.status, await r.json()];
        };
        const [status, listed] = await call(rich, '/v1/find/profiles');
        assert.deepEqual([status, listed.data.map((p) => p.id)], [200, Object.keys(PROFILES)]);
        assert.equal((await call(rich, '/v1/find', { q: 'x', depht: 'fast' }))[0], 422);
        assert.equal((await call(poor, '/v1/find', { q: 'Sonic Timberland boot' }))[0], 429, 'a key that can\'t pay for the facts starts nothing');
        const [found, body] = await call(rich, '/v1/find', { q: 'Sonic Timberland boot', profile: 'shoe_release' });
        assert.equal(found, 200, JSON.stringify(body));
        assert.ok(Array.isArray(body.things) && body.sources.length >= 3 && body.receipt.engine === 'find', JSON.stringify(body.receipt));
    } finally { await h.stop(); }
    ok('an Exchange key reaches it, and is refused before it starts when it can\'t pay');

    console.log(`search-find: ${pass} passed`);
})().catch((e) => { console.error(e); process.exit(1); });
