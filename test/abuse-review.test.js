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

function makeAbuse(overrides = {}, extra = {}) {
    const env = { ...BASE, ...overrides };
    return createAbuse({ db: tdb.db, config: load(env), env, clock, log: silent, registry, community: { kudosBonus: async () => 0 }, ...extra });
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

    // Overview review counts are served from the background-refreshed cache: poll until it lands.
    let overview;
    for (let i = 0; i < 50; i++) { overview = await abuse.overview(); if (overview.review.open === 1) break; await new Promise((r) => setTimeout(r, 20)); }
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
    let pruned = await abuse.prune();
    assert.strictEqual(pruned.review_cases, 0, 'a case reviewed just now is retained however old its last event was');
    await tdb.db.prepare('UPDATE abuse_review_cases SET reviewed_at = ? WHERE id = ?').run(new Date(now - 100 * 86400000).toISOString(), caseId);
    pruned = await abuse.prune();
    assert.ok(pruned.review_cases >= 1, 'a disposed case past retention (from disposition time) is pruned: ' + JSON.stringify(pruned));
    const left = await abuse.reviewCases({});
    assert.strictEqual(left.cases.length, 1, 'only the fresh open case remains');
    assert.strictEqual(left.cases[0].status, 'open');
});

const pending = () => {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    return { promise, resolve };
};
async function bounded(work, message) {
    let timeout;
    try {
        return await Promise.race([work, new Promise((_, fail) => {
            timeout = setTimeout(() => fail(new Error(message)), 2_500);
        })]);
    } finally { clearTimeout(timeout); }
}
const facts = { reason: 'velocity', kind: 'asn', asn: 64501, tier: 'new' };
const at = (dd) => `2026-11-${String(dd).padStart(2, '0')}T00:00:00.000Z`;

t.test('the single-connection fixture never starts optional case I/O from either 429 or the legacy overview', async () => {
    await clear();
    let optionalQueries = 0;
    const db = {
        prepare(sql) {
            if (sql.includes('abuse_review_cases')) optionalQueries++;
            return tdb.db.prepare(sql);
        },
        tx: (...args) => tdb.db.tx(...args),
    };
    const abuse = makeAbuse({ AI_ABUSE_RATE_PER_MIN: '2' }, { db });
    try {
        const request = { deviceHash: abuse._test.keyed('device', 'rate-fixture') };
        const admit = () => abuse.admit({ ctx: { requesterType: 'user', requesterId: USER(2) }, request, free: true });
        await admit(); await admit();
        await assert.rejects(admit, (e) => e.code === 'ai.rate_limited');
        await throttleOnce(abuse, 'velocity-fixture');
        for (let i = 0; i < 2; i++) assert.deepStrictEqual((await abuse.overview()).review, {});
        assert.strictEqual(optionalQueries, 0, 'neither foreground path issues any optional SQL on the embedded lane');
        assert.deepStrictEqual(audits.map((a) => a[1]), ['abuse.rate_limited', 'abuse.throttled'], 'the legacy audit still records both');
        const real = await abuse.reviewCases();
        assert.deepStrictEqual(real.counts, { open: 2 }, 'the explicit queue flushes and lists both');
        assert.deepStrictEqual((await abuse.overview()).review, real.counts, 'legacy overview uses the published snapshot');
    } finally { await abuse.stopReview?.(); }
});

