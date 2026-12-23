'use strict';
// The catalog says an offer is free now only when it has really answered: a free-tier offer that reads "up"
// because nobody measured it, or that only gave empty answers, is not advertised as free (plan 376).
const assert = require('assert');
const { boot, request, suite } = require('./helpers');

const t = suite('exchange-free-now');
let h;
let nowMs = Date.now();
let seq = 0;
// The catalog read is memoised; advancing this clock past 300 s makes each read see what was just inserted.
const clock = { now: () => nowMs };
const at = (hours) => new Date(nowMs - hours * 3600000).toISOString();
const uid = (p) => `${p}_${Date.now()}_${seq++}`;

async function insertRun({ status = 'succeeded', errorCode = null, created = at(2) } = {}) {
    const id = uid('run');
    await h.db.prepare(`INSERT INTO runs (id, workflow_key, workflow_version, status, requester_type, requester_id, input, input_hash,
            provider_key, model_key, error_code, created_at, started_at, finished_at)
        VALUES (?, 'ai.complete', 1, ?, 'service', 'test', '{}', 'input-hash', 'deepseek', 'deepseek-flash', ?, ?, ?, ?)`)
        .run(id, status, errorCode, created, created, created);
    return id;
}
async function insertRequest({ runId, status = 'ok', operation = 'chat', tokensOut = 7, created = at(2) }) {
    await h.db.prepare(`INSERT INTO requests (run_id, seq, operation, provider_key, model_key, status, tokens_in, tokens_out, tokens_cached, latency_ms, created_at)
        VALUES (?, 0, ?, 'deepseek', 'deepseek-flash', ?, 10, ?, 0, 100, ?)`).run(runId, operation, status, tokensOut, created);
}
async function reset() {
    await h.db.prepare('DELETE FROM requests').run();
    await h.db.prepare('DELETE FROM runs').run();
}
async function catalog(query = '') {
    nowMs += 301000;
    const r = await request(h.base, 'GET', `/api/v1/exchange/catalog${query}`);
    assert.strictEqual(r.status, 200, r.text);
    return r.body;
}
function flashOf(body) {
    const m = body.models.find((x) => x.slug === 'deepseek/deepseek-flash');
    assert.ok(m, 'the Flash model is an offer');
    const offer = m.offers.find((o) => o.provider === 'deepseek');
    assert.ok(offer, 'DeepSeek offers Flash');
    return { model: m, offer };
}

t.test('boot with DeepSeek Flash as the only free-tier chat offer', async () => {
    h = await boot({ clock, env: { AI_STUB_FALLBACK: 'false', AI_PROVIDER: 'openai', AI_API_KEY: 'test-openai-key', DEEPSEEK_KEY: 'test-deepseek-key', DEEPSEEK_API_KEY: 'test-deepseek-key' } });
    await h.registry.upsertProvider({
        key: 'deepseek', display_name: 'DeepSeek', kind: 'openai', auth_mode: 'bearer', secret_ref: 'env:DEEPSEEK_KEY',
        base_url: 'https://api.deepseek.test', capabilities: ['chat', 'json', 'tools'], provider_access: 'OWN_DEPLOYMENT',
    });
    await h.registry.upsertModel({ provider_key: 'deepseek', model_key: 'deepseek-flash', type: 'chat', context_window: 131072,
        cost: { in_per_mtok: 0.3, out_per_mtok: 1.2 } });
});

t.test('an offer nobody measured reads up, but is not free now', async () => {
    await reset();
    const body = await catalog();
    const { model, offer } = flashOf(body);
    assert.strictEqual(offer.free_tier, true, 'a named free source under the ceiling');
    assert.strictEqual(offer.status, 'up', 'no traffic reads up');
    assert.strictEqual(offer.free_now, false, 'up with no answer is no evidence');
    assert.strictEqual(model.free_now, false);
    assert.ok(!body.models.some((m) => m.kind === 'chat' && m.free_now), 'no chat model is free now');
    assert.strictEqual(body.free_available, false, 'so the free allowance is not advertised');
});

t.test('empty answers and answers that spent every token are not success', async () => {
    await reset();
    for (let i = 0; i < 3; i++) {
        const id = await insertRun({ status: 'failed', errorCode: 'output.empty' });
        await insertRequest({ runId: id, tokensOut: 0 });
    }
    for (let i = 0; i < 3; i++) {
        const id = await insertRun();
        await insertRequest({ runId: id, operation: 'generate', tokensOut: 0 });
    }
    const body = await catalog();
    const { offer } = flashOf(body);
    assert.strictEqual(offer.requests_7d, 6, 'the attempts are counted');
    assert.strictEqual(offer.status, 'up', 'the hour still reads up: every attempt came back ok');
    assert.strictEqual(offer.free_now, false, 'but none of them answered');
    assert.strictEqual(body.free_available, false);
});

