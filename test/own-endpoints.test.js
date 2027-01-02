// ov-test: own-process
'use strict';
/**
 * Your own endpoint (the Exchange remake, product line 6): off without the owner's GPU key, cap and Balance
 * billing; started through the same GPU provisioner (never registered as an offer); reached only by its
 * owner's token; scaled to zero after its idle timer; and settled against Billing for the exact seconds,
 * never past the owner's monthly cap. Every GPU and Billing call is a local fake: no test reaches the
 * internet.
 */
const assert = require('assert');
const http = require('http');
const { boot, request, token, suite, closeSharedDatabase } = require('./helpers');
const { createGpuFetch } = require('./fixtures/gpu-fetch');
const { GPU_ORIGINS } = require('../server/settings');

const t = suite('own-endpoints');
const T0 = Date.parse('2026-11-06T12:00:00Z');
const OWNER = { type: 'user', id: 'usr_' + 'A'.repeat(26) };
const PERSON = 'usr_01JAB2C3D4E5F6G7H8J9K0MNP7';
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

/** A person's Network token, as Exchange holds it in the site session (audience openvibe.network). */
function userToken(subject = PERSON) {
    return token('a-person', [], { sub: subject, actorType: 'user', aud: 'openvibe.network', ns: null, exp: Math.floor(T0 / 1000) + 3600, extra: { iat: Math.floor(T0 / 1000) } });
}

/** One local fake Billing server for the file; each fakeBilling() call resets its state and keeps the same URL. */
let billingServer = null;
let billingState = null;
let billingUrl = null;
async function fakeBilling({ balance = 10_000_000_000n } = {}) {
    billingState = { balance, held: 0n, holds: new Map(), settlements: new Map(), releases: [], calls: [], gpuLocked: null, pricesDown: false, bookGpu: null, bookDown: false, bookOther: false, chargeCap: null, lostSettles: 0, answerCharge: null, downSettles: 0, refusedSettles: 0 };
    if (!billingServer) {
        billingServer = http.createServer((req, res) => {
            const state = billingState;
            let raw = '';
            req.on('data', (c) => { raw += c; });
            req.on('end', () => {
                const path = new URL(req.url, 'http://x').pathname;
                let body = {};
                try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
                if (path !== '/oauth/token') state.calls.push({ path, body });
                const send = (status, out) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(out)); };
                if (path === '/oauth/token') return send(200, { access_token: 'test-token', token_type: 'Bearer', expires_in: 300 });
                if (path === '/internal/credits/holds') {
                    const prev = state.holds.get(body.idempotency_key);
                    if (prev) return send(201, { hold_id: prev.hold_id, held_nano_usd: prev.held, available_nano_usd: String(state.balance - state.held) });
                    const amount = BigInt(String(body.max_nano_usd));
                    if (state.balance - state.held < amount) return send(402, { code: 'billing.insufficient_funds', detail: 'not enough Balance' });
                    const hold = { hold_id: `hld_${String(state.holds.size + 1).padStart(26, '0')}`, held: String(amount), status: 'active', max: String(amount) };
                    state.holds.set(body.idempotency_key, hold);
                    state.held += amount;
                    return send(201, { hold_id: hold.hold_id, held_nano_usd: hold.held, available_nano_usd: String(state.balance - state.held) });
                }
                let m = /^\/internal\/credits\/holds\/([^/]+)\/settle$/.exec(path);
                if (m) {
                    const prev = state.settlements.get(body.idempotency_key);
                    if (prev) return send(201, prev);
                    // Billing down before it settled anything, then a refusal (an expired hold): nothing is charged.
                    if (state.downSettles > 0) { state.downSettles--; return send(503, { code: 'billing.unavailable' }); }
                    if (state.refusedSettles > 0) { state.refusedSettles--; return send(409, { code: 'billing.hold_not_active', detail: 'the hold is no longer active' }); }
                    const hold = [...state.holds.values()].find((x) => x.hold_id === decodeURIComponent(m[1]));
                    if (!hold) return send(404, { code: 'billing.hold_not_found' });
                    const perM = body.retail.nano_usd_per_m || {};
                    const part = (n, r) => { const x = BigInt(n || 0) * BigInt(r || 0); return x === 0n ? 0n : (x % 1000000n === 0n ? x / 1000000n : x / 1000000n + 1n); };
                    let charge = part(body.usage.input_tokens, perM.input) + part(body.usage.output_tokens, perM.output) + BigInt(body.retail.per_request_nano_usd || 0);
                    // Billing may charge less than asked (its own price book); chargeCap stands in for that.
                    if (state.chargeCap != null && charge > BigInt(state.chargeCap)) charge = BigInt(state.chargeCap);
                    const out = { charge_nano_usd: String(charge), released_nano_usd: String(BigInt(hold.held) - charge), journal_id: 'txn_1', shortfall_nano_usd: '0' };
                    state.settlements.set(body.idempotency_key, out);
                    hold.status = 'settled';
                    state.held -= BigInt(hold.held);
                    state.balance -= charge;
                    // Billing settled, but its answer never reached AI (a 5xx or a timeout after the commit).
                    if (state.lostSettles > 0) { state.lostSettles--; return send(503, { code: 'billing.unavailable' }); }
                    // An answer whose charge AI cannot store (answerCharge stands in for a broken or foreign one).
                    if (state.answerCharge != null) return send(201, { ...out, charge_nano_usd: state.answerCharge });
                    return send(201, out);
                }
                // Billing's price book (12-08): one person's prices, the GPU margin locked as the test says.
                m = /^\/internal\/credits\/prices\/([^/]+)$/.exec(path);
                if (m && state.pricesDown) return send(503, { code: 'billing.unavailable' });
                if (m) return send(200, { subject: decodeURIComponent(m[1]), prices: state.gpuLocked == null ? [] : [{ item: 'ai.gpu', kind: 'margin_percent', value: String(state.gpuLocked) }] });
                // The public price list: the book's current rows (ai.gpu only when the test sets it).
                if (path === '/api/v1/prices' && state.bookDown) return send(503, { code: 'billing.unavailable' });
                if (path === '/api/v1/prices' && state.bookOther) return send(200, { prices: [{ item: 'ai.gpu', kind: 'margin_percent', value: String(state.bookGpu) }] });
                // A number or a string goes out as Billing writes it, a string; any other value (an array) as it is.
                if (path === '/api/v1/prices') return send(200, { current: state.bookGpu == null ? [] : [{ item: 'ai.gpu', kind: 'margin_percent', unit: null, value: typeof state.bookGpu === 'number' || typeof state.bookGpu === 'string' ? String(state.bookGpu) : state.bookGpu }] });
                m = /^\/internal\/credits\/holds\/([^/]+)\/release$/.exec(path);
                if (m) {
                    const id = decodeURIComponent(m[1]);
                    const hold = [...state.holds.values()].find((x) => x.hold_id === id);
                    if (hold && hold.status !== 'settled') { hold.status = 'released'; state.held -= BigInt(hold.held); state.releases.push(id); }
                    return send(200, { hold_id: id, released_nano_usd: hold ? hold.held : '0' });
                }
                return send(404, { code: 'not_found', detail: path });
            });
        });
        await new Promise((r) => billingServer.listen(0, '127.0.0.1', r));
        billingUrl = `http://127.0.0.1:${billingServer.address().port}`;
    }
    billingState.url = billingUrl;
    billingState.close = async () => {};
    return billingState;
}

