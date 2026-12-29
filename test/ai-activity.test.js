// ov-test: own-process
'use strict';
// Actual mounted AI completion/outbox, with only an inert loopback provider and a test-owned
// publication authority. Neither the provider outcome nor the caller's refs prove publication.
const assert = require('node:assert/strict');
const { validate } = require('openvibe-contracts');

process.env.EVENTS_URL = 'http://127.0.0.1:9';       // retain events in the fixture DB
process.env.OV_OAUTH_CLIENT_SECRET = 'fixture-only';
process.env.OV_NETWORK_INTERNAL_URL = 'http://127.0.0.1:9';
delete process.env.AI_ACTIVITY_PUBLISH;
const { boot, request, token, suite, seamServer, ALL } = require('./helpers');
const events = require('../server/events');

const t = suite('ai-activity');
const live = token('live', ALL);
const options = { log: { log() {}, warn() {} } };
const queued = async (db) => (await db.prepare('SELECT envelope FROM event_outbox ORDER BY id').all())
    .map(r => typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope);
const activity = envs => envs.filter(e => e.event_type === 'ai.activity');
const bodyFor = (name) => ({ workflow: 'ai.generate', input: { prompt: 'inert fixture ' + name }, options: { cache: false } });
const deferred = () => { let release; const promise = new Promise(resolve => { release = resolve; }); return { promise, release }; };

async function restartPublisher(db, initOptions) {
    await events.stop();
    assert.ok(events.init(db, { ...options, ...initOptions }));
}

async function installProvider(h, url) {
    const write = async (path, body) => {
        const r = await request(h.base, 'POST', '/api/v1/' + path, { tok: live, body });
        assert.equal(r.status, 201, r.text);
    };
    await write('providers', {
        key: 'activity-fixture', kind: 'http', auth_mode: 'none', base_url: url, default_model: 'fictional-model',
        capabilities: ['chat', 'generate', 'json'], timeout_ms: 8000,
    });
    await write('models', { provider_key: 'activity-fixture', model_key: 'fictional-model', type: 'chat',
        cost: { in_per_mtok: 0, out_per_mtok: 0 } });
    await write('routes/default.chat/versions', { primary: { provider: 'activity-fixture', model: 'fictional-model' }, fallbacks: [], timeout_ms: 8000 });
    await request(h.base, 'POST', '/api/v1/providers/stub/disable', { tok: live });
}

