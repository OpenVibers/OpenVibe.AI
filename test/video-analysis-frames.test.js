'use strict';
// GET /api/v1/video-analyses/:id/frames/:frame, mounted, with the real Media store and canned Media answers (plan 238):
//   - success: the frame's bytes and type, private and not indexed;
//   - missing: Media has no such object (or the owner may not read it) → 404;
//   - refusal: an object past the 20 MiB read cap (a whole VOD behind a frame's id) → 413 media.too_large, refused at
//     its declared size with no body read;
//   - interruption: the transfer breaks off part way → 503 media.unavailable, in our words, never the socket's own
//     code or text.
const assert = require('assert');
const express = require('express');
const { createServer } = require('http');
const { videoAnalysesRouter } = require('../server/api/video-analyses');
const { createMediaStore } = require('../server/media-store');

const MiB = 1024 * 1024;
const OWNER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPR';
const MED = { ok: 'med_0123456789ABCDEFGHJKMNPQR1', missing: 'med_0123456789ABCDEFGHJKMNPQR2', huge: 'med_0123456789ABCDEFGHJKMNPQR3', cut: 'med_0123456789ABCDEFGHJKMNPQR4' };
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9]);

(async () => {
    const huge = { pulled: 0, cancelled: false };
    const signedAnswer = (id) => {
        if (id === MED.ok) return new Response(JPEG, { headers: { 'content-type': 'image/jpeg', 'content-length': String(JPEG.length) } });
        if (id === MED.huge) {
            const body = new ReadableStream({
                pull(c) { huge.pulled++; if (huge.pulled > 200) c.close(); else c.enqueue(new Uint8Array(MiB)); },
                cancel() { huge.cancelled = true; },
            }, { highWaterMark: 0 });
            return new Response(body, { headers: { 'content-type': 'video/mp4', 'content-length': String(200 * MiB) } });
        }
        if (id === MED.cut) {
            let sent = 0;
            const body = new ReadableStream({
                pull(c) {
                    if (sent++ === 0) return c.enqueue(new Uint8Array(1024));
                    c.error(Object.assign(new TypeError('other side closed'), { code: 'UND_ERR_SOCKET' }));
                },
            }, { highWaterMark: 0 });
            return new Response(body, { headers: { 'content-type': 'image/jpeg' } });
        }
        return new Response('gone', { status: 404 });
    };
    const fetchImpl = async (url, init = {}) => {
        const u = String(url);
        if (u.endsWith('/api/v1/objects/access')) {
            const id = JSON.parse(init.body).objects[0].object_id;
            const allowed = id !== MED.missing;
            return new Response(JSON.stringify({ results: [{ allowed, object_id: id, app_id: 'live', namespace: 'live', kind: 'image' }] }), { headers: { 'content-type': 'application/json' } });
        }
        const dl = /\/objects\/(med_[0-9A-Z]{26})\/download/.exec(u);
        if (dl) return new Response(JSON.stringify({ url: `https://signed.test/o/${dl[1]}?exp=1&sig=x` }), { headers: { 'content-type': 'application/json' } });
        const signed = /^https:\/\/signed\.test\/o\/(med_[0-9A-Z]{26})/.exec(u);
        if (signed) return signedAnswer(signed[1]);
        return new Response('{}', { status: 404 });
    };
    const mediaStore = createMediaStore({
        config: { media: { internalUrl: 'http://media.test', app: 'ai' }, networkInternalUrl: 'http://network.test' },
        env: { OV_OAUTH_CLIENT_SECRET: 'not-a-secret' }, fetchImpl,
        tokens: { authHeaders: async () => ({ Authorization: 'Bearer ai-service-token' }) },
    });

    const va = { id: 'run_va1', owner: { type: 'user', id: OWNER }, frames: [{ media_id: MED.ok }, { media_id: MED.missing }, { media_id: MED.huge }, { media_id: MED.cut }] };
    const auth = {
        requireCap: () => (req, _res, next) => { req.principal = { subject: { type: 'user', id: OWNER } }; req.ov = { traceId: 'trace-test' }; next(); },
        principalHas: () => false,
    };
    const quiet = { info() {}, warn() {}, error() {}, log() {} };
    const app = express();
    app.use(videoAnalysesRouter({
        config: {}, runs: { async get() { return null; } }, auth, log: quiet, mediaStore,
        videoAnalysis: { depths: () => [], framePath: () => '/nonexistent' },
        store: { async get(id) { return id === va.id ? va : null; } },
    }));
    const server = createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const frame = (n) => fetch(`http://127.0.0.1:${server.address().port}/api/v1/video-analyses/${va.id}/frames/${n}`);
    try {
        // Success: the bytes and the type Media sent, private and not indexed.
        let res = await frame(0);
        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.headers.get('content-type'), 'image/jpeg');
        assert.strictEqual(res.headers.get('cache-control'), 'private, no-store');
        assert.strictEqual(res.headers.get('x-robots-tag'), 'noindex');
        assert.deepStrictEqual(Buffer.from(await res.arrayBuffer()), JPEG);

        // Missing: Media has no such object for this owner.
        res = await frame(1);
        assert.strictEqual(res.status, 404);
        assert.strictEqual((await res.json()).code, 'media.not_readable');

        // Refusal: a 200 MiB object behind a frame's id is refused on its declared size, its body never read.
        res = await frame(2);
        assert.strictEqual(res.status, 413);
        assert.strictEqual((await res.json()).code, 'media.too_large');
        assert.ok(huge.pulled <= 1, `no body read past the header (pulled ${huge.pulled} MiB)`);
        assert.strictEqual(huge.cancelled, true, 'the refused body is cancelled');

        // Interruption: Media unavailable, in our words; the socket's own code and text stay out of the answer.
        res = await frame(3);
        assert.strictEqual(res.status, 503);
        const text = await res.text();
        assert.strictEqual(JSON.parse(text).code, 'media.unavailable', text);
        assert.ok(!/UND_ERR_SOCKET|other side closed/.test(text), text);

        // No such frame.
        res = await frame(9);
        assert.strictEqual(res.status, 404);
        assert.strictEqual((await res.json()).code, 'video_analysis.frame_not_found');
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
    console.log('video-analysis frames: success, missing (404), past the read cap (413, no body read) and an interrupted transfer (503 media.unavailable) through the mounted route');
})().catch((e) => { console.error(e); process.exit(1); });