t.test('a held optional write and read cannot delay either throttle or a later overview; refreshes coalesce and cannot publish stale counts', async () => {
    await clear();
    const startedWrite = pending(), releaseWrite = pending(), startedRead = pending(), releaseRead = pending(), readSettled = pending();
    let writes = 0, counts = 0, concurrently = 0, maxConcurrent = 0;
    const reviewDb = { async tx(fn) {
        maxConcurrent = Math.max(maxConcurrent, ++concurrently);
        try {
            return await fn({ prepare(sql) {
                if (sql.includes('set_config')) return { get: async () => null };
                const stmt = tdb.db.prepare(sql);
                if (sql.startsWith('INSERT INTO abuse_review_cases')) return { async get(...args) {
                    if (++writes === 1) { startedWrite.resolve(); await releaseWrite.promise; }
                    return await stmt.get(...args);
                } };
                if (sql.includes('GROUP BY status')) return { async all() {
                    const snapshot = await stmt.all();
                    counts++; startedRead.resolve();
                    await releaseRead.promise;
                    readSettled.resolve();
                    return snapshot;
                } };
                return stmt;
            } });
        } finally { concurrently--; }
    } };
    const abuse = makeAbuse({ AI_ABUSE_RATE_PER_MIN: '2' }, { reviewDb });
    try {
        await abuse._test.audit('abuse.throttled', facts);
        await bounded(startedWrite.promise, 'isolated review worker never began the write');
        await bounded((async () => {
            const request = { deviceHash: abuse._test.keyed('device', 'rate-while-review-is-busy') };
            const admit = () => abuse.admit({ ctx: { requesterType: 'user', requesterId: USER(2) }, request, free: true });
            await admit(); await admit();
            await assert.rejects(admit, (e) => e.code === 'ai.rate_limited');
            await throttleOnce(abuse, 'velocity-while-review-is-busy');
            assert.deepStrictEqual((await abuse.overview()).review, {});
        })(), 'foreground paths were trapped behind the held optional write');
        assert.strictEqual(writes, 1);
        releaseWrite.resolve();
        await bounded(startedRead.promise, 'isolated counts read never began');
        await bounded(Promise.all(Array.from({ length: 8 }, () => abuse.overview())), 'overview was trapped behind the held optional count read');
        assert.strictEqual(counts, 1, 'all overlapping overviews share the same optional refresh');
        const listing = await abuse.reviewCases();
        await abuse.disposeCase({ id: listing.cases[0].id, status: 'acknowledged', by: 'usr_operator' });
        const withDecision = await abuse.reviewCases();
        assert.strictEqual(withDecision.counts.acknowledged, 1);
        releaseRead.resolve();
        await bounded(readSettled.promise, 'the old counts query never returned');
        for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
        const later = (await abuse.overview()).review;
        assert.strictEqual(later.acknowledged, 1, 'the old background snapshot did not overwrite the newer disposition counts');
        assert.strictEqual(counts, 1);
        assert.strictEqual(maxConcurrent, 1);
    } finally {
        releaseWrite.resolve(); releaseRead.resolve();
        await abuse.stopReview?.();
    }
});

t.test('the optional backlog is bounded and does not submit parallel work under load or requeue after shutdown', async () => {
    await clear();
    const began = pending(), release = pending(), warnings = [];
    let writes = 0;
    const reviewDb = { tx: (fn) => fn({ prepare: (sql) => ({ async get() {
        if (sql.includes('set_config')) return null;
        writes++; began.resolve();
        await release.promise;
        return { id: 1 };
    } }) }) };
    const abuse = makeAbuse({}, { reviewDb, log: { ...silent, warn: (msg) => warnings.push(msg) } });
    try {
        await abuse._test.audit('abuse.throttled', facts);
        await bounded(began.promise, 'first optional write never began');
        await Promise.all(Array.from({ length: 400 }, () => abuse._test.audit('abuse.throttled', facts)));
        assert.strictEqual(writes, 1, 'the held statement does not fan out in the pool');
        assert.strictEqual(audits.length, 401, 'all original audit rows were requested');
        assert.strictEqual(warnings.filter((line) => /backlog full/.test(line)).length, 1);
        const stopped = abuse.stopReview();
        release.resolve();
        await bounded(stopped, 'stop failed to settle the running job');
        await abuse._test.audit('abuse.throttled', facts);
        await new Promise((done) => setImmediate(done));
        assert.strictEqual(writes, 1, 'shutdown does not start the buffered jobs or accept new ones');
    } finally { release.resolve(); await abuse.stopReview?.(); }
});

