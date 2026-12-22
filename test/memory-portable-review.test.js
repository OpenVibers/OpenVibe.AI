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
const { boot, request, suite, privateKey, ISSUER, trimProviders } = require('./helpers');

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
const file = (items) => ({ format: 'openvibe.memory-export@1', version: 1, exported_at: '2026-12-22T00:00:00.000Z', items });

t.test('a preview writes nothing and shows new, same, conflict and skip', async () => {
    const h = await boot({ env: { AI_MEMORY_KEY: KEY } });
    await trimProviders(h, ['shared', 'local', 'stub']);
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
    const h = await boot({ env: { AI_MEMORY_KEY: KEY } });
    await trimProviders(h, ['shared', 'local', 'stub']);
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

        const imp = await request(h.base, 'POST', '/api/v1/memory/import', { tok: userToken(A), body: { ...doc, keep: [0, 1], file_hash: pre.body.file_hash } });
        assert.strictEqual(imp.status, 200, imp.text);
        assert.deepStrictEqual([imp.body.created, imp.body.left, imp.body.conflicts], [2, 1, 1], imp.text);
        const items = (await request(h.base, 'GET', '/api/v1/memory/items', { tok: userToken(A) })).body.items;
        const texts = items.map((i) => i.text).sort();
        assert.deepStrictEqual(texts, ['Never rewrite history on main.', 'Prefers long, detailed answers.', 'Prefers short answers.'], 'the unticked item was not written');
        const fresh = items.find((i) => i.text === 'Prefers long, detailed answers.');
        const old = items.find((i) => i.id === oldId);
        assert.deepStrictEqual([fresh.status, fresh.conflict_with], ['conflict', oldId]);
        assert.deepStrictEqual([old.status, old.conflict_with], ['conflict', fresh.id]);
        const search = await request(h.base, 'GET', '/api/v1/memory/search?q=answers', { tok: userToken(A) });
        if (search.status === 200) assert.ok(!(search.body.items || []).some((i) => /answers/.test(i.text)), 'neither side of a conflict reaches a search');
        const settled = await request(h.base, 'POST', `/api/v1/memory/items/${fresh.id}/settle`, { tok: userToken(A), body: { keep: oldId } });
        assert.strictEqual(settled.status, 200, settled.text);
    } finally { await h.stop(); }
});

t.test('export and delete are precise by source and by project scope', async () => {
    const h = await boot({ env: { AI_MEMORY_KEY: KEY } });
    await trimProviders(h, ['shared', 'local', 'stub']);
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

t.run();
