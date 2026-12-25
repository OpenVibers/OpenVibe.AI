'use strict';
// A key's research run across a restart (audit 12-24): the run keeps its hold in its row, so a new process takes the same
// hold up again and settles it once, and the key's reserved amount goes back to 0. A run whose key was revoked ends with
// an error and runs no paid search; a cancel after the restart, and a run that ended just before it, give the hold back.
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { testDb } = require('./db');
const { createKeys } = require('../server/platform/keys');
const { CHARGE } = require('../server/search');
const { createResearch } = require('../server/search/research');

const quiet = { warn() {}, log() {}, error() {} };
const month = () => new Date().toISOString().slice(0, 7);
const near = (a, b) => Math.abs(a - b) < 1e-9;

(async () => {
    let pass = 0;
    const ok = (m) => { pass++; console.log(`  ✓ ${m}`); };
    const dbh = await testDb();
    const db = dbh.db;
    let paid = 0;
    const search = { search: async (kind, body, ctx) => {
        if (body.free_only !== true) { paid++; assert.ok(ctx.budget > 0, 'a paid search carries a budget'); }
        const cites = [{ n: 1, title: 'Lisbon crafts', url: `https://crafts.example/${encodeURIComponent(body.q)}` }];
        return Object.defineProperty({ results: [{ title: 'Lisbon crafts', url: cites[0].url }], answer: { text: `${body.q}: five workshops [1].`, citations: cites } }, CHARGE, { value: body.free_only ? 0 : 0.01 });
    } };
    const llm = { call: async (req) => {
        if (req.schemaName === 'research_plan') return { json: { questions: ['lantern makers Lisbon', 'lantern prices Lisbon'] }, cost_usd: 0.001 };
        if (req.schemaName === 'research_gaps') return { json: { questions: ['lantern workshop visits'] }, cost_usd: 0.001 };
        if (req.schemaName === 'research_report') return { json: { report: 'Five workshops make lanterns in Lisbon [1].' }, cost_usd: 0.002 };
        throw new Error('unexpected ' + req.schemaName);
    } };
    const keys = createKeys({ db });
    const boot = () => createResearch({ db, search, llm, keys, log: quiet, CHARGE });   // a process: its own in-memory holds
    const keyFor = async (owner) => (await keys.create(owner, { name: 'Research', monthly_cap_usd: 1, allowed_models: [], expires_at: new Date(Date.now() + 600000).toISOString() })).key;
    const monthOf = async (keyId) => {
        const m = await db.prepare('SELECT spent, reserved FROM exchange_key_months WHERE key_id = ? AND month = ?').get(keyId, month());
        return { spent: Number((m || {}).spent) || 0, reserved: Number((m || {}).reserved) || 0 };
    };
    const holdsOf = async (keyId) => Number((await db.prepare('SELECT count(*)::int AS n FROM exchange_key_usage WHERE key_id = ?').get(keyId)).n);
    const ask = { instructions: 'Where can I buy a hand-made lantern in Lisbon, and what does it cost?', effort: 'medium', max_cost_usd: 0.5 };
    const owner = (c) => `usr_01JAB2C3D4E5F6G7H8J9K0MNP${c}`;
    try {
        // A restart, then the month's cap fills with other spending: the run goes on with the hold it already had.
        const keyA = await keyFor(owner('A'));
        const before = boot();
        const a = await before.create(owner('A'), ask, { keyId: keyA.id });
        await before.tick();   // planning: the hold taken, the questions planned
        await before.tick();   // the two questions searched on the key
        assert.equal((await monthOf(keyA.id)).reserved, 0.5, 'the run holds its max_cost_usd');
        const row = await db.prepare('SELECT hold FROM search_research WHERE id = ?').get(a.id);
        assert.ok(row.hold && row.hold.key_id === keyA.id, 'the row keeps its hold');
        await db.prepare('UPDATE exchange_key_months SET spent = 0.5 WHERE key_id = ? AND month = ?').run(keyA.id, month());   // the cap is full now
        paid = 0;
        const after = boot();   // the restart: no hold in memory
        await after.drain();
        const doneA = await after.get(owner('A'), a.id);
        assert.equal(doneA.status, 'done', JSON.stringify(doneA));
        assert.ok(paid > 0, 'it searches on, paid, with the hold it already had');
        const mA = await monthOf(keyA.id);
        assert.ok(near(mA.reserved, 0), `the hold is given back once (reserved ${mA.reserved})`);
        assert.ok(doneA.cost_usd > 0.02 && near(mA.spent, 0.5 + doneA.cost_usd), `the key pays what the whole run cost (${mA.spent} / ${doneA.cost_usd})`);
        assert.equal(await holdsOf(keyA.id), 1, 'one hold on the key, never a second');
        assert.equal((await db.prepare('SELECT hold FROM search_research WHERE id = ?').get(a.id)).hold, null, 'the settled hold leaves the row');
        ok('after a restart a run takes its own hold up again, and settles it once at what it cost');

        // A restart after the key was revoked: no paid search, the run ends with an error, the old hold settles.
        const keyB = await keyFor(owner('B'));
        const first = boot();
        const b = await first.create(owner('B'), ask, { keyId: keyB.id });
        await first.tick();
        await first.tick();
        const spentB = (await first.get(owner('B'), b.id)).cost_usd;
        assert.ok(spentB > 0);
        await keys.revoke(owner('B'), keyB.id);
        paid = 0;
        const second = boot();
        await second.drain();
        const endB = await second.get(owner('B'), b.id);
        assert.equal(endB.status, 'error');
        assert.match(endB.error, /revoked/);
        assert.equal(paid, 0, 'no paid search once the key is revoked');
        const mB = await monthOf(keyB.id);
        assert.ok(near(mB.reserved, 0), `reserved goes back to 0 (${mB.reserved})`);
        assert.ok(near(mB.spent, spentB) && near(endB.cost_usd, spentB), `the key pays what was spent before the restart (${mB.spent} / ${spentB})`);
        ok('a restarted run whose key was revoked runs no paid search and ends with an error; its hold is settled');

        // Cancelled after a restart, before any step ran there: the hold the row keeps is given back.
        const keyC = await keyFor(owner('C'));
        const c = await boot().create(owner('C'), ask, { keyId: keyC.id });
        const old = boot();
        await old.tick();
        const spentC = (await old.get(owner('C'), c.id)).cost_usd;
        const fresh = boot();
        assert.equal((await fresh.cancel(owner('C'), c.id)).status, 'cancelled');
        const mC = await monthOf(keyC.id);
        assert.ok(near(mC.reserved, 0) && near(mC.spent, spentC), `cancelled after a restart: settled at its cost (${JSON.stringify(mC)})`);
        ok('a run cancelled after a restart gives its hold back');

        // The process stopped after a run ended but before its hold settled: the next process settles it.
        const keyD = await keyFor(owner('D'));
        const runD = boot();
        const d = await runD.create(owner('D'), ask, { keyId: keyD.id });
        await runD.tick();
        await db.prepare("UPDATE search_research SET status = 'cancelled', finished_at = ? WHERE id = ?").run(new Date().toISOString(), d.id);   // ended; settle never ran
        assert.equal((await monthOf(keyD.id)).reserved, 0.5);
        await boot().tick();
        const mD = await monthOf(keyD.id);
        const spentD = (await runD.get(owner('D'), d.id)).cost_usd;
        assert.ok(near(mD.reserved, 0) && near(mD.spent, spentD), `an ended run's kept hold is settled on the next tick (${JSON.stringify(mD)})`);
        assert.equal((await db.prepare('SELECT hold FROM search_research WHERE id = ?').get(d.id)).hold, null);
        ok('a run that ended just before a restart has its hold settled by the next process');

        // A run saved before holds were kept (none in its row): a new hold for what is left, settled at the end; on a
        // full cap it ends with an error and searches nothing paid.
        const insertOld = async (who, keyId) => {
            const id = `sres_${ids.ulid()}`;
            const at = new Date().toISOString();
            await db.prepare(`INSERT INTO search_research (id, owner_subject, key_id, status, spec, pending, events, cost_usd, max_cost_usd, created_at, updated_at) VALUES (?, ?, ?, 'searching', ?, ?, ?, 0.01, 0.5, ?, ?)`)
                .run(id, who, keyId, JSON.stringify({ instructions: ask.instructions, effort: 'low', output_schema: null }), JSON.stringify(['lantern makers Lisbon']), JSON.stringify([{ at, type: 'queued' }]), at, at);
            return id;
        };
        const keyE = await keyFor(owner('E'));
        const e = await insertOld(owner('E'), keyE.id);
        await boot().drain();
        const endE = await boot().get(owner('E'), e);
        assert.equal(endE.status, 'done', JSON.stringify(endE));
        const mE = await monthOf(keyE.id);
        assert.ok(near(mE.reserved, 0) && near(mE.spent, endE.cost_usd) && endE.cost_usd > 0.01, `a new hold, settled at what the run cost (${JSON.stringify(mE)})`);
        const keyF = await keyFor(owner('F'));
        await db.prepare('INSERT INTO exchange_key_months (key_id, month, spent, reserved) VALUES (?, ?, 1, 0)').run(keyF.id, month());
        const f = await insertOld(owner('F'), keyF.id);
        paid = 0;
        await boot().drain();
        const endF = await boot().get(owner('F'), f);
        assert.equal(endF.status, 'error');
        assert.match(endF.error, /monthly cap/);
        assert.equal(paid, 0, 'no paid search without a hold');
        assert.deepEqual(await monthOf(keyF.id), { spent: 1, reserved: 0 }, 'nothing held, nothing charged');
        ok('a run saved before: a new hold for what is left; on a full cap it ends with an error');

        // The key revoked, or expired, between two steps in the same process (no restart): the next step searches nothing
        // paid and the run ends with an error; the hold held here settles at what was spent before.
        for (const [who, end] of [['G', (k) => keys.revoke(owner('G'), k.id)], ['H', (k) => db.prepare('UPDATE exchange_api_keys SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), k.id)]]) {
            const key = await keyFor(owner(who));
            const proc = boot();
            const g = await proc.create(owner(who), ask, { keyId: key.id });
            await proc.tick();   // planning, on the key: the hold is held here
            const spentG = (await proc.get(owner(who), g.id)).cost_usd;
            await end(key);
            paid = 0;
            await proc.drain();
            const endG = await proc.get(owner(who), g.id);
            assert.equal(endG.status, 'error', JSON.stringify(endG));
            assert.match(endG.error, /revoked, expired or gone/);
            assert.equal(paid, 0, 'no paid search after the key was revoked or expired');
            const mG = await monthOf(key.id);
            assert.ok(near(mG.reserved, 0) && near(mG.spent, spentG), `settled at what was spent before (${JSON.stringify(mG)} / ${spentG})`);
        }
        ok('a key revoked or expired while its run goes on (no restart) ends the run before any further paid search');
    } finally { await dbh.close(); }
    console.log(`search research restart: ${pass} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
