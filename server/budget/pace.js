'use strict';

const DAY = 86400000;
const utcDay = (t) => Math.floor(t / DAY) * DAY;
const validAmount = (n) => Number.isSafeInteger(n) && n >= 0;

/**
 * Pace a single attested balance. Both debit arguments include in-flight holds
 * and must use exclusive ledger entries assigned to this grant. Reflected
 * settled debits no longer reduce observed balance but still use today's pace.
 * No verified balance, future reading, or dead period can authorize dispatch.
 * This is a quote only; reservation must run under the ledger transaction.
 */
function paceGrant({ observedAt, remaining, expiresAt, now, debitBeforeToday = 0, debitToday = 0, reflectedDebitToday = 0, targetBps = 9500 }) {
    const denied = { allowance: 0, nextEligibleAt: null };
    if (![observedAt, expiresAt, now].every(Number.isSafeInteger) || observedAt > now || now >= expiresAt
        || ![remaining, debitBeforeToday, debitToday, reflectedDebitToday].every(validAmount) || !Number.isInteger(targetBps)
        || targetBps < 1 || targetBps > 10000) return denied;
    const endToday = Math.min(expiresAt, utcDay(now) + DAY);
    const windowStart = Math.max(observedAt, utcDay(now));
    const afterPriorUse = Math.max(0, remaining - debitBeforeToday);
    // Reconstruct today's opening balance for pacing, then count all today's
    // charges once. Clamp to actual unspent balance even if the quote is higher.
    const opening = BigInt(afterPriorUse) + BigInt(reflectedDebitToday);
    const hardLeft = BigInt(Math.max(0, afterPriorUse - debitToday));
    const goal = opening * BigInt(targetBps) / 10000n;
    const todayLeft = goal * BigInt(endToday - windowStart) / BigInt(expiresAt - windowStart)
        - BigInt(debitToday) - BigInt(reflectedDebitToday);
    return { allowance: todayLeft <= 0n ? 0 : Number(todayLeft < hardLeft ? todayLeft : hardLeft),
        nextEligibleAt: endToday < expiresAt && hardLeft > 0n ? endToday : null };
}

module.exports = { paceGrant };
