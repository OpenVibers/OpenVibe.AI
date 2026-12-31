// ov-test: own-process
'use strict';
// A deep dive whose run a restart fails (runs.recoverInterrupted): no worker is left to write the dive's row, so the
// recovery ends it as failed (its running step failed, the run's error on it) and a design dive sends its
// ai.deep_dive.updated in the same transaction, so a service that follows those events hears it ended. A research
// dive ends too and sends none; a row its worker already ended keeps that end; a second recovery changes nothing;
// and an event that cannot be written rolls the run and the dive back together.
const assert = require('assert');
const contracts = require('openvibe-contracts');

process.env.EVENTS_URL = 'http://127.0.0.1:9';           // unreachable: rows stay in the outbox
process.env.OV_OAUTH_CLIENT_SECRET = 'ai-secret-for-tests';
process.env.OV_NETWORK_INTERNAL_URL = 'http://127.0.0.1:9';
const { boot, suite, tmpDir } = require('./helpers');

const t = suite('deep-dive-restart');
const USER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const id = (n) => `run_01JAB2C3D4E5F6G7H8J9K0MN${n}`;
const CHOOSING = id('A1'), QUEUED = id('A2'), RESEARCH = id('A3'), WRITTEN = id('A4'), PLAIN = id('A5'), ROLLBACK = id('A6');
let h;
let store;

const outbox = async () => (await h.db.prepare('SELECT envelope FROM event_outbox ORDER BY id').all()).map((r) => (typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope));
const diveEvents = async (runId) => (await outbox()).filter((e) => e.event_type === 'ai.deep_dive.updated' && e.payload.run_id === runId);
const steps = (running) => ['plan', 'search', 'choose', 'capture', 'analyse', 'synthesise', 'report']
    .map((key, i) => ({ key, status: i < running ? 'done' : i === running ? 'running' : 'pending', detail: null, started_at: null, finished_at: null }));

async function addRun(runId, workflow, status) {
    await h.db.prepare("INSERT INTO runs (id, workflow_key, workflow_version, status, requester_type, requester_id, input, input_hash, created_at) VALUES (?, ?, 1, ?, 'service', 'exchange', '{}', 'x', ?)")
        .run(runId, workflow, status, new Date().toISOString());
}
async function addDive(runId, { status, step, stepsOf = [], kind = 'design' }) {
    const now = new Date().toISOString();
    await h.db.prepare(`INSERT INTO deep_dives (id, run_id, owner_type, owner_id, status, step, progress, question, depth, site_limit, price_usd, steps, kind, created_at, updated_at)
        VALUES (?, ?, 'user', ?, ?, ?, 0.3, 'a secret question about noodle menus', 'thorough', 15, 0.5, ?, ?, ?, ?)`)
        .run(runId, runId, USER, status, step, JSON.stringify(stepsOf), kind, now, now);
}

t.test('boot with events on', async () => {
    h = await boot({ dir: tmpDir(), env: { AI_STUB_FALLBACK: 'true' } });
    assert.strictEqual((await require('../server/events').status()).enabled, true);
    store = require('../server/deep-dive/store').createDeepDiveStore({ db: h.db });
});

