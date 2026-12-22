'use strict';
/**
 * The host's local model is one shared service (plan new 243): every app's work waits for the same slot. This keeps
 * the account of who used it, and (only when the owner sets AI_LOCAL_LLM_CALLER_BUDGETS) a budget of local model
 * seconds per caller per window, so one app's backlog cannot take the whole model from the others.
 *
 * A caller is the first-party service by its id (`search`, `live`, …), `app` for developer apps, `person` for people
 * and `other` for anything else. People and apps are counted together, never by id: the account is for operators.
 *
 * The budget spec: `search=600,live=120,*=300` (seconds per window; `*` is every caller not named). Empty is off:
 * every caller is admitted, as before. A caller over its budget is skipped on the local offer with `local_budget`;
 * the next offer answers, exactly as when the model is busy.
 */

const SERVICE_ID_RE = /^[a-z][a-z0-9_.-]{0,40}$/;

function parseBudgets(spec) {
    const out = new Map();
    for (const part of String(spec || '').split(',')) {
        const m = part.trim().match(/^([a-z*][a-z0-9_.*-]{0,40})\s*=\s*(\d+(?:\.\d+)?)$/);
        if (!m) continue;
        out.set(m[1], Number(m[2]));
    }
    return out;
}

function callerOf(ctx = {}) {
    const type = ctx && ctx.requesterType;
    if (type === 'service') {
        const id = String(ctx.requesterId || '').toLowerCase();
        return SERVICE_ID_RE.test(id) ? id : 'other';
    }
    if (type === 'app') return 'app';
    if (type === 'user') return 'person';
    return 'other';
}

function createLocalShare({ budgets = '', windowSeconds = 3600, now = () => Date.now() } = {}) {
    const limits = parseBudgets(budgets);
    const windowMs = Math.max(1, Number(windowSeconds) || 3600) * 1000;
    const callers = new Map();   // caller -> { calls, busyMs, refused, windowStart, windowMs }

    function entry(caller) {
        let e = callers.get(caller);
        if (!e) { e = { calls: 0, busyMs: 0, refused: 0, windowStart: now(), windowMs: 0 }; callers.set(caller, e); }
        if (now() - e.windowStart >= windowMs) { e.windowStart = now(); e.windowMs = 0; }
        return e;
    }

    function budgetOf(caller) {
        if (limits.has(caller)) return limits.get(caller);
        if (limits.has('*')) return limits.get('*');
        return null;
    }

    /** → { ok: true } or { ok: false, why } when the caller's local seconds for this window are spent. */
    function admit(ctx) {
        const caller = callerOf(ctx);
        const budget = budgetOf(caller);
        if (budget == null) return { ok: true, caller };
        const e = entry(caller);
        if (e.windowMs < budget * 1000) return { ok: true, caller };
        e.refused++;
        return { ok: false, caller, why: `${caller} has used its ${budget} s of the local model for this window` };
    }

    /** The slot was held for ms by this caller's call (answered or not). */
    function record(ctx, ms) {
        const e = entry(callerOf(ctx));
        const spent = Math.max(0, Number(ms) || 0);
        e.calls++;
        e.busyMs += spent;
        e.windowMs += spent;
    }

    /** Per caller: calls, seconds held, refusals, this window's seconds and the budget (null: none). */
    function snapshot() {
        return [...callers.keys()].sort().map((caller) => {
            const e = entry(caller);
            return { caller, calls: e.calls, seconds: e.busyMs / 1000, refused: e.refused,
                window_seconds: e.windowMs / 1000, budget_seconds: budgetOf(caller) };
        });
    }

    return { admit, record, snapshot, enabled: limits.size > 0 };
}

module.exports = { createLocalShare, parseBudgets, callerOf };