t.test('real service completions require current authoritative publication and both independent gates', async () => {
    let hold = null;
    const seam = await seamServer(async (body) => {
        const barrier = hold;
        if (barrier) { barrier.entered.release(); await barrier.promise; }
        assert.equal(body.model, 'fictional-model');
        return { text: 'inert provider response', model: 'fictional-model', usage: { input: 5, output: 5 } };
    });
    let h;
    try {
        h = await boot({ env: { AI_STUB_FALLBACK: 'false' } });
        await installProvider(h, seam.url);
        const confirm = async (r, http = 201) => {
            assert.equal(r.status, http, r.text);
            assert.equal(r.body.run.status, 'succeeded', r.text);
            assert.equal(r.body.run.synthetic, false, 'must use the genuine normal provider adapter, not the stub');
            assert.equal(r.body.run.provenance.provider, 'activity-fixture');
            const rows = await queued(h.db);
            const sibling = rows.find(e => e.event_type === 'ai.run.succeeded' && e.payload.run_id === r.body.run.id);
            assert.ok(sibling, 'ordinary internal run event commits on every outcome');
            return { r, rows, sibling };
        };
        const complete = (name) => request(h.base, 'POST', '/api/v1/runs?wait=8000', { tok: live, body: bodyFor(name) }).then(r => confirm(r));
        const disabled = await complete('default off without references');
        assert.equal(activity(disabled.rows).length, 0, 'missing refs are not a publication decision');

        // A trusted adapter is not enough without the flag; the flag is not authority.
        let verifierCalls = 0;
        const proofFor = ({ run_id, service }, visibility = 'public') => ({ run_id, service, visibility });
        await restartPublisher(h.db, { verifyPublicWork: (id) => { verifierCalls++; return proofFor(id); } });
        assert.equal(activity((await complete('adapter alone')).rows).length, 0);
        assert.equal(verifierCalls, 0);
        process.env.AI_ACTIVITY_PUBLISH = 'on';
        await restartPublisher(h.db, {});
        assert.equal(activity((await complete('flag alone')).rows).length, 0);

        const publications = new Map(), lookedUp = [];
        let aborted = false;
        await restartPublisher(h.db, { verifyPublicWork: async ({ run_id, service, workflow, signal }) => {
            lookedUp.push([run_id, service, workflow]);
            const current = publications.get(run_id);
            if (current === 'failure') throw new Error('fixture publication authority unavailable');
            if (current === 'timeout') return new Promise(resolve => signal.addEventListener('abort', () => {
                aborted = true; resolve(proofFor({run_id, service}));
            }, { once: true }));
            if (current === 'wrong-run') return proofFor({ run_id: 'another-inert-run', service });
            if (current === 'wrong-service') return proofFor({ run_id, service: 'blog' });
            if (current === 'malformed') return { run_id, service, visibility: true };
            return current ? proofFor({ run_id, service }, current) : null;
        } });

        const withPublication = async (state) => {
            hold = { ...deferred(), entered: deferred() };
            const gated = hold;
            let id;
            try {
                const created = await request(h.base, 'POST', '/api/v1/runs', { tok: live, body: { ...bodyFor('authority ' + state), target: { service: 'live', type: 'broadcast', id: 'fixture-' + state } } });
                assert.equal(created.status, 202, created.text);
                assert.ok(['queued', 'running'].includes(created.body.run.status), created.text);
                id = created.body.run.id;
                if (state === 'withdrawn') {
                    publications.set(id, 'public');
                    let timer;
                    try {
                        await Promise.race([gated.entered.promise, new Promise((_, reject) => {
                            timer = setTimeout(() => reject(new Error('inert provider never started')), 5000);
                        })]);
                    } finally {
                        clearTimeout(timer);
                    }
                    publications.set(id, 'private'); // withdraw while the real provider request is in flight
                } else if (state !== 'missing') {
                    publications.set(id, state);
                }
            } finally {
                gated.release();
                hold = null;
            }
            const limit = Date.now() + 8000;
            for (;;) {
                const read = await request(h.base, 'GET', '/api/v1/runs/' + id, { tok: live });
                assert.equal(read.status, 200, read.text);
                if (read.body.run.status === 'succeeded') return confirm(read, 200);
                assert.ok(['queued', 'running'].includes(read.body.run.status) && Date.now() < limit, read.text);
                await new Promise(resolve => setTimeout(resolve, 15));
            }
        };

        for (const state of ['missing', 'private', 'unlisted', 'withdrawn', 'wrong-run', 'wrong-service', 'malformed', 'failure', 'timeout']) {
            const { r, rows } = await withPublication(state);
            assert.deepEqual(lookedUp.at(-1), [r.body.run.id, 'live', 'ai.generate'], state + ': exact persisted service work');
            assert.equal(activity(rows).length, 0, state);
        }
        assert.ok(aborted, 'timed-out authority cannot hold a run open or later grant it');

        const { r, rows, sibling } = await withPublication('public');
        const list = activity(rows);
        assert.equal(list.length, 1, 'one authoritative public service completion gives exactly one aggregate sample');
        const ev = list[0];
        assert.equal(ev.visibility, 'internal');
        assert.deepEqual(ev.actor, { type: 'service', id: 'ai' });
        assert.deepEqual(ev.subject, { type: 'service', id: 'ai' });
        assert.match(ev.trace_id || '', /^[0-9a-f]{32}$/);
        assert.notEqual(ev.trace_id, sibling.trace_id, 'activity must not be linked to its run by a trace');
        const minute = new Date(r.body.run.finished_at);
        minute.setUTCSeconds(0, 0);
        assert.deepEqual(ev.payload, { kind: 'ai_run', site: 'ai', at: minute.toISOString(), counts: { actions: 1 }, actor: null });
        assert.ok(validate('ai.activity@1', ev.payload).valid);
        const finished = await h.db.prepare('SELECT * FROM runs WHERE id = ?').get(r.body.run.id);
        let unexpected = 0;
        const refuses = () => { unexpected++; };
        for (const set of [
            ...['queued', 'running', 'failed', 'cancelled', 'cached'].map(status => ({status})),
            { requester_type: 'user' }, { requester_type: 'app' }, { source_service: null },
            { source_service: 'blog' }, { on_behalf_of: '{}' }, { synthetic: null }, { finished_at: null },
        ]) assert.equal(await events.activityOf({ ...finished, ...set }, refuses), null);
        assert.equal(unexpected, 0, 'non-service or unfinished work must not ask the authority');
        const wire = JSON.stringify(ev);
        for (const value of [r.body.run.id, 'inert fixture', 'inert provider response', '"live"']) assert.ok(!wire.includes(value), 'no per-run identity or content');
    } finally {
        delete process.env.AI_ACTIVITY_PUBLISH;
        try { if (h) await h.stop(); }
        finally { await seam.close(); }
    }
});

t.test('synthetic completion never asks the authority or emits raw activity', async () => {
    const h = await boot({ env: { AI_STUB_FALLBACK: 'true' } });
    try {
        let checked = 0;
        await restartPublisher(h.db, { activityEnabled: true, verifyPublicWork: ({ run_id, service }) => {
            checked++;
            return { run_id, service, visibility: 'public' };
        } });
        const r = await request(h.base, 'POST', '/api/v1/runs?wait=8000', { tok: live, body: bodyFor('synthetic') });
        assert.equal(r.status, 201, r.text);
        assert.equal(r.body.run.status, 'succeeded', r.text);
        assert.equal(r.body.run.synthetic, true);
        const rows = await queued(h.db);
        assert.ok(rows.some(e => e.event_type === 'ai.run.succeeded' && e.payload.run_id === r.body.run.id));
        assert.equal(activity(rows).length, 0);
        assert.equal(checked, 0);
    } finally {
        await h.stop();
    }
});

t.run();
