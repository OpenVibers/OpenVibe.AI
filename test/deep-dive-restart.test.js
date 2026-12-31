// ov-test: own-process
'use strict';
// A deep dive whose run a restart fails (runs.recoverInterrupted): no worker is left to write the dive's row, so the
// recovery ends it as failed (its running step failed, the run's error on it) and a design dive sends its
// ai.deep_dive.updated in the same transaction, so a service that follows those events hears it ended. A research
// dive ends too and sends none; a row its worker already ended keeps that end; a second recovery changes nothing;
// and an event that cannot be written rolls the run and the dive back together.
// The graceful restart (runs.drain) and the cancel too: a dive whose run a shutdown stops while it chooses ends failed
// (run.interrupted), never "cancelled"; one still queued at the shutdown, or cancelled while queued, ends with its run
// instead of saying queued for good; and dives a release before this one left waiting end at the next boot.
const assert = require('assert');
const contracts = require('openvibe-contracts');

process.env.EVENTS_URL = 'http://127.0.0.1:9';           // unreachable: rows stay in the outbox
process.env.OV_OAUTH_CLIENT_SECRET = 'ai-secret-for-tests';
process.env.OV_NETWORK_INTERNAL_URL = 'http://127.0.0.1:9';
const { boot, suite, tmpDir, request, token, trimProviders } = require('./helpers');

const t = suite('deep-dive-restart');
const USER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const id = (n) => `run_01JAB2C3D4E5F6G7H8J9K0MN${n}`;
const CHOOSING = id('A1'), QUEUED = id('A2'), RESEARCH = id('A3'), WRITTEN = id('A4'), PLAIN = id('A5'), ROLLBACK = id('A6');
let h;
let store;
let dir;

const outbox = async () => (await h.db.prepare('SELECT envelope FROM event_outbox ORDER BY id').all()).map((r) => (typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope));
const diveEvents = async (runId) => (await outbox()).filter((e) => e.event_type === 'ai.deep_dive.updated' && e.payload.run_id === runId);
const steps = (running) => ['plan', 'search', 'choose', 'capture', 'analyse', 'synthesise', 'report']
    .map((key, i) => ({ key, status: i < running ? 'done' : i === running ? 'running' : 'pending', detail: null, started_at: null, finished_at: null }));

async function addRun(runId, workflow, status) {
    await h.db.prepare("INSERT INTO runs (id, workflow_key, workflow_version, status, requester_type, requester_id, input, input_hash, created_at) VALUES (?, ?, 1, ?, 'service', 'exchange', '{}', 'x', ?)")
        .run(runId, workflow, status, new Date().toISOString());
}
async function addDive(runId, { status, step, stepsOf = [], kind = 'design' }) {
    const now = new Date().toISOString();
    await h.db.prepare(`INSERT INTO deep_dives (id, run_id, owner_type, owner_id, status, step, progress, question, depth, site_limit, price_usd, steps, kind, created_at, updated_at)
        VALUES (?, ?, 'user', ?, ?, ?, 0.3, 'a secret question about noodle menus', 'thorough', 15, 0.5, ?, ?, ?, ?)`)
        .run(runId, runId, USER, status, step, JSON.stringify(stepsOf), kind, now, now);
}

t.test('boot with events on', async () => {
    dir = tmpDir();
    h = await boot({ dir, env: { AI_STUB_FALLBACK: 'true' } });
    assert.strictEqual((await require('../server/events').status()).enabled, true);
    store = require('../server/deep-dive/store').createDeepDiveStore({ db: h.db });
});

