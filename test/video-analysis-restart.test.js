// ov-test: own-process
'use strict';
// Recovery must commit the run, the page's waiting row and its notice together.
const assert = require('node:assert/strict');
const contracts = require('openvibe-contracts');
process.env.EVENTS_URL = 'http://127.0.0.1:9';
process.env.OV_OAUTH_CLIENT_SECRET = 'ai-secret-for-tests';
process.env.OV_NETWORK_INTERNAL_URL = 'http://127.0.0.1:9';
const { boot, suite, tmpDir } = require('./helpers');
const { createVideoAnalysisStore } = require('../server/video-analysis/store');
const { STEPS } = require('../server/video-analysis/schema');
const t = suite('video-analysis-restart');
const owner = { type: 'user', id: 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ' };
let h, store;

async function seed(n, status, workflow = 'video.analyze') {
    const id = 'run_01JAB2C3D4E5F6G7H8J9K0MNA' + n;
    await h.db.prepare("INSERT INTO runs (id, workflow_key, workflow_version, status, requester_type, requester_id, input, input_hash, created_at) VALUES (?, ?, 1, ?, 'service', 'exchange', '{}', 'x', ?)")
        .run(id, workflow, status === 'queued' ? 'queued' : 'running', new Date().toISOString());
    if (workflow !== 'video.analyze') return id;
    const row = await store.ensure({ runId: id, owner, depth: 'deep', input: { title: 'private test title' } });
    if (status === 'running') {
        const steps = store.stepsWith(row, { probe: { status: 'done' }, keyframes: { status: 'running' } }, STEPS);
        await store.patch(id, { status, steps, step: 'keyframes', progress: 0.2 });
    } else if (status !== 'queued') await store.patch(id, { status });
    return id;
}
const notices = async () => (await h.db.prepare('SELECT envelope FROM event_outbox').all())
    .map(r => typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope)
    .filter(e => e.event_type === 'ai.video_analysis.updated');

t.test('a restart fails waiting video analyses once and leaves terminal rows alone', async () => {
    h = await boot({ dir: tmpDir(), env: { AI_STUB_FALLBACK: 'true' } });
    store = createVideoAnalysisStore({ db: h.db });
    const running = await seed(1, 'running'), queued = await seed(2, 'queued');
    const done = await seed(3, 'succeeded'), cancelled = await seed(4, 'cancelled');
    await seed(5, 'running', 'ai.generate');
    assert.equal(await h.runs.recoverInterrupted(), 5);
    const analysis = await store.get(running);
    assert.equal(analysis.status, 'failed');
    assert.equal(analysis.error.code, 'run.interrupted');
    assert.ok(analysis.finished_at);
    assert.equal(analysis.steps[1].finished_at, analysis.finished_at);
    assert.deepEqual(analysis.steps.slice(0, 3).map(s => s.status), ['done', 'failed', 'pending']);
    assert.equal((await store.get(queued)).status, 'failed');
    assert.equal((await store.get(done)).status, 'succeeded');
    assert.equal((await store.get(cancelled)).status, 'cancelled');
    assert.equal(await h.runs.recoverInterrupted(), 0);
    const events = await notices();
    assert.deepEqual(events.map(e => e.payload.run_id).sort(), [running, queued]);
    for (const e of events) {
        const p = e.payload;
        assert.equal(p.video_analysis_id, p.run_id);
        assert.equal(p.status, 'failed');
        assert.equal(p.error.code, 'run.interrupted');
        assert.equal(p.step, p.run_id === running ? 'keyframes' : 'probe');
        assert.equal(p.progress, p.run_id === running ? 0.2 : 0);
        assert.deepEqual(p.requester, { type: 'service', id: 'exchange' });
        assert.deepEqual(p.on_behalf_of, owner);
        assert.ok(!JSON.stringify(e).includes('private test title'));
        const check = contracts.validate('ai.video_analysis.updated@1', p);
        assert.ok(check.valid, JSON.stringify(check.errors));
    }
});

t.test('an outbox failure rolls both rows back and the next boot retries once', async () => {
    const id = await seed(6, 'running');
    const box = require('../server/events').init(h.db);
    const enqueue = box.enqueue;
    box.enqueue = async function (tx, env, opts) {
        if (env.event_type === 'ai.video_analysis.updated') throw new Error('test outbox failure');
        return enqueue.call(this, tx, env, opts);
    };
    try { await assert.rejects(h.runs.recoverInterrupted(), /test outbox failure/); }
    finally { box.enqueue = enqueue; }
    assert.equal((await store.get(id)).status, 'running');
    assert.equal((await h.db.prepare('SELECT status FROM runs WHERE id = ?').get(id)).status, 'running');
    assert.equal(await h.runs.recoverInterrupted(), 1);
    assert.equal((await store.get(id)).status, 'failed');
    assert.equal((await notices()).filter(e => e.payload.run_id === id).length, 1);
});
t.test('stop', async () => { await h.stop(); });
t.run();
