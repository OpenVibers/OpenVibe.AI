// ov-test: own-process
'use strict';
/**
 * Private AI (the plan of 2026-11-06, "Product lines and features", item 2):
 *
 *   - the privacy label comes from the facts: zero retention and no training is private, a community machine is
 *     community, an undeclared policy is anonymized, and the host's own deployment (metadata.local) is private;
 *   - the catalog offers carry that label, so the Exchange shows the same one the router uses;
 *   - a preset that asks for private and finds no offer refuses with a plain message, before any provider is
 *     called, and never falls back to an offer that keeps or trains on the prompt;
 *   - a developer key's saved "default" preset applies to requests that name none (the strict-privacy switch on
 *     a key), a request's own max_price included, and a service may set and read a person's presets with on_behalf_of.
 *
 * The upstreams replay an answer; their calls are counted, so a refusal that still called one would fail.
 */
const assert = require('assert');
const http = require('http');
const { boot, request, token, suite, ALL } = require('./helpers');

const t = suite('exchange-private');
const service = token('exchange', [...ALL]);
const PRJ = 'prj_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const key = token('key', ['ai.app.run', 'ai.run.create'], { sub: 'app:app_01JAB2C3D4E5F6G7H8J9K0MNPQ', actorType: 'app', ns: [PRJ, `app.${PRJ}.*`], extra: { project_id: PRJ, env: 'production' } });
const DANA = 'usr_01JAB2C3D4E5F6G7H8J9K0MNP1';

const upstreams = {};
const calls = (name) => upstreams[name].calls.length;

function answer(text) {
    return {
        id: 'chatcmpl-test', object: 'chat.completion', created: 1762400000, model: 'm',
        choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    };
}

async function fakeUpstream(name) {
    const state = { calls: [], url: null };
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            state.calls.push({ url: req.url, body: raw });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(answer(`${name} answered`)));
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    state.url = `http://127.0.0.1:${server.address().port}`;
    state.close = () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); });
    upstreams[name] = state;
    return state;
}

async function makeProvider({ key: k, upstream, metadata = {}, data_policy = null, cost = [0.2, 0.6] } = {}) {
    const made = await request(h.base, 'POST', '/api/v1/providers', {
        tok: service,
        body: {
            key: k, kind: 'openai', base_url: `${upstream.url}/v1`, auth_mode: 'none',
            capabilities: ['chat', 'complete', 'tools', 'json'], default_model: 'm',
            provider_access: 'OWN_DEPLOYMENT', metadata: { ...(data_policy ? { data_policy } : {}), ...metadata },
        },
    });
    assert.strictEqual(made.status, 201, made.text);
    const model = await request(h.base, 'POST', '/api/v1/models', {
        tok: service,
        body: {
            provider_key: k, model_key: 'm', type: 'chat', status: 'active', context_window: 32768, max_output: 4096,
            supports: { json: true, tools: true, streaming: true, vision: false },
            cost: { in_per_mtok: cost[0], out_per_mtok: cost[1], cached_per_mtok: cost[0] / 10, source: 'https://example.com/pricing', verified_at: '2026-11-01' },
            metadata: { org: 'acme', model: 'm', tier: 'balanced', listed: true, synced_at: '2026-11-01T00:00:00.000Z' },
        },
    });
    assert.strictEqual(model.status, 201, model.text);
}

const post = (body) => request(h.base, 'POST', '/v1/chat/completions', { tok: service, body });

let h;

