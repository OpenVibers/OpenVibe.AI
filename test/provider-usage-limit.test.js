'use strict';
// A provider that says "stop until a date" is paused until that date, not asked again on every request.
//
// From 12-18 01:39 UTC every call to anthropic answered HTTP 400 "You have reached your specified workspace API usage
// limits. You will regain access on …"; it read as a bad request (error_class 'request'), so the router tried it 1,584
// times before each fallback and the catalog showed 49% uptime. That answer (and its kin with a date) is the provider's
// state: the key is paused until the date for every model, skipped with skip_reason provider_paused, the owner hears it
// once in plain words, the catalog says paused until the date, and one call is tried when the date has passed.
const assert = require('assert');
const { boot, request, token, suite, seamServer, ALL, trimProviders } = require('./helpers');
const { ProviderError, limitUntil } = require('../server/providers/common');
const { classifyFailure } = require('../server/providers/failure');
const { healthText } = require('../server/console/views');
const { createObserved, fold } = require('../server/exchange/observed');

const t = suite('provider-usage-limit');
const admin = token('live', ALL);
const LIMIT = 'You have reached your specified workspace API usage limits. You will regain access on 2027-01-01 at 00:00 UTC.';
const anthropicLimit = { status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: LIMIT } } };
const JAN1 = Date.UTC(2027, 0, 1);
const HOUR = 3600000;

async function provider(h, body) {
    const r = await request(h.base, 'POST', '/api/v1/providers', { tok: admin, body: { kind: 'http', auth_mode: 'none', timeout_ms: 5000, capabilities: ['chat', 'generate', 'json'], ...body } });
    assert.strictEqual(r.status, 201, r.text);
}
async function model(h, providerKey, modelKey) {
    const r = await request(h.base, 'POST', '/api/v1/models', { tok: admin, body: { provider_key: providerKey, model_key: modelKey, type: 'chat', cost: { in_per_mtok: 1, out_per_mtok: 1 } } });
    assert.strictEqual(r.status, 201, r.text);
}
async function route(h, primary, fallbacks = []) {
    const r = await request(h.base, 'POST', '/api/v1/routes/default.chat/versions', { tok: admin, body: { primary, fallbacks, timeout_ms: 5000 } });
    assert.strictEqual(r.status, 201, r.text);
    return r.body.route;
}
const ask = (h, r, logs = []) => h.pool.execute(r, 'chat', { messages: [{ role: 'user', content: 'hello' }], maxTokens: 30, timeoutMs: 3000 }, { routeKey: r.key, routeVersion: r.version, logRequest: (e) => logs.push(e) });

t.test('the words: a usage limit is the account\'s state, with the date it names; a per-minute quota is not', () => {
    const err = (status, body) => new ProviderError(body.error.message, { status, body, code: 'provider.http' });
    const real = err(400, anthropicLimit.body);
    assert.strictEqual(classifyFailure(real).class, 'balance', 'Anthropic\'s 400 usage-limit answer is the account, not a bad request');
    assert.strictEqual(classifyFailure(real).until, JAN1);
    const other = err(429, { error: { message: 'You have used up your monthly quota. Access resumes on January 5, 2027.', type: 'quota_exceeded' } });
    assert.strictEqual(classifyFailure(other).class, 'balance', 'another provider\'s dated quota answer');
    assert.strictEqual(limitUntil(other), Date.UTC(2027, 0, 5));
    const perMinute = err(429, { error: { message: 'Quota exceeded for metric: generate_content_free_tier_requests. Please retry in 41.2s.', status: 'RESOURCE_EXHAUSTED' } });
    assert.strictEqual(classifyFailure(perMinute).class, 'rate_limit', 'a quota with no date is ordinary capacity');
    const tooLong = err(400, { error: { type: 'invalid_request_error', message: 'prompt is too long: 210000 tokens > 200000 maximum' } });
    assert.strictEqual(classifyFailure(tooLong).class, 'request', 'a real bad request stays one');
    assert.strictEqual(limitUntil(err(400, { error: { message: 'model claude-2024-01-01 does not exist' } })), null, 'a date outside a limit answer is no pause');
});

