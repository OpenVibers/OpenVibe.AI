'use strict';
const assert = require('assert');
const { suite, boot, request, token, ALL, trimProviders, resetTables } = require('./helpers');
const advisor = require('../server/advisor');

const ULID = '01JQ8Z3K4M5N6P7Q8R9S0T1V2W';
const appToken = (project, app, cap = ['ai.app.run']) => token('app', cap, { sub: `app:app_${app}`, actorType: 'app', ns: [project, `app.${project}.*`], extra: { project_id: project, env: 'production' } });

const t = suite('advisor');
const messages = [{ role: 'user', content: 'Change the failing test and run it.' }];

// One booted service for the file (every test boots the default service): the tables the runs
// write are emptied before each test, so no count or cached answer leaks into the next test.
let sharedH = null;
let sharedStop = null;
async function getH() {
    if (!sharedH) {
        sharedH = await boot();
        await trimProviders(sharedH, ['shared', 'local', 'stub', 'whisper']);
        sharedStop = sharedH.stop.bind(sharedH);
    }
    await resetTables(sharedH, ['runs', 'requests', 'citations', 'ai_receipts', 'run_advisor_uses', 'usage_daily', 'usage_sample_outbox', 'event_outbox', 'credit_settle_queue', 'spend_consents', 'spend_task_spend', 'run_budgets', 'budget_credit_attempts', 'budget_credit_balances', 'budget_shadow_run_lineage', 'free_allowance_usage', 'cache_entries', 'provider_health', 'provider_circuits', 'provider_failure_counts', 'provider_metrics', 'provider_stats_daily', 'placement_state', 'route_decisions', 'usage_counters', 'audit_log']);
    return { ...sharedH, stop: async () => {} };
}

async function startRun(h, tok, body) {
    const res = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok, body: { workflow: 'ai.complete', input: { messages }, ...body } });
    assert.ok([200, 201].includes(res.status), `${res.status} ${res.text}`);
    return res.body.run;
}

t.test('the advisor is off unless the run asks; caps and workflow are refused before a run exists', async () => {
    const h = await getH();
    const tok = token('live', ALL);
    try {
        const plain = await startRun(h, tok);
        assert.strictEqual((await request(h.base, 'POST', `/api/v1/runs/${plain.id}/advice`, { tok, body: { transcript: messages } })).status, 403);
        for (const advisor of [false, null, undefined]) {
            const run = await startRun(h, tok, { advisor });
            assert.strictEqual((await request(h.base, 'POST', `/api/v1/runs/${run.id}/advice`, { tok, body: { transcript: messages } })).status, 403);
        }
        assert.strictEqual((await request(h.base, 'POST', '/api/v1/runs', { tok, body: { workflow: 'ai.complete', input: { messages }, advisor: { max_uses: 4 } } })).status, 422);
        assert.strictEqual((await request(h.base, 'POST', '/api/v1/runs', { tok, body: { workflow: 'ai.complete', input: { messages }, advisor: { max_words: 101 } } })).status, 422);
        assert.strictEqual((await request(h.base, 'POST', '/api/v1/runs', { tok, body: { workflow: 'ai.complete', input: { messages }, advisor: { effort: 'auto' } } })).status, 422);
        assert.strictEqual((await request(h.base, 'POST', '/api/v1/runs', { tok, body: { workflow: 'ai.generate', input: { prompt: 'x' }, advisor: true } })).status, 422);
        const top = await startRun(h, tok, { advisor: true, options: { advisor: false } });
        assert.match(top.id, /^run_/, 'top-level advisor wins over options');
    } finally { await h.stop(); }
});

