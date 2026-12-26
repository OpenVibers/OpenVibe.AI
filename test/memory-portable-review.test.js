'use strict';
/**
 * The reviewed portable import (plan item 240): a person previews what an ai.memory-export@1 file would do to their
 * store (new, same, conflict, skip) without anything being written, then keeps only the items they ticked in the
 * preview they saw. A kept item that disagrees with what the store holds for the same source, file and heading is
 * marked as a conflict with it, so neither reaches an agent until the person settles the pair. Export and delete
 * are precise: by source, by scope (a project), or both.
 */
const assert = require('assert');
const crypto = require('crypto');
const { createDb } = require('openvibe-sdk/db');
const { boot, request, suite, privateKey, ISSUER, trimProviders } = require('./helpers');
const { createMemoryJobs } = require('../server/memory/jobs');

const t = suite('memory-portable-review');
const KEY = 'a'.repeat(64);
const A = 'usr_01JZ0000000000000000000AAA';
const B = 'usr_01JZ0000000000000000000BBB';
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
// A secret-shaped fixture, built from parts so a source scanner does not read it as a real key.
const FAKE_STRIPE = ['sk_live', 'abcdef0123456789'].join('_');

function userToken(subject) {
    const now = Math.floor(Date.now() / 1000);
    const input = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: ISSUER, sub: subject, subject_id: subject, aud: ['openvibe.network'], iat: now, exp: now + 3600, jti: `tok_${crypto.randomBytes(8).toString('hex')}` })}`;
    return `${input}.${crypto.sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')}`;
}

const STYLE = { path: '.claude/CLAUDE.md', heading: 'Style' };
const OWNER = `user:${A}`;

// One booted service for every test; each test starts with empty memory tables.
let mainH = null;
async function getMain() {
    if (!mainH) {
        mainH = await boot({ env: { AI_MEMORY_KEY: KEY } });
        await trimProviders(mainH, ['shared', 'local', 'stub']);
    }
    for (const table of ['memory_items', 'memory_reads', 'memory_profiles', 'memory_receipts']) await mainH.db.prepare(`DELETE FROM ${table}`).run();
    return { ...mainH, stop: async () => {} };
}
const rowsOf = async (h, owner = OWNER) => await h.db.prepare('SELECT id, scope, source, source_own, status, conflict_with, merged_into FROM memory_items WHERE owner = ? ORDER BY id').all(owner);
const profileScopes = async (h) => (await h.db.prepare('SELECT scope FROM memory_profiles WHERE owner = ? ORDER BY scope').all(OWNER)).map((r) => r.scope);
async function seedProfile(h, scope) {
    await h.db.prepare('INSERT INTO memory_profiles (owner, scope, text_enc, items_hash, built_at) VALUES (?, ?, ?, ?, ?)')
        .run(OWNER, scope, 'cached', 'hash', new Date().toISOString());
}
const reviewed = (doc, pre, keep) => ({ ...doc, keep, file_hash: pre.body.file_hash, store_revision: pre.body.store_revision });
const file = (items) => ({ format: 'openvibe.memory-export@1', version: 1, exported_at: '2026-12-22T00:00:00.000Z', items });

t.test('a preview writes nothing and shows new, same, conflict and skip', async () => {
    const h = await getMain();
    try {
        const seeded = await request(h.base, 'POST', '/api/v1/memory/items:batch', { tok: userToken(A), body: { items: [
            { text: 'Prefers short answers.', kind: 'preference', source: 'claude-code', source_ref: STYLE },
            { text: 'Works in UTC+1.', kind: 'fact', source: 'person' },
        ] } });
        assert.strictEqual(seeded.status, 200, seeded.text);
        const doc = file([
            { text: 'Works in UTC+1.', kind: 'fact', scope: 'user', source: 'person' },
            { text: 'Prefers long, detailed answers.', kind: 'preference', scope: 'user', source: 'claude-code', source_ref: STYLE },
            { text: 'Never rewrite history on main.', kind: 'project_rule', scope: 'project:openvibe', source: 'cursor' },
            { text: FAKE_STRIPE, kind: 'fact', scope: 'user', source: 'cursor' },
        ]);
        const before = await request(h.base, 'GET', '/api/v1/memory/items', { tok: userToken(A) });
        const pre = await request(h.base, 'POST', '/api/v1/memory/import:preview', { tok: userToken(A), body: doc });
        assert.strictEqual(pre.status, 200, pre.text);
        assert.strictEqual(pre.headers.get('cache-control'), 'no-store');
        assert.strictEqual(pre.body.preview, true);
        assert.match(pre.body.file_hash, /^[0-9a-f]{64}$/);
        assert.match(pre.body.store_revision, /^[0-9a-f]{64}$/);
        assert.deepStrictEqual(pre.body.counts, { new: 1, same: 1, conflict: 1, skip: 1 }, pre.text);
        assert.deepStrictEqual(pre.body.items.map((i) => i.change), ['same', 'conflict', 'new', 'skip']);
        const conflict = pre.body.items[1];
        assert.strictEqual(conflict.text, 'Prefers long, detailed answers.');
        assert.strictEqual(conflict.existing.text, 'Prefers short answers.', 'the preview shows what the store holds beside what the file says');
        assert.strictEqual(pre.body.items[3].reason, 'secret_only');
        assert.ok(!pre.text.includes(FAKE_STRIPE), 'a secret never comes back in a preview');
        const after = await request(h.base, 'GET', '/api/v1/memory/items', { tok: userToken(A) });
        assert.deepStrictEqual(after.body.items.map((i) => i.id).sort(), before.body.items.map((i) => i.id).sort(), 'the preview wrote nothing');
        // Another person's preview of the same file sees their own (empty) store only.
        const other = await request(h.base, 'POST', '/api/v1/memory/import:preview', { tok: userToken(B), body: doc });
        assert.deepStrictEqual(other.body.counts, { new: 3, same: 0, conflict: 0, skip: 1 }, other.text);
    } finally { await h.stop(); }
});

