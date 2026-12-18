'use strict';

const { performance } = require('node:perf_hooks');

/**
 * D28's single managed-credit attempt boundary. Explicit opt-in and deliberately not mounted.
 * This module does not choose a route, authorize paid work, look up credentials, or create a ledger.
 */
const CREDIT_DISPATCH_CONTRACT_VERSION = 1;
const EXPIRY_MARGIN_MS = 1000;
const NOT_DISPATCHED = Symbol('not-dispatched');
const LEDGER_UNKNOWN = Symbol('ledger-unknown');
const DEFAULT_LEDGER_TIMEOUT_MS = 3000;
const validKey = (s) => typeof s === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(s);
const validAmount = (n) => Number.isSafeInteger(n) && n >= 0;
const stop = (reason, outcome = 'blocked') => ({ outcome, reason, next: 'stop' });
const proofOfAnotherCredit = (reason, nextEligibleAt = null) => ({
    outcome: 'declined', reason, next: 'another-credit-only',
    ...(validAmount(nextEligibleAt) ? { nextEligibleAt } : {}),
});

function matchingReceipt(receipt, { attempt, account, estimate, minExpiresAt }) {
    return receipt && receipt.ok === true && receipt.attempt === attempt && receipt.account === account
        && receipt.estimate === estimate && validKey(receipt.grant)
        && validAmount(receipt.expiresAt) && receipt.expiresAt >= minExpiresAt;
}

/** The ledger may commit after the reply deadline. A lost reply is never proof of a no-op. */
async function ledgerWithin(operation, timeoutMs) {
    const controller = new AbortController();
    const expiresAt = performance.now() + timeoutMs;
    const beforeDeadline = () => performance.now() < expiresAt;
    let timer;
    const deadline = new Promise((resolve) => {
        timer = setTimeout(() => {
            resolve(LEDGER_UNKNOWN);
            controller.abort();
        }, timeoutMs);
    });
    try {
        const run = Promise.resolve()
            .then(() => beforeDeadline() && !controller.signal.aborted ? operation(controller.signal) : LEDGER_UNKNOWN)
            .catch(() => LEDGER_UNKNOWN);
        const received = await Promise.race([deadline, run]);
        // Promise reactions can run before an overdue timer; check the clock at acceptance too.
        if (received !== LEDGER_UNKNOWN && beforeDeadline() && !controller.signal.aborted) return received;
        controller.abort();
        return LEDGER_UNKNOWN;
    } finally { clearTimeout(timer); }
}

/** Only this function has the actual wire opener. Preparation must not send a billable request. */
async function prepareAndDispatch({ prepare, openWire, selected, callerSignal, timeoutMs, checkLease }) {
    const provider = new AbortController();
    const deadline = performance.now() + timeoutMs;
    let resolveStop;
    let opened = false;
    let sealed = false;
    const abandoned = new Promise((resolve) => { resolveStop = resolve; });
    const notDispatched = (reason) => ({ kind: NOT_DISPATCHED, reason });
    const uncertain = (reason) => ({ kind: 'ambiguous', reason });

    function giveUp(reason) {
        sealed = true;
        resolveStop(opened ? uncertain(reason) : notDispatched(reason));
        provider.abort();
    }

    async function openWireOnce(prepared) {
        // Preparation can finish even after its signal and caller have gone away. It never owns this boundary.
        if (opened || sealed || provider.signal.aborted || callerSignal?.aborted) return notDispatched('caller-aborted');
        if (!prepared || prepared.provider !== selected.provider || prepared.credential !== selected.credential
            || prepared.account !== selected.account || !Object.hasOwn(prepared, 'request')) return notDispatched('prepared-binding');
        const request = prepared.request;
        const timeLeft = deadline - performance.now();
        if (timeLeft <= 0) return notDispatched('prepare-timeout');
        const remainingMs = Math.ceil(timeLeft);
        const leaseError = checkLease(remainingMs);
        if (leaseError) return notDispatched(leaseError);
        if (sealed || provider.signal.aborted || callerSignal?.aborted) return notDispatched('caller-aborted');
        const wireRemainingMs = deadline - performance.now();
        if (!(wireRemainingMs > 0)) return notDispatched('prepare-timeout');
        opened = true;
        // There is no await between lease/identity verification and calling the transport primitive.
        // openWire starts the actual transport synchronously, then returns the normalized charge asynchronously.
        try { return await openWire({ ...selected, request, signal: provider.signal, timeoutMs: Math.ceil(wireRemainingMs) }); }
        catch { return uncertain('provider-error'); }
    }

    const onAbort = () => giveUp('caller-aborted');
    callerSignal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => giveUp(opened ? 'provider-timeout' : 'prepare-timeout'), timeoutMs);
    try {
        const run = Promise.resolve().then(async () => {
            if (callerSignal?.aborted) return notDispatched('caller-aborted');
            if (!(performance.now() < deadline)) return notDispatched('prepare-timeout');
            let prepared;
            try { prepared = await prepare({ ...selected, signal: provider.signal }); }
            catch { return notDispatched('prepare-error'); }
            return openWireOnce(prepared);
        }).catch(() => opened ? uncertain('provider-error') : notDispatched('prepare-error'));
        const received = await Promise.race([abandoned, run]);
        // The wire promise can beat an overdue timer. Once the wire opened, a late
        // reply (even a purported no-charge or exact charge) is not permission to
        // release the hold or progress the route. Reconciliation owns it.
        if (callerSignal?.aborted || !(performance.now() < deadline)) {
            const reason = callerSignal?.aborted ? 'caller-aborted' : (opened ? 'provider-timeout' : 'prepare-timeout');
            giveUp(reason);
            return opened ? uncertain(reason) : notDispatched(reason);
        }
        return received;
    } finally {
        sealed = true;
        clearTimeout(timer);
        callerSignal?.removeEventListener('abort', onAbort);
    }
}

