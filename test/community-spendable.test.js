'use strict';
// Earned community credits become spendable when the requester's Billing charge settles (plan item 119).
// Earnings are recorded pending when a machine answers; nobody used to flip them, so they stayed pending
// forever. markSpendable is driven by the identity-checked settlement outbox:
// runs.js calls it after a successful settle, and the credit-settle retry loop calls it when a queued
// settle finally lands. Free, self-served and capped earnings never flip.
const assert = require('assert');
const { boot, suite, closeSharedDatabase } = require('./helpers');
const { createCommunity } = require('../server/community');
const { createCreditSettlements } = require('../server/credit-settlements');
const { settlementPromotes, boundSettlement, payerBinding } = require('../server/credits');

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
    for (const table of ['community_offers', 'community_usage', 'community_kudos_ledger', 'credit_settle_queue', 'community_paid_allocations']) await sharedH.db.prepare(`DELETE FROM ${table}`).run();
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

async function communityFor(db, price = null) {
    const fetchImpl = async (url) => {
        if (url.includes('/internal/ai/offers')) return { ok: true, json: async () => ({ offers: [offerDoc(price ? { price } : {})] }) };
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
        assert.strictEqual(await c.markSpendable({ runId: 'run_spend1', holdId: 'hold_1', chargeId: 'hold_1', chargeNanoUsd: '999999999' }), 1);
        assert.strictEqual(await c.markSpendable({ runId: 'run_spend1', holdId: 'hold_1', chargeId: 'hold_1', chargeNanoUsd: '999999999' }), 0, 'idempotent');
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
        assert.strictEqual(await c.markSpendable({ runId: 'run_spend_self', holdId: 'hold_self', chargeId: 'hold_self', chargeNanoUsd: '999999999' }), 0);
        const sell = await c.sell(OWNER);
        assert.strictEqual(sell.totals.spendable_credits_micro, 0);
    } finally { await h.stop(); }
});

t.test('a legacy client request id is not an authenticated run and payer binding', async () => {
    const h = await getH();
    try {
        const c = await communityFor(h.db);
        await paidRun(c, 'run_spendable_retry', OTHER);
        await h.db.prepare(`INSERT INTO runs (id, workflow_key, workflow_version, status, requester_type, requester_id, input, input_hash, request_id, created_at, started_at)
            VALUES ('run_spendable_retry', 'chat', 1, 'succeeded', 'user', ?, '{}', 'x', 'client-req-9', now(), now())`).run(OTHER);
        assert.strictEqual(await c.markSpendable({ clientRequestId: 'client-req-9', holdId: 'hold_retry', chargeId: 'txn_retry', chargeNanoUsd: '999999999' }), 0);
        const row = await h.db.prepare('SELECT earning_status, charge_id FROM community_usage WHERE request_id = ?').get('run_spendable_retry');
        assert.strictEqual(row.earning_status, 'pending');
        assert.strictEqual(row.charge_id, null);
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
        assert.deepStrictEqual(calls, [{ holdId: 'hold_q1', requestId: 'client-req-q1', runId: null, settlement: { ok: true } }]);
        calls.length = 0;
        await settlements.enqueue({ holdId: 'hold_q2', requestId: 'client-req-q2',
            body: { idempotency_key: 'idem_q2', attempts: [] }, error: Object.assign(new Error('refused'), { status: 422 }) });
        const refused = await settlements.runOnce({ force: true });
        assert.strictEqual(refused.sent, 0);
        assert.deepStrictEqual(calls, [], 'a decided refusal (422) never flips earnings spendable');
    } finally { await h.stop(); }
});

