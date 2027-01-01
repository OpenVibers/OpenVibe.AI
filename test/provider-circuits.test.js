'use strict';
// Provider failure classes and the per provider+model circuit (migrations/0060).
//
// The recorded shapes of every provider's error answer are replayed against a local seam (no test
// reaches the network). A balance or auth answer opens that offer's circuit at once (an empty account pauses every model of the key); a run of
// transient failures opens it for 30 s doubling to 10 min; rate limits and malformed requests never
// open it. The state survives a restart, a key change resets it, the catalogue says up/degraded/down
// with a plain reason and since when, and the owner hears about a balance/auth circuit once.
const assert = require('assert');
const { boot, request, token, suite, seamServer, ALL, tmpDir, trimProviders } = require('./helpers');
const { ProviderError } = require('../server/providers/common');
const { classifyFailure, accountLimit } = require('../server/providers/failure');
const { createCatalog } = require('../server/exchange/catalog');
const fixtures = require('./fixtures/provider-failures.json');

const t = suite('provider-circuits');
let pairH = null;
const admin = token('live', ALL);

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

t.test('every recorded provider error shape maps to the right class', async () => {
    for (const [name, fx] of Object.entries(fixtures)) {
        if (!fx || !fx.class) continue;
        const err = new ProviderError(String((fx.body && fx.body.error && fx.body.error.message) || name), { status: fx.status, body: fx.body, code: 'provider.http' });
        assert.strictEqual(classifyFailure(err).class, fx.class, `${name} is ${fx.class}, got ${JSON.stringify(classifyFailure(err))}`);
    }
    const timeout = new ProviderError('no response within 5s', { code: 'provider.timeout' });
    assert.strictEqual(classifyFailure(timeout).class, 'transient', 'a timeout is transient');
    const unreachable = new ProviderError('connection failed: fetch failed', { code: 'provider.unreachable' });
    assert.strictEqual(classifyFailure(unreachable).class, 'transient', 'a connection failure is transient');
    assert.strictEqual(classifyFailure(new ProviderError('cancelled', { code: 'provider.cancelled' })), null, 'a cancellation is not a provider failure');
    assert.strictEqual(classifyFailure(new Error('the backend fell over')).class, 'request', 'an unshaped non-retryable error is a request error');
});

