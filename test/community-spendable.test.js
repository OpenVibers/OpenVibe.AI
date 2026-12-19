'use strict';
// Earned community credits become spendable when the requester's Billing charge settles (plan item 119).
// Earnings are recorded pending when a machine answers; nobody used to flip them, so they stayed pending
// forever (ctx.requesterChargeId was never set by any caller). markSpendable is the settlement trigger:
// runs.js calls it after a successful settle, and the credit-settle retry loop calls it when a queued
// settle finally lands. Free, self-served and capped earnings never flip.
const assert = require('assert');
const { boot, suite, closeSharedDatabase } = require('./helpers');
const { createCommunity } = require('../server/community');
const { createCreditSettlements } = require('../server/credit-settlements');

const OWNER = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2A1';
const OTHER = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2B2';
const MACHINE = 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2D1';
const t = suite('community-spendable');
let sharedH = null;
let sharedStop = null;
async function getH() {
    if (!sharedH) {
        sharedH = await boot({ env: { AI_COMMUNITY: 'false' } });
        sharedStop = sharedH.stop.bind(sharedH);
    }
    for (const table of ['community_offers', 'community_usage', 'community_kudos_ledger', 'credit_settle_queue']) await sharedH.db.prepare(`DELETE FROM ${table}`).run();
    try { await sharedH.db.prepare(`DELETE FROM runs WHERE id LIKE 'run_spendable_%'`).run(); } catch { /* runs table shape varies by migration set */ }
    return { ...sharedH, stop: async () => {} };
}

function offerDoc(over = {}) {
    return {
        offer_id: `ai:${MACHINE}`, machine_id: MACHINE, owner: OWNER,
        models: ['llama3.1:8b'], hours: { start: '00:00', end: '23:59', tz: 'UTC' }, concurrency: 1,
        price: { in_per_million: 10, out_per_million: 30 }, audience: 'everyone', group: null, ready: true,
        health: { status: 'up' }, ...over,
    };
}

function fakeMachines() {
    return {
        enabled: true,
        async chat({ model, messages }) {
            const last = messages[messages.length - 1].content;
            const text = last.includes('OPENVIBE-CANARY') ? 'OPENVIBE-CANARY-7F3A' : last.includes('17 + 25') ? '42' : `You said: ${last}`;
            return { text, message: { role: 'assistant', content: text }, model, usage: { input: 10, output: 5 }, finish: 'stop' };
        },
    };
}

async function communityFor(db) {
    const fetchImpl = async (url) => {
        if (url.includes('/internal/ai/offers')) return { ok: true, json: async () => ({ offers: [offerDoc()] }) };
        if (url.includes('/internal/identity/resolve')) {
            const id = decodeURIComponent(String(url).split('subject_id=')[1] || '');
            return { ok: true, json: async () => ({ subject: { id } }) };
        }
        return { ok: false, status: 404, json: async () => null };
    };
    let ms = Date.parse('2026-11-06T12:00:00Z');
    return createCommunity({
        db, machines: fakeMachines(), fetchImpl, clock: { now: () => ms }, random: () => 0,
        config: { networkInternalUrl: 'http://network.test', console: { clientId: 'ai' }, community: { enabled: true, refreshMs: 1000, canaryMaxAgeMs: 21600000, spotRate: 0, canaryTimeoutMs: 5000, trustDays: 7, dailyEarningCapMicro: 100000000, kudosPerThousandTokens: 1 } },
        env: {}, tokens: { getToken: async () => 'test-token' }, log: { warn() {}, error() {} },
    });
}

async function paidRun(c, runId, onBehalfOf) {
    const out = await c.execute({ operation: 'chat', req: { messages: [{ role: 'user', content: 'hello' }] },
        ctx: { communityOptIn: true, creditsRequired: true, runId, ...(onBehalfOf ? { onBehalfOf } : {}) } });
    assert.ok(out, 'the run was placed on the community machine');
    return out;
}

