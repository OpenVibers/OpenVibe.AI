'use strict';
/**
 * Shared test fixtures: a generated Network signing key and token minting, a booted AI service on
 * a random port with a temp database, a tiny assertion runner, and a local HTTP-seam provider
 * server whose behaviour each test scripts.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const nodeHttp = require('http');
const { serviceAuth } = require('openvibe-contracts');
const { load } = require('../server/config');
const { start } = require('../server/index');

const ISSUER = 'https://openvibe.network';
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const silent = { log() {}, warn() {}, error(...a) { if (process.env.DEBUG) console.error(...a); } };

/**
 * Namespaces fail closed, so test tokens hold every namespace ('*') unless a test says otherwise;
 * `ns: null` leaves the claim out (such a token runs nothing: namespaces fail closed).
 */
function token(slug, cap, { aud = 'openvibe.ai', ns = ['*'], exp = Math.floor(Date.now() / 1000) + 300, key = privateKey, sub, actorType = 'service', extra = {} } = {}) {
    const now = Math.floor(Date.now() / 1000);
    return serviceAuth.signServiceToken({
        iss: ISSUER, sub: sub || `svc:${slug}`, actor_type: actorType, aud: [aud], cap, ...(ns === null ? {} : { ns }), iat: now, exp, ...extra,
        jti: `tok_${crypto.randomBytes(8).toString('hex')}`,
    }, key);
}

