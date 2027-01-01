'use strict';
// Search monitors across a restart (audit 12-24): a run a stopped process left 'running' keeps its Exchange key hold's
// ref on its row; past the timeout the tick closes it as an error and gives the hold back (the key's reserved goes to
// 0, nothing is charged); a run still going in this process is never closed; a late answer from the old process is not
// kept or sent and not charged; a run made by an older release (no ref) closes too; a give-back that fails leaves the
// run for the next round; and deleting the monitor gives the hold back first. A hold and its ref commit together; a settle
// that fails keeps the ref and the run's cost for the tick; a tick and a run's end never both end it; a delete reads every
// page of held runs and refuses while any hold is left; an end the database retries (after its settle, after a feed's
// events) charges once, gives the rest of the hold back and sends once; one whose retries run out ends as an error
// charged what its answer cost, once, holding nothing and sending nothing; and a tick from another process that comes in
// after a run's cost save failed, inside the settle that follows it, between a rolled-back attempt after its answer
// and that attempt's retry, right after the run's first settle failed (before its row is locked), or once the run
// knows its answer's cost but has not written it yet, still charges what its answer cost, once: an answer confirmed on
// the run's row keeps its hold pending for its worker, until the timeout takes that worker for gone.
const assert = require('node:assert/strict');
const { testDb } = require('./db');
const { createKeys } = require('../server/platform/keys');
const { CHARGE } = require('../server/search');
const { LATE } = require('../server/search/late-read');
const { createMonitors, STALE_MS } = require('../server/search/monitors');
const { createFindFeeds } = require('../server/search/find-feeds');
const { safeError } = require('../server/actions/items');

const quiet = { warn() {}, log() {}, error() {} };
const month = () => new Date().toISOString().slice(0, 7);
const answer = (cost) => Object.defineProperty({ results: [{ title: 'Lanterns', url: 'https://example.org/lanterns' }] }, CHARGE, { value: cost });

