'use strict';
// Item 172 (AI producer): a succeeded verified-public run queues one INTERNAL raw ai.activity@1
// (kind, site, minute-rounded time, counts only — never an actor, a requester, a prompt, an output
// or a target). Stored run references are plain entity refs that cannot carry a visibility, so a
// run with any target/attribution/on-behalf-of attached — private, unlisted or unverifiable —
// queues none, nor do stub-synthetic or non-succeeded runs: private work cannot enter Network's
// public aggregates through this producer, and raw events never leave internal visibility.
const assert = require('assert');

process.env.EVENTS_URL = 'http://127.0.0.1:9';
process.env.OV_OAUTH_CLIENT_SECRET = 'ai-secret-for-tests';
process.env.OV_NETWORK_INTERNAL_URL = 'http://127.0.0.1:9';
const { boot, request, token, suite, tmpDir, ALL } = require('./helpers');
const { activityOf } = require('../server/events');

const t = suite('ai-activity');
const live = token('live', ALL);
let h;
const queued = async () => (await h.db.prepare('SELECT envelope FROM event_outbox ORDER BY id').all())
    .map((r) => (typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope));

const row = (extra = {}) => ({
    // A real runs row as stored: service caller, plain entity-ref JSON (or null), synthetic 0.
    id: 'run_01JAB2C3D4E5F6G7H8J9K0MNPQ', status: 'succeeded', workflow_key: 'ai.generate', workflow_version: 1,
    requester_type: 'service', requester_id: 'live', synthetic: 0, tokens_in: 120, tokens_out: 45,
    finished_at: '2026-12-20T10:00:37.123Z', created_at: '2026-12-20T09:59:00.000Z',
    target: null, attribution: null, on_behalf_of: null, prompt: 'secret prompt words', ...extra,
});

t.test('activityOf: a succeeded verified-public run is anonymous, minute-rounded counts only', () => {
    const { validate } = require('openvibe-contracts');
    const p = activityOf(row());
    assert.deepStrictEqual(p, {
        kind: 'ai_run', site: 'ai', at: '2026-12-20T10:00:00.000Z',
        counts: { actions: 1 }, actor: null,
    });
    assert.ok(validate('ai.activity@1', p).valid, 'the pinned ai.activity@1 validator accepts the payload');
    const json = JSON.stringify(p);
    assert.ok(!json.includes('live'), 'no requester');
    assert.ok(!json.includes('secret prompt'), 'no content');
    assert.ok(!json.includes('run_01JAB'), 'no run id');
});

t.test('activityOf: attached, synthetic and unfinished work names nothing (caller eligibility)', () => {
    // Real stored refs are plain entity refs: no visibility can be carried or checked, so any
    // attached reference — public-looking or not — is unverifiable and emits nothing.
    const ref = JSON.stringify({ service: 'blog', type: 'post', id: 'post_1' });
    assert.strictEqual(activityOf(row({ target: ref })), null, 'a targeted run is unverifiable');
    assert.strictEqual(activityOf(row({ attribution: ref })), null, 'an attributed run is unverifiable');
    assert.strictEqual(activityOf(row({ on_behalf_of: JSON.stringify({ type: 'user', id: 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ' }) })), null, 'on-behalf-of work is a person\'s');
    assert.strictEqual(activityOf(row({ target: JSON.stringify({ visibility: 'private' }) })), null);
    assert.strictEqual(activityOf(row({ target: 'not json' })), null, 'a malformed reference names nothing');
    assert.strictEqual(activityOf(row({ synthetic: 1 })), null, 'stub output is not real activity');
    assert.strictEqual(activityOf(row({ synthetic: true })), null);
    for (const status of ['queued', 'running', 'failed', 'cancelled', 'cached']) {
        assert.strictEqual(activityOf(row({ status })), null, `${status} emits no activity`);
    }
    assert.strictEqual(activityOf(null), null);
});

t.test('the boot (stub) run queues no activity; an eligible runChanged queues one internal raw ai.activity', async () => {
    h = await boot({ dir: tmpDir(), env: { AI_STUB_FALLBACK: 'true' } });
    const r = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: live, body: { workflow: 'ai.generate', input: { prompt: 'secret prompt words' } } });
    assert.strictEqual(r.status, 201, r.text);
    // Caller eligibility end to end: the boot run came from the stub provider (synthetic), so it
    // queues its internal ai.run.* event but no activity — synthetic success names nothing.
    assert.ok((await queued()).some((e) => e.event_type === 'ai.run.succeeded'), 'the run itself is reported internally');
    assert.strictEqual((await queued()).filter((e) => e.event_type === 'ai.activity').length, 0, 'synthetic run queues no activity');
    const { runChanged } = require('../server/events');
    await runChanged(row());
    const evs = (await queued()).filter((e) => e.event_type === 'ai.activity');
    assert.strictEqual(evs.length, 1, 'exactly one activity event for the eligible run');
    const ev = evs[0];
    assert.strictEqual(ev.visibility, 'internal', 'raw events never publish publicly');
    assert.deepStrictEqual(ev.actor, { type: 'service', id: 'ai' }, 'service-only actor (Events#523 ai.activity rule)');
    assert.deepStrictEqual(ev.subject, { type: 'service', id: 'ai' }, 'service-only subject: never the run id');
    assert.match(ev.trace_id || '', /^[0-9a-f]{32}$/, 'a preset trace independent of the run sibling');
    assert.strictEqual(ev.payload.kind, 'ai_run');
    assert.strictEqual(ev.payload.site, 'ai');
    assert.strictEqual(ev.payload.actor, null);
    assert.deepStrictEqual(ev.payload.counts, { actions: 1 });
    const { validate } = require('openvibe-contracts');
    assert.ok(validate('ai.activity@1', ev.payload).valid, 'the queued payload passes the pinned validator');
    assert.ok(/T\d\d:\d\d:00\.000Z$/.test(ev.payload.at), `minute-rounded: ${ev.payload.at}`);
    const json = JSON.stringify(ev.payload);
    assert.ok(!json.includes('secret prompt'), 'no prompt in the public payload');
    assert.ok(!json.includes(r.body.run.id), 'no run id in the public payload');
    assert.ok(!json.includes('live'), 'no requester in the public payload');
    await h.stop();
});

t.run();