const made = [];
process.on('exit', () => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
function tmpDir() {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-ai-test-'));
    made.push(d);
    return d;
}

/** Boot the service. `env` goes through config.load() and is also what secrets resolve against. */
// A boot on a dir used before is a restart on the same database: its database stays open.
const restartable = new Map();

const ident = (name) => `"${String(name).replace(/"/g, '""')}"`;
const literal = (text) => `'${String(text).replace(/'/g, "''")}'`;

async function schemaSignature(db) {
    // One round trip, hashed server-side: the signature only has to match itself within this process.
    const row = await db.prepare(`SELECT md5(coalesce(string_agg(x, E'\\n' ORDER BY x), '')) AS sig FROM (
        SELECT 'T:' || tablename AS x FROM pg_tables WHERE schemaname = 'public'
        UNION ALL SELECT 'C:' || table_name || ':' || ordinal_position || ':' || column_name || ':' || data_type || ':' || udt_name || ':' || is_nullable || ':' || coalesce(column_default, '') FROM information_schema.columns WHERE table_schema = 'public'
        UNION ALL SELECT 'I:' || tablename || ':' || indexname || ':' || indexdef FROM pg_indexes WHERE schemaname = 'public'
    ) s`).get();
    return row && row.sig;
}

/** Tables holding at least one row, in one UNION ALL round trip (the seeded baseline is small; the per-table loop cost ~60x more under load). */
async function nonemptyTables(db, tables) {
    if (!tables.length) return [];
    const sql = tables.map((t) => `SELECT '${String(t).replace(/'/g, "''")}' AS t, count(*)::int AS n FROM public.${ident(t)}`).join(' UNION ALL ');
    try {
        return (await db.prepare(sql).all()).filter((r) => Number(r.n) > 0).map((r) => r.t);
    } catch {
        const out = [];
        for (const table of tables) {
            const n = Number((await db.prepare(`SELECT count(*)::int AS n FROM public.${ident(table)}`).get()).n);
            if (n) out.push(table);
        }
        return out;
    }
}

/** Copy the seeded baseline rows out of public into a private schema once per process, so a later boot resets cheaply. */
async function prepareBaseline(db) {
    const tables = (await db.prepare("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1").all()).map((r) => r.tablename);
    const nonempty = await nonemptyTables(db, tables);
    // Every public sequence with its exact pending state, used or not: an unused-at-baseline sequence must
    // restart on restore even though its table is empty at both ends and so is not truncated (insert/delete
    // and nextval-only both leak it), and a preset first value (is_called false) must survive as preset.
    // Read from the sequence relation itself: pg_sequences.last_value is not the pending value when the
    // sequence was never called, and unscoped names can resolve to another schema's sequence. The value is
    // read as text: a bigint beyond 2^53 is legal, and the SDK's int8 parser refuses it as a number.
    const seqNames = (await db.prepare("SELECT sequencename FROM pg_sequences WHERE schemaname = 'public' ORDER BY 1").all()).map((r) => r.sequencename);
    const seqs = [];
    for (const sequencename of seqNames) {
        const row = await db.prepare(`SELECT last_value::text AS last_value, is_called FROM public.${ident(sequencename)}`).get();
        const value = row ? String(row.last_value) : '';
        if (!/^-?[0-9]+$/.test(value)) throw new Error(`shared baseline: sequence public.${ident(sequencename)} has no readable value`);
        seqs.push({ sequencename, last_value: value, is_called: !!row.is_called });
    }
    await db.prepare('CREATE SCHEMA IF NOT EXISTS _ov_baseline').run();
    if (nonempty.length) await db.exec(nonempty.map((t) => `CREATE TABLE _ov_baseline.${ident(t)} AS TABLE public.${ident(t)}`).join(';\n'));
    return { nonempty, seqs, schema: await schemaSignature(db) };
}

/** Restore every public table to the seeded baseline; a schema change or failed statement is reported so the DB is recreated. */
async function restoreBaseline(db, backup) {
    if (await schemaSignature(db) !== backup.schema) throw Object.assign(new Error('shared baseline schema changed'), { code: 'OV_BASELINE_SCHEMA' });
    const tables = (await db.prepare("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1").all()).map((r) => r.tablename);
    // Truncate only what can hold non-baseline rows (baseline rows, or rows now): an empty-at-baseline
    // table that is empty now needs no reset, and CASCADE still reaches FK dependents of the rest.
    const truncate = [...new Set([...backup.nonempty, ...(await nonemptyTables(db, tables))])];
    const statement = [
        "SET session_replication_role = 'replica'",
        ...(truncate.length ? [`TRUNCATE TABLE ${truncate.map((t) => `public.${ident(t)}`).join(', ')} RESTART IDENTITY CASCADE`] : []),
        ...backup.nonempty.map((t) => `INSERT INTO public.${ident(t)} OVERRIDING SYSTEM VALUE SELECT * FROM _ov_baseline.${ident(t)}`),
        // The qualified name is a string literal (a quote in the name is doubled), the value stays exact text cast
        // to bigint, and the result is text too, so the SDK's int8 parser never sees a value beyond 2^53.
        ...backup.seqs.map((s) => `SELECT setval(${literal(`public.${ident(s.sequencename)}`)}::regclass, ${literal(s.last_value)}::bigint, ${s.is_called ? 'true' : 'false'})::text`),
        "SET session_replication_role = 'origin'",
    ].join(';\n') + ';';
    await db.exec(statement);
}

// One process-wide PGlite baseline for ordinary test boots: the seeded snapshot is loaded once, then each
// boot resets to it (a few ms) instead of loading a 40 MB PGlite snapshot and re-inserting the seed again.
let sharedState = null;
let sharedInit = null;
async function dropShared(expected = null) {
    if (expected && sharedState !== expected) {
        expected.busy = false;
        expected.lease = null;
        try { await expected.testdb.close(); } catch { /* already closed */ }
        return;
    }
    const pending = sharedInit;
    sharedInit = null;
    const state = sharedState || (pending ? await pending.catch(() => null) : null);
    sharedState = null;
    if (state) {
        state.busy = false;
        state.lease = null;
        try { await state.testdb.close(); } catch { /* already closed */ }
    }
}
async function sharedBaseline() {
    if (sharedState) return sharedState;
    if (!sharedInit) {
        sharedInit = (async () => {
            const testdb = await require('./db').seededTestDb();
            const backup = await prepareBaseline(testdb.db);
            return { testdb, backup, busy: false };
        })();
        sharedInit.catch(() => { if (!sharedState) sharedInit = null; });
    }
    sharedState = await sharedInit;
    return sharedState;
}
// The pinned SDK's test-db wrapper catches native close failures before disposing fixture
// resources (including PostgreSQL's schema and lease). Observe the strict result while
// letting that wrapper finish cleanup, with just one actual native close per handle.
async function closeOwnedTestDatabase(testdb) {
    const db = testdb.db;
    if (!db || typeof db.close !== 'function') return await testdb.close();
    const nativeClose = db.close;
    let closing;
    const closeOnce = () => closing || (closing = Promise.resolve().then(() => nativeClose.call(db)));
    const errors = [];
    db.close = closeOnce;
    try {
        try { await closeOnce(); } catch (err) { errors.push(err); }
        try { await testdb.close(); } catch (err) { if (!errors.includes(err)) errors.push(err); }
    } finally {
        db.close = nativeClose;
    }
    if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'test database close failed');
}

