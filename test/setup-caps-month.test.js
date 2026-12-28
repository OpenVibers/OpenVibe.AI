'use strict';
/**
 * Setup monthly caps (server/setup/caps.js):
 * - a cap saved on the Decisions step holds the Decisions fallback route (decide.fallback);
 * - a cap for a step with no route (Web search) is refused with 422, not saved and shown as if it applied;
 * - a check reads the month's running total per route (run_route_month_spend, migration 0134), never the month's runs,
 *   and that total follows every write to runs exactly as a sum over them would;
 * - emptying runs with TRUNCATE empties the total;
 * - runs made before migration 0134 are in the total it starts with.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { createDb } = require('openvibe-sdk/db');
const { boot, request, token, suite, tmpDir, silent } = require('./helpers');
const { MIGRATIONS } = require('../server/db');
const caps = require('../server/setup/caps');

const t = suite('setup-caps-month');
const owner = token('network', ['ai.provider.manage']);
let h;
let n = 0;

const at = (ms = Date.now()) => new Date(ms).toISOString();
async function addRun(db, { route, status = 'succeeded', cost = 0, created = at() }) {
    const id = `run_capmonth_${++n}`;
    await db.prepare(`INSERT INTO runs (id, workflow_key, workflow_version, route_key, status, requester_type, requester_id, input, input_hash, cost_usd, created_at)
        VALUES (?, 'ai.generate', 1, ?, ?, 'service', 'test', '{}', 'h', ?, ?)`).run(id, route, status, cost, created);
    return id;
}
// What the cap counted before migration 0134: a sum over this month's succeeded and cached runs of the kind.
async function summedFromRuns(db, kind) {
    const where = caps.kindRunsWhere(kind);
    const row = await db.prepare(`SELECT COALESCE(SUM(cost_usd), 0) AS cost FROM runs
        WHERE created_at >= ? AND status IN (${caps.COUNTED_STATUSES.map(() => '?').join(', ')}) AND ${where.sql}`)
        .get(caps.monthStart(Date.now()), ...caps.COUNTED_STATUSES, ...where.args);
    return Number(row.cost) || 0;
}
const near = (a, b, why) => assert.ok(Math.abs(a - b) < 1e-9, `${why}: ${a} vs ${b}`);

t.test('a cap saved on the Decisions step refuses the next Decisions fallback run once it is used', async () => {
    h = await boot();
    const set = await request(h.base, 'PUT', '/api/v1/setup/caps/decide', { tok: owner, body: { cap_usd: 1 } });
    assert.strictEqual(set.status, 200, set.text);
    assert.strictEqual(caps.kindOfRoute('decide.fallback'), 'decide');
    const under = await caps.check({ db: h.db, routeKey: 'decide.fallback' });
    assert.strictEqual(under.kind, 'decide', 'the Decisions route is checked against the Decisions cap');
    assert.strictEqual(under.cap, 1);
    await addRun(h.db, { route: 'decide.fallback', cost: 1.5 });
    await assert.rejects(caps.check({ db: h.db, routeKey: 'decide.fallback' }), (err) => err.code === 'cap.reached' && /decide monthly cap of \$1/.test(err.message));
    const state = await request(h.base, 'GET', '/api/v1/setup', { tok: owner });
    const decide = state.body.steps.find((s) => s.id === 'decide');
    assert.strictEqual(decide.cap_usd, 1, 'the page shows the cap that holds');
    assert.strictEqual(decide.month_usd, 1.5, 'and the spend it counts');
    await request(h.base, 'PUT', '/api/v1/setup/caps/decide', { tok: owner, body: { cap_usd: 0 } });
});

t.test('a cap for Web search, which has no route, is refused and not saved', async () => {
    const r = await request(h.base, 'PUT', '/api/v1/setup/caps/search', { tok: owner, body: { cap_usd: 5 } });
    assert.strictEqual(r.status, 422, r.text);
    assert.strictEqual(r.body.code, 'setup.cap_unsupported');
    const row = await h.db.prepare("SELECT 1 AS x FROM task_kind_caps WHERE task_kind = 'search'").get();
    assert.ok(!row, 'nothing is saved');
    // A cap an older release saved for it is not shown as if it held.
    await h.db.prepare("INSERT INTO task_kind_caps (task_kind, monthly_cap_usd, updated_at) VALUES ('search', 7, now())").run();
    try {
        const state = await request(h.base, 'GET', '/api/v1/setup', { tok: owner });
        assert.strictEqual(state.body.steps.find((s) => s.id === 'search').cap_usd, 0);
    } finally { await h.db.prepare("DELETE FROM task_kind_caps WHERE task_kind = 'search'").run(); }
    const chat = await request(h.base, 'PUT', '/api/v1/setup/caps/chat', { tok: owner, body: { cap_usd: 0 } });
    assert.strictEqual(chat.status, 200, 'a step with a route still takes its cap');
});

t.test('a capped check reads the month\'s running total, not the month\'s runs', async () => {
    await h.db.prepare("INSERT INTO task_kind_caps (task_kind, monthly_cap_usd, updated_at) VALUES ('chat', 1000, now()) ON CONFLICT (task_kind) DO UPDATE SET monthly_cap_usd = 1000").run();
    try {
        const sql = [];
        const db = { prepare: (text) => { sql.push(text); return h.db.prepare(text); } };
        const r = await caps.check({ db, routeKey: 'default.chat' });
        assert.strictEqual(r.cap, 1000);
        assert.ok(sql.length > 0);
        assert.deepStrictEqual(sql.filter((s) => /\bFROM runs\b/.test(s)), [], 'no query walks the runs table');
        sql.length = 0;
        await caps.spendByRouteKey({ db });
        assert.deepStrictEqual(sql.filter((s) => /\bFROM runs\b/.test(s)), [], 'nor does the per-route read');
    } finally { await h.db.prepare("UPDATE task_kind_caps SET monthly_cap_usd = 0 WHERE task_kind = 'chat'").run(); }
});

t.test('the running total follows every write to runs exactly as a sum over them', async () => {
    const both = async (why) => {
        for (const kind of ['chat', 'vision']) near(await caps.kindSpend({ db: h.db, kind }), await summedFromRuns(h.db, kind), `${why} (${kind})`);
        const byKey = new Map((await caps.spendByRouteKey({ db: h.db })).map((r) => [r.route_key, r.cost_usd]));
        for (const key of ['default.chat', 'chat.member', 'default.json']) {
            const row = await h.db.prepare(`SELECT COALESCE(SUM(cost_usd), 0) AS c FROM runs WHERE route_key = ? AND created_at >= ? AND status IN ('succeeded', 'cached')`).get(key, caps.monthStart(Date.now()));
            near(byKey.get(key) || 0, Number(row.c), `${why} (${key})`);
        }
    };
    const start = await caps.kindSpend({ db: h.db, kind: 'chat' });
    const a = await addRun(h.db, { route: 'default.chat', status: 'queued' });
    await both('a queued run');
    await h.db.prepare("UPDATE runs SET status = 'succeeded', cost_usd = 0.1 WHERE id = ?").run(a);
    await both('it succeeds');
    near(await caps.kindSpend({ db: h.db, kind: 'chat' }), start + 0.1, 'its cost counts');
    await h.db.prepare('UPDATE runs SET cost_usd = cost_usd + 0.2 WHERE id = ?').run(a);
    await both('a late cost is added');
    await addRun(h.db, { route: 'chat.member', status: 'cached', cost: 0.3 });
    await both('a cached run on an alias');
    const failed = await addRun(h.db, { route: 'default.chat', status: 'failed', cost: 9 });
    await both('a failed run is not counted');
    await h.db.prepare("UPDATE runs SET route_key = 'default.json' WHERE id = ?").run(a);
    await both('a run moves to another route');
    await addRun(h.db, { route: 'default.chat', cost: 4, created: at(Date.parse(caps.monthStart(Date.now())) - 1000) });
    await both('last month\'s run is not this month\'s');
    await h.db.prepare('DELETE FROM runs WHERE id IN (?, ?)').run(a, failed);
    await both('deleted runs leave the total');
    await h.close();
});

// The PostgreSQL test fixture's role may only DML (test/helpers.js resetTables), so TRUNCATE is tried on a PGlite
// database of its own, migrated as the service migrates, in both test modes.
t.test('emptying runs with TRUNCATE empties the running total', async () => {
    const db = createDb({ pglite: true, service: 'setup-caps-month-truncate-test', log: silent });
    try {
        await db.migrate({ dir: MIGRATIONS, log: silent });
        await addRun(db, { route: 'default.chat', cost: 2 });
        await addRun(db, { route: 'chat.member', status: 'cached', cost: 0.5 });
        near(await caps.kindSpend({ db, kind: 'chat' }), 2.5, 'counted before emptying');
        await db.prepare('TRUNCATE runs CASCADE').run();
        assert.strictEqual(await caps.kindSpend({ db, kind: 'chat' }), 0, 'emptied runs leave nothing counted');
        near(await caps.kindSpend({ db, kind: 'chat' }), await summedFromRuns(db, 'chat'), 'after emptying');
        const byKey = await caps.spendByRouteKey({ db });
        assert.ok(byKey.every((r) => !r.cost_usd), `no route keeps a total: ${JSON.stringify(byKey)}`);
        await addRun(db, { route: 'default.chat', cost: 0.75 });
        near(await caps.kindSpend({ db, kind: 'chat' }), 0.75, 'and counts again from nothing');
    } finally { await db.close(); }
});

t.test('the running total counts exactly the statuses the coverage read takes as counted (COUNTED_STATUSES)', async () => {
    h = await boot();
    try {
        assert.deepStrictEqual([...caps.COUNTED_STATUSES].sort(), ['cached', 'succeeded']);
        for (const status of ['queued', 'waiting', 'running', 'succeeded', 'cached', 'failed', 'cancelled', 'expired']) {
            const before = await caps.kindSpend({ db: h.db, kind: 'chat' });
            await addRun(h.db, { route: 'default.chat', status, cost: 0.25 });
            const moved = (await caps.kindSpend({ db: h.db, kind: 'chat' })) - before;
            near(moved, caps.COUNTED_STATUSES.includes(status) ? 0.25 : 0, `a ${status} run`);
        }
    } finally { await h.close(); }
});

t.test('runs made before the running total are in the total it starts with', async () => {
    const dir = tmpDir();
    const mine = '0134_run_route_month_spend.sql';
    const before = fs.readdirSync(MIGRATIONS).filter((f) => /^\d{4,}_/.test(f) && Number(f.slice(0, 4)) < Number(mine.slice(0, 4))).sort();
    for (const f of before) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(dir, f));
    const db = createDb({ pglite: true, service: 'setup-caps-month-test', log: silent });
    try {
        await db.migrate({ dir, log: silent });
        await addRun(db, { route: 'default.chat', cost: 2 });
        await addRun(db, { route: 'chat.member', status: 'cached', cost: 0.5 });
        await addRun(db, { route: 'default.chat', status: 'failed', cost: 3 });
        const running = await addRun(db, { route: 'default.chat', status: 'running' });
        fs.copyFileSync(path.join(MIGRATIONS, mine), path.join(dir, mine));
        await db.migrate({ dir, log: silent });
        assert.strictEqual(await caps.kindSpend({ db, kind: 'chat' }), 2.5, 'the month so far, as the runs summed it');
        await db.prepare("UPDATE runs SET status = 'succeeded', cost_usd = 1 WHERE id = ?").run(running);
        assert.strictEqual(await caps.kindSpend({ db, kind: 'chat' }), 3.5, 'a run in flight at the change counts when it ends');
    } finally {
        await db.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

t.run();
