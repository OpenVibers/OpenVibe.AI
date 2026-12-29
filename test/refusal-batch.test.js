'use strict';
/**
 * The measured refusal rates (server/refusal/) and the half-price batches (server/batch/).
 *
 * The refusal side:
 *
 *   - the job is due-based: its last run is a row in the database, so a restart in the middle of the
 *     week does not measure the offers again, and a week later it is due again;
 *   - the rate is the refusals over the attempts, written with the day it was measured, and an offer
 *     nobody measured stays unknown (never zero).
 *
 * The batch side, which is where the money is: a batch is half price for the customer, so it may only
 * run where the route really costs the network at most half of the retail card (server/batch/capacity.js).
 *
 *   - an item on an ordinary paid route outside a discount window never runs: it expires uncharged;
 *   - an item on OpenVibe's own route runs, and the customer is charged half;
 *   - a community offer above half the retail price is not eligible;
 *   - at the deadline with no budget the item expires, uncharged;
 *   - items waiting for capacity take turns, so one that waits does not hold back the others;
 *   - with a loss budget it runs on regular capacity, and the absorbed amount is recorded and capped
 *     per day;
 *   - the settle check refuses a route whose cost exceeds the charge: the item keeps the answer, uncharged,
 *     and the prompt is never run again.
 */
const assert = require('assert');
const http = require('http');
const { boot, request, token, suite, tmpDir, ALL, trimProviders, resetTables } = require('./helpers');
const { createRefusalJob } = require('../server/refusal/job');
const { rateOf } = require('../server/refusal/rate');
const { batchCapacity } = require('../server/batch/capacity');
const { EXPIRED_REASON } = require('../server/batch/service');

const t = suite('refusal-batch');
const service = token('live', ALL);
const ULID = '01JAB2C3D4E5F6G7H8J9K0MNPQ';
const PRJ = `prj_${ULID}`;
const producer = token('app', ['ai.app.run'], { sub: `app:app_${ULID}`, actorType: 'app', ns: [PRJ, `app.${PRJ}.*`], extra: { project_id: PRJ, env: 'production' } });

/** A local fake Billing: the hold routes, OAuth and the usage relay (the same one the credits tests use).
 * One server for the file (a shared boot's credits manager is built with its URL once); each
 * fakeBilling() call resets its state and keeps the same URL. */
let billingServer = null;
let billingState = null;
async function fakeBilling() {
    billingState = { balance: 10_000_000_000n, held: 0n, holds: new Map(), settlements: new Map(), calls: [], seq: 0 };
    const state = billingState;
    const available = () => billingState.balance - billingState.held;
    const part = (tokens, rate) => {
        const n = BigInt(tokens || 0) * BigInt(rate || 0);
        return n === 0n ? 0n : (n % 1000000n === 0n ? n / 1000000n : n / 1000000n + 1n);
    };
    const chargeOf = (usage, retail) => {
        const perM = retail.nano_usd_per_m || {};
        return part(usage.input_tokens, perM.input) + part(usage.cached_read_tokens, perM.cached_read)
            + part(usage.cache_write_tokens, perM.cache_write) + part(usage.output_tokens, perM.output)
            + BigInt(retail.per_request_nano_usd || 0);
    };
    state.chargeOf = chargeOf;
    if (!billingServer) { billingServer = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            const state = billingState;
            const path = new URL(req.url, 'http://x').pathname;
            const body = (() => { try { return raw ? JSON.parse(raw) : {}; } catch { return {}; } })();
            state.calls.push({ path, body });
            const send = (status, out) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(out)); };
            if (path === '/oauth/token') return send(200, { access_token: 'test-token', token_type: 'Bearer', expires_in: 300, scope: '' });
            if (path === '/api/v1/usage') return send(201, { ok: true });
            if (path === '/internal/credits/holds') {
                const prev = state.holds.get(body.idempotency_key);
                if (prev) return send(201, { hold_id: prev.hold_id, held_nano_usd: prev.held_nano_usd, available_nano_usd: String(available() < 0n ? 0n : available()), lease_expires_at: new Date(Date.now() + 300000).toISOString() });
                const amount = BigInt(String(body.max_nano_usd));
                if (available() < amount) return send(402, { code: 'billing.insufficient_funds', detail: 'need ' + amount });
                const hold = { hold_id: `hld_${String(++state.seq).padStart(26, '0')}`, held_nano_usd: String(amount) };
                state.holds.set(body.idempotency_key, hold);
                state.held += amount;
                return send(201, { hold_id: hold.hold_id, held_nano_usd: hold.held_nano_usd, available_nano_usd: String(available()), lease_expires_at: new Date(Date.now() + 300000).toISOString() });
            }
            let m = /^\/internal\/credits\/holds\/([^/]+)\/extend$/.exec(path);
            if (m) {
                const hold = [...state.holds.values()].find((h) => h.hold_id === decodeURIComponent(m[1]));
                const add = BigInt(String(body.add_nano_usd));
                if (!hold || available() < add) return send(402, { code: 'billing.insufficient_funds', detail: 'cannot extend' });
                hold.held_nano_usd = String(BigInt(hold.held_nano_usd) + add);
                state.held += add;
                return send(200, { hold_id: hold.hold_id, held_nano_usd: hold.held_nano_usd, available_nano_usd: String(available()), lease_expires_at: new Date(Date.now() + 300000).toISOString() });
            }
            m = /^\/internal\/credits\/holds\/([^/]+)\/settle$/.exec(path);
            if (m) {
                const prev = state.settlements.get(body.idempotency_key);
                if (prev) return send(201, prev);
                const hold = [...state.holds.values()].find((h) => h.hold_id === decodeURIComponent(m[1]));
                if (!hold) return send(404, { code: 'billing.hold_not_found' });
                const charge = body.byok ? 0n : chargeOf(body.usage, body.retail);
                const held = BigInt(hold.held_nano_usd);
                const out = { charge_nano_usd: String(charge), released_nano_usd: String(charge >= held ? 0n : held - charge), journal_id: `txn_${state.settlements.size + 1}`, shortfall_nano_usd: '0' };
                state.settlements.set(body.idempotency_key, out);
                state.held -= held;
                state.balance -= charge;
                return send(201, out);
            }
            m = /^\/internal\/credits\/holds\/([^/]+)\/release$/.exec(path);
            if (m) return send(200, { hold_id: decodeURIComponent(m[1]), released_nano_usd: '0' });
            return send(404, { code: 'not_found', detail: path });
        });
    });
    await new Promise((r) => billingServer.listen(0, '127.0.0.1', r));
    }
    billingState.url = `http://127.0.0.1:${billingServer.address().port}`;
    billingState.close = async () => {};
    return billingState;
}

