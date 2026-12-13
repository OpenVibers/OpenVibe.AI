'use strict';
/**
 * Cloudflare AI pictures (server/providers/cloudflare.js; the owner, 2026-12-11: "implement all the image models we can,
 * and interconnected with OpenVibe.exchange"): Workers AI's own models at /ai/run/@cf/…, third-party models at /ai/run
 * with { model, input }, the picture read from whatever the answer holds, sizes passed the way each model names them,
 * and a missing account id said in words. The catalogue offers them with Cloudflare's prices.
 */
const assert = require('assert');
const { createCloudflareProvider, inputFor, picturesIn } = require('../server/providers/cloudflare');

const BASE = 'https://api.cloudflare.com/client/v4/accounts/acc123';
const B64 = Buffer.from('a picture, honestly, long enough to look like base64 data for the reader in this test').toString('base64');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

function fakeFetch(answer) {
    const calls = [];
    const f = async (url, init) => {
        calls.push({ url, body: JSON.parse(init.body), auth: init.headers.Authorization });
        const a = typeof answer === 'function' ? answer(url) : answer;
        return {
            ok: a.status ? a.status < 400 : true, status: a.status || 200,
            headers: { get: (h) => (h.toLowerCase() === 'content-type' ? a.type || 'application/json' : null) },
            arrayBuffer: async () => a.bytes,
            text: async () => (a.json !== undefined ? JSON.stringify(a.json) : ''),
        };
    };
    f.calls = calls;
    return f;
}

(async () => {
    // Workers AI, a JSON answer with base64 (flux-1-schnell).
    {
        const f = fakeFetch({ json: { result: { image: B64 }, success: true, errors: [] } });
        const p = createCloudflareProvider({ key: 'cloudflare', base_url: BASE }, { apiKey: 'tok', fetchImpl: f });
        const out = await p.image({ model: '@cf/black-forest-labs/flux-1-schnell', prompt: 'a lighthouse' });
        assert.strictEqual(f.calls[0].url, `${BASE}/ai/run/@cf/black-forest-labs/flux-1-schnell`, 'the model in the path');
        assert.deepStrictEqual(f.calls[0].body, { prompt: 'a lighthouse', steps: 4 }, 'its input is the body');
        assert.strictEqual(f.calls[0].auth, 'Bearer tok');
        assert.strictEqual(out.images[0].b64, B64);
        assert.strictEqual(out.usage.output, 1);
    }
    // Workers AI, the picture itself (SDXL Lightning, Leonardo).
    {
        const f = fakeFetch({ type: 'image/png', bytes: PNG });
        const p = createCloudflareProvider({ key: 'cloudflare', base_url: BASE }, { apiKey: 'tok', fetchImpl: f });
        const out = await p.image({ model: '@cf/leonardo/phoenix-1.0', prompt: 'a fox', size: '1024x768' });
        assert.deepStrictEqual(f.calls[0].body, { prompt: 'a fox', width: 1024, height: 768 }, 'width and height where the model takes them');
        assert.strictEqual(out.images[0].b64, PNG.toString('base64'));
        assert.strictEqual(out.images[0].format, 'png');
    }
    // A third-party model: the universal endpoint, { model, input }, a URL in the answer.
    {
        const f = fakeFetch({ json: { result: { output: [{ url: 'https://imagedelivery.example/x.png' }] }, success: true } });
        const p = createCloudflareProvider({ key: 'cloudflare', base_url: `${BASE}/` }, { apiKey: 'tok', fetchImpl: f });
        const out = await p.image({ model: 'klingai/kling-v4-image', prompt: 'a fox', size: '1536x1024' });
        assert.strictEqual(f.calls[0].url, `${BASE}/ai/run`);
        assert.deepStrictEqual(f.calls[0].body, { model: 'klingai/kling-v4-image', input: { prompt: 'a fox', aspect_ratio: '3:2' } }, 'an aspect ratio where the model takes one');
        assert.strictEqual(out.images[0].url, 'https://imagedelivery.example/x.png');
    }
    // Refusals and a missing account id say what happened.
    {
        const f = fakeFetch({ status: 403, json: { success: false, errors: [{ code: 10000, message: 'Authentication error' }] } });
        const p = createCloudflareProvider({ key: 'cloudflare', base_url: BASE }, { apiKey: 'bad', fetchImpl: f });
        await assert.rejects(() => p.image({ model: '@cf/black-forest-labs/flux-1-schnell', prompt: 'x' }), (e) => e.code === 'provider.auth' && /Authentication error/.test(e.message));
        const unset = createCloudflareProvider({ key: 'cloudflare' }, { apiKey: 'tok', fetchImpl: f });
        await assert.rejects(() => unset.image({ prompt: 'x' }), (e) => e.code === 'provider.config' && /account id/.test(e.message), 'the account id is asked for');
        const empty = createCloudflareProvider({ key: 'cloudflare', base_url: BASE }, { apiKey: 'tok', fetchImpl: fakeFetch({ json: { result: {}, success: true } }) });
        await assert.rejects(() => empty.image({ model: 'pruna/p-image', prompt: 'x' }), (e) => e.code === 'provider.output');
        await assert.rejects(() => empty.image({ model: 'pruna/p-image', prompt: '  ' }), (e) => e.code === 'provider.input');
    }
    // The reader takes data: URLs and never a stray link.
    assert.strictEqual(picturesIn({ result: { image: `data:image/jpeg;base64,${B64}` } })[0].format, 'jpg');
    assert.deepStrictEqual(picturesIn({ result: { see_also: 'https://example.com/docs' } }), [], 'a link under another key is no picture');
    assert.deepStrictEqual(inputFor('black-forest-labs/flux-3-image-klein', 'p', '2048x2048'), { prompt: 'p', resolution: '2k' });
    assert.deepStrictEqual(inputFor('bytedance/seedream-4.0', 'p', '1024x1024'), { prompt: 'p' }, 'others pick their own size');
    // 12-13: Workers AI refuses a prompt over 2,048 characters (The Rundown's pictures failed): cut at a word under it.
    const long = Array.from({ length: 500 }, (_, i) => `word${i}`).join(' ');
    const fitted = inputFor('@cf/black-forest-labs/flux-1-schnell', long, '1024x1024').prompt;
    assert.ok(fitted.length <= 2048 && fitted.length > 1848, `fitted to the limit (${fitted.length})`);
    assert.ok(long.startsWith(fitted) && !/\s$/.test(fitted) && long[fitted.length] === ' ', 'cut at a word');
    assert.strictEqual(inputFor('@cf/black-forest-labs/flux-1-schnell', 'short', null).prompt, 'short', 'a short prompt as it is');

    // The catalogue offers them with prices and a source each.
    const catalog = require('../server/setup/catalog');
    const cf = catalog.offersOf(catalog.stepById('image')).filter((o) => o.provider === 'cloudflare');
    assert.ok(cf.length >= 12, `the image models are in the catalogue (${cf.length})`);
    for (const o of cf) {
        assert.ok(o.price && o.price.per_image_usd > 0, `${o.model} has a price`);
        assert.ok(String(o.source).startsWith('https://developers.cloudflare.com/ai/models/') && String(o.source).endsWith(o.model), `${o.model} links its model page`);
    }
    assert.ok(cf.some((o) => o.model === '@cf/black-forest-labs/flux-1-schnell') && cf.some((o) => o.model === 'recraft/recraftv4-1-vector' && o.svg), 'the free FLUX and the SVG one');
    console.log('cloudflare-images: Workers AI and third-party pictures, sizes, refusals, the catalogue');
})().catch((e) => { console.error(e); process.exit(1); });