t.test('one advice call makes a run, cuts the advice to the cap, and lands on the run explain and receipt', async () => {
    const h = await getH();
    const tok = token('live', ALL);
    try {
        const run = await startRun(h, tok, { advisor: { max_uses: 3, max_words: 40, effort: 'low' }, effort: 'low' });
        const row = await h.db.prepare('SELECT options FROM runs WHERE id = ?').get(run.id);
        const policy = JSON.parse(row.options).advisor_policy;
        assert.deepStrictEqual({ enabled: policy.enabled, max_uses: policy.max_uses, max_words: policy.max_words }, { enabled: true, max_uses: 3, max_words: 40 });
        const res = await request(h.base, 'POST', `/api/v1/runs/${run.id}/advice`, { tok, body: { transcript: [{ role: 'system', content: 'You are a coding agent.' }, ...messages, { role: 'tool', content: 'exit 1: expected 2' }], question: 'What now?' } });
        assert.strictEqual(res.status, 201, res.text);
        assert.ok(res.body.advice.length > 0);
        assert.ok(res.body.advice.trim().split(/\s+/).length <= 40, `advice is cut to max_words: ${res.body.advice}`);
        assert.strictEqual(res.body.use, 1);
        assert.strictEqual(res.body.max_uses, 3);
        assert.strictEqual(res.body.model, 'stub/stub-1');
        assert.strictEqual(res.body.effort, 'low');
        assert.match(res.body.advice_run_id, /^run_/);
        const adviceRun = await h.db.prepare('SELECT workflow_key, status, options FROM runs WHERE id = ?').get(res.body.advice_run_id);
        assert.strictEqual(adviceRun.workflow_key, 'ai.chat');
        assert.strictEqual(adviceRun.status, 'succeeded');
        assert.strictEqual(JSON.parse(adviceRun.options).effort_policy.effort_requested, 'low');
        const read = await request(h.base, 'GET', `/api/v1/runs/${run.id}`, { tok });
        assert.strictEqual(read.status, 200, read.text);
        assert.strictEqual(read.body.run.explain.advisor.count, 1);
        assert.strictEqual(read.body.run.explain.advisor.max_words, 40);
        assert.strictEqual(read.body.run.explain.advisor.cost_usd, res.body.usage.cost_usd);
        assert.strictEqual(read.body.run.explain.advisor.uses[0].advice_run_id, res.body.advice_run_id);
        const receipt = await request(h.base, 'GET', `/api/v1/receipts/${res.body.receipt_id}`, { tok });
        assert.strictEqual(receipt.status, 200, receipt.text);
        assert.strictEqual(receipt.body.receipt.advisor.count, 1);
        assert.strictEqual(receipt.body.receipt.advisor.uses[0].model, 'stub/stub-1');
        assert.strictEqual(receipt.body.receipt.advisor.cost_usd, res.body.usage.cost_usd);
    } finally { await h.stop(); }
});

t.test('at most max_uses per run; a fourth call is refused and the owner check holds', async () => {
    const h = await getH();
    const tok = token('live', ALL);
    const other = token('other', ALL);
    try {
        const run = await startRun(h, tok, { advisor: { max_uses: 3 } });
        const plain = token('other', ['ai.run.create', 'ai.run.read']);
        assert.strictEqual((await request(h.base, 'POST', `/api/v1/runs/${run.id}/advice`, { tok: plain, body: { transcript: messages } })).status, 404);
        for (let i = 1; i <= 3; i++) {
            const res = await request(h.base, 'POST', `/api/v1/runs/${run.id}/advice`, { tok, body: { transcript: messages } });
            assert.strictEqual(res.status, 201, res.text);
            assert.strictEqual(res.body.use, i);
        }
        const fourth = await request(h.base, 'POST', `/api/v1/runs/${run.id}/advice`, { tok, body: { transcript: messages } });
        assert.strictEqual(fourth.status, 409, fourth.text);
        assert.strictEqual(fourth.body.code, 'advisor.exhausted');
        const uses = await h.db.prepare('SELECT COUNT(*)::int n, SUM(cost_usd) c FROM run_advisor_uses WHERE run_id = ?').get(run.id);
        assert.strictEqual(uses.n, 3);
        const read = await request(h.base, 'GET', `/api/v1/runs/${run.id}`, { tok });
        assert.strictEqual(read.body.run.explain.advisor.count, 3);
        assert.strictEqual(read.body.run.explain.advisor.cost_usd, Math.round(Number(uses.c) * 1e8) / 1e8);
    } finally { await h.stop(); }
});

