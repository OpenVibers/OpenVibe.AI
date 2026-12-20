'use strict';

const assert = require('node:assert/strict');
const { createProviderPool } = require('../server/providers');
const { load } = require('../server/config');
const { memo } = require('../server/read-memo');

function gate() {
    let release;
    const promise = new Promise((resolve) => { release = resolve; });
    return { promise, release };
}

async function reached(event, run, label) {
    let timer;
    try {
        await Promise.race([
            event.promise,
            run.then(() => { throw new Error('request finished before ' + label); }),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timed out waiting for ' + label)), 5000); }),
        ]);
    } finally { clearTimeout(timer); }
}

// Only the circuit tables are stateful: the real pool/router and HTTP adapter run against
// inert responses and the test controls exactly when a read/write resolves.
function fixture(retries = 0) {
    const circuits = new Map(), legacy = new Map(), offers = new Map(), responses = new Map();
    const hooks = {};
    const calls = new Map();
    const id = (provider, model) => provider + '|' + model;
    const epoch = '2026-11-13T10:00:30.000Z';
    let time = Date.parse(epoch);
    let sequence = 0;
    const db = { prepare(sql) {
        return {
            async get(provider, model) {
                if (sql.startsWith('SELECT * FROM provider_circuits WHERE provider_key = ? AND model_key = ?')) {
                    const row = circuits.get(id(provider, model));
                    const snapshot = row && { ...row };
                    // Wait after the SELECT captured its old value, and only in dispatch;
                    // planning also reads circuit state inside its separate memo.
                    if (!memo()) await hooks.afterHealth?.(provider, snapshot);
                    return snapshot;
                }
                if (sql.startsWith('SELECT * FROM provider_health WHERE provider_key = ?')) return legacy.get(provider);
                return undefined;
            },
            async all(provider) {
                return sql.startsWith('SELECT * FROM provider_circuits WHERE provider_key = ? ORDER BY')
                    ? [...circuits.values()].filter((row) => row.provider_key === provider) : [];
            },
            async run(row) {
                if (sql.startsWith('INSERT INTO provider_failure_counts')) await hooks.beforeFailure?.(row.provider_key);
                if (sql.startsWith('INSERT INTO provider_circuits')) circuits.set(id(row.provider_key, row.model_key), { ...row });
                if (sql.startsWith('INSERT INTO provider_health')) legacy.set(row.provider_key, { ...row });
                return { changes: 1 };
            },
        };
    } };
    const registry = {
        async getProvider(key) { await hooks.beforeProvider?.(key); return offers.get(key); },
        async getModel(provider, model) {
            return { provider_key: provider, model_key: model, status: 'active', type: 'chat', metadata: {} };
        },
        async listProviders() { return [...offers.values()]; },
        async getRoute() { return null; },
        async audit() {},
    };
    const env = { NODE_ENV: 'test', AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: String(retries), AI_PROVIDER_RETRY_DELAY_MS: '0',
        AI_BREAKER_FAILURES: '1', AI_BREAKER_COOLDOWN_MS: '60000', AI_LOCAL_LLM_CONCURRENCY: '1' };
    const pool = createProviderPool({
        db, registry, env, config: load(env), clock: { now: () => time }, log: { warn() {}, error() {} },
        async fetchImpl(url, init) {
            const key = new URL(url).pathname.slice(1);
            assert.strictEqual(new URL(url).origin, 'https://provider.fixture.invalid');
            assert.ok(responses.has(key), 'only declared fake providers can answer');
            calls.set(key, (calls.get(key) || 0) + 1);
            const body = JSON.parse(init.body);
            const status = await responses.get(key)(body.model);
            return new Response(JSON.stringify(status === 200 ? { text: 'fictional answer', model: body.model }
                : { error: { message: 'fictional provider failure' } }), { status });
        },
    });
    return {
        pool, hooks, circuits, legacy, calls,
        advance: (ms) => { time += ms; },
        open(provider, model) {
            const row = { provider_key: provider, model_key: model, state: 'open', failure_class: 'transient',
                opened_at: time - 61000, retry_at: time - 1000, consecutive_failures: 1 };
            if (model) circuits.set(id(provider, model), row);
            else legacy.set(provider, row);
        },
        provider(key, respond, { local = false } = {}) {
            offers.set(key, { key, status: 'active', kind: 'http', auth_mode: 'none', capabilities: ['chat'],
                default_model: key + '-model', billing_profile: 'free', timeout_ms: 8000,
                base_url: 'https://provider.fixture.invalid/' + key, updated_at: epoch, metadata: { local } });
            responses.set(key, respond);
        },
        run(primary, fallback, { constraints, model } = {}) {
            const route = { key: 'test.probe-lifecycle', primary: { provider: primary, model },
                fallbacks: fallback ? [{ provider: fallback }] : [], constraints };
            return pool.execute(route, 'chat', { messages: [{ role: 'user', content: 'fictional request ' + ++sequence }] });
        },
    };
}

