'use strict';
const assert = require('node:assert/strict');
const { createSearch } = require('../server/search');

const json = (body) => new Response(JSON.stringify(body));
const tick = () => new Promise((resolve) => setImmediate(resolve));

function fixture({ ignoreAbort = false } = {}) {
    let started;
    const ready = new Promise((resolve) => { started = resolve; });
    let signal, finish, aborted = false, calls = 0;
    const writes = [];
    const valkey = { key: (...parts) => parts.join(':'), client: {
        async get() { return null; }, async set(key) { writes.push(key); }, async del() {},
    } };
    const search = createSearch({ env: {}, valkey, log: { warn() {}, log() {}, error() {} }, fetchImpl: async (url, init) => {
        if (new URL(url).hostname !== 'search.openvibe.network') return json({ query: { search: [] } });
        calls++;
        if (calls > 1) return json({ results: [] });
        signal = init.signal;
        return new Promise((resolve, reject) => {
            finish = () => resolve(json({ results: [] }));
            signal.addEventListener('abort', () => {
                aborted = true;
                if (!ignoreAbort) reject(signal.reason);
            }, { once: true });
            started();
        });
    } });
    return { search, ready, writes, finish: () => finish(), signal: () => signal, aborted: () => aborted };
}

(async () => {
    const failures = [];
    for (const mode of ['stopped', 'time', 'own-index-time', 'late-success']) {
        const f = fixture({ ignoreAbort: mode === 'late-success' });
        const controller = new AbortController();
        const pending = f.search.search('web', {
            q: 'cancellation regression fixture', depth: 'instant', free_only: true, cache: mode === 'late-success',
            ...(mode === 'time' ? { max_time_ms: 300 } : {}),
        }, { signal: controller.signal });
        try {
            await f.ready;
            if (mode === 'stopped' || mode === 'late-success') controller.abort('stopped');
            const result = await pending;
            await tick();
            assert.equal(f.aborted(), true, `${mode}: the upstream request must be aborted`);
            assert.equal(f.signal().aborted, true);
            if (mode === 'stopped' || mode === 'late-success') assert.equal(result.receipt.stopped, 'stopped');
            if (mode === 'time') assert.equal(result.receipt.stopped, 'time');
            assert.deepEqual(await f.search.paused(['openvibe']), [], 'caller cancellation never rests a healthy engine');
            f.finish();
            await tick();
            assert.ok(!f.writes.some((key) => key.startsWith('search:circuit:')), 'cancellation never writes shared circuit state');
            if (mode === 'late-success') assert.ok(!f.writes.some((key) => key.startsWith('search:cache:') && key.includes(':openvibe:')), 'late aborted results never populate the engine cache');
            console.log(`  ✓ ${mode} cancels free upstream work`);
        } catch (error) { failures.push(error); console.error(`  ✗ ${error.message}`); }
        finally { f.finish(); await pending; await tick(); }
    }
    assert.equal(failures.length, 0, `${failures.length} cancellation checks failed`);
    const controller = new AbortController();
    let preparations = 0, fetched = 0;
    const search = createSearch({ env: {}, registry: { async listProviders() {
        if (++preparations === 2) controller.abort('stopped');
        return [];
    } }, fetchImpl: async () => { fetched++; return json({ query: { search: [] } }); } });
    const stopped = await search.search('web', {
        q: 'stop during preparation', depth: 'instant', engines: ['wikipedia'], own_index: false, cache: false,
    }, { signal: controller.signal });
    await tick();
    assert.equal(stopped.receipt.stopped, 'stopped');
    assert.equal(fetched, 0, 'a stop during preparation never starts an upstream request or leaves an unhandled rejection');
    console.log('search-free-cancellation: 5 checks passed');
})().catch((error) => { console.error(error); process.exitCode = 1; });