t.test('the real answer pauses the key until its date for every model; the date passes, one call, and it works again', async () => {
    let limited = true;
    const seam = await seamServer((body) => (limited ? anthropicLimit : { text: `from ${body.model}`, model: body.model, usage: { input: 3, output: 2 } }));
    const other = await seamServer(() => ({ text: 'from other', model: 'model-c', usage: { input: 3, output: 2 } }));
    let now = Date.UTC(2026, 11, 18, 1, 39);
    const clock = { now: () => now };
    const heard = [];
    const h = await boot({ clock, ownerNotify: async (n) => { heard.push(n); return true; }, env: { AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '1', AI_BREAKER_FAILURES: '5' } });
    await trimProviders(h, ['shared', 'local', 'stub']);
    try {
        await provider(h, { key: 'anth', base_url: seam.url });
        await provider(h, { key: 'other', base_url: other.url });
        await model(h, 'anth', 'sonnet');
        await model(h, 'anth', 'haiku');
        await model(h, 'other', 'model-c');
        const r = await route(h, { provider: 'anth', model: 'sonnet' }, [{ provider: 'anth', model: 'haiku' }, { provider: 'other', model: 'model-c' }]);

        // Two requests at once: each may send its own first call, neither more.
        const logs = [];
        const both = await Promise.all([ask(h, r, logs), ask(h, r, logs)]);
        for (const out of both) assert.strictEqual(out.provider, 'other', 'the fallback answered');
        assert.ok(seam.calls <= 2 && seam.calls >= 1, `no retry and no second model asked: ${seam.calls} calls`);
        const failed = logs.find((e) => e.provider_key === 'anth' && e.status === 'error');
        assert.strictEqual(failed.error_class, 'balance', 'the request log says the provider\'s state, not request');

        const sonnet = await h.pool.health('anth', 'sonnet');
        assert.strictEqual(sonnet.state, 'open');
        assert.strictEqual(sonnet.retry_at, JAN1, 'paused until the date it named');
        assert.strictEqual(sonnet.paused_until, '2027-01-01T00:00:00.000Z');
        assert.strictEqual(sonnet.status_reason, 'paused by the provider until 2027-01-01 00:00 UTC');
        assert.strictEqual(heard.length, 1, 'the owner hears it once');
        assert.match(heard[0].message, /works again on 2027-01-01 00:00 UTC/);

        // The next days: never called, every model of that key skipped with the reason.
        const before = seam.calls;
        const skips = [];
        for (const day of [1, 2, 5]) {
            now = Date.UTC(2026, 11, 18 + day);
            const out = await ask(h, r, skips);
            assert.strictEqual(out.provider, 'other');
        }
        assert.strictEqual(seam.calls, before, 'a paused key is not called before its date');
        assert.ok(skips.some((e) => e.model_key === 'sonnet' && e.skip_reason === 'provider_paused'));
        assert.ok(skips.some((e) => e.model_key === 'haiku' && e.skip_reason === 'provider_paused'), 'the other model of the same key is skipped too');

        // The admin panel says it in plain words; the catalog says paused with the date, for both models.
        const adminView = await request(h.base, 'GET', '/api/v1/providers/anth', { tok: admin });
        assert.strictEqual(adminView.status, 200, adminView.text);
        assert.strictEqual(adminView.body.provider.health.paused_until, '2027-01-01T00:00:00.000Z');
        assert.strictEqual(healthText(adminView.body.provider.health, { now }).text, 'Paused: the provider stopped this key until 2027-01-01 00:00 UTC; tries it once then');
        const catalog = await request(h.base, 'GET', '/api/v1/exchange/catalog');
        assert.strictEqual(catalog.status, 200, catalog.text);
        for (const slug of ['anth/sonnet', 'anth/haiku']) {
            const offer = catalog.body.models.find((m) => m.slug === slug).offers.find((o) => o.provider === 'anth');
            assert.strictEqual(offer.status, 'down', slug);
            assert.strictEqual(offer.paused_until, '2027-01-01T00:00:00.000Z', slug);
            assert.strictEqual(offer.status_reason, 'paused by the provider until 2027-01-01 00:00 UTC', slug);
        }

        // The date passes and the key works again: one call, then it serves.
        now = JAN1 + 1000;
        limited = false;
        const back = await ask(h, r);
        assert.strictEqual(back.provider, 'anth');
        assert.strictEqual(back.model, 'sonnet');
        assert.strictEqual(seam.calls, before + 1, 'one call after the date');
        const closed = await h.pool.health('anth', 'sonnet');
        assert.strictEqual(closed.state, 'closed');
        assert.strictEqual(closed.paused_until, null);
    } finally { await h.stop(); await seam.close(); await other.close(); }
});