/** The GPU fixture plus a canned OpenAI answer and the fake Billing's own HTTP, so one fetch serves all. */
function marketplace(billing) {
    const api = createGpuFetch();
    const chat = [];
    const health = [];
    const fetchImpl = async (url, opts = {}) => {
        const u = String(url);
        if (billing && u.startsWith(billing.url)) return globalThis.fetch(u, opts);
        if (u.includes('/v1/models')) health.push({ url: u, headers: { ...(opts.headers || {}) } });
        if (u.includes('/v1/chat/completions')) {
            chat.push({ url: u, body: JSON.parse(opts.body || '{}'), headers: { ...(opts.headers || {}) } });
            return new Response(JSON.stringify({ id: 'chatcmpl-own', object: 'chat.completion', model: 'own-model', choices: [{ index: 0, message: { role: 'assistant', content: 'from your GPU' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return api.fetchImpl(u, opts);
    };
    return { api, chat, health, fetchImpl };
}

async function setGpus(h, { key = 'vast-test-key', cap = '50000000000', idle = null } = {}) {
    const store = h.settings.gpus.store;
    const values = { monthly_cap: Number(cap), costs_bounded: true, extra_hourly_nano: 0 };
    if (idle != null) values.idle_minutes = idle;
    await store.apply(values, { merge: true, actor: OWNER, reason: 'the test' });
    if (key) await store.setSecret('vast.key', key, { actor: OWNER, reason: 'the test' });
}

// The server key each private rent's own key is made from (server/gpu/provisioner.js rentKey).
const CREDENTIALS_KEY = 'ab'.repeat(32);
const billingEnv = (billing) => ({ AI_CREDITS: '1', OV_BILLING_INTERNAL_URL: billing.url, OV_NETWORK_INTERNAL_URL: billing.url, OV_OAUTH_CLIENT_SECRET: 'test-secret', AI_CREDENTIALS_KEY: CREDENTIALS_KEY });

let now = T0;
let plainH = null;
let plainStop = null;
let billingH = null;
let billingStop = null;
let currentFetch = null;
async function resetGpuState(h) {
    for (const table of ['own_endpoints', 'gpu_instances', 'exchange_supply_settings', 'gpu_spend', 'gpu_requests', 'provider_circuits', 'provider_health']) {
        await h.db.prepare(`DELETE FROM ${table}`).run();
    }
    await h.db.prepare("DELETE FROM models WHERE provider_key LIKE 'own-%'").run();
    await h.db.prepare("DELETE FROM providers WHERE key LIKE 'own-%'").run();
    const store = h.settings.gpus.store;
    await store.apply(Object.fromEntries(Object.entries(GPU_ORIGINS).map(([n, o]) => [`${n}.origin`, o])), { merge: false, actor: OWNER, reason: 'test reset' });
    await store.deleteSecret('vast.key', { actor: OWNER, reason: 'test reset' }).catch(() => {});
}
async function plainHarness() {
    now = T0;
    if (!plainH) {
        plainH = await boot({ clock: { now: () => now } });
        plainStop = plainH.stop.bind(plainH);
    }
    await resetGpuState(plainH);
    return { ...plainH, stop: async () => {} };
}
async function billingHarness(m) {
    now = T0;
    currentFetch = m.fetchImpl;
    if (!billingH) {
        const env = billingEnv({ url: billingUrl });
        billingH = await boot({ clock: { now: () => now }, fetchImpl: (url, opts) => currentFetch(url, opts), env });
        billingStop = billingH.stop.bind(billingH);
    }
    await resetGpuState(billingH);
    return { ...billingH, stop: async () => {} };
}


t.test('the two owner inputs are marked for Setup: key and cap, group gpus, needed for own endpoints', async () => {
    const h = await plainHarness();
    try {
        const sum = await h.settings.gpus.store.summary();
        for (const key of ['vast.key', 'runpod.key', 'monthly_cap']) {
            const field = sum.schema.properties[key];
            assert.strictEqual(field['x-owner-input'].group, 'gpus', key + ' is grouped under GPUs (the group id)');
            assert.match(String(field['x-required-for']), /own endpoints/, key + ' is needed for own endpoints');
            assert.ok(String(field.title || '').length > 2, key + ' has a plain title');
            assert.ok(String(field.description || '').length >= 30, key + ' has a description');
            assert.match(String(field['x-owner-input'].get_it_at), /^https:\/\//, key + ' says where to get it');
        }
        assert.strictEqual(sum.schema.properties['vast.key']['x-owner-input'].unlocks.length > 30, true);
    } finally { await h.stop(); }
});

t.test('off without a GPU key or a cap, with a plain reason; nothing is rented', async () => {
    const h = await plainHarness();
    try {
        const st = await h.ownEndpoints.status();
        assert.strictEqual(st.enabled, false);
        assert.match(st.reason, /GPU provider key/);
        const pub = await request(h.base, 'GET', '/api/v1/exchange/endpoints');
        assert.strictEqual(pub.status, 200);
        assert.strictEqual(pub.body.enabled, false);
        assert.match(pub.body.reason, /GPU provider key/, 'the public status carries the plain reason');
        const anonymous = await request(h.base, 'GET', '/api/v1/own-endpoints');
        assert.strictEqual(anonymous.status, 401, 'the person API needs a person');
        const r = await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { model: 'deepseek-r1-32b' } });
        assert.strictEqual(r.status, 409);
        assert.match(r.text, /GPU provider key/);
        // a key but no cap: still off, and it says which one is missing
        await setGpus(h, { cap: '0' });
        const noCap = await h.ownEndpoints.status();
        assert.strictEqual(noCap.enabled, false);
        assert.match(noCap.reason, /monthly GPU cap/);
    } finally { await h.stop(); }
});

t.test('off when pay-as-you-go is not on, even with a key and a cap', async () => {
    const h = await plainHarness();
    try {
        await setGpus(h);
        const st = await h.ownEndpoints.status();
        assert.strictEqual(st.enabled, false);
        assert.match(st.reason, /Pay-as-you-go is not on/);
        const r = await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { model: 'deepseek-r1-32b' } });
        assert.strictEqual(r.status, 409);
        assert.match(r.text, /Pay-as-you-go is not on/);
    } finally { await h.stop(); }
});

t.test('the public status carries the GPU policy in force: quotes only or renting, and the monthly cap', async () => {
    const billing = await fakeBilling();
    const m = marketplace(billing);
    const h = await billingHarness(m);
    try {
        const none = await request(h.base, 'GET', '/api/v1/exchange/endpoints');
        assert.strictEqual(none.body.monthly_cap_nano, null, 'no cap set reads as no cap, never as a number');
        await setGpus(h, { cap: '50000000000' });
        const renting = await request(h.base, 'GET', '/api/v1/exchange/endpoints');
        assert.strictEqual(renting.body.enabled, true, renting.text);
        assert.strictEqual(renting.body.quote_only, false, 'renting');
        assert.strictEqual(renting.body.monthly_cap_nano, '50000000000', 'the cap, exact, as nano-USD text');
        // The owner switches rentals to quotes only: the status says so in words, and a start is refused before any GPU or hold.
        await h.settings.gpus.store.apply({ dry_run: true }, { merge: true, actor: OWNER, reason: 'the test' });
        const quotes = await request(h.base, 'GET', '/api/v1/exchange/endpoints');
        assert.strictEqual(quotes.body.enabled, false);
        assert.strictEqual(quotes.body.quote_only, true);
        assert.strictEqual(quotes.body.monthly_cap_nano, '50000000000');
        assert.match(quotes.body.reason, /quotes only/, 'a plain reason, not an empty one');
        const r = await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { model: 'deepseek-r1-32b' } });
        assert.strictEqual(r.status, 409);
        assert.match(r.text, /quotes only/);
        assert.strictEqual(m.api.calls.create.length, 0, 'nothing was rented');
        // The status reads the price book's ai.gpu margin; beside that read, Billing saw nothing: no hold, no money moved.
        assert.strictEqual(billing.calls.filter((c) => c.path !== '/api/v1/prices').length, 0, 'no hold was taken');
    } finally { await h.stop(); await billing.close(); }
});

t.test('switched to quotes only, or the cap lowered, while a start waits: nothing is rented and the hold goes back', async () => {
    const billing = await fakeBilling();
    const m = marketplace(billing);
    const h = await billingHarness(m);
    let during = null;   // what the owner does while the start waits: on the offer search, or on the Billing hold
    currentFetch = async (url, opts) => {
        const u = String(url);
        const at = u.includes('/api/v0/bundles') ? 'search' : (u.startsWith(billing.url) && /\/internal\/credits\/holds$/.test(new URL(u).pathname) ? 'hold' : null);
        if (during && at === during.at) { const act = during.act; during = null; await act(); }
        return m.fetchImpl(url, opts);
    };
    const quotesOnly = () => h.settings.gpus.store.apply({ dry_run: true }, { merge: true, actor: OWNER, reason: 'the test' });
    const renting = () => h.settings.gpus.store.apply({ dry_run: false }, { merge: true, actor: OWNER, reason: 'the test' });
    const startOne = async () => {
        const created = await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { model: 'deepseek-r1-32b' } });
        assert.strictEqual(created.status, 201, created.text);
        await h.ownEndpoints.tick();
        return h.ownEndpoints.get(PERSON, created.body.endpoint.id);
    };
    try {
        await setGpus(h, { cap: '50000000000' });
        // 1. the switch flips while the offers are searched: refused before any hold
        during = { at: 'search', act: quotesOnly };
        let ep = await startOne();
        assert.strictEqual(ep.status, 'refused');
        assert.match(String(ep.error), /quote-only/);
        assert.strictEqual(m.api.calls.create.length, 0, 'nothing was rented');
        assert.strictEqual(billing.calls.filter((c) => c.path === '/internal/credits/holds').length, 0, 'no hold was taken');

        // 2. the switch flips while the hold is taken: refused, and the hold is released
        await renting();
        during = { at: 'hold', act: quotesOnly };
        ep = await startOne();
        assert.strictEqual(ep.status, 'refused');
        assert.strictEqual(m.api.calls.create.length, 0, 'nothing was rented');
        assert.strictEqual(billing.holds.size, 1, 'the hold was taken');
        assert.deepStrictEqual([...billing.holds.values()].map((x) => x.status), ['released'], 'and given back');
        assert.strictEqual(billing.held, 0n);

        // 3. the cap is lowered while the hold is taken: refused, and the hold is released
        await renting();
        during = { at: 'hold', act: () => h.settings.gpus.store.apply({ monthly_cap: 1000000 }, { merge: true, actor: OWNER, reason: 'the test' }) };
        ep = await startOne();
        assert.strictEqual(ep.status, 'refused');
        assert.match(String(ep.error), /cap/);
        assert.strictEqual(m.api.calls.create.length, 0, 'nothing was rented past the lowered cap');
        assert.ok([...billing.holds.values()].every((x) => x.status === 'released'), 'every hold was given back');
        assert.strictEqual(billing.held, 0n);
    } finally { currentFetch = m.fetchImpl; await h.stop(); await billing.close(); }
});

t.test('policy-change-before-paid-handoff: switched to quotes only, off, or the cap lowered while the audit is written, nothing is rented', async () => {
    const billing = await fakeBilling();
    const m = marketplace(billing);
    const h = await billingHarness(m);
    // The owner acts during the last writes before the marketplace is paid: the row and the hold already exist.
    const realAudit = h.registry.audit;
    let during = null;   // { action, act }
    h.registry.audit = async (actor, action, ...rest) => {
        const out = await realAudit(actor, action, ...rest);
        if (during && action === during.action) { const act = during.act; during = null; await act(); }
        return out;
    };
    const apply = (values) => h.settings.gpus.store.apply(values, { merge: true, actor: OWNER, reason: 'the test' });
    const startOne = async () => {
        const created = await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { model: 'deepseek-r1-32b' } });
        assert.strictEqual(created.status, 201, created.text);
        await h.ownEndpoints.tick();
        return h.ownEndpoints.get(PERSON, created.body.endpoint.id);
    };
    const refusedCleanly = async (ep, label, pattern) => {
        assert.strictEqual(during, null, label + ': the owner did act');
        assert.strictEqual(ep.status, 'refused', label);
        assert.match(String(ep.error), pattern, label);
        assert.strictEqual(m.api.calls.create.length, 0, label + ': nothing was rented');
        assert.ok(billing.holds.size >= 1, label + ': the hold had been taken');
        assert.ok([...billing.holds.values()].every((x) => x.status === 'released'), label + ': every hold was given back');
        assert.strictEqual(billing.held, 0n, label);
        const live = await h.db.prepare("SELECT id FROM gpu_instances WHERE status IN ('starting', 'running', 'stopping')").all();
        assert.strictEqual(live.length, 0, label + ': the reservation row was given back');
        assert.strictEqual((await h.gpus.moneySummary()).reserved_nano, 0n, label + ': nothing is reserved against the month');
    };
    try {
        await setGpus(h, { cap: '50000000000' });
        // 1. quotes only, flipped on the last audit write before the marketplace call
        during = { action: 'gpu.instance.requested', act: () => apply({ dry_run: true }) };
        await refusedCleanly(await startOne(), 'quotes only', /quote-only/);

        // 2. the cap lowered below the reservation on the placement write
        await apply({ dry_run: false });
        during = { action: 'gpu.placement', act: () => apply({ monthly_cap: 1000000 }) };
        await refusedCleanly(await startOne(), 'cap lowered', /cap/);

        // 3. the cap taken away altogether (rentals off) on the last write
        await apply({ monthly_cap: 50000000000 });
        during = { action: 'gpu.instance.requested', act: () => apply({ monthly_cap: 0 }) };
        await refusedCleanly(await startOne(), 'rentals off', /cap/);

        // and with nothing changed the same start still rents
        await apply({ monthly_cap: 50000000000 });
        const ok = await startOne();
        assert.strictEqual(ok.status, 'starting', String(ok.error));
        assert.strictEqual(m.api.calls.create.length, 1, 'an unchanged policy still rents');
    } finally { h.registry.audit = realAudit; await h.stop(); await billing.close(); }
});

t.test('policy-change-during-final-budget-read: switched to quotes only or the cap lowered while the last budget summary is read, nothing is rented', async () => {
    const billing = await fakeBilling();
    const m = marketplace(billing);
    const h = await billingHarness(m);
    // Armed once the last audit before the marketplace call is written, the owner acts while the final
    // confirmation reads the month's reservations under the budget lock (the row and the hold already exist).
    const realAudit = h.registry.audit;
    const realTx = h.db.tx;
    let pending = null;   // the act, waiting for the last audit
    let armed = null;     // the act, waiting for the final budget read
    h.registry.audit = async (actor, action, ...rest) => {
        const out = await realAudit(actor, action, ...rest);
        if (pending && action === 'gpu.instance.requested') { armed = pending; pending = null; }
        return out;
    };
    h.db.tx = (fn, opts) => realTx((tdb) => {
        const wrapped = Object.create(tdb);
        wrapped.prepare = (text) => {
            const st = tdb.prepare(text);
            if (!/^SELECT \* FROM gpu_instances WHERE status IN/.test(text)) return st;
            const reading = Object.create(st);
            reading.all = async (...args) => {
                const rows = await st.all(...args);
                if (armed) { const act = armed; armed = null; await act(); }
                return rows;
            };
            return reading;
        };
        return fn(wrapped);
    }, opts);
    const apply = (values) => h.settings.gpus.store.apply(values, { merge: true, actor: OWNER, reason: 'the test' });
    const startOne = async () => {
        const created = await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { model: 'deepseek-r1-32b' } });
        assert.strictEqual(created.status, 201, created.text);
        await h.ownEndpoints.tick();
        return h.ownEndpoints.get(PERSON, created.body.endpoint.id);
    };
    const refusedCleanly = async (ep, label, pattern) => {
        assert.strictEqual(pending, null, label + ': the last audit was written');
        assert.strictEqual(armed, null, label + ': the owner acted during the final budget read');
        assert.strictEqual(ep.status, 'refused', label);
        assert.match(String(ep.error), pattern, label);
        assert.strictEqual(m.api.calls.create.length, 0, label + ': nothing was rented');
        assert.ok(billing.holds.size >= 1, label + ': the hold had been taken');
        assert.ok([...billing.holds.values()].every((x) => x.status === 'released'), label + ': every hold was given back');
        assert.strictEqual(billing.held, 0n, label);
        const live = await h.db.prepare("SELECT id FROM gpu_instances WHERE status IN ('starting', 'running', 'stopping')").all();
        assert.strictEqual(live.length, 0, label + ': the reservation row was given back');
        assert.strictEqual((await h.gpus.moneySummary()).reserved_nano, 0n, label + ': nothing is reserved against the month');
    };
    try {
        await setGpus(h, { cap: '50000000000' });
        // 1. quotes only, switched while the final budget summary is read
        pending = () => apply({ dry_run: true });
        await refusedCleanly(await startOne(), 'quotes only', /quote-only/);

        // 2. the cap lowered below the reservation while the final budget summary is read
        await apply({ dry_run: false });
        pending = () => apply({ monthly_cap: 1000000 });
        await refusedCleanly(await startOne(), 'cap lowered', /cap/);

        // and with nothing changed the same start still rents
        await apply({ monthly_cap: 50000000000 });
        const ok = await startOne();
        assert.strictEqual(ok.status, 'starting', String(ok.error));
        assert.strictEqual(m.api.calls.create.length, 1, 'an unchanged policy still rents');
    } finally { h.registry.audit = realAudit; h.db.tx = realTx; await h.stop(); await billing.close(); }
});

