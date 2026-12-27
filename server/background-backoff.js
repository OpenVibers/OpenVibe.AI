'use strict';

// The existing periodic workers own their scheduling; this shared policy only decides
// whether an individual remote read/submission is due. No retries or requests here.
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const PAUSES = [1, 2, 5, 15, 30, 60].map((n) => n * MINUTE);

function retryAfterMs(header, now) {
    if (header == null || String(header).trim() === '') return 0;
    const raw = String(header).trim();
    // The sender cannot turn a temporary refusal into an indefinite pause. Honor either
    // representation, but never beyond a one-hour provider-requested wait.
    if (/^\d+$/.test(raw)) return Math.min(HOUR, Number(raw) * 1000);
    const ms = Date.parse(raw) - now;
    return Number.isFinite(ms) && ms > 0 ? Math.min(HOUR, ms) : 0;
}

function createBackgroundBackoff({ clock = { now: () => Date.now() }, random = Math.random, log = console, label }) {
    const failures = new Map();
    const pending = new Set();

    function report(key, state, now) {
        if (now - state.loggedAt < HOUR) return;
        state.loggedAt = now;
        log.warn?.(`${label} ${key}: still unavailable (${state.count} failures) — ${state.reason}`);
    }
    function due(key) {
        const state = failures.get(key);
        if (state) report(key, state, clock.now());
        return !pending.has(key) && (!state || clock.now() >= state.until);
    }
    function begin(key) {
        if (!due(key)) return false;
        pending.add(key);
        return true;
    }
    function failed(key, err) {
        const now = clock.now();
        const prev = failures.get(key);
        const count = (prev ? prev.count : 0) + 1;
        const delay = PAUSES[Math.min(count, PAUSES.length) - 1];
        const jitter = Math.max(0, Math.min(1, Number(random()) || 0)) * 0.05 * delay;
        const until = now + Math.max(Math.ceil(delay + jitter), retryAfterMs(err && err.retryAfter, now));
        const status = Number(err && err.upstreamStatus);
        const code = String(err && err.code || '');
        // HTTP status and stable error codes only: no provider body, URL, token or request.
        const reason = Number.isInteger(status) && status >= 400 && status <= 599 ? `HTTP ${status}`
            : /^[a-z][a-z0-9_.-]{1,79}$/.test(code) ? code : 'request failed';
        const state = { count, until, loggedAt: prev ? prev.loggedAt : now, reason };
        failures.set(key, state);
        if (!prev) log.warn?.(`${label} ${key}: unavailable (1 failure) — ${reason}`);
        else report(key, state, now);
        return until;
    }
    function succeeded(key) {
        const state = failures.get(key);
        if (state) log.log?.(`${label} ${key}: recovered after ${state.count} failures`);
        failures.delete(key);
    }
    function end(key) { pending.delete(key); }
    function paused() {
        return [...failures.keys()].filter((key) => !due(key));
    }
    return { due, begin, failed, succeeded, end, paused };
}

module.exports = { createBackgroundBackoff, retryAfterMs };
