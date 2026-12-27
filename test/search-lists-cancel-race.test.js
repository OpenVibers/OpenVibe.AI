'use strict';
// A list cancelled while its step is still running (PR #1138 review, 12-25): the step that ends late never turns the
// list back on, takes no new hold and runs no paid search; the key pays what the list cost up to the cancel.
//   1. cancelled while discovering (a slow search): it stays cancelled, no new hold, no paid search after.
//   2. cancelled during its last verify tick: it stays cancelled, not done.
//   3. cancelled after a restart while its kept hold is taken up again: no paid search on the settled hold.
const assert = require('node:assert/strict');
const { testDb } = require('./db');
const { createKeys } = require('../server/platform/keys');
const { CHARGE } = require('../server/search');
const { createLists } = require('../server/search/lists');

const NAMES = ['Alfama Lanterns', 'Tejo Light Works', 'Porto Lamps', 'Mouraria Glass', 'Belem Brass', 'Graca Glow'];
const quiet = { warn() {}, log() {}, error() {} };
const month = () => new Date().toISOString().slice(0, 7);
const near = (a, b) => Math.abs(a - b) < 1e-9;
const latch = () => { let open; const p = new Promise((r) => { open = r; }); return { p, open }; };

(async () => {
    let pass = 0;
    const ok = (m) => { pass++; console.log(`  ✓ ${m}`); };
    const dbh = await testDb();
    const db = dbh.db;
    let paid = 0, gate = null;   // gate: { inside, release } holds the next search until released
    const search = { search: async (kind, body) => {
        if (body.free_only !== true) paid++;
        if (gate) { const g = gate; gate = null; g.inside.open(); await g.release.p; }
        return Object.defineProperty({ results: [{ title: body.q, url: `https://directory.example/${encodeURIComponent(body.q)}`, excerpt: `${body.q} in Lisbon.` }] }, CHARGE, { value: body.free_only ? 0 : 0.01 });
    } };
    const hold = () => { gate = { inside: latch(), release: latch() }; return gate; };
    const llm = { call: async (req) => {
        if (req.schemaName === 'list_queries') return { json: { queries: [] }, cost_usd: 0.001 };
        if (req.schemaName === 'list_candidates') return { json: { candidates: NAMES.map((name) => ({ name, url: null, source: 1 })) }, cost_usd: 0.001 };
        return { json: { criteria: { c1: { value: 'yes', reason: 'In Lisbon.', cited: [1] } }, enrichments: {} }, cost_usd: 0.001 };
    } };
    const keys = createKeys({ db });
    const boot = (k = keys) => createLists({ db, search, llm, keys: k, log: quiet, CHARGE });
    const keyFor = async (owner) => (await keys.create(owner, { name: 'Lists', monthly_cap_usd: 5, allowed_models: [] })).key;
    const monthOf = async (keyId) => {
        const m = await db.prepare('SELECT spent, reserved FROM exchange_key_months WHERE key_id = ? AND month = ?').get(keyId, month());
        return { spent: Number((m || {}).spent) || 0, reserved: Number((m || {}).reserved) || 0 };
    };
    const ask = (query) => ({ query, criteria: ['Based in Lisbon'], count: 5, max_cost_usd: 0.5 });
    try {
        // 1. Cancelled while a discovery search is still out.
        const ownerA = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPA';
        const keyA = await keyFor(ownerA);
        const lists = boot();
        const a = await lists.create(ownerA, ask('lantern makers in Lisbon'), { keyId: keyA.id });
        const g1 = hold();
        const t1 = lists.tick();
        await g1.inside.p;   // discovering, a search in flight
        await lists.cancel(ownerA, a.id);
        const atCancel = await monthOf(keyA.id);
        g1.release.open();
        await t1;
        paid = 0;
        await lists.drain(20);
        const endA = await lists.get(ownerA, a.id);
        assert.equal(endA.status, 'cancelled', 'the late discovery does not turn the list back on');
        assert.equal(paid, 0, 'no paid search after the cancel');
        const mA = await monthOf(keyA.id);
        assert.ok(near(mA.reserved, 0) && near(mA.spent, atCancel.spent), `no new hold, nothing more charged (${JSON.stringify(atCancel)} → ${JSON.stringify(mA)})`);
        ok('a list cancelled while discovering stays cancelled; no new hold and no paid search after');

        // 2. Cancelled during its last verify tick.
        const ownerB = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPB';
        const keyB = await keyFor(ownerB);
        const b = await lists.create(ownerB, ask('lamp makers in Lisbon'), { keyId: keyB.id });
        await lists.tick();   // discovered: six candidates
        await lists.tick();   // three checked
        assert.equal((await lists.get(ownerB, b.id)).status, 'verifying');
        const g2 = hold();
        const t2 = lists.tick();   // the last three
        await g2.inside.p;
        await lists.cancel(ownerB, b.id);
        g2.release.open();
        await t2;
        assert.equal((await lists.get(ownerB, b.id)).status, 'cancelled', 'the late last tick does not mark it done');
        assert.ok(near((await monthOf(keyB.id)).reserved, 0));
        ok('a list cancelled during its last verify tick stays cancelled');

        // 3. After a restart, cancelled while the new process takes the kept hold up again.
        const ownerC = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPC';
        const keyC = await keyFor(ownerC);
        const before = boot();
        const c = await before.create(ownerC, ask('glass makers in Lisbon'), { keyId: keyC.id });
        await before.tick();   // discovered, the hold kept in the row
        assert.ok((await db.prepare('SELECT hold FROM search_lists WHERE id = ?').get(c.id)).hold);
        const spentC = (await before.get(ownerC, c.id)).cost_usd;
        const waiting = { inside: latch(), release: latch() };
        let gated = true;
        const slowKeys = { ...keys, active: async (id) => { if (gated) { gated = false; waiting.inside.open(); await waiting.release.p; } return keys.active(id); } };
        const after = boot(slowKeys);   // the restart: no hold in memory
        paid = 0;
        const t3 = after.tick();
        await waiting.inside.p;   // the kept hold is being taken up again
        await after.cancel(ownerC, c.id);
        waiting.release.open();
        await t3;
        await after.drain(20);
        assert.equal((await after.get(ownerC, c.id)).status, 'cancelled');
        assert.equal(paid, 0, 'no paid search on a hold the cancel settled');
        const mC = await monthOf(keyC.id);
        assert.ok(near(mC.reserved, 0) && near(mC.spent, spentC), `charged what it cost up to the cancel (${JSON.stringify(mC)} / ${spentC})`);
        ok('after a restart, a list cancelled while its hold is taken up again runs no paid search');
    } finally { await dbh.close(); }
    console.log(`search lists cancel race: ${pass} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