t.test('out of credit stops the key: its other model is not asked, the owner hears once, the catalogue says down', async () => {
    // DeepSeek's empty account answers 402 "Insufficient Balance" with no date. It is the account's state, not the
    // model's: before 01-01 the router still sent the next model of the same key, which heard the same refusal.
    const seam = await seamServer((body) => {
        if (body.model === 'model-a') return { status: 402, body: fixtures.deepseek_balance.body };
        return { text: 'from model-b', model: 'model-b', usage: { input: 3, output: 2 } };
    });
    const other = await seamServer(() => ({ text: 'from other', model: 'model-c', usage: { input: 3, output: 2 } }));
    let now = 1762400000000;
    const clock = { now: () => now };
    const heard = [];
    let h = await boot({ clock, ownerNotify: async (n) => { heard.push(n); return true; }, env: {
        AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0', AI_BREAKER_FAILURES: '5', AI_BREAKER_EXHAUSTED_COOLDOWN_MS: '900000',
    } });
    await trimProviders(h, ['shared', 'local', 'stub']);
    try {
        await provider(h, { key: 'seam', base_url: seam.url });
        await provider(h, { key: 'other', base_url: other.url });
        await model(h, 'seam', 'model-a');
        await model(h, 'seam', 'model-b');
        await model(h, 'other', 'model-c');
        const r = await route(h, { provider: 'seam', model: 'model-a' }, [{ provider: 'seam', model: 'model-b' }, { provider: 'other', model: 'model-c' }]);
        const logs = [];
        const first = await ask(h, r, logs);
        assert.strictEqual(first.provider, 'other', 'the next provider answers');
        assert.strictEqual(seam.calls, 1, 'one call to the empty account: neither retried nor asked again on its other model');
        const log = logs.find((e) => e.provider_key === 'seam' && e.model_key === 'model-a');
        assert.ok(log, 'the failed offer is logged');
        assert.strictEqual(log.error_class, 'balance', 'the request log records the class, not the body');
        const skippedB = logs.find((e) => e.provider_key === 'seam' && e.model_key === 'model-b');
        assert.deepStrictEqual([skippedB.status, skippedB.skip_reason], ['skipped', 'exhausted'], 'the same key\'s other model is skipped with the reason');

        const a = await h.pool.health('seam', 'model-a');
        assert.strictEqual(a.state, 'open');
        assert.strictEqual(a.failure_class, 'balance');
        assert.ok(a.exhausted_at, 'a balance circuit is exhausted');
        assert.strictEqual(a.status_reason, 'the provider says the account is out of credit');
        assert.strictEqual((await h.pool.health('seam', 'model-b')).state, 'closed', 'model-b keeps its own circuit closed: it failed nothing');
        assert.strictEqual((await h.pool.health('seam')).state, 'open', 'the provider roll-up is open');

        const again = await ask(h, r);
        assert.strictEqual(again.provider, 'other');
        assert.strictEqual(seam.calls, 1, 'the empty account is not called on the next request');
        const skipped = again.explain.attempts.find((x) => x.model === 'model-a' && x.status === 'skipped');
        assert.strictEqual(skipped.error, 'exhausted', 'the skip says why');
        assert.strictEqual(again.explain.attempts.find((x) => x.model === 'model-b').error, 'exhausted');
        assert.strictEqual(heard.length, 1, 'one owner message, not one per request');
        assert.match(heard[0].message, /out of credit/);

        const adminView = await request(h.base, 'GET', '/api/v1/providers/seam', { tok: admin });
        assert.strictEqual(adminView.status, 200, adminView.text);
        const health = adminView.body.provider.health;
        assert.strictEqual(health.status_reason, 'the provider says the account is out of credit');
        const circuit = health.circuits.find((c) => c.model_key === 'model-a');
        assert.strictEqual(circuit.state, 'open');

        const catalog = await request(h.base, 'GET', '/api/v1/exchange/catalog');
        assert.strictEqual(catalog.status, 200, catalog.text);
        for (const slug of ['seam/model-a', 'seam/model-b']) {
            const offer = catalog.body.models.find((m) => m.slug === slug).offers.find((o) => o.provider === 'seam');
            assert.strictEqual(offer.status, 'down', `${slug}: the catalogue says what the router does`);
            assert.strictEqual(offer.status_reason, 'the provider says the account is out of credit', slug);
            assert.strictEqual(offer.status_class, 'balance', slug);
            assert.ok(offer.status_since, 'the catalogue says since when');
        }
        const healthy = catalog.body.models.find((m) => m.slug === 'other/model-c').offers.find((o) => o.provider === 'other');
        assert.strictEqual(healthy.status, 'up');

        const metrics = await request(h.base, 'GET', '/metrics');
        assert.ok(/ai_provider_circuit_open\{provider="seam",model="model-a",class="balance"\} 1\n/.test(metrics.text), metrics.text);
        assert.ok(/ai_provider_failures_total\{provider="seam",class="balance"\} 1\n/.test(metrics.text), metrics.text);

        // The 15-minute probe: still open before it, half-open after; four requests at once spend one call on the key,
        // and a second 402 restarts the pause.
        now += 899999;
        assert.strictEqual((await h.pool.health('seam', 'model-a')).state, 'open');
        now += 2;
        assert.strictEqual((await h.pool.health('seam', 'model-a')).state, 'half_open');
        const four = await Promise.all([ask(h, r), ask(h, r), ask(h, r), ask(h, r)]);
        for (const out of four) assert.strictEqual(out.provider, 'other', 'the probe failed and each request moved on');
        assert.strictEqual(seam.calls, 2, 'one probe reached the key, whichever model');
        assert.strictEqual((await h.pool.health('seam', 'model-a')).state, 'open', 'the failed probe opens it again');
        assert.strictEqual(heard.length, 1, 'a reopened circuit is the same open episode: no second alert');
    } finally { await h.stop(); await seam.close(); await other.close(); }
});

