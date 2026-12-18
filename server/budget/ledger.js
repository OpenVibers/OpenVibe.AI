'use strict';

const { paceGrant } = require('./pace');

const DAY = 86400000;
const DISPATCH_CONTRACT = 1;
const isAmount = (n) => Number.isSafeInteger(n) && n >= 0;
const isKey = (s) => typeof s === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(s);
const bail = (message) => { throw new TypeError(message); };

// As yet not connected to the dispatcher. Amounts are integer microdollars;
// reserve callers must supply a priced upper bound, not a predicted mean.
function createCreditLedger({ db, clock = Date }) {
    if (typeof db?.inTransaction !== 'function' || typeof db.tx !== 'function') {
        bail('credit ledger requires the transaction-aware SDK root db handle');
    }
    const lock = db.prepare('SELECT id FROM budget_admission_guard WHERE id = 1 FOR UPDATE');
    const get = db.prepare('SELECT * FROM budget_credit_attempts WHERE attempt_id = ?');
    const getBalance = db.prepare('SELECT * FROM budget_credit_balances WHERE account_id = ? AND grant_id = ?');
    const grantList = db.prepare('SELECT * FROM budget_credit_balances WHERE account_id = ? AND expiry_ms > ? AND expiry_ms >= ? ORDER BY expiry_ms, grant_id');
    async function serial(fn) {
        // The SDK silently makes nested root-db transactions savepoints. Never
        // acknowledge an admission or settlement an outer caller can roll back.
        if (db.inTransaction() !== false) throw new Error('credit ledger requires an outermost transaction');
        return db.tx(async () => {
            // Statements are prepared on this root handle, so ambient binding
            // must actually be active on it inside the guarded transaction.
            if (db.inTransaction() !== true) throw new Error('credit ledger requires SDK ambient mode');
            if (!(await lock.get())) throw new Error('budget ledger is not initialized');
            const now = clock.now();
            if (!isAmount(now)) throw new Error('invalid budget ledger clock');
            return fn(now);
        });
    }

    async function observe({ account, grant, observedAt, expiresAt, remaining, includedBefore = 0 }) {
        if (![account, grant].every(isKey) || ![observedAt, expiresAt, remaining, includedBefore].every(isAmount)
            || expiresAt <= observedAt || includedBefore > observedAt) bail('invalid grant observation');
        return serial(async (now) => {
            if (observedAt > now || expiresAt <= now) return false;
            const old = await getBalance.get(account, grant);
            if (old && (expiresAt !== Number(old.expiry_ms) || observedAt <= Number(old.observed_ms)
                || includedBefore < Number(old.included_before_ms))) return false;
            await db.prepare(`INSERT INTO budget_credit_balances
                (account_id, grant_id, observed_ms, included_before_ms, expiry_ms, remaining_micros)
                VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (account_id, grant_id) DO UPDATE SET
                observed_ms = excluded.observed_ms, included_before_ms = excluded.included_before_ms,
                remaining_micros = excluded.remaining_micros`).run(account, grant, observedAt, includedBefore, expiresAt, remaining);
            return true;
        });
    }

    async function reserve({ account, attempt, estimate, minExpiresAt }, { signal } = {}) {
        if (![account, attempt].every(isKey) || !isAmount(estimate) || !estimate || !isAmount(minExpiresAt)) {
            bail('invalid reservation');
        }
        signal?.throwIfAborted();
        return serial(async (now) => {
            signal?.throwIfAborted();
            if (await get.get(attempt)) return { ok: false, reason: 'duplicate' };
            let nextEligibleAt = null;
            const startOfDay = Math.floor(now / DAY) * DAY;
            // Expiry is immutable per grant. Enforce the requested wire lifetime under the
            // same database lock as admission, not as a quote the caller can race.
            for (const row of await grantList.all(account, now, minExpiresAt)) {
                const expiresAt = Number(row.expiry_ms);
                const sums = await db.prepare(`SELECT
                    COALESCE(SUM(cost) FILTER (WHERE NOT reflected AND reserved_ms < ?), 0) AS earlier,
                    COALESCE(SUM(cost) FILTER (WHERE NOT reflected AND reserved_ms >= ?), 0) AS today,
                    COALESCE(SUM(cost) FILTER (WHERE reflected AND reserved_ms >= ?), 0) AS reflected_today
                    FROM (SELECT reserved_ms, CASE WHEN state = 'held' THEN reserved_micros ELSE actual_micros END AS cost,
                        (state = 'settled' AND terminal_ms < ?) AS reflected
                    FROM budget_credit_attempts WHERE account_id = ? AND grant_id = ?
                    AND state IN ('held', 'settled')) debits`)
                    .get(startOfDay, startOfDay, startOfDay, row.included_before_ms, account, row.grant_id);
                const quote = paceGrant({ observedAt: Number(row.observed_ms), remaining: Number(row.remaining_micros),
                    expiresAt, now, debitBeforeToday: Number(sums.earlier), debitToday: Number(sums.today),
                    reflectedDebitToday: Number(sums.reflected_today) });
                if (quote.nextEligibleAt != null) nextEligibleAt = Math.min(nextEligibleAt ?? Infinity, quote.nextEligibleAt);
                if (quote.allowance < estimate) continue;
                signal?.throwIfAborted();
                await db.prepare(`INSERT INTO budget_credit_attempts
                    (attempt_id, account_id, grant_id, reserved_ms, reserved_micros, state)
                    VALUES (?, ?, ?, ?, ?, 'held')`).run(attempt, account, row.grant_id, now, estimate);
                return { ok: true, account, attempt, estimate, grant: row.grant_id, expiresAt };
            }
            return { ok: false, reason: 'insufficient', nextEligibleAt };
        });
    }

    async function finish(attempt, state, actual, { signal } = {}) {
        if (!isKey(attempt) || (state === 'settled' && !isAmount(actual))) bail('invalid settlement');
        signal?.throwIfAborted();
        return serial(async (now) => {
            signal?.throwIfAborted();
            const row = await get.get(attempt);
            if (!row) return { ok: false };
            // If actual exceeds the priced bound, record the full cost, do not silently
            // clip it. Dispatch must surface the mismatch; it is not permission to retry.
            const exceededEstimate = state === 'settled' && actual > Number(row.reserved_micros);
            if (row.state !== 'held') return {
                ok: row.state === state && (actual === null ? row.actual_micros === null : Number(row.actual_micros) === actual),
                exceededEstimate,
            };
            signal?.throwIfAborted();
            await db.prepare(`UPDATE budget_credit_attempts SET state = ?, terminal_ms = ?, actual_micros = ?
                WHERE attempt_id = ?`).run(state, Math.max(now, Number(row.reserved_ms)), actual, attempt);
            return { ok: true, exceededEstimate };
        });
    }

    return {
        dispatchContract: DISPATCH_CONTRACT,
        observe, reserve, settle: (attempt, actual, opts) => finish(attempt, 'settled', actual, opts),
        // Release only on authoritative no charge; timeout/connection loss is not proof.
        releaseNoCharge: (attempt, opts) => finish(attempt, 'released', null, opts),
    };
}

module.exports = { createCreditLedger };
