'use strict';
const assert = require('node:assert/strict');
const { boot, request, token, ALL } = require('./helpers');
const { AiError } = require('../server/util');
(async () => {
    let h, attempts = 0;
    const pauses = [], ids = new Set();
    try {
        h = await boot({ clock: { now: () => Date.now(), sleep: async (ms) => {
            pauses.push(ms);
            const rows = await h.db.prepare("SELECT id, status, finished_at FROM runs WHERE workflow_key = 'blog.draft_post'").all();
            assert.equal(rows.length, 1, 'a pause does not admit another run');
            assert.equal(rows[0].status, 'running');
            assert.equal(rows[0].finished_at, null, 'resting is not a terminal failure');
            ids.add(rows[0].id);
        } } });
        const execute = h.engine.execute;
        h.engine.execute = async (...args) => {
            if (++attempts <= 2) throw new AiError(503, 'ai.resting', 'AI is resting for a moment');
            return execute(...args);
        };
        const tok = token('blog', ALL);
        const body = { workflow: 'blog.draft_post', input: { topic: 'Why we self-host', sources: [{ source_type: 'news.article', source_id: 'a1', title: 'A source', url: 'https://example.org/a', content: 'We added a new server.', published_at: '2026-09-20' }] }, idempotency_key: 'blog:auto:test:2026-12-27' };
        const started = await request(h.base, 'POST', '/api/v1/runs?wait=10000', { tok, body });
        assert.equal(started.status, 201, started.text);
        const run = started.body.run;
        const end = Date.now() + 30000;
        let current = run;
        while (['queued', 'running'].includes(current.status) && Date.now() < end) {
            await new Promise(resolve => setTimeout(resolve, 30));
            current = (await request(h.base, 'GET', `/api/v1/runs/${run.id}`, { tok })).body.run;
        }
        assert.equal(current.status, 'succeeded', JSON.stringify(current.error));
        assert.deepEqual(pauses, [60000, 120000]);
        assert.deepEqual([...ids], [run.id]);
        const replay = await request(h.base, 'POST', '/api/v1/runs', { tok, body });
        assert.equal(replay.body.run.id, run.id, 'Blog replay returns the same finished run');
        assert.equal((await h.db.prepare("SELECT COUNT(*) AS n FROM runs WHERE workflow_key = 'blog.draft_post'").get()).n, 1);
        console.log('A resting draft remains one running database row through growing pauses, succeeds and replays');
    } finally { if (h) await h.stop(); }
})().catch(err => { console.error(err); process.exitCode = 1; });
