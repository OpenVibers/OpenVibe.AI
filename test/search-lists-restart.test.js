'use strict';
// A key's list across a restart (audit 12-24): the list keeps its hold in its row, so a new process takes the same hold
// up again and settles it once. A list whose key was revoked, or that cannot get a hold (the month's cap is full), ends
// with an error and runs no paid search; the key's reserved amount goes back to 0.
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { testDb } = require('./db');
const { createKeys } = require('../server/platform/keys');
const { CHARGE } = require('../server/search');
const { createLists } = require('../server/search/lists');

const NAMES = ['Alfama Lanterns', 'Tejo Light Works', 'Porto Lamps', 'Mouraria Glass', 'Belem Brass', 'Graca Glow', 'Sintra Shades', 'Chiado Candles'];
const quiet = { warn() {}, log() {}, error() {} };
const month = () => new Date().toISOString().slice(0, 7);

(async () => {
    let pass = 0;
    const ok = (m) => { pass++; console.log(`  ✓ ${m}`); };
    const dbh = await testDb();
    const db = dbh.db;
    let paid = 0, free = 0;
    const search = { search: async (kind, body, ctx) => {
        if (body.free_only === true) free++; else { paid++; assert.ok(ctx.budget > 0, 'a paid search carries a budget'); }
        return Object.defineProperty({ results: [{ title: `${body.q}, lantern makers`, url: 'https://directory.example/lisbon', excerpt: `${body.q} makes lanterns in Lisbon.` }] }, CHARGE, { value: body.free_only ? 0 : 0.01 });
    } };
    const llm = { call: async (req) => {
        if (req.schemaName === 'list_item') return { json: { criteria: { c1: { value: 'yes', reason: 'In Lisbon.', cited: [1] } }, enrichments: {} }, cost_usd: 0.001 };
        throw new Error('unexpected ' + req.schemaName);
    } };
    const keys = createKeys({ db });
    const boot = () => createLists({ db, search, llm, keys, log: quiet, CHARGE });   // a process: its own in-memory holds
    const keyFor = async (owner) => (await keys.create(owner, { name: 'Lists', monthly_cap_usd: 1, allowed_models: [], expires_at: new Date(Date.now() + 600000).toISOString() })).key;
    const monthOf = async (keyId) => {
        const m = await db.prepare('SELECT spent, reserved FROM exchange_key_months WHERE key_id = ? AND month = ?').get(keyId, month());
        return { spent: Number((m || {}).spent) || 0, reserved: Number((m || {}).reserved) || 0 };
    };
    const ask = { query: 'lantern makers in Lisbon', criteria: ['Based in Lisbon'], candidates: NAMES, count: 8, max_cost_usd: 0.5 };
    const near = (a, b) => Math.abs(a - b) < 1e-9;
    try {
        // A restart, then the key is fine but the month's cap is full of other spending: the list's own hold still pays.
        const ownerA = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPA';
        const keyA = await keyFor(ownerA);
        const before = boot();
        const a = await before.create(ownerA, ask, { keyId: keyA.id });
        await before.tick();   // queued → verifying, the hold taken
        await before.tick();   // three candidates checked on the key
        assert.equal((await monthOf(keyA.id)).reserved, 0.5, 'the list holds its max_cost_usd');
        const row = await db.prepare('SELECT hold FROM search_lists WHERE id = ?').get(a.id);
        assert.ok(row.hold && row.hold.key_id === keyA.id, 'the row keeps its hold');
        await db.prepare('UPDATE exchange_key_months SET spent = 0.5 WHERE key_id = ? AND month = ?').run(keyA.id, month());   // the cap is full now
        paid = 0;
        const after = boot();   // the restart: no hold in memory
        await after.drain();
        const doneA = await after.get(ownerA, a.id);
        assert.equal(doneA.status, 'done', JSON.stringify(doneA));
        assert.ok(paid > 0, 'it searches on with the hold it already had');
        const mA = await monthOf(keyA.id);
        assert.ok(near(mA.reserved, 0), `the hold is given back once (reserved ${mA.reserved})`);
        assert.ok(near(mA.spent, 0.5 + doneA.cost_usd) && doneA.cost_usd > 0, `the key pays what the whole list cost (${mA.spent} / ${doneA.cost_usd})`);
        ok('after a restart a list takes its own hold up again, and settles it once at what it cost');

        // A restart after the key was revoked: no paid search, the list ends with an error, the hold settles.
        const ownerB = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPB';
        const keyB = await keyFor(ownerB);
        const first = boot();
        const b = await first.create(ownerB, ask, { keyId: keyB.id });
        await first.tick();
        await first.tick();
        const spentB = (await first.get(ownerB, b.id)).cost_usd;
        assert.ok(spentB > 0);
        await keys.revoke(ownerB, keyB.id);
        paid = 0; free = 0;
        const second = boot();
        await second.drain();
        const endB = await second.get(ownerB, b.id);
        assert.equal(endB.status, 'error');
        assert.match(endB.error, /revoked/);
        assert.equal(paid, 0, 'no paid search once the key is revoked');
        const mB = await monthOf(keyB.id);
        assert.ok(near(mB.reserved, 0), `reserved goes back to 0 (${mB.reserved})`);
        assert.ok(near(mB.spent, endB.cost_usd), `the key pays what was spent before the restart (${mB.spent} / ${endB.cost_usd})`);
        assert.equal((await db.prepare('SELECT hold FROM search_lists WHERE id = ?').get(b.id)).hold, null, 'the settled hold leaves the row');
        ok('a restarted list whose key was revoked runs no paid search and ends with an error; its hold is settled');

        // A list saved before this release (no hold in its row), restarted when its key's cap is full: it ends with an error.
        const ownerC = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPC';
        const keyC = await keyFor(ownerC);
        await db.prepare('INSERT INTO exchange_key_months (key_id, month, spent, reserved) VALUES (?, ?, 1, 0)').run(keyC.id, month());
        const idC = `slst_${ids.ulid()}`;
        const at = new Date().toISOString();
        const pending = NAMES.slice(0, 4).map((name) => ({ name, url: null, evidence: [] }));
        await db.prepare(`INSERT INTO search_lists (id, owner_subject, key_id, status, spec, pending, candidates, cost_usd, max_cost_usd, created_at, updated_at) VALUES (?, ?, ?, 'verifying', ?, ?, 4, 0.05, 0.5, ?, ?)`)
            .run(idC, ownerC, keyC.id, JSON.stringify({ query: ask.query, entity: 'other', criteria: ask.criteria, enrichments: [], count: 4 }), JSON.stringify(pending), at, at);
        paid = 0;
        await boot().drain();
        const endC = await boot().get(ownerC, idC);
        assert.equal(endC.status, 'error');
        assert.match(endC.error, /monthly cap/);
        assert.equal(paid, 0, 'no paid search without a hold');
        assert.deepEqual(await monthOf(keyC.id), { spent: 1, reserved: 0 }, 'nothing held, nothing charged');
        ok('a list saved before, restarted on a full cap, runs no paid search and ends with an error');

        // A hold settles once, even when the old process and the restarted one both settle it.
        const ownerD = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPD';
        const keyD = await keyFor(ownerD);
        const keyRow = await db.prepare('SELECT * FROM exchange_api_keys WHERE id = ?').get(keyD.id);
        const h = await keys.reserve(keyRow, 'search:/v1/search/lists', false, 0.3, true);
        const again = await keys.resume(h.ref);
        await Promise.all([again.settle({ cost_usd: 0.1 }), h.settle({ cost_usd: 0.2 })]);
        const mD = await monthOf(keyD.id);
        assert.ok(near(mD.reserved, 0) && (near(mD.spent, 0.1) || near(mD.spent, 0.2)), `charged once (${JSON.stringify(mD)})`);
        assert.equal(await keys.resume(h.ref), null, 'a settled hold is not taken up again');
        // Removing a list that is building gives its hold back.
        const run = boot();
        const e = await run.create(ownerD, ask, { keyId: keyD.id });
        await run.tick();
        assert.ok((await monthOf(keyD.id)).reserved > 0);
        await run.remove(ownerD, e.id);
        assert.ok(near((await monthOf(keyD.id)).reserved, 0), 'removed while building: the hold is given back');
        ok('a hold is charged once; removing a building list gives its hold back');

        // The key revoked, or expired, between two steps in the same process (no restart): the next step searches nothing
        // paid and the list ends with an error; the hold held here settles at what was spent before.
        for (const [ownerG, end] of [['usr_01JAB2C3D4E5F6G7H8J9K0MNPG', (k) => keys.revoke('usr_01JAB2C3D4E5F6G7H8J9K0MNPG', k.id)], ['usr_01JAB2C3D4E5F6G7H8J9K0MNPH', (k) => db.prepare('UPDATE exchange_api_keys SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), k.id)]]) {
            const key = await keyFor(ownerG);
            const proc = boot();
            const g = await proc.create(ownerG, ask, { keyId: key.id });
            await proc.tick();   // queued → verifying: the hold is held here
            await proc.tick();   // some candidates checked on the key
            const spentG = (await proc.get(ownerG, g.id)).cost_usd;
            assert.ok(spentG > 0);
            await end(key);
            paid = 0;
            await proc.drain();
            const endG = await proc.get(ownerG, g.id);
            assert.equal(endG.status, 'error', JSON.stringify(endG));
            assert.match(endG.error, /revoked, expired or gone/);
            assert.equal(paid, 0, 'no paid search after the key was revoked or expired');
            const mG = await monthOf(key.id);
            assert.ok(near(mG.reserved, 0) && near(mG.spent, spentG), `settled at what was spent before (${JSON.stringify(mG)} / ${spentG})`);
        }
        ok('a key revoked or expired while its list goes on (no restart) ends the list before any further paid search');
    } finally { await dbh.close(); }
    console.log(`search lists restart: ${pass} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
