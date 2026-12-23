'use strict';
/**
 * A gateway is private only when its routing holds every upstream (provider-privacy-1209.md:33): OpenRouter passes a
 * prompt on to providers it picks, and to the next one when the first fails, so its own declared "keeps nothing,
 * trains on nothing" is not theirs. Only the record's routing { zdr: true, data_collection: 'deny' }, which goes
 * with every call and no offer can turn off, makes it so.
 *
 *   - the catalog label, the private preset, the compat zdr / data_collection request, the private-data fence and
 *     the "prefer no-train" order all read the same rule;
 *   - a person's own gateway key is sent without that routing, so its answer is never private by the house record.
 *
 * The upstreams replay an answer and count their calls, so a refusal that still called one fails.
 */
const assert = require('assert');
const http = require('http');
const { boot, request, token, suite, ALL } = require('./helpers');
const { createKeys } = require('../server/platform/keys');
const privacy = require('../server/exchange/privacy');
const traits = require('../server/providers/traits');

const t = suite('gateway-privacy');
const service = token('exchange', [...ALL]);
const PRIVATE = { trains: false, training: false, retention: 'none', trust: 'first-party' };
const HELD = { zdr: true, data_collection: 'deny' };

const upstreams = {};
const calls = (name) => upstreams[name].calls.length;

async function fakeUpstream(name) {
    const state = { calls: [] };
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            state.calls.push(JSON.parse(raw || '{}'));
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ id: 'c', object: 'chat.completion', created: 1762400000, model: 'm',
                choices: [{ index: 0, message: { role: 'assistant', content: `${name} answered` }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    state.url = `http://127.0.0.1:${server.address().port}`;
    state.close = () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); });
    upstreams[name] = state;
}

async function makeProvider(key, metadata, cost) {
    const made = await request(h.base, 'POST', '/api/v1/providers', { tok: service, body: {
        key, kind: 'openai', base_url: `${upstreams[key].url}/v1`, auth_mode: 'none',
        capabilities: ['chat', 'complete', 'json'], default_model: 'm', provider_access: 'OWN_DEPLOYMENT', metadata,
    } });
    assert.strictEqual(made.status, 201, made.text);
    const model = await request(h.base, 'POST', '/api/v1/models', { tok: service, body: {
        provider_key: key, model_key: 'm', type: 'chat', status: 'active', context_window: 32768, max_output: 4096,
        supports: { json: true, tools: false, streaming: true, vision: false },
        cost: { in_per_mtok: cost[0], out_per_mtok: cost[1], cached_per_mtok: cost[0] / 10, source: 'https://example.com/pricing', verified_at: '2026-11-01' },
        metadata: { org: 'acme', model: 'm', tier: 'balanced', listed: true, synced_at: '2026-11-01T00:00:00.000Z' },
    } });
    assert.strictEqual(model.status, 201, model.text);
}

let h;
let appKey;

t.test('boot: a gateway that only declares private, a gateway whose routing holds it, and a direct private provider', async () => {
    h = await boot({ env: { AI_MODEL_CATALOG: '1', AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0', AI_LOCAL_LLM_URL: '',
        AI_FREE_PROVIDERS: 'opengw,heldgw,direct', AI_FREE_MAX_OUTPUT_PRICE_USD_PER_MTOK: '5' } });
    for (const name of ['opengw', 'heldgw', 'direct']) await fakeUpstream(name);
    // The cheapest offer, so the router would pick it first if the declared policy were enough. (Not keyed
    // `openrouter`: that is the seeded record; detection by key and host is checked below.)
    await makeProvider('opengw', { gateway: true, data_policy: PRIVATE }, [0.01, 0.02]);
    await makeProvider('heldgw', { gateway: true, data_policy: PRIVATE, routing: HELD }, [0.3, 0.9]);
    await makeProvider('direct', { data_policy: PRIVATE }, [0.5, 1.5]);
    appKey = (await createKeys({ db: h.db }).create('usr_01JAB2C3D4E5F6G7H8J9K0MNPQ', { name: 'gw', monthly_cap_usd: 2, allowed_models: [] })).secret;
});

