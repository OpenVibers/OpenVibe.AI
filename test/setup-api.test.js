'use strict';
/**
 * The guided setup API (OpenVibe.Network /admin/ai/setup): every step has a state, a price and a key
 * page; a key is written sealed and never echoed; a test call goes through the route's own placement;
 * route choices and monthly caps are stored; the recommended set fills the routes.
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, request, token, seamServer, suite } = require('./helpers');

const t = suite('setup-api');
const owner = token('network', ['ai.provider.manage']);
const reader = token('network', ['ai.usage.read']);
const keys = { OV_CONFIG_KEKS: `test:${crypto.randomBytes(32).toString('base64')}`, OV_CONFIG_KEK_CURRENT: 'test', AI_USER_MODULES: 'off',
    OV_SETUP_DEEPSEEK_KEY: 'setup-deepseek-key-0001', OV_SETUP_OPENAI_KEY: 'setup-openai-key-0002' };
const KEY = 'setup-test-key-abcd1234';

let h;
let seam;

t.test('the page state: eight steps, owner only, key pages and spend', async () => {
    seam = await seamServer((body) => ({
        choices: [{ index: 0, message: { role: 'assistant', content: `(test) ${body.messages[body.messages.length - 1].content}` }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 }, model: body.model,
    }));
    h = await boot({ env: keys });
    let r = await request(h.base, 'GET', '/api/v1/setup', { tok: owner });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.body.steps.length, 9, 'one step per job (Decisions since 11-12)');
    assert.strictEqual(r.body.summary.total, 9);
    assert.strictEqual(r.body.steps.find((s) => s.id === 'chat').state, 'not_set', 'no chat key yet');
    assert.strictEqual(r.body.steps.find((s) => s.id === 'stt').state, 'ready', 'whisper.cpp on this host needs no key');
    assert.ok(r.body.steps.every((s) => s.key_page || s.id === 'stt' || s.id === 'embedding' || s.id === 'search'), 'a key page for every paid step');
    assert.ok(r.body.steps.find((s) => s.id === 'chat').recommended.price.text.includes('per 1M tokens'), 'price in plain numbers');
    // Web search (the owner, 2026-11-15: "missing configuration for our tons of providers"; OpenVibe Search said "Key needed").
    const search = r.body.steps.find((s) => s.id === 'search');
    assert.strictEqual(search.recommended.configured, true, 'OpenVibe Search needs no key, so it never reads Key needed');
    const engines = search.alternatives.map((o) => o.provider);
    const wanted = ['deepseek', 'brave', 'exa', 'tavily', 'serper', 'serpapi', 'jina', 'perplexity', 'kagi', 'mojeek', 'parallel', 'you', 'dataforseo', 'searxng'];
    assert.deepStrictEqual(wanted.filter((id) => !engines.includes(id)), [], 'every web engine Search can call is offered');
    assert.strictEqual(search.alternatives.find((o) => o.provider === 'searxng').configured, false, 'SearXNG waits for its address');
    assert.strictEqual(search.alternatives.find((o) => o.provider === 'exa').price.text, '$7 per 1,000 searches', 'priced from the rate card');
    assert.strictEqual(r.body.defaults.length, 9, 'one defaults row per kind');
    r = await request(h.base, 'GET', '/api/v1/setup', { tok: reader });
    assert.strictEqual(r.status, 200, 'a usage reader may read the page');
    const denied = await request(h.base, 'PUT', '/api/v1/setup/caps/chat', { tok: reader, body: { cap_usd: 1 } });
    assert.strictEqual(denied.status, 403, 'a write needs provider.manage');
});

t.test('a provider key is sealed, never echoed, and the provider turns on', async () => {
    await h.registry.upsertProvider({
        key: 'setup-test', display_name: 'Setup Test', kind: 'openai', status: 'disabled', base_url: seam.url,
        auth_mode: 'bearer', secret_ref: 'vault:setup-test', default_model: 'setup-model', capabilities: ['chat', 'generate'],
    }, { actor: 'test' });
    await h.registry.upsertModel({
        provider_key: 'setup-test', model_key: 'setup-model', display_name: 'Setup Model', type: 'chat', status: 'active',
        cost: { in_per_mtok: 0.2, out_per_mtok: 0.4 }, supports: { json: true, tools: true, streaming: true },
    }, { actor: 'test' });
    const r = await request(h.base, 'PUT', '/api/v1/setup/providers/setup-test/key', { tok: owner, body: { key: KEY } });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.body.hint.last4, '1234', 'the answer shows the last four');
    assert.ok(!JSON.stringify(r.body).includes(KEY), 'the key itself is never returned');
    const provider = await h.registry.getProvider('setup-test');
    assert.strictEqual(provider.status, 'active', 'the provider is on once its key works');
    const state = await request(h.base, 'GET', '/api/v1/setup', { tok: owner });
    assert.strictEqual(state.body.steps.find((s) => s.id === 'chat').state, 'ready', 'the route now has a configured offer');
});

t.test('a test call goes through the route placement and answers with its cost', async () => {
    const r = await request(h.base, 'POST', '/api/v1/setup/test/chat', { tok: owner, body: { provider: 'setup-test', model: 'setup-model' } });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.body.provider, 'setup-test');
    assert.strictEqual(r.body.model, 'setup-model');
    assert.match(r.body.answer.text, /setup is ready/i, 'the provider\'s answer is shown');
    assert.ok(r.body.cost_usd >= 0, 'the cost is shown');
    assert.strictEqual(seam.last.model, 'setup-model', 'the routed model reached the provider');
    assert.ok(seam.last.messages, 'the request was a real chat call');
});

t.test('a route write pins the model the defaults table shows', async () => {
    const r = await request(h.base, 'PUT', '/api/v1/setup/routes/chat', { tok: owner, body: { provider: 'setup-test', model: 'setup-model' } });
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual(r.body.current, { provider: 'setup-test', model: 'setup-model' });
    const route = await h.registry.getRoute('default.chat');
    assert.strictEqual(route.constraints.model, 'setup-model', 'the route carries the choice');
    assert.strictEqual(route.constraints.authority, 'setup-test:setup-model');
    const state = await request(h.base, 'GET', '/api/v1/setup', { tok: owner });
    assert.deepStrictEqual(state.body.steps.find((s) => s.id === 'chat').current, { provider: 'setup-test', model: 'setup-model' });
    assert.strictEqual(state.body.defaults.find((d) => d.id === 'chat').current.model, 'setup-model');
});

t.test('the monthly cap is stored per kind and follows the step', async () => {
    const r = await request(h.base, 'PUT', '/api/v1/setup/caps/chat', { tok: owner, body: { cap_usd: 12.5 } });
    assert.strictEqual(r.status, 200, r.text);
    const state = await request(h.base, 'GET', '/api/v1/setup', { tok: owner });
    assert.strictEqual(state.body.steps.find((s) => s.id === 'chat').cap_usd, 12.5);
    assert.strictEqual(state.body.defaults.find((d) => d.id === 'chat').cap_usd, 12.5);
    const bad = await request(h.base, 'PUT', '/api/v1/setup/caps/chat', { tok: owner, body: { cap_usd: -1 } });
    assert.strictEqual(bad.status, 422, 'a negative cap is refused');
});

t.test('a cap refuses the next run of that kind before it spends', async () => {
    const runner = token('network', ['ai.run.create']);
    const first = await request(h.base, 'POST', '/api/v1/runs?wait=15000', { tok: runner, body: { workflow: 'ai.generate', input: { prompt: 'cap test one' } } });
    assert.ok([200, 201].includes(first.status), first.text);
    await h.db.prepare('UPDATE runs SET cost_usd = 1 WHERE id = ?').run(first.body.run.id);
    await request(h.base, 'PUT', '/api/v1/setup/caps/chat', { tok: owner, body: { cap_usd: 0.5 } });
    const second = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: runner, body: { workflow: 'ai.generate', input: { prompt: 'cap test two' } } });
    assert.strictEqual(second.status, 429, second.text);
    assert.strictEqual(second.body.code, 'cap.reached');
    assert.ok(second.headers.get('retry-after'), 'the refusal says when the cap resets');
    await request(h.base, 'PUT', '/api/v1/setup/caps/chat', { tok: owner, body: { cap_usd: 0 } });
});

t.test('a kind\'s cap counts every route of that kind together (default.json and background.vision are both Vision)', async () => {
    const runner = token('network', ['ai.run.create']);
    const a = await request(h.base, 'POST', '/api/v1/runs?wait=15000', { tok: runner, body: { workflow: 'ai.generate', input: { prompt: 'vision cap one' } } });
    const b = await request(h.base, 'POST', '/api/v1/runs?wait=15000', { tok: runner, body: { workflow: 'ai.generate', input: { prompt: 'vision cap two' } } });
    assert.ok([200, 201].includes(a.status) && [200, 201].includes(b.status), a.text + b.text);
    await h.db.prepare("UPDATE runs SET route_key = 'default.json', cost_usd = 15, status = 'succeeded' WHERE id = ?").run(a.body.run.id);
    await h.db.prepare("UPDATE runs SET route_key = 'background.vision', cost_usd = 6, status = 'succeeded' WHERE id = ?").run(b.body.run.id);
    const set = await request(h.base, 'PUT', '/api/v1/setup/caps/vision', { tok: owner, body: { cap_usd: 20 } });
    assert.strictEqual(set.status, 200, set.text);
    try {
        const state = await request(h.base, 'GET', '/api/v1/setup', { tok: owner });
        assert.strictEqual(state.body.steps.find((s) => s.id === 'vision').month_usd, 21, 'the Setup page shows the spend the cap counts');
        const onJson = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: runner, body: { workflow: 'ai.classify', input: { text: 'a cat', labels: ['cat', 'dog'] } } });
        assert.strictEqual(onJson.status, 429, onJson.text);
        assert.strictEqual(onJson.body.code, 'cap.reached');
        assert.match(onJson.body.message || onJson.text, /\$21\.00 this month/, 'the refusal names the whole kind\'s spend');
        const onBackground = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: token('live', ['ai.run.create']), body: { workflow: 'live.paste.describe_image', input: { title: 'a cat', image: { data_url: 'data:image/png;base64,iVBORw0KGgo=' } } } });
        assert.strictEqual(onBackground.status, 429, onBackground.text);
        assert.strictEqual(onBackground.body.code, 'cap.reached');
        const chat = await request(h.base, 'POST', '/api/v1/runs?wait=15000', { tok: runner, body: { workflow: 'ai.generate', input: { prompt: 'chat is its own kind' } } });
        assert.ok([200, 201].includes(chat.status), 'a Vision cap never refuses a Chat run: ' + chat.text);
    } finally {
        await request(h.base, 'PUT', '/api/v1/setup/caps/vision', { tok: owner, body: { cap_usd: 0 } });
    }
});

t.test('a cap that cannot be read refuses the run, never "no cap"', async () => {
    const caps = require('../server/setup/caps');
    const down = { prepare: () => ({ get: () => Promise.reject(new Error('database down')) }) };
    await assert.rejects(caps.check({ db: down, routeKey: 'background.vision' }), /database down/);
});

t.test('the recommended set fills every route whose provider works, including the image route it creates', async () => {
    // DeepSeek and OpenAI get keys; Gemini (Vision) and Google speech have none, so their routes are kept (plan new 305).
    await h.registry.upsertProvider({ key: 'deepseek', status: 'active', auth_mode: 'bearer', secret_ref: 'env:OV_SETUP_DEEPSEEK_KEY' }, { actor: 'test' });
    await h.registry.upsertProvider({ key: 'openai', status: 'active', auth_mode: 'bearer', secret_ref: 'env:OV_SETUP_OPENAI_KEY' }, { actor: 'test' });
    const r = await request(h.base, 'POST', '/api/v1/setup/recommended', { tok: owner });
    assert.strictEqual(r.status, 200, r.text);
    const ok = r.body.applied.filter((x) => x.ok).map((x) => x.step).sort();
    assert.deepStrictEqual(ok, ['chat', 'code', 'decide', 'embedding', 'image', 'stt'], 'the steps with a working provider: ' + JSON.stringify(r.body.applied));
    assert.ok(r.body.applied.filter((x) => !x.ok).every((x) => x.kept && x.reason && x.error), 'a kept route says why');
    const decideRoute = await h.registry.getRoute('decide.fallback');
    assert.strictEqual(decideRoute.constraints.model, 'deepseek-flash', 'the Decisions fallback route gets a chat model, never gemini-decision-1');
    const image = await h.registry.getRoute('default.image');
    assert.ok(image, 'the image route exists after the set');
    assert.strictEqual(image.constraints.model, 'gpt-image-1');
    const chat = await h.registry.getRoute('default.chat');
    assert.strictEqual(chat.constraints.model, 'deepseek-flash', 'the recommended chat model');
    const model = await h.registry.getModel('deepseek', 'deepseek-flash');
    assert.ok(model && model.status === 'active', 'the model is registered so the route can serve it');
});

t.test('a refused key is scrubbed from the test answer', async () => {
    const badKey = 'setup-bad-key-9876';
    await h.registry.upsertProvider({
        key: 'setup-bad', display_name: 'Setup Bad', kind: 'openai', status: 'disabled', base_url: seam.url,
        auth_mode: 'bearer', secret_ref: 'vault:setup-bad', default_model: 'bad-model', capabilities: ['chat'],
    }, { actor: 'test' });
    await h.registry.upsertModel({ provider_key: 'setup-bad', model_key: 'bad-model', type: 'chat', status: 'active' }, { actor: 'test' });
    const put = await request(h.base, 'PUT', '/api/v1/setup/providers/setup-bad/key', { tok: owner, body: { key: badKey } });
    assert.strictEqual(put.status, 200, put.text);
    const original = seam.handler;
    seam.handler = () => ({ status: 401, body: { error: { message: `invalid key ${badKey}` } } });
    try {
        const r = await request(h.base, 'POST', '/api/v1/setup/test/chat', { tok: owner, body: { provider: 'setup-bad', model: 'bad-model' } });
        assert.ok(r.status >= 400, 'the refused test is an error: '+r.status+' '+r.text);
        assert.ok(!r.text.includes(badKey), 'the provider error never carries the key back');
    } finally { seam.handler = original; }
});

t.test('free use: the pictures each person may make a day, read and set (plan §AD.9 step 4)', async () => {
    let r = await request(h.base, 'GET', '/api/v1/setup', { tok: owner });
    assert.deepStrictEqual(r.body.free, { pictures_per_day: 24, pictures_set: true, pictures_default: 24 }, 'the seeded picture setting: 24 a day');
    r = await request(h.base, 'PUT', '/api/v1/setup/free/pictures', { tok: reader, body: { per_day: 5 } });
    assert.strictEqual(r.status, 403, 'a write needs provider.manage');
    r = await request(h.base, 'PUT', '/api/v1/setup/free/pictures', { tok: owner, body: { per_day: 2.5 } });
    assert.strictEqual(r.status, 422, 'a whole number');
    r = await request(h.base, 'PUT', '/api/v1/setup/free/pictures', { tok: owner, body: { per_day: 5 } });
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual(r.body.free, { pictures_per_day: 5, pictures_set: true, pictures_default: 24 });
    const kept = (await h.choices.defaults())['image.picture'];
    assert.strictEqual(kept.daily_cap, 5, 'stored as the picture task\'s daily cap');
    assert.ok(Array.isArray(kept.search_engines) && kept.search_engines.length, 'the rest of the picture setting is kept');
    r = await request(h.base, 'PUT', '/api/v1/setup/free/pictures', { tok: owner, body: { per_day: null } });
    assert.deepStrictEqual(r.body.free, { pictures_per_day: 24, pictures_set: false, pictures_default: 24 }, 'null goes back to the default');
});

t.test('no key is required for the keyless steps', async () => {
    const whisper = await h.registry.getProvider('whisper');
    const r = await request(h.base, 'PUT', '/api/v1/setup/providers/whisper/key', { tok: owner, body: { key: 'anything-at-all' } });
    assert.strictEqual(r.status, 422, 'whisper.cpp takes no key');
    assert.ok(whisper.auth_mode === 'none');
});

t.test('free AI by rank: shown, set by the owner, applied live, cleared back (2026-11-16)', async () => {
    let r = await request(h.base, 'GET', '/api/v1/setup', { tok: owner });
    const ranks = Object.fromEntries(r.body.allowances.ranks.map((x) => [x.rank, x]));
    assert.deepStrictEqual(Object.keys(ranks), ['owner', 'admin', 'global_mod', 'streamer', 'user']);
    assert.strictEqual(ranks.owner.factor, 'unlimited', 'the owner has no daily cap by default');
    assert.strictEqual(ranks.owner.tokens_per_day, null);
    assert.strictEqual(ranks.user.tokens_per_day, r.body.allowances.daily_tokens, 'everyone else: the allowance itself');
    assert.strictEqual(ranks.streamer.set, false);

    r = await request(h.base, 'PUT', '/api/v1/setup/allowances', { tok: owner, body: { streamer: 3.5, admin: 'unlimited' } });
    assert.strictEqual(r.status, 200, r.text);
    const now = Object.fromEntries(r.body.allowances.ranks.map((x) => [x.rank, x]));
    assert.deepStrictEqual([now.streamer.factor, now.streamer.set, now.streamer.tokens_per_day], [3.5, true, Math.floor(r.body.allowances.daily_tokens * 3.5)]);
    assert.strictEqual(h.config.abuse.rankFactorsSet.streamer, 3.5, 'applied to the live checks at once');

    assert.strictEqual((await request(h.base, 'PUT', '/api/v1/setup/allowances', { tok: owner, body: { user: -1 } })).status, 422);
    assert.strictEqual((await request(h.base, 'PUT', '/api/v1/setup/allowances', { tok: owner, body: { user: 'lots' } })).status, 422);
    assert.strictEqual((await request(h.base, 'PUT', '/api/v1/setup/allowances', { tok: reader, body: { user: 2 } })).status, 403, 'owner only');

    r = await request(h.base, 'PUT', '/api/v1/setup/allowances', { tok: owner, body: { streamer: null } });
    assert.strictEqual(Object.fromEntries(r.body.allowances.ranks.map((x) => [x.rank, x])).streamer.factor, 2, 'cleared back to its default');
});

t.run();
