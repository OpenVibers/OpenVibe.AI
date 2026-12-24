'use strict';
/**
 * Cloudflare AI (server/providers/cloudflare.js): pictures from Workers AI's own models and from the third-party models
 * Cloudflare serves through AI Gateway, on one account and one API token (12-11, the owner: "implement all the image
 * models we can, and interconnected with OpenVibe.exchange"). Read on developers.cloudflare.com on 2026-12-11:
 *
 *   Workers AI (@cf/…, billed in Neurons, a free daily allowance):
 *     POST {base}/ai/run/@cf/{model}        body: the model's input ({ prompt, steps, … })
 *     → JSON { result: { image: <base64> } } (flux-1-schnell), or the picture itself (image/png, image/jpeg)
 *   Third-party models (vendor/model, billed by Cloudflare's Unified Billing, no provider key of our own):
 *     POST {base}/ai/run                    body: { model, input: { prompt, … } }
 *     → JSON with the picture as a URL or base64 (the shape varies by model; read below by what it holds)
 *
 * base is https://api.cloudflare.com/client/v4/accounts/<account id>: the account id goes in Setup (the provider's base
 * address). Authorization: Bearer <API token> with Workers AI (and AI Gateway) permissions.
 */
const { AGENT, ProviderError, postJson, deadline, describeAbort } = require('./common');
const { readCapped, LIMITS } = require('../capped-body');

const DEFAULT_BASE_URL = 'https://api.cloudflare.com/client/v4/accounts/ACCOUNT_ID';

/** How a model takes a size. Others take the prompt alone (and pick their own size). */
const SIZE_INPUT = Object.freeze({
    '@cf/black-forest-labs/flux-1-schnell': 'none',
    '@cf/bytedance/stable-diffusion-xl-lightning': 'wh',
    '@cf/leonardo/phoenix-1.0': 'wh',
    '@cf/leonardo/lucid-origin': 'wh',
    'black-forest-labs/flux-2-pro-preview': 'wh',
    'black-forest-labs/flux-3-image-klein': 'resolution',
    'klingai/kling-v4-image': 'aspect',
    'google/nano-banana': 'aspect',
    'pruna/p-image': 'aspect',
});
const ASPECT = (w, h) => {
    const r = w / h;
    return r > 1.6 ? '16:9' : r > 1.2 ? '3:2' : r < 0.625 ? '9:16' : r < 0.83 ? '2:3' : '1:1';
};

/** The input a model takes: the prompt, and its size the way it names one. */
// 12-13: Workers AI refuses a prompt over 2,048 characters ("Length of '/prompt' must be <= 2048"): The Rundown's picture
// prompts are longer, and 36 of its pictures failed in six hours. A longer prompt is cut at a word under the limit.
const PROMPT_MAX = 2048;
function fitPrompt(prompt) {
    const p = String(prompt || '');
    if (p.length <= PROMPT_MAX) return p;
    const cut = p.slice(0, PROMPT_MAX);
    const at = cut.lastIndexOf(' ');
    return (at > PROMPT_MAX - 200 ? cut.slice(0, at) : cut).trim();
}
function inputFor(model, prompt, size) {
    const input = { prompt: fitPrompt(prompt) };
    const m = /^(\d{2,5})x(\d{2,5})$/.exec(String(size || ''));
    const how = SIZE_INPUT[model] || 'none';
    if (model === '@cf/black-forest-labs/flux-1-schnell') input.steps = 4;
    if (!m) return input;
    const w = Number(m[1]), h = Number(m[2]);
    if (how === 'wh') { input.width = w; input.height = h; }
    else if (how === 'aspect') input.aspect_ratio = ASPECT(w, h);
    else if (how === 'resolution') input.resolution = Math.max(w, h) > 1536 ? '2k' : '1k';
    return input;
}

/** Every picture in an answer, by what the values are: an https address under a picture-like key, a data: URL, or
 *  base64 under image / b64_json / base64. At most four. */
