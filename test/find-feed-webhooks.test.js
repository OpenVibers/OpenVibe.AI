'use strict';
// Find feed events on Exchange webhooks (plan new 91): find.feed.new, find.feed.changed and find.feed.ending, each its
// own type, so a receiver takes only the ones it chose; the migrated database's checks accept them; and with Find
// feeds switched off (the default) none is offered or sent.
const assert = require('assert');
const { suite } = require('./helpers');
const { testDb } = require('./db');
const { createWebhooks, FIND_FEED_EVENTS } = require('../server/exchange/webhooks');
const { load } = require('../server/config');
const { verifyWebhook } = require('openvibe-sdk/exchange');

const t = suite('find-feed-webhooks');
const OWNER = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2A1';
const OTHER = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2B2';
const silent = { log() {}, warn() {}, error() {} };
const base = { enabled: true, baseDelayMs: 1000, maxDelayMs: 60000, maxAttempts: 3, timeoutMs: 1000, tickMs: 250 };
const ms = Date.parse('2026-12-22T12:00:00Z');
const clock = { now: () => ms };

function recorder() {
    const calls = [];
    return { calls, transport: async (send) => { calls.push(send); return { status: 200, headers: {}, body: 'ok' }; } };
}

const feed = { id: 'mon_01J8Z3Q4R5S6T7V8W9X0Y1Z2C3', name: 'Boot drops' };
const thing = {
    id: 'fthg_01J8Z3Q4R5S6T7V8W9X0Y1Z2D4', version: 2, ends_at: '2026-12-23T00:00:00.000Z',
    facts: { brand: 'Timberland', model: '6-inch boot', pairs: 150, closes: '2026-12-23' },
};
const changed = {
    id: 'fevt_01J8Z3Q4R5S6T7V8W9X0Y1Z2E5', type: 'changed', at: '2026-12-22T11:00:00.000Z', run: 'smr_1',
    changes: { pairs: { from: 30, to: 150 } }, source: 'https://www.timberland.co.jp/sonic',
};

t.test('the switch is off by default', () => {
    assert.strictEqual(load({ NODE_ENV: 'test' }).webhooks.findFeeds, false);
    assert.strictEqual(load({ NODE_ENV: 'test', AI_FIND_FEEDS: '1' }).webhooks.findFeeds, true);
});

t.test('switched off, no receiver can take a find.feed event and none is sent', async () => {
    const dbh = await testDb();
    try {
        const rec = recorder();
        const hooks = createWebhooks({ db: dbh.db, config: { webhooks: base }, clock, log: silent, transport: rec.transport });
        assert.ok(FIND_FEED_EVENTS.every((e) => !hooks.EVENTS.includes(e)));
        await assert.rejects(() => hooks.create({ owner: OWNER, input: { url: 'https://hooks.example.com/f', events: ['find.feed.new'] } }),
            (err) => err.code === 'exchange.webhook_invalid');
        const all = await hooks.create({ owner: OWNER, input: { url: 'https://hooks.example.com/all' } });
        assert.ok(all.events.every((e) => !e.startsWith('find.')), 'the default list leaves them out');
        assert.strictEqual(await hooks.findFeed({ owner: OWNER, feed, event: changed, thing }), 0);
        assert.strictEqual(await hooks.emit({ owner: OWNER, type: 'find.feed.changed', data: {} }), 0);
        await hooks.deliverDue();
        assert.strictEqual(rec.calls.length, 0);
    } finally { await dbh.close(); }
});

