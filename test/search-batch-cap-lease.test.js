'use strict';
/**
 * Search batches (server/search/batches.js), two guarantees:
 *   - items of one paid batch running together stay within the batch's max_cost_usd between them: each takes its own
 *     share of the cap before it runs and gives it back when it settles;
 *   - an item left running past its lease (the service restarted mid-item) is closed as an error and counted once,
 *     never run again, so its batch ends, its owner can open a new one, and newer batches from anyone start.
 * The search is a stub that answers after a pause and costs what it was allowed; the database and key holds are real.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');
const { createKeys } = require('../server/platform/keys');
const { createBatches } = require('../server/search/batches');
const { CHARGE } = require('../server/search');

const t = suite('search batch cap and lease');
const OWNER = 'usr_01JZ0000000000000000000CAP';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const charged = (usd) => Object.defineProperty({ results: [] }, CHARGE, { value: usd });
let h, keys;
let clock = Date.now();
const now = () => clock;

/** A search that takes `ms`, costs its whole budget, and records each query it was sent. */
function stubSearch({ ceiling = 0.008, ms = 20, hang = null } = {}) {
    const sent = [];
    return {
        sent,
        prepare: async (kind, body) => ({ ceiling: Math.min(ceiling, body.max_cost_usd) }),
        search: async (_, body, ctx = {}) => {
            sent.push(body.q);
            if (hang) await hang; else await sleep(ms);
            return charged(ctx.budget || 0);
        },
        contents: async () => charged(0),
    };
}
const itemsOf = (id) => h.db.prepare('SELECT idx, status, error, started_at, cost_usd FROM search_batch_items WHERE batch_id = ? ORDER BY idx').all(id);
const batchOf = (id) => h.db.prepare('SELECT * FROM search_batches WHERE id = ?').get(id);
const stuck = (id, idx, startedAt = null) => h.db.prepare("UPDATE search_batch_items SET status = 'running', started_at = ? WHERE batch_id = ? AND idx = ?").run(startedAt, id, idx);

t.test('boot', async () => {
    h = await boot();
    keys = createKeys({ db: h.db });
});

t.test('three items of a paid batch running together spend no more than the batch cap between them', async () => {
    const made = await keys.create(OWNER, { name: 'Cap', monthly_cap_usd: 1, allowed_models: ['openvibe'], expires_at: new Date(Date.now() + 3600000).toISOString() });
    const search = stubSearch({ ceiling: 0.008 });
    const own = createBatches({ db: h.db, search, keys, now, log: { warn() {} }, CHARGE });
    const b = await own.create(OWNER, { requests: [0, 1, 2].map((i) => ({ custom_id: `c${i}`, body: { q: `lantern ${i}` } })), max_cost_usd: 0.01 }, { keyId: made.key.id });
    assert.strictEqual(await own.tick(), 3, 'the three run in one tick');
    const row = await batchOf(b.id);
    assert.ok(Number(row.cost_usd) <= 0.01 + 1e-9, `the batch spent ${row.cost_usd} of a 0.01 cap`);
    assert.ok(Math.abs(Number(row.cost_usd) - 0.01) < 1e-9, `and it used what the cap allowed (${row.cost_usd})`);
    assert.ok(Math.abs(Number(row.reserved_usd)) < 1e-9, 'every share given back');
    const month = await h.db.prepare('SELECT spent, reserved FROM exchange_key_months WHERE key_id = ?').get(made.key.id);
    assert.ok(Number(month.spent) <= 0.01 + 1e-9, `the key paid ${month.spent}`);
    assert.strictEqual(Number(month.reserved), 0, 'every key hold settled');
    const view = await own.get(OWNER, b.id);
    assert.deepStrictEqual([view.status, view.done, view.failed], ['done', 3, 0]);
});

t.test('an item running from before started_at was set is closed as an error, not run again; the rest run', async () => {
    const search = stubSearch();
    const own = createBatches({ db: h.db, search, now, log: { warn() {} }, CHARGE });
    const b = await own.create(OWNER, { requests: [0, 1, 2].map((i) => ({ custom_id: `o${i}`, body: { q: `old ${i}` } })) });
    await stuck(b.id, 0, null);
    await own.drain();
    const items = await itemsOf(b.id);
    assert.deepStrictEqual(items.map((x) => x.status), ['error', 'ok', 'ok']);
    assert.match(items[0].error, /not run again/);
    assert.deepStrictEqual(search.sent.sort(), ['old 1', 'old 2'], 'the stopped item is never sent again');
    const view = await own.get(OWNER, b.id);
    assert.deepStrictEqual([view.status, view.done, view.failed], ['done', 2, 1]);
});