t.test('a client request id shared by two runs promotes neither (legacy rows bind only when unique)', async () => {
    const h = await getH();
    try {
        const c = await communityFor(h.db);
        await paidRun(c, 'run_spendable_a', OTHER);
        await paidRun(c, 'run_spendable_b', OTHER);
        for (const id of ['run_spendable_a', 'run_spendable_b']) {
            await h.db.prepare(`INSERT INTO runs (id, workflow_key, workflow_version, status, requester_type, requester_id, input, input_hash, request_id, created_at, started_at)
                VALUES (?, 'chat', 1, 'succeeded', 'user', ?, '{}', 'x', 'client-shared', now(), now())`).run(id, OTHER);
        }
        assert.strictEqual(await c.markSpendable({ clientRequestId: 'client-shared', chargeId: 'txn_shared' }), 0,
            'an ambiguous client request id flips nothing');
        const sell = await c.sell(OWNER);
        assert.strictEqual(sell.totals.spendable_credits_micro, 0);
        assert.ok(sell.totals.pending_credits_micro > 0);
    } finally { await h.stop(); }
});

t.test('paid-intended community work declares a priced hold meta; self-served and free work does not', async () => {
    const h = await getH();
    try {
        const metas = [];
        const capture = async (facts, meta) => { metas.push(meta); return null; };
        const c = await communityFor(h.db);
        await c.execute({ operation: 'chat', req: { messages: [{ role: 'user', content: 'hello' }] },
            ctx: { communityOptIn: true, creditsRequired: true, runId: 'run_meta_paid', onBehalfOf: OTHER, onRoute: capture } });
        assert.strictEqual(metas.length, 1);
        assert.strictEqual(metas[0].paid, true, 'verified priced third-party work is paid-intended');
        assert.strictEqual(metas[0].retail.version, 'community');
        assert.strictEqual(metas[0].retail.input_nano_usd_per_m, String(10 * 1e9), 'the offer price converts per-million like the batch rule');
        assert.strictEqual(metas[0].retail.output_nano_usd_per_m, String(30 * 1e9));

        metas.length = 0;
        await c.execute({ operation: 'chat', req: { messages: [{ role: 'user', content: 'hi' }] },
            ctx: { communityOptIn: true, creditsRequired: true, runId: 'run_meta_self', onBehalfOf: OWNER, onRoute: capture } });
        assert.strictEqual(metas[0].paid, false, 'self-served work never holds');

        metas.length = 0;
        const free = await communityFor(h.db, { in_per_million: 0, out_per_million: 0 });
        await free.execute({ operation: 'chat', req: { messages: [{ role: 'user', content: 'hi' }] },
            ctx: { communityOptIn: true, creditsRequired: true, runId: 'run_meta_free', onBehalfOf: OTHER, onRoute: capture } });
        assert.strictEqual(metas[0].paid, false, 'a volunteer (price 0) offer is genuinely free');
    } finally { await h.stop(); }
});

t.test('promotion evidence: full and replayed settlements promote; zero, partial and rejected do not', async () => {
    const full = { journal_id: 'txn_1', charge_nano_usd: '1000', released_nano_usd: '0', shortfall_nano_usd: '0' };
    assert.deepStrictEqual(settlementPromotes(full), { journalId: 'txn_1', chargeNanoUsd: '1000', shortfallNanoUsd: '0' });
    assert.deepStrictEqual(settlementPromotes({ ...full }), settlementPromotes(full), 'a replay answers the same journal and promotes the same way');
    assert.strictEqual(settlementPromotes({ ...full, charge_nano_usd: '0' }), null, 'zero charge collected: nothing promotes');
    assert.strictEqual(settlementPromotes({ ...full, charge_nano_usd: '400', shortfall_nano_usd: '600' }), null, 'partial collection: not promoted');
    assert.strictEqual(settlementPromotes({ ...full, journal_id: '' }), null, 'no journal id: not promoted');
    assert.strictEqual(settlementPromotes(null), null);
    assert.strictEqual(settlementPromotes(undefined), null);
    assert.strictEqual(settlementPromotes({ code: 'billing.conflict' }), null, 'a rejection carries no settlement evidence');
});

