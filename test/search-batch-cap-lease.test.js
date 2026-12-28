'use strict';
/**
 * Search batches (server/search/batches.js), two guarantees about the batch's max_cost_usd:
 *   - items of one paid batch running together stay within it between them: each takes its own share of the cap
 *     before it runs and gives it back when it settles;
 *   - an item cut off by a restart (closed by the next process, test/search-batches-restart.test.js) gives its share
 *     back when it is closed, once, so the rest of the batch can still spend it.
 * The search is a stub that answers after a pause and costs what it was allowed; the database and key holds are real.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');
const { createKeys } = require('../server/platform/keys');
const { createBatches, STALE_MS } = require('../server/search/batches');
const { CHARGE } = require('../server/search');

const t = suite('search batch cap and lease');
const OWNER = 'usr_01JZ0000000000000000000CAP';
const charged = (usd) => Object.defineProperty({ results: [] }, CHARGE, { value: usd });
let h, keys;
let clock = Date.now();
const now = () => clock;

/**
 * A search that costs its whole budget and records each query it was sent. It answers once `together` searches are
 * running at the same time (or once `hang` settles); `reached(n)` settles when n searches have been sent.
 */
function stubSearch({ ceiling = 0.008, together = 1, hang = null } = {}) {
    const sent = [], waiting = [];
    let all;
    const gathered = new Promise((r) => { all = r; });
    const tell = () => { for (const w of waiting.splice(0)) if (sent.length >= w.n) w.r(); else waiting.push(w); };
    return {
        sent,
        reached: (n) => new Promise((r) => { waiting.push({ n, r }); tell(); }),
        prepare: async (kind, body) => ({ ceiling: Math.min(ceiling, body.max_cost_usd) }),
        search: async (_, body, ctx = {}) => {
            sent.push(body.q);
            tell();
            if (sent.length >= together) all();
            await (hang || gathered);
            return charged(ctx.budget || 0);
        },
        contents: async () => charged(0),
    };
}
const itemsOf = (id) => h.db.prepare('SELECT idx, status, error, started_at, cost_usd FROM search_batch_items WHERE batch_id = ? ORDER BY idx').all(id);
const batchOf = (id) => h.db.prepare('SELECT * FROM search_batches WHERE id = ?').get(id);

t.test('boot', async () => {
    h = await boot();
    keys = createKeys({ db: h.db });
});

t.test('three items of a paid batch running together spend no more than the batch cap between them', async () => {
    const made = await keys.create(OWNER, { name: 'Cap', monthly_cap_usd: 1, allowed_models: ['openvibe'], expires_at: new Date(Date.now() + 3600000).toISOString() });
    const search = stubSearch({ ceiling: 0.008, together: 3 });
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

t.test('items cut off by a restart give their share of the cap back when they close, once; the rest of the batch can spend it', async () => {
    const made = await keys.create(OWNER, { name: 'Restart', monthly_cap_usd: 1, allowed_models: ['openvibe'], expires_at: new Date(Date.now() + 3600000).toISOString() });
    // The process that stops: its three items take the whole cap between them, and their searches answer only late.
    let late;
    const lateAnswer = new Promise((r) => { late = r; });
    const before = stubSearch({ ceiling: 0.004, hang: lateAnswer });
    const old = createBatches({ db: h.db, search: before, keys, now, log: { warn() {} }, CHARGE });
    const b = await old.create(OWNER, { requests: [0, 1, 2, 3].map((i) => ({ custom_id: `r${i}`, body: { q: `restart ${i}` } })), max_cost_usd: 0.01 }, { keyId: made.key.id });
    const oldTick = old.tick();
    await before.reached(3);
    assert.ok(Math.abs(Number((await batchOf(b.id)).reserved_usd) - 0.01) < 1e-9, 'the three running items hold the whole cap');

    // The process after the restart, once those items have run longer than any search: they close, and their shares go
    // back, so the item still queued runs paid within the cap (it would run on free engines only if they stayed held).
    let go;
    const hang = new Promise((r) => { go = r; });
    const after = stubSearch({ ceiling: 0.004, hang });
    const next = createBatches({ db: h.db, search: after, keys, now, log: { warn() {} }, CHARGE });
    clock += STALE_MS + 1000;
    const nextTick = next.tick();
    await after.reached(1);
    assert.deepStrictEqual((await itemsOf(b.id)).map((x) => x.status), ['error', 'error', 'error', 'running']);
    assert.ok(Math.abs(Number((await batchOf(b.id)).reserved_usd) - 0.004) < 1e-9, `only the item running now holds a share (${(await batchOf(b.id)).reserved_usd})`);

    // The stopped process answers late: its closed items give nothing back again (the running item's share stays held).
    late();
    await oldTick;
    assert.ok(Math.abs(Number((await batchOf(b.id)).reserved_usd) - 0.004) < 1e-9, `a late answer gives no share back twice (${(await batchOf(b.id)).reserved_usd})`);

    go();
    await nextTick;
    const row = await batchOf(b.id);
    assert.ok(Math.abs(Number(row.cost_usd) - 0.004) < 1e-9, `the last item ran paid within the cap (${row.cost_usd})`);
    assert.ok(Math.abs(Number(row.reserved_usd)) < 1e-9, 'every share given back');
    const view = await next.get(OWNER, b.id);
    assert.deepStrictEqual([view.status, view.done, view.failed], ['done', 1, 3]);
    const month = await h.db.prepare('SELECT spent, reserved FROM exchange_key_months WHERE key_id = ?').get(made.key.id);
    assert.ok(Math.abs(Number(month.spent) - 0.004) < 1e-9 && Math.abs(Number(month.reserved)) < 1e-9, `the key paid only the item that ran (${JSON.stringify(month)})`);
});

t.test('stop', async () => { await h.stop(); });

t.run();
