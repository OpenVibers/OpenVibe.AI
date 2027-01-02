'use strict';
const assert = require('node:assert/strict');
const { rulesFor } = require('../server/company-rules');
const read_on = '2027-01-02';
const NC = { says: 'Not checked yet', source: null, read_on: null };
const cases = [
    ['Qwen3-0.6B'], ['Qwen3-1.7B'], ['Qwen3-4B'], ['Qwen3-8B'], ['Qwen3-14B'], ['Qwen3-32B'],
    ['Qwen3-30B-A3B'], ['Qwen3-4B-Instruct-2507'], ['Qwen3-4B-Thinking-2507'],
    ['Qwen3-30B-A3B-Instruct-2507'], ['Qwen3-30B-A3B-Thinking-2507'],
    ['Qwen3-235B-A22B-Instruct-2507'], ['Qwen3-235B-A22B-Thinking-2507'],
    ['Qwen3-Coder-30B-A3B-Instruct'], ['Qwen3-Coder-480B-A35B-Instruct'],
    ['Qwen3-Next-80B-A3B-Thinking'], ['Qwen3-Next-80B-A3B-Instruct', ''], ['Qwen3-Coder-Next', ''],
    ['Qwen3.8-27B'], ['Qwen3-32B-TEE', '/blob/main/LICENSE', 'Qwen3-32B'],
];
for (const [model, suffix = '/blob/main/LICENSE', release = model] of cases) {
    const page = `https://huggingface.co/Qwen/${release}${suffix}`;
    const slug = 'qwen/' + model.toLowerCase();
    for (const providers of [['qwen'], ['other'], ['qwen','other']]) {
        const rules = rulesFor({ slug, providers });
        assert.equal(rules.company, 'Qwen', slug);
        assert.deepEqual(rules.age, { says: 'Its license (Apache 2.0) sets no age.', source: page, read_on });
        assert.deepEqual(rules.places, { says: 'Its license (Apache 2.0) sets no place.', source: page, read_on });
        assert.deepEqual(rules.business, { says: 'Private or business, under the Apache 2.0 license.', source: page, read_on });
        assert.deepEqual(rules.may_not, [{ says: 'Its license adds no use bans; keep its license notice.', source: page, read_on }]);
        assert.equal(rules.key.answer, 'open');
    }
}
const existing = rulesFor({ slug: 'qwen/qwen3-235b-a22b', providers: ['other'] });
assert.equal(existing.age.source, 'https://huggingface.co/Qwen/Qwen3-235B-A22B/blob/main/LICENSE');
for (const slug of ['qwen/qwen3.8-max','qwen/qwen3.8-flash','qwen/qwen3.7-flash-2026-07-15','qwen/qwen3-14b-unknown','qwen/qwen3-235b-a22b-unknown','qwen/qwen30-14b']) {
    const unknown = rulesFor({ slug, providers: ['other'] });
    assert.equal(unknown.company, null, slug);
    assert.deepEqual(unknown.age, NC);
}
const LICENSE = 'https://github.com/openai/whisper/blob/main/LICENSE';
for (const model of ['tiny','tiny.en','base','base.en','small','small.en','medium','medium.en','large','large-v1','large-v2','large-v3','turbo','large-v3-turbo']) {
    for (const providers of [['together'], ['openai','together'], []]) {
        const rules = rulesFor({ slug: 'openai/whisper-' + model, providers });
        assert.equal(rules.company, 'OpenAI');
        assert.deepEqual(rules.age, { says: 'Its license (MIT) sets no age.', source: LICENSE, read_on });
        assert.deepEqual(rules.places, { says: 'Its license (MIT) sets no place.', source: LICENSE, read_on });
        assert.equal(rules.business.source, LICENSE);
        assert.equal(rules.may_not[0].source, 'https://github.com/openai/whisper/blob/main/model-card.md');
        assert.equal(rules.key.answer, 'open');
    }
}
const api = rulesFor({ slug: 'openai/whisper-1', providers: ['openai'] });
assert.equal(api.age.source, 'https://openai.com/policies/row-terms-of-use/');
assert.equal(rulesFor({ slug: 'openai/whisper-1', providers: ['other'] }).company, null);
assert.deepEqual(rulesFor({ slug: 'openai/whisper-large-v30', providers: ['other'] }).age, NC);
assert.equal(rulesFor({ slug: 'whisper/whisper.cpp', providers: ['whisper'], own: true }).age.source, LICENSE);
console.log('company-rules-qwen3-whisper: ok');