t.test('a failed attempt is not success either', async () => {
    await reset();
    const id = await insertRun({ status: 'failed' });
    await insertRequest({ runId: id, status: 'error', tokensOut: 0 });
    const body = await catalog();
    assert.strictEqual(flashOf(body).offer.free_now, false);
    assert.strictEqual(body.free_available, false);
});

t.test('one successful, non-empty answer makes a healthy free-tier offer free now', async () => {
    await reset();
    const id = await insertRun();
    await insertRequest({ runId: id });
    const body = await catalog();
    const { model, offer } = flashOf(body);
    assert.strictEqual(offer.status, 'up');
    assert.strictEqual(offer.free_now, true);
    assert.strictEqual(model.free_now, true);
    assert.strictEqual(body.free_available, true);
});

t.test('an answer older than the window does not count', async () => {
    await reset();
    const old = at(24 * 8);
    const id = await insertRun({ created: old });
    await insertRequest({ runId: id, created: old });
    const body = await catalog();
    assert.strictEqual(flashOf(body).offer.free_now, false, 'the week has no answer');
    assert.strictEqual(body.free_available, false);
});

t.test('free now is the same claim whatever window the catalog is read over', async () => {
    // ?window= says what the measured figures cover; "free right now" is not one of them. An answer from 20 days ago
    // is no evidence for now on the 30-day or all-time read, and one from two days ago counts on the 24-hour read too.
    await reset();
    const old = at(24 * 20);
    const oldId = await insertRun({ created: old });
    await insertRequest({ runId: oldId, created: old });
    for (const w of ['', '?window=30d', '?window=all']) {
        const body = await catalog(w);
        assert.strictEqual(flashOf(body).offer.free_now, false, `an answer 20 days old is not free now (${w || 'default'})`);
        assert.strictEqual(body.free_available, false, `nor is the free allowance available (${w || 'default'})`);
    }
    await reset();
    const recent = at(48);
    const recentId = await insertRun({ created: recent });
    await insertRequest({ runId: recentId, created: recent });
    for (const w of ['', '?window=24h', '?window=all']) {
        const body = await catalog(w);
        assert.strictEqual(flashOf(body).offer.free_now, true, `an answer two days old is free now (${w || 'default'})`);
        assert.strictEqual(body.free_available, true);
    }
});

t.test('an offer that answers only empty right now is not free now, even after a good answer earlier', async () => {
    // The hour reads up when every attempt came back ok, empty or not (server/providers/failure.js): the good answer of
    // two days ago must not keep advertising an offer whose answers in the last hour were all empty.
    await reset();
    const earlier = at(48);
    const goodId = await insertRun({ created: earlier });
    await insertRequest({ runId: goodId, created: earlier });
    for (let i = 0; i < 3; i++) {
        const id = await insertRun({ status: 'failed', errorCode: 'output.empty', created: at(0.2) });
        await insertRequest({ runId: id, tokensOut: 0, created: at(0.2) });
    }
    let body = await catalog();
    let { offer } = flashOf(body);
    assert.strictEqual(offer.status, 'up', 'the hour still reads up');
    assert.strictEqual(offer.free_now, false, 'the offer answers empty now');
    assert.strictEqual(body.free_available, false);

    // One good answer in the same hour, beside the empty ones, is evidence again (the error rate is the status's).
    const nowId = await insertRun({ created: at(0.1) });
    await insertRequest({ runId: nowId, created: at(0.1) });
    body = await catalog();
    ({ offer } = flashOf(body));
    assert.strictEqual(offer.free_now, true, 'a good answer this hour');
    assert.strictEqual(body.free_available, true);
});

t.test('an offer whose last answers were all empty is not free now when the last hour had no traffic', async () => {
    // A quiet hour is no evidence either way: the latest attempts decide. A good answer three days ago must not keep
    // advertising an offer whose every attempt of the last day came back empty, just because nobody called it this hour.
    await reset();
    const earlier = at(72);
    const goodId = await insertRun({ created: earlier });
    await insertRequest({ runId: goodId, created: earlier });
    for (const hours of [2, 5, 9]) {
        const id = await insertRun({ status: 'failed', errorCode: 'output.empty', created: at(hours) });
        await insertRequest({ runId: id, tokensOut: 0, created: at(hours) });
    }
    let body = await catalog();
    let { offer } = flashOf(body);
    assert.strictEqual(offer.status, 'up', 'no traffic this hour reads up');
    assert.strictEqual(offer.free_now, false, 'every answer of the last day was empty');
    assert.strictEqual(body.free_available, false);
    body = await catalog('?window=30d');
    assert.strictEqual(flashOf(body).offer.free_now, false, 'the same on another window');
    assert.strictEqual(body.free_available, false);

    // One good answer in the same day, beside the empty ones, is evidence again.
    const okId = await insertRun({ created: at(3) });
    await insertRequest({ runId: okId, created: at(3) });
    body = await catalog();
    ({ offer } = flashOf(body));
    assert.strictEqual(offer.free_now, true, 'a good answer today');
    assert.strictEqual(body.free_available, true);
});

t.run();