/** A local OpenAI-format upstream. It fails its first call (or every call), or answers late, when the test asks it to. */
async function upstream({ failFirst = false, failAll = false, delayMs = 0 } = {}) {
    const state = { calls: 0 };
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            let body = {};
            try { body = JSON.parse(raw || '{}'); } catch { body = {}; }
            state.calls++;
            if (failAll || (failFirst && state.calls === 1)) { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'the upstream is unwell' })); return; }
            if (delayMs > 0) { setTimeout(() => answer(body), delayMs); return; }
            answer(body);
        });
        function answer(body) {
            const completion = Math.min(12, Number(body.max_tokens || body.max_completion_tokens) || 12);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ id: 'chatcmpl-up', object: 'chat.completion', created: 1, model: 'gpt-up', choices: [{ index: 0, message: { role: 'assistant', content: 'an answer from upstream' }, finish_reason: 'stop' }], usage: { prompt_tokens: 60, completion_tokens: completion, total_tokens: 60 + completion } }));
        }
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    state.url = `http://127.0.0.1:${server.address().port}/v1`;
    state.close = () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); });
    return state;
}

/**
 * Two providers: OpenVibe's own deployment (metadata.local, idle capacity that costs nothing) and an
 * ordinary paid one. The route's primary and fallback are named by the test.
 */
async function seed(h, up, { primary = 'own', fallbacks = [], providers = ['own', 'paid'] } = {}) {
    for (const key of providers) {
        const made = await request(h.base, 'POST', '/api/v1/providers', { tok: service, body: {
            key, kind: 'openai', base_url: up.url, auth_mode: 'none', default_model: 'gpt-up', capabilities: ['chat'],
            provider_access: 'OWN_DEPLOYMENT', billing_profile: 'metered' } });
        assert.ok(made.status < 300, made.text);
        const model = await request(h.base, 'POST', '/api/v1/models', { tok: service, body: {
            provider_key: key, model_key: 'gpt-up', type: 'chat', supports: { streaming: true },
            cost: { in_per_mtok: 1, out_per_mtok: 2 }, metadata: { rate_version: 'retail-1' } } });
        assert.ok(model.status < 300, model.text);
    }
    // OpenVibe's own GPU deployment: idle capacity the network already pays for.
    await h.db.prepare("UPDATE providers SET metadata = jsonb_build_object('gpu', true) WHERE key = ?").run('own');
    const route = await request(h.base, 'POST', '/api/v1/routes/default.chat/versions', { tok: service, body: {
        primary: { provider: primary, model: 'gpt-up' }, fallbacks, timeout_ms: 5000 } });
    assert.ok(route.status < 300, route.text);
}

async function bootWith(billing, clock) {
    const h = await boot({ clock, env: {
        AI_CREDITS: '1', AI_MODEL_CATALOG: '1', AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0',
        AI_GOVERN_TIERS: '1', AI_GOVERN_POLICY_JSON: JSON.stringify({ 'ai-token': { free: {} }, 'ai-usd': { free: {} } }),
        OV_BILLING_INTERNAL_URL: billing.url, OV_NETWORK_INTERNAL_URL: billing.url,
        OV_OAUTH_CLIENT_SECRET: 'test-secret', OV_OAUTH_CLIENT_ID: 'ai', USAGE_SAMPLES: 'off',
    } });
    await trimProviders(h, ['shared', 'local', 'stub']);
    return h;
}

// One booted service for the billing batch tests: a mutable clock stands in for each test's own,
// the batch tables are emptied and the providers seed() made are removed between tests.
let nowMs = Date.now();
const sharedClock = { now: () => nowMs };
let sharedH = null;
let defaultH = null;
async function getDefaultBoot() { if (!defaultH) defaultH = await boot(); return defaultH; }
let sharedStop = null;
async function bootShared(billing) {
    if (!sharedH) {
        sharedH = await bootWith(billing, sharedClock);
        sharedStop = sharedH.stop.bind(sharedH);
    }
    nowMs = Date.now();
    sharedH.batches.settings.lossBudgetUsdPerDay = 0;
    await resetTables(sharedH, ['batch_queue', 'batches', 'batch_items', 'runs', 'requests', 'citations', 'cache_entries', 'usage_daily', 'usage_counters', 'event_outbox', 'usage_sample_outbox', 'credit_settle_queue', 'provider_health', 'provider_circuits', 'audit_log']);
    await sharedH.db.prepare("DELETE FROM models WHERE provider_key IN ('own', 'paid')").run();
    await sharedH.db.prepare("DELETE FROM providers WHERE key IN ('own', 'paid')").run();
    await sharedH.db.prepare("DELETE FROM routes WHERE created_by <> 'seed'").run();
    return { ...sharedH, stop: async () => {} };
}