t.test('the topped-up key answers on its other model and frees both; a refusal that names the request size stays that offer\'s', async () => {
    let empty = true;
    const seam = await seamServer((body) => {
        if (empty) return { status: 402, body: fixtures.deepseek_balance.body };
        return { text: `from ${body.model}`, model: body.model, usage: { input: 3, output: 2 } };
    });
    const other = await seamServer(() => ({ text: 'from other', model: 'model-c', usage: { input: 3, output: 2 } }));
    let now = 1762400000000;
    const h = await boot({ clock: { now: () => now }, ownerNotify: async () => true, env: {
        AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0', AI_BREAKER_FAILURES: '5', AI_BREAKER_EXHAUSTED_COOLDOWN_MS: '900000',
    } });
    await trimProviders(h, ['shared', 'local', 'stub']);
    try {
        await provider(h, { key: 'seam', base_url: seam.url });
        await provider(h, { key: 'other', base_url: other.url });
        await model(h, 'seam', 'model-a');
        await model(h, 'seam', 'model-b');
        await model(h, 'other', 'model-c');
        const aFirst = await route(h, { provider: 'seam', model: 'model-a' }, [{ provider: 'other', model: 'model-c' }]);
        assert.strictEqual((await ask(h, aFirst)).provider, 'other');
        const bFirst = await route(h, { provider: 'seam', model: 'model-b' }, [{ provider: 'other', model: 'model-c' }]);
        assert.strictEqual((await ask(h, bFirst)).provider, 'other');
        assert.strictEqual(seam.calls, 1, 'model-b is not asked while the account is empty');

        // Someone tops the account up; the pause ends and the probe goes to model-b: its answer frees model-a too.
        empty = false;
        now += 900001;
        const back = await ask(h, bFirst);
        assert.deepStrictEqual([back.provider, back.model], ['seam', 'model-b']);
        assert.strictEqual((await h.pool.health('seam', 'model-a')).state, 'closed', 'the key answered, so the account is not empty for any model');
        const many = await Promise.all([ask(h, aFirst), ask(h, aFirst), ask(h, bFirst)]);
        for (const out of many) assert.strictEqual(out.provider, 'seam', 'a key that works again is not held to one call at a time');

        // OpenRouter's 402 for a call bigger than the credit left: a smaller or cheaper call still goes, so only
        // that offer pauses.
        const open = { state: 'open', failure_class: 'balance', retry_at: now + 900000 };
        assert.strictEqual(accountLimit({ ...open, last_error: 'Insufficient Balance' }), true);
        assert.strictEqual(accountLimit({ ...open, last_error: 'This request requires more credits, or fewer max_tokens. You requested up to 65536 tokens, but can only afford 2000.' }), false);
        assert.strictEqual(accountLimit({ ...open, failure_class: 'transient', last_error: '503' }), false);
        assert.strictEqual(accountLimit({ ...open, state: 'closed', last_error: 'Insufficient Balance' }), false);
    } finally { await h.stop(); await seam.close(); await other.close(); }
});

