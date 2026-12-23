'use strict';
// What one page says of one value (server/search/find-agree.js), as a table: whole (it may confirm it), part (it is a source,
// and confirms nothing) or none (it is not on the page). The first six rows are the reviewer's own of 12-21; a case somebody
// finds later is one more row.
const assert = require('node:assert/strict');
const { read, same, support, agreeOn } = require('../server/search/find-agree');
const { amountsIn } = require('../server/search/find-amounts');

const T10 = '2026-12-21T10:00+09:00';
const CASES = [
    // the reviewer's
    ['date', T10, 'Dec 21, 2026 deadline. Dec 22 at 10:00 JST.', 'part'],
    ['date', '2026-12-21T10:00Z', 'Release timestamp: 2026-12-21T10:00Z.', 'whole'],
    ['number', '30', 'There are 30k reviews.', 'none'],
    ['money', 'USD 30', 'It costs USD 30k retail.', 'none'],
    ['code', 'QX200', 'SKU: QX200+.', 'none'],
    ['code', 'QX200+', 'SKU: QX200.', 'none'],

    // numbers: how large, and how they are written
    ['number', '30000', 'There are 30k reviews.', 'whole'], ['number', '1500000', '1.5 million sold', 'whole'], ['number', '1.5', '1.5 million sold', 'none'],
    ['number', '39600', '3万9600足', 'whole'], ['number', '9600', '3万9600足', 'none'], ['number', '30', '30万足', 'none'], ['number', '300000', '30万足', 'whole'], ['number', '150', '限定150足', 'whole'],
    ['number', '30', '30.5 pairs', 'none'], ['number', '30.5', '30.50 average', 'whole'], ['number', '30', '30,000 pairs', 'none'], ['number', '30', '30½ pairs', 'part'], ['number', '301', '30½ pairs', 'none'],
    ['number', '150', '150² pairs', 'whole'], ['number', '1502', '150² pairs', 'none'], ['number', '130', '①30 pairs', 'none'],
    ['number', '1150', '1,150 pairs', 'whole'], ['number', '1150', '1.150 pairs', 'part'], ['number', '150', '1 150 pairs', 'part'], ['number', '1150', '1 150 pairs', 'part'], ['number', '150000', '1,50,000 pairs', 'whole'],
    ['number', '30', 'the 30th anniversary', 'none'], ['number', '30', 'at 10:30 sharp', 'none'], ['number', '10', 'at 10:30 sharp', 'none'], ['number', '30', '30/40 pairs', 'none'], ['number', '7', 'agent 007', 'part'],
    ['number', '30', 'TB30 boots', 'none'], ['number', '30', 'version 1.30', 'none'], ['number', '30', 'No.30', 'none'], ['number', '30', '(limited to 30 pairs)', 'whole'], ['number', '30', '30 pairs.', 'whole'], ['number', '30', 'pairs: 30', 'whole'],
    // …signs
    ['number', '30', '-30 pairs', 'none'], ['number', '-30', '-30 pairs', 'whole'], ['number', '-30', '−30 pairs', 'whole'], ['number', '-30', 'minus 30 degrees', 'whole'], ['number', '30', 'minus 30 degrees', 'none'],
    ['number', '30', '+30 pairs', 'whole'], ['number', '30', '±30 pairs', 'none'], ['number', '30', 'Balance (30)', 'part'],
    // …ranges, limits, guesses and noes
    ['number', '30', '30-40 pairs', 'none'], ['number', '40', '30-40 pairs', 'none'], ['number', '30', '30 to 40 pairs', 'part'], ['number', '40', '30 to 40 pairs', 'part'], ['number', '40', 'between 30 and 40 pairs', 'part'], ['number', '30', '30〜40足', 'part'],
    ['number', '30', 'up to 30 pairs', 'part'], ['number', '30', '30+ pairs', 'part'], ['number', '30', 'about 30 pairs', 'part'], ['number', '30', '約30足', 'part'], ['number', '30', '30 or more', 'part'], ['number', '30', '30足以上', 'whole'], ['number', '30', '30以上', 'part'],
    ['number', '30', 'more than 30 pairs', 'part'], ['number', '30', '~30 pairs', 'part'], ['number', '30', 'not 30 pairs', 'part'], ['number', '30', 'over 30 shops', 'part'], ['number', '30', '30* pairs', 'part'],
    // …and of what
    ['number', '30%', 'now 30% off', 'whole'], ['number', '30 GB', '30 TB of space', 'none'], ['number', '30 GB', '30GB of space', 'whole'], ['number', '30 GB', '30 of them', 'part'], ['number', '30', 'only $30', 'part'],

    // prices: the currency beside it, and only one that can mean one
    ['money', 'USD 30', 'US$30', 'whole'], ['money', 'USD 30', 'USD 30', 'whole'], ['money', 'USD 30', '30 USD', 'whole'], ['money', 'USD 30', 'Price (USD): 30', 'whole'], ['money', 'USD 30', '30 (USD)', 'whole'], ['money', 'USD 30', '$30', 'part'],
    ['money', 'USD 30', 'All in USD. 30 pairs left', 'part'], ['money', 'USD 30', 'US$30.50', 'none'], ['money', 'USD 30.5', 'US$30.50', 'whole'], ['money', 'USD 129.99', 'US$129.99', 'whole'], ['money', 'USD 30', '10 USD 30 pairs', 'part'],
    ['money', 'USD 1299', 'US$1,299.00', 'whole'], ['money', 'USD 1299', 'US$1.299 a gallon', 'none'], ['money', 'EUR 1299', '1.299 €', 'whole'], ['money', 'EUR 1299', '1.299,00 €', 'whole'], ['money', 'EUR 30.5', '30,50 €', 'whole'], ['money', 'EUR 30', '30,50 €', 'none'],
    ['money', 'EUR 600', '39 600 €', 'part'], ['money', 'EUR 39600', '39 600 €', 'part'], ['money', 'JPY 39600', '3万9600円', 'whole'], ['money', 'JPY 9600', '3万9600円', 'none'], ['money', 'JPY 39600', '39,600円(税込)', 'whole'], ['money', 'JPY 39600', '¥39,600', 'part'],
    ['money', 'JPY 39600', '価格：３９，６００円', 'whole'], ['money', 'USD 30000000', 'US$30M raised', 'whole'], ['money', 'USD 30', 'US$30M raised', 'none'], ['money', 'USD 30', 'US$30 million', 'none'],
    ['money', 'USD 30', 'US$30 - US$40', 'part'], ['money', 'USD 40', 'US$30 - US$40', 'none'], ['money', 'USD 30', 'US$30 to US$40', 'part'], ['money', 'USD 40', 'US$30 to US$40', 'part'], ['money', 'USD 30', 'US$30–40', 'none'],
    ['money', 'USD 30', 'from US$30', 'part'], ['money', 'USD 30', 'US$30+', 'part'], ['money', 'USD 30', 'was US$30', 'part'], ['money', 'USD 30', 'up to US$30', 'part'], ['money', 'USD 30', 'save US$30', 'part'],
    ['money', 'USD 30', '-US$30', 'none'], ['money', 'USD -30', '-US$30', 'whole'], ['money', 'USD -30', 'US$-30', 'whole'], ['money', 'USD 30', '(US$30)', 'part'], ['money', 'USD 30', 'CA$30', 'none'], ['money', 'USD 30', '$30 CAD', 'none'], ['money', 'CAD 30', '$30 CAD', 'whole'],
    ['money', 'TRY 30', 'only 30 try it', 'part'], ['money', 'TRY 30', '30 TRY', 'whole'], ['money', 'GBP 30', '30 pounds of rope', 'part'], ['money', 'GBP 30', '£30', 'whole'], ['money', 'KRW 30', 'the side that 30 won', 'part'], ['money', 'KRW 39600', '39,600원', 'whole'],
    ['money', 'PHP 8', 'needs php 8', 'part'], ['money', 'SEK 30', 'nach 30 sek', 'part'], ['money', 'USD 30', 'US$30, black', 'whole'], ['money', 'USD 30/month', 'US$30/year', 'none'], ['money', 'USD 30/month', 'US$30 per month', 'whole'], ['money', 'USD 30/month', 'US$30', 'part'],

    // days: the year written with the day
    ...['December 21, 2026', 'Dec. 21, 2026', '21 December 2026', '21st of December 2026', '21. Dezember 2026', '21 de diciembre de 2026', 'le 21 décembre 2026', '2026年12月21日(月)', '2026-12-21', '2026/12/21', '21.12.2026', '12/21/2026', '21-Dec-2026', 'Dec 21 2026', '2026. 12. 21.', 'December 21 (Mon), 2026']
        .map((page) => ['date', '2026-12-21', page, 'whole']),
    ['date', '2026-12-21', 'It opens December 21. 2026 is our year.', 'part'], ['date', '2026-12-21', 'Founded in 2026. December 21 is the day.', 'part'], ['date', '2026-12-21', 'December 21', 'part'], ['date', '2026-12-21', 'December 21, 2025', 'none'],
    ['date', '2026-12-21', 'December 20-21, 2026', 'none'], ['date', '2026-12-21', '20-21 December 2026', 'part'], ['date', '2026-12-21', 'December 2026', 'none'], ['date', '2026-12-21', 'December 21.5, 2026', 'none'], ['date', '2026-03-21', 'market 21, 2026', 'none'],
    ['date', '2026-12-05', '5/12/2026', 'part'], ['date', '2026-12-21', '1.12.21', 'none'], ['date', '2026-12-21', '12/21/26', 'part'], ['date', '2026-12', 'December 2026', 'whole'], ['date', '2026-12', 'in 2026. December is cold', 'part'],
    // moments: the hour right beside its day, in the zone written there
    ...['December 21, 2026, 10:00 JST', 'December 21, 2026 at 10:00 (JST)', 'Dec 21, 2026 10 am JST', '2026年12月21日(月) 10:00(日本時間)', '10:00 JST on December 21, 2026', '2026-12-21T10:00+09:00', '2026-12-21 10:00:00 +09:00', 'Monday, December 21, 2026, 10:00–12:00 JST',
        'Dec 21, 2026, 10:00 JST – Dec 23, 2026, 09:59 JST', '2026年12月21日 午前10時 日本時間', 'December 21, 2026, 10:00 GMT+9'].map((page) => ['date', T10, page, 'whole']),
    ['date', T10, 'December 21, 2026, 10:00', 'part'], ['date', T10, 'December 21, 2026, 10:00 PST', 'part'], ['date', T10, 'December 21, 2026, 10:00 pm JST', 'part'], ['date', T10, '2026年12月21日 午後10:00 JST', 'part'], ['date', T10, 'December 21, 2026', 'part'],
    ['date', T10, 'December 21, 2026 is the day we meet; doors 10:00 JST', 'part'], ['date', T10, 'December 21, 2026. December 21 10:00 JST', 'part'], ['date', T10, 'December 21, 2026, 10:00-12:00', 'part'], ['date', T10, 'December 21, 2026: US$10.00 JST', 'part'],
    ['date', T10, 'December 21, 2026, 10:30 JST', 'part'], ['date', T10, 'December 20, 2026, 10:00 JST', 'none'], ['date', '2026-12-21T10:00-05:00', '21 décembre 2026 à 10:00 est ouvert', 'part'], ['date', '2026-12-21T10:00-05:00', 'December 21, 2026, 10:00 EST', 'whole'],

    // codes: all of it, and nothing that goes on
    ['code', 'TB0A2X', 'Style TB0A2X, black', 'whole'], ['code', 'TB0A2X', 'SKU: TB-0A2X', 'whole'], ['code', 'TB-0A2X', 'Style: TB 0A2X.', 'whole'], ['code', 'TB0A2X', '品番TB0A2X', 'whole'], ['code', 'DZ5485-612', 'Air Jordan 1 DZ5485-612', 'whole'], ['code', 'DZ5485-612', 'DZ5485 612', 'whole'],
    ['code', 'TB0A2X', 'TB0A2XYZ', 'none'], ['code', 'TB0A2X', 'TB0A2X-001', 'none'], ['code', 'TB0A2X', 'TB0A2X 001', 'none'], ['code', 'TB0A2X', 'TB0A2X/001', 'none'], ['code', 'TB0A2X', 'TB0A2X(001)', 'part'], ['code', 'TB0A2X', 'TB0A2X BLK', 'part'],
    ['code', '0A2X', 'Style TB 0A2X', 'part'], ['code', '0A2X', 'Style TB0A2X', 'none'], ['code', '612', 'DZ5485 612', 'part'], ['code', 'A1-12', 'A11-2', 'none'], ['code', 'A1-12', 'A1-12', 'whole'], ['code', 'A30', 'grade a 30 pairs', 'part'], ['code', 'QX200', 'QX200 Pro', 'part'], ['code', 'QX200+', 'the QX200+ here', 'whole'],

    // addresses
    ['url', 'https://shop.example/raffle/sonic', 'Enter at shop.example/raffle/sonic/ now', 'whole'], ['url', 'https://shop.example/#/raffle/1', 'https://shop.example/#/raffle/2', 'none'], ['url', 'https://shop.example/a', 'https://shop.example.evil.com/a', 'none'],
];

