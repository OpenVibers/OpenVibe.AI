'use strict';
// What the admin says about where a provider runs is the truth (12-06): a hosted API (DeepSeek, the cloud voices) is
// never "Runs on our own machine"; only what does run on our machines (the stub, whisper.cpp, the local models) is.
//   node test/provider-access-truth.test.js
const assert = require('assert');
const { load } = require('../server/config');
const { providerRecords } = require('../server/workflows/seed');

const env = { NODE_ENV: 'test', DEEPSEEK_API_KEY: 'fixture-deepseek-key', AI_DEEPSEEK_API_KEY: 'fixture-deepseek-key' };
const records = providerRecords(load(env), env);
const access = Object.fromEntries(records.map((p) => [p.key, p.provider_access]));
['deepseek', 'google-tts', 'polly', 'gemini-tts'].filter((k) => k in access).forEach((hosted) => {
    assert.notStrictEqual(access[hosted], 'OWN_DEPLOYMENT', `${hosted} is a hosted API, not our own machine`);
});
assert.strictEqual(access.deepseek, 'AUTHORIZED_WHOLESALE', 'DeepSeek: the owner allows reselling it');
['stub', 'whisper'].forEach((own) => assert.strictEqual(access[own], 'OWN_DEPLOYMENT', `${own} runs on our machine`));
records.filter((p) => p.provider_access === 'OWN_DEPLOYMENT').forEach((p) => {
    const url = String(p.base_url || '');
    assert.ok(!url || /^http:\/\/(127\.0\.0\.1|localhost)/.test(url), `${p.key} says "own machine" but calls ${url}`);
});
console.log('provider access truth: hosted APIs are never "our own machine": passed');
