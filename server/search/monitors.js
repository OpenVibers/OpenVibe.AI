'use strict';
/**
 * Search monitors (12-04, Exa's Monitors; ~/openvibe/research-2026-12-04/exa.md): a search run on a schedule as its
 * owner. Each run keeps only the results no earlier run of the monitor returned (by canonical address), keeps the run
 * (what was new, what it cost), and sends a `search.monitor` event to the owner's Exchange webhooks when something new
 * turned up (signed and retried like every Exchange webhook).
 *
 * Money: a monitor made with an Exchange key bills that key's monthly cap, run by run, never more than its max_cost_usd
 * a run (the same hold and settle as a search with the key). One made with a person's own sign-in runs on free engines
 * only (search v2's free_only): it costs nothing.
 *
 *   createMonitors({ db, search, keys, webhooks, now, log, CHARGE, feeds })
 *     → { create, list, get, update, remove, runNow, runs, tick, start, stop }
 *   POST /v1/search/monitors { name, search: { …a /v1/search body }, every: 1h|6h|12h|1d|1w|30d, max_cost_usd?, status? }
 *
 * feeds: whether Find feeds (server/search/find-feeds.js, AI_FIND_FEEDS) are switched on. Off, a feed made earlier is never
 * run, by the tick or by hand (POST /v1/search/monitors/:id/run says so): it spends nothing and writes no events.
 */
const { ids } = require('openvibe-contracts');
const { AiError } = require('../util');
const { canonicalUrl } = require('./fusion');
const { inputOf: checkSearch } = require('./multi');
const { settledCharge } = require('./late-read');   // a search's charge once the paid work it gave up on has ended
const { absorb } = require('./find-feeds');

const invalid = (m) => new AiError(422, 'ai.invalid', m);
const notFound = (id) => new AiError(404, 'search.monitor_not_found', `no monitor ${String(id).slice(0, 40)}`);
const feedsOff = () => new AiError(409, 'find.feeds_off', 'This monitor is a Find feed, and Find feeds are switched off: it does not run');
const EVERY = { '1h': 3600, '6h': 21600, '12h': 43200, '1d': 86400, '1w': 604800, '30d': 2592000 };
const MAX_PER_OWNER = 20;
const KEEP_NEW = 50;          // new results kept on a run, and sent
const SEND_NEW = 25;          // new results in a webhook event
const TICK_MS = 60_000;
const DUE_PER_TICK = 5;
const MARK_RETRIES = 5;     // attempts past the first at writing a cut-off's owed charge on its run (40001/40P01)
const PAGE = 200;           // runs read at a time when closing cut-off runs
// A run another process started and never finished (it restarted mid-run) is closed after this long: longer than any
// one search runs. Runs going in this process are never closed this way, however long they take.
const STALE_MS = 15 * 60000;
const CUT_OFF = 'the service restarted while this run was going; the next run searches again';
const ID = /^mon_[0-9A-HJKMNP-TV-Z]{26}$/;
const iso = (ms) => new Date(ms).toISOString();
const usd = (n) => Math.round(Number(n || 0) * 1e6) / 1e6;
// An answer and a cut-off close are arbitrated on the run's own row, which both take: the answer is confirmed there (its
// ref marked answered_at) in one statement that takes only a running row, and the close takes only a row not so confirmed
// at no charge. A close that finds the answer confirmed but not yet priced closes the run and keeps its hold, pending,
// for the live worker to settle at what the answer cost; past STALE_MS from that confirm the worker is taken for gone.
const CONFIRM = "UPDATE search_monitor_runs SET hold = hold || ?::jsonb WHERE id = ? AND status = 'running' AND hold IS NOT NULL RETURNING id";
// The cost saved on the ref, on a running row or on one the tick closed while its confirmed answer was pending.
const SAVE_COST = "UPDATE search_monitor_runs SET hold = ? WHERE id = ? AND (status = 'running' OR hold->>'answered_at' IS NOT NULL)";
const parseRef = (v) => (v == null ? null : typeof v === 'string' ? JSON.parse(v) : v);
/** A run closed by the tick while its confirmed answer was pending: its hold is still on the row, for its worker. */
const pendingOf = (row) => !!row && row.status !== 'running' && !!parseRef(row.hold) && parseRef(row.hold).answered_at != null;
const everyOf = (s) => Object.keys(EVERY).find((k) => EVERY[k] === s) || `${Math.round(s / 3600)}h`;

/** The search a monitor runs, checked as /v1/search checks it (never a stream, never a fixed id). */
function searchOf(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid('search must be a /v1/search body, like { "q": "…", "depth": "fast" }');
    if (JSON.stringify(raw).length > 16000) throw invalid('search must be at most 16 KB');
    const body = { ...raw };
    for (const k of ['stream', 'search_id', 'cache']) delete body[k];
    if (body.depth == null) body.depth = 'fast';
    checkSearch(body);
    return body;
}

