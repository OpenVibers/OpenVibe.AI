'use strict';
// GET /api/v1/work-day: what AI did for OpenVibe in the last 24 completed hours, as counts. Only finished runs of the
// sites' own work are in it; what a person asked for themselves is in no number; a workflow with one to four runs is named
// without its count and is in no total; nothing of a run but its workflow and hour leaves.
const assert = require('assert');
const { boot, request, suite } = require('./helpers');
const { count, WORK } = require('../server/work-day');

const t = suite('work-day');
const NOW = Date.parse('2026-12-26T21:15:00Z');
const { iso } = require('../server/util');
let h, n = 0;
const add = (workflow, at, times = 1, { status = 'succeeded', service = 'live', person = null } = {}) => Promise.all(Array.from({ length: times }, () => h.db.prepare(`INSERT INTO runs
    (id, workflow_key, workflow_version, status, requester_type, requester_id, on_behalf_of, source_service, input, input_hash, output, created_at)
    VALUES (?, ?, 1, ?, 'service', 'svc:secret-requester', ?, ?, '{"text":"a private prompt"}', 'x', '{"text":"a private answer"}', ?)`)
    .run(`run_workday_${++n}`, workflow, status, person, service, iso(Date.parse(at)))));   // the text runs.js writes

t.test('it counts the finished work of the last 24 completed hours, by workflow and by hour', async () => {
    h = await boot();
    await add('live.stream.describe_frame', '2026-12-26T20:59:59Z', 7);
    await add('live.stream.describe_frame', '2026-12-25T21:00:00Z', 5);
    await add('live.moments.pick', '2026-12-26T03:10:00Z', 6);
    // Outside the window: the hour still running, and the hour before the first.
    await add('live.moments.pick', '2026-12-26T21:05:00Z', 9);
    await add('live.moments.pick', '2026-12-25T20:59:59Z', 9);
    await add('live.stream.summarize', '2026-12-26T04:00:00Z', 8, { status: 'failed' });
    const d = await count(h.db, NOW);
    assert.deepStrictEqual([d.from, d.as_of, d.hours], ['2026-12-25T21:00:00.000Z', '2026-12-26T21:00:00.000Z', 24]);
    assert.deepStrictEqual(d.work, [{ workflow: 'live.stream.describe_frame', n: 12 }, { workflow: 'live.moments.pick', n: 6 }]);
    assert.strictEqual(d.total, 18);
    assert.strictEqual(d.by_hour.length, 24);
    assert.deepStrictEqual(d.by_hour.filter((x) => x.n), [
        { hour: '2026-12-25T21:00:00.000Z', n: 5 }, { hour: '2026-12-26T03:00:00.000Z', n: 6 }, { hour: '2026-12-26T20:00:00.000Z', n: 7 },
    ]);
});

t.test('what a person asked for themselves is in no number, and a shared workflow counts only for the sites', async () => {
    await Promise.all(['ai.chat', 'ai.complete', 'chat.profile', 'network.guest_answer', 'live.streamer.overview', 'trade.summarize_person', 'live.paste.describe_image', 'ai.image']
        .map((w) => add(w, '2026-12-26T10:00:00Z', 20)));
    await add('ai.embed', '2026-12-26T10:00:00Z', 30, { service: 'search' });
    await add('ai.embed', '2026-12-26T10:00:00Z', 11, { service: 'codes' });
    await add('ai.summarize', '2026-12-26T10:00:00Z', 13, { service: 'connect' });
    // A listed workflow somebody asked for themselves: no count, and not even its name.
    await add('food.suggest_recipes', '2026-12-26T10:00:00Z', 7, { service: 'food', person: 'user:usr_01KKT9AC60KM7CRTB3WN1Z8P56' });
    await add('live.moments.pick', '2026-12-26T10:00:00Z', 5, { person: 'user:usr_01KKT9AC60KM7CRTB3WN1Z8P56' });
    const d = await count(h.db, NOW);
    assert.deepStrictEqual(d.work.map((x) => [x.workflow, x.n]), [['ai.embed', 30], ['live.stream.describe_frame', 12], ['live.moments.pick', 6]]);
    assert.strictEqual(d.by_hour.find((x) => x.hour.includes('T10')).n, 30);
    assert.ok(d.work.every((x) => WORK.includes(x.workflow)));
});

t.test('one to four runs are named without their count, and no sum gives it back', async () => {
    await add('blog.draft_post', '2026-12-26T11:00:00Z', 4);
    const d = await count(h.db, NOW);
    assert.deepStrictEqual(d.work.at(-1), { workflow: 'blog.draft_post', n: null });
    assert.strictEqual(d.total, 48);
    assert.strictEqual(d.by_hour.find((x) => x.hour.includes('T11')).n, 0);
    assert.strictEqual(d.by_hour.reduce((a, x) => a + x.n, 0), d.total);
});

t.test('the address is public, open to every origin and says nothing of a run but its workflow', async () => {
    const r = await request(h.base, 'GET', '/api/v1/work-day', { headers: { Origin: 'https://openvibe.network' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body).slice(0, 200));
    assert.deepStrictEqual(Object.keys(r.body).sort(), ['as_of', 'by_hour', 'from', 'hours', 'total', 'work']);
    assert.ok(!/private|secret-requester|run_workday/.test(JSON.stringify(r.body)));
    await h.stop();
});

t.run();
