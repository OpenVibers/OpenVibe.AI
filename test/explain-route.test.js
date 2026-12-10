'use strict';
/**
 * GET /api/v1/admin/console/aliases/:alias/route: the order an alias would try, and why, with no model call and no
 * write (server/routing/alias-plan.js; ctx.planOnly in the pool's execute()).
 *
 *   - the endpoint answers an order (provider, model, why) and the router's explanation for an alias;
 *   - no fake provider receives a request, and no table changes: incumbents, metrics, circuits, the request log,
 *     usage and runs keep every row as it was;
 *   - ?evidence=on plans with measured evidence while the flag is off (and =off without it), never changing the flag;
 *   - a dry-run choose answers the decision a real one would make and upserts no incumbent, draws no exploration;
 *   - with the flag on, the plan's first offer is the one a real chat completion then uses;
 *   - unknown aliases and bad counts are refused with their reason; non-staff callers are refused;
 *   - execute() refuses a plan for a personal key, own keys, a task choice or community capacity.
 */
const assert = require('assert');
const { suite, boot, request, token, seamServer, ALL } = require('./helpers');
const { testDb } = require('./db');
const { createProviderMetrics } = require('../server/providers/metrics');
const { createRoutingEvidence } = require('../server/providers/evidence');
const aliasPlan = require('../server/routing/alias-plan');

const t = suite('explain-route');
const staff = token('exchange', ['ai.usage.read']);
const service = token('live', ALL);
const runner = token('live', ['ai.run.create', 'ai.run.read']);
const PRJ = 'prj_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const app = token('app', ['ai.app.run', 'ai.usage.read'], { sub: `app:app_${PRJ.slice(4)}`, actorType: 'app', ns: [PRJ, `app.${PRJ}.*`], extra: { project_id: PRJ, env: 'production' } });
const CLOCK = { now: () => Date.parse('2026-12-10T00:00:00.000Z') };
const ROUTE = (alias, query = '') => `/api/v1/admin/console/aliases/${encodeURIComponent(alias)}/route${query}`;

