'use strict';
/**
 * Search batches (12-04, Exa's Batch API; ~/openvibe/research-2026-12-04/exa.md): up to 100 /v1/search and /v1/contents
 * requests in one call, run in the background (three at a time), their answers read later as JSON Lines.
 *
 * Money: a batch made with an Exchange key bills that key item by item (each item held at its own ceiling and settled
 * at what it cost, as the same request would be), and stops starting items once the batch's max_cost_usd is spent
 * (those items are `skipped`). One made with a person's own sign-in runs every search on free engines only.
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

    /** One item: as its own request would run, billed to the batch's key (or free engines only), within the batch cap. */
    async function runItem(batch, item) {
        const started = now();
        const body = typeof item.body === 'string' ? JSON.parse(item.body) : { ...item.body };
        const kind = item.path === '/v1/contents' ? 'contents' : 'web';
        let hold = null, cost = 0, out = null, error = null;
        try {
            const spent = Number((await db.prepare('SELECT cost_usd FROM search_batches WHERE id = ?').get(batch.id) || {}).cost_usd) || 0;
            const room = Number(batch.max_cost_usd) - spent;
            if (batch.key_id && keys && room > 0) {
                const key = await db.prepare('SELECT * FROM exchange_api_keys WHERE id = ?').get(batch.key_id);
                if (!key) throw new AiError(401, 'token.invalid', 'The Exchange key that pays for this batch is gone');
                const plan = await search.prepare(kind, { ...body, max_cost_usd: Math.min(room, Number.isFinite(body.max_cost_usd) ? body.max_cost_usd : room) }, { subject: batch.owner_subject });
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
        await db.prepare('UPDATE search_batch_items SET status = ?, result = ?, error = ?, cost_usd = ?, started_at = ?, finished_at = ? WHERE batch_id = ? AND idx = ?')
            .run(error && !result ? 'error' : 'ok', result, error, usd(cost), iso(started), iso(now()), batch.id, item.idx);
        await db.prepare(`UPDATE search_batches SET cost_usd = cost_usd + ?, done_count = done_count + ?, failed_count = failed_count + ?, updated_at = ? WHERE id = ?`)
            .run(usd(cost), error && !result ? 0 : 1, error && !result ? 1 : 0, iso(now()), batch.id);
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
            const open = await db.prepare("SELECT * FROM search_batches WHERE status IN ('queued', 'running') ORDER BY created_at LIMIT 10").all();
            for (const b of open) {
                if (ran >= PARALLEL) break;
                const items = await db.prepare("SELECT * FROM search_batch_items WHERE batch_id = ? AND status = 'queued' ORDER BY idx LIMIT ?").all(b.id, PARALLEL - ran);
                if (!items.length) { await finishIfDone(b.id); continue; }
                if (b.status === 'queued') await db.prepare("UPDATE search_batches SET status = 'running', updated_at = ? WHERE id = ? AND status = 'queued'").run(iso(now()), b.id);
                const taken = [];
                for (const it of items) {
                    const got = await db.prepare("UPDATE search_batch_items SET status = 'running' WHERE batch_id = ? AND idx = ? AND status = 'queued' RETURNING idx").get(b.id, it.idx);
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
