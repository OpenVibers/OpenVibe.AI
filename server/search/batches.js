'use strict';
/**
 * Search batches (12-04, Exa's Batch API; ~/openvibe/research-2026-12-04/exa.md): up to 100 /v1/search and /v1/contents
 * requests in one call, run in the background (three at a time), their answers read later as JSON Lines.
 *
 * Money: a batch made with an Exchange key bills that key item by item (each item held at its own ceiling and settled
 * at what it cost, as the same request would be), and stops starting items once the batch's max_cost_usd is spent
 * (those items are `skipped`). Each paid item takes its own share of that cap before it runs and gives it back when it
 * settles (or when it is closed as cut off by a restart), so items running together never spend past it. One made with a
 * person's own sign-in runs every search on free engines only.
 *
 *   POST /v1/search/batches { requests: [{ custom_id, path: /v1/search | /v1/contents, body }], max_cost_usd? }
 *   GET  /v1/search/batches, GET /v1/search/batches/:id, GET /v1/search/batches/:id/results, POST …/:id/cancel
 */
const { ids } = require('openvibe-contracts');
const { AiError } = require('../util');
const { inputOf: checkSearch } = require('./multi');
const { inputOf: checkContents } = require('./contents');
const { settledCharge } = require('./late-read');   // a search's charge once the paid work it gave up on has ended

const invalid = (m) => new AiError(422, 'ai.invalid', m);
const notFound = (id) => new AiError(404, 'search.batch_not_found', `no batch ${String(id).slice(0, 40)}`);
const MAX_ITEMS = 100;
const PARALLEL = 3;
const TICK_MS = 2000;
const KEEP_DAYS = 7;
const MAX_RESULT = 200000;     // characters of one item's answer kept
// An item another process claimed and never finished (it restarted mid-item) is closed after this long: longer than
// any one search runs. Items running in this process are never closed this way, however long they take.
const STALE_MS = 15 * 60000;
const CUT_OFF = 'the service restarted while this request ran; send it again in a new batch';
const ID = /^sbat_[0-9A-HJKMNP-TV-Z]{26}$/;
const CUSTOM = /^[A-Za-z0-9._:-]{1,64}$/;
const iso = (ms) => new Date(ms).toISOString();
const usd = (n) => Math.round(Number(n || 0) * 1e6) / 1e6;

/** The requests, checked as each endpoint checks its own (never a stream, never a fixed search id). */
function requestsOf(list) {
    if (!Array.isArray(list) || !list.length || list.length > MAX_ITEMS) throw invalid(`requests must be a list of 1–${MAX_ITEMS} requests`);
    const seen = new Set();
    return list.map((x, i) => {
        if (!x || typeof x !== 'object' || Array.isArray(x)) throw invalid(`requests[${i}] must be { "custom_id", "path", "body" }`);
        const customId = x.custom_id == null ? `item-${i + 1}` : String(x.custom_id);
        if (!CUSTOM.test(customId)) throw invalid(`requests[${i}].custom_id must be 1–64 letters, digits, . _ : -`);
        if (seen.has(customId)) throw invalid(`requests[${i}].custom_id "${customId}" is used twice`);
        seen.add(customId);
        const path = x.path == null ? '/v1/search' : String(x.path);
        if (!['/v1/search', '/v1/contents'].includes(path)) throw invalid(`requests[${i}].path must be /v1/search or /v1/contents`);
        const body = x.body && typeof x.body === 'object' && !Array.isArray(x.body) ? { ...x.body } : null;
        if (!body) throw invalid(`requests[${i}].body must be the request's JSON body`);
        if (JSON.stringify(body).length > 16000) throw invalid(`requests[${i}].body must be at most 16 KB`);
        for (const k of ['stream', 'search_id']) delete body[k];
        try {
            if (path === '/v1/contents') checkContents(body);
            else if (body.depth != null || Object.keys(body).some((k) => !['q', 'limit', 'freshness', 'engine', 'purpose', 'private', 'class', 'max_cost_usd', 'safe_search'].includes(k))) checkSearch(body);
            else if (typeof body.q !== 'string' || !body.q.trim() || body.q.length > 500) throw invalid('q must contain 1–500 characters');
        } catch (err) {
            throw invalid(`requests[${i}] (${customId}): ${err.message}`);
        }
        return { idx: i, custom_id: customId, path, body };
    });
}