t.test('older-success-same-ms: a call sent before the empty account was heard, in the same millisecond, lifts no pause; the probe after it does', async () => {
    // The clock stands still, so the late answer and the 402 carry the same time: only the pause a call was sent to
    // probe may close on its success (AI#1294 review).
    const empty = new Set();
    let holdNext = false, release = null;
    const seam = await seamServer(async (body) => {
        if (holdNext) {
            holdNext = false;
            await new Promise((r) => { release = r; });
            return { text: `late ${body.model}`, model: body.model, usage: { input: 1, output: 1 } };
        }
        if (empty.has(body.model)) return { status: 402, body: fixtures.deepseek_balance.body };
        return { text: `from ${body.model}`, model: body.model, usage: { input: 3, output: 2 } };
    });
    const other = await seamServer(() => ({ text: 'from other', model: 'model-c', usage: { input: 3, output: 2 } }));
    let now = 1762400000000;
    const h = await boot({ clock: { now: () => now }, ownerNotify: async () => true, env: {
        AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0', AI_BREAKER_FAILURES: '5', AI_BREAKER_EXHAUSTED_COOLDOWN_MS: '900000',
    } });
    await trimProviders(h, ['shared', 'local', 'stub']);
    const held = async (pending) => {
        while (!release) await new Promise((res) => setImmediate(res));
        const go = release;
        release = null;
        return () => { go(); return pending; };
    };
    try {
        await provider(h, { key: 'seam', base_url: seam.url });
        await provider(h, { key: 'other', base_url: other.url });
        await model(h, 'seam', 'model-a');
        await model(h, 'seam', 'model-b');
        await model(h, 'other', 'model-c');
        const aFirst = await route(h, { provider: 'seam', model: 'model-a' }, [{ provider: 'other', model: 'model-c' }]);
        const bFirst = await route(h, { provider: 'seam', model: 'model-b' }, [{ provider: 'other', model: 'model-c' }]);

        // B is on its way; A hears the empty account in the same millisecond; then B answers.
        empty.add('model-a');
        holdNext = true;
        const finishB = await held(ask(h, bFirst));
        assert.strictEqual((await ask(h, aFirst)).provider, 'other');
        assert.strictEqual((await h.pool.health('seam', 'model-a')).state, 'open');
        assert.strictEqual((await finishB()).provider, 'seam', 'the late call still delivers its answer');
        assert.strictEqual((await h.pool.health('seam', 'model-a')).state, 'open', 'an answer sent before the 402 does not lift it');
        const calls = seam.calls;
        assert.strictEqual((await ask(h, aFirst)).provider, 'other');
        const skip = await ask(h, bFirst);
        assert.strictEqual(skip.provider, 'other');
        assert.strictEqual(skip.explain.attempts.find((x) => x.model === 'model-b').error, 'exhausted', 'the key stays paused for its other model');
        assert.strictEqual(seam.calls, calls, 'the empty account is not called during its 15 minutes');

        // After the cooldown B is the probe of A's pause: its answer closes it.
        empty.clear();
        now += 900001;
        const back = await ask(h, bFirst);
        assert.deepStrictEqual([back.provider, back.model], ['seam', 'model-b']);
        assert.strictEqual((await h.pool.health('seam', 'model-a')).state, 'closed', 'the probe answered, so the account is not empty');

        // The same on one model: an A call on its way when another A call hears the 402 in the same millisecond.
        holdNext = true;
        const finishA = await held(ask(h, aFirst));
        empty.add('model-a');
        assert.strictEqual((await ask(h, aFirst)).provider, 'other');
        assert.strictEqual((await finishA()).provider, 'seam');
        assert.strictEqual((await h.pool.health('seam', 'model-a')).state, 'open', 'its own late answer does not lift it either');
        empty.clear();
        now += 900001;
        assert.strictEqual((await ask(h, aFirst)).provider, 'seam');
        assert.strictEqual((await h.pool.health('seam', 'model-a')).state, 'closed', 'its own probe closes it');
    } finally { await h.stop(); await seam.close(); await other.close(); }
});

