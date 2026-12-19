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

/** Copy the seeded baseline rows out of public into a private schema once per process, so a later boot resets cheaply. */
async function prepareBaseline(db) {
    const tables = (await db.prepare("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1").all()).map((r) => r.tablename);
    const nonempty = [];
    for (const table of tables) {
        const n = Number((await db.prepare(`SELECT count(*)::int AS n FROM public.${ident(table)}`).get()).n);
        if (n) nonempty.push(table);
    }
    const seqs = (await db.prepare('SELECT sequencename, last_value FROM pg_sequences').all()).filter((s) => s.last_value != null);
    await db.prepare('CREATE SCHEMA IF NOT EXISTS _ov_baseline').run();
    if (nonempty.length) await db.exec(nonempty.map((t) => `CREATE TABLE _ov_baseline.${ident(t)} AS TABLE public.${ident(t)}`).join(';\n'));
    return { nonempty, seqs };
}

/** Restore every public table to the seeded baseline (including tables a test created: they end empty). */
async function restoreBaseline(db, backup) {
    const tables = (await db.prepare("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1").all()).map((r) => r.tablename);
    const statement = [
        "SET session_replication_role = 'replica'",
        `TRUNCATE TABLE ${tables.map((t) => `public.${ident(t)}`).join(', ')} RESTART IDENTITY CASCADE`,
        ...backup.nonempty.map((t) => `INSERT INTO public.${ident(t)} OVERRIDING SYSTEM VALUE SELECT * FROM _ov_baseline.${ident(t)}`),
        ...backup.seqs.map((s) => `SELECT setval('${String(s.sequencename).replace(/'/g, "''")}', ${Number(s.last_value)}, true)`),
        "SET session_replication_role = 'origin'",
    ].join(';\n') + ';';
    await db.exec(statement);
}

// One process-wide PGlite baseline for ordinary test boots: the seeded snapshot is loaded once, then each
// boot resets to it (a few ms) instead of loading a 40 MB PGlite snapshot and re-inserting the seed again.
let sharedState = null;
let sharedInit = null;
async function sharedBaseline() {
    if (sharedState) return sharedState;
    if (!sharedInit) {
        sharedInit = (async () => {
            const testdb = await require('./db').seededTestDb();
            const backup = await prepareBaseline(testdb.db);
            return { testdb, backup, busy: false };
        })();
    }
    sharedState = await sharedInit;
    return sharedState;
}
// A process exit while the shared PGlite database is still open must not keep the test process alive.
function releaseSharedAtExit() {
    if (process._ovAiBaselineHooked) return;
    process._ovAiBaselineHooked = true;
    process.once('exit', () => {
        const state = sharedState;
        if (state && state.testdb && typeof state.testdb.close === 'function') state.testdb.close().catch(() => {});
    });
}

async function boot({ searchFetch, env = {}, dir, clock, fetchImpl, credentialFetch, research, search, capture, deepDive, deepDiveFetch, deepDiveReader, machineModels, log, variantEvidence, community, communityEndpoints, webhooks, memoryTransport, memoryLookup, ownerNotify, mediaStore, spawnImpl, videoAnalysis, valkey } = {}) {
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
    if (reuse) {
        testdb = restartable.get(dir) || await require('./db').seededTestDb();
        restartable.set(dir, testdb);
    } else if ((process.env.AI_TEST_STORE || 'pglite') !== 'pg') {
        const state = await sharedBaseline();
        if (!state.busy) {
            state.busy = true;
            shared = true;
            releaseSharedAtExit();
            testdb = state.testdb;
            await restoreBaseline(testdb.db, state.backup);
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
        h = await start({ searchFetch, config, db: testdb.db, env: fullEnv, log: log || silent, clock, fetchImpl, credentialFetch, research: researcher, search, capture, deepDive, deepDiveFetch, deepDiveReader, machineModels, variantEvidence, community, communityEndpoints: endpointStore, webhooks: webhookStore, memoryTransport, memoryLookup, ownerNotify, mediaStore, spawnImpl, videoAnalysis, valkey });
    } catch (err) {
        if (shared) sharedState.busy = false;
        else if (testdb && !reuse) await testdb.close().catch(() => {});
        throw err;
    }
    const base = `http://127.0.0.1:${h.server.address().port}`;
    let stopped = false;
    return {
        ...h, base, dir, env: fullEnv, testdb,
        stop: async () => {
            if (stopped) return;
            stopped = true;
            await h.close();
            if (shared) sharedState.busy = false;
            else if (!reuse) await testdb.close();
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
    s.close = () => new Promise((r) => { s.server.closeAllConnections?.(); s.server.close(() => r()); });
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
            // Exit explicitly: a failed test may leave a server or timer open behind it.
            process.exit(failed ? 1 : 0);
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

module.exports = { bodyOf, token, boot, request, seamServer, suite, tmpDir, silent, publicKey, privateKey, ISSUER, ALL, fixedClock };
