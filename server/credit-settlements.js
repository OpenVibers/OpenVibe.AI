'use strict';
/**
 * Durable Billing Credit settles (AI Exchange F, P7). A settle the service could not deliver — Billing down,
 * slow, or refusing with a 5xx — is written to `credit_settle_queue` (migrations/0025) with its full body and
 * the same idempotency key, and a background loop retries it with exponential backoff until Billing answers 2xx.
 * A 409 or 422 is a decision, not an outage: the row is marked `review` and never retried. The loop is off in
 * test mode (NODE_ENV=test, the way the memory jobs are) and off while a provider is in a drill, so a drill
 * never writes money; a test drives runOnce() directly.
 *
 * The queue never stores a prompt, an answer or a secret: a settle body is token counts, prices and ids.
 */
const QUIET_MS = 5000;
const MAX_MS = 5 * 60 * 1000;
const BATCH = 20;

// onSettled(info) runs in the transaction that marks a delivered row sent (the community promotion): if it throws,
// the row stays queued and is delivered again under the same key. onSent(row, answer) is told Billing's answer to a
// delivered settle (billing.credit-hold-settle-result@1) after that commit, so the caller that queued it can record
// what Billing really charged; a failure there never undoes the delivery.
function createCreditSettlements({ db, clock = { now: () => Date.now() }, log = console, registry = null, send, onSettled = null, onSent = null, retryMs = QUIET_MS, maxRetryMs = MAX_MS, batch = BATCH }) {
    const iso = (ms) => new Date(ms).toISOString();
    const base = Math.max(1000, Number(retryMs) || QUIET_MS);
    const ceiling = Math.max(base, Number(maxRetryMs) || MAX_MS);
    let timer = null;
    let running = false;
    let reconciling = false;
    const rowFields = 'id, hold_id, request_id, run_id, settle_body, attempts, tries, receipt_binding, receipt_charge_nano, status';

    const parse = (v, fallback) => {
        if (v == null) return fallback;
        if (typeof v === 'object') return v;
        try { return JSON.parse(v); } catch { return fallback; }
    };

    /** Still a provider drill? Money must not move under one (the same guard the memory jobs use). */
    async function drillActive() {
        if (!registry) return false;
        const providers = await registry.listProviders();
        return providers.some((p) => p && p.metadata && (p.metadata.fail || p.metadata.drill));
    }

    /** Keep a failed settle. The id is its idempotency key, so the later delivery pays it exactly once. */
    async function enqueue({ holdId, requestId = null, runId = null, binding = null, body, error = null }) {
        if (!holdId || !body || !body.idempotency_key) return null;
        const now = clock.now();
        // A 409 (the hold is already settled/terminal) or a 422 (Billing refused the body) is a decision, not an
        // outage: keep the row for a person to look at, never retry it.
        const decided = error && (error.status === 409 || error.status === 422);
        const request = requestId == null ? null : String(requestId);
        const run = runId == null ? null : String(runId);
        const wire = JSON.stringify(body);
        const proof = binding == null ? null : JSON.stringify(binding);
        const inserted = await db.prepare(`INSERT INTO credit_settle_queue
            (id, hold_id, request_id, run_id, settle_body, attempts, receipt_binding, status, tries, next_at, last_error, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?::jsonb, ?::jsonb, ?::jsonb, ?, ?, ?::timestamptz, ?, ?::timestamptz, ?::timestamptz)
            ON CONFLICT (id) DO NOTHING`).run(
            body.idempotency_key, holdId, request, run, wire, JSON.stringify(body.attempts || []), proof,
            decided ? 'review' : 'queued', decided ? 1 : 0, iso(now + base),
            error ? String(error.message || error.code || 'settle failed').slice(0, 500) : null, iso(now), iso(now));
        if (!inserted.changes) {
            const same = await db.prepare(`SELECT 1 AS ok FROM credit_settle_queue
                WHERE id = ? AND hold_id = ? AND request_id IS NOT DISTINCT FROM ? AND run_id IS NOT DISTINCT FROM ?
                    AND settle_body = ?::jsonb AND receipt_binding IS NOT DISTINCT FROM ?::jsonb`)
                .get(body.idempotency_key, holdId, request, run, wire, proof);
            if (!same) throw Object.assign(new Error('settlement key already belongs to different evidence'), { status: 409 });
        }
        return body.idempotency_key;
    }

    async function due(limit, force) {
        const now = iso(clock.now());
        return force
            ? db.prepare(`SELECT ${rowFields} FROM credit_settle_queue
                WHERE status = 'queued' ORDER BY next_at, id LIMIT ?`).all(Math.max(1, Math.min(100, limit)))
            : db.prepare(`SELECT ${rowFields} FROM credit_settle_queue
                WHERE status = 'queued' AND next_at <= ?::timestamptz ORDER BY next_at, id LIMIT ?`).all(now, Math.max(1, Math.min(100, limit)));
    }

    async function sent(id, settlement, now) {
        const charge = settlement && /^[0-9]{1,19}$/.test(String(settlement.charge_nano_usd)) ? String(settlement.charge_nano_usd) : null;
        await db.prepare(`UPDATE credit_settle_queue SET status = 'sent', receipt_charge_nano = ?, last_error = NULL,
            reconciled_at = ?::timestamptz, updated_at = ?::timestamptz WHERE id = ? AND status = 'queued'`)
            .run(charge, iso(now), iso(now), id);
    }

    function settleInfo(row, settlement) {
        return { queueId: row.id, holdId: row.hold_id, requestId: row.request_id, runId: row.run_id || null,
            ...(row.receipt_binding == null ? {} : { binding: parse(row.receipt_binding, null) }), settlement };
    }

    async function finishRow(row, now) {
        const settlement = await send({ ...row, body: parse(row.settle_body, {}) });
        const delivered = await db.tx(async () => {
            const state = await db.prepare('SELECT status FROM credit_settle_queue WHERE id = ? FOR UPDATE').get(row.id);
            if (!state || state.status !== 'queued') return false;
            if (onSettled) await onSettled(settleInfo(row, settlement));
            await sent(row.id, settlement, now);
            return true;
        });
        if (delivered) await told(row, settlement);
        return settlement;
    }

    /** Hand Billing's answer to the caller that queued the settle, once, after the row is sent. */
    async function told(row, answer) {
        if (typeof onSent !== 'function') return;
        try { await onSent({ id: row.id, hold_id: row.hold_id, request_id: row.request_id }, answer); } catch (err) {
            log.warn(`[credits] recording the answer to settle ${row.id} failed: ${String((err && err.message) || err).slice(0, 180)}`);
        }
    }

    async function failedRow(row, err, now) {
        if (err && (err.status === 409 || err.status === 422)) {
            await review(row.id, err, now);
            return 'review';
        }
        await reschedule(row, err, now);
        return 'retry';
    }

    // Runs may send immediately after their terminal transaction; the background loop may already have delivered it.
    // The immutable key makes identical sends safe, and queue state + promotion commit together.
    async function deliver(id) {
        const row = await db.prepare(`SELECT ${rowFields} FROM credit_settle_queue WHERE id = ?`).get(id);
        if (!row || row.status === 'review' || row.status === 'resolved') return null;
        if (row.status === 'sent') return row.receipt_charge_nano == null ? null : { charge_nano_usd: String(row.receipt_charge_nano) };
        try { return await finishRow(row, clock.now()); }
        catch (err) { await failedRow(row, err, clock.now()); throw err; }
    }

    async function review(id, err, now) {
        await db.prepare("UPDATE credit_settle_queue SET status = 'review', tries = tries + 1, last_error = ?, updated_at = ?::timestamptz WHERE id = ? AND status = 'queued'")
            .run(String((err && (err.message || err.code)) || 'refused').slice(0, 500), iso(now), id);
    }

    async function reschedule(row, err, now) {
        const tries = Number(row.tries || 0) + 1;
        const delay = Math.min(ceiling, base * (2 ** Math.min(tries, 10)));
        await db.prepare(`UPDATE credit_settle_queue SET status = 'queued', tries = ?, next_at = ?::timestamptz, last_error = ?, updated_at = ?::timestamptz WHERE id = ? AND status = 'queued'`)
            .run(tries, iso(now + delay), String((err && (err.message || err.code)) || 'settle failed').slice(0, 500), iso(now), row.id);
        return delay;
    }

    /**
     * One pass over the due rows. Never throws: each row's outcome is counted. A successful send is final; a
     * 409/422 is `review`; anything else is queued again with backoff.
     */
    async function runOnce({ force = false } = {}) {
        if (running) return { skipped: 'running' };
        running = true;
        const out = { sent: 0, review: 0, retry: 0, error: null };
        try {
            if (await drillActive()) return { skipped: 'drill' };
            const rows = await due(batch, force);
            for (const row of rows) {
                const now = clock.now();
                try {
                    await finishRow(row, now);
                    out.sent++;
                } catch (err) {
                    const result = await failedRow(row, err, now);
                    out[result]++;
                }
            }
        } catch (err) {
            out.error = (err && err.code) || 'error';
            log.warn(`[credits] settle queue stopped early: ${out.error}`);
        } finally { running = false; }
        return out;
    }

    function start() {
        if (timer) return timer;
        timer = setInterval(() => { runOnce().catch(() => {}); reconcile({ limit: batch }).catch(() => {}); }, Math.max(1000, Math.min(60000, base)));
        timer.unref?.();
        return timer;
    }

    function stop() {
        if (timer) clearInterval(timer);
        timer = null;
    }

    // Reconcile old sent rows incrementally. A durable completion flag keeps restarts from walking the same
    // prefix; defer transient failures to leave fresh work runnable, and do not block the normal outbox drain.
    async function reconcile({ limit = batch } = {}) {
        if (reconciling) return { skipped: 'running' };
        if (!onSettled) return { skipped: 'no_hook' };
        reconciling = true;
        const out = { reconciled: 0, promoted: 0, error: null };
        try {
            if (await drillActive()) return { skipped: 'drill' };
            const now = iso(clock.now());
            const rows = await db.prepare(`SELECT ${rowFields} FROM credit_settle_queue
                WHERE status = 'sent' AND reconciled_at IS NULL AND COALESCE(reconcile_after, created_at) <= ?::timestamptz
                ORDER BY COALESCE(reconcile_after, created_at), id LIMIT ?`).all(now, Math.max(1, Math.min(1000, limit)));
            for (const row of rows) {
                try {
                    const settled = await send({ ...row, body: parse(row.settle_body, {}) });
                    const flipped = await db.tx(async () => {
                        const state = await db.prepare("SELECT reconciled_at FROM credit_settle_queue WHERE id = ? AND status = 'sent' FOR UPDATE").get(row.id);
                        if (!state || state.reconciled_at) return 0;
                        const n = await onSettled(settleInfo(row, settled));
                        await db.prepare('UPDATE credit_settle_queue SET reconciled_at = ?::timestamptz WHERE id = ?').run(now, row.id);
                        return n;
                    });
                    out.reconciled++;
                    out.promoted += Number(flipped) || 0;
                } catch (err) {
                    log.warn(`[credits] reconcile settle ${row.id} failed: ${err && err.message}`);
                    if (err && (err.status === 409 || err.status === 422)) {
                        await db.prepare("UPDATE credit_settle_queue SET status = 'review', last_error = ? WHERE id = ? AND status = 'sent' AND reconciled_at IS NULL")
                            .run(String(err.message || err.code || 'refused').slice(0,500), row.id);
                    } else {
                        await db.prepare('UPDATE credit_settle_queue SET reconcile_after = ?::timestamptz WHERE id = ? AND reconciled_at IS NULL')
                            .run(iso(clock.now() + ceiling), row.id);
                    }
                }
            }
        } catch (err) {
            out.error = (err && err.code) || 'error';
            log.warn(`[credits] settle reconcile stopped early: ${out.error}`);
        } finally { reconciling = false; }
        return out;
    }

    /**
     * A settle written as owed before it was sent (a batch answer's settle commits with its run) was delivered
     * at once: the queued row is closed, so the loop never sends it again. A row already settled by the loop, or
     * held for review, is left as it is. Its reconciled_at stays empty: reconcile() replays it against Billing's
     * receipt, so the run's community earnings are still promoted.
     */
    async function markSent(id) {
        if (!id) return null;
        await db.prepare("UPDATE credit_settle_queue SET status = 'sent', last_error = NULL, updated_at = ?::timestamptz WHERE id = ? AND status = 'queued'").run(iso(clock.now()), id);
        return id;
    }

    /** The queued rows, for the operator and the tests (no body: it carries ids, not text). */
    async function pending() {
        return db.prepare('SELECT id, hold_id, request_id, run_id, status, tries, next_at, last_error FROM credit_settle_queue ORDER BY created_at, id').all();
    }

    return { enqueue, deliver, markSent, runOnce, reconcile, start, stop, pending };
}

module.exports = { createCreditSettlements };