t.test('a restart ends every waiting deep dive with its run, and a design dive says so', async () => {
    await addRun(CHOOSING, 'design.deep_dive', 'running');
    await addDive(CHOOSING, { status: 'choosing', step: 'choose', stepsOf: steps(2) });
    await addRun(QUEUED, 'design.deep_dive', 'queued');
    await addDive(QUEUED, { status: 'queued', step: 'plan' });
    await addRun(RESEARCH, 'research.deep_dive', 'running');
    await addDive(RESEARCH, { status: 'running', step: 'read', kind: 'research' });
    // Its worker wrote the end before the process stopped; only the run row was left running.
    await addRun(WRITTEN, 'design.deep_dive', 'running');
    await addDive(WRITTEN, { status: 'succeeded', step: 'report', stepsOf: steps(7) });
    await addRun(PLAIN, 'ai.generate', 'running');

    assert.strictEqual(await h.runs.recoverInterrupted(), 5);

    const choosing = await store.get(CHOOSING);
    assert.strictEqual(choosing.status, 'failed', 'the row says the run ended, not choosing for good');
    assert.deepStrictEqual(choosing.error, { code: 'run.interrupted', detail: 'the service restarted while this run was in progress' });
    assert.ok(choosing.finished_at, 'and when');
    assert.deepStrictEqual(choosing.steps.map((s) => s.status), ['done', 'done', 'failed', 'pending', 'pending', 'pending', 'pending'], 'the step it stopped at failed');
    const [ev, ...more] = await diveEvents(CHOOSING);
    assert.ok(ev, 'its ai.deep_dive.updated was sent');
    assert.strictEqual(more.length, 0, 'once');
    assert.strictEqual(ev.payload.status, 'failed');
    assert.strictEqual(ev.payload.step, 'choose');
    assert.strictEqual(ev.payload.error.code, 'run.interrupted');
    assert.strictEqual(ev.priority, 'important');
    assert.deepStrictEqual(ev.payload.requester, { type: 'service', id: 'exchange' });
    assert.deepStrictEqual(ev.payload.on_behalf_of, { type: 'user', id: USER });
    assert.ok(!JSON.stringify(ev).includes('secret question'), 'the question does not travel');
    const v = contracts.validate('ai.deep_dive.updated@1', ev.payload);
    assert.ok(v.valid, JSON.stringify(v.errors));

    const queued = await store.get(QUEUED);
    assert.strictEqual(queued.status, 'failed', 'a dive whose run never started ends too');
    assert.strictEqual((await diveEvents(QUEUED)).length, 1);
    assert.strictEqual((await diveEvents(QUEUED))[0].payload.status, 'failed');

    const research = await store.get(RESEARCH);
    assert.strictEqual(research.status, 'failed', 'a research dive ends too');
    assert.strictEqual(research.error.code, 'run.interrupted');
    assert.strictEqual((await diveEvents(RESEARCH)).length, 0, 'and sends no design dive event');

    const written = await store.get(WRITTEN);
    assert.strictEqual(written.status, 'succeeded', 'a row its worker already ended keeps that end');
    assert.strictEqual(written.error, null);
    assert.strictEqual((await diveEvents(WRITTEN)).length, 0);
    assert.strictEqual((await outbox()).filter((e) => e.event_type === 'ai.deep_dive.updated').length, 2, 'no event for a run that is not a dive');
});

t.test('a second recovery changes nothing and sends nothing again', async () => {
    const before = (await outbox()).length;
    const was = await store.get(CHOOSING);
    assert.strictEqual(await h.runs.recoverInterrupted(), 0);
    assert.strictEqual((await outbox()).length, before);
    assert.strictEqual((await store.get(CHOOSING)).updated_at, was.updated_at);
});

t.test('a dive event that cannot be written rolls the run and its dive back together', async () => {
    await addRun(ROLLBACK, 'design.deep_dive', 'running');
    await addDive(ROLLBACK, { status: 'choosing', step: 'choose', stepsOf: steps(2) });
    const events = require('../server/events');
    const box = events.init(h.db);
    const real = box.enqueue;
    box.enqueue = async (tx, env, opts) => {
        if (env && env.event_type === 'ai.deep_dive.updated') throw new Error('outbox write failed');
        return real.call(box, tx, env, opts);
    };
    try {
        await assert.rejects(h.runs.recoverInterrupted(), /outbox write failed/);
        assert.strictEqual((await h.db.prepare('SELECT status FROM runs WHERE id = ?').get(ROLLBACK)).status, 'running', 'the run change rolled back');
        assert.strictEqual((await store.get(ROLLBACK)).status, 'choosing', 'with its dive');
    } finally { box.enqueue = real; }
    assert.strictEqual(await h.runs.recoverInterrupted(), 1, 'the next boot ends both');
    assert.strictEqual((await store.get(ROLLBACK)).status, 'failed');
    assert.strictEqual((await diveEvents(ROLLBACK)).length, 1);
});

t.test('stop', async () => { await h.stop(); });
t.run();