t.test('ordinary overlapping upserts preserve earliest time, latest booleans and each latest known optional fact', async () => {
    await clear();
    const abuse = makeAbuse();
    const write = (day, extra) => abuse._test.writeReviewCase(tdb.db, {
        ...facts, action: 'abuse.throttled', at: at(day), ...extra,
    });
    try {
        const latest = await write(8, { hosting: true, shared: true, trace: 'latest-known-trace', accounts: 8 });
        await Promise.all([
            write(4, { hosting: false, shared: false, trace: 'old-trace', accounts: 4 }),
            write(9, { hosting: false, shared: true, trace: null, accounts: null }),
            write(7, { hosting: true, shared: false, trace: 'intermediate-trace', accounts: 7 }),
            write(10, { hosting: false, shared: false, trace: null, accounts: 10 }),
        ]);
        const { cases } = await abuse.reviewCases();
        assert.strictEqual(cases.length, 1);
        const r = cases[0];
        assert.deepStrictEqual([r.id, r.events, r.first_at, r.last_at, r.hosting, r.shared, r.trace, r.accounts],
            [latest, 5, at(4), at(10), false, false, 'latest-known-trace', 10]);
        // Ancillary facts are allowed to arrive late when that fact has no newer non-null value.
        await Promise.all([write(11, { accounts: null, trace: 'latest-trace' }), write(6, { accounts: 6, trace: 'old' })]);
        assert.deepStrictEqual((await abuse.reviewCases()).cases.map((x) => [x.events, x.trace, x.accounts]),
            [[7, 'latest-trace', 10]]);
    } finally { await abuse.stopReview?.(); }
});

t.test('migration 0112 folds keeper and duplicates by event time, does not expose folded rows or re-count them', async () => {
    await clear();
    const db = tdb.db;
    // Run DDL only on this test schema's owner connection, never the serving role.
    const owner = tdb.directUrl ? require('openvibe-sdk/db').createDb({ url: tdb.directUrl, service: 'ai-review-migrate-test', max: 1, log: silent }) : db;
    let keeperA, foldedA, keeperB, dismissed;
    try {
        await owner.prepare('DROP INDEX IF EXISTS uq_abuse_review_open_signal').run();
        const ins = async (asn, events, hosting, shared, trace, accounts, first, last, status = 'open') => owner.prepare(
            `INSERT INTO abuse_review_cases (kind, reason, asn, tier, hosting, shared, accounts, trace, status, events, first_at, last_at)
             VALUES ('asn', 'velocity', ?, 'new', ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`)
            .get(asn, hosting, shared, accounts, trace, status, events, at(first), at(last));
        keeperA = await ins(64502, 2, 0, 1, 'keeper-newest', 11, 4, 10);
        foldedA = await ins(64502, 3, 1, 0, 'old', 4, 1, 7);
        await ins(64502, 4, 1, 0, null, null, 3, 8);
        keeperB = await ins(64503, 1, 1, 0, 'very-old', 5, 3, 4);
        await ins(64503, 2, 0, 1, null, 23, 2, 11);
        await ins(64503, 3, 1, 0, 'latest-known', 6, 1, 6);
        dismissed = await ins(64503, 8, 1, 0, 'old-dismissed', 2, 3, 4, 'dismissed');
        const sql = require('fs').readFileSync(require('path').join(__dirname, '..', 'migrations', '0112_abuse_review_signal_key.sql'), 'utf8');
        await owner.exec(sql);
        await owner.exec(sql);
    } finally {
        if (owner !== db) await owner.close();
    }
    const rows = await db.prepare('SELECT * FROM abuse_review_cases ORDER BY id').all();
    const open = rows.filter((r) => r.status === 'open');
    assert.deepStrictEqual(open.map((r) => [Number(r.id), Number(r.events), r.first_at, r.last_at, Number(r.hosting), Number(r.shared), r.trace, Number(r.accounts)]),
        [[Number(keeperA.id), 9, at(1), at(10), 0, 1, 'keeper-newest', 11], [Number(keeperB.id), 6, at(1), at(11), 0, 1, 'latest-known', 23]]);
    const folded = rows.filter((r) => r.status === 'folded');
    assert.deepStrictEqual(folded.map((r) => [Number(r.folded_into), r.reviewed_at, r.reviewed_by]),
        [[Number(keeperA.id), null, null], [Number(keeperA.id), null, null], [Number(keeperB.id), null, null], [Number(keeperB.id), null, null]]);
    const abuse = makeAbuse();
    assert.deepStrictEqual((await abuse.reviewCases()).counts, { open: 2, dismissed: 1 });
    assert.deepStrictEqual((await abuse.reviewCases({ status: 'dismissed' })).cases.map((r) => r.id), [Number(dismissed.id)]);
    assert.strictEqual((await abuse.reviewCases({ status: 'folded' })).cases.length, 0);
    await assert.rejects(() => abuse.disposeCase({ id: foldedA.id, status: 'dismissed', by: 'usr_operator' }),
        (e) => e.status === 404 && e.code === 'abuse.review_not_found');
    await abuse.stopReview?.();
});

t.test('stop', async () => { await tdb.close(); });
t.run();
