'use strict';
/**
 * The durable settle queue's two listeners together (AI#960 merged with main's #1043). onSettled (the community
 * promotion, plan item 119) runs in the transaction that marks a delivered row sent: if it throws, the row stays
 * queued and is delivered again. onSent (the own endpoints recording the charge Billing settled) is told Billing's
 * answer once, after that commit, on every path that delivers a row (the retry loop and an immediate delivery); a
 * failure there never undoes the delivery.
 */
const assert = require('assert');
const { testDb } = require('./db');
const { suite } = require('./helpers');
const { createCreditSettlements } = require('../server/credit-settlements');

const t = suite('credit-settle-hooks');
const quiet = { info() {}, warn() {}, error() {} };
const clock = { now: () => Date.parse('2026-12-25T12:00:00Z') };
const answer = (id) => ({ hold_id: 'hold_' + id, charge_nano_usd: '1200', shortfall_nano_usd: '0', journal_id: 'jr_' + id });

function queue(id) {
    return { holdId: 'hold_' + id, requestId: 'own-' + id, body: { idempotency_key: 'gpu-settle:' + id, attempts: [] }, error: new Error('billing down') };
}

t.test('a queued settle the loop delivers tells onSettled inside the commit and onSent once after it', async () => {
    const tdb = await testDb();
    try {
        const db = tdb.db;
        const order = [];
        const settlements = createCreditSettlements({
            db, clock, log: quiet,
            send: async (row) => answer(row.id.slice('gpu-settle:'.length)),
            onSettled: async (info) => {
                const row = await db.prepare('SELECT status FROM credit_settle_queue WHERE id = ?').get(info.queueId);
                order.push(['settled', info.queueId, row.status]);
            },
            onSent: async (row, got) => {
                const state = await db.prepare('SELECT status FROM credit_settle_queue WHERE id = ?').get(row.id);
                order.push(['sent', row, got.charge_nano_usd, state.status]);
            },
        });
        await settlements.enqueue(queue('a1'));
        const out = await settlements.runOnce({ force: true });
        assert.strictEqual(out.sent, 1);
        assert.deepStrictEqual(order, [
            ['settled', 'gpu-settle:a1', 'queued'],
            ['sent', { id: 'gpu-settle:a1', hold_id: 'hold_a1', request_id: 'own-a1' }, '1200', 'sent'],
        ], 'the promotion runs before the row is sent; the own endpoints hear the answer after');
        const again = await settlements.runOnce({ force: true });
        assert.strictEqual(again.sent, 0);
        assert.strictEqual(order.length, 2, 'a delivered row is never told twice');
    } finally { await tdb.close(); }
});

t.test('an immediate delivery tells onSent too, and a failing onSent never undoes it', async () => {
    const tdb = await testDb();
    try {
        const db = tdb.db;
        const told = [];
        const warned = [];
        const settlements = createCreditSettlements({
            db, clock, log: { ...quiet, warn: (m) => warned.push(m) },
            send: async (row) => answer(row.id.slice('gpu-settle:'.length)),
            onSent: async (row, got) => { told.push([row.id, got.charge_nano_usd]); throw new Error('rent row locked'); },
        });
        const id = await settlements.enqueue(queue('b1'));
        const receipt = await settlements.deliver(id);
        assert.strictEqual(receipt.charge_nano_usd, '1200');
        assert.deepStrictEqual(told, [['gpu-settle:b1', '1200']]);
        assert.ok(warned.some((m) => m.includes('gpu-settle:b1')), 'the failure is logged');
        const row = await db.prepare('SELECT status, receipt_charge_nano FROM credit_settle_queue WHERE id = ?').get(id);
        assert.strictEqual(row.status, 'sent', 'the delivery stands');
        assert.strictEqual(String(row.receipt_charge_nano), '1200');
        assert.deepStrictEqual(await settlements.deliver(id), { charge_nano_usd: '1200' }, 'a sent row answers from its receipt');
        assert.strictEqual(told.length, 1, 'and is not told again');
    } finally { await tdb.close(); }
});

t.test('a failing onSettled keeps the row queued and onSent unheard, until a later delivery lands', async () => {
    const tdb = await testDb();
    try {
        const db = tdb.db;
        const told = [];
        let promote = false;
        const settlements = createCreditSettlements({
            db, clock, log: quiet,
            send: async (row) => answer(row.id.slice('gpu-settle:'.length)),
            onSettled: async () => { if (!promote) throw new Error('community settlement hook is not ready'); },
            onSent: async (row) => { told.push(row.id); },
        });
        await settlements.enqueue(queue('c1'));
        const first = await settlements.runOnce({ force: true });
        assert.strictEqual(first.retry, 1, 'the promotion failed: the settle is kept for another delivery');
        assert.deepStrictEqual(told, []);
        assert.strictEqual((await db.prepare('SELECT status FROM credit_settle_queue WHERE id = ?').get('gpu-settle:c1')).status, 'queued');
        promote = true;
        const second = await settlements.runOnce({ force: true });
        assert.strictEqual(second.sent, 1);
        assert.deepStrictEqual(told, ['gpu-settle:c1']);
    } finally { await tdb.close(); }
});

t.run();
