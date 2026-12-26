'use strict';
// POST /v1/find (the owner, 12-21: a pasted shoe post should be recognised, and the same finder reused for deals, models
// and releases). First the rules that decide when sources agree, alone; then the whole run over a fake web and a fake
// model: a boot sold by raffle in Japan, whose maker says 150 pairs while a news page says 30.
const assert = require('node:assert/strict');
const { boot, token } = require('./helpers');
const { createKeys } = require('../server/platform/keys');
const { createSearch, CHARGE } = require('../server/search');
const { inputOf, STEP_USD, createFind } = require('../server/search/find');
const { siteOf } = require('../server/search/fusion');
const extras = require('../server/search/extras');
const exa = require('../server/search/exa-compat');
const { PROFILES, TYPES, FIND_TIME_MS } = require('../server/search/find-profiles');
const { read, same, carries, support, voices, ownSite, agreeOn } = require('../server/search/find-agree');
const { localCurrency } = require('../server/search/find-amounts');
const { createMulti, inputOf: searchInputOf } = require('../server/search/multi');
const { LATE, createLate, seal, openOf } = require('../server/search/late-read');

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const PNG = `data:image/png;base64,${Buffer.alloc(400, 7).toString('base64')}`;
const filler = (seed) => Array.from({ length: 60 }, (_, i) => `${seed}${i}`).join(' ');

// A check still waiting when the process ends (a promise nothing will settle) must fail the file, never pass it in silence.
let finished = false;
process.on('exit', (code) => { if (!finished && code === 0) { console.error('ended before its last check'); process.exitCode = 1; } });

