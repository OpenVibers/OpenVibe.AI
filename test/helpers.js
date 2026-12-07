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

async function boot({ searchFetch, env = {}, dir, clock, fetchImpl, credentialFetch, research, search, capture, deepDive, deepDiveFetch, deepDiveReader, machineModels, log, variantEvidence, community, communityEndpoints, webhooks, memoryTransport, memoryLookup, ownerNotify, mediaStore, spawnImpl, videoAnalysis, valkey } = {}) {
    const reuse = dir !== undefined;
    if (dir === undefined) dir = tmpDir();
    const fullEnv = {
        NODE_ENV: 'test', PORT: '0', OV_NETWORK_PUBLIC_KEY: publicKey, AI_MEDIA_ANALYSIS_DIR: path.join(dir, 'media-tmp'),
        AI_PROVIDER_RETRY_DELAY_MS: '5', AI_QUOTA_SERVICE_RPM: '0', AI_QUOTA_SERVICE_RPD: '0',
        ...env,
    };
    const config = load(fullEnv);
    // One database per boot (PGlite, or AI_TEST_STORE=pg: the containers), dropped when the boot stops.
    const testdb = (reuse && restartable.get(dir)) || await require('./db').testDb();
    if (reuse) restartable.set(dir, testdb);
    // Research reads a canned web (test/fixtures/research-fetch.js) unless a test brings its own: no test reaches the internet.
    const researcher = research || require('../server/research').createResearch({ config: config.research, env: {}, fetchImpl: require('./fixtures/research-fetch').createResearchFetch().fetchImpl, log: silent });
    // An injected endpoint store needs the migrated database, so a factory is called with it before the app boots.
    const endpointStore = typeof communityEndpoints === 'function' ? communityEndpoints(testdb.db) : communityEndpoints;
    const webhookStore = typeof webhooks === 'function' ? webhooks(testdb.db) : webhooks;
    const h = await start({ searchFetch, config, db: testdb.db, env: fullEnv, log: log || silent, clock, fetchImpl, credentialFetch, research: researcher, search, capture, deepDive, deepDiveFetch, deepDiveReader, machineModels, variantEvidence, community, communityEndpoints: endpointStore, webhooks: webhookStore, memoryTransport, memoryLookup, ownerNotify, mediaStore, spawnImpl, videoAnalysis, valkey });
    const base = `http://127.0.0.1:${h.server.address().port}`;
    return { ...h, base, dir, env: fullEnv, testdb, stop: async () => { await h.close(); if (!reuse) await testdb.close(); } };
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