t.test('the catalog labels an unheld gateway anonymized, and a held one private', async () => {
    const res = await request(h.base, 'GET', '/api/v1/exchange/catalog', { tok: service });
    assert.strictEqual(res.status, 200, res.text);
    const offers = res.body.models.flatMap((m) => m.offers);
    const of = (p) => (offers.find((o) => o.provider === p) || {}).privacy;
    assert.deepStrictEqual([of('opengw').label, of('opengw').known, of('opengw').retention, of('opengw').training],
        ['anonymized', false, null, null], 'its own "keeps nothing" is not its upstreams\'');
    assert.strictEqual(of('heldgw').label, 'private', 'zdr and deny go with every call');
    assert.strictEqual(of('direct').label, 'private', 'a direct provider is unchanged');
});

t.test('the private preset never sends to the unheld gateway, however cheap', async () => {
    for (let i = 0; i < 3; i++) {
        const r = await request(h.base, 'POST', '/v1/chat/completions', { tok: service,
            body: { model: 'openvibe/auto', preset: 'private', messages: [{ role: 'user', content: 'a secret' }] } });
        assert.strictEqual(r.status, 200, r.text);
        assert.notStrictEqual(r.body.x_openvibe.provider, 'opengw');
        assert.strictEqual(r.body.x_openvibe.privacy, 'private');
    }
    assert.strictEqual(calls('opengw'), 0, 'the unheld gateway was never called');
});

t.test('a compat request for zdr and deny refuses the unheld gateway and reaches the held one with its routing', async () => {
    const ask = (only) => request(h.base, 'POST', '/v1/chat/completions', { tok: appKey,
        body: { model: 'acme/m', provider: { only, zdr: true, data_collection: 'deny' }, messages: [{ role: 'user', content: 'hello' }] } });
    const refused = await ask(['opengw']);
    assert.strictEqual(refused.status, 503, refused.text);
    assert.strictEqual(calls('opengw'), 0, 'refused before any call');
    const held = await ask(['heldgw']);
    assert.strictEqual(held.status, 200, held.text);
    const sent = upstreams.heldgw.calls.at(-1).provider || {};
    assert.deepStrictEqual([sent.zdr, sent.data_collection], [true, 'deny'], 'the label matches what was sent');
});

t.test('the private-data fence, the no-train order and a person\'s own key read the same rule', async () => {
    const declared = { key: 'openrouter', kind: 'openai', base_url: 'https://openrouter.ai/api/v1', metadata: { data_policy: PRIVATE } };
    const held = { ...declared, metadata: { ...declared.metadata, routing: HELD } };
    const byHost = { key: 'router2', kind: 'openai', base_url: 'https://eu.openrouter.ai/api/v1', metadata: { data_policy: PRIVATE } };
    const direct = { key: 'direct', kind: 'openai', base_url: 'https://api.example.com/v1', metadata: { data_policy: PRIVATE } };
    assert.strictEqual(traits.trainsOrRetains(declared), true, 'private data does not go to an unheld gateway');
    assert.strictEqual(traits.trainsOrRetains(held), false);
    assert.strictEqual(traits.trainsOrRetains(byHost), true, 'known by its host, whatever its key');
    assert.strictEqual(traits.trainsOrRetains(direct), false);
    assert.strictEqual(traits.trainingRank(declared), 1, 'not known to never train');
    assert.strictEqual(traits.trainingRank(held), 0);
    for (const routing of [{ zdr: true }, { data_collection: 'deny' }, { zdr: 'true', data_collection: 'deny' }, [HELD], 'zdr']) {
        const half = { ...declared, metadata: { ...declared.metadata, routing } };
        assert.strictEqual(privacy.labelFor({ record: half }).label, 'anonymized', `half-held routing ${JSON.stringify(routing)}`);
    }
    assert.strictEqual(privacy.labelFor({ record: held }).label, 'private');
    // A person's own OpenRouter key: the receipt reads the house record, but that call carried none of its routing.
    const own = privacy.labelFor({ record: held, credential: { provider: 'openrouter' } });
    assert.deepStrictEqual([own.label, own.known], ['anonymized', false]);
    assert.strictEqual(privacy.labelFor({ record: direct, credential: { provider: 'deepseek' } }).label, 'private', 'a direct provider is unchanged');
    assert.strictEqual(privacy.labelFor({ record: held, credential: { provider: 'link' } }).label, 'private', 'a person\'s own machine is unchanged');
});

t.test('shutdown', async () => {
    await h.stop();
    for (const name of Object.keys(upstreams)) await upstreams[name].close();
});

if (require.main === module) t.run();