t.test('boot: a provider that declares nothing, a private one, a community machine and the host’s own deployment', async () => {
    h = await boot({ env: { AI_MODEL_CATALOG: '1', AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0', AI_LOCAL_LLM_URL: '', AI_FREE_PROVIDERS: 'open,private', AI_FREE_MAX_OUTPUT_PRICE_USD_PER_MTOK: '5' } });
    for (const name of ['open', 'private', 'community']) await fakeUpstream(name);
    await makeProvider({ key: 'open', upstream: upstreams.open });
    await makeProvider({
        key: 'private', upstream: upstreams.private,
        data_policy: { trains: false, training: false, retention: 'none', trust: 'first-party' },
        cost: [0.5, 1.5],
    });
    // A community machine: a person's hardware, prepaid, which sees the prompt.
    await makeProvider({
        key: 'community', upstream: upstreams.community, cost: [0, 0],
        metadata: { community: true, paid: false },
        data_policy: { trains: null, retention: null, trust: 'community' },
    });
});

t.test('the catalog offers carry the privacy label, from the same facts the router uses', async () => {
    const res = await request(h.base, 'GET', '/api/v1/exchange/catalog', { tok: service });
    assert.strictEqual(res.status, 200, res.text);
    const offers = res.body.models.flatMap((m) => m.offers);
    const labelOf = (provider) => {
        const o = offers.find((x) => x.provider === provider);
        return o && o.privacy && o.privacy.label;
    };
    assert.strictEqual(labelOf('private'), 'private', 'zero retention and no training is private');
    const privacy = require('../server/exchange/privacy');
    assert.strictEqual(privacy.labelFor({ record: { metadata: { local: true } } }).label, 'private', 'the host’s own deployment is private');
    assert.strictEqual(labelOf('community'), 'community', 'a person’s machine is community');
    assert.strictEqual(labelOf('open'), 'anonymized', 'a provider that declares nothing is anonymized');
});

t.test('strict privacy answers from a private offer, and the community machine is never used', async () => {
    const before = { open: calls('open'), community: calls('community') };
    const r = await post({ model: 'openvibe/auto', preset: 'private', messages: [{ role: 'user', content: 'hello' }] });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.body.x_openvibe.provider, 'private', 'the private offer answered');
    assert.strictEqual(r.body.x_openvibe.privacy, 'private');
    assert.deepStrictEqual({ open: calls('open'), community: calls('community') }, before, 'neither the community machine nor the provider that declares nothing was called');
});

t.test('strict privacy refuses with a plain message when no private offer can answer', async () => {
    // Neither private offer runs in the EU: the strict profile has nothing to answer with, and it is refused
    // rather than answered by an offer that keeps or trains on the prompt.
    const before = { open: calls('open'), private: calls('private'), community: calls('community') };
    const r = await post({
        model: 'openvibe/auto',
        preset: { name: 'strict-eu', policy: { data_policy: 'private', community: false, region: ['eu'] } },
        messages: [{ role: 'user', content: 'a secret' }],
    });
    assert.strictEqual(r.status, 503, r.text);
    assert.strictEqual(r.body.error.code, 'policy.privacy_unavailable');
    assert.match(r.body.error.message, /Strict privacy is on/);
    assert.match(r.body.error.message, /does not fall back/);
    assert.deepStrictEqual({ open: calls('open'), private: calls('private'), community: calls('community') }, before, 'no provider was called');
});

t.test('a run names the preset by name and the router resolves the one policy', async () => {
    const r = await request(h.base, 'POST', '/api/v1/runs?wait=10000', {
        tok: service,
        body: { workflow: 'ai.complete', input: { messages: [{ role: 'user', content: 'hello' }] }, options: { preset: { name: 'private' } } },
    });
    assert.strictEqual(r.status, 201, r.text);
    const run = r.body.run;
    assert.strictEqual(run.status, 'succeeded', JSON.stringify(run.error));
    assert.strictEqual(run.provenance.provider, 'private', 'the private offer answered');
    assert.strictEqual(run.explain.privacy.label, 'private', 'the run’s own explain carries the label');
});

t.test('a caller’s own data_policy, without a preset, is enforced: on the run, in its options, and with a model named', async () => {
    const run = (body) => request(h.base, 'POST', '/api/v1/runs?wait=10000', { tok: service, body: { workflow: 'ai.complete', ...body } });
    const ask = (n) => ({ messages: [{ role: 'user', content: `a private thing, number ${n}` }] });
    const before = { open: calls('open'), community: calls('community') };
    for (const [n, body] of [{ data_policy: 'private', input: ask(1) }, { options: { data_policy: 'private' }, input: ask(2) }].entries()) {
        const r = await run(body);
        assert.strictEqual(r.status, 201, r.text);
        assert.strictEqual(r.body.run.status, 'succeeded', JSON.stringify(r.body.run.error));
        assert.strictEqual(r.body.run.provenance.provider, 'private', `form ${n + 1}: the private offer answered`);
        assert.strictEqual(r.body.run.explain.privacy.label, 'private');
    }
    // A preset of the caller's beside it: the stricter of the two holds, and with nothing that fits the run is refused.
    const none = await run({ data_policy: 'private', options: { preset: { name: 'eu', policy: { region: ['eu'] } } }, input: ask(3) });
    assert.notStrictEqual(none.body.run && none.body.run.status, 'succeeded', 'no private offer in the EU: refused, not answered elsewhere');
    assert.deepStrictEqual({ open: calls('open'), community: calls('community') }, before, 'no offer that may keep or train on it was called');
    const bad = await run({ data_policy: 'secret', input: ask(4) });
    assert.strictEqual(bad.status, 422, 'a word that is no policy is refused, never ignored');
});

t.test('a developer key’s default preset is strict privacy for every request that names none', async () => {
    // With no default, the key's free run uses the community machine (the only free offer that answers a
    // long-enough answer; the host's short-text model is not offered above 800 tokens).
    const before = calls('community');
    const plain = await request(h.base, 'POST', '/v1/chat/completions', { tok: key, body: { model: 'openvibe/auto', max_tokens: 2000, messages: [{ role: 'user', content: 'hello' }] } });
    assert.strictEqual(plain.status, 200, plain.text);
    assert.strictEqual(plain.body.x_openvibe.provider, 'community');
    assert.strictEqual(plain.body.x_openvibe.privacy, 'community');

    const stored = await request(h.base, 'POST', '/api/v1/presets', {
        tok: key, body: { name: 'default', policy: { data_policy: 'private', community: false } },
    });
    assert.strictEqual(stored.status, 201, stored.text);
    assert.strictEqual(stored.body.preset.owner.type, 'project', 'a key writes its project’s preset');
    // The key now asks for nothing, and its request is refused rather than answered by the community machine.
    const r = await request(h.base, 'POST', '/v1/chat/completions', { tok: key, body: { model: 'openvibe/auto', max_tokens: 2000, messages: [{ role: 'user', content: 'hello' }] } });
    assert.strictEqual(r.status, 503, r.text);
    assert.strictEqual(r.body.error.code, 'policy.privacy_unavailable');

    // The service token has no default of its own: its requests are not made strict by the key's choice.
    const svc = await post({ model: 'openvibe/auto', messages: [{ role: 'user', content: 'hello' }] });
    assert.strictEqual(svc.status, 200, svc.text);
    assert.ok(svc.body.x_openvibe.provider, 'the service still answers');
});

t.test('a key’s strict privacy holds when its request sends only a max_price, on both Exchange routes', async () => {
    // The key's default preset from the test before is still saved: strict privacy is on.
    const before = { open: calls('open'), community: calls('community') };
    // The key acts as its project: its runs are the project's.
    const runsOf = () => h.db.prepare('SELECT id, options FROM runs WHERE requester_id = ? ORDER BY created_at DESC, id DESC').all(PRJ);
    const routes = [
        ['/v1/chat/completions', { model: 'openvibe/auto', max_tokens: 2000, max_price: 5, messages: [{ role: 'user', content: 'a private thing' }] }],
        ['/v1/messages', { model: 'openvibe/auto', max_tokens: 2000, max_price: 5, messages: [{ role: 'user', content: 'another private thing' }] }],
    ];
    for (const [route, body] of routes) {
        const had = new Set((await runsOf()).map((row) => row.id));
        const r = await request(h.base, 'POST', route, { tok: key, body });
        const code = r.body && r.body.error && r.body.error.code;
        if (r.status === 200) {
            assert.strictEqual((r.body.x_openvibe || {}).privacy, 'private', `${route}: only a private offer may answer`);
        } else {
            assert.strictEqual(code, 'policy.privacy_unavailable', `${route}: refused for privacy, not for the price: ${r.text}`);
        }
        const made = (await runsOf()).filter((row) => !had.has(row.id));
        assert.strictEqual(made.length, 1, `${route}: the request made one run`);
        const options = JSON.parse(made[0].options);
        assert.ok(options.preset, `${route}: the run carries the key’s default preset`);
        assert.strictEqual(options.preset.policy.data_policy, 'private', `${route}: the stored policy keeps strict privacy`);
        assert.strictEqual(options.preset.policy.community, false, `${route}: and keeps the community machine out`);
        assert.strictEqual(options.preset.policy.max_price, 5, `${route}: with the request’s own cap on top`);
    }
    assert.deepStrictEqual({ open: calls('open'), community: calls('community') }, before, 'no offer that may keep or train on the prompt was called');
});

t.test('a key’s strict privacy holds on the developer-app routes too (/api/v1/chat, generate, …), even when the request asks for less', async () => {
    // The key's default preset from the tests before is still saved: strict privacy is on.
    const before = { open: calls('open'), community: calls('community') };
    const runsOf = () => h.db.prepare('SELECT id, options FROM runs WHERE requester_id = ? ORDER BY created_at DESC, id DESC').all(PRJ);
    const ops = [
        ['chat', { messages: [{ role: 'user', content: 'a private chat' }] }],
        ['generate', { prompt: 'a private prompt' }],
        ['summarize', { text: 'a private text to summarize, long enough to be one.' }],
        ['classify', { text: 'a private text', labels: ['yes', 'no'] }],
        ['extract', { text: 'a private text', schema: { type: 'object' } }],
        // A request that asks for a weaker data policy: the key's switch is the floor, not a default to talk down.
        ['chat', { messages: [{ role: 'user', content: 'a private chat, asked as community' }], options: { data_policy: 'community', community: true } }],
        ['generate', { prompt: 'a private prompt, asked as anonymized', options: { data_policy: 'anonymized' } }],
    ];
    for (const [op, body] of ops) {
        const had = new Set((await runsOf()).map((row) => row.id));
        const r = await request(h.base, 'POST', `/api/v1/${op}?wait=10000`, { tok: key, body });
        const run = r.body && r.body.run;
        const code = (run && run.error && run.error.code) || (r.body && r.body.code);
        if (run && run.status === 'succeeded') {
            assert.strictEqual(run.explain.privacy.label, 'private', `${op}: only a private offer may answer: ${r.text}`);
        } else {
            assert.strictEqual(code, 'policy.privacy_unavailable', `${op}: refused for privacy: ${r.text}`);
        }
        const made = (await runsOf()).filter((row) => !had.has(row.id));
        assert.strictEqual(made.length, 1, `${op}: the request made one run`);
        const options = JSON.parse(made[0].options);
        assert.ok(options.preset, `${op}: the run carries the key’s default preset`);
        assert.strictEqual(options.preset.name, 'default', `${op}: by its name`);
        assert.strictEqual(options.preset.policy.data_policy, 'private', `${op}: the stored policy keeps strict privacy`);
        assert.strictEqual(options.preset.policy.community, false, `${op}: and keeps the community machine out`);
    }
    // The Exchange route passes a request's data_policy on the same way: it cannot talk the switch down either.
    const had = new Set((await runsOf()).map((row) => row.id));
    const asked = await request(h.base, 'POST', '/v1/chat/completions', { tok: key, body: { model: 'openvibe/auto', max_tokens: 2000, data_policy: 'community', messages: [{ role: 'user', content: 'hello' }] } });
    assert.strictEqual(asked.status, 503, asked.text);
    assert.strictEqual(asked.body.error.code, 'policy.privacy_unavailable');
    const made = (await runsOf()).filter((row) => !had.has(row.id));
    assert.strictEqual(made.length, 1, 'the Exchange request made one run');
    assert.strictEqual(JSON.parse(made[0].options).preset.policy.data_policy, 'private', 'and its stored policy keeps strict privacy');
    assert.deepStrictEqual({ open: calls('open'), community: calls('community') }, before, 'no offer that may keep or train on the prompt was called');
});

t.test('beside strict privacy, only an offer that meets it counts toward a price refusal', async () => {
    const before = { open: calls('open'), private: calls('private'), community: calls('community') };
    // No private offer runs in the EU at any price: a higher cap would not help, so the refusal is for privacy,
    // even though offers that keep or train on the prompt are dearer than the cap.
    const eu = await post({
        model: 'openvibe/auto', max_price: 0.1,
        preset: { name: 'strict-eu', policy: { data_policy: 'private', community: false, region: ['eu'] } },
        messages: [{ role: 'user', content: 'a secret' }],
    });
    assert.strictEqual(eu.status, 503, eu.text);
    assert.strictEqual(eu.body.error.code, 'policy.privacy_unavailable', `not told to raise the price: ${eu.text}`);
    // Private offers are dearer than the cap: that is a price refusal, and the offers and the cheapest price it
    // names are private ones, never the cheaper "open" one (0.6) that keeps or trains on the prompt.
    const cheap = await post({ model: 'openvibe/auto', max_price: 0.1, preset: 'private', messages: [{ role: 'user', content: 'a secret' }] });
    assert.strictEqual(cheap.status, 400, cheap.text);
    assert.strictEqual(cheap.body.error.code, 'ai.max_price_exceeded', cheap.text);
    const message = cheap.body.error.message;
    // The detail's own fields come first (the explain after them may be cut off with the message).
    const details = JSON.parse(message.slice(message.indexOf('{'), message.indexOf(',"explain"')) + '}');
    const named = details.excluded.map((x) => x.provider);
    assert.ok(named.includes('private'), `the private offer is named: ${message}`);
    assert.ok(!named.includes('open'), `an offer that keeps or trains on the prompt is not named: ${message}`);
    const prices = details.excluded.map((x) => Number(/over_max_price \(([0-9.]+) >/.exec(x.reason)[1]));
    assert.strictEqual(details.lowest_price, Math.min(...prices), 'the cheapest price named is one of those offers');
    assert.ok(message.includes(`the cheapest offer is ${details.lowest_price} USD/Mtok`), message);
    assert.deepStrictEqual({ open: calls('open'), private: calls('private'), community: calls('community') }, before, 'no provider was called');
});

t.test('a service sets and reads a person’s presets with on_behalf_of (the Exchange’s key switch)', async () => {
    const stored = await request(h.base, 'POST', '/api/v1/presets', {
        tok: service, body: { on_behalf_of: DANA, name: 'default', policy: { data_policy: 'private', community: false } },
    });
    assert.strictEqual(stored.status, 201, stored.text);
    assert.deepStrictEqual(stored.body.preset.owner, { type: 'user', id: DANA });
    const read = await request(h.base, 'GET', `/api/v1/presets?on_behalf_of=${DANA}`, { tok: service });
    assert.strictEqual(read.status, 200, read.text);
    assert.ok(read.body.presets.some((p) => p.name === 'default' && p.policy.data_policy === 'private'));
    const removed = await request(h.base, 'DELETE', '/api/v1/presets/default', { tok: service, body: { on_behalf_of: DANA } });
    assert.strictEqual(removed.status, 200, removed.text);
    assert.strictEqual(removed.body.removed, true);
});

t.test('the same switch reaches a project’s keys (a project acts as itself, not as a person)', async () => {
    const stored = await request(h.base, 'POST', '/api/v1/presets', {
        tok: service, body: { on_behalf_of: { type: 'project', id: PRJ }, name: 'default', policy: { data_policy: 'private', community: false } },
    });
    assert.strictEqual(stored.status, 201, stored.text);
    assert.deepStrictEqual(stored.body.preset.owner, { type: 'project', id: PRJ });
    const read = await request(h.base, 'GET', `/api/v1/presets?on_behalf_of=${PRJ}`, { tok: service });
    assert.strictEqual(read.status, 200, read.text);
    assert.ok(read.body.presets.some((p) => p.name === 'default' && p.scope === 'owner'));
    // A project's request that names nothing is strict from now on: the community machine is refused.
    const refused = await request(h.base, 'POST', '/v1/chat/completions', { tok: key, body: { model: 'openvibe/auto', max_tokens: 2000, messages: [{ role: 'user', content: 'hello' }] } });
    assert.strictEqual(refused.status, 503, refused.text);
    assert.strictEqual(refused.body.error.code, 'policy.privacy_unavailable');
    await request(h.base, 'DELETE', '/api/v1/presets/default', { tok: service, body: { on_behalf_of: { type: 'project', id: PRJ } } });
});

t.test('only a first-party service names whom it acts for: an app key may not touch another person or project', async () => {
    const OTHER_PRJ = 'prj_01JAB2C3D4E5F6G7H8J9K0MNZZ';
    const asPerson = await request(h.base, 'POST', '/api/v1/presets', {
        tok: key, body: { on_behalf_of: DANA, name: 'default', policy: { data_policy: 'standard', community: true } },
    });
    assert.strictEqual(asPerson.status, 403, asPerson.text);
    assert.ok(asPerson.text.includes('capability.denied'), asPerson.text);
    const otherProject = await request(h.base, 'POST', '/api/v1/presets', {
        tok: key, body: { on_behalf_of: { type: 'project', id: OTHER_PRJ }, name: 'default', policy: { data_policy: 'standard', community: true } },
    });
    assert.strictEqual(otherProject.status, 403, otherProject.text);
    const readOther = await request(h.base, 'GET', `/api/v1/presets?on_behalf_of=${DANA}`, { tok: key });
    assert.strictEqual(readOther.status, 403, 'nor read them');
    const ownProject = await request(h.base, 'POST', '/api/v1/presets', {
        tok: key, body: { on_behalf_of: { type: 'project', id: PRJ }, name: 'noted', policy: { data_policy: 'private', community: false } },
    });
    assert.strictEqual(ownProject.status, 201, 'naming its own project is still fine: ' + ownProject.text);
    await request(h.base, 'DELETE', '/api/v1/presets/noted', { tok: key, body: { on_behalf_of: { type: 'project', id: PRJ } } });
});

t.test('a cached answer keeps its preset: a run turned strict never gets back what an offer outside it said before', async () => {
    // The cache key is the same one for a request's own preset and a key's saved default (runs.js resolves both into
    // the run's preset policy first); the service's runs show it without the presets the tests before saved.
    // The summary's route asks the offer that declares nothing first, and the private one after it; both summarize.
    for (const k of ['open', 'private']) {
        const up = await request(h.base, 'PATCH', `/api/v1/providers/${k}`, { tok: service, body: { capabilities: ['chat', 'complete', 'tools', 'json', 'summarize'] } });
        assert.strictEqual(up.status, 200, up.text);
    }
    const route = await request(h.base, 'POST', '/api/v1/routes/default.chat/versions', { tok: service, body: { primary: { provider: 'open', model: 'm' }, fallbacks: [{ provider: 'private', model: 'm' }] } });
    assert.strictEqual(route.status, 201, route.text);
    const ask = (options) => request(h.base, 'POST', '/api/v1/runs?wait=10000', {
        tok: service, body: { workflow: 'ai.summarize', input: { text: 'the same private text to summarize, long enough to be one.' }, ...(options ? { options } : {}) },
    });
    // While the private offer is off, the offer that declares nothing answers, and its answer is cached.
    assert.strictEqual((await request(h.base, 'POST', '/api/v1/providers/private/disable', { tok: service })).status, 200);
    const first = await ask();
    assert.strictEqual((await request(h.base, 'POST', '/api/v1/providers/private/enable', { tok: service })).status, 200);
    assert.strictEqual(first.body.run && first.body.run.status, 'succeeded', first.text);
    assert.strictEqual(first.body.run.provenance.provider, 'open', 'with no preset, the offer that declares nothing answered');
    const again = await ask();
    assert.strictEqual(again.body.run.status, 'cached', 'the same request is served from the cache: ' + again.text);

    const strict = await ask({ preset: { name: 'private' } });
    const run = strict.body && strict.body.run;
    assert.notStrictEqual(run && run.status, 'cached', 'the answer cached without the preset is not given back: ' + strict.text);
    assert.strictEqual(run.status, 'succeeded', strict.text);
    assert.strictEqual(run.provenance.provider, 'private', 'a private offer answered');
    // Under the same preset the cache still works: the private answer is served again, and the plain run keeps its own.
    const strictAgain = await ask({ preset: { name: 'private' } });
    assert.strictEqual(strictAgain.body.run.status, 'cached', strictAgain.text);
    assert.strictEqual(strictAgain.body.run.provenance.cached_from, run.id, 'the private answer, not the earlier one');
    const plainAgain = await ask();
    assert.strictEqual(plainAgain.body.run.status, 'cached', plainAgain.text);
    assert.strictEqual(plainAgain.body.run.provenance.cached_from, first.body.run.id, 'a run with no preset keys as it always has');
});

t.test('shutdown', async () => {
    await h.stop();
    for (const name of Object.keys(upstreams)) await upstreams[name].close();
});

if (require.main === module) t.run();