t.test('a reviewed import keeps only the ticked items of the previewed file and marks a kept conflict', async () => {
    const h = await getMain();
    try {
        const seeded = await request(h.base, 'POST', '/api/v1/memory/items:batch', { tok: userToken(A), body: { items: [
            { text: 'Prefers short answers.', kind: 'preference', source: 'claude-code', source_ref: STYLE },
        ] } });
        const oldId = seeded.body.items[0].id;
        const doc = file([
            { text: 'Prefers long, detailed answers.', kind: 'preference', scope: 'user', source: 'claude-code', source_ref: STYLE },
            { text: 'Never rewrite history on main.', kind: 'project_rule', scope: 'project:openvibe', source: 'cursor' },
            { text: 'Likes tabs over spaces.', kind: 'preference', scope: 'user', source: 'cursor' },
        ]);
        const pre = await request(h.base, 'POST', '/api/v1/memory/import:preview', { tok: userToken(A), body: doc });
        // A changed file, or a keep without the preview's hash, is refused before anything is written.
        const changed = await request(h.base, 'POST', '/api/v1/memory/import', { tok: userToken(A), body: { ...file([...doc.items, { text: 'Extra.', kind: 'fact', scope: 'user', source: 'cursor' }]), keep: [0], file_hash: pre.body.file_hash } });
        assert.deepStrictEqual([changed.status, changed.body.code], [409, 'memory.file_changed'], changed.text);
        const noHash = await request(h.base, 'POST', '/api/v1/memory/import', { tok: userToken(A), body: { ...doc, keep: [0] } });
        assert.strictEqual(noHash.status, 409, noHash.text);
        const badKeep = await request(h.base, 'POST', '/api/v1/memory/import', { tok: userToken(A), body: { ...doc, keep: [7], file_hash: pre.body.file_hash } });
        assert.strictEqual(badKeep.status, 422, badKeep.text);
        assert.strictEqual((await request(h.base, 'GET', '/api/v1/memory/items', { tok: userToken(A) })).body.items.length, 1);

        // A profile cached for that scope may hold the stored text: the conflict drops it in the same write.
        await seedProfile(h, 'user');
        const imp = await request(h.base, 'POST', '/api/v1/memory/import', { tok: userToken(A), body: reviewed(doc, pre, [0, 1]) });
        assert.strictEqual(imp.status, 200, imp.text);
        assert.deepStrictEqual([imp.body.created, imp.body.left, imp.body.conflicts], [2, 1, 1], imp.text);
        const items = (await request(h.base, 'GET', '/api/v1/memory/items', { tok: userToken(A) })).body.items;
        const texts = items.map((i) => i.text).sort();
        assert.deepStrictEqual(texts, ['Never rewrite history on main.', 'Prefers long, detailed answers.', 'Prefers short answers.'], 'the unticked item was not written');
        const fresh = items.find((i) => i.text === 'Prefers long, detailed answers.');
        const old = items.find((i) => i.id === oldId);
        assert.deepStrictEqual([fresh.status, fresh.conflict_with], ['conflict', oldId]);
        assert.deepStrictEqual([old.status, old.conflict_with], ['conflict', fresh.id]);
        assert.deepStrictEqual(await profileScopes(h), [], 'the profile of the scope with the conflict was dropped');
        const search = await request(h.base, 'GET', '/api/v1/memory/search?q=answers', { tok: userToken(A) });
        if (search.status === 200) assert.ok(!(search.body.items || []).some((i) => /answers/.test(i.text)), 'neither side of a conflict reaches a search');
        const settled = await request(h.base, 'POST', `/api/v1/memory/items/${fresh.id}/settle`, { tok: userToken(A), body: { keep: oldId } });
        assert.strictEqual(settled.status, 200, settled.text);
    } finally { await h.stop(); }
});

t.test('export and delete are precise by source and by project scope', async () => {
    const h = await getMain();
    try {
        await request(h.base, 'POST', '/api/v1/memory/items:batch', { tok: userToken(A), body: { items: [
            { text: 'Prefers short answers.', kind: 'preference', source: 'claude-code' },
            { text: 'Never rewrite history on main.', kind: 'project_rule', source: 'cursor', scope: 'project:openvibe' },
            { text: 'Runs tests before a push.', kind: 'procedure', source: 'claude-code', scope: 'project:openvibe' },
            { text: 'The site uses tokens only.', kind: 'project_rule', source: 'cursor', scope: 'project:site' },
        ] } });
        const bySource = await request(h.base, 'GET', '/api/v1/memory/export?source=claude-code', { tok: userToken(A) });
        assert.strictEqual(bySource.status, 200, bySource.text);
        assert.deepStrictEqual(bySource.body.items.map((i) => i.text).sort(), ['Prefers short answers.', 'Runs tests before a push.']);
        const both = await request(h.base, 'GET', '/api/v1/memory/export?source=cursor&scope=project:openvibe', { tok: userToken(A) });
        assert.deepStrictEqual(both.body.items.map((i) => i.text), ['Never rewrite history on main.']);

        const none = await request(h.base, 'DELETE', '/api/v1/memory/items', { tok: userToken(A) });
        assert.strictEqual(none.status, 422, 'a delete must name what it deletes');
        const project = await request(h.base, 'DELETE', '/api/v1/memory/items?scope=project:openvibe', { tok: userToken(A) });
        assert.deepStrictEqual([project.status, project.body.deleted], [200, 2], project.text);
        const left = (await request(h.base, 'GET', '/api/v1/memory/items', { tok: userToken(A) })).body.items.map((i) => i.text).sort();
        assert.deepStrictEqual(left, ['Prefers short answers.', 'The site uses tokens only.']);
        const sourceInScope = await request(h.base, 'DELETE', '/api/v1/memory/items?scope=project:site&source=claude-code', { tok: userToken(A) });
        assert.strictEqual(sourceInScope.body.deleted, 0, 'both filters apply together');
    } finally { await h.stop(); }
});

t.test('a stale preview is refused: the approval is bound to the store it compared, not only to the file', async () => {
    const h = await getMain();
    try {
        const seeded = await request(h.base, 'POST', '/api/v1/memory/items:batch', { tok: userToken(A), body: { items: [
            { text: 'Prefers short answers.', kind: 'preference', source: 'claude-code', source_ref: STYLE },
        ] } });
        const oldId = seeded.body.items[0].id;
        const doc = file([
            { text: 'Prefers long, detailed answers.', kind: 'preference', scope: 'user', source: 'claude-code', source_ref: STYLE },
            { text: 'Likes tabs over spaces.', kind: 'preference', scope: 'user', source: 'cursor' },
        ]);
        const pre = await request(h.base, 'POST', '/api/v1/memory/import:preview', { tok: userToken(A), body: doc });
        assert.strictEqual(pre.body.items[0].change, 'conflict', pre.text);
        // The store moves after the preview: the person edits the note the preview showed beside the file's.
        const edited = await request(h.base, 'PATCH', `/api/v1/memory/items/${oldId}`, { tok: userToken(A), body: { text: 'Prefers medium answers.' } });
        assert.strictEqual(edited.status, 200, edited.text);
        const before = await rowsOf(h);
        const stale = await request(h.base, 'POST', '/api/v1/memory/import', { tok: userToken(A), body: reviewed(doc, pre, [0, 1]) });
        assert.deepStrictEqual([stale.status, stale.body.code], [409, 'memory.store_changed'], stale.text);
        const noRevision = await request(h.base, 'POST', '/api/v1/memory/import', { tok: userToken(A), body: { ...doc, keep: [0, 1], file_hash: pre.body.file_hash } });
        assert.deepStrictEqual([noRevision.status, noRevision.body.code], [409, 'memory.store_changed'], noRevision.text);
        assert.deepStrictEqual(await rowsOf(h), before, 'a stale approval wrote nothing');
        // A fresh preview of the same file is approved against the store as it is now.
        const again = await request(h.base, 'POST', '/api/v1/memory/import:preview', { tok: userToken(A), body: doc });
        assert.strictEqual(again.body.file_hash, pre.body.file_hash, 'the file is the same');
        assert.notStrictEqual(again.body.store_revision, pre.body.store_revision, 'the store is not');
        assert.strictEqual(again.body.items[0].existing.text, 'Prefers medium answers.');
        const imp = await request(h.base, 'POST', '/api/v1/memory/import', { tok: userToken(A), body: reviewed(doc, again, [0, 1]) });
        assert.deepStrictEqual([imp.status, imp.body.created, imp.body.conflicts], [200, 2, 1], imp.text);
    } finally { await h.stop(); }
});

