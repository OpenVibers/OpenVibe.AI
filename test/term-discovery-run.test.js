'use strict';
// network.term_discovery execution: a revision is required, the published page text is never kept on the run record,
// data_policy: 'private' keeps the run on a private offer, and one deterministic idempotency key per revision reuses
// the same queued/running run instead of starting a second one.
const assert = require('assert');
const { boot, request, token, suite } = require('./helpers');

const t = suite('term-discovery-run');
const CAP = token('network', ['ai.run.create', 'ai.run.read'], { sub: 'svc:network', ns: ['network.*'] });
let h;

t.test('boot with a private local deployment', async () => {
    h = await boot();
    await h.registry.upsertProvider({
        key: 'private-local', kind: 'stub', status: 'active', auth_mode: 'none', default_model: 'p-model',
        capabilities: ['chat', 'generate', 'json'], provider_access: 'OWN_DEPLOYMENT',
        metadata: { local: true, paid: false, billing_profile: 'free', delay_ms: 150 },
    }, { actor: 'test' });
    await h.registry.upsertModel({
        provider_key: 'private-local', model_key: 'p-model', type: 'chat', status: 'active', supports: { json: true },
        cost: { in_per_mtok: 0, out_per_mtok: 0, cached_per_mtok: 0 },
    }, { actor: 'test' });
});

t.test('a private run keeps no page text, requires a revision and rejects wrong types', async () => {
    const input = { site: 'blog', url: 'https://openvibe.blog/p/x', revision: 'rev-1', title: 'NAT traversal', text: 'PRIVATE PAGE TEXT Tailscale Funnel' };
    const body = { workflow: 'network.term_discovery', input, idempotency_key: 'term-discovery:test-rev-1', data_policy: 'private' };
    const r = await request(h.base, 'POST', '/api/v1/runs?wait=10000', { tok: CAP, body });
    assert.strictEqual(r.status, 201, r.text);
    assert.strictEqual(r.body.run.status, 'succeeded', JSON.stringify(r.body.run.error));
    assert.strictEqual(r.body.run.provenance.provider, 'private-local', 'data_policy private serves only a private offer');
    assert.strictEqual(r.body.run.explain.privacy.label, 'private');
    const row = await h.db.prepare('SELECT input, options FROM runs WHERE id = ?').get(r.body.run.id);
    assert.ok(!row.input.includes('PRIVATE PAGE TEXT'), 'published page text is not retained on the run');
    assert.ok(row.input.includes('not_retained'));
    assert.strictEqual(JSON.parse(row.options).input_retained, false);

    const missing = await request(h.base, 'POST', '/api/v1/runs', {
        tok: CAP, body: { workflow: 'network.term_discovery', input: { site: 'blog', url: 'https://openvibe.blog/p/x', title: 'T', text: 'Body' } },
    });
    assert.strictEqual(missing.status, 422, missing.text);
    assert.strictEqual(missing.body.code, 'input.invalid');
    assert.ok((missing.body.errors || []).some((e) => /revision/.test(String(e.path) + ' ' + String(e.message))), 'revision is required');
});