t.test('an item running past its lease is closed once; when it ends late it is not counted again', async () => {
    let go;
    const hang = new Promise((r) => { go = r; });
    const made = await keys.create(OWNER, { name: 'Lease', monthly_cap_usd: 1, allowed_models: ['openvibe'], expires_at: new Date(Date.now() + 3600000).toISOString() });
    const first = createBatches({ db: h.db, search: stubSearch({ ceiling: 0.004, hang }), keys, now, log: { warn() {} }, CHARGE });
    const b = await first.create(OWNER, { requests: [{ custom_id: 'slow', body: { q: 'slow lantern' } }], max_cost_usd: 0.01 }, { keyId: made.key.id });
    const ticking = first.tick();
    for (let i = 0; i < 100 && !(await h.db.prepare('SELECT id FROM exchange_key_usage WHERE key_id = ?').get(made.key.id)); i++) await sleep(10);
    const [running] = await itemsOf(b.id);
    assert.strictEqual(running.status, 'running');
    assert.ok(running.started_at, 'taking an item records when it started');

    // A second worker (the service after a restart) with the clock moved on.
    const second = createBatches({ db: h.db, search: stubSearch(), keys, now, log: { warn() {} }, CHARGE });
    clock += 2 * 60000;
    await second.tick();
    assert.strictEqual((await itemsOf(b.id))[0].status, 'running', 'within its lease it is left alone');
    clock += 9 * 60000;
    await second.tick();
    assert.strictEqual((await itemsOf(b.id))[0].status, 'error', 'past its lease it is closed');
    let view = await second.get(OWNER, b.id);
    assert.deepStrictEqual([view.status, view.done, view.failed], ['done', 0, 1]);

    go();
    await ticking;
    view = await second.get(OWNER, b.id);
    assert.deepStrictEqual([view.status, view.done, view.failed], ['done', 0, 1], 'the late end does not count it again');
    assert.strictEqual(view.items[0].status, 'error');
    const row = await batchOf(b.id);
    assert.ok(Math.abs(Number(row.cost_usd) - 0.004) < 1e-9, `what it cost still counts (${row.cost_usd})`);
    assert.ok(Math.abs(Number(row.reserved_usd)) < 1e-9, 'its share is given back');
});

t.test('ten batches stopped mid-item end, so their owners can open new ones and a newer batch starts', async () => {
    const search = stubSearch({ ms: 1 });
    const own = createBatches({ db: h.db, search, now, log: { warn() {} }, CHARGE });
    const owners = ['usr_01JZ0000000000000000000ST1', 'usr_01JZ0000000000000000000ST2'];
    const old = [];
    for (let i = 0; i < 10; i++) {
        const who = owners[i % 2];
        const b = await own.create(who, { requests: [{ custom_id: 'x', body: { q: `stuck ${i}` } }] });
        await stuck(b.id, 0, new Date(clock).toISOString());
        old.push(b.id);
        clock += 1000;
    }
    await assert.rejects(own.create(owners[0], { requests: [{ body: { q: 'one more' } }] }), /at most 5 batches/);
    const fresh = await own.create('usr_01JZ0000000000000000000NEW', { requests: [{ custom_id: 'n', body: { q: 'fresh lantern' } }] });
    clock += 11 * 60000;
    await own.drain(20);
    assert.strictEqual((await own.get('usr_01JZ0000000000000000000NEW', fresh.id)).status, 'done', 'the newer batch ran');
    assert.ok(search.sent.includes('fresh lantern'));
    for (const id of old) assert.strictEqual((await batchOf(id)).status, 'done');
    assert.ok(!search.sent.some((q) => /^stuck/.test(q)), 'no stopped item is sent again');
    const again = await own.create(owners[0], { requests: [{ body: { q: 'one more' } }] });
    assert.strictEqual(again.status, 'queued', 'the owner can open a new batch');
});

t.test('stop', async () => { await h.stop(); });

t.run();
