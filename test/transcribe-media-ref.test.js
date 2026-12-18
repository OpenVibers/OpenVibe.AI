'use strict';
// live.media.transcribe with a stable Media object reference (media_id): the run input stores no signed URL, so the
// same idempotency key replays across re-signing; access is resolved at processing time as the run's person, and a
// withdrawal before processing fails the run without transcribing.
const assert = require('assert');
const http = require('http');
const { boot, request, token, suite, ALL } = require('./helpers');

const t = suite('transcribe-media-ref');
const PERSON = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPR';
const MED = 'med_0123456789ABCDEFGHJKMNPQRS';
const tok = token('live', ALL, { extra: { on_behalf_of: PERSON } });
let h; let media; let base; let allowed = true; let seq = 0; const calls = [];

t.test('boot with internal Media origin and an access-checking object store stand-in', async () => {
    media = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes' }); res.end(Buffer.alloc(4096, 1)); });
    await new Promise((r) => media.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${media.address().port}`;
    const mediaStore = {
        configured: () => true,
        publicUrl: () => base,
        async put() { throw new Error('not used'); },
        async downloadUrl(id, opts = {}) {
            calls.push({ id: String(id), owner: opts.owner || null, seq: ++seq });
            if (!allowed) throw Object.assign(new Error('not readable'), { status: 404, code: 'media.not_readable' });
            return `${base}/media/${encodeURIComponent(id)}?exp=${seq}&sig=signature-${seq}`;
        },
    };
    h = await boot({ env: { OV_MEDIA_INTERNAL_URL: base, AI_FREE_PROVIDERS: 'stub', AI_STUB_FALLBACK: 'true', AI_ABUSE_NETWORK: '0', AI_ABUSE_SALT: 'media-ref-test-salt', AI_ABUSE_RATE_PER_MIN: '1000', AI_PROVIDER_RETRIES: '0' }, mediaStore });
});

t.test('a stable media_id is resolved at processing time, stores no signed URL and replays idempotently', async () => {
    const body = { workflow: 'live.media.transcribe', input: { media_id: MED, language: 'en', start_sec: 0, seconds: 30 }, idempotency_key: 'idem-media-ref-1' };
    const r = await request(h.base, 'POST', '/api/v1/runs?wait=20000', { tok, body });
    assert.strictEqual(r.body.run.status, 'succeeded', JSON.stringify(r.body.run.error || r.body));
    const row = await h.db.prepare('SELECT input, on_behalf_of FROM runs WHERE id = ?').get(r.body.run.id);
    assert.ok(row.input.includes(`"media_id":"${MED}"`), 'the run keeps the stable object reference');
    assert.ok(!row.input.includes('media_url') && !row.input.includes(base) && !row.input.includes('sig='), 'no signed URL is stored in the input');
    assert.deepStrictEqual(JSON.parse(row.on_behalf_of), { type: 'user', id: PERSON });
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual([calls[0].id, calls[0].owner], [MED, PERSON], 'processing-time access was resolved as the run person');

    // The signed URL differs on every access (exp/sig): the same idempotency key must still replay, not conflict.
    const again = await request(h.base, 'POST', '/api/v1/runs?wait=20000', { tok, body });
    assert.ok([200, 201].includes(again.status), `replay status ${again.status}: ${again.text}`);
    assert.strictEqual(again.body.run.id, r.body.run.id, 'the idempotent request replayed its run');
    assert.strictEqual(again.body.run.status, 'succeeded');
    assert.strictEqual(calls.length, 1, 'a replay does not touch Media again');
});

t.test('access withdrawn before processing fails the run without transcribing', async () => {
    allowed = false;
    const r = await request(h.base, 'POST', '/api/v1/runs?wait=20000', { tok, body: { workflow: 'live.media.transcribe', input: { media_id: MED, language: 'en' } } });
    const run = r.body.run || {};
    assert.strictEqual(run.status, 'failed', JSON.stringify(r.body));
    assert.strictEqual(run.error && run.error.code, 'media.not_readable', JSON.stringify(run.error));
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(calls[1].owner, PERSON, 'processing-time access was asked as the run person again');
});

t.test('done', async () => { await h.stop(); media.close(); });

t.run();
