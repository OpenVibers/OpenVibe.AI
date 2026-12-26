'use strict';
// Only the migrated DB, real transport adapter/ledger and existing outbox are needed here.
const assert = require('node:assert/strict');
const { testDb } = require('./db');
const { createOpenAiProvider } = require('../server/providers/openai');
const { createSession } = require('../server/credits');
const { createCreditSettlements } = require('../server/credit-settlements');
const { tariffFor, makePhysicalBudget } = require('../server/budget/physical-attempts');

const provider = { key: 'inert', kind: 'openai', base_url: 'http://127.0.0.1:1/v1', metadata: { tier_rates: { flex: 0.5, priority: 2 } } };
const row = { provider_key: 'inert', model_key: 'gpt-5-mini', context_window: 2048, cost: { in_per_mtok: 1, cached_per_mtok: 0.5, out_per_mtok: 2 },
    metadata: { physical_meter: { protocol: 'openai-text-v1', request_fee: false, tiers: ['standard', 'flex', 'priority'] } } };
const body = { model: row.model_key, maxTokens: 1, serviceTier: 'flex', openai: { messages: [{ role: 'user', content: 'Say hello' }] } };
const answer = ({ text, output, reasoning, tier = 'standard', finish = 'stop' }) => new Response(JSON.stringify({
    model: row.model_key, service_tier: tier, choices: [{ message: { content: text }, finish_reason: finish }],
    usage: { prompt_tokens: 18, completion_tokens: output, completion_tokens_details: { reasoning_tokens: reasoning } },
}), { headers: { 'Content-Type': 'application/json' } });

