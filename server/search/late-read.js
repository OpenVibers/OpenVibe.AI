'use strict';
/**
 * A page read raced against its time limit, without losing what it costs (12-21, the review of /v1/find: "timed-out reads
 * settled at zero despite later charges"). A read that runs out of time is not stopped, and it may still be charged. So
 * the caller charges the most it may cost (its ceiling) the moment it gives up on it, and, when the read ends before the
 * caller's answer is settled, what it did cost instead.
 *
 *   within(work, ms)              → what work answers; past ms, throws { code: 'timeout', late: work }
 *   whenSettled(work, CHARGE, fn) → fn(what work was charged), on its answer or its error, once it ends
 */
const TIMED_OUT = Symbol('timed out');

function within(work, ms) {
    let timer = null;
    const limit = new Promise((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), ms); if (timer.unref) timer.unref(); });
    return Promise.race([work, limit]).then((x) => {
        if (x !== TIMED_OUT) { clearTimeout(timer); return x; }
        throw Object.assign(new Error('read timed out'), { code: 'timeout', late: work });
    }, (err) => { clearTimeout(timer); throw err; });
}

function whenSettled(work, CHARGE, fn) {
    const chargeOf = (x) => (x && x[CHARGE] != null ? Number(x[CHARGE]) || 0 : 0);
    work.then((x) => fn(chargeOf(x)), (e) => fn(chargeOf(e)));
}

module.exports = { within, whenSettled };