t.test('the same revision key reuses one queued/running run; a different revision gets its own', async () => {
    const input = { site: 'blog', url: 'https://openvibe.blog/p/y', revision: 'rev-2', title: 'Other', text: 'WebRTC text' };
    const body = { workflow: 'network.term_discovery', input, idempotency_key: 'term-discovery:test-rev-2', data_policy: 'private' };
    const first = await request(h.base, 'POST', '/api/v1/runs', { tok: CAP, body });
    assert.strictEqual(first.status, 202, first.text);
    assert.ok(['queued', 'running'].includes(first.body.run.status));
    assert.strictEqual(first.headers.get('location'), `/api/v1/runs/${first.body.run.id}`);
    const replay = await request(h.base, 'POST', '/api/v1/runs', { tok: CAP, body });
    assert.strictEqual(replay.status, 200, replay.text);
    assert.strictEqual(replay.body.run.id, first.body.run.id, 'the idempotent retry reuses the same run');
    const count = await h.db.prepare("SELECT COUNT(*)::int AS n FROM runs WHERE requester_type = 'service' AND requester_id = 'network' AND idempotency_key = ?").get(body.idempotency_key);
    assert.strictEqual(count.n, 1, 'one run row for one revision key');
    let done = null;
    for (let i = 0; i < 100; i++) {
        const got = await request(h.base, 'GET', `/api/v1/runs/${first.body.run.id}`, { tok: CAP });
        if (got.body.run && ['succeeded', 'failed', 'cancelled'].includes(got.body.run.status)) { done = got.body.run; break; }
        await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(done && done.status === 'succeeded', JSON.stringify(done && done.error));
    assert.strictEqual(done.idempotency_key, body.idempotency_key);

    const other = await request(h.base, 'POST', '/api/v1/runs?wait=10000', {
        tok: CAP, body: { ...body, input: { ...input, revision: 'rev-3' }, idempotency_key: 'term-discovery:test-rev-3' },
    });
    assert.strictEqual(other.status, 201, other.text);
    assert.notStrictEqual(other.body.run.id, first.body.run.id, 'a new revision runs under its own key');
});

t.test('a cancelled no-retention run recovers with fresh input, idempotently and boundedly', async () => {
    const input = { site: 'blog', url: 'https://openvibe.blog/p/recover', revision: 'rev-r1', title: 'Recovery', text: 'Tailscale Funnel' };
    const body = { workflow: 'network.term_discovery', input, idempotency_key: 'term-discovery:recover-r1', data_policy: 'private' };
    const first = await request(h.base, 'POST', '/api/v1/runs', { tok: CAP, body });
    assert.strictEqual(first.status, 202, first.text);
    const oldId = first.body.run.id;
    const cancelled = await request(h.base, 'POST', `/api/v1/runs/${oldId}/cancel`, { tok: CAP });
    assert.strictEqual(cancelled.body.run.status, 'cancelled');
    const replay = await request(h.base, 'POST', '/api/v1/runs', { tok: CAP, body });
    assert.strictEqual(replay.status, 200, replay.text);
    assert.strictEqual(replay.body.run.id, oldId);
    assert.strictEqual(replay.body.run.status, 'cancelled');
    const refused = await request(h.base, 'POST', `/api/v1/runs/${oldId}/retry`, { tok: CAP });
    assert.strictEqual(refused.status, 409);
    assert.strictEqual(refused.body.code, 'run.input_not_retained');
    const wrongInput = await request(h.base, 'POST', `/api/v1/runs/${oldId}/retry?wait=10000`, { tok: CAP, body: { input: { ...input, text: 'Different publisher text' } } });
    assert.strictEqual(wrongInput.status, 409, wrongInput.text);
    assert.strictEqual(wrongInput.body.code, 'run.input_mismatch', 'fresh input is bound to the original revision and content');
    const recovered = await request(h.base, 'POST', `/api/v1/runs/${oldId}/retry?wait=10000`, { tok: CAP, body: { input } });
    assert.strictEqual(recovered.status, 201, recovered.text);
    assert.strictEqual(recovered.body.run.status, 'succeeded', JSON.stringify(recovered.body.run.error));
    assert.notStrictEqual(recovered.body.run.id, oldId);
    assert.strictEqual(recovered.body.run.retry_of, oldId);
    const child = await h.db.prepare('SELECT input, options FROM runs WHERE id = ?').get(recovered.body.run.id);
    assert.ok(!child.input.includes('Tailscale Funnel'));
    assert.ok(child.input.includes('not_retained'));
    assert.strictEqual(JSON.parse(child.options).input_retained, false, 'recovery still keeps no publisher input');
    const again = await request(h.base, 'POST', `/api/v1/runs/${oldId}/retry?wait=10000`, { tok: CAP, body: { input } });
    assert.strictEqual(again.body.run.id, recovered.body.run.id, 'same fresh input replays the same recovery run');
    assert.strictEqual((await h.db.prepare('SELECT COUNT(*)::int AS n FROM runs WHERE retry_of = ?').get(oldId)).n, 1, 'one recovery run per source and fresh input');

    // Concurrent identical recovery requests return the same single child.
    const sharedInput = { site: 'blog', url: 'https://openvibe.blog/p/concurrent-recovery', revision: 'rev-c1', title: 'Concurrent recovery', text: 'WebRTC' };
    const sharedBody = { workflow: 'network.term_discovery', input: sharedInput, idempotency_key: 'term-discovery:recover-c1', data_policy: 'private' };
    const sharedOpen = await request(h.base, 'POST', '/api/v1/runs', { tok: CAP, body: sharedBody });
    assert.strictEqual(sharedOpen.status, 202, sharedOpen.text);
    await request(h.base, 'POST', `/api/v1/runs/${sharedOpen.body.run.id}/cancel`, { tok: CAP });
    const concurrent = await Promise.all(Array.from({ length: 5 }, () => request(h.base, 'POST', `/api/v1/runs/${sharedOpen.body.run.id}/retry?wait=10000`, { tok: CAP, body: { input: sharedInput } })));
    assert.ok(concurrent.every((r) => r.status === 201 && r.body.run.status === 'succeeded'), JSON.stringify(concurrent.map((r) => [r.status, r.body && r.body.code])));
    assert.strictEqual(new Set(concurrent.map((r) => r.body.run.id)).size, 1, 'concurrent recoveries return one run');
    assert.strictEqual((await h.db.prepare('SELECT COUNT(*)::int AS n FROM runs WHERE retry_of = ?').get(sharedOpen.body.run.id)).n, 1);

    // A lineage that keeps getting cancelled stops after three fresh-input recoveries.
    await h.registry.upsertProvider({ key: 'private-local', metadata: { local: true, paid: false, billing_profile: 'free', delay_ms: 2000 } }, { actor: 'test' });
    const boundInput = { site: 'blog', url: 'https://openvibe.blog/p/bound', revision: 'rev-r2', title: 'Bound', text: 'WebRTC' };
    const boundBody = { workflow: 'network.term_discovery', input: boundInput, idempotency_key: 'term-discovery:recover-r2', data_policy: 'private' };
    const opened = await request(h.base, 'POST', '/api/v1/runs', { tok: CAP, body: boundBody });
    assert.strictEqual(opened.status, 202, opened.text);
    let current = opened.body.run.id;
    assert.strictEqual((await request(h.base, 'POST', `/api/v1/runs/${current}/cancel`, { tok: CAP })).body.run.status, 'cancelled');
    for (let i = 1; i <= 3; i++) {
        const next = await request(h.base, 'POST', `/api/v1/runs/${current}/retry`, { tok: CAP, body: { input: boundInput } });
        assert.strictEqual(next.status, 202, `retry ${i}: ${next.text}`);
        current = next.body.run.id;
        assert.strictEqual((await request(h.base, 'POST', `/api/v1/runs/${current}/cancel`, { tok: CAP })).body.run.status, 'cancelled');
    }
    const limited = await request(h.base, 'POST', `/api/v1/runs/${current}/retry`, { tok: CAP, body: { input: boundInput } });
    assert.strictEqual(limited.status, 409, limited.text);
    assert.strictEqual(limited.body.code, 'run.retry_limit');
    await h.registry.upsertProvider({ key: 'private-local', metadata: { local: true, paid: false, billing_profile: 'free', delay_ms: 150 } }, { actor: 'test' });
});

t.test('fresh recovery preserves the original workflow version and no-retention across workflow changes', async () => {
    const input = { site: 'blog', url: 'https://openvibe.blog/p/scope', revision: 'rev-s1', title: 'Scope', text: 'PRIVATE SCOPE TEXT WebRTC' };
    const body = { workflow: 'network.term_discovery', input, idempotency_key: 'term-discovery:scope-1', data_policy: 'private', options: { debug: true } };
    const first = await request(h.base, 'POST', '/api/v1/runs', { tok: CAP, body });
    assert.strictEqual(first.status, 202, first.text);
    const oldId = first.body.run.id;
    assert.strictEqual((await request(h.base, 'POST', `/api/v1/runs/${oldId}/cancel`, { tok: CAP })).body.run.status, 'cancelled');
    await h.registry.createWorkflowVersion('network.term_discovery', { description: 'retaining version', metadata: { effort: 'low', retain_input: true } }, { actor: 'test' });
    const recovered = await request(h.base, 'POST', `/api/v1/runs/${oldId}/retry?wait=10000`, { tok: CAP, body: { input } });
    assert.strictEqual(recovered.status, 201, recovered.text);
    assert.strictEqual(recovered.body.run.status, 'succeeded', JSON.stringify(recovered.body.run.error));
    assert.strictEqual(recovered.body.run.workflow.version, 1, 'recovery keeps the original workflow version');
    const row = await h.db.prepare('SELECT input, options, workflow_version FROM runs WHERE id = ?').get(recovered.body.run.id);
    assert.strictEqual(row.workflow_version, 1);
    assert.ok(!row.input.includes('PRIVATE SCOPE TEXT'), 'recovery keeps no-retention even after a workflow change');
    assert.strictEqual(JSON.parse(row.options).input_retained, false);
    assert.strictEqual(JSON.parse(row.options).debug, false, 'debug logging cannot turn recovery into retained input');
});

t.test('recovery rechecks workflow access and refuses archived versions and orphaned budgets', async () => {
    await h.registry.upsertProvider({ key: 'private-local', metadata: { local: true, paid: false, billing_profile: 'free', delay_ms: 2000 } }, { actor: 'test' });
    const input = { site: 'blog', url: 'https://openvibe.blog/p/access', revision: 'rev-a1', title: 'Access', text: 'Tailscale Funnel' };
    const body = { workflow: 'network.term_discovery', version: 1, input, idempotency_key: 'term-discovery:access-1', data_policy: 'private' };
    const first = await request(h.base, 'POST', '/api/v1/runs', { tok: CAP, body });
    assert.strictEqual(first.status, 202, first.text);
    const id = first.body.run.id;
    assert.strictEqual((await request(h.base, 'POST', `/api/v1/runs/${id}/cancel`, { tok: CAP })).body.run.status, 'cancelled');

    const narrowed = token('network', ['ai.run.create', 'ai.run.read'], { sub: 'svc:network', ns: ['ai.*'] });
    const denied = await request(h.base, 'POST', `/api/v1/runs/${id}/retry?wait=10000`, { tok: narrowed, body: { input } });
    assert.strictEqual(denied.status, 403, denied.text);
    assert.strictEqual(denied.body.code, 'capability.namespace_denied');

    await h.registry.setStatus('workflow', 'network.term_discovery', 1, 'archived', { actor: 'test' });
    try {
        const inactive = await request(h.base, 'POST', `/api/v1/runs/${id}/retry?wait=10000`, { tok: CAP, body: { input } });
        assert.strictEqual(inactive.status, 409, inactive.text);
        assert.strictEqual(inactive.body.code, 'workflow.inactive');
    } finally {
        await h.registry.setStatus('workflow', 'network.term_discovery', 1, 'active', { actor: 'test' });
    }

    const child = await request(h.base, 'POST', `/api/v1/runs/${id}/retry`, { tok: CAP, body: { input } });
    assert.strictEqual(child.status, 202, child.text);
    const childId = child.body.run.id;
    assert.strictEqual((await request(h.base, 'POST', `/api/v1/runs/${childId}/cancel`, { tok: CAP })).body.run.status, 'cancelled');

    // Simulate retention removing the original run (and its budget row) while the recovery child survives.
    await h.db.prepare("UPDATE runs SET finished_at = '2000-01-01T00:00:00Z' WHERE id = ?").run(id);
    await h.runs.prune(30);
    assert.strictEqual(await h.db.prepare('SELECT 1 AS x FROM runs WHERE id = ?').get(id), undefined, 'the original run was pruned');
    const orphaned = await request(h.base, 'POST', `/api/v1/runs/${childId}/retry?wait=10000`, { tok: CAP, body: { input } });
    assert.strictEqual(orphaned.status, 409, orphaned.text);
    assert.strictEqual(orphaned.body.code, 'run.recovery_orphaned');
    await h.registry.upsertProvider({ key: 'private-local', metadata: { local: true, paid: false, billing_profile: 'free', delay_ms: 150 } }, { actor: 'test' });
});

t.test('cleanup', async () => { await h.stop(); });

t.run();
