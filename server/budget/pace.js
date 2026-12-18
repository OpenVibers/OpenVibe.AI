'use strict';

const DAY = 86400000;
const utcDay = (t) => Math.floor(t / DAY) * DAY;
const validAmount = (n) => Number.isSafeInteger(n) && n >= 0;

/**
 * Pace a single attested balance. Both debit arguments include in-flight holds
 * and must use exclusive ledger entries assigned to this grant. observedAt is
 * the balance cutover: subtract only usage not reflected in that reading.
 * No verified balance, future reading, or dead period can authorize dispatch.
 * This is a quote only; reservation must run under the ledger transaction.
 */
function paceGrant({ observedAt, remaining, expiresAt, now, debitBeforeToday = 0, debitToday = 0, targetBps = 9500 }) {
    const denied = { allowance: 0, nextEligibleAt: null };
    if (![observedAt, expiresAt, now].every(Number.isSafeInteger) || observedAt > now || now >= expiresAt
        || ![remaining, debitBeforeToday, debitToday].every(validAmount) || !Number.isInteger(targetBps)
        || targetBps < 1 || targetBps > 10000) return denied;
    const endToday = Math.min(expiresAt, utcDay(now) + DAY);
    const windowStart = Math.max(observedAt, utcDay(now));
    const afterPriorUse = Math.max(0, remaining - debitBeforeToday);
    const goal = BigInt(afterPriorUse) * BigInt(targetBps) / 10000n;
    const dayShare = Number(goal * BigInt(endToday - windowStart) / BigInt(expiresAt - windowStart));
    return { allowance: Math.max(0, dayShare - debitToday), nextEligibleAt: endToday < expiresAt && afterPriorUse > debitToday ? endToday : null };
}

module.exports = { paceGrant };
