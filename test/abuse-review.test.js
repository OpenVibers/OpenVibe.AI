'use strict';
// Abuse review queue (plan item 120): throttle/rate events used to exist only as audit rows an operator
// could read. Now each distinct signal opens a case in abuse_review_cases, repeat events fold into the
// open case, and an operator disposition (acknowledged|dismissed|escalated, with by/at/note) closes it —
// the disposition itself is audited. The HTTP surface is the cap-gated console-data router.
const assert = require('assert');
const express = require('express');
const { createServer } = require('http');
const { suite, silent } = require('./helpers');
const { testDb } = require('./db');
const { load } = require('../server/config');
const { createAbuse } = require('../server/abuse');
const { consoleDataRouter } = require('../server/api/console-data');

const t = suite('abuse-review');
const USER = (n) => `usr_01JAB2C3D4E5F6G7H8J9K0MN${String(n).padStart(2, '0').slice(-2)}`;
let tdb;
let now = Date.UTC(2026, 10, 6, 12, 0, 0);
const clock = { now: () => now };
const BASE = {
    NODE_ENV: 'test', AI_ABUSE_SALT: 'a-test-salt', AI_FREE_DAILY_TOKENS: '100000', AI_ABUSE_NETWORK: '0',
    AI_ABUSE_RATE_PER_MIN: '1000', AI_ABUSE_HOSTING_RATE_PER_MIN: '1000', AI_ABUSE_VELOCITY_MIN_TOKENS_PER_MIN: '10000',
};
const audits = [];
const registry = { audit: async (...args) => { audits.push(args); } };

function makeAbuse(overrides = {}) {
    const env = { ...BASE, ...overrides };
    return createAbuse({ db: tdb.db, config: load(env), env, clock, log: silent, registry, community: { kudosBonus: async () => 0 } });
}

async function clear() {
    for (const table of ['abuse_daily_usage', 'abuse_devices', 'abuse_velocity', 'abuse_network_seen', 'abuse_pow', 'abuse_review_cases', 'audit_log']) {
        await tdb.db.prepare(`DELETE FROM ${table}`).run();
    }
    audits.length = 0;
}

/** Drive one real velocity throttle through admit/record, the way abuse.test.js does. On a repeat the
 *  input bucket is already over the floor, so the first admit is the throttled one — either way exactly
 *  one 429 ai.abuse_throttled (and one audit event) comes out. */
async function throttleOnce(abuse, tokenSeed) {
    const hash = abuse._test.keyed('device', `review-${tokenSeed}`);
    const attempt = () => abuse.admit({ ctx: { requesterType: 'user', requesterId: USER(3) }, request: { deviceHash: hash }, free: true, inputHash: 'same-prompt' });
    try {
        const admission = await abuse.admit({ ctx: { requesterType: 'user', requesterId: USER(3) }, request: { deviceHash: hash }, free: true });
        await abuse.record({ admission, tokens: 15000, inputHash: 'same-prompt' });
        await assert.rejects(attempt, (err) => err.status === 429 && err.code === 'ai.abuse_throttled');
    } catch (err) {
        assert.strictEqual(err.status, 429);
        assert.strictEqual(err.code, 'ai.abuse_throttled');
    }
}

t.test('a migrated database', async () => { tdb = await testDb(); });