function createBatches({ db, search, keys = null, now = () => Date.now(), log = console, CHARGE }) {
    const bootAt = now();          // an item claimed before this is not this process's
    const live = new Set();        // `${batch}:${idx}` of the items running here now
    const view = (r) => ({
        id: r.id, status: r.status, total: Number(r.total), done: Number(r.done_count), failed: Number(r.failed_count),
        cost_usd: usd(r.cost_usd), max_cost_usd: Number(r.max_cost_usd), billing: r.key_id ? 'key' : 'free_only',
        created_at: iso(Date.parse(r.created_at)), finished_at: r.finished_at ? iso(Date.parse(r.finished_at)) : null,
    });
    async function own(owner, id) {
        if (!ID.test(String(id || ''))) throw notFound(id);
        const r = await db.prepare('SELECT * FROM search_batches WHERE id = ? AND owner_subject = ?').get(String(id), String(owner));
        if (!r) throw notFound(id);
        return r;
    }

    async function create(owner, body, { keyId = null } = {}) {
        if (!owner) throw new AiError(401, 'token.invalid', 'Sign in, or use an Exchange key');
        const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
        for (const k of Object.keys(b)) if (!['requests', 'max_cost_usd'].includes(k)) throw invalid(`"${String(k).slice(0, 40)}" is not a batch setting (requests, max_cost_usd)`);
        const items = requestsOf(b.requests);
        if (b.max_cost_usd != null && (!Number.isFinite(b.max_cost_usd) || b.max_cost_usd < 0 || b.max_cost_usd > 50)) throw invalid('max_cost_usd must be 0–50 (the whole batch)');
        const open = await db.prepare("SELECT count(*)::int AS n FROM search_batches WHERE owner_subject = ? AND status IN ('queued', 'running')").get(String(owner));
        if (open && open.n >= 5) throw new AiError(429, 'search.batch_limit', 'at most 5 batches running at once; wait for one to finish');
        const at = iso(now());
        const id = `sbat_${ids.ulid()}`;
        const max = b.max_cost_usd == null ? (keyId ? 1 : 0) : b.max_cost_usd;
        await db.prepare(`INSERT INTO search_batches (id, owner_subject, key_id, status, total, max_cost_usd, created_at, updated_at)
            VALUES (?, ?, ?, 'queued', ?, ?, ?, ?)`).run(id, String(owner), keyId, items.length, max, at, at);
        for (const it of items) {
            await db.prepare(`INSERT INTO search_batch_items (batch_id, idx, custom_id, path, body, status) VALUES (?, ?, ?, ?, ?, 'queued')`)
                .run(id, it.idx, it.custom_id, it.path, JSON.stringify(it.body));
        }
        kick();
        return view({ id, status: 'queued', total: items.length, done_count: 0, failed_count: 0, cost_usd: 0, max_cost_usd: max, key_id: keyId, created_at: at, finished_at: null });
    }
    async function list(owner) {
        const rows = await db.prepare('SELECT * FROM search_batches WHERE owner_subject = ? ORDER BY created_at DESC LIMIT 50').all(String(owner));
        return { data: rows.map(view) };
    }
    async function get(owner, id) {
        const r = await own(owner, id);
        const items = await db.prepare('SELECT idx, custom_id, path, status, error, cost_usd FROM search_batch_items WHERE batch_id = ? ORDER BY idx').all(r.id);
        return { ...view(r), items: items.map((x) => ({ custom_id: x.custom_id, path: x.path, status: x.status, cost_usd: usd(x.cost_usd), ...(x.error ? { error: x.error } : {}) })) };
    }
    /** The answers as JSON Lines, one per request in order: { custom_id, path, status, result | error }. */
    async function results(owner, id) {
        const r = await own(owner, id);
        const items = await db.prepare('SELECT custom_id, path, status, result, error, cost_usd FROM search_batch_items WHERE batch_id = ? ORDER BY idx').all(r.id);
        return items.map((x) => JSON.stringify({ custom_id: x.custom_id, path: x.path, status: x.status, cost_usd: usd(x.cost_usd),
            ...(x.result ? { result: typeof x.result === 'string' ? JSON.parse(x.result) : x.result } : {}), ...(x.error ? { error: x.error } : {}) })).join('\n') + '\n';
    }
    async function cancel(owner, id) {
        const r = await own(owner, id);
        if (['done', 'cancelled'].includes(r.status)) return get(owner, id);
        await db.prepare("UPDATE search_batch_items SET status = 'skipped', error = 'cancelled' WHERE batch_id = ? AND status = 'queued'").run(r.id);
        // Cancelled now, even with an item still running: that item ends and counts its cost, but never makes it done.
        await db.prepare("UPDATE search_batches SET status = 'cancelled', finished_at = ?, updated_at = ? WHERE id = ? AND status IN ('queued', 'running')").run(iso(now()), iso(now()), r.id);
        // An item claimed before this process started is running nowhere: it closes now, and its hold goes back.
        await closeCutOff({ before: bootAt, batchId: r.id });
        return get(owner, id);
    }

    /**
     * Items left 'running' by a process that stopped mid-item (or whose last write failed): claimed before `before`
     * (or by a release that kept no claim time), and not running here. Each ends as an error at no cost, gives its key
     * hold back, and counts as failed once; its batch finishes when nothing else is left. Returns how many closed.
     */
    async function closeCutOff({ before, batchId = null }) {
        const rows = await db.prepare(`SELECT batch_id, idx, started_at, hold, reserved_usd FROM search_batch_items WHERE status = 'running'
            AND (started_at IS NULL OR started_at < ?)${batchId ? ' AND batch_id = ?' : ''} ORDER BY batch_id, idx LIMIT 200`)
            .all(...[iso(before), ...(batchId ? [batchId] : [])]);
        let closed = 0;
        const batches = new Set();
        for (const x of rows) {
            if (live.has(`${x.batch_id}:${x.idx}`)) continue;
            // The hold first (no answer, so no charge; a hold settled already is not held, and is left): when that
            // fails the item stays as it is and the next round tries again, so the hold is never lost.
            const ref = x.hold == null ? null : typeof x.hold === 'string' ? JSON.parse(x.hold) : x.hold;
            if (ref && keys) {
                try { const h = await keys.resume(ref); if (h) await h.settle({ cost_usd: 0 }); }
                catch (e) { log.warn(`[batches] settle ${x.batch_id}: ${e.message}`); continue; }
            }
            // Only the claim it was read in: an item that ended meanwhile is left alone, and counted once.
            const same = x.started_at == null ? 'started_at IS NULL' : 'started_at = ?';
            const took = await db.prepare(`UPDATE search_batch_items SET status = 'error', error = ?, cost_usd = 0, hold = NULL, reserved_usd = 0, finished_at = ?
                WHERE batch_id = ? AND idx = ? AND status = 'running' AND ${same} RETURNING idx`)
                .get(CUT_OFF, iso(now()), x.batch_id, x.idx, ...(x.started_at == null ? [] : [new Date(x.started_at).toISOString()]));
            if (!took) continue;
            // Its share of the batch cap goes back with it: whoever closes the item gives the share back, once.
            await db.prepare('UPDATE search_batches SET failed_count = failed_count + 1, reserved_usd = GREATEST(0, reserved_usd - ?::double precision), updated_at = ? WHERE id = ?')
                .run(Number(x.reserved_usd) || 0, iso(now()), x.batch_id);
            batches.add(x.batch_id);
            closed++;
        }
        for (const id of batches) await finishIfDone(id);
        if (closed) log.warn(`[batches] closed ${closed} item(s) cut off by a restart`);
        return closed;
    }

    async function finishIfDone(id, as = 'done') {
        const left = await db.prepare("SELECT count(*)::int AS n FROM search_batch_items WHERE batch_id = ? AND status IN ('queued', 'running')").get(id);
        if (left && left.n) return false;
        await db.prepare("UPDATE search_batches SET status = ?, finished_at = ?, updated_at = ? WHERE id = ? AND status IN ('queued', 'running')").run(as, iso(now()), iso(now()), id);
        return true;
    }

    /**
     * Takes `amount` of the batch's max_cost_usd for one running item, in one statement and only while what was spent
     * and what the other items hold leave room for it: items running together never hold more than the cap between
     * them. The item keeps its share (search_batch_items.reserved_usd), so whoever ends it gives the share back.
     */
    async function claim(batchId, idx, amount) {
        return !!(await db.prepare(`WITH b AS (
                UPDATE search_batches SET reserved_usd = reserved_usd + ?::double precision
                WHERE id = ? AND cost_usd + reserved_usd + ?::double precision <= max_cost_usd + 1e-9
                  AND EXISTS (SELECT 1 FROM search_batch_items WHERE batch_id = ? AND idx = ? AND status = 'running') RETURNING id)
            UPDATE search_batch_items i SET reserved_usd = ?::double precision FROM b WHERE i.batch_id = b.id AND i.idx = ? RETURNING i.idx`)
            .get(amount, batchId, amount, batchId, idx, amount, idx));
    }

    /**
     * Whether another item of the batch, running in this process now (beside it, in the same round), holds a share of
     * its cap: one it gives back when it ends. A share kept by an item a stopped process left running comes back only
     * when that item is closed, so nothing waits for it.
     */
    async function othersHold(batchId, idx) {
        const rows = await db.prepare("SELECT idx FROM search_batch_items WHERE batch_id = ? AND idx <> ? AND status = 'running' AND reserved_usd > 0").all(batchId, idx);
        return rows.some((r) => live.has(`${batchId}:${r.idx}`));
    }

    /**
     * An item that holds nothing yet goes back to the queue, to run once the shares beside it are given back: queued
     * again while its batch is open, skipped as cancelled when the batch was cancelled meanwhile. Counted nowhere.
     */
    async function wait(batchId, idx) {
        await db.prepare(`UPDATE search_batch_items SET
                status = CASE WHEN EXISTS (SELECT 1 FROM search_batches WHERE id = ? AND status IN ('queued', 'running')) THEN 'queued' ELSE 'skipped' END,
                error = CASE WHEN EXISTS (SELECT 1 FROM search_batches WHERE id = ? AND status IN ('queued', 'running')) THEN NULL ELSE 'cancelled' END,
                started_at = NULL, hold = NULL, reserved_usd = 0
            WHERE batch_id = ? AND idx = ? AND status = 'running'`).run(batchId, batchId, batchId, idx);
    }

    /** One item: as its own request would run, billed to the batch's key (or free engines only), within the batch cap. */
    async function runItem(batch, item) {
        const body = typeof item.body === 'string' ? JSON.parse(item.body) : { ...item.body };
        const kind = item.path === '/v1/contents' ? 'contents' : 'web';
        let hold = null, cost = 0, out = null, error = null, share = 0;
        try {
            // The item's plan within what is left of the cap, and that much of the cap taken for it before it runs. While
            // other items running now hold shares, it plans with what the cap leaves once they settle (as it would run
            // alone) and, when their shares leave no room for that, waits for them queued: never planned smaller (a
            // named engine then serves nothing, 503), never sent to free engines, for room that comes back. With nothing
            // left once everything has settled, it runs free.
            let plan = null, key = null;
            for (let tries = 0; batch.key_id && keys && !plan && tries < 3; tries++) {
                const cur = await db.prepare('SELECT cost_usd, reserved_usd, max_cost_usd FROM search_batches WHERE id = ?').get(batch.id);
                if (!cur) break;
                const left = Number(cur.max_cost_usd) - (Number(cur.cost_usd) || 0);
                const room = left - (Number(cur.reserved_usd) || 0);
                const beside = await othersHold(batch.id, item.idx);
                const budget = beside ? left : room;
                if (!(budget > 1e-9)) break;
                if (!key) key = await db.prepare('SELECT * FROM exchange_api_keys WHERE id = ?').get(batch.key_id);
                if (!key) throw new AiError(401, 'token.invalid', 'The Exchange key that pays for this batch is gone');
                const p = await search.prepare(kind, { ...body, max_cost_usd: Math.min(budget, Number.isFinite(body.max_cost_usd) ? body.max_cost_usd : budget) }, { subject: batch.owner_subject });
                const ceiling = Number(p.ceiling) || 0;
                if (ceiling <= 0) plan = p;
                else if (await claim(batch.id, item.idx, ceiling)) { plan = p; share = ceiling; }
                else if (beside || await othersHold(batch.id, item.idx)) { await wait(batch.id, item.idx); return; }
            }
            if (plan) {
                if (plan.ceiling > 0) {
                    hold = await keys.reserve(key, `search:${item.path}`, false, plan.ceiling, true);
                    // Kept with the item, so a restart before it settles can still give it back.
                    await db.prepare("UPDATE search_batch_items SET hold = ? WHERE batch_id = ? AND idx = ? AND status = 'running'").run(JSON.stringify(hold.ref), batch.id, item.idx);
                }
                out = kind === 'contents'
                    ? await search.contents(body, { subject: batch.owner_subject, plan, ...(hold ? { budget: hold.amount } : {}) })
                    : await search.search('web', body, { subject: batch.owner_subject, plan, ...(hold ? { budget: hold.amount } : {}) });
            } else {
                // No key, or nothing left of the batch's cap: free engines only (a page read is free on OpenVibe's reader).
                if (kind === 'web') body.free_only = true;
                if (kind === 'web' && !body.depth) body.depth = 'instant';
                out = kind === 'contents' ? await search.contents({ ...body, max_cost_usd: 0 }, { subject: batch.owner_subject }) : await search.search('web', body, { subject: batch.owner_subject });
            }
            cost = await settledCharge(out, CHARGE);
        } catch (err) {
            error = (err && err.message) ? String(err.message).slice(0, 300) : 'the request failed';
            if (err && err[CHARGE] != null) cost = await settledCharge(err, CHARGE);
        } finally {
            if (hold) await hold.settle({ cost_usd: cost }).catch((e) => log.warn(`[batches] settle ${batch.id}: ${e.message}`));
        }
        let result = out ? JSON.stringify(out) : null;
        if (result && result.length > MAX_RESULT) { result = null; error = error || `the answer was larger than ${MAX_RESULT} characters`; }
        // Only while it is still this claim's: an item closed meanwhile is counted once, by whoever closed it.
        // Its share of the cap goes back with this write; one closed meanwhile gave its share back when it was closed.
        const wrote = await db.prepare("UPDATE search_batch_items SET status = ?, result = ?, error = ?, cost_usd = ?, hold = NULL, reserved_usd = 0, finished_at = ? WHERE batch_id = ? AND idx = ? AND status = 'running' RETURNING idx")
            .get(error && !result ? 'error' : 'ok', result, error, usd(cost), iso(now()), batch.id, item.idx);
        if (!wrote) return;
        await db.prepare(`UPDATE search_batches SET cost_usd = cost_usd + ?, reserved_usd = GREATEST(0, reserved_usd - ?::double precision),
            done_count = done_count + ?, failed_count = failed_count + ?, updated_at = ? WHERE id = ?`)
            .run(usd(cost), share, error && !result ? 0 : 1, error && !result ? 1 : 0, iso(now()), batch.id);
    }

    /** The next items of the oldest open batches, three at a time; a batch with none left is done. Items cut off by a
     * restart are closed first, and only batches with work queued (or nothing open left) are read, so a batch whose
     * items run elsewhere never holds up the batches after it. */
    let busy = false, lastPrune = 0, lastClose = -Infinity;
    async function tick() {
        if (busy) return 0;
        busy = true;
        let ran = 0;
        try {
            if (now() - lastPrune > 3600000) {
                lastPrune = now();
                await db.prepare("DELETE FROM search_batches WHERE created_at < ? AND status IN ('done', 'cancelled')").run(iso(now() - KEEP_DAYS * 86400000));
            }
            if (now() - lastClose >= 60000) { lastClose = now(); await closeCutOff({ before: now() - STALE_MS }); }
            const open = await db.prepare(`SELECT b.* FROM search_batches b WHERE b.status IN ('queued', 'running')
                AND (EXISTS (SELECT 1 FROM search_batch_items i WHERE i.batch_id = b.id AND i.status = 'queued')
                  OR NOT EXISTS (SELECT 1 FROM search_batch_items i WHERE i.batch_id = b.id AND i.status = 'running'))
                ORDER BY b.created_at LIMIT 10`).all();
            for (const b of open) {
                if (ran >= PARALLEL) break;
                const items = await db.prepare("SELECT * FROM search_batch_items WHERE batch_id = ? AND status = 'queued' ORDER BY idx LIMIT ?").all(b.id, PARALLEL - ran);
                if (!items.length) { await finishIfDone(b.id); continue; }
                if (b.status === 'queued') await db.prepare("UPDATE search_batches SET status = 'running', updated_at = ? WHERE id = ? AND status = 'queued'").run(iso(now()), b.id);
                const taken = [];
                for (const it of items) {
                    const got = await db.prepare("UPDATE search_batch_items SET status = 'running', started_at = ? WHERE batch_id = ? AND idx = ? AND status = 'queued' RETURNING idx").get(iso(now()), b.id, it.idx);
                    if (got) { taken.push(it); live.add(`${b.id}:${it.idx}`); }
                }
                await Promise.all(taken.map((it) => runItem(b, it).finally(() => live.delete(`${b.id}:${it.idx}`))));
                ran += taken.length;
                await finishIfDone(b.id);
            }
        } catch (err) {
            log.warn(`[batches] tick: ${err && err.message}`);
        } finally { busy = false; }
        return ran;
    }
    /** Every item run (tests and a small install): ticks until nothing is open. */
    async function drain(limit = 200) {
        for (let i = 0; i < limit; i++) {
            const open = await db.prepare("SELECT count(*)::int AS n FROM search_batches WHERE status IN ('queued', 'running')").get();
            if (!open || !open.n) return;
            await tick();
        }
    }
    let timer = null;
    function kick() { if (timer) setImmediate(() => { tick().catch(() => {}); }); }
    function start() {
        if (timer) return;
        timer = setInterval(() => { tick().catch(() => {}); }, TICK_MS);
        if (timer.unref) timer.unref();
    }
    function stop() { if (timer) clearInterval(timer); timer = null; }
    return { create, list, get, results, cancel, tick, drain, start, stop };
}

module.exports = { createBatches, requestsOf, MAX_ITEMS, STALE_MS };
