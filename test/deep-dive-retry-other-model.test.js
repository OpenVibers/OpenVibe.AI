'use strict';
// A deep dive's model call that answers an unusable shape is asked again with what was wrong, and with the offer that
// gave it named in ctx.avoidOffers, so placement tries another model first (12-05: 3 of 11 deep dives failed
// output.invalid after the same model repeated its mistake).
const assert = require('assert');
const { createLlm } = require('../server/deep-dive/llm');

(async () => {
    const seen = [];
    const registry = { async resolveRoute(key) { return { key, version: 1, timeout_ms: 1000 }; } };
    const pool = {
        async execute(route, op, req, ctx) {
            seen.push({ avoid: ctx.avoidOffers || [] });
            const avoided = (ctx.avoidOffers || []).includes('pa:bad-model');
            return avoided
                ? { provider: 'pb', model: 'good-model', result: { text: '{"questions":["a"],"searches":["b"]}' }, usage: { input: 1, output: 1 }, cost: 0.004 }
                : { provider: 'pa', model: 'bad-model', result: { text: 'Sure! Here is a plan.' }, usage: { input: 1, output: 1 }, cost: 0.004 };
        },
    };
    const llm = createLlm({ registry, pool });
    const schema = { type: 'object', required: ['questions', 'searches'], properties: { questions: { type: 'array' }, searches: { type: 'array' } } };
    const r = await llm.call({ system: 's', user: 'plan it', schema, ctx: { runId: 'x' } });
    assert.deepStrictEqual(r.json, { questions: ['a'], searches: ['b'] });
    assert.strictEqual(r.provider, 'pb');
    assert.strictEqual(seen.length, 2);
    assert.deepStrictEqual(seen[0].avoid, [], 'the first ask avoids nothing');
    assert.deepStrictEqual(seen[1].avoid, ['pa:bad-model'], 'the retry names the offer that answered badly');
    // Both answers were paid for: the call reports the spend of every attempt, not the last one's (review of d74b421f:
    // a retry inside a retry spent $0.012 on a $0.010 hold and reported $0.004).
    assert.strictEqual(r.cost_usd, 0.008, 'the unusable first answer is on the call\'s cost');
    assert.deepStrictEqual([r.tokens_in, r.tokens_out], [2, 2]);
    assert.deepStrictEqual(r.offers, ['pa:bad-model', 'pb:good-model']);

    // Both answers unusable: the error carries what was spent and who wrote, so a caller can charge it and ask another.
    const badPool = { async execute() { return { provider: 'pa', model: 'bad-model', result: { text: 'no' }, usage: { input: 1, output: 1 }, cost: 0.003 }; } };
    const err = await createLlm({ registry, pool: badPool }).call({ system: 's', user: 'plan it', schema }).then(() => null, (e) => e);
    assert.strictEqual(err && err.code, 'output.invalid');
    assert.strictEqual(err.cost_usd, 0.006, 'a failed call still says what both attempts cost');
    assert.deepStrictEqual(err.offers, ['pa:bad-model']);

    // retry: false is one attempt: the caller owns the retry, names the writer in exclude, and the pool is told.
    const asked = [];
    const onePool = { async execute(route, op, req, ctx) { asked.push(ctx.excludeOffers || []); return { provider: 'pa', model: 'bad-model', result: { text: 'no' }, usage: {}, cost: 0.003 }; } };
    const once = await createLlm({ registry, pool: onePool }).call({ system: 's', user: 'u', schema, retry: false, exclude: ['pz:gone'] }).then(() => null, (e) => e);
    assert.strictEqual(asked.length, 1, 'retry: false asks once');
    assert.deepStrictEqual(asked[0], ['pz:gone'], 'exclude reaches the pool as ctx.excludeOffers');
    assert.deepStrictEqual([once.code, once.cost_usd, once.offers], ['output.invalid', 0.003, ['pa:bad-model']]);

    // A pool failure names the offers that wrote (not the ones it skipped), with nothing spent.
    const { AiError } = require('../server/util');
    const downPool = { async execute() { throw new AiError(503, 'provider.unavailable', 'no', { explain: { attempts: [{ provider: 'pa', model: 'm1', status: 'failed' }, { provider: 'pb', model: 'm2', status: 'skipped' }, { provider: 'pc', model: 'm3', status: 'timeout' }] } }); } };
    const down = await createLlm({ registry, pool: downPool }).call({ system: 's', user: 'u', schema, retry: false }).then(() => null, (e) => e);
    assert.deepStrictEqual([down.code, down.cost_usd, down.offers], ['provider.unavailable', 0, ['pa:m1', 'pc:m3']]);
    console.log('deep dive retry: the second ask goes to another model first');
    console.log('deep dive retry: every attempt\'s spend and writer is on the result or the error');
})().catch((e) => { console.error(e); process.exit(1); });
