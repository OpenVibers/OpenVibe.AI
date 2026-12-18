'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { performance } = require('node:perf_hooks');
const { dispatchManagedCredit, CREDIT_DISPATCH_CONTRACT_VERSION } = require('../server/budget/dispatch-admission');

const initialNow = Date.UTC(2026, 11, 17);
const binding = Object.freeze({ provider: 'test-provider', credential: 'test-route-key-id', account: 'test-billed-org' });
const candidate = Object.freeze({ provider: binding.provider, credential: binding.credential, funding: 'managed-credit' });
const deferred = () => {
    let resolve;
    const value = new Promise((r) => { resolve = r; });
    return { resolve, value };
};

function fixture({ hooks = {}, prepare = async (selected) => ({ ...selected, request: 'bounded-fixture' }),
    invoke = async () => ({ kind: 'charged', actualMicros: 20, value: 'test-result' }) } = {}) {
    const calls = [];
    const holds = new Map();
    const sent = [];
    const wireCalls = [];
    let now = initialNow;
    const ledger = {
        dispatchContract: CREDIT_DISPATCH_CONTRACT_VERSION,
        async reserve(req, { signal }) {
            calls.push(['reserve', req]);
            if (holds.has(req.attempt)) return { ok: false, reason: 'duplicate' };
            const lease = { ok: true, grant: 'test-grant', expiresAt: req.minExpiresAt, account: req.account, attempt: req.attempt, estimate: req.estimate };
            holds.set(req.attempt, 'held');
            return hooks.reserve ? await hooks.reserve(lease, req, signal) : lease;
        },
        async settle(attempt, actual, { signal }) {
            calls.push(['settle', attempt, actual]);
            if (hooks.settle) return hooks.settle(attempt, actual, signal);
            holds.set(attempt, 'settled');
            return { ok: true };
        },
        async releaseNoCharge(attempt, { signal }) {
            calls.push(['release', attempt]);
            if (hooks.release) return hooks.release(attempt, signal);
            holds.set(attempt, 'released');
            return { ok: true };
        },
    };
    const run = (more = {}) => dispatchManagedCredit({
        enabled: true, ledger, binding, candidate, attempt: 'run-71.step-2.credit-1', estimate: 40, timeoutMs: 250,
        clock: { now: () => now }, prepare,
        openWire: (request) => { sent.push(request.signal); wireCalls.push(request); return invoke(request); }, ...more,
    });
    return { ledger, run, calls, holds, sent, wireCalls, advance: (ms) => { now += ms; } };
}
const next = (result) => [result.outcome, result.reason, result.next];

test('default-off touches neither the ledger nor provider, and a pre-v1 ledger cannot reserve', async () => {
    const f = fixture();
    assert.deepEqual(next(await f.run({ enabled: false })), ['blocked', 'disabled', 'stop']);
    assert.deepEqual(next(await f.run({ enabled: '1' })), ['blocked', 'disabled', 'stop']);
    assert.deepEqual(next(await f.run({ ledger: { ...f.ledger, dispatchContract: undefined } })), ['blocked', 'ledger-contract', 'stop']);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.sent, []);
});

test('only a bound managed credential and a positive exact priced cap can request an admission', async () => {
    const f = fixture();
    assert.equal((await f.run({ candidate: { ...candidate, credential: 'other-org' } })).reason, 'billing-binding');
    assert.equal((await f.run({ candidate: { ...candidate, funding: 'byok' } })).reason, 'billing-binding');
    assert.equal((await f.run({ binding: { ...binding, provider: 'other-provider' } })).reason, 'billing-binding');
    for (const estimate of [0, -1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
        assert.equal((await f.run({ estimate })).reason, 'invalid-attempt');
    }
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.sent, []);
});

