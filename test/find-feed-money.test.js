'use strict';
// Find feeds: a money field holds several prices, one per currency (12-31). A shop in yen and one in dollars are two
// prices of one thing, never a change from one to the other; each currency changes on its own; a page that gives only
// one currency leaves the other as it was; an amount without an ISO 4217 code ("$") is left out; two amounts in one
// currency on one page say nothing for that currency; a money field is never a key. Over a migrated test database, a
// fake search that answers each page's typed facts, and a fake webhook sender that keeps what it is given.
const assert = require('node:assert/strict');
const { testDb } = require('./db');
const { CHARGE } = require('../server/search');
const { createMonitors } = require('../server/search/monitors');
const { createFindFeeds, feedOf, factsOf, schemaOf } = require('../server/search/find-feeds');
const { moneyOf } = require('../server/search/find-amounts');

const OWNER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const silent = { warn() {}, log() {}, error() {} };
const FEED = { name: 'Boot prices', subject: 'Sonic x Timberland 6-Inch Boot', fields: { model: { type: 'text' }, price: { type: 'money', description: 'The price now' } }, key: ['model'], every: '1d' };
const page = (url, price) => ({ url, title: url, summary: { model: 'Sonic x Timberland 6-Inch Boot', price } });

(async () => {
    let pass = 0;
    const ok = (m) => { pass++; console.log(`  ✓ ${m}`); };

    const feed = feedOf(FEED);
    assert.throws(() => feedOf({ ...FEED, key: ['price'] }), /key must be 1–3 of the fields \(not yes_no or money\)/);
    assert.deepEqual(schemaOf(feed).properties.price.type, ['array', 'null'], 'search is asked for a list of prices');
    assert.deepEqual(schemaOf(feed).properties.price.items.required, ['amount', 'currency']);
    const many = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`price_${i}`, { type: 'money', description: 'x'.repeat(160) }]));
    assert.throws(() => feedOf({ fields: { model: { type: 'text' }, ...many }, key: 'model' }), /too long for one search/, 'a feed search v2 would refuse is refused when it is made');
    assert.deepEqual(factsOf(feed, { model: 'Boot', price: [{ amount: '39,600', currency: 'jpy' }, { amount: 260, currency: 'USD' }, { amount: 30, currency: '$' }, { amount: 240 }, { amount: 1, currency: 'EUR' }, { amount: 2, currency: 'EUR' }, { amount: -5, currency: 'GBP' }] }).price,
        [{ amount: 39600, currency: 'JPY' }, { amount: 260, currency: 'USD' }], 'one price per currency, with its ISO code; "$", none, two in one currency and below 0 are left out');
    assert.deepEqual(factsOf(feed, { model: 'Boot', price: { amount: 260, currency: 'USD' } }).price, [{ amount: 260, currency: 'USD' }], 'one price alone is a list of one');
    assert.equal(factsOf(feed, { model: 'Boot', price: [{ amount: 30, currency: '$' }] }).price, undefined, 'no price with a currency is no price');
    // An amount written as text is read as Find's own answer reads it: the currency settles the separator. "1.299" in euros
    // is 1299 (it was 1.299, and the next run's 1299 a change of a price that never moved); in dollars it stays 1.299.
    assert.deepEqual(factsOf(feed, { model: 'Boot', price: [{ amount: '1.299', currency: 'EUR' }, { amount: '1.299', currency: 'USD' }, { amount: '39.600', currency: 'VND' }] }).price,
        [{ amount: 1299, currency: 'EUR' }, { amount: 1.299, currency: 'USD' }, { amount: 39600, currency: 'VND' }], 'the currency says what the dot means');
    // A first group of 0 is never thousands: "0.500" euros is half a euro (it was read as 500, and the next run's 0.5 a
    // change of a price that never moved), as Find's own answer reads it.
    assert.deepEqual(factsOf(feed, { model: 'Boot', price: [{ amount: '0.500', currency: 'EUR' }, { amount: '+0.990', currency: 'PLN' }] }).price,
        [{ amount: 0.5, currency: 'EUR' }, { amount: 0.99, currency: 'PLN' }], '"0.500" euros is 0.5, never 500');
    for (const [text, currency] of [['0.500', 'EUR'], ['1.299', 'EUR'], ['000.999', 'EUR'], ['1.299', 'USD'], ['0.500', 'VND']]) {
        assert.equal(factsOf(feed, { model: 'Boot', price: [{ amount: text, currency }] }).price[0].amount, moneyOf(`${text} ${currency}`).amount, `${text} ${currency} as Find reads it`);
    }
    ok('a money field is a list of prices, one per currency; it is never a key');

    const dbh = await testDb();
    let pages = [];
    const search = { search: async () => Object.defineProperty({ results: pages }, CHARGE, { value: 0 }) };
    const told = [];
    const webhooks = { emit: async () => {}, findFeed: async (x) => { told.push(JSON.parse(JSON.stringify(x))); return 1; } };
    let clock = Date.parse('2027-01-01T09:00:00Z');
    const monitors = createMonitors({ db: dbh.db, search, webhooks, now: () => clock, log: silent, CHARGE, feeds: true });
    const feeds = createFindFeeds({ db: dbh.db, monitors });
    const run = async (id) => { clock += 86400000; const r = await feeds.runNow(OWNER, id); assert.equal(r.status, 'ok', JSON.stringify(r)); return r.feed; };
    try {
        const f = await feeds.create(OWNER, FEED);
        const priceOf = async () => (await feeds.things(OWNER, f.id)).data[0].facts.price;

        // Run 1: a Japanese shop in yen, an American one in dollars: one thing with both prices, no dispute, no change.
        pages = [page('https://timberland.co.jp/boot', [{ amount: 39600, currency: 'JPY' }]), page('https://kicks.example/boot', [{ amount: 260, currency: 'USD' }])];
        assert.deepEqual(await run(f.id), { new: 1, changed: 0, ending: 0 });
        assert.deepEqual(await priceOf(), [{ amount: 39600, currency: 'JPY' }, { amount: 260, currency: 'USD' }], 'both prices are kept');
        assert.deepEqual(told.pop().thing.facts.price, [{ amount: 39600, currency: 'JPY' }, { amount: 260, currency: 'USD' }], 'the new event carries both');

        // Run 2: only the dollar shop answers, and the same: nothing changed, the yen price stays.
        pages = [page('https://kicks.example/boot', [{ amount: 260, currency: 'USD' }])];
        assert.deepEqual(await run(f.id), { new: 0, changed: 0, ending: 0 });
        assert.deepEqual(await priceOf(), [{ amount: 39600, currency: 'JPY' }, { amount: 260, currency: 'USD' }], 'a currency no page gives is never a change');

        // Run 3: two dollar pages disagree, one still says 260: no flapping.
        pages = [page('https://deals.example/boot', [{ amount: 199, currency: 'USD' }]), page('https://kicks.example/boot', [{ amount: 260, currency: 'USD' }])];
        assert.deepEqual(await run(f.id), { new: 0, changed: 0, ending: 0 }, 'a price still given stays');

        // Run 4: the yen price drops and a euro shop appears: one change, from and to, and the dollar price as it was.
        pages = [page('https://timberland.co.jp/boot', [{ amount: 35640, currency: 'JPY' }]), page('https://boots.example/de', [{ amount: 249, currency: 'EUR' }])];
        assert.deepEqual(await run(f.id), { new: 0, changed: 1, ending: 0 });
        const want = [{ amount: 249, currency: 'EUR' }, { amount: 35640, currency: 'JPY' }, { amount: 260, currency: 'USD' }];
        assert.deepEqual(await priceOf(), want);
        const ev = (await feeds.events(OWNER, f.id, { type: 'changed' })).data[0];
        assert.deepEqual(ev.changes, { price: { from: [{ amount: 39600, currency: 'JPY' }, { amount: 260, currency: 'USD' }], to: want } });
        assert.equal(ev.source, 'https://timberland.co.jp/boot', 'the page that changed it');
        const sent = told.pop();
        assert.deepEqual([sent.event.type, sent.thing.version, sent.thing.facts.price, sent.event.changes], ['changed', 2, want, ev.changes], 'the webhook carries the same');

        // Run 5 and 6: a German shop writes the euro price as text ("1.249", one thousand two hundred and forty-nine), then
        // as a number: one change, to 1249, and then none.
        pages = [page('https://boots.example/de', [{ amount: '1.249', currency: 'EUR' }])];
        assert.deepEqual(await run(f.id), { new: 0, changed: 1, ending: 0 });
        assert.deepEqual((await priceOf())[0], { amount: 1249, currency: 'EUR' }, '"1.249" euros is 1249');
        pages = [page('https://boots.example/de', [{ amount: 1249, currency: 'EUR' }])];
        assert.deepEqual(await run(f.id), { new: 0, changed: 0, ending: 0 }, 'the same price written as a number is no change');
        ok('one money field keeps a price per currency across runs, and each currency changes on its own');
    } finally { monitors.stop(); await dbh.close(); }
    console.log(`find feed money: ${pass} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