async function main() {
    const h = await testDb();
    const { db } = h;
    const keepAlive = setInterval(() => {}, 10000);
    try {
        async function run(id) {
            await db.prepare(`INSERT INTO runs (id,workflow_key,workflow_version,status,requester_type,requester_id,input,input_hash,created_at)
                VALUES (?,'ai.complete',1,'running','service','fixture','{}','fixture',?)`).run(id, new Date().toISOString());
        }
        const held = [];
        const paid = new Map();
        let loseReply = false;
        const deliver = async ({ hold_id, body: charged }) => {
            const first = paid.get(charged.idempotency_key);
            if (first) assert.deepEqual(charged, first, 'retried settlement has identical price and usage');
            assert.ok(held.some(x => x.id === hold_id));
            paid.set(charged.idempotency_key, charged);
            if (loseReply) throw Error('simulated lost settle reply');
        };
        const outbox = createCreditSettlements({ db, send: deliver });
        async function fund(ticket) {
            const payment = createSession({ requestId: ticket.id, payer: { type: 'user', id: 'fixture' }, inputTokens: 0, manager: {
                async hold(b) {
                    const id = 'fixture-' + (held.length + 1);
                    held.push({ id, ...b });
                    return { hold_id: id, held_nano_usd: b.max_nano_usd };
                },
                enqueueSettle: outbox.enqueue, settleSent: outbox.markSent,
                settle: (id, charged) => deliver({ hold_id: id, body: charged }),
                async release() { throw Error('a physically dispatched attempt must not release without proof'); },
            } });
            await payment.holdPhysical({ amount: ticket.limits.bound, version: ticket.tariff.version, provider: 'inert', model: row.model_key });
            return payment;
        }
        const get = id => db.prepare('SELECT * FROM ai_physical_attempts WHERE run_id = ? ORDER BY seq').all(id);
        assert.equal(tariffFor({ provider, model: row.model_key, row: { ...row, cost: { in_per_mtok: 1, out_per_mtok: 0 } } }), null);
        const base = tariffFor({ provider, row, model: row.model_key });
        const high = tariffFor({ provider, model: row.model_key, row: { ...row, cost: { ...row.cost, out_per_mtok: 10 } } });
        assert.notEqual(base.version, high.version);
        const physical = (id, capNano) => makePhysicalBudget({ db, runId: id, capNano, fund });
        let current = base;
        let reads = 0;
        const makeOffer = (budget, funding = true) => budget.forOffer({ base: {}, loadTariff: async () => {
            reads++;
            return { tariff: current, needsFunding: funding };
        } });
        const wire = [];
        const adapter = createOpenAiProvider(provider, { fetchImpl: async (_url, init) => {
            const b = JSON.parse(init.body);
            assert.equal(init.redirect, 'error');
            wire.push(b.max_completion_tokens);
            const book = await db.prepare("SELECT reserved_nano,billing_hold_id FROM ai_physical_attempts WHERE state='dispatched' AND run_id=?").get(active);
            assert.ok(book, 'transport only sees the request after durable dispatch');
            if (book.billing_hold_id) assert.equal(book.billing_hold_id, held.at(-1).id);
            if (wire.length === 1) return answer({ text: '', output: 121, reasoning: 121, finish: 'length' });
            return answer({ text: 'hello', output: 7, reasoning: 1, tier: 'flex' });
        } });
        let active = 'strict-first';
        await run(active);
        const budget = physical(active, '60000000');
        assert.equal((await adapter.complete({ ...body, physical: makeOffer(budget) })).text, 'hello');
        assert.deepEqual(wire, [4352, 12544]);
        assert.deepEqual(held.map(x => x.max_nano_usd), ['21504000', '54272000']);
        assert.deepEqual([...paid.values()].map(x => x.usage.output_tokens), [121, 7]);
        assert.deepEqual((await get(active)).map(r => r.actual_tier), ['standard', 'flex']);
        assert.equal(reads, 2, 'the tariff is fetched before each physical request');
        assert.equal((await budget.summary()).disclosure.spent_nano_usd, '276000');
        console.log('PASS both reasoning transports reserve the highest tier and settle separately');

        active = 'strict-reprice';
        await run(active);
        wire.length = 0;
        const narrow = physical(active, '60000000');
        // Make the second read over-cap without changing the first ticket's price.
        const offer = narrow.forOffer({ base: {}, loadTariff: async () => ({ tariff: wire.length ? high : base }) });
        await assert.rejects(adapter.complete({ ...body, physical: offer }), err => err.code === 'billing.physical_cap');
        assert.deepEqual(wire, [4352]);
        assert.equal((await narrow.summary()).disclosure.spent_nano_usd, '260000');
        console.log('PASS a repriced physical retry cannot dispatch using the earlier rate');

        active = 'strict-uncertain';
        await run(active);
        const unsure = physical(active, '21504000');
        const broken = createOpenAiProvider(provider, { fetchImpl: async () => new Response('unconfirmed', { status: 503 }) });
        const uncertainOffer = makeOffer(unsure);
        await assert.rejects(broken.complete({ ...body, physical: uncertainOffer }), err => err.status === 503);
        const length = held.length;
        assert.equal((await unsure.summary()).disclosure.held_nano_usd, '21504000');
        await assert.rejects(broken.complete({ ...body, physical: uncertainOffer }), err => err.code === 'billing.physical_cap');
        assert.equal(held.length, length);
        assert.equal((await get(active))[0].actual_nano, null);
        console.log('PASS ambiguous charge keeps the reservation and excludes another request');

        active = 'strict-refusal-scrub';
        await run(active);
        // A capped attempt's refusal is main's sanitized upstreamError (#993), while the ledger still reads the raw
        // answer's usage counters and settles the attempt the provider confirmed.
        const key = ['sk', 'capped', 'placeholder', String(1234567890)].join('-');
        const echoing = createOpenAiProvider(provider, { apiKey: key, fetchImpl: async (_url, init) => {
            assert.equal(init.redirect, 'error');
            return new Response(JSON.stringify({ model: row.model_key, service_tier: 'standard',
                error: { message: `Incorrect API key provided: ${key}`, type: 'invalid_request_error', code: 'context_length_exceeded' },
                usage: { prompt_tokens: 18, completion_tokens: 0 } }), { status: 400, headers: { 'Content-Type': 'application/json' } });
        } });
        const scrubbed = physical(active, '21504000');
        await assert.rejects(echoing.complete({ ...body, physical: makeOffer(scrubbed) }), err => {
            assert.equal(err.status, 400);
            assert.equal(err.code, 'provider.http');
            assert.ok(!err.message.includes(key), 'the refusal message carries no key');
            assert.ok(!JSON.stringify(err.body).includes(key), 'the saved body carries no key');
            assert.equal(err.body.error.code, 'context_length_exceeded');
            return true;
        });
        const [refused] = await get(active);
        assert.equal(refused.state, 'settled', 'a refusal that reports usage is settled, not left unknown');
        assert.equal(refused.status_code, 400);
        assert.equal((await scrubbed.summary()).disclosure.held_nano_usd, '0');
        console.log('PASS a capped refusal echoing the key is redacted and still settled from its usage');

        active = 'strict-outbox';
        await run(active);
        loseReply = true;
        const queued = physical(active, '25000000');
        await assert.rejects(adapter.complete({ ...body, physical: makeOffer(queued) }), err => err.code === 'billing.physical_settlement_pending');
        const billCount = paid.size;
        assert.equal((await get(active))[0].state, 'settled', 'usage committed before delivering settlement');
        assert.equal((await outbox.pending()).find(r => r.request_id === active + ':physical:1').status, 'queued');
        loseReply = false;
        assert.equal((await outbox.runOnce({ force: true })).sent, 1);
        assert.equal(paid.size, billCount);
        console.log('PASS a lost settle response replays the same durable settlement without charging twice');

        active = 'strict-concurrent';
        await run(active);
        const shared = makeOffer(physical(active, '21504000'), false);
        const across = { model: row.model_key, messages: body.openai.messages, service_tier: 'flex', max_completion_tokens: 4352 };
        const both = await Promise.allSettled([shared.before(across, {}), shared.before(across, {})]);
        assert.deepEqual(both.map(x => x.status).sort(), ['fulfilled', 'rejected']);
        assert.equal(both.find(x => x.status === 'rejected').reason.code, 'billing.physical_cap');
        assert.equal((await get(active)).length, 1, 'a parallel caller cannot reuse another attempt’s reservation');
        console.log('PASS concurrent physical admission cannot double-spend the same cap');
    } finally {
        clearInterval(keepAlive);
        await h.close();
    }
}
main().catch(err => { console.error(err); process.exitCode = 1; });
