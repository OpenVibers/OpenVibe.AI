'use strict';
// Synthetic replies only. The provider's answer and the offer used for accounting are different facts.
const assert = require('node:assert/strict');
const cases = [
    ['http', require('../server/providers/http').createHttpSeamProvider, { text: 'ok' }],
    ['openai', require('../server/providers/openai').createOpenAiProvider, { choices: [{ message: { content: 'ok' } }] }],
    ['responses', require('../server/providers/responses').createResponsesProvider, { output_text: 'ok' }],
    ['anthropic', require('../server/providers/anthropic').createAnthropicProvider, { content: [{ type: 'text', text: 'ok' }] }],
    ['gemini', require('../server/providers/gemini').createGeminiProvider, { candidates: [{ content: { parts: [{ text: 'ok' }] } }] }],
];

(async () => {
    for (const [kind, create, reply] of cases) {
        for (const reported of [undefined, 'requested', 'alternate']) {
            const data = { ...reply, [kind === 'gemini' ? 'modelVersion' : 'model']: reported };
            const adapter = create({ key: kind, kind, base_url: 'https://fixture.invalid' }, {
                fetchImpl: async () => Response.json(data),
            });
            const answer = await adapter.generate({ model: 'requested', messages: [{ role: 'user', content: 'hi' }] });
            assert.equal(answer.model, reported || 'requested', kind + ': keep the original model fallback');
            assert.equal(answer.reportedModel, reported, kind + ': only report what the reply actually named');
        }
    }
    console.log('generate-model-receipt: five adapters distinguish absent, matching and alternate model names');
})().catch(err => { console.error(err); process.exitCode = 1; });
