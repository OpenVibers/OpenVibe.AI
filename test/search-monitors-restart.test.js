'use strict';
// Search monitors across a restart (audit 12-24): a run a stopped process left 'running' keeps its Exchange key hold's
// ref on its row; past the timeout the tick closes it as an error and gives the hold back (the key's reserved goes to
// 0, nothing is charged); a run still going in this process is never closed; a late answer from the old process is not
// kept or sent and not charged; a run made by an older release (no ref) closes too; a give-back that fails leaves the
// run for the next round; and deleting the monitor gives the hold back first.
const assert = require('node:assert/strict');
const { testDb } = require('./db');
const { createKeys } = require('../server/platform/keys');
const { CHARGE } = require('../server/search');
const { createMonitors, STALE_MS } = require('../server/search/monitors');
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
    } finally { await dbh.close(); }
    console.log(`search monitors restart: ${pass} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
