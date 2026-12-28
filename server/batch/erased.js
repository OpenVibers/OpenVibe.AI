'use strict';
/**
 * A deleted account's batches (ADR-033, server/account-data.js).
 *
 * The batch rows and what the network absorbed on each item stay: the owner's daily loss budget sums
 * batch_items.absorbed_nano_usd by the day the item last changed (server/batch/service.js absorbedToday), so
 * an item's updated_at is never moved here either. Everything the person wrote or got back goes:
 *
 *   - every item's prompt, answer and error detail, and its reason says why;
 *   - an item still waiting or in flight is cancelled; one that never had a run is not charged;
 *   - a provider-queue row (the customer item's, or one of the person's own batch-class runs) that was never
 *     sent is removed, as a run's cancel removes it; one the provider already has ends as failed, so its late
 *     answer is never settled; every row loses its prompt, request, plan, answer and receipt;
 *   - a batch still open is cancelled.
 *
 * NOT_ERASED is the one check every write of an outcome onto a batch item carries (the batcher's writeAnswer
 * and writeRunOnto, the batch service's settleItem, release and expireItem): an answer that comes back after
 * the account went is never written onto its item, and the item never waits again.
 *
 * A deletion can also land while the worker sends an item: the item is taken ('running', no run yet), and the run
 * is still being made (a slow Balance hold, a slow probe). The erase cannot see that run, so the send looks again
 * once the run exists: an item that was erased meanwhile has its run stopped and forgotten (forgetRun), as the
 * erase forgets the person's runs, so no prompt of theirs waits for the provider and no answer is kept for them.
 */
const ERASED_REASON = 'The account this batch belonged to was deleted, with its prompts and answers.';
const NOT_ERASED = `reason IS DISTINCT FROM '${ERASED_REASON}'`;
const OPEN_QUEUE = "('queued', 'submitted', 'settling')";

/** Inside the account erase transaction: subjects are the person's usr_ ids, runIds their runs (erased after this). */
async function eraseBatches(t, subjects, runIds, counts) {
    const batchIds = (await t.many("SELECT id FROM batches WHERE owner_type = 'user' AND owner_id = ANY($1::text[])", [subjects])).map((r) => r.id);
    if (!batchIds.length && !runIds.length) return;
    const queue = '(batch_id = ANY($1::text[]) OR run_id = ANY($2::text[]))';
    counts.add(counts.erased, 'batch_queue', await t.exec(`DELETE FROM batch_queue WHERE ${queue} AND status = 'queued' AND job_id IS NULL`, [batchIds, runIds]));
    counts.add(counts.erased, 'batch_queue', await t.exec(`UPDATE batch_queue SET prompt = '', request_body = '{}', plan = NULL, answer = NULL, receipt = NULL, error_detail = NULL,
            error_code = CASE WHEN status IN ${OPEN_QUEUE} THEN 'account.erased' ELSE error_code END,
            status = CASE WHEN status IN ${OPEN_QUEUE} THEN 'failed' ELSE status END,
            claimed_by = NULL, claimed_until = NULL, updated_at = now()
        WHERE ${queue}`, [batchIds, runIds]));
    if (!batchIds.length) return;
    counts.add(counts.erased, 'batch_items', await t.exec(`UPDATE batch_items SET prompt = '', answer = NULL, error_detail = NULL, waiting_reason = NULL, reason = $2,
            charged_nano_usd = CASE WHEN status IN ('queued', 'waiting') AND run_id IS NULL THEN 0 ELSE charged_nano_usd END,
            status = CASE WHEN status IN ('queued', 'waiting', 'running') THEN 'cancelled' ELSE status END,
            run_check = false, claimed_until = NULL, claimed_by = NULL
        WHERE batch_id = ANY($1::text[])`, [batchIds, ERASED_REASON]));
    await t.exec(`UPDATE batches SET finished_at = CASE WHEN status IN ('queued', 'running') THEN now() ELSE finished_at END,
            status = CASE WHEN status IN ('queued', 'running') THEN 'cancelled' ELSE status END,
            claimed_until = NULL, claimed_by = NULL, updated_at = now()
        WHERE id = ANY($1::text[])`, [batchIds]);
}

/** Is this item a deleted account's? A read that fails says yes: the caller then forgets a run nobody waits for. */
async function erasedItem(db, batchId, idx) {
    try {
        const row = await db.prepare('SELECT reason FROM batch_items WHERE batch_id = ? AND idx = ?').get(batchId, idx);
        return !row || row.reason === ERASED_REASON;
    } catch { return true; }
}

const SYSTEM = Object.freeze({ kind: 'service', sub: 'svc:ai.batches', subject: Object.freeze({ type: 'service', id: 'ai.batches' }), onBehalfOf: null });

/**
 * A run made for a deleted account's item after the erase: it is stopped (a queued or deferred one is cancelled and its
 * unsent provider-queue row goes with it; a running one is aborted, and its own writes end first), then forgotten the
 * way the erase forgets the person's runs: its queue rows lose their prompt and answer, and the run, its requests,
 * citations and cached answers go.
 */
async function forgetRun({ db, runs, log = console }, runId) {
    if (!runId) return;
    try { await runs.cancel(String(runId), SYSTEM, { principalHas: () => true }); }
    catch (err) {
        const code = String((err && err.code) || '');
        if (code !== 'run.terminal' && code !== 'run.not_found') log.warn(`[batch] ${runId}: a deleted account's late run could not be stopped: ${String((err && err.message) || err)}`);
    }
    const h = runs.inflight && runs.inflight.get(String(runId));
    if (h && h.promise) await Promise.resolve(h.promise).catch(() => {});
    await db.tx(async () => {
        await db.prepare("DELETE FROM batch_queue WHERE run_id = ? AND status = 'queued' AND job_id IS NULL").run(String(runId));
        await db.prepare(`UPDATE batch_queue SET prompt = '', request_body = '{}', plan = NULL, answer = NULL, receipt = NULL, error_detail = NULL,
                error_code = CASE WHEN status IN ${OPEN_QUEUE} THEN 'account.erased' ELSE error_code END,
                status = CASE WHEN status IN ${OPEN_QUEUE} THEN 'failed' ELSE status END,
                claimed_by = NULL, claimed_until = NULL, updated_at = now()
            WHERE run_id = ?`).run(String(runId));
        for (const table of ['requests', 'citations', 'cache_entries', 'runs']) {
            await db.prepare(`DELETE FROM ${table} WHERE ${table === 'runs' ? 'id' : 'run_id'} = ?`).run(String(runId));
        }
    });
}

module.exports = { ERASED_REASON, NOT_ERASED, eraseBatches, erasedItem, forgetRun };
