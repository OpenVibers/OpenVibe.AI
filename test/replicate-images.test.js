'use strict';
/**
 * Replicate pictures (server/providers/replicate.js; the owner, 2026-12-11: "implement all the image models we can, and
 * interconnected with OpenVibe.exchange"): a prediction on an official model with Prefer: wait, read again at urls.get
 * when it is still running, its files fetched with our token and handed on as base64 (no reader ever needs it), a size
 * as the nearest aspect ratio, a failed or refused run said in words. The catalogue offers the models at Replicate's
 * prices, and Setup has a Replicate row.
 */
const assert = require('assert');
const { createReplicateProvider, aspectOf, filesIn } = require('../server/providers/replicate');

const BASE = 'https://api.replicate.com/v1';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);

function fakeFetch(routes) {
    const calls = [];
    const f = async (url, init) => {
        calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null, auth: init.headers.Authorization, prefer: init.headers.Prefer });
        const r = routes(url, calls.length);
        return {
            ok: (r.status || 200) < 400, status: r.status || 200,
            headers: { get: (h) => (h.toLowerCase() === 'content-type' ? r.type || 'application/json' : null) },
            arrayBuffer: async () => r.bytes,
            text: async () => (r.json !== undefined ? JSON.stringify(r.json) : ''),
        };
    };
    f.calls = calls;
    return f;
}

(async () => {
    // Done within the wait: the file is fetched with the token and comes back as base64.
    {
        const f = fakeFetch((url) => (url.startsWith('https://replicate.delivery/')
            ? { type: 'image/webp', bytes: PNG }
            : { status: 201, json: { id: 'p1', status: 'succeeded', output: ['https://replicate.delivery/x/out-0.webp'], urls: { get: `${BASE}/predictions/p1` } } }));
        const p = createReplicateProvider({ key: 'replicate', base_url: BASE }, { apiKey: 'r8_tok', fetchImpl: f });
        const out = await p.image({ model: 'black-forest-labs/flux-schnell', prompt: 'a lighthouse at dusk', size: '1792x1024' });
        assert.strictEqual(f.calls[0].url, `${BASE}/models/black-forest-labs/flux-schnell/predictions`, 'an official model by owner/name');
        assert.strictEqual(f.calls[0].method, 'POST');
        assert.strictEqual(f.calls[0].prefer, 'wait=60', 'it waits for the model');
        assert.deepStrictEqual(f.calls[0].body, { input: { prompt: 'a lighthouse at dusk', aspect_ratio: '16:9' } }, 'the size as the nearest aspect ratio');
        assert.strictEqual(f.calls[0].auth, 'Bearer r8_tok');
        assert.strictEqual(f.calls[1].url, 'https://replicate.delivery/x/out-0.webp');
        assert.strictEqual(f.calls[1].auth, 'Bearer r8_tok', 'its files want the same token');
        assert.deepStrictEqual(out.images, [{ url: null, b64: PNG.toString('base64'), format: 'webp' }], 'handed on as base64, never as our file address');
        assert.deepStrictEqual(out.usage, { input: 0, output: 1, cached: 0 });
    }
    // Past the wait: read again at urls.get until it ends.
    {
        const f = fakeFetch((url, n) => {
            if (url.startsWith('https://replicate.delivery/')) return { type: 'image/png', bytes: PNG };
            if (url === `${BASE}/predictions/p2`) return n < 3 ? { json: { id: 'p2', status: 'processing' } } : { json: { id: 'p2', status: 'succeeded', output: 'https://replicate.delivery/y/out.png' } };
            return { status: 201, json: { id: 'p2', status: 'starting', urls: { get: `${BASE}/predictions/p2` } } };
        });
        const p = createReplicateProvider({ key: 'replicate' }, { apiKey: 't', fetchImpl: f, pollMs: 5 });
        const out = await p.image({ model: 'recraft-ai/recraft-v3', prompt: 'a fox' });
        assert.deepStrictEqual(f.calls.map((c) => c.method), ['POST', 'GET', 'GET', 'GET'], 'asked again, then the file');
        assert.strictEqual(out.images[0].format, 'png');
        assert.strictEqual(out.model, 'recraft-ai/recraft-v3');
    }
    // A failed run, a refused token, no credit, and not a model: said in words.
    {
        const failed = createReplicateProvider({ key: 'replicate' }, { apiKey: 't', fetchImpl: fakeFetch(() => ({ status: 201, json: { id: 'p3', status: 'failed', error: 'NSFW content detected' } })) });
        await assert.rejects(failed.image({ prompt: 'x' }), /NSFW content detected/);
        const refused = createReplicateProvider({ key: 'replicate' }, { apiKey: 'bad', fetchImpl: fakeFetch(() => ({ status: 401, json: { title: 'Unauthenticated', detail: 'You did not pass a valid authentication token' } })) });
        await assert.rejects(refused.image({ prompt: 'x' }), (e) => e.code === 'provider.auth' && /valid authentication token/.test(e.message));
        const broke = createReplicateProvider({ key: 'replicate' }, { apiKey: 't', fetchImpl: fakeFetch(() => ({ status: 402, json: { detail: 'You have insufficient credit' } })) });
        await assert.rejects(broke.image({ prompt: 'x' }), (e) => e.code === 'provider.payment');
        await assert.rejects(failed.image({ model: '../../account', prompt: 'x' }), /not a Replicate model/);
        await assert.rejects(failed.image({ prompt: '  ' }), /needs a prompt/);
    }
    // The pieces.
    assert.strictEqual(aspectOf('1024x1024'), '1:1');
    assert.strictEqual(aspectOf('1024x1792'), '9:16');
    assert.strictEqual(aspectOf('1536x1024'), '3:2');
    assert.strictEqual(aspectOf('big'), null);
    assert.deepStrictEqual(filesIn({ images: ['https://a/1.png', 'http://b/2.png'], more: 'https://a/1.png' }), ['https://a/1.png'], 'https only, once each');

    // Setup and the catalogue know it.
    const { PROVIDER_KINDS } = require('../server/registry');
    assert.ok(PROVIDER_KINDS.includes('replicate'), 'a provider kind');
    const { PROVIDERS } = require('../server/providers/pool-providers');
    const row = (Array.isArray(PROVIDERS) ? PROVIDERS : Object.values(PROVIDERS)).find((r) => r && r.key === 'replicate');
    assert.ok(row && row.kind === 'replicate' && row.capabilities.includes('image'), 'a Setup row for its token');
    const catalog = JSON.stringify(require('../server/setup/catalog'), (k, v) => (typeof v === 'function' ? undefined : v));
    assert.ok(catalog.includes('black-forest-labs/flux-schnell') && catalog.includes('FLUX.1 [schnell] on Replicate'), 'offered in the catalogue');
    console.log('replicate images: predictions with wait and polling, files as base64, sizes, errors in words, Setup row and catalogue');
})().catch((e) => { console.error(e); process.exit(1); });