t.test('switched on, each event is its own type and reaches only the receivers that chose it', async () => {
    const dbh = await testDb();
    try {
        const rec = recorder();
        const hooks = createWebhooks({ db: dbh.db, config: { webhooks: { ...base, findFeeds: true } }, clock, log: silent, transport: rec.transport });
        const ending = await hooks.create({ owner: OWNER, input: { url: 'https://hooks.example.com/ending', events: ['find.feed.ending'] } });
        const all = await hooks.create({ owner: OWNER, input: { url: 'https://hooks.example.com/all' } });
        for (const e of FIND_FEED_EVENTS) assert.ok(all.events.includes(e), `the default list offers ${e}`);
        await hooks.create({ owner: OTHER, input: { url: 'https://hooks.example.com/other' } });

        // The database's checks take the new types: each queued count is a row written.
        assert.strictEqual(await hooks.findFeed({ owner: OWNER, feed, event: { id: 'fevt_new1', type: 'new', at: '2026-12-21T10:00:00.000Z' }, thing }), 1);
        assert.strictEqual(await hooks.findFeed({ owner: OWNER, feed, event: changed, thing }), 1);
        assert.strictEqual(await hooks.findFeed({ owner: OWNER, feed, event: { id: 'fevt_end1', type: 'ending', at: '2026-12-22T12:00:00.000Z' }, thing }), 2);
        assert.strictEqual(await hooks.findFeed({ owner: OWNER, feed, event: { id: 'fevt_x', type: 'deleted' }, thing }), 0, 'an unknown feed event is not sent');

        const out = await hooks.deliverDue();
        assert.deepStrictEqual(out, { sent: 4, delivered: 4, failed: 0 });
        const to = (url) => rec.calls.filter((c) => c.url === url).map((c) => c.headers['X-OpenVibe-Event']);
        assert.deepStrictEqual(to('https://hooks.example.com/ending'), ['find.feed.ending']);
        assert.deepStrictEqual(to('https://hooks.example.com/all').sort(), ['find.feed.changed', 'find.feed.ending', 'find.feed.new']);
        assert.deepStrictEqual(to('https://hooks.example.com/other'), [], 'another owner hears nothing of this feed');

        const call = rec.calls.find((c) => c.headers['X-OpenVibe-Event'] === 'find.feed.changed');
        assert.strictEqual(verifyWebhook(call.body, call.headers['X-OpenVibe-Signature-V2'], all.secret, { now: ms }), true);
        const body = JSON.parse(call.body);
        assert.strictEqual(body.type, 'find.feed.changed');
        assert.deepStrictEqual(body.data, {
            feed: { id: feed.id, name: 'Boot drops' },
            event: { id: changed.id, type: 'changed', at: changed.at, run: 'smr_1' },
            thing: { id: thing.id, version: 2, facts: thing.facts, ends_at: thing.ends_at },
            changes: { pairs: { from: 30, to: 150 } },
            source: 'https://www.timberland.co.jp/sonic',
        });

        // The same feed event told again carries the same evt_ id, so a receiver can drop the repeat.
        await hooks.findFeed({ owner: OWNER, feed, event: changed, thing });
        await hooks.deliverDue();
        const ids = rec.calls.filter((c) => c.headers['X-OpenVibe-Event'] === 'find.feed.changed').map((c) => JSON.parse(c.body).id);
        assert.strictEqual(ids.length, 2);
        assert.strictEqual(ids[0], ids[1]);

        const log = await hooks.deliveries({ id: ending.id, owner: OWNER });
        assert.deepStrictEqual(log.map((d) => [d.event_type, d.status]), [['find.feed.ending', 'delivered']]);
    } finally { await dbh.close(); }
});

t.test('switched off after a find.feed delivery was queued, the retry worker does not send it; other events still go', async () => {
    const dbh = await testDb();
    try {
        let now = ms;
        const moved = { now: () => now };
        const calls = [];
        let answer = 503;
        const transport = async (send) => { calls.push(send); return { status: answer, headers: {}, body: '' }; };
        const on = createWebhooks({ db: dbh.db, config: { webhooks: { ...base, findFeeds: true } }, clock: moved, log: silent, transport });
        await on.create({ owner: OWNER, input: { url: 'https://hooks.example.com/all' } });
        assert.strictEqual(await on.findFeed({ owner: OWNER, feed, event: changed, thing }), 1);
        // The receiver is down: the delivery waits for its retry.
        assert.deepStrictEqual(await on.deliverDue(), { sent: 1, delivered: 0, failed: 0 });
        assert.strictEqual(calls.length, 1);

        // The service restarts with Find feeds switched off; the receiver is back and the retry falls due.
        answer = 200;
        now += 3600000;
        const off = createWebhooks({ db: dbh.db, config: { webhooks: base }, clock: moved, log: silent, transport });
        assert.strictEqual(await off.emit({ owner: OWNER, type: 'usage', source: 'run_1', data: { run_id: 'run_1' } }), 1);
        assert.deepStrictEqual(await off.deliverDue(), { sent: 1, delivered: 1, failed: 0 });
        assert.deepStrictEqual(calls.slice(1).map((c) => c.headers['X-OpenVibe-Event']), ['usage'], 'no find.feed event is sent while switched off');

        // Switched on again, the waiting delivery goes out as it was.
        const again = createWebhooks({ db: dbh.db, config: { webhooks: { ...base, findFeeds: true } }, clock: moved, log: silent, transport });
        assert.deepStrictEqual(await again.deliverDue(), { sent: 1, delivered: 1, failed: 0 });
        assert.strictEqual(calls[2].headers['X-OpenVibe-Event'], 'find.feed.changed');
    } finally { await dbh.close(); }
});

t.run();
