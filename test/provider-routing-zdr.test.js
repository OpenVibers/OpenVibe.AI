'use strict';
// A provider's own routing goes with every call (plan 3.3, 12-09): OpenRouter's account-wide { zdr: true,
// data_collection: 'deny' } in its record's metadata.routing reaches the request body of chat and complete, an offer's
// routing adds to it (order, only…) but cannot turn zero retention or 'deny' off, and a provider without one sends
// only what the offer says.
const assert = require('assert');
const { createOpenAiProvider } = require('../server/providers/openai');

const bodies = [];
const fetchImpl = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return { ok: true, status: 200, headers: new Map(), json: async () => ({ model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), text: async () => '' };
};
const record = (routing) => ({ key: 'openrouter', kind: 'openai', base_url: 'https://openrouter.test/api/v1', metadata: routing ? { routing } : {} });

(async () => {
    const zdr = createOpenAiProvider(record({ zdr: true, data_collection: 'deny' }), { apiKey: 'k', fetchImpl });
    await zdr.chat({ model: 'some/model', messages: [{ role: 'user', content: 'hi' }], maxTokens: 10 });
    assert.deepStrictEqual(bodies.at(-1).provider, { zdr: true, data_collection: 'deny' }, 'chat carries the account-wide promise');

    await zdr.chat({ model: 'some/model', messages: [{ role: 'user', content: 'hi' }], maxTokens: 10, routing: { order: ['a'], zdr: false, data_collection: 'allow' } });
    assert.deepStrictEqual(bodies.at(-1).provider, { order: ['a'], zdr: true, data_collection: 'deny' }, "an offer adds to it, never turns it off");

    // The fake answer is too thin for complete's own parsing; the request body is what this checks.
    await zdr.complete({ model: 'some/model', openai: { messages: [{ role: 'user', content: 'hi' }] }, maxTokens: 10 }).catch(() => null);
    assert.deepStrictEqual(bodies.at(-1).provider, { zdr: true, data_collection: 'deny' }, 'complete carries it too');

    const plain = createOpenAiProvider(record(null), { apiKey: 'k', fetchImpl });
    await plain.chat({ model: 'some/model', messages: [{ role: 'user', content: 'hi' }], maxTokens: 10 });
    assert.strictEqual(bodies.at(-1).provider, undefined, 'no routing of its own: none sent');
    await plain.chat({ model: 'some/model', messages: [{ role: 'user', content: 'hi' }], maxTokens: 10, routing: { only: ['b'] } });
    assert.deepStrictEqual(bodies.at(-1).provider, { only: ['b'] }, "an offer's own routing as before");
    console.log("provider-routing-zdr: a provider's zero-retention routing goes with every call and no offer turns it off");
})().catch((e) => { console.error(e); process.exit(1); });
