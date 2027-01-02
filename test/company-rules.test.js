'use strict';
// The company's rules on each model (server/company-rules.js), as the models API gives them: who may use it, what it may
// not be used for, and with whose key it runs here. Every line has the company's own page and the day it was read; a
// line without one is refused; a company nobody has read, or an open model run by another company, says "Not checked yet".
const assert = require('assert');
const { boot, request, suite, fixedClock } = require('./helpers');
const { rulesFor, checkTable, COMPANIES, NOT_CHECKED } = require('../server/company-rules');
const pool = require('../server/providers/pool-providers');
// Every offer of every model the catalog listed on 2026-12-24 (https://api.openvibe.exchange/api/v1/exchange/catalog).
const CALLABLE = require('./fixtures/exchange-catalog/callable-2026-12-24.json');

const t = suite('company-rules');
let h;
// The catalog is kept 30 seconds and served stale up to 300: the walk moves this clock past both, to read what it registered.
const clock = fixedClock(new Date().toISOString());
const NC = { says: NOT_CHECKED, source: null, read_on: null };
const entry = (over = {}) => ({
    id: 'acme', company: 'Acme', pages: ['acme.example'], match: /^acme\//,
    age: { says: '18 or older.', source: 'https://acme.example/terms', read_on: '2026-12-01' }, places: null, business: null,
    may_not: [{ says: 'No racing.', source: 'https://www.acme.example/use', read_on: '2026-12-01' }], ...over,
});
const lineOf = (over) => ({ says: 'No racing.', source: 'https://acme.example/use', read_on: '2026-12-01', ...over });

t.test('the ten companies are read, every line with its own page and day', () => {
    const names = new Set(COMPANIES.map((c) => c.company));
    for (const n of ['OpenAI', 'Anthropic', 'Google', 'DeepSeek', 'Mistral AI', 'Meta', 'Qwen', 'xAI', 'MiniMax', 'BAAI']) assert.ok(names.has(n), n);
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
    assert.deepStrictEqual(rulesFor({ slug: 'meta-llama/llama-3.1-8b-instant', providers: ['groq'] }).places, NC, 'this license has no checked place rule');
    assert.deepStrictEqual(rulesFor({ slug: 'acme/x' }, [entry({ may_not: [] })]).may_not, [NC]);
});

t.test('a service\'s terms hold only where that company runs it; an open model follows its license', () => {
    assert.strictEqual(rulesFor({ slug: 'deepseek/deepseek-chat', providers: ['deepseek'] }).company, 'DeepSeek');
    const elsewhere = rulesFor({ slug: 'deepseek/deepseek-chat', providers: ['deepseek', 'deepinfra'] });
    assert.strictEqual(elsewhere.company, null, 'another company runs it under its license, which nobody read');
    assert.deepStrictEqual(elsewhere.age, NC);
    assert.strictEqual(rulesFor({ slug: 'deepseek/deepseek-chat', providers: [] }).company, null);
    assert.strictEqual(rulesFor({ slug: 'x-ai/grok-2', open_weights: true, providers: ['x'] }).company, null, 'a closed company\'s terms do not cover its open model');
    const llama = rulesFor({ slug: 'meta-llama/llama-3.3-70b-versatile', providers: ['groq'] });
    assert.strictEqual(llama.company, 'Meta');
    assert.strictEqual(llama.key.answer, 'open');
    assert.strictEqual(llama.may_not[0].source, 'https://www.llama.com/llama3_3/use-policy/');
    assert.strictEqual(rulesFor({ slug: 'meta-llama/llama-3.10-x', providers: ['groq'] }).company, null, 'a Llama version nobody read');
});

t.test('Whisper weights follow the MIT license rather than OpenAI\'s hosted service terms', () => {
    // Whisper's weights are open (MIT): Together or a GPU host running "openai/whisper-large-v3" is not OpenAI's API,
    // and model sync never marks such a row open_weights, so the slug alone must not bring OpenAI's terms.
    for (const providers of [['together'], ['openai', 'together'], []]) {
        const w = rulesFor({ slug: 'openai/whisper-large-v3', providers });
        assert.strictEqual(w.company, 'OpenAI', providers.join(','));
        assert.deepStrictEqual(w.age, { says: 'Its license (MIT) sets no age.', source: 'https://github.com/openai/whisper/blob/main/LICENSE', read_on: '2027-01-02' });
        assert.strictEqual(w.may_not[0].source, 'https://github.com/openai/whisper/blob/main/model-card.md');
        assert.strictEqual(w.key.answer, 'open', `Whisper is an open model, not run on our key as OpenAI's service (${providers.join(',')})`);
    }
    assert.strictEqual(rulesFor({ slug: 'openai/gpt-4o', providers: ['openrouter'] }).key.answer, 'ours', 'a closed model stays on our key');
    // On OpenAI's own API the same model is OpenAI's service, and its terms hold; a closed model holds wherever it is offered.
    assert.strictEqual(rulesFor({ slug: 'openai/whisper-1', providers: ['openai'] }).company, 'OpenAI');
    assert.strictEqual(rulesFor({ slug: 'openai/gpt-4o', providers: ['openrouter'] }).company, 'OpenAI');
});