// Two advice calls at once with one use left: the use is reserved before any advice run is made, so exactly one call
// pays for an advice run and gets its advice; the other is refused before anything is charged.
t.test('two advice calls at once on the last use: one advice run is made and answered, the other is refused first', async () => {
    const h = await getH();
    const tok = token('live', ALL);
    try {
        const run = await startRun(h, tok, { advisor: { max_uses: 1 } });
        // The advice runs answer slowly, so the three calls are all in flight together.
        const stub = await h.registry.getProvider('stub');
        await h.registry.upsertProvider({ ...stub, metadata: { ...(stub.metadata || {}), delay_ms: 300 } }, { actor: 'test' });
        let all;
        try { all = await Promise.all([1, 2, 3].map(() => request(h.base, 'POST', `/api/v1/runs/${run.id}/advice`, { tok, body: { transcript: messages } }))); }
        finally { await h.registry.upsertProvider(stub, { actor: 'test' }); }
        assert.deepStrictEqual(all.map((r) => r.status).sort(), [201, 409, 409], all.map((r) => r.text).join(' | '));
        assert.ok(all.filter((r) => r.status === 409).every((r) => r.body.code === 'advisor.exhausted'));
        const answered = all.find((r) => r.status === 201).body;
        assert.strictEqual(answered.use, 1);
        const adviceRuns = await h.db.prepare("SELECT id FROM runs WHERE workflow_key = 'ai.chat'").all();
        assert.deepStrictEqual(adviceRuns.map((r) => r.id), [answered.advice_run_id], 'only the answered call made (and paid for) an advice run');
        const uses = await h.db.prepare('SELECT advice_run_id, words FROM run_advisor_uses WHERE run_id = ?').all(run.id);
        assert.deepStrictEqual(uses.map((u) => [u.advice_run_id, Number(u.words) > 0]), [[answered.advice_run_id, true]], 'its use is recorded');
        const read = await request(h.base, 'GET', `/api/v1/runs/${run.id}`, { tok });
        assert.strictEqual(read.body.run.explain.advisor.count, 1);
    } finally { await h.stop(); }
});

// A use whose advice never came back is given back: the run can still ask, and the use numbers have no gap.
t.test('a use whose advice run failed is given back, and the run can ask again', async () => {
    const h = await getH();
    const tok = token('live', ALL);
    const stub = await h.registry.getProvider('stub');
    try {
        const run = await startRun(h, tok, { advisor: { max_uses: 1 } });
        await h.registry.upsertProvider({ ...stub, metadata: { ...(stub.metadata || {}), fail: 'error' } }, { actor: 'test' });
        const first = await request(h.base, 'POST', `/api/v1/runs/${run.id}/advice`, { tok, body: { transcript: messages } });
        assert.strictEqual(first.status, 502, first.text);
        assert.strictEqual(first.body.code, 'advisor.failed');
        assert.strictEqual(Number((await h.db.prepare('SELECT COUNT(*)::int n FROM run_advisor_uses WHERE run_id = ?').get(run.id)).n), 0, 'the use was given back');
        await h.registry.upsertProvider(stub, { actor: 'test' });
        const again = await request(h.base, 'POST', `/api/v1/runs/${run.id}/advice`, { tok, body: { transcript: messages } });
        assert.strictEqual(again.status, 201, again.text);
        assert.strictEqual(again.body.use, 1);
    } finally { await h.registry.upsertProvider(stub, { actor: 'test' }); await h.stop(); }
});

