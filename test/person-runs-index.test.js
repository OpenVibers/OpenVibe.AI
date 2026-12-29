'use strict';
/**
 * A person's runs are read by their id through an index (migrations/0137_runs_person_index.sql), never by reading
 * the whole runs table:
 *   - the Action Center list (runs.listOnBehalfOf, GET /api/v1/actions?subject=usr_…);
 *   - both queries of the usage summary (user-modules summarize, run by scan() and refresh());
 * and a person with no run left is dropped from ai_module_pushes, so the daily refresh stops asking about them.
 *
 * The statements checked are the ones the code sends (recorded from db.prepare), explained with sequential scans
 * turned off for that one transaction: a plan that still reads the table names no runs_person_created.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, request, token, suite } = require('./helpers');
const { createUserModules } = require('../server/user-modules');

const t = suite('person runs index');
const DAY = 86_400_000;
const iso = (ms) => new Date(ms).toISOString();
let h, wf, ada, gone;

async function addRun(subject, created) {
    await h.db.prepare(`INSERT INTO runs (id, workflow_key, workflow_version, status, requester_type, requester_id, on_behalf_of,
            input, input_hash, created_at, finished_at, tokens_in, tokens_out)
        VALUES (?, ?, ?, 'succeeded', 'service', 'live', ?, '{}', 'x', ?, ?, 3, 4)`)
        .run(`run_${ids.ulid()}`, wf.key, wf.version, subject ? JSON.stringify({ type: 'user', id: subject }) : null, iso(created), iso(created));
}

/** Every statement sent while fn runs whose text matches `re`, with its arguments. */
async function recorded(re, fn) {
    const seen = [];
    const prepare = h.db.prepare;
    h.db.prepare = function (sql) {
        const st = prepare.call(this, sql);
        if (!re.test(sql)) return st;
        const wrap = (m) => (...args) => { seen.push({ sql, args }); return st[m](...args); };
        return { ...st, all: wrap('all'), get: wrap('get'), run: wrap('run') };
    };
    try { await fn(); } finally { h.db.prepare = prepare; }
    return seen;
}

async function planOf({ sql, args }) {
    return await h.db.tx(async (tx) => {
        await tx.prepare('SET LOCAL enable_seqscan = off').run();
        return (await tx.prepare(`EXPLAIN ${sql}`).all(...args)).map((r) => r['QUERY PLAN']).join('\n');
    });
}

function makeModules(puts) {
    const fetchImpl = async (url, init = {}) => {
        const u = String(url);
        if (u.endsWith('/oauth/token')) return new Response(JSON.stringify({ access_token: 'svc-ai', token_type: 'Bearer', expires_in: 300 }), { status: 200, headers: { 'content-type': 'application/json' } });
        if (init.method === 'PUT') puts.push(u);
        return new Response('{}', { status: 201, headers: { 'content-type': 'application/json' } });
    };
    return createUserModules({ db: h.db, config: { networkInternalUrl: 'http://network.test' }, env: { OV_OAUTH_CLIENT_SECRET: 'x'.repeat(40) }, fetchImpl, log: {} });
}

t.test('the person index migration has a number of its own (the SDK refuses two migrations with one number)', async () => {
    const fs = require('fs');
    const path = require('path');
    const files = fs.readdirSync(path.join(__dirname, '..', 'migrations')).filter((f) => f.endsWith('.sql'));
    const mine = files.filter((f) => /^\d{4,}_runs_person_index\.sql$/.test(f));
    assert.strictEqual(mine.length, 1, 'exactly one runs_person_index migration');
    const id = mine[0].split('_')[0];
    const same = files.filter((f) => f.split('_')[0] === id);
    assert.deepStrictEqual(same, mine, `migration number ${id} is also taken by ${same.filter((f) => f !== mine[0]).join(', ')}`);
});

t.test('boot with runs for two people and runs for nobody', async () => {
    h = await boot();
    wf = await h.registry.getWorkflow('ai.generate');
    ada = ids.newId('user');
    gone = ids.newId('user');
    const now = Date.now();
    for (let i = 0; i < 5; i++) await addRun(ada, now - i * DAY);
    for (let i = 0; i < 20; i++) await addRun(null, now - i * 3600_000);
    await h.db.prepare('ANALYZE runs').run();
});

t.test("opening a person's Action Center reads their runs through the person index", async () => {
    const seen = await recorded(/FROM runs WHERE[\s\S]*on_behalf_of::jsonb/, async () => {
        const r = await request(h.base, 'GET', `/api/v1/actions?subject=${ada}`, { tok: token('network', ['ai.actions.read']) });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.body.items.length, 5, r.text);
    });
    assert.strictEqual(seen.length, 1, 'the list is one query');
    const plan = await planOf(seen[0]);
    assert.ok(plan.includes('runs_person_created'), plan);
});

t.test("both usage summary queries read the person's runs through the person index", async () => {
    const mods = makeModules([]);
    let summary;
    const seen = await recorded(/FROM runs WHERE[\s\S]*on_behalf_of::jsonb/, async () => { summary = await mods.summarize(ada); });
    assert.strictEqual(summary.runs_30d, 5);
    assert.strictEqual(seen.length, 2, 'the 30-day counts and the last run');
    for (const s of seen) {
        const plan = await planOf(s);
        assert.ok(plan.includes('runs_person_created'), `${s.sql}\n${plan}`);
    }
});

t.test('a person with no run left leaves the daily refresh, and one with runs stays', async () => {
    const puts = [];
    const mods = makeModules(puts);
    await h.db.prepare("INSERT INTO ai_module_pushes (subject_id, hash, pushed_at) VALUES (?, 'old', ?)").run(gone, iso(Date.now() - 40 * DAY));
    assert.strictEqual(await mods.refresh(), 2, 'ada (a recent run) and the one whose runs were all pruned');
    assert.deepStrictEqual(puts.map((u) => u.split('/').pop()), [ada], 'only ada has a summary to write');
    assert.strictEqual(await h.db.prepare('SELECT 1 AS x FROM ai_module_pushes WHERE subject_id = ?').get(gone), undefined, 'their row is removed');
    assert.ok(await h.db.prepare('SELECT 1 AS x FROM ai_module_pushes WHERE subject_id = ?').get(ada), 'ada keeps hers');
    assert.strictEqual(await mods.refresh(), 1, 'the next refresh asks only about ada');
});

t.test('a summary query that fails keeps the person in the refresh', async () => {
    const mods = makeModules([]);
    await h.db.prepare(`INSERT INTO ai_module_pushes (subject_id, hash, pushed_at) VALUES (?, 'old', ?)
        ON CONFLICT (subject_id) DO UPDATE SET hash = excluded.hash`).run(gone, iso(Date.now()));
    const prepare = h.db.prepare;
    h.db.prepare = function (sql) {
        if (/MAX\(created_at\) AS last FROM runs/.test(sql)) return { get: async () => { throw new Error('database unavailable'); } };
        return prepare.call(this, sql);
    };
    try { await assert.rejects(mods.push(gone), /database unavailable/); } finally { h.db.prepare = prepare; }
    assert.ok(await h.db.prepare('SELECT 1 AS x FROM ai_module_pushes WHERE subject_id = ?').get(gone), 'kept: the failure says nothing about their runs');
});

t.test('shutdown', async () => { await h.stop(); });

t.run();
