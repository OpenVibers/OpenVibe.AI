'use strict';
// Public catalogue text only. All model names/provider labels are synthetic inputs to rulesFor; no model calls.
const assert = require('node:assert/strict');
const { rulesFor, NOT_CHECKED } = require('../server/company-rules');

const cases = [
    ['deepseek/deepseek-v4-flash', 'deepseek', 'MIT', 'https://huggingface.co/deepseek-ai/DeepSeek-V4-Flash/blob/main/LICENSE'],
    ['deepseek-ai/deepseek-v4.1-flash-1017', 'deepseek', 'MIT', 'https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1017/blob/main/LICENSE'],
    ['deepseek/deepseek-flash', 'deepseek', 'MIT', 'https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1214/blob/main/LICENSE'],
    ['deepseek/deepseek-v4-pro', 'deepseek', 'MIT', 'https://huggingface.co/deepseek-ai/DeepSeek-V4-Pro/blob/main/LICENSE'],
    ['mistralai/mistral-nemo-instruct-2407', 'mistral', 'Apache 2.0', 'https://huggingface.co/mistralai/Mistral-Nemo-Instruct-2407'],
    ['mistral/mixtral-8x7b-instruct-v0.1', 'mistral', 'Apache 2.0', 'https://huggingface.co/mistralai/Mixtral-8x7B-Instruct-v0.1'],
    ['mistral/mistral-small-2506', 'mistral', 'Apache 2.0', 'https://docs.mistral.ai/models/mistral-small-3-2-25-06'],
    ['mistral/mistral-small-2603', 'mistral', 'Apache 2.0', 'https://docs.mistral.ai/models/mistral-small-4-0-26-03'],
    ['deepseek-ai/deepseek-v3.2-exp', 'deepseek', 'MIT', 'https://huggingface.co/deepseek-ai/DeepSeek-V3.2-Exp/blob/main/LICENSE'],
    ['deepseek/deepseek-v4-pro-0813', 'deepseek', 'MIT', 'https://huggingface.co/deepseek-ai/DeepSeek-V4-Pro-0813/blob/main/LICENSE'],
    ['mistralai/ministral-3-8b-instruct-2512', 'mistral', 'Apache 2.0', 'https://huggingface.co/mistralai/Ministral-3-8B-Instruct-2512'],
];
for (const [slug, maker, license, source] of cases) {
    const company = maker === 'deepseek' ? 'DeepSeek' : 'Mistral AI';
    const service = rulesFor({ slug, providers: [maker] });
    assert.equal(service.company, company, slug);
    assert.match(service.age.source, maker === 'deepseek' ? /deepseek\.com/ : /mistral\.ai/);
    for (const providers of [['other-host'], [maker, 'other-host'], ['other-host', maker], []]) {
        const result = rulesFor({ slug, providers });
        assert.equal(result.company, company, slug);
        assert.deepEqual(result.age, { says: `Its license (${license}) sets no age.`, source, read_on: '2027-01-02' }, slug);
        assert.deepEqual(result.places, { says: `Its license (${license}) sets no place.`, source, read_on: '2027-01-02' }, slug);
        assert.match(result.business.says, new RegExp(license.replace('.', '\\.')));
        assert.equal(result.business.source, source);
        assert.equal(result.may_not[0].source, source);
        assert.equal(result.key.answer, 'open');
        assert.match(result.may_not[0].says, /license notice/);
    }
    assert.equal(rulesFor({ slug, providers: ['other-host'], own: true }).key.answer, 'open');
}
// The explicitly documented Chutes mirror is the same weight release, not an entire namespace alias.
const mirror = rulesFor({ slug: 'unsloth/mistral-nemo-instruct-2407-tee', providers: ['chutes'] });
assert.equal(mirror.company, 'Mistral AI');
assert.equal(mirror.age.source, 'https://huggingface.co/mistralai/Mistral-Nemo-Instruct-2407');
assert.equal(mirror.age.says, 'Its license (Apache 2.0) sets no age.');
assert.equal(rulesFor({ slug: 'unsloth/mistral-nemo-instruct-2407-tee-next', providers: ['chutes'] }).company, null);
for (const slug of ['deepseek/deepseek-chat', 'deepseek/deepseek-v3', 'deepseek/deepseek-r1-distill-llama-70b',
    'deepseek/deepseek-v4-flash-future', 'mistral/mistral-large-4-0', 'mistral/codestral-22b-v0.1',
    'mistral/mistral-medium-3-5', 'mistral/mistral-small-latest', 'mistral/mistral-nemo-instruct-24070']) {
    for (const open_weights of [false, true]) {
        const result = rulesFor({ slug, providers: ['other-host'], open_weights });
        assert.equal(result.company, null, slug);
        assert.equal(result.age.says, NOT_CHECKED, slug);
        assert.equal(result.places.says, NOT_CHECKED, slug);
    }
}
// The catalogue's actual public list and model read compose the same rules from the offered model IDs.
// Only a read-only in-memory fixture is supplied: no credentials, provider calls, service boot, or database writes.
(async () => {
    const { createCatalog } = require('../server/exchange/catalog');
    const providers = ['deepseek', 'mistral', 'other-host'].map(key => ({
        key, kind: 'openai', status: 'active', auth_mode: 'none', provider_access: 'AUTHORIZED_WHOLESALE', metadata: {},
    }));
    const row = (provider_key, model_key) => ({ provider_key, model_key, status: 'active', type: 'chat', metadata: {}, supports: {} });
    const ds = 'deepseek-ai/deepseek-v4.1-flash-1017', mi = 'mistralai/mistral-nemo-instruct-2407', unknown = 'mistralai/codestral-22b-v0.1';
    let rows = [row('deepseek', ds), row('mistral', mi), row('other-host', unknown), row('other-host', 'unsloth/mistral-nemo-instruct-2407-tee')];
    const db = { prepare: () => ({ all: async () => [], get: async () => null }), tx: async fn => fn() };
    const registry = { listProviders: async () => providers, listModels: async () => rows };
    const catalog = createCatalog({ db, registry, pool: { rateCardsFor: async () => null }, env: {}, clock: { now: () => Date.UTC(2027, 0, 2) } });
    const mine = await catalog.model(ds);
    assert.equal(mine.rules.age.source, 'https://cdn.deepseek.com/policies/en-US/deepseek-terms-of-use.html');
    assert.equal((await catalog.model(mi)).rules.age.source, 'https://legal.mistral.ai/terms/row-consumer-terms');
    rows = [...rows, row('other-host', ds), row('other-host', mi)];
    const listed = await catalog.models();
    for (const slug of [ds, mi]) {
        const model = listed.models.find(m => m.slug === slug);
        const expected = cases.find(c => c[0] === slug);
        assert.equal(model.rules.age.source, expected[3], slug);
        assert.equal(model.rules.age.says, `Its license (${expected[2]}) sets no age.`);
        assert.deepEqual((await catalog.model(slug)).rules, model.rules);
    }
    assert.equal((await catalog.model(unknown)).rules.age.says, NOT_CHECKED);
    assert.equal((await catalog.model('unsloth/mistral-nemo-instruct-2407-tee')).rules.age.source, mirror.age.source);
    assert.equal(await catalog.model('mistralai/not-in-catalog'), null);
    console.log('open-weight-company-license-fallback: exact model, maker-only vs mixed/other/absent, unverified controls, public catalogue list and model');
})().catch(err => { console.error(err); process.exitCode = 1; });
