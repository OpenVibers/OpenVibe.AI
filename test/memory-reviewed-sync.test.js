'use strict';
/**
 * Reviewed sync (plan 240): POST /api/v1/memory/services/:provider/sync with { keep: [indexes], discovery_hash }
 * writes only the notes the person ticked in a discovery, and nothing when the service now holds different notes,
 * the request is malformed, or the person disconnected the service while the sync was reading it.
 *
 * Every service is a scripted stub behind the guarded transport's test seam; nothing reaches a real provider.
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, request, suite, privateKey, ISSUER, trimProviders } = require('./helpers');

const t = suite('memory-reviewed-sync');
const KEY = 'a'.repeat(64);
const CRED = 'b'.repeat(64);
const A = 'usr_01JZ0000000000000000000AAA';
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const MEM0 = 'mem0-key-0123456789';
const PUBLIC = '93.184.216.34';

function userToken(subject) {
    const now = Math.floor(Date.now() / 1000);
    const input = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: ISSUER, sub: subject, subject_id: subject, aud: ['openvibe.network'], iat: now, exp: now + 3600, jti: `tok_${crypto.randomBytes(8).toString('hex')}` })}`;
    return `${input}.${crypto.sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')}`;
}

const jsonRes = (status, obj) => ({ status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(obj) });

/** A mem0 stub whose notes the test can change between the discovery and the sync. */
function mem0Stub() {
    const notes = [
        { id: 'm1', memory: 'Prefers small pull requests.', created_at: '2026-11-01T10:00:00Z' },
        { id: 'm2', memory: 'Works from Lisbon on Fridays.', created_at: '2026-11-02T10:00:00Z' },
        { id: 'm3', memory: 'Likes dark mode everywhere.', created_at: '2026-11-03T10:00:00Z' },
    ];
    const calls = [];
    let onCall = null;
    const transport = async (send) => {
        calls.push(send.url);
        if (onCall) { const go = onCall; onCall = null; await go(); }
        const u = new URL(send.url);
        if (u.pathname === '/v1/memories/') return jsonRes(200, { results: notes, next: null });
        return jsonRes(404, { detail: 'no route' });
    };
    return { transport, notes, calls, once: (fn) => { onCall = fn; } };
}

async function start(stub) {
    const h = await boot({
        env: { AI_MEMORY_KEY: KEY, AI_CREDENTIALS_KEY: CRED },
        memoryTransport: stub.transport,
        memoryLookup: (host, opts, cb) => cb(null, [{ address: PUBLIC, family: 4 }]),
    });
    await trimProviders(h, ['shared', 'local', 'stub']);
    const put = await request(h.base, 'PUT', '/api/v1/memory/services/mem0', { tok: userToken(A), body: { key: MEM0, base_url: 'https://mem0.example' } });
    assert.strictEqual(put.status, 200, put.text);
    return h;
}

const discover = async (h) => {
    const r = await request(h.base, 'GET', '/api/v1/memory/discover?sources=mem0', { tok: userToken(A) });
    assert.strictEqual(r.status, 200, r.text);
    return r.body.sources[0];
};
const sync = (h, body) => request(h.base, 'POST', '/api/v1/memory/services/mem0/sync', { tok: userToken(A), ...(body === undefined ? {} : { body }) });
const texts = async (h) => {
    const r = await request(h.base, 'GET', '/api/v1/memory/items', { tok: userToken(A) });
    assert.strictEqual(r.status, 200, r.text);
    return r.body.items.map((i) => i.text).sort();
};