// Close the shared PGlite baseline once per suite and let callers await its rejection. A normal
// event-loop exit also awaits it (beforeExit) instead of starting an unawaited close at 'exit'.
let sharedClose = null;
async function closeSharedDatabase() {
    if (sharedClose) return await sharedClose;
    sharedClose = (async () => {
        const pending = sharedInit;
        sharedInit = null;
        const state = sharedState || (pending ? await pending.catch(() => null) : null);
        sharedState = null;
        if (!state) return;
        state.busy = false;
        state.lease = null;
        await closeOwnedTestDatabase(state.testdb);
    })();
    // Keep the rejection on the cached promise for every awaiting caller; do not create an
    // unhandled rejection before the first caller attaches.
    sharedClose.catch(() => {});
    return await sharedClose;
}
function releaseSharedAtExit() {
    if (process._ovAiBaselineHooked) return;
    process._ovAiBaselineHooked = true;
    process.once('beforeExit', async () => {
        try { await closeSharedDatabase(); }
        catch (err) {
            console.error(`shared database close failed: ${err && err.stack ? err.stack : err}`);
            process.exitCode = 1;
        }
    });
}

/** The shared DB handle's close (and its db.close) releases the shared lease and drops the instance for a fresh one. */
function sharedTestdbView(testdb, state, lease) {
    const closeMine = async () => {
        if (sharedState === state && state.lease === lease) await dropShared(state);
        else if (sharedState !== state) await state.testdb.close().catch(() => {});
    };
    const view = { ...testdb };
    view.close = closeMine;
    view.db = new Proxy(testdb.db, {
        get(target, prop) {
            if (prop === 'close') return closeMine;
            const value = target[prop];
            return typeof value === 'function' ? value.bind(target) : value;
        },
    });
    return view;
}

async function boot({ searchFetch, env = {}, dir, clock, fetchImpl, credentialFetch, research, search, capture, deepDive, deepDiveFetch, deepDiveReader, machineModels, log, variantEvidence, community, communityEndpoints, webhooks, memoryTransport, memoryLookup, ownerNotify, mediaStore, spawnImpl, videoAnalysis, valkey, findProfiles } = {}) {
    const reuse = dir !== undefined;
    if (dir === undefined) dir = tmpDir();
    const fullEnv = {
        NODE_ENV: 'test', PORT: '0', OV_NETWORK_PUBLIC_KEY: publicKey, AI_MEDIA_ANALYSIS_DIR: path.join(dir, 'media-tmp'),
        AI_PROVIDER_RETRY_DELAY_MS: '5', AI_QUOTA_SERVICE_RPM: '0', AI_QUOTA_SERVICE_RPD: '0',
        ...env,
    };
    const config = load(fullEnv);
    // One database per boot (or the shared PGlite baseline when free); explicit dirs keep their old restart semantics.
    let testdb = null;
    let shared = false;
    let sharedRef = null;
    let sharedLease = null;
    if (reuse) {
        testdb = restartable.get(dir) || await require('./db').seededTestDb();
        restartable.set(dir, testdb);
    } else if ((process.env.AI_TEST_STORE || 'pglite') !== 'pg') {
        let state = await sharedBaseline();
        if (!state.busy) {
            shared = true;
            sharedRef = state;
            sharedLease = {};
            state.lease = sharedLease;
            state.busy = true;
            releaseSharedAtExit();
            testdb = state.testdb;
            try {
                await restoreBaseline(testdb.db, state.backup);
            } catch (restoreErr) {
                // Schema changes (DDL), a closed handle or a failed restore leave no half-reset state to reuse.
                const failed = state;
                shared = false;
                sharedRef = null;
                sharedLease = null;
                failed.lease = null;
                await dropShared(failed);
                state = await sharedBaseline();
                if (state.busy) {
                    testdb = await require('./db').seededTestDb();
                } else {
                    shared = true;
                    sharedRef = state;
                    sharedLease = {};
                    state.lease = sharedLease;
                    state.busy = true;
                    testdb = state.testdb;
                    try { await restoreBaseline(testdb.db, state.backup); }
                    catch (err2) {
                        state.busy = false;
                        state.lease = null;
                        shared = false;
                        sharedRef = null;
                        sharedLease = null;
                        throw err2;
                    }
                }
            }
        } else {
            testdb = await require('./db').seededTestDb();
        }
    } else {
        testdb = await require('./db').seededTestDb();
    }
    // Research reads a canned web (test/fixtures/research-fetch.js) unless a test brings its own: no test reaches the internet.
    const researcher = research || require('../server/research').createResearch({ config: config.research, env: {}, fetchImpl: require('./fixtures/research-fetch').createResearchFetch().fetchImpl, log: silent });
    // An injected endpoint store needs the migrated database, so a factory is called with it before the app boots.
    const endpointStore = typeof communityEndpoints === 'function' ? communityEndpoints(testdb.db) : communityEndpoints;
    const webhookStore = typeof webhooks === 'function' ? webhooks(testdb.db) : webhooks;
    let h;
    try {
        h = await start({ findProfiles, searchFetch, config, db: testdb.db, env: fullEnv, log: log || silent, clock, fetchImpl, credentialFetch, research: researcher, search, capture, deepDive, deepDiveFetch, deepDiveReader, machineModels, variantEvidence, community, communityEndpoints: endpointStore, webhooks: webhookStore, memoryTransport, memoryLookup, ownerNotify, mediaStore, spawnImpl, videoAnalysis, valkey });
    } catch (err) {
        if (shared) {
            if (sharedRef && sharedRef.lease === sharedLease) { sharedRef.busy = false; sharedRef.lease = null; }
        } else if (testdb && !reuse) await testdb.close().catch(() => {});
        throw err;
    }
    const base = `http://127.0.0.1:${h.server.address().port}`;
    let stopped = false;
    return {
        ...h, base, dir, env: fullEnv, testdb: shared ? sharedTestdbView(testdb, sharedRef, sharedLease) : testdb,
        stop: async () => {
            if (stopped) return;
            stopped = true;
            const errors = [];
            try { await h.close(); } catch (err) { errors.push(err); }
            if (shared) {
                if (sharedRef && sharedRef.lease === sharedLease) { sharedRef.busy = false; sharedRef.lease = null; }
            } else if (!reuse) {
                try { await closeOwnedTestDatabase(testdb); } catch (err) { errors.push(err); }
            }
            if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'service stop failed');
        },
    };
}

