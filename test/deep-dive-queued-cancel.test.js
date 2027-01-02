// ov-test: own-process
'use strict';
// A queued dive has no worker to end its durable row. Only synthetic, unstarted run rows are used.
const assert = require('node:assert/strict');
const contracts = require('openvibe-contracts');
process.env.EVENTS_URL = 'http://127.0.0.1:9'; // no live delivery; inspect the local outbox
process.env.OV_OAUTH_CLIENT_SECRET = 'ai-secret-for-tests';
process.env.OV_NETWORK_INTERNAL_URL = 'http://127.0.0.1:9';
const { boot, request, token, tmpDir } = require('./helpers');
const events = require('../server/events');
const { createDeepDiveStore } = require('../server/deep-dive/store');
const USER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const id = (n) => `run_01JAB2C3D4E5F6G7H8J9K0MN${n}`;
const DESIGN = id('Q1'), RESEARCH = id('Q2'), ENDED = id('Q3'), ROLLBACK = id('Q4'), RACE = id('Q5'), PLAIN = id('Q6');
const tok = token('exchange', ['ai.run.create', 'ai.run.read'], { sub: 'svc:exchange', ns: ['design.*', 'research.*'] });

(async () => {
    const h = await boot({ dir: tmpDir(), env: { AI_STUB_FALLBACK: 'true' }, fetchImpl: async () => { throw new Error('no external requests in this fixture'); } });
    const store = createDeepDiveStore({ db: h.db });
    const readRun = (runId) => h.db.prepare('SELECT status, finished_at FROM runs WHERE id = ?').get(runId);
    const notices = async (runId) => (await h.db.prepare('SELECT envelope FROM event_outbox ORDER BY id').all()).map((r) => (typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope)).filter((e) => e.event_type === 'ai.deep_dive.updated' && e.payload.run_id === runId);
    async function add(runId, kind = 'design', status = 'queued') {
        await h.db.prepare("INSERT INTO runs (id, workflow_key, workflow_version, status, requester_type, requester_id, input, input_hash, created_at) VALUES (?, ?, 1, 'queued', 'service', 'exchange', '{}', 'x', ?)")
            .run(runId, `${kind}.deep_dive`, new Date().toISOString());
        await store.ensure({ runId, kind, question: 'invented noodle menu question', depth: 'quick', siteLimit: 1, priceUsd: 0.2, owner: { type: 'user', id: USER } });
        if (status !== 'queued') await store.patch(runId, { status, finished_at: new Date().toISOString() });
    }
    const cancel = (runId) => request(h.base, 'POST', `/api/v1/deep-dives/${runId}/cancel`, { tok, body: {} });
    try {
        await add(DESIGN);
        const done = await cancel(DESIGN);
        assert.equal(done.status, 200, done.text);
        assert.equal(done.body.deep_dive.status, 'cancelled', 'the previous API overlay already said this');
        const row = await store.get(DESIGN);
        assert.equal(row.status, 'cancelled', 'the durable row ends even though the worker never ran');
        assert.deepEqual(row.error, { code: 'run.cancelled', detail: 'cancelled by caller' });
        assert.equal(row.finished_at, new Date((await readRun(DESIGN)).finished_at).toISOString());
        const [event, ...more] = await notices(DESIGN);
        assert.ok(event, 'the waiting page receives the existing terminal event');
        assert.equal(more.length, 0);
        assert.equal(event.payload.status, 'cancelled');
        assert.equal(event.payload.step, 'plan');
        assert.deepEqual(event.payload.error, row.error);
        assert.equal(contracts.validate('ai.deep_dive.updated@1', event.payload).valid, true);
        assert.ok(!JSON.stringify(event).includes('invented noodle menu question'));
        assert.equal((await cancel(DESIGN)).status, 409);
        assert.equal((await notices(DESIGN)).length, 1, 'a repeated cancel cannot announce twice');

        await add(RESEARCH, 'research');
        assert.equal((await cancel(RESEARCH)).status, 200);
        assert.equal((await store.get(RESEARCH)).status, 'cancelled');
        assert.equal((await notices(RESEARCH)).length, 0, 'research retains its existing no-design-event policy');
        await add(ENDED, 'design', 'succeeded');
        assert.equal((await cancel(ENDED)).status, 200);
        assert.equal((await store.get(ENDED)).status, 'succeeded', 'a row already ended by its worker is never overwritten');
        assert.equal((await notices(ENDED)).length, 0);

        await add(RACE);
        const pair = await Promise.all([cancel(RACE), cancel(RACE)]);
        assert.deepEqual(pair.map((r) => r.status).sort(), [200, 409]);
        assert.equal((await store.get(RACE)).status, 'cancelled');
        assert.equal((await notices(RACE)).length, 1, 'the two simultaneous requests own one end');

        await h.db.prepare("INSERT INTO runs (id, workflow_key, workflow_version, status, requester_type, requester_id, input, input_hash, created_at) VALUES (?, 'ai.generate', 1, 'queued', 'service', 'exchange', '{}', 'x', ?)").run(PLAIN, new Date().toISOString());
        const plain = await request(h.base, 'POST', `/api/v1/runs/${PLAIN}/cancel`, { tok, body: {} });
        assert.equal(plain.status, 200, plain.text);
        assert.equal((await readRun(PLAIN)).status, 'cancelled');
        assert.equal((await notices(PLAIN)).length, 0);

        await add(ROLLBACK);
        const box = events.init(h.db);
        const enqueue = box.enqueue;
        box.enqueue = async (tx, envelope, opts) => {
            if (envelope && envelope.event_type === 'ai.deep_dive.updated') throw new Error('synthetic outbox failure');
            return enqueue.call(box, tx, envelope, opts);
        };
        try {
            assert.equal((await cancel(ROLLBACK)).status, 500);
            assert.equal((await readRun(ROLLBACK)).status, 'queued');
            assert.equal((await store.get(ROLLBACK)).status, 'queued');
            assert.equal((await notices(ROLLBACK)).length, 0);
        } finally { box.enqueue = enqueue; }
        assert.equal((await cancel(ROLLBACK)).status, 200);
        assert.equal((await store.get(ROLLBACK)).status, 'cancelled');
        assert.equal((await notices(ROLLBACK)).length, 1);
        console.log('deep-dive-queued-cancel: durable cancellation, event, repeat, research, ended and rollback controls passed');
    } finally { await h.stop(); }
})().catch((err) => { console.error(err); process.exitCode = 1; });