const says = ([type, value, page]) => {
    const v = read(type, value);
    assert.ok(v, `${value} can be read as ${type}`);
    const s = support(type, v, { text: page });
    return !s ? 'none' : s.value === v && s.whole ? 'whole' : 'part';
};
const wrong = CASES.map((c) => [...c, says(c)]).filter((c) => c[4] !== c[3]);
assert.deepEqual(wrong.map(([type, value, page, want, got]) => `${type} | ${value} | ${page} | said ${got} | should say ${want}`), []);
console.log(`  ✓ ${CASES.length} values on ${CASES.length} pages: whole, part or none`);

// Two separate sites that say it whole confirm a value; two that say a part, or amounts of different things, do not.
const status = (type, value, pages) => {
    const got = agreeOn([{ field: 'x', value, cited: pages.map((_, i) => i + 1) }], { fields: [{ name: 'x', type, about: '' }], sources: pages.map((text, i) => ({ url: `https://s${i + 1}.com/x`, title: '', text: `${text} ${['alpha', 'beta', 'gamma'][i]}` })) });
    return got.facts[0] ? got.facts[0].status : 'none';
};
for (const c of CASES.filter((x) => x[3] !== 'whole')) assert.notEqual(status(c[0], c[1], [c[2], `So: ${c[2]}`]), 'confirmed', `${c[0]} | ${c[1]} | ${c[2]}`);
assert.equal(status('number', '30', ['30% here', '30 days there']), 'reported', 'thirty percent and thirty days are no two voices for thirty');
assert.equal(status('number', '30', ['30% here', '30 days there', '30 % again']), 'confirmed', 'two of three mean the same');
assert.equal(status('money', 'USD 30', ['US$30/month', 'US$30/year']), 'reported');
assert.equal(status('money', 'USD 30', ['US$30/month', 'US$30 per month']), 'confirmed');
assert.ok(!same('number', read('number', '30 GB'), read('number', '30 TB')) && !same('code', read('code', 'A1-12'), read('code', 'A11-2')) && same('code', read('code', 'TB-0A2X'), read('code', 'TB0A2X')));
console.log('  ✓ a part never confirms, on any number of sites; nor do two amounts of different things');

