'use strict';
// Earned community credits become spendable when the requester's Billing charge settles (plan item 119).
// Earnings are recorded pending when a machine answers; nobody used to flip them, so they stayed pending
// forever. markSpendable is driven by the identity-checked settlement outbox:
// runs.js calls it after a successful settle, and the credit-settle retry loop calls it when a queued
// settle finally lands. Free, self-served and capped earnings never flip.
const assert = require('assert');
const { suite, closeSharedDatabase } = require('./helpers');
const { testDb } = require('./db');
const { createCommunity } = require('../server/community');
const { createCreditSettlements } = require('../server/credit-settlements');
const { settlementPromotes, boundSettlement, createSession } = require('../server/credits');

const OWNER = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2A1';
const OTHER = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2B2';
const MACHINE = 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2D1';
const t = suite('community-spendable');
let sharedH = null;
let sharedStop = null;
async function getH() {
    if (!sharedH) {
        sharedH = await testDb();
        sharedStop = sharedH.close.bind(sharedH);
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

async function communityFor(db, price = null, extra = {}) {
    const fetchImpl = async (url) => {
        if (url.includes('/internal/ai/offers')) return { ok: true, json: async () => ({ offers: extra.offers || [offerDoc(price ? { price } : {})] }) };
        if (url.includes('/internal/identity/resolve')) {
            const id = decodeURIComponent(String(url).split('subject_id=')[1] || '');
            return extra.alias ? extra.alias(id) : { ok: true, json: async () => ({ subject: { id } }) };
        }
        return { ok: false, status: 404, json: async () => null };
    };
    let ms = Date.parse('2026-11-06T12:00:00Z');
    return createCommunity({
        db, machines: extra.machines || fakeMachines(), endpoints: extra.endpoints, fetchImpl, clock: { now: () => ms }, random: () => 0,
        config: { networkInternalUrl: 'http://network.test', console: { clientId: 'ai' }, community: { enabled: true, refreshMs: 1000, canaryMaxAgeMs: 21600000, spotRate: 0, canaryTimeoutMs: 5000, trustDays: 7, dailyEarningCapMicro: extra.dailyCap ?? 100000000, kudosPerThousandTokens: 1 } },
        env: {}, tokens: { getToken: async () => 'test-token' }, log: { warn() {}, error() {} },
    });
}

async function paidRun(c, runId, onBehalfOf) {
    const out = await c.execute({ operation: 'chat', req: { messages: [{ role: 'user', content: 'hello' }] },
        ctx: { communityOptIn: true, creditsRequired: true, runId, ...(onBehalfOf ? { onBehalfOf } : {}) } });
    assert.ok(out, 'the run was placed on the community machine');
    return out;
}

t.test('the settle-queue run-binding migration has a number of its own (the SDK refuses two migrations with one number)', async () => {
    const fs = require('fs');
    const path = require('path');
    const files = fs.readdirSync(path.join(__dirname, '..', 'migrations')).filter((f) => f.endsWith('.sql'));
    const mine = files.filter((f) => /^\d{4,}_credit_settle_queue_run_id\.sql$/.test(f));
    assert.strictEqual(mine.length, 1, 'exactly one credit_settle_queue_run_id migration');
    const id = mine[0].split('_')[0];
    const same = files.filter((f) => f.split('_')[0] === id);
    assert.deepStrictEqual(same, mine, `migration number ${id} is also taken by ${same.filter((f) => f !== mine[0]).join(', ')}`);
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
        assert.deepStrictEqual(calls, [{ queueId: 'idem_q1', holdId: 'hold_q1', requestId: 'client-req-q1', runId: null, settlement: { ok: true } }]);
        calls.length = 0;
        await settlements.enqueue({ holdId: 'hold_q2', requestId: 'client-req-q2',
            body: { idempotency_key: 'idem_q2', attempts: [] }, error: Object.assign(new Error('refused'), { status: 422 }) });
        const refused = await settlements.runOnce({ force: true });
        assert.strictEqual(refused.sent, 0);
        assert.deepStrictEqual(calls, [], 'a decided refusal (422) never flips earnings spendable');
    } finally { await h.stop(); }
});

t.test('a client request id shared by two runs promotes neither (legacy rows have no step evidence)', async () => {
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

async function teardown() {
    const errors = [];
    if (sharedStop) { const stop = sharedStop; sharedStop = null; try { await stop(); } catch (err) { errors.push(err); } }
    try { await closeSharedDatabase(); } catch (err) { errors.push(err); }
    if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'teardown failed');
}
const realExit = process.exit.bind(process);
process.exit = (code) => { teardown().then(() => realExit(code), (err) => { console.error(err); realExit(1); }); };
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


function paidFixture(h, c, runId, { payer = { type: 'user', id: OTHER }, projectId = null, discount = null, journalId = null } = {}) {
    const holdId = `hold-${runId}`;
    const counts = { holds: 0, sends: 0 };
    let intercept = null;
    const receipt = (prepared) => ({
        hold_id: holdId, subject: payer, project_id: projectId, journal_id: journalId || `journal-${runId}`,
        charge_nano_usd: prepared.binding.totalNano, shortfall_nano_usd: '0',
    });
    const makeOutbox = () => createCreditSettlements({
        db: h.db, log: { warn() {} }, retryMs: 1000, maxRetryMs: 1000,
        send: async (row) => {
            counts.sends++;
            const binding = typeof row.receipt_binding === 'string' ? JSON.parse(row.receipt_binding) : row.receipt_binding;
            const answer = receipt({ binding });
            if (intercept) return intercept(row, answer);
            return answer;
        },
        onSettled: (info) => c.markSpendable(info),
    });
    const outbox = makeOutbox();
    const manager = {
        log: { warn() {} },
        hold: async (body) => {
            counts.holds++;
            assert.deepEqual(body.subject, payer);
            assert.equal(body.project_id ?? null, projectId);
            return { hold_id: holdId, subject: payer, project_id: projectId, held_nano_usd: body.max_nano_usd };
        },
        extend: async () => {},
        enqueueSettle: (row) => outbox.enqueue(row),
        deliverSettle: (id) => outbox.deliver(id),
    };
    const session = createSession({ manager, requestId: 'same-public-client-key', runId, payer, projectId, discount, inputTokens: 0 });
    const route = (ctx = {}, offer = c) => offer.execute({
        operation: 'chat', req: { messages: [{ role: 'user', content: 'a licensed fixture answer' }] },
        ctx: { communityOptIn: true, creditsRequired: true, runId, projectId,
            ...(payer.type === 'user' ? { onBehalfOf: payer.id } : {}),
            onRoute: (facts, meta) => session.onRoute(facts, meta), ...ctx },
    });
    const stage = async () => {
        const prepared = await session.prepareSettlement({ usage: { input: 10, output: 5 } });
        if (prepared) await h.db.tx(() => session.stageSettlement(prepared));
        return prepared;
    };
    return { session, holdId, counts, outbox, makeOutbox, route, stage, receipt, intercept: (fn) => { intercept = fn; } };
}

const usageFor = (h, runId) => h.db.prepare(`SELECT offer_id, settle_step, credits_micro, earning_status, charge_id FROM community_usage
    WHERE COALESCE(settle_run_id, request_id) = ? ORDER BY offer_id, settle_step`).all(runId);
const normalizeRows = (rows) => rows.map(r => [r.offer_id, Number(r.credits_micro), r.earning_status, r.charge_id]);
const SECOND = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2B9';
const DEVICE2 = 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2D2';

t.test('both exact offers receive their own discounted paid share; bare references cannot promote or change prior rows', async () => {
    const h = await getH();
    const a = offerDoc(), b = offerDoc({ offer_id: `ai:${DEVICE2}`, machine_id: DEVICE2, owner: SECOND });
    const c = await communityFor(h.db, null, { offers: [a,b] });
    const f = paidFixture(h, c, 'run-two', { discount: 'half' });
    assert.ok(await f.route({ communityOfferId: a.offer_id }));
    assert.ok(await f.route({ communityOfferId: b.offer_id }));
    assert.deepEqual(normalizeRows(await usageFor(h, 'run-two')), [[a.offer_id,250,'pending',null],[b.offer_id,250,'pending',null]]);
    assert.equal(await c.markSpendable({ runId:'run-two', holdId:f.holdId, chargeId:'bare' }), 0);
    const p = await f.stage();
    assert.deepEqual(p.binding.communityShares.map(x => x.nano), ['125000','125000']);
    assert.equal(p.binding.totalNano, '250000');
    assert.equal(f.counts.sends, 0);
    await f.session.deliverSettlement(p);
    assert.deepEqual(normalizeRows(await usageFor(h, 'run-two')), [[a.offer_id,125,'spendable','journal-run-two'],[b.offer_id,125,'spendable','journal-run-two']]);
    assert.equal(f.counts.holds, 1);
    await f.makeOutbox().deliver(p.body.idempotency_key);
    assert.equal(f.counts.sends,1);
});

t.test('same offer keeps paid, capped and volunteer steps distinct, with no paid share to the capped or volunteer rows', async () => {
    const h = await getH();
    const c = await communityFor(h.db, null, { dailyCap: 300 });
    const f = paidFixture(h,c,'run-classes',{ discount:'half' });
    assert.ok(await f.route());
    assert.ok(await f.route());
    const volunteer = await communityFor(h.db, { in_per_million:0, out_per_million:0 });
    assert.ok(await f.route({}, volunteer));
    const p = await f.stage();
    assert.equal(p.binding.communityShares.length,1);
    assert.equal(p.binding.totalNano,'250000');
    await f.session.deliverSettlement(p);
    const rows = await usageFor(h,'run-classes');
    assert.equal(new Set(rows.map(r=>r.settle_step)).size,3);
    assert.deepEqual(rows.map(r => [Number(r.credits_micro),r.earning_status,r.charge_id]).sort((a,b)=>a[0]-b[0]),[
        [0,'pending',null],[50,'capped',null],[125,'spendable','journal-run-classes'],
    ]);
});

t.test('failed initial seller INSERT recovers before send; failed promotion transaction retries the same frozen proof after restart', async () => {
    const h = await getH();
    let fail = true;
    const inject = new Proxy(h.db, { get(db, key) {
        if (key !== 'prepare') return typeof db[key] === 'function' ? db[key].bind(db) : db[key];
        return (sql) => {
            const q = db.prepare(sql);
            if (fail && String(sql).includes('INSERT INTO community_usage (id,')) return { ...q, run: async () => { fail = false; throw Error('synthetic seller insert retry'); } };
            return q;
        };
    } });
    const c = await communityFor(inject);
    const f = paidFixture(h,c,'run-put');
    assert.ok(await f.route());
    assert.deepEqual(await usageFor(h,'run-put'),[]);
    const p = await f.stage();
    const original = (await usageFor(h,'run-put'))[0];
    assert.equal(original.earning_status,'pending');
    await h.db.prepare('DELETE FROM community_usage WHERE settle_run_id = ?').run('run-put');
    await assert.rejects(f.session.deliverSettlement(p), /recorded seller step/);
    assert.equal((await f.outbox.pending())[0].status,'queued');
    assert.equal(Number((await h.db.prepare('SELECT COUNT(*) AS n FROM community_paid_allocations').get()).n),0);
    await h.db.tx(() => f.session.stageSettlement(p));
    assert.equal((await f.makeOutbox().runOnce({force:true})).sent,1);
    const fresh = (await usageFor(h,'run-put'))[0];
    assert.equal(fresh.settle_step,original.settle_step);
    assert.equal(fresh.earning_status,'spendable');
    assert.equal(f.counts.sends,2,'one idempotent fake Billing outcome recovered after restarting the queue');
    assert.equal((await f.makeOutbox().runOnce({force:true})).sent,0);
});

/** Machines that hold each prompt until `n` prompts are in flight, so the runs overlap from dispatch to the ledger. */
function overlappingMachines(n) {
    let arrived = 0;
    let open;
    const together = new Promise((resolve) => { open = resolve; });
    const plain = fakeMachines();
    return { enabled: true, async chat(args) {
        if (String(args.messages.at(-1).content).includes('overlap')) { if (++arrived >= n) open(); await together; }
        return plain.chat(args);
    } };
}
const sellerToday = async (h) => h.db.prepare(`SELECT earning_status, credits_micro::int AS credits FROM community_usage
    WHERE owner_subject = ? ORDER BY credits_micro DESC`).all(OWNER);

t.test('two overlapping paid runs at the daily boundary cannot both spend the remaining allowance', async () => {
    const h = await getH();
    // 300 micro-credits a day; each answer is worth 250, so only one of two simultaneous runs fits whole.
    const c = await communityFor(h.db, null, { dailyCap: 300, machines: overlappingMachines(2) });
    assert.ok(await c.verify((await c.offers())[0], 'llama3.1:8b'));
    const a = paidFixture(h, c, 'run-overlap-a'), b = paidFixture(h, c, 'run-overlap-b');
    const ask = { messages: [{ role: 'user', content: 'overlap' }] };
    const routeAsk = (f, runId) => c.execute({ operation: 'chat', req: ask, ctx: { communityOptIn: true, creditsRequired: true, runId, onBehalfOf: OTHER,
        onRoute: (facts, meta) => f.session.onRoute(facts, meta) } });
    const [x, y] = await Promise.all([routeAsk(a, 'run-overlap-a'), routeAsk(b, 'run-overlap-b')]);
    assert.ok(x && y, 'both runs were answered');
    assert.deepEqual((await sellerToday(h)).map((r) => [r.earning_status, r.credits]), [['pending', 250], ['capped', 50]],
        'the second run sees the first run\'s accrual and is capped at what is left');
    for (const f of [a, b]) await f.session.deliverSettlement(await f.stage());
    const spendable = (await sellerToday(h)).filter((r) => r.earning_status === 'spendable').reduce((sum, r) => sum + r.credits, 0);
    assert.ok(spendable <= 300, `spendable ${spendable} stays within the daily cap`);
    assert.equal(spendable, 250);
});

t.test('a settlement-staging retry re-checks the daily allowance instead of reusing its first amount', async () => {
    const h = await getH();
    let fail = true;
    const inject = new Proxy(h.db, { get(db, key) {
        if (key !== 'prepare') return typeof db[key] === 'function' ? db[key].bind(db) : db[key];
        return (sql) => {
            const q = db.prepare(sql);
            if (fail && String(sql).includes('INSERT INTO community_usage (id,')) return { ...q, run: async () => { fail = false; throw Error('synthetic seller insert fault'); } };
            return q;
        };
    } });
    const c = await communityFor(inject, null, { dailyCap: 300 });
    assert.ok(await c.verify((await c.offers())[0], 'llama3.1:8b'));
    const late = paidFixture(h, c, 'run-stale-late');
    assert.ok(await late.route(), 'answered; its seller row is not recorded yet');
    const other = paidFixture(h, c, 'run-stale-other');
    assert.ok(await other.route());
    assert.deepEqual((await sellerToday(h)).map((r) => [r.earning_status, r.credits]), [['pending', 250]]);
    const p = await late.stage();
    assert.deepEqual((await usageFor(h, 'run-stale-late')).map((r) => [r.earning_status, Number(r.credits_micro)]), [['capped', 50]],
        'the retried accrual is capped by what the other run already earned');
    await late.session.deliverSettlement(p);
    await other.session.deliverSettlement(await other.stage());
    const rows = await sellerToday(h);
    assert.ok(rows.reduce((sum, r) => sum + r.credits, 0) <= 300, 'the ledger stays within the daily cap');
    assert.deepEqual(rows.map((r) => [r.earning_status, r.credits]), [['spendable', 250], ['capped', 50]]);
});

t.test('identity-checked app/project, project self-use, folded owner and unresolved identity', async () => {
    const h = await getH();
    const app = { type:'app',id:'app-fixture' }, project = 'proj_fixture', same = 'proj_seller';
    const seller = offerDoc({offer_id:'endpoint:fixture',kind:'endpoint',projectId:same,endpoint:{id:'fixture'},health:'up'});
    const c = await communityFor(h.db,null,{offers:[],endpoints:{
        enabled:true, liveOffers:async()=>[seller], chat:(_offer,args)=>fakeMachines().chat(args),
    }});
    const f = paidFixture(h,c,'run-project',{payer:app,projectId:project});
    assert.ok(await f.route());
    const p = await f.stage();
    f.intercept((_row,r)=>({...r,project_id:same}));
    await assert.rejects(f.session.deliverSettlement(p), /does not match/);
    assert.equal((await usageFor(h,'run-project'))[0].earning_status,'pending');
    const own = paidFixture(h,c,'run-own-project',{payer:app,projectId:same});
    assert.ok(await own.route());
    assert.equal(await own.stage(),null);
    assert.equal((await usageFor(h,'run-own-project'))[0].earning_status,'self');
    const folded = await communityFor(h.db,null,{alias: (id)=>({ok:true,json:async()=>({subject:{id:id===OTHER?OWNER:id}})})});
    const person = paidFixture(h,folded,'run-folded');
    assert.ok(await person.route());
    assert.equal(await person.stage(),null);
    const unknown = await communityFor(h.db,null,{alias:()=>({ok:false,status:503})});
    const unresolved = paidFixture(h,unknown,'run-unknown');
    assert.equal(await unresolved.route(),null);
    assert.equal(unresolved.counts.holds,0);
    const free = paidFixture(h,c,'run-explicit-free',{payer:app,projectId:project});
    assert.ok(await free.route({freeOnly:true}));
    assert.equal(await free.stage(),null);
    assert.equal(free.counts.holds,0);
    assert.equal((await usageFor(h,'run-explicit-free'))[0].earning_status,'free');
});

t.test('full durable receipt replays only its one run; legacy, zero and refused settlements stay pending', async () => {
    const h=await getH(), c=await communityFor(h.db);
    const first=paidFixture(h,c,'run-original',{journalId:'one-journal'});
    const second=paidFixture(h,c,'run-other',{journalId:'one-journal'});
    await first.route(); await second.route();
    const a=await first.stage(), b=await second.stage();
    await h.db.prepare("UPDATE credit_settle_queue SET status = 'sent', reconcile_after = NULL WHERE id = ?").run(a.body.idempotency_key);
    assert.equal((await first.makeOutbox().reconcile()).promoted,1);
    await second.session.deliverSettlement(b);
    assert.equal((await usageFor(h,'run-original'))[0].earning_status,'spendable');
    assert.equal((await usageFor(h,'run-other'))[0].earning_status,'pending');
    const third=paidFixture(h,c,'run-zero');
    await third.route();
    const z=await third.stage();
    third.intercept((_row,r)=>({...r,charge_nano_usd:'0',journal_id:null}));
    await third.session.deliverSettlement(z);
    assert.equal((await usageFor(h,'run-zero'))[0].earning_status,'pending');
    const legacy=await paidRun(c,'run-legacy',OTHER);
    assert.equal(legacy.explain.community.earning_status,'pending');
    assert.equal(boundSettlement({runId:'r',holdId:'h',binding:null,settlement:{journal_id:'j',charge_nano_usd:'999'}}),null);
});

t.test('a promoted earning enters its model\'s latency cohort: the settle refreshes the offer\'s reputation (main\'s item 118 cohort)', async () => {
    const h = await getH();
    const c = await communityFor(h.db);
    const key = `${offerDoc().offer_id}|llama3.1:8b`;
    const at = '2026-11-06T11:00:00.000Z';
    // A cohort of three comparable peers, each with three charged answers of 100 ms (the median is 100 ms).
    for (const peer of ['p1', 'p2', 'p3']) {
        const peerKey = `ai:peer-${peer}|llama3.1:8b`;
        await h.db.prepare(`INSERT INTO community_offers (offer_key, offer_id, machine_id, owner_subject, model, models, price_in, price_out, status,
            canary_passes, canary_failures, checks, up_checks, reputation, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'llama3.1:8b', '["llama3.1:8b"]', 10, 30, 'verified', 9, 0, 4, 4, 90, now(), now())`)
            .run(peerKey, `ai:peer-${peer}`, `peer-${peer}`, SECOND);
        for (let i = 0; i < 3; i++) await chargedSample(h, `cu_${peer}_${i}`, peerKey, 100, SECOND, at);
    }
    const f = paidFixture(h, c, 'run-cohort');
    assert.ok(await f.route(), 'the paid answer was placed');
    // Two earlier charged answers of this offer, slow: with the paid answer still pending it has only two samples.
    for (let i = 0; i < 2; i++) await chargedSample(h, `cu_mine_${i}`, key, 3000, OWNER, at);
    await c._test.reputationIdle();   // the answer's own queued refresh has run (it saw two samples)
    await c._test.refreshReputation(key);
    const before = await h.db.prepare('SELECT latency_samples, latency_penalty FROM community_offers WHERE offer_key = ?').get(key);
    assert.strictEqual(before.latency_samples, null, 'a pending answer nobody was charged for is not a sample');
    await f.session.deliverSettlement(await f.stage());
    assert.equal((await usageFor(h, 'run-cohort'))[0].earning_status, 'spendable');
    await c._test.reputationIdle();
    const after = await h.db.prepare('SELECT latency_samples, latency_penalty, latency_median_ms FROM community_offers WHERE offer_key = ?').get(key);
    assert.strictEqual(Number(after.latency_samples), 3, 'the promoted answer is the third charged sample, counted at the settle');
    assert.strictEqual(Number(after.latency_median_ms), 100);
    assert.ok(Number(after.latency_penalty) > 0, 'the slow offer carries its latency penalty without waiting for its next answer');
});

function chargedSample(h, id, offerKey, latencyMs, owner, at) {
    return h.db.prepare(`INSERT INTO community_usage (id, offer_key, offer_id, machine_id, owner_subject, model, request_id, tokens_in, tokens_out, latency_ms, credits_micro, verified, self_served, earning_status, charge_id, created_at)
        VALUES (?, ?, ?, ?, ?, 'llama3.1:8b', ?, 10, 5, ?, 100, true, false, 'spendable', ?, ?)`)
        .run(id, offerKey, offerKey.split('|')[0], `m-${id}`, owner, id, latencyMs, `chg_${id}`, at);
}

t.run();