function createMonitors({ db, search, keys = null, webhooks = null, now = () => Date.now(), log = console, CHARGE, feeds = false }) {
    const bootAt = now();          // a run started before this is not this process's
    const live = new Set();        // ids of the runs going here now
    const view = (r, extra = {}) => ({
        id: r.id, name: r.name, search: typeof r.search === 'string' ? JSON.parse(r.search) : r.search,
        every: everyOf(Number(r.interval_s)), max_cost_usd: Number(r.max_cost_usd), status: r.status,
        billing: r.key_id ? 'key' : 'free_only', next_run_at: r.next_run_at ? iso(Date.parse(r.next_run_at)) : null,
        last_run_at: r.last_run_at ? iso(Date.parse(r.last_run_at)) : null, last_error: r.last_error || null, runs: Number(r.runs) || 0,
        created_at: iso(Date.parse(r.created_at)), updated_at: iso(Date.parse(r.updated_at)),
        ...(r.feed ? { feed: typeof r.feed === 'string' ? JSON.parse(r.feed) : r.feed } : {}), ...extra,
    });
    const runView = (r) => ({
        id: r.id, started_at: iso(Date.parse(r.started_at)), finished_at: r.finished_at ? iso(Date.parse(r.finished_at)) : null, status: r.status,
        found: Number(r.found) || 0, new_count: Number(r.new_count) || 0, cost_usd: usd(r.cost_usd),
        results: r.results ? (typeof r.results === 'string' ? JSON.parse(r.results) : r.results) : [], ...(r.error ? { error: r.error } : {}),
    });
    async function own(owner, id) {
        if (!ID.test(String(id || ''))) throw notFound(id);
        const r = await db.prepare('SELECT * FROM search_monitors WHERE id = ? AND owner_subject = ?').get(String(id), String(owner));
        if (!r) throw notFound(id);
        return r;
    }
    function fieldsOf(b, { creating }) {
        if (!b || typeof b !== 'object' || Array.isArray(b)) throw invalid('A JSON object is required');
        for (const k of Object.keys(b)) if (!['name', 'search', 'every', 'max_cost_usd', 'status'].includes(k)) throw invalid(`"${String(k).slice(0, 40)}" is not a monitor setting (name, search, every, max_cost_usd, status)`);
        const out = {};
        if (creating || b.name != null) {
            if (typeof b.name !== 'string' || !b.name.trim() || b.name.length > 80) throw invalid('name must be 1–80 characters');
            out.name = b.name.trim();
        }
        if (creating || b.search != null) out.search = searchOf(b.search);
        if (creating || b.every != null) {
            const e = b.every == null ? '1d' : String(b.every);
            if (!EVERY[e]) throw invalid(`every must be one of ${Object.keys(EVERY).join(', ')}`);
            out.interval_s = EVERY[e];
        }
        if (b.max_cost_usd != null) {
            if (!Number.isFinite(b.max_cost_usd) || b.max_cost_usd < 0 || b.max_cost_usd > 5) throw invalid('max_cost_usd must be 0–5 (a run never spends more)');
            out.max_cost_usd = b.max_cost_usd;
        }
        if (b.status != null) {
            if (!['active', 'paused'].includes(b.status)) throw invalid('status must be active or paused');
            out.status = b.status;
        }
        return out;
    }

    /** A new monitor: its first run is due now. keyId: the Exchange key that made it (it pays), or null. feed: a Find feed's
     *  facts (server/search/find-feeds.js), checked there, or null for a plain monitor. */
    async function create(owner, body, { keyId = null, feed = null } = {}) {
        if (!owner) throw new AiError(401, 'token.invalid', 'Sign in, or use an Exchange key');
        const f = fieldsOf(body, { creating: true });
        const n = await db.prepare('SELECT count(*)::int AS n FROM search_monitors WHERE owner_subject = ?').get(String(owner));
        if (n && n.n >= MAX_PER_OWNER) throw new AiError(409, 'search.monitor_limit', `at most ${MAX_PER_OWNER} monitors per account`);
        const at = iso(now());
        const row = { id: `mon_${ids.ulid()}`, owner, key_id: keyId, name: f.name, search: f.search, interval_s: f.interval_s,
            max_cost_usd: f.max_cost_usd == null ? (keyId ? 0.05 : 0) : f.max_cost_usd, status: f.status || 'active', feed };
        await db.prepare(`INSERT INTO search_monitors (id, owner_subject, key_id, name, search, interval_s, max_cost_usd, status, next_run_at, runs, created_at, updated_at, feed)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`)
            .run(row.id, row.owner, row.key_id, row.name, JSON.stringify(row.search), row.interval_s, row.max_cost_usd, row.status, at, at, at, feed ? JSON.stringify(feed) : null);
        kick();
        return view({ ...row, search: row.search, next_run_at: at, runs: 0, created_at: at, updated_at: at });
    }
    async function list(owner) {
        const rows = await db.prepare('SELECT * FROM search_monitors WHERE owner_subject = ? ORDER BY created_at DESC').all(String(owner));
        return { data: rows.map((r) => view(r)) };
    }
    async function get(owner, id) {
        const r = await own(owner, id);
        const last = await db.prepare('SELECT * FROM search_monitor_runs WHERE monitor_id = ? ORDER BY started_at DESC LIMIT 5').all(r.id);
        return view(r, { last_runs: last.map(runView) });
    }
    async function update(owner, id, body) {
        const r = await own(owner, id);
        const f = fieldsOf(body, { creating: false });
        if (r.feed && f.search) throw invalid('this monitor is a Find feed: its search is its subject and fields, so make a new feed to change them');
        const next = { ...r, ...f, search: f.search ? JSON.stringify(f.search) : (typeof r.search === 'string' ? r.search : JSON.stringify(r.search)) };
        const at = iso(now());
        // A new schedule or a resume counts from now; a new search starts over (what earlier runs saw no longer applies).
        const nextRun = f.interval_s || (f.status === 'active' && r.status !== 'active') ? iso(now() + (f.search ? 0 : 1000 * Number(next.interval_s))) : (f.search ? at : iso(Date.parse(r.next_run_at)));
        await db.prepare('UPDATE search_monitors SET name = ?, search = ?, interval_s = ?, max_cost_usd = ?, status = ?, next_run_at = ?, updated_at = ? WHERE id = ?')
            .run(next.name, next.search, next.interval_s, next.max_cost_usd, next.status, nextRun, at, r.id);
        if (f.search) await db.prepare('DELETE FROM search_monitor_seen WHERE monitor_id = ?').run(r.id);
        return get(owner, id);
    }
    async function remove(owner, id) {
        const r = await own(owner, id);
        const busy = () => new AiError(503, 'search.monitor_busy', 'A run of this monitor still holds part of its key\'s cap and it could not be given back yet: try again in a minute');
        // A run a stopped process left going may hold on the key, and so may a run whose settle failed: each gives its hold
        // back first (every page of them), as its ref goes with the row.
        if ((await closeCutOff({ before: bootAt, monitorId: r.id })).kept) throw busy();
        // The delete itself refuses while any run still keeps a ref (one going now, or one started after the pass above):
        // the monitor and its runs' rows are locked first, so a hold cannot be linked to a run between the check and the delete,
        // and a charge owed on a closed run (runIt's keepCutOff, which locks the monitor first too) is never written on one.
        const removed = await db.tx(async () => {
            await db.prepare('SELECT id FROM search_monitors WHERE id = ? FOR UPDATE').get(r.id);
            const open = await db.prepare("SELECT id, hold FROM search_monitor_runs WHERE monitor_id = ? AND (status = 'running' OR hold IS NOT NULL) FOR UPDATE").all(r.id);
            if (open.some((x) => x.hold != null)) return false;
            await db.prepare('DELETE FROM search_monitors WHERE id = ?').run(r.id);
            return true;
        });
        if (!removed) throw busy();
        return { id: r.id, removed: true };
    }
    async function runs(owner, id, { limit = 20 } = {}) {
        const r = await own(owner, id);
        const rows = await db.prepare('SELECT * FROM search_monitor_runs WHERE monitor_id = ? ORDER BY started_at DESC LIMIT ?').all(r.id, Math.max(1, Math.min(100, Number(limit) || 20)));
        return { data: rows.map(runView) };
    }

    /** One run of a monitor: the search as its owner, what is new kept and sent. Once started it never throws: the run says
     *  what failed. A Find feed while feeds are off is refused before anything starts (the tick never picks one). */
    async function runOne(m) {
        if (m.feed && !feeds) throw feedsOff();
        const runId = `monr_${ids.ulid()}`;
        live.add(runId);
        try { return await runIt(m, runId); } finally { live.delete(runId); }
    }
    async function runIt(m, runId) {
        const started = now();
        await db.prepare("INSERT INTO search_monitor_runs (id, monitor_id, started_at, status) VALUES (?, ?, ?, 'running')").run(runId, m.id, iso(started));
        const body = { ...(typeof m.search === 'string' ? JSON.parse(m.search) : m.search), cache: false };
        let hold = null, cost = 0, out = null, failed = null, answered = false, billed = null;
        try {
            if (m.key_id && keys) {
                const key = await db.prepare('SELECT * FROM exchange_api_keys WHERE id = ?').get(m.key_id);
                if (!key) throw new AiError(401, 'token.invalid', 'The Exchange key that pays for this monitor is gone');
                const maxCost = Number(m.max_cost_usd) || 0;
                if (maxCost <= 0) body.free_only = true;
                else {
                    body.max_cost_usd = maxCost;
                    // The hold and its ref on the run commit together: a process that stops before the commit took neither,
                    // one that stops after it left the ref for the tick to give the hold back with. A run closed or removed
                    // meanwhile takes no hold at all.
                    hold = await db.tx(async () => {
                        const h = await keys.reserve(key, 'search:/v1/search/monitors', false, maxCost, true);
                        const linked = await db.prepare("UPDATE search_monitor_runs SET hold = ? WHERE id = ? AND status = 'running' RETURNING id").get(JSON.stringify(h.ref), runId);
                        if (!linked) throw new AiError(409, 'search.monitor_run_closed', 'this run was closed, or its monitor removed, before it could hold on its key');
                        return h;
                    });
                }
            } else body.free_only = true;
            out = await search.search('web', body, { subject: m.owner_subject, ...(hold ? { budget: hold.amount } : {}) });
            answered = true;
            billed = out;
        } catch (err) {
            failed = (err && err.message) ? String(err.message).slice(0, 300) : 'the search failed';
            if (err && err[CHARGE] != null) { answered = true; billed = err; }
        }
        // The answer is confirmed on the run's row the moment it comes, before its cost is known (that can wait a minute
        // for its late work): 'won' when the row was still running (a close after this keeps the hold for this worker),
        // 'lost' when the tick had closed it first (a late answer, never charged), null when the write failed (never
        // charged as coming first either).
        let confirmed = null, answeredAt = null;
        if (hold && answered) {
            const stamp = iso(now());
            confirmed = await db.prepare(CONFIRM).get(JSON.stringify({ answered_at: stamp }), runId)
                .then((r) => (r ? 'won' : 'lost'), (e) => { log.warn(`[monitors] confirm ${m.id} after its answer: ${e && e.message}`); return null; });
            if (confirmed === 'won') answeredAt = stamp;
        }
        if (billed) {
            try { cost = await settledCharge(billed, CHARGE); }
            catch (err) { failed = failed || ((err && err.message) ? String(err.message).slice(0, 300) : 'the search failed'); }
        }
        const refNow = () => ({ ...hold.ref, ...(answeredAt ? { answered_at: answeredAt } : {}) });
        // What the key was charged for the hold, read from its usage row (null while it is still held).
        const chargedOn = async (ref) => {
            const u = await db.prepare("SELECT cost_usd FROM exchange_key_usage WHERE id = ? AND key_id = ? AND status <> 'reserved'").get(String(ref.id), String(ref.key_id));
            return u ? usd(u.cost_usd) : null;
        };
        // The tick closed this run after its answer was confirmed and kept the hold on the row for it: the hold is settled
        // here at what the answer cost (a settle that already went through moves nothing), and the closed row says what the
        // key was charged and holds nothing. A settle that fails leaves the ref with that cost on the row for the tick.
        const endPending = async (still) => {
            let owed = null;
            await db.tx(async () => { const h = await keys.resume(hold.ref); if (h) await h.settle({ cost_usd: cost }); }).catch((e) => {
                log.warn(`[monitors] settle ${m.id} after its pending close: ${e && e.message}`);
                owed = { ...refNow(), cost_usd: usd(cost) };
            });
            const charged = owed ? null : await chargedOn(hold.ref);
            const paidNow = owed ? usd(cost) : charged != null ? charged : usd(still.cost_usd);
            await db.prepare('UPDATE search_monitor_runs SET hold = ?, cost_usd = ? WHERE id = ?').run(owed ? JSON.stringify(owed) : null, paidNow, runId);
            return { id: runId, status: 'error', new_count: 0, cost_usd: paidNow, error: CUT_OFF };
        };
        // A run whose confirmed answer took longer than the timeout to price was taken for gone: the tick gave the hold back
        // at no charge, as a cut-off (its usage row says so). Its answer was confirmed while the row was running, so it
        // came before that close: it is charged now on that usage row, by its id, once, and the closed run says what it
        // cost. An answer the tick's close came before, or one whose confirm failed, is a late answer: never charged.
        // The charge and the run's cost are written in the transaction that locked the row (the end, or ended()), and a
        // failure of either is that transaction's: the database rolls both back together, so it is never swallowed here
        // (a rolled-back charge with a committed end would leave the key charged nothing). A retryable one (40001/40P01)
        // runs the whole end again; one that outlasts every attempt leaves the charge owed on the row (keepCutOff).
        // A row that is gone (the monitor was deleted after the tick cut the run off: its hold was given back, so the delete
        // went through) changes nothing: the answer was confirmed while the row was running, and it is charged on the usage
        // row by its id all the same. Only a row still running is left to its end.
        const chargeCutOff = async (still) => {
            if (!hold || !(cost > 0) || confirmed !== 'won' || (still && still.status === 'running')) return null;
            const took = await keys.cutOffCharge(hold.ref, { cost_usd: cost });
            if (took == null) return null;
            await db.prepare('UPDATE search_monitor_runs SET cost_usd = ?, hold = NULL WHERE id = ?').run(usd(took), runId);
            return usd(took);
        };
        // The charge above could not be written on any attempt: the confirmed cost and the usage row's id stay on the
        // closed run (cut_off_owed), and the tick charges them there once (closeCutOff; a usage row charged already moves
        // nothing). A run still running, or still holding, is left as is. The marker is the only record left of what the
        // key owes, so its write is a transaction of its own that the database runs again on 40001/40P01 (MARK_RETRIES);
        // one that never commits is reported as an error (that charge is then lost, and the log says which) and gives false.
        // A run whose row is gone (its monitor deleted after the cut-off) keeps the charge outside it, in
        // search_monitor_owed, which the delete does not reach; the tick charges it there the same way.
        // The monitor's row is locked first (FOR KEY SHARE: what a delete takes conflicts with it, an ordinary update does
        // not), as remove() locks it before it reads its runs: a delete that has read them already (this closed run held
        // nothing then, so it did not lock it) finishes before this looks, and the row is then gone, so the charge goes
        // outside it; one that comes after this commits reads the marker and refuses. A marker is never written on a row
        // a delete then takes away with it.
        const keepCutOff = async () => {
            if (!hold || !(cost > 0) || confirmed !== 'won') return true;
            const marker = JSON.stringify({ ...refNow(), cost_usd: usd(cost), cut_off_owed: true });
            return db.tx(async () => {
                const parent = await db.prepare('SELECT id FROM search_monitors WHERE id = ? FOR KEY SHARE').get(m.id);
                const row = parent && await db.prepare('SELECT id FROM search_monitor_runs WHERE id = ? FOR UPDATE').get(runId);
                if (row) return db.prepare("UPDATE search_monitor_runs SET hold = ? WHERE id = ? AND status <> 'running' AND hold IS NULL").run(marker, runId);
                if (hold.ref.free) return null;   // a free hold is never charged
                return db.prepare('INSERT INTO search_monitor_owed (usage_id, key_id, cost_usd, monitor_id, run_id, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (usage_id) DO NOTHING')
                    .run(String(hold.ref.id), String(hold.ref.key_id), usd(cost), m.id, runId, iso(now()));
            }, { retries: MARK_RETRIES })
                .then(() => true, (e) => {
                    const said = `[monitors] charge ${m.id} run ${runId} after its cut-off could not be kept for the tick: $${usd(cost)} on usage ${hold.ref.id} is not charged: ${e && e.message}`;
                    if (typeof log.error === 'function') log.error(said); else log.warn(said);
                    return false;
                });
        };
        // What the answer cost is charged first, on its own: the original hold settles at that cost in one statement that
        // commits by itself, before any of the run's bookkeeping. That bookkeeping runs in transactions the database may
        // roll back and run again (40001/40P01), and another process's tick past the timeout can take the row between the
        // rollback and the retry: it finds the hold settled and closes the run at the charge it reads from the key's
        // usage, never at 0 from a ref whose cost a rolled-back write had put there. A tick that gave the hold back first
        // (the run was closed before its answer) leaves this settle nothing to move: a settle moves the usage row once.
        // Before that settle, what the answer cost goes on the ref on the running row, in one statement that commits by
        // itself: from then on another process's tick past the timeout settles the hold at that cost, never at 0, even if
        // it comes in the moment a settle here fails (before any recovery below could lock the row). A run whose end is
        // never written (the database failing it on every attempt, or the process stopping here) is so settled at that
        // cost by whoever closes it, never given back as if nothing were spent. A run the tick closed first (before its
        // answer) is not running, so nothing is written on it.
        // Only when that save and the settle both fail is the hold held with a ref that lacks the cost: the hold is then
        // taken up from its ref and settled at that cost here and now, before the end (the tick then finds it settled and
        // reads that charge from the key's usage), or, that failing too, the cost is saved on the ref once more, so the
        // tick still settles that cost; and the end settles at it again either way.
        // That recovery runs with the run's row locked, as closeCutOff() and the end lock it: a tick cannot take the hold
        // up between the settle reading it held and settling it (it would settle at 0 first, and this settle then move
        // nothing); it skips the row, and next round finds the hold settled. Each write is a savepoint, so one that fails
        // undoes only itself and the lock stays. A run the tick closed first has nothing left to save or settle.
        const costRef = () => (hold ? JSON.stringify({ ...refNow(), cost_usd: usd(cost) }) : null);
        const savedFirst = !!hold && await db.prepare(SAVE_COST).run(costRef(), runId)
            .then(() => true, (e) => { log.warn(`[monitors] cost ${m.id} after its answer: ${e && e.message}`); return false; });
        const settledFirst = !!hold && await hold.settle({ cost_usd: cost })
            .then(() => true, (e) => { log.warn(`[monitors] settle ${m.id} after its answer: ${e && e.message}`); return false; });
        if (hold && !settledFirst && !savedFirst) {
            const save = () => db.tx(() => db.prepare(SAVE_COST).run(costRef(), runId))
                .then(() => true, (e) => { log.warn(`[monitors] cost ${m.id}: ${e.message}`); return false; });
            const settleNow = () => db.tx(async () => { const h = await keys.resume(hold.ref); if (h) await h.settle({ cost_usd: cost }); })
                .then(() => true, (e) => { log.warn(`[monitors] settle ${m.id} after its cost save failed: ${e && e.message}`); return false; });
            await db.tx(async () => {
                const mine = await db.prepare('SELECT status, hold FROM search_monitor_runs WHERE id = ? FOR UPDATE').get(runId);
                if (!mine || (mine.status !== 'running' && !pendingOf(mine))) return;
                if (!(await save()) && !(await settleNow())) await save();
            }).catch(async (e) => {
                // The row could not be locked (or the commit failed, undoing what was done under the lock): the cost is then
                // settled without the lock, as the best left, so the tick past the timeout does not give it all back.
                log.warn(`[monitors] cost ${m.id} under its row lock: ${e && e.message}`);
                if (!(await save()) && !(await settleNow())) await save();
            });
        }
        // The end of the run is one transaction with its row locked, and closeCutOff() takes the row the same way: either the
        // tick closed it first (at what the key was charged: the answer's cost settled above, the cost on its ref, or 0
        // before an answer) and nothing here is kept, or this run ends it, and only then are its results marked seen, its
        // feed's records written and the run counted. A hold still held (its settle above failed) is settled at what the
        // run cost; a settle that fails leaves the ref and that cost on the row, for the tick to settle (once) later.
        // The database may roll the whole transaction back and run it again (a serialization failure or a deadlock): every
        // attempt starts over. It takes the hold up again from its ref (the settle a rolled-back attempt made is undone, so
        // the hold is held again, and a hold object that settled once never settles twice), and what it would send, its
        // error and its ref are its own, so nothing a rolled-back attempt queued is ever sent.
        let told = [];   // a feed's webhooks, sent once the transaction has committed: the last attempt's only
        const end = await db.tx(async () => {
            const queued = [];
            told = queued;
            let error = failed;
            const still = await db.prepare('SELECT status, cost_usd, hold FROM search_monitor_runs WHERE id = ? FOR UPDATE').get(runId);
            const won = !!still && still.status === 'running';
            let owed = null;
            if (hold) {
                // null: no longer held (the tick gave it back, or it settled), so there is nothing to charge.
                await db.tx(async () => { const h = await keys.resume(hold.ref); if (h) await h.settle({ cost_usd: cost }); }).catch((e) => {
                    log.warn(`[monitors] settle ${m.id}: ${e.message}`);
                    if (won) owed = { ...refNow(), cost_usd: usd(cost) };
                });
            }
            // Closed meanwhile as cut off (the settle above then charged nothing: the tick settled the hold already, or it
            // charged the answer on the hold the tick kept pending for it), or gone with its monitor: what it found is not
            // kept, so the next run still finds it new, and nothing is sent.
            if (!won) {
                if (hold && pendingOf(still)) return endPending(still);
                const took = await chargeCutOff(still);
                return { id: runId, status: 'error', new_count: 0, cost_usd: took != null ? took : still ? usd(still.cost_usd) : usd(cost), error: still ? CUT_OFF : 'the monitor was removed while it ran' };
            }
            const fresh = [];
            if (out) {
                for (const r of out.results || []) {
                    const key = canonicalUrl(r.url);
                    if (!key) continue;
                    const added = await db.prepare('INSERT INTO search_monitor_seen (monitor_id, url_key, first_seen) VALUES (?, ?, ?) ON CONFLICT DO NOTHING RETURNING url_key').get(m.id, key, iso(started));
                    if (added) fresh.push({ title: r.title, url: r.url, snippet: r.snippet || '', published: r.published || null, ...(r.highlights ? { highlights: r.highlights } : {}), ...(r.summary ? { summary: r.summary } : {}) });
                }
            }
            // A Find feed keeps one record per thing, its changes and its new/changed/ending events (server/search/find-feeds.js).
            // Its records failing, or its facts step not running, is the run failing (it was paid for and learned nothing), never ok.
            let feed = null;
            if (out && m.feed) {
                const later = webhooks && typeof webhooks.findFeed === 'function' ? { findFeed: async (x) => { queued.push(x); return 1; } } : null;
                feed = await db.tx(() => absorb(db, m, out.results, runId, started, { webhooks: later, log, now })).catch((e) => {
                    log.warn(`[monitors] feed ${m.id}: ${e.message}`);
                    error = error || `the feed's records could not be written: ${String((e && e.message) || 'unknown').slice(0, 200)}`;
                    queued.length = 0;
                    return null;
                });
                const facts = (out.receipt && Array.isArray(out.receipt.steps) ? out.receipt.steps : []).find((x) => x && x.step === 'summaries');
                if (facts && facts.status !== 'ok') error = error || `the feed's facts step did not run (${String(facts.reason || facts.status).slice(0, 60)}): nothing was read from the pages`;
            }
            const kept = fresh.slice(0, KEEP_NEW);
            await db.prepare("UPDATE search_monitor_runs SET finished_at = ?, status = ?, found = ?, new_count = ?, cost_usd = ?, results = ?, error = ?, hold = ? WHERE id = ?")
                .run(iso(now()), error ? 'error' : 'ok', out ? (out.results || []).length : 0, fresh.length, usd(cost), JSON.stringify(kept), error, owed ? JSON.stringify(owed) : null, runId);
            await db.prepare('UPDATE search_monitors SET last_run_at = ?, last_error = ?, runs = runs + 1, updated_at = ? WHERE id = ?').run(iso(started), error, iso(now()), m.id);
            return { id: runId, status: error ? 'error' : 'ok', new_count: fresh.length, cost_usd: usd(cost), ...(error ? { error } : {}), ...(feed ? { feed } : {}), kept };
        }).catch((e) => { told = []; return ended(m, runId, started, hold, cost, e, chargeCutOff, endPending, keepCutOff); });
        const { kept, ...result } = end;
        for (const x of told) await webhooks.findFeed(x).catch((e) => log.warn(`[find-feeds] ${m.id} ${x.event && x.event.type} ${x.event && x.event.id} webhook: ${e && e.message}`));
        if (kept && kept.length && !m.feed && webhooks && typeof webhooks.emit === 'function') {
            await webhooks.emit({ owner: m.owner_subject, type: 'search.monitor', source: runId, data: {
                monitor: { id: m.id, name: m.name }, run: { id: runId, at: iso(started), new_count: result.new_count, cost_usd: result.cost_usd },
                results: kept.slice(0, SEND_NEW),
            } }).catch((e) => log.warn(`[monitors] webhook ${m.id}: ${e.message}`));
        }
        return result;
    }

    /** A run whose end the database failed on every attempt (its retries used up): nothing it found is kept or sent, and
     *  nothing a failed attempt queued is sent. Its row, locked as the end and the tick lock it, ends as an error at what
     *  the answer cost, and its hold is settled at that cost; a settle that fails leaves the ref and that cost on the row
     *  for the tick. This failing too leaves the row running with its ref, and the hold is settled at that cost on its
     *  own (the cost written on the ref before the end may have failed as well), so the tick past the timeout closes the
     *  row at the charge it reads from the key's usage. It never throws. */
    async function ended(m, runId, started, hold, cost, cause, chargeCutOff, endPending, keepCutOff) {
        const why = `the run's end could not be written: ${String((cause && cause.message) || 'unknown').slice(0, 200)}`;
        log.warn(`[monitors] end ${m.id}: ${cause && cause.message}`);
        try {
            return await db.tx(async () => {
                const still = await db.prepare('SELECT status, cost_usd, hold FROM search_monitor_runs WHERE id = ? FOR UPDATE').get(runId);
                if (!still || still.status !== 'running') {
                    if (hold && pendingOf(still)) return endPending(still);
                    const took = await chargeCutOff(still);
                    return { id: runId, status: 'error', new_count: 0, cost_usd: took != null ? took : still ? usd(still.cost_usd) : usd(cost), error: still ? CUT_OFF : 'the monitor was removed while it ran' };
                }
                let owed = null;
                if (hold) {
                    await db.tx(async () => { const h = await keys.resume(hold.ref); if (h) await h.settle({ cost_usd: cost }); }).catch((e) => {
                        log.warn(`[monitors] settle ${m.id}: ${e.message}`);
                        owed = { ...hold.ref, cost_usd: usd(cost) };
                    });
                }
                await db.prepare("UPDATE search_monitor_runs SET finished_at = ?, status = 'error', found = 0, new_count = 0, cost_usd = ?, results = ?, error = ?, hold = ? WHERE id = ?")
                    .run(iso(now()), usd(cost), '[]', why, owed ? JSON.stringify(owed) : null, runId);
                await db.prepare('UPDATE search_monitors SET last_run_at = ?, last_error = ?, runs = runs + 1, updated_at = ? WHERE id = ?').run(iso(started), why, iso(now()), m.id);
                return { id: runId, status: 'error', new_count: 0, cost_usd: usd(cost), error: why };
            });
        } catch (e) {
            log.warn(`[monitors] end ${m.id} left for the tick: ${e && e.message}`);
            // The row keeps running with its ref, and the cost may not be on it (its save can have failed too): the hold is
            // settled here at what the answer cost, on its own, so the tick past the timeout finds it settled and reads that
            // charge from the key's usage instead of giving the hold back as if nothing were spent. A hold the tick settled
            // first is no longer held, and a settle moves the usage row once, so it is never charged twice.
            if (hold) {
                try { const h = await keys.resume(hold.ref); if (h) await h.settle({ cost_usd: cost }); }
                catch (e2) { log.warn(`[monitors] settle ${m.id} left for the tick: ${e2 && e2.message}`); }
            }
            // A run the tick cut off after its answer was confirmed, whose charge on that cut-off failed on every attempt.
            const marked = await keepCutOff();
            return { id: runId, status: 'error', new_count: 0, cost_usd: usd(cost), error: marked ? why : `${why}; the charge its answer owes could not be kept either` };
        }
    }

    /** Run it now (outside its schedule), and say what was new. */
    async function runNow(owner, id) {
        const r = await own(owner, id);
        const run = await runOne(r);
        const last = await db.prepare('SELECT * FROM search_monitor_runs WHERE id = ?').get(run.id);
        if (!last) return run;   // the monitor was deleted while it ran, its runs with it
        return { ...runView(last), ...(run.feed ? { feed: run.feed } : {}) };
    }

    /**
     * Runs left 'running' by a process that stopped mid-run: started before `before` and not going here. Each gives its
     * key hold back (no answer, so no charge; an answer that came, the cost it wrote on the ref is charged) and then ends
     * as an error, its cost what the key was charged for it (0, that answer's cost, or what the process that ran it
     * settled first); when the hold cannot be given back the run is left as it is
     * (`kept`), so the next round tries again and its ref is never lost. Runs that ended but whose settle failed (their
     * ref still on the row, with what they cost) are settled at that cost. A run whose worker confirmed its answer on the
     * row and has not priced it yet is closed with its hold kept (`kept`), pending, for that worker to settle, until
     * STALE_MS after the confirm; then it goes back as a cut-off. Every page is read, never only the first.
     * Each run is taken with its row locked, as the end of a run takes it (runIt): one of the two ends it, never both;
     * a row its own process is ending right now is skipped, and seen again next round if it is still open.
     */
    async function closeCutOff({ before, monitorId = null }) {
        const parse = parseRef;
        let closed = 0, kept = 0;
        const one = (x) => db.tx(async () => {
            const cur = await db.prepare('SELECT status, hold, cost_usd, started_at, monitor_id FROM search_monitor_runs WHERE id = ? FOR UPDATE SKIP LOCKED').get(x.id);
            if (!cur) return;
            const running = cur.status === 'running';
            const ref = parse(cur.hold);
            if (!running && !ref) return;
            let charged = null, waiting = false;
            if (ref) {
                if (!keys) throw new Error('no Exchange keys here');
                const h = await keys.resume(ref);        // null: settled already, so nothing is held
                const priced = ref.cost_usd != null && Number.isFinite(Number(ref.cost_usd));
                const owed = priced ? Number(ref.cost_usd) : Number(cur.cost_usd) || 0;
                // An answer its worker confirmed on the row (answered_at) before this close, not priced yet: the worker is
                // alive and settling it, so its hold is kept, pending, with the row closed (nothing it found is kept or
                // sent). Past STALE_MS from that confirm the worker is taken for gone, and the hold goes back as below.
                const confirmedAt = ref.answered_at != null ? Date.parse(ref.answered_at) : NaN;
                waiting = !!h && !priced && Number.isFinite(confirmedAt) && now() - confirmedAt < STALE_MS;
                if (waiting && !running) return 'pending';
                // A run settles at the cost its answer wrote on the ref. One without a cost there (it never answered, its
                // confirm failed, or a confirmed one outlasted the timeout) is given back at no charge as a cut-off: its
                // process, if it is alive with an answer confirmed before this close, charges that answer on it (runIt).
                if (h && !waiting) await h.settle(!priced && (running || Number.isFinite(confirmedAt)) ? { cost_usd: 0, cutOff: true } : { cost_usd: owed });
                // A closed run whose worker's answer was confirmed before this close cut it off, and whose charge on that
                // cut-off its worker could not write (runIt's keepCutOff): the cost it left is charged here on the usage
                // row, by its id, once (one charged already moves nothing), and the row then says what the key was charged.
                if (!h && !running && ref.cut_off_owed === true && priced) await keys.cutOffCharge(ref, { cost_usd: owed });
                if (!waiting) {
                    const u = await db.prepare("SELECT cost_usd FROM exchange_key_usage WHERE id = ? AND key_id = ? AND status <> 'reserved'").get(String(ref.id), String(ref.key_id));
                    charged = u ? usd(u.cost_usd) : null;
                }
            }
            if (!running) {
                await db.prepare('UPDATE search_monitor_runs SET hold = NULL, cost_usd = COALESCE(?::double precision, cost_usd) WHERE id = ?').run(charged, x.id);
                return;
            }
            await db.prepare("UPDATE search_monitor_runs SET status = 'error', error = ?, cost_usd = ?, hold = ?, finished_at = ? WHERE id = ?")
                .run(CUT_OFF, charged || 0, waiting ? JSON.stringify(ref) : null, iso(now()), x.id);
            const at = new Date(cur.started_at).toISOString();
            await db.prepare(`UPDATE search_monitors SET runs = runs + 1, updated_at = ?,
                last_error = CASE WHEN last_run_at IS NULL OR last_run_at <= ?::timestamptz THEN ? ELSE last_error END,
                last_run_at = CASE WHEN last_run_at IS NULL OR last_run_at < ?::timestamptz THEN ?::timestamptz ELSE last_run_at END WHERE id = ?`)
                .run(iso(now()), at, CUT_OFF, at, at, cur.monitor_id);
            return waiting ? 'closed, pending' : 'closed';
        }).then((done) => {
            if (done === 'closed' || done === 'closed, pending') closed++;
            if (done === 'pending' || done === 'closed, pending') kept++;   // its hold stays, for its live worker
        }, (e) => { log.warn(`[monitors] settle ${x.monitor_id}: ${e && e.message}`); kept++; });
        // Page by page, after the last row read (not from the start again), so runs left kept never hide the ones behind them.
        const pages = async (where, args) => {
            const scope = monitorId ? ' AND monitor_id = ?' : '';
            for (let after = null; ;) {
                const rows = await db.prepare(`SELECT id, monitor_id, started_at FROM search_monitor_runs WHERE ${where}${scope}${after ? ' AND (started_at, id) > (?::timestamptz, ?)' : ''}
                    ORDER BY started_at, id LIMIT ${PAGE}`).all(...args, ...(monitorId ? [monitorId] : []), ...(after ? [after.started_at, after.id] : []));
                for (const x of rows) if (!live.has(x.id)) await one(x);
                if (rows.length < PAGE) return;
                after = rows[rows.length - 1];
            }
        };
        await pages("status = 'running' AND started_at < ?", [iso(before)]);
        await pages("status <> 'running' AND hold IS NOT NULL", []);
        if (!monitorId) await chargeOwed();
        if (closed) log.warn(`[monitors] closed ${closed} run(s) cut off by a restart`);
        return { closed, kept };
    }

    /** Charges a run left owed after its monitor was deleted (runIt's keepCutOff: search_monitor_owed), each on its usage
     *  row by its id, once (one charged already, or gone with its key, moves nothing), and then drops the record; one that
     *  fails stays for the next round. Every page is read. */
    async function chargeOwed() {
        if (!keys) return;
        for (let after = ''; ;) {
            const rows = await db.prepare(`SELECT usage_id FROM search_monitor_owed WHERE usage_id > ? ORDER BY usage_id LIMIT ${PAGE}`).all(after);
            for (const x of rows) {
                await db.tx(async () => {
                    const o = await db.prepare('SELECT usage_id, key_id, cost_usd, monitor_id, run_id FROM search_monitor_owed WHERE usage_id = ? FOR UPDATE SKIP LOCKED').get(x.usage_id);
                    if (!o) return;
                    await keys.cutOffCharge({ id: o.usage_id, key_id: o.key_id, free: false }, { cost_usd: Number(o.cost_usd) });
                    await db.prepare('DELETE FROM search_monitor_owed WHERE usage_id = ?').run(o.usage_id);
                }).catch((e) => log.warn(`[monitors] owed charge on usage ${x.usage_id}: ${e && e.message}`));
            }
            if (rows.length < PAGE) return;
            after = rows[rows.length - 1].usage_id;
        }
    }

    /** The due monitors, each taken (its next time moved on first, so one run never happens twice), then run. */
    let busy = false;
    async function tick() {
        if (busy) return 0;
        busy = true;
        let ran = 0;
        try {
            // Runs cut off by a restart close first, and give their holds back; that failing never stops the due runs.
            await closeCutOff({ before: now() - STALE_MS }).catch((e) => log.warn(`[monitors] close: ${e && e.message}`));
            // A Find feed runs only while Find feeds are on; off, it waits (its next time unchanged) and spends nothing.
            const due = await db.prepare(`SELECT * FROM search_monitors WHERE status = 'active' AND next_run_at <= ?${feeds ? '' : ' AND feed IS NULL'} ORDER BY next_run_at LIMIT ?`).all(iso(now()), DUE_PER_TICK);
            for (const m of due) {
                const taken = await db.prepare('UPDATE search_monitors SET next_run_at = ? WHERE id = ? AND next_run_at = ? RETURNING id')
                    .get(iso(now() + 1000 * Number(m.interval_s)), m.id, m.next_run_at);
                if (!taken) continue;
                await runOne(m);
                ran++;
            }
        } catch (err) {
            log.warn(`[monitors] tick: ${err && err.message}`);
        } finally { busy = false; }
        return ran;
    }
    let timer = null;
    function kick() { if (timer) setImmediate(() => { tick().catch(() => {}); }); }
    function start() {
        if (timer) return;
        timer = setInterval(() => { tick().catch(() => {}); }, TICK_MS);
        if (timer.unref) timer.unref();
    }
    function stop() { if (timer) clearInterval(timer); timer = null; }

    return { create, list, get, update, remove, runNow, runs, tick, start, stop, EVERY };
}

module.exports = { createMonitors, searchOf, EVERY, STALE_MS };