t.test('alternatives in one file, and a conflict of more than two notes, are one conflict settled at once', async () => {
    const h = await getMain();
    try {
        // Two texts for one file and heading in the file itself, and nothing stored: both are conflicts.
        const alt = file([
            { text: 'Indents with tabs.', kind: 'preference', scope: 'user', source: 'cursor', source_ref: STYLE },
            { text: 'Indents with four spaces.', kind: 'preference', scope: 'user', source: 'cursor', source_ref: STYLE },
        ]);
        const pre = await request(h.base, 'POST', '/api/v1/memory/import:preview', { tok: userToken(A), body: alt });
        assert.deepStrictEqual(pre.body.counts, { new: 0, same: 0, conflict: 2, skip: 0 }, pre.text);
        assert.deepStrictEqual(pre.body.items.map((i) => i.alternatives), [[1], [0]]);
        assert.strictEqual(pre.body.items[0].existing, null);
        const imp = await request(h.base, 'POST', '/api/v1/memory/import', { tok: userToken(A), body: reviewed(alt, pre, [0, 1]) });
        assert.deepStrictEqual([imp.status, imp.body.created, imp.body.conflicts], [200, 2, 2], imp.text);
        let rows = await rowsOf(h);
        assert.ok(rows.every((r) => r.status === 'conflict'), 'neither alternative reaches an agent');
        const [tabs, spaces] = (await request(h.base, 'GET', '/api/v1/memory/items', { tok: userToken(A) })).body.items
            .sort((a, b) => (a.text < b.text ? 1 : -1));
        const s1 = await request(h.base, 'POST', `/api/v1/memory/items/${tabs.id}/settle`, { tok: userToken(A), body: { keep: spaces.id } });
        assert.strictEqual(s1.status, 200, s1.text);
        rows = await rowsOf(h);
        assert.deepStrictEqual(rows.map((r) => r.status).sort(), ['active', 'archived']);

        // Multiway: the store holds one text, the file offers two others for the same file and heading.
        await h.db.prepare('DELETE FROM memory_items WHERE owner = ?').run(OWNER);
        const seeded = await request(h.base, 'POST', '/api/v1/memory/items:batch', { tok: userToken(A), body: { items: [
            { text: 'Prefers short answers.', kind: 'preference', source: 'claude-code', source_ref: STYLE },
        ] } });
        const oldId = seeded.body.items[0].id;
        const multi = file([
            { text: 'Prefers long, detailed answers.', kind: 'preference', scope: 'user', source: 'claude-code', source_ref: STYLE },
            { text: 'Prefers answers in bullet points.', kind: 'preference', scope: 'user', source: 'claude-code', source_ref: STYLE },
        ]);
        const pre2 = await request(h.base, 'POST', '/api/v1/memory/import:preview', { tok: userToken(A), body: multi });
        assert.deepStrictEqual(pre2.body.items.map((i) => [i.change, i.existing.id, i.alternatives]), [['conflict', oldId, [1]], ['conflict', oldId, [0]]]);
        const imp2 = await request(h.base, 'POST', '/api/v1/memory/import', { tok: userToken(A), body: reviewed(multi, pre2, [0, 1]) });
        assert.deepStrictEqual([imp2.status, imp2.body.conflicts], [200, 2], imp2.text);
        rows = await rowsOf(h);
        assert.strictEqual(rows.length, 3);
        assert.ok(rows.every((r) => r.status === 'conflict'), 'all three are one conflict');
        const newIds = rows.map((r) => r.id).filter((id) => id !== oldId);
        const s2 = await request(h.base, 'POST', `/api/v1/memory/items/${newIds[0]}/settle`, { tok: userToken(A), body: { keep: oldId } });
        assert.strictEqual(s2.status, 200, s2.text);
        assert.deepStrictEqual(s2.body.archived_ids.slice().sort(), newIds.slice().sort());
        rows = await rowsOf(h);
        assert.ok(!rows.some((r) => r.status === 'conflict'), `no note is left marked against a settled one: ${JSON.stringify(rows)}`);
        assert.deepStrictEqual(rows.find((r) => r.id === oldId).status, 'active');
        assert.ok(rows.filter((r) => r.id !== oldId).every((r) => r.status === 'archived' && r.conflict_with === oldId));
    } finally { await h.stop(); }
});

