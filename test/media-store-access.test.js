'use strict';
// The AI Media store's object access: the current decision is asked as the explicitly delegated viewer
// (X-OV-Viewer-Subject), and the signed download / object metadata use the authorized source namespace/app
// returned by Media, not always the AI tenant.
const assert = require('assert');
const { createMediaStore } = require('../server/media-store');

(async () => {
    const OWNER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPR';
    const MED = 'med_0123456789ABCDEFGHJKMNPQRS';
    const seen = [];
    let allowed = true;
    let source = { app_id: 'live', namespace: 'live', kind: 'vod' };
    const fetchImpl = async (url, init = {}) => {
        seen.push({ url: String(url), method: init.method, headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : null });
        const u = String(url);
        if (u.endsWith('/api/v1/objects/access')) {
            return { ok: true, status: 200, json: async () => ({ results: [
                allowed ? { allowed: true, object_id: MED, ...source } : { allowed: false },
            ] }) };
        }
        if (u.includes(`/api/v2/${source.app_id}/objects/`) && u.includes('/download')) return { ok: true, status: 200, json: async () => ({ url: 'https://signed.test/o/1?exp=1&sig=x' }) };
        if (u.includes(`/api/v2/${source.app_id}/objects/`)) return { ok: true, status: 200, json: async () => ({ id: MED, app_id: source.app_id, namespace: source.namespace, kind: source.kind, owner: { subject: OWNER } }) };
        return { ok: false, status: 404, json: async () => ({ error: 'not found' }) };
    };
    const store = createMediaStore({
        config: { media: { internalUrl: 'http://media.test', publicUrl: 'https://openvibe.media', app: 'ai' }, networkInternalUrl: 'http://network.test' },
        env: { OV_OAUTH_CLIENT_SECRET: 'not-a-secret' }, fetchImpl,
        tokens: { authHeaders: async () => ({ Authorization: 'Bearer ai-service-token' }) },
    });

    const signed = await store.downloadUrl(MED, { owner: OWNER, ttl: 120 });
    assert.strictEqual(signed, 'https://signed.test/o/1?exp=1&sig=x');
    assert.strictEqual(seen.length, 2);
    assert.strictEqual(seen[0].url, 'http://media.test/api/v1/objects/access');
    assert.strictEqual(seen[0].headers['X-OV-Viewer-Subject'], OWNER, 'explicit viewer delegation header');
    assert.ok(!('X-OV-Subject' in seen[0].headers), 'X-OV-Subject is not viewer delegation');
    assert.deepStrictEqual(seen[0].body, { objects: [{ object_id: MED }] });
    assert.strictEqual(seen[1].url, `http://media.test/api/v2/live/objects/${MED}/download?format=json&ttl=120`, 'download uses the authorized source tenant/namespace');

    const obj = await store.object(MED, { owner: OWNER });
    assert.strictEqual(obj.app_id, 'live');
    assert.strictEqual(seen[2].url, 'http://media.test/api/v1/objects/access');
    assert.strictEqual(seen[3].url, `http://media.test/api/v2/live/objects/${MED}`, 'metadata uses the authorized source tenant/namespace');

    // Generic reads (screenshots, frames, deep dives) use the same verified object-access contract for a native
    // upload with no legacy VOD/clip/transcript plan, and the source tenant is the one Media authorized.
    source = { app_id: 'ai', namespace: 'ai', kind: 'asset' };
    const beforeNative = seen.length;
    assert.strictEqual(await store.access(MED, { owner: OWNER }), true);
    assert.strictEqual(await store.downloadUrl(MED, { owner: OWNER }), 'https://signed.test/o/1?exp=1&sig=x');
    assert.strictEqual(seen[beforeNative].url, 'http://media.test/api/v1/objects/access');
    assert.strictEqual(seen[beforeNative + 1].url, 'http://media.test/api/v1/objects/access');
    assert.strictEqual(seen[beforeNative + 2].url, `http://media.test/api/v2/ai/objects/${MED}/download?format=json&ttl=300`, 'a native upload resolves under its own tenant');
    assert.ok(seen.every((r) => !r.url.includes('/transcripts/access')), 'generic reads never go through the transcript access path');

    allowed = false;
    const n = seen.length;
    assert.strictEqual(await store.access(MED, { owner: OWNER }), false);
    await assert.rejects(() => store.downloadUrl(MED, { owner: OWNER }), (e) => e.status === 404 && e.code === 'media.not_readable');
    assert.strictEqual(seen.length, n + 2, 'a denied decision signs no download');
    assert.strictEqual(seen[n].url, 'http://media.test/api/v1/objects/access');
    console.log('media-store access: explicit delegation, generic object access and source-namespace downloads ok');
})().catch((e) => { console.error(e); process.exit(1); });
