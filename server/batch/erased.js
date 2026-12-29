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
 *   - a provider-queue row (the customer item's, or one of the person's own batch-class runs, found by its run or,
 *     once that run was pruned, by the person its plan names) that was never sent is removed, as a run's cancel
 *     removes it; one the provider already has ends as failed, so its late answer is never settled or kept; every
 *     row loses its prompt, request, plan, answer and receipt. What the provider charged for a row it already has is
 *     still measured when it answers, and kept on the row and the item (usage and cost, never the answer: the
 *     batcher's keepErasedCost); a receipt a stopped settle saved is kept the same way before it goes, so the
 *     network's own cost is never lost; an item whose row already settled is written with that cost and its charge,
 *     as its write-back would have; the rows are locked first, so no settle writes between what is read and cleared;
 *   - a batch-class run of theirs that waits in this process for a provider answer is let go (runs.dropDeferred):
 *     its prompt leaves memory, and nothing waits on it any longer;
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
/** The error code of a provider-queue row a deleted account's erase ended. */
const ERASED_CODE = 'account.erased';
const OPEN_QUEUE = "('queued', 'submitted', 'settling')";

/** Does a provider-queue row's plan name one of these people (as the token's person, or the person it ran for)? */
function planNames(text, subjects) {
    let plan;
    try { plan = JSON.parse(String(text || '')); } catch { return false; }
    if (!plan || typeof plan !== 'object') return false;
    const p = plan.principal && typeof plan.principal === 'object' ? plan.principal : {};
    const c = plan.ctx && typeof plan.ctx === 'object' ? plan.ctx : {};
    const named = [p.onBehalfOf, c.onBehalfOf, c.personSubject];
    if (p.subject && typeof p.subject === 'object' && p.subject.type === 'user') named.push(p.subject.id);
    return named.some((n) => n != null && subjects.includes(String(n)));
}

/** What a saved receipt says the provider charged (its measured usage and the batch price), or null: none was charged. */
function costOfReceipt(text) {
    let receipt;
    try { receipt = JSON.parse(String(text || '')); } catch { return null; }
    if (!receipt || receipt.ok !== true || receipt.nano == null || !/^\d+$/.test(String(receipt.nano))) return null;
    return { usage: JSON.stringify(receipt.rawUsage || {}), nano: String(receipt.nano) };
}

/**
 * Inside the account erase transaction: subjects are the person's usr_ ids, runIds their runs (erased after this).
 * runs (optional): the run service of this process, so the person's batch-class runs it holds are let go.
 */
async function eraseBatches(t, subjects, runIds, counts, { runs = null } = {}) {
    const batchIds = (await t.many("SELECT id FROM batches WHERE owner_type = 'user' AND owner_id = ANY($1::text[])", [subjects])).map((r) => r.id);
    // A batch-class run's own row whose run was pruned has nothing left to find it by but its plan, which names the
    // person (the text match only narrows the rows read; planNames decides).
    const like = subjects.map((s) => `%${s}%`);
    const planned = (await t.many('SELECT id, plan FROM batch_queue WHERE batch_id IS NULL AND plan LIKE ANY($1::text[])', [like]))
        .filter((r) => planNames(r.plan, subjects)).map((r) => r.id);
    if (!batchIds.length && !runIds.length && !planned.length) return;
    const queue = '(batch_id = ANY($1::text[]) OR run_id = ANY($2::text[]) OR id = ANY($3::text[]))';
    const args = [batchIds, runIds, planned];
    // Every row of theirs is locked before anything on it is read. A settle saves its receipt, then finishes its row,
    // then its item, each as its own write: one that landed between a read here and the clear below would have its
    // receipt (the provider's measured cost) wiped unseen. Locked, a settle's write waits for this erase and then finds
    // its row ended (the batcher's keepErasedCost keeps the cost), and the rows read here are the ones cleared below.
    const rows = await t.many(`SELECT id, batch_id, idx, run_id, status, receipt, usage FROM batch_queue WHERE ${queue} ORDER BY id FOR UPDATE`, args);
    // Every run their batches made, so none of it is held in this process after the erase.
    const held = new Set(runIds.map(String));
    for (const r of rows) if (r.run_id != null) held.add(String(r.run_id));
    if (batchIds.length) {
        for (const r of await t.many('SELECT run_id FROM batch_items WHERE batch_id = ANY($1::text[]) AND run_id IS NOT NULL', [batchIds])) held.add(String(r.run_id));
    }
    // A settle that stopped after it wrote its receipt left the only record of what the provider charged in that
    // receipt (a replay settles from it once the provider's file is gone). Before the receipt goes, its measured usage
    // and cost are kept, as keepErasedCost keeps a late answer's, so the network's cost is never lost.
    for (const r of rows) {
        if (r.receipt == null || r.usage != null) continue;
        const cost = costOfReceipt(r.receipt);
        if (!cost) continue;
        await t.exec('UPDATE batch_queue SET usage = $1, cost_nano_usd = $2 WHERE id = $3', [cost.usage, cost.nano, r.id]);
        if (r.batch_id != null && r.idx != null) {
            await t.exec('UPDATE batch_items SET cost_nano_usd = $1 WHERE batch_id = $2 AND idx = $3', [cost.nano, r.batch_id, r.idx]);
        }
    }
    // A settle that finished its row (its usage and cost written, the customer charged on the run) but not yet its item:
    // that item is never written now (NOT_ERASED), so it is written here as the batcher's writeAnswer would have
    // written it (succeeded, its cost and that charge), without the answer and without moving updated_at.
    const settled = rows.filter((r) => r.status === 'succeeded' && r.usage != null && r.batch_id != null && r.idx != null && r.run_id != null).map((r) => r.id);
    if (settled.length) {
        await t.exec(`UPDATE batch_items i SET status = 'succeeded', cost_nano_usd = q.cost_nano_usd, charged_nano_usd = q.cost_nano_usd, error_code = q.error_code
            FROM batch_queue q
            WHERE q.id = ANY($1::text[]) AND i.batch_id = q.batch_id AND i.idx = q.idx AND i.run_id = q.run_id AND i.status = 'running'`, [settled]);
    }
    counts.add(counts.erased, 'batch_queue', await t.exec(`DELETE FROM batch_queue WHERE ${queue} AND status = 'queued' AND job_id IS NULL`, args));
    counts.add(counts.erased, 'batch_queue', await t.exec(`UPDATE batch_queue SET prompt = '', request_body = '{}', plan = NULL, answer = NULL, receipt = NULL, error_detail = NULL,
            error_code = CASE WHEN status IN ${OPEN_QUEUE} THEN '${ERASED_CODE}' ELSE error_code END,
            status = CASE WHEN status IN ${OPEN_QUEUE} THEN 'failed' ELSE status END,
            claimed_by = NULL, claimed_until = NULL, updated_at = now()
        WHERE ${queue}`, args));
    if (batchIds.length) {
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
    // A run that waits here for a provider answer held its prompt in memory until a restart, and whoever waited on it
    // for ever. Letting go before the commit is safe: were the erase rolled back, the batcher finishes the run from the
    // database, as after a restart (runs.completeBatch).
    if (runs && typeof runs.dropDeferred === 'function') {
        for (const id of held) await runs.dropDeferred(id);
    }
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
    // A run that waits for a provider answer is let go: its promise ends only when that answer is written, which it
    // never is now (a run whose row the erase already took cannot be cancelled), so waiting on it would never end.
    if (typeof runs.dropDeferred === 'function') await runs.dropDeferred(String(runId));
    const h = runs.inflight && runs.inflight.get(String(runId));
    if (h && h.promise) await Promise.resolve(h.promise).catch(() => {});
    await db.tx(async () => {
        await db.prepare("DELETE FROM batch_queue WHERE run_id = ? AND status = 'queued' AND job_id IS NULL").run(String(runId));
        await db.prepare(`UPDATE batch_queue SET prompt = '', request_body = '{}', plan = NULL, answer = NULL, receipt = NULL, error_detail = NULL,
                error_code = CASE WHEN status IN ${OPEN_QUEUE} THEN '${ERASED_CODE}' ELSE error_code END,
                status = CASE WHEN status IN ${OPEN_QUEUE} THEN 'failed' ELSE status END,
                claimed_by = NULL, claimed_until = NULL, updated_at = now()
            WHERE run_id = ?`).run(String(runId));
        for (const table of ['requests', 'citations', 'cache_entries', 'runs']) {
            await db.prepare(`DELETE FROM ${table} WHERE ${table === 'runs' ? 'id' : 'run_id'} = ?`).run(String(runId));
        }
    });
}

module.exports = { ERASED_REASON, ERASED_CODE, NOT_ERASED, eraseBatches, erasedItem, forgetRun, planNames };