t.test('a person starts a private endpoint: the hold is taken first, the rent is never an offer, and the proxy answers', async () => {
    const billing = await fakeBilling();
    const m = marketplace(billing);
    const h = await billingHarness(m);
    try {
        await setGpus(h, { cap: '50000000000', idle: 1 });
        const created = await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { model: 'deepseek-r1-32b', idle_minutes: 1 } });
        assert.strictEqual(created.status, 201, created.text);
        const ep = created.body.endpoint;
        assert.strictEqual(ep.status, 'requested');
        assert.match(ep.url, /\/api\/v1\/own-endpoints\/oep_[^/]+\/v1$/);
        assert.strictEqual(m.api.calls.create.length, 0, 'nothing is rented before the reconciler takes the hold');
        assert.strictEqual(billing.calls.length, 0);

        // the reconciler starts it: search, hold, then the marketplace
        await h.ownEndpoints.tick();
        assert.strictEqual(m.api.calls.search, 1);
        assert.strictEqual(billing.calls.filter((c) => c.path === '/internal/credits/holds').length, 1, 'the hold was taken');
        assert.strictEqual(m.api.calls.create.length, 1, 'the instance was rented');
        let cur = await h.ownEndpoints.get(PERSON, ep.id);
        assert.strictEqual(cur.status, 'starting');
        assert.ok(BigInt(cur.reserved_nano) > 0n);

        // it comes up: the provider is NOT registered, so the router and the catalogue never see it
        now += 60_000;
        await h.gpus.tick();
        cur = await h.ownEndpoints.get(PERSON, ep.id);
        assert.strictEqual(cur.status, 'running');
        assert.strictEqual(await h.registry.getProvider('own-' + ep.id), null, 'a private endpoint is never an offer');

        // the owner's OpenAI-compatible call reaches the rented GPU and marks the use
        const proxied = await request(h.base, 'POST', `/api/v1/own-endpoints/${ep.id}/v1/chat/completions`, { tok: userToken(), body: { model: ep.id, messages: [{ role: 'user', content: 'hello' }] } });
        assert.strictEqual(proxied.status, 200, proxied.text);
        assert.strictEqual(proxied.body.choices[0].message.content, 'from your GPU');
        assert.strictEqual(m.chat.length, 1);
        const fresh = await h.db.prepare('SELECT last_used_at FROM gpu_instances WHERE own_endpoint_id = ?').get(ep.id);
        assert.ok(fresh.last_used_at, 'the use was marked (the idle timer is honest)');

        // a service token can never manage or call it
        const service = token('live', ['ai.run.create']);
        const refused = await request(h.base, 'GET', '/api/v1/own-endpoints', { tok: service });
        assert.strictEqual(refused.status, 403);

        // idle: it scales to zero after its own minute, and Billing settles the exact spent seconds
        now += 61_000;
        await h.gpus.tick();
        const stopped = await h.ownEndpoints.get(PERSON, ep.id);
        assert.strictEqual(stopped.status, 'stopped');
        assert.match(String(stopped.error || ''), /idle|scale/i);
        assert.strictEqual(m.api.calls.destroy.length, 1, 'the instance was given back');
        const settled = [...billing.settlements.values()][0];
        assert.ok(settled, 'the hold was settled');
        const row = await h.db.prepare('SELECT charged_nano FROM own_endpoints WHERE id = ?').get(ep.id);
        assert.strictEqual(settled.charge_nano_usd, String(row.charged_nano), 'the person pays exactly what the GPU ledger says');
        assert.ok(BigInt(settled.charge_nano_usd) > 0n);
        const spend = await h.gpus.moneySummary();
        assert.ok(spend.committed_nano <= spend.cap_nano, 'inside the owner cap');
    } finally { await h.stop(); await billing.close(); }
});

t.test('a private rent asks for a key of its own: the GPU starts with it, and only AI sends it', async () => {
    const billing = await fakeBilling();
    const m = marketplace(billing);
    const h = await billingHarness(m);
    try {
        await setGpus(h);
        const created = await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { model: 'deepseek-r1-32b' } });
        assert.strictEqual(created.status, 201, created.text);
        const ep = created.body.endpoint;
        await h.ownEndpoints.tick();
        assert.strictEqual(m.api.calls.create.length, 1, 'the instance was rented');
        const inst = await h.db.prepare('SELECT * FROM gpu_instances WHERE own_endpoint_id = ?').get(ep.id);
        const key = h.gpus.rentKey(inst);
        assert.match(String(key), /^[A-Za-z0-9_-]{43}$/, 'a key of its own');
        const args = String(m.api.calls.create[0].body.args);
        assert.ok(args.endsWith(' --api-key ' + key), 'the GPU\'s llama-server asks for that key: ' + args);
        assert.notStrictEqual(h.gpus.rentKey({ ...inst, id: inst.id + 'x' }), key, 'another rent has another key');
        assert.strictEqual(h.gpus.rentKey({ ...inst, own_endpoint_id: null, marketplace: 'tensordock' }), null, 'a shared offer where the command is not run has none');

        // the health check sends the key, and it comes up
        now += 60_000;
        await h.gpus.tick();
        assert.strictEqual((await h.ownEndpoints.get(PERSON, ep.id)).status, 'running');
        assert.ok(m.health.length >= 1);
        assert.ok(m.health.every((c) => c.headers.Authorization === 'Bearer ' + key), 'every health check sends the key');

        // the owner's call reaches the GPU with the rent's key, never with the person's token
        const tok = userToken();
        const proxied = await request(h.base, 'POST', `/api/v1/own-endpoints/${ep.id}/v1/chat/completions`, { tok, body: { model: ep.id, messages: [{ role: 'user', content: 'hello' }] } });
        assert.strictEqual(proxied.status, 200, proxied.text);
        assert.strictEqual(m.chat.length, 1);
        assert.strictEqual(m.chat[0].headers.Authorization, 'Bearer ' + key);
        assert.ok(!JSON.stringify(m.chat[0]).includes(tok), 'the person\'s token stays with AI');
        // the key is AI's alone: the person's own view of the endpoint never carries it
        const mine = await request(h.base, 'GET', `/api/v1/own-endpoints/${ep.id}`, { tok });
        assert.strictEqual(mine.status, 200, mine.text);
        assert.ok(!mine.text.includes(key), 'the endpoint view does not show the key');
    } finally { await h.stop(); await billing.close(); }
});

t.test('without the server key a private endpoint is off, with a plain reason; nothing is held or rented', async () => {
    const billing = await fakeBilling();
    const m = marketplace(billing);
    const env = billingEnv(billing);
    delete env.AI_CREDENTIALS_KEY;
    const h = await boot({ clock: { now: () => now }, fetchImpl: m.fetchImpl, env });
    try {
        await setGpus(h);
        const st = await h.ownEndpoints.status();
        assert.strictEqual(st.enabled, false);
        assert.match(st.reason, /AI_CREDENTIALS_KEY/);
        const r = await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { model: 'deepseek-r1-32b' } });
        assert.strictEqual(r.status, 409, r.text);
        // A start asked for directly (a row made before the key went away) is refused before the search and the hold.
        let held = 0;
        const res = await h.gpus.launchSpec(h.ownEndpoints.specFor({ id: 'oep_' + 'A'.repeat(26), source: 'catalog', catalog_key: 'deepseek-r1-32b' }), {
            ownEndpointId: 'oep_' + 'A'.repeat(26), beforeCreate: async () => { held += 1; },
        });
        assert.strictEqual(res.ok, false);
        assert.strictEqual(res.code, 'gpu.no_rent_key');
        assert.strictEqual(held, 0, 'no hold was taken');
        assert.strictEqual(m.api.calls.search, 0, 'no offer was searched');
        assert.strictEqual(m.api.calls.create.length, 0, 'nothing was rented');
        // A shared offer needs no rent key: the owner's catalog launch still rents.
        const shared = await h.gpus.launch('deepseek-r1-32b');
        assert.strictEqual(shared.ok, true, shared.reason);
        assert.ok(!String(m.api.calls.create[0].body.args).includes('--api-key'), 'a shared offer is started as before');
    } finally { await h.stop(); await billing.close(); }
});

t.test('a private rent goes only where its key is started: never to a marketplace that drops the command', async () => {
    // TensorDock (like Verda, Thunder, RunPod Serverless and the reserved server) starts what it starts and never
    // the command it is given, so a private rent there would answer without its key.
    const billing = await fakeBilling();
    const m = marketplace(billing);
    const deployed = [];
    let listed = 0;
    const h = await billingHarness(m);
    currentFetch = async (url, opts = {}) => {
        const u = String(url);
        const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
        if (u.startsWith('https://dashboard.tensordock.com/')) {
            if (u.endsWith('/client/list_gpus')) { listed += 1; return reply(200, [{ id: 'td-4090', model: 'RTX 4090', vram_gb: 24, price_per_hour: 0.01, location: 'US', storage: 200 }]); }
            if (u.endsWith('/client/deploy/single')) { deployed.push(JSON.parse(opts.body || '{}')); return reply(200, { vm_id: 'td-vm-1' }); }
        }
        return m.fetchImpl(url, opts);
    };
    const id = 'oep_' + 'T'.repeat(26);
    const spec = h.ownEndpoints.specFor({ id, source: 'weights', weights_repo: 'someone/My-Model-GGUF', weights_file: 'My-Model-Q4_K_M.gguf', context_window: 8192 });
    try {
        // Only a TensorDock key: the private rent is refused before any hold, and nothing is deployed.
        await setGpus(h, { key: null });
        await h.settings.gpus.store.setSecret('tensordock.key', 'td-test-key', { actor: OWNER, reason: 'the test' });
        let held = 0;
        const refused = await h.gpus.launchSpec(spec, { ownEndpointId: id, beforeCreate: async () => { held += 1; } });
        assert.strictEqual(refused.ok, false, 'a private rent cannot start where its key is never started');
        assert.strictEqual(held, 0, 'no hold was taken');
        assert.strictEqual(deployed.length, 0, 'nothing was deployed on TensorDock');
        assert.strictEqual(m.api.calls.create.length, 0, 'nothing was rented');
        // The cheaper TensorDock card beside Vast.ai: the private rent goes to Vast.ai, which starts its key.
        await h.settings.gpus.store.setSecret('vast.key', 'vast-test-key', { actor: OWNER, reason: 'the test' });
        const res = await h.gpus.launchSpec(spec, { ownEndpointId: id, beforeCreate: async () => { held += 1; } });
        assert.strictEqual(res.ok, true, res.reason);
        assert.strictEqual(deployed.length, 0, 'TensorDock was not rented');
        assert.strictEqual(m.api.calls.create.length, 1, 'Vast.ai was');
        const inst = await h.db.prepare('SELECT * FROM gpu_instances WHERE own_endpoint_id = ?').get(id);
        assert.strictEqual(inst.marketplace, 'vast');
        assert.ok(String(m.api.calls.create[0].body.args).endsWith(' --api-key ' + h.gpus.rentKey(inst)), 'started with its key');
        // A shared offer still sees every marketplace: TensorDock's card is the cheapest quote.
        const shared = await h.gpus.preview('deepseek-r1-32b', { runtimeSpec: spec });
        assert.strictEqual(shared.selected && shared.selected.marketplace, 'tensordock', JSON.stringify(shared.reasons));
        assert.ok(listed >= 1);
    } finally {
        await h.settings.gpus.store.deleteSecret('tensordock.key', { actor: OWNER, reason: 'test reset' }).catch(() => {});
        await h.stop(); await billing.close();
    }
});

