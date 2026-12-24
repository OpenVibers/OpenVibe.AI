'use strict';
/**
 * The owner's GPU margin (ai.gpus markup_percent) and Billing's price book (12-08, locked prices): the same guard
 * the provider markup has (test/markup-price-book.test.js). Through the config routes Network's admin page uses,
 * the margin may be lowered freely and raised up to the book's ai.gpu margin, never above it; a raise is refused
 * when the book has no ai.gpu row or cannot be read (an unread book is not "no limit"), and a rollback to an older
 * revision with a higher margin is checked the same way.
 */
const assert = require('assert');
const { boot, request, token, suite } = require('./helpers');

const t = suite('gpu-margin-price-book');
const OWNER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const cfgTok = token('network', ['ai.config.manage']);
const owner = { 'X-OV-Subject': OWNER, 'X-OV-Fresh': '1' };
const cfg = (h, method, path, body) => request(h.base, method, path, { tok: cfgTok, body, headers: owner });
const save = (h, values, extra = {}) => cfg(h, 'POST', '/internal/config/ai.gpus', { values, merge: true, reason: 'the test', ...extra });

const book = { up: true, rows: [{ item: 'ai.gpu', kind: 'margin_percent', unit: null, value: '3' }] };
const reads = [];
async function fakeFetch(url) {
    const u = String(url);
    if (u === 'http://billing.test/api/v1/prices') {
        reads.push(u);
        if (!book.up) throw new Error('connect ECONNREFUSED');
        // A Billing that answers, but not with its price list (a maintenance page, another service on the port).
        if (book.other) return new Response(JSON.stringify({ error: 'maintenance' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        return new Response(JSON.stringify({ rule: 'x', current: book.rows }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: 'not here' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
}
const setBook = (h, patch) => { Object.assign(book, patch); h.settings.priceBook.reset(); };

let h;
const margin = () => h.settings.gpus.values().markup_percent;

t.test('boot with Billing set', async () => {
    h = await boot({ env: { OV_BILLING_INTERNAL_URL: 'http://billing.test', AI_USER_MODULES: 'off' }, fetchImpl: fakeFetch, log: { log() {}, info() {}, warn() {}, error() {} } });
});

t.test('up to the book\'s 3 % is fine; 5 % is refused and nothing changes', async () => {
    let r = await save(h, { markup_percent: 3 });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(margin(), 3);
    assert.ok(reads.length >= 1, 'the book was read from Billing\'s public price list');

    r = await save(h, { markup_percent: 5 });
    assert.strictEqual(r.status, 422, r.text);
    assert.strictEqual(r.body.code, 'ai.price_book');
    assert.match(r.text, /above the 3 % in Billing's price book/);
    assert.strictEqual(margin(), 3, 'the refused raise changed nothing');
});

t.test('lowering is always allowed, even with Billing down', async () => {
    setBook(h, { up: false });
    let r = await save(h, { markup_percent: 2 });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(margin(), 2);
    r = await save(h, { monthly_cap: 1000000000 });
    assert.strictEqual(r.status, 200, 'a save that leaves the margin as it is needs no book: ' + r.text);
});

t.test('a raise while the book cannot be read is refused, not let through', async () => {
    const r = await save(h, { markup_percent: 3 });
    assert.strictEqual(r.status, 503, r.text);
    assert.strictEqual(r.body.code, 'ai.price_book_unreadable');
    assert.strictEqual(margin(), 2);
});

t.test('a book without an ai.gpu row allows no raise', async () => {
    setBook(h, { up: true, rows: [{ item: 'ai.credits', kind: 'margin_percent', unit: null, value: '50' }] });
    const r = await save(h, { markup_percent: 3 });
    assert.strictEqual(r.status, 422, r.text);
    assert.match(r.text, /no GPU margin yet/);
    assert.strictEqual(margin(), 2);
});

t.test('a rollback to a revision above today\'s book is refused', async () => {
    setBook(h, { up: true, rows: [{ item: 'ai.gpu', kind: 'margin_percent', unit: null, value: '6' }] });
    let r = await save(h, { markup_percent: 6 });
    assert.strictEqual(r.status, 200, r.text);
    const high = r.body.revision;
    r = await save(h, { markup_percent: 1 });
    assert.strictEqual(r.status, 200, r.text);
    setBook(h, { rows: [{ item: 'ai.gpu', kind: 'margin_percent', unit: null, value: '3' }] });
    r = await cfg(h, 'POST', '/internal/config/ai.gpus/rollback', { to: high, reason: 'the test' });
    assert.strictEqual(r.status, 422, r.text);
    assert.strictEqual(r.body.code, 'ai.price_book');
    assert.strictEqual(margin(), 1, 'the rollback changed nothing');
});

t.test('two raises at once: neither ends above the book', async () => {
    const [a, b] = await Promise.all([save(h, { markup_percent: 3 }), save(h, { markup_percent: 5 })]);
    assert.deepStrictEqual([a.status, b.status], [200, 422], a.text + ' ' + b.text);
    assert.strictEqual(margin(), 3);
});

t.test('Billing answering something other than its price list is an unread book, not one without the row', async () => {
    setBook(h, { up: true, other: true, rows: [{ item: 'ai.gpu', kind: 'margin_percent', unit: null, value: '6' }] });
    let r = await save(h, { markup_percent: 4 });
    assert.strictEqual(r.status, 503, r.text);
    assert.strictEqual(r.body.code, 'ai.price_book_unreadable');
    assert.strictEqual(margin(), 3);
    // Billing is back: the odd answer was not kept as the book, so the raise the book allows goes through now.
    book.other = false;
    r = await save(h, { markup_percent: 4 });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(margin(), 4);
});

t.test('a raise is checked against the book in force now, not the one read a minute ago', async () => {
    // The owner's lower row takes effect in Billing (its own new row, or one dated for today) after AI read the book.
    book.rows = [{ item: 'ai.gpu', kind: 'margin_percent', unit: null, value: '3' }];
    const r = await save(h, { markup_percent: 5 });
    assert.strictEqual(r.status, 422, r.text);
    assert.match(r.text, /above the 3 % in Billing's price book/);
    assert.strictEqual(margin(), 4);
});

t.test('stop', async () => { await h.stop(); });

(async () => {
    await t.run();
})().catch((err) => { console.error(err); process.exit(1); });
