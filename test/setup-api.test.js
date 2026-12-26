'use strict';
/**
 * The guided setup API (OpenVibe.Network /admin/ai/setup): every step has a state, a price and a key
 * page; a key is written sealed and never echoed; a test call goes through the route's own placement;
 * route choices and monthly caps are stored; the recommended set fills the routes. A provider test names the saved
 * revision it tested and refuses a saved key that does not open rather than test the settings file's key (plan 35).
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, request, token, seamServer, suite } = require('./helpers');
const { providerSecret } = require('../server/util');

const t = suite('setup-api');
const owner = token('network', ['ai.provider.manage']);
const reader = token('network', ['ai.usage.read']);
const keys = { OV_CONFIG_KEKS: `test:${crypto.randomBytes(32).toString('base64')}`, OV_CONFIG_KEK_CURRENT: 'test', AI_USER_MODULES: 'off',
    OV_SETUP_DEEPSEEK_KEY: 'setup-deepseek-key-0001', OV_SETUP_OPENAI_KEY: 'setup-openai-key-0002' };
const KEY = 'setup-test-key-abcd1234';

let h;
let seam;
// The search engines' answers (no test reaches the internet): what a test sets, else nothing answers.
let searchAnswer = null;
const searchCalls = [];
async function searchFetch(url, init = {}) {
    searchCalls.push({ url: String(url), headers: init.headers || {} });
    if (!searchAnswer) throw new Error('no search engine answers in this test');
    return searchAnswer(String(url), init);
}

t.test('the page state: eight steps, owner only, key pages and spend', async () => {
    seam = await seamServer((body) => ({
        choices: [{ index: 0, message: { role: 'assistant', content: `(test) ${body.messages[body.messages.length - 1].content}` }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 }, model: body.model,
    }));
    h = await boot({ env: keys, searchFetch });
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

t.test('a provider test names the saved revision it tested, and never lets the settings file key stand in for a saved key that does not open (plan 35)', async () => {
    const FILE_KEY = 'made-up-file-key-FROM-THE-SETTINGS-FILE-77aa';
    const GOOD_KEY = 'made-up-good-key-SAVED-IN-SETUP-5b31';
    const BAD_KEY = 'made-up-bad-key-SAVED-IN-SETUP-c0d9';
    const saved = await seamServer((body, req) => {
        const auth = String(req.headers.authorization || '');
        if (auth !== `Bearer ${FILE_KEY}` && auth !== `Bearer ${GOOD_KEY}`) return { status: 401, body: { error: { message: 'Incorrect API key provided' } } };
        return { choices: [{ index: 0, message: { role: 'assistant', content: 'The AI setup is ready.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 9, completion_tokens: 6, total_tokens: 15 }, model: body.model };
    });
    const auths = [];
    const handler = saved.handler;
    saved.handler = (body, req) => { auths.push(String(req.headers.authorization || '')); return handler(body, req); };
    h.env.SETUP_SAVED_KEY = FILE_KEY;
    // Read the store each time: adding a provider's fields rebuilds it.
    const revision = () => h.settings.providerKeys.store.revision();
    const test = () => request(h.base, 'POST', '/api/v1/setup/providers/setup-saved/test', { tok: owner });
    try {
        await h.registry.upsertProvider({
            key: 'setup-saved', display_name: 'Setup Saved', kind: 'openai', status: 'active', base_url: saved.url,
            auth_mode: 'bearer', secret_ref: 'env:SETUP_SAVED_KEY', default_model: 'saved-model', capabilities: ['chat'],
        }, { actor: 'test' });
        await h.registry.upsertModel({ provider_key: 'setup-saved', model_key: 'saved-model', type: 'chat', status: 'active' }, { actor: 'test' });

        // The settings file's key alone: tested, and named as no saved revision.
        let r = await test();
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual([r.body.tested, r.body.authorization, r.body.setup.current], [{ source: 'env', revision: null }, 'accepted', { revision: null, value: 'not_saved' }], r.text);

        // A good key saved in Setup: that value is sent, and its revision is the one named.
        assert.strictEqual((await request(h.base, 'PUT', '/api/v1/setup/providers/setup-saved/key', { tok: owner, body: { key: GOOD_KEY } })).status, 200);
        const goodAt = revision();
        r = await test();
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual([r.body.tested, r.body.authorization, r.body.setup.current], [{ source: 'vault', revision: goodAt }, 'accepted', { revision: goodAt, value: 'in_use' }], `good at ${goodAt}: ${r.text}`);
        assert.strictEqual(auths[auths.length - 1], `Bearer ${GOOD_KEY}`, 'the saved key reached the provider');

        // A bad key saved in Setup: refused, tied to its own revision.
        assert.strictEqual((await request(h.base, 'PUT', '/api/v1/setup/providers/setup-saved/key', { tok: owner, body: { key: BAD_KEY } })).status, 200);
        const badAt = revision();
        assert.ok(badAt > goodAt);
        r = await test();
        assert.ok(r.status >= 400, r.text);
        assert.strictEqual(r.body.code, 'setup.test_failed');
        assert.deepStrictEqual([r.body.tested, r.body.authorization], [{ source: 'vault', revision: badAt }, 'refused'], `bad at ${badAt}: ${r.text}`);
        assert.strictEqual(auths[auths.length - 1], `Bearer ${BAD_KEY}`);

        // Moving the provider locks the saved bad key; the code would now send the file's good key. The test refuses
        // instead of reporting the provider working, and sends nothing.
        const moved = await request(h.base, 'PATCH', '/api/v1/providers/setup-saved', { tok: owner, body: { base_url: saved.url.replace('127.0.0.1', 'localhost') } });
        assert.strictEqual(moved.status, 200, moved.text);
        assert.strictEqual(providerSecret(await h.registry.getProvider('setup-saved'), h.env), FILE_KEY, 'the locked saved key falls back to the file key');
        const sent = auths.length;
        r = await test();
        assert.strictEqual(r.status, 409, r.text);
        assert.strictEqual(r.body.code, 'setup.key_locked');
        assert.deepStrictEqual([r.body.tested, r.body.setup.current], [{ source: null, revision: null }, { revision: badAt, value: 'locked' }]);
        assert.match(r.body.detail, new RegExp(`saved in Setup \\(revision ${badAt}\\) does not open, so nothing was tested and the server's settings file key was not tried in its place`));
        assert.strictEqual(auths.length, sent, 'nothing was sent to the provider');
        for (const k of [FILE_KEY, GOOD_KEY, BAD_KEY]) assert.ok(!r.text.includes(k), 'no key in the answer');
    } finally {
        delete h.env.SETUP_SAVED_KEY;
        await h.registry.upsertProvider({ key: 'setup-saved', status: 'disabled' }, { actor: 'test' });
        await saved.close();
    }
});

const ready = (body) => ({ choices: [{ index: 0, message: { role: 'assistant', content: 'The AI setup is ready.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 9, completion_tokens: 6, total_tokens: 15 }, model: body.model });

t.test('a provider test whose provider refused is never passed by another provider that lists the same model (plan 35)', async () => {
    const REFUSED = 'made-up-refused-key-SAVED-IN-SETUP-41fe';
    const refuser = await seamServer(() => ({ status: 401, body: { error: { message: 'Incorrect API key provided' } } }));
    const other = await seamServer((b) => ready(b));
    h.env.SETUP_OTHER_KEY = 'made-up-other-provider-key-90ab';
    try {
        // Another provider that lists the same model key (resellers share model names): routing's pin is tried first,
        // then the others, so it answers when the provider under test refuses.
        await h.registry.upsertProvider({ key: 'setup-other', display_name: 'Setup Other', kind: 'openai', status: 'active', base_url: other.url,
            auth_mode: 'bearer', secret_ref: 'env:SETUP_OTHER_KEY', default_model: 'shared-model', capabilities: ['chat'] }, { actor: 'test' });
        await h.registry.upsertModel({ provider_key: 'setup-other', model_key: 'shared-model', type: 'chat', status: 'active' }, { actor: 'test' });
        await h.registry.upsertProvider({ key: 'setup-refuse', display_name: 'Setup Refuse', kind: 'openai', status: 'active', base_url: refuser.url,
            auth_mode: 'bearer', secret_ref: 'vault:setup-refuse', default_model: 'shared-model', capabilities: ['chat'] }, { actor: 'test' });
        await h.registry.upsertModel({ provider_key: 'setup-refuse', model_key: 'shared-model', type: 'chat', status: 'active' }, { actor: 'test' });
        assert.strictEqual((await request(h.base, 'PUT', '/api/v1/setup/providers/setup-refuse/key', { tok: owner, body: { key: REFUSED } })).status, 200);
        const at = h.settings.providerKeys.store.revision();
        const r = await request(h.base, 'POST', '/api/v1/setup/providers/setup-refuse/test', { tok: owner });
        assert.ok(refuser.calls > 0 && other.calls > 0, 'the provider refused and routing failed over to the other one');
        assert.strictEqual(r.status, 502, r.text);
        assert.strictEqual(r.body.code, 'setup.test_failed');
        assert.deepStrictEqual([r.body.tested, r.body.authorization], [{ source: 'vault', revision: at }, 'refused'], r.text);
        assert.ok(!r.text.includes(REFUSED), 'no key in the answer');
    } finally {
        delete h.env.SETUP_OTHER_KEY;
        for (const key of ['setup-refuse', 'setup-other']) await h.registry.upsertProvider({ key, status: 'disabled' }, { actor: 'test' });
        await refuser.close();
        await other.close();
    }
});

t.test('a key entered again after its provider moved is tested under the revision that entered it, not the one the move locked (plan 35)', async () => {
    // 12-22: the same value entered again has the locked entry's fingerprint, so the test named the locked revision,
    // which the answer before had called "does not open", as the one that saved the value it sent.
    const AGAIN = 'made-up-key-ENTERED-AGAIN-AFTER-A-MOVE-0c1d';
    const auths = [];
    const srv = await seamServer((b, req) => { auths.push(String(req.headers.authorization || '')); return ready(b); });
    const revision = () => h.settings.providerKeys.store.revision();
    const test = () => request(h.base, 'POST', '/api/v1/setup/providers/setup-again/test', { tok: owner });
    try {
        await h.registry.upsertProvider({ key: 'setup-again', display_name: 'Setup Again', kind: 'openai', status: 'active', base_url: srv.url,
            auth_mode: 'bearer', secret_ref: 'vault:setup-again', default_model: 'again-model', capabilities: ['chat'] }, { actor: 'test' });
        await h.registry.upsertModel({ provider_key: 'setup-again', model_key: 'again-model', type: 'chat', status: 'active' }, { actor: 'test' });
        assert.strictEqual((await request(h.base, 'PUT', '/api/v1/setup/providers/setup-again/key', { tok: owner, body: { key: AGAIN } })).status, 200);
        const firstAt = revision();
        const moved = await request(h.base, 'PATCH', '/api/v1/providers/setup-again', { tok: owner, body: { base_url: srv.url.replace('127.0.0.1', 'localhost') } });
        assert.strictEqual(moved.status, 200, moved.text);
        let r = await test();
        assert.deepStrictEqual([r.status, r.body.code, r.body.setup.current], [409, 'setup.key_locked', { revision: firstAt, value: 'locked' }], r.text);

        // The owner enters the same key again, as the answer asked.
        assert.strictEqual((await request(h.base, 'PUT', '/api/v1/setup/providers/setup-again/key', { tok: owner, body: { key: AGAIN } })).status, 200);
        const againAt = revision();
        assert.ok(againAt > firstAt + 1, 'the move and the entry are revisions of their own');
        r = await test();
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(auths[auths.length - 1], `Bearer ${AGAIN}`, 'the entry reached the provider at its new address');
        assert.deepStrictEqual([r.body.tested, r.body.authorization, r.body.setup.current], [{ source: 'vault', revision: againAt }, 'accepted', { revision: againAt, value: 'in_use' }], r.text);
        assert.ok(!r.text.includes(AGAIN), 'no key in the answer');
    } finally {
        await h.registry.upsertProvider({ key: 'setup-again', status: 'disabled' }, { actor: 'test' });
        await srv.close();
    }
});

t.test('a key saved while its provider test runs is never reported under the revision read before it (plan 35)', async () => {
    const OLD = 'made-up-old-key-SAVED-IN-SETUP-1111aaaa';
    const NEW = 'made-up-new-key-SAVED-IN-SETUP-2222bbbb';
    const auths = [];
    const srv = await seamServer((b, req) => { auths.push(String(req.headers.authorization || '')); return ready(b); });
    const getRoute = h.registry.getRoute;
    try {
        await h.registry.upsertProvider({ key: 'setup-race', display_name: 'Setup Race', kind: 'openai', status: 'active', base_url: srv.url,
            auth_mode: 'bearer', secret_ref: 'vault:setup-race', default_model: 'race-model', capabilities: ['chat'] }, { actor: 'test' });
        await h.registry.upsertModel({ provider_key: 'setup-race', model_key: 'race-model', type: 'chat', status: 'active' }, { actor: 'test' });
        assert.strictEqual((await request(h.base, 'PUT', '/api/v1/setup/providers/setup-race/key', { tok: owner, body: { key: OLD } })).status, 200);
        const oldAt = h.settings.providerKeys.store.revision();
        // A second save lands after the test read which revision it tests, before routing reads the key to send.
        let once = true;
        h.registry.getRoute = async function (...a) {
            if (once) {
                once = false;
                assert.strictEqual((await request(h.base, 'PUT', '/api/v1/setup/providers/setup-race/key', { tok: owner, body: { key: NEW } })).status, 200);
            }
            return getRoute.apply(this, a);
        };
        const r = await request(h.base, 'POST', '/api/v1/setup/providers/setup-race/test', { tok: owner });
        const newAt = h.settings.providerKeys.store.revision();
        assert.ok(newAt > oldAt);
        assert.strictEqual(auths[auths.length - 1], `Bearer ${NEW}`, 'routing sent the key saved meanwhile');
        assert.strictEqual(r.status, 409, r.text);
        assert.strictEqual(r.body.code, 'setup.key_changed');
        assert.deepStrictEqual([r.body.tested, r.body.authorization, r.body.setup.current], [{ source: null, revision: null }, 'unknown', { revision: newAt, value: 'in_use' }], r.text);
        for (const k of [OLD, NEW]) assert.ok(!r.text.includes(k), 'no key in the answer');
        // Nothing moves on the next test: it names the revision whose key it sent.
        h.registry.getRoute = getRoute;
        const again = await request(h.base, 'POST', '/api/v1/setup/providers/setup-race/test', { tok: owner });
        assert.strictEqual(again.status, 200, again.text);
        assert.deepStrictEqual([again.body.tested, again.body.authorization], [{ source: 'vault', revision: newAt }, 'accepted']);
    } finally {
        h.registry.getRoute = getRoute;
        await h.registry.upsertProvider({ key: 'setup-race', status: 'disabled' }, { actor: 'test' });
        await srv.close();
    }
});

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const exaResults = { results: [{ title: 'OpenVibe', url: 'https://openvibe.network/', highlights: ['The OpenVibe network.'] }], costDollars: { total: 0.007 } };
const searchRow = (key, name, base_url, extra = {}) => h.registry.upsertProvider({ key, display_name: name, kind: 'http', status: 'active', base_url, auth_mode: 'x-api-key',
    secret_ref: `vault:${key}`, capabilities: ['web-search'], metadata: { search_adapters: [key] }, ...extra }, { actor: 'test' });

t.test('a search provider with only its engine\'s settings-file key is tested as that key, and a search that failed leaves it paused, not available (plan 35)', async () => {
    // Review of 33d7281b, points 3 and 6: search sends SEARCH_EXA_KEY when no key is saved, but Setup named no source and
    // reported both answers unknown; and a failed search pauses automatic search on Exa while Setup read only model health.
    const FILE_KEY = 'made-up-exa-key-FROM-SEARCH_EXA_KEY-0e1f2a3b';
    h.env.SEARCH_EXA_KEY = FILE_KEY;
    try {
        await searchRow('exa', 'Exa', 'https://api.exa.ai');
        searchAnswer = async (url, init) => (new URL(url).hostname === 'api.exa.ai' && init.headers['x-api-key'] === FILE_KEY ? json(200, exaResults) : json(401, { error: 'invalid key' }));
        const sent = searchCalls.length;
        let r = await request(h.base, 'POST', '/api/v1/setup/providers/exa/test', { tok: owner });
        assert.strictEqual(r.status, 200, r.text);
        assert.ok(searchCalls.slice(sent).some((c) => c.headers['x-api-key'] === FILE_KEY), 'the settings file key reached Exa');
        assert.deepStrictEqual([r.body.tested, r.body.authorization, r.body.setup.current], [{ source: 'env', revision: null }, 'accepted', { revision: null, value: 'not_saved' }], r.text);
        assert.strictEqual(r.body.availability.state, 'available', r.text);

        // Exa refuses the settings file key: refused, not unknown; and automatic search now skips Exa for a minute.
        searchAnswer = async () => json(401, { error: 'invalid key' });
        r = await request(h.base, 'POST', '/api/v1/setup/providers/exa/test', { tok: owner });
        assert.strictEqual(r.body.code, 'setup.test_failed', r.text);
        assert.deepStrictEqual([r.body.tested, r.body.authorization], [{ source: 'env', revision: null }, 'refused'], r.text);
        assert.strictEqual(r.body.availability.state, 'unavailable', r.text);
        assert.match(r.body.availability.reason, /^paused: automatic search skips exa after a failed search until \d{4}-/);
        assert.ok(!r.text.includes(FILE_KEY), 'no key in the answer');
    } finally {
        delete h.env.SEARCH_EXA_KEY;
        searchAnswer = null;
        await h.registry.upsertProvider({ key: 'exa', status: 'disabled' }, { actor: 'test' });
    }
});

t.test('a search provider that refuses the saved key is refused, not unknown; an engine that does not answer stays unknown (plan 35)', async () => {
    const EXA_KEY = 'made-up-exa-key-SAVED-IN-SETUP-3d4e5f60';
    const BRAVE_KEY = 'made-up-brave-key-SAVED-IN-SETUP-7a8b9c0d';
    try {
        for (const [key, name, base_url] of [['exa', 'Exa', 'https://api.exa.ai'], ['brave', 'Brave', 'https://api.search.brave.com/res/v1']]) {
            await h.registry.upsertProvider({ key, display_name: name, kind: 'http', status: 'active', base_url, auth_mode: 'x-api-key', secret_ref: `vault:${key}`,
                capabilities: ['web-search'], metadata: { search_adapters: [key] } }, { actor: 'test' });
        }
        assert.strictEqual((await request(h.base, 'PUT', '/api/v1/setup/providers/exa/key', { tok: owner, body: { key: EXA_KEY } })).status, 200);
        const exaAt = h.settings.providerKeys.store.revision();
        // Exa's own 401: the provider refused the key the revision saved.
        searchAnswer = async (url) => (new URL(url).hostname === 'api.exa.ai' ? json(401, { error: `x-api-key ${EXA_KEY} is invalid` }) : json(500, {}));
        const sent = searchCalls.length;
        let r = await request(h.base, 'POST', '/api/v1/setup/providers/exa/test', { tok: owner });
        assert.ok(searchCalls.slice(sent).some((c) => c.url === 'https://api.exa.ai/search' && c.headers['x-api-key'] === EXA_KEY), 'the saved key reached Exa');
        assert.strictEqual(r.body.code, 'setup.test_failed', r.text);
        assert.deepStrictEqual([r.body.tested, r.body.authorization], [{ source: 'vault', revision: exaAt }, 'refused'], r.text);
        assert.ok(!r.text.includes(EXA_KEY), 'no key in the answer');

        // Brave answers 500: that says nothing about the key, so it is unknown, never refused.
        assert.strictEqual((await request(h.base, 'PUT', '/api/v1/setup/providers/brave/key', { tok: owner, body: { key: BRAVE_KEY } })).status, 200);
        const braveAt = h.settings.providerKeys.store.revision();
        r = await request(h.base, 'POST', '/api/v1/setup/providers/brave/test', { tok: owner });
        assert.ok(searchCalls.some((c) => new URL(c.url).hostname === 'api.search.brave.com'), 'Brave was asked');
        assert.strictEqual(r.body.code, 'setup.test_failed', r.text);
        assert.deepStrictEqual([r.body.tested, r.body.authorization], [{ source: 'vault', revision: braveAt }, 'unknown'], r.text);
        assert.ok(!r.text.includes(BRAVE_KEY), 'no key in the answer');
    } finally {
        searchAnswer = null;
        for (const key of ['exa', 'brave']) await h.registry.upsertProvider({ key, status: 'disabled' }, { actor: 'test' });
    }
});

t.test('a search provider test sends that row\'s key, never another row\'s that advertises the same engine (plan 35)', async () => {
    // Review of 33d7281b, point 2: with two rows advertising Exa, search bound the first one and sent its key, while
    // Setup named the requested row's revision and said accepted.
    const SAVED = 'made-up-exa-key-SAVED-IN-SETUP-second-9f8e7d6c';
    const ALT = 'made-up-exa-key-OF-ANOTHER-ROW-5c4b3a29';
    h.env.SETUP_EXA_ALT_KEY = ALT;
    try {
        await searchRow('exa', 'Exa', 'https://api.exa.ai');
        // Another row that advertises Exa and sorts first (a lower priority number), with its own key that Exa accepts.
        await searchRow('exa-alt', 'Exa (other account)', 'https://api.exa.ai', { secret_ref: 'env:SETUP_EXA_ALT_KEY', metadata: { search_adapters: ['exa'] }, priority: 1 });
        assert.strictEqual((await request(h.base, 'PUT', '/api/v1/setup/providers/exa/key', { tok: owner, body: { key: SAVED } })).status, 200);
        const at = h.settings.providerKeys.store.revision();
        searchAnswer = async (url, init) => (init.headers['x-api-key'] === ALT ? json(200, exaResults) : json(401, { error: 'invalid key' }));
        const sent = searchCalls.length;
        const r = await request(h.base, 'POST', '/api/v1/setup/providers/exa/test', { tok: owner });
        const keys = searchCalls.slice(sent).map((c) => c.headers['x-api-key']);
        assert.ok(keys.length && keys.every((k) => k === SAVED), 'only the tested row\'s saved key reached Exa');
        assert.strictEqual(r.body.code, 'setup.test_failed', r.text);
        assert.deepStrictEqual([r.body.tested, r.body.authorization], [{ source: 'vault', revision: at }, 'refused'], r.text);
        for (const k of [SAVED, ALT]) assert.ok(!r.text.includes(k), 'no key in the answer');
    } finally {
        delete h.env.SETUP_EXA_ALT_KEY;
        searchAnswer = null;
        for (const key of ['exa', 'exa-alt']) await h.registry.upsertProvider({ key, status: 'disabled' }, { actor: 'test' });
    }
});

t.test('Brave\'s 422 SUBSCRIPTION_TOKEN_INVALID is the key refused, not unknown (plan 35)', async () => {
    // Review of 33d7281b, point 4: Brave names a refused key with this code on a 422, and search dropped it.
    const BRAVE = 'made-up-brave-key-SAVED-IN-SETUP-422-1d2c3b4a';
    try {
        await searchRow('brave', 'Brave', 'https://api.search.brave.com/res/v1');
        assert.strictEqual((await request(h.base, 'PUT', '/api/v1/setup/providers/brave/key', { tok: owner, body: { key: BRAVE } })).status, 200);
        const at = h.settings.providerKeys.store.revision();
        searchAnswer = async () => json(422, { type: 'ErrorResponse', error: { id: 'e-1', status: 422, code: 'SUBSCRIPTION_TOKEN_INVALID', detail: `The provided subscription token ${BRAVE} is invalid.` } });
        let r = await request(h.base, 'POST', '/api/v1/setup/providers/brave/test', { tok: owner });
        assert.strictEqual(r.body.code, 'setup.test_failed', r.text);
        assert.deepStrictEqual([r.body.tested, r.body.authorization], [{ source: 'vault', revision: at }, 'refused'], r.text);
        assert.ok(!r.text.includes(BRAVE) && !r.text.includes('subscription token'), 'neither the key nor Brave\'s own words in the answer');
        // Brave's other 422 (an incomplete question) says nothing about the key.
        searchAnswer = async () => json(422, { type: 'ErrorResponse', error: { id: 'e-2', status: 422, code: 'VALIDATION', detail: 'Unable to validate request parameter(s)' } });
        r = await request(h.base, 'POST', '/api/v1/setup/providers/brave/test', { tok: owner });
        assert.deepStrictEqual([r.body.code, r.body.authorization], ['setup.test_failed', 'unknown'], r.text);
    } finally {
        searchAnswer = null;
        await h.registry.upsertProvider({ key: 'brave', status: 'disabled' }, { actor: 'test' });
    }
});

t.test('when whether a key is saved in Setup cannot be read, the settings file key is not tested in its place (plan 35)', async () => {
    // Review of 33d7281b, point 5: a failed marker read counted a possibly locked saved key as not saved, so the test
    // sent the settings file key and reported the provider working.
    const FILE_KEY = 'made-up-file-key-MARKER-UNREAD-6e5d4c3b';
    const auths = [];
    const srv = await seamServer((b, req) => { auths.push(String(req.headers.authorization || '')); return ready(b); });
    h.env.SETUP_UNREAD_KEY = FILE_KEY;
    let store = null;
    let marker = null;
    try {
        await h.registry.upsertProvider({ key: 'setup-unread', display_name: 'Setup Unread', kind: 'openai', status: 'active', base_url: srv.url,
            auth_mode: 'bearer', secret_ref: 'env:SETUP_UNREAD_KEY', default_model: 'unread-model', capabilities: ['chat'] }, { actor: 'test' });
        await h.registry.upsertModel({ provider_key: 'setup-unread', model_key: 'unread-model', type: 'chat', status: 'active' }, { actor: 'test' });
        store = h.settings.providerKeys.store;
        marker = store.secretMarker;
        store.secretMarker = async () => { throw new Error('the settings table could not be read'); };
        const r = await request(h.base, 'POST', '/api/v1/setup/providers/setup-unread/test', { tok: owner });
        assert.strictEqual(r.status, 503, r.text);
        assert.strictEqual(r.body.code, 'setup.key_unknown');
        assert.deepStrictEqual([r.body.tested, r.body.authorization, r.body.setup.current], [{ source: null, revision: null }, 'unknown', { revision: null, value: 'unknown' }], r.text);
        assert.deepStrictEqual(auths, [], 'nothing was sent to the provider');
        assert.ok(!r.text.includes(FILE_KEY), 'no key in the answer');
        // Read again: the settings file key is tested as before.
        store.secretMarker = marker;
        const again = await request(h.base, 'POST', '/api/v1/setup/providers/setup-unread/test', { tok: owner });
        assert.strictEqual(again.status, 200, again.text);
        assert.deepStrictEqual([again.body.tested, again.body.authorization], [{ source: 'env', revision: null }, 'accepted']);
    } finally {
        if (store && marker) store.secretMarker = marker;
        delete h.env.SETUP_UNREAD_KEY;
        await h.registry.upsertProvider({ key: 'setup-unread', status: 'disabled' }, { actor: 'test' });
        await srv.close();
    }
});

t.test('a step test names the saved revision routing sent, passes only on its provider\'s own answer, and refuses a saved key that does not open (plan 35)', async () => {
    const FILE_KEY = 'made-up-file-key-STEP-TEST-SETTINGS-FILE-3a1c';
    const GOOD_KEY = 'made-up-good-key-STEP-TEST-SAVED-8e2f';
    const BAD_KEY = 'made-up-bad-key-STEP-TEST-SAVED-47d0';
    const auths = [];
    let down = false;
    const srv = await seamServer((b, req) => {
        const auth = String(req.headers.authorization || '');
        auths.push(auth);
        if (down) return { status: 500, body: { error: { message: 'upstream is down' } } };
        return auth === `Bearer ${FILE_KEY}` || auth === `Bearer ${GOOD_KEY}` ? ready(b) : { status: 401, body: { error: { message: 'Incorrect API key provided' } } };
    });
    const other = await seamServer((b) => ready(b));
    h.env.SETUP_STEP_KEY = FILE_KEY;
    h.env.SETUP_STEP_OTHER_KEY = 'made-up-other-step-provider-key-c3d4';
    const revision = () => h.settings.providerKeys.store.revision();
    const test = () => request(h.base, 'POST', '/api/v1/setup/test/chat', { tok: owner, body: { provider: 'setup-step', model: 'step-model' } });
    try {
        for (const [key, url] of [['setup-step', srv.url], ['setup-step-other', other.url]]) {
            await h.registry.upsertProvider({ key, display_name: key === 'setup-step' ? 'Setup Step' : 'Setup Step Other', kind: 'openai', status: 'active', base_url: url,
                auth_mode: 'bearer', secret_ref: `env:${key === 'setup-step' ? 'SETUP_STEP_KEY' : 'SETUP_STEP_OTHER_KEY'}`, default_model: 'step-model', capabilities: ['chat'] }, { actor: 'test' });
        }
        await h.registry.upsertModel({ provider_key: 'setup-step', model_key: 'step-model', type: 'chat', status: 'active' }, { actor: 'test' });

        // The settings file's key alone: tested, and named as no saved revision.
        let r = await test();
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.body.provider, 'setup-step');
        assert.deepStrictEqual([r.body.tested, r.body.authorization, r.body.setup.current], [{ source: 'env', revision: null }, 'accepted', { revision: null, value: 'not_saved' }], r.text);

        // A good key saved in Setup: routing sent it, and its revision is the one named.
        assert.strictEqual((await request(h.base, 'PUT', '/api/v1/setup/providers/setup-step/key', { tok: owner, body: { key: GOOD_KEY } })).status, 200);
        const goodAt = revision();
        r = await test();
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual([r.body.tested, r.body.authorization, r.body.setup.current], [{ source: 'vault', revision: goodAt }, 'accepted', { revision: goodAt, value: 'in_use' }], r.text);
        assert.strictEqual(auths[auths.length - 1], `Bearer ${GOOD_KEY}`, 'the saved key reached the provider');

        // Another provider that lists the same model answers when the tested one does not. Network's guided setup reads
        // only the answer's status (any 2xx shows "It works" and counts the job as passed), so the step test fails
        // unless the tested provider answered itself: a down provider is unknown, a bad saved key refused.
        await h.registry.upsertModel({ provider_key: 'setup-step-other', model_key: 'step-model', type: 'chat', status: 'active' }, { actor: 'test' });
        down = true;
        let otherSent = other.calls;
        r = await test();
        down = false;
        assert.strictEqual(r.status, 502, r.text);
        assert.strictEqual(r.body.code, 'setup.test_failed');
        assert.ok(other.calls > otherSent, 'routing fell back to the other provider');
        assert.match(r.body.detail, /no setup-step answer reached the route; another provider answered in its place/);
        assert.deepStrictEqual([r.body.tested, r.body.authorization, r.body.setup.current], [{ source: 'vault', revision: goodAt }, 'unknown', { revision: goodAt, value: 'in_use' }], r.text);
        assert.strictEqual((await request(h.base, 'PUT', '/api/v1/setup/providers/setup-step/key', { tok: owner, body: { key: BAD_KEY } })).status, 200);
        const badAt = revision();
        assert.ok(badAt > goodAt);
        otherSent = other.calls;
        r = await test();
        assert.strictEqual(r.status, 502, r.text);
        assert.strictEqual(r.body.code, 'setup.test_failed');
        assert.ok(other.calls > otherSent, 'routing fell back to the other provider');
        assert.strictEqual(auths[auths.length - 1], `Bearer ${BAD_KEY}`);
        assert.deepStrictEqual([r.body.tested, r.body.authorization, r.body.setup.current], [{ source: 'vault', revision: badAt }, 'refused', { revision: badAt, value: 'in_use' }], r.text);
        for (const k of ['answeredBy', 'keyRefused', 'answer', 'models_added']) assert.ok(!(k in r.body), `${k} stays off the answer`);

        // Moving the provider locks the saved bad key; routing would now send the file's good key. The step test refuses
        // instead, and sends nothing.
        const moved = await request(h.base, 'PATCH', '/api/v1/providers/setup-step', { tok: owner, body: { base_url: srv.url.replace('127.0.0.1', 'localhost') } });
        assert.strictEqual(moved.status, 200, moved.text);
        assert.strictEqual(providerSecret(await h.registry.getProvider('setup-step'), h.env), FILE_KEY, 'the locked saved key falls back to the file key');
        const sent = auths.length;
        otherSent = other.calls;
        r = await test();
        assert.strictEqual(r.status, 409, r.text);
        assert.strictEqual(r.body.code, 'setup.key_locked');
        assert.deepStrictEqual([r.body.tested, r.body.authorization, r.body.setup.current], [{ source: null, revision: null }, 'unknown', { revision: badAt, value: 'locked' }], r.text);
        assert.match(r.body.detail, new RegExp(`Setup Step key saved in Setup \\(revision ${badAt}\\) does not open, so nothing was tested and the server's settings file key was not tried in its place`));
        assert.deepStrictEqual([auths.length, other.calls], [sent, otherSent], 'nothing was sent to either provider');
        for (const k of [FILE_KEY, GOOD_KEY, BAD_KEY]) assert.ok(!r.text.includes(k), 'no key in the answer');
    } finally {
        delete h.env.SETUP_STEP_KEY;
        delete h.env.SETUP_STEP_OTHER_KEY;
        for (const key of ['setup-step', 'setup-step-other']) await h.registry.upsertProvider({ key, status: 'disabled' }, { actor: 'test' });
        await srv.close();
        await other.close();
    }
});

t.run();
