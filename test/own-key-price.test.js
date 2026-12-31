'use strict';
// An answer on a person's own key from a model AI_PRICING_JSON does not price (change list 14, "Stop at $X a day"):
//   - is priced from the catalog (the models row of that provider, as typed), when the key reaches that provider;
//   - is priced at the cost the provider's answer reported (OpenRouter's usage.cost), which wins over the catalog;
//   - so the key's daily limit counts what it really cost, and stops the next request at the limit;
//   - a key pointed at another host, or a catalog row with no output price, never prices it from the catalog (it
//     still counts at the standard rates);
//   - a catalog that cannot be read is not taken for free by the limit;
//   - a model AI_PRICING_JSON prices keeps that price;
//   - an answer the provider reported cost $0 (an OpenRouter ':free' model) counts 0 in the limit, not the standard
//     rates; a 0 nobody reported (a row from before requests.cost_reported, an answer not logged) is still not free;
//   - an answer's reasoning is priced once: the key's row counts it in its output, its price counts it once;
//   - what the key spent is the key's, not OpenVibe's: the run's own cost stays as before, so the Setup page's monthly
//     cap and an Exchange key's monthly cap do not count it;
//   - the run's receipt shows the price its cost was worked out on, also for a run that fails after its answer.
const assert = require('assert');
const { boot, request, token, suite, ALL } = require('./helpers');
const { openAiCompatibleUsage, addUsage } = require('../server/providers/usage');
const { createKeyDayLimit } = require('../server/key-day-limit');

