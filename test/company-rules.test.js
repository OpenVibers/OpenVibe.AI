'use strict';
// The company's rules on each model (server/company-rules.js), as the models API gives them: who may use it, what it may
// not be used for, and with whose key it runs here. Every line has the company's own page and the day it was read; a
// line without one is refused; a company nobody has read, or an open model run by another company, says "Not checked yet".
const assert = require('assert');
const { boot, request, suite } = require('./helpers');
const { rulesFor, checkTable, COMPANIES, NOT_CHECKED } = require('../server/company-rules');

const t = suite('company-rules');
let h;
const NC = { says: NOT_CHECKED, source: null, read_on: null };
const entry = (over = {}) => ({
    id: 'acme', company: 'Acme', pages: ['acme.example'], match: /^acme\//,
    age: { says: '18 or older.', source: 'https://acme.example/terms', read_on: '2026-12-01' }, places: null, business: null,
    may_not: [{ says: 'No racing.', source: 'https://www.acme.example/use', read_on: '2026-12-01' }], ...over,
});
const lineOf = (over) => ({ says: 'No racing.', source: 'https://acme.example/use', read_on: '2026-12-01', ...over });

t.test('the nine companies are read, every line with its own page and day', () => {
    const names = new Set(COMPANIES.map((c) => c.company));
    for (const n of ['OpenAI', 'Anthropic', 'Google', 'DeepSeek', 'Mistral AI', 'Meta', 'Qwen', 'xAI', 'MiniMax']) assert.ok(names.has(n), n);
    assert.doesNotThrow(() => checkTable(COMPANIES));
    const claude = rulesFor({ slug: 'anthropic/claude-sonnet-4-5', providers: ['openrouter'] });
    assert.strictEqual(claude.company, 'Anthropic');
    assert.deepStrictEqual(claude.age, { says: '18 or older.', source: 'https://www.anthropic.com/legal/consumer-terms', read_on: '2026-12-24' });
    assert.ok(claude.may_not.length >= 2 && claude.may_not.every((l) => l.source.startsWith('https://www.anthropic.com/') && l.read_on === '2026-12-24'));
    assert.deepStrictEqual(claude.key, { answer: 'ours', says: 'It runs here on OpenVibe\'s own key: you need no key of your own.' });
});

t.test('a rule without a page, a day, or a page of the company\'s own is refused', () => {
    assert.throws(() => checkTable([entry({ may_not: [lineOf({ source: null })] })]), /acme\.may_not\[0\] has no page/);
    assert.throws(() => checkTable([entry({ may_not: [lineOf({ source: 'http://acme.example/use' })] })]), /has no page/);
    assert.throws(() => checkTable([entry({ age: lineOf({ source: 'https://blog.example/acme-terms' }) })]), /acme\.age has no page/);
    assert.throws(() => checkTable([entry({ age: lineOf({ source: 'https://notacme.example/terms' }) })]), /acme\.age has no page/);
    assert.throws(() => checkTable([entry({ may_not: [lineOf({ read_on: undefined })] })]), /acme\.may_not\[0\] has no day/);
    assert.throws(() => checkTable([entry({ may_not: [lineOf({ read_on: '2026-02-30' })] })]), /has no day/);
    assert.throws(() => checkTable([entry({ may_not: [lineOf({ read_on: '2027-03-01' })] })], Date.parse('2026-12-24T00:00:00Z')), /has no day/);
    // Tomorrow has not come yet: a line cannot say it was read on it. Today, at any hour of it, is a real day.
    assert.throws(() => checkTable([entry({ may_not: [lineOf({ read_on: '2026-12-25' })] })], Date.parse('2026-12-24T23:59:59Z')), /acme\.may_not\[0\] has no day/);
    assert.doesNotThrow(() => checkTable([entry({ may_not: [lineOf({ read_on: '2026-12-24' })] })], Date.parse('2026-12-24T00:00:00Z')));
    assert.throws(() => checkTable([entry({ may_not: [lineOf({ says: ' ' })] })]), /says nothing/);
    assert.throws(() => checkTable([entry(), entry()]), /not a whole entry/, 'one entry per company id');
    assert.throws(() => checkTable([entry({ open_models: /^acme\/open/ })]), /not a whole entry/, 'an open model needs the service its terms hold on');
    assert.doesNotThrow(() => checkTable([entry({ pages: ['huggingface.co/Acme/'], age: lineOf({ source: 'https://huggingface.co/Acme/m/blob/main/LICENSE' }), may_not: [] })]));
    assert.throws(() => checkTable([entry({ pages: ['huggingface.co/Acme/'], may_not: [lineOf({ source: 'https://huggingface.co/Other/m' })] })]), /has no page/);
});

