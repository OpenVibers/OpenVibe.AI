'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');
const { request, token, suite, publicKey, silent, ALL } = require('./helpers');
const { testDb } = require('./db');
const { load } = require('../server/config');
const { createAuth } = require('../server/auth');
const { runsRouter } = require('../server/api/runs');
const { createRuns } = require('../server/runs');
const { createRegistry } = require('../server/registry');
const { createQuotas } = require('../server/quota');
const { createCache } = require('../server/cache');
const { createTiers } = require('../server/govern');
const { createEngine } = require('../server/workflows/engine');
const { createAbuse } = require('../server/abuse');
const liveWorkflows = require('../server/workflows/live');
const { KEY, scheduled, preview } = require('./fixtures/viewer-plan-v3');

const t = suite('viewer-plan-v3-admission');
const live = token('live', ALL, { ns: ['live.*'] });
const denied = token('fixture', ALL, { ns: ['blog.*'] });
const withoutCreate = token('live', ['ai.run.read'], { ns: ['live.*'] });
const PERSON = 'usr_01JAB2C3D4E5F6G7H8J9K0MN01';
const quiet = { skip: true, notes: '', lines: [], threads_close: [] };
const modeInput = (mode) => ({ ...scheduled, volatile: { ...scheduled.volatile, budget: { ...scheduled.volatile.budget, mode } } });

let h;
let tdb;
let server;
const dispatched = [];
let tierChecks = 0;
let providerChecks = 0;
const send = (input, { tok = live, workflow = KEY, ...body } = {}) => request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok, body: { workflow, input, ...body } });
const assertQuiet = (res) => {
    assert.equal(res.status, 201, res.text);
    const { run } = res.body;
    assert.equal(run.status, 'succeeded', res.text);
    assert.deepEqual(run.output, quiet);
    assert.deepEqual([Number(run.usage.tokens_in), Number(run.usage.tokens_out), Number(run.usage.cost_usd)], [0, 0, 0]);
    assert.equal(run.provenance.provider, null);
    return run.id;
};

t.test('boot the actual run router, engine, quota and governor with no provider transport', async () => {
    const env = { NODE_ENV: 'test', OV_NETWORK_PUBLIC_KEY: publicKey, AI_GOVERN_TIERS: '1',
        AI_GOVERN_POLICY_JSON: JSON.stringify({ 'ai-token': { free: { day: 1 } } }), AI_GOVERN_HOLD_TOKENS: '2', AI_GOVERN_HOLD_USD: '0' };
    const config = load(env);
    tdb = await testDb();
    const { db } = tdb;
    const registry = createRegistry(db, { env });
    await registry.upsertProvider({ key: 'fixture', kind: 'stub', capabilities: ['generate'] });
    await registry.createRouteVersion('background.director', { primary: { provider: 'fixture' }, constraints: { latency_class: 'background' } });
    for (const key of [KEY, 'live.viewers.plan']) {
        await registry.createTemplateVersion(key, liveWorkflows.templates.find((row) => row.key === key));
        await registry.createWorkflowVersion(key, liveWorkflows.workflows.find((row) => row.key === key));
    }
    const tiers = createTiers({ config, log: silent });
    assert.equal(tiers.enabled, true);
    const admit = tiers.admit.bind(tiers);
    tiers.admit = (...args) => { tierChecks++; return admit(...args); };
    const unexpected = (what) => () => { dispatched.push(what); throw new Error('unexpected provider traffic'); };
    const pool = { execute: (...args) => { providerChecks++; return unexpected('execute')(...args); }, offers: unexpected('offers') };
    const batch = { planRun: unexpected('batch plan'), enqueueRun: unexpected('batch queue') };
    // The real abuse module and middleware, with the free allowance switched off (AI_FREE_DAILY_TOKENS=0)
    // and a small per-device rate on a fixed clock, so the minute cannot roll over mid-test.
    const abuseEnv = { ...env, AI_ABUSE_SALT: 'fixture-salt', AI_ABUSE_NETWORK: '0', AI_FREE_DAILY_TOKENS: '0', AI_ABUSE_RATE_PER_MIN: '3', AI_ABUSE_HOSTING_RATE_PER_MIN: '3' };
    const abuse = createAbuse({ db, config: load(abuseEnv), env: abuseEnv, clock: { now: () => Date.UTC(2026, 11, 22, 12, 0, 0) }, log: silent, registry });
    const quotas = createQuotas(db, { registry });
    const engine = createEngine({ db, registry, pool, config, fetcher: {}, log: silent });
    const runs = createRuns({ db, registry, engine, pool, batch, cache: createCache(db), quotas, tiers, abuse, config, log: silent });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.ov = {}; next(); });
    app.use(abuse.middleware());
    app.use(runsRouter({ runs, registry, config, auth: createAuth({ config, log: silent }), log: silent }));
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    h = { db, registry, quotas, tiers, runs, abuse, base: `http://127.0.0.1:${server.address().port}` };
});