/**
 * Attempt once on a trusted, already policy-eligible managed credential. The caller supplies
 * a durable idempotency key for this provider attempt, not a new ID when replaying a run.
 *
 * A v1 ledger must enforce the requested grant lifetime and at-most-once admission atomically.
 * The provider adapter, not this wrapper or request input, attests a confirmed-no-charge
 * result or an exact charge in integer USD millionths. Exceptions and partial/unknown usage
 * leave a hold, never permission to try another provider.
 */
async function dispatchManagedCredit({
    enabled = false, ledger, binding, candidate, attempt, estimate, timeoutMs,
    ledgerTimeoutMs = DEFAULT_LEDGER_TIMEOUT_MS, signal = null, prepare, openWire, clock = Date,
} = {}) {
    if (enabled !== true) return stop('disabled');
    if (!ledger || ledger.dispatchContract !== CREDIT_DISPATCH_CONTRACT_VERSION
        || ['reserve', 'settle', 'releaseNoCharge'].some((key) => typeof ledger[key] !== 'function')) return stop('ledger-contract');
    if (!candidate || candidate.funding !== 'managed-credit' || !binding
        || ![candidate.provider, candidate.credential, binding.account].every(validKey)
        || candidate.provider !== binding.provider || candidate.credential !== binding.credential) return stop('billing-binding');
    if (!validKey(attempt) || !validAmount(estimate) || !estimate || !Number.isSafeInteger(timeoutMs)
        || timeoutMs < 1 || timeoutMs > 300000 || typeof prepare !== 'function' || typeof openWire !== 'function'
        || !Number.isSafeInteger(ledgerTimeoutMs) || ledgerTimeoutMs < 1 || ledgerTimeoutMs > 30000
        || (signal != null && !(signal instanceof AbortSignal))) return stop('invalid-attempt');
    if (signal?.aborted) return stop('caller-aborted');

    const { account } = binding;
    const selected = Object.freeze({ provider: candidate.provider, credential: candidate.credential, account });
    let minExpiresAt;
    try {
        const now = clock.now();
        minExpiresAt = now + timeoutMs + EXPIRY_MARGIN_MS;
        if (!validAmount(now) || !validAmount(minExpiresAt)) return stop('invalid-clock');
    } catch { return stop('invalid-clock'); }

    const receipt = await ledgerWithin((ledgerSignal) =>
        ledger.reserve({ account, attempt, estimate, minExpiresAt }, { signal: ledgerSignal }), ledgerTimeoutMs);
    if (receipt === LEDGER_UNKNOWN) return stop('reservation-unconfirmed', 'unresolved');
    // A duplicate may already be in flight. Only a confirmed insufficiency allows seeking another credit lane.
    if (receipt?.ok === false && receipt.reason === 'insufficient') {
        return signal?.aborted ? stop('caller-aborted') : proofOfAnotherCredit('insufficient', receipt.nextEligibleAt);
    }
    if (receipt?.ok === false && receipt.reason === 'duplicate') return stop('duplicate', 'unresolved');
    if (!matchingReceipt(receipt, { account, attempt, estimate, minExpiresAt })) return stop('reservation-unconfirmed', 'unresolved');

    async function release(reason, anotherCredit) {
        const released = await ledgerWithin((ledgerSignal) =>
            ledger.releaseNoCharge(attempt, { signal: ledgerSignal }), ledgerTimeoutMs);
        if (released?.ok !== true) return stop('release-unconfirmed', 'unresolved');
        return anotherCredit && !signal?.aborted ? { outcome: 'released', reason, next: 'another-credit-only' }
            : { outcome: 'released', reason, next: 'stop' };
    }
    const grantExpiresAt = receipt.expiresAt;
    const checkLease = (remainingMs) => {
        try {
            const now = clock.now();
            const limit = now + remainingMs + EXPIRY_MARGIN_MS;
            if (!validAmount(now) || !validAmount(limit)) return 'invalid-clock';
            return limit > grantExpiresAt ? 'lease-too-short' : null;
        } catch { return 'invalid-clock'; }
    };
    if (signal?.aborted) return release('caller-aborted', false);
    const initialLeaseError = checkLease(timeoutMs);
    if (initialLeaseError) return release(initialLeaseError, initialLeaseError === 'lease-too-short');

    const result = await prepareAndDispatch({ prepare, openWire, selected, callerSignal: signal, timeoutMs, checkLease });
    if (result?.kind === NOT_DISPATCHED) return release(result.reason, result.reason === 'lease-too-short');
    if (result?.kind === 'confirmed-no-charge') {
        return release(signal?.aborted ? 'caller-aborted' : 'confirmed-no-charge', !signal?.aborted);
    }
    if (result?.kind !== 'charged' || !validAmount(result.actualMicros)) {
        const reason = result?.kind === 'ambiguous' && ['caller-aborted', 'provider-timeout', 'provider-error'].includes(result.reason)
            ? result.reason : 'provider-charge-unknown';
        return stop(reason, 'unresolved');
    }

    const estimateExceeded = result.actualMicros > estimate;
    const settled = await ledgerWithin((ledgerSignal) =>
        ledger.settle(attempt, result.actualMicros, { signal: ledgerSignal }), ledgerTimeoutMs);
    if (settled?.ok !== true) return { ...stop('settlement-unconfirmed', 'unresolved'), estimateExceeded };
    return { outcome: 'settled', next: 'stop', actualMicros: result.actualMicros, estimateExceeded, value: result.value };
}

module.exports = { dispatchManagedCredit, CREDIT_DISPATCH_CONTRACT_VERSION };