const answer = (model) => () => ({
    id: `chatcmpl-${model}`, object: 'chat.completion', created: 1765324800, model,
    choices: [{ index: 0, message: { role: 'assistant', content: `from ${model}` }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
});

/**
 * Two managed offers on OpenAI-shaped fakes, a cheap one and a dearer one, and (`down`) a cheaper third with no key.
 * The catalogue's seeded providers are removed, so the router has these offers and no way out of the test.
 */
async function offers(h, { down = false } = {}) {
    const fakes = { cheapo: await seamServer(answer('m-cheap')), pricey: await seamServer(answer('m-dear')), downy: await seamServer(answer('m-down')) };
    const ours = ['cheapo', 'pricey', ...(down ? ['downy'] : [])];
    const keep = ours.map((k) => `'${k}'`).join(', ');
    await h.db.prepare(`DELETE FROM models WHERE provider_key NOT IN (${keep})`).run();
    await h.db.prepare(`DELETE FROM provider_model_syncs WHERE provider_key NOT IN (${keep})`).run();
    await h.db.prepare(`DELETE FROM providers WHERE key NOT IN (${keep})`).run();
    const make = async (key, model, price) => {
        const p = await request(h.base, 'POST', '/api/v1/providers', { tok: service, body: {
            key, status: 'active', kind: 'openai', base_url: `${fakes[key].url}/v1`, timeout_ms: 3000,
            ...(key === 'downy' ? { auth_mode: 'bearer', secret_ref: 'env:AI_TEST_DOWNY_KEY_UNSET' } : { auth_mode: 'none' }),
            capabilities: ['chat', 'complete', 'json'], default_model: model, provider_access: 'OWN_DEPLOYMENT',
        } });
        assert.strictEqual(p.status, 201, p.text);
        const m = await request(h.base, 'POST', '/api/v1/models', { tok: service, body: {
            provider_key: key, model_key: model, type: 'chat', status: 'active', context_window: 32768, max_output: 4096,
            supports: { json: true, streaming: true }, cost: { in_per_mtok: price, out_per_mtok: price },
            metadata: { tier: 'balanced' },
        } });
        assert.strictEqual(m.status, 201, m.text);
    };
    await make('cheapo', 'm-cheap', 1);
    await make('pricey', 'm-dear', 5);
    if (down) await make('downy', 'm-down', 0.5);
    assert.deepStrictEqual((await h.registry.listProviders()).map((p) => p.key).sort(), [...ours].sort());
    return {
        fakes, calls: () => fakes.cheapo.calls + fakes.pricey.calls + fakes.downy.calls,
        close: () => Promise.all(Object.values(fakes).map((f) => f.close())),
    };
}

/** Every table's row count, and the full rows of the tables the router could write. */
async function snapshot(db) {
    const tables = (await db.prepare(`SELECT table_name AS name FROM information_schema.tables
        WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' ORDER BY table_name`).all()).map((r) => r.name);
    const counts = {};
    for (const name of tables) counts[name] = Number((await db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get()).n);
    const rows = {};
    for (const name of ['routing_incumbents', 'provider_metrics', 'provider_circuits', 'provider_health', 'placement_state', 'route_decisions']) {
        rows[name] = JSON.stringify(await db.prepare(`SELECT * FROM ${name} ORDER BY 1, 2`).all());
    }
    return { counts, rows };
}

let h;
let fakes;

t.test('boot: the catalog on, routing_evidence off, two managed offers', async () => {
    h = await boot({ env: { AI_MODEL_CATALOG: '1', AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0',
        AI_ROUTING_EVIDENCE_MIN_SAMPLES: '1', AI_ROUTING_EVIDENCE_DECISIONS: '3' } });
    fakes = await offers(h);
});

t.test('the endpoint answers an order and the router\'s explanation for an alias', async () => {
    const r = await request(h.base, 'GET', ROUTE('openvibe/economy', '?input_tokens=2000&output_tokens=300'), { tok: staff });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.headers.get('cache-control'), 'no-store');
    const b = r.body;
    assert.strictEqual(b.alias, 'openvibe/economy');
    assert.strictEqual(b.policy, 'cheapest');
    assert.strictEqual(b.caller, 'outside');
    assert.deepStrictEqual([b.input_tokens, b.output_tokens], [2000, 300]);
    assert.strictEqual(b.evidence_on, false);
    assert.strictEqual(b.evidence_planned, false, 'the flag is off: the live plan has no evidence step');
    assert.strictEqual(b.model_catalog_on, true);
    assert.strictEqual(b.route.key, 'default.chat');
    assert.ok(Number.isInteger(b.max_attempts) && b.max_attempts > 0);
    assert.deepStrictEqual(b.order.map((o) => [o.provider, o.model, o.eligible]), [['cheapo', 'm-cheap', true], ['pricey', 'm-dear', true]], 'economy: the cheaper offer first');
    for (const o of b.order) {
        assert.ok(typeof o.why === 'string' && o.why.length, `every entry says why: ${JSON.stringify(o)}`);
        assert.ok(Number.isInteger(o.position));
    }
    assert.deepStrictEqual(b.first_eligible, b.order[0]);
    assert.ok(Array.isArray(b.explain.candidates) && b.explain.candidates.length >= 2, 'the explain lists the candidates');
    assert.strictEqual(b.explain.policy, 'cheapest');
    assert.ok(b.explain.task && b.explain.task.output === 'text', 'the explain carries the task the router read');
    assert.ok(!/sk-|secret|password|127\.0\.0\.1|base_url/i.test(r.text), 'no key, secret or endpoint in the answer');
    // The short name, and the legacy openvibe, are the same aliases.
    const short = await request(h.base, 'GET', ROUTE('economy'), { tok: staff });
    assert.strictEqual(short.status, 200, short.text);
    assert.deepStrictEqual([short.body.alias, short.body.input_tokens, short.body.output_tokens], ['openvibe/economy', 1000, 500]);
    const legacy = await request(h.base, 'GET', ROUTE('openvibe'), { tok: staff });
    assert.deepStrictEqual([legacy.status, legacy.body.policy], [200, 'auto']);
    assert.strictEqual(fakes.calls(), 0, 'no fake provider received a request');
});

t.test('?evidence=on plans with measured evidence while the flag is off, and nothing is written', async () => {
    // The cheap offer fails nine times in ten: per successful answer it costs more than the dearer one.
    const metrics = createProviderMetrics({ db: h.db, clock: CLOCK });
    for (let i = 0; i < 10; i++) await metrics.record({ provider: 'cheapo', model: 'm-cheap', ok: i === 0, latencyMs: 900, ttftMs: 300, inputTokens: 100, cachedTokens: 0, outputTokens: 50 });
    for (let i = 0; i < 10; i++) await metrics.record({ provider: 'pricey', model: 'm-dear', ok: true, latencyMs: 700, ttftMs: 200, inputTokens: 100, cachedTokens: 0, outputTokens: 50 });
    const before = await snapshot(h.db);
    assert.strictEqual(before.counts.routing_incumbents, 0);

    const on = await request(h.base, 'GET', ROUTE('openvibe/economy', '?evidence=on'), { tok: staff });
    assert.strictEqual(on.status, 200, on.text);
    assert.strictEqual(on.body.evidence_on, false, 'the flag itself is still off');
    assert.strictEqual(on.body.evidence_planned, true);
    assert.strictEqual(on.body.explain.evidence.dry_run, true);
    assert.strictEqual(on.body.order[0].provider, 'pricey', 'evidence ranks by cost per success: the failing cheap offer drops');
    assert.match(on.body.order[0].why, /lowest cost per success/);
    assert.ok(on.body.order[0].evidence && on.body.order[0].evidence.samples === 10, 'the measured numbers ride along');
    assert.match(on.body.order.find((o) => o.provider === 'cheapo').why, /cost per success \d+ nano-USD \(n=10\)/);
    assert.strictEqual(on.body.explain.evidence.incumbent, 'pricey:m-dear', 'the first decision would make it the incumbent');
    assert.strictEqual(on.body.explain.evidence.switched, true);

    const off = await request(h.base, 'GET', ROUTE('openvibe/economy', '?evidence=off'), { tok: staff });
    assert.strictEqual(off.status, 200, off.text);
    assert.strictEqual(off.body.evidence_planned, false);
    assert.strictEqual(off.body.order[0].provider, 'cheapo', 'without evidence the placement price decides');

    const after = await snapshot(h.db);
    assert.deepStrictEqual(after.counts, before.counts, 'no table gained or lost a row');
    assert.deepStrictEqual(after.rows, before.rows, 'incumbents, metrics, circuits and placement state are unchanged');
    assert.strictEqual(after.counts.routing_incumbents, 0, 'no incumbent was upserted');
    for (const name of ['runs', 'requests', 'usage_daily', 'usage_counters']) assert.strictEqual(after.counts[name], before.counts[name], `${name} unchanged`);
    assert.strictEqual(fakes.calls(), 0, 'no fake provider received a request');
});

t.test('an incumbent and its challenger streak are read, never advanced, by repeated plans', async () => {
    // The cheap offer is the incumbent; the dearer one (evidence's choice) has started a streak.
    await h.db.prepare(`INSERT INTO routing_incumbents (decision_key, provider_key, model_key, challenger_provider, challenger_model, challenger_streak, updated_at)
        VALUES ('default.chat|cheapest', 'cheapo', 'm-cheap', 'pricey', 'm-dear', 1, '2026-12-01T00:00:00.000Z')`).run();
    const before = await snapshot(h.db);
    const views = [];
    for (let i = 0; i < 3; i++) {
        const r = await request(h.base, 'GET', ROUTE('economy', '?evidence=on'), { tok: staff });
        assert.strictEqual(r.status, 200, r.text);
        views.push(r.body.explain.evidence);
    }
    assert.deepStrictEqual(views.map((v) => v.streak), [2, 2, 2], 'each plan answers the next decision; none is stored');
    assert.deepStrictEqual(views.map((v) => v.incumbent), ['cheapo:m-cheap', 'cheapo:m-cheap', 'cheapo:m-cheap']);
    assert.deepStrictEqual(await snapshot(h.db), before, 'the incumbent row is exactly as it was');
    await h.db.prepare("DELETE FROM routing_incumbents WHERE decision_key = 'default.chat|cheapest'").run();
    assert.strictEqual(fakes.calls(), 0);
});

t.test('a circuit a key change would reset reads as closed, and is not reset by the plan', async () => {
    // An auth circuit opened under an older key: a real health read deletes it (and audits the reset).
    await h.db.prepare(`INSERT INTO provider_circuits (provider_key, model_key, state, failure_class, consecutive_failures, opened_at, retry_at, backoff_ms, key_stamp, last_error)
        VALUES ('cheapo', 'm-cheap', 'open', 'auth', 3, ?, ?, 0, 'stamp-of-an-older-key', 'refused')`).run(Date.now(), Date.now() + 3600000);
    const before = await snapshot(h.db);
    const r = await request(h.base, 'GET', ROUTE('economy'), { tok: staff });
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual(r.body.first_eligible && [r.body.first_eligible.provider, r.body.first_eligible.eligible], ['cheapo', true], 'the plan sees what the reset would leave: a closed circuit');
    assert.deepStrictEqual(await snapshot(h.db), before, 'the circuit row and the audit log are untouched');
    await h.pool.health('cheapo');
    assert.strictEqual(Number((await h.db.prepare("SELECT COUNT(*) AS n FROM provider_circuits WHERE provider_key = 'cheapo'").get()).n), 0, 'a real read resets it: the write the plan left out');
    assert.strictEqual(fakes.calls(), 0);
});

t.test('unknown aliases and bad counts are refused with their reason', async () => {
    const unknown = await request(h.base, 'GET', ROUTE('openvibe/cheapest-ever'), { tok: staff });
    assert.deepStrictEqual([unknown.status, unknown.body.code], [404, 'ai.model_not_found']);
    assert.match(unknown.body.error, /openvibe\/economy/);
    const exact = await request(h.base, 'GET', ROUTE('acme/m-cheap@rev1'), { tok: staff });
    assert.strictEqual(exact.status, 404, 'an exact id is not an alias');
    for (const q of ['?input_tokens=-1', '?input_tokens=abc', '?input_tokens=1.5', '?input_tokens=1000001', '?output_tokens=16001', '?output_tokens=1e3', '?evidence=maybe', '?caller=root', '?input_tokens=1&input_tokens=2']) {
        const r = await request(h.base, 'GET', ROUTE('economy', q), { tok: staff });
        assert.deepStrictEqual([r.status, r.body && r.body.code], [400, 'input.invalid'], `${q}: ${r.text}`);
    }
    const zero = await request(h.base, 'GET', ROUTE('economy', '?input_tokens=0&output_tokens=0'), { tok: staff });
    assert.strictEqual(zero.status, 200, zero.text);
    assert.deepStrictEqual([zero.body.input_tokens, zero.body.output_tokens], [0, 1], 'a zero max_tokens is 1, as /v1/chat/completions sends it');
    assert.strictEqual(fakes.calls(), 0);
});

t.test('non-staff callers are refused', async () => {
    const none = await request(h.base, 'GET', ROUTE('economy'));
    assert.strictEqual(none.status, 401, none.text);
    const runs = await request(h.base, 'GET', ROUTE('economy'), { tok: runner });
    assert.strictEqual(runs.status, 403, 'a service token without ai.usage.read is refused');
    const project = await request(h.base, 'GET', ROUTE('economy'), { tok: app });
    assert.strictEqual(project.status, 403, 'an app token is refused');
    assert.strictEqual(fakes.calls(), 0);
});

t.test('execute() refuses a plan for anything tried before the network router', async () => {
    const route = await h.registry.resolveRoute('default.chat');
    const req = { openai: { messages: [{ role: 'user', content: 'hello' }] }, maxTokens: 10 };
    for (const extra of [{ credential: { provider: 'openai' } }, { taskChoice: { task: 'x' } }, { communityOptIn: true },
        { selfCredentials: [{ provider: 'openai' }] }, { selfSubject: 'usr_x', selfPreferences: { only_my_keys: true } }]) {
        await assert.rejects(h.pool.execute(route, 'complete', req, { planOnly: true, ...extra }), (err) => err.status === 400 && err.code === 'input.invalid', JSON.stringify(extra));
    }
    assert.strictEqual(fakes.calls(), 0);
    await h.stop();
    await fakes.close();
});

t.test('the plan\'s request: aliases by name, counts with defaults, a prompt of the asked size', () => {
    assert.deepStrictEqual(['auto', 'openvibe/fast', 'BALANCED', 'openvibe', 'private'].map((a) => aliasPlan.aliasOf(a).id),
        ['openvibe/auto', 'openvibe/fast', 'openvibe/balanced', 'openvibe', 'openvibe/private']);
    assert.strictEqual(aliasPlan.aliasOf('gpt-5'), null);
    const asked = aliasPlan.parse({ alias: 'economy', query: {} });
    assert.deepStrictEqual([asked.inputTokens, asked.outputTokens, asked.planEvidence, asked.caller], [1000, 500, null, 'outside']);
    const chars = (messages) => messages.reduce((n, m) => n + m.content.length, 0);
    assert.strictEqual(chars(aliasPlan.promptOf(1000)), 4000, 'four characters a token, the router\'s own estimate');
    const long = aliasPlan.promptOf(250000);
    assert.strictEqual(chars(long), 1000000);
    assert.ok(long.length === 3 && long.every((m) => m.role === 'user' && m.content.length <= 400000), 'split at ai.complete\'s longest message');
});

t.test('a dry-run choose answers the real decision and upserts no incumbent', async () => {
    const db = await testDb();
    const metrics = createProviderMetrics({ db: db.db, clock: CLOCK });
    for (const provider of ['a', 'b']) for (let i = 0; i < 3; i++) await metrics.record({ provider, model: 'm', ok: true, latencyMs: 500, inputTokens: 100, cachedTokens: 0, outputTokens: 50 });
    let prices = { a: 1000000, b: 1050000 };
    let draws = 0;
    const ev = createRoutingEvidence({
        db: db.db, clock: CLOCK, metrics, random: () => { draws++; return 0; },
        config: { routingEvidence: { enabled: true, minSamples: 2, hysteresisDecisions: 3, explorationShare: 1 }, placement: { costWeight: 0.5, latencyWeight: 0.5 } },
        resolveOffer: async (c) => ({ id: `${c.provider}:m`, provider: c.provider, model: 'm', exactId: null, free: false,
            retail: { input_nano_usd_per_m: String(prices[c.provider]), cached_read_nano_usd_per_m: '0', cache_write_nano_usd_per_m: '0', output_nano_usd_per_m: String(prices[c.provider]), per_request_nano_usd: '0' } }),
    });
    const list = [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' }];
    const req = { messages: [{ role: 'user', content: 'hello there' }], maxTokens: 100 };
    const rows = async () => db.db.prepare('SELECT * FROM routing_incumbents ORDER BY decision_key').all();

    const first = await ev.choose({ routeKey: 'r', policy: 'cheapest', list, req, ctx: {}, dryRun: true });
    assert.strictEqual(first.order[0].provider, 'a');
    assert.deepStrictEqual([first.view.incumbent, first.view.switched, first.view.dry_run], ['a:m', true, true]);
    assert.strictEqual(first.view.exploration.used, false, 'a plan draws no exploration pick');
    assert.strictEqual(draws, 0, 'not even a random draw');
    assert.deepStrictEqual(await rows(), [], 'the first decision is not stored');

    const real = await ev.choose({ routeKey: 'r', policy: 'cheapest', list, req, ctx: { exploration: false } });
    assert.deepStrictEqual([real.view.incumbent, real.view.switched], ['a:m', true], 'the real call makes the decision the plan described');
    const stored = await rows();
    assert.strictEqual(stored.length, 1);

    // A challenger 50% cheaper: a real decision starts its streak; a dry run says so and stores nothing.
    prices = { a: 1000000, b: 500000 };
    for (let i = 0; i < 3; i++) {
        const plan = await ev.choose({ routeKey: 'r', policy: 'cheapest', list, req, ctx: {}, dryRun: true });
        assert.deepStrictEqual([plan.order[0].provider, plan.view.streak, plan.view.incumbent], ['a', 1, 'a:m'], `plan ${i + 1}`);
    }
    assert.deepStrictEqual(await rows(), stored, 'three plans later the incumbent row is unchanged');
    const next = await ev.choose({ routeKey: 'r', policy: 'cheapest', list, req, ctx: { exploration: false } });
    assert.strictEqual(next.view.streak, 1, 'the real decision is the one the plans described');
    assert.notDeepStrictEqual(await rows(), stored, 'and only the real decision writes');
    // The incumbents' own write switch.
    const before = await rows();
    const decision = await ev.incumbents.apply('r|cheapest', 'b:m', new Set(['a:m', 'b:m']), { write: false });
    assert.strictEqual(decision.streak, 2);
    assert.deepStrictEqual(await rows(), before);
    await db.close();
});

t.test('with the flag on, the plan\'s first offer is the one a real chat completion uses', async () => {
    const live = await boot({ env: { AI_MODEL_CATALOG: '1', AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0',
        AI_ROUTING_EVIDENCE: '1', AI_ROUTING_EVIDENCE_MIN_SAMPLES: '1', AI_ROUTING_EVIDENCE_DECISIONS: '1', AI_AUTO_DECISIONS: '1' } });
    const f = await offers(live, { down: true });
    try {
        const metrics = createProviderMetrics({ db: live.db, clock: CLOCK });
        for (let i = 0; i < 10; i++) await metrics.record({ provider: 'cheapo', model: 'm-cheap', ok: i === 0, latencyMs: 900, inputTokens: 100, cachedTokens: 0, outputTokens: 50 });
        for (let i = 0; i < 10; i++) await metrics.record({ provider: 'pricey', model: 'm-dear', ok: true, latencyMs: 700, inputTokens: 100, cachedTokens: 0, outputTokens: 50 });
        const plan = await request(live.base, 'GET', ROUTE('openvibe/economy', '?caller=service&output_tokens=50'), { tok: staff });
        assert.strictEqual(plan.status, 200, plan.text);
        assert.deepStrictEqual([plan.body.evidence_on, plan.body.evidence_planned, plan.body.caller], [true, true, 'service']);
        const downy = plan.body.order.find((o) => o.provider === 'downy');
        assert.ok(downy && downy.eligible === false && downy.excluded_reason, 'an offer the pool cannot call is in the order, marked with its reason');
        assert.strictEqual(plan.body.first_eligible.provider, 'pricey', 'evidence: the failing cheap offer drops, the keyless one is skipped');
        const auto = await request(live.base, 'GET', ROUTE('auto', '?caller=service'), { tok: staff });
        assert.strictEqual(auto.status, 200, auto.text);
        assert.ok(auto.body.explain.reasons.some((r) => /Auto's decision step was not asked/.test(r)), 'Auto\'s model-backed step is left out, and said');
        assert.strictEqual(auto.body.explain.route_decision, undefined);
        assert.strictEqual(f.calls(), 0, 'the plans called nobody');
        assert.strictEqual(Number((await live.db.prepare('SELECT COUNT(*) AS n FROM routing_incumbents').get()).n), 0);
        const done = await request(live.base, 'POST', '/v1/chat/completions', { tok: service, body: { model: 'openvibe/economy', max_tokens: 50, messages: [{ role: 'user', content: 'hello' }] } });
        assert.strictEqual(done.status, 200, done.text);
        assert.strictEqual(done.body.x_openvibe.provider, plan.body.first_eligible.provider, 'the real call answered from the plan\'s first eligible offer');
        assert.strictEqual(f.calls(), 1, 'one call, to that offer');
        assert.strictEqual(f.fakes.pricey.calls, 1);
        assert.strictEqual(Number((await live.db.prepare('SELECT COUNT(*) AS n FROM routing_incumbents').get()).n), 1, 'only the real call stored its decision');
    } finally {
        await live.stop();
        await f.close();
    }
});

t.run();