t.test('an unknown company, and a line nobody read, say "Not checked yet"', () => {
    assert.deepStrictEqual(rulesFor({ slug: 'unknown-lab/model-1', providers: ['someone'] }), {
        company: null, age: NC, places: NC, business: NC, may_not: [NC],
        key: { answer: 'ours', says: 'It runs here on OpenVibe\'s own key: you need no key of your own.' },
    });
    const mm = rulesFor({ slug: 'minimax/minimax-m2', providers: ['minimax'] });
    assert.strictEqual(mm.company, 'MiniMax');
    assert.deepStrictEqual(mm.age, NC, 'MiniMax\'s page was read, but no age was found on it');
    assert.deepStrictEqual(rulesFor({ slug: 'acme/x' }, [entry({ may_not: [] })]).may_not, [NC]);
});

t.test('a service\'s terms hold only where that company runs it; an open model follows its license', () => {
    assert.strictEqual(rulesFor({ slug: 'deepseek/deepseek-chat', providers: ['deepseek'] }).company, 'DeepSeek');
    const elsewhere = rulesFor({ slug: 'deepseek/deepseek-chat', providers: ['deepseek', 'deepinfra'] });
    assert.strictEqual(elsewhere.company, null, 'another company runs it under its license, which nobody read');
    assert.deepStrictEqual(elsewhere.age, NC);
    assert.strictEqual(rulesFor({ slug: 'deepseek/deepseek-chat', providers: [] }).company, null);
    assert.strictEqual(rulesFor({ slug: 'openai/gpt-oss-120b', open_weights: true, providers: ['groq'] }).company, null);
    assert.strictEqual(rulesFor({ slug: 'x-ai/grok-2', open_weights: true, providers: ['x'] }).company, null, 'a closed company\'s terms do not cover its open model');
    const llama = rulesFor({ slug: 'meta-llama/llama-3.3-70b-versatile', providers: ['groq'] });
    assert.strictEqual(llama.company, 'Meta');
    assert.strictEqual(llama.key.answer, 'open');
    assert.strictEqual(llama.may_not[0].source, 'https://www.llama.com/llama3_3/use-policy/');
    assert.strictEqual(rulesFor({ slug: 'meta-llama/llama-3.1-8b-instruct', providers: ['groq'] }).company, null, 'Llama 3.1\'s license was not read');
});

t.test('a closed company\'s open model run by another company is not under that company\'s service terms', () => {
    // Whisper's weights are open (MIT): Together or a GPU host running "openai/whisper-large-v3" is not OpenAI's API,
    // and model sync never marks such a row open_weights, so the slug alone must not bring OpenAI's terms.
    for (const providers of [['together'], ['openai', 'together'], []]) {
        const w = rulesFor({ slug: 'openai/whisper-large-v3', providers });
        assert.strictEqual(w.company, null, providers.join(','));
        assert.deepStrictEqual(w.age, NC);
        assert.deepStrictEqual(w.may_not, [NC]);
        assert.strictEqual(w.key.answer, 'open', `Whisper is an open model, not run on our key as OpenAI's service (${providers.join(',')})`);
    }
    const oss = rulesFor({ slug: 'openai/gpt-oss-120b', providers: ['cerebras'] });
    assert.strictEqual(oss.company, null);
    assert.strictEqual(oss.key.answer, 'open', 'gpt-oss with no open_weights mark is still an open model');
    assert.strictEqual(rulesFor({ slug: 'openai/gpt-4o', providers: ['openrouter'] }).key.answer, 'ours', 'a closed model stays on our key');
    assert.strictEqual(rulesFor({ slug: 'openai/gpt-oss-120b', open_weights: true, providers: ['gpu.runpod'] }).company, null);
    // On OpenAI's own API the same model is OpenAI's service, and its terms hold; a closed model holds wherever it is offered.
    assert.strictEqual(rulesFor({ slug: 'openai/whisper-1', providers: ['openai'] }).company, 'OpenAI');
    assert.strictEqual(rulesFor({ slug: 'openai/gpt-4o', providers: ['openrouter'] }).company, 'OpenAI');
});

