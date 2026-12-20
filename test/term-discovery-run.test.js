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

t.test('cleanup', async () => { await h.stop(); });

t.run();