t.test('a settled charge flips pending earnings to spendable, once, with the charge id recorded', async () => {
    const h = await getH();
    try {
        const c = await communityFor(h.db);
        const out = await paidRun(c, 'run_spend1', OTHER);
        assert.strictEqual(out.explain.community.earning_status, 'pending', 'recorded pending before any settle (the pre-119 behaviour)');
        let sell = await c.sell(OWNER);
        assert.ok(sell.totals.pending_credits_micro > 0);
        assert.strictEqual(sell.totals.spendable_credits_micro, 0);
        assert.strictEqual(await c.markSpendable({ runId: 'run_spend1', chargeId: 'hold_1' }), 1);
        assert.strictEqual(await c.markSpendable({ runId: 'run_spend1', chargeId: 'hold_1' }), 0, 'idempotent');
        sell = await c.sell(OWNER);
        assert.strictEqual(sell.totals.pending_credits_micro, 0);
        assert.strictEqual(sell.totals.spendable_credits_micro > 0, true);
        const row = await h.db.prepare('SELECT earning_status, charge_id FROM community_usage WHERE request_id = ?').get('run_spend1');
        assert.strictEqual(row.earning_status, 'spendable');
        assert.strictEqual(row.charge_id, 'hold_1');
        assert.strictEqual(await c.markSpendable({ runId: 'run_spend1', chargeId: null }), 0, 'no charge id, no flip');
        assert.strictEqual(await c.markSpendable({ runId: 'no-such-run', chargeId: 'hold_x' }), 0, 'unknown run flips nothing');
    } finally { await h.stop(); }
});

t.test('self-served earnings never become spendable', async () => {
    const h = await getH();
    try {
        const c = await communityFor(h.db);
        const out = await c.execute({ operation: 'chat', req: { messages: [{ role: 'user', content: 'hi' }] },
            ctx: { communityOptIn: true, creditsRequired: true, onBehalfOf: OWNER, runId: 'run_spend_self' } });
        assert.strictEqual(out.explain.community.self_served, true);
        assert.strictEqual(await c.markSpendable({ runId: 'run_spend_self', chargeId: 'hold_self' }), 0);
        const sell = await c.sell(OWNER);
        assert.strictEqual(sell.totals.spendable_credits_micro, 0);
    } finally { await h.stop(); }
});

t.test('the retry path resolves the run by client request id', async () => {
    const h = await getH();
    try {
        const c = await communityFor(h.db);
        await paidRun(c, 'run_spendable_retry', OTHER);
        await h.db.prepare(`INSERT INTO runs (id, workflow_key, workflow_version, status, requester_type, requester_id, input, input_hash, request_id, created_at, started_at)
            VALUES ('run_spendable_retry', 'chat', 1, 'succeeded', 'user', ?, '{}', 'x', 'client-req-9', now(), now())`).run(OTHER);
        assert.strictEqual(await c.markSpendable({ clientRequestId: 'client-req-9', chargeId: 'hold_retry' }), 1);
        const row = await h.db.prepare('SELECT earning_status, charge_id FROM community_usage WHERE request_id = ?').get('run_spendable_retry');
        assert.strictEqual(row.earning_status, 'spendable');
        assert.strictEqual(row.charge_id, 'hold_retry');
    } finally { await h.stop(); }
});

t.test('a queued settle that finally lands fires onSettled with its hold and request id', async () => {
    const h = await getH();
    try {
        const calls = [];
        const settlements = createCreditSettlements({
            db: h.db, clock: { now: () => Date.parse('2026-11-06T12:00:00Z') }, log: { warn() {}, error() {} },
            send: async () => ({ ok: true }),
            onSettled: async (info) => { calls.push(info); },
        });
        await settlements.enqueue({ holdId: 'hold_q1', requestId: 'client-req-q1',
            body: { idempotency_key: 'idem_q1', attempts: [] }, error: new Error('billing down') });
        const out = await settlements.runOnce({ force: true });
        assert.strictEqual(out.sent, 1, 'the queued settle was delivered');
        assert.deepStrictEqual(calls, [{ holdId: 'hold_q1', requestId: 'client-req-q1' }]);
        calls.length = 0;
        await settlements.enqueue({ holdId: 'hold_q2', requestId: 'client-req-q2',
            body: { idempotency_key: 'idem_q2', attempts: [] }, error: Object.assign(new Error('refused'), { status: 422 }) });
        const refused = await settlements.runOnce({ force: true });
        assert.strictEqual(refused.sent, 0);
        assert.deepStrictEqual(calls, [], 'a decided refusal (422) never flips earnings spendable');
    } finally { await h.stop(); }
});

async function teardown() {
    const errors = [];
    if (sharedStop) { const stop = sharedStop; sharedStop = null; try { await stop(); } catch (err) { errors.push(err); } }
    try { await closeSharedDatabase(); } catch (err) { errors.push(err); }
    if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'teardown failed');
}
const realExit = process.exit.bind(process);
process.exit = (code) => { teardown().then(() => realExit(code), (err) => { console.error(err); realExit(1); }); };
t.run();
