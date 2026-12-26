'use strict';
/**
 * Replicate (server/providers/replicate.js): pictures from Replicate's official models (FLUX, Recraft, Ideogram …) on one
 * API token (12-11, the owner: "implement all the image models we can, and interconnected with OpenVibe.exchange").
 * Read on replicate.com/docs/reference/http and replicate.com/pricing on 2026-12-11:
 *
 *   POST {base}/models/{owner}/{name}/predictions   body { input: { prompt, aspect_ratio, … } }
 *        Prefer: wait=60                            waits up to 60 s for the model; past that the prediction comes back
 *                                                    "starting"/"processing" and is read again at urls.get
 *   → { id, status: starting|processing|succeeded|failed|canceled, output, error, urls: { get } }
 *   output: the model's files as https addresses on replicate.delivery, which want the same Authorization header; the
 *   pictures are fetched here and handed on as base64, so no reader ever needs our token.
 *
 * base is https://api.replicate.com/v1; Authorization: Bearer <API token>.
 */
const { AGENT, ProviderError, deadline, describeAbort } = require('./common');
const { readCapped, LIMITS } = require('../capped-body');

const DEFAULT_BASE_URL = 'https://api.replicate.com/v1';
const MODEL_RE = /^[a-z0-9][a-z0-9_.-]{0,63}\/[a-z0-9][a-z0-9_.-]{0,99}$/;
const RATIOS = ['1:1', '16:9', '9:16', '3:2', '2:3', '4:3', '3:4'];

/** The closest of the common aspect ratios to WxH. */
function aspectOf(size) {
    const m = /^(\d{2,5})x(\d{2,5})$/.exec(String(size || ''));
    if (!m) return null;
    const r = Number(m[1]) / Number(m[2]);
    let best = '1:1', diff = Infinity;
    for (const a of RATIOS) {
        const [w, h] = a.split(':').map(Number);
        const d = Math.abs(Math.log(r / (w / h)));
        if (d < diff) { diff = d; best = a; }
    }
    return best;
}

/** The input a model takes: the prompt, and its shape as an aspect ratio when a size was asked. */
function inputFor(model, prompt, size) {
    const input = { prompt };
    const ar = aspectOf(size);
    if (ar) input.aspect_ratio = ar;
    return input;
}

/** Every file address in an output (a string, a list, or an object of them), at most four. */
function filesIn(output) {
    const out = [];
    const visit = (v, depth) => {
        if (depth > 4 || out.length >= 4 || v == null) return;
        if (typeof v === 'string') { if (/^https:\/\//i.test(v) && !out.includes(v)) out.push(v); return; }
        if (Array.isArray(v)) { v.forEach((x) => visit(x, depth + 1)); return; }
        if (typeof v === 'object') Object.values(v).forEach((x) => visit(x, depth + 1));
    };
    visit(output, 0);
    return out;
}

function createReplicateProvider(record, { apiKey = '', fetchImpl = globalThis.fetch, pollMs = 1500 } = {}) {
    const baseUrl = String(record.base_url || DEFAULT_BASE_URL).replace(/\/+$/, '');
    const auth = () => (apiKey ? { Authorization: `Bearer ${apiKey}` } : {});

    async function call(url, init, req, timeoutMs) {
        let res;
        try {
            res = await fetchImpl(url, { ...init, headers: { 'User-Agent': AGENT, ...auth(), ...(init.headers || {}) }, signal: deadline(req.signal, timeoutMs) });
        } catch (err) {
            throw describeAbort(err, req.signal, timeoutMs) || new ProviderError(`connection failed: ${err.message}`, { code: 'provider.unreachable' });
        }
        return res;
    }
    async function json(res) {
        const text = await res.text().catch(() => '');
        let j = {};
        try { j = text ? JSON.parse(text) : {}; } catch { j = { raw: text }; }
        if (!res.ok) {
            const msg = (j && (j.detail || j.title || j.error)) || `HTTP ${res.status}: ${String(text).slice(0, 200)}`;
            throw new ProviderError(String(msg), { status: res.status, code: res.status === 401 || res.status === 403 ? 'provider.auth' : res.status === 402 ? 'provider.payment' : 'provider.http', body: j });
        }
        return j;
    }

    /**
     * One picture from a prompt. req: { model, prompt, size, signal, timeoutMs }.
     * → { images: [{ url: null, b64, format }], model, usage: { input: 0, output: pictures, cached: 0 } }
     */
    async function image(req) {
        const model = String(req.model || record.default_model || 'black-forest-labs/flux-schnell');
        if (!MODEL_RE.test(model)) throw new ProviderError(`not a Replicate model: ${model}`, { code: 'provider.input' });
        const prompt = String(req.prompt || '').trim();
        if (!prompt) throw new ProviderError('image needs a prompt', { code: 'provider.input' });
        const timeoutMs = req.timeoutMs || 120000;
        const until = Date.now() + timeoutMs;
        let p = await json(await call(`${baseUrl}/models/${model}/predictions`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Prefer: 'wait=60' }, body: JSON.stringify({ input: inputFor(model, prompt, req.size) }),
        }, req, timeoutMs));
        // Past the wait: read it again at its own address until it ends or our time does.
        const getUrl = p && p.urls && /^https:\/\//.test(String(p.urls.get || '')) ? String(p.urls.get) : (p && p.id ? `${baseUrl}/predictions/${encodeURIComponent(p.id)}` : null);
        while (p && (p.status === 'starting' || p.status === 'processing')) {
            if (!getUrl || Date.now() + pollMs > until) throw new ProviderError('Replicate did not finish the picture in time', { code: 'provider.timeout' });
            await new Promise((r) => setTimeout(r, pollMs));
            p = await json(await call(getUrl, { method: 'GET' }, req, Math.max(1000, until - Date.now())));
        }
        if (!p || p.status !== 'succeeded') {
            throw new ProviderError(String((p && p.error) || `Replicate ended the picture ${p && p.status ? p.status : 'without an answer'}`), { code: 'provider.http', body: p });
        }
        const files = filesIn(p.output);
        if (!files.length) throw new ProviderError('Replicate returned no picture', { code: 'provider.output' });
        const images = [];
        for (const url of files) {
            const res = await call(url, { method: 'GET' }, req, Math.max(1000, until - Date.now()));
            if (!res.ok) throw new ProviderError(`Replicate's picture could not be read: HTTP ${res.status}`, { status: res.status, code: 'provider.output' });
            const type = String((res.headers && res.headers.get && res.headers.get('content-type')) || '');
            const fromName = (/\.([a-z0-9]{3,4})(?:\?|$)/i.exec(url) || [])[1] || 'png';
            const format = (/^image\/([a-z0-9.+-]+)/i.exec(type) || [null, fromName])[1].toLowerCase().replace('jpeg', 'jpg').replace('svg+xml', 'svg');
            const bytes = await readCapped(res, LIMITS.providerImage).catch((err) => {
                throw err && err.code === 'body.too_large' ? new ProviderError(`Replicate's picture is larger than ${LIMITS.providerImage} bytes`, { code: 'provider.output' }) : err;
            });
            images.push({ url: null, b64: bytes.toString('base64'), format });
        }
        return { images, model, usage: { input: 0, output: images.length, cached: 0 } };
    }

    return { key: record.key, kind: 'replicate', synthetic: false, image, supports: (f) => f === 'image' };
}

module.exports = { createReplicateProvider, inputFor, aspectOf, filesIn, DEFAULT_BASE_URL };