t.test('reopened-during-close: B closes A only while A is the pause B was sent to probe, in the write itself', async () => {
    // B probes A's expired empty-account pause. Another 402 for A (count 2, a later retry) that commits after B's
    // success read A and before it wrote (where the audit used to wait) keeps A open: the close is conditional on the
    // episode B saw, in its own statement, and only a close that landed is audited (AI#1294 review).
    let emptyA = true, holdB = false, releaseB = null;
    const seam = await seamServer(async (body) => {
        if (body.model === 'model-a' && emptyA) return { status: 402, body: fixtures.deepseek_balance.body };
        if (holdB) { holdB = false; await new Promise((r) => { releaseB = r; }); }
        return { text: `from ${body.model}`, model: body.model, usage: { input: 3, output: 2 } };
    });
    const other = await seamServer(() => ({ text: 'from other', model: 'model-c', usage: { input: 3, output: 2 } }));
    let now = 1762400000000;
    const h = await boot({ clock: { now: () => now }, ownerNotify: async () => true, env: {
        AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0', AI_BREAKER_FAILURES: '5', AI_BREAKER_EXHAUSTED_COOLDOWN_MS: '900000',
    } });
    await trimProviders(h, ['shared', 'local', 'stub']);
    const query = h.db.query, audit = h.registry.audit;
    const closedA = [];
    h.registry.audit = async function (sub, action, type, id, opts, ...rest) {
        const m = (opts && opts.metadata) || {};
        if (action === 'provider.circuit_closed' && id === 'seam' && m.model === 'model-a') closedA.push(m);
        return audit.call(this, sub, action, type, id, opts, ...rest);
    };
    // Another 402 for A, committed as recordFailure writes it: a new opening, a later retry, count 2 or more.
    const reopenA = (count) => query.call(h.db, `UPDATE provider_circuits SET state = 'open', consecutive_failures = $1, opened_at = $2, retry_at = $3
        WHERE provider_key = 'seam' AND model_key = 'model-a'`, [count, now, now + 900000]);
    const rowA = () => h.db.prepare("SELECT state, consecutive_failures, retry_at FROM provider_circuits WHERE provider_key = 'seam' AND model_key = 'model-a'").get();
    try {
        await provider(h, { key: 'seam', base_url: seam.url });
        await provider(h, { key: 'other', base_url: other.url });
        await model(h, 'seam', 'model-a');
        await model(h, 'seam', 'model-b');
        await model(h, 'other', 'model-c');
        const aFirst = await route(h, { provider: 'seam', model: 'model-a' }, [{ provider: 'other', model: 'model-c' }]);
        const bFirst = await route(h, { provider: 'seam', model: 'model-b' }, [{ provider: 'other', model: 'model-c' }]);
        assert.strictEqual((await ask(h, aFirst)).provider, 'other');
        assert.strictEqual((await h.pool.health('seam', 'model-a')).state, 'open');

        // Changed during the close: B's own row landed, B's success has read A's rows, and the 402 commits next.
        now += 900001;
        let bClosed = false, injected = 0;
        h.db.query = async function (text, values) {
            const out = await query.call(this, text, values);
            const sql = String(text);
            if (/^\s*INSERT INTO provider_circuits\b/.test(sql) && Array.isArray(values) && values.includes('model-b') && values.includes('closed')) bClosed = true;
            else if (bClosed && !injected && /^SELECT \* FROM provider_circuits WHERE provider_key = .* ORDER BY model_key/.test(sql)) { injected++; await reopenA(2); }
            return out;
        };
        let during;
        try { during = await ask(h, bFirst); } finally { h.db.query = query; }
        assert.deepStrictEqual([during.provider, during.model], ['seam', 'model-b'], 'B probes the key and answers');
        assert.strictEqual(injected, 1, 'the 402 committed between the read and the write');
        let a = await rowA();
        assert.deepStrictEqual([a.state, Number(a.consecutive_failures), Number(a.retry_at)], ['open', 2, now + 900000], 'the new pause stays, count and later retry intact');
        assert.strictEqual(closedA.length, 0, 'a close that did not land is not audited');

        // Changed before the close: A reopens while B is on its way.
        now += 900001;
        holdB = true;
        const pending = ask(h, bFirst);
        while (!releaseB) await new Promise((res) => setImmediate(res));
        await reopenA(3);
        releaseB();
        releaseB = null;
        assert.strictEqual((await pending).provider, 'seam');
        a = await rowA();
        assert.deepStrictEqual([a.state, Number(a.consecutive_failures), Number(a.retry_at)], ['open', 3, now + 900000], 'a pause B did not see stays');
        assert.strictEqual(closedA.length, 0);

        // Unchanged: B's probe of A's pause closes it, and that close is audited once.
        now += 900001;
        emptyA = false;
        assert.strictEqual((await ask(h, bFirst)).provider, 'seam');
        a = await rowA();
        assert.deepStrictEqual([a.state, Number(a.consecutive_failures), a.retry_at], ['closed', 0, null], 'the probed pause closes');
        assert.strictEqual(closedA.length, 1, 'one audit for the close that landed');
        assert.deepStrictEqual([closedA[0].by, closedA[0].after_failures], ['model-b', 3]);
    } finally { h.db.query = query; h.registry.audit = audit; await h.stop(); await seam.close(); await other.close(); }
});