const t = suite('own-key-price');
const KEY = 'cd'.repeat(32);
const API_KEY = 'sk-test-price-0123456789WXYZ';
const people = { jo: 'usr_01JAB2C3D4E5F6G7H8J9K0PRD1', kim: 'usr_01JAB2C3D4E5F6G7H8J9K0PRD2', ana: 'usr_01JAB2C3D4E5F6G7H8J9K0PRC1', ben: 'usr_01JAB2C3D4E5F6G7H8J9K0PRC2', cy: 'usr_01JAB2C3D4E5F6G7H8J9K0PRC3', di: 'usr_01JAB2C3D4E5F6G7H8J9K0PRC4', ed: 'usr_01JAB2C3D4E5F6G7H8J9K0PRC5', fay: 'usr_01JAB2C3D4E5F6G7H8J9K0PRC6', gus: 'usr_01JAB2C3D4E5F6G7H8J9K0PRC7', hal: 'usr_01JAB2C3D4E5F6G7H8J9K0PRC8', ivy: 'usr_01JAB2C3D4E5F6G7H8J9K0PRC9', max: 'usr_01JAB2C3D4E5F6G7H8J9K0PRD3', nia: 'usr_01JAB2C3D4E5F6G7H8J9K0PRD4' };
const tok = (who) => token(who, ALL, { sub: people[who], actorType: 'user' });
const logs = [];
const capture = { log: (...a) => logs.push(a.join(' ')), info: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')), error: (...a) => logs.push(a.join(' ')) };
let h;
// A person's own machine (server/machines.js): it answers 100 prompt tokens with words no JSON workflow can use.
const machineModels = { enabled: true, async chat(args) { return { text: 'not json at all', model: args.model, usage: { input: 100, output: 0, cached: 0 } }; } };

// The provider: every answer used 100 prompt tokens; OpenRouter also says what it cost. think-model also wrote 100
// completion tokens, 40 of them reasoning.
const sent = [];
const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const credentialFetch = async (url, init = {}) => {
    if (String(url).endsWith('/models')) return json({ data: [{ id: 'cat-model' }] });
    const body = JSON.parse(String(init.body || '{}'));
    sent.push(String(url));
    // A ':free' model at OpenRouter: 100000 prompt tokens ($0.30 at the standard rates), and OpenRouter says $0.
    const usage = body.model === 'think-model'
        ? { prompt_tokens: 100, completion_tokens: 100, completion_tokens_details: { reasoning_tokens: 40 } }
        : /:free$/.test(body.model) ? { prompt_tokens: 100000, completion_tokens: 0, ...(/openrouter\.ai/.test(String(url)) ? { cost: 0 } : {}) }
        : { prompt_tokens: 100, completion_tokens: 0, ...(/openrouter\.ai/.test(String(url)) ? { cost: 0.25 } : {}) };
    return json({ model: body.model, choices: [{ message: { role: 'assistant', content: 'from your own key' } }], usage });
};

const addKey = async (who, provider, model, extra = {}) => {
    const r = await request(h.base, 'PUT', `/api/v1/me/credentials/${provider}`, { tok: tok(who), body: { provider, key: API_KEY, models: { chat: model }, ...extra } });
    assert.strictEqual(r.status, 200, r.text);
};
const setLimit = async (who, provider, usd) => {
    const r = await request(h.base, 'PUT', `/api/v1/me/credentials/${provider}/limit`, { tok: tok(who), body: { usd_per_day: usd } });
    assert.strictEqual(r.status, 200, r.text);
};
const ownRun = (who) => request(h.base, 'POST', '/api/v1/runs?wait=8000', { tok: tok(who), body: { workflow: 'ai.complete', input: { messages: [{ role: 'user', content: 'say hi' }] } } });
const limitOf = async (who, provider) => {
    const r = await request(h.base, 'GET', '/api/v1/me/credentials', { tok: tok(who) });
    assert.strictEqual(r.status, 200, r.text);
    return r.body.credentials.find((c) => c.provider === provider).limit;
};
const costs = async (who, provider) => (await h.db.prepare("SELECT cost_usd FROM requests WHERE provider_key = ? AND status = 'ok' ORDER BY created_at").all(`byo:self:${people[who]}:${provider}`)).map((r) => Number(r.cost_usd));
const near = (a, b) => Math.abs(a - b) < 1e-9;

t.test('boot', async () => {
    // Only 'listed' has an AI_PRICING_JSON entry (no default); the standard rates are $3 / $15 per million tokens.
    h = await boot({ env: { AI_CREDENTIALS_KEY: KEY, AI_FREE_PROVIDERS: 'stub', AI_PRICING_JSON: JSON.stringify({ listed: { in: 2000, out: 0 } }), AI_INPUT_COST_PER_MTOK: '3', AI_OUTPUT_COST_PER_MTOK: '15' }, credentialFetch, log: capture, machineModels });
    for (const [provider, base] of [['openai', 'https://api.openai.com/v1'], ['openrouter', 'https://openrouter.ai/api/v1']]) {
        if (!await h.registry.getProvider(provider)) await h.registry.upsertProvider({ key: provider, kind: 'openai', status: 'disabled', base_url: base }, { origin: 'admin' });
        // The catalog's list price: $1000 per million input tokens, so 100 tokens cost $0.10.
        for (const model of ['cat-model', 'listed']) await h.registry.upsertModel({ provider_key: provider, model_key: model, type: 'chat', status: 'active', cost: { in_per_mtok: 1000, out_per_mtok: 0 } });
    }
    // A row with an input price and no output price is not a whole price.
    await h.registry.upsertModel({ provider_key: 'openai', model_key: 'half-model', type: 'chat', status: 'active', cost: { in_per_mtok: 1000 } });
    // Output only, $1000 per million: 100 completion tokens (reasoning included) cost $0.10.
    await h.registry.upsertModel({ provider_key: 'openai', model_key: 'think-model', type: 'chat', status: 'active', cost: { in_per_mtok: 0, out_per_mtok: 1000 } });
});

t.test('a model with no AI_PRICING_JSON entry is priced from the catalog, and the limit counts it', async () => {
    await addKey('ana', 'openai', 'cat-model');
    await setLimit('ana', 'openai', 0.15);
    let r = await ownRun('ana');
    assert.strictEqual(r.body.run.status, 'succeeded', r.text.slice(0, 600));
    assert.deepStrictEqual(await costs('ana', 'openai'), [0.1], 'the catalog price, no markup');
    let limit = await limitOf('ana', 'openai');
    assert.ok(near(limit.used_usd_today, 0.1), JSON.stringify(limit));
    assert.strictEqual(limit.unpriced_today, 0, 'a priced answer is not counted as unpriced');
    assert.strictEqual((await ownRun('ana')).body.run.status, 'succeeded', '$0.10 of $0.15: the next one goes');
    const before = sent.length;
    r = await ownRun('ana');
    assert.strictEqual(r.body.run.status, 'failed', 'at $0.20 of $0.15 the limit stops the next request');
    assert.strictEqual(r.body.run.error.code, 'quota.exceeded');
    assert.match(r.body.run.error.detail, /\$0\.20 of \$0\.15 today/);
    assert.strictEqual(sent.length, before, 'nothing was sent on the key');
});

t.test('what an own key spent is not OpenVibe\'s spend: the Setup cap and an Exchange key\'s cap do not count it', async () => {
    const owner = token('network', ['ai.provider.manage']);
    const cap = await request(h.base, 'PUT', '/api/v1/setup/caps/chat', { tok: owner, body: { cap_usd: 0.05 } });
    assert.strictEqual(cap.status, 200, cap.text);
    try {
        await addKey('gus', 'openai', 'cat-model');
        const own = await ownRun('gus');
        assert.strictEqual(own.body.run.status, 'succeeded', own.text.slice(0, 600));
        assert.deepStrictEqual(await costs('gus', 'openai'), [0.1], 'the key\'s row carries what the key spent');
        assert.strictEqual(Number((await h.db.prepare('SELECT cost_usd FROM runs WHERE id = ?').get(own.body.run.id)).cost_usd), 0, 'the run\'s own cost is as before');
        // The owner's $0.05 chat cap is OpenVibe's money: gus's $0.10 on his own key does not use it.
        const net = await request(h.base, 'POST', '/api/v1/runs?wait=8000', { tok: token('network', ['ai.run.create']), body: { workflow: 'ai.generate', input: { prompt: 'a network run' } } });
        assert.ok([200, 201].includes(net.status), net.text.slice(0, 400));
        assert.strictEqual(net.body.run.status, 'succeeded');
        assert.strictEqual((await ownRun('gus')).body.run.status, 'succeeded', 'nor does it stop his own next request');
    } finally {
        await request(h.base, 'PUT', '/api/v1/setup/caps/chat', { tok: owner, body: { cap_usd: 0 } });
    }
    // An Exchange key's monthly cap is settled at the run's cost: an answer on hal's own key leaves it untouched.
    await addKey('hal', 'openai', 'cat-model');
    const { createKeys } = require('../server/platform/keys');
    const xkey = await createKeys({ db: h.db }).create(people.hal, { name: 'own-key price', monthly_cap_usd: 1, allowed_models: [] });
    const r = await fetch(h.base + '/v1/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${xkey.secret}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'openvibe/auto', messages: [{ role: 'user', content: 'say hi' }] }) });
    const body = await r.json();
    assert.strictEqual(r.status, 200, JSON.stringify(body).slice(0, 400));
    assert.strictEqual(body.x_openvibe.provider, `byo:self:${people.hal}:openai`, 'answered on hal\'s own key');
    const settled = async () => (await h.db.prepare('SELECT status FROM exchange_key_usage WHERE key_id = ?').get(xkey.key.id) || {}).status;
    for (let i = 0; i < 500 && await settled() === 'reserved'; i++) await new Promise((res) => setImmediate(res));
    assert.strictEqual(await settled(), 'settled');
    assert.deepStrictEqual(await h.db.prepare('SELECT spent, reserved FROM exchange_key_months WHERE key_id = ?').get(xkey.key.id), { spent: 0, reserved: 0 });
    assert.deepStrictEqual(await costs('hal', 'openai'), [0.1]);
    assert.ok(near((await limitOf('hal', 'openai')).used_usd_today, 0.1), 'the key\'s own limit still counts it');
});

t.test('the cost OpenRouter reports is the price', async () => {
    await addKey('ben', 'openrouter', 'cat-model');
    const r = await ownRun('ben');
    assert.strictEqual(r.body.run.status, 'succeeded', r.text.slice(0, 600));
    assert.deepStrictEqual(await costs('ben', 'openrouter'), [0.25], 'what the provider said, over the catalog\'s $0.10');
    assert.ok(near((await limitOf('ben', 'openrouter')).used_usd_today, 0.25));
});

t.test('an answer OpenRouter reported cost $0 (a :free model) counts 0 in the daily limit, not the standard rates', async () => {
    await addKey('jo', 'openrouter', 'llama-test:free');
    await setLimit('jo', 'openrouter', 0.25);
    for (let i = 0; i < 3; i++) {
        const r = await ownRun('jo');
        assert.strictEqual(r.body.run.status, 'succeeded', `request ${i + 1}: ${r.text.slice(0, 400)}`);
    }
    const rows = await h.db.prepare("SELECT cost_usd, cost_reported FROM requests WHERE provider_key = ? AND status = 'ok'").all(`byo:self:${people.jo}:openrouter`);
    assert.deepStrictEqual(rows.map((r) => [Number(r.cost_usd), Number(r.cost_reported)]), [[0, 1], [0, 1], [0, 1]], 'logged as the provider\'s own $0');
    const limit = await limitOf('jo', 'openrouter');
    assert.deepStrictEqual([limit.used_usd_today, limit.unpriced_today, limit.reached], [0, 0, false], JSON.stringify(limit));
    // A row from the release before this change has no report on it: its 0 is not known to be free.
    await h.db.prepare(`INSERT INTO requests (operation, provider_key, model_key, status, tokens_in, tokens_out, cost_usd, created_at) VALUES ('chat', ?, 'llama-test:free', 'ok', 100000, 0, 0, ?)`)
        .run(`byo:self:${people.jo}:openrouter`, new Date().toISOString());
    const after = await limitOf('jo', 'openrouter');
    assert.ok(near(after.used_usd_today, 0.3), `the old row counts at the standard rates: ${JSON.stringify(after)}`);
    assert.strictEqual(after.reached, true);
    assert.strictEqual((await ownRun('jo')).body.run.status, 'failed', 'and the limit stops the next request');
});

t.test('the same :free model on a key at another host reports nothing, so it still counts at the standard rates', async () => {
    await addKey('kim', 'openai', 'llama-test:free');
    await setLimit('kim', 'openai', 0.25);
    assert.strictEqual((await ownRun('kim')).body.run.status, 'succeeded');
    const row = await h.db.prepare("SELECT cost_usd, cost_reported FROM requests WHERE provider_key = ? AND status = 'ok'").get(`byo:self:${people.kim}:openai`);
    assert.deepStrictEqual([Number(row.cost_usd), Number(row.cost_reported)], [0, 0]);
    const limit = await limitOf('kim', 'openai');
    assert.ok(near(limit.used_usd_today, 0.3) && limit.unpriced_today === 1, JSON.stringify(limit));
    assert.strictEqual((await ownRun('kim')).body.run.status, 'failed', 'a name is not a price: the limit stops it');
});

t.test('an answer not logged counts a reported $0 as 0, and an unreported 0 at the standard rates', async () => {
    const memDb = { prepare: () => ({ all: async () => [], get: async () => null, run: async () => ({ changes: 0 }) }) };
    const lim = createKeyDayLimit({ db: memDb, keyOf: (row) => row.provider, pricing: { inputPerMtok: 3, outputPerMtok: 15 } });
    const free = { owner: 'self', subject: people.jo, provider: 'reported', budget_usd_day: 1, budget_tz: 'UTC' };
    await (await lim.hold(free)).done({ charge: { model: 'llama-test:free', cost: 0, reported: true, tokensIn: 100000, tokensOut: 0 }, logged: false });
    assert.strictEqual((await lim.usage(free)).used, 0);
    const unknown = { ...free, provider: 'unreported' };
    await (await lim.hold(unknown)).done({ charge: { model: 'llama-test:free', cost: 0, tokensIn: 100000, tokensOut: 0 }, logged: false });
    assert.ok(near((await lim.usage(unknown)).used, 0.3));
});

t.test('a key pointed at another host is not priced from that provider\'s catalog', async () => {
    await addKey('cy', 'openai', 'cat-model', { base_url: 'https://gateway.example/v1' });
    assert.strictEqual((await ownRun('cy')).body.run.status, 'succeeded');
    assert.deepStrictEqual(await costs('cy', 'openai'), [0]);
    const limit = await limitOf('cy', 'openai');
    assert.strictEqual(limit.unpriced_today, 1);
    assert.ok(near(limit.used_usd_today, 100 * 3 / 1e6), 'still counted at the standard rates, never free');
});

t.test('a catalog row without an output price does not price the answer', async () => {
    await addKey('fay', 'openai', 'half-model');
    assert.strictEqual((await ownRun('fay')).body.run.status, 'succeeded');
    assert.deepStrictEqual(await costs('fay', 'openai'), [0]);
    assert.strictEqual((await limitOf('fay', 'openai')).unpriced_today, 1, 'counted at the standard rates instead');
});

t.test('a catalog that cannot be read is not taken for free', async () => {
    await addKey('di', 'openai', 'cat-model');
    const real = h.registry.getModel;
    h.registry.getModel = async () => { throw new Error('the database went away'); };
    try {
        const r = await ownRun('di');
        assert.strictEqual(r.body.run.status, 'succeeded', 'the answer is still delivered');
    } finally { h.registry.getModel = real; }
    assert.deepStrictEqual(await costs('di', 'openai'), [0]);
    assert.ok(logs.some((l) => /catalog price of an answer on a person's openai key could not be read/.test(l)), logs.slice(-5).join('\n'));
    assert.ok(near((await limitOf('di', 'openai')).used_usd_today, 100 * 3 / 1e6), 'counted at the standard rates');
});

t.test('a model AI_PRICING_JSON prices keeps that price', async () => {
    await addKey('ed', 'openai', 'listed');
    assert.strictEqual((await ownRun('ed')).body.run.status, 'succeeded');
    assert.deepStrictEqual(await costs('ed', 'openai'), [0.2], 'the AI_PRICING_JSON price, not the catalog\'s');
    for (const l of logs) assert.ok(!l.includes(API_KEY), 'the key is in no log line');
});

t.test('an answer\'s reasoning is priced once on the key\'s row and in its limit', async () => {
    await addKey('ivy', 'openai', 'think-model');
    const r = await ownRun('ivy');
    assert.strictEqual(r.body.run.status, 'succeeded', r.text.slice(0, 600));
    const row = await h.db.prepare("SELECT tokens_out, cost_usd FROM requests WHERE provider_key = ? AND status = 'ok'").get(`byo:self:${people.ivy}:openai`);
    assert.strictEqual(Number(row.tokens_out), 100, 'the row\'s output carries its reasoning');
    assert.ok(near(Number(row.cost_usd), 0.1), `100 completion tokens at $1000 per million, the 40 of reasoning not again: ${row.cost_usd}`);
    assert.ok(near((await limitOf('ivy', 'openai')).used_usd_today, 0.1));
});

t.test('OpenRouter\'s reported cost is read only from OpenRouter, and two answers report it only when both did', () => {
    const u = { prompt_tokens: 10, completion_tokens: 5, cost: 0.01, cost_details: { upstream_inference_cost: 0.02 } };
    assert.ok(near(openAiCompatibleUsage(u, { baseUrl: 'https://openrouter.ai/api/v1' }).reported_usd, 0.03), 'its fee and the linked key\'s cost');
    assert.strictEqual(openAiCompatibleUsage(u, { baseUrl: 'https://api.example.com/v1' }).reported_usd, undefined, 'another gateway\'s cost field is not read');
    assert.strictEqual(openAiCompatibleUsage({ ...u, cost: 'lots' }, { baseUrl: 'https://openrouter.ai/api/v1' }).reported_usd, undefined);
    assert.ok(near(addUsage({ input: 1, reported_usd: 0.1 }, { input: 1, reported_usd: 0.2 }).reported_usd, 0.3));
    assert.strictEqual(addUsage({ input: 1, reported_usd: 0.1 }, { input: 1 }).reported_usd, undefined, 'half a bill is not the bill');
    assert.strictEqual(addUsage({ input: 1 }, { input: 1, reported_usd: 0.2 }).reported_usd, undefined);
});

// The run's receipt shows the price its cost was worked out on, never the network's marked-up card for that provider:
// with a 50 % markup and an owner override on OpenAI, an answer on a person's OpenAI key was shown at those prices.
t.test('an own-key run\'s receipt shows the price of the run\'s cost, not the network\'s marked-up one', async () => {
    const { createReceipts } = require('../server/exchange/receipts');
    const receipts = createReceipts({ db: h.db });
    const openai = await h.registry.getProvider('openai');
    await h.registry.upsertProvider({ ...openai, metadata: { ...(openai.metadata || {}), markup_percent: 50 } }, { origin: 'admin' });
    await h.registry.upsertModel({ provider_key: 'openai', model_key: 'listed', type: 'chat', status: 'active', cost: { in_per_mtok: 1000, out_per_mtok: 0 }, metadata: { owner_override: { cost: { in_per_mtok: 4000 } } } });
    assert.strictEqual((await h.pool.rateCardsFor('openai', 'listed')).in.unit_price_usd, 6000, 'the network\'s own card is marked up');
    try {
        // A model AI_PRICING_JSON prices ($2000 a million in): the receipt's price is that, and its cost is 100 tokens at it.
        await addKey('hal', 'openai', 'listed');
        let r = await ownRun('hal');
        assert.strictEqual(r.body.run.status, 'succeeded', r.text.slice(0, 600));
        let receipt = await receipts.forRun(r.body.run.id);
        assert.ok(receipt, 'the run has a receipt');
        assert.strictEqual(receipt.offer.provider, `byo:self:${people.hal}:openai`, 'answered on hal\'s own key');
        assert.deepStrictEqual(receipt.price, { in_per_mtok: 2000, out_per_mtok: 0, cached_per_mtok: 200, source: 'urn:openvibe:ai:unverified:pricing' });
        assert.ok(near(receipt.cost_usd, receipt.usage.tokens_in * receipt.price.in_per_mtok / 1e6), `cost ${receipt.cost_usd} is its tokens at its price`);
        assert.ok(near(receipt.cost_usd, 0.2));
        // A model AI_PRICING_JSON does not price costs the run 0: the receipt names no price, not the catalog's marked-up one.
        await addKey('hal', 'openai', 'cat-model');
        r = await ownRun('hal');
        assert.strictEqual(r.body.run.status, 'succeeded', r.text.slice(0, 600));
        receipt = await receipts.forRun(r.body.run.id);
        assert.deepStrictEqual(receipt.price, { in_per_mtok: null, out_per_mtok: null, cached_per_mtok: null, source: 'urn:openvibe:ai:unverified:unpriced' });
        assert.strictEqual(receipt.cost_usd, 0);
    } finally {
        await h.registry.upsertProvider(openai, { origin: 'admin' });
        await h.registry.upsertModel({ provider_key: 'openai', model_key: 'listed', type: 'chat', status: 'active', cost: { in_per_mtok: 1000, out_per_mtok: 0 }, metadata: {} });
    }
});

// A run that fails after the answer (the workflow found nothing usable in it) is priced as one that succeeded: the run's
// cost is what the answer cost the run, never what the key spent, and its receipt names the price that cost was worked
// out on. Max's run on his key was stored at the key's $0.10; a failed answer on a person's machine showed $2000 a million.
t.test('an own-key or own-machine run that fails after its answer costs the run what a success would, and its receipt agrees', async () => {
    const { createReceipts } = require('../server/exchange/receipts');
    const receipts = createReceipts({ db: h.db });
    const failedRun = (tk, extra = {}) => request(h.base, 'POST', '/api/v1/runs?wait=8000', { tok: tk, body: { workflow: 'ai.classify', input: { text: 'hello', labels: ['a', 'b'] }, ...extra } });
    const settled = async (r) => {
        assert.strictEqual(r.status, 201, r.text.slice(0, 400));
        assert.strictEqual(r.body.run.status, 'failed', r.text.slice(0, 600));
        assert.strictEqual(r.body.run.error.code, 'output.empty');
        const row = await h.db.prepare('SELECT cost_usd FROM runs WHERE id = ?').get(r.body.run.id);
        return { cost: Number(row.cost_usd), receipt: await receipts.forRun(r.body.run.id) };
    };
    // cat-model: AI_PRICING_JSON does not price it, so it costs the run 0; the key's own row still carries its $0.10.
    await addKey('max', 'openai', 'cat-model');
    let { cost, receipt } = await settled(await failedRun(tok('max')));
    assert.deepStrictEqual(await costs('max', 'openai'), [0.1], 'the key\'s row carries what the key spent (its daily limit reads it)');
    assert.strictEqual(cost, 0, 'the run\'s own cost is not the key\'s spend');
    assert.strictEqual(receipt.cost_usd, 0);
    assert.deepStrictEqual(receipt.price, { in_per_mtok: null, out_per_mtok: null, cached_per_mtok: null, source: 'urn:openvibe:ai:unverified:unpriced' });
    // listed: AI_PRICING_JSON prices it at $2000 a million in, so 100 tokens cost the run $0.20, and the receipt says so.
    await addKey('max', 'openai', 'listed');
    ({ cost, receipt } = await settled(await failedRun(tok('max'))));
    assert.ok(near(cost, 0.2), `cost ${cost}`);
    assert.deepStrictEqual(receipt.price, { in_per_mtok: 2000, out_per_mtok: 0, cached_per_mtok: 200, source: 'urn:openvibe:ai:unverified:pricing' });
    assert.ok(near(receipt.cost_usd, receipt.usage.tokens_in * receipt.price.in_per_mtok / 1e6), `cost ${receipt.cost_usd} is its tokens at its price`);
    // A person's own machine costs the run 0, whatever AI_PRICING_JSON says of its model: no price, failed or not.
    const svc = token('chat', [...ALL, 'ai.credential.manage']);
    const put = await request(h.base, 'PUT', `/api/v1/credentials/${people.nia}`, { tok: svc, body: { provider: 'link', machine: 'dev_01M5YGM39VC2RRGDQPRD6D4SHD', models: { chat: 'listed' } } });
    assert.strictEqual(put.status, 200, put.text);
    ({ cost, receipt } = await settled(await failedRun(svc, { credential: { subject: people.nia } })));
    assert.strictEqual(receipt.offer.provider, `byo:chat:${people.nia}`, 'answered on nia\'s machine');
    assert.strictEqual(receipt.usage.tokens_in, 100);
    assert.strictEqual(cost, 0);
    assert.strictEqual(receipt.cost_usd, 0);
    assert.deepStrictEqual(receipt.price, { in_per_mtok: null, out_per_mtok: null, cached_per_mtok: null, source: null }, 'the price of a machine\'s answer is none, as when it succeeds');
});

t.test('shutdown', async () => { if (h) await h.stop(); });

t.run();