test('provider is not touched until the atomic lease arrives; record the full bill, including overruns', async () => {
    const pending = deferred();
    const f = fixture({ hooks: { reserve: async (lease) => { await pending.value; return lease; } },
        invoke: async () => ({ kind: 'charged', actualMicros: 55, value: 'fixture' }) });
    const run = f.run();
    await Promise.resolve();
    assert.equal(f.calls[0][0], 'reserve');
    const requested = f.calls[0][1];
    assert.equal(requested.minExpiresAt, initialNow + 1250);
    assert.deepEqual(f.sent, []);
    pending.resolve();
    assert.deepEqual(await run, { outcome: 'settled', next: 'stop', estimateExceeded: true, actualMicros: 55, value: 'fixture' });
    assert.deepEqual(f.calls[1], ['settle', requested.attempt, 55]);
    assert.equal(f.wireCalls[0].account, binding.account);
    assert.equal(f.wireCalls[0].credential, binding.credential);
    assert.equal(f.wireCalls[0].request, 'bounded-fixture');
});

test('concurrent or later replays of the same durable attempt invoke and settle exactly once', async () => {
    const barrier = deferred();
    const f = fixture({ hooks: { reserve: async (lease) => { await barrier.value; return lease; } } });
    const survivor = f.run();
    const duplicate = await f.run();
    assert.deepEqual(next(duplicate), ['unresolved', 'duplicate', 'stop']);
    assert.equal(f.sent.length, 0);
    barrier.resolve();
    assert.equal((await survivor).outcome, 'settled');
    assert.equal((await f.run()).reason, 'duplicate');
    assert.equal(f.sent.length, 1);
    assert.equal(f.calls.filter(([name]) => name === 'settle').length, 1);
});

test('only authoritative insufficiency suggests another credit lane; unknown and wrong leases stop', async () => {
    const low = fixture({ hooks: { reserve: async () => ({ ok: false, reason: 'insufficient', nextEligibleAt: initialNow + 86400000 }) } });
    assert.deepEqual(await low.run(), { outcome: 'declined', reason: 'insufficient', next: 'another-credit-only', nextEligibleAt: initialNow + 86400000 });
    assert.equal(low.sent.length, 0);
    for (const reserve of [async () => { throw Error('unknown commit'); }, async () => ({ ok: false, reason: 'unknown' }),
        async (lease) => ({ ...lease, account: 'other-org' }), async (lease) => ({ ...lease, expiresAt: lease.expiresAt - 1 })]) {
        const f = fixture({ hooks: { reserve } });
        assert.deepEqual(next(await f.run()), ['unresolved', 'reservation-unconfirmed', 'stop']);
        assert.equal(f.sent.length, 0);
        assert.deepEqual(f.calls.map(([method]) => method), ['reserve'], 'uncertain reservation is not released');
    }
});

test('if the verified lease loses its full timeout window, never open the wire and release locally', async () => {
    const f = fixture({ hooks: { reserve: async (lease) => { f.advance(1); return lease; } } });
    assert.deepEqual(next(await f.run()), ['released', 'lease-too-short', 'another-credit-only']);
    assert.equal(f.sent.length, 0);
    assert.deepEqual(f.calls.map(([name]) => name), ['reserve', 'release']);
});

test('cancel before reserve has no effect; cancel after reserve but before wire releases without another lane', async () => {
    const early = fixture();
    assert.equal((await early.run({ signal: AbortSignal.abort() })).reason, 'caller-aborted');
    assert.deepEqual(early.calls, []);
    const controller = new AbortController();
    const f = fixture({ hooks: { reserve: async (lease) => { controller.abort(); return lease; } } });
    assert.deepEqual(next(await f.run({ signal: controller.signal })), ['released', 'caller-aborted', 'stop']);
    assert.equal(f.sent.length, 0);
    assert.deepEqual(f.calls.map(([name]) => name), ['reserve', 'release']);
});

test('charge uncertainty is neither a release nor a credential fallback', async () => {
    for (const invoke of [async () => { throw Error('socket gone'); }, async () => ({ status: 429 }),
        async () => ({ kind: 'charged', actualMicros: NaN }), async () => ({ kind: 'charged' })]) {
        const f = fixture({ invoke });
        const r = await f.run();
        assert.equal(r.outcome, 'unresolved');
        assert.equal(r.next, 'stop');
        assert.deepEqual(f.calls.map(([name]) => name), ['reserve']);
        assert.equal(f.sent.length, 1);
    }
});