t.test('the owner monthly cap stops a new start, with a plain reason', async () => {
    const billing = await fakeBilling();
    const m = marketplace(billing);
    const h = await billingHarness(m);
    try {
        await setGpus(h, { cap: '1000000' });   // $0.001: less than an hour of a $0.1348/h GPU
        const created = await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { model: 'deepseek-r1-32b' } });
        assert.strictEqual(created.status, 201);
        await h.ownEndpoints.tick();
        const cur = await h.ownEndpoints.get(PERSON, created.body.endpoint.id);
        assert.strictEqual(cur.status, 'refused');
        assert.match(String(cur.error), /cap/i);
        assert.strictEqual(m.api.calls.create.length, 0, 'nothing was rented');
        assert.strictEqual(billing.calls.length, 0, 'no hold was taken, no money moved');
    } finally { await h.stop(); await billing.close(); }
});

t.test('own weights and a LoRA run on the same provisioner, never on a catalog key', async () => {
    const billing = await fakeBilling();
    const m = marketplace(billing);
    const h = await billingHarness(m);
    try {
        await setGpus(h);
        const made = await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: {
            weights: { repo: 'someone/My-Model-GGUF', file: 'My-Model-Q4_K_M.gguf', lora_repo: 'someone/my-lora', lora_file: 'adapter.gguf' },
            display_name: 'My own weights',
        } });
        assert.strictEqual(made.status, 201, made.text);
        assert.strictEqual(made.body.endpoint.source, 'weights');
        await h.ownEndpoints.tick();
        assert.strictEqual(m.api.calls.create.length, 1);
        const body = m.api.calls.create[0].body;
        assert.match(String(body.args), /huggingface\.co\/someone\/My-Model-GGUF\/resolve\/main\/My-Model-Q4_K_M\.gguf/);
        assert.match(String(body.args), /--lora \/models\/adapter\.gguf/);
        // an invalid repository never reaches the marketplace
        const bad = await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { weights: { repo: 'file:///etc/passwd', file: 'x.gguf' } } });
        assert.strictEqual(bad.status, 422);
    } finally { await h.stop(); await billing.close(); }
});

t.test('a person sees only their own endpoints', async () => {
    const billing = await fakeBilling();
    const m = marketplace(billing);
    const h = await billingHarness(m);
    try {
        await setGpus(h);
        const made = await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { model: 'deepseek-r1-32b' } });
        assert.strictEqual(made.status, 201);
        const other = 'usr_01JAB2C3D4E5F6G7H8J9K0MNP8';
        const peek = await request(h.base, 'GET', `/api/v1/own-endpoints/${made.body.endpoint.id}`, { tok: userToken(other) });
        assert.strictEqual(peek.status, 404);
    } finally { await h.stop(); await billing.close(); }
});

t.test('the owner margin (ai.gpus markup_percent 5): the hold and the charge are the cost +5 %, shown beside the cost; Billing still sees the real cost', async () => {
    const billing = await fakeBilling();
    const m = marketplace(billing);
    const h = await billingHarness(m);
    try {
        await setGpus(h, { cap: '50000000000', idle: 1 });
        await h.settings.gpus.store.apply({ markup_percent: 5 }, { merge: true, actor: OWNER, reason: 'the test' });
        const created = await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { model: 'deepseek-r1-32b', idle_minutes: 1 } });
        assert.strictEqual(created.status, 201, created.text);
        const ep = created.body.endpoint;
        await h.ownEndpoints.tick();
        const inst = await h.db.prepare('SELECT hourly_nano, reserved_nano FROM gpu_instances WHERE own_endpoint_id = ?').get(ep.id);
        const plus5 = (n) => (BigInt(n) * 105n + 99n) / 100n;
        const hold = billing.calls.find((c) => c.path === '/internal/credits/holds');
        assert.strictEqual(hold.body.max_nano_usd, String(plus5(inst.reserved_nano)), 'the hold covers the cost +5 %');
        let cur = await h.ownEndpoints.get(PERSON, ep.id);
        assert.strictEqual(cur.hourly_nano, String(plus5(inst.hourly_nano)), 'the person sees their own hourly price');
        assert.strictEqual(cur.markup_percent, 5);
        assert.strictEqual(cur.gpu_hourly_nano, String(inst.hourly_nano), 'and the GPU\'s own cost beside it');

        // a change of the setting later never re-prices this rent
        await h.settings.gpus.store.apply({ markup_percent: 10 }, { merge: true, actor: OWNER, reason: 'the test' });
        now += 60_000;
        await h.gpus.tick();
        now += 61_000;
        await h.gpus.tick();
        cur = await h.ownEndpoints.get(PERSON, ep.id);
        assert.strictEqual(cur.status, 'stopped');
        const spent = BigInt((await h.db.prepare('SELECT spent_nano FROM gpu_instances WHERE own_endpoint_id = ?').get(ep.id)).spent_nano);
        assert.ok(spent > 0n);
        const settle = billing.calls.find((c) => /\/settle$/.test(c.path));
        assert.strictEqual(settle.body.supply_cost_nano_usd, String(spent), 'Billing records what the GPU really cost');
        const settled = [...billing.settlements.values()][0];
        assert.strictEqual(settled.charge_nano_usd, String(plus5(spent)), 'the person pays the cost +5 %, not the +10 % set later');
        const row = await h.db.prepare('SELECT charged_nano FROM own_endpoints WHERE id = ?').get(ep.id);
        assert.strictEqual(String(row.charged_nano), settled.charge_nano_usd);
        const listed = await request(h.base, 'GET', '/api/v1/own-endpoints', { tok: userToken() });
        assert.strictEqual(listed.status, 200, listed.text);
        assert.strictEqual(listed.body.status.markup_percent, 10, 'the page shows the margin in force now');
    } finally { await h.stop(); await billing.close(); }
});

t.test('when Billing charges less than AI asked, the rent keeps Billing\'s charge', async () => {
    const billing = await fakeBilling();
    const m = marketplace(billing);
    const h = await billingHarness(m);
    try {
        await setGpus(h, { cap: '50000000000', idle: 1 });
        const created = await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { model: 'deepseek-r1-32b', idle_minutes: 1 } });
        assert.strictEqual(created.status, 201, created.text);
        const ep = created.body.endpoint;
        await h.ownEndpoints.tick();
        now += 60_000;
        await h.gpus.tick();
        assert.strictEqual((await h.ownEndpoints.get(PERSON, ep.id)).status, 'running');
        billing.chargeCap = '1234';
        now += 61_000;
        await h.gpus.tick();
        const cur = await h.ownEndpoints.get(PERSON, ep.id);
        assert.strictEqual(cur.status, 'stopped');
        const settle = billing.calls.find((c) => /\/settle$/.test(c.path));
        assert.ok(settle, 'the hold was settled');
        const spent = BigInt((await h.db.prepare('SELECT spent_nano FROM gpu_instances WHERE own_endpoint_id = ?').get(ep.id)).spent_nano);
        assert.ok(spent > 1234n, 'AI asked for more than Billing charged');
        const settled = [...billing.settlements.values()][0];
        assert.strictEqual(settled.charge_nano_usd, '1234');
        const row = await h.db.prepare('SELECT charged_nano FROM own_endpoints WHERE id = ?').get(ep.id);
        assert.strictEqual(String(row.charged_nano), '1234', 'the rent records what Billing really charged');
        assert.strictEqual(cur.charged_nano, '1234', 'and the person sees the same figure');
    } finally { await h.stop(); await billing.close(); }
});

t.test('a settle whose answer was lost keeps Billing\'s charge once the queued retry is answered', async () => {
    const billing = await fakeBilling();
    const m = marketplace(billing);
    const h = await billingHarness(m);
    try {
        await h.db.prepare('DELETE FROM credit_settle_queue').run();
        await setGpus(h, { cap: '50000000000', idle: 1 });
        const created = await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { model: 'deepseek-r1-32b', idle_minutes: 1 } });
        assert.strictEqual(created.status, 201, created.text);
        const ep = created.body.endpoint;
        await h.ownEndpoints.tick();
        now += 60_000;
        await h.gpus.tick();
        assert.strictEqual((await h.ownEndpoints.get(PERSON, ep.id)).status, 'running');
        billing.chargeCap = '1234';
        billing.lostSettles = 1;
        now += 61_000;
        await h.gpus.tick();
        assert.strictEqual((await h.ownEndpoints.get(PERSON, ep.id)).status, 'stopped');
        const queued = await h.credits.pendingSettlements();
        assert.ok(queued.some((q) => q.id === 'gpu-settle:' + ep.id && q.status === 'queued'), 'the lost settle is queued for a retry');
        assert.strictEqual((await h.ownEndpoints.get(PERSON, ep.id)).charged_nano, '0', 'AI\'s own figure is not shown as paid before Billing answers');
        now += 10 * 60_000;
        const out = await h.credits.drainSettlements({ force: true });
        assert.strictEqual(out.sent, 1, JSON.stringify(out));
        assert.strictEqual([...billing.settlements.values()][0].charge_nano_usd, '1234', 'Billing collected 1234 once');
        const row = await h.db.prepare('SELECT charged_nano FROM own_endpoints WHERE id = ?').get(ep.id);
        assert.strictEqual(String(row.charged_nano), '1234', 'the rent records what the retried settle says Billing charged');
        assert.strictEqual((await h.ownEndpoints.get(PERSON, ep.id)).charged_nano, '1234', 'and the person sees the same figure');
    } finally { await h.stop(); await billing.close(); }
});

t.test('a queued settle Billing then refuses leaves the rent with no charge, as Billing charged nothing', async () => {
    const billing = await fakeBilling();
    const m = marketplace(billing);
    const h = await billingHarness(m);
    try {
        await h.db.prepare('DELETE FROM credit_settle_queue').run();
        await setGpus(h, { cap: '50000000000', idle: 1 });
        const created = await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { model: 'deepseek-r1-32b', idle_minutes: 1 } });
        assert.strictEqual(created.status, 201, created.text);
        const ep = created.body.endpoint;
        await h.ownEndpoints.tick();
        now += 60_000;
        await h.gpus.tick();
        assert.strictEqual((await h.ownEndpoints.get(PERSON, ep.id)).status, 'running');
        const balance = billing.balance;
        billing.downSettles = 1;
        billing.refusedSettles = 1;
        now += 61_000;
        await h.gpus.tick();
        assert.strictEqual((await h.ownEndpoints.get(PERSON, ep.id)).status, 'stopped');
        let queued = await h.credits.pendingSettlements();
        assert.ok(queued.some((q) => q.id === 'gpu-settle:' + ep.id && q.status === 'queued'), 'the settle Billing could not take is queued');
        assert.strictEqual((await h.ownEndpoints.get(PERSON, ep.id)).charged_nano, '0', 'no charge is shown before Billing answers');
        now += 10 * 60_000;
        const out = await h.credits.drainSettlements({ force: true });
        assert.strictEqual(out.review, 1, JSON.stringify(out));
        assert.strictEqual(billing.settlements.size, 0, 'Billing settled nothing');
        assert.strictEqual(billing.balance, balance, 'and took nothing from the Balance');
        const row = await h.db.prepare('SELECT charged_nano, billing_settled_at FROM own_endpoints WHERE id = ?').get(ep.id);
        assert.ok(row.billing_settled_at, 'the rent is done with (the queue keeps the row for review)');
        assert.strictEqual(String(row.charged_nano), '0', 'the rent records no charge');
        assert.strictEqual((await h.ownEndpoints.get(PERSON, ep.id)).charged_nano, '0', 'and the person sees none');
        const sends = billing.calls.filter((c) => /\/settle$/.test(c.path)).length;
        now += 30_000;
        await h.ownEndpoints.tick();
        assert.strictEqual(billing.calls.filter((c) => /\/settle$/.test(c.path)).length, sends, 'the next tick does not send it again');
        queued = await h.credits.pendingSettlements();
        assert.ok(queued.some((q) => q.id === 'gpu-settle:' + ep.id && q.status === 'review'), 'the refused settle waits for a person');
    } finally { await h.stop(); await billing.close(); }
});