t.test('a date in the past is no pause until it: an hour, then growing; a new date after the probe holds again', async () => {
    let answer = { status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'You have reached your specified workspace API usage limits. You will regain access on 2026-12-01 at 00:00 UTC.' } } };
    const seam = await seamServer(() => answer);
    const other = await seamServer(() => ({ text: 'from other', model: 'model-c', usage: { input: 3, output: 2 } }));
    let now = Date.UTC(2026, 11, 18, 1, 39);
    const clock = { now: () => now };
    const h = await boot({ clock, ownerNotify: async () => true, env: { AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0', AI_BREAKER_FAILURES: '5' } });
    await trimProviders(h, ['shared', 'local', 'stub']);
    try {
        await provider(h, { key: 'anth', base_url: seam.url });
        await provider(h, { key: 'other', base_url: other.url });
        await model(h, 'anth', 'sonnet');
        await model(h, 'other', 'model-c');
        const r = await route(h, { provider: 'anth', model: 'sonnet' }, [{ provider: 'other', model: 'model-c' }]);
        const start = now;
        assert.strictEqual((await ask(h, r)).provider, 'other');
        let health = await h.pool.health('anth', 'sonnet');
        assert.strictEqual(health.state, 'open');
        assert.strictEqual(health.retry_at, start + HOUR, 'a past date leaves the hour of our own');
        assert.strictEqual(health.paused_until, null, 'and is not shown as the provider\'s date');

        now = start + HOUR + 1;
        await ask(h, r);
        health = await h.pool.health('anth', 'sonnet');
        assert.strictEqual(seam.calls, 2, 'one probe after the hour');
        assert.strictEqual(health.retry_at, now + 2 * HOUR, 'the failed probe doubles the pause');

        // A different provider's dated answer on the next probe holds until its date.
        answer = { status: 429, body: { error: { message: 'You have used up your monthly quota. Access resumes on January 5, 2027.', type: 'quota_exceeded' } } };
        now += 2 * HOUR + 1;
        await ask(h, r);
        health = await h.pool.health('anth', 'sonnet');
        assert.strictEqual(seam.calls, 3);
        assert.strictEqual(health.paused_until, '2027-01-05T00:00:00.000Z');
    } finally { await h.stop(); await seam.close(); await other.close(); }
});

t.test('an attempt refused for the account is no sample of the model\'s uptime, logged before this change or after', async () => {
    const h = await boot({ env: { AI_STUB_FALLBACK: 'false' } });
    try {
        const created = new Date(Date.now() - 3600000).toISOString();
        let n = 0;
        const attempt = async (status, errorClass, error) => {
            const id = `run_limit_${n++}`;
            await h.db.prepare(`INSERT INTO runs (id, workflow_key, workflow_version, status, requester_type, requester_id, input, input_hash, created_at, started_at, finished_at)
                VALUES (?, 'ai.complete', 1, ?, 'service', 'test', '{}', 'h', ?, ?, ?)`).run(id, status === 'ok' ? 'succeeded' : 'failed', created, created, created);
            await h.db.prepare(`INSERT INTO requests (run_id, seq, operation, provider_key, model_key, status, tokens_out, latency_ms, error, error_class, created_at)
                VALUES (?, 0, 'chat', 'anthropic', 'claude-sonnet-5-5', ?, ?, 100, ?, ?, ?)`).run(id, status, status === 'ok' ? 5 : 0, error, errorClass, created);
        };
        for (let i = 0; i < 20; i++) await attempt('ok', null, null);
        for (let i = 0; i < 10; i++) await attempt('error', 'request', LIMIT);   // logged by the release before this one
        for (let i = 0; i < 10; i++) await attempt('error', 'balance', LIMIT);
        await attempt('error', 'transient', null);   // a real failure with no words of its own still counts
        const observed = await createObserved({ db: h.db }).read({ days: 7 });
        const draft = { providerKey: 'anthropic', modelKey: 'claude-sonnet-5-5', offer: {} };
        fold(observed, [draft]);
        assert.strictEqual(draft.offer.requests_7d, 21, 'the 20 answers and the one real failure are the samples');
        assert.strictEqual(Math.round(draft.offer.uptime * 1000) / 1000, Math.round((20 / 21) * 1000) / 1000, 'not 20 of 41 (49%)');
    } finally { await h.stop(); }
});

t.run();