(async () => {
    let pass = 0;
    const ok = (m) => { pass++; console.log(`  ✓ ${m}`); };
    const dbh = await testDb();
    const db = dbh.db;
    const keys = createKeys({ db });
    const keyFor = async (owner) => (await keys.create(owner, { name: 'Monitors', monthly_cap_usd: 1, allowed_models: [], expires_at: new Date(Date.now() + 3600000).toISOString() })).key;
    const monthOf = async (keyId) => {
        const m = await db.prepare('SELECT spent, reserved FROM exchange_key_months WHERE key_id = ? AND month = ?').get(keyId, month());
        return { spent: Number((m || {}).spent) || 0, reserved: Number((m || {}).reserved) || 0 };
    };
    const keyRow = (id) => db.prepare('SELECT * FROM exchange_api_keys WHERE id = ?').get(id);   // as a run reads it
    const runOf = (id) => db.prepare('SELECT status, error, cost_usd, hold FROM search_monitor_runs WHERE id = ?').get(id);
    const sent = [];
    const webhooks = { emit: async (e) => { sent.push(e); } };
    let at = Date.now();
    const clock = () => at;
    const quick = { search: async () => answer(0.01) };
    const boot = (search = quick, k = keys) => createMonitors({ db, search, keys: k, webhooks, now: clock, log: quiet, CHARGE });   // one process
    const hang = () => {
        let reached, release;
        const there = new Promise((y) => { reached = y; });
        const late = new Promise((y) => { release = y; });
        return { there, release, search: { search: async () => { reached(); await late; return answer(0.02); } } };
    };
    const body = { name: 'Lisbon lanterns', search: { q: 'lantern makers Lisbon' }, every: '1d', max_cost_usd: 0.05, status: 'paused' };
    try {
        // A paid run is going when the process stops (its search never answers there).
        const owner = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPA';
        const key = await keyFor(owner);
        const h1 = hang();
        const old = boot(h1.search);
        const mon = await old.create(owner, body, { keyId: key.id });
        const oldRun = old.runNow(owner, mon.id);
        await h1.there;
        const [running] = (await old.runs(owner, mon.id)).data;
        const held = await runOf(running.id);
        assert.equal(held.status, 'running');
        assert.ok(held.hold && held.hold.id && held.hold.key_id === key.id, 'the run keeps its hold\'s ref on its row');
        assert.ok((await monthOf(key.id)).reserved > 0, 'the run holds on the key while it runs');

        // The new process leaves it while it could still be running somewhere ...
        at += 60000;
        const next = boot();
        await next.tick();
        assert.equal((await runOf(running.id)).status, 'running', 'a run started a minute ago is left alone');
        // ... the old process never closes a run still going there, however long it takes ...
        at += STALE_MS;
        await old.tick();
        assert.equal((await runOf(running.id)).status, 'running', 'a run going in this process is never closed');
        // ... and past the timeout the new one closes it: no answer, no charge, the hold goes back.
        await next.tick();
        const closed = await runOf(running.id);
        assert.deepEqual([closed.status, Number(closed.cost_usd), closed.hold], ['error', 0, null], JSON.stringify(closed));
        assert.match(closed.error, /restarted/);
        assert.deepEqual(await monthOf(key.id), { spent: 0, reserved: 0 }, 'the key\'s hold is given back');
        const after = await next.get(owner, mon.id);
        assert.equal(after.runs, 1);
        assert.match(after.last_error, /restarted/, 'the monitor says why its last run failed');
        ok('a run cut off by a restart closes at no cost and gives its key hold back');

        // The old process answers late: nothing kept, nothing sent, nothing charged, counted once.
        h1.release();
        const lateAnswer = await oldRun;
        assert.equal(lateAnswer.status, 'error');
        assert.equal((await runOf(running.id)).status, 'error');
        assert.equal((await db.prepare('SELECT count(*)::int AS n FROM search_monitor_seen WHERE monitor_id = ?').get(mon.id)).n, 0, 'what it found stays new for the next run');
        assert.equal(sent.length, 0, 'no webhook for a closed run');
        assert.deepEqual(await monthOf(key.id), { spent: 0, reserved: 0 });
        assert.equal((await next.get(owner, mon.id)).runs, 1);
        const fresh = await next.runNow(owner, mon.id);
        assert.deepEqual([fresh.status, fresh.new_count], ['ok', 1], 'the next run finds it new');
        ok('a late answer to a closed run is not kept, sent or charged');

        // A run the release before this one left going has no ref: it closes too, past the timeout.
        const bornBefore = 'monr_01JAB2C3D4E5F6G7H8J9K0MNPB';
        await db.prepare("INSERT INTO search_monitor_runs (id, monitor_id, started_at, status) VALUES (?, ?, ?, 'running')").run(bornBefore, mon.id, new Date(at - STALE_MS - 1000).toISOString());
        await boot().tick();
        assert.equal((await runOf(bornBefore)).status, 'error', 'a run without a ref closes');
        ok('a run left by an older release (no hold ref) closes');

        // The key's hold cannot be given back (the database fails on it): the run is left with its ref, tried again.
        const stuck = 'monr_01JAB2C3D4E5F6G7H8J9K0MNPC';
        const hold = await keys.reserve(await keyRow(key.id), 'search:/v1/search/monitors', false, 0.05, true);
        await db.prepare("INSERT INTO search_monitor_runs (id, monitor_id, started_at, status, hold) VALUES (?, ?, ?, 'running', ?)").run(stuck, mon.id, new Date(at - STALE_MS - 1000).toISOString(), JSON.stringify(hold.ref));
        const broken = { ...keys, resume: async () => { throw new Error('connection reset'); } };
        await boot(quick, broken).tick();
        const left = await runOf(stuck);
        assert.equal(left.status, 'running', 'a hold that could not be given back is never read as given back');
        assert.ok(left.hold, 'its ref stays on the row');
        assert.ok((await monthOf(key.id)).reserved > 0);
        // Deleting the monitor then is refused, in plain words, and the monitor and the run's ref stay.
        const busy = await boot(quick, broken).remove(owner, mon.id).then(() => null, (e) => e);
        assert.deepEqual([busy && busy.status, busy && busy.code], [503, 'search.monitor_busy'], String(busy));
        const said = safeError({ code: busy.code, detail: busy.message });
        assert.ok(said.words !== safeError({ code: 'unknown' }).words && said.next && said.action === 'retry_later', `a refused delete says why in plain words: ${JSON.stringify(said)}`);
        assert.equal((await next.get(owner, mon.id)).id, mon.id, 'the monitor stays');
        assert.ok((await runOf(stuck)).hold, 'and so does the ref');
        await boot().tick();
        assert.equal((await runOf(stuck)).status, 'error');
        assert.equal((await monthOf(key.id)).reserved, 0, 'the next round gives it back');
        ok('a give-back that fails leaves the run and its ref for the next round');

        // The process that ran it settled first (it charged), then stopped before its last write: the run says that cost.
        const spentBefore = (await monthOf(key.id)).spent;
        const paid = 'monr_01JAB2C3D4E5F6G7H8J9K0MNPD';
        const hold2 = await keys.reserve(await keyRow(key.id), 'search:/v1/search/monitors', false, 0.05, true);
        await hold2.settle({ cost_usd: 0.02 });
        await db.prepare("INSERT INTO search_monitor_runs (id, monitor_id, started_at, status, hold) VALUES (?, ?, ?, 'running', ?)").run(paid, mon.id, new Date(at - STALE_MS - 1000).toISOString(), JSON.stringify(hold2.ref));
        await boot().tick();
        assert.deepEqual([(await runOf(paid)).status, Number((await runOf(paid)).cost_usd)], ['error', 0.02], 'the run shows what the key was charged');
        assert.ok(Math.abs((await monthOf(key.id)).spent - spentBefore - 0.02) < 1e-9, 'charged once');
        ok('a run its process settled before stopping closes with what it was charged, once');

        // Deleting a monitor whose run a stopped process left going gives the hold back first (its ref goes with the row).
        const h2 = hang();
        const old2 = boot(h2.search);
        const mon2 = await old2.create(owner, { ...body, name: 'Porto lanterns' }, { keyId: key.id });
        const old2Run = old2.runNow(owner, mon2.id);
        await h2.there;
        assert.ok((await monthOf(key.id)).reserved > 0);
        at += 1000;
        const gone = await boot().remove(owner, mon2.id);
        assert.deepEqual(gone, { id: mon2.id, removed: true });
        assert.equal((await monthOf(key.id)).reserved, 0, 'the hold goes back when the monitor is deleted');
        const spentNow = (await monthOf(key.id)).spent;
        h2.release();
        assert.equal((await old2Run.catch((e) => ({ threw: e.message }))).threw, undefined, 'the old process\'s late answer never throws');
        assert.equal((await monthOf(key.id)).spent, spentNow, 'and charges nothing');
        ok('deleting a monitor gives back the hold of a run left going');

        const near = (a, b) => Math.abs(a - b) < 1e-9;
        const iso = (ms) => new Date(ms).toISOString();

        // reserve-gap: the process stops after the key's hold is taken and before the run's row says so. The hold and its
        // ref commit together, so a stop before that commit leaves neither (a throw there rolls back as a dropped connection
        // does); a stop after it leaves the ref, and the tick past the timeout gives the hold back, once.
        const keyA = await keyFor(owner);
        const stopping = { ...keys, reserve: async (...a) => { await keys.reserve(...a); throw new Error('the process stopped'); } };
        const gapProc = boot(quick, stopping);
        const monA = await gapProc.create(owner, { ...body, name: 'Gap lanterns' }, { keyId: keyA.id });
        await gapProc.runNow(owner, monA.id).catch(() => null);
        at += STALE_MS + 1;
        await boot().tick();
        assert.deepEqual(await monthOf(keyA.id), { spent: 0, reserved: 0 }, 'a stop before the hold and its ref commit holds nothing');
        const h3 = hang();
        const afterProc = boot(h3.search);
        afterProc.runNow(owner, monA.id).catch(() => null);   // that process stops here: its search never answers
        await h3.there;
        const [linked] = (await afterProc.runs(owner, monA.id)).data;
        assert.ok((await runOf(linked.id)).hold && (await monthOf(keyA.id)).reserved > 0, 'after the commit the run holds, with its ref');
        at += STALE_MS + 1;
        const recover = boot();
        await recover.tick();
        await recover.tick();
        assert.deepEqual(await monthOf(keyA.id), { spent: 0, reserved: 0 }, 'the tick gives that hold back');
        assert.deepEqual([(await runOf(linked.id)).status, (await runOf(linked.id)).hold], ['error', null]);
        ok('a hold and its run\'s ref commit together: a stop before holds nothing, one after is given back once');

        // settle-retry: the run answered ($0.02) but its settle failed and its last write did not. The ref and what the run
        // cost stay on its row, and the next tick settles that cost, once; a settle that works charges once and leaves nothing.
        const keyB = await keyFor(owner);
        const pays = { search: async () => answer(0.02) };
        // The run's end settles a hold it takes up from its ref, so the settle fails whichever way the hold is reached.
        const failing = (h) => h && { ...h, settle: async () => { throw new Error('connection reset'); } };
        const flaky = { ...keys, reserve: async (...a) => failing(await keys.reserve(...a)), resume: async (ref) => failing(await keys.resume(ref)) };
        const flakyProc = boot(pays, flaky);
        const monB = await flakyProc.create(owner, { ...body, name: 'Settle lanterns' }, { keyId: keyB.id });
        const settledLater = await flakyProc.runNow(owner, monB.id);
        assert.deepEqual([settledLater.status, settledLater.cost_usd], ['ok', 0.02], JSON.stringify(settledLater));
        const owing = await runOf(settledLater.id);
        assert.ok(owing.hold && owing.hold.id && near(owing.hold.cost_usd, 0.02), `the ref and the run's cost stay on its row: ${JSON.stringify(owing)}`);
        assert.ok(near((await monthOf(keyB.id)).reserved, 0.05), 'still held');
        await boot().tick();
        await boot().tick();
        const paidB = await monthOf(keyB.id);
        assert.ok(near(paidB.spent, 0.02) && near(paidB.reserved, 0), `the tick settles $0.02, once: ${JSON.stringify(paidB)}`);
        const closedB = await runOf(settledLater.id);
        assert.deepEqual([closedB.status, Number(closedB.cost_usd), closedB.hold], ['ok', 0.02, null]);
        const keyC = await keyFor(owner);
        const monC = await boot(pays).create(owner, { ...body, name: 'Settled lanterns' }, { keyId: keyC.id });
        const settledNow = await boot(pays).runNow(owner, monC.id);
        await boot().tick();
        const paidC = await monthOf(keyC.id);
        assert.ok(near(paidC.spent, 0.02) && near(paidC.reserved, 0) && (await runOf(settledNow.id)).hold === null, `a settle that works charges once: ${JSON.stringify(paidC)}`);
        ok('a run whose settle failed keeps its ref and cost, and the tick settles it once');

        // close-after-read: another process's tick comes in after the run read itself 'running' and before it marks what it
        // found as seen. The run's end and the close take its row in turn (inside the run's ending transaction the tick's
        // statements wait for it, as they wait on the row's lock in PostgreSQL), so one of them wins whole: here the run, with
        // its one new result, its event and its count; the tick then finds nothing to close.
        const keyD = await keyFor(owner);
        let closer = null, closing = null;
        const pausing = { tx: (fn) => db.tx(fn), prepare: (sql) => {
            const st = db.prepare(sql);
            if (!/INSERT INTO search_monitor_seen/.test(sql)) return st;
            return { ...st, get: async (...a) => {
                const c = closer;
                closer = null;
                if (c) { if (db.inTransaction()) closing = db.detached(() => c.tick()); else await c.tick(); }
                return st.get(...a);
            } };
        } };
        const longSearch = { search: async () => { at += STALE_MS + 1; return answer(0.02); } };
        const racing = createMonitors({ db: pausing, search: longSearch, keys, webhooks, now: clock, log: quiet, CHARGE });
        const monD = await racing.create(owner, { ...body, name: 'Racing lanterns' }, { keyId: keyD.id });
        const sentBefore = sent.length;
        closer = boot();
        const raced = await racing.runNow(owner, monD.id);
        await closing;
        assert.deepEqual([raced.status, raced.new_count], ['ok', 1], JSON.stringify(raced));
        assert.equal((await runOf(raced.id)).status, 'ok', 'the tick did not close the run that ended');
        assert.equal((await db.prepare('SELECT count(*)::int AS n FROM search_monitor_seen WHERE monitor_id = ?').get(monD.id)).n, 1);
        assert.equal(sent.length - sentBefore, 1, 'one event');
        assert.equal((await boot().get(owner, monD.id)).runs, 1, 'counted once');
        const paidD = await monthOf(keyD.id);
        assert.ok(near(paidD.spent, 0.02) && near(paidD.reserved, 0), JSON.stringify(paidD));
        ok('a tick that comes in while a run ends never leaves what it found marked seen on a closed run');

        // tick-after-cost-save-failure: a run answers ($0.02) past the timeout (longSearch), and another process's tick comes
        // in after it saved (or failed to save) that cost on its ref and before its end starts. A save that fails once is
        // followed by a settle at that cost right away, so the tick finds the hold settled and closes the run at the $0.02
        // the key was charged; a settle that fails too saves the cost on the ref again, and the tick settles that. With the
        // save working the tick settles the $0.02 on the ref; a tick before the answer gives the hold back ($0). Either way
        // once, nothing held, and the closed run sends nothing.
        // In each, the settle right after the answer fails (the original hold's). The cost is saved on the ref before that
        // settle; a save that fails there (failSave: it fails twice, there and under the lock) leaves the locked recovery.
        // tick-during-fallback-resume: the save fails and the tick comes in inside the settle that follows, after it read
        // the hold still reserved and before it settles it. That settle holds the run's row locked, so the tick (skipping
        // the row in PostgreSQL, waiting for it in PGlite) never settles the hold at $0 under it: $0.02, once.
        // both-writes-fail-before-lock: the first save and the first settle both fail, and the healthy tick (after the
        // answer, in the same millisecond) runs to its end before the run locks its row: it finds the answer confirmed on
        // the row but not priced, so it closes the run and keeps the hold for the run, which settles its $0.02 on it, once;
        // a tick after the recovery finds the $0.02 settled. A tick before the answer (the same millisecond) closes a row
        // no answer was confirmed on: that late answer charges nothing, whatever its writes did. Which came first is
        // settled on the run's row (the confirm takes only a running row), never by a clock, so a skewed clock changes nothing.
        const ownerR = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPR';   // an owner of its own, below its monitor limit
        const costRace = async (name, { failSave = false, k = keys, beforeAnswer = false, duringResume = false, afterRecovery = false, skew = 0, failConfirm = false, afterCost = false, inLate = false, stall = false, failCharge = 0, failMarker = 0, remove = false } = {}) => {
            const keyR = await keyFor(ownerR);
            const tickProc = boot();
            let saveFails = failSave ? 2 : 0, armed = false, ticked = 0, closing = null, resumed = false, costKnown = false, stalled = null, removed = null;
            // remove: right after the tick, the other process deletes the monitor (the run's row goes with it), before the
            // run learns what its answer cost.
            // remove 'mid' (delete-during-marker, PostgreSQL: PGlite's one connection never lets two transactions
            // interleave): that delete stops inside its transaction right after it read the monitor's open runs (the closed
            // run holds nothing, so it is not among them) and goes on only once the run comes to keep its charge owed: the
            // moment it locks the monitor to do so, or, with no such lock, once it has written that charge on the run.
            let reopen = () => {}, removing = null;
            const gate = new Promise((y) => { reopen = y; });
            const openRuns = /^SELECT id, hold FROM search_monitor_runs WHERE monitor_id = \? AND \(status = 'running' OR hold IS NOT NULL\) FOR UPDATE$/;
            const removeThere = async () => {
                if (!remove) return;
                if (remove !== 'mid') { removed = await tickProc.remove(ownerR, monR.id).catch((e) => ({ refused: e.message })); return; }
                let paused = () => {};
                const there = new Promise((y) => { paused = y; });
                const gated = { tx: (fn, o) => db.tx(fn, o), prepare: (sql) => {
                    const st = db.prepare(sql);
                    return openRuns.test(sql) ? { ...st, all: async (...a) => { const rows = await st.all(...a); paused(); await gate; return rows; } } : st;
                } };
                const remover = createMonitors({ db: gated, search: quick, keys, webhooks, now: clock, log: quiet, CHARGE });
                removing = remover.remove(ownerR, monR.id).then((x) => { removed = x; }, (e) => { removed = { refused: e.message }; });
                await there;
            };
            const parentLock = /^SELECT id FROM search_monitors WHERE id = \? FOR KEY SHARE$/;
            // The other process's tick reads its own clock: the same millisecond as the answer (skew 0), or one that runs
            // behind it or ahead of it. What happened first is never read from a clock, so it charges the same either way.
            const tickThere = async () => { at += skew; try { await tickProc.tick(); } finally { at -= skew; } };
            const cost = /^UPDATE search_monitor_runs SET hold = \? WHERE id = \? AND \(status = 'running' OR hold->>'answered_at' IS NOT NULL\)$/;
            // failCharge: the run's cost write after its charge on a cut-off fails that many times, as the database fails a
            // statement it will run again (40001), after the charge itself went through in the same transaction.
            const chargeWrite = /^UPDATE search_monitor_runs SET cost_usd = \?(, hold = NULL)? WHERE id = \?$/;
            let chargeFails = failCharge;
            // failMarker: the write that keeps that charge owed on the closed run (cut_off_owed) fails that many times, as
            // the database fails a statement it will run again (40001). reported: what the run logged as an error.
            const markerWrite = /^UPDATE search_monitor_runs SET hold = \? WHERE id = \? AND status <> 'running' AND hold IS NULL$/;
            let markerFails = failMarker, markerTries = 0;
            const reported = [];
            // The tick after the save comes in before the next transaction the run starts outside one (its end).
            const raceDb = { tx: async (fn, o) => {
                if (closing && !db.inTransaction()) { const c = closing; closing = null; await c; }
                if (armed && !db.inTransaction()) { armed = false; ticked++; await tickThere(); }
                return db.tx(fn, o);
            }, prepare: (sql) => {
                const raw = db.prepare(sql);
                // afterCost: the tick comes in once the run knows what its answer cost, before the next statement it sends
                // (whatever that is: here the cost save; before this fix, the run's draw of its answer's place in a sequence),
                // whether that statement then fails or not.
                const priced = async () => { if (afterCost && costKnown && !ticked && !db.inTransaction()) { ticked++; await tickThere(); } };
                const st = !afterCost ? raw : Object.fromEntries(['get', 'run', 'all'].map((m) => [m, async (...a) => { await priced(); return raw[m](...a); }]));
                // failConfirm: the run's confirm of its answer on its row fails.
                if (failConfirm && /^UPDATE search_monitor_runs SET hold = hold \|\| /.test(sql)) return { ...st, get: async () => { throw new Error('connection reset'); } };
                if (parentLock.test(sql)) return { ...st, get: async (...a) => { reopen(); return st.get(...a); } };
                if (markerWrite.test(sql)) return { ...st, run: async (...a) => {
                    markerTries++;
                    if (markerFails > 0) { markerFails--; throw Object.assign(new Error('could not serialize access due to concurrent update'), { code: '40001' }); }
                    const done = await st.run(...a);
                    reopen();
                    return done;
                } };
                if (chargeWrite.test(sql)) return { ...st, run: async (...a) => {
                    if (chargeFails > 0) { chargeFails--; throw Object.assign(new Error('could not serialize access due to concurrent update'), { code: '40001' }); }
                    return st.run(...a);
                } };
                if (!cost.test(sql)) return st;
                return { ...st, run: async (...a) => {
                    await priced();
                    const fails = saveFails > 0;
                    if (fails) saveFails--;
                    // After any save, the first failed one too (the tick then comes in before the recovery locks the row);
                    // afterRecovery: only after a save that took, or one the locked recovery made. One tick, never a second.
                    if (!ticked && !beforeAnswer && !duringResume && !afterCost && !inLate && !stall && (!afterRecovery || !fails || db.inTransaction())) armed = true;
                    if (fails) throw new Error('connection reset');
                    return st.run(...a);
                } };
            } };
            // The answer: its cost read (costKnown) once the run has waited for its late work. inLate: the tick comes in while
            // the run waits for that (its answer there, its cost not known yet). stall: that wait outlasts the timeout, so
            // the tick takes the run's worker for gone; stalled is what the key held right after that tick.
            const paid = () => {
                const a = Object.defineProperty({ results: [{ title: 'Lanterns', url: 'https://example.org/lanterns' }] }, CHARGE, { get: () => { costKnown = true; return 0.02; } });
                if (inLate || stall) Object.defineProperty(a, LATE, { value: { then: (y, n) => (async () => {
                    if (stall) at += STALE_MS + 1000;
                    ticked++;
                    await tickThere();
                    await removeThere();
                    if (stall) stalled = await monthOf(keyR.id);
                })().then(y, n) } });
                return a;
            };
            const slow = { search: async () => { at += STALE_MS + 5000; if (beforeAnswer) { ticked++; await tickThere(); await removeThere(); } return paid(); } };
            // Inside the run's first resume, once it has read the hold reserved: the tick, run to its end (from outside a
            // transaction the run holds it waits for it, so it finishes before the run's end starts), then the handle.
            const kr = duringResume ? { ...k, resume: async (ref) => {
                const h = await k.resume(ref);
                if (h && !resumed) {
                    resumed = true;
                    ticked++;
                    if (db.inTransaction()) closing = db.detached(() => tickThere()); else await tickThere();
                }
                return h;
            } } : k;
            const firstFails = { ...kr, reserve: async (...a) => ({ ...(await kr.reserve(...a)), settle: async () => { throw new Error('connection reset'); } }) };
            const proc = createMonitors({ db: raceDb, search: slow, keys: firstFails, webhooks, now: clock, log: { ...quiet, error: (x) => reported.push(x) }, CHARGE });
            const monR = await proc.create(ownerR, { ...body, name }, { keyId: keyR.id });
            const before = sent.length;
            const run = await proc.runNow(ownerR, monR.id).catch((e) => ({ threw: e.message }));
            reopen();
            await removing;
            await closing;
            assert.equal(run.threw, undefined, run.threw);
            assert.equal(ticked, 1, `${name}: the other process's tick ran`);
            await boot().tick();
            const row = await runOf(run.id);
            const owedLeft = (await db.prepare('SELECT count(*)::int AS n FROM search_monitor_owed').get()).n;
            return { row: row ? [row.status, row.error, Number(row.cost_usd), row.hold] : null, money: await monthOf(keyR.id), events: sent.length - before, stalled, markerTries, reported, removed, owedLeft };
        };
        for (const [name, opts, spent] of [
            ['Unsaved-cost race lanterns', { failSave: true }, 0.02],
            ['Unsaved-cost unsettled race lanterns', { failSave: true, k: { ...keys, resume: async (ref) => { const h = await keys.resume(ref); return h && { ...h, settle: async () => { throw new Error('connection reset'); } }; } } }, 0.02],
            ['Saved-cost race lanterns', {}, 0.02],
            ['Unanswered race lanterns', { beforeAnswer: true }, 0],
            ['Resume race lanterns', { failSave: true, duringResume: true }, 0.02],
            ['Both-writes-fail after-recovery lanterns', { failSave: true, afterRecovery: true }, 0.02],
            ['Both-writes-fail pre-answer lanterns', { failSave: true, beforeAnswer: true }, 0],
            // The tick's clock a second behind the run's, after the answer: still $0.02, once. Its clock a second ahead,
            // before the answer: still a late answer, never charged.
            ['Both-writes-fail slow-clock lanterns', { failSave: true, skew: -1000 }, 0.02],
            ['Both-writes-fail fast-clock pre-answer lanterns', { failSave: true, beforeAnswer: true, skew: 1000 }, 0],
            // An answer whose confirm on its row failed is never charged as coming first.
            ['Both-writes-fail unconfirmed lanterns', { failSave: true, failConfirm: true }, 0],
            // tick-while-order-pending (review of c40b55e6): the tick comes in once the run knows its answer's cost, before any statement it
            // sends after that (both writes after it then failing, or working); or while the run waits to learn that cost.
            // The answer came first, and its confirm on the row says so: the tick closes the run but keeps its hold for
            // the live worker to settle, so $0.02, once, nothing held, nothing sent.
            ['Both-writes-fail priced-unsent lanterns', { failSave: true, afterCost: true }, 0.02],
            ['Priced-unsent lanterns', { afterCost: true }, 0.02],
            ['Unpriced lanterns', { inLate: true }, 0.02],
            // A worker that takes longer than the timeout to price its answer is taken for gone: the tick gives the hold back
            // at no charge (the key holds nothing meanwhile), and the worker, alive after all, charges its $0.02 once.
            ['Stalled lanterns', { stall: true }, 0.02],
            // stalled-charge-rollback (review of ac434aa5): the run's cost write after that charge fails once (40001), rolling
            // the charge back with it: the whole end runs again and charges $0.02, once. Failing on every attempt, the
            // confirmed cost and its usage id stay on the closed run, and the tick charges them: $0.02, once. A tick before
            // the answer still charges nothing.
            ['Stalled rolled-back-charge lanterns', { stall: true, failCharge: 1 }, 0.02],
            ['Stalled charge-never-written lanterns', { stall: true, failCharge: Infinity }, 0.02],
            ['Stalled pre-answer rolled-back-charge lanterns', { beforeAnswer: true, failCharge: Infinity }, 0],
            // retry-owed-marker (review of 2915b844): the charge is never written and the first write that keeps it owed
            // on the closed run fails too (40001): that write runs again, commits, and the healthy tick charges $0.02 once.
            // A tick before the answer still charges nothing, whatever that write would do.
            ['Stalled owed-marker-retried lanterns', { stall: true, failCharge: Infinity, failMarker: 1 }, 0.02],
            ['Stalled pre-answer owed-marker lanterns', { beforeAnswer: true, failCharge: Infinity, failMarker: Infinity }, 0],
            // delete-after-confirmed-cutoff (review of 922d8a5a): right after that tick the monitor is deleted (the cut-off
            // gave its hold back, so the delete goes through, and the run's row goes with it) before the run prices its
            // answer. The answer was confirmed before the cut-off: $0.02, once, charged on the usage row by its id. That
            // charge never written, what the key owes is kept outside the deleted row, and the tick charges it: $0.02,
            // once. A delete after a tick that came before the answer: $0.
            ['Stalled deleted lanterns', { stall: true, remove: true }, 0.02],
            ['Stalled deleted charge-never-written lanterns', { stall: true, remove: true, failCharge: Infinity }, 0.02],
            ['Deleted pre-answer lanterns', { beforeAnswer: true, remove: true }, 0],
            ['Deleted pre-answer charge-never-written lanterns', { beforeAnswer: true, remove: true, failCharge: Infinity }, 0],
            // delete-during-marker (review of 41727be3): that delete has read the monitor's runs (the cut-off one holding
            // nothing) when the run, its charge never written, comes to keep it owed. The delete finishes first and the
            // charge is kept outside the deleted row: $0.02, once, nothing held, nothing sent. (It was written on the run's
            // row, which the delete then took away with it: $0.)
            ...(db.store === 'pglite' ? [] : [['Stalled mid-delete charge-never-written lanterns', { stall: true, remove: 'mid', failCharge: Infinity }, 0.02]]),
        ]) {
            const r = await costRace(name, opts);
            assert.deepEqual(r.reported, [], `${name}: nothing reported lost`);
            if (opts.failMarker === 1) assert.equal(r.markerTries, 2, `${name}: the owed charge's write ran again once`);
            if (opts.stall) assert.deepEqual(r.stalled, { spent: 0, reserved: 0 }, `${name}: a worker gone past the timeout holds nothing`);
            assert.ok(near(r.money.spent, spent) && near(r.money.reserved, 0), `${name}: $${spent} once, nothing held: ${JSON.stringify(r.money)}`);
            assert.equal(r.owedLeft, 0, `${name}: nothing is left owed`);
            if (opts.remove) {
                assert.deepEqual([r.removed, r.row, r.events], [{ id: r.removed && r.removed.id, removed: true }, null, 0], `${name}: deleted, its run with it, nothing sent: ${JSON.stringify(r)}`);
                continue;
            }
            // PostgreSQL's tick skips a row the run holds locked, so there the run's own end may take it (ok, one event).
            if (opts.duringResume && db.store !== 'pglite' && r.row[0] === 'ok') {
                assert.deepEqual([r.row, r.events], [['ok', null, spent, null], 1], `${name}: ended by the run: ${JSON.stringify(r)}`);
                continue;
            }
            assert.deepEqual(r.row, ['error', 'the service restarted while this run was going; the next run searches again', spent, null], `${name}: closed by the tick: ${JSON.stringify(r.row)}`);
            assert.equal(r.events, 0, `${name}: the closed run sends nothing`);
        }
        // retry-owed-marker, never committing: every attempt at that write fails (40001), so nothing is left to charge the
        // answer by; the run reports it as an error, once, naming the usage row and what it owed (never a silent $0).
        {
            const r = await costRace('Stalled owed-marker-lost lanterns', { stall: true, failCharge: Infinity, failMarker: Infinity });
            assert.equal(r.markerTries, 6, 'the owed charge\'s write is run again on every retryable failure');
            assert.equal(r.reported.length, 1, JSON.stringify(r.reported));
            assert.match(r.reported[0], /after its cut-off could not be kept for the tick: \$0\.02 on usage \S+ is not charged/);
            assert.deepEqual(r.money, { spent: 0, reserved: 0 });
            assert.equal(r.events, 0);
        }
        // cut-off-charge: a hold given back as a cut-off is charged by its usage id once, never past what is left of the cap,
        // and a hold settled the ordinary way (or still held) is never charged this way.
        {
            const keyK = await keyFor(ownerR);
            const cut = await keys.reserve(await keyRow(keyK.id), 'search:/v1/search/monitors', false, 0.05, true);
            assert.equal(await keys.cutOffCharge(cut.ref, { cost_usd: 0.02 }), null, 'a hold still held is not charged this way');
            await (await keys.resume(cut.ref)).settle({ cost_usd: 0, cutOff: true });
            assert.deepEqual(await monthOf(keyK.id), { spent: 0, reserved: 0 }, 'a cut-off gives the hold back at no charge');
            const rest = await keys.reserve(await keyRow(keyK.id), 'search:/v1/search/monitors', false, 0.99, true);
            assert.ok(near(await keys.cutOffCharge(cut.ref, { cost_usd: 0.02 }), 0.01), 'never past what is left of the cap');
            assert.equal(await keys.cutOffCharge(cut.ref, { cost_usd: 0.02 }), null, 'once');
            assert.equal(await keys.cutOffCharge({ ...cut.ref, free: true }, { cost_usd: 0.02 }), null);
            await rest.settle({ cost_usd: 0.03 });
            assert.equal(await keys.cutOffCharge(rest.ref, { cost_usd: 0.02 }), null, 'a settled hold is not charged again');
            const mk = await monthOf(keyK.id);
            assert.ok(near(mk.spent, 0.04) && near(mk.reserved, 0), JSON.stringify(mk));
        }
        ok('a tick after a run\'s cost save failed (its first settle failing too, before its row is locked), or inside the settle that follows, still charges what its answer cost, once; a late answer charges nothing');

        // tick-between-cost-attempts: the run answers ($0.02 of a $0.05 hold) past the timeout, and the first transaction it
        // then starts with its row locked is rolled back by the database (40001, thrown at the end of its callback, before
        // its commit) and run again, as openvibe-sdk/db runs it; another process's tick runs to its end between the rollback
        // and the retry (or just before that transaction). The answer's cost was settled on its own first, so the tick finds
        // the hold settled and closes the run at the $0.02 the key was charged: once, nothing held, no event. A tick before
        // the answer gives the hold back, and the late answer charges nothing: $0.
        // first-settle-fails-before-lock: the same with that settle right after the answer failing in the run's process only
        // (firstFails). The $0.02 was saved on the ref before it, so a healthy tick that runs to its end before any later
        // transaction of the run (the one that would lock its row) settles the hold at $0.02, never at 0: once, no hold, no
        // event. Rolled back and retried, the same; a tick before the answer still gives it all back.
        {
            const lockRun = /^SELECT status(, cost_usd)?(, hold)? FROM search_monitor_runs WHERE id = \? FOR UPDATE$/;
            const serialization = () => Object.assign(new Error('could not serialize access due to concurrent update'), { code: '40001' });
            const ownerT = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPT';   // an owner of its own: the first one is near its monitor limit
            const between = async (name, when, firstFails = false) => {
                const keyT = await keyFor(ownerT);
                const tickProc = boot();
                let answered = false, pending = true, locked = false, ticked = 0;
                const tickNow = async () => { ticked++; await tickProc.tick(); };
                const tdb = { prepare: (sql) => {
                    const st = db.prepare(sql);
                    if (!lockRun.test(sql)) return st;
                    return { ...st, get: async (...a) => { locked = true; return st.get(...a); } };
                }, tx: async (fn, o) => {
                    if (!answered || !pending || db.inTransaction()) return db.tx(fn, o);
                    if (when === 'before-lock') { pending = false; await tickNow(); return db.tx(fn, o); }
                    let rolledBack = false;
                    locked = false;
                    try {
                        return await db.tx(async (t) => {
                            const out = await fn(t);
                            if (locked && pending) { pending = false; rolledBack = true; throw serialization(); }
                            return out;
                        }, { ...(o || {}), retries: 0 });
                    } catch (e) { if (!rolledBack) throw e; }
                    await tickNow();           // the other process's tick, between the rollback and the retry
                    return db.tx(fn, o);       // the retry
                } };
                const slow = { search: async () => { at += STALE_MS + 1; if (when === 'before-answer') await tickNow(); answered = true; return answer(0.02); } };
                const runKeys = firstFails ? { ...keys, reserve: async (...a) => ({ ...(await keys.reserve(...a)), settle: async () => { throw new Error('connection reset'); } }) } : keys;
                const proc = createMonitors({ db: tdb, search: slow, keys: runKeys, webhooks, now: clock, log: quiet, CHARGE });
                const monT = await proc.create(ownerT, { ...body, name }, { keyId: keyT.id });
                const before = sent.length;
                const run = await proc.runNow(ownerT, monT.id).catch((e) => ({ threw: e.message }));
                assert.equal(run.threw, undefined, run.threw);
                assert.equal(pending, false, `${name}: the rollback (or the tick before the lock) happened`);
                await boot().tick();
                const row = await runOf(run.id);
                return { row: [row.status, row.error, Number(row.cost_usd), row.hold], money: await monthOf(keyT.id), events: sent.length - before, ticked };
            };
            for (const [name, when, spent, ticks, firstFails] of [
                ['Rolled-back cost lanterns', 'retry', 0.02, 1],
                ['Pre-lock tick lanterns', 'before-lock', 0.02, 1],
                ['Pre-answer rolled-back lanterns', 'before-answer', 0, 2],
                ['First-settle-failure pre-lock lanterns', 'before-lock', 0.02, 1, true],
                ['First-settle-failure rolled-back lanterns', 'retry', 0.02, 1, true],
                ['First-settle-failure pre-answer lanterns', 'before-answer', 0, 2, true],
            ]) {
                const r = await between(name, when, firstFails);
                assert.equal(r.ticked, ticks, `${name}: the other process's tick ran`);
                assert.ok(near(r.money.spent, spent) && near(r.money.reserved, 0), `${name}: $${spent} once, nothing held: ${JSON.stringify(r.money)}`);
                assert.deepEqual(r.row, ['error', 'the service restarted while this run was going; the next run searches again', spent, null], `${name}: closed by the tick: ${JSON.stringify(r.row)}`);
                assert.equal(r.events, 0, `${name}: the closed run sends nothing`);
            }
        }
        ok('a tick between a rolled-back attempt and its retry, or before the lock after a failed first settle, still charges what the answer cost, once');

        // retry-after-settle: a run answers ($0.02 of a $0.05 hold); its end settles, then the database fails it with a
        // serialization failure (40001) once, at the insert that marks what it found seen. The whole end rolls back (the
        // settle with it) and runs again: the second attempt settles again from the ref, so the key is charged $0.02 once and
        // nothing stays held, and the run is kept, sent and counted once. Without the failure the totals are the same.
        const failOnce = (pattern, times = 1) => {
            let left = times;
            const fail = () => { if (left > 0) { left--; throw Object.assign(new Error('could not serialize access due to concurrent update'), { code: '40001' }); } };
            return { left: () => left, db: { tx: (fn, o) => db.tx(fn, o), prepare: (sql) => {
                const st = db.prepare(sql);
                if (!pattern.test(sql)) return st;
                return { get: async (...a) => { fail(); return st.get(...a); }, all: (...a) => st.all(...a), run: async (...a) => { fail(); return st.run(...a); } };
            } } };
        };
        const retried = async (name, pattern, times = 1) => {
            const k = await keyFor(owner);
            const f = pattern ? failOnce(pattern, times) : null;
            const proc = createMonitors({ db: f ? f.db : db, search: pays, keys, webhooks, now: clock, log: quiet, CHARGE });
            const monR = await proc.create(owner, { ...body, name }, { keyId: k.id });
            const before = sent.length;
            const run = await proc.runNow(owner, monR.id);
            if (f) assert.equal(f.left(), 0, 'the failure was thrown');
            await boot().tick();
            const row = await runOf(run.id);
            return { run: [run.status, run.new_count, run.cost_usd], row: [row.status, Number(row.cost_usd), row.hold], money: await monthOf(k.id),
                events: sent.length - before, runs: (await boot().get(owner, monR.id)).runs,
                seen: (await db.prepare('SELECT count(*)::int AS n FROM search_monitor_seen WHERE monitor_id = ?').get(monR.id)).n };
        };
        const plain = await retried('Unretried lanterns', null);
        const again = await retried('Retried lanterns', /INSERT INTO search_monitor_seen/);
        assert.ok(near(again.money.spent, 0.02) && near(again.money.reserved, 0), `a retried end charges $0.02 once and holds nothing: ${JSON.stringify(again.money)}`);
        assert.deepEqual(again.run, ['ok', 1, 0.02]);
        assert.deepEqual(again.row, ['ok', 0.02, null]);
        assert.deepEqual([again.events, again.runs, again.seen], [1, 1, 1], 'one event, counted once, seen once');
        assert.ok(near(plain.money.spent, 0.02) && near(plain.money.reserved, 0));
        assert.deepEqual({ ...again, money: null }, { ...plain, money: null }, 'the same as a run whose end never retried');
        ok('an end the database retries after its settle charges once and gives the rest of the hold back');

        // settle-after-retry-limit: the seen insert fails (40001) once, twice, then on every attempt after the $0.02 answer.
        // Once or twice the end commits on a later attempt: the same as an end never retried. On every attempt the retries
        // run out: the run still says what it cost, the key is charged $0.02 once and holds nothing, nothing is kept or
        // sent, and the tick past the timeout charges nothing more.
        const twice = await retried('Twice-retried lanterns', /INSERT INTO search_monitor_seen/, 2);
        assert.deepEqual({ ...twice, money: null }, { ...plain, money: null }, 'two failures: the same as an end never retried');
        assert.ok(near(twice.money.spent, 0.02) && near(twice.money.reserved, 0), JSON.stringify(twice.money));
        {
            const k = await keyFor(owner);
            const f = failOnce(/INSERT INTO search_monitor_seen/, Infinity);
            const proc = createMonitors({ db: f.db, search: pays, keys, webhooks, now: clock, log: quiet, CHARGE });
            const monX = await proc.create(owner, { ...body, name: 'Exhausted lanterns' }, { keyId: k.id });
            const before = sent.length;
            const run = await proc.runNow(owner, monX.id).catch((e) => ({ threw: e.message }));
            assert.equal(run.threw, undefined, `an end the database never lets commit does not throw: ${run.threw}`);
            assert.deepEqual([run.status, run.cost_usd], ['error', 0.02], JSON.stringify(run));
            assert.match(run.error, /end could not be written/);
            const mid = await monthOf(k.id);
            assert.ok(near(mid.spent, 0.02) && near(mid.reserved, 0), `the answer's $0.02 is charged, the rest given back: ${JSON.stringify(mid)}`);
            at += STALE_MS + 1;
            await boot().tick();
            const row = await runOf(run.id);
            assert.deepEqual([row.status, Number(row.cost_usd), row.hold], ['error', 0.02, null], JSON.stringify(row));
            const paidX = await monthOf(k.id);
            assert.ok(near(paidX.spent, 0.02) && near(paidX.reserved, 0), `charged once, nothing held after the tick: ${JSON.stringify(paidX)}`);
            assert.equal(sent.length - before, 0, 'no event');
            assert.equal((await db.prepare('SELECT count(*)::int AS n FROM search_monitor_seen WHERE monitor_id = ?').get(monX.id)).n, 0, 'nothing marked seen');
            assert.equal((await boot().get(owner, monX.id)).runs, 1, 'counted once');
        }
        // The recovery itself fails too (the process stops): the answer's cost was charged right after it came, the ref
        // stays on the running row, and the tick past the timeout closes it at that charge, charging nothing more.
        {
            const k = await keyFor(owner);
            const f = failOnce(/INSERT INTO search_monitor_seen|SET finished_at/, Infinity);
            const proc = createMonitors({ db: f.db, search: pays, keys, webhooks, now: clock, log: quiet, CHARGE });
            const monY = await proc.create(owner, { ...body, name: 'Stopped-end lanterns' }, { keyId: k.id });
            const run = await proc.runNow(owner, monY.id).catch((e) => ({ threw: e.message }));
            assert.equal(run.threw, undefined, run.threw);
            const leftRow = await runOf(run.id);
            assert.ok(leftRow.status === 'running' && leftRow.hold && leftRow.hold.id, `the ref stays on the row: ${JSON.stringify(leftRow)}`);
            const midY = await monthOf(k.id);
            assert.ok(near(midY.spent, 0.02) && near(midY.reserved, 0), `the answer's $0.02 is charged before the end: ${JSON.stringify(midY)}`);
            at += STALE_MS + 1;
            await boot().tick();
            await boot().tick();
            const paidY = await monthOf(k.id);
            assert.ok(near(paidY.spent, 0.02) && near(paidY.reserved, 0), `the tick charges the answer's $0.02, once: ${JSON.stringify(paidY)}`);
            const closedY = await runOf(run.id);
            assert.deepEqual([closedY.status, Number(closedY.cost_usd), closedY.hold], ['error', 0.02, null], JSON.stringify(closedY));
        }
        // cost-save-and-end-fail: after the $0.02 answer every write to the run fails but its link (the cost saved on the
        // ref, the end, the recovery's end): the hold is settled at $0.02 on its own, so the healthy tick past the timeout
        // closes the row at that charge. $0.02 spent once, nothing held, no event.
        {
            const k = await keyFor(owner);
            const f = failOnce(/^UPDATE search_monitor_runs SET (?!.*RETURNING id)/, Infinity);
            const proc = createMonitors({ db: f.db, search: pays, keys, webhooks, now: clock, log: quiet, CHARGE });
            const monZ = await proc.create(owner, { ...body, name: 'Unsaved-cost lanterns' }, { keyId: k.id });
            const before = sent.length;
            const run = await proc.runNow(owner, monZ.id).catch((e) => ({ threw: e.message }));
            assert.equal(run.threw, undefined, run.threw);
            const leftRow = await runOf(run.id);
            assert.ok(leftRow.status === 'running' && leftRow.hold && leftRow.hold.cost_usd == null, `the ref was linked, its cost never saved: ${JSON.stringify(leftRow)}`);
            const mid = await monthOf(k.id);
            assert.ok(near(mid.spent, 0.02) && near(mid.reserved, 0), `the answer's $0.02 is settled without the row: ${JSON.stringify(mid)}`);
            at += STALE_MS + 1;
            await boot().tick();
            await boot().tick();
            const closedZ = await runOf(run.id);
            assert.deepEqual([closedZ.status, Number(closedZ.cost_usd), closedZ.hold], ['error', 0.02, null], JSON.stringify(closedZ));
            const paidZ = await monthOf(k.id);
            assert.ok(near(paidZ.spent, 0.02) && near(paidZ.reserved, 0), `charged $0.02 once, nothing held: ${JSON.stringify(paidZ)}`);
            assert.equal(sent.length - before, 0, 'no event');
        }
        ok('an end whose retries run out charges what the answer cost, once, holds nothing and sends nothing');

        // retry-feed-events: a Find feed's end is retried after its records (and their webhooks) were written: the events
        // the rolled-back attempt queued are never sent, only the last attempt's, once each.
        const feedTold = [];
        const feedHooks = { emit: async () => {}, findFeed: async (x) => { feedTold.push(x); return 1; } };
        const feedPays = { search: async () => Object.defineProperty({ results: [{ url: 'https://example.org/lantern-fair', title: 'Lantern fair', summary: { fair: 'Lisbon lantern fair' } }] }, CHARGE, { value: 0 }) };
        const feedRun = async (pattern) => {
            const f = pattern ? failOnce(pattern) : null;
            const mons = createMonitors({ db: f ? f.db : db, search: feedPays, keys, webhooks: feedHooks, now: clock, log: quiet, CHARGE, feeds: true });
            const ff = createFindFeeds({ db, monitors: mons });
            const made = await ff.create(owner, { name: `Lantern fairs ${pattern ? 'retried' : 'plain'}`, subject: 'Lantern fairs in Lisbon', fields: { fair: { type: 'text' } }, key: ['fair'], every: '1d' });
            const before = feedTold.length;
            const r = await ff.runNow(owner, made.id);
            if (f) assert.equal(f.left(), 0, 'the failure was thrown');
            return { status: r.status, feed: r.feed, events: feedTold.slice(before).map((x) => x.event.type) };
        };
        const feedPlain = await feedRun(null);
        const feedAgain = await feedRun(/UPDATE search_monitor_runs SET finished_at/);
        assert.deepEqual(feedPlain, { status: 'ok', feed: { new: 1, changed: 0, ending: 0 }, events: ['new'] }, JSON.stringify(feedPlain));
        assert.deepEqual(feedAgain, feedPlain, 'a retried end sends what one end sends, once');
        ok('a retried end sends only its last attempt\'s feed events');

        // delete-pages: older runs without a ref fill whole pages before a paid run a stopped process left; deleting the
        // monitor gives every hold back (199, 200, 201 of them), and refuses, keeping the monitor and the ref, while one cannot.
        const filled = async (n, name, k = keys) => {
            const keyE = await keyFor(owner);
            const monE = await boot().create(owner, { ...body, name }, { keyId: keyE.id });
            const from = at - STALE_MS - 3600000;
            await db.prepare("INSERT INTO search_monitor_runs (id, monitor_id, started_at, status) SELECT 'monr_page_' || ? || '_' || lpad(g::text, 4, '0'), ?, ?::timestamptz + g * interval '1 millisecond', 'running' FROM generate_series(1, ?::int) g")
                .run(name, monE.id, iso(from), n);
            const h = await k.reserve(await keyRow(keyE.id), 'search:/v1/search/monitors', false, 0.05, true);
            const paidRun = `monr_paid_${name}`;
            await db.prepare("INSERT INTO search_monitor_runs (id, monitor_id, started_at, status, hold) VALUES (?, ?, ?, 'running', ?)").run(paidRun, monE.id, iso(from + 60000), JSON.stringify(h.ref));
            return { keyE, monE, paidRun };
        };
        for (const n of [199, 200, 201]) {
            const { keyE, monE } = await filled(n, `p${n}`);
            assert.deepEqual(await boot().remove(owner, monE.id), { id: monE.id, removed: true });
            assert.deepEqual(await monthOf(keyE.id), { spent: 0, reserved: 0 }, `${n} older runs: the paid run's hold is given back`);
        }
        const stuckPage = await filled(200, 'stuck');
        const refused = await boot(quick, broken).remove(owner, stuckPage.monE.id).then(() => null, (e) => e);
        assert.deepEqual([refused && refused.status, refused && refused.code], [503, 'search.monitor_busy'], String(refused));
        assert.equal((await next.get(owner, stuckPage.monE.id)).id, stuckPage.monE.id, 'the monitor stays');
        assert.ok((await runOf(stuckPage.paidRun)).hold && (await monthOf(stuckPage.keyE.id)).reserved > 0, 'and so do the ref and its hold');
        await boot().remove(owner, stuckPage.monE.id);
        assert.deepEqual(await monthOf(stuckPage.keyE.id), { spent: 0, reserved: 0 });
        // A run started after this process booted, by a process that stopped since: the delete waits for it to be closed.
        const keyG = await keyFor(owner);
        const remover = boot();
        const h4 = hang();
        const stopped = boot(h4.search);
        const monG = await stopped.create(owner, { ...body, name: 'Stopped lanterns' }, { keyId: keyG.id });
        stopped.runNow(owner, monG.id).catch(() => null);   // never answers
        await h4.there;
        const wait = await remover.remove(owner, monG.id).then(() => null, (e) => e);
        assert.deepEqual([wait && wait.status, wait && wait.code], [503, 'search.monitor_busy'], String(wait));
        assert.ok((await monthOf(keyG.id)).reserved > 0 && (await remover.get(owner, monG.id)).id === monG.id, 'the monitor and its hold stay');
        at += STALE_MS + 1;
        await remover.tick();
        assert.deepEqual(await remover.remove(owner, monG.id), { id: monG.id, removed: true });
        assert.deepEqual(await monthOf(keyG.id), { spent: 0, reserved: 0 });
        ok('deleting a monitor gives back every page of held runs, or refuses and keeps them');
    } finally { await dbh.close(); }
    console.log(`search monitors restart: ${pass} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