t.test('gpt-oss and Llama 3.1 and 3.2 follow their own licenses, whoever runs them', () => {
    const GPT_OSS = 'https://huggingface.co/openai/gpt-oss-120b/blob/main/';
    for (const [slug, providers] of [['openai/gpt-oss-120b', ['cerebras']], ['openai/gpt-oss-20b', ['groq', 'together']], ['openai/gpt-oss-120b', ['gpu.runpod']]]) {
        const oss = rulesFor({ slug, providers });
        assert.strictEqual(oss.company, 'OpenAI', slug);
        assert.deepStrictEqual(oss.places, { says: 'Its license (Apache 2.0) sets no place.', source: `${GPT_OSS}LICENSE`, read_on: '2026-12-24' });
        assert.deepStrictEqual(oss.may_not, [{ says: 'Its usage policy asks only that you follow the law; keep its license notice.', source: `${GPT_OSS}USAGE_POLICY`, read_on: '2026-12-24' }]);
        assert.deepStrictEqual(oss.age, { says: 'Its license (Apache 2.0) sets no age.', source: `${GPT_OSS}LICENSE`, read_on: '2026-12-24' }, 'no age is an answer');
        assert.strictEqual(oss.key.answer, 'open', 'gpt-oss with no open_weights mark is still an open model');
        assert.ok(!oss.may_not.some((l) => /political|gambling/.test(l.says)), 'OpenAI\'s API usage policy is not gpt-oss\'s');
    }
    // Groq, Cerebras and Together name the same Llama three ways; each is Meta's license for that version.
    for (const slug of ['meta-llama/llama-3.1-8b-instant', 'meta-llama/llama3.1-8b', 'meta-llama/meta-llama-3.1-70b-instruct-turbo', 'meta/llama-3.1-405b-instruct']) {
        const l = rulesFor({ slug, providers: ['groq'] });
        assert.strictEqual(l.company, 'Meta', slug);
        assert.strictEqual(l.age.source, 'https://www.llama.com/llama3_1/license/', slug);
        assert.match(l.business.says, /700 million/);
        assert.deepStrictEqual(l.may_not, [{ says: 'Not for military, warfare, nuclear or spying uses.', source: 'https://www.llama.com/llama3_1/use-policy/', read_on: '2026-12-24' }]);
        assert.deepStrictEqual(l.places, NC, 'Llama 3.1\'s license names no place');
        assert.strictEqual(l.key.answer, 'open');
    }
    const vision = rulesFor({ slug: 'meta-llama/llama-3.2-11b-vision-instruct', providers: ['together'] });
    assert.strictEqual(vision.company, 'Meta');
    assert.strictEqual(vision.age.source, 'https://www.llama.com/llama3_2/license/');
    assert.deepStrictEqual(vision.places, { says: 'Its picture-reading models are not licensed to people or companies based in the EU (people using a product built on them may).', source: 'https://www.llama.com/llama3_2/use-policy/', read_on: '2026-12-24' });
    assert.strictEqual(rulesFor({ slug: 'meta-llama/llama3.3-70b', providers: ['cerebras'] }).age.source, 'https://www.llama.com/llama3_3/license/');
    assert.strictEqual(rulesFor({ slug: 'meta-llama/llama-3.3-70b-versatile', providers: ['groq'] }).places.says, NOT_CHECKED);
});

