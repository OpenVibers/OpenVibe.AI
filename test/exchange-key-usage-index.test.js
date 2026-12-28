'use strict';
/**
 * A person's Exchange-key calls are read through an index on the key (migrations/0132_key_usage_index_batch_reserve.sql),
 * never by reading every call anyone made:
 *   - the key-usage page (keys.usage, GET /api/v1/exchange/key-usage);
 *   - the account export (account-data extraExport);
 *   - the account erase (account-data extraErase).
 *
 * The statements checked are the ones the code sends (recorded as it runs), explained with sequential scans turned off
 * for that one transaction: a plan that still reads the whole table names no exchange_key_usage_key_day.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');
const { createKeys } = require('../server/platform/keys');
const { extraExport, extraErase } = require('../server/account-data');

const t = suite('exchange key usage index');
const ADA = 'usr_01JZ0000000000000000000ADA';
const BO = 'usr_01JZ0000000000000000000BBO';
let h, keys, ada;

/** A handle that records every statement sent through many/exec/value, then sends it. */
function recording(seen) {
    const send = (m) => async (q, values) => { seen.push({ sql: q, values: values || [] }); return h.db[m](q, values); };
    return { many: send('many'), exec: send('exec'), value: send('value') };
}

async function planOf({ sql, values }) {
    return await h.db.tx(async (tx) => {
        await tx.exec('SET LOCAL enable_seqscan = off');
        return (await tx.many(`EXPLAIN ${sql}`, values)).map((r) => r['QUERY PLAN']).join('\n');
    });
}

t.test('boot with calls on two people\'s keys', async () => {
    h = await boot();
    keys = createKeys({ db: h.db });
    const exp = new Date(Date.now() + 3600000).toISOString();
    ada = await keys.create(ADA, { name: 'Ada', monthly_cap_usd: 5, allowed_models: [], expires_at: exp });
    const bo = await keys.create(BO, { name: 'Bo', monthly_cap_usd: 5, allowed_models: [], expires_at: exp });
    const row = (made) => h.db.prepare('SELECT * FROM exchange_api_keys WHERE id = ?').get(made.key.id);
    const adaKey = await row(ada), boKey = await row(bo);
    for (let i = 0; i < 4; i++) await (await keys.reserve(adaKey, 'openvibe', false, 0.01)).settle({ cost_usd: 0.001 });
    for (let i = 0; i < 30; i++) await (await keys.reserve(boKey, 'openvibe', false, 0.01)).settle({ cost_usd: 0.001 });
    await h.db.exec('ANALYZE exchange_key_usage');
    await h.db.exec('ANALYZE exchange_api_keys');
});

t.test('the key-usage page reads the person\'s calls through the key index', async () => {
    const seen = [];
    const prepare = h.db.prepare;
    h.db.prepare = function (sql) {
        const st = prepare.call(this, sql);
        if (!/FROM exchange_key_usage/.test(sql)) return st;
        return { ...st, all: (...args) => { seen.push({ sql, args }); return st.all(...args); } };
    };
    let out;
    try { out = await keys.usage(ADA); } finally { h.db.prepare = prepare; }
    assert.strictEqual(out.rows.reduce((n, r) => n + r.requests, 0), 4, JSON.stringify(out.rows));
    assert.strictEqual(seen.length, 1, 'the page is one query');
    const plan = await h.db.tx(async (tx) => {
        await tx.prepare('SET LOCAL enable_seqscan = off').run();
        return (await tx.prepare(`EXPLAIN ${seen[0].sql}`).all(...seen[0].args)).map((r) => r['QUERY PLAN']).join('\n');
    });
    assert.ok(plan.includes('exchange_key_usage_key_day'), plan);
});

t.test('the account export reads the person\'s calls through the key index', async () => {
    const seen = [];
    const files = await extraExport(recording(seen), ADA);
    const usage = files.find((f) => f.name === 'exchange-key-usage.json');
    assert.strictEqual(usage.content.length, 4, 'only Ada\'s calls');
    const q = seen.find((s) => /FROM exchange_key_usage/.test(s.sql));
    assert.ok(q, 'the export reads the key usage');
    const plan = await planOf(q);
    assert.ok(plan.includes('exchange_key_usage_key_day'), plan);
});

t.test('the account erase finds the person\'s calls through the key index', async () => {
    const seen = [];
    const counts = { erased: {}, add(into, table, n) { into[table] = (into[table] || 0) + Number(n || 0); } };
    const before = Number(await h.db.value('SELECT count(*)::int FROM exchange_key_usage'));
    await h.db.tx(async (tx) => {
        const rec = { many: async (s, v) => { seen.push({ sql: s, values: v || [] }); return tx.many(s, v); },
            exec: async (s, v) => { seen.push({ sql: s, values: v || [] }); return tx.exec(s, v); },
            value: async (s, v) => { seen.push({ sql: s, values: v || [] }); return tx.value(s, v); } };
        await extraErase(rec, [ADA], counts);
        throw Object.assign(new Error('roll back'), { rollback: true });
    }).catch((err) => { if (!err.rollback) throw err; });
    assert.strictEqual(counts.erased.exchange_key_usage, 4, JSON.stringify(counts.erased));
    const del = seen.find((s) => /DELETE FROM exchange_key_usage/.test(s.sql));
    assert.ok(del, 'the erase deletes the key usage');
    const plan = await planOf(del);
    assert.ok(plan.includes('exchange_key_usage_key_day'), plan);
    assert.strictEqual(Number(await h.db.value('SELECT count(*)::int FROM exchange_key_usage')), before, 'rolled back: every call still there');
});

t.test('stop', async () => { await h.stop(); });

t.run();