t.test('a failed promotion is not lost behind a sent row: the row retries and promotes on the next pass', async () => {
    const h = await getH();
    try {
        const c = await communityFor(h.db);
        await paidRun(c, 'run_spendable_rec', OTHER);
        const infos = [];
        let failPromotion = true;
        const settlements = createCreditSettlements({
            db: h.db, clock: { now: () => Date.parse('2026-11-06T12:00:00Z') }, log: { warn() {}, error() {} },
            send: async () => ({ journal_id: 'txn_rec', charge_nano_usd: '5000', shortfall_nano_usd: '0' }),
            onSettled: async (info) => {
                infos.push(info);
                if (failPromotion) throw new Error('community db momentarily down');
                const evidence = settlementPromotes(info.settlement);
                return evidence ? c.markSpendable({ runId: info.runId, holdId: info.holdId, chargeId: evidence.journalId, chargeNanoUsd: evidence.chargeNanoUsd }) : 0;
            },
        });
        await settlements.enqueue({ holdId: 'hold_rec', requestId: 'client-rec', runId: 'run_spendable_rec',
            body: { idempotency_key: 'idem_rec', attempts: [] }, error: new Error('billing down') });
        const first = await settlements.runOnce({ force: true });
        assert.strictEqual(first.sent, 0, 'the settle landed but promotion failed, so the row is not sent');
        const pending = await settlements.pending();
        assert.strictEqual(pending.find((r) => r.id === 'idem_rec').status, 'queued', 'the row stays queued for recovery');
        assert.strictEqual(pending.find((r) => r.id === 'idem_rec').run_id, 'run_spendable_rec');
        let sell = await c.sell(OWNER);
        assert.strictEqual(sell.totals.spendable_credits_micro, 0, 'still pending after the failed promotion');

        failPromotion = false;
        const second = await settlements.runOnce({ force: true });
        assert.strictEqual(second.sent, 1, 'the retry replays the settle and promotes');
        assert.strictEqual(infos[1].runId, 'run_spendable_rec', 'the hook binds the immutable run');
        sell = await c.sell(OWNER);
        assert.strictEqual(sell.totals.spendable_credits_micro > 0, true);
        const row = await h.db.prepare('SELECT earning_status, charge_id FROM community_usage WHERE request_id = ?').get('run_spendable_rec');
        assert.strictEqual(row.earning_status, 'spendable');
        assert.strictEqual(row.charge_id, 'txn_rec', 'the earning is stamped with Billing\'s settlement journal, not the hold');
    } finally { await h.stop(); }
});