function picturesIn(json) {
    const out = [];
    const seen = new Set();
    const add = (p) => { const k = p.url || p.b64; if (!seen.has(k) && out.length < 4) { seen.add(k); out.push(p); } };
    const visit = (v, key, depth) => {
        if (depth > 6 || out.length >= 4 || v == null) return;
        if (typeof v === 'string') {
            const k = String(key || '').toLowerCase();
            if (/^data:image\/[a-z0-9.+-]+;/i.test(v)) {
                const fmt = /^data:image\/([a-z0-9.+-]+);/i.exec(v)[1].replace('svg+xml', 'svg').replace('jpeg', 'jpg');
                add({ url: null, b64: v.replace(/^data:[^,]*,/, ''), format: fmt });
            } else if (/^https:\/\//i.test(v) && /(image|images|url|output|picture|sample)/.test(k)) add({ url: v, b64: null, format: null });
            else if (/^(image|b64_json|base64|b64)$/.test(k) && v.length > 64 && /^[A-Za-z0-9+/=\r\n]+$/.test(v.slice(0, 256))) add({ url: null, b64: v.replace(/\s+/g, ''), format: null });
            return;
        }
        if (Array.isArray(v)) { v.forEach((x) => visit(x, key, depth + 1)); return; }
        if (typeof v === 'object') for (const [k, x] of Object.entries(v)) visit(x, k, depth + 1);
    };
    visit(json, '', 0);
    return out;
}

function createCloudflareProvider(record, { apiKey = '', fetchImpl = globalThis.fetch } = {}) {
    const baseUrl = String(record.base_url || DEFAULT_BASE_URL).replace(/\/+$/, '');
    const headers = () => (apiKey ? { Authorization: `Bearer ${apiKey}` } : {});
    const ready = () => {
        if (/ACCOUNT_ID|\/accounts\/?$/.test(baseUrl)) throw new ProviderError('Set the Cloudflare account id in Setup: the base address is https://api.cloudflare.com/client/v4/accounts/<account id>', { code: 'provider.config' });
    };

    /** A Workers AI model's answer may be the picture itself. */
    async function runWorkersAi(model, input, req) {
        const timeoutMs = req.timeoutMs || 120000;
        let res;
        try {
            res = await fetchImpl(`${baseUrl}/ai/run/${model}`, { method: 'POST', headers: { 'User-Agent': AGENT, 'Content-Type': 'application/json', ...headers() },
                body: JSON.stringify(input), signal: deadline(req.signal, timeoutMs) });
        } catch (err) {
            throw describeAbort(err, req.signal, timeoutMs) || new ProviderError(`connection failed: ${err.message}`, { code: 'provider.unreachable' });
        }
        const type = String((res.headers && res.headers.get && res.headers.get('content-type')) || '');
        if (res.ok && /^image\//i.test(type)) {
            const bytes = await readCapped(res, LIMITS.providerImage).catch((err) => {
                throw err && err.code === 'body.too_large' ? new ProviderError(`Cloudflare answered a picture larger than ${LIMITS.providerImage} bytes`, { code: 'provider.output' }) : err;
            });
            return [{ url: null, b64: bytes.toString('base64'), format: type.replace(/^image\//i, '').replace(/;.*$/, '').replace('jpeg', 'jpg') }];
        }
        const text = await res.text().catch(() => '');
        let j = {};
        try { j = text ? JSON.parse(text) : {}; } catch { j = { raw: text }; }
        if (!res.ok || j.success === false) {
            const e = Array.isArray(j.errors) && j.errors[0];
            const msg = (e && (e.message || JSON.stringify(e))) || `HTTP ${res.status}: ${String(text).slice(0, 200)}`;
            throw new ProviderError(msg, { status: res.status, code: res.status === 401 || res.status === 403 ? 'provider.auth' : 'provider.http', body: j });
        }
        return picturesIn(j.result != null ? j.result : j);
    }

    /**
     * One picture from a prompt. req: { model, prompt, size, signal, timeoutMs }.
     * → { images: [{ url, b64, format }], model, usage: { input: 0, output: pictures, cached: 0 } }
     */
    async function image(req) {
        ready();
        const model = String(req.model || record.default_model || '@cf/black-forest-labs/flux-1-schnell');
        const prompt = String(req.prompt || '').trim();
        if (!prompt) throw new ProviderError('image needs a prompt', { code: 'provider.input' });
        const input = inputFor(model, prompt, req.size);
        let list;
        if (model.startsWith('@cf/')) list = await runWorkersAi(model, input, req);
        else {
            const j = await postJson(`${baseUrl}/ai/run`, headers(), { model, input }, { signal: req.signal, timeoutMs: req.timeoutMs || 120000, fetchImpl });
            if (j && j.success === false) {
                const e = Array.isArray(j.errors) && j.errors[0];
                throw new ProviderError((e && e.message) || 'Cloudflare refused the picture', { code: 'provider.http', body: j });
            }
            list = picturesIn(j && j.result != null ? j.result : j);
        }
        if (!list.length) throw new ProviderError('Cloudflare returned no picture', { code: 'provider.output' });
        return { images: list, model, usage: { input: 0, output: list.length, cached: 0 } };
    }

    return { key: record.key, kind: 'cloudflare', synthetic: false, image, supports: (f) => f === 'image' };
}

module.exports = { createCloudflareProvider, inputFor, picturesIn, SIZE_INPUT, DEFAULT_BASE_URL, fitPrompt };
