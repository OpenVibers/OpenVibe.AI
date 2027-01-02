'use strict';
const { closeFixtureServer } = require('./helpers/waits');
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

    now++; // This is a new observation after the recorded millisecond boundary.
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
    // A first-party service other than Exchange: only Exchange's service may name the person who acted (next test).
    const auth = { requireCap: () => (req, _res, next) => { req.principal = { sub: 'svc:live' }; req.ov = { traceId: 'trace-test' }; next(); } };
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
        assert.strictEqual(forgedBody.reviewed_by, 'svc:live', 'reviewed_by is the verified principal, never the supplied header');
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
        await closeFixtureServer(server);
    }
});

t.test('a disposition from Exchange names the owner it verified, and only Exchange may name one', async () => {
    await clear();
    const abuse = makeAbuse();
    const OWNER = USER(7);
    // Each request says which principal the token carried: Exchange's service or another first-party service.
    const auth = { requireCap: () => (req, _res, next) => { req.principal = { sub: req.get('x-test-principal') }; req.ov = { traceId: 'trace-owner' }; next(); } };
    const app = express();
    app.use(consoleDataRouter({
        db: tdb.db, registry: { ...registry, async listProviders() { return []; }, async listModels() { return []; } },
        pool: {}, quotas: {}, cache: {}, runs: {}, auth, abuse,
        ops: { async providerView(p) { return { key: p.key }; } },
        settings: {}, fetchImpl: async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
    }));
    const server = createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const signals = [64601, 64602, 64603, 64604, 64605];
    for (const asn of signals) await abuse._test.audit('abuse.throttled', { reason: 'velocity', kind: 'asn', asn, tier: null });
    const ids = Object.fromEntries((await abuse.reviewCases({ status: 'open' })).cases.map((c) => [c.asn, c.id]));
    const dispose = async (asn, headers) => {
        const res = await fetch(`${base}/api/v1/admin/console/abuse-review/${ids[asn]}/disposition`, {
            method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ status: 'acknowledged', note: 'seen' }) });
        const body = await res.json();
        assert.strictEqual(res.status, 200, JSON.stringify(body));
        return body;
    };
    try {
        // The headers Exchange actually sends here (OpenVibe.Exchange server/http/console.js POST /console/abuse/review/:id
        // passes subject only, and its client adds X-OV-Role only when a role is passed): the case and its audit row
        // name that person.
        const owned = await dispose(64601, { 'x-test-principal': 'svc:exchange', 'x-ov-subject': OWNER });
        assert.strictEqual(owned.reviewed_by, OWNER);
        const stored = (await abuse.reviewCases({})).cases.find((c) => c.id === ids[64601]);
        assert.strictEqual(stored.reviewed_by, OWNER, 'the stored case names the person, not the Exchange service');
        const row = audits.find((a) => a[1] === 'abuse.review_disposed' && a[3] === String(ids[64601]));
        assert.ok(row, 'the disposition is audited');
        assert.strictEqual(row[0], OWNER, 'the audit row names the person who acted');
        // A future Exchange that also says the owner role it verified: still that person.
        assert.strictEqual((await dispose(64605, { 'x-test-principal': 'svc:exchange', 'x-ov-subject': OWNER, 'x-ov-role': 'owner' })).reviewed_by, OWNER);
        // Exchange saying the person is not the owner, or naming an id that is not a person's: the service itself.
        assert.strictEqual((await dispose(64602, { 'x-test-principal': 'svc:exchange', 'x-ov-subject': OWNER, 'x-ov-role': 'staff' })).reviewed_by, 'svc:exchange');
        assert.strictEqual((await dispose(64603, { 'x-test-principal': 'svc:exchange', 'x-ov-subject': 'svc:live' })).reviewed_by, 'svc:exchange');
        // Any other service that sends the same headers is recorded as itself: only Exchange verifies the owner.
        assert.strictEqual((await dispose(64604, { 'x-test-principal': 'svc:live', 'x-ov-subject': OWNER, 'x-ov-role': 'owner' })).reviewed_by, 'svc:live');
        // The GPU supply gate is unchanged: Exchange naming a person without the owner role is refused there.
        const gpu = await fetch(`${base}/api/v1/admin/console/gpu-policy/default`, {
            method: 'POST', headers: { 'content-type': 'application/json', 'x-test-principal': 'svc:exchange', 'x-ov-subject': OWNER }, body: '{}' });
        assert.strictEqual(gpu.status, 403);
        assert.strictEqual((await gpu.json()).code, 'gpu.owner_only');
    } finally {
        await closeFixtureServer(server);
    }
});

