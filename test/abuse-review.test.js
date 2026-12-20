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
let auditThrows = false;
const registry = { audit: async (...args) => { if (auditThrows) throw new Error('audit write boom'); audits.push(args); } };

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
        // A forged x-ov-subject header must not attribute the review: reviewed_by is the authenticated principal.
        await abuse._test.audit('abuse.throttled', { reason: 'velocity', kind: 'device', asn: null, tier: null });
        const review2 = await abuse.reviewCases({ status: 'open' });
        const second = review2.cases.find((c) => c.id !== caseId);
        assert.ok(second, 'a second open case exists for the forged-header check');
        const forged = await fetch(`${base}/api/v1/admin/console/abuse-review/${second.id}/disposition`, {
            method: 'POST', headers: { 'content-type': 'application/json', 'x-ov-subject': 'usr_01JAB2C3D4E5F6G7H8J9K0MN99' }, body: JSON.stringify({ status: 'dismissed' }) });
        const forgedBody = await forged.json();
        assert.strictEqual(forged.status, 200, JSON.stringify(forgedBody));
        assert.strictEqual(forgedBody.reviewed_by, 'svc:exchange', 'reviewed_by is the verified principal, never the supplied header');
        const done = await fetch(`${base}/api/v1/admin/console/abuse-review/${caseId}/disposition`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'escalated', note: 'hosting ASN pattern' }) });
        const doneBody = await done.json();
        assert.strictEqual(done.status, 200, JSON.stringify(doneBody));
        assert.strictEqual(doneBody.status, 'escalated');
        const after = await abuse.reviewCases({});
        const disposed = after.cases.find((c) => c.id === caseId);
        assert.strictEqual(disposed.status, 'escalated');
        assert.strictEqual(disposed.note, 'hosting ASN pattern');
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});

t.test('concurrent first events open exactly one case per signal (null ASN/tier included); disposition races stay consistent', async () => {
    await clear();
    const abuse = makeAbuse();
    const fire = () => abuse._test.audit('abuse.throttled', { reason: 'velocity', kind: 'asn', asn: null, tier: null, hosting: true, trace: 't1' });
    await Promise.all(Array.from({ length: 10 }, fire));
    let review;
    for (let i = 0; i < 50; i++) {
        review = await abuse.reviewCases({});
        if (review.cases.filter((c) => c.status === 'open').length === 1 && review.cases[0].events >= 10) break;
        await new Promise((r) => setTimeout(r, 20));
    }
    const open = review.cases.filter((c) => c.status === 'open');
    assert.strictEqual(open.length, 1, 'exactly one open case for the null-ASN signal under concurrency');
    assert.strictEqual(open[0].events, 10, 'all ten concurrent events folded into the one case');
    assert.strictEqual(open[0].hosting, true, 'latest facts are kept on fold-in');
    const caseId = open[0].id;
    const [disp] = await Promise.allSettled([
        abuse.disposeCase({ id: caseId, status: 'dismissed', by: 'usr_operator' }),
        fire(),
    ]);
    // The racing event's case write is bounded (250 ms race in audit): poll until it lands. Two consistent
    // outcomes exist: the event folds into the case before the disposition locks (closed case carries all
    // 11 events, nothing open), or the disposition lands first and the event opens a fresh case. Either
    // way: at most one open case, and no event is ever lost.
    for (let i = 0; i < 100; i++) {
        review = await abuse.reviewCases({});
        const total = review.cases.reduce((n, c) => n + c.events, 0);
        if (total >= 11) break;
        await new Promise((r) => setTimeout(r, 25));
    }
    const openAfter = review.cases.filter((c) => c.status === 'open');
    assert.ok(openAfter.length <= 1, 'at most one open case survives the disposition race');
    assert.strictEqual(review.cases.reduce((n, c) => n + c.events, 0), 11, 'no event lost in the race');
    const closed = review.cases.find((c) => c.id === caseId);
    assert.ok(['dismissed', 'open'].includes(closed.status), 'the raced case is either disposed or still (only) open');
    if (closed.status === 'dismissed' && openAfter.length) assert.notStrictEqual(openAfter[0].id, caseId, 'a post-disposition event opened a fresh case');
    assert.strictEqual(disp.status, 'fulfilled', 'the disposition itself succeeds against the open case');
});

t.test('disposition: exact ids only, re-disposition conflicts, audit failure rolls back, retention prunes disposed cases', async () => {
    await clear();
    const abuse = makeAbuse();
    await abuse._test.audit('abuse.throttled', { reason: 'velocity', kind: 'asn', asn: 64500, tier: 'new' });
    const review = await abuse.reviewCases({});
    const caseId = review.cases[0].id;
    await assert.rejects(() => abuse.disposeCase({ id: caseId + '.5', status: 'dismissed', by: 'x' }), (e) => e.status === 422 && e.code === 'abuse.review_id', 'a fractional id is refused, never truncated onto a real case');
    await assert.rejects(() => abuse.disposeCase({ id: 1.5, status: 'dismissed', by: 'x' }), (e) => e.status === 422);
    await assert.rejects(() => abuse.disposeCase({ id: '1e1', status: 'dismissed', by: 'x' }), (e) => e.status === 422);
    await assert.rejects(() => abuse.disposeCase({ id: '12x', status: 'dismissed', by: 'x' }), (e) => e.status === 422);
    auditThrows = true;
    await assert.rejects(() => abuse.disposeCase({ id: caseId, status: 'dismissed', by: 'usr_operator' }), 'an audit failure aborts the disposition');
    auditThrows = false;
    let after = await abuse.reviewCases({});
    assert.strictEqual(after.cases[0].status, 'open', 'rolled back: the case is still open after the audit failure');
    const done = await abuse.disposeCase({ id: String(caseId), status: 'dismissed', by: 'usr_operator' });
    assert.strictEqual(done.status, 'dismissed');
    await assert.rejects(() => abuse.disposeCase({ id: caseId, status: 'acknowledged', by: 'usr_operator' }),
        (e) => e.status === 409 && e.code === 'abuse.review_conflict', 'a second disposition conflicts instead of rewriting history');
    await tdb.db.prepare('UPDATE abuse_review_cases SET last_at = ? WHERE id = ?').run(new Date(now - 100 * 86400000).toISOString(), caseId);
    await abuse._test.audit('abuse.throttled', { reason: 'velocity', kind: 'device', asn: null, tier: null });
    const pruned = await abuse.prune();
    assert.ok(pruned.review_cases >= 1, 'a disposed case past retention is pruned: ' + JSON.stringify(pruned));
    const left = await abuse.reviewCases({});
    assert.strictEqual(left.cases.length, 1, 'only the fresh open case remains');
    assert.strictEqual(left.cases[0].status, 'open');
});

t.test('stop', async () => { await tdb.close(); });
t.run();