t.test('Gemma 4, Muse, Whisper, CLIP and BGE follow their own makers\' pages; DeepSeek says where', () => {
    for (const slug of ['google/gemma-4-26b-a4b-it', 'google/gemma-4-31b-it']) {
        const g = rulesFor({ slug, providers: ['gemini'] });
        assert.strictEqual(g.company, 'Google', slug);
        assert.deepStrictEqual(g.age, { says: 'Its license (Apache 2.0) sets no age.', source: 'https://gemma.ai/resources/apache-2/', read_on: '2026-12-24' });
        assert.ok(g.may_not.every((l) => l.source === 'https://gemma.ai/resources/terms/'), 'Gemma 4\'s license, not the Gemini API terms');
        assert.ok(!g.may_not.some((l) => /compete with Gemini|clinical/.test(l.says)), slug);
        assert.strictEqual(g.key.answer, 'open');
    }
    assert.strictEqual(rulesFor({ slug: 'google/gemma-40-x', providers: ['gemini'] }).company, null, 'Gemma 40 is not Gemma 4');
    assert.strictEqual(rulesFor({ slug: 'google/gemini-2.5-flash', providers: ['gemini'] }).age.source, 'https://ai.google.dev/gemini-api/terms');
    for (const slug of ['meta/muse-ember-1.0', 'meta/muse-spark-1.3']) {
        const m = rulesFor({ slug, providers: ['meta'] });
        assert.strictEqual(m.company, 'Meta', slug);
        assert.match(m.age.says, /^18 or older/);
        assert.strictEqual(m.places.source, 'https://dev.meta.ai/legal/geographic-use-policy');
        assert.ok(m.may_not.some((l) => /model aggregator/.test(l.says) && l.source === 'https://dev.meta.ai/legal/terms-of-service'), 'its no-resale line');
        assert.strictEqual(m.key.answer, 'ours');
    }
    for (const [slug, company, page] of [['whisper/whisper.cpp', 'OpenAI', 'https://github.com/openai/whisper/blob/main/LICENSE'],
        ['clip/clip-vit-b-32', 'OpenAI', 'https://github.com/openai/CLIP/blob/main/LICENSE'], ['local/bge-small-en-v1.5', 'BAAI', 'https://huggingface.co/BAAI/bge-small-en-v1.5']]) {
        const own = rulesFor({ slug, providers: [slug.split('/')[0]], own: true });
        assert.strictEqual(own.company, company, slug);
        assert.deepStrictEqual(own.places, { says: 'Its license (MIT) sets no place.', source: page, read_on: '2026-12-24' });
        assert.deepStrictEqual(own.key, { answer: 'open', says: 'An open model, run on machines OpenVibe runs: no key is needed, yours or anyone\'s.' });
    }
    const ds = rulesFor({ slug: 'deepseek/deepseek-flash', providers: ['deepseek'] });
    assert.strictEqual(ds.places.source, 'https://cdn.deepseek.com/policies/en-US/deepseek-open-platform-terms-of-service.html');
    assert.match(ds.places.says, /sanctions/);
});

t.test('boot', async () => {
    h = await boot({ env: { AI_STUB_FALLBACK: 'false', DEEPSEEK_KEY: 'test-deepseek-key', DEEPSEEK_API_KEY: 'test-deepseek-key', ACME_LAB_KEY: 'test-acme-key', EVERY_MODEL_KEY: 'test-every-key' }, clock });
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
    await h.registry.upsertModel({ provider_key: 'acmelab', model_key: 'openai/gpt-oss-120b', type: 'chat', cost: { in_per_mtok: 0.15, out_per_mtok: 0.6 } });

    const ds = await request(h.base, 'GET', '/api/v1/exchange/models/deepseek/deepseek-chat');
    assert.strictEqual(ds.status, 200, ds.text);
    assert.strictEqual(ds.body.rules.company, 'DeepSeek');
    assert.deepStrictEqual(ds.body.rules.age, { says: 'Under 18 only with a legal guardian\'s consent.', source: 'https://cdn.deepseek.com/policies/en-US/deepseek-terms-of-use.html', read_on: '2026-12-24' });
    assert.strictEqual(ds.body.rules.places.source, 'https://cdn.deepseek.com/policies/en-US/deepseek-open-platform-terms-of-service.html');

    const acme = await request(h.base, 'GET', '/api/v1/exchange/models/acmelab/acme-one');
    assert.strictEqual(acme.status, 200, acme.text);
    assert.strictEqual(acme.body.rules.company, null);
    assert.deepStrictEqual(acme.body.rules.may_not, [NC]);

    const whisper = await request(h.base, 'GET', '/api/v1/exchange/models/openai/whisper-large-v3');
    assert.strictEqual(whisper.status, 200, whisper.text);
    assert.strictEqual(whisper.body.rules.company, 'OpenAI', 'Acme Lab runs Whisper\'s open weights: their MIT license is its rule');
    assert.deepStrictEqual(whisper.body.rules.places, { says: 'Its license (MIT) sets no place.', source: 'https://github.com/openai/whisper/blob/main/LICENSE', read_on: '2027-01-02' });
    assert.strictEqual(whisper.body.rules.may_not[0].source, 'https://github.com/openai/whisper/blob/main/model-card.md');
    assert.strictEqual(whisper.body.rules.key.answer, 'open', 'Whisper\'s weights are open, even when model sync leaves open_weights unset');

    // gpt-oss as model sync lists it from another company: its own license, through the models API.
    const oss = await request(h.base, 'GET', '/api/v1/exchange/models/openai/gpt-oss-120b');
    assert.strictEqual(oss.status, 200, oss.text);
    assert.strictEqual(oss.body.rules.company, 'OpenAI');
    assert.strictEqual(oss.body.rules.places.source, 'https://huggingface.co/openai/gpt-oss-120b/blob/main/LICENSE');
    assert.strictEqual(oss.body.rules.key.answer, 'open');

    const list = await request(h.base, 'GET', '/api/v1/exchange/catalog');
    assert.strictEqual(list.status, 200, list.text);
    assert.ok(list.body.models.every((m) => m.rules && m.rules.key && Array.isArray(m.rules.may_not)), 'the list gives the same rules');
});

