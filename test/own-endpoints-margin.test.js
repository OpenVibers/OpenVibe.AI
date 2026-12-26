'use strict';
/**
 * The own-endpoints status shows OpenVibe's GPU margin (ai.gpus markup_percent), and Billing's price book is the
 * authority on margins (the owner, 12-08): the status never shows a margin above the book's ai.gpu row, since no
 * person can be charged more than it. Both the public status and the person's list carry it. Billing here is a
 * local fake answering the public price list; nothing is rented and nothing reaches the internet.
 */
const assert = require('assert');
const { boot, request, token, suite, closeSharedDatabase } = require('./helpers');

const t = suite('own-endpoints-margin');
const OWNER = { type: 'user', id: 'usr_' + 'A'.repeat(26) };
const PERSON = 'usr_01JAB2C3D4E5F6G7H8J9K0MNP7';
const BILLING = 'http://billing.test';

const billing = { up: true, gpu: 3, reads: 0, gate: null };
async function fetchImpl(url, opts) {
    const u = new URL(String(url));
    if (u.origin === BILLING && u.pathname === '/api/v1/prices') {
        billing.reads += 1;
        if (billing.gate) await billing.gate;
        if (!billing.up) return new Response(JSON.stringify({ code: 'billing.unavailable' }), { status: 503, headers: { 'content-type': 'application/json' } });
        const current = billing.gpu == null ? [] : [{ item: 'ai.gpu', kind: 'margin_percent', unit: null, value: String(billing.gpu) }];
        return new Response(JSON.stringify({ current }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
}

let shift = 0;
let h = null;
async function harness() {
    if (!h) h = await boot({ clock: { now: () => Date.now() + shift }, fetchImpl, env: { OV_BILLING_INTERNAL_URL: BILLING } });
    return h;
}
const setMargin = (n) => h.settings.gpus.store.apply({ markup_percent: n }, { merge: true, actor: OWNER, reason: 'the test' });
const personToken = () => token('a-person', [], { sub: PERSON, actorType: 'user', aud: 'openvibe.network', ns: null, exp: Math.floor(Date.now() / 1000) + 3600 });
async function shown() {
    const pub = await request(h.base, 'GET', '/api/v1/exchange/endpoints');
    assert.strictEqual(pub.status, 200, pub.text);
    const mine = await request(h.base, 'GET', '/api/v1/own-endpoints', { tok: personToken() });
    assert.strictEqual(mine.status, 200, mine.text);
    assert.strictEqual(mine.body.status.markup_percent, pub.body.markup_percent, 'the person\'s list shows the same margin as the public status');
    assert.strictEqual(mine.body.status.markup_checked, pub.body.markup_checked);
    return pub.body;
}

t.test('Billing never read: the status shows the setting and says it was not checked', async () => {
    await harness();
    billing.up = false;
    await setMargin(5);
    const st = await shown();
    assert.ok(billing.reads > 0, 'the price book was asked');
    assert.strictEqual(st.markup_percent, 5);
    assert.strictEqual(st.markup_checked, false);
});

t.test('the setting is above the book\'s ai.gpu margin: the status shows the book\'s, never more than a person pays', async () => {
    billing.up = true;
    billing.gpu = 3;
    await setMargin(5);
    const st = await shown();
    assert.strictEqual(st.markup_percent, 3, 'the book\'s 3 %, not the setting\'s 5 %');
    assert.strictEqual(st.markup_checked, true);
    assert.strictEqual((await h.ownEndpoints.status()).markup_percent, 3, 'the module itself answers the same');
});

t.test('the setting is lowered while the book stays: the lower one shows at once', async () => {
    await setMargin(2);
    const st = await shown();
    assert.strictEqual(st.markup_percent, 2);
    assert.strictEqual(st.markup_checked, true);
});

t.test('Billing fails after a good read: the status keeps to the last book read, not the setting', async () => {
    await setMargin(5);
    billing.up = false;
    shift += 6 * 60 * 1000;   // past the book's five minutes
    const before = billing.reads;
    const st = await shown();
    assert.ok(billing.reads > before, 'the book was asked again and failed');
    assert.strictEqual(st.markup_percent, 3);
    assert.strictEqual(st.markup_checked, true);
});

t.test('two status reads at once share one read of the book', async () => {
    billing.up = true;
    billing.gpu = 4;
    shift += 6 * 60 * 1000;
    let open;
    billing.gate = new Promise((resolve) => { open = resolve; });
    const before = billing.reads;
    const both = Promise.all([h.ownEndpoints.status(), h.ownEndpoints.status()]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    open();
    billing.gate = null;
    const [a, b] = await both;
    assert.strictEqual(billing.reads - before, 1, 'one read of Billing\'s price list');
    assert.strictEqual(a.markup_percent, 4);
    assert.strictEqual(b.markup_percent, 4);
});

t.test('the book has no ai.gpu row: the setting shows, checked', async () => {
    billing.gpu = null;
    shift += 6 * 60 * 1000;
    const st = await shown();
    assert.strictEqual(st.markup_percent, 5);
    assert.strictEqual(st.markup_checked, true);
});

t.test('a GPU quote reads only the models, never Billing\'s price list (a slow Billing does not hold it up)', async () => {
    billing.up = true;
    billing.gpu = 3;
    shift += 6 * 60 * 1000;   // past the book's five minutes, so a status read would ask Billing again
    const before = billing.reads;
    const r = await request(h.base, 'GET', '/api/v1/exchange/gpu-quotes/no-such-model');
    assert.strictEqual(r.status, 422, r.text);
    assert.strictEqual(billing.reads, before, 'the quote did not wait on Billing');
});

t.test('the book\'s ai.gpu row has a value that is not a number: read as unchecked, not as a book without the row', async () => {
    billing.up = true;
    billing.gpu = 'n/a';
    shift += 6 * 60 * 1000;
    await setMargin(5);
    const st = await shown();
    assert.strictEqual(st.markup_percent, 5);
    assert.strictEqual(st.markup_checked, false, 'the margin shown was not checked against any book');
    const book = require('../server/price-book').createPriceBook({ billingUrl: BILLING, fetchImpl, log: { warn() {} } });
    await assert.rejects(book.bound('ai.gpu'), /not a number/, 'bound() refuses the row');
});

t.test('malformed-refresh-keeps-last-valid-bound: a newer book whose ai.gpu row is unreadable keeps the last confirmed 3 %, not the setting\'s 5 %', async () => {
    billing.up = true;
    billing.gpu = 3;
    shift += 6 * 60 * 1000;
    await setMargin(5);
    assert.strictEqual((await shown()).markup_percent, 3, 'the book\'s 3 % was read well');
    billing.gpu = 'n/a';
    shift += 6 * 60 * 1000;
    const before = billing.reads;
    const st = await shown();
    assert.ok(billing.reads > before, 'the newer book was read');
    assert.strictEqual(st.markup_percent, 3, 'the last confirmed 3 %, not the unchecked 5 %');
    assert.strictEqual(st.markup_checked, true, 'checked against the last book that confirmed a margin');
    billing.up = false;
    shift += 6 * 60 * 1000;
    assert.strictEqual((await shown()).markup_percent, 3, 'an outage after the unreadable row still keeps 3 %');

    // The price book itself: a good row, then an unreadable one, keeps the good one; a newer good row replaces it.
    let value = '3';
    let t0 = 0;
    const fake = async () => new Response(JSON.stringify({ current: [{ item: 'ai.gpu', kind: 'margin_percent', value }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    const book = require('../server/price-book').createPriceBook({ billingUrl: BILLING, fetchImpl: fake, clock: { now: () => t0 }, log: { warn() {} } });
    assert.strictEqual(await book.bound('ai.gpu'), 3);
    value = 'n/a';
    t0 += 6 * 60 * 1000;
    assert.strictEqual(await book.bound('ai.gpu'), 3, 'the unreadable row does not overwrite the last valid bound');
    value = '';
    t0 += 6 * 60 * 1000;
    assert.strictEqual(await book.bound('ai.gpu'), 3, 'an empty value neither');
    for (const bad of ['-1', '3 %abc']) {
        value = bad;
        t0 += 6 * 60 * 1000;
        assert.strictEqual(await book.bound('ai.gpu'), 3, `nor ${JSON.stringify(bad)}`);
    }
    value = '2';
    t0 += 6 * 60 * 1000;
    assert.strictEqual(await book.bound('ai.gpu'), 2, 'a newer readable row is the bound');
});

// The suite exits through process.exit: stop the boot and close the shared database first, and fail on a failed close.
const realExit = process.exit.bind(process);
process.exit = (code) => {
    (async () => {
        if (h) await h.stop();
        await closeSharedDatabase();
    })().then(() => realExit(code), (err) => { console.error(`teardown failed: ${err && err.stack ? err.stack : err}`); realExit(code || 1); });
};
if (require.main === module) t.run();
module.exports = { suite: t };
