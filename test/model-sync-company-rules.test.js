'use strict';
// ov-test: own-process
// Catalogue metadata and the owner notice only: all reads, writes and external operations are mocked.
const assert = require('node:assert/strict');
const catalog = require('../server/providers/catalog');
const { createModelSync } = require('../server/providers/model-sync');

(async () => {
    const originalSync = catalog.sync;
    const provider = { key: 'gemini', kind: 'gemini', auth_mode: 'none', metadata: {} };
    const rows = new Map(['gemma-3-27b-it', 'gemini-2.5-flash', 'gemma-4-10b', 'gemma-3-old'].map(model_key => [model_key, { model_key, metadata: {} }]));
    let next = { added: ['gemma-3-27b-it', 'gemini-2.5-flash', 'gemma-4-10b'], updated: ['gemma-3-old'], missing: [], skipped: [] };
    let id = 0;
    const status = [], notices = [], warnings = [];
    let refuse = false;
    const metadata = { read: async () => ({ entries: [], stale: true }) };
    const local = createModelSync({
        db: { prepare: () => ({ get: async () => ({ id: ++id }), run: async (...values) => status.push(values) }) },
        registry: { getProvider: async () => provider, getModel: async (_key, model) => rows.get(model) },
        metadata, routerMetadata: metadata, env: {}, fetchImpl: async () => { throw new Error('unexpected fetch'); },
        log: { warn: text => warnings.push(text) },
        ownerNotify: async notice => { notices.push(notice); if (refuse) throw new Error('notification refused'); return true; },
    });
    try {
        catalog.sync = async () => next;
        const first = await local.run('gemini');
        assert.deepEqual(first.added, next.added);
        assert.equal(notices.length, 1, 'one notice for the newly added model with unchecked company rules');
        assert.match(notices[0].message, /google\/gemma-3-27b-it/);
        assert.doesNotMatch(notices[0].message, /gemini-2\.5-flash|gemma-4-10b|gemma-3-old/);
        assert.equal(status[0][1], 3, 'sync receipt still says three added');
        next = { ...next, added: [], updated: next.added };
        await local.run('gemini');
        assert.equal(notices.length, 1, 'a repeat sync does not notify about already known models');
        next = { ...next, added: ['gemini-2.5-flash', 'gemma-4-10b'], updated: [] };
        await local.run('gemini');
        assert.equal(notices.length, 1, 'covered additions do not raise an alert');
        rows.set('gemma-3-another', { model_key: 'gemma-3-another', metadata: {} });
        next = { ...next, added: ['gemma-3-27b-it', 'gemma-3-another'] };
        refuse = true;
        const fourth = await local.run('gemini');
        assert.deepEqual(fourth.added, next.added, 'notification failure cannot fail a successful sync');
        assert.equal(notices.length, 2, 'one grouped notice, not one per model');
        assert.match(notices[1].message, /google\/gemma-3-27b-it/);
        assert.match(notices[1].message, /google\/gemma-3-another/);
        assert.ok(warnings.some(text => /company rules/i.test(text)), 'the local log retains a warning');
        assert.equal(status.length, 4, 'all four syncs retain their successful receipt');
        console.log('model-sync-company-rules: ok');
    } finally { catalog.sync = originalSync; await local.stop(); }
})().catch(err => { console.error(err); process.exitCode = 1; });
