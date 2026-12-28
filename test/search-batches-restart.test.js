'use strict';
// Search batches across a restart (audit 12-24): an item a stopped process had claimed closes as an error at no cost,
// its Exchange key hold goes back and its batch finishes (so the owner's limit, cancel and the 7-day clean-up work
// again); batches whose items run elsewhere never hold up a newer batch; cancel closes the items claimed before the
// restart at once; and a late answer from the old process is never counted twice.
const assert = require('node:assert/strict');
const { testDb } = require('./db');
const { createKeys } = require('../server/platform/keys');
const { CHARGE } = require('../server/search');
const { createBatches, STALE_MS } = require('../server/search/batches');

const quiet = { warn() {}, log() {}, error() {} };
const month = () => new Date().toISOString().slice(0, 7);
const answer = (cost) => Object.defineProperty({ results: [{ title: 'Lanterns', url: 'https://example.org/' }] }, CHARGE, { value: cost });

(async () => {
    let pass = 0;
    const ok = (m) => { pass++; console.log(`  ✓ ${m}`); };
    const dbh = await testDb();
    const db = dbh.db;
    const keys = createKeys({ db });
    const keyFor = async (owner) => (await keys.create(owner, { name: 'Batches', monthly_cap_usd: 1, allowed_models: [], expires_at: new Date(Date.now() + 3600000).toISOString() })).key;
    const monthOf = async (keyId) => {
        const m = await db.prepare('SELECT spent, reserved FROM exchange_key_months WHERE key_id = ? AND month = ?').get(keyId, month());
        return { spent: Number((m || {}).spent) || 0, reserved: Number((m || {}).reserved) || 0 };
    };
    const near = (a, b) => Math.abs(a - b) < 1e-9;
    const quick = { prepare: async () => ({ ceiling: 0.05 }), search: async () => answer(0.01), contents: async () => answer(0) };
    let at = Date.now();
    const clock = () => at;
    const boot = (search = quick, k = keys) => createBatches({ db, search, keys: k, now: clock, log: quiet, CHARGE });   // one process
    try {
        // A paid item is running when the process stops (its search never answers there).
        const ownerA = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPA';
        const keyA = await keyFor(ownerA);
        let reached, release;
        const there = new Promise((y) => { reached = y; });
        const late = new Promise((y) => { release = y; });
        const hung = { ...quick, search: async () => { reached(); await late; return answer(0.02); } };
        const old = boot(hung);
        const a = await old.create(ownerA, { requests: [{ custom_id: 'one', body: { q: 'lantern makers Lisbon' } }], max_cost_usd: 0.5 }, { keyId: keyA.id });
        const oldTick = old.tick();
        await there;
        assert.ok((await monthOf(keyA.id)).reserved > 0, 'the item holds on the key while it runs');
        const held = await db.prepare('SELECT status, started_at, hold FROM search_batch_items WHERE batch_id = ?').get(a.id);
        assert.equal(held.status, 'running');
        assert.ok(held.started_at && held.hold, 'the claim keeps its time and its hold');

        // The new process: the item is not closed while it could still be running somewhere ...
        at += 60000;
        const next = boot();
        await next.tick();
        assert.equal((await next.get(ownerA, a.id)).status, 'running', 'an item claimed a minute ago is left alone');
        // ... and once it has run longer than any search, it closes: no answer, no charge, the hold goes back.
        at += STALE_MS;
        await next.tick();
        const closed = await next.get(ownerA, a.id);
        assert.deepEqual([closed.status, closed.done, closed.failed, closed.cost_usd], ['done', 0, 1, 0], JSON.stringify(closed));
        assert.equal(closed.items[0].status, 'error');
        assert.match(closed.items[0].error, /restarted/);
        assert.deepEqual(await monthOf(keyA.id), { spent: 0, reserved: 0 }, 'the key\'s hold is given back');
        ok('an item cut off by a restart closes at no cost, its hold goes back, and its batch finishes');

        // The old process answers late: nothing is counted twice and the key is not charged for the closed item.
        release();
        await oldTick;
        const after = await next.get(ownerA, a.id);
        assert.deepEqual([after.status, after.done, after.failed, after.cost_usd, after.items[0].status], ['done', 0, 1, 0, 'error']);
        assert.deepEqual(await monthOf(keyA.id), { spent: 0, reserved: 0 });
        ok('a late answer to a closed item is counted once and charged once');

        // Ten batches whose items were claimed by a stopped process (a minute ago, so not closed yet) and an owner at the
        // limit of 5: a newer batch of anyone's still runs.
        const ownerB = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPB', ownerC = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPC';
        const stuck = [];
        for (let i = 0; i < 10; i++) {
            const b = await boot().create(i < 5 ? ownerB : ownerC, { requests: [{ custom_id: 'x', body: { q: `lanterns ${i}` } }] });
            await db.prepare("UPDATE search_batch_items SET status = 'running', started_at = ? WHERE batch_id = ?").run(new Date(at - 60000).toISOString(), b.id);
            await db.prepare("UPDATE search_batches SET status = 'running', created_at = ? WHERE id = ?").run(new Date(at - 3600000 + i).toISOString(), b.id);
            stuck.push(b.id);
        }
        const fresh = boot();
        await assert.rejects(fresh.create(ownerB, { requests: [{ body: { q: 'lanterns' } }] }), /at most 5 batches/);
        const ownerN = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPN';
        const n = await fresh.create(ownerN, { requests: [{ custom_id: 'new', body: { q: 'lantern shops Porto' } }] });
        assert.equal(await fresh.tick(), 1, 'the newer batch\'s item runs');
        assert.equal((await fresh.get(ownerN, n.id)).status, 'done');
        ok('batches whose items run elsewhere do not hold up a newer batch');

        // Past the longest search they close; the owner may start batches again, and after 7 days they are cleaned up.
        at += STALE_MS + 60000;
        await fresh.tick();
        for (const id of stuck) assert.equal((await db.prepare('SELECT status FROM search_batches WHERE id = ?').get(id)).status, 'done');
        const again = await fresh.create(ownerB, { requests: [{ body: { q: 'lanterns' } }] });
        assert.equal(again.status, 'queued', 'the owner\'s limit counts only open batches');
        await fresh.drain();
        at += 8 * 86400000;
        await fresh.tick();
        for (const id of stuck) assert.equal(await db.prepare('SELECT id FROM search_batches WHERE id = ?').get(id), undefined, 'cleaned up after 7 days');
        ok('closed batches free the owner\'s limit and are cleaned up after 7 days');

        // An item claimed by a release that kept no claim time closes the same way.
        const ownerO = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPO';
        const o = await boot().create(ownerO, { requests: [{ custom_id: 'old', body: { q: 'lanterns' } }] });
        await db.prepare("UPDATE search_batch_items SET status = 'running', started_at = NULL WHERE batch_id = ?").run(o.id);
        await db.prepare("UPDATE search_batches SET status = 'running' WHERE id = ?").run(o.id);
        at += 60000;
        await boot().tick();
        assert.deepEqual((await db.prepare('SELECT status, failed_count FROM search_batches WHERE id = ?').get(o.id)), { status: 'done', failed_count: 1 });
        ok('an item claimed before this release closes too');

        // Cancel after a restart: the item the stopped process had claimed closes at once and its hold goes back; the
        // items not started are skipped.
        const ownerK = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPK';
        const keyK = await keyFor(ownerK);
        let reachedK;
        const thereK = new Promise((y) => { reachedK = y; });
        let sentK = 0;
        const hangs = { ...quick, search: async () => { if (++sentK === 3) reachedK(); return new Promise(() => {}); } };   // three at a time
        const before = boot(hangs);
        const k = await before.create(ownerK, { requests: [{ custom_id: 'a', body: { q: 'lantern a' } }, { custom_id: 'b', body: { q: 'lantern b' } }, { custom_id: 'c', body: { q: 'lantern c' } }, { custom_id: 'd', body: { q: 'lantern d' } }] }, { keyId: keyK.id });
        before.tick();
        await thereK;
        assert.ok((await monthOf(keyK.id)).reserved > 0);
        at += 1000;
        const restarted = boot();
        const cancelled = await restarted.cancel(ownerK, k.id);
        assert.equal(cancelled.status, 'cancelled');
        assert.deepEqual(cancelled.items.map((x) => x.status), ['error', 'error', 'error', 'skipped'], JSON.stringify(cancelled.items));
        const mK = await monthOf(keyK.id);
        assert.ok(near(mK.spent, 0) && near(mK.reserved, 0), `every hold of the cut-off items is given back (${JSON.stringify(mK)})`);
        ok('cancel after a restart closes the items claimed before it and gives their holds back');

        // Giving the hold back fails once: the item is left as it is, and the next round closes it and gives it back.
        const ownerF = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPF';
        const keyF = await keyFor(ownerF);
        let reachedF;
        const thereF = new Promise((y) => { reachedF = y; });
        const f = await boot({ ...quick, search: async () => { reachedF(); return new Promise(() => {}); } })
            .create(ownerF, { requests: [{ custom_id: 'f', body: { q: 'lanterns' } }] }, { keyId: keyF.id });
        boot({ ...quick, search: async () => { reachedF(); return new Promise(() => {}); } }).tick();
        await thereF;
        let failOnce = true;
        const flaky = { ...keys, resume: async (ref) => { if (failOnce) { failOnce = false; throw new Error('the database is busy'); } return keys.resume(ref); } };
        at += STALE_MS + 1000;
        const retry = boot(quick, flaky);
        await retry.tick();
        assert.equal((await retry.get(ownerF, f.id)).items[0].status, 'running', 'left as it is while its hold could not be given back');
        assert.ok((await monthOf(keyF.id)).reserved > 0);
        at += 60000;
        await retry.tick();
        const mF = await monthOf(keyF.id);
        assert.equal((await retry.get(ownerF, f.id)).status, 'done');
        assert.ok(near(mF.spent, 0) && near(mF.reserved, 0), `given back on the next round (${JSON.stringify(mF)})`);
        ok('a hold that cannot be given back at once is given back on the next round');

        // In the same process, an item that runs long is never closed under it.
        const ownerL = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPL';
        let reachedL, goL;
        const thereL = new Promise((y) => { reachedL = y; });
        const letGo = new Promise((y) => { goL = y; });
        const slow = boot({ ...quick, search: async () => { reachedL(); await letGo; return answer(0); } });
        const l = await slow.create(ownerL, { requests: [{ custom_id: 'slow', body: { q: 'lanterns' } }] });
        const slowTick = slow.tick();
        await thereL;
        at += STALE_MS * 4;
        assert.equal((await slow.cancel(ownerL, l.id)).items[0].status, 'running', 'cancel leaves an item running here');
        goL();
        await slowTick;
        assert.equal((await slow.get(ownerL, l.id)).items[0].status, 'ok', 'its answer lands');
        ok('an item still running in this process is never closed as cut off');
    } finally { await dbh.close(); }
    console.log(`search batches restart: ${pass} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
