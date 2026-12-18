'use strict';

const assert = require('node:assert/strict');
const { suite } = require('./helpers');
const { testDb } = require('./db');
const { createDb } = require('openvibe-sdk/db');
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
        const reserve = (account, attempt, estimate = 10) => ledger.reserve({ account, attempt, estimate, minExpiresAt: now + 1000 });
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
        assert.equal((await reserve('first', 'after-attested-cutoff', 17)).grant, 'gift', 'confirmed costs reduce daily pacing but are subtracted from balance only once');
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

t.test('dispatch v1 holds only grants with the required lifetime, binds receipt and never reopens an attempt', async () => {
    const fixture = await testDb();
    try {
        const start = Date.parse('2026-12-18T18:00:00Z');
        const { db } = fixture;
        const ledger = createCreditLedger({ db, clock: { now: () => start } });
        const account = 'demo-openai';
        const observe = (grant, expiresAt) =>
            ledger.observe({ account, grant, observedAt: start, expiresAt, remaining: 500 });
        const reserve = (attempt, minExpiresAt, options) =>
            ledger.reserve({ account, attempt, estimate: 100, minExpiresAt }, options);
        assert.equal(ledger.dispatchContract, 1);
        assert.equal(await observe('gift-short', start + 999), true);
        const tooShort = await reserve('await-longer', start + 1000);
        assert.deepEqual(tooShort, { ok: false, reason: 'insufficient', nextEligibleAt: null });
        assert.equal(await db.prepare('SELECT 1 FROM budget_credit_attempts WHERE attempt_id = ?').get('await-longer') == null, true);
        assert.equal(await observe('plan-sufficient', start + 1000), true);
        assert.equal(await observe('promo-longer', start + 2000), true);
        const preCancelled = AbortSignal.abort(new Error('stopped before reservation'));
        await assert.rejects(reserve('await-longer', start + 1000, { signal: preCancelled }), /stopped before reservation/);
        await assert.rejects(ledger.reserve({ account, attempt: 'missing-expiry', estimate: 100 }), /invalid reservation/);
        const auth = await reserve('await-longer', start + 1000);
        assert.deepEqual(auth, { ok: true, account, attempt: 'await-longer', grant: 'plan-sufficient',
            estimate: 100, expiresAt: start + 1000 });
        assert.deepEqual(await reserve('await-longer', start + 1000), { ok: false, reason: 'duplicate' });
        await assert.rejects(ledger.settle('await-longer', 140, { signal: preCancelled }), /stopped before reservation/);
        assert.equal((await db.prepare('SELECT state FROM budget_credit_attempts WHERE attempt_id = ?').get('await-longer')).state, 'held');
        assert.deepEqual(await ledger.settle('await-longer', 140), { ok: true, exceededEstimate: true });
        assert.deepEqual(await ledger.settle('await-longer', 140), { ok: true, exceededEstimate: true });
        assert.equal((await ledger.releaseNoCharge('await-longer')).ok, false);
    } finally { await fixture.close(); }
});

t.test('a current-day balance refresh does not restart the used pace; unused credit survives only within its grant', async () => {
    const fixture = await testDb();
    try {
        let now = Date.parse('2026-12-18T00:00:00Z');
        const expiresAt = now + 2 * day;
        const ledger = createCreditLedger({ db: fixture.db, clock: { now: () => now } });
        const account = 'demo-shared';
        const grant = 'expiring-promo';
        const reserve = (attempt, estimate) => ledger.reserve({ account, attempt, estimate, minExpiresAt: now + 1000 });
        assert.equal(await ledger.observe({ account, grant, observedAt: now, expiresAt, remaining: 1000 }), true);
        assert.equal((await reserve('use-day-one', 475)).ok, true);
        assert.equal((await ledger.settle('use-day-one', 475)).ok, true);
        now += day / 2;
        assert.equal(await ledger.observe({ account, grant, observedAt: now, includedBefore: now, expiresAt, remaining: 525 }), true);
        assert.equal((await reserve('refresh-does-not-reset', 1)).reason, 'insufficient');
        now += day / 2;
        assert.equal((await reserve('day-two-carried', 498)).ok, true);
        assert.equal((await ledger.settle('day-two-carried', 498)).ok, true);
        now = expiresAt;
        assert.equal((await reserve('new-period-no-attestation', 1)).reason, 'insufficient');
    } finally { await fixture.close(); }
});

t.test('only an outermost SDK transaction can acknowledge a credit ledger mutation', async () => {
    const fixture = await testDb();
    try {
        const { db } = fixture;
        const now = Date.parse('2026-12-18T00:00:00Z');
        const ledger = createCreditLedger({ db, clock: { now: () => now } });
        const observe = (grant) => ledger.observe({ account: 'demo', grant, observedAt: now,
            expiresAt: now + day, remaining: 500 });
        const reserve = (attempt) => ledger.reserve({ account: 'demo', attempt, estimate: 50, minExpiresAt: now + 1000 });
        const read = (attempt) => db.prepare('SELECT state FROM budget_credit_attempts WHERE attempt_id = ?').get(attempt);
        assert.equal(db.inTransaction(), false);
        assert.equal(await observe('baseline'), true);
        const ordinary = await reserve('ordinary');
        assert.equal(ordinary.ok, true);
        assert.equal((await read('ordinary')).state, 'held', 'ordinary authorization is present after commit');

        await assert.rejects(db.tx(async (scoped) => {
            assert.equal(db.inTransaction(), true);
            assert.equal(scoped.inTransaction, undefined);
            assert.throws(() => createCreditLedger({ db: scoped }), /SDK root db handle/);
            await assert.rejects(observe('not-written'), /outermost transaction/);
            await assert.rejects(reserve('not-authorized'), /outermost transaction/);
            await assert.rejects(ledger.settle('ordinary', 45), /outermost transaction/);
            await assert.rejects(ledger.releaseNoCharge('ordinary'), /outermost transaction/);
            assert.equal(await read('not-authorized') == null, true, 'the nested operation cannot even write a savepoint hold');
            assert.equal((await read('ordinary')).state, 'held');
            throw new Error('force outer rollback');
        }), /force outer rollback/);
        assert.equal(db.inTransaction(), false);
        assert.equal(await read('not-authorized') == null, true);
        assert.equal(await db.prepare('SELECT 1 FROM budget_credit_balances WHERE grant_id = ?').get('not-written') == null, true);
        assert.deepEqual(await ledger.settle('ordinary', 45), { ok: true, exceededEstimate: false });
        assert.equal((await read('ordinary')).state, 'settled');
        assert.equal((await reserve('ordinary-release')).ok, true);
        assert.equal((await ledger.releaseNoCharge('ordinary-release')).ok, true);
        assert.equal((await read('ordinary-release')).state, 'released');
    } finally { await fixture.close(); }

    // On this real SDK handle, inTransaction() stays false even in tx. Detect
    // that before reading the advisory row; prepared root statements would not
    // be attached to the transaction connection with ambient mode disabled.
    const db = createDb({ pglite: true, ambient: false });
    try {
        const ledger = createCreditLedger({ db });
        assert.equal(db.inTransaction(), false);
        await assert.rejects(ledger.reserve({ account: 'demo', attempt: 'no-ambient', estimate: 50,
            minExpiresAt: Date.now() + 1000 }), /requires SDK ambient mode/);
    } finally { await db.close(); }
});

t.run();
