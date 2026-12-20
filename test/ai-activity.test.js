'use strict';
// OpenVibe.AI's ai.activity producer (plan-ai-activity-1217, step 3): a succeeded run of a
// public-output workflow requested by its owning first-party service queues one counts-only
// ai.activity event (kind ai_run, site ai, actor null). Private workflows, wrong callers,
// failed/cached/synthetic runs and rows without a valid minute emit nothing, even for counting.
const assert = require('assert');
const contracts = require('openvibe-contracts');

process.env.EVENTS_URL = 'http://127.0.0.1:9';
process.env.OV_OAUTH_CLIENT_SECRET = 'ai-secret-for-tests';
process.env.OV_NETWORK_INTERNAL_URL = 'http://127.0.0.1:9';
const { boot, suite, tmpDir } = require('./helpers');
const { SITE, KIND, PUBLIC_WORKFLOWS, minuteFloor, publicActivityEnvelope } = require('../server/ai-activity');

const t = suite('ai-activity');
let h;

const baseRow = (over = {}) => ({
    id: 'run_01JAB2C3D4E5F6G7H8J9K0MNPQ',
    status: 'succeeded',
    workflow_key: 'live.rundown.topic',
    workflow_version: 1,
    requester_type: 'service',
    requester_id: 'live',
    synthetic: 0,
    created_at: '2026-12-19T21:04:00.000Z',
    finished_at: '2026-12-19T21:04:37.891Z',
    ...over,
});

const envelopes = async () => (await h.db.prepare('SELECT envelope FROM event_outbox ORDER BY id').all())
    .map((r) => (typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope));

t.test('public workflow allowlist and envelope shape validate against ai.activity@1', () => {
    assert.strictEqual(SITE, 'ai');
    assert.strictEqual(KIND, 'ai_run');
    assert.deepStrictEqual(Object.keys(PUBLIC_WORKFLOWS).sort(), [
        'live.hero.slogans', 'live.home.star', 'live.rundown.episode', 'live.rundown.segment',
        'live.rundown.today', 'live.rundown.topic', 'live.streamer.overview', 'network.site_copy',
    ]);
    assert.strictEqual(minuteFloor('2026-12-19T21:04:37.891Z'), '2026-12-19T21:04:00Z');
    assert.strictEqual(minuteFloor('not a date'), null);

    const env = publicActivityEnvelope(baseRow());
    assert.deepStrictEqual(env, {
        event_type: 'ai.activity',
        actor: { type: 'service', id: 'ai' },
        subject: { type: 'run', id: baseRow().id },
        visibility: 'internal',
        priority: 'low',
        payload: {
            kind: 'ai_run', site: 'ai', at: '2026-12-19T21:04:00Z',
            counts: { actions: 1 }, actor: null,
        },
    });
    const v = contracts.validate('ai.activity@1', env.payload);
    assert.ok(v.valid, JSON.stringify(v.errors));
    assert.ok(!/prompt|output|model_key|workflow_key|finished_at/.test(JSON.stringify(env.payload)), 'counts only');
    assert.ok(publicActivityEnvelope(baseRow({ workflow_key: 'network.site_copy', requester_id: 'network' })), 'Network calling its own public chrome copy');
});

t.test('private work, wrong callers, non-succeeded/synthetic runs and malformed rows never emit', () => {
    for (const [label, over] of [
        ['direct chat', { workflow_key: 'ai.generate' }],
        ['transcription', { workflow_key: 'live.media.transcribe' }],
        ['private wiki draft', { workflow_key: 'content.wiki' }],
        ['personal overview', { workflow_key: 'live.person.overview' }],
        ['person requester', { requester_type: 'user', requester_id: 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ' }],
        ['other service requester', { requester_id: 'exchange' }],
        ['network copy by wrong service', { workflow_key: 'network.site_copy', requester_id: 'blog' }],
        ['failed', { status: 'failed' }],
        ['cached', { status: 'cached' }],
        ['queued', { status: 'queued' }],
        ['running', { status: 'running' }],
        ['synthetic', { synthetic: 1 }],
        ['empty run id', { id: '' }],
        ['missing run id', { id: null }],
        ['invalid time', { finished_at: 'yesterday', created_at: null }],
        ['missing time', { finished_at: null, created_at: null }],
    ]) {
        assert.strictEqual(publicActivityEnvelope(baseRow(over)), null, label);
    }
    assert.strictEqual(publicActivityEnvelope(null), null);
});

t.test('boot with events on', async () => {
    h = await boot({ dir: tmpDir(), env: { AI_STUB_FALLBACK: 'true' } });
    assert.strictEqual((await require('../server/events').status()).enabled, true);
});

t.test('runChanged queues ai.activity beside ai.run.succeeded for a verified public run, and not for private or synthetic runs', async () => {
    const events = require('../server/events');
    const row = baseRow({ id: 'run_01JAB2C3D4E5F6G7H8J9K0MNPR' });
    await h.db.tx(async () => { await events.runChanged(row); });
    let evs = (await envelopes()).filter((e) => e.subject && e.subject.id === row.id);
    assert.deepStrictEqual(evs.map((e) => e.event_type), ['ai.run.succeeded', 'ai.activity']);
    const act = evs.find((e) => e.event_type === 'ai.activity');
    assert.strictEqual(act.source, 'ai');
    assert.strictEqual(act.visibility, 'internal');
    assert.deepStrictEqual(act.actor, { type: 'service', id: 'ai' });
    assert.deepStrictEqual(act.payload, { kind: 'ai_run', site: 'ai', at: '2026-12-19T21:04:00Z', counts: { actions: 1 }, actor: null });
    const v = contracts.validate('ai.activity@1', act.payload);
    assert.ok(v.valid, JSON.stringify(v.errors));

    for (const [id, over] of [
        ['run_01JAB2C3D4E5F6G7H8J9K0MNPT', { workflow_key: 'ai.generate' }],
        ['run_01JAB2C3D4E5F6G7H8J9K0MNPV', { synthetic: 1 }],
        ['run_01JAB2C3D4E5F6G7H8J9K0MNPW', { requester_type: 'user', requester_id: 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ' }],
    ]) {
        const r = baseRow({ id, ...over });
        await h.db.tx(async () => { await events.runChanged(r); });
        const got = (await envelopes()).filter((e) => e.subject && e.subject.id === id);
        assert.ok(got.every((e) => e.event_type !== 'ai.activity'), `no public activity for ${JSON.stringify(over)}`);
    }
    // The producer itself only knows the counts: no input/output/model/requester text in the event.
    const text = JSON.stringify(act);
    assert.ok(!/workflow_key|finished_at|provider_key|model_key|requester/.test(text));
});

t.test('shutdown', async () => {
    await h.stop();
    require('../server/events')._reset();
});
t.run();