async function request(base, method, p, { tok, body, headers = {}, redirect = 'follow' } = {}) {
    const h = { ...headers };
    if (tok) h.Authorization = `Bearer ${tok}`;
    if (body !== undefined) h['Content-Type'] = 'application/json';
    const res = await fetch(base + p, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined, redirect });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: res.status, body: json, text, headers: res.headers };
}

/**
 * A local HTTP-seam provider: handler(body) -> response object (or { status, body }, or a Promise).
 * .calls counts requests, .last is the last request body.
 */
async function seamServer(handler) {
    const s = { calls: 0, last: null, handler };
    s.server = nodeHttp.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', async () => {
            s.calls++;
            let body = {};
            try { body = JSON.parse(raw || '{}'); } catch { body = {}; }
            s.last = body;
            try {
                const out = await s.handler(body, req);
                const status = out && out.status ? out.status : 200;
                const payload = out && out.status ? out.body : out;
                res.writeHead(status, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(payload || {}));
            } catch (e) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: e.message }));
            }
        });
    });
    // As server/index.js: Node closes an idle connection after 5 s, and a request that just then reuses it fails ("fetch failed"), which on a busy
    // machine sent a test's call to the next provider.
    s.server.keepAliveTimeout = 65000;
    await new Promise((r) => s.server.listen(0, '127.0.0.1', r));
    s.url = `http://127.0.0.1:${s.server.address().port}`;
    s.close = () => new Promise((resolve, reject) => {
        s.server.closeAllConnections?.();
        s.server.close((err) => (err ? reject(err) : resolve()));
    });
    return s;
}

/**
 * A fixed clock for the quota-window tests. A quota window (minute, hour, day) is decided by the
 * clock the service reads, so a test that counts requests inside one window depends on where the
 * wall clock happens to be: a boundary that passes between two requests resets the counter and the
 * test flakes. This clock stands still until the test moves it (advance), so "the next window" is
 * a fact the test decides, not a race it loses.
 */
function fixedClock(startIso = '2026-11-13T10:00:30.000Z') {
    let ms = Date.parse(startIso);
    return {
        now: () => ms,
        at: () => new Date(ms).toISOString(),
        /** Move the clock forward; the quota windows follow it. */
        advance(byMs) { ms += byMs; return ms; },
    };
}

const nativeProcessExit = process.exit;