t.test('a throttle opens one case; repeats fold in; disposition closes it and is audited; the next throttle reopens fresh', async () => {
    await clear();
    const abuse = makeAbuse();
    await throttleOnce(abuse, 'a');
    let review = await abuse.reviewCases({});
    assert.strictEqual(review.cases.length, 1);
    assert.strictEqual(review.cases[0].status, 'open');
    assert.strictEqual(review.cases[0].reason, 'velocity');
    assert.strictEqual(review.cases[0].events, 1);
    assert.deepStrictEqual(review.counts, { open: 1 });
    const caseId = review.cases[0].id;

    await throttleOnce(abuse, 'a');
    review = await abuse.reviewCases({});
    assert.strictEqual(review.cases.length, 1, 'a repeat event folds into the open case, no flood');
    assert.strictEqual(review.cases[0].events, 2);

    const out = await abuse.disposeCase({ id: caseId, status: 'acknowledged', note: 'scripted prompt, expected', by: 'usr_operator' });
    assert.strictEqual(out.status, 'acknowledged');
    assert.strictEqual(out.reviewed_by, 'usr_operator');
    assert.ok(out.reviewed_at);
    assert.ok(audits.some((a) => a[1] === 'abuse.review_disposed' && a[3] === String(caseId)), 'the disposition is audited');
    review = await abuse.reviewCases({});
    assert.strictEqual(review.cases[0].status, 'acknowledged');
    assert.deepStrictEqual(review.counts, { acknowledged: 1 });

    await throttleOnce(abuse, 'a');
    review = await abuse.reviewCases({});
    const open = review.cases.filter((c) => c.status === 'open');
    assert.strictEqual(open.length, 1, 'a new event after disposition opens a fresh case');
    assert.strictEqual(open[0].events, 1);
    assert.notStrictEqual(open[0].id, caseId);

    const overview = await abuse.overview();
    assert.strictEqual(overview.review.open, 1);
    assert.strictEqual(overview.review.acknowledged, 1);
});

t.test('disposition validation: bad status 422, unknown case 404, bad id 422', async () => {
    await clear();
    const abuse = makeAbuse();
    await assert.rejects(() => abuse.disposeCase({ id: 1, status: 'open', by: 'x' }), (e) => e.status === 422 && e.code === 'abuse.review_status');
    await assert.rejects(() => abuse.disposeCase({ id: 9999, status: 'dismissed', by: 'x' }), (e) => e.status === 404 && e.code === 'abuse.review_not_found');
    await assert.rejects(() => abuse.disposeCase({ id: 'abc', status: 'dismissed', by: 'x' }), (e) => e.status === 422);
});

t.test('the console routes list cases and record a disposition under the write cap', async () => {
    await clear();
    const abuse = makeAbuse();
    await throttleOnce(abuse, 'http');
    const review = await abuse.reviewCases({});
    const caseId = review.cases[0].id;
    const app = express();
    const auth = { requireCap: () => (req, _res, next) => { req.principal = { sub: 'svc:exchange' }; req.ov = { traceId: 'trace-test' }; next(); } };
    app.use(consoleDataRouter({
        db: tdb.db, registry: { ...registry, async listProviders() { return []; }, async listModels() { return []; } },
        pool: {}, quotas: {}, cache: {}, runs: {}, auth, abuse,
        ops: { async providerView(p) { return { key: p.key }; } },
        settings: {}, fetchImpl: async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
    }));
    const server = createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const list = await fetch(`${base}/api/v1/admin/console/abuse-review?status=open`);
        assert.strictEqual(list.status, 200);
        const listBody = await list.json();
        assert.strictEqual(listBody.cases.length, 1);
        assert.strictEqual(listBody.cases[0].id, caseId);
        const bad = await fetch(`${base}/api/v1/admin/console/abuse-review/${caseId}/disposition`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'shrug' }) });
        assert.strictEqual(bad.status, 422);
        const done = await fetch(`${base}/api/v1/admin/console/abuse-review/${caseId}/disposition`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'escalated', note: 'hosting ASN pattern' }) });
        const doneBody = await done.json();
        assert.strictEqual(done.status, 200, JSON.stringify(doneBody));
        assert.strictEqual(doneBody.status, 'escalated');
        const after = await abuse.reviewCases({});
        assert.strictEqual(after.cases[0].status, 'escalated');
        assert.strictEqual(after.cases[0].note, 'hosting ASN pattern');
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});

t.test('stop', async () => { await tdb.close(); });
t.run();