t.test('reconcile replays sent rows and promotes only on Billing evidence', async () => {
    const h = await getH();
    try {
        const c = await communityFor(h.db);
        await paidRun(c, 'run_spendable_old', OTHER);
        await paidRun(c, 'run_spendable_zero', OTHER);
        const nowIso = '2026-11-06T12:00:00Z';
        const insertSent = (id, holdId, runId) => h.db.prepare(`INSERT INTO credit_settle_queue
            (id, hold_id, request_id, run_id, settle_body, attempts, status, tries, next_at, last_error, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?::jsonb, '[]'::jsonb, 'sent', 1, ?::timestamptz, NULL, ?::timestamptz, ?::timestamptz)`)
            .run(id, holdId, 'client-old', runId, JSON.stringify({ idempotency_key: id, attempts: [] }), nowIso, nowIso, nowIso);
        await insertSent('idem_old', 'hold_old', 'run_spendable_old');
        await insertSent('idem_zero', 'hold_zero', 'run_spendable_zero');
        const settlements = createCreditSettlements({
            db: h.db, clock: { now: () => Date.parse(nowIso) }, log: { warn() {}, error() {} },
            send: async (row) => row.hold_id === 'hold_old'
                ? { journal_id: 'txn_old', charge_nano_usd: '9000', shortfall_nano_usd: '0' }
                : { journal_id: 'txn_zero', charge_nano_usd: '0', shortfall_nano_usd: '0' },
            onSettled: async (info) => {
                const evidence = settlementPromotes(info.settlement);
                if (!evidence) return 0;
                return c.markSpendable({ runId: info.runId, holdId: info.holdId, chargeId: evidence.journalId, chargeNanoUsd: evidence.chargeNanoUsd });
            },
        });
        const out = await settlements.reconcile();
        assert.strictEqual(out.reconciled, 2);
        assert.strictEqual(out.promoted, 1, 'only the row with a real collected charge promotes');
        const old = await h.db.prepare('SELECT earning_status, charge_id FROM community_usage WHERE request_id = ?').get('run_spendable_old');
        assert.strictEqual(old.earning_status, 'spendable');
        assert.strictEqual(old.charge_id, 'txn_old');
        const zero = await h.db.prepare('SELECT earning_status FROM community_usage WHERE request_id = ?').get('run_spendable_zero');
        assert.strictEqual(zero.earning_status, 'pending', 'a zero-charge settlement never promotes, even in reconcile');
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
t.test('one journal funds one run, and spendable credits never exceed the charge (AI#960 review)', async () => {
    const h = await getH();
    try {
        const c = await communityFor(h.db);
        await paidRun(c, 'run_budget_a', OTHER);
        await paidRun(c, 'run_budget_b', OTHER);
        const rowA = await h.db.prepare('SELECT credits_micro FROM community_usage WHERE request_id = ?').get('run_budget_a');
        const full = Number(rowA.credits_micro);
        assert.ok(full > 1, 'the earning exceeds a 1-nano charge');
        assert.strictEqual(await c.markSpendable({ runId: 'run_budget_a', holdId: 'hold_a', chargeId: 'txn_budget', chargeNanoUsd: '999999999' }), 1);
        assert.strictEqual(await c.markSpendable({ runId: 'run_budget_b', holdId: 'hold_b', chargeId: 'txn_budget', chargeNanoUsd: '999999999' }), 0,
            'the same journal cannot fund a second run');
        const rowB = await h.db.prepare('SELECT earning_status FROM community_usage WHERE request_id = ?').get('run_budget_b');
        assert.strictEqual(rowB.earning_status, 'pending', 'the second run stays pending');
        // A charge smaller than the earning caps what flips spendable (batch retail vs seller cost).
        assert.strictEqual(await c.markSpendable({ runId: 'run_budget_b', holdId: 'hold_b', chargeId: 'txn_small', chargeNanoUsd: '999' }), 0);
        assert.strictEqual(await c.markSpendable({ runId: 'run_budget_b', holdId: 'hold_b', chargeId: 'txn_small', chargeNanoUsd: '1999' }), 1);
        const capped = await h.db.prepare('SELECT earning_status, credits_micro, charge_id FROM community_usage WHERE request_id = ?').get('run_budget_b');
        assert.strictEqual(capped.earning_status, 'spendable');
        assert.strictEqual(String(capped.credits_micro), '1', 'spendable credits capped at the actual charge');
        assert.strictEqual(capped.charge_id, 'txn_small');
    } finally { await h.stop(); }
});

t.test('repeat usage of the same offer in one run accumulates instead of dropping (AI#960 review)', async () => {
    const h = await getH();
    try {
        const c = await communityFor(h.db);
        await paidRun(c, 'run_repeat_1', OTHER);
        const first = await h.db.prepare('SELECT tokens_in, credits_micro FROM community_usage WHERE request_id = ?').get('run_repeat_1');
        await paidRun(c, 'run_repeat_1', OTHER);
        const both = await h.db.prepare('SELECT tokens_in, credits_micro FROM community_usage WHERE request_id = ?').get('run_repeat_1');
        assert.strictEqual(Number(both.tokens_in), Number(first.tokens_in) * 2, 'the second answer\'s tokens are recorded');
        assert.strictEqual(Number(both.credits_micro), Number(first.credits_micro) * 2, 'the second answer\'s credits accumulate');
    } finally { await h.stop(); }
});

t.test('community dispatch is clamped to the affordable token limit (AI#960 review)', async () => {
    const h = await getH();
    try {
        let seenMaxTokens = null;
        const machines = {
            enabled: true,
            async chat({ model, messages, maxTokens }) {
                const last = messages[messages.length - 1].content;
                const text = last.includes('OPENVIBE-CANARY') ? 'OPENVIBE-CANARY-7F3A' : last.includes('17 + 25') ? '42' : last.includes('canary-ok') ? 'canary-ok' : `You said: ${last}`;
                if (!last.includes('OPENVIBE-CANARY')) seenMaxTokens = maxTokens;
                return { text, message: { role: 'assistant', content: text }, model, usage: { input: 10, output: 5 }, finish: 'stop' };
            },
        };
        const fetchImpl = async (url) => {
            if (url.includes('/internal/ai/offers')) return { ok: true, json: async () => ({ offers: [offerDoc()] }) };
            if (url.includes('/internal/identity/resolve')) {
                const id = decodeURIComponent(String(url).split('subject_id=')[1] || '');
                return { ok: true, json: async () => ({ subject: { id } }) };
            }
            return { ok: false, status: 404, json: async () => null };
        };
        let ms = Date.parse('2026-11-06T12:00:00Z');
        const c = createCommunity({
            db: h.db, machines, fetchImpl, clock: { now: () => ms }, random: () => 0,
            config: { networkInternalUrl: 'http://network.test', console: { clientId: 'ai' }, community: { enabled: true, refreshMs: 1000, canaryMaxAgeMs: 21600000, spotRate: 0, canaryTimeoutMs: 5000, trustDays: 7, dailyEarningCapMicro: 100000000, kudosPerThousandTokens: 1 } },
            env: {}, tokens: { getToken: async () => 'test-token' }, log: { warn() {}, error() {} },
        });
        const out = await c.execute({ operation: 'chat', req: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 100 },
            ctx: { communityOptIn: true, creditsRequired: true, runId: 'run_clamp_1', onBehalfOf: OTHER,
                onRoute: async () => ({ maxTokens: 10 }) } });
        assert.ok(out, 'the run was placed');
        assert.strictEqual(seenMaxTokens, 10, 'dispatch honours the affordable limit from the hold, not the requested cap');
    } finally { await h.stop(); }
});

t.test('receipt identity, retry fairness and durable cursor survive restarting at the preceding rows', async () => {
    const h = await getH();
    try {
        const c = await communityFor(h.db);
        const subject = { type: 'user', id: OTHER };
        const binding = { payer: payerBinding(subject, null), communityNano: '1999' };
        const row = { holdId: 'hold_proof', runId: 'run_proof', binding,
            settlement: { hold_id: 'hold_proof', subject, project_id: null, journal_id: 'txn_proof', charge_nano_usd: '5000', shortfall_nano_usd: '0' } };
        assert.equal(boundSettlement(row).chargeNanoUsd, '1999');
        for (const bad of [{ hold_id: 'hold_other' }, { subject: { ...subject, id: OWNER } }, { project_id: 'project_other' }]) {
            assert.throws(() => boundSettlement({ ...row, settlement: { ...row.settlement, ...bad } }), e => e.code === 'billing.receipt_mismatch');
        }
        assert.equal(boundSettlement({ ...row, binding: null }), null);
        for (const patch of [{ charge_nano_usd: '0' }, { shortfall_nano_usd: '1' }]) {
            assert.equal(boundSettlement({ ...row, settlement: { ...row.settlement, ...patch } }), null);
        }
        await paidRun(c, row.runId, OTHER);
        await paidRun(c, 'run_earlier', OTHER);
        let now = Date.parse('2026-11-06T12:00:00Z');
        // Large acknowledged prefix is not re-read or replayed; the two following rows are due.
        await h.db.prepare(`INSERT INTO credit_settle_queue (id, hold_id, status, settle_body, attempts, next_at, created_at, updated_at, reconciled_at)
            SELECT 'old_' || i, 'synthetic_hold_' || i, 'sent', '{}'::jsonb, '[]'::jsonb, now(), now(), now(), now()
            FROM generate_series(1, 50007) i`).run();
        const body = (id) => ({ idempotency_key: id, attempts: [] });
        const calls = [];
        let failed = true;
        const manager = () => createCreditSettlements({ db: h.db, clock: { now: () => now }, log: { warn() {} },
            send: async (queued) => {
                calls.push(queued.id);
                return { ...row.settlement, hold_id: queued.hold_id, journal_id: queued.id };
            },
            onSettled: async (info) => {
                if (info.runId === 'run_earlier' && failed) throw new Error('temporary local lookup unavailable');
                const evidence = boundSettlement(info);
                return evidence ? c.markSpendable({ runId: info.runId, holdId: info.holdId, chargeId: evidence.journalId, chargeNanoUsd: evidence.chargeNanoUsd }) : 0;
            },
        });
        const a = manager();
        for (const [id, holdId, runId] of [['a_retry','hold_first','run_earlier'], ['b_fresh',row.holdId,row.runId]]) {
            await a.enqueue({ holdId, runId, binding, body: body(id) });
            await h.db.prepare("UPDATE credit_settle_queue SET status = 'sent' WHERE id = ?").run(id);
        }
        assert.equal((await a.reconcile({ limit: 1 })).promoted, 0);
        const b = manager(); // the process restarted
        assert.equal((await b.reconcile({ limit: 1 })).promoted, 1);
        assert.equal((await b.reconcile({ limit: 1 })).reconciled, 0);
        assert.deepEqual(calls, ['a_retry','b_fresh']);
        failed = false;
        now += 301000;
        assert.equal((await manager().reconcile({ limit: 1 })).promoted, 1);
        assert.deepEqual(calls, ['a_retry','b_fresh','a_retry']);
    } finally { await h.stop(); }
});

t.test('concurrent replay shares one paid budget across two sellers and cannot fund another run', async () => {
    const h = await getH();
    try {
        const c = await communityFor(h.db);
        const run = 'run_spendable_sellers';
        await paidRun(c, run, OTHER);
        await paidRun(c, 'run_spendable_other', OTHER);
        await h.db.prepare(`INSERT INTO community_offers
            (offer_key, offer_id, machine_id, owner_subject, model, models, price_in, price_out, status, created_at, updated_at)
            SELECT 'offer_second', 'offer_second', machine_id, 'seller_second', model, models, price_in, price_out, status, created_at, updated_at
            FROM community_offers LIMIT 1`).run();
        await h.db.prepare(`INSERT INTO community_usage
            (id, offer_key, offer_id, machine_id, owner_subject, model, request_id, tokens_in, tokens_out, credits_micro, verified, earning_status, created_at)
            SELECT 'zz_second_usage', 'offer_second', 'offer_second', machine_id, 'seller_second', model, ?, 10, 5, 250, TRUE, 'pending', created_at
            FROM community_usage WHERE request_id = ?`).run(run, run);
        const claim = { runId: run, holdId: 'hold_paid', chargeId: 'journal_paid', chargeNanoUsd: '300999' };
        const results = await Promise.all([c.markSpendable(claim), c.markSpendable(claim)]);
        assert.deepEqual(results.sort((a,b) => a-b), [0,2]);
        const sellers = await h.db.prepare('SELECT credits_micro, charge_id FROM community_usage WHERE request_id = ? ORDER BY id').all(run);
        assert.deepEqual(sellers.map(r => [Number(r.credits_micro),r.charge_id]), [[250,'journal_paid'],[50,'journal_paid']]);
        assert.equal(await c.markSpendable({ ...claim, runId: 'run_spendable_other' }), 0, 'same hold and journal cannot fund another run');
        assert.equal(await c.markSpendable({ ...claim, runId: 'run_spendable_other', holdId: 'another_hold' }), 0, 'journal cannot fund a second hold');
        assert.equal(await c.markSpendable({ ...claim, runId: 'run_spendable_other', chargeId: 'another_journal' }), 0, 'hold cannot fund a second journal');
        assert.equal(await c.markSpendable({ ...claim, holdId: 'another_hold', chargeId: 'another_journal' }), 0, 'one run cannot apply a second payment allocation');
        const other = await h.db.prepare('SELECT earning_status FROM community_usage WHERE request_id = ?').get('run_spendable_other');
        assert.equal(other.earning_status, 'pending');
    } finally { await h.stop(); }
});

t.run();