t.test('a reviewed sync writes only the ticked notes, once, and nothing after the service changed', async () => {
    const stub = mem0Stub();
    const h = await start(stub);
    try {
        const seen = await discover(h);
        assert.match(seen.discovery_hash, /^[0-9a-f]{64}$/);
        assert.deepStrictEqual(seen.items.map((i) => i.index), [0, 1, 2]);
        const pick = seen.items.find((i) => i.text === 'Works from Lisbon on Fridays.').index;
        const hash = seen.discovery_hash;

        // Malformed choices are refused before the service is read, and never read as "sync everything".
        for (const body of [{ keep: [pick] }, { discovery_hash: hash }, { keep: null, discovery_hash: hash }, { keep: String(pick), discovery_hash: hash },
            { keep: [1.5], discovery_hash: hash }, { keep: [-1], discovery_hash: hash }, { keep: [pick], discovery_hash: 'abc' }]) {
            const before = stub.calls.length;
            const r = await sync(h, body);
            assert.strictEqual(r.status, 422, `${JSON.stringify(body)}: ${r.text}`);
            assert.strictEqual(stub.calls.length, before, `${JSON.stringify(body)}: the service was read`);
        }
        // An index the discovery did not show, with the right hash: refused, nothing written.
        const outside = await sync(h, { keep: [pick, 7], discovery_hash: hash });
        assert.strictEqual(outside.status, 422, outside.text);
        assert.deepStrictEqual(await texts(h), []);

        // The ticked note only.
        const kept = await sync(h, { keep: [pick], discovery_hash: hash });
        assert.strictEqual(kept.status, 200, kept.text);
        assert.strictEqual(kept.body.reviewed, true);
        assert.strictEqual(kept.body.kept, 1);
        assert.strictEqual(kept.body.imported, 1);
        assert.deepStrictEqual(await texts(h), ['Works from Lisbon on Fridays.']);

        // Sent again: deduped, never a second copy.
        const again = await sync(h, { keep: [pick, pick], discovery_hash: hash });
        assert.strictEqual(again.status, 200, again.text);
        assert.strictEqual(again.body.imported, 0);
        assert.strictEqual(again.body.deduped, 1);
        assert.deepStrictEqual(await texts(h), ['Works from Lisbon on Fridays.']);

        // Ticking none writes nothing.
        const none = await sync(h, { keep: [], discovery_hash: hash });
        assert.strictEqual(none.status, 200, none.text);
        assert.strictEqual(none.body.imported, 0);

        // The service changed after the person looked: the same indexes now mean other notes, so nothing is written.
        stub.notes.unshift({ id: 'm0', memory: 'Wants every note copied.', created_at: '2026-11-04T10:00:00Z' });
        const changed = await sync(h, { keep: [0, 1, 2, 3], discovery_hash: hash });
        assert.strictEqual(changed.status, 409, changed.text);
        assert.strictEqual(changed.body.code, 'memory.discovery_changed');
        assert.deepStrictEqual(await texts(h), ['Works from Lisbon on Fridays.']);

        // A fresh discovery gives a new hash, and that one works.
        const fresh = await discover(h);
        assert.notStrictEqual(fresh.discovery_hash, hash);
        const ok = await sync(h, { keep: [fresh.items.find((i) => i.text === 'Wants every note copied.').index], discovery_hash: fresh.discovery_hash });
        assert.strictEqual(ok.status, 200, ok.text);
        assert.deepStrictEqual(await texts(h), ['Wants every note copied.', 'Works from Lisbon on Fridays.']);

        // A sync with no choice (the Link, a page made before this change) still writes everything, as before.
        const all = await sync(h);
        assert.strictEqual(all.status, 200, all.text);
        assert.strictEqual(all.body.reviewed, undefined);
        assert.strictEqual((await texts(h)).length, 4);
    } finally { await h.stop(); }
});

t.test('a choice in the wrong shape is refused before the service is read, never synced as everything', async () => {
    const stub = mem0Stub();
    const h = await start(stub);
    try {
        const seen = await discover(h);
        const choice = { keep: [], discovery_hash: seen.discovery_hash };
        const raw = (type, payload) => fetch(`${h.base}/api/v1/memory/services/mem0/sync`, {
            method: 'POST', headers: { Authorization: `Bearer ${userToken(A)}`, 'Content-Type': type }, body: payload,
        }).then(async (r) => ({ status: r.status, text: await r.text() }));
        const refused = [
            ['a JSON list', () => sync(h, [choice]), 422],
            ['an unknown field', () => sync(h, { ...choice, keep_ids: [0] }), 422],
            ['a misspelt choice', () => sync(h, { Keep: [], discovery_hash: seen.discovery_hash }), 422],
            ['text/plain', () => raw('text/plain', JSON.stringify(choice)), 415],
            ['a form', () => raw('application/x-www-form-urlencoded', 'keep=&discovery_hash=' + seen.discovery_hash), 415],
        ];
        for (const [what, send, status] of refused) {
            const before = stub.calls.length;
            const r = await send();
            assert.strictEqual(r.status, status, `${what}: ${r.text}`);
            assert.strictEqual(stub.calls.length, before, `${what}: the service was read`);
            assert.deepStrictEqual(await texts(h), [], `${what}: notes were written`);
        }
        // OpenVibe.Codes' Sync now sends {} as JSON: that is still a sync of every note.
        const all = await sync(h, {});
        assert.strictEqual(all.status, 200, all.text);
        assert.strictEqual((await texts(h)).length, 3);
    } finally { await h.stop(); }
});

