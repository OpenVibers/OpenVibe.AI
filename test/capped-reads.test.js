'use strict';
// Plan 238: a capped read of a private Media object (a deep dive's screenshot, a VOD analysis frame) bounds the
// transfer, not only the answer: a declared size past the cap is refused before any body byte is read, an
// undeclared body stops being read once it passes the cap, a deadline stops a read in progress, and a normal read
// still returns every byte.
const assert = require('assert');
const { createMediaStore } = require('../server/media-store');
const { readCapped } = require('../server/capped-body');

const MiB = 1024 * 1024;
const OWNER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPR';
const MED = 'med_0123456789ABCDEFGHJKMNPQRS';

/** A body of `chunks` x 1 MiB that counts how many chunks were pulled and whether it was cancelled. */
function countedBody(chunks) {
    const seen = { pulled: 0, cancelled: false };
    const stream = new ReadableStream({
        pull(controller) {
            if (seen.pulled >= chunks) return controller.close();
            seen.pulled++;
            controller.enqueue(new Uint8Array(MiB).fill(seen.pulled & 0xff));
        },
        cancel() { seen.cancelled = true; },
    }, { highWaterMark: 0 });
    return { stream, seen };
}

function storeAnswering(answer) {
    const fetchImpl = async (url) => {
        const u = String(url);
        if (u.endsWith('/api/v1/objects/access')) return { ok: true, status: 200, json: async () => ({ results: [{ allowed: true, object_id: MED, app_id: 'live', namespace: 'live', kind: 'vod' }] }) };
        if (u.includes('/download')) return { ok: true, status: 200, json: async () => ({ url: 'https://signed.test/o/1?exp=1&sig=x' }) };
        if (u.startsWith('https://signed.test/')) return answer();
        return { ok: false, status: 404, json: async () => ({}) };
    };
    return createMediaStore({
        config: { media: { internalUrl: 'http://media.test', app: 'ai' }, networkInternalUrl: 'http://network.test' },
        env: { OV_OAUTH_CLIENT_SECRET: 'not-a-secret' }, fetchImpl,
        tokens: { authHeaders: async () => ({ Authorization: 'Bearer ai-service-token' }) },
    });
}

(async () => {
    // A normal read is intact: every byte, the type Media sent.
    {
        const { stream, seen } = countedBody(3);
        const store = storeAnswering(() => new Response(stream, { headers: { 'content-type': 'image/jpeg' } }));
        const got = await store.bytes(MED, { owner: OWNER });
        assert.strictEqual(got.buffer.length, 3 * MiB);
        assert.strictEqual(got.mime, 'image/jpeg');
        assert.strictEqual(got.buffer[0], 1);
        assert.strictEqual(got.buffer[3 * MiB - 1], 3);
        assert.strictEqual(seen.cancelled, false);
    }

    // A declared size past the cap is refused without reading the body.
    {
        const { stream, seen } = countedBody(200);
        const store = storeAnswering(() => new Response(stream, { headers: { 'content-type': 'video/mp4', 'content-length': String(200 * MiB) } }));
        await assert.rejects(() => store.bytes(MED, { owner: OWNER }), (e) => e.status === 413 && e.code === 'media.too_large');
        assert.ok(seen.pulled <= 1, `no body read past the header (pulled ${seen.pulled} MiB)`);
        assert.strictEqual(seen.cancelled, true, 'the refused body is cancelled');
    }

    // No declared size: the read stops just past the cap, not at the end of a VOD-sized body.
    {
        const { stream, seen } = countedBody(200);
        const store = storeAnswering(() => new Response(stream));
        await assert.rejects(() => store.bytes(MED, { owner: OWNER, maxBytes: 5 * MiB }), (e) => e.status === 413 && e.code === 'media.too_large');
        assert.ok(seen.pulled <= 7, `the read stopped near the 5 MiB cap (pulled ${seen.pulled} MiB of 200)`);
        assert.strictEqual(seen.cancelled, true, 'the rest of the body is cancelled');
    }

    // Exactly the cap is still a normal read; a body without a stream is still checked.
    {
        const { stream } = countedBody(4);
        assert.strictEqual((await readCapped(new Response(stream), 4 * MiB)).length, 4 * MiB);
        const plain = { headers: new Headers(), body: null, arrayBuffer: async () => new ArrayBuffer(10) };
        assert.strictEqual((await readCapped(plain, 10)).length, 10);
        await assert.rejects(() => readCapped(plain, 9), (e) => e.code === 'body.too_large' && e.observedBytes === 10);
    }

    // A deadline that fires while the body is being read stops the read: a stream cut short is not a whole body.
    {
        const ac = new AbortController();
        let cancelled = false;
        let sent = 0;
        const stream = new ReadableStream({
            pull(controller) {
                if (sent++ === 0) return controller.enqueue(new Uint8Array(MiB));
                // The second chunk waits; the deadline fires first, then the rest arrives (unless the read was cancelled).
                return new Promise((resolve) => queueMicrotask(() => {
                    ac.abort(Object.assign(new Error('the deadline passed'), { name: 'TimeoutError' }));
                    if (!cancelled) { controller.enqueue(new Uint8Array(MiB)); controller.close(); }
                    resolve();
                }));
            },
            cancel() { cancelled = true; },
        }, { highWaterMark: 0 });
        await assert.rejects(() => readCapped(new Response(stream), 8 * MiB, { signal: ac.signal }), (e) => e.name === 'TimeoutError');
        assert.strictEqual(cancelled, true, 'the body is cancelled on the deadline');
        const late = new AbortController();
        late.abort();
        const { stream: unread, seen } = countedBody(3);
        await assert.rejects(() => readCapped(new Response(unread), 8 * MiB, { signal: late.signal }), (e) => e.name === 'AbortError');
        assert.strictEqual(seen.pulled, 0, 'an already-passed deadline reads nothing');
    }

    console.log('capped reads: normal Media reads intact; oversized screenshots and VOD frames refused without a full download; a deadline stops a read in progress');
})().catch((e) => { console.error(e); process.exit(1); });
