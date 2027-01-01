'use strict';
// blog.changelog.tag is background work (Blog's tagger runs on a timer, nobody waits): its runs take the background
// latency class and its step asks for 120 s, so a slow model is not cut off at the provider's own chat timeout.
// 2027-01-01: on the interactive default.json route the 30 s provider timeout cut the free gemma-4-26b off, and 141 of
// Google AI Studio's 142 failed tries in a day were this job. Here the provider's timeout is 1 s and the model answers
// in 1.1 s: the interactive route fails the call, the changelog run succeeds.
const assert = require('assert');
const { boot, request, token, suite, seamServer } = require('./helpers');
const changelog = require('../server/workflows/changelog');

const t = suite('changelog-background');
const ENV = { AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0', AI_BREAKER_FAILURES: '50', AI_PROVIDER: 'openai', AI_MODEL: 'gpt-4o-mini' };
const CAP = token('blog', ['ai.run.create', 'ai.run.read'], { sub: 'svc:blog', ns: ['blog.*'] });
const TAGS = { tags: [{ id: '1', kind: 'fixed', areas: ['chat'], plain: 'Chat no longer jumps while you read history' }] };

t.test('the definition: the background route and 120 s on the step', () => {
    const wf = changelog.workflows[0];
    assert.strictEqual(changelog.templates[0].default_route, 'background.json');
    assert.strictEqual(wf.default_route, 'background.json');
    assert.strictEqual(wf.steps[0].params.timeout_ms, 120000);
    assert.strictEqual(changelog.TIMEOUT_MS, 120000);
});

t.test('a tag run outlasts the provider\'s 1 s chat timeout and runs in the background class', async () => {
    const up = await seamServer(async () => {
        await new Promise((r) => setTimeout(r, 1100));
        return { choices: [{ message: { role: 'assistant', content: JSON.stringify(TAGS) }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 20 } };
    });
    const h = await boot({ env: { ...ENV, AI_BASE_URL: `${up.url}/v1`, AI_PROVIDER_TIMEOUT_MS: '1000' } });
    try {
        assert.strictEqual((await h.registry.getProvider('shared')).timeout_ms, 1000);
        // The same slow answer on the interactive JSON route is cut off: that is what happened to the tagger before.
        const json = await h.registry.resolveRoute('default.json');
        await assert.rejects(() => h.pool.execute(json, 'generate', { messages: [{ role: 'user', content: 'tag' }], maxTokens: 50 }, { routeKey: json.key }),
            'default.json keeps the provider\'s 1 s timeout');

        const input = { entries: [{ id: '1', service: 'chat', subject: 'Fix scroll jump when a message arrives while reading history (#361)' }] };
        const r = await request(h.base, 'POST', '/api/v1/runs?wait=20000', { tok: CAP, body: { workflow: 'blog.changelog.tag', input } });
        assert.ok([200, 201].includes(r.status), r.text);
        assert.strictEqual(r.body.run.status, 'succeeded', JSON.stringify(r.body.run.error));
        assert.strictEqual(r.body.run.provenance.provider, 'shared', 'the slow model answered, not a fallback');
        assert.deepStrictEqual(r.body.run.output.tags, TAGS.tags);
        const row = await h.db.prepare('SELECT latency_class FROM runs WHERE id = ?').get(r.body.run.id);
        assert.strictEqual(row.latency_class, 'background');
    } finally { await h.stop(); await up.close(); }
});

t.run();