t.test('a run of transient failures opens for 30 s, doubles on a failed probe, and closes on success', async () => {
    let failing = true;
    const seam = await seamServer(() => failing ? { status: 503, body: { error: { message: 'overloaded' } } } : { text: 'back', model: 'm', usage: { input: 2, output: 1 } });
    let now = 1762400000000;
    const clock = { now: () => now };
    const h = await boot({ clock, env: {
        AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0', AI_BREAKER_FAILURES: '3',
        AI_BREAKER_BACKOFF_MS: '30000', AI_BREAKER_MAX_BACKOFF_MS: '60000',
    } });
    await trimProviders(h, ['shared', 'local', 'stub']);
    try {
        await provider(h, { key: 'seam', base_url: seam.url });
        await model(h, 'seam', 'm');
        const r = await route(h, { provider: 'seam', model: 'm' });
        for (let i = 0; i < 2; i++) await ask(h, r).catch(() => {});
        assert.strictEqual((await h.pool.health('seam', 'm')).state, 'closed', 'two failures are below the threshold');
        await ask(h, r).catch(() => {});
        let health = await h.pool.health('seam', 'm');
        assert.strictEqual(health.state, 'open');
        assert.strictEqual(health.failure_class, 'transient');
        assert.strictEqual(health.backoff_ms, 30000, 'the first pause is 30 seconds');
        assert.strictEqual(health.retry_at - health.opened_at, 30000);

        now += 30000;
        assert.strictEqual((await h.pool.health('seam', 'm')).state, 'half_open', 'one real request may probe');
        await ask(h, r).catch(() => {});
        health = await h.pool.health('seam', 'm');
        assert.strictEqual(health.state, 'open');
        assert.strictEqual(health.backoff_ms, 60000, 'a failed probe doubles the pause');

        now += 60000;
        failing = false;
        const ok = await ask(h, r);
        assert.strictEqual(ok.provider, 'seam');
        health = await h.pool.health('seam', 'm');
        assert.strictEqual(health.state, 'closed', 'a successful probe closes it');
        assert.strictEqual(health.consecutive_failures, 0);
    } finally { await h.stop(); await seam.close(); }
});