t.test('concurrent first events open exactly one case per signal (null ASN/tier included)', async () => {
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
async function bounded(work, message, ms = 2_500) {
    let timeout;
    try {
        return await Promise.race([work, new Promise((_, fail) => {
            timeout = setTimeout(() => fail(new Error(message)), ms);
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
        for (let i = 0; i < 2; i++) assert.deepStrictEqual((await abuse.overview()).review, null, 'never counted: unknown, not an empty queue');
        assert.strictEqual(optionalQueries, 0, 'neither foreground path issues any optional SQL on the embedded lane');
        assert.deepStrictEqual(audits.map((a) => a[1]), ['abuse.rate_limited', 'abuse.throttled'], 'the legacy audit still records both');
        const real = await abuse.reviewCases();
        assert.deepStrictEqual(real.counts, { open: 2 }, 'the explicit queue flushes and lists both');
        assert.deepStrictEqual((await abuse.overview()).review, real.counts, 'legacy overview uses the published snapshot');
    } finally { await abuse.stopReview?.(); }
});

// The overview's bounded wait for fresh counts must hold the process up: with an unref'd wait timer and the unref'd
// review worker, a view with nothing else alive never answered and the process quietly exited 0 mid-suite.
t.test('a view waiting for fresh counts answers even when nothing else keeps the process up', async () => {
    await clear();
    const before = makeAbuse();
    await before._test.audit('abuse.throttled', { ...facts, asn: 64530 });
    await before.reviewCases();
    await before.stopReview();
    const abuse = makeAbuse({}, { reviewDb: { tx: (fn, options) => tdb.db.tx(fn, options) } });
    let onDrain;
    const drained = new Promise((_, fail) => {
        onDrain = () => { process.exitCode = 1; fail(new Error('the event loop drained while the overview waited')); };
    });
    process.once('beforeExit', onDrain);
    try {
        // Asked from an immediate callback (as the review worker's own wake-ups run), so the worker's unref'd wake-up
        // lands in the next loop turn, after the check for anything still keeping the process alive.
        const view = await Promise.race([new Promise((resolve) => setImmediate(() => resolve(abuse.overview()))), drained]);
        assert.deepStrictEqual(view.review, { open: 1 });
    } finally { process.removeListener('beforeExit', onDrain); await abuse.stopReview(); }
});

t.test('a held optional write and read cannot delay either throttle or a later overview; refreshes coalesce and cannot publish stale counts', async () => {
    await clear();
    const startedWrite = pending(), releaseWrite = pending(), startedRead = pending(), releaseRead = pending(), readSettled = pending();
    let writes = 0, written = 0, counts = 0, concurrently = 0, maxConcurrent = 0;
    // Each committed review write, so the test waits for the backlog to land rather than for a guessed number of
    // loop turns: on PostgreSQL a write is several round trips and outlasted the three turns this test once waited.
    const committed = [];
    const allWritten = (n) => new Promise((resolve) => { committed.push({ n, resolve }); });
    const reviewDb = { async tx(fn) {
        maxConcurrent = Math.max(maxConcurrent, ++concurrently);
        let wrote = false;
        try {
            return await fn({ prepare(sql) {
                if (sql.includes('set_config')) return { get: async () => null };
                const stmt = tdb.db.prepare(sql);
                if (sql.startsWith('INSERT INTO abuse_review_cases')) return { async get(...args) {
                    wrote = true;
                    if (++writes === 1) { startedWrite.resolve(); await releaseWrite.promise; }
                    // A network database: the later writes take more loop turns than the embedded one would.
                    else for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
                    return await stmt.get(...args);
                } };
                if (sql.includes('GROUP BY status')) return { async all() {
                    // Counted as it begins: a view waits only a bounded moment for its read, which may still be running.
                    counts++;
                    const snapshot = await stmt.all();
                    startedRead.resolve();
                    await releaseRead.promise;
                    readSettled.resolve();
                    return snapshot;
                } };
                return stmt;
            } });
        } finally {
            concurrently--;
            if (wrote) { written++; for (const w of committed) if (written >= w.n) w.resolve(); }
        }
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
            assert.deepStrictEqual((await abuse.overview()).review, null, 'never counted: unknown, not an empty queue');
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
        // Every throttle and rate limit above queued one review write; wait until all of them committed, then one
        // turn for the worker to record the new version and go idle.
        const queued = audits.filter((a) => a[1] === 'abuse.throttled' || a[1] === 'abuse.rate_limited').length;
        assert.strictEqual(queued, 3, 'the fixture throttle, the rate limit and the velocity throttle');
        await bounded(allWritten(queued), 'the queued review writes never committed', 10_000);
        await new Promise((r) => setImmediate(r));
        const later = (await abuse.overview()).review;
        assert.strictEqual(later.acknowledged, 1, 'the old background snapshot did not overwrite the newer disposition counts');
        assert.strictEqual(counts, 2, 'cases were written since the last count, so the later view read once more, and only once');
        assert.strictEqual(maxConcurrent, 1);
    } finally {
        releaseWrite.resolve(); releaseRead.resolve();
        await abuse.stopReview?.();
    }
});

// The recheck of #961: with the dedicated review connection (production), the overview answered the counts read at
// the previous page view: none at all after a restart, and the old ones for 5 s after a disposition.
t.test('the overview counts the queue as it is now: the first view after a restart and right after a disposition', async () => {
    await clear();
    const before = makeAbuse();
    await before._test.audit('abuse.throttled', { ...facts, asn: 64510 });
    await before._test.audit('abuse.throttled', { ...facts, asn: 64511 });
    const { cases, counts } = await before.reviewCases();
    assert.deepStrictEqual(counts, { open: 2 });
    await before.stopReview();
    const restarted = makeAbuse({}, { reviewDb: { tx: (fn, options) => tdb.db.tx(fn, options) } });
    try {
        assert.deepStrictEqual((await restarted.overview()).review, { open: 2 }, 'the first view after a restart shows the open cases');
        await restarted.disposeCase({ id: cases[0].id, status: 'dismissed', by: 'usr_operator' });
        assert.deepStrictEqual((await restarted.overview()).review, { open: 1, dismissed: 1 }, 'a view right after a disposition counts it');
    } finally { await restarted.stopReview(); }
});

// A disposition that lands while a count is being read makes that read stale and it is not published. A view that
// joined that read must not answer the older counts (none at all after a restart): the worker reads once more.
t.test('a view that joins a count read made stale by a disposition answers the counts after it', async () => {
    await clear();
    const before = makeAbuse();
    await before._test.audit('abuse.throttled', { ...facts, asn: 64520 });
    await before._test.audit('abuse.throttled', { ...facts, asn: 64521 });
    const { cases } = await before.reviewCases();
    await before.stopReview();
    let hold = null;
    const readDone = pending(), secondAtCounts = pending();
    const reviewDb = { tx: async (fn, options) => {
        const out = await tdb.db.tx(fn, options);
        if (hold) { const gate = hold; hold = null; readDone.resolve(); await gate.promise; }
        return out;
    } };
    let watchPow = false;
    const db = Object.create(tdb.db);
    db.prepare = (sql) => {
        const statement = tdb.db.prepare(sql);
        if (!watchPow || !/FROM abuse_pow WHERE used_at/.test(sql)) return statement;
        return { get: async (...args) => { const row = await statement.get(...args); secondAtCounts.resolve(); return row; } };
    };
    const restarted = makeAbuse({}, { db, reviewDb });
    const release = pending();
    hold = release;
    try {
        const first = restarted.overview();
        await readDone.promise;
        await restarted.disposeCase({ id: cases[0].id, status: 'dismissed', by: 'usr_operator' });
        watchPow = true;
        const second = restarted.overview();
        await secondAtCounts.promise;
        await new Promise((resolve) => setImmediate(resolve));
        release.resolve();
        assert.deepStrictEqual((await second).review, { open: 1, dismissed: 1 }, 'the view after the disposition counts it, not the stale read');
        await first;
    } finally { release.resolve(); await restarted.stopReview(); }
});

// A count that could not be read is unknown, not zero: after a restart with the review database down (or slower than
// the overview's wait), the overview answered "review": {}, an empty queue, while cases were open. And the last counts,
// served when a fresh read does not arrive in time, carry the time they were read rather than passing for now.
t.test('an unreadable or late count is shown as unknown or dated, never as an empty queue', async () => {
    await clear();
    const before = makeAbuse();
    await before._test.audit('abuse.throttled', { ...facts, asn: 64540 });
    await before._test.audit('abuse.throttled', { ...facts, asn: 64541 });
    const { cases } = await before.reviewCases();
    await before.stopReview();
    let mode = 'down';
    const held = pending();
    const reviewDb = { tx: async (fn, options) => {
        if (mode === 'down') throw new Error('connect ECONNREFUSED');
        if (mode === 'held') await held.promise;
        return await tdb.db.tx(fn, options);
    } };
    const restarted = makeAbuse({}, { reviewDb });
    const start = now;
    try {
        const down = await restarted.overview();
        assert.strictEqual(down.review, null, 'the review database is down after a restart: the counts are unknown, not {}');
        assert.strictEqual(down.review_as_of, null);
        mode = 'up';
        const up = await restarted.overview();
        assert.deepStrictEqual(up.review, { open: 2 });
        assert.strictEqual(up.review_as_of, new Date(start).toISOString(), 'fresh counts carry the time they were read');
        now += 60_000;
        await restarted.disposeCase({ id: cases[0].id, status: 'dismissed', by: 'usr_operator' });
        mode = 'held';
        const late = await restarted.overview();
        assert.deepStrictEqual(late.review, { open: 2 }, 'the fresh read did not arrive in time: the last counts');
        assert.strictEqual(late.review_as_of, new Date(start).toISOString(), 'the last counts say when they were read, not now');
    } finally { now = start + 60_000; held.resolve(); await restarted.stopReview(); }
});

t.test('the optional backlog is bounded and does not submit parallel work under load or requeue after shutdown', async () => {
    await clear();
    const began = pending(), release = pending(), warnings = [];
    let writes = 0;
    const reviewDb = { tx: (fn) => fn({ prepare: (sql) => ({ async get() {
        if (sql.includes('set_config') || sql.includes('pg_advisory_xact_lock') || sql.startsWith('SELECT 1 FROM abuse_review_cases')) return null;
        assert.ok(sql.startsWith('INSERT INTO abuse_review_cases'), 'count actual writes, not optional guard queries');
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

// Open-case selection may see either worker's queued write first. Hold the old observations
// outside the real transaction, not inside the SQL result. A second process-shaped handle
// provides the ordinary console disposition while the first worker's write is still pending.
for (const mode of ['embedded', 'dedicated']) for (const successorFirst of [false, true]) {
    t.test(mode + ' considers event time when delayed events write ' + (successorFirst ? 'after' : 'before') + ' a successor', async () => {
        await clear();
        const atStart = now, cutoff = atStart + 200, freshAt = cutoff + 50, newestAt = freshAt + 40;
        const observe = (abuse, when, trace, accounts, flags = {}) => {
            now = when;
            return abuse._test.audit('abuse.throttled', { ...facts, ...flags, trace, accounts });
        };
        const original = makeAbuse();
        const entered = pending(), release = pending(), drained = pending();
        let completed = 0;
        const reviewDb = mode === 'dedicated' ? {
            async tx(fn, options) {
                entered.resolve();
                await release.promise;
                try { return await tdb.db.tx(fn, options); }
                finally { if (++completed === 2) drained.resolve(); }
            },
        } : null;
        const delayed = makeAbuse({}, { reviewDb });
        const listed = async () => (await original.reviewCases()).cases;
        try {
            await observe(original, atStart, 'original-first', 1, { hosting: true });
            await observe(original, atStart + 35, 'original-last', 2, { shared: true });
            const before = (await listed())[0];
            assert.strictEqual(before.events, 2, 'the observed pre-disposition events fold before review');
            assert.strictEqual(before.trace, 'original-last');
            await observe(delayed, cutoff - 10, 'not-yet-written', 70, { hosting: true });
            await observe(delayed, cutoff, 'same-millisecond', 80, { hosting: true });
            if (reviewDb) await bounded(entered.promise, 'dedicated worker did not reach the hold');

            now = cutoff;
            const decision = await original.disposeCase({
                id: before.id, status: 'dismissed', by: 'usr_operator', note: 'checked these facts', trace: 'decision-audit',
            });
            assert.strictEqual(decision.reviewed_at, new Date(cutoff).toISOString());

            if (successorFirst) {
                await observe(original, freshAt, 'fresh-trace', 3, { shared: true });
            }
            const beforeDelayed = await listed();
            const savedReview = beforeDelayed.find((r) => r.id === before.id);
            assert.deepStrictEqual(savedReview, {
                ...before, status: 'dismissed', note: 'checked these facts', reviewed_by: 'usr_operator', reviewed_at: decision.reviewed_at,
            }, 'the reviewed facts and decision form one snapshot');

            release.resolve();
            if (reviewDb) await bounded(drained.promise, 'dedicated worker did not finish both delayed events');
            else await delayed.reviewCases();
            assert.deepStrictEqual(await listed(), beforeDelayed, 'older and equal events change neither the reviewed case nor any successor');
            if (!successorFirst) await observe(original, freshAt, 'fresh-trace', 3, { shared: true });
            await observe(original, newestAt, null, 4, { hosting: true });
            const [successor, reviewed] = await listed();
            assert.notStrictEqual(successor.id, before.id);
            assert.deepStrictEqual([successor.status, successor.events, successor.first_at, successor.last_at,
                successor.hosting, successor.shared, successor.trace, successor.accounts],
                ['open', 2, new Date(freshAt).toISOString(), new Date(newestAt).toISOString(), true, false, 'fresh-trace', 4],
                'only genuinely newer observations enter the successor and keep per-field latest facts');
            assert.deepStrictEqual(reviewed, savedReview);
            assert.deepStrictEqual(audits.filter((a) => a[1] === 'abuse.throttled').map((a) => a[4].trace),
                ['original-first', 'original-last', 'not-yet-written', 'same-millisecond', 'fresh-trace', null],
                'all signals remain in the existing audit irrespective of review-write order');
            assert.strictEqual(audits.filter((a) => a[1] === 'abuse.review_disposed' && a[4].trace === 'decision-audit').length, 1);
        } finally {
            release.resolve();
            await delayed.stopReview?.();
            await original.stopReview?.();
            now = atStart;
        }
    });
}

t.test('a worker writing during a disposition decides against its committed boundary', async () => {
    await clear();
    const atStart = now;
    const dispositionWriting = pending(), releaseDisposition = pending(), workerWriting = pending(), drained = pending();
    const pg = process.env.AI_TEST_STORE === 'pg';
    const operator = makeAbuse({}, { registry: { async audit(...args) {
        if (args[1] === 'abuse.review_disposed') {
            dispositionWriting.resolve();
            await releaseDisposition.promise;
        }
        await registry.audit(...args);
    } } });
    // On native PostgreSQL, let the worker issue its first actual query while the disposition's
    // transaction is open. The single-connection embedded fixture instead queues the transaction.
    const reviewDb = { async tx(fn, options) {
        if (!pg) workerWriting.resolve();
        try {
            return await tdb.db.tx((tx) => fn({ prepare(sql) {
                const stmt = tx.prepare(sql);
                if (!pg || sql.includes('set_config')) return stmt;
                return { get(...args) {
                    const result = stmt.get(...args);
                    workerWriting.resolve();
                    return result;
                } };
            } }), options);
        } finally { drained.resolve(); }
    } };
    const worker = makeAbuse({}, { reviewDb });
    let disposition;
    try {
        await operator._test.audit('abuse.throttled', { ...facts, trace: 'first' });
        const open = (await operator.reviewCases()).cases[0];
        now = atStart + 100;
        disposition = operator.disposeCase({ id: open.id, status: 'acknowledged', by: 'usr_operator' });
        await bounded(dispositionWriting.promise, 'disposition did not write inside its transaction');
        await worker._test.audit('abuse.throttled', { ...facts, trace: 'during-disposition' });
        await bounded(workerWriting.promise, 'worker did not reach its write while the decision was uncommitted');
        releaseDisposition.resolve();
        await bounded(disposition, 'disposition did not commit');
        await bounded(drained.promise, 'worker did not finish after the decision committed');
        const { cases, counts } = await operator.reviewCases();
        assert.deepStrictEqual(counts, { acknowledged: 1 });
        assert.deepStrictEqual([cases[0].id, cases[0].events, cases[0].trace], [open.id, 1, 'first']);
        assert.ok(audits.some((a) => a[1] === 'abuse.throttled' && a[4].trace === 'during-disposition'));
    } finally {
        releaseDisposition.resolve();
        if (disposition) await disposition.catch(() => {});
        await worker.stopReview?.();
        await operator.stopReview?.();
        now = atStart;
    }
});

t.test('ordinary overlapping upserts preserve earliest time, latest booleans and each latest known optional fact', async () => {
    await clear();
    const abuse = makeAbuse();
    const write = (day, extra) => tdb.db.tx((tx) => abuse._test.writeReviewCase(tx, {
        ...facts, action: 'abuse.throttled', at: at(day), ...extra,
    }));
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
