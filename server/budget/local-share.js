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
 * every caller is admitted, as before, and nothing is written. A caller over its budget is skipped on the local
 * offer with `local_budget`; the next offer answers, exactly as when the model is busy.
 *
 * The rules that keep a budget a budget:
 * - It is decided when the slot is claimed (claim), not when the request first looked at the offer: work that waited
 *   in the queue, or was handed the slot by another call, is checked again at that moment.
 * - A caller's use is what it settled in this window plus what its calls still holding the slot have held so far,
 *   so a second lane (AI_LOCAL_LLM_CONCURRENCY > 1) or a hand-off while a sibling still runs sees the sibling's time.
 * - Windows are fixed (epoch-aligned, AI_LOCAL_LLM_BUDGET_WINDOW_S): a hold that crosses a boundary is split, each
 *   part counted in the window it fell in.
 * - Budgeted callers' settled time is kept in ai_local_model_usage, so a restart does not hand every caller a fresh
 *   window; until that ledger has been read, budgeted callers are not admitted. A write that fails is kept and
 *   tried again with the next write and at flush(), which rejects while any settled time is still unwritten. Each
 *   write is the window's whole settled time and never lowers the row, so a write that landed although its reply was
 *   lost (the database client's query timeout) and is sent again does not count the same time twice.
 * - Calls are counted when one is sent to the model (send), once per send; the seconds are how long the slot was
 *   held, sent or not. The first send is the claim's; every later one for the same ticket (the pool's retry, or the
 *   adapter asking again, e.g. a Link machine and then the host's own server) is decided at that moment, and is not
 *   sent once the caller's time is spent.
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
    // A developer app's run is its project's (server/auth.js: requester { type: 'project' }, ctx.appRun); a batch's
    // principal says 'app'. Both are `app`, so a budget for apps holds on every path.
    if ((ctx && ctx.appRun) || type === 'project' || type === 'app') return 'app';
    if (type === 'service') {
        const id = String(ctx.requesterId || '').toLowerCase();
        return SERVICE_ID_RE.test(id) ? id : 'other';
    }
    if (type === 'user') return 'person';
    return 'other';
}