t.test('rate limits and malformed requests never open a circuit; the class is logged', async () => {
    const seam = await seamServer((body) => {
        const fx = fixtures[body.model];
        return fx ? { status: fx.status, body: fx.body } : { text: 'ok', model: body.model, usage: { input: 1, output: 1 } };
    });
    const h = await boot({ env: { AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0', AI_BREAKER_FAILURES: '5' } });
    pairH = h;
    await trimProviders(h, ['shared', 'local', 'stub']);
    try {
        await provider(h, { key: 'seam', base_url: seam.url });
        for (const name of ['deepseek_balance', 'anthropic_credit', 'openai_auth', 'anthropic_auth', 'openrouter_rate', 'gemini_quota', 'deepseek_transient', 'context_too_long', 'bad_image']) {
            // An empty account stops every model of its key: each balance shape is heard on a key of its own.
            const key = fixtures[name].class === 'balance' ? `seam-${name.replace(/_/g, '-')}` : 'seam';
            if (key !== 'seam') await provider(h, { key, base_url: seam.url });
            await model(h, key, name);
            const r = await route(h, { provider: key, model: name });
            const logs = [];
            await ask(h, r, logs).catch(() => {});
            const health = await h.pool.health(key, name);
            const expected = fixtures[name].class;
            assert.strictEqual(logs.find((e) => e.status === 'error').error_class, expected, `${name} logged as ${expected}`);
            if (expected === 'rate_limit' || expected === 'request' || expected === 'transient') {
                assert.strictEqual(health.state, 'closed', `${name} must not open the circuit`);
            } else {
                assert.strictEqual(health.state, 'open', `${name} opens at once`);
            }
        }
        const counts = await h.db.prepare('SELECT failure_class, SUM(count)::bigint AS n FROM provider_failure_counts GROUP BY failure_class').all();
        const by = Object.fromEntries(counts.map((x) => [x.failure_class, Number(x.n)]));
        assert.ok(by.balance >= 2 && by.auth >= 2 && by.rate_limit >= 2 && by.request >= 2 && by.transient >= 1, JSON.stringify(by));
    } finally { await seam.close(); }
});

t.test('the catalogue measures degraded from the last hour, never below 10 requests', async () => {
    const shared = pairH;
    pairH = null;
    const h = shared || await boot({ env: { AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0', AI_BREAKER_FAILURES: '5' } });
    if (!shared) await trimProviders(h, ['shared', 'local', 'stub']);
    try {
        for (const table of ['provider_failure_counts', 'provider_health', 'provider_circuits', 'provider_route_state', 'provider_model_syncs', 'provider_model_health']) {
            try { await h.db.prepare(`DELETE FROM ${table}`).run(); } catch {}
        }
        await provider(h, { key: 'seam', base_url: 'http://127.0.0.1:1/x' });
        await model(h, 'seam', 'm');
        const catalog = createCatalog({ db: h.db, registry: h.registry, pool: h.pool, env: h.env, config: h.config });
        const offerOf = async () => (await catalog.models({ days: 7 })).models.find((m) => m.slug === 'seam/m').offers.find((o) => o.provider === 'seam');
        assert.strictEqual((await offerOf()).status, 'up');
        const now = Date.now();
        const ins = h.db.prepare('INSERT INTO requests (operation, provider_key, model_key, status, error_class, created_at) VALUES (?, ?, ?, ?, ?, ?)');
        for (let i = 0; i < 9; i++) await ins.run('chat', 'seam', 'm', 'ok', null, new Date(now - 300000).toISOString());
        await ins.run('chat', 'seam', 'm', 'error', 'transient', new Date(now - 120000).toISOString());
        let offer = await offerOf();
        assert.strictEqual(offer.status, 'degraded', '1 of 10 is over 5%');
        assert.strictEqual(offer.status_reason, 'too many errors in the last hour');
        assert.ok(offer.status_since, 'the first error of the window');
        await h.db.prepare("DELETE FROM requests WHERE provider_key='seam' AND model_key='m' AND status='ok' AND created_at < ?").run(new Date(now - 1000).toISOString());
        offer = await offerOf();
        assert.strictEqual(offer.status, 'up', '9 requests is below the measured floor');
    } finally { await h.stop(); }
});

t.test('a restart keeps the circuit; a new provider key clears it', async () => {
    const seam = await seamServer(() => ({ status: 401, body: fixtures.openai_auth.body }));
    const dir = tmpDir();
    const env = { AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0', TEST_KEY_A: 'key-aaa', TEST_KEY_B: 'key-bbb' };
    let h = await boot({ dir, env });
    await trimProviders(h, ['shared', 'local', 'stub']);
    try {
        await provider(h, { key: 'keyed', base_url: seam.url, auth_mode: 'bearer', secret_ref: 'env:TEST_KEY_A' });
        await model(h, 'keyed', 'm');
        const r = await route(h, { provider: 'keyed', model: 'm' });
        await ask(h, r).catch(() => {});
        assert.strictEqual((await h.pool.health('keyed', 'm')).state, 'open');
        assert.strictEqual((await h.pool.health('keyed', 'm')).failure_class, 'auth');
        assert.strictEqual((await h.pool.health('keyed', 'm')).status_reason, 'the key was refused');
        await h.stop();
        h = await boot({ dir, env });
        assert.strictEqual((await h.pool.health('keyed', 'm')).state, 'open', 'the circuit survived the restart');
        const counts = await h.db.prepare("SELECT count FROM provider_failure_counts WHERE provider_key='keyed' AND failure_class='auth'").get();
        assert.ok(Number(counts.count) >= 1, 'the failure count survived too');
        const changed = await request(h.base, 'PATCH', '/api/v1/providers/keyed', { tok: admin, body: { secret_ref: 'env:TEST_KEY_B' } });
        assert.strictEqual(changed.status, 200, changed.text);
        assert.strictEqual((await h.pool.health('keyed', 'm')).state, 'closed', 'a new key closes the old key\'s circuit');
    } finally { await h.stop(); await seam.close(); }
});

t.run();