t.test('a restart ends every waiting deep dive with its run, and a design dive says so', async () => {
    await addRun(CHOOSING, 'design.deep_dive', 'running');
    await addDive(CHOOSING, { status: 'choosing', step: 'choose', stepsOf: steps(2) });
    await addRun(QUEUED, 'design.deep_dive', 'queued');
    await addDive(QUEUED, { status: 'queued', step: 'plan' });
    await addRun(RESEARCH, 'research.deep_dive', 'running');
    await addDive(RESEARCH, { status: 'running', step: 'read', kind: 'research' });
    // Its worker wrote the end before the process stopped; only the run row was left running.
    await addRun(WRITTEN, 'design.deep_dive', 'running');
    await addDive(WRITTEN, { status: 'succeeded', step: 'report', stepsOf: steps(7) });
    await addRun(PLAIN, 'ai.generate', 'running');

    assert.strictEqual(await h.runs.recoverInterrupted(), 5);

    const choosing = await store.get(CHOOSING);
    assert.strictEqual(choosing.status, 'failed', 'the row says the run ended, not choosing for good');
    assert.deepStrictEqual(choosing.error, { code: 'run.interrupted', detail: 'the service restarted while this run was in progress' });
    assert.ok(choosing.finished_at, 'and when');
    assert.deepStrictEqual(choosing.steps.map((s) => s.status), ['done', 'done', 'failed', 'pending', 'pending', 'pending', 'pending'], 'the step it stopped at failed');
    const [ev, ...more] = await diveEvents(CHOOSING);
    assert.ok(ev, 'its ai.deep_dive.updated was sent');
    assert.strictEqual(more.length, 0, 'once');
    assert.strictEqual(ev.payload.status, 'failed');
    assert.strictEqual(ev.payload.step, 'choose');
    assert.strictEqual(ev.payload.error.code, 'run.interrupted');
    assert.strictEqual(ev.priority, 'important');
    assert.deepStrictEqual(ev.payload.requester, { type: 'service', id: 'exchange' });
    assert.deepStrictEqual(ev.payload.on_behalf_of, { type: 'user', id: USER });
    assert.ok(!JSON.stringify(ev).includes('secret question'), 'the question does not travel');
    const v = contracts.validate('ai.deep_dive.updated@1', ev.payload);
    assert.ok(v.valid, JSON.stringify(v.errors));

    const queued = await store.get(QUEUED);
    assert.strictEqual(queued.status, 'failed', 'a dive whose run never started ends too');
    assert.strictEqual((await diveEvents(QUEUED)).length, 1);
    assert.strictEqual((await diveEvents(QUEUED))[0].payload.status, 'failed');

    const research = await store.get(RESEARCH);
    assert.strictEqual(research.status, 'failed', 'a research dive ends too');
    assert.strictEqual(research.error.code, 'run.interrupted');
    assert.strictEqual((await diveEvents(RESEARCH)).length, 0, 'and sends no design dive event');

    const written = await store.get(WRITTEN);
    assert.strictEqual(written.status, 'succeeded', 'a row its worker already ended keeps that end');
    assert.strictEqual(written.error, null);
    assert.strictEqual((await diveEvents(WRITTEN)).length, 0);
    assert.strictEqual((await outbox()).filter((e) => e.event_type === 'ai.deep_dive.updated').length, 2, 'no event for a run that is not a dive');
});

t.test('a second recovery changes nothing and sends nothing again', async () => {
    const before = (await outbox()).length;
    const was = await store.get(CHOOSING);
    assert.strictEqual(await h.runs.recoverInterrupted(), 0);
    assert.strictEqual((await outbox()).length, before);
    assert.strictEqual((await store.get(CHOOSING)).updated_at, was.updated_at);
});

t.test('a dive event that cannot be written rolls the run and its dive back together', async () => {
    await addRun(ROLLBACK, 'design.deep_dive', 'running');
    await addDive(ROLLBACK, { status: 'choosing', step: 'choose', stepsOf: steps(2) });
    const events = require('../server/events');
    const box = events.init(h.db);
    const real = box.enqueue;
    box.enqueue = async (tx, env, opts) => {
        if (env && env.event_type === 'ai.deep_dive.updated') throw new Error('outbox write failed');
        return real.call(box, tx, env, opts);
    };
    try {
        await assert.rejects(h.runs.recoverInterrupted(), /outbox write failed/);
        assert.strictEqual((await h.db.prepare('SELECT status FROM runs WHERE id = ?').get(ROLLBACK)).status, 'running', 'the run change rolled back');
        assert.strictEqual((await store.get(ROLLBACK)).status, 'choosing', 'with its dive');
    } finally { box.enqueue = real; }
    assert.strictEqual(await h.runs.recoverInterrupted(), 1, 'the next boot ends both');
    assert.strictEqual((await store.get(ROLLBACK)).status, 'failed');
    assert.strictEqual((await diveEvents(ROLLBACK)).length, 1);
});

