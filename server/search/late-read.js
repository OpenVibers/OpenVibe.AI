'use strict';
/**
 * Paid work given up on, without losing what it costs (12-21, the reviews of /v1/find: "timed-out reads settled at zero
 * despite later charges", then "late success or refusal cannot reconcile booked spend after response"). A read or a model
 * step that runs out of time, or that a stopped search stops waiting for, is not stopped, and it may still be charged. So
 * the caller books the most it may cost (its ceiling) the moment it gives up on it, and what it did cost once it ends,
 * also after the answer went out: the answer's charge is a getter, and LATE on the answer is a promise that resolves when
 * every such piece has ended. Whoever settles the money (server/platform/router.js, the batches, monitors, lists and
 * research runs) waits for LATE, at most a minute, and reads the charge then: the actual cost when it is known, the
 * booked ceiling when it is not.
 *
 *   within(work, ms)               → what work answers; past ms, throws { code: 'timeout', late: work }
 *   createLate()                   → { track(work, fn), nested(x, CHARGE, fn), pending(), done() }
 *   seal(target, CHARGE, charge, late, open) → target with [CHARGE] read from charge(), its unconfirmed part from open()
 *                                    and, while work runs, [LATE]; its receipt says the same, `provisional` until then
 *   openOf(x), mark(line, usd, cost, open) → the unconfirmed part of a charge, and a receipt line that says so
 *   settledCharge(x, CHARGE, { waitMs }) → x's charge once its late work has ended (or waitMs passed)
 *   costOfFailure(err)             → what a failed model step cost, or null when nobody can say
 */
const TIMED_OUT = Symbol('timed out');
/** On an answer or an error with work still running: resolves when it has all ended, its charge then final. */
const LATE = Symbol.for('openvibe.search.late');
const LATE_WAIT_MS = 60000;
/** On an answer or an error: the part of its charge no provider confirmed (what a broken line may have cost), while it stands. */
const OPEN = Symbol.for('openvibe.search.open');
/** That part of an answer, an error or a model call's result (unresolved_usd there, deep-dive/llm.js). */
const openOf = (x) => Math.max(0, Number(x && (x[OPEN] != null ? x[OPEN] : x.unresolved_usd)) || 0);
/** A receipt line's money: what it cost and, beside it, the part nobody confirmed. A line with none carries neither mark. */
function mark(line, usd, cost, open = 0) {
    line.cost_usd = usd(cost);
    delete line.unresolved; delete line.unresolved_usd;
    if (usd(open) > 0) Object.assign(line, { unresolved: true, unresolved_usd: usd(open) });
    return line;
}

function within(work, ms) {
    // The timer holds the process while it runs (it is cleared the moment the work ends): an unref'd one let a process with
    // nothing else to wait for end before the limit ever fired, the read neither answered nor given up on.
    let timer = null;
    const limit = new Promise((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), ms); });
    return Promise.race([work, limit]).then((x) => {
        if (x !== TIMED_OUT) { clearTimeout(timer); return x; }
        throw Object.assign(new Error('read timed out'), { code: 'timeout', late: work });
    }, (err) => { clearTimeout(timer); throw err; });
}

const chargeOf = (x, CHARGE) => (x && x[CHARGE] != null ? Number(x[CHARGE]) || 0 : 0);

/** The work of one answer that ends after it: each piece tells fn its outcome once it ends. */
function createLate() {
    const running = new Set();
    const late = {
        /** fn(answer, error) once work ends; a throwing fn is never the caller's problem. */
        track(work, fn) {
            const p = Promise.resolve(work).then((x) => fn(x, null), (e) => fn(null, e)).catch(() => {}).finally(() => running.delete(p));
            running.add(p);
        },
        /** A nested answer (or error) with late work of its own: once that ends, fn(how its charge moved, how its open part did). */
        nested(x, CHARGE, fn) {
            if (!x || !x[LATE]) return;
            const booked = chargeOf(x, CHARGE), open = openOf(x);
            late.track(x[LATE], () => fn(chargeOf(x, CHARGE) - booked, openOf(x) - open));
        },
        pending: () => running.size > 0,
        /** Resolves when every piece has ended, also the ones a piece added while it ran. */
        async done() { while (running.size) await Promise.all([...running]); },
    };
    return late;
}

/** The receipt's own money: what charge() and open() say now. While paid work still runs it is `provisional`: the most it may come to. */
function bill(receipt, charge, open, running) {
    receipt.cost_usd = charge();
    if (open() > 0) receipt.unresolved_usd = open(); else delete receipt.unresolved_usd;
    if (running) receipt.provisional = true; else delete receipt.provisional;
}

/** target's charge is what charge() says when it is read, open() the part nobody confirmed; with work still running, target[LATE] waits for it. */
function seal(target, CHARGE, charge, late, open = () => 0) {
    Object.defineProperty(target, CHARGE, { get: charge, configurable: true });
    Object.defineProperty(target, OPEN, { get: open, configurable: true });
    const running = Boolean(late && late.pending()), receipt = target.receipt || null;
    if (receipt) bill(receipt, charge, open, running);
    if (running) Object.defineProperty(target, LATE, { value: late.done().then(() => { if (receipt) bill(receipt, charge, open, false); }), configurable: true });
    return target;
}

/** What x was charged once its late work has ended, or waitMs has passed (then the ceilings still booked count). */
async function settledCharge(x, CHARGE, { waitMs = LATE_WAIT_MS } = {}) {
    if (x && x[LATE]) {
        let timer = null;
        await Promise.race([x[LATE], new Promise((resolve) => { timer = setTimeout(resolve, waitMs); if (timer.unref) timer.unref(); })]);
        clearTimeout(timer);
    }
    return chargeOf(x, CHARGE);
}

/** Refusals of our own, made before any model was asked. */
const UNASKED = new Set(['ai.over_budget', 'route.unavailable', 'billing.insufficient_funds']);
/**
 * What a model step that failed cost: the count on its error (deep-dive/llm.js puts one on every error); nothing when it was
 * refused before a model was asked. A line that broke with no count at all is null: nobody can say, so its limit stays
 * booked. It never settles to zero.
 */
function costOfFailure(err) {
    const told = err && err.cost_usd;
    if (told != null && Number.isFinite(Number(told))) return Math.max(0, Number(told));
    return err && UNASKED.has(err.code) ? 0 : null;
}

module.exports = { costOfFailure, within, createLate, seal, settledCharge, chargeOf, openOf, mark, LATE, OPEN, LATE_WAIT_MS };