t.test('a settle Billing refuses at once leaves the rent with no charge', async () => {
    const billing = await fakeBilling();
    const m = marketplace(billing);
    const h = await billingHarness(m);
    try {
        await h.db.prepare('DELETE FROM credit_settle_queue').run();
        await setGpus(h, { cap: '50000000000', idle: 1 });
        const created = await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { model: 'deepseek-r1-32b', idle_minutes: 1 } });
        assert.strictEqual(created.status, 201, created.text);
        const ep = created.body.endpoint;
        await h.ownEndpoints.tick();
        now += 60_000;
        await h.gpus.tick();
        assert.strictEqual((await h.ownEndpoints.get(PERSON, ep.id)).status, 'running');
        billing.refusedSettles = 1;
        now += 61_000;
        await h.gpus.tick();
        assert.strictEqual((await h.ownEndpoints.get(PERSON, ep.id)).status, 'stopped');
        const queued = await h.credits.pendingSettlements();
        assert.ok(queued.some((q) => q.id === 'gpu-settle:' + ep.id && q.status === 'review'), 'the refusal is kept for review');
        assert.strictEqual(billing.settlements.size, 0, 'Billing settled nothing');
        const row = await h.db.prepare('SELECT charged_nano, billing_settled_at FROM own_endpoints WHERE id = ?').get(ep.id);
        assert.ok(row.billing_settled_at);
        assert.strictEqual(String(row.charged_nano), '0', 'the rent records no charge');
    } finally { await h.stop(); await billing.close(); }
});

/** A running private rent on the Billing harness, its settle queue empty. */
async function runningRent(billing) {
    const m = marketplace(billing);
    const h = await billingHarness(m);
    await h.db.prepare('DELETE FROM credit_settle_queue').run();
    await setGpus(h, { cap: '50000000000', idle: 1 });
    const created = await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { model: 'deepseek-r1-32b', idle_minutes: 1 } });
    assert.strictEqual(created.status, 201, created.text);
    const ep = created.body.endpoint;
    await h.ownEndpoints.tick();
    now += 60_000;
    await h.gpus.tick();
    assert.strictEqual((await h.ownEndpoints.get(PERSON, ep.id)).status, 'running');
    return { h, ep };
}
const rentCharge = async (h, id) => String((await h.db.prepare('SELECT charged_nano FROM own_endpoints WHERE id = ?').get(id)).charged_nano);
const rentCost = async (h, id) => String((await h.db.prepare('SELECT spent_nano FROM gpu_instances WHERE own_endpoint_id = ?').get(id)).spent_nano);
const settleSends = (billing) => billing.calls.filter((c) => /\/settle$/.test(c.path)).length;

t.test('a queued settle Billing takes but answers with a charge that does not fit keeps AI\'s own figure, as a settle answered at once does', async () => {
    const billing = await fakeBilling();
    const { h, ep } = await runningRent(billing);
    try {
        billing.downSettles = 1;
        now += 61_000;
        await h.gpus.tick();
        assert.strictEqual((await h.ownEndpoints.get(PERSON, ep.id)).status, 'stopped');
        assert.strictEqual(await rentCharge(h, ep.id), '0', 'no charge before Billing answers');
        billing.answerCharge = '9300000000000000000';
        now += 10 * 60_000;
        const out = await h.credits.drainSettlements({ force: true });
        assert.strictEqual(out.sent, 1, JSON.stringify(out));
        assert.strictEqual(billing.settlements.size, 1, 'Billing settled it');
        assert.strictEqual(await rentCharge(h, ep.id), await rentCost(h, ep.id), 'the rent keeps AI\'s own figure (no margin here), not no charge');
        const sends = settleSends(billing);
        now += 30_000;
        const ticked = await h.ownEndpoints.tick();
        assert.strictEqual(ticked.aligned, 0, 'nothing is left to line up');
        assert.strictEqual(settleSends(billing), sends, 'and nothing is sent again');
    } finally { await h.stop(); await billing.close(); }
});

t.test('recording Billing\'s answer to a queued settle fails once: the next tick gives the rent Billing\'s charge', async () => {
    const billing = await fakeBilling();
    const { h, ep } = await runningRent(billing);
    const real = h.ownEndpoints.settledLater;
    try {
        billing.chargeCap = '1234';
        billing.downSettles = 1;
        now += 61_000;
        await h.gpus.tick();
        // The write of Billing's answer fails after the queue marked the settle sent (a dropped connection).
        h.ownEndpoints.settledLater = async () => { throw new Error('Connection terminated unexpectedly'); };
        now += 10 * 60_000;
        const out = await h.credits.drainSettlements({ force: true });
        h.ownEndpoints.settledLater = real;
        assert.strictEqual(out.sent, 1, JSON.stringify(out));
        assert.strictEqual([...billing.settlements.values()][0].charge_nano_usd, '1234', 'Billing collected 1234');
        assert.strictEqual(await rentCharge(h, ep.id), '0', 'the answer did not reach the rent');
        const sends = settleSends(billing);
        now += 30_000;
        assert.strictEqual((await h.ownEndpoints.tick()).aligned, 1);
        assert.strictEqual(await rentCharge(h, ep.id), '1234', 'the rent records what Billing charged');
        assert.strictEqual((await h.ownEndpoints.get(PERSON, ep.id)).charged_nano, '1234', 'and the person sees it');
        assert.strictEqual((await h.ownEndpoints.tick()).aligned, 0, 'a second tick has nothing to do');
        assert.strictEqual(settleSends(billing), sends, 'Billing is not asked again');
    } finally { h.ownEndpoints.settledLater = real; await h.stop(); await billing.close(); }
});

t.test('a rent the previous release queued with AI\'s own figure: refused, the next tick leaves it at no charge; delivered, at Billing\'s', async () => {
    for (const refused of [true, false]) {
        const billing = await fakeBilling();
        const { h, ep } = await runningRent(billing);
        const real = h.ownEndpoints.settledLater;
        try {
            billing.chargeCap = '1234';
            billing.downSettles = 1;
            if (refused) billing.refusedSettles = 1;
            now += 61_000;
            await h.gpus.tick();
            // What the previous release wrote for a queued settle: AI's own figure, before Billing answered.
            const figure = await rentCost(h, ep.id);
            await h.db.prepare('UPDATE own_endpoints SET charged_nano = ? WHERE id = ?').run(figure, ep.id);
            // That release recorded no answer either (it ran the queue, or the write failed).
            if (!refused) h.ownEndpoints.settledLater = async () => false;
            now += 10 * 60_000;
            const out = await h.credits.drainSettlements({ force: true });
            h.ownEndpoints.settledLater = real;
            assert.strictEqual(refused ? out.review : out.sent, 1, JSON.stringify(out));
            assert.strictEqual(await rentCharge(h, ep.id), figure);
            now += 30_000;
            assert.strictEqual((await h.ownEndpoints.tick()).aligned, 1);
            assert.strictEqual(await rentCharge(h, ep.id), refused ? '0' : '1234', refused ? 'Billing charged nothing' : 'Billing charged 1234');
            assert.strictEqual(billing.settlements.size, refused ? 0 : 1);
            assert.strictEqual((await h.ownEndpoints.tick()).aligned, 0, 'a second tick has nothing to do');
        } finally { h.ownEndpoints.settledLater = real; await h.stop(); await billing.close(); }
    }
});

t.test('a settle answer whose charge does not fit the row still marks the rent settled, and the settle is not sent again', async () => {
    const billing = await fakeBilling();
    const m = marketplace(billing);
    const h = await billingHarness(m);
    try {
        await h.db.prepare('DELETE FROM credit_settle_queue').run();
        await setGpus(h, { cap: '50000000000', idle: 1 });
        const created = await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { model: 'deepseek-r1-32b', idle_minutes: 1 } });
        assert.strictEqual(created.status, 201, created.text);
        const ep = created.body.endpoint;
        await h.ownEndpoints.tick();
        now += 60_000;
        await h.gpus.tick();
        assert.strictEqual((await h.ownEndpoints.get(PERSON, ep.id)).status, 'running');
        // 19 digits, so it looks like a figure, but above what the bigint column holds.
        billing.answerCharge = '9300000000000000000';
        now += 61_000;
        await h.gpus.tick();
        assert.strictEqual((await h.ownEndpoints.get(PERSON, ep.id)).status, 'stopped');
        const row = await h.db.prepare('SELECT charged_nano, billing_settled_at FROM own_endpoints WHERE id = ?').get(ep.id);
        assert.ok(row.billing_settled_at, 'the rent is marked settled');
        const spent = BigInt((await h.db.prepare('SELECT spent_nano FROM gpu_instances WHERE own_endpoint_id = ?').get(ep.id)).spent_nano);
        assert.strictEqual(String(row.charged_nano), String(spent), 'it keeps AI\'s own figure (no margin in this test)');
        const sends = () => billing.calls.filter((c) => /\/settle$/.test(c.path)).length;
        assert.strictEqual(sends(), 1);
        now += 30_000;
        await h.ownEndpoints.tick();
        await h.ownEndpoints.tick();
        assert.strictEqual(sends(), 1, 'the next ticks do not send the settle again');
        assert.deepStrictEqual(await h.credits.pendingSettlements(), [], 'nothing was queued');
    } finally { await h.stop(); await billing.close(); }
});

t.test('a person whose GPU margin is locked lower pays that one (Billing\'s price book, 12-08)', async () => {
    const billing = await fakeBilling();
    billing.gpuLocked = 2;
    const m = marketplace(billing);
    // Fresh boot: the credits manager caches a person's price book for five minutes, and the prior test cached the markup.
    now = T0;
    const h = await boot({ clock: { now: () => now }, fetchImpl: m.fetchImpl, env: billingEnv(billing) });
    try {
        await setGpus(h, { cap: '50000000000', idle: 1 });
        await h.settings.gpus.store.apply({ markup_percent: 5 }, { merge: true, actor: OWNER, reason: 'the test' });
        const created = await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { model: 'deepseek-r1-32b', idle_minutes: 1 } });
        assert.strictEqual(created.status, 201, created.text);
        await h.ownEndpoints.tick();
        const inst = await h.db.prepare('SELECT reserved_nano FROM gpu_instances WHERE own_endpoint_id = ?').get(created.body.endpoint.id);
        const hold = billing.calls.find((c) => c.path === '/internal/credits/holds');
        assert.strictEqual(hold.body.max_nano_usd, String((BigInt(inst.reserved_nano) * 102n + 99n) / 100n), 'the hold is the cost +2 %, not +5 %');
        assert.strictEqual((await h.ownEndpoints.get(PERSON, created.body.endpoint.id)).markup_percent, 2);
        assert.ok(billing.calls.some((c) => c.path === `/internal/credits/prices/${PERSON}`), 'Billing was asked for the person\'s prices');
    } finally { await h.stop(); await billing.close(); }
});

/** A fresh boot (the person's prices and the book are cached five minutes), margin 5 %, and one rent ticked. */
async function rentAtFive(billing) {
    const m = marketplace(billing);
    now = T0;
    const h = await boot({ clock: { now: () => now }, fetchImpl: m.fetchImpl, env: billingEnv(billing) });
    await setGpus(h, { cap: '50000000000', idle: 1 });
    await h.settings.gpus.store.apply({ markup_percent: 5 }, { merge: true, actor: OWNER, reason: 'the test' });
    const created = await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { model: 'deepseek-r1-32b', idle_minutes: 1 } });
    assert.strictEqual(created.status, 201, created.text);
    await h.ownEndpoints.tick();
    return { h, m, id: created.body.endpoint.id };
}