t.test('a service disconnected while the sync reads it gets nothing written, reviewed or not', async () => {
    const stub = mem0Stub();
    const h = await start(stub);
    try {
        const seen = await discover(h);
        for (const body of [{ keep: [0, 1], discovery_hash: seen.discovery_hash }, undefined]) {
            const put = await request(h.base, 'PUT', '/api/v1/memory/services/mem0', { tok: userToken(A), body: { key: MEM0, base_url: 'https://mem0.example' } });
            assert.strictEqual(put.status, 200, put.text);
            // The person disconnects mem0 (a second request) while this sync is reading it.
            stub.once(async () => { await request(h.base, 'DELETE', '/api/v1/memory/services/mem0', { tok: userToken(A) }); });
            const r = await sync(h, body);
            assert.strictEqual(r.status, 409, `${JSON.stringify(body)}: ${r.text}`);
            assert.strictEqual(r.body.code, 'memory.service_disconnected');
            assert.deepStrictEqual(await texts(h), [], `${JSON.stringify(body)}: a note was written after the disconnect`);
        }
    } finally { await h.stop(); }
});

t.test('a service disconnected and connected again with another key while the sync reads it gets nothing written', async () => {
    const stub = mem0Stub();
    const h = await start(stub);
    try {
        const seen = await discover(h);
        for (const body of [{ keep: [0, 1], discovery_hash: seen.discovery_hash }, undefined]) {
            const put = await request(h.base, 'PUT', '/api/v1/memory/services/mem0', { tok: userToken(A), body: { key: MEM0, base_url: 'https://mem0.example' } });
            assert.strictEqual(put.status, 200, put.text);
            // The notes being read came with the old key; the person withdraws it and connects another account.
            stub.once(async () => {
                const del = await request(h.base, 'DELETE', '/api/v1/memory/services/mem0', { tok: userToken(A) });
                assert.strictEqual(del.status, 200, del.text);
                const other = await request(h.base, 'PUT', '/api/v1/memory/services/mem0', { tok: userToken(A), body: { key: 'mem0-other-account-key', base_url: 'https://mem0.example' } });
                assert.strictEqual(other.status, 200, other.text);
            });
            const r = await sync(h, body);
            assert.strictEqual(r.status, 409, `${JSON.stringify(body)}: ${r.text}`);
            assert.strictEqual(r.body.code, 'memory.service_disconnected');
            assert.deepStrictEqual(await texts(h), [], `${JSON.stringify(body)}: the withdrawn key's notes were written`);
            const conn = (await request(h.base, 'GET', '/api/v1/memory/services', { tok: userToken(A) })).body.providers.find((p) => p.provider === 'mem0');
            assert.strictEqual(conn.last_sync_at, null, 'the new connection was marked as synced by the old key\'s sync');
        }
        // Nothing ticked, so nothing to write: the sync answers, but the connection made during it is not marked synced.
        stub.once(async () => {
            await request(h.base, 'DELETE', '/api/v1/memory/services/mem0', { tok: userToken(A) });
            await request(h.base, 'PUT', '/api/v1/memory/services/mem0', { tok: userToken(A), body: { key: 'mem0-third-account-key', base_url: 'https://mem0.example' } });
        });
        const none = await sync(h, { keep: [], discovery_hash: seen.discovery_hash });
        assert.strictEqual(none.status, 200, none.text);
        assert.strictEqual(none.body.kept, 0);
        const conn = (await request(h.base, 'GET', '/api/v1/memory/services', { tok: userToken(A) })).body.providers.find((p) => p.provider === 'mem0');
        assert.strictEqual(conn.last_sync_at, null, 'a connection made during the sync was marked as synced');
    } finally { await h.stop(); }
});

t.test('a disconnect after the source check but before the batch commits writes nothing', async () => {
    const stub = mem0Stub();
    const h = await start(stub);
    const batch = h.memory.batch;
    try {
        const seen = await discover(h);
        for (const body of [{ keep: [0, 1], discovery_hash: seen.discovery_hash }, undefined]) {
            const put = await request(h.base, 'PUT', '/api/v1/memory/services/mem0', { tok: userToken(A), body: { key: MEM0, base_url: 'https://mem0.example' } });
            assert.strictEqual(put.status, 200, put.text);
            // The read is over and the sync goes to write: the person disconnects mem0 just as the batch starts.
            let once = true;
            h.memory.batch = async (...args) => {
                if (once) {
                    once = false;
                    const del = await request(h.base, 'DELETE', '/api/v1/memory/services/mem0', { tok: userToken(A) });
                    assert.strictEqual(del.status, 200, del.text);
                }
                return await batch(...args);
            };
            const r = await sync(h, body);
            h.memory.batch = batch;
            assert.strictEqual(r.status, 409, `${JSON.stringify(body)}: ${r.text}`);
            assert.strictEqual(r.body.code, 'memory.service_disconnected');
            assert.deepStrictEqual(await texts(h), [], `${JSON.stringify(body)}: a note was written after the disconnect`);
        }
    } finally { h.memory.batch = batch; await h.stop(); }
});

t.run();