// The advice run outlasts the wait (config.runs.maxWaitMs): it is still working and is paid for when it answers. The use
// stays taken, so the same call sent again is refused rather than paying for a second advice run, and the late
// answer is recorded on the run once it is back.
t.test('an advice call that stopped waiting keeps its use: a retry is refused and the late advice is recorded', async () => {
    const h = await getH();
    const tok = token('live', ALL);
    const stub = await h.registry.getProvider('stub');
    const cap = h.config.runs.maxWaitMs;
    try {
        const run = await startRun(h, tok, { advisor: { max_uses: 1 } });
        await h.registry.upsertProvider({ ...stub, metadata: { ...(stub.metadata || {}), delay_ms: 400 } }, { actor: 'test' });
        h.config.runs.maxWaitMs = 50;
        const first = await request(h.base, 'POST', `/api/v1/runs/${run.id}/advice`, { tok, body: { transcript: messages } });
        assert.strictEqual(first.status, 504, first.text);
        assert.strictEqual(first.body.code, 'advisor.timeout');
        const again = await request(h.base, 'POST', `/api/v1/runs/${run.id}/advice`, { tok, body: { transcript: messages } });
        assert.strictEqual(again.status, 409, again.text);
        assert.strictEqual(again.body.code, 'advisor.exhausted');
        const adviceRuns = await h.db.prepare("SELECT id FROM runs WHERE workflow_key = 'ai.chat'").all();
        assert.strictEqual(adviceRuns.length, 1, 'the retry made no second (paid) advice run');
        h.config.runs.maxWaitMs = cap;
        await h.runs.adviceSettled();
        const uses = await h.db.prepare('SELECT advice_run_id, words FROM run_advisor_uses WHERE run_id = ?').all(run.id);
        assert.deepStrictEqual(uses.map((u) => [u.advice_run_id, Number(u.words) > 0]), [[adviceRuns[0].id, true]], 'the late advice is recorded as the use');
        const read = await request(h.base, 'GET', `/api/v1/runs/${run.id}`, { tok });
        assert.strictEqual(read.body.run.explain.advisor.count, 1);
    } finally { h.config.runs.maxWaitMs = cap; await h.registry.upsertProvider(stub, { actor: 'test' }); await h.stop(); }
});

// The late advice run is stopped instead: nothing came back, so the use is given back and the run can ask again.
t.test('an advice run stopped after its call stopped waiting gives the use back', async () => {
    const h = await getH();
    const tok = token('live', ALL);
    const stub = await h.registry.getProvider('stub');
    const cap = h.config.runs.maxWaitMs;
    try {
        const run = await startRun(h, tok, { advisor: { max_uses: 1 } });
        await h.registry.upsertProvider({ ...stub, metadata: { ...(stub.metadata || {}), delay_ms: 5000 } }, { actor: 'test' });
        h.config.runs.maxWaitMs = 50;
        const first = await request(h.base, 'POST', `/api/v1/runs/${run.id}/advice`, { tok, body: { transcript: messages } });
        assert.strictEqual(first.status, 504, first.text);
        h.config.runs.maxWaitMs = cap;
        const advice = await h.db.prepare("SELECT id FROM runs WHERE workflow_key = 'ai.chat'").get();
        const stop = await request(h.base, 'POST', `/api/v1/runs/${advice.id}/cancel`, { tok });
        assert.ok([200, 202].includes(stop.status), stop.text);
        await h.runs.adviceSettled();
        assert.strictEqual(Number((await h.db.prepare('SELECT COUNT(*)::int n FROM run_advisor_uses WHERE run_id = ?').get(run.id)).n), 0, 'the use was given back');
        await h.registry.upsertProvider(stub, { actor: 'test' });
        const later = await request(h.base, 'POST', `/api/v1/runs/${run.id}/advice`, { tok, body: { transcript: messages } });
        assert.strictEqual(later.status, 201, later.text);
        assert.strictEqual(later.body.use, 1);
    } finally { h.config.runs.maxWaitMs = cap; await h.registry.upsertProvider(stub, { actor: 'test' }); await h.stop(); }
});