(async () => {
    let pass = 0;
    const ok = (m) => { pass++; console.log(`  ✓ ${m}`); };

    // ── Values ──
    const yen = ['JPY 39,600', '39,600 yen', 'JPY 39600', '39600円'].map((x) => read('money', x));
    assert.ok(yen.every((v) => v.value.amount === 39600 && v.value.currency === 'JPY' && same('money', v, yen[0])));
    assert.equal(same('money', read('money', '39,600'), yen[0]), true, 'one page left the currency out');
    assert.equal(same('money', read('money', 'US$39,600'), yen[0]), false);
    assert.deepEqual(['¥39,600', '$30', 'kr 30'].map((x) => read('money', x).value.currency), [null, null, null], 'a mark that can mean several currencies says none of them');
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
    assert.ok(on('money', 'EUR 1299', '1.299 €') && on('money', 'USD 30', 'US$30.00') && !on('money', 'USD 30', 'US$30.50'));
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
        const money = facts([{ value: 'JPY 39600', cited: [1, 2] }, { value: 'USD 39600', cited: [3] }], ['39,600円', 'costs 39,600', 'US$39,600'], 'price', 'money').facts;
        assert.deepEqual(money.map((f) => [f.value, f.status, f.others]), [[{ amount: 39600, currency: 'JPY' }, 'reported', undefined], [{ amount: 39600, currency: 'USD' }, 'reported', undefined]], 'two currencies are two prices, not a dispute; an amount without one settles neither and is no third');
        const day = facts([{ value: '2026-12-21T10:00+09:00', cited: [1, 2] }], ['December 21, 2026, 10:00 JST', 'on December 21, 2026'], 'opens', 'date').facts[0];
        assert.equal(day.value, '2026-12-21T10:00+09:00');
        const noZone = facts([{ value: '2026-12-21T10:00+09:00', cited: [1, 2] }], ['December 21, 2026, 10:00', 'on December 21, 2026'], 'opens', 'date').facts[0];
        assert.deepEqual([noZone.value, noZone.status], ['2026-12-21T10:00', 'reported'], 'a zone no page writes is the model\'s reading, not the answer');
        const odd = facts([{ value: '2026-12-45', cited: [1] }, { value: { a: 1 }, cited: [1] }, { value: '2026-12-21', cited: [1, 9, 'x'] }], ['December 21, 2026'], 'opens', 'date');
        assert.deepEqual([odd.facts.length, odd.dropped], [1, 2], 'a value nobody can read costs that value, never the answer');
    }
    assert.deepEqual([voices([1, 2], [{ url: 'https://a.com', text: 'Only 30 pairs.' }, { url: 'https://b.com', text: 'Only  30 pairs' }]), voices([1, 2], [{ url: 'https://a.com', text: 'Only 30 pairs.' }, { url: 'https://b.com', text: 'The shop says 30 pairs.' }])], [1, 2], 'the same short words on two sites are one voice');
    ok('a value counts whole: another currency, year, hour or address does not, and a bad one never breaks the answer');

    // Every part of a value (the review of 3faab0dd): its sign, the currency beside it, its hour beside its day and in its
    // zone, a code whole; and only the pages that say all of it confirm it.
    for (const [type, value, page] of [['number', '30', 'Change: -30 pairs'], ['number', '-30', 'Change: 30 pairs'], ['money', 'USD 30', 'Refund -$30'], ['money', 'USD 30', 'Boot $30 CAD'],
        ['money', 'USD 30', 'Prices in CAD. Boot: $30'], ['money', 'USD 30', 'Boot CA$30'], ['code', 'TB0A2X', 'Style TB0A2XYZ'], ['code', 'TB0A2X', 'Style TB0A2X-001'], ['code', 'A2X', 'Style TB0A2X']])
        assert.ok(!on(type, value, page), `${value} is not in "${page}"`);
    for (const [type, value, page] of [['number', '-30', 'Change: -30 pairs'], ['money', 'USD -30', 'Refund -US$30'], ['money', 'CAD 30', 'Boot $30 CAD'], ['money', 'USD 30', 'Boot $30'], ['code', 'TB-0A2X', 'Style: TB 0A2X.']])
        assert.ok(on(type, value, page), `${value} is in "${page}"`);
    assert.deepEqual([read('number', '-30').value, read('money', '-US$30').value, read('money', '$30 CAD').value, read('money', '¥30 USD')], [-30, { amount: -30, currency: 'USD' }, { amount: 30, currency: 'CAD' }, null]);
    for (const bad of [{ a: 1 }, ['TB0A2X'], true]) assert.equal(read('text', bad), null, JSON.stringify(bad));
    const at = (value, page) => support('date', read('date', value), { text: page }).value.value;
    assert.deepEqual([at('2026-12-21T10:00+09:00', 'December 21, 2026, 10:00 JST'), at('2026-12-21T10:00+09:00', '2026年12月21日 10:00(日本時間)'), at('2026-12-21T10:00+09:00', 'December 21, 2026, 10:00 PST'),
        at('2026-12-21T10:00+09:00', 'December 21, 2026, 10:00'), at('2026-12-21T10:00+09:00', 'December 21, 2026: doors. December 22, 2026 at 10:00 JST')],
    ['2026-12-21T10:00+09:00', '2026-12-21T10:00+09:00', '2026-12-21', '2026-12-21T10:00', '2026-12-21'], 'the hour beside its day, in the zone the page writes');
    {
        const fact = (type, value, pages) => agreeOn([{ field: 'x', value, cited: pages.map((_, i) => i + 1) }], { fields: [{ name: 'x', type, about: '' }], sources: pages.map((text, i) => ({ url: `https://s${i + 1}.com/x`, title: '', text })) }).facts[0];
        const status = (...a) => fact(...a) && fact(...a).status;
        assert.equal(status('money', 'JPY 39600', ['39,600 JPY', 'costs 39,600']), 'reported', 'an amount without its currency is no second voice for the price');
        assert.equal(status('money', 'JPY 39600', ['39,600 JPY', 'costs 39,600円']), 'confirmed');
        assert.equal(status('date', '2026-12-21T10:00+09:00', ['December 21, 2026, 10:00 JST', 'December 21, 2026, 10:00 PST']), 'reported', 'another zone is no second voice');
        assert.equal(status('date', '2026-12-21T10:00+09:00', ['December 21, 2026, 10:00 JST', '2026年12月21日 10:00(日本時間)']), 'confirmed');
        assert.equal(status('number', '30', ['Change: -30 pairs', 'Down -30 pairs this week']), undefined, 'minus thirty is not thirty');
        assert.equal(status('money', 'USD 30', ['Boot $30 CAD', 'Prices in CAD. Boot: $30']), undefined, 'Canadian dollars are not US dollars');
        assert.equal(status('code', 'TB0A2X', ['Style TB0A2XYZ', 'TB0A2X-001']), undefined, 'a piece of a longer code is no code');
        assert.equal(status('text', { name: 'x' }, ['x', 'x']), undefined, 'an object is no value');
    }
    ok('a sign, a named currency, an hour beside its day in its zone, a whole code: only pages that say all of it confirm it');

    // A complete fact from each page (the review of 4c09aec7: "agreement still matches incomplete signed values, currencies,
    // date/time zones and SKUs"). Two separate sites each time; on the old rules every one of these was confirmed.
    {
        const status = (type, value, pages) => {
            const got = agreeOn([{ field: 'x', value, cited: pages.map((_, i) => i + 1) }], { fields: [{ name: 'x', type, about: '' }], sources: pages.map((p, i) => ({ url: `https://s${i + 1}.com/x`, title: '', ...(typeof p === 'string' ? { text: p } : p) })) });
            return got.facts[0] ? got.facts[0].status : 'none';
        };
        // Signs: a dash with a space after it, a range with spaces, a number glued to a code is no signed or unsigned value.
        assert.equal(status('number', '30', ['Refund - 30 pairs', 'Down - 30 pairs this week']), 'none', 'a dash and a space: a sign or a separator, never plain 30');
        assert.equal(status('number', '-30', ['Range 5 -30 pairs', 'Sizes 10 -30 only']), 'none', 'the end of a range is no minus');
        assert.equal(status('number', '30', ['Model TB-30 boots', 'The TB30 line']), 'none', 'a piece of a model name is no number');
        assert.equal(status('number', '30', ['30-40 pairs', 'between 30/40 pairs']), 'none', 'the start of a range is no number of its own');
        // Currencies: only the one written beside the amount, and only when it can mean one.
        assert.equal(status('money', 'USD 30', ['Boot $30', 'Sneaker for $30 now']), 'reported', '"$" is some dollar, not US dollars');
        assert.equal(status('money', 'JPY 39600', ['¥39,600', 'Now ¥39,600 only']), 'reported', '"¥" is yen or yuan');
        assert.equal(status('money', 'JPY 39600', ['All prices in yen. Boot 39,600', 'Prices in yen: 39,600 for the boot']), 'reported', 'a currency named elsewhere on the page is not beside the price');
        assert.equal(status('money', '39600', ['Boot 39,600', 'Costs 39,600 today']), 'reported', 'a price without any currency is no whole price');
        assert.equal(status('money', 'USD 30', ['Prices in CAD. Boot $30', 'Shop in CAD: $30']), 'none', 'a currency named elsewhere still rules one out');
        // Days and hours: the year beside the day; the hour beside that mention, in its zone; a moment needs its zone.
        assert.equal(status('date', '2026-12-23', ['On December 23 the boots go out. © 2026 Shop', 'December 23 is the day. All rights reserved 2026.']), 'reported', 'a year elsewhere on the page is a guess');
        assert.equal(status('date', '2026-12-23', [{ text: 'On December 23 the shop opens.', published: '2026-12-01' }, { text: 'December 23: the drop.', published: '2026-12-02' }]), 'reported', 'so is the page\'s own date');
        assert.equal(status('date', '2026-12-21T10:00', ['December 21, 2026, 10:00', '2026年12月21日 10:00 open']), 'reported', 'an hour without its zone is no moment');
        assert.equal(status('date', '2026-12-21T10:00+09:00', ['December 21, 2026: doors. December 21 10:00 JST start', 'Doors December 21, 2026. Show December 21 at 10:00 JST']), 'reported', 'the hour beside a mention without its year');
        // Codes: no colour or size number after it, and no dash of any kind.
        assert.equal(status('code', 'TB0A2X', ['Style TB0A2X 001', 'Style TB0A2X–001 black']), 'none', 'a piece of a longer code is no code');
        // And what still confirms: the whole fact, written in one place.
        assert.equal(status('money', 'USD 30', ['Boot US$30', 'Sneaker 30 USD now']), 'confirmed');
        assert.equal(status('number', '-30', ['Change: -30 pairs', 'Stock (−30) this week']), 'confirmed');
        assert.equal(status('date', '2026-12-21T10:00+09:00', ['December 21, 2026, 10:00 JST', '2026年12月21日 10:00(日本時間)']), 'confirmed');
        assert.equal(status('code', 'TB0A2X', ['Style TB0A2X, black', 'SKU: TB-0A2X.']), 'confirmed');
    }
    ok('each page gives the whole fact in one place: a sign that is one, the currency beside the price, the year beside the day, the zone beside the hour, the whole code');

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

    // ── The two wrong answers of 12-23 (POST /v1/find, profile shoe_release), on recorded pages ──
    // (1) An Instagram post behind a sign-in was read "ok" holding only the account's name, and came back as "Moc Toe Mid"
    // and "6-inch Premium Waterproof Boots", things of other pages the link never named. (2) The boot is $240 on two US
    // pages and ¥39,600 on a Japanese one, and the answer said 240 "disputed" against 39600, both with currency null.
    {
        const POST_GAP = 'The post could not be read. Some sites only show it to people who are signed in: add a photo or a few words.';
        const RECORDED = {
            'https://www.instagram.com/p/DhKiivujaVU/': ['timberland_jp • Instagram', 'timberland_jp\nLog in\nSign up'],
            'https://www.instagram.com/p/DhSonicPost1/': ['timberland_jp on Instagram', 'timberland_jp on Instagram: "Sonic the Hedgehog × Timberland. The 6-inch boot for Sonic\'s 35th, out 12.23. Raffle opens 12.21, sign up at the link in bio." Log in Sign up'],
            'https://news.example.jp/sonic-boot': ['Before you continue', 'We use cookies to improve your experience on our site. Accept all Reject all Manage preferences Privacy policy'],
            'https://www.timberland.co.jp/news/sonic-jp': ['ティンバーランド', 'ソニック35周年記念モデル。価格 ¥39,600(税込)。'],
            'https://www.timberland.com/en-us/p/sonic-x-timberland-6-inch-boot': ['Sonic x Timberland 6-Inch Boot', `Sonic x Timberland 6-Inch Boot. $240.00. Free shipping. ${filler('u')}`],
            'https://sneakernews.com/2026/12/20/sonic-timberland/': ['Sonic x Timberland 6-Inch Boot drops December 23', `The Sonic x Timberland 6-Inch Boot releases on December 23 for $240. ${filler('n')}`],
            'https://www.timberland.com/en-us/p/moc-toe-mid': ['Moc Toe Mid', `Timberland Moc Toe Mid boot. $190.00. ${filler('m')}`],
            'https://www.timberland.com/en-us/p/6-inch-premium': ['6-inch Premium Waterproof Boots', `Timberland 6-inch Premium Waterproof Boots. $210.00. ${filler('p')}`],
            // Google's consent page, word for word: long, and none of it the link's.
            'https://consent.google.com/ml': ['Before you continue to Google', 'We use cookies and data to deliver and maintain Google services, track outages and protect against spam, fraud and abuse, measure audience engagement and site statistics to understand how our services are used and enhance the quality of those services. If you choose to "Accept all", we will also use cookies and data to develop and improve new services, deliver and measure the effectiveness of ads, show personalised content depending on your settings, show personalised ads depending on your settings. If you choose "Reject all", we will not use cookies for these additional purposes. Non-personalised content is influenced by things like the content that you\'re currently viewing, activity in your active Search session, and your location. Non-personalised ads are influenced by the content that you\'re currently viewing and your general location. Personalised content and ads can also include more relevant results, recommendations and tailored ads based on your past activity from this browser, like previous Google searches. We also use cookies and data to tailor the experience to be age-appropriate, if relevant. Select "More options" to see additional information, including details about managing your privacy settings. You can also visit g.co/privacytools at any time.\nReject all\nAccept all\nMore options'],
            'https://shop.example.ca/p/trail-boot': ['Trail Boot', 'Trail Boot — CAD 240.'],
            'https://www.trailco.com/p/trail-boot': ['Trail Boot', 'Trail Boot. $30. Ships from Portland, Oregon.'],
            'https://shop.example.ca/p/trail-boot-usd': ['Trail Boot', 'All prices in USD. Trail Boot $30. Ships from Portland, Oregon.'],
            // The maker's page a catalog's link leads to: the boot is gone, and no price is written on it.
            'https://www.trailco.com/p/trail-boot-gone': ['Trailco Trail Boot', 'Trail Boot. This item is out of stock.'],
            // The maker's news of November 2024 (its own date, the third), and one of this month: "opens December 23" of each.
            'https://www.trailco.com/p/trail-boot-store-2024': ['Trailco Trail Boot store', 'The Trail Boot store opens December 23.', '2024-11-05T09:00:00Z'],
            'https://www.trailco.com/p/trail-boot-store-2026': ['Trailco Trail Boot store', 'The Trail Boot store opens December 23.', '2026-12-01T09:00:00Z'],
            // A shop's own words that a wall also says: cookies, a privacy screen.
            'https://bakery.example.ca/p/cookies': ['Chocolate Chip Cookies', 'A dozen hand-baked chocolate chip cookies with toasted walnuts cost CAD 24.'],
            'https://shop.example.com/p/privacy-screen': ['Privacy Screen Protector', 'Privacy screen protector for the phone. Two in a box.'],
        };
        const MOVED = { 'https://trail.example.ca/go/boot': 'https://www.trailco.com/p/trail-boot', 'https://boots.example.ca/r/trail-boot': 'https://www.trailco.com/p/trail-boot', 'https://catalog.example.com/r/trail-boot': 'https://www.trailco.com/p/trail-boot-gone',
            'https://boots.example.ca/r/trail-boot-dot': 'https://www.trailco.com./p/trail-boot',
            'https://boots.example.ca/r/store-2024': 'https://www.trailco.com/p/trail-boot-store-2024', 'https://boots.example.ca/r/store-2026': 'https://www.trailco.com/p/trail-boot-store-2026' };
        const unsearched = (l) => l.includes('instagram') || l.includes('example.jp') || l.includes('google') || l.includes('trail') || l.includes('bakery') || l.includes('privacy');
        let searchMoved = false;   // the search finds only a .ca address that redirects to the US shop
        const searched = [], steps = [];
        let ownAddress = false;   // the model gives another boot the link's own address as its page
        let trailPrice = '$30';   // what the model writes of the trail boot's price
        const fetch12 = async (url) => {
            // A host may end in the root's dot ("www.trailco.com." is www.trailco.com): the same page.
            const u = new URL(url), at = `${u.origin}${u.pathname}`.replace(/^(https:\/\/[^/]+)\.(?=\/)/, '$1');
            if (u.hostname === 'api.search.brave.com') {
                searched.push(u.searchParams.get('q'));
                if (searchMoved === 'dot') return json({ web: { results: [{ title: 'Trail Boot', url: 'https://boots.example.ca/r/trail-boot-dot', description: 'Trail Boot. $30.' }] } });
                if (searchMoved === 'dotted') return json({ web: { results: [{ title: 'Trail Boot', url: 'https://www.trailco.com./p/trail-boot', description: 'Trail Boot. $30.' }] } });
                // A listing dated November 2024, as the address searched is: its date is not where the link led.
                if (/^store-/.test(searchMoved)) return json({ web: { results: [{ title: 'Trail Boot store', url: `https://boots.example.ca/r/${searchMoved}`, description: 'The Trail Boot store.', page_age: '2024-11-04T00:00:00' }] } });
                if (searchMoved === 'catalog') return json({ web: { results: [{ title: 'Trail Boot USD 30', url: 'https://catalog.example.com/r/trail-boot', description: 'Trail Boot. USD 30.' }] } });
                if (searchMoved) return json({ web: { results: [{ title: 'Trail Boot', url: 'https://boots.example.ca/r/trail-boot', description: 'Trail Boot. $30.' }] } });
                return json({ web: { results: Object.entries(RECORDED).filter(([l]) => !unsearched(l)).map(([link, [title, body]]) => ({ title, url: link, description: body.slice(0, 200) })) } });
            }
            if (u.hostname === 'search.openvibe.network') return json({ results: [] });
            if (MOVED[at]) return new Response(null, { status: 302, headers: { location: MOVED[at] } });
            const page = RECORDED[at];
            return page ? new Response(`<html><head><title>${page[0]}</title>${page[2] ? `<meta property="article:published_time" content="${page[2]}">` : ''}</head><body><p>${page[1].replace(/\n/g, '</p><p>')}</p></body></html>`, { status: 200, headers: { 'content-type': 'text/html' } }) : new Response('no', { status: 404 });
        };
        // The model of 12-23: from a page that names nothing it still names a boot, and lists what other pages sell.
        const model = { call: async (req) => {
            steps.push(req.schemaName);
            // A question of its own (the dated store pages) is searched as asked, so no kept search of another answers it.
            const store = /The person asks: (Trail Boot store-\d+)/.exec(req.user);
            if (req.schemaName === 'find_plan') return { json: { name: 'Timberland 6-inch Premium Waterproof Boots', queries: [store ? store[1] : 'Timberland boots'] }, model: 'fake/small', cost_usd: 0.0004 };
            const n = (path) => { const m = [...req.user.matchAll(/^\[(\d+)\] .*\n(https:\S+)/gm)].find((x) => x[2].includes(path)); return m ? [Number(m[1])] : []; };
            const row = (field, value, ...cited) => ({ field, value, cited: cited.flat() });
            const sonic = { name: 'Sonic x Timberland 6-Inch Boot', kind: 'shoe', maker: 'Timberland', maker_cited: n('sneakernews'), facts: [
                row('price', '$240', n('sonic-x-timberland'), n('sneakernews')), row('price', '¥39,600', n('sonic-jp')), row('release', '2026-12-23', n('sneakernews')),
            ].filter((r) => r.cited.length) };
            const trail = /Trail Boot/.test(req.user) && { name: 'Trail Boot', kind: 'shoe', maker: null, facts: [/opens December 23/.test(req.user) ? row('release', '2026-12-23', n('trail-boot')) : row('price', /CAD 240/.test(req.user) ? 'CAD 240' : trailPrice, n('trail-boot'))] };
            const shop = [/Chocolate Chip Cookies/.test(req.user) && { name: 'Chocolate Chip Cookies', kind: 'product', maker: null, facts: [row('price', 'CAD 24', n('cookies'))] },
                /Privacy Screen Protector/.test(req.user) && { name: 'Privacy Screen Protector', kind: 'product', maker: null, facts: [row('variant', 'Two in a box', n('privacy-screen'))] }].filter(Boolean);
            return { json: { things: [
                ...(trail ? [trail] : []), ...shop,
                ...(sonic.facts.length ? [sonic] : []),
                { name: 'Moc Toe Mid', kind: 'shoe', maker: 'Timberland', facts: [row('price', 'USD 190', n('moc-toe-mid')), ...(ownAddress ? [row('official_page', 'https://www.instagram.com/p/DhSonicPost1/', n('DhSonicPost1'))] : [])] },
                { name: '6-inch Premium Waterproof Boots', kind: 'shoe', maker: 'Timberland', facts: [row('price', 'USD 210', n('6-inch-premium'))] },
            ] }, model: 'fake/reader', cost_usd: 0.003 };
        } };
        const s12 = createSearch({ fetchImpl: fetch12, llm: model, targetGuard: async () => {}, env: { SEARCH_BRAVE_KEY: 'k' }, log: { warn() {}, log() {}, error() {} } });

        for (const url of ['https://www.instagram.com/p/DhKiivujaVU/', 'https://news.example.jp/sonic-boot', 'https://consent.google.com/ml?continue=https://www.google.com/search?q=boot']) {
            searched.length = 0; steps.length = 0;
            const got = await s12.find({ url, profile: 'shoe_release' });
            assert.deepEqual([got.things, got.gaps, got.sources, searched, steps], [[], [POST_GAP], [], [], []], `${url}: a wall is no page, and nothing is guessed from the site's name`);
            assert.ok(got.receipt.steps.some((x) => x.step === 'source' && x.reason === 'unread'), JSON.stringify(got.receipt.steps));
        }
        ok('a post behind a sign-in or a cookie wall is not read: no thing, and the gap says what to add');

        // A short product card is a page: its name and its price, read; nothing searched with sources 0, no sign-in gap.
        searched.length = 0;
        const card = await s12.find({ url: 'https://shop.example.ca/p/trail-boot', sources: 0, profile: 'shoe_release' });
        assert.deepEqual([card.things.map((t) => [t.name, t.facts.map((f) => [f.field, f.value])]), card.gaps.includes(POST_GAP), card.sources.map((x) => x.url)],
            [[['Trail Boot', [['price', { amount: 240, currency: 'CAD' }]]]], false, ['https://shop.example.ca/p/trail-boot']], JSON.stringify([card.things, card.gaps]));
        ok('a product card of a few words is read: "Trail Boot — CAD 240" keeps its name and price');

        // A .ca link that redirects to a shop of no one country: the page is the shop's, its "$30" no Canadian price.
        const moved = await s12.find({ url: 'https://trail.example.ca/go/boot', sources: 0, profile: 'shoe_release' });
        const movedPrice = moved.things[0].facts.find((f) => f.field === 'price');
        assert.deepEqual([moved.sources.map((x) => x.url), movedPrice.value, movedPrice.unknown], [['https://www.trailco.com/p/trail-boot'], { amount: 30, currency: null }, ['currency']], JSON.stringify(moved));
        // Sent again (the kept read answers) and two at once beside the card: each keeps where its own link led.
        const [movedAgain, cardAgain] = await Promise.all([s12.find({ url: 'https://trail.example.ca/go/boot', sources: 0, profile: 'shoe_release' }), s12.find({ url: 'https://shop.example.ca/p/trail-boot', sources: 0, profile: 'shoe_release' })]);
        assert.deepEqual([movedAgain.sources.map((x) => x.url), movedAgain.things[0].facts[0].value, cardAgain.sources.map((x) => x.url), cardAgain.things[0].facts[0].value],
            [['https://www.trailco.com/p/trail-boot'], { amount: 30, currency: null }, ['https://shop.example.ca/p/trail-boot'], { amount: 240, currency: 'CAD' }]);
        // The page names its currency: on a .ca site "All prices in USD. $30" is no Canadian price, and the model's USD row is kept.
        for (const price of ['$30', 'USD 30']) {
            trailPrice = price;
            const usdPage = await s12.find({ url: 'https://shop.example.ca/p/trail-boot-usd', sources: 0, profile: 'shoe_release', official_domains: ['shop.example.ca'] });
            const f = usdPage.things.length ? usdPage.things[0].facts.find((x) => x.field === 'price') : null;
            assert.deepEqual(f && [f.value, f.status, f.unknown], [{ amount: 30, currency: null }, 'reported', ['currency']], `${price}: ${JSON.stringify(usdPage.things)}`);
        }
        trailPrice = '$30';
        // A page found by the search is where its link led too: the .ca address redirects to the US shop, so "$30" is no Canadian price.
        searchMoved = true;
        const searchedMoved = await s12.find({ q: 'Trail Boot', sources: 1, profile: 'shoe_release' });
        searchMoved = false;
        const searchedPrice = searchedMoved.things.length ? searchedMoved.things[0].facts.find((f) => f.field === 'price') : null;
        assert.deepEqual([searchedMoved.sources.map((x) => x.url), searchedPrice && searchedPrice.value, searchedPrice && searchedPrice.unknown],
            [['https://www.trailco.com/p/trail-boot'], { amount: 30, currency: null }, ['currency']], JSON.stringify([searchedMoved.sources, searchedMoved.things]));
        ok('the page\'s address is where the link led, given or searched, and a currency the page names comes before its site\'s country');

        // The search's title and snippet are of the address searched: a catalog's "Trail Boot USD 30" that leads to the maker's
        // page saying only "out of stock" is no price on the maker's page, and the source is titled as that page titles itself.
        searchMoved = 'catalog'; trailPrice = 'USD 30';
        const catalog = await s12.find({ q: 'Trail Boot', sources: 1, profile: 'shoe_release', official_domains: ['trailco.com'] });
        const catalogPrices = catalog.things.flatMap((t) => t.facts.filter((f) => f.field === 'price'));
        assert.deepEqual([catalog.sources.map((x) => [x.url, x.title]), catalogPrices], [[['https://www.trailco.com/p/trail-boot-gone', 'Trailco Trail Boot']], []], JSON.stringify([catalog.sources, catalog.things]));
        // Sent again, and beside the first redirect at once: neither borrows the other's title.
        searchMoved = 'catalog';
        const [catalogAgain] = await Promise.all([s12.find({ q: 'Trail Boot', sources: 1, profile: 'shoe_release', official_domains: ['trailco.com'] })]);
        assert.deepEqual([catalogAgain.sources.map((x) => x.title), catalogAgain.things.flatMap((t) => t.facts.filter((f) => f.field === 'price'))], [['Trailco Trail Boot'], []]);
        searchMoved = false; trailPrice = '$30';
        ok('a searched page that redirects keeps its own title and words: the search\'s "USD 30" is not confirmed by the maker\'s page');

        // Its date is the page's own too (the review of 1fb2bccb): the listing and the maker's page both say November 2024,
        // so the page's "opens December 23" is no December 23 of 2026. A page of this month that says it is, whatever the listing.
        for (const [mode, day, release] of [['store-2024', '2024-11-05T09:00:00Z', []], ['store-2026', '2026-12-01T09:00:00Z', [['2026-12-23', 'reported']]]]) {
            searchMoved = mode;
            const dated = await s12.find({ q: `Trail Boot ${mode}`, sources: 1, profile: 'shoe_release' });
            assert.deepEqual([dated.sources.map((x) => [x.url, x.published]), dated.things.flatMap((t) => t.facts.filter((f) => f.field === 'release').map((f) => [f.value, f.status]))],
                [[[`https://www.trailco.com/p/trail-boot-${mode}`, day]], release], `${mode}: ${JSON.stringify([dated.sources, dated.things])}`);
            const listed = await s12.search('web', { q: `Trail Boot ${mode}`, depth: 'fast', steps: { pages_read: 1 }, text: true });
            assert.deepEqual(listed.results.map((r) => [r.final_url, r.final_published]), [[`https://www.trailco.com/p/trail-boot-${mode}`, day]], `${mode}: ${JSON.stringify(listed.results)}`);
        }
        searchMoved = false;
        ok('a searched page that redirects keeps its own date: a November 2024 page\'s "opens December 23" is no 2026 day');

        // The caller's domains hold for where the link led: an allowed .ca address that redirects to an excluded shop (or out
        // of the included sites) is that shop's page, never a source, never read into the facts or the search's results.
        searchMoved = true;
        for (const limits of [{ exclude_domains: ['trailco.com'] }, { include_domains: ['example.ca'] }]) {
            const fenced = await s12.find({ q: 'Trail Boot', sources: 1, profile: 'shoe_release', ...limits });
            assert.deepEqual([fenced.sources, fenced.things], [[], []], `${JSON.stringify(limits)}: ${JSON.stringify([fenced.sources, fenced.things])}`);
            const listed = await s12.search('web', { q: 'Trail Boot', depth: 'fast', steps: { pages_read: 1 }, text: true, ...limits });
            assert.deepEqual(listed.results.map((r) => r.final_url || r.url), [], `${JSON.stringify(limits)}: ${JSON.stringify(listed.results)}`);
            assert.ok(listed.receipt.steps.some((x) => x.reason === 'redirected_off_domains' && x.left_out === 1), JSON.stringify(listed.receipt));
        }
        const open = await s12.search('web', { q: 'Trail Boot', depth: 'fast', steps: { pages_read: 1 }, text: true, exclude_domains: ['other.example'] });
        assert.deepEqual(open.results.map((r) => [r.url, r.final_url, r.title, r.final_title]), [['https://boots.example.ca/r/trail-boot', 'https://www.trailco.com/p/trail-boot', 'Trail Boot', 'Trail Boot']], 'a redirect to an allowed site stays');
        searchMoved = false;
        ok('exclude_domains and include_domains hold for where a read link led, in /v1/find and /v1/search');

        // A host written with the root's trailing dot is the same site: "www.trailco.com." is trailco.com, excluded when
        // trailco.com is, and included when it is. Where the link led (a redirect), and the address the search found.
        assert.deepEqual(['https://www.trailco.com./p', 'https://shop.trailco.co.uk./p'].map((u) => [siteOf(u), extras.hostOf(u)]), [['trailco.com', 'trailco.com'], ['trailco.co.uk', 'shop.trailco.co.uk']]);
        assert.deepEqual(searchInputOf(exa.searchBody({ url: 'https://www.trailco.com./p/trail-boot', excludeSourceDomain: true }, {}, { similar: true })).exclude, ['trailco.com'], 'excludeSourceDomain of a dotted address');
        for (const mode of ['dot', 'dotted']) {
            searchMoved = mode;
            const fenced = await s12.find({ q: 'Trail Boot', sources: 1, profile: 'shoe_release', exclude_domains: ['trailco.com'] });
            assert.deepEqual([fenced.sources, fenced.things], [[], []], `${mode}: ${JSON.stringify([fenced.sources, fenced.things])}`);
            const listed = await s12.search('web', { q: 'Trail Boot', depth: 'fast', steps: { pages_read: 1 }, text: true, exclude_domains: ['trailco.com'] });
            assert.deepEqual(listed.results.map((r) => [r.url, r.final_url]), [], `${mode}: ${JSON.stringify(listed.results)}`);
            // The redirect goes after its read; the dotted address the search found goes before anything reads it.
            assert.equal((listed.receipt.steps || []).some((x) => x.reason === 'redirected_off_domains' && x.left_out === 1), mode === 'dot', `${mode}: ${JSON.stringify(listed.receipt)}`);
            // Sent again, and two at once: each refuses it again.
            const twice = await Promise.all([1, 2].map(() => s12.search('web', { q: 'Trail Boot', depth: 'fast', steps: { pages_read: 1 }, text: true, exclude_domains: ['trailco.com'] })));
            assert.deepEqual(twice.map((x) => x.results.length), [0, 0], mode);
        }
        searchMoved = 'dotted';
        const included = await s12.search('web', { q: 'Trail Boot', depth: 'fast', steps: { pages_read: 1 }, text: true, include_domains: ['trailco.com'] });
        assert.deepEqual(included.results.map((r) => r.url), ['https://www.trailco.com./p/trail-boot'], JSON.stringify(included.results));
        const includedFind = await s12.find({ q: 'Trail Boot', sources: 1, profile: 'shoe_release', include_domains: ['trailco.com'] });
        assert.deepEqual(includedFind.things.map((t) => t.name), ['Trail Boot'], JSON.stringify([includedFind.sources, includedFind.things]));
        searchMoved = false;
        ok('a host with the root\'s trailing dot is its site: excluded and included as written without it');

        // A shop's page that says "cookies" or "privacy" is no wall: its name and price are read, nothing about signing in.
        const cookies = await s12.find({ url: 'https://bakery.example.ca/p/cookies', sources: 0, profile: 'product' });
        assert.deepEqual([cookies.things.map((t) => [t.name, t.facts.map((f) => [f.field, f.value, f.status])]), cookies.gaps.includes(POST_GAP), cookies.sources.map((x) => x.url)],
            [[['Chocolate Chip Cookies', [['price', { amount: 24, currency: 'CAD' }, 'reported']]]], false, ['https://bakery.example.ca/p/cookies']], JSON.stringify([cookies.things, cookies.gaps]));
        const screen = await s12.find({ url: 'https://shop.example.com/p/privacy-screen', sources: 0, profile: 'product' });
        assert.deepEqual([screen.things.map((t) => t.name), screen.gaps.includes(POST_GAP)], [['Privacy Screen Protector'], false], JSON.stringify([screen.things, screen.gaps]));
        ok('a shop\'s page about cookies or a privacy screen is read, not taken for a wall');

        const words = await s12.find({ url: 'https://www.instagram.com/p/DhKiivujaVU/', q: 'Sonic x Timberland boot', profile: 'shoe_release' });
        assert.deepEqual(words.things.map((t) => t.name), ['Sonic x Timberland 6-Inch Boot'], 'a few words beside it name the thing');
        assert.match(words.gaps[0], /link could not be read/);

        const post = await s12.find({ url: 'https://www.instagram.com/p/DhSonicPost1/', profile: 'shoe_release' });
        assert.deepEqual([post.things.map((t) => t.name), post.receipt.things_dropped], [['Sonic x Timberland 6-Inch Boot'], 2], 'only the thing the post names; the others are left out');
        assert.ok(!post.gaps.includes(POST_GAP));
        ownAddress = true;
        const own = await s12.find({ url: 'https://www.instagram.com/p/DhSonicPost1/', profile: 'shoe_release' });
        ownAddress = false;
        assert.deepEqual([own.things.map((t) => t.name), own.receipt.things_dropped], [['Sonic x Timberland 6-Inch Boot'], 2], 'the link\'s own address, given another boot as its page, does not name that boot');
        const jp = await s12.find({ url: 'https://www.timberland.co.jp/news/sonic-jp', sources: 0, profile: 'shoe_release' });
        assert.deepEqual(jp.things.map((t) => t.name), ['Sonic x Timberland 6-Inch Boot'], 'a page in another script names it by the price it writes whole');
        const [wallAgain, postAgain] = await Promise.all([s12.find({ url: 'https://www.instagram.com/p/DhKiivujaVU/', profile: 'shoe_release' }), s12.find({ url: 'https://www.instagram.com/p/DhSonicPost1/', profile: 'shoe_release' })]);
        assert.deepEqual([wallAgain.things, wallAgain.gaps, postAgain.things.map((t) => t.name)], [[], [POST_GAP], ['Sonic x Timberland 6-Inch Boot']], 'two finds at once keep their own pages');
        ok('a link that names a thing: every thing in the answer is that one');

        // (2) Money keeps its currency: the sign, the code, or the country of the page's own site.
        const prices = post.things[0].facts.filter((f) => f.field === 'price');
        assert.deepEqual(prices.map((f) => [f.value, f.status === 'disputed', f.unknown]), [[{ amount: 240, currency: 'USD' }, false, undefined], [{ amount: 39600, currency: 'JPY' }, false, undefined]], JSON.stringify(prices));
        assert.equal(prices[0].sources.length, 2, 'the page that writes "$240" on a site of no one country is a source of it, not a second currency');
        assert.deepEqual(['https://www.timberland.co.jp/x', 'https://shop.com/en-us/x', 'https://shop.com/x', 'https://www.timberland.co.jp/en-us/x', 'https://shop.com.au/x', 'https://shop.co.uk/x'].map(localCurrency), ['JPY', 'USD', null, null, 'AUD', 'GBP']);
        const one = (value, pages) => agreeOn([{ field: 'price', value, cited: pages.map((_, i) => i + 1) }], { fields: [{ name: 'price', type: 'money', about: '' }], sources: pages.map(([url, text]) => ({ url, title: '', text })) }).facts;
        assert.deepEqual(one('$240', [['https://s1.com/x', 'Boot $240'], ['https://s2.com/x', 'Now $240 only']]).map((f) => [f.value, f.status, f.unknown]), [[{ amount: 240, currency: null }, 'reported', ['currency']]], 'a currency no page tells is said to be unknown');
        assert.deepEqual(one('$240', [['https://shop.ca/x', 'Boot $240'], ['https://shop.de/x', 'Boot $240']]).map((f) => [f.value, f.sources, f.unknown]), [[{ amount: 240, currency: 'CAD' }, [1, 2], undefined]], '"$" on a Canadian site is Canadian; on a German one it says no currency, and joins the price it fits');
        assert.deepEqual(one('$240', [['https://shop.de/x', 'Boot $240']]).map((f) => [f.value, f.unknown]), [[{ amount: 240, currency: null }, ['currency']]]);
        const official = (value, text) => agreeOn([{ field: 'price', value, cited: [1] }], { fields: [{ name: 'price', type: 'money', about: '' }], official: ['shop.ca'], sources: [{ url: 'https://shop.ca/x', title: '', text }] }).facts.map((f) => [f.value, f.status, f.unknown]);
        assert.deepEqual([official('$30', 'All prices in USD. Boot $30'), official('USD 30', 'All prices in USD. Boot $30'), official('30', 'Prices in USD and CAD. Boot 30')],
            [[[{ amount: 30, currency: null }, 'reported', ['currency']]], [[{ amount: 30, currency: null }, 'reported', ['currency']]], [[{ amount: 30, currency: null }, 'reported', ['currency']]]], 'a currency the page names comes before its site\'s country');
        assert.deepEqual(official('$30', 'Prices in CAD. Boot $30'), [[{ amount: 30, currency: 'CAD' }, 'confirmed', undefined]], 'the page and its country agree');
        // A range's end is no price, however its dash is written or its currency placed; the official page confirms none of it.
        assert.deepEqual(['Trail Boot price range: 20 USD — 30 USD', 'Trail Boot price range: 20 USD – 30 USD', 'Trail Boot: 20 € — 30 €', 'Trail Boot: $20 — $30'].map((t) => official(t.includes('€') ? 'EUR 30' : 'USD 30', t)), [[], [], [], []], 'a range written with dashes');
        assert.deepEqual(official('USD 30', 'Trail Boot price range: 20 USD to 30 USD'), [[{ amount: 30, currency: 'USD' }, 'reported', undefined]], 'a range written with words: its end is not whole, so not confirmed');
        assert.deepEqual(official('CAD 240', 'Trail Boot — CAD 240'), [[{ amount: 240, currency: 'CAD' }, 'confirmed', undefined]], 'a dash after words is still a pause');
        assert.deepEqual(one('240', [['https://s1.com/x', 'Boot US$240'], ['https://s2.com/x', 'Boot 240 USD']]).map((f) => [f.value, f.status]), [[{ amount: 240, currency: 'USD' }, 'confirmed']], 'the page\'s currency is answered when the model left it out');
        assert.deepEqual(one('JPY 39600', [['https://www.timberland.co.jp/a', '価格 ¥39,600(税込)'], ['https://www.abc-mart.co.jp/b', '¥39,600']]).map((f) => [f.value, f.status]), [[{ amount: 39600, currency: 'JPY' }, 'confirmed']], '"¥" on Japanese sites is yen');
        const two = agreeOn([{ field: 'price', value: 'USD 240', cited: [1] }, { field: 'price', value: 'USD 250', cited: [2] }], { fields: [{ name: 'price', type: 'money', about: '' }], sources: [{ url: 'https://a.com/x', text: 'US$240' }, { url: 'https://b.com/x', text: 'US$250' }] }).facts;
        assert.deepEqual(two.map((f) => [f.value.amount, f.status, (f.others || []).length]), [[240, 'disputed', 1]], 'two amounts in one currency are still a dispute');
        ok('a price keeps the currency its page tells; two currencies are two facts; one no page tells says so');
    }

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
    // A photo is somebody's own: whoever asks, and however, it goes only to a model that keeps nothing.
    const seen = calls.filter((c) => c.image);
    assert.ok(seen.length && seen.every((c) => c.ctx.private === true && c.ctx.presetPolicy.data_policy === 'private'), 'the photo itself, though nothing asked for private');
    ok('what it is for and that it is private reach every reader, engine and model; what is left out is said');

    // The search inside a find (the review of 4c09aec7): its ranking step has a hard limit and the caller's privacy, as every
    // model step has; and a step it stopped waiting for is charged what it did cost once it ends, also after the answer.
    {
        const CH = Symbol('charge');
        const priced = (x, usd) => Object.defineProperty(x, CH, { value: usd });
        const near = (a, b, why) => assert.ok(Math.abs(a - b) < 1e-9, `${why}: ${a} is not ${b}`);
        const prepare = async (kind, b) => ({ candidates: [{ a: { id: 'fake', class: 'independent_index' }, ceilingNano: 1000000n }], b });
        const execute = async (sub) => priced({ results: Array.from({ length: 6 }, (_, i) => ({ title: `Sonic Timberland boot ${i}`, url: `https://shop${i}.com/sonic`, snippet: 'Sonic Timberland boot release' })), receipt: { engine: 'fake' } }, 0.0001);
        const seen = [];
        const model = {
            call: async (req) => { seen.push(['call', req.maxCostUsd, req.ctx]); return { json: { queries: ['sonic boot raffle'] }, model: 'fake', cost_usd: 0.0001 }; },
            embed: async (texts, opts = {}) => { seen.push(['embed', opts.maxCostUsd, opts.ctx]); return { vectors: texts.map((_, i) => [1, i]), model: 'fake/embed', cost_usd: 0.00001 }; },
        };
        const m = createMulti({ prepare, execute, llm: model, CHARGE: CH, usdOf: (n) => Number(n) / 1e9, log: { warn() {} } });
        const body = { q: 'Sonic Timberland boot', depth: 'standard', steps: { pages_read: 0, rewrites: 1, second_round: 0 }, private: true, purpose: 'product_match' };
        const out = await m.executeMulti(await m.prepareMulti('web', body));
        assert.ok(out.receipt.steps.some((x) => x.step === 'rerank' && x.status === 'ok'), JSON.stringify(out.receipt.steps));
        assert.deepEqual(seen.map((x) => x[0]).sort(), ['call', 'embed']);
        for (const [what, most, ctx] of seen) {
            assert.ok(most > 0 && most <= 0.003, `${what}: a hard limit (${most})`);
            assert.ok(ctx && ctx.private === true && ctx.presetPolicy && ctx.presetPolicy.data_policy === 'private' && ctx.purpose === 'product_match', `${what}: ${JSON.stringify(ctx)}`);
        }
        assert.ok(seen.find((x) => x[0] === 'embed')[1] <= 0.0005, 'the ranking may cost no more than its step');

        // Stopped while a model step runs: the step's limit is booked, and what it did cost (nothing, when it was refused) once
        // it ends. A line that broke with no count on its error settles nothing: nobody can say it was free.
        for (const [ending, cost] of [[(done) => done({ json: { queries: [] }, model: 'fake', cost_usd: 0.0007 }), 0.0007], [(_, fail) => fail(Object.assign(new Error('refused'), { code: 'provider.refused', cost_usd: 0 })), 0],
            [(_, fail) => fail(Object.assign(new Error('the line broke'), { code: 'provider.unreachable' })), null]]) {
            let done = null, fail = null;
            const ac = new AbortController();
            const slow = { call: () => { ac.abort('stopped'); return new Promise((a, b) => { done = a; fail = b; }); } };
            const ms = createMulti({ prepare, execute, llm: slow, CHARGE: CH, usdOf: (n) => Number(n) / 1e9, log: { warn() {} } });
            const stopped = await ms.executeMulti(await ms.prepareMulti('web', { q: 'Sonic Timberland boot', depth: 'standard', steps: { pages_read: 0, rewrites: 1, second_round: 0 } }), Infinity, { signal: ac.signal });
            const step = stopped.receipt.steps.find((x) => x.step === 'variants');
            assert.equal(stopped.receipt.stopped, 'stopped');
            assert.deepEqual([step.unresolved, step.cost_usd], [true, 0.003], 'booked at its limit while it runs');
            near(stopped[CH], 0.003, 'the answer is charged the limit until the step ends');
            assert.ok(stopped[LATE] instanceof Promise, 'and says that work is still running');
            ending(done, fail);
            await stopped[LATE];
            near(stopped[CH], cost == null ? 0.003 : cost, 'then what it did cost');
            assert.deepEqual([step.unresolved, step.cost_usd], cost == null ? [true, 0.003] : [undefined, cost]);
        }
    }
    ok('the search inside a find: every model and ranking step capped and private as asked; one it stopped waiting for is settled when it ends');

    // …and a find whose search gave up on a read settles with it: its own charge follows the search's.
    {
        const CH = Symbol('charge');
        let finish = null, booked = 0.001;
        const searchLater = async () => {
            const late = createLate();
            late.track(new Promise((ok) => { finish = ok; }), () => { booked = 0.0002; });
            return seal({ results: [{ url: 'https://shop.example/sonic', title: 'Sonic boot', text: 'Sonic Timberland boot, 150 pairs.' }] }, CH, () => booked, late);
        };
        const fakeLlm = { call: async (req) => ({ json: req.schemaName === 'find_plan' ? { queries: ['sonic boot'] } : { things: [] }, model: 'fake', cost_usd: 0.001 }) };
        const f = createFind({ prepare: async () => ({ ceilingNano: 1000000n }), search: searchLater, contents: async () => ({}), llm: fakeLlm, CHARGE: CH, usdOf: (n) => Number(n) / 1e9, log: { warn() {} } });
        const got = await f.executeFind(await f.prepareFind({ q: 'Sonic Timberland boot', profile: 'shoe_release' }));
        const nearly = (a, b, why) => assert.ok(Math.abs(a - b) < 1e-9, `${why}: ${a} is not ${b}`);
        nearly(got[CH], 0.001 + 0.001 + 0.001, 'two model steps and the search, as booked');
        assert.ok(got[LATE] instanceof Promise && got.receipt.steps.find((x) => x.step === 'search').unresolved === true);
        finish();
        await got[LATE];
        nearly(got[CH], 0.001 + 0.001 + 0.0002, 'the search\'s late read settled, and the find with it');
    }
    ok('a find settles when the work its search gave up on ends');

    // One attempt's line broke before its count and the next one answered (the review of 99f45aa7): $0.00035 in all, $0.00020
    // of it confirmed by nobody. Both numbers stay, on the step, on the search and on the find around it, whether the step
    // answers in time, or ends well or badly after the search stopped waiting for it.
    {
        const CH = Symbol('charge');
        const usdOf = (n) => Number(n) / 1e9, log = { warn() {} };
        const priced = (x, usd) => Object.defineProperty(x, CH, { value: usd });
        const both = (x, why) => assert.deepEqual([x && x.cost_usd, x && x.unresolved_usd, x && x.unresolved], [0.00035, 0.0002, true], `${why}: ${JSON.stringify(x)}`);
        const part = { cost_usd: 0.00035, unresolved_usd: 0.0002 };
        const prepare = async (kind, b) => ({ candidates: [{ a: { id: 'fake', label: 'Fake' }, provider: 'fake', ceilingNano: 0n, chargeNano: 0n, own: false }], b, kind });
        const execute = async () => priced({ results: [1, 2, 3, 4, 5].map((n) => ({ url: `https://s${n}.example/boot`, title: `Sonic Timberland boot ${n}`, snippet: 'A boot.' })) }, 0);
        const body = { q: 'Sonic Timberland boot', depth: 'standard', steps: { pages_read: 0, rewrites: 1, second_round: 0 } };
        const searchWith = (llm, signal) => async () => {
            const m = createMulti({ prepare, execute, llm, CHARGE: CH, usdOf, log });
            return m.executeMulti(await m.prepareMulti('web', body), Infinity, signal ? { signal } : {});
        };
        const findWith = async (search, signal) => {
            const llm = { call: async (req) => ({ json: req.schemaName === 'find_plan' ? { queries: ['sonic boot'] } : { things: [] }, model: 'fake', cost_usd: 0 }) };
            const f = createFind({ prepare: async () => ({ ceilingNano: 1000000n }), search, contents: async () => priced({ results: [] }, 0), llm, CHARGE: CH, usdOf, log });
            return f.executeFind(await f.prepareFind({ q: 'Sonic Timberland boot', profile: 'shoe_release' }), Infinity, signal ? { signal } : {});
        };
        // a receipt as the caller gets it: the total, the open part, and whether that may still go down
        const sent = (x) => { const r = JSON.parse(JSON.stringify(x)).receipt; return [r.cost_usd, r.unresolved_usd, r.provisional]; };
        const quiet = { call: async () => ({ json: { queries: [] }, model: 'fake', cost_usd: 0 }) };

        const ranks = { ...quiet, embed: async (texts) => ({ vectors: texts.map(() => [1, 0]), model: 'fake', ...part }) };
        const ranked = await searchWith(ranks)();
        both(ranked.receipt.steps.find((x) => x.step === 'rerank'), 'the ranking');
        assert.deepEqual([ranked.receipt.cost_usd, ranked.receipt.unresolved_usd, openOf(ranked)], [0.00035, 0.0002, 0.0002], 'the search');
        const found = await findWith(searchWith(ranks));
        both(found.receipt.steps.find((x) => x.step === 'search'), 'the search inside a find');
        assert.deepEqual([found.receipt.cost_usd, found.receipt.unresolved_usd, openOf(found)], [0.00035, 0.0002, 0.0002], 'the find');
        assert.deepEqual([sent(ranked), sent(found)], [[0.00035, 0.0002, undefined], [0.00035, 0.0002, undefined]], 'nothing runs on: the receipts are final');

        for (const [why, ending] of [['a late success', (ok_) => ok_({ json: { queries: [] }, model: 'fake', ...part })],
            ['a late failure', (_, fail) => fail(Object.assign(new Error('refused'), { code: 'provider.refused', ...part }))]]) {
            let ok_ = null, fail = null, search = null;
            const ac = new AbortController();
            const slow = { call: () => { ac.abort('stopped'); return new Promise((a, b) => { ok_ = a; fail = b; }); } };
            const got = await findWith(async () => { search = await searchWith(slow, ac.signal)(); return search; });
            assert.ok(got[LATE] instanceof Promise && openOf(got) === 0.003 && got[CH] === 0.003, `${why}: its limit is booked, all of it open, while it runs`);
            assert.deepEqual([sent(got), sent(search)], [[0.003, 0.003, true], [0.003, 0.003, true]], `${why}: the receipts that go out say they are not final`);
            ending(ok_, fail);
            await got[LATE];
            both(search.receipt.steps.find((x) => x.step === 'variants'), `${why}: the step`);
            both(got.receipt.steps.find((x) => x.step === 'search'), `${why}: the search inside a find`);
            assert.deepEqual([got[CH], openOf(got)], [0.00035, 0.0002], `${why}: the find`);
            assert.deepEqual([sent(got), sent(search)], [[0.00035, 0.0002, undefined], [0.00035, 0.0002, undefined]], `${why}: and the receipts say what it did cost`);

            // the same when the caller leaves after the search: the find throws, and its charge follows the search's
            const left = new AbortController(), ac2 = new AbortController();
            const slow2 = { call: () => { ac2.abort('stopped'); return new Promise((a, b) => { ok_ = a; fail = b; }); } };
            const gone = await findWith(async () => { const x = await searchWith(slow2, ac2.signal)(); x.results = [{ url: 'https://s9.example/boot', title: 'Sonic Timberland boot', snippet: 'A boot.' }]; left.abort('gone'); return x; }, left.signal).then(() => null, (e) => e);
            assert.deepEqual([gone && gone.code, gone[CH], openOf(gone)], ['search.cancelled', 0.003, 0.003], `${why}, the caller gone: the limit is booked`);
            ending(ok_, fail);
            await gone[LATE];
            assert.deepEqual([gone[CH], openOf(gone)], [0.00035, 0.0002], `${why}, the caller gone: charged what it did cost`);
        }
    }
    ok('what a broken line may have cost stays marked as unconfirmed, in time, late, and through a find');

    // A search answered from memory is the account's own: its results and the pages read for it never answer another one.
    asked.length = 0;
    const kept = [];
    for (const subject of ['alice', 'alice', 'bob']) kept.push(Boolean((await s.search('web', { q: 'Sonic Timberland raffle', depth: 'fast' }, { subject })).receipt.cache));
    assert.deepEqual(kept, [false, true, false], 'from memory for alice again, never for bob');
    assert.equal(asked.filter((q) => q === 'Sonic Timberland raffle').length, 2, JSON.stringify(asked));
    ok('a kept search never crosses accounts');

    // free_only holds for the link itself too, not only for the search (the review of a70f80f1)
    {
        let paidAsks = 0;
        const both = createSearch({ llm, targetGuard: async () => {}, env: { SEARCH_JINA_KEY: 'k' }, log: { warn() {}, log() {}, error() {} }, fetchImpl: async (url, init) => {
            if (new URL(url).hostname === 'r.jina.ai') { paidAsks++; throw Object.assign(new Error('took too long'), { name: 'TimeoutError' }); }
            return fetchImpl(url, init);
        } });
        const ask = { url: 'https://nobody.example/not-there', q: 'Sonic Timberland boot', sources: 0 };
        const free = await both.find({ ...ask, free_only: true });
        const read = free.receipt.steps.find((x) => x.step === 'read');
        assert.deepEqual([paidAsks, read.cost_usd || 0, read.unresolved_usd || 0], [0, 0, 0], JSON.stringify(free.receipt.steps));
        await both.find(ask);
        assert.ok(paidAsks > 0, 'without it, the paid reader is asked for a page the free one cannot open');
    }
    ok('free_only: the link itself is only read by a free reader');

    // A find has a time limit under the proxy's wait (12-23, the review of the api.openvibe.exchange route: nginx gives up on
    // /v1/find after 180 s, the MCP tool after less, and a find with none went on, so its caller got a 504 and was charged for
    // the answer it never got). DeepSeek, the steps' first choice, may take 90 s a try. A moved clock, the timer fired by hand.
    {
        assert.ok(FIND_TIME_MS > 0 && FIND_TIME_MS + 10000 <= 180000, 'the limit leaves room under nginx\'s 180 s');
        const CH = Symbol('charge');
        let t = 1e9, timer = null;
        const after = (ms, fn) => { const me = { at: t + ms, fn }; timer = me; return () => { if (timer === me) timer = null; }; };
        const move = (ms) => { t += ms; if (timer && t >= timer.at) { const { fn } = timer; timer = null; fn(); } };
        const page = { url: 'https://shop.example/sonic', title: 'Sonic boot', text: 'Sonic Timberland boot, 150 pairs.' };
        const findWith = async (llm, search, signal) => {
            const f = createFind({ prepare: async () => ({ ceilingNano: 1000000n }), search, contents: async () => ({}), llm, now: () => t, after, CHARGE: CH, usdOf: (n) => Number(n) / 1e9, log: { warn() {} } });
            return f.executeFind(await f.prepareFind({ q: 'Sonic Timberland boot', profile: 'shoe_release' }), Infinity, signal ? { signal } : {});
        };
        const searched = [];
        const search = async (kind, body, ctx) => { searched.push(ctx.signal); move(20000); return Object.defineProperty({ results: [page] }, CH, { value: 0.001 }); };
        const nearly = (a, b, why) => assert.ok(Math.abs(a - b) < 1e-9, `${why}: ${a} is not ${b}`);
        const slowFacts = (planMs) => ({ call: (req) => {
            if (req.schemaName === 'find_plan') { move(planMs); return Promise.resolve({ json: { queries: ['sonic boot'] }, model: 'fake', cost_usd: 0.001 }); }
            // the facts: an upstream that has not answered when the limit comes, and tells what the try cost when it is stopped
            return new Promise((_, no) => {
                if (req.signal) req.signal.addEventListener('abort', () => no(Object.assign(new Error('stopped'), { name: 'AbortError', cost_usd: 0.0004 })), { once: true });
                move(60000);
            });
        } });

        // The model is still writing the facts at the limit: it is stopped, and the caller gets what was found, at what ran.
        const t0 = t;
        const got = await findWith(slowFacts(90000), search);
        const facts = got.receipt.steps.find((x) => x.step === 'facts');
        assert.deepEqual([facts.status, facts.reason, facts.cost_usd], ['error', 'time', 0.0004], JSON.stringify(got.receipt.steps));
        assert.ok(got.gaps.some((g) => /ran out of time/.test(g)), JSON.stringify(got.gaps));
        assert.deepEqual(got.sources.map((x) => x.url), [page.url], 'what it found by then');
        assert.ok(t - t0 <= FIND_TIME_MS + 30000 && got.receipt.time_ms === t - t0, `answered at ${t - t0} ms`);
        nearly(got[CH], 0.001 + 0.001 + 0.0004, 'the plan, the search and the stopped try');
        assert.equal(timer, null, 'the timer is gone');

        // The plan alone outlasts the limit: nothing starts after it, not the search, not the facts.
        searched.length = 0;
        const late = await findWith(slowFacts(FIND_TIME_MS + 10000), search);
        assert.deepEqual([searched.length, late.receipt.steps.map((x) => `${x.step}:${x.reason || x.status}`)], [0, ['plan:ok', 'search:time']], JSON.stringify(late.receipt.steps));
        assert.ok(late.gaps.some((g) => /ran out of time/.test(g)));
        nearly(late[CH], 0.001, 'only the plan ran');

        // A quick find is not touched: the limit's timer goes when it answers, and the search is told the caller's stop and the limit's.
        searched.length = 0;
        const quick = { call: async (req) => ({ json: req.schemaName === 'find_plan' ? { queries: ['sonic boot'] } : { things: [] }, model: 'fake', cost_usd: 0.001 }) };
        const fast = await findWith(quick, search);
        assert.ok(!fast.gaps.some((g) => /ran out of time/.test(g)) && fast.receipt.steps.every((x) => x.reason !== 'time') && timer === null, JSON.stringify(fast));
        assert.ok(searched[0] && searched[0].aborted === false);
        move(FIND_TIME_MS * 2);
        assert.equal(searched[0].aborted, false, 'a finished find stops nothing later');

        // The caller leaving is still the caller leaving (499), not a time out.
        const gone = new AbortController();
        const left = await findWith({ call: (req) => { if (req.schemaName === 'find_plan') gone.abort('gone'); return quick.call(req); } }, search, gone.signal).then(() => null, (e) => e);
        assert.equal(left && left.code, 'search.cancelled');
        assert.equal(timer, null);

        // A photo by address whose host does not answer (12-25, the review: its fetch was told only the caller's signal, so the
        // limit never stopped it and the caller waited for nginx's 504). The host may hear the stop, or not, or hang in the body.
        const stopped = () => Object.assign(new Error('aborted'), { name: 'AbortError' });
        const hangs = {
            'a host that hears the stop': (seen) => (u, init) => new Promise((_, no) => {
                seen.push(init.signal);
                if (init.signal) init.signal.addEventListener('abort', () => no(stopped()), { once: true });
                move(FIND_TIME_MS + 1000);
            }),
            'a host that never answers': (seen) => (u, init) => { seen.push(init.signal); move(FIND_TIME_MS + 1000); return new Promise(() => {}); },
            'a body that never ends': (seen) => async (u, init) => {
                seen.push(init.signal);
                return { status: 200, ok: true, headers: new Headers({ 'content-type': 'image/png' }), arrayBuffer: () => { move(FIND_TIME_MS + 1000); return new Promise(() => {}); } };
            },
        };
        const findPhoto = async (fetchImpl, body, signal) => {
            const asked = [], read = [];
            const llm = { call: async (req) => { asked.push(req.schemaName); return quick.call(req); } };
            const f = createFind({ prepare: async () => ({ ceilingNano: 1000000n }), search, contents: async (b) => { read.push(b); return {}; }, llm, fetchImpl, targetGuard: async (u) => u, now: () => t, after, CHARGE: CH, usdOf: (n) => Number(n) / 1e9, log: { warn() {} } });
            const out = await f.executeFind(await f.prepareFind(body), Infinity, signal ? { signal } : {});
            return { out, asked, read };
        };
        for (const [what, make] of Object.entries(hangs)) {
            const seen = [], caller = new AbortController();
            searched.length = 0;
            const p0 = t;
            const { out, asked, read } = await findPhoto(make(seen), { url: 'https://shop.example/sonic', image: { url: 'https://slow.example/boot.jpg' }, q: 'Sonic boot', profile: 'shoe_release' }, caller.signal);
            assert.deepEqual(out.receipt.steps.map((x) => `${x.step}:${x.reason || x.status}`), ['photo:time', 'read:time', 'plan:time', 'search:time'], `${what}: ${JSON.stringify(out.receipt.steps)}`);
            assert.ok(out.gaps.some((g) => /photo's address did not answer in time/.test(g)) && out.gaps.some((g) => /ran out of time/.test(g)), `${what}: ${JSON.stringify(out.gaps)}`);
            assert.ok(!out.gaps.some((g) => /no model that keeps nothing/.test(g)), `${what}: no model was asked`);
            assert.deepEqual([asked, read.length, searched.length], [[], 0, 0], `${what}: nothing starts after the limit`);
            assert.ok(seen[0] && seen[0] !== caller.signal && seen[0].aborted === true && caller.signal.aborted === false, `${what}: the fetch is told the limit's stop, the caller is not stopped`);
            assert.ok(t - p0 <= FIND_TIME_MS + 30000, `${what}: answered at ${t - p0} ms`);
            nearly(out[CH], 0, `${what}: nothing ran, nothing is charged`);
            assert.equal(timer, null, `${what}: the timer is gone`);
        }
        // The caller leaving while the photo loads is still the caller leaving, not a time out; a photo that comes is looked at.
        {
            const gone2 = new AbortController();
            const err = await findPhoto((u, init) => new Promise((_, no) => { init.signal.addEventListener('abort', () => no(stopped()), { once: true }); gone2.abort('gone'); }),
                { image: { url: 'https://slow.example/boot.jpg' }, profile: 'shoe_release' }, gone2.signal).then(() => null, (e) => e);
            assert.ok(err && err.name === 'AbortError', String(err));
            assert.equal(timer, null);
            const sharp = require('sharp');
            const jpg = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#888' } }).jpeg().toBuffer();
            const { out, asked } = await findPhoto(async () => new Response(jpg, { status: 200, headers: { 'content-type': 'image/jpeg' } }), { image: { url: 'https://quick.example/boot.jpg' }, profile: 'shoe_release' });
            assert.ok(asked[0] === 'find_look' && out.receipt.steps.every((x) => x.reason !== 'time') && !out.gaps.some((g) => /in time/.test(g)), JSON.stringify(out.receipt.steps));
        }
    }
    ok('a find answers within its time limit with what it found, charged for what ran, and nothing starts after it');

    // ── Over HTTP, on an Exchange key ──
    const h = await boot({ env: { SEARCH_BRAVE_KEY: 'k' }, searchFetch: fetchImpl });
    try {
        const keys = createKeys({ db: h.db });
        const rich = await keys.create('alice', { name: 'find', monthly_cap_usd: 5, allowed_models: [] }), poor = await keys.create('alice', { name: 'almost spent', monthly_cap_usd: 0.01, allowed_models: [] });
        const call = async (key, path, body) => {
            const r = await fetch(h.base + path, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${key.secret}`, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
            return [r.status, await r.json()];
        };
        // Over the route too: an app's project and a service each keep their own, never one another's.
        const project = (id) => ({ secret: token('app', ['ai.app.run'], { sub: `app:app_${id}`, actorType: 'app', ns: [`prj_${id}`, `app.prj_${id}.*`], extra: { project_id: `prj_${id}`, env: 'production' } }) });
        const a = project('01JQ8Z3K4M5N6P7Q8R9S0T1V2W'), b = project('01JQ8Z3K4M5N6P7Q8R9S0T1V2X');
        const [one, two] = ['one', 'two'].map((slug) => ({ secret: token(slug, ['ai.run.create']) }));
        await call(rich, '/v1/search', { q: 'warming up', depth: 'fast' });   // an engine that fails here is left out of the searches after it
        const memory = [];
        for (const who of [a, a, b, one, one, two]) {
            const [code, out] = await call(who, '/v1/search', { q: 'Sonic Timberland lottery', depth: 'fast' });
            assert.equal(code, 200, JSON.stringify(out));
            memory.push(Boolean(out.receipt.cache));
        }
        assert.deepEqual(memory, [false, true, false, false, true, false], 'from memory only for whoever searched it');
        const [status, listed] = await call(rich, '/v1/find/profiles');
        assert.deepEqual([status, listed.data.map((p) => p.id)], [200, Object.keys(PROFILES)]);
        assert.equal((await call(rich, '/v1/find', { q: 'x', depht: 'fast' }))[0], 422);
        assert.equal((await call(poor, '/v1/find', { q: 'Sonic Timberland boot' }))[0], 429, 'a key that can\'t pay for the facts starts nothing');
        const [found, body] = await call(rich, '/v1/find', { q: 'Sonic Timberland boot', profile: 'shoe_release' });
        assert.equal(found, 200, JSON.stringify(body));
        assert.ok(Array.isArray(body.things) && body.sources.length >= 3 && body.receipt.engine === 'find', JSON.stringify(body.receipt));
    } finally { await h.stop(); }
    ok('an Exchange key reaches it, and is refused before it starts when it can\'t pay');

    finished = true;
    console.log(`search-find: ${pass} passed`);
})().catch((e) => { console.error(e); process.exit(1); });
