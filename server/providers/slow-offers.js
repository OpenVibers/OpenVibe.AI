'use strict';
/**
 * Offers too slow for a person who waits (12-23: Gemini's free Gemma 4 26B answered 829 times in a week and ran into the
 * 30 s timeout 1,230 times; its median answer took 23 s, and a timeout was retried, so a person waited a minute before
 * the next model was asked). In memory per process, like the empty-answer breaker: a restart measures again.
 * The router keeps one for network offers, server/community one for community machines (keyed 'community', offer key).
 *
 *   note(provider, model, ms)     one attempt's time to its answer; a timeout or a cut is "never" (Infinity)
 *   slow(provider, model)         at least MIN_SAMPLES attempts in the last 30 minutes, and their (lower) median is at or
 *                                 over the limit: an interactive run gives it only the limit, then the next model answers
 *   timedOut(provider, model)     one more real timeout in a row; → how many in a row now
 *   answered(provider, model)     the run of timeouts ends (an answer, or a failure that is not a timeout)
 */
const WINDOW_MS = 30 * 60000;
const MIN_SAMPLES = 4;
const KEEP = 20;

function createSlowOffers({ clock = { now: () => Date.now() }, limitMs = 0 } = {}) {
    const times = new Map();   // provider|model → [{ at, ms }]
    const inRow = new Map();   // provider|model → timeouts in a row
    const keyOf = (provider, model) => `${provider}|${model || ''}`;
    const limit = () => Math.max(0, Number(typeof limitMs === 'function' ? limitMs() : limitMs) || 0);

    function recent(key) {
        const now = clock.now();
        const w = (times.get(key) || []).filter((x) => now - x.at < WINDOW_MS);
        if (w.length) times.set(key, w); else times.delete(key);
        return w;
    }
    function note(provider, model, ms) {
        const key = keyOf(provider, model);
        const w = recent(key);
        w.push({ at: clock.now(), ms: Number.isFinite(Number(ms)) ? Number(ms) : Infinity });
        if (w.length > KEEP) w.splice(0, w.length - KEEP);
        times.set(key, w);
    }
    function slow(provider, model) {
        const cap = limit();
        if (!cap) return false;
        const w = recent(keyOf(provider, model));
        if (w.length < MIN_SAMPLES) return false;
        const sorted = w.map((x) => x.ms).sort((a, b) => a - b);
        return sorted[Math.floor((sorted.length - 1) / 2)] >= cap;
    }
    function timedOut(provider, model) {
        const key = keyOf(provider, model);
        const n = (inRow.get(key) || 0) + 1;
        inRow.set(key, n);
        return n;
    }
    function answered(provider, model) { inRow.delete(keyOf(provider, model)); }

    return { note, slow, timedOut, answered, limit };
}

/**
 * Candidates too slow for a route's callers who wait (2027-01-01: on default.json, Gemini's free Gemma 4 answered 175
 * times in a day in 21 to 24 s and ran into the 30 s limit 160 times; each time the caller waited half a minute and
 * another provider answered). Per route, provider and model, in memory per process like the measure above: a restart
 * measures again. Only interactive attempts are noted, each against the limit it had.
 *
 *   note(route, provider, model, ms, limitMs)   one attempt: late when it took at least LATE_SHARE of its limit, or
 *                                               ran into it (ms Infinity: a timeout or a cut)
 *   behind(route, provider, model)              true while it steps back: at least MIN_SAMPLES recent attempts and at
 *                                               least half of them late. After `pauseMs` one call at a time (the
 *                                               breaker's half-open) takes it in its own place again: an answer in
 *                                               time brings it back, a late one steps it back for another pause.
 */
const ROUTE_WINDOW_MS = 60 * 60000;
const ROUTE_KEEP = 10;
const LATE_SHARE = 0.8;

function createRouteSpeed({ clock = { now: () => Date.now() }, pauseMs = 0 } = {}) {
    const rows = new Map();   // route|provider|model → { w: [{ at, late }], backUntil, trialUntil }
    const keyOf = (route, provider, model) => `${route || ''}|${provider}|${model || ''}`;
    const pause = () => Math.max(0, Number(typeof pauseMs === 'function' ? pauseMs() : pauseMs) || 0);

    function note(route, provider, model, ms, limitMs) {
        if (!pause() || !(Number(limitMs) > 0)) return;
        const key = keyOf(route, provider, model);
        const now = clock.now();
        const row = rows.get(key) || { w: [], backUntil: 0, trialUntil: 0, limit: 0 };
        row.limit = Number(limitMs);
        const late = !Number.isFinite(Number(ms)) || Number(ms) >= LATE_SHARE * Number(limitMs);
        row.w = row.w.filter((x) => now - x.at < ROUTE_WINDOW_MS);
        row.w.push({ at: now, late });
        if (row.w.length > ROUTE_KEEP) row.w.splice(0, row.w.length - ROUTE_KEEP);
        if (row.backUntil) {
            // Stepped back: an answer in time (the trial, or a call it took after the others failed) brings it back
            // with a fresh measure; a late one starts another pause.
            if (late) { row.backUntil = now + pause(); row.trialUntil = 0; }
            else { row.backUntil = 0; row.trialUntil = 0; row.w = [{ at: now, late }]; }
        } else if (row.w.length >= MIN_SAMPLES && row.w.filter((x) => x.late).length * 2 >= row.w.length) {
            row.backUntil = now + pause();
        }
        rows.set(key, row);
    }
    function behind(route, provider, model) {
        if (!pause()) return false;
        const row = rows.get(keyOf(route, provider, model));
        if (!row || !row.backUntil) return false;
        const now = clock.now();
        if (now < row.backUntil || now < row.trialUntil) return true;
        // The pause is over and no trial is out: this call takes it in its own place. If the call never reaches it
        // (an earlier candidate answered), the trial lapses after one more pause and the next call takes it.
        // A call that did reach it holds the trial until its answer or its limit (note): no second caller beside it.
        row.trialUntil = now + Math.max(pause(), row.limit + 1000);
        return false;
    }
    return { note, behind, pause };
}

/**
 * The first-answer limit: aborts the attempt after `ms` unless cleared, which the first
 * streamed delta does. The caller's own signal still cancels it. `stillCut()` is asked again when the limit is reached:
 * what was true when the call started (the next model had a free slot) may not be now, and then the attempt keeps its
 * whole time rather than be cut for a model that would be skipped. → { signal, fired, clear() }
 */
function firstAnswerCut(ms, outer, stillCut = null) {
    const ctl = new AbortController();
    let cleared = false;
    const cut = { fired: false, signal: outer ? AbortSignal.any([outer, ctl.signal]) : ctl.signal, clear: () => { cleared = true; clearTimeout(timer); } };
    const timer = setTimeout(async () => {
        const go = typeof stillCut === 'function' ? await Promise.resolve().then(stillCut).catch(() => false) : true;
        if (!go || cleared) return;
        cut.fired = true;
        ctl.abort();
    }, ms);
    if (timer.unref) timer.unref();
    return cut;
}
module.exports = { createSlowOffers, createRouteSpeed, firstAnswerCut, WINDOW_MS, MIN_SAMPLES, LATE_SHARE };
