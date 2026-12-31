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
module.exports = { createSlowOffers, firstAnswerCut, WINDOW_MS, MIN_SAMPLES };