/** Sequential async test runner with a summary line; exits non-zero on any failure. */
function suite(name) {
    const tests = [];
    return {
        test(title, fn) { tests.push({ title, fn }); },
        async run() {
            let failed = 0;
            for (const t of tests) {
                try {
                    await t.fn();
                    console.log(`  ✓ ${t.title}`);
                } catch (e) {
                    failed++;
                    console.log(`  ✗ ${t.title}\n    ${e && e.stack ? e.stack.split('\n').slice(0, 6).join('\n    ') : e}`);
                }
            }
            console.log(`${name}: ${tests.length - failed}/${tests.length} passed`);
            const code = failed ? 1 : 0;
            // Files with their own async teardown hook patch process.exit and close the shared DB
            // there; plain suites await the pooled close here before exiting.
            if (process.exit === nativeProcessExit) {
                try { await closeSharedDatabase(); }
                catch (err) {
                    console.error(`shared database close failed: ${err && err.stack ? err.stack : err}`);
                    process.exit(1);
                    return;
                }
            }
            // Exit explicitly: a failed test may leave a server or timer open behind it.
            process.exit(code);
        },
    };
}

const ALL = ['ai.run.create', 'ai.run.read', 'ai.workflow.manage', 'ai.provider.manage', 'ai.usage.read'];


/**
 * A stub provider's request body: multipart/form-data fields (OpenAI's Files API takes a file that way), or JSON.
 * A multipart body comes back as its fields plus `multipart: true`.
 */
function bodyOf(raw, contentType = '') {
    const ct = String(contentType || '');
    const m = /^multipart\/form-data;\s*boundary=(?:"([^"]+)"|([^;]+))/i.exec(ct);
    if (!m) { try { return raw ? JSON.parse(raw) : {}; } catch { return {}; } }
    const boundary = `--${m[1] || m[2]}`;
    const out = { multipart: true };
    for (const part of String(raw).split(boundary)) {
        const at = part.indexOf('\r\n\r\n');
        if (at < 0) continue;
        const head = part.slice(0, at);
        const name = /name="([^"]+)"/i.exec(head);
        if (!name) continue;
        out[name[1]] = part.slice(at + 4).replace(/\r\n$/, '');
    }
    return out;
}

/**
 * Delete the seeded catalog providers except keepKeys (the explain-route trick): a pool execute
 * walks every provider for controls, caps, credits and models, so the 70-odd catalog rows that no
 * test uses cost hundreds of PGlite queries per execute. Tests create the providers they assert on
 * after trimming; routes and the kept providers' models stay seeded.
 */
async function trimProviders(h, keep) {
    const list = keep.map((k) => {
        if (!/^[a-z][a-z0-9_.-]*$/.test(k)) throw new Error(`bad provider key ${k}`);
        return `'${k}'`;
    }).join(', ');
    for (const table of ['models', 'provider_model_syncs', 'provider_controls', 'provider_spend_caps', 'provider_credits', 'provider_credit_grants', 'provider_health', 'provider_circuits', 'provider_failure_counts', 'provider_metrics', 'provider_stats_daily', 'provider_secrets']) {
        // Satellite tables name the provider column differently (`provider` on provider_stats_daily):
        // delete by whichever of the known names the table actually has, and skip it if none do.
        const cols = (await h.db.prepare(`SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ? AND column_name IN ('provider_key', 'provider', 'key')`).all(table)).map((r) => r.column_name);
        const col = cols.includes('provider_key') ? 'provider_key' : cols[0];
        if (col) await h.db.prepare(`DELETE FROM ${table} WHERE ${col} NOT IN (${list})`).run();
    }
    await h.db.prepare(`DELETE FROM providers WHERE key NOT IN (${list})`).run();
}

/** Empty tables (name-checked), for sharing one boot across a file's tests without leaking state.
 * One TRUNCATE for all of them: a DELETE per table per test was its own measurable cost on PGlite.
 * The PostgreSQL test fixture's role may only DML (no TRUNCATE), so fall back to DELETEs there. */
async function resetTables(h, tables) {
    for (const table of tables) {
        if (!/^[a-z_]+$/.test(table)) throw new Error(`bad table ${table}`);
    }
    if (!tables.length) return;
    try {
        await h.db.prepare(`TRUNCATE TABLE ${tables.join(', ')} CASCADE`).run();
    } catch {
        for (const table of tables) await h.db.prepare(`DELETE FROM ${table}`).run();
    }
}

module.exports = { bodyOf, token, boot, request, seamServer, suite, tmpDir, silent, publicKey, privateKey, ISSUER, ALL, fixedClock, closeSharedDatabase, closeOwnedTestDatabase, trimProviders, resetTables, prepareBaseline, restoreBaseline };
