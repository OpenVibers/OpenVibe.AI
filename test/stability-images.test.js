'use strict';
// Stability's image models through Comfy's compatibility host (12-11; Stability moved its API to Comfy on 12-10): each
// model goes to its own v2beta path as multipart, sd3.5 models name themselves, the size becomes an aspect ratio, the
// answer's base64 is the picture, and a refused key, credit, rate or content filter are told apart. No network.
const assert = require('assert');
const { createStabilityProvider, MODELS } = require('../server/providers/stability');

const PNG = Buffer.alloc(80, 7).toString('base64');

function fakeFetch(answer) {
    const calls = [];
    const fetchImpl = async (url, init) => {
        const fields = {};
        for (const [k, v] of init.body.entries()) fields[k] = v;
        calls.push({ url, headers: init.headers, fields });
        const a = typeof answer === 'function' ? answer(url, fields) : answer;
        return { ok: a.status < 300, status: a.status, text: async () => JSON.stringify(a.body) };
    };
    return { fetchImpl, calls };
}

(async () => {
    const ok = fakeFetch({ status: 200, body: { image: PNG, finish_reason: 'SUCCESS', seed: 3 } });
    const p = createStabilityProvider({ key: 'stability', base_url: 'https://stability.comfy.org' }, { apiKey: 'test-key', fetchImpl: ok.fetchImpl });
    assert.strictEqual(p.supports('image'), true);
    assert.strictEqual(p.supports('chat'), false);

    const sd = await p.image({ model: 'sd3.5-flash', prompt: 'a goose on a lake', size: '1536x1024' });
    assert.deepStrictEqual(sd.images, [{ url: null, b64: PNG, format: 'png' }]);
    assert.strictEqual(ok.calls[0].url, 'https://stability.comfy.org/v2beta/stable-image/generate/sd3');
    assert.deepStrictEqual(ok.calls[0].fields, { prompt: 'a goose on a lake', aspect_ratio: '3:2', output_format: 'png', model: 'sd3.5-flash' });
    assert.strictEqual(ok.calls[0].headers.Authorization, 'Bearer test-key');
    assert.strictEqual(ok.calls[0].headers.Accept, 'application/json');

    await p.image({ model: 'stable-image-ultra', prompt: 'x' });
    assert.strictEqual(ok.calls[1].url, 'https://stability.comfy.org/v2beta/stable-image/generate/ultra');
    assert.strictEqual(ok.calls[1].fields.model, undefined, 'ultra names no model');
    assert.strictEqual(Object.keys(MODELS).length, 6);

    await assert.rejects(() => p.image({ model: 'dall-e-3', prompt: 'x' }), (e) => e.code === 'provider.input');
    await assert.rejects(() => p.image({ model: 'sd3.5-flash', prompt: '  ' }), (e) => e.code === 'provider.input');

    const said = async (status, body) => {
        const f = fakeFetch({ status, body });
        const q = createStabilityProvider({ key: 'stability' }, { apiKey: 'k', fetchImpl: f.fetchImpl });
        try { await q.image({ model: 'stable-image-core', prompt: 'x' }); return 'answered'; } catch (e) { return e.code; }
    };
    assert.strictEqual(await said(401, { name: 'unauthorized', errors: ['bad key'] }), 'provider.auth');
    assert.strictEqual(await said(402, { name: 'payment_required', errors: ['no credits'] }), 'provider.payment');
    assert.strictEqual(await said(429, { name: 'rate_limit_exceeded' }), 'provider.rate_limited');
    assert.strictEqual(await said(500, { message: 'boom' }), 'provider.http');
    assert.strictEqual(await said(200, { image: PNG, finish_reason: 'CONTENT_FILTERED' }), 'provider.http', 'a filtered picture is not returned');
    assert.strictEqual(await said(200, { finish_reason: 'SUCCESS' }), 'provider.output', 'no picture is an output error');
    console.log('stability-images: v2beta paths, sd3.5 model names, aspect ratio, base64 out, errors told apart');
})().catch((e) => { console.error(e); process.exit(1); });
