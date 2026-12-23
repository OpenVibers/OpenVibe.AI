'use strict';
/**
 * Memory discovery (plan 240): GET /api/v1/memory/discover?sources=… reads only the memory services the person names,
 * shows what is new and what the store already has, and writes nothing: no item, no sync time, no connection health.
 *
 * Every service is a scripted stub behind the guarded transport's test seam; nothing reaches a real provider.
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, request, suite, token, privateKey, ISSUER, trimProviders } = require('./helpers');

const t = suite('memory-discover');
const KEY = 'a'.repeat(64);
const CRED = 'b'.repeat(64);
const A = 'usr_01JZ0000000000000000000AAA';
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const MEM0 = 'mem0-key-0123456789';
const ZEP = 'zep-key-0123456789';
// A secret-shaped fixture, built from parts so a source scanner does not read it as a real Stripe key.
const FAKE_STRIPE = ['sk_live', 'abcdef0123456789'].join('_');
const PUBLIC = '93.184.216.34';

function userToken(subject) {
    const now = Math.floor(Date.now() / 1000);
    const input = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: ISSUER, sub: subject, subject_id: subject, aud: ['openvibe.network'], iat: now, exp: now + 3600, jti: `tok_${crypto.randomBytes(8).toString('hex')}` })}`;
    return `${input}.${crypto.sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')}`;
}

const jsonRes = (status, obj) => ({ status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(obj) });

function services(u) {
    if (u.pathname === '/v1/memories/') {
        return jsonRes(200, { results: [
            { id: 'm1', memory: 'Prefers small pull requests.', created_at: '2026-11-01T10:00:00Z' },
            { id: 'm2', memory: 'The API key is ' + FAKE_STRIPE + ' and it must not survive redaction.', created_at: '2026-11-02T10:00:00Z' },
            { id: 'm3', memory: FAKE_STRIPE, created_at: '2026-11-02T11:00:00Z' },
        ], next: null });
    }
    if (u.pathname === '/users') return jsonRes(200, [{ user_id: 'zep_user' }]);
    if (u.pathname === '/users/zep_user/sessions') return jsonRes(200, [{ session_id: 's1' }]);
    if (u.pathname === '/users/zep_user/sessions/s1/memory') return jsonRes(200, { memory: { facts: [{ uuid: 'f1', fact: 'Prefers TypeScript for new services.' }] } });
    return jsonRes(404, { detail: 'no route' });
}

function fakeTransport() {
    const calls = [];
    const transport = async (send) => {
        calls.push({ url: send.url, headers: { ...send.headers } });
        return services(new URL(send.url));
    };
    transport.calls = calls;
    return transport;
}

t.test('discovery reads only the named sources, shows new and known notes, and writes nothing', async () => {
    const logs = [];
    const capture = (...args) => logs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    const transport = fakeTransport();
    const h = await boot({
        env: { AI_MEMORY_KEY: KEY, AI_CREDENTIALS_KEY: CRED },
        log: { log: capture, warn: capture, error: capture },
        memoryTransport: transport,
        memoryLookup: (host, opts, cb) => cb(null, [{ address: PUBLIC, family: 4 }]),
    });
    await trimProviders(h, ['shared', 'local', 'stub']);
    try {
        for (const [provider, key, base] of [['mem0', MEM0, 'https://mem0.example'], ['zep', ZEP, 'https://zep.example']]) {
            const r = await request(h.base, 'PUT', `/api/v1/memory/services/${provider}`, { tok: userToken(A), body: { key, base_url: base } });
            assert.strictEqual(r.status, 200, r.text);
        }
        const discover = (query, tok = userToken(A)) => request(h.base, 'GET', `/api/v1/memory/discover${query}`, { tok });
        const hosts = (from) => transport.calls.slice(from).map((c) => new URL(c.url).hostname);

        // Opt-in: naming no source reads nothing.
        let before = transport.calls.length;
        for (const q of ['', '?sources=', '?sources=,']) {
            const r = await discover(q);
            assert.strictEqual(r.status, 422, r.text);
            assert.strictEqual(r.body.code, 'memory.sources_required');
        }
        assert.strictEqual(transport.calls.length, before, 'a discovery without sources reached a service');
        // An unknown source is refused before any service is read.
        const unknown = await discover('?sources=mem0,dropbox');
        assert.strictEqual(unknown.status, 404, unknown.text);
        assert.strictEqual(transport.calls.length, before, 'an unknown source still read a named one');
        // A service token never discovers a person's memory.
        const svc = await discover(`?sources=mem0&on_behalf_of=${A}`, token('codes', ['ai.memory.read']));
        assert.strictEqual(svc.status, 403, svc.text);

        const connections = async () => JSON.stringify(await h.db.many('SELECT * FROM memory_service_connections WHERE subject = $1 ORDER BY provider', [A]));
        const itemCount = async () => Number((await h.db.maybe('SELECT COUNT(*)::int AS n FROM memory_items WHERE owner = $1', [`user:${A}`])).n);
        const rowsBefore = await connections();

        // Only mem0 is named: zep is connected but is not read.
        before = transport.calls.length;
        const first = await discover('?sources=mem0,letta');
        assert.strictEqual(first.status, 200, first.text);
        assert.ok(hosts(before).length > 0 && hosts(before).every((x) => x === 'mem0.example'), `read ${hosts(before)}`);
        assert.strictEqual(first.body.read_only, true);
        const [mem0, letta] = first.body.sources;
        assert.deepStrictEqual(letta, { source: 'letta', status: 'not_connected', code: 'memory.service_not_found', detail: 'that memory service is not connected' });
        assert.strictEqual(mem0.status, 'read');
        assert.strictEqual(mem0.found, 3);
        assert.strictEqual(mem0.skipped, 1, 'the secret-only note is skipped');
        assert.strictEqual(mem0.new, 2);
        assert.strictEqual(mem0.same, 0);
        assert.ok(mem0.items.every((i) => i.change === 'new'));
        assert.ok(mem0.items.some((i) => i.text === 'Prefers small pull requests.'));
        assert.ok(!first.text.includes(FAKE_STRIPE), 'a secret reached the answer');
        assert.ok(!first.text.includes(MEM0) && !first.text.includes(ZEP), 'a key reached the answer');
        assert.strictEqual(first.headers.get('cache-control'), 'no-store');

        // Read-only: no item, no sync time, no health change.
        assert.strictEqual(await itemCount(), 0, 'discovery wrote an item');
        assert.strictEqual(await connections(), rowsBefore, 'discovery changed a connection row');

        // After a sync, the same notes show as already in the store; a new zep note shows as new.
        const sync = await request(h.base, 'POST', '/api/v1/memory/services/mem0/sync', { tok: userToken(A) });
        assert.strictEqual(sync.status, 200, sync.text);
        const stored = await itemCount();
        const second = await discover('?sources=mem0,zep,mem0');
        assert.strictEqual(second.status, 200, second.text);
        assert.deepStrictEqual(second.body.sources.map((s) => s.source), ['mem0', 'zep']);
        assert.strictEqual(second.body.sources[0].new, 0);
        assert.strictEqual(second.body.sources[0].same, 2);
        assert.ok(second.body.sources[0].items.every((i) => i.change === 'same'));
        assert.deepStrictEqual(second.body.sources[1].items.map((i) => [i.text, i.change]), [['Prefers TypeScript for new services.', 'new']]);
        assert.strictEqual(await itemCount(), stored, 'the second discovery wrote an item');

        assert.ok(!logs.join('\n').includes(MEM0) && !logs.join('\n').includes(ZEP), 'a key reached the log');
    } finally { await h.stop(); }
});

t.test('a failing service is reported for that source only, and its health is not recorded', async () => {
    const transport = fakeTransport();
    let refuse = false;
    const seam = async (send) => (refuse && new URL(send.url).hostname === 'zep.example' ? jsonRes(401, { detail: 'bad key ' + ZEP }) : transport(send));
    const h = await boot({
        env: { AI_MEMORY_KEY: KEY, AI_CREDENTIALS_KEY: CRED },
        memoryTransport: seam,
        memoryLookup: (host, opts, cb) => cb(null, [{ address: PUBLIC, family: 4 }]),
    });
    await trimProviders(h, ['shared', 'local', 'stub']);
    try {
        for (const [provider, key, base] of [['mem0', MEM0, 'https://mem0.example'], ['zep', ZEP, 'https://zep.example']]) {
            const r = await request(h.base, 'PUT', `/api/v1/memory/services/${provider}`, { tok: userToken(A), body: { key, base_url: base } });
            assert.strictEqual(r.status, 200, r.text);
        }
        refuse = true;
        const zepBefore = await h.db.maybe('SELECT status, checked_at, last_error FROM memory_service_connections WHERE subject = $1 AND provider = $2', [A, 'zep']);
        const r = await request(h.base, 'GET', '/api/v1/memory/discover?sources=zep,mem0', { tok: userToken(A) });
        assert.strictEqual(r.status, 200, r.text);
        const [zep, mem0] = r.body.sources;
        assert.strictEqual(zep.status, 'failed');
        assert.strictEqual(zep.detail, 'the service refused the key');
        assert.strictEqual(mem0.status, 'read');
        assert.ok(!r.text.includes(ZEP), 'the refused key reached the answer');
        const zepAfter = await h.db.maybe('SELECT status, checked_at, last_error FROM memory_service_connections WHERE subject = $1 AND provider = $2', [A, 'zep']);
        assert.deepStrictEqual(zepAfter, zepBefore, 'a discovery recorded the service health');
    } finally { await h.stop(); }
});

t.test('a name that only an object prototype knows is an unknown source: 404 before any service is read', async () => {
    const transport = fakeTransport();
    const h = await boot({
        env: { AI_MEMORY_KEY: KEY, AI_CREDENTIALS_KEY: CRED },
        memoryTransport: transport,
        memoryLookup: (host, opts, cb) => cb(null, [{ address: PUBLIC, family: 4 }]),
    });
    await trimProviders(h, ['shared', 'local', 'stub']);
    try {
        const put = await request(h.base, 'PUT', '/api/v1/memory/services/mem0', { tok: userToken(A), body: { key: MEM0, base_url: 'https://mem0.example' } });
        assert.strictEqual(put.status, 200, put.text);
        for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
            const before = transport.calls.length;
            const r = await request(h.base, 'GET', `/api/v1/memory/discover?sources=mem0,${name}`, { tok: userToken(A) });
            assert.strictEqual(r.status, 404, `${name}: ${r.text}`);
            assert.strictEqual(r.body.code, 'memory.service_not_found');
            assert.strictEqual(transport.calls.length, before, `${name}: a named service was read before the unknown name was refused`);
            // The same names are no service to connect or sync either.
            const saved = await request(h.base, 'PUT', `/api/v1/memory/services/${name}`, { tok: userToken(A), body: { key: MEM0 } });
            assert.strictEqual(saved.status, 404, `${name}: ${saved.text}`);
        }
        const rows = await h.db.many('SELECT provider FROM memory_service_connections WHERE subject = $1', [A]);
        assert.deepStrictEqual(rows.map((x) => x.provider), ['mem0']);
    } finally { await h.stop(); }
});

t.test('a key replaced with a new host while a read is under way is never sent to the old host', async () => {
    const transport = fakeTransport();
    let swap = null;
    const h = await boot({
        env: { AI_MEMORY_KEY: KEY, AI_CREDENTIALS_KEY: CRED },
        memoryTransport: transport,
        // The person replaces the key and the host while the read is judging the old host (two requests at once).
        memoryLookup: (host, opts, cb) => {
            const go = swap;
            swap = null;
            if (!go) return cb(null, [{ address: PUBLIC, family: 4 }]);
            return go().then(() => cb(null, [{ address: PUBLIC, family: 4 }]), cb);
        },
    });
    await trimProviders(h, ['shared', 'local', 'stub']);
    const NEW_KEY = 'mem0-new-key-for-the-new-host';
    try {
        const put = await request(h.base, 'PUT', '/api/v1/memory/services/mem0', { tok: userToken(A), body: { key: MEM0, base_url: 'https://old.example' } });
        assert.strictEqual(put.status, 200, put.text);
        const replace = async () => {
            const services = require('../server/memory/services/keys').createServiceKeys({ db: h.db, config: { credentialsKey: CRED } });
            await services.put(A, 'mem0', { key: NEW_KEY, base_url: 'https://new.example' });
        };
        for (const [method, path] of [['GET', '/api/v1/memory/discover?sources=mem0'], ['POST', '/api/v1/memory/services/mem0/sync']]) {
            await request(h.base, 'PUT', '/api/v1/memory/services/mem0', { tok: userToken(A), body: { key: MEM0, base_url: 'https://old.example' } });
            const before = transport.calls.length;
            swap = replace;
            const r = await request(h.base, method, path, { tok: userToken(A) });
            const sent = transport.calls.slice(before);
            for (const c of sent) {
                const host = new URL(c.url).hostname;
                const carries = JSON.stringify(c.headers).includes(NEW_KEY);
                assert.ok(!(host === 'old.example' && carries), `${method} ${path}: the new key went to the old host (${r.status})`);
            }
            assert.strictEqual(r.status, 200, r.text);
            assert.ok(sent.length > 0 && sent.every((c) => new URL(c.url).hostname === 'new.example'), `${method} ${path}: read ${sent.map((c) => new URL(c.url).hostname)}`);
        }
    } finally { await h.stop(); }
});

t.run();