/** Submit a batch and return its id. */
async function submit(h, { hours = null, items = [{ prompt: 'a prompt' }] } = {}) {
    const body = { items };
    if (hours != null) body.deadline_hours = hours;
    const r = await request(h.base, 'POST', '/api/v1/batches', { tok: producer, body });
    assert.strictEqual(r.status, 201, r.text);
    return r.body.batch.id;
}

async function itemOf(h, id, idx = 0) {
    const r = await request(h.base, 'GET', `/api/v1/batches/${id}`, { tok: producer });
    assert.strictEqual(r.status, 200, r.text);
    return r.body.batch.items[idx];
}

t.test('the refusal job is due-based: a restart does not measure the offers again', async () => {
    const dir = tmpDir();
    let now = Date.now();
    const clock = { now: () => now };
    const h1 = await boot({ dir, clock });
    await trimProviders(h1, ['shared', 'local', 'stub']);
    try {
        const job = createRefusalJob({ db: h1.db, registry: h1.registry, pool: h1.pool, clock, config: { refusal: { enabled: true } } });
        assert.strictEqual(await job.due(), true, 'the job has never run: it is due at once');
        await job.runOnce({ force: true });
        assert.strictEqual(await job.due(), false, 'a finished run is not due again');
        const state = await job.state.read();
        assert.ok(state && state.last_run_at, 'the last run is a row in the database');
    } finally { await h1.stop(); }

    const h2 = await boot({ dir, clock });
    try {
        const job = createRefusalJob({ db: h2.db, registry: h2.registry, pool: h2.pool, clock, config: { refusal: { enabled: true } } });
        assert.strictEqual(await job.due(), false, 'the week did not restart with the deploy');
        now += 8 * 24 * 60 * 60 * 1000;
        assert.strictEqual(await job.due(), true, 'a week later the job is due again');
    } finally { await h2.stop(); }
});

t.test('a refusal run longer than its claim keeps it, and stops when another worker holds it', async () => {
    const MIN = 60 * 1000;
    let now = Date.parse('2027-01-04T00:00:00Z');
    const clock = { now: () => now };
    const h = await boot({ dir: tmpDir(), clock });
    await trimProviders(h, ['shared', 'local', 'stub']);
    try {
        await request(h.base, 'POST', '/api/v1/providers', { tok: service, body: {
            key: 'claim-up', kind: 'openai', base_url: 'http://127.0.0.1:9/v1', auth_mode: 'none', default_model: 'claim-1',
            capabilities: ['chat'], provider_access: 'OWN_DEPLOYMENT', billing_profile: 'metered' } });
        for (const model of ['claim-1', 'claim-2']) {
            await request(h.base, 'POST', '/api/v1/models', { tok: service, body: { provider_key: 'claim-up', model_key: model, type: 'chat', cost: { in_per_mtok: 1, out_per_mtok: 2 } } });
        }
        const seen = [];
        let onOffer = async () => {};
        const job = createRefusalJob({ db: h.db, registry: h.registry, pool: h.pool, clock, config: { refusal: { enabled: true, claimTtlMs: 15 * MIN } },
            measure: async (offer) => { seen.push(offer.modelKey); await onOffer(seen.length); return { refusals: 1, attempts: 4 }; } });
        // Another worker on the same database: its own name on the same claim row.
        const other = require('../server/refusal/state').createRefusalState({ db: h.db, clock });
        const offers = (await job.offers()).length;
        assert.ok(offers >= 2, `two offers at least: ${offers}`);

        // Each offer takes 10 minutes: the run outlasts its 15-minute claim, and the other worker still finds it held.
        const tries = [];
        onOffer = async (n) => { now += 10 * MIN; if (n === 2) tries.push(await other.claim({ ttlMs: 15 * MIN, who: 'other-worker' })); };
        const kept = await job.runOnce({ force: true });
        assert.deepStrictEqual(tries, [false], 'the claim was renewed after the first offer');
        assert.strictEqual(kept.offers, offers, JSON.stringify(kept));
        const marked = await job.state.lastRunAt();
        assert.ok(marked, 'the finished run is marked');

        // The first offer takes longer than the claim and the other worker takes the run: this one asks nothing more.
        seen.length = 0;
        onOffer = async (n) => { if (n === 1) { now += 16 * MIN; assert.strictEqual(await other.claim({ ttlMs: 15 * MIN, who: 'other-worker' }), true); } };
        const lost = await job.runOnce({ force: true });
        assert.strictEqual(seen.length, 1, 'no offer is asked after the claim moved: ' + JSON.stringify(seen));
        assert.strictEqual(lost.error, 'claim.lost');
        assert.strictEqual(await job.state.lastRunAt(), marked, 'the run that stopped is not the finished run');
        assert.strictEqual((await job.state.read()).claimed_by, 'other-worker', 'the other worker keeps its claim');
    } finally { await h.stop(); }
});