t.test('boot', async () => {
    h = await boot({ env: { AI_STUB_FALLBACK: 'false', DEEPSEEK_KEY: 'test-deepseek-key', DEEPSEEK_API_KEY: 'test-deepseek-key', ACME_LAB_KEY: 'test-acme-key' } });
});

t.test('the models API gives each model its company\'s rules', async () => {
    await h.registry.upsertProvider({
        key: 'deepseek', display_name: 'DeepSeek', kind: 'openai', auth_mode: 'bearer', secret_ref: 'env:DEEPSEEK_KEY',
        base_url: 'https://api.deepseek.test', capabilities: ['chat'], provider_access: 'AUTHORIZED_WHOLESALE',
    });
    await h.registry.upsertModel({ provider_key: 'deepseek', model_key: 'deepseek-chat', type: 'chat', cost: { in_per_mtok: 0.28, out_per_mtok: 0.42 } });
    await h.registry.upsertProvider({
        key: 'acmelab', display_name: 'Acme Lab', kind: 'openai', auth_mode: 'bearer', secret_ref: 'env:ACME_LAB_KEY',
        base_url: 'https://api.acmelab.test', capabilities: ['chat'], provider_access: 'AUTHORIZED_WHOLESALE',
    });
    await h.registry.upsertModel({ provider_key: 'acmelab', model_key: 'acme-one', type: 'chat', cost: { in_per_mtok: 1, out_per_mtok: 2 } });
    // An open OpenAI model as model sync lists it from another company's /models (no open_weights mark).
    await h.registry.upsertModel({ provider_key: 'acmelab', model_key: 'openai/whisper-large-v3', type: 'stt', cost: { in_per_mtok: 1, out_per_mtok: 1 } });

    const ds = await request(h.base, 'GET', '/api/v1/exchange/models/deepseek/deepseek-chat');
    assert.strictEqual(ds.status, 200, ds.text);
    assert.strictEqual(ds.body.rules.company, 'DeepSeek');
    assert.deepStrictEqual(ds.body.rules.age, { says: 'Under 18 only with a legal guardian\'s consent.', source: 'https://cdn.deepseek.com/policies/en-US/deepseek-terms-of-use.html', read_on: '2026-12-24' });
    assert.deepStrictEqual(ds.body.rules.places, NC);

    const acme = await request(h.base, 'GET', '/api/v1/exchange/models/acmelab/acme-one');
    assert.strictEqual(acme.status, 200, acme.text);
    assert.strictEqual(acme.body.rules.company, null);
    assert.deepStrictEqual(acme.body.rules.may_not, [NC]);

    const whisper = await request(h.base, 'GET', '/api/v1/exchange/models/openai/whisper-large-v3');
    assert.strictEqual(whisper.status, 200, whisper.text);
    assert.strictEqual(whisper.body.rules.company, null, 'Acme Lab runs Whisper\'s open weights: OpenAI\'s API terms are not its rules');
    assert.deepStrictEqual(whisper.body.rules.places, NC);
    assert.deepStrictEqual(whisper.body.rules.may_not, [NC]);
    assert.strictEqual(whisper.body.rules.key.answer, 'open', 'Whisper\'s weights are open, even when model sync leaves open_weights unset');

    const list = await request(h.base, 'GET', '/api/v1/exchange/catalog');
    assert.strictEqual(list.status, 200, list.text);
    assert.ok(list.body.models.every((m) => m.rules && m.rules.key && Array.isArray(m.rules.may_not)), 'the list gives the same rules');
});

t.run();
