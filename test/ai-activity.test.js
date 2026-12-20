'use strict';
// Item 172 (AI producer): a succeeded eligible run queues one public ai.activity with kind, site,
// minute-rounded time and counts only — never an actor, a requester, a prompt, an output or a target.
// Private/unlisted targets and non-succeeded states queue none, so private activity cannot enter
// Network's public aggregates through this producer.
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
    id: 'run_01JAB2C3D4E5F6G7H8J9K0MNPQ', status: 'succeeded', workflow_key: 'ai.generate', workflow_version: 1,
    requester_type: 'user', requester_id: 'user_secret_person', tokens_in: 120, tokens_out: 45,
    finished_at: '2026-12-20T10:00:37.123Z', created_at: '2026-12-20T09:59:00.000Z',
    target: null, attribution: null, prompt: 'secret prompt words', ...extra,
});

t.test('activityOf: a succeeded public run is anonymous, minute-rounded counts only', () => {
    const p = activityOf(row());
    assert.deepStrictEqual(p, {
        kind: 'run.completed', site: 'ai', at: '2026-12-20T10:00:00.000Z',
        counts: { runs: 1, tokens_in: 120, tokens_out: 45 }, actor: null,
    });
    const json = JSON.stringify(p);
    assert.ok(!json.includes('user_secret_person'), 'no requester');
    assert.ok(!json.includes('secret prompt'), 'no content');
    assert.ok(!json.includes('run_01JAB'), 'no run id');
});

t.test('activityOf: private work and unfinished states name nothing', () => {
    assert.strictEqual(activityOf(row({ target: JSON.stringify({ visibility: 'private' }) })), null);
    assert.strictEqual(activityOf(row({ target: JSON.stringify({ visibility: 'unlisted' }) })), null);
    assert.strictEqual(activityOf(row({ target: JSON.stringify({ private: true }) })), null);
    assert.strictEqual(activityOf(row({ attribution: JSON.stringify({ visibility: 'private' }) })), null);
    for (const status of ['queued', 'running', 'failed', 'cancelled', 'cached']) {
        assert.strictEqual(activityOf(row({ status })), null, `${status} emits no activity`);
    }
    assert.strictEqual(activityOf(null), null);
});

t.test('a succeeded run queues one public ai.activity beside its internal events', async () => {
    h = await boot({ dir: tmpDir(), env: { AI_STUB_FALLBACK: 'true' } });
    const r = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: live, body: { workflow: 'ai.generate', input: { prompt: 'secret prompt words' } } });
    assert.strictEqual(r.status, 201, r.text);
    const evs = (await queued()).filter((e) => e.event_type === 'ai.activity');
    assert.strictEqual(evs.length, 1, 'exactly one activity event for the run');
    const ev = evs[0];
    assert.strictEqual(ev.visibility, 'public');
    assert.strictEqual(ev.payload.kind, 'run.completed');
    assert.strictEqual(ev.payload.site, 'ai');
    assert.strictEqual(ev.payload.actor, null);
    assert.strictEqual(ev.payload.counts.runs, 1);
    assert.ok(/T\d\d:\d\d:00\.000Z$/.test(ev.payload.at), `minute-rounded: ${ev.payload.at}`);
    const json = JSON.stringify(ev.payload);
    assert.ok(!json.includes('secret prompt'), 'no prompt in the public payload');
    assert.ok(!json.includes(r.body.run.id), 'no run id in the public payload');
    assert.ok(!json.includes('live'), 'no requester in the public payload');
    await h.stop();
});

t.run();
