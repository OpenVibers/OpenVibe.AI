'use strict';
const assert = require('node:assert/strict');
const { createSearch, CHARGE } = require('../server/search');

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

    // all-free-callers: a free single search, a similar_to read and an excerpt read, each stopped while its own work is
    // being prepared (after the caller's last stop check), start no upstream request. Unstopped, each makes exactly one.
    function freeCaller() {
        const controller = new AbortController();
        let armed = null;   // the next preparation stops the search
        const calls = { engine: 0, page: 0 };
        const search = createSearch({ env: {}, log: { warn() {}, log() {}, error() {} }, registry: { async listProviders() {
            if (armed) { const stop = armed; armed = null; stop(); }
            return [];
        } }, fetchImpl: async (url) => {
            const u = new URL(url);
            if (u.hostname === 'en.wikipedia.org' && u.pathname === '/w/api.php') {
                calls.engine++;
                return json({ query: { search: [{ title: 'Cancellation regression', snippet: 'free work stops' }] } });
            }
            calls.page++;
            return new Response('<html><title>Page</title><p>free work stops with its caller</p></html>', { headers: { 'content-type': 'text/html' } });
        } });
        return { search, controller, calls, arm: () => { armed = () => controller.abort('stopped'); } };
    }
    const callers = {
        async single(f, stop) {
            if (stop) f.arm();
            const body = { q: 'cancellation regression', engine: 'wikipedia' };   // no v2 field: a single search
            const out = await f.search.search('web', body, { signal: f.controller.signal }).then((x) => ({ ok: x }), (e) => ({ error: e }));
            if (stop) {
                assert.ok(out.error, 'a stopped single search answers no results');
                assert.equal(out.error.status, 499);
                assert.equal(out.error.code, 'search.cancelled');
                assert.equal(out.error[CHARGE], 0, 'a stopped free search is charged nothing, never the hold');
            } else assert.ok(out.ok && out.ok.results.length === 1, 'the unstopped single search answers');
            return f.calls.engine + f.calls.page;
        },
        async similar_to(f, stop) {
            const body = { q: 'cancellation regression', similar_to: 'https://www.example.net/about', engines: ['wikipedia'], depth: 'instant',
                free_only: true, own_index: false, cache: false };
            const plan = await f.search.prepare('web', body, {});
            assert.ok(plan.reader && plan.reader.ceilingNano === 0n, 'similar_to has a free page reader');
            if (stop) f.arm();   // the next preparation is the similar_to page read's
            const out = await f.search.search('web', body, { plan, signal: f.controller.signal });
            if (stop) assert.equal(out.receipt.stopped, 'stopped');
            return f.calls.page;
        },
        async excerpt(f, stop) {
            const body = { q: 'cancellation regression', engines: ['wikipedia'], depth: 'instant', excerpts: true,
                free_only: true, own_index: false, cache: false };
            const plan = await f.search.prepare('web', body, {});
            assert.ok(plan.reader && plan.reader.ceilingNano === 0n, 'excerpts have a free page reader');
            // The engine answers first; the next preparation after it is the excerpt's page read.
            const out = await f.search.search('web', body, { plan, signal: f.controller.signal,
                onEvent: (event) => { if (stop && event === 'results' && f.calls.engine === 1) f.arm(); } });
            if (stop) assert.equal(out.receipt.stopped, 'stopped');
            assert.equal(f.calls.engine, 1, 'the engine call ran before the stop');
            return f.calls.page;
        },
    };
    let callerChecks = 0;
    for (const [name, run] of Object.entries(callers)) {
        for (const stop of [false, true]) {
            try {
                const calls = await run(freeCaller(), stop);
                assert.equal(calls, stop ? 0 : 1, `${name}${stop ? ' stopped' : ' unstopped'}: upstream calls`);
                callerChecks++;
                console.log(`  ✓ all-free-callers ${name} ${stop ? 'stopped: no upstream work' : 'unstopped: one upstream call'}`);
            } catch (error) { failures.push(error); console.error(`  ✗ all-free-callers ${name} stop=${stop}: ${error.message}`); }
        }
    }
    await tick();
    assert.equal(failures.length, 0, `${failures.length} free caller checks failed`);
    console.log(`search-free-cancellation: ${5 + callerChecks} checks passed`);
})().catch((error) => { console.error(error); process.exitCode = 1; });
