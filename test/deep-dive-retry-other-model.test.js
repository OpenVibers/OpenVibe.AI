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
                ? { provider: 'pb', model: 'good-model', result: { text: '{"questions":["a"],"searches":["b"]}' }, usage: { input: 1, output: 1 } }
                : { provider: 'pa', model: 'bad-model', result: { text: 'Sure! Here is a plan.' }, usage: { input: 1, output: 1 } };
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
    console.log('deep dive retry: the second ask goes to another model first');
})().catch((e) => { console.error(e); process.exit(1); });