t.test('restricted modes with a real moment and positive line limit return quiet without spend or batch', async () => {
    const responses = [];
    for (const mode of ['replies_only', 'streamer_only']) responses.push(await send(modeInput(mode), { options: { latency: 'batch' }, idempotency_key: `fixture-v3-${mode}` }));
    const statuses = responses.map((r) => [r.status, r.body.code || null]);
    assert.deepEqual(statuses, [[201, null], [201, null]], JSON.stringify(statuses));
    for (const res of responses) {
        const id = assertQuiet(res);
        assert.equal((await h.db.prepare('SELECT * FROM requests WHERE run_id = ?').all(id)).length, 0);
        assert.equal((await h.db.prepare('SELECT * FROM batch_queue WHERE run_id = ?').all(id)).length, 0);
    }
    const cached = await send(modeInput('replies_only'), { options: { latency: 'batch' }, idempotency_key: 'fixture-v3-replies_only' });
    assert.equal(cached.status, 200, cached.text);
    assert.equal(cached.body.run.id, responses[0].body.run.id);
    assert.deepEqual(cached.body.run.output, quiet);
    assert.equal((await send(modeInput('streamer_only'), { idempotency_key: 'fixture-v3-replies_only' })).status, 409);
    // After an interrupted run, the public retry path must recompute the local decision from retained input.
    const interrupted = responses[1].body.run.id;
    await h.db.prepare("UPDATE runs SET status = 'failed', output = NULL, error_code = 'run.interrupted' WHERE id = ?").run(interrupted);
    const retry = await request(h.base, 'POST', `/api/v1/runs/${interrupted}/retry?wait=5000`, { tok: live });
    assertQuiet(retry);
    assert.equal(retry.body.run.retry_of, interrupted);
    assert.equal(tierChecks, 0);
    assert.equal(providerChecks, 0);
    assert.deepEqual(dispatched, []);
});

t.test('live namespace and create capability still apply; standard modes and legacy still require the tier hold', async () => {
    for (const tok of [denied, withoutCreate]) assert.equal((await send(modeInput('streamer_only'), { tok })).status, 403);
    for (const mode of ['normal', 'economy']) {
        const res = await send(modeInput(mode));
        assert.deepEqual([res.status, res.body.code], [429, 'govern.exceeded'], res.text);
    }
    const legacy = await send({ stable: 'fixture roster', volatile: 'fixture moment' }, { workflow: 'live.viewers.plan' });
    assert.deepEqual([legacy.status, legacy.body.code], [429, 'govern.exceeded'], legacy.text);
    const checked = tierChecks;
    assert.equal(checked, 3, 'normal, economy, and legacy each checked their estimate');
    const workflow = await h.registry.activeWorkflow(KEY);
    const extra = await h.registry.createWorkflowVersion(KEY, { status: 'deprecated', steps: [...workflow.steps, { kind: 'llm', template: KEY, operation: 'generate', output: 'json' }] });
    const notLocal = await send(modeInput('replies_only'), { version: extra.version });
    assert.deepEqual([notLocal.status, notLocal.body.code], [429, 'govern.exceeded'], notLocal.text);
    assert.equal(tierChecks, checked + 1);
    assert.equal(providerChecks, 0);
    const malformed = await send({ ...modeInput('replies_only'), volatile: { ...modeInput('replies_only').volatile, raw_chat: ['unexpected'] } });
    assert.deepEqual([malformed.status, malformed.body.code], [422, 'input.invalid'], malformed.text);
    const inconsistent = await send({ ...modeInput('replies_only'), max_lines: 1 });
    assert.equal(inconsistent.body.run.status, 'failed', inconsistent.text);
    assert.equal(inconsistent.body.run.error.code, 'input.insufficient');
    const invalidBatch = await send(modeInput('replies_only'), { options: { latency: 'batch', deadline_hours: 100 } });
    assert.deepEqual([invalidBatch.status, invalidBatch.body.code], [422, 'input.invalid'], invalidBatch.text);
    assert.deepEqual(dispatched, []);
});