const STALE_FAILED = id('B1'), STALE_CANCELLED = id('B2'), STALE_RESEARCH = id('B3'), STALE_ENDED = id('B4');
t.test('dives a release before this one left waiting after their run ended end at the next boot, and say so', async () => {
    await addRun(STALE_FAILED, 'design.deep_dive', 'failed');
    await h.db.prepare("UPDATE runs SET error_code = 'run.interrupted', error_detail = 'the service restarted while this run was in progress', finished_at = ? WHERE id = ?").run(new Date().toISOString(), STALE_FAILED);
    await addDive(STALE_FAILED, { status: 'choosing', step: 'choose', stepsOf: steps(2) });
    await addRun(STALE_CANCELLED, 'design.deep_dive', 'cancelled');
    await h.db.prepare("UPDATE runs SET error_code = 'run.cancelled', error_detail = 'cancelled by caller', finished_at = ? WHERE id = ?").run(new Date().toISOString(), STALE_CANCELLED);
    await addDive(STALE_CANCELLED, { status: 'queued', step: 'plan' });
    await addRun(STALE_RESEARCH, 'research.deep_dive', 'failed');
    await addDive(STALE_RESEARCH, { status: 'running', step: 'read', kind: 'research' });
    await addRun(STALE_ENDED, 'design.deep_dive', 'failed');
    await addDive(STALE_ENDED, { status: 'failed', step: 'capture', stepsOf: steps(3) });
    await h.stop();
    h = await boot({ dir, env: { AI_STUB_FALLBACK: 'true' } });
    store = require('../server/deep-dive/store').createDeepDiveStore({ db: h.db });

    const failed = await store.get(STALE_FAILED);
    assert.strictEqual(failed.status, 'failed', 'the boot ended the dive its run had already ended');
    assert.strictEqual(failed.error.code, 'run.interrupted');
    assert.strictEqual(failed.steps[2].status, 'failed');
    const evF = await diveEvents(STALE_FAILED);
    assert.strictEqual(evF.length, 1, 'and said so once');
    assert.strictEqual(evF[0].payload.status, 'failed');
    assert.ok(contracts.validate('ai.deep_dive.updated@1', evF[0].payload).valid);

    const cancelled = await store.get(STALE_CANCELLED);
    assert.strictEqual(cancelled.status, 'cancelled', 'a dive whose run was cancelled while queued says cancelled');
    assert.deepStrictEqual(cancelled.error, { code: 'run.cancelled', detail: 'cancelled by caller' });
    const evC = await diveEvents(STALE_CANCELLED);
    assert.deepStrictEqual(evC.map((e) => e.payload.status), ['cancelled']);
    assert.ok(contracts.validate('ai.deep_dive.updated@1', evC[0].payload).valid);

    assert.strictEqual((await store.get(STALE_RESEARCH)).status, 'failed', 'a research dive ends too');
    assert.strictEqual((await diveEvents(STALE_RESEARCH)).length, 0, 'and sends no design dive event');
    assert.strictEqual((await store.get(STALE_ENDED)).step, 'capture', 'a dive that had ended is left alone');
    assert.strictEqual((await diveEvents(STALE_ENDED)).length, 0);

    const before = (await outbox()).length;
    await h.stop();
    h = await boot({ dir, env: { AI_STUB_FALLBACK: 'true' } });
    assert.strictEqual((await outbox()).length, before, 'the boot after that sends nothing again');
});

t.test('stop', async () => { await h.stop(); });