t.test('the setting is above the price book\'s ai.gpu margin: the hold is the book\'s margin, the one the status shows', async () => {
    const billing = await fakeBilling();
    billing.bookGpu = 3;
    const { h, id } = await rentAtFive(billing);
    try {
        const inst = await h.db.prepare('SELECT reserved_nano FROM gpu_instances WHERE own_endpoint_id = ?').get(id);
        const hold = billing.calls.find((c) => c.path === '/internal/credits/holds');
        assert.ok(hold, 'the rent took its hold');
        assert.strictEqual(hold.body.max_nano_usd, String((BigInt(inst.reserved_nano) * 103n + 99n) / 100n), 'the hold is the cost +3 % (the book), not +5 % (the setting)');
        assert.strictEqual((await h.ownEndpoints.get(PERSON, id)).markup_percent, 3, 'the rent keeps 3 %, so the settle charges 3 %');
        const pub = await request(h.base, 'GET', '/api/v1/exchange/endpoints');
        assert.strictEqual(pub.body.markup_percent, 3, 'the status shows the margin the rent is charged');
    } finally { await h.stop(); await billing.close(); }
});

t.test('a person\'s locked GPU margin above the book\'s: the hold still keeps to the book', async () => {
    const billing = await fakeBilling();
    billing.gpuLocked = 4;
    billing.bookGpu = 3;
    const { h, id } = await rentAtFive(billing);
    try {
        const inst = await h.db.prepare('SELECT reserved_nano FROM gpu_instances WHERE own_endpoint_id = ?').get(id);
        const hold = billing.calls.find((c) => c.path === '/internal/credits/holds');
        assert.strictEqual(hold.body.max_nano_usd, String((BigInt(inst.reserved_nano) * 103n + 99n) / 100n), 'the cost +3 %, not the locked +4 %');
        assert.strictEqual((await h.ownEndpoints.get(PERSON, id)).markup_percent, 3);
    } finally { await h.stop(); await billing.close(); }
});

t.test('the book\'s ai.gpu row turns unreadable after a good 3 %: a locked 4 % is still held at the last confirmed 3 %', async () => {
    const billing = await fakeBilling();
    billing.gpuLocked = 4;
    billing.bookGpu = 3;
    const m = marketplace(billing);
    now = T0;
    const h = await boot({ clock: { now: () => now }, fetchImpl: m.fetchImpl, env: billingEnv(billing) });
    try {
        await setGpus(h, { cap: '50000000000', idle: 1 });
        await h.settings.gpus.store.apply({ markup_percent: 5 }, { merge: true, actor: OWNER, reason: 'the test' });
        const pub = await request(h.base, 'GET', '/api/v1/exchange/endpoints');
        assert.strictEqual(pub.body.markup_percent, 3, 'the book\'s 3 % was read well');
        billing.bookGpu = 'n/a';
        now += 6 * 60 * 1000;   // past the book's five minutes, so the rent reads the unreadable row
        const reads = billing.calls.filter((c) => c.path === '/api/v1/prices').length;
        const created = await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { model: 'deepseek-r1-32b', idle_minutes: 1 } });
        assert.strictEqual(created.status, 201, created.text);
        await h.ownEndpoints.tick();
        assert.ok(billing.calls.filter((c) => c.path === '/api/v1/prices').length > reads, 'the newer book was read');
        const inst = await h.db.prepare('SELECT reserved_nano FROM gpu_instances WHERE own_endpoint_id = ?').get(created.body.endpoint.id);
        const hold = billing.calls.find((c) => c.path === '/internal/credits/holds');
        assert.ok(hold, 'the rent took its hold');
        assert.strictEqual(hold.body.max_nano_usd, String((BigInt(inst.reserved_nano) * 103n + 99n) / 100n), 'the cost +3 %, not the locked +4 %');
        assert.strictEqual((await h.ownEndpoints.get(PERSON, created.body.endpoint.id)).markup_percent, 3);
    } finally { await h.stop(); await billing.close(); }
});

t.test('the book\'s ai.gpu value turns into the JSON array [7] after a good 3 %: a locked 4 % is still held at 3 %, not lifted to 4 %', async () => {
    const billing = await fakeBilling();
    billing.gpuLocked = 4;
    billing.bookGpu = 3;
    const m = marketplace(billing);
    now = T0;
    const h = await boot({ clock: { now: () => now }, fetchImpl: m.fetchImpl, env: billingEnv(billing) });
    try {
        await setGpus(h, { cap: '50000000000', idle: 1 });
        await h.settings.gpus.store.apply({ markup_percent: 5 }, { merge: true, actor: OWNER, reason: 'the test' });
        const pub = await request(h.base, 'GET', '/api/v1/exchange/endpoints');
        assert.strictEqual(pub.body.markup_percent, 3, 'the book\'s 3 % was read well');
        billing.bookGpu = [7];   // Number([7]) is 7: the value must be read as unreadable, not as 7 %
        now += 6 * 60 * 1000;   // past the book's five minutes, so the rent reads the unreadable row
        const reads = billing.calls.filter((c) => c.path === '/api/v1/prices').length;
        const created = await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { model: 'deepseek-r1-32b', idle_minutes: 1 } });
        assert.strictEqual(created.status, 201, created.text);
        await h.ownEndpoints.tick();
        assert.ok(billing.calls.filter((c) => c.path === '/api/v1/prices').length > reads, 'the newer book was read');
        const inst = await h.db.prepare('SELECT reserved_nano FROM gpu_instances WHERE own_endpoint_id = ?').get(created.body.endpoint.id);
        const hold = billing.calls.find((c) => c.path === '/internal/credits/holds');
        assert.ok(hold, 'the rent took its hold');
        assert.strictEqual(hold.body.max_nano_usd, String((BigInt(inst.reserved_nano) * 103n + 99n) / 100n), 'the cost +3 %, not the locked +4 %');
        assert.strictEqual((await h.ownEndpoints.get(PERSON, created.body.endpoint.id)).markup_percent, 3);
        const after = await request(h.base, 'GET', '/api/v1/exchange/endpoints');
        assert.strictEqual(after.body.markup_percent, 3, 'the status after the refresh still shows 3 %, not the setting\'s 5 %');
        assert.strictEqual(after.body.markup_checked, true);
    } finally { await h.stop(); await billing.close(); }
});

t.test('the book never read and no locked margin: no hold and no rent at a margin nobody confirmed', async () => {
    const billing = await fakeBilling();
    billing.bookDown = true;
    billing.bookGpu = 3;
    const { h, m, id } = await rentAtFive(billing);
    try {
        assert.ok(billing.calls.some((c) => c.path === '/api/v1/prices'), 'the price list was asked');
        assert.ok(!billing.calls.some((c) => c.path === '/internal/credits/holds'), 'no hold at the unchecked +5 %');
        assert.strictEqual(m.api.calls.create.length, 0, 'nothing was rented');
        const cur = await h.ownEndpoints.get(PERSON, id);
        assert.strictEqual(cur.status, 'refused');
        assert.match(String(cur.error || ''), /prices could not be read/i);
    } finally { await h.stop(); await billing.close(); }
});

t.test('the book never read but the person\'s locked margin is: the rent goes ahead at the locked margin', async () => {
    const billing = await fakeBilling();
    billing.bookDown = true;
    billing.gpuLocked = 2;
    const { h, id } = await rentAtFive(billing);
    try {
        const inst = await h.db.prepare('SELECT reserved_nano FROM gpu_instances WHERE own_endpoint_id = ?').get(id);
        const hold = billing.calls.find((c) => c.path === '/internal/credits/holds');
        assert.ok(hold, 'Billing confirmed this person\'s margin, so the hold is taken');
        assert.strictEqual(hold.body.max_nano_usd, String((BigInt(inst.reserved_nano) * 102n + 99n) / 100n));
    } finally { await h.stop(); await billing.close(); }
});

t.test('a person\'s prices cannot be read: the hold still takes no more than the price book\'s current GPU margin', async () => {
    const billing = await fakeBilling();
    billing.pricesDown = true;
    billing.bookGpu = 3;
    const m = marketplace(billing);
    now = T0;
    const h = await boot({ clock: { now: () => now }, fetchImpl: m.fetchImpl, env: billingEnv(billing) });
    try {
        await setGpus(h, { cap: '50000000000', idle: 1 });
        await h.settings.gpus.store.apply({ markup_percent: 5 }, { merge: true, actor: OWNER, reason: 'the test' });
        const created = await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { model: 'deepseek-r1-32b', idle_minutes: 1 } });
        assert.strictEqual(created.status, 201, created.text);
        await h.ownEndpoints.tick();
        const inst = await h.db.prepare('SELECT reserved_nano FROM gpu_instances WHERE own_endpoint_id = ?').get(created.body.endpoint.id);
        assert.ok(billing.calls.some((c) => c.path === `/internal/credits/prices/${PERSON}`), 'Billing was asked for the person\'s prices first');
        assert.ok(billing.calls.some((c) => c.path === '/api/v1/prices'), 'then the public price list');
        const hold = billing.calls.find((c) => c.path === '/internal/credits/holds');
        assert.strictEqual(hold.body.max_nano_usd, String((BigInt(inst.reserved_nano) * 103n + 99n) / 100n), 'the hold is the cost +3 % (the book), not +5 % (the setting)');
        assert.strictEqual((await h.ownEndpoints.get(PERSON, created.body.endpoint.id)).markup_percent, 3, 'the rent keeps the book\'s 3 %');
    } finally { await h.stop(); await billing.close(); }
});

t.test('the price list read well once, then Billing answers 503: the hold keeps to the last book read, not the setting', async () => {
    const billing = await fakeBilling();
    billing.pricesDown = true;
    billing.bookGpu = 3;
    const m = marketplace(billing);
    now = T0;
    const h = await boot({ clock: { now: () => now }, fetchImpl: m.fetchImpl, env: billingEnv(billing) });
    try {
        await setGpus(h, { cap: '50000000000', idle: 1 });
        await h.settings.gpus.store.apply({ markup_percent: 5 }, { merge: true, actor: OWNER, reason: 'the test' });
        const first = await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { model: 'deepseek-r1-32b', idle_minutes: 1 } });
        assert.strictEqual(first.status, 201, first.text);
        await h.ownEndpoints.tick();
        assert.strictEqual((await h.ownEndpoints.get(PERSON, first.body.endpoint.id)).markup_percent, 3, 'the first rent read the book: +3 %');

        // Past the book's five minutes, Billing's price list fails too; a second person starts a rent.
        billing.bookDown = true;
        now += 6 * 60 * 1000;
        const other = 'usr_01JAB2C3D4E5F6G7H8J9K0MNP8';
        const second = await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(other), body: { model: 'deepseek-r1-32b', idle_minutes: 1 } });
        assert.strictEqual(second.status, 201, second.text);
        const before = billing.calls.length;
        await h.ownEndpoints.tick();
        assert.ok(billing.calls.slice(before).some((c) => c.path === '/api/v1/prices'), 'the book was asked again and failed');
        const hold = billing.calls.slice(before).find((c) => c.path === '/internal/credits/holds');
        assert.ok(hold, 'the rent still takes its hold');
        const inst = await h.db.prepare('SELECT reserved_nano FROM gpu_instances WHERE own_endpoint_id = ?').get(second.body.endpoint.id);
        assert.strictEqual(hold.body.max_nano_usd, String((BigInt(inst.reserved_nano) * 103n + 99n) / 100n), 'the hold is the cost +3 % (the last book read), not +5 %');
        assert.strictEqual((await h.ownEndpoints.get(other, second.body.endpoint.id)).markup_percent, 3);
    } finally { await h.stop(); await billing.close(); }
});