test('only an explicit confirmed-no-charge result can release a dispatched attempt; failed release stays held', async () => {
    const invoke = async () => ({ kind: 'confirmed-no-charge' });
    const f = fixture({ invoke });
    assert.deepEqual(next(await f.run()), ['released', 'confirmed-no-charge', 'another-credit-only']);
    assert.deepEqual(f.calls.map(([name]) => name), ['reserve', 'release']);
    const blocked = fixture({ invoke, hooks: { release: async () => ({ ok: false }) } });
    assert.deepEqual(next(await blocked.run()), ['unresolved', 'release-unconfirmed', 'stop']);
});

test('a local provider deadline remains bounded even if the adapter never resolves, and does not release the hold', async () => {
    const f = fixture({ invoke: () => new Promise(() => {}) });
    assert.deepEqual(next(await f.run({ timeoutMs: 15 })), ['unresolved', 'provider-timeout', 'stop']);
    assert.equal(f.sent[0].aborted, true);
    assert.deepEqual(f.calls.map(([name]) => name), ['reserve']);
});

test('a failed settlement does not replay the request or lose the upper-bound mismatch signal', async () => {
    const f = fixture({ invoke: async () => ({ kind: 'charged', actualMicros: 500 }), hooks: {
        settle: async () => { throw Error('ledger no response'); },
    } });
    assert.deepEqual(await f.run(), { outcome: 'unresolved', reason: 'settlement-unconfirmed', next: 'stop', estimateExceeded: true });
    assert.equal(f.sent.length, 1);
    assert.deepEqual(f.calls.map(([name]) => name), ['reserve', 'settle']);
});

test('caller cancellation after dispatch aborts the adapter but keeps ambiguous usage held', async () => {
    const controller = new AbortController();
    const opened = deferred();
    const f = fixture({ invoke: () => { opened.resolve(); return new Promise(() => {}); } });
    const pending = f.run({ signal: controller.signal });
    await opened.value;
    controller.abort();
    assert.deepEqual(next(await pending), ['unresolved', 'caller-aborted', 'stop']);
    assert.equal(f.sent[0].aborted, true);
    assert.deepEqual(f.calls.map(([name]) => name), ['reserve']);
});

test('an adapter that finishes preparation after the local timeout cannot open the wire later', async () => {
    const pending = deferred();
    let prepareSignal;
    const f = fixture({ prepare: async (selected) => {
        prepareSignal = selected.signal;
        await pending.value;
        return { ...selected, request: 'expired-work' };
    } });
    assert.deepEqual(next(await f.run({ timeoutMs: 15 })), ['released', 'prepare-timeout', 'stop']);
    assert.ok(prepareSignal.aborted);
    assert.deepEqual(f.calls.map(([name]) => name), ['reserve', 'release']);
    pending.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(f.sent, [], 'late async preparation no longer has wire admission');
});

test('grant expiry or caller cancellation during delayed preparation prevents the outbound call', async () => {
    const advanced = fixture({ prepare: async (selected) => {
        await Promise.resolve();
        advanced.advance(2000);
        return { ...selected, request: 'expired-grant' };
    } });
    assert.deepEqual(next(await advanced.run()), ['released', 'lease-too-short', 'another-credit-only']);
    assert.deepEqual(advanced.sent, []);
    const controller = new AbortController();
    const pending = deferred();
    const preparationStarted = deferred();
    const f = fixture({ prepare: async (selected) => {
        preparationStarted.resolve();
        await pending.value;
        return { ...selected, request: 'cancelled' };
    } });
    const result = f.run({ signal: controller.signal });
    await preparationStarted.value;
    controller.abort();
    assert.deepEqual(next(await result), ['released', 'caller-aborted', 'stop']);
    pending.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(f.sent, []);
});

test('the one-shot wire admission rejects a prepared account or credential rebind', async () => {
    for (const change of [{ provider: 'different-provider' }, { credential: 'different-credential' }, { account: 'different-org' }]) {
        const f = fixture({ prepare: async (selected) => ({ ...selected, ...change, request: 'malformed' }) });
        assert.deepEqual(next(await f.run()), ['released', 'prepared-binding', 'stop']);
        assert.deepEqual(f.sent, []);
        assert.deepEqual(f.calls.map(([name]) => name), ['reserve', 'release']);
    }
});

