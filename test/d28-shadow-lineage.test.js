'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createDb } = require('openvibe-sdk/db');
const { boot, request, token, tmpDir } = require('./helpers');

const WORKFLOW = 'live.rundown.topic';
const BASE = 'https://d28-shadow.invalid/v1';
const OUTPUT = { headline: 'Fixture headline', summary: 'A canned reply.' };
const live = token('live', ['ai.run.create', 'ai.run.read'], { ns: [WORKFLOW] });
const visitor = token('other', ['ai.run.create', 'ai.workflow.manage'], { ns: [WORKFLOW] });
const wrongNamespace = token('live', ['ai.run.create'], { ns: ['ai.generate'] });
const person = 'usr_00000000000000000000000000';
const delegated = token('live', ['ai.run.create'], { ns: [WORKFLOW], extra: { on_behalf_of: person } });
const args = { workflow: WORKFLOW, input: { topic: 'Synthetic topic', takes: [{ streamer: 'fixture', what: 'Synthetic take.' }] } };

test('D28 shadow identity through the real runs API and a fake provider', async (t) => {
    const dir = tmpDir();
    let server;
    let fail = false;
    let calls = 0;
    const unexpected = [];
    async function start(shadow) {
        server = await boot({ dir, env: {
            ...(shadow ? { AI_D28_SHADOW_LINEAGE: '1' } : {}),
            AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0', AI_FREE_PROVIDERS: 'd28.fixture',
        }, fetchImpl: async (url, init) => {
            if (String(url) !== BASE + '/chat/completions' || init.method !== 'POST') {
                unexpected.push(String(url));
                throw new Error('The D28 fixture never calls the network');
            }
            calls++;
            if (fail) return Response.json({ error: { message: 'fixture deliberately failed' } }, { status: 422 });
            return Response.json({ choices: [{ message: { content: JSON.stringify(OUTPUT) }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 40, completion_tokens: 12 } });
        } });
    }
    async function restart(shadow) {
        await server.stop();
        await start(shadow);
    }
    function get(id) {
        return server.db.prepare('SELECT operation_id FROM budget_shadow_run_lineage WHERE run_id=?').get(id);
    }
    async function post(body = args, tok = live, query = '?wait=5000') {
        return request(server.base, 'POST', '/api/v1/runs' + query, { body, tok });
    }
    async function retry(id, tok = live) {
        return request(server.base, 'POST', '/api/v1/runs/' + id + '/retry?wait=5000', { tok });
    }
    const isUuid = x => assert.match(x, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    let orig, firstRetry, oldRun, op;
    try {
        await start(false);
        const { registry } = server;
        await registry.upsertProvider({ key: 'd28.fixture', kind: 'openai', auth_mode: 'none', base_url: BASE,
            default_model: 'gpt-fixture', capabilities: ['chat', 'generate', 'json'], billing_profile: 'free' });
        await registry.upsertModel({ provider_key: 'd28.fixture', model_key: 'gpt-fixture', type: 'chat' });
        await registry.createRouteVersion('background.creative', { primary: { provider: 'd28.fixture', model: 'gpt-fixture' }, fallbacks: [] });

        await t.test('the default is off and does not change the one existing provider call or output', async () => {
            const n = calls;
            const response = await post();
            assert.equal(response.status, 201, response.text);
            assert.equal(response.body.run.status, 'succeeded', response.text);
            assert.deepEqual(response.body.run.output, OUTPUT);
            assert.equal(calls, n + 1);
            assert.equal(await get(response.body.run.id), undefined);
            fail = true;
            try {
                const old = await post();
                assert.equal(old.body.run.status, 'failed', old.text);
                oldRun = old.body.run.id;
            } finally { fail = false; }
        });

        await restart(true);
        await t.test('only the server mints private identity; the existing idempotency key still replays', async () => {
            const n = calls;
            const create = { ...args, idempotency_key: 'fixture-shadow-unique',
                operation_id: 'fake-operation', shadowIngress: true };
            const response = await post(create);
            assert.equal(response.status, 201, response.text);
            assert.equal(response.body.run.status, 'succeeded', response.text);
            assert.deepEqual(response.body.run.output, OUTPUT);
            assert.equal(calls, n + 1);
            const row = await get(response.body.run.id);
            isUuid(row.operation_id);
            assert.equal(response.text.includes(row.operation_id), false);
            assert.equal(response.text.includes('operation_id'), false);
            const again = await post(create);
            assert.equal(again.status, 200, again.text);
            assert.equal(again.body.run.id, response.body.run.id);
            assert.deepEqual(await get(again.body.run.id), row);
            assert.equal(calls, n + 1);
            const first = await post(), second = await post();
            assert.notEqual(first.body.run.id, second.body.run.id, 'new requests without idempotency remain new');
            assert.notEqual((await get(first.body.run.id)).operation_id, (await get(second.body.run.id)).operation_id);
        });

        await t.test('foreign, delegated, namespace-denied, unrelated and streaming requests get no link', async () => {
            const bodyDelegate = { ...args, on_behalf_of: { type: 'user', id: person } };
            for (const [body, caller] of [[args, visitor], [args, delegated], [bodyDelegate, live]]) {
                const result = await post(body, caller);
                assert.equal(result.status, 201, result.text);
                assert.equal(await get(result.body.run.id), undefined);
            }
            const denied = await post({ ...args, requester: 'svc:live' }, wrongNamespace);
            assert.equal(denied.status, 403, denied.text);
            const unrelated = await post({ workflow: 'ai.generate', input: { prompt: 'Unused' } },
                token('live', ['ai.run.create'], { ns: ['*'] }));
            assert.equal(unrelated.status, 201, unrelated.text);
            assert.equal(await get(unrelated.body.run.id), undefined);
            const streaming = await post(args, live, '?wait=5000&stream=1');
            assert.equal(streaming.status, 200, streaming.text);
            assert.ok(streaming.headers.get('x-openvibe-run-id'));
            assert.equal(await get(streaming.headers.get('x-openvibe-run-id')), undefined);
            const oldRetry = await retry(oldRun);
            assert.equal(oldRetry.status, 201, oldRetry.text);
            assert.equal(await get(oldRetry.body.run.id), undefined, 'a legacy parent is unknown, not a new shadow root');
        });

        await t.test('explicit retry and retry-of-retry survive pruning and restart; foreign and narrowed auth do not inherit', async () => {
            fail = true;
            const root = await post();
            assert.equal(root.body.run.status, 'failed', root.text);
            orig = root.body.run.id;
            op = (await get(orig)).operation_id;
            isUuid(op);
            for (const candidate of [visitor, wrongNamespace]) {
                const refusedForShadow = await retry(orig, candidate);
                // Existing legacy admin/owner retry behavior is deliberately unchanged.
                assert.equal(refusedForShadow.status, 201, refusedForShadow.text);
                assert.equal(await get(refusedForShadow.body.run.id), undefined);
            }
            const next = await retry(orig);
            assert.equal(next.body.run.status, 'failed', next.text);
            firstRetry = next.body.run.id;
            assert.equal(next.body.run.retry_of, orig);
            assert.equal((await get(firstRetry)).operation_id, op);
            await server.db.prepare("UPDATE runs SET finished_at='2000-01-01T00:00:00Z' WHERE id=?").run(orig);
            await server.runs.prune(365);
            assert.equal(await get(orig), undefined, 'prune removes only the parent’s own link');
            assert.equal((await get(firstRetry)).operation_id, op);
            await server.db.prepare("UPDATE runs SET status='running' WHERE id=?").run(firstRetry);
            await restart(true);
            const survived = await request(server.base, 'GET', '/api/v1/runs/' + firstRetry, { tok: live });
            assert.equal(survived.body.run.error.code, 'run.interrupted', survived.text);
            fail = false;
            const third = await retry(firstRetry);
            assert.equal(third.body.run.status, 'succeeded', third.text);
            assert.equal((await get(third.body.run.id)).operation_id, op);
        });

        await t.test('workflow version drift and no longer matching steps leave observations unknown', async () => {
            const original = await server.registry.activeWorkflow(WORKFLOW);
            await server.registry.createWorkflowVersion(WORKFLOW, { description: 'Hermetic version drift' });
            const migrated = await retry(firstRetry);
            assert.equal(migrated.body.run.status, 'succeeded', migrated.text);
            assert.notEqual(migrated.body.run.workflow.version, original.version);
            assert.equal(await get(migrated.body.run.id), undefined);
            await server.registry.createWorkflowVersion(WORKFLOW, { steps: [{ ...original.steps[0], operation: 'chat' }] });
            const differentStep = await post();
            assert.equal(differentStep.body.run.status, 'succeeded', differentStep.text);
            assert.equal(await get(differentStep.body.run.id), undefined);
            await server.registry.createWorkflowVersion(WORKFLOW, { steps: original.steps });
        });

        await t.test('a failed optional SQL write rolls back only its savepoint and keeps one legacy call', async () => {
            const { directUrl } = server.testdb;
            const schema = directUrl ? createDb({ url: directUrl, service: 'd28-fault-fixture', max: 1 }) : server.db;
            try {
                await schema.query('ALTER TABLE budget_shadow_run_lineage RENAME TO d28_shadow_unavailable');
                try {
                    const n = calls;
                    const result = await post();
                    assert.equal(result.status, 201, result.text);
                    assert.equal(result.body.run.status, 'succeeded', result.text);
                    assert.deepEqual(result.body.run.output, OUTPUT);
                    assert.equal(calls, n + 1);
                    assert.equal(await server.db.prepare('SELECT 1 FROM d28_shadow_unavailable WHERE run_id=?').get(result.body.run.id), undefined);
                } finally { await schema.query('ALTER TABLE d28_shadow_unavailable RENAME TO budget_shadow_run_lineage'); }
            } finally { if (schema !== server.db) await schema.close(); }
        });

        if (server.testdb.open) await t.test('a separate PostgreSQL table lock cannot hold up legacy dispatch', async () => {
            const locker = server.testdb.open({ max: 1 });
            let id;
            try {
                await locker.tx(async tx => {
                    await tx.query('LOCK TABLE budget_shadow_run_lineage IN ACCESS EXCLUSIVE MODE');
                    const n = calls;
                    let timeout;
                    try {
                        const result = await Promise.race([post(), new Promise((_, reject) => {
                            timeout = setTimeout(() => reject(new Error('legacy run waited for the shadow lock')), 3000);
                        })]);
                        assert.equal(result.status, 201, result.text);
                        assert.equal(result.body.run.status, 'succeeded', result.text);
                        assert.equal(calls, n + 1);
                        id = result.body.run.id;
                    } finally { clearTimeout(timeout); }
                });
                assert.equal(await get(id), undefined, 'a timed-out observation stays unknown');
            } finally { await locker.close(); }
        });

        assert.equal(Number(await server.db.value('SELECT count(*) FROM budget_credit_attempts')), 0);
        assert.equal(Number(await server.db.value('SELECT count(*) FROM budget_credit_balances')), 0);
        assert.deepEqual(unexpected, []);
    } finally {
        if (server) {
            try { await server.stop(); } finally { await server.testdb.close(); }
        }
    }
});