async function lateRead() {
    const f = fixture(), writeStarted = gate(), finishWrite = gate(), remoteStarted = gate(), finishRemote = gate(),
        observed = gate(), returnObservation = gate();
    let blockRemote = false, first, second;
    f.provider('unavailable', async () => {
        if (blockRemote) {
            blockRemote = false;
            remoteStarted.release();
            await finishRemote.promise;
        }
        return 500;
    });
    f.provider('healthy', () => 200);
    const run = () => f.run('unavailable', 'healthy');
    try {
        assert.strictEqual((await run()).provider, 'healthy');
        assert.strictEqual(f.calls.get('unavailable'), 1);
        f.advance(61000);
        f.hooks.beforeFailure = async (provider) => {
            if (provider === 'unavailable') { f.hooks.beforeFailure = null; writeStarted.release(); await finishWrite.promise; }
        };
        first = run();
        await reached(writeStarted, first, 'pending failure write');
        assert.strictEqual((await run()).provider, 'healthy');
        assert.strictEqual(f.calls.get('unavailable'), 2, 'an outstanding outcome write stays covered by the reservation');
        finishWrite.release();
        await first;
        first = null;

        f.advance(600000);
        blockRemote = true;
        first = run();
        await reached(remoteStarted, first, 'upstream half-open probe');
        f.hooks.afterHealth = async (provider) => {
            if (provider === 'unavailable') { f.hooks.afterHealth = null; observed.release(); await returnObservation.promise; }
        };
        second = run();
        await reached(observed, second, 'observed half-open dispatch read');
        finishRemote.release();
        await first;
        first = null;
        assert.strictEqual((await f.pool.health('unavailable', 'unavailable-model')).state, 'open');
        returnObservation.release();
        assert.strictEqual((await second).provider, 'healthy');
        second = null;
        assert.strictEqual(f.calls.get('unavailable'), 3, 'the old half-open observation cannot dispatch a fourth provider request');
    } finally {
        finishWrite.release();
        finishRemote.release();
        returnObservation.release();
        await Promise.allSettled([first, second]);
    }
}

async function localEligibility() {
    const f = fixture(), localHeld = gate(), releaseLocal = gate();
    let occupy = false, providerUp = false, sawHalfOpen = false, occupying;
    f.provider('local-recover', () => providerUp ? 200 : 500, { local: true });
    f.provider('local-holder', async () => {
        if (occupy) {
            occupy = false;
            localHeld.release();
            await releaseLocal.promise;
        }
        return 200;
    }, { local: true });
    const run = () => f.run('local-recover', 'local-holder', { constraints: { provider_scope: 'local' } });
    try {
        assert.strictEqual((await run()).provider, 'local-holder');
        assert.strictEqual(f.calls.get('local-recover'), 1);
        f.advance(61000);
        providerUp = true;
        occupy = true;
        occupying = f.run('local-holder');
        await reached(localHeld, occupying, 'occupied local model slot');
        f.hooks.afterHealth = (key) => { if (key === 'local-recover') sawHalfOpen = true; };
        f.hooks.beforeProvider = (key) => {
            if (sawHalfOpen && key === 'local-holder') {
                f.hooks.beforeProvider = null;
                throw new Error('fixture local eligibility read failed');
            }
        };
        await assert.rejects(run(), /fixture local eligibility read failed/);
        assert.ok(sawHalfOpen && !f.hooks.beforeProvider);
        assert.strictEqual(f.calls.get('local-recover'), 1, 'the eligibility failure occurred before upstream dispatch');
        releaseLocal.release();
        await occupying;
        occupying = null;
        assert.strictEqual((await run()).provider, 'local-recover', 'the next request can take the unused probe');
        assert.strictEqual(f.calls.get('local-recover'), 2);
    } finally {
        releaseLocal.release();
        await Promise.allSettled([occupying]);
    }
}


async function circuitIdentity(legacy) {
    const f = fixture(), upstream = gate(), finish = gate();
    let first;
    f.provider('shared', async (model) => {
        if (model === 'first') {
            upstream.release();
            await finish.promise;
            return 500;
        }
        return 200;
    });
    f.provider('healthy', () => 200);
    if (legacy) f.open('shared');
    else {
        f.open('shared', 'first');
        f.open('shared', 'second');
    }
    try {
        first = f.run('shared', 'healthy', { model: 'first' });
        await reached(upstream, first, 'first model probe');
        assert.strictEqual((await f.run('shared', 'healthy', { model: 'second' })).provider, legacy ? 'healthy' : 'shared');
        assert.strictEqual(f.calls.get('shared'), legacy ? 1 : 2);
        finish.release();
        assert.strictEqual((await first).provider, 'healthy');
    } finally {
        finish.release();
        await Promise.allSettled([first]);
    }
}

async function logicalRetry() {
    const f = fixture(1), firstWire = gate(), finish = gate();
    let run;
    f.provider('retrying', async () => {
        if (f.calls.get('retrying') !== 1) return 200;
        firstWire.release();
        await finish.promise;
        return 500;
    });
    f.provider('healthy', () => 200);
    f.open('retrying', 'retrying-model');
    try {
        run = f.run('retrying', 'healthy');
        await reached(firstWire, run, 'first wire request of the logical probe');
        assert.strictEqual((await f.run('retrying', 'healthy')).provider, 'healthy');
        assert.strictEqual(f.calls.get('retrying'), 1, 'an unrelated execute cannot join the probe as a second caller');
        finish.release();
        assert.strictEqual((await run).provider, 'retrying', 'a configured retry stays part of the claimed logical probe');
        assert.strictEqual(f.calls.get('retrying'), 2);
        assert.strictEqual((await f.pool.health('retrying', 'retrying-model')).state, 'closed');
    } finally {
        finish.release();
        await Promise.allSettled([run]);
    }
}


(async () => {
    let failed = 0;
    for (const [title, run] of [
        ['late breaker read and pending failure write', lateRead],
        ['local eligibility failure', localEligibility],
        ['one provider-wide legacy probe', () => circuitIdentity(true)],
        ['independent modern offer probes', () => circuitIdentity(false)],
        ['a logical probe retains its configured retry', logicalRetry],
    ]) {
        try { await run(); console.log('  ✓ ' + title); }
        catch (err) { failed++; console.error('  ✗ ' + title + ': ' + err.stack); }
    }
    process.exitCode = failed ? 1 : 0;
})();