t.test('Live on behalf of a person with the free allowance off: quiet modes skip only the allowance, not the abuse rate', async () => {
    const onBehalf = { on_behalf_of: { type: 'user', id: PERSON } };
    const before = { tiers: tierChecks, providers: providerChecks };
    for (const mode of ['replies_only', 'streamer_only']) assertQuiet(await send(modeInput(mode), onBehalf));
    // A pass that would call a model is still refused by the switched-off allowance, before any tier hold.
    for (const mode of ['normal', 'economy']) {
        const res = await send(modeInput(mode), onBehalf);
        assert.deepEqual([res.status, res.body.code], [402, 'ai.allowance_spent'], res.text);
    }
    const legacy = await send({ stable: 'fixture roster', volatile: 'fixture moment' }, { workflow: 'live.viewers.plan', ...onBehalf });
    assert.deepEqual([legacy.status, legacy.body.code], [402, 'ai.allowance_spent'], legacy.text);
    // The ordinary free-run rate limit still holds for local plans from one device: three a minute, then 429.
    const headers = { 'x-ov-device-id': h.abuse._test.signDevice('fixture-device-0001') };
    const sendFrom = (mode) => request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: live, headers, body: { workflow: KEY, input: modeInput(mode), ...onBehalf } });
    for (const mode of ['replies_only', 'streamer_only', 'replies_only']) assertQuiet(await sendFrom(mode));
    const limited = await sendFrom('streamer_only');
    assert.deepEqual([limited.status, limited.body.code], [429, 'ai.rate_limited'], limited.text);
    assert.equal(Number((await h.db.prepare('SELECT COUNT(*) AS n FROM abuse_daily_usage').get()).n), 0, 'a local plan uses no allowance tokens');
    assert.deepEqual([tierChecks, providerChecks], [before.tiers, before.providers]);
    assert.deepEqual(dispatched, []);
});

t.test('other deterministic quiet inputs count against the request limit, without using token/dollar allowance', async () => {
    const q = { scope_type: 'service', scope_id: 'live', window: 'day', workflow_prefix: KEY };
    // This prefix has no counter yet; its first two requests are both zero-inference.
    await h.quotas.upsert({ ...q, max_requests: 2, max_tokens: 0, max_cost_usd: 0 });
    assertQuiet(await send(preview));
    assertQuiet(await send({ ...scheduled, max_lines: 0, volatile: { ...scheduled.volatile, budget: { ...scheduled.volatile.budget, max_lines: 0 } } }));
    const refused = await send(modeInput('streamer_only'));
    assert.deepEqual([refused.status, refused.body.code], [429, 'quota.exceeded'], refused.text);
    assert.match(refused.body.detail, /2 requests per day/);
    const counters = await h.db.prepare('SELECT requests, tokens, cost_usd FROM usage_counters WHERE scope_type = ? AND scope_id = ? AND workflow_prefix = ?').all(q.scope_type, q.scope_id, KEY);
    assert.deepEqual(counters.map((row) => [Number(row.requests), Number(row.tokens), Number(row.cost_usd)]), [[2, 0, 0]]);
    assert.deepEqual(dispatched, []);
});

t.test('shutdown', async () => {
    if (h) { await h.runs.drain(); await h.tiers.close(); }
    if (server) await new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    if (tdb) await tdb.close();
});
t.run();
