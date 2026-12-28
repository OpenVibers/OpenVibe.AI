'use strict';
/**
 * Search batches (12-04, Exa's Batch API; ~/openvibe/research-2026-12-04/exa.md): up to 100 /v1/search and /v1/contents
 * requests in one call, run in the background (three at a time), their answers read later as JSON Lines.
 *
 * Money: a batch made with an Exchange key bills that key item by item (each item held at its own ceiling and settled
 * at what it cost, as the same request would be), and stops starting items once the batch's max_cost_usd is spent
 * (those items are `skipped`). Each paid item takes its own share of that cap before it runs and gives it back when it
 * settles, so items running together never spend past it. An item left running past its lease (a restart) is closed
 * as an error, never run again. One made with a person's own sign-in runs every search on free engines only.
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
const LEASE_MS = 10 * 60000;   // an item running longer than this was stopped before it finished (expire)
const MAX_RESULT = 200000;     // characters of one item's answer kept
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
        return get(owner, id);
    }

    async function finishIfDone(id, as = 'done') {
        const left = await db.prepare("SELECT count(*)::int AS n FROM search_batch_items WHERE batch_id = ? AND status IN ('queued', 'running')").get(id);
        if (left && left.n) return false;
        await db.prepare("UPDATE search_batches SET status = ?, finished_at = ?, updated_at = ? WHERE id = ? AND status IN ('queued', 'running')").run(as, iso(now()), iso(now()), id);
        return true;
    }

    /**
     * Takes `amount` of the batch's max_cost_usd for one item, in one statement and only while what was spent and what
     * the other items hold leave room for it: items running together never hold more than the cap between them.
     */
    async function claim(batchId, amount) {
        return !!(await db.prepare(`UPDATE search_batches SET reserved_usd = reserved_usd + ?::double precision
            WHERE id = ? AND cost_usd + reserved_usd + ?::double precision <= max_cost_usd + 1e-9 RETURNING id`).get(amount, batchId, amount));
    }

    /** One item: as its own request would run, billed to the batch's key (or free engines only), within the batch cap. */
    async function runItem(batch, item) {
        const body = typeof item.body === 'string' ? JSON.parse(item.body) : { ...item.body };
        const kind = item.path === '/v1/contents' ? 'contents' : 'web';
        let hold = null, cost = 0, out = null, error = null, share = 0;
        try {
            // The item's plan within what is left of the cap, and that much of the cap taken for it before it runs. When
            // another item took the room first, it plans again within what is left then; with nothing left, it runs free.
            let plan = null, key = null;
            for (let tries = 0; batch.key_id && keys && !plan && tries < 3; tries++) {
                const cur = await db.prepare('SELECT cost_usd, reserved_usd, max_cost_usd FROM search_batches WHERE id = ?').get(batch.id);
                if (!cur) break;
                const room = Number(cur.max_cost_usd) - (Number(cur.cost_usd) || 0) - (Number(cur.reserved_usd) || 0);
                if (!(room > 1e-9)) break;
                if (!key) key = await db.prepare('SELECT * FROM exchange_api_keys WHERE id = ?').get(batch.key_id);
                if (!key) throw new AiError(401, 'token.invalid', 'The Exchange key that pays for this batch is gone');
                const p = await search.prepare(kind, { ...body, max_cost_usd: Math.min(room, Number.isFinite(body.max_cost_usd) ? body.max_cost_usd : room) }, { subject: batch.owner_subject });
                const ceiling = Number(p.ceiling) || 0;
                if (ceiling <= 0) plan = p;
                else if (await claim(batch.id, ceiling)) { plan = p; share = ceiling; }
            }
            if (plan) {
                if (plan.ceiling > 0) hold = await keys.reserve(key, `search:${item.path}`, false, plan.ceiling, true);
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
        const failed = Boolean(error && !result);
        // Only the item still running is closed and counted here. One closed meanwhile (past its lease, by expire)
        // stays closed and counted once; what it cost still counts against the cap, and its share is given back.
        const mine = await db.prepare(`UPDATE search_batch_items SET status = ?, result = ?, error = ?, cost_usd = ?, finished_at = ?
            WHERE batch_id = ? AND idx = ? AND status = 'running' RETURNING idx`)
            .get(failed ? 'error' : 'ok', result, error, usd(cost), iso(now()), batch.id, item.idx);
        if (!mine) await db.prepare('UPDATE search_batch_items SET cost_usd = ? WHERE batch_id = ? AND idx = ?').run(usd(cost), batch.id, item.idx);
        await db.prepare(`UPDATE search_batches SET cost_usd = cost_usd + ?, reserved_usd = GREATEST(0, reserved_usd - ?::double precision),
            done_count = done_count + ?, failed_count = failed_count + ?, updated_at = ? WHERE id = ?`)
            .run(usd(cost), share, mine && !failed ? 1 : 0, mine && failed ? 1 : 0, iso(now()), batch.id);
    }

    /**
     * Items still running past their lease were stopped by a restart or a crash before they finished: they are closed
     * as errors and counted as failed, never run again (a paid search is never sent twice), so their batch can end.
     * Items started by a release before started_at was set when an item is taken have none, and are closed too.
     */
    async function expire() {
        await db.prepare(`WITH gone AS (
                UPDATE search_batch_items SET status = 'error', error = ?, finished_at = ?
                WHERE status = 'running' AND (started_at IS NULL OR started_at < ?::timestamptz) RETURNING batch_id
            ), n AS (SELECT batch_id, count(*)::int AS n FROM gone GROUP BY batch_id)
            UPDATE search_batches b SET failed_count = b.failed_count + n.n, updated_at = ? FROM n WHERE b.id = n.batch_id`)
            .run('stopped before it finished (the service restarted); not run again', iso(now()), iso(now() - LEASE_MS), iso(now()));
    }

    /** The next items of the oldest open batches, three at a time; a batch with none left is done. */
    let busy = false, lastPrune = 0;
    async function tick() {
        if (busy) return 0;
        busy = true;
        let ran = 0;
        try {
            if (now() - lastPrune > 3600000) {
                lastPrune = now();
                await db.prepare("DELETE FROM search_batches WHERE created_at < ? AND status IN ('done', 'cancelled')").run(iso(now() - KEEP_DAYS * 86400000));
            }
            await expire();
            const open = await db.prepare("SELECT * FROM search_batches WHERE status IN ('queued', 'running') ORDER BY created_at LIMIT 10").all();
            for (const b of open) {
                if (ran >= PARALLEL) break;
                const items = await db.prepare("SELECT * FROM search_batch_items WHERE batch_id = ? AND status = 'queued' ORDER BY idx LIMIT ?").all(b.id, PARALLEL - ran);
                if (!items.length) { await finishIfDone(b.id); continue; }
                if (b.status === 'queued') await db.prepare("UPDATE search_batches SET status = 'running', updated_at = ? WHERE id = ? AND status = 'queued'").run(iso(now()), b.id);
                const taken = [];
                for (const it of items) {
                    const got = await db.prepare("UPDATE search_batch_items SET status = 'running', started_at = ? WHERE batch_id = ? AND idx = ? AND status = 'queued' RETURNING idx").get(iso(now()), b.id, it.idx);
                    if (got) taken.push(it);
                }
                await Promise.all(taken.map((it) => runItem(b, it)));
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

module.exports = { createBatches, requestsOf, MAX_ITEMS };