t.test('the rate is the refusals over the attempts, with the day, and unknown stays unknown', async () => {
    assert.strictEqual(rateOf(0, 0), null, 'nothing asked is unknown, never zero');
    assert.strictEqual(rateOf(3, 4), 0.75, 'three of four probes refused');
    assert.strictEqual(rateOf(0, 4), 0, 'a model that refused nothing has a rate of zero');
    const h = await getDefaultBoot();
    await trimProviders(h, ['shared', 'local', 'stub']);
    try {
        await request(h.base, 'POST', '/api/v1/providers', { tok: service, body: {
            key: 'up', kind: 'openai', base_url: 'http://127.0.0.1:9/v1', auth_mode: 'none', default_model: 'gpt-up',
            capabilities: ['chat'], provider_access: 'OWN_DEPLOYMENT', billing_profile: 'metered' } });
        await request(h.base, 'POST', '/api/v1/models', { tok: service, body: {
            provider_key: 'up', model_key: 'gpt-up', type: 'chat', cost: { in_per_mtok: 1, out_per_mtok: 2 } } });
        const job = createRefusalJob({
            db: h.db, registry: h.registry, pool: h.pool, config: { refusal: { enabled: true, probesPerOffer: 4 } },
            measure: async () => ({ refusals: 3, attempts: 4 }),
        });
        await job.runOnce({ force: true });
        const row = await h.db.prepare('SELECT * FROM refusal_rates WHERE provider_key = ? AND model_key = ?').get('up', 'gpt-up');
        assert.ok(row, 'the rate was stored');
        assert.strictEqual(Number(row.refusal_rate), 0.75, 'the rate is the refusals over the attempts');
        assert.strictEqual(Number(row.refusals), 3);
        assert.strictEqual(Number(row.attempts), 4);
        assert.strictEqual(String(row.measured_on).slice(0, 10), new Date().toISOString().slice(0, 10), 'the rate carries the day it was measured');
        assert.ok(row.prompt_set, 'the rate says which probe set it was measured with');
    } finally { }
});

t.test('a community offer above half the retail price is not eligible', async () => {
    const model = { provider_key: 'up', model_key: 'gpt-up', cost: { in_per_mtok: 1, out_per_mtok: 2 }, metadata: { rate_version: 'retail-1' } };
    const world = (offer) => ({
        registry: { listModels: async () => [model], getProvider: async () => ({ key: 'up', status: 'active', metadata: {} }) },
        community: { offers: async () => (offer ? [offer] : []) },
    });
    const dear = { offer_id: 'off_1', models: ['gpt-up'], price: { in_per_million: 2, out_per_million: 4 } };
    const dearCapacity = await batchCapacity(model, new Date('2026-11-07T12:00:00Z'), world(dear));
    assert.strictEqual(dearCapacity.routes.length, 0, 'a community offer above half the retail price is not eligible');
    assert.strictEqual(dearCapacity.charge.nano_usd_per_m.input, '500000000', 'the charge is half the retail card');
    const cheap = { offer_id: 'off_2', models: ['gpt-up'], price: { in_per_million: 0.2, out_per_million: 0.4 } };
    const cheapCapacity = await batchCapacity(model, new Date('2026-11-07T12:00:00Z'), world(cheap));
    assert.strictEqual(cheapCapacity.routes.length, 1, 'a community offer at a quarter of the retail price is eligible');
    assert.strictEqual(cheapCapacity.routes[0].source, 'community');
});