t.test('neither the person\'s prices nor the price list can be read, the setting above nothing confirmed: no hold, no rent', async () => {
    const billing = await fakeBilling();
    billing.pricesDown = true;
    billing.bookDown = true;
    billing.bookGpu = 3;
    const m = marketplace(billing);
    now = T0;
    const h = await boot({ clock: { now: () => now }, fetchImpl: m.fetchImpl, env: billingEnv(billing) });
    try {
        await setGpus(h, { cap: '50000000000', idle: 1 });
        await h.settings.gpus.store.apply({ markup_percent: 5 }, { merge: true, actor: OWNER, reason: 'the test' });
        const created = await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { model: 'deepseek-r1-32b', idle_minutes: 1 } });
        assert.strictEqual(created.status, 201, created.text);
        await h.ownEndpoints.tick();
        assert.ok(billing.calls.some((c) => c.path === '/api/v1/prices'), 'the price list was asked');
        assert.ok(!billing.calls.some((c) => c.path === '/internal/credits/holds'), 'no hold at a margin nobody confirmed');
        assert.strictEqual(m.api.calls.create.length, 0, 'nothing was rented');
        const cur = await h.ownEndpoints.get(PERSON, created.body.endpoint.id);
        assert.strictEqual(cur.status, 'refused');
        assert.match(String(cur.error || ''), /prices could not be read/i);
    } finally { await h.stop(); await billing.close(); }
});

t.test('the price list answers 200 with something other than the book: read as unreadable, not as an empty book; no hold above it', async () => {
    const billing = await fakeBilling();
    billing.pricesDown = true;
    billing.bookOther = true;
    billing.bookGpu = 3;
    const m = marketplace(billing);
    now = T0;
    const h = await boot({ clock: { now: () => now }, fetchImpl: m.fetchImpl, env: billingEnv(billing) });
    try {
        await setGpus(h, { cap: '50000000000', idle: 1 });
        await h.settings.gpus.store.apply({ markup_percent: 5 }, { merge: true, actor: OWNER, reason: 'the test' });
        const created = await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { model: 'deepseek-r1-32b', idle_minutes: 1 } });
        assert.strictEqual(created.status, 201, created.text);
        await h.ownEndpoints.tick();
        assert.ok(billing.calls.some((c) => c.path === '/api/v1/prices'), 'the price list was asked');
        assert.ok(!billing.calls.some((c) => c.path === '/internal/credits/holds'), 'no hold at the unchecked +5 %');
        assert.strictEqual(m.api.calls.create.length, 0, 'nothing was rented');
        assert.strictEqual((await h.ownEndpoints.get(PERSON, created.body.endpoint.id)).status, 'refused');
    } finally { await h.stop(); await billing.close(); }
});

/** Hold the marketplace's answer to the first call whose URL contains `part`, until release() is called. */
function pauseAt(m, part) {
    let release;
    let reached;
    const opened = new Promise((r) => { release = r; });
    const arrived = new Promise((r) => { reached = r; });
    let paused = false;
    const inner = m.fetchImpl;
    m.fetchImpl = async (url, opts) => {
        if (!paused && String(url).includes(part)) { paused = true; reached(); await opened; }
        return inner(url, opts);
    };
    currentFetch = m.fetchImpl;
    return { arrived, release };
}

async function liveRents(h, id) {
    return h.db.prepare("SELECT * FROM gpu_instances WHERE own_endpoint_id = ? AND status IN ('starting', 'running', 'stopping')").all(id);
}

t.test('ready-before-launch-link: an already running rent stays linked and running', async () => {
    const billing = await fakeBilling();
    const m = marketplace(billing);
    const h = await billingHarness(m);
    const launch = h.gpus.launchSpec;
    try {
        await setGpus(h);
        const created = await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { model: 'deepseek-r1-32b' } });
        assert.strictEqual(created.status, 201, created.text);
        const id = created.body.endpoint.id;
        const read = () => h.db.prepare('SELECT status, instance_id, started_at, ready_at, url FROM own_endpoints WHERE id = ?').get(id);
        let ready;
        h.gpus.launchSpec = async (...args) => {
            const result = await launch(...args);
            // Run the real readiness pass before the caller gets the marketplace result.
            now += 60_000;
            await h.gpus.tick();
            ready = await read();
            now += 1000;
            return result;
        };
        const pass = await h.ownEndpoints.tick();
        assert.strictEqual(ready.status, 'running');
        assert.ok(ready.instance_id && ready.ready_at && ready.url);
        assert.deepStrictEqual(await read(), ready, 'the later link must not stop or re-date this rent');
        assert.strictEqual(pass.started, 1);
        assert.deepStrictEqual((await liveRents(h, id)).map(r => r.id), [ready.instance_id]);
        assert.strictEqual(billing.settlements.size, 0);
    } finally { h.gpus.launchSpec = launch; await h.stop(); await billing.close(); }
});

t.test('stopped while the GPU is being rented: the new rent is given back and the hold settles for the seconds it ran', async () => {
    const billing = await fakeBilling();
    const m = marketplace(billing);
    const h = await billingHarness(m);
    let gate = null;
    try {
        await setGpus(h, { cap: '50000000000' });
        const created = await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { model: 'deepseek-r1-32b' } });
        assert.strictEqual(created.status, 201, created.text);
        const id = created.body.endpoint.id;
        gate = pauseAt(m, '/api/v0/asks/');
        const starting = h.ownEndpoints.tick();
        await gate.arrived;
        assert.strictEqual(billing.calls.filter((c) => c.path === '/internal/credits/holds').length, 1, 'the hold is taken before the rent');

        const stopped = await request(h.base, 'POST', `/api/v1/own-endpoints/${id}/stop`, { tok: userToken() });
        assert.strictEqual(stopped.status, 200, stopped.text);
        assert.strictEqual(stopped.body.endpoint.status, 'stopping', 'a start in flight is stopping, not stopped');

        // a second pass meanwhile neither starts it again nor closes it before the rent comes back
        await h.ownEndpoints.tick();
        assert.strictEqual(m.api.calls.search, 1);
        assert.strictEqual((await h.ownEndpoints.get(PERSON, id)).status, 'stopping');

        now += 30_000;
        gate.release();
        await starting;
        assert.deepStrictEqual(await liveRents(h, id), [], 'no GPU runs for a stopped endpoint');
        assert.strictEqual(m.api.calls.create.length, 1);
        assert.strictEqual(m.api.calls.destroy.length, 1, 'the new rent was given back');
        const row = await h.db.prepare('SELECT * FROM own_endpoints WHERE id = ?').get(id);
        assert.strictEqual(row.status, 'stopped');
        assert.ok(row.instance_id, 'the rent stays on the row, so its seconds are known');
        assert.ok(row.billing_settled_at);
        const settled = [...billing.settlements.values()];
        assert.strictEqual(settled.length, 1, 'the hold was settled, not released');
        assert.strictEqual(billing.releases.length, 0);
        assert.ok(BigInt(settled[0].charge_nano_usd) > 0n, 'the person pays the seconds the GPU ran');
        assert.strictEqual(settled[0].charge_nano_usd, String(row.charged_nano));
        assert.strictEqual(billing.held, 0n, 'nothing is left held');

        await h.ownEndpoints.tick();
        assert.strictEqual(m.api.calls.create.length, 1, 'a later pass rents nothing');
    } finally { if (gate) gate.release(); await h.stop(); await billing.close(); }
});

// Account deletion (server/account-data.js): a person who rents their own GPU deletes their account. The erase is
// confirmed, the row keeps no trace of who rented it, and the next pass gives the GPU back as the service and settles
// the hold for the seconds it ran.
t.test('a person who rents their own GPU deletes their account: the deletion completes, the rent is given back and settles', async () => {
    const billing = await fakeBilling();
    const m = marketplace(billing);
    const h = await billingHarness(m);
    try {
        await setGpus(h, { cap: '50000000000' });
        const created = await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { model: 'deepseek-r1-32b' } });
        assert.strictEqual(created.status, 201, created.text);
        const id = created.body.endpoint.id;
        await h.ownEndpoints.tick();
        now += 60_000;
        await h.gpus.tick();
        assert.strictEqual((await h.ownEndpoints.get(PERSON, id)).status, 'running');

        now += 60_000;
        const accountData = require('../server/account-data').create({ db: h.db, log: { info() {}, warn() {}, error() {} } });
        const { erased, retained } = await accountData.erase([PERSON]);
        assert.strictEqual(erased.own_endpoints, 1, JSON.stringify({ erased, retained }));
        const row = await h.db.prepare('SELECT * FROM own_endpoints WHERE id = ?').get(id);
        assert.deepStrictEqual([row.subject, row.status, row.display_name, row.url], [null, 'stopping', 'deleted endpoint', null]);
        assert.deepStrictEqual(await h.ownEndpoints.list(PERSON), [], 'nothing is listed under the erased account');

        await h.ownEndpoints.tick();
        assert.deepStrictEqual(await liveRents(h, id), [], 'no GPU runs for the erased account');
        assert.strictEqual(m.api.calls.destroy.length, 1, 'the rent was given back');
        const done = await h.db.prepare('SELECT * FROM own_endpoints WHERE id = ?').get(id);
        assert.strictEqual(done.status, 'stopped');
        assert.ok(done.billing_settled_at, 'the hold settled');
        const settled = [...billing.settlements.values()];
        assert.strictEqual(settled.length, 1);
        assert.strictEqual(settled[0].charge_nano_usd, String(done.charged_nano), 'the seconds it ran are paid');
        assert.strictEqual(billing.held, 0n, 'nothing is left held');
        const actors = (await h.db.prepare("SELECT actor FROM audit_log WHERE action = 'gpu.instance.destroy' AND target_id = ?").all(done.instance_id)).map((r) => r.actor);
        assert.deepStrictEqual(actors, ['service:ai'], 'the service gives the rent back, never a person without an id');
    } finally { await h.stop(); await billing.close(); }
});

t.test('stopped while the offer is searched: no hold, no rent, and it is stopped', async () => {
    const billing = await fakeBilling();
    const m = marketplace(billing);
    const h = await billingHarness(m);
    let gate = null;
    try {
        await setGpus(h, { cap: '50000000000' });
        const created = await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { model: 'deepseek-r1-32b' } });
        const id = created.body.endpoint.id;
        gate = pauseAt(m, '/api/v0/bundles');
        const starting = h.ownEndpoints.tick();
        await gate.arrived;
        assert.strictEqual((await h.ownEndpoints.stop(PERSON, id)).status, 'stopping');
        gate.release();
        await starting;
        assert.strictEqual(billing.calls.filter((c) => c.path === '/internal/credits/holds').length, 0, 'no hold was taken');
        assert.strictEqual(m.api.calls.create.length, 0, 'nothing was rented');
        assert.deepStrictEqual(await liveRents(h, id), []);
        assert.strictEqual((await h.ownEndpoints.get(PERSON, id)).status, 'stopped');
        await h.ownEndpoints.tick();
        assert.strictEqual(m.api.calls.create.length, 0, 'a later pass rents nothing');
    } finally { if (gate) gate.release(); await h.stop(); await billing.close(); }
});

t.test('stopped before any pass: stopped at once, and nothing is rented later', async () => {
    const billing = await fakeBilling();
    const m = marketplace(billing);
    const h = await billingHarness(m);
    try {
        await setGpus(h, { cap: '50000000000' });
        const created = await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { model: 'deepseek-r1-32b' } });
        const id = created.body.endpoint.id;
        assert.strictEqual((await h.ownEndpoints.stop(PERSON, id)).status, 'stopped');
        await h.ownEndpoints.tick();
        assert.strictEqual(m.api.calls.search, 0);
        assert.strictEqual(billing.calls.length, 0);
        assert.strictEqual((await h.ownEndpoints.get(PERSON, id)).status, 'stopped');
    } finally { await h.stop(); await billing.close(); }
});

