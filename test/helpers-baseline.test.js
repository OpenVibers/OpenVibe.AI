'use strict';
/**
 * The shared-baseline reset regressions the dot's reviews of #958 found (12-20):
 * - a column reorder must change the schema signature (main rejected it; a name-sorted signature
 *   passed the guard and INSERT ... SELECT * silently swapped values);
 * - every public sequence returns to its exact pending state on restore: an unused identity sequence
 *   restarts even though its table is empty at both ends (insert/delete and nextval-only leaked it),
 *   a preset first value survives as preset, and a same-named sequence in another schema is neither
 *   resolved nor reset.
 * This regression drives the PGlite reset operations themselves (prepare/restoreBaseline), so it
 * selects PGlite explicitly; ordinary suites keep the environment's store (the hosted PostgreSQL
 * lane's DML-only fixture cannot run these schema operations, and does not use this reset path).
 */
const assert = require('assert');
const { suite, prepareBaseline, restoreBaseline } = require('./helpers');
const { seededTestDb } = require('./db');

const t = suite('helpers-baseline');
let testdb; let db; let backup;

t.test('boot the seeded db on PGlite explicitly and take the baseline', async () => {
    testdb = await seededTestDb({ store: 'pglite' });
    db = testdb.db;
});

t.test('sequences restore to their exact pending state, scoped to public', async () => {
    const stateOf = async (name) => db.prepare(`SELECT last_value, is_called FROM public."${name}"`).get();
    const names = (await db.prepare("SELECT sequencename FROM pg_sequences WHERE schemaname = 'public' ORDER BY 1").all()).map((r) => r.sequencename);
    let preset = null; let plain = null;
    for (const name of names) {
        const st = await stateOf(name);
        if (st && !st.is_called) { if (!preset) preset = name; else if (!plain) plain = name; }
        if (preset && plain) break;
    }
    assert.ok(preset && plain, 'two unused public sequences at baseline');
    const plainStart = Number((await stateOf(plain)).last_value);
    await db.prepare(`SELECT setval('public."${preset}"', 41, false)`).get();   // a preset first value
    await db.exec(`CREATE SCHEMA IF NOT EXISTS ov_other; CREATE SEQUENCE ov_other."${preset}"`);
    await db.prepare(`SELECT setval('ov_other."${preset}"', 999, true)`).get(); // same name, other schema
    backup = await prepareBaseline(db);
    for (const n of [preset, plain]) {
        await db.prepare(`SELECT nextval('public."${n}"')`).get();
        await db.prepare(`SELECT nextval('public."${n}"')`).get();
    }
    await restoreBaseline(db, backup);
    assert.strictEqual(Number((await db.prepare(`SELECT nextval('public."${preset}"') AS v`).get()).v), 41, 'preset first value preserved');
    assert.strictEqual(Number((await db.prepare(`SELECT nextval('public."${plain}"') AS v`).get()).v), plainStart, 'unused sequence restarted at its start');
    assert.strictEqual(Number((await db.prepare(`SELECT last_value FROM ov_other."${preset}"`).get()).last_value), 999, 'the other schema\'s sequence is untouched');
});

t.test('a column reorder is rejected by the schema guard', async () => {
    const cols = await db.prepare(`SELECT table_name, column_name, data_type, udt_name, is_nullable, column_default
        FROM information_schema.columns
        WHERE table_schema = 'public' AND data_type IN ('text', 'character varying')
        ORDER BY table_name, ordinal_position`).all();
    const groups = new Map();
    for (const c of cols) {
        const key = [c.table_name, c.data_type, c.udt_name, c.is_nullable, c.column_default].join('|');
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(c);
    }
    const idx = await db.prepare("SELECT tablename, string_agg(indexdef, ' ') AS defs FROM pg_indexes WHERE schemaname = 'public' GROUP BY tablename").all();
    const defsOf = new Map(idx.map((r) => [r.tablename, r.defs || '']));
    const mentions = (defs, col) => new RegExp(`\\b${col.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(defs);
    const pair = [...groups.values()].find((list) => list.length >= 2
        && !mentions(defsOf.get(list[0].table_name) || '', list[0].column_name)
        && !mentions(defsOf.get(list[0].table_name) || '', list[1].column_name));
    assert.ok(pair, 'a public table has two equal, unindexed text columns to swap');
    const table = pair[0].table_name; const [a, b] = [pair[0].column_name, pair[1].column_name];
    const id = (n) => `"${String(n).replace(/"/g, '""')}"`;
    await db.exec(`ALTER TABLE public.${id(table)} RENAME COLUMN ${id(a)} TO __ov_swap_tmp;
        ALTER TABLE public.${id(table)} RENAME COLUMN ${id(b)} TO ${id(a)};
        ALTER TABLE public.${id(table)} RENAME COLUMN __ov_swap_tmp TO ${id(b)};`);
    await assert.rejects(restoreBaseline(db, backup), /shared baseline schema changed/);
});

t.test('stop', async () => { await testdb.close(); });

t.run();
