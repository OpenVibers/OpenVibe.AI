'use strict';
/**
 * Stability AI's image models (server/providers/stability.js; 12-11, the owner: "implement all the image models we can,
 * and interconnected with OpenVibe.exchange"). Stability moved its hosted image API to Comfy on 2026-12-10 (Codex's
 * Outbox/stability-api-1211.md, read from Stability's notice and Comfy's compatibility list): the same v2beta paths on
 * stability.comfy.org, a Comfy workspace key as the bearer, the same prices.
 *
 *   POST {base}/v2beta/stable-image/generate/ultra   multipart: prompt, aspect_ratio, output_format     Stable Image Ultra
 *   POST {base}/v2beta/stable-image/generate/core    the same                                            Stable Image Core
 *   POST {base}/v2beta/stable-image/generate/sd3     the same and model = sd3.5-large | sd3.5-large-turbo | sd3.5-medium | sd3.5-flash
 *   Accept: application/json → { image: <base64>, finish_reason: SUCCESS | CONTENT_FILTERED, seed }
 *
 * base is https://stability.comfy.org; Authorization: Bearer <key>. 429 (150 requests in 10 s, then a minute's block) and
 * a refused key (401/403) or credit (402) are told apart for the router.
 */
const { AGENT, ProviderError, deadline, describeAbort } = require('./common');
const { aspectOf } = require('./replicate');

const DEFAULT_BASE_URL = 'https://stability.comfy.org';
/** Each model: its path, and the model field the sd3 path wants. */
const MODELS = Object.freeze({
    'stable-image-ultra': { path: '/v2beta/stable-image/generate/ultra' },
    'stable-image-core': { path: '/v2beta/stable-image/generate/core' },
    'sd3.5-large': { path: '/v2beta/stable-image/generate/sd3', model: 'sd3.5-large' },
    'sd3.5-large-turbo': { path: '/v2beta/stable-image/generate/sd3', model: 'sd3.5-large-turbo' },
    'sd3.5-medium': { path: '/v2beta/stable-image/generate/sd3', model: 'sd3.5-medium' },
    'sd3.5-flash': { path: '/v2beta/stable-image/generate/sd3', model: 'sd3.5-flash' },
});
// The aspect ratios the v2beta paths take (a size is mapped to the closest of the common ones first).
const RATIOS = new Set(['1:1', '16:9', '9:16', '3:2', '2:3', '4:5', '5:4', '21:9', '9:21']);

function createStabilityProvider(record, { apiKey = '', fetchImpl = globalThis.fetch, FormDataImpl = globalThis.FormData } = {}) {
    const baseUrl = String(record.base_url || DEFAULT_BASE_URL).replace(/\/+$/, '');

    /**
     * One picture from a prompt. req: { model, prompt, size, signal, timeoutMs }.
     * → { images: [{ url: null, b64, format: 'png' }], model, usage: { input: 0, output: 1, cached: 0 } }
     */
    async function image(req) {
        const model = String(req.model || record.default_model || 'stable-image-core');
        const spec = MODELS[model];
        if (!spec) throw new ProviderError(`not a Stability image model: ${model}`, { code: 'provider.input' });
        const prompt = String(req.prompt || '').trim();
        if (!prompt) throw new ProviderError('image needs a prompt', { code: 'provider.input' });
        const form = new FormDataImpl();
        form.append('prompt', prompt.slice(0, 10000));
        const ar = aspectOf(req.size);
        if (ar && RATIOS.has(ar)) form.append('aspect_ratio', ar);
        form.append('output_format', 'png');
        if (spec.model) form.append('model', spec.model);
        const timeoutMs = req.timeoutMs || 120000;
        let res;
        try {
            res = await fetchImpl(`${baseUrl}${spec.path}`, {
                method: 'POST', body: form, signal: deadline(req.signal, timeoutMs),
                headers: { 'User-Agent': AGENT, Accept: 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
            });
        } catch (err) {
            throw describeAbort(err, req.signal, timeoutMs) || new ProviderError(`connection failed: ${err.message}`, { code: 'provider.unreachable' });
        }
        const text = await res.text().catch(() => '');
        let j = {};
        try { j = text ? JSON.parse(text) : {}; } catch { j = { raw: text }; }
        if (!res.ok) {
            const msg = (j && ((Array.isArray(j.errors) && j.errors.join('; ')) || j.message || j.name)) || `HTTP ${res.status}: ${String(text).slice(0, 200)}`;
            const code = res.status === 401 || res.status === 403 ? 'provider.auth' : res.status === 402 ? 'provider.payment' : res.status === 429 ? 'provider.rate_limited' : 'provider.http';
            throw new ProviderError(String(msg), { status: res.status, code, body: j });
        }
        if (j.finish_reason === 'CONTENT_FILTERED') throw new ProviderError('Stability refused the picture (its content filter)', { code: 'provider.http', status: 422, body: { finish_reason: j.finish_reason } });
        const b64 = typeof j.image === 'string' && j.image.length > 64 ? j.image.replace(/\s+/g, '') : null;
        if (!b64) throw new ProviderError('Stability returned no picture', { code: 'provider.output' });
        return { images: [{ url: null, b64, format: 'png' }], model, usage: { input: 0, output: 1, cached: 0 } };
    }

    return { key: record.key, kind: 'stability', synthetic: false, image, supports: (f) => f === 'image' };
}

module.exports = { createStabilityProvider, MODELS, DEFAULT_BASE_URL };