t.test('a failure late in a large file writes nothing, and the same approval succeeds when it is sent again', async () => {
    const h = await getMain();
    try {
        const seeded = await request(h.base, 'POST', '/api/v1/memory/items:batch', { tok: userToken(A), body: { items: [
            { text: 'Prefers short answers.', kind: 'preference', source: 'claude-code', source_ref: STYLE },
        ] } });
        const oldId = seeded.body.items[0].id;
        await seedProfile(h, 'user');
        const bulk = Array.from({ length: 204 }, (_, n) => ({ text: `Bulk note number ${n}.`, kind: 'fact', scope: 'project:bulk', source: 'cursor' }));
        bulk[203].machine = 'refused-host';
        const doc = file([{ text: 'Prefers long, detailed answers.', kind: 'preference', scope: 'user', source: 'claude-code', source_ref: STYLE }, ...bulk]);
        const pre = await request(h.base, 'POST', '/api/v1/memory/import:preview', { tok: userToken(A), body: doc });
        assert.deepStrictEqual(pre.body.counts, { new: 204, same: 0, conflict: 1, skip: 0 }, pre.text);
        const body = reviewed(doc, pre, doc.items.map((_, i) => i));
        // The store refuses the last item (past the first 200), the way a storage error would. On PostgreSQL the
        // service role may not change the table, so the fixture is set up and taken down by the schema's owner.
        const { directUrl, schema } = h.testdb;
        const owner = directUrl ? createDb({ url: directUrl, service: 'memory-review-fault-fixture', max: 1 }) : h.db;
        const table = schema ? `${schema}.memory_items` : 'memory_items';
        let failed;
        try {
            await owner.query(`ALTER TABLE ${table} ADD CONSTRAINT memory_review_test_refuse CHECK (machine IS DISTINCT FROM 'refused-host') NOT VALID`);
            try {
                failed = await request(h.base, 'POST', '/api/v1/memory/import', { tok: userToken(A), body });
            } finally {
                await owner.query(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS memory_review_test_refuse`);
            }
        } finally { if (owner !== h.db) await owner.close(); }
        assert.ok(failed.status >= 500, failed.text);
        const after = await rowsOf(h);
        assert.deepStrictEqual(after.map((r) => [r.id, r.status, r.conflict_with]), [[oldId, 'active', null]], 'nothing of the failed import was written or marked');
        assert.deepStrictEqual(await profileScopes(h), ['user'], 'the failed import changed nothing, so the profile stands');
        // The same approval, sent again, is still the store's current revision and goes through whole.
        const retry = await request(h.base, 'POST', '/api/v1/memory/import', { tok: userToken(A), body });
        assert.deepStrictEqual([retry.status, retry.body.created, retry.body.conflicts], [200, 205, 1], retry.text);
        const rows = await rowsOf(h);
        assert.strictEqual(rows.length, 206);
        assert.strictEqual(rows.find((r) => r.id === oldId).status, 'conflict');
        assert.deepStrictEqual(await profileScopes(h), []);
    } finally { await h.stop(); }
});

t.test('export and delete by source follow who said what, and every scope that changed drops its profile', async () => {
    const h = await getMain();
    try {
        // One text said by two sources is one note with both.
        await request(h.base, 'POST', '/api/v1/memory/items:batch', { tok: userToken(A), body: { items: [
            { text: 'Prefers short answers.', kind: 'preference', source: 'claude-code' },
            { text: 'Prefers short answers.', kind: 'preference', source: 'cursor' },
            { text: 'A cursor only rule.', kind: 'project_rule', source: 'cursor', scope: 'project:openvibe' },
            { text: 'Runs tests first.', kind: 'procedure', source: 'claude-code', scope: 'project:openvibe' },
            { text: 'Always runs the tests before a push.', kind: 'procedure', source: 'cursor', scope: 'project:openvibe' },
            { text: 'Keeps commits small.', kind: 'procedure', source: 'claude-code', scope: 'project:site' },
            { text: 'Small commits, always.', kind: 'procedure', source: 'cursor', scope: 'project:site' },
        ] } });
        const all = await request(h.base, 'GET', '/api/v1/memory/items', { tok: userToken(A) });
        const idOf = (text) => all.body.items.find((i) => i.text === text).id;
        assert.deepStrictEqual(all.body.items.find((i) => i.text === 'Prefers short answers.').sources, ['claude-code', 'cursor']);
        // Two notes that said the same thing were merged (as the store's own merge leaves them): the cursor note is
        // archived inside the claude-code one, which lists both sources but holds only its own words.
        const merge = async (winner, loser, union, own) => {
            await h.db.prepare('UPDATE memory_items SET source = ?, source_own = ? WHERE owner = ? AND id = ?').run(union, own, OWNER, winner);
            await h.db.prepare("UPDATE memory_items SET status = 'archived', merged_into = ? WHERE owner = ? AND id = ?").run(winner, OWNER, loser);
        };
        await merge(idOf('Runs tests first.'), idOf('Always runs the tests before a push.'), 'claude-code,cursor', 'claude-code');
        await merge(idOf('Keeps commits small.'), idOf('Small commits, always.'), 'claude-code,cursor', 'claude-code');

        const byCursor = await request(h.base, 'GET', '/api/v1/memory/export?source=cursor', { tok: userToken(A) });
        assert.strictEqual(byCursor.status, 200, byCursor.text);
        assert.deepStrictEqual(byCursor.body.items.map((i) => [i.text, i.source]).sort(), [
            ['A cursor only rule.', 'cursor'],
            ['Always runs the tests before a push.', 'cursor'],
            ['Prefers short answers.', 'cursor'],
            ['Small commits, always.', 'cursor'],
        ], 'every item is cursor’s own words, written under cursor');
        const byClaude = await request(h.base, 'GET', '/api/v1/memory/export?source=claude-code&scope=project:openvibe', { tok: userToken(A) });
        assert.deepStrictEqual(byClaude.body.items.map((i) => [i.text, i.source]), [['Runs tests first.', 'claude-code']]);

        // The same words from a third source, on a merged note, count among its own: deleting claude-code keeps it.
        await request(h.base, 'POST', '/api/v1/memory/items:batch', { tok: userToken(A), body: { items: [
            { text: 'Keeps commits small.', kind: 'procedure', source: 'link', scope: 'project:site' },
        ] } });
        for (const scope of ['user', 'project:openvibe', 'project:site']) await seedProfile(h, scope);

        // claude-code goes from one project: its only note there is deleted and the cursor note it swallowed is back.
        const one = await request(h.base, 'DELETE', '/api/v1/memory/items?source=claude-code&scope=project:openvibe', { tok: userToken(A) });
        assert.deepStrictEqual([one.status, one.body.deleted, one.body.unlinked, one.body.restored], [200, 1, 0, 1], one.text);
        let rows = await rowsOf(h);
        const back = rows.find((r) => r.id === idOf('Always runs the tests before a push.'));
        assert.deepStrictEqual([back.status, back.merged_into, back.source], ['active', null, 'cursor']);
        assert.deepStrictEqual(await profileScopes(h), ['project:site', 'user'], 'only the scope that changed dropped its profile');

        // claude-code goes everywhere else: notes another source also holds in its own words stay, without it.
        const rest = await request(h.base, 'DELETE', '/api/v1/memory/items?source=claude-code', { tok: userToken(A) });
        assert.deepStrictEqual([rest.status, rest.body.deleted, rest.body.unlinked, rest.body.restored], [200, 0, 2, 0], rest.text);
        rows = await rowsOf(h);
        assert.strictEqual(rows.find((r) => r.id === idOf('Prefers short answers.')).source, 'cursor');
        const site = rows.find((r) => r.id === idOf('Keeps commits small.'));
        assert.deepStrictEqual([site.source, site.source_own], ['cursor,link', 'link']);
        assert.deepStrictEqual(await profileScopes(h), [], 'every scope that changed dropped its profile');

        // cursor goes: what only cursor said is deleted, and nothing another source holds.
        const cursor = await request(h.base, 'DELETE', '/api/v1/memory/items?source=cursor', { tok: userToken(A) });
        assert.deepStrictEqual([cursor.status, cursor.body.deleted, cursor.body.unlinked], [200, 4, 1], cursor.text);
        const left = (await request(h.base, 'GET', '/api/v1/memory/items', { tok: userToken(A) })).body.items;
        assert.deepStrictEqual(left.map((i) => [i.text, i.source]), [['Keeps commits small.', 'link']]);
    } finally { await h.stop(); }
});

/* ── revision-provenance-conflict-retry-cache-matrix (the review of 196fc9c) ───────────────────────────────────── */

const itemsOf = async (h) => (await request(h.base, 'GET', '/api/v1/memory/items', { tok: userToken(A) })).body.items;
const rowOf = async (h, id) => await h.db.prepare('SELECT id, scope, source, source_own, status, conflict_with, merged_into FROM memory_items WHERE owner = ? AND id = ?').get(OWNER, id);
const CURSOR_PLACE = { path: '.cursorrules', heading: 'Answers' };

t.test('matrix: the approval is bound to the complete preview the person saw, and review fields cannot be half sent', async () => {
    const h = await getMain();
    try {
        const seeded = await request(h.base, 'POST', '/api/v1/memory/items:batch', { tok: userToken(A), body: { items: [
            { text: 'Prefers short answers.', kind: 'preference', source: 'claude-code', source_ref: STYLE },
        ] } });
        const oldId = seeded.body.items[0].id;
        const doc = file([
            { text: 'Prefers long, detailed answers.', kind: 'preference', scope: 'user', source: 'claude-code', source_ref: STYLE },
            { text: 'Likes tabs over spaces.', kind: 'preference', scope: 'user', source: 'cursor' },
        ]);
        const pre = await request(h.base, 'POST', '/api/v1/memory/import:preview', { tok: userToken(A), body: doc });
        assert.deepStrictEqual(pre.body.items[0].stored.map((s) => [s.id, s.kind]), [[oldId, 'preference']], pre.text);
        // The kind of a stored note is shown in the preview: changing it moves the revision the approval names.
        const edited = await request(h.base, 'PATCH', `/api/v1/memory/items/${oldId}`, { tok: userToken(A), body: { kind: 'fact' } });
        assert.strictEqual(edited.status, 200, edited.text);
        const before = await rowsOf(h);
        const stale = await request(h.base, 'POST', '/api/v1/memory/import', { tok: userToken(A), body: reviewed(doc, pre, [0, 1]) });
        assert.deepStrictEqual([stale.status, stale.body.code], [409, 'memory.store_changed'], stale.text);
        // file_hash and store_revision without keep are a reviewed import with nothing ticked as approved: refused,
        // never the whole file written unreviewed.
        const again = await request(h.base, 'POST', '/api/v1/memory/import:preview', { tok: userToken(A), body: doc });
        const noKeep = await request(h.base, 'POST', '/api/v1/memory/import', { tok: userToken(A), body: { ...doc, file_hash: again.body.file_hash, store_revision: again.body.store_revision } });
        assert.deepStrictEqual([noKeep.status, noKeep.body.code], [422, 'input.invalid'], noKeep.text);
        const revisionOnly = await request(h.base, 'POST', '/api/v1/memory/import', { tok: userToken(A), body: { ...doc, store_revision: again.body.store_revision } });
        assert.deepStrictEqual([revisionOnly.status, revisionOnly.body.code], [409, 'memory.file_changed'], revisionOnly.text);
        assert.deepStrictEqual(await rowsOf(h), before, 'nothing was written');

        // Complete: a store larger than any row cap is still compared whole. Ten thousand newer notes in the same
        // scope do not hide the stored note the file disagrees with.
        await h.db.prepare(`INSERT INTO memory_items (id, owner, scope, kind, text_enc, text_mac, source, status, confidence, seen_at, created_at, updated_at)
            SELECT 'mem_fill' || g, ?, 'user', 'fact', 'm1:x:x:x', md5(g::text), 'filler', 'active', 1, '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z'
            FROM generate_series(1, 10000) g`).run(OWNER);
        const big = await request(h.base, 'POST', '/api/v1/memory/import:preview', { tok: userToken(A), body: doc });
        assert.strictEqual(big.status, 200, big.text);
        assert.deepStrictEqual([big.body.items[0].change, big.body.items[0].existing && big.body.items[0].existing.id], ['conflict', oldId], 'the stored note is found past ten thousand newer ones');
    } finally { await h.stop(); }
});

t.test('matrix: the same text from two places keeps both places, so export and a later file follow who said it where', async () => {
    const h = await getMain();
    try {
        const first = await request(h.base, 'POST', '/api/v1/memory/items:batch', { tok: userToken(A), body: { items: [
            { text: 'Prefers short answers.', kind: 'preference', source: 'claude-code', source_ref: STYLE },
        ] } });
        const anchorId = first.body.items[0].id;
        const second = await request(h.base, 'POST', '/api/v1/memory/items:batch', { tok: userToken(A), body: { items: [
            { text: 'Prefers short answers.', kind: 'preference', source: 'cursor', source_ref: CURSOR_PLACE },
        ] } });
        assert.deepStrictEqual([second.body.created, second.body.deduped, second.body.items[0].id], [0, 1, anchorId], second.text);
        const visible = (await itemsOf(h)).filter((i) => i.status === 'active');
        assert.deepStrictEqual(visible.map((i) => [i.id, i.sources]), [[anchorId, ['claude-code', 'cursor']]], 'an agent still sees one note');

        const byCursor = await request(h.base, 'GET', '/api/v1/memory/export?source=cursor', { tok: userToken(A) });
        assert.deepStrictEqual(byCursor.body.items.map((i) => [i.text, i.source, i.source_ref]), [['Prefers short answers.', 'cursor', CURSOR_PLACE]],
            'cursor’s words are exported at cursor’s own place, never at claude-code’s');
        const byClaude = await request(h.base, 'GET', '/api/v1/memory/export?source=claude-code', { tok: userToken(A) });
        assert.deepStrictEqual(byClaude.body.items.map((i) => [i.source, i.source_ref]), [['claude-code', STYLE]]);

        // The same place sent again is found by a targeted lookup: no new row.
        const count = (await rowsOf(h)).length;
        const repeat = await request(h.base, 'POST', '/api/v1/memory/items:batch', { tok: userToken(A), body: { items: [
            { text: 'Prefers short answers.', kind: 'preference', source: 'cursor', source_ref: CURSOR_PLACE },
        ] } });
        assert.deepStrictEqual([repeat.body.created, repeat.body.deduped, (await rowsOf(h)).length], [0, 1, count], repeat.text);

        // A later file from cursor's place that says something else is a conflict with the note that holds it, and
        // the same text at claude-code's place under cursor's name is not (cursor never said anything there).
        const update = file([
            { text: 'Prefers long, detailed answers.', kind: 'preference', scope: 'user', source: 'cursor', source_ref: CURSOR_PLACE },
            { text: 'Answers in French.', kind: 'preference', scope: 'user', source: 'cursor', source_ref: STYLE },
        ]);
        const pre = await request(h.base, 'POST', '/api/v1/memory/import:preview', { tok: userToken(A), body: update });
        assert.deepStrictEqual(pre.body.items.map((i) => [i.change, i.existing ? i.existing.id : null]), [['conflict', anchorId], ['new', null]], pre.text);
        const imp = await request(h.base, 'POST', '/api/v1/memory/import', { tok: userToken(A), body: reviewed(update, pre, [0, 1]) });
        assert.deepStrictEqual([imp.status, imp.body.created, imp.body.conflicts], [200, 2, 1], imp.text);
        assert.strictEqual((await rowOf(h, anchorId)).status, 'conflict');

        // Naming a merged note's own source moves it: the source it had before no longer exports it.
        await h.db.prepare('DELETE FROM memory_items WHERE owner = ?').run(OWNER);
        const made = await request(h.base, 'POST', '/api/v1/memory/items:batch', { tok: userToken(A), body: { items: [
            { text: 'Keeps commits small.', kind: 'procedure', source: 'claude-code' },
            { text: 'Small commits, always.', kind: 'procedure', source: 'cursor' },
        ] } });
        const [winner, loser] = made.body.items.map((i) => i.id);
        await h.db.prepare("UPDATE memory_items SET source = 'claude-code,cursor', source_own = 'claude-code' WHERE owner = ? AND id = ?").run(OWNER, winner);
        await h.db.prepare("UPDATE memory_items SET status = 'archived', merged_into = ? WHERE owner = ? AND id = ?").run(winner, OWNER, loser);
        const renamed = await request(h.base, 'PATCH', `/api/v1/memory/items/${winner}`, { tok: userToken(A), body: { source: 'person' } });
        assert.deepStrictEqual(renamed.body.item.sources, ['person', 'cursor'], renamed.text);
        const oldSource = await request(h.base, 'GET', '/api/v1/memory/export?source=claude-code', { tok: userToken(A) });
        assert.deepStrictEqual(oldSource.body.items, [], 'claude-code is no longer named as the source of the person’s note');
        const nowSource = await request(h.base, 'GET', '/api/v1/memory/export?source=person', { tok: userToken(A) });
        assert.deepStrictEqual(nowSource.body.items.map((i) => i.text), ['Keeps commits small.']);
    } finally { await h.stop(); }
});

/** A conflict of the alternatives `texts` (cursor at STYLE), imported through a reviewed import; their ids by text. */
async function importAlternatives(h, texts) {
    const doc = file(texts.map((text) => ({ text, kind: 'preference', scope: 'user', source: 'cursor', source_ref: STYLE })));
    const pre = await request(h.base, 'POST', '/api/v1/memory/import:preview', { tok: userToken(A), body: doc });
    const imp = await request(h.base, 'POST', '/api/v1/memory/import', { tok: userToken(A), body: reviewed(doc, pre, texts.map((_, i) => i)) });
    assert.strictEqual(imp.status, 200, imp.text);
    const all = await itemsOf(h);
    return texts.map((text) => all.find((i) => i.text === text).id);
}

t.test('matrix: a stale settle or a removal changes only the current conflict, and its survivors can still be settled', async () => {
    const h = await getMain();
    try {
        const [x, y] = await importAlternatives(h, ['Indents with tabs.', 'Indents with four spaces.']);
        const s1 = await request(h.base, 'POST', `/api/v1/memory/items/${x}/settle`, { tok: userToken(A), body: { keep: y } });
        assert.strictEqual(s1.status, 200, s1.text);
        // y is now in a new conflict with w (a later file from the same place).
        const [w] = await importAlternatives(h, ['Indents with two spaces.']);
        assert.deepStrictEqual([(await rowOf(h, y)).status, (await rowOf(h, w)).status], ['conflict', 'conflict']);
        // The first settle sent again is that settle's receipt, and it does not touch the new conflict.
        const replay = await request(h.base, 'POST', `/api/v1/memory/items/${x}/settle`, { tok: userToken(A), body: { keep: y } });
        assert.deepStrictEqual([replay.status, replay.body.replayed, replay.body.archived_ids], [200, true, [x]], replay.text);
        // A settle against a conflict x is no longer part of is refused.
        const stale = await request(h.base, 'POST', `/api/v1/memory/items/${x}/settle`, { tok: userToken(A), body: { keep: w } });
        assert.deepStrictEqual([stale.status, stale.body.code], [409, 'memory.not_conflict'], stale.text);
        assert.deepStrictEqual([(await rowOf(h, x)).status, (await rowOf(h, y)).status, (await rowOf(h, w)).status], ['archived', 'conflict', 'conflict'],
            'the remaining conflict is untouched');

        // A removal: the centre of a conflict of three is deleted; the two left are still one conflict.
        await h.db.prepare('DELETE FROM memory_items WHERE owner = ?').run(OWNER);
        const seeded = await request(h.base, 'POST', '/api/v1/memory/items:batch', { tok: userToken(A), body: { items: [
            { text: 'Prefers short answers.', kind: 'preference', source: 'cursor', source_ref: STYLE },
        ] } });
        const centre = seeded.body.items[0].id;
        const [f1, f2] = await importAlternatives(h, ['Prefers long answers.', 'Prefers answers in bullet points.']);
        assert.ok((await rowsOf(h)).every((r) => r.status === 'conflict'));
        await seedProfile(h, 'user');
        const del = await request(h.base, 'DELETE', `/api/v1/memory/items/${centre}`, { tok: userToken(A) });
        assert.strictEqual(del.status, 200, del.text);
        assert.deepStrictEqual((await rowsOf(h)).map((r) => r.status), ['conflict', 'conflict'], 'neither survivor reaches an agent');
        assert.deepStrictEqual(await profileScopes(h), []);
        const s2 = await request(h.base, 'POST', `/api/v1/memory/items/${f1}/settle`, { tok: userToken(A), body: { keep: f2 } });
        assert.strictEqual(s2.status, 200, s2.text);
        assert.deepStrictEqual([(await rowOf(h, f1)).status, (await rowOf(h, f2)).status], ['archived', 'active']);

        // A pair whose other side is deleted (here by source) leaves one note that waits for the person.
        await h.db.prepare('DELETE FROM memory_items WHERE owner = ?').run(OWNER);
        await request(h.base, 'POST', '/api/v1/memory/items:batch', { tok: userToken(A), body: { items: [
            { text: 'Deploys on Fridays.', kind: 'procedure', source: 'claude-code', source_ref: STYLE },
        ] } });
        const pairDoc = file([{ text: 'Never deploys on Fridays.', kind: 'procedure', scope: 'user', source: 'claude-code', source_ref: STYLE }]);
        const pairPre = await request(h.base, 'POST', '/api/v1/memory/import:preview', { tok: userToken(A), body: pairDoc });
        const pairImp = await request(h.base, 'POST', '/api/v1/memory/import', { tok: userToken(A), body: reviewed(pairDoc, pairPre, [0]) });
        assert.strictEqual(pairImp.body.conflicts, 1, pairImp.text);
        const survivor = (await itemsOf(h)).find((i) => i.text === 'Never deploys on Fridays.').id;
        await h.db.prepare("UPDATE memory_items SET source = 'link' WHERE owner = ? AND id = ?").run(OWNER, survivor);
        const bySource = await request(h.base, 'DELETE', '/api/v1/memory/items?source=claude-code', { tok: userToken(A) });
        assert.deepStrictEqual([bySource.status, bySource.body.deleted], [200, 1], bySource.text);
        const left = await rowOf(h, survivor);
        assert.deepStrictEqual([left.status, left.conflict_with], ['suggested', null], 'no note is left marked against a deleted one');

        // A delete that names one scope does not bring a note back in another scope.
        await h.db.prepare('DELETE FROM memory_items WHERE owner = ?').run(OWNER);
        const pair = await request(h.base, 'POST', '/api/v1/memory/items:batch', { tok: userToken(A), body: { items: [
            { text: 'Runs tests first.', kind: 'procedure', source: 'claude-code', scope: 'project:a' },
            { text: 'Always runs the tests before a push.', kind: 'procedure', source: 'cursor', scope: 'project:a' },
        ] } });
        const [win, kid] = pair.body.items.map((i) => i.id);
        await h.db.prepare("UPDATE memory_items SET source = 'claude-code,cursor', source_own = 'claude-code' WHERE owner = ? AND id = ?").run(OWNER, win);
        await h.db.prepare("UPDATE memory_items SET status = 'archived', merged_into = ? WHERE owner = ? AND id = ?").run(win, OWNER, kid);
        const moved = await request(h.base, 'PATCH', `/api/v1/memory/items/${win}`, { tok: userToken(A), body: { scope: 'project:b' } });
        assert.strictEqual(moved.status, 200, moved.text);
        const scoped = await request(h.base, 'DELETE', '/api/v1/memory/items?scope=project:b', { tok: userToken(A) });
        assert.deepStrictEqual([scoped.status, scoped.body.deleted, scoped.body.restored], [200, 1, 0], scoped.text);
        assert.strictEqual((await rowOf(h, kid)).status, 'archived', 'project:a is not changed by a delete of project:b');
    } finally { await h.stop(); }
});

t.test('matrix: a committed write keeps its receipt when a read after the commit fails, and a retry gets it back', async () => {
    const h = await getMain();
    const prepare = h.db.prepare;
    let failOutside = false;
    // A read of the store outside a transaction fails while this is on: the reads after a commit, never the write.
    h.db.prepare = (text) => {
        const stmt = prepare.call(h.db, text);
        const guard = (fn) => (...a) => {
            if (failOutside && !h.db.inTransaction() && /^\s*SELECT/i.test(text) && /memory_items/.test(text)) return Promise.reject(new Error('read failed'));
            return fn(...a);
        };
        return { ...stmt, get: guard(stmt.get.bind(stmt)), all: guard(stmt.all.bind(stmt)), run: stmt.run.bind(stmt) };
    };
    try {
        const doc = file([
            { text: 'Prefers short answers.', kind: 'preference', scope: 'user', source: 'cursor', source_ref: CURSOR_PLACE },
            { text: 'Likes tabs over spaces.', kind: 'preference', scope: 'user', source: 'cursor' },
        ]);
        const pre = await request(h.base, 'POST', '/api/v1/memory/import:preview', { tok: userToken(A), body: doc });
        const body = reviewed(doc, pre, [0, 1]);
        failOutside = true;
        let first;
        try { first = await request(h.base, 'POST', '/api/v1/memory/import', { tok: userToken(A), body }); } finally { failOutside = false; }
        assert.deepStrictEqual([first.status, first.body.created], [200, 2], first.text);
        const rows = await rowsOf(h);
        assert.strictEqual(rows.length, 2);
        // The same approval sent again (the answer never arrived) is its receipt, and nothing is written twice.
        const retry = await request(h.base, 'POST', '/api/v1/memory/import', { tok: userToken(A), body });
        assert.deepStrictEqual([retry.status, retry.body.replayed, retry.body.created, retry.body.left], [200, true, 2, 0], retry.text);
        assert.deepStrictEqual(await rowsOf(h), rows);

        // A batch whose views cannot be read again after the commit still answers with what it wrote.
        failOutside = true;
        let batch;
        try {
            batch = await request(h.base, 'POST', '/api/v1/memory/items:batch', { tok: userToken(A), body: { items: [{ text: 'Works in UTC+1.', kind: 'fact', source: 'person' }] } });
        } finally { failOutside = false; }
        assert.deepStrictEqual([batch.status, batch.body.created, batch.body.items[0].text], [200, 1, 'Works in UTC+1.'], batch.text);

        // A settle: the answer is built before the commit, and the same settle sent again is its receipt.
        const [x, y] = await importAlternatives(h, ['Indents with tabs.', 'Indents with four spaces.']);
        failOutside = true;
        let settled;
        try { settled = await request(h.base, 'POST', `/api/v1/memory/items/${x}/settle`, { tok: userToken(A), body: { keep: y } }); } finally { failOutside = false; }
        assert.deepStrictEqual([settled.status, settled.body.kept.id, settled.body.archived_ids], [200, y, [x]], settled.text);
        const again = await request(h.base, 'POST', `/api/v1/memory/items/${x}/settle`, { tok: userToken(A), body: { keep: y } });
        assert.deepStrictEqual([again.status, again.body.replayed, again.body.archived_ids], [200, true, [x]], again.text);

        // A store that is back where the approval saw it (the person deleted what it wrote) runs the approval again.
        await h.db.prepare('DELETE FROM memory_items WHERE owner = ?').run(OWNER);
        const rerun = await request(h.base, 'POST', '/api/v1/memory/import', { tok: userToken(A), body });
        assert.deepStrictEqual([rerun.status, rerun.body.replayed, rerun.body.created], [200, undefined, 2], rerun.text);
    } finally { h.db.prepare = prepare; await h.stop(); }
});

t.test('matrix: a profile build that started before a delete never puts the deleted note back into the cache', async () => {
    const h = await getMain();
    const execute = h.pool.execute;
    const resolveRoute = h.registry.resolveRoute;
    try {
        const made = await request(h.base, 'POST', '/api/v1/memory/items:batch', { tok: userToken(A), body: { items: [
            { text: 'Likes green tea.', kind: 'preference', source: 'person' },
            { text: 'Plans a move to Lisbon.', kind: 'fact', source: 'person' },
        ] } });
        const lisbon = made.body.items.find((i) => i.text === 'Plans a move to Lisbon.').id;
        let builds = 0;
        // The profile model answers with the notes it was given; during the first build the person deletes a note.
        h.registry.resolveRoute = async (key) => (key === 'default.chat' ? { key, version: 1, disabled: false, timeout_ms: 1000 } : await resolveRoute.call(h.registry, key));
        h.pool.execute = async (route, op, input, meta) => {
            if (op !== 'summarize') return await execute.call(h.pool, route, op, input, meta);
            builds++;
            if (builds === 1) {
                const del = await request(h.base, 'DELETE', `/api/v1/memory/items/${lisbon}`, { tok: userToken(A) });
                assert.strictEqual(del.status, 200, del.text);
            }
            const notes = input.messages[0].content.split('\n').filter((l) => l.startsWith('- ')).join('\n');
            return { result: { text: notes }, model: 'test-profile' };
        };
        const first = await request(h.base, 'GET', '/api/v1/memory/profile?scope=user', { tok: userToken(A) });
        assert.strictEqual(first.status, 200, first.text);
        assert.ok(!first.body.profile.text.includes('Lisbon'), `the answer holds no deleted note: ${first.body.profile.text}`);
        assert.ok(first.body.profile.text.includes('green tea'), first.body.profile.text);
        assert.strictEqual(builds, 2, 'the build that lost the race was done again from the notes as they are now');
        const cached = await request(h.base, 'GET', '/api/v1/memory/profile?scope=user', { tok: userToken(A) });
        assert.ok(!cached.body.profile.text.includes('Lisbon'), `the cache holds no deleted note: ${cached.body.profile.text}`);
        assert.strictEqual(builds, 2, 'the cached profile was served');
    } finally { h.pool.execute = execute; h.registry.resolveRoute = resolveRoute; await h.stop(); }
});

t.test('a note held from two places comes back active from its own export, and deleting it deletes its words', async () => {
    const h = await getMain();
    try {
        const batchOf = async (items) => await request(h.base, 'POST', '/api/v1/memory/items:batch', { tok: userToken(A), body: { items } });
        await batchOf([{ text: 'Prefers short answers.', kind: 'preference', source: 'claude-code', source_ref: STYLE }]);
        await batchOf([{ text: 'Prefers short answers.', kind: 'preference', source: 'cursor', source_ref: CURSOR_PLACE }]);
        // The export carries the note and the archived row that keeps cursor's own place. Imported into another
        // account, the note is active again and cursor's place is attached to it, as in the store it came from.
        const exp = await request(h.base, 'GET', '/api/v1/memory/export', { tok: userToken(A) });
        assert.deepStrictEqual(exp.body.items.map((i) => [i.source, i.status]), [['claude-code', 'active'], ['cursor', 'archived']], exp.text);
        const imp = await request(h.base, 'POST', '/api/v1/memory/import', { tok: userToken(B), body: exp.body });
        assert.strictEqual(imp.status, 200, imp.text);
        const theirs = (await request(h.base, 'GET', '/api/v1/memory/items', { tok: userToken(B) })).body.items;
        const active = theirs.filter((i) => i.status === 'active');
        assert.deepStrictEqual(active.map((i) => [i.text, i.sources]), [['Prefers short answers.', ['claude-code', 'cursor']]], JSON.stringify(theirs));
        const byCursor = await request(h.base, 'GET', '/api/v1/memory/export?source=cursor', { tok: userToken(B) });
        assert.deepStrictEqual(byCursor.body.items.map((i) => [i.source, i.source_ref]), [['cursor', CURSOR_PLACE]]);

        // Deleting the one note the person sees deletes every copy of its words: nothing is left to export.
        const second = await batchOf([{ text: 'My doctor is Dr Example.', kind: 'fact', source: 'cursor', source_ref: CURSOR_PLACE }]);
        await batchOf([{ text: 'My doctor is Dr Example.', kind: 'fact', source: 'claude-code', source_ref: STYLE }]);
        const id = second.body.items[0].id;
        const del = await request(h.base, 'DELETE', `/api/v1/memory/items/${id}`, { tok: userToken(A) });
        assert.deepStrictEqual([del.status, del.body.deleted], [200, 2], del.text);
        const left = await request(h.base, 'GET', '/api/v1/memory/export', { tok: userToken(A) });
        assert.ok(!left.body.items.some((i) => i.text === 'My doctor is Dr Example.'), left.text);
        assert.strictEqual((await request(h.base, 'GET', '/api/v1/memory/items', { tok: userToken(A) })).body.items.filter((i) => i.text === 'Prefers short answers.').length, 2,
            'a delete by id takes only that note and its own copies');
    } finally { await h.stop(); }
});

t.test('an approval is bound to the account that saw the preview', async () => {
    const h = await getMain();
    try {
        // A previews a file whose items are all new to both stores; the page switches to B before the approval is sent.
        const doc = file([{ text: 'A private note of A.', kind: 'fact', scope: 'user', source: 'person' }]);
        const pre = await request(h.base, 'POST', '/api/v1/memory/import:preview', { tok: userToken(A), body: doc });
        assert.strictEqual(pre.status, 200, pre.text);
        const asB = await request(h.base, 'POST', '/api/v1/memory/import', { tok: userToken(B), body: reviewed(doc, pre, [0]) });
        assert.deepStrictEqual([asB.status, asB.body.code], [409, 'memory.store_changed'], asB.text);
        assert.deepStrictEqual(await rowsOf(h, `user:${B}`), [], 'nothing was written to the other account');
        // A's own approval of the same preview still goes through.
        const asA = await request(h.base, 'POST', '/api/v1/memory/import', { tok: userToken(A), body: reviewed(doc, pre, [0]) });
        assert.deepStrictEqual([asA.status, asA.body.created], [200, 1], asA.text);
        // And after A's approval committed, B sending it again gets neither A's receipt nor a write.
        const again = await request(h.base, 'POST', '/api/v1/memory/import', { tok: userToken(B), body: reviewed(doc, pre, [0]) });
        assert.deepStrictEqual([again.status, again.body.code], [409, 'memory.store_changed'], again.text);
        assert.deepStrictEqual(await rowsOf(h, `user:${B}`), []);
    } finally { await h.stop(); }
});

t.test('a receipt answers for seven days only, and the job removes it after that', async () => {
    const h = await getMain();
    try {
        await request(h.base, 'POST', '/api/v1/memory/items:batch', { tok: userToken(A), body: { items: [
            { text: 'Prefers short answers.', kind: 'preference', source: 'claude-code', source_ref: STYLE }] } });
        const doc = file([{ text: 'Prefers long answers.', kind: 'preference', scope: 'user', source: 'claude-code', source_ref: STYLE }]);
        const pre = await request(h.base, 'POST', '/api/v1/memory/import:preview', { tok: userToken(A), body: doc });
        const imp = await request(h.base, 'POST', '/api/v1/memory/import', { tok: userToken(A), body: reviewed(doc, pre, [0]) });
        assert.deepStrictEqual([imp.status, imp.body.conflicts], [200, 1], imp.text);
        const [x, y] = await rowsOf(h);
        const settled = await request(h.base, 'POST', `/api/v1/memory/items/${x.id}/settle`, { tok: userToken(A), body: { keep: y.id } });
        assert.strictEqual(settled.status, 200, settled.text);
        // Within the seven days the same requests get their receipts back.
        const replay = await request(h.base, 'POST', `/api/v1/memory/items/${x.id}/settle`, { tok: userToken(A), body: { keep: y.id } });
        assert.deepStrictEqual([replay.status, replay.body.replayed], [200, true], replay.text);
        // Eight days later they are gone: the same requests are refused, as against any store that moved.
        const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
        await h.db.prepare('UPDATE memory_receipts SET created_at = ? WHERE owner = ?').run(eightDaysAgo, OWNER);
        const lateSettle = await request(h.base, 'POST', `/api/v1/memory/items/${x.id}/settle`, { tok: userToken(A), body: { keep: y.id } });
        assert.deepStrictEqual([lateSettle.status, lateSettle.body.code], [409, 'memory.not_conflict'], lateSettle.text);
        const lateImport = await request(h.base, 'POST', '/api/v1/memory/import', { tok: userToken(A), body: reviewed(doc, pre, [0]) });
        assert.deepStrictEqual([lateImport.status, lateImport.body.code], [409, 'memory.store_changed'], lateImport.text);
        // The person writes nothing more; the store's job still removes the old receipts. (The booted service has the
        // loop off in test mode, so the same job is run once over the same store.)
        const jobs = createMemoryJobs({ memory: h.memory, config: { memoryJobs: { enabled: true } }, log: { warn() {}, info() {} } });
        const run = await jobs.runOnce();
        assert.strictEqual(run.error, null, JSON.stringify(run));
        assert.strictEqual(run.receipts, 2, JSON.stringify(run));
        assert.deepStrictEqual(await h.db.prepare('SELECT id FROM memory_receipts WHERE owner = ?').all(OWNER), []);
    } finally { await h.stop(); }
});

t.test('a delete by source brings back a note merged into a deleted one whose winner was moved to another scope', async () => {
    const h = await getMain();
    try {
        const seeded = await request(h.base, 'POST', '/api/v1/memory/items:batch', { tok: userToken(A), body: { items: [
            { text: 'Deploys go out on Tuesdays.', kind: 'fact', source: 'claude-code' },
            { text: 'Deploys happen on Tuesday.', kind: 'fact', source: 'cursor' }] } });
        assert.strictEqual(seeded.status, 200, seeded.text);
        const [winner, kid] = seeded.body.items;
        // The two said the same thing and were merged (as the job leaves a merge); then the person moved the note.
        await h.db.prepare("UPDATE memory_items SET source = 'claude-code,cursor', source_own = 'claude-code' WHERE owner = ? AND id = ?").run(OWNER, winner.id);
        await h.db.prepare("UPDATE memory_items SET status = 'archived', merged_into = ? WHERE owner = ? AND id = ?").run(winner.id, OWNER, kid.id);
        const moved = await request(h.base, 'PATCH', `/api/v1/memory/items/${winner.id}`, { tok: userToken(A), body: { scope: 'project:site' } });
        assert.strictEqual(moved.status, 200, moved.text);
        const del = await request(h.base, 'DELETE', '/api/v1/memory/items?source=claude-code', { tok: userToken(A) });
        assert.deepStrictEqual([del.status, del.body.deleted, del.body.restored], [200, 1, 1], del.text);
        const rows = await rowsOf(h);
        assert.deepStrictEqual(rows.map((r) => [r.id, r.scope, r.source, r.status, r.merged_into]), [[kid.id, 'user', 'cursor', 'active', null]],
            "cursor's own words come back instead of staying archived behind a note that is gone");
    } finally { await h.stop(); }
});

t.run();