t.test('a named model the route does not serve and a transcript that is not messages are 422', async () => {
    const h = await getH();
    const tok = token('live', ALL);
    try {
        const run = await startRun(h, tok, { advisor: true });
        assert.strictEqual((await request(h.base, 'POST', `/api/v1/runs/${run.id}/advice`, { tok, body: { transcript: messages, model: 'nobody/nothing' } })).status, 422);
        assert.strictEqual((await request(h.base, 'POST', `/api/v1/runs/${run.id}/advice`, { tok, body: { transcript: [] } })).status, 422);
        assert.strictEqual((await request(h.base, 'POST', `/api/v1/runs/${run.id}/advice`, { tok, body: { transcript: [{ role: 'wizard', content: 'x' }] } })).status, 422);
        assert.strictEqual((await request(h.base, 'POST', `/api/v1/runs/${run.id}/advice`, { tok, body: { transcript: messages, max_words: 101 } })).status, 422);
        assert.strictEqual((await request(h.base, 'POST', `/api/v1/runs/${run.id}/advice`, { tok, body: { transcript: messages, max_words: 5 } })).status, 422);
        assert.strictEqual((await request(h.base, 'POST', `/api/v1/runs/${run.id}/advice`, { tok, body: { transcript: messages, effort: 'auto' } })).status, 422);
        assert.strictEqual((await request(h.base, 'POST', `/api/v1/runs/${run.id}/advice`, { tok, body: { transcript: messages } })).status, 201);
    } finally { await h.stop(); }
});

t.test('a developer app may ask advice on its own run, never on another project\'s', async () => {
    const h = await getH();
    const prj = `prj_${ULID}`;
    const app = appToken(prj, ULID);
    const other = appToken(`prj_${'01JQ8Z3K4M5N6P7Q8R9S0T1V2X'}`, '01JQ8Z3K4M5N6P7Q8R9S0T1V2X');
    try {
        const res = await request(h.base, 'POST', '/v1/chat/completions?wait=5000', { tok: app, body: { model: 'openvibe', messages, advisor: true, effort: 'low' } });
        assert.strictEqual(res.status, 200, res.text);
        const runId = res.headers.get('x-openvibe-run-id');
        assert.match(runId, /^run_/);
        assert.strictEqual((await request(h.base, 'POST', `/api/v1/runs/${runId}/advice`, { tok: other, body: { transcript: messages } })).status, 404);
        const advice = await request(h.base, 'POST', `/api/v1/runs/${runId}/advice`, { tok: app, body: { transcript: messages } });
        assert.strictEqual(advice.status, 201, advice.text);
        assert.strictEqual(advice.body.use, 1);
        const read = await request(h.base, 'GET', `/api/v1/runs/${runId}`, { tok: app });
        assert.strictEqual(read.status, 200, read.text);
        assert.strictEqual(read.body.run.explain.advisor.count, 1);
    } finally { await h.stop(); }
});

t.test('policy parsing: defaults, compat option, and the 3/100 ceilings', async () => {
    const wf = { key: 'ai.complete' };
    assert.deepStrictEqual(advisor.policy({}, wf), { enabled: false });
    assert.deepStrictEqual(advisor.policy({ advisor: true }, wf), { enabled: true, max_uses: 3, max_words: 100, effort: 'high' });
    assert.deepStrictEqual(advisor.policy({ options: { advisor: { model: 'deepseek/deepseek-v4-pro', effort: 'max', max_uses: 1, max_words: 20 } } }, wf), { enabled: true, max_uses: 1, max_words: 20, effort: 'max', model: 'deepseek/deepseek-v4-pro' });
    assert.throws(() => advisor.policy({ advisor: { max_uses: 0 } }, wf), /1 to 3/);
    assert.throws(() => advisor.policy({ advisor: { max_words: 9 } }, wf), /10 to 100/);
    assert.throws(() => advisor.policy({ advisor: { effort: 'auto' } }, wf), /low\|medium\|high\|max/);
    assert.throws(() => advisor.policy({ advisor: { extra: true } }, wf), /no field extra/);
    assert.throws(() => advisor.policy({ advisor: true }, { key: 'live.chat_reply' }), /available on/);
    assert.deepStrictEqual(advisor.words('one two three four', 3), { text: 'one two three', count: 3 });
    assert.deepStrictEqual(advisor.words('one two', 3), { text: 'one two', count: 2 });
});

// Strict cleanup: the shared boot is stopped as a test, so a teardown failure fails the file
// (the suite runner's own exit path then closes the shared database, also strictly).
t.test('shutdown', async () => {
    if (sharedStop) { const stop = sharedStop; sharedStop = null; await stop(); }
});
t.run();
