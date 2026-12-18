'use strict';

const assert = require('node:assert/strict');
const { suite } = require('./helpers');
const { testDb } = require('./db');
const { createCreditLedger } = require('../server/budget/ledger');

const t = suite('d28 ledger');
const day = 86400000;
t.test('credit admission is atomic, isolated per account, expiry-ordered and conservative across reconciliation', async () => {
    const fixture = await testDb();
    try {
        const start = Date.parse('2026-12-18T00:00:00Z');
        let now = start;
        const { db } = fixture;
        const ledger = createCreditLedger({ db, clock: { now: () => now } });
        const create = (account, grant, expiry, remaining = 100) =>
            ledger.observe({ account, grant, observedAt: now, expiresAt: start + expiry * day, remaining });
        const reserve = (account, attempt, estimate = 10) => ledger.reserve({ account, attempt, estimate });
        assert.equal((await reserve('first', 'unknown')).reason, 'insufficient');
        assert.equal(await create('first', 'slow', 3), true);
        assert.equal(await create('first', 'gift', 1, 60), true);
        assert.equal(await create('second', 'gift', 1, 60), true);
        const race = await Promise.all(Array.from({ length: 12 }, (_, i) =>
            reserve('first', 'race-' + i, 56).then((result) => ({ i, ...result }))));
        const winners = race.filter((r) => r.ok);
        assert.equal(winners.length, 1);
        assert.equal(winners[0].grant, 'gift');
        const winner = 'race-' + winners[0].i;
        assert.equal((await reserve('second', winner)).reason, 'duplicate');
        assert.equal((await reserve('second', 'independent', 56)).grant, 'gift');
        assert.equal(await ledger.observe({ account: 'first', grant: 'gift', observedAt: now,
            expiresAt: start + day, remaining: 90000 }), false, 'same observation does not replace balance');

        now++;
        assert.equal(await create('first', 'gift', 1, 60), true);
        assert.equal((await reserve('first', 'held-kept', 56)).ok, false, 'new observation cannot forget an in-flight charge');
        assert.deepEqual(await ledger.settle(winner, 40), { ok: true, exceededEstimate: false });
        assert.equal((await ledger.settle(winner, 40)).ok, true, 'same settlement is idempotent');
        assert.equal((await ledger.releaseNoCharge(winner)).ok, false, 'cannot release a settled charge');
        assert.equal((await reserve('first', 'after-settle', 16)).grant, 'gift');
        assert.equal((await ledger.releaseNoCharge('after-settle')).ok, true);
        assert.equal((await ledger.releaseNoCharge('after-settle')).ok, true);
        now++;
        assert.equal(await ledger.observe({ account: 'first', grant: 'gift', observedAt: now,
            includedBefore: now, expiresAt: start + day, remaining: 20 }), true);
        assert.equal((await reserve('first', 'after-attested-cutoff', 19)).grant, 'gift', 'confirmed costs are not counted twice');
        assert.deepEqual(await ledger.settle('after-attested-cutoff', 21), { ok: true, exceededEstimate: true });
        assert.equal(Number((await db.prepare('SELECT actual_micros FROM budget_credit_attempts WHERE attempt_id = ?')
            .get('after-attested-cutoff')).actual_micros), 21);

        now = start + day;
        assert.equal((await reserve('first', 'after-expiry', 30)).grant, 'slow');
        assert.equal((await reserve('second', 'after-expiry-second')).ok, false, 'old period does not carry');
        assert.equal(await create('second', 'new-period', 2), true);
        assert.equal((await reserve('second', 'new-period-attempt', 50)).grant, 'new-period');
    } finally { await fixture.close(); }
});

t.run();