function createLocalShare({ budgets = '', windowSeconds = 3600, now = () => Date.now(), db = null, log = console } = {}) {
    const limits = parseBudgets(budgets);
    const enabled = limits.size > 0;
    const windowMs = Math.max(1, Number(windowSeconds) || 3600) * 1000;
    const windowOf = (t) => Math.floor(t / windowMs) * windowMs;
    const totals = new Map();   // caller -> { calls, heldMs, refused } since this process started (/metrics)
    const ledger = new Map();   // window start -> Map(caller -> settled ms in that window)
    const active = new Set();   // tickets still holding the slot: { caller, since, budget }
    let loaded = !enabled || !db;   // nothing to read when budgets are off or there is no database
    let loading = null;
    let writes = Promise.resolve();
    const unwritten = new Map();   // `${window}|${caller}` -> { caller, w, ms }: the window's settled ms, not yet written
    const stored = new Map();      // `${window}|${caller}` -> the ms the ledger is known to hold (read back or written)
    const startedAt = now();   // the calls, seconds and refusals in snapshot() count from here

    function total(caller) {
        let e = totals.get(caller);
        if (!e) { e = { calls: 0, heldMs: 0, refused: 0 }; totals.set(caller, e); }
        return e;
    }

    function budgetOf(caller) {
        if (limits.has(caller)) return limits.get(caller);
        if (limits.has('*')) return limits.get('*');
        return null;
    }

    /** The budget in whole milliseconds: the one number every decision and the console's view compare with. */
    const budgetMs = (budget) => Math.round(budget * 1000);

    function forget(t) {
        const current = windowOf(t);
        for (const w of ledger.keys()) if (w < current) ledger.delete(w);
        for (const key of stored.keys()) if (Number(key.split('|')[0]) < current && !unwritten.has(key)) stored.delete(key);
    }

    /** Settled plus still-held milliseconds of this caller in the window that holds t. */
    function usedMs(caller, t) {
        const w = windowOf(t);
        let ms = (ledger.get(w) && ledger.get(w).get(caller)) || 0;
        for (const k of active) if (k.caller === caller) ms += Math.max(0, t - Math.max(k.since, w));
        return ms;
    }

    /** Reads this and later windows' settled time back from the ledger (once; again after a failed read). */
    function ready() {
        if (loaded) return Promise.resolve();
        if (!loading) {
            loading = (async () => {
                const t = now();
                const rows = await db.prepare('SELECT caller, window_start, held_ms FROM ai_local_model_usage WHERE window_ms = ? AND window_start >= ?')
                    .all(windowMs, windowOf(t));
                for (const r of rows || []) {
                    const w = Number(r.window_start);
                    if (!ledger.has(w)) ledger.set(w, new Map());
                    ledger.get(w).set(r.caller, Number(r.held_ms) || 0);
                    stored.set(`${w}|${r.caller}`, Number(r.held_ms) || 0);
                }
                loaded = true;
            })().catch((err) => {
                log.warn(`[ai] the local model's budget ledger could not be read: ${err && err.message}`);
            }).finally(() => { loading = null; });
        }
        return loading;
    }

    function refuse(caller, why) {
        total(caller).refused++;
        return { ok: false, caller, why };
    }

    function verdict(ctx, { count = true } = {}) {
        const caller = callerOf(ctx);
        const budget = budgetOf(caller);
        const no = (why) => (count ? refuse(caller, why) : { ok: false, caller, why });
        if (budget == null) return { ok: true, caller, budget };
        if (!loaded) return no(`${caller}'s local model budget cannot be checked: its ledger has not been read`);
        if (usedMs(caller, now()) >= budgetMs(budget)) return no(`${caller} has used its ${budget} s of the local model for this window`);
        return { ok: true, caller, budget };
    }

    /**
     * Read-only: would the local offer take this caller now? Counts no refusal. The router's "can another model answer?"
     * (a person who waits, server/providers/index.js anotherCanAnswer) asks it, so a spent budget is not counted on.
     */
    function would(ctx) {
        return verdict(ctx, { count: false }).ok;
    }

    /** A look before waiting for the slot, so a caller already over its budget does not queue for nothing. */
    function admit(ctx) {
        const v = verdict(ctx);
        return v.ok ? { ok: true, caller: v.caller } : v;
    }

    /**
     * The decision itself, synchronous with taking the slot: → { ok: true, ticket } (the caller now holds the slot
     * until settle(ticket)) or { ok: false, why }.
     */
    function claim(ctx) {
        const v = verdict(ctx);
        if (!v.ok) return v;
        const ticket = { caller: v.caller, since: now(), budget: v.budget };
        active.add(ticket);
        return { ok: true, caller: v.caller, ticket };
    }

    /** Whether the ticket's caller still has time left, for sending the same work again (a retry). */
    function within(ticket) {
        if (!ticket || ticket.budget == null) return true;
        return usedMs(ticket.caller, now()) < budgetMs(ticket.budget);
    }

    /**
     * One request about to be sent to the model under this ticket → true (sent, counted as a call) or false (not
     * sent: the caller's time is spent, counted as a refusal). The first is the claim's own; each later one is
     * decided now, with no await between this and the send.
     */
    function send(ticket) {
        if (!ticket) return true;
        if (ticket.sends > 0 && !within(ticket)) { total(ticket.caller).refused++; return false; }
        ticket.sends = (ticket.sends || 0) + 1;
        total(ticket.caller).calls++;
        return true;
    }

    /**
     * Writes every window total not yet in the ledger; one that fails stays for the next try. Never rejects. A total is
     * this process's whole settled time in that window (the row read back at ready(), plus what it settled since), and
     * the row keeps the larger of what it holds and what is written: sending the same total again changes nothing.
     */
    async function drain() {
        for (const [key, part] of [...unwritten]) {
            unwritten.delete(key);
            try {
                await db.prepare(`INSERT INTO ai_local_model_usage (caller, window_ms, window_start, held_ms, updated_at) VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT (caller, window_ms, window_start) DO UPDATE SET held_ms = GREATEST(ai_local_model_usage.held_ms, excluded.held_ms), updated_at = excluded.updated_at`)
                    .run(part.caller, windowMs, part.w, part.ms, new Date(now()).toISOString());
                stored.set(key, Math.max(stored.get(key) || 0, part.ms));
            } catch (err) {
                // Settled again while this write was failing: the newer total already holds this one.
                if (!unwritten.has(key)) unwritten.set(key, part);
                log.warn(`[ai] the local model's budget ledger could not be written (kept, tried again): ${err && err.message}`);
            }
        }
    }

    /** Settled ms the ledger does not hold yet. */
    const missingMs = () => [...unwritten].reduce((n, [key, p]) => n + Math.max(0, p.ms - (stored.get(key) || 0)), 0);

    function persist(caller, w, totalMs) {
        unwritten.set(`${w}|${caller}`, { caller, w, ms: totalMs });
        writes = writes.then(drain);
    }

    /** The ticket gave the slot back: its hold is settled, each part in the window it fell in. */
    function settle(ticket) {
        if (!ticket || !active.delete(ticket)) return;
        const end = Math.max(ticket.since, now());
        total(ticket.caller).heldMs += end - ticket.since;
        for (let from = ticket.since; from < end;) {
            const w = windowOf(from);
            const to = Math.min(end, w + windowMs);
            if (!ledger.has(w)) ledger.set(w, new Map());
            const byCaller = ledger.get(w);
            byCaller.set(ticket.caller, (byCaller.get(ticket.caller) || 0) + (to - from));
            if (enabled && db && ticket.budget != null) persist(ticket.caller, w, byCaller.get(ticket.caller));
            from = to;
        }
        forget(end);
    }

    /** Resolves when every settled hold so far has been written; tries the unwritten ones again, and rejects if any is left. */
    async function flush() {
        writes = writes.then(drain);
        await writes;
        if (unwritten.size) {
            const ms = missingMs();
            throw Object.assign(new Error(`the local model's budget ledger is missing ${ms / 1000} s of settled time`), { code: 'local_model.ledger_unwritten' });
        }
    }

    /** Per caller: calls, seconds held, refusals, this window's seconds (settled and held) and the budget (null: none). */
    function snapshot(t = now()) {
        const w = ledger.get(windowOf(t));
        const names = new Set([...totals.keys(), ...(w ? w.keys() : []), ...[...active].map((k) => k.caller)]);
        return [...names].sort().map((caller) => {
            const e = totals.get(caller) || { calls: 0, heldMs: 0, refused: 0 };
            return { caller, calls: e.calls, seconds: e.heldMs / 1000, refused: e.refused,
                window_seconds: usedMs(caller, t) / 1000, budget_seconds: budgetOf(caller) };
        });
    }

    /**
     * The operator's view (the AI console's local-model section): snapshot() per caller, plus each caller named in the
     * budget spec that has not used the model yet, what it has left this window and its state: `no_budget`, `within`,
     * `spent` (skipped on the local offer until the window turns) or `unchecked` (its time could not be read back
     * from the ledger, so it is refused). The window's time is read back first, so a restart does not show zero.
     */
    async function report() {
        await ready();
        const round = (s) => Math.round(s * 1000) / 1000;
        const iso = (ms) => new Date(ms).toISOString();
        const t = now();   // one reading of the clock: the window and every caller's time in it
        const seen = snapshot(t);
        const unused = [...limits.keys()].filter((c) => c !== '*' && !seen.some((r) => r.caller === c))
            .map((caller) => ({ caller, calls: 0, seconds: 0, refused: 0, window_seconds: 0, budget_seconds: limits.get(caller) }));
        const callers = [...seen, ...unused].sort((a, b) => (a.caller < b.caller ? -1 : a.caller > b.caller ? 1 : 0)).map((r) => {
            const budget = r.budget_seconds;
            // The same comparison verdict() refuses on, so `spent` is exactly what the next claim is refused for.
            const leftMs = budget == null ? null : budgetMs(budget) - usedMs(r.caller, t);
            const state = budget == null ? 'no_budget' : !loaded ? 'unchecked' : leftMs <= 0 ? 'spent' : 'within';
            return { ...r, seconds: round(r.seconds), window_seconds: round(r.window_seconds),
                left_seconds: budget == null ? null : round(Math.max(0, leftMs) / 1000), state };
        });
        const w = windowOf(t);
        return {
            budgets: enabled ? 'on' : 'off',
            ledger: !enabled ? 'off' : !db ? 'memory' : !loaded ? 'unreadable' : unwritten.size ? 'unwritten' : 'read',
            // Settled time the ledger does not hold yet (a failed write, tried again): a restart now would not see it.
            unwritten_seconds: round(missingMs() / 1000),
            window: { seconds: windowMs / 1000, started_at: iso(w), ends_at: iso(w + windowMs) },
            other_callers_budget_seconds: limits.has('*') ? limits.get('*') : null,
            counted_since: iso(startedAt),
            callers,
            totals: callers.reduce((t, r) => ({ calls: t.calls + r.calls, seconds: round(t.seconds + r.seconds), refused: t.refused + r.refused }),
                { calls: 0, seconds: 0, refused: 0 }),
        };
    }

    return { admit, would, claim, within, send, dispatched: send, settle, ready, flush, snapshot, report, enabled };
}

module.exports = { createLocalShare, parseBudgets, callerOf };
