'use strict';
const assert = require('node:assert/strict');
const { createSession } = require('../server/credits');

const payer = { type: 'user', id: 'usr_01JAB2C3D4E5F6G7H8J9K0MNP7' };
const facts = { provider_access: 'COMMUNITY', resolved_model: 'fixture/model' };
const card = (rate) => ({ version: 'fixture', input_nano_usd_per_m: '0', output_nano_usd_per_m: String(rate), per_request_nano_usd: '0' });
const meta = (rate, maxTokens = 100) => ({ tracked: true, provider: 'community', model: 'fixture', maxTokens, retail: card(rate) });
function fixture(runId, cap = 100n) {
    const calls = [];
    const manager = { log: { warn() {} },
        async hold(body) { calls.push(['hold', body]); return { hold_id: 'hold1', subject: payer, project_id: null, held_nano_usd: body.max_nano_usd }; },
        async extend(_id, body) { calls.push(['extend', body]); },
        async settle(_id, body) { calls.push(['settle', body]); return { hold_id: 'hold1', subject: payer, project_id: null, journal_id: 'journal1', charge_nano_usd: '100', shortfall_nano_usd: '0' }; },
    };
    return { calls, credit: createSession({ manager, requestId: 'same-client-key', runId, payer, projectId: null, inputTokens: 0, maxCostNano: cap }) };
}

(async () => {
    const f = fixture('run_a');
    const first = await f.credit.onRoute(facts, meta(1_000_000));
    assert.equal(first.maxTokens, 100);
    first.finishUsage?.({ input: 0, output: 60 });
    const second = await f.credit.onRoute(facts, meta(2_000_000));
    assert.equal(second.maxTokens, 20, 'only the remaining 40 nanos buy the second call, at 2 nanos per token');
    second.finishUsage?.({ input: 0, output: 20 });
    const noMore = await f.credit.onRoute(facts, meta(1_000_000));
    assert.equal(noMore.skip, 'hold_not_extended');
    await f.credit.onRoute(facts, { tracked: true, paid: false, maxTokens: 100 });
    const receipt = await f.credit.settle({ usage: { input: 0, output: 800 } });
    assert.equal(receipt.charge_nano_usd, '100');
    const body = f.calls.find(([kind]) => kind === 'settle')[1];
    assert.equal(body.usage.output_tokens, 80, 'the free fallback is not charged');
    assert.equal(body.retail.per_request_nano_usd, '100', 'mixed cards have an exact aggregate, not the last rate');
    assert.equal(f.credit.chargedNano, 100n);
    const g = fixture('run_b');
    await g.credit.onRoute(facts, meta(1_000_000));
    assert.notEqual(f.calls[0][1].idempotency_key, g.calls[0][1].idempotency_key, 'same caller key on another run is not its hold');
    console.log('credit allocation: mixed rates, free fallback, immutable run, and run-wide cap');
})().catch(err => { console.error(err); process.exitCode = 1; });