t.test('every model the catalog lists carries its company and a page and day on every line', async () => {
    // The providers of the 12-24 catalog, as it named them, and every model the seed gives them (a model added there is
    // walked with today's); whisper.cpp, CLIP and the local server run on our own machines, with no key.
    const access = new Map(CALLABLE.offers.map((o) => [o.provider, o.access]));
    for (const [key, a] of access) {
        const own = a === 'OWN_DEPLOYMENT';
        await h.registry.upsertProvider({
            key, display_name: key, kind: { whisper: 'whisper', clip: 'machine-embed' }[key] || 'openai', status: 'active',
            auth_mode: own ? 'none' : 'bearer', secret_ref: own ? null : 'env:EVERY_MODEL_KEY', base_url: own ? null : `https://api.${key}.test`,
            capabilities: ['chat'], provider_access: a,
        });
        for (const m of (pool.byKey.get(key) || {}).models || []) {
            await h.registry.upsertModel({ provider_key: key, model_key: m.model_key, type: m.type || 'chat', cost: { in_per_mtok: 1, out_per_mtok: 1 } });
        }
    }
    for (const o of CALLABLE.offers) await h.registry.upsertModel({ provider_key: o.provider, model_key: o.model, type: o.type, cost: { in_per_mtok: 1, out_per_mtok: 1 } });

    clock.advance(301_000);
    const list = await request(h.base, 'GET', '/api/v1/exchange/catalog');
    assert.strictEqual(list.status, 200, list.text);
    const ours = list.body.models.filter((m) => m.offers.some((o) => access.has(o.provider)));
    for (const slug of new Set(CALLABLE.offers.map((o) => o.slug))) assert.ok(ours.some((m) => m.slug === slug), `the catalog lists ${slug}`);
    const gaps = [];
    for (const m of ours) {
        if (!m.rules.company) gaps.push(`${m.slug}: no company`);
        const lines = [['age', m.rules.age], ['places', m.rules.places], ['business', m.rules.business], ...m.rules.may_not.map((l, i) => [`may_not[${i}]`, l])];
        for (const [field, l] of lines) if (!l.source || !l.read_on || l.says === NOT_CHECKED) gaps.push(`${m.slug}: ${field} has no page`);
    }
    assert.deepStrictEqual(gaps, [], 'every callable model has its rules');
    const bySlug = new Map(ours.map((m) => [m.slug, m]));
    for (const slug of ['whisper/whisper.cpp', 'clip/clip-vit-b-32', 'local/bge-small-en-v1.5']) {
        assert.match(bySlug.get(slug).rules.key.says, /machines OpenVibe runs/, `${slug} runs on our machines, on no one's key`);
    }
    assert.match(bySlug.get('google/gemma-4-31b-it').rules.key.says, /a provider runs it on OpenVibe's own key/);
    assert.strictEqual(bySlug.get('meta/muse-spark-1.3').rules.key.answer, 'ours');
});

t.run();