t.test('a start cut off by a restart is picked up: its rent is linked, or with none it is refused and the hold released', async () => {
    const billing = await fakeBilling();
    const m = marketplace(billing);
    const h = await billingHarness(m);
    try {
        await setGpus(h, { cap: '50000000000' });
        const a = (await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { model: 'deepseek-r1-32b' } })).body.endpoint.id;
        // the start that got as far as the rent, as a restart left it: claimed, held, rented, never linked
        await h.ownEndpoints.tick();
        await h.db.prepare("UPDATE own_endpoints SET instance_id = NULL WHERE id = ?").run(a);
        const rent = (await liveRents(h, a))[0];
        assert.ok(rent);
        // and one claimed and held but never rented
        const b = (await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { model: 'deepseek-r1-32b' } })).body.endpoint.id;
        const held = { hold_id: 'hld_' + 'B'.repeat(26), held: '1000', status: 'active', max: '1000' };
        billing.holds.set('gpu-hold:' + b, held);
        billing.held += 1000n;
        await h.db.prepare("UPDATE own_endpoints SET status = 'starting', billing_hold_id = ?, updated_at = ? WHERE id = ?").run(held.hold_id, new Date(now).toISOString(), b);

        await h.ownEndpoints.tick();
        assert.strictEqual((await h.db.prepare('SELECT instance_id FROM own_endpoints WHERE id = ?').get(a)).instance_id, null, 'a fresh claim is left alone');
        now += 11 * 60_000;
        await h.ownEndpoints.tick();
        assert.strictEqual((await h.db.prepare('SELECT instance_id FROM own_endpoints WHERE id = ?').get(a)).instance_id, rent.id, 'the rent is linked');
        const cut = await h.db.prepare('SELECT * FROM own_endpoints WHERE id = ?').get(b);
        assert.strictEqual(cut.status, 'refused');
        assert.ok(cut.billing_settled_at, 'its hold was released');
        assert.deepStrictEqual(billing.releases, [held.hold_id], 'only its own hold was released');
        assert.strictEqual(m.api.calls.create.length, 1);
    } finally { await h.stop(); await billing.close(); }
});

/** A start a restart cut off after the rent: claimed, held and rented, but the row never learnt its rent. */
async function cutAfterRent(billing) {
    const m = marketplace(billing);
    const h = await billingHarness(m);
    await h.db.prepare('DELETE FROM credit_settle_queue').run();
    await setGpus(h, { cap: '50000000000', idle: 1 });
    const id = (await request(h.base, 'POST', '/api/v1/own-endpoints', { tok: userToken(), body: { model: 'deepseek-r1-32b', idle_minutes: 1 } })).body.endpoint.id;
    await h.ownEndpoints.tick();
    await h.db.prepare('UPDATE own_endpoints SET instance_id = NULL, updated_at = ? WHERE id = ?').run(new Date(now).toISOString(), id);
    const rent = (await liveRents(h, id))[0];
    assert.ok(rent, 'the rent runs');
    return { h, m, id, rent };
}

t.test('a start cut off by a restart whose rent turns ready before recovery: the rent is linked, reached, and its seconds settle', async () => {
    const billing = await fakeBilling();
    const { h, m, id, rent } = await cutAfterRent(billing);
    try {
        // the provisioner sees the rent ready a minute later, long before recoverStart's ten minutes
        now += 60_000;
        await h.gpus.tick();
        const row = await h.db.prepare('SELECT * FROM own_endpoints WHERE id = ?').get(id);
        assert.strictEqual(row.status, 'running');
        assert.strictEqual(row.instance_id, rent.id, 'ready links the rent it reports');
        const proxied = await request(h.base, 'POST', `/api/v1/own-endpoints/${id}/v1/chat/completions`, { tok: userToken(), body: { model: id, messages: [{ role: 'user', content: 'hello' }] } });
        assert.strictEqual(proxied.status, 200, proxied.text);
        assert.strictEqual(m.chat.length, 1, 'the owner reaches their GPU');
        // idle past its minute: given back, and the person pays the seconds it ran
        now += 61_000;
        await h.gpus.tick();
        const done = await h.db.prepare('SELECT * FROM own_endpoints WHERE id = ?').get(id);
        assert.strictEqual(done.status, 'stopped');
        const settled = [...billing.settlements.values()];
        assert.strictEqual(settled.length, 1, 'the hold was settled, not released');
        assert.ok(BigInt(settled[0].charge_nano_usd) > 0n, 'the seconds it ran are charged');
        assert.strictEqual(String(done.charged_nano), await rentCost(h, id));
        assert.strictEqual(billing.held, 0n);
    } finally { await h.stop(); await billing.close(); }
});

t.test('a start cut off by a restart, then stopped before recovery: the rent is given back and its seconds settle', async () => {
    const billing = await fakeBilling();
    const { h, id, rent } = await cutAfterRent(billing);
    try {
        now += 60_000;
        assert.strictEqual((await h.ownEndpoints.stop(PERSON, id)).status, 'stopping');
        await h.ownEndpoints.tick();
        assert.deepStrictEqual(await liveRents(h, id), [], 'no GPU runs for a stopped endpoint');
        const done = await h.db.prepare('SELECT * FROM own_endpoints WHERE id = ?').get(id);
        assert.strictEqual(done.status, 'stopped');
        assert.strictEqual(done.instance_id, rent.id, 'the rent given back is on the row');
        const settled = [...billing.settlements.values()];
        assert.strictEqual(settled.length, 1, 'the hold was settled, not released');
        assert.deepStrictEqual(billing.releases, []);
        assert.ok(BigInt(settled[0].charge_nano_usd) > 0n, 'the seconds it ran are charged');
        assert.strictEqual(billing.held, 0n);
    } finally { await h.stop(); await billing.close(); }
});

t.test('a start cut off by a restart, stopped, and a restart between the destroy and afterDestroy: the next pass links the rent and settles it once', async () => {
    const billing = await fakeBilling();
    const { h, id, rent } = await cutAfterRent(billing);
    try {
        now += 60_000;
        assert.strictEqual((await h.ownEndpoints.stop(PERSON, id)).status, 'stopping');
        // the provisioner persists the rent destroyed with its spend, then the process stops before afterDestroy runs
        // (the pass's own finishStop dies with it, so only the provisioner's half runs)
        h.gpus.attachEndpoints({ ...h.ownEndpoints, afterDestroy: async () => { throw new Error('the process stopped'); } });
        await h.gpus.destroyEndpoint(id, 'the owner stopped it', { actor: 'user:' + PERSON });
        h.gpus.attachEndpoints(h.ownEndpoints);
        const gone = await h.db.prepare('SELECT * FROM gpu_instances WHERE id = ?').get(rent.id);
        assert.strictEqual(gone.status, 'destroyed');
        assert.ok(BigInt(gone.spent_nano) > 0n, 'the rent cost something');
        const cut = await h.db.prepare('SELECT * FROM own_endpoints WHERE id = ?').get(id);
        assert.strictEqual(cut.instance_id, null, 'afterDestroy never linked it');
        assert.strictEqual(cut.status, 'stopping');
        // the next pass after the restart
        await h.ownEndpoints.tick();
        const done = await h.db.prepare('SELECT * FROM own_endpoints WHERE id = ?').get(id);
        assert.strictEqual(done.status, 'stopped');
        assert.strictEqual(done.instance_id, rent.id, 'the destroyed rent is linked');
        assert.deepStrictEqual(billing.releases, [], 'the hold is not released as if it never ran');
        const settled = [...billing.settlements.values()];
        assert.strictEqual(settled.length, 1, 'settled once');
        assert.strictEqual(String(done.charged_nano), await rentCost(h, id), 'the seconds it ran are charged');
        assert.strictEqual(billing.held, 0n);
        await h.ownEndpoints.tick();
        assert.strictEqual([...billing.settlements.values()].length, 1, 'a later pass does not settle again');
    } finally { await h.stop(); await billing.close(); }
});

t.test('a start cut off by a restart, stopped, with no rent at all: the stop releases the hold', async () => {
    const billing = await fakeBilling();
    const { h, id } = await cutAfterRent(billing);
    try {
        // as if the rent were never made: the row claimed and held, nothing at the marketplace
        await h.db.prepare('UPDATE gpu_instances SET own_endpoint_id = NULL WHERE own_endpoint_id = ?').run(id);
        now += 60_000;
        assert.strictEqual((await h.ownEndpoints.stop(PERSON, id)).status, 'stopping');
        await h.ownEndpoints.tick();
        const done = await h.db.prepare('SELECT * FROM own_endpoints WHERE id = ?').get(id);
        assert.strictEqual(done.status, 'stopped');
        assert.strictEqual(done.instance_id, null);
        assert.strictEqual([...billing.settlements.values()].length, 0, 'nothing is charged');
        assert.strictEqual(billing.releases.length, 1, 'the hold is released');
        assert.strictEqual(billing.held, 0n);
    } finally { await h.stop(); await billing.close(); }
});

t.test('a row the release before turned on without its rent: the next pass links it, the owner reaches it, and its seconds settle', async () => {
    const billing = await fakeBilling();
    const { h, m, id, rent } = await cutAfterRent(billing);
    try {
        now += 60_000;
        await h.gpus.tick();
        // what the previous release's ready() left: running, with no rent linked
        await h.db.prepare('UPDATE own_endpoints SET instance_id = NULL WHERE id = ?').run(id);
        const chat = () => request(h.base, 'POST', `/api/v1/own-endpoints/${id}/v1/chat/completions`, { tok: userToken(), body: { model: id, messages: [{ role: 'user', content: 'hello' }] } });
        assert.strictEqual((await chat()).status, 409, 'unlinked, the owner cannot reach it');
        await h.ownEndpoints.tick();
        const row = await h.db.prepare('SELECT * FROM own_endpoints WHERE id = ?').get(id);
        assert.strictEqual(row.status, 'running');
        assert.strictEqual(row.instance_id, rent.id, 'the pass links the rent');
        const proxied = await chat();
        assert.strictEqual(proxied.status, 200, proxied.text);
        assert.strictEqual(m.chat.length, 1, 'the owner reaches their GPU');
        // a row of another endpoint is never given this rent
        assert.strictEqual((await h.db.prepare('SELECT COUNT(*) AS n FROM own_endpoints WHERE instance_id = ?').get(rent.id)).n, 1);
        now += 61_000;
        await h.gpus.tick();
        const done = await h.db.prepare('SELECT * FROM own_endpoints WHERE id = ?').get(id);
        assert.strictEqual(done.status, 'stopped');
        const settled = [...billing.settlements.values()];
        assert.strictEqual(settled.length, 1, 'the hold was settled, not released');
        assert.strictEqual(String(done.charged_nano), await rentCost(h, id));
        assert.strictEqual(billing.held, 0n);
    } finally { await h.stop(); await billing.close(); }
});

async function teardown() {
    const errors = [];
    for (const get of [() => plainStop, () => billingStop]) {
        const stop = get();
        if (stop) { try { await stop(); } catch (err) { errors.push(err); } }
    }
    plainStop = null;
    billingStop = null;
    if (billingServer) {
        try {
            await new Promise((resolve, reject) => {
                billingServer.closeAllConnections?.();
                billingServer.close((err) => (err ? reject(err) : resolve()));
            });
        } catch (err) { errors.push(err); }
    }
    try { await closeSharedDatabase(); } catch (err) { errors.push(err); }
    if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'teardown failed');
}
const realExit = process.exit.bind(process);
process.exit = (code) => {
    teardown().then(
        () => realExit(code),
        (err) => {
            const flatten = (e) => (e && Array.isArray(e.errors) && e.errors.length ? e.errors.flatMap(flatten) : [e]);
            const causes = flatten(err);
            console.error(`teardown failed${causes.length > 1 ? ` (${causes.length} cleanup errors)` : ''}:`);
            for (const cause of causes) console.error(cause && cause.stack ? cause.stack : String(cause));
            realExit(code || 1);
        },
    );
};
if (require.main === module) t.run();
module.exports = { suite: t };