test('a timed-out reservation does not dispatch, retry, or release even if the write later succeeds', async () => {
    const pending = deferred();
    let reserveSignal;
    const f = fixture({ hooks: { reserve: async (lease, _req, signal) => {
        reserveSignal = signal;
        await pending.value;
        return lease;
    } } });
    assert.deepEqual(next(await f.run({ ledgerTimeoutMs: 15 })), ['unresolved', 'reservation-unconfirmed', 'stop']);
    assert.ok(reserveSignal.aborted);
    pending.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(f.sent, []);
    assert.deepEqual(f.calls.map(([name]) => name), ['reserve']);
});

test('timed-out settle and release responses are unresolved, not refunds or another provider lane', async () => {
    for (const action of ['settle', 'release']) {
        const pending = deferred();
        let ledgerSignal;
        const hang = async (...args) => {
            ledgerSignal = args.at(-1);
            await pending.value;
            return { ok: true };
        };
        const f = fixture({ hooks: { [action]: hang }, invoke: async () => action === 'settle'
            ? { kind: 'charged', actualMicros: 8 } : { kind: 'confirmed-no-charge' } });
        assert.deepEqual(next(await f.run({ ledgerTimeoutMs: 15 })), ['unresolved', action === 'settle'
            ? 'settlement-unconfirmed' : 'release-unconfirmed', 'stop']);
        assert.ok(ledgerSignal.aborted);
        assert.equal(f.sent.length, 1);
        pending.resolve();
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(f.calls.map(([name]) => name), ['reserve', action]);
    }
});

test('the monotonic deadline may expire before the queued ledger call can start', async (t) => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const f = fixture();
    const run = f.run({ ledgerTimeoutMs: 100 });
    now = 100; // the callback is still queued; the wall-clock timer has not executed
    assert.deepEqual(next(await run), ['unresolved', 'reservation-unconfirmed', 'stop']);
    assert.deepEqual(f.calls, [], 'do not start a queued reservation after its cutoff');
    assert.deepEqual(f.sent, []);
});

test('a ledger result arriving at cutoff cannot admit a wire or another credit lane even if timers are delayed', async (t) => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    for (const insufficient of [false, true]) {
        now = 0;
        let reserveSignal;
        const f = fixture({ hooks: { reserve: async (lease, req, signal) => {
            reserveSignal = signal;
            now = 100;
            return insufficient ? { ok: false, reason: 'insufficient', account: req.account, attempt: req.attempt, estimate: req.estimate } : lease;
        } } });
        assert.deepEqual(next(await f.run({ ledgerTimeoutMs: 100 })), ['unresolved', 'reservation-unconfirmed', 'stop']);
        assert.equal(reserveSignal.aborted, true);
        assert.deepEqual(f.calls.map(([name]) => name), ['reserve']);
        assert.deepEqual(f.sent, []);
    }
});

test('a late transport result is ambiguous even when its promise beats an overdue timer', async (t) => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    for (const result of [{ kind: 'confirmed-no-charge' }, { kind: 'charged', actualMicros: 8 }]) {
        now = 0;
        const nextProvider = fixture();
        const f = fixture({ invoke: async () => {
            now = 100; // exactly at deadline; promise reactions run before wall-clock timers
            return result;
        } });
        const outcome = await f.run({ timeoutMs: 100 });
        if (outcome.next === 'another-credit-only') await nextProvider.run();
        assert.deepEqual(next(outcome), ['unresolved', 'provider-timeout', 'stop']);
        assert.equal(f.sent[0].aborted, true);
        assert.deepEqual(f.calls.map(([name]) => name), ['reserve'], 'late charge or no-charge does not settle or release the hold');
        assert.deepEqual(nextProvider.calls, [], 'the outer policy cannot try a follow-on provider');
    }
});

test('lease verification cannot start the wire if time expires during the synchronous last check', async (t) => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    let clockReads = 0;
    const f = fixture();
    const outcome = await f.run({ timeoutMs: 100, clock: { now: () => {
        if (++clockReads === 3) now = 100;
        return initialNow;
    } } });
    assert.deepEqual(next(outcome), ['released', 'prepare-timeout', 'stop']);
    assert.deepEqual(f.calls.map(([name]) => name), ['reserve', 'release']);
    assert.deepEqual(f.sent, [], 'the lease was checked but its local time window already ended');
});