// A value a model writes: one amount, whole, or none.
const one = (type, raw) => { const v = read(type, raw); return v && v.value; };
assert.deepEqual([one('money', '1.299 €'), one('money', '30,50 €'), one('money', 'US$30.50'), one('money', '3万9600円'), one('money', '39 600 €'), one('money', '30-40 USD'), one('number', '30-40'), one('number', '10:30'), one('number', '1.5k')],
    [{ amount: 1299, currency: 'EUR' }, { amount: 30.5, currency: 'EUR' }, { amount: 30.5, currency: 'USD' }, { amount: 39600, currency: 'JPY' }, { amount: 39600, currency: 'EUR' }, null, null, null, 1500]);
// A long page is read in one pass: no writing of digits, separators and marks makes it slow.
const t0 = process.hrtime.bigint();
for (const piece of ['1,', '1 ', '1.1,', '$', '- ', '3万', '(', 'a1-', '12/']) amountsIn(piece.repeat(Math.ceil(120000 / piece.length)));
const ms = Number(process.hrtime.bigint() - t0) / 1e6;
assert.ok(ms < 8000, `nine hostile pages of 120 kB took ${Math.round(ms)} ms`);
console.log(`  ✓ one amount or none out of a value; hostile pages are read in ${Math.round(ms)} ms`);
console.log('find-agree: 3 passed');
