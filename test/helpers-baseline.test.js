'use strict';
/**
 * The shared-baseline reset regressions the dot's review of #958 found (12-20):
 * - a column reorder must change the schema signature (main rejected it; the md5 helper sorted columns
 *   by name, so a reorder passed the guard and INSERT ... SELECT * silently swapped values);
 * - an identity sequence unused at baseline must restart on restore even when its table is empty at
 *   both ends (insert/delete and nextval-only both leaked the next id).
 */
const assert = require('assert');
const { suite, prepareBaseline, restoreBaseline } = require('./helpers');
const { seededTestDb } = require('./db');

const t = suite('helpers-baseline');
let testdb; let db; let backup;

t.test('boot the seeded db and take the baseline', async () => {
    testdb = await seededTestDb();
    db = testdb.db;
    backup = await prepareBaseline(db);
});

t.test('an unused identity sequence restarts even though its table stays empty', async () => {
    const seqs = await db.prepare('SELECT sequencename, start_value, last_value FROM pg_sequences').all();
    const unused = seqs.find((s) => s.last_value == null);
    assert.ok(unused, 'the seeded db has a sequence unused at baseline');
    const q = `'${String(unused.sequencename).replace(/'/g, "''")}'`;
    const first = Number((await db.prepare(`SELECT nextval(${q}) AS v`).get()).v);
    assert.strictEqual(first, Number(unused.start_value), 'first nextval is the start');
    await db.prepare(`SELECT nextval(${q})`).get();
    await restoreBaseline(db, backup);
    const after = Number((await db.prepare(`SELECT nextval(${q}) AS v`).get()).v);
    assert.strictEqual(after, Number(unused.start_value), 'restore restarted the unused sequence');
});

t.test('a column reorder is rejected by the schema guard', async () => {
    // Two columns with identical properties (type, nullability, default) in one table: swapping their
    // names is exactly a column reorder — a name-sorted signature cannot see it, an ordinal one must.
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