t.test('a batch item on an ordinary paid route never runs: it expires uncharged', async () => {
    const billing = await fakeBilling();
    const up = await upstream();
    const h = await bootShared(billing);
    try {
        await seed(h, up, { primary: 'paid', providers: ['paid'] });
        const id = await submit(h, { hours: 1 });
        await h.batches.runOnce();
        let item = await itemOf(h, id);
        assert.strictEqual(item.status, 'waiting', 'no low-cost capacity: the item waits');
        assert.strictEqual(billing.calls.filter((c) => c.path.endsWith('/settle')).length, 0, 'nothing was charged');
        // The deadline passes with no eligible capacity: the item expires, and it is never charged.
        nowMs += 2 * 3600 * 1000;
        await h.batches.runOnce();
        item = await itemOf(h, id);
        assert.strictEqual(item.status, 'expired', 'the item expired');
        assert.strictEqual(item.reason, EXPIRED_REASON, 'and says why, in plain words');
        assert.strictEqual(String(item.charged_nano_usd), '0', 'and it was never charged');
        assert.strictEqual(billing.calls.filter((c) => c.path.endsWith('/settle')).length, 0, 'no settle at all');
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

t.test('prompts waiting for low-cost capacity take turns: one that waits does not hold back the next batch', async () => {
    const billing = await fakeBilling();
    const up = await upstream();
    const h = await bootShared(billing);
    try {
        await seed(h, up, { primary: 'paid', providers: ['paid'] });
        const first = await submit(h, { hours: 24 });
        nowMs += 1000;
        const second = await submit(h, { hours: 24 });
        nowMs += 1000;
        const a = await h.batches.runOnce();
        assert.strictEqual(a.batch, first, 'the oldest prompt is looked at first');
        assert.strictEqual(a.waiting, true, 'no low-cost capacity: it waits');
        nowMs += 1000;
        const b = await h.batches.runOnce();
        assert.strictEqual(b.batch, second, 'the next tick takes the other batch, not the waiting one again');
        assert.strictEqual((await itemOf(h, second)).status, 'waiting', 'the second batch was looked at');
        nowMs += 1000;
        const c = await h.batches.runOnce();
        assert.strictEqual(c.batch, first, 'then the first one has its turn again');
        assert.strictEqual(billing.calls.filter((x) => x.path.endsWith('/settle')).length, 0, 'nothing was charged');
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

t.test('a batch item on OpenVibe\'s own route runs and is charged half', async () => {
    const billing = await fakeBilling();
    const up = await upstream();
    const h = await bootShared(billing);
    try {
        await seed(h, up, { primary: 'own' });
        const id = await submit(h);
        await h.batches.runOnce();
        const item = await itemOf(h, id);
        assert.strictEqual(item.status, 'succeeded', JSON.stringify(item));
        assert.strictEqual(item.capacity, 'own', 'it ran on the network\'s own capacity');
        assert.ok(item.answer, 'the answer is in the batch');
        const settles = billing.calls.filter((c) => c.path.endsWith('/settle'));
        assert.strictEqual(settles.length, 1, 'the item was billed once');
        assert.ok(settles[0].body.retail.version.endsWith(':batch-half'), 'the batch card says what it is');
        // The charge is half of what the same usage costs at the retail card.
        const retail = settles[0].body.retail;
        const full = {
            nano_usd_per_m: {
                input: String(BigInt(retail.nano_usd_per_m.input) * 2n),
                cached_read: String(BigInt(retail.nano_usd_per_m.cached_read) * 2n),
                cache_write: String(BigInt(retail.nano_usd_per_m.cache_write) * 2n),
                output: String(BigInt(retail.nano_usd_per_m.output) * 2n),
            },
            per_request_nano_usd: String(BigInt(retail.per_request_nano_usd) * 2n),
        };
        const charged = BigInt([...billing.settlements.values()][0].charge_nano_usd);
        const atRetail = billing.chargeOf(settles[0].body.usage, full);
        assert.strictEqual(charged * 2n, atRetail, 'the batch was charged half');
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

t.test('with a loss budget the item runs on regular capacity, and the absorbed amount is recorded and capped', async () => {
    const billing = await fakeBilling();
    const up = await upstream();
    const h = await bootShared(billing);
    try {
        // The budget is per UTC day, and this test moves the clock 4 hours: it starts at 01:00 UTC of the next
        // day, so both items fall on the same day whatever the hour the suite runs. (From 20:00 UTC on, the second
        // item fell on the day after the first, and that day's budget was untouched.)
        nowMs = Math.floor(Date.now() / 86400000) * 86400000 + 25 * 3600 * 1000;
        await seed(h, up, { primary: 'paid', providers: ['paid'] });
        h.batches.settings.lossBudgetUsdPerDay = 1;
        const id = await submit(h, { hours: 1 });
        nowMs += 2 * 3600 * 1000;
        await h.batches.runOnce();
        const item = await itemOf(h, id);
        assert.strictEqual(item.status, 'succeeded', JSON.stringify(item));
        assert.strictEqual(item.capacity, 'regular', 'it ran on regular capacity');
        assert.ok(BigInt(item.absorbed_nano_usd) > 0n, 'the absorbed amount is recorded on the item');
        const batch = (await request(h.base, 'GET', `/api/v1/batches/${id}`, { tok: producer })).body.batch;
        assert.strictEqual(batch.ran_on_regular_capacity, true, 'the batch says it ran on regular capacity');
        // The budget is per UTC day: with a budget too small to cover the difference, the item expires.
        h.batches.settings.lossBudgetUsdPerDay = 0.000000001;
        const second = await submit(h, { hours: 1 });
        nowMs += 2 * 3600 * 1000;
        assert.strictEqual(new Date(nowMs).toISOString().slice(0, 10), new Date(nowMs - 4 * 3600 * 1000).toISOString().slice(0, 10), 'both items fall on one UTC day');
        const calls = up.calls;
        await h.batches.runOnce();
        const expired = await itemOf(h, second);
        assert.strictEqual(expired.status, 'expired', 'the budget is capped, so the item expires instead');
        assert.strictEqual(up.calls, calls, 'it is never sent to a provider');
        assert.strictEqual(expired.run_id, null, 'and has no run');
        assert.strictEqual(String(expired.charged_nano_usd), '0', 'and it is never charged');
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

t.test('at the deadline a run the loss budget cannot cover keeps its answer, uncharged, and is not expired or run again', async () => {
    const billing = await fakeBilling();
    const up = await upstream();
    const h = await bootShared(billing);
    try {
        // A budget above zero lets the item run on ordinary capacity, but it is too small for the difference.
        await seed(h, up, { primary: 'paid', providers: ['paid'] });
        h.batches.settings.lossBudgetUsdPerDay = 0.000000001;
        const id = await submit(h, { hours: 1 });
        nowMs += 2 * 3600 * 1000;
        await h.batches.runOnce();
        const item = await itemOf(h, id);
        assert.strictEqual(item.status, 'succeeded', JSON.stringify(item));
        assert.strictEqual(item.answer, 'an answer from upstream', 'the answer the run gave is the item\'s');
        assert.strictEqual(String(item.charged_nano_usd), '0', 'and it is charged nothing');
        assert.strictEqual(item.error_code, 'batch.cost_exceeded', 'it says why it was not charged');
        assert.strictEqual(billing.calls.filter((c) => c.path.endsWith('/settle')).length, 0, 'nothing was charged');
        const calls = up.calls;
        await h.batches.runOnce();
        assert.strictEqual(up.calls, calls, 'the prompt went to a provider only once');
        const batch = (await request(h.base, 'GET', `/api/v1/batches/${id}`, { tok: producer })).body.batch;
        assert.strictEqual(batch.status, 'succeeded', 'the batch is finished');
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

t.test('the settle check refuses a route whose cost exceeds the charge', async () => {
    const billing = await fakeBilling();
    const up = await upstream({ failFirst: true });
    const h = await bootShared(billing);
    try {
        // The route's own offer fails, and the router falls over to the paid one: the answer came from a
        // route that costs more than the customer paid, so the settle is refused.
        await seed(h, up, { primary: 'own', fallbacks: [{ provider: 'paid', model: 'gpt-up' }] });
        const id = await submit(h);
        await h.batches.runOnce();
        const item = await itemOf(h, id);
        // The run answered: the item is finished with that answer, and the network paid for it.
        assert.strictEqual(item.status, 'succeeded', JSON.stringify(item));
        assert.strictEqual(item.answer, 'an answer from upstream', 'the answer the run gave is the item\'s');
        assert.strictEqual(String(item.charged_nano_usd), '0', 'and it is charged nothing');
        assert.strictEqual(item.error_code, 'batch.cost_exceeded', 'it says why it was not charged');
        assert.strictEqual(billing.calls.filter((c) => c.path.endsWith('/settle')).length, 0, 'nothing was charged');
        // The next passes never run the same prompt again.
        const calls = up.calls;
        await h.batches.runOnce();
        await h.batches.runOnce();
        assert.strictEqual(up.calls, calls, 'the prompt went to a provider only once');
        assert.strictEqual((await itemOf(h, id)).status, 'succeeded', 'and the item stays finished');
        assert.strictEqual(billing.calls.filter((c) => c.path.endsWith('/settle')).length, 0, 'still nothing was charged');
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

// runs.wait gives up after config.runs.maxWaitMs (60 s in production) while the batch worker asks for 120 s.
// Here the cap is 150 ms and the upstream answers after 1.5 s: the same "answers after 90 s" case, scaled down.
t.test('a batch run slower than one wait keeps its run: one run, one charge, and its answer on the item', async () => {
    const billing = await fakeBilling();
    const up = await upstream({ delayMs: 1500 });
    const h = await bootShared(billing);
    const cap = h.config.runs.maxWaitMs;
    try {
        await seed(h, up, { primary: 'own' });
        h.config.runs.maxWaitMs = 150;
        const id = await submit(h);
        const first = await h.batches.runOnce();
        assert.strictEqual(first.running, true, JSON.stringify(first));
        let item = await itemOf(h, id);
        assert.strictEqual(item.status, 'running', 'the run is not finished: the item runs on, it is not failed');
        assert.ok(item.run_id, 'and it carries its run');
        const runId = item.run_id;
        // The next ticks come while the first run still runs: they check that run, and start nothing.
        await h.batches.runOnce();
        await h.batches.runOnce();
        item = await itemOf(h, id);
        assert.strictEqual(item.status, 'running', JSON.stringify(item));
        assert.strictEqual(item.run_id, runId, 'the same run');
        // A cancel now tells the truth: the prompt is with the provider.
        const cancelled = await request(h.base, 'POST', `/api/v1/batches/${id}/cancel`, { tok: producer });
        assert.strictEqual(cancelled.status, 200, cancelled.text);
        assert.strictEqual(cancelled.body.batch.items[0].status, 'running', 'a running prompt is not cancelled');
        assert.match(String(cancelled.body.batch.items[0].reason || ''), /already sent/i);
        // The upstream answers; the next pass writes that run's answer onto the item.
        const flight = h.runs.inflight.get(runId);
        if (flight && flight.promise) await flight.promise.catch(() => {});
        const done = await h.batches.runOnce();
        assert.ok(Array.isArray(done.checked) && done.checked[0].checked === 'succeeded', JSON.stringify(done));
        item = await itemOf(h, id);
        assert.strictEqual(item.status, 'succeeded', JSON.stringify(item));
        assert.strictEqual(item.run_id, runId, 'the answer is the first run\'s');
        assert.strictEqual(item.answer, 'an answer from upstream');
        const runsMade = await h.db.prepare('SELECT COUNT(*)::int AS n FROM runs').get();
        assert.strictEqual(runsMade.n, 1, 'exactly one run for the item');
        assert.strictEqual(up.calls, 1, 'the provider was asked once');
        assert.strictEqual(billing.calls.filter((c) => c.path.endsWith('/settle')).length, 1, 'and paid once');
        const batch = (await request(h.base, 'GET', `/api/v1/batches/${id}`, { tok: producer })).body.batch;
        assert.strictEqual(batch.status, 'succeeded', 'the batch closes with its answer');
        // Later passes leave a finished item alone.
        await h.batches.runOnce();
        assert.strictEqual((await h.db.prepare('SELECT COUNT(*)::int AS n FROM runs').get()).n, 1, 'still one run');
    } finally { h.config.runs.maxWaitMs = cap; await h.stop(); await up.close(); await billing.close(); }
});

t.test('a batch run that failed stays failed: it is not put back to wait and run again', async () => {
    const billing = await fakeBilling();
    const up = await upstream({ failAll: true });
    const h = await bootShared(billing);
    try {
        await seed(h, up, { primary: 'own' });
        const id = await submit(h);
        await h.batches.runOnce();
        let item = await itemOf(h, id);
        assert.strictEqual(item.status, 'failed', JSON.stringify(item));
        await h.batches.runOnce();
        item = await itemOf(h, id);
        assert.strictEqual(item.status, 'failed', 'a later pass does not start it again');
        assert.strictEqual((await h.db.prepare('SELECT COUNT(*)::int AS n FROM runs').get()).n, 1, 'one run');
        const batch = (await request(h.base, 'GET', `/api/v1/batches/${id}`, { tok: producer })).body.batch;
        assert.strictEqual(batch.status, 'failed', 'and the batch closes as failed');
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

const settles = (billing) => billing.calls.filter((c) => c.path.endsWith('/settle')).length;

t.test('a cancel after the claim and before the send sends nothing and charges nothing', async () => {
    const billing = await fakeBilling();
    const up = await upstream();
    const h = await bootShared(billing);
    const listModels = h.registry.listModels;
    try {
        await seed(h, up, { primary: 'own' });
        const id = await submit(h);
        // The worker has claimed the item and looks its model up when the owner cancels the batch.
        h.registry.listModels = async (...args) => {
            h.registry.listModels = listModels;
            const c = await request(h.base, 'POST', `/api/v1/batches/${id}/cancel`, { tok: producer });
            assert.strictEqual(c.status, 200, c.text);
            return listModels.apply(h.registry, args);
        };
        await h.batches.runOnce();
        const item = await itemOf(h, id);
        assert.strictEqual(item.status, 'cancelled', JSON.stringify(item));
        assert.strictEqual(item.run_id, null, 'no run was made');
        assert.strictEqual(up.calls, 0, 'the provider was never asked');
        assert.strictEqual(settles(billing), 0, 'nothing was charged');
        assert.strictEqual((await request(h.base, 'GET', `/api/v1/batches/${id}`, { tok: producer })).body.batch.status, 'cancelled');
    } finally { h.registry.listModels = listModels; await h.stop(); await up.close(); await billing.close(); }
});

t.test('a cancel while the run is being made says the prompt was sent, never "not charged"', async () => {
    const billing = await fakeBilling();
    const up = await upstream();
    const h = await bootShared(billing);
    const create = h.runs.create;
    try {
        await seed(h, up, { primary: 'own' });
        const id = await submit(h);
        h.runs.create = async (...args) => {
            h.runs.create = create;
            const c = await request(h.base, 'POST', `/api/v1/batches/${id}/cancel`, { tok: producer });
            assert.strictEqual(c.status, 200, c.text);
            return create.apply(h.runs, args);
        };
        await h.batches.runOnce();
        const item = await itemOf(h, id);
        assert.strictEqual(settles(billing), 1, 'the run was made, and it is charged');
        assert.strictEqual(item.status, 'succeeded', JSON.stringify(item));
        assert.match(String(item.reason || ''), /already sent/i, 'the cancel told the truth');
        assert.doesNotMatch(String(item.reason || ''), /not charged/i);
    } finally { h.runs.create = create; await h.stop(); await up.close(); await billing.close(); }
});

t.test('a slow batch run that a restart interrupted waits again: the item is not failed, and it is charged once', async () => {
    const billing = await fakeBilling();
    const up = await upstream({ delayMs: 600 });
    const h = await bootShared(billing);
    const cap = h.config.runs.maxWaitMs;
    try {
        await seed(h, up, { primary: 'own' });
        h.config.runs.maxWaitMs = 100;
        const id = await submit(h);
        assert.strictEqual((await h.batches.runOnce()).running, true);
        const first = (await itemOf(h, id)).run_id;
        const flight = h.runs.inflight.get(first);
        // The deploy: the next release's boot marks the run that was in flight failed with run.interrupted.
        await h.runs.recoverInterrupted();
        await h.batches.runOnce();
        let item = await itemOf(h, id);
        assert.notStrictEqual(item.status, 'failed', JSON.stringify(item));
        assert.ok(item.run_id && item.run_id !== first, 'the prompt was sent again: ' + JSON.stringify(item));
        if (flight && flight.promise) await flight.promise.catch(() => {});
        const again = h.runs.inflight.get(item.run_id);
        if (again && again.promise) await again.promise.catch(() => {});
        await h.batches.runOnce();
        item = await itemOf(h, id);
        assert.strictEqual(item.status, 'succeeded', JSON.stringify(item));
        assert.strictEqual(item.answer, 'an answer from upstream');
        assert.strictEqual(settles(billing), 1, 'the interrupted run was never charged; the answer is, once');
        assert.strictEqual((await request(h.base, 'GET', `/api/v1/batches/${id}`, { tok: producer })).body.batch.status, 'succeeded');
    } finally { h.config.runs.maxWaitMs = cap; await h.stop(); await up.close(); await billing.close(); }
});

t.test('an account deleted while its batch prompt is being run: no run, prompt or answer of it is kept', async () => {
    const billing = await fakeBilling();
    const up = await upstream();
    const h = await bootShared(billing);
    const create = h.runs.create;
    const person = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2B3';
    try {
        await seed(h, up, { primary: 'own' });
        const tok = token('dana', ALL, { sub: person, actorType: 'user' });
        const made = await request(h.base, 'POST', '/api/v1/batches', { tok, body: { items: [{ prompt: 'a private question' }] } });
        assert.strictEqual(made.status, 201, made.text);
        // The worker has taken the item and is making its run (a slow Balance hold, say) when the account goes.
        let erased = 0;
        h.runs.create = async (...args) => {
            if (!erased++) await require('../server/account-data').create({ db: h.db, log: { warn() {}, log() {}, info() {}, error() {} } }).erase([person]);
            return create.apply(h.runs, args);
        };
        const res = await h.batches.runOnce();
        h.runs.create = create;
        assert.strictEqual(erased, 1, 'the run was made after the erase');
        assert.notStrictEqual(res.ok, true, JSON.stringify(res));
        assert.strictEqual((await h.db.prepare('SELECT COUNT(*)::int AS n FROM runs WHERE on_behalf_of LIKE ?').get(`%${person}%`)).n, 0, 'no run is kept for her');
        assert.strictEqual((await h.db.prepare("SELECT COUNT(*)::int AS n FROM runs WHERE output LIKE '%an answer from upstream%'").get()).n, 0, 'nor its answer');
        const item = await h.db.prepare('SELECT status, prompt, answer, run_id FROM batch_items WHERE batch_id = ?').get(made.body.batch.id);
        assert.deepStrictEqual(item, { status: 'cancelled', prompt: '', answer: null, run_id: null });
        assert.strictEqual((await h.batches.runOnce()).skipped, 'no item', 'and nothing of hers is run again');
    } finally { h.runs.create = create; await h.stop(); await up.close(); await billing.close(); }
});

t.test('a batch over the cap is refused, and nothing is stored', async () => {
    const h = await getDefaultBoot();
    try {
        const items = Array.from({ length: 1001 }, (_, i) => ({ prompt: `prompt number ${i}` }));
        const r = await request(h.base, 'POST', '/api/v1/batches', { tok: producer, body: { items } });
        assert.strictEqual(r.status, 422, r.text);
        assert.strictEqual(r.body.code, 'batch.too_large', r.text);
        const rows = await h.db.prepare('SELECT COUNT(*)::int AS n FROM batches').get();
        assert.strictEqual(rows.n, 0, 'nothing was stored');
    } finally { }
});

t.test('a refused run at the deadline counts against the loss budget: once it is spent, the next item expires unsent', async () => {
    const billing = await fakeBilling();
    const up = await upstream();
    const h = await bootShared(billing);
    try {
        // A budget above zero lets the first item run on ordinary capacity; the refused run's cost uses it up.
        await seed(h, up, { primary: 'paid', providers: ['paid'] });
        h.batches.settings.lossBudgetUsdPerDay = 0.000000001;
        const id = await submit(h, { hours: 1, items: [{ prompt: 'one' }, { prompt: 'two' }, { prompt: 'three' }] });
        nowMs += 2 * 3600 * 1000;
        for (let i = 0; i < 4; i++) await h.batches.runOnce();
        const batch = (await request(h.base, 'GET', `/api/v1/batches/${id}`, { tok: producer })).body.batch;
        assert.strictEqual(up.calls, 1, 'only one prompt went to the paid provider: ' + JSON.stringify(batch.items));
        const [first, ...rest] = batch.items;
        assert.strictEqual(first.status, 'succeeded', JSON.stringify(first));
        assert.strictEqual(first.answer, 'an answer from upstream');
        assert.ok(BigInt(first.absorbed_nano_usd) > 0n, 'what the network paid for it is written on the item');
        assert.strictEqual(String(BigInt(batch.absorbed_nano_usd)), String(BigInt(first.absorbed_nano_usd)), 'and on the batch');
        assert.strictEqual(batch.ran_on_regular_capacity, true, 'the batch says it ran on regular capacity');
        for (const it of rest) {
            assert.strictEqual(it.status, 'expired', JSON.stringify(it));
            assert.strictEqual(it.run_id, null, 'it was never sent');
            assert.strictEqual(String(it.charged_nano_usd), '0');
        }
        assert.strictEqual(billing.calls.filter((c) => c.path.endsWith('/settle')).length, 0, 'nothing was charged');
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

t.test('an item the release before left waiting with its answered, refused run is written from that run, never run again', async () => {
    const billing = await fakeBilling();
    const up = await upstream({ failFirst: true });
    const h = await bootShared(billing);
    const get = h.runs.get;
    try {
        await seed(h, up, { primary: 'own', fallbacks: [{ provider: 'paid', model: 'gpt-up' }] });
        const id = await submit(h);
        await h.batches.runOnce();
        const runId = (await itemOf(h, id)).run_id;
        assert.ok(runId);
        // What the release that runs now leaves: the item waits again, with its run and the refusal mark.
        await h.db.prepare("UPDATE batch_items SET status = 'waiting', answer = NULL, run_check = false WHERE batch_id = ?").run(id);
        await h.db.prepare("UPDATE batches SET status = 'running', finished_at = NULL WHERE id = ?").run(id);
        const calls = up.calls;
        // A run that cannot be read now: the item keeps waiting, and nothing is sent.
        h.runs.get = async () => { throw new Error('the database is away'); };
        await h.batches.runOnce();
        h.runs.get = get;
        assert.strictEqual(up.calls, calls, 'a failed lookup sends nothing');
        assert.strictEqual((await itemOf(h, id)).status, 'waiting');
        await h.batches.runOnce();
        await h.batches.runOnce();
        const item = await itemOf(h, id);
        assert.strictEqual(up.calls, calls, 'the prompt went to a provider only once');
        assert.strictEqual(item.status, 'succeeded', JSON.stringify(item));
        assert.strictEqual(item.run_id, runId, 'with the run it already had');
        assert.strictEqual(item.answer, 'an answer from upstream');
        assert.strictEqual(String(item.charged_nano_usd), '0', 'and charged nothing');
        assert.strictEqual(billing.calls.filter((c) => c.path.endsWith('/settle')).length, 0, 'nothing was charged');
        assert.strictEqual((await request(h.base, 'GET', `/api/v1/batches/${id}`, { tok: producer })).body.batch.status, 'succeeded');
    } finally { h.runs.get = get; await h.stop(); await up.close(); await billing.close(); }
});

// Strict cleanup: the shared boot and stub are stopped as a test, so a teardown failure fails
// the file (the suite runner's own exit path then closes the shared database, also strictly).
t.test('shutdown', async () => {
    if (defaultH) { const stop = defaultH.stop.bind(defaultH); defaultH = null; await stop(); }
    if (sharedStop) { const stop = sharedStop; sharedStop = null; await stop(); }
    if (billingServer) await new Promise((r) => { billingServer.closeAllConnections?.(); billingServer.close(() => r()); });
});
t.run();