// ── The graceful restart and the cancel, through the real deep dive worker ──
const json = (body) => ({ ok: true, status: 200, async json() { return body; }, async text() { return JSON.stringify(body); } });
const page = (title) => ({ ok: true, status: 200, headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/html; charset=utf-8' : null) }, async json() { throw new Error('not json'); }, async text() { return `<html><head><title>${title}</title></head><body><article><h1>${title}</h1><p>${'panel '.repeat(90)}</p></article></body></html>`; } });
// While a research dive reads, its page read is held until the run's signal stops it (the shutdown).
let holdReads = false;
let atRead;
const reading = new Promise((resolve) => { atRead = resolve; });
const sourceFetch = async (url, opts = {}) => {
    const u = new URL(url);
    if (holdReads && u.pathname === '/noodle-menu' && opts.signal) {
        atRead(url);
        return await new Promise((resolve, reject) => {
            const stop = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            if (opts.signal.aborted) stop(); else opts.signal.addEventListener('abort', stop, { once: true });
        });
    }
    if (u.pathname === '/api/v1/rules') return json({ updated: '2026-11-11', areas: [], rules: [{ id: 'tap-targets', area: 'phone', rule: 'Controls are big enough for a thumb.', detail: 'At least 44 px.', url: 'https://openvibe.design/rules#tap-targets' }] });
    if (u.pathname === '/api/v1/components') return json({ version: 1, components: [] });
    if (u.hostname === 'api.github.com') return json({ items: [] });
    return page(`Reference ${u.pathname}`);
};
const research = { async gather() { return { sources: [{ url: 'https://example.org/noodle-menu', title: 'A noodle bar menu', snippet: 'One page.', provider: 'search_fabric', license: null }], images: [], facts: [], providers: { search_fabric: { ok: true, count: 1 } } }; } };
const search = { async search() { return { results: [{ title: 'A noodle bar menu', url: 'https://example.org/noodle-menu', snippet: 'A case study' }], receipt: { engine: 'openvibe', cost_usd: 0, time_ms: 5 } }; } };
const capture = { available: () => true, async captureSite({ url }) { return { url, title: 'Fixture', final_url: url, combos: [], warnings: [], skipped: 'test', reason: 'test', ms: 1 }; } };
let live;
const exchange = token('exchange', ['ai.run.create'], { sub: 'svc:exchange', ns: ['ai.complete'] });
const ask = (depth, question) => ({ question, depth, on_behalf_of: { type: 'user', id: USER }, options: { sites: 1, writeups: 0, images: { enabled: false } } });
const liveEvents = async (runId) => (await h.db.prepare('SELECT envelope FROM event_outbox ORDER BY id').all()).map((r) => (typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope))
    .filter((e) => e.event_type === 'ai.deep_dive.updated' && e.payload.run_id === runId);

t.test('a shutdown ends a choosing dive failed and a queued one with it; a cancel while queued ends its dive', async () => {
    h = await boot({ env: { AI_DEEP_DIVE: '1', AI_DRILL: '0', AI_DESIGN_URL: 'https://design.invalid', AI_DEEP_DIVE_CHOOSE_WAIT_SEC: '60', AI_FREE_PROVIDERS: 'stub', AI_STUB_FALLBACK: 'true' }, research, search, capture, deepDiveFetch: sourceFetch });
    await trimProviders(h, ['shared', 'local', 'stub']);
    live = require('../server/deep-dive/store').createDeepDiveStore({ db: h.db });
    // The worker's own event says when the dive waits for the person's choice (no clock, no polling).
    const events = require('../server/events');
    const sent = events.deepDiveUpdated;
    let atChoice;
    const choosing = new Promise((resolve) => { atChoice = resolve; });
    events.deepDiveUpdated = async (e) => { const r = await sent(e); if (e.status === 'choosing') atChoice(e.runId); return r; };
    const slots = h.config.runs.maxConcurrent;
    try {
        let r = await request(h.base, 'POST', '/api/v1/deep-dives', { tok: exchange, body: ask('thorough', 'a menu for a noodle bar') });
        assert.strictEqual(r.status, 202, r.text);
        const chooser = r.body.deep_dive.id;
        assert.strictEqual(await choosing, chooser);
        // A research dive reading a page when the shutdown comes.
        holdReads = true;
        r = await request(h.base, 'POST', '/api/v1/deep-dives', { tok: exchange, body: { question: 'how do noodle bars price a menu', depth: 'quick', kind: 'research', on_behalf_of: { type: 'user', id: USER } } });
        assert.strictEqual(r.status, 202, r.text);
        const reader = r.body.deep_dive.id;
        await reading;
        h.config.runs.maxConcurrent = 1;   // the two running dives hold every slot
        r = await request(h.base, 'POST', '/api/v1/deep-dives', { tok: exchange, body: ask('quick', 'a menu for a ramen bar') });
        assert.strictEqual(r.status, 202, r.text);
        const cancelledQueued = r.body.deep_dive.id;
        r = await request(h.base, 'POST', '/api/v1/deep-dives', { tok: exchange, body: ask('quick', 'a menu for a udon bar') });
        assert.strictEqual(r.status, 202, r.text);
        const stillQueued = r.body.deep_dive.id;
        assert.strictEqual((await live.get(stillQueued)).status, 'queued');

        // Cancelled while queued: no worker will ever write its row, so the cancel ends it and says so.
        r = await request(h.base, 'POST', `/api/v1/deep-dives/${cancelledQueued}/cancel`, { tok: exchange, body: {} });
        assert.strictEqual(r.status, 200, r.text);
        const c = await live.get(cancelledQueued);
        assert.strictEqual(c.status, 'cancelled', 'the row says cancelled, not queued for good');
        assert.strictEqual(c.error.code, 'run.cancelled');
        assert.ok(c.finished_at);
        const evC = await liveEvents(cancelledQueued);
        assert.deepStrictEqual(evC.map((e) => e.payload.status), ['cancelled'], 'its ai.deep_dive.updated was sent, once');
        assert.ok(contracts.validate('ai.deep_dive.updated@1', evC[0].payload).valid);

        // The graceful restart: the service shuts down.
        await h.runs.drain();
        const run = await h.db.prepare('SELECT status, error_code FROM runs WHERE id = ?').get(chooser);
        assert.deepStrictEqual({ ...run }, { status: 'failed', error_code: 'run.interrupted' });
        const d = await live.get(chooser);
        assert.strictEqual(d.status, 'failed', 'a shutdown is not the person cancelling');
        assert.strictEqual(d.error.code, 'run.interrupted');
        assert.strictEqual(d.steps.find((x) => x.key === 'choose').status, 'failed');
        const evD = await liveEvents(chooser);
        assert.ok(!evD.some((e) => e.payload.status === 'cancelled'), 'no cancelled event for a dive nobody cancelled');
        assert.strictEqual(evD.filter((e) => e.payload.status === 'failed').length, 1, 'its end is said once');
        assert.strictEqual(evD.at(-1).payload.status, 'failed');
        assert.strictEqual(evD.at(-1).payload.error.code, 'run.interrupted');
        assert.strictEqual(evD.at(-1).priority, 'important');

        const rd = await live.get(reader);
        assert.strictEqual(rd.status, 'failed', 'a research dive the shutdown stopped is not cancelled either');
        assert.deepStrictEqual(rd.error, { code: 'run.interrupted', detail: 'the service shut down while this run was in progress' });
        assert.strictEqual((await h.db.prepare('SELECT status FROM runs WHERE id = ?').get(reader)).status, 'failed');

        const q = await live.get(stillQueued);
        assert.strictEqual(q.status, 'failed', 'a dive still queued at the shutdown ends with its run');
        assert.deepStrictEqual(q.error, { code: 'run.interrupted', detail: 'the service shut down while this run was in progress' });
        const evQ = await liveEvents(stillQueued);
        assert.deepStrictEqual(evQ.map((e) => e.payload.status), ['failed'], 'and says so once');
        assert.ok(contracts.validate('ai.deep_dive.updated@1', evQ[0].payload).valid);
        r = await request(h.base, 'GET', `/api/v1/deep-dives/${stillQueued}/state`, { tok: exchange });
        assert.strictEqual(r.body.deep_dive.status, 'failed');
        assert.strictEqual(await h.runs.recoverInterrupted(), 0, 'nothing is left for the next boot');
    } finally {
        events.deepDiveUpdated = sent;
        holdReads = false;
        h.config.runs.maxConcurrent = slots;
    }
});

t.test('stop the second service', async () => { await h.stop(); });
t.run();
