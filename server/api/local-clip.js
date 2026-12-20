'use strict';

const { CAPS, namespaceAllowed } = require('../auth');
const { AiError, sendError } = require('../util');

const MODEL = 'clip-vit-b-32';
const LOCAL_MODEL = 'local/' + MODEL;
const SCOPE = 'ai.embed.clip';
const DIMENSIONS = 512;
const MAX_ITEMS = 8;
const MAX_IMAGE_BYTES = 256 * 1024; // One base64 item plus the request envelope fits Bot's 400 KiB cap.
const MAX_BASE64 = 4 * Math.ceil(MAX_IMAGE_BYTES / 3);
const MAX_PIXELS = 16_000_000;
const TIMEOUT_MS = 30000;
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const PRIVACY = Object.freeze({ label: 'private', retention: 'none', training: false, region: null, trust: 'own_deployment', known: true });

const unavailable = () => new AiError(503, 'clip.unavailable', 'The private CLIP encoder is unavailable');
const invalid = (message) => new AiError(400, 'input.invalid', message);
const tooLarge = () => new AiError(413, 'input.too_large', 'Each CLIP image is limited to 256 KiB');

function dimensionsOf(bytes) {
    if (bytes.length >= 33 && bytes.subarray(0, 8).equals(PNG)
        && bytes.readUInt32BE(8) === 13 && bytes.toString('ascii', 12, 16) === 'IHDR') {
        return { mime: 'png', width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
    }
    if (bytes.length < 12 || bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return null;
    // Scan the JPEG header, not the compressed image. The encoder does the actual decoding.
    let i = 2;
    while (i + 3 < bytes.length && bytes[i++] === 0xff) {
        while (i < bytes.length && bytes[i] === 0xff) i++;
        const marker = bytes[i++];
        if (marker === 0xda || marker === 0xd9 || i + 2 > bytes.length) break;
        const size = bytes.readUInt16BE(i);
        if (size < 2 || i + size > bytes.length) break;
        if ([0xc0, 0xc1, 0xc2].includes(marker) && size >= 8) {
            return { mime: 'jpeg', height: bytes.readUInt16BE(i + 3), width: bytes.readUInt16BE(i + 5) };
        }
        i += size;
    }
    return null;
}

function imageOf(raw) {
    if (typeof raw !== 'string') throw invalid('An image must contain inline base64 JPEG or PNG bytes');
    const prefix = /^data:image\/(jpeg|png);base64,/.exec(raw);
    const encoded = prefix ? raw.slice(prefix[0].length) : raw;
    if (encoded.length > MAX_BASE64) throw tooLarge();
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw invalid('An image must contain inline base64 JPEG or PNG bytes');
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.length > MAX_IMAGE_BYTES) throw tooLarge();
    const canonical = bytes.toString('base64');
    if (!bytes.length || (encoded !== canonical && encoded !== canonical.replace(/=+$/, ''))) throw invalid('Invalid image base64');
    const format = dimensionsOf(bytes);
    if (!format || !format.width || !format.height || (prefix && prefix[1] !== format.mime)) throw invalid('The image format does not match JPEG or PNG data');
    if (format.width * format.height > MAX_PIXELS) throw invalid('A CLIP image may contain at most 16 megapixels');
    return { image: canonical };
}

function itemsOf(body) {
    if (body.model !== LOCAL_MODEL || Object.keys(body).some(key => !['model', 'input', 'encoding_format'].includes(key))
        || (body.encoding_format !== undefined && body.encoding_format !== 'float')) {
        throw invalid('Private CLIP requires the exact model with no routing, retention or fallback overrides');
    }
    const items = Array.isArray(body.input) ? body.input : [body.input];
    if (!items.length || items.length > MAX_ITEMS) throw invalid('Private CLIP accepts one to eight items');
    return items.map((item) => {
        if (item && typeof item === 'object' && !Array.isArray(item) && Object.keys(item).length === 1 && Object.hasOwn(item, 'image')) return imageOf(item.image);
        const text = typeof item === 'string' ? item
            : item && typeof item === 'object' && !Array.isArray(item) && Object.keys(item).length === 1 && Object.hasOwn(item, 'text') ? item.text : null;
        if (typeof text !== 'string' || !text.trim() || text.length > 2000) throw invalid('An input is 1 to 2000 characters of text or an inline image');
        return { text };
    });
}

const reserved = (model) => typeof model === 'string' && /^local\/clip-vit-b-32(?:[:@]|$)/i.test(model.trim());
const isPrivateClipRequest = (body) => reserved(body?.model) || (Array.isArray(body?.models) && body.models.some(reserved));
const configured = (config, machines) => {
    const c = config.localClip || {};
    if (!(machines?.enabled && c.model === MODEL && /^dev_[0-9A-HJKMNP-TV-Z]{26}$/.test(c.machine)
        && /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(c.machineSubject))) return false;
    try {
        const u = new URL(config.bot.url);
        return ['http:', 'https:'].includes(u.protocol) && ['127.0.0.1', '[::1]'].includes(u.hostname)
            && !u.username && !u.password && !u.search && !u.hash && u.pathname === '/';
    } catch { return false; }
};

/** Separate from runs, presets, Exchange key admission, caching, usage payloads and fallback routing. */
function mountLocalClip(app, { auth, config, registry, quotas, machines, log }) {
    const authenticate = auth.requireCap(CAPS.runCreate);
    let busy = false;
    app.post('/v1/embeddings', (req, res, next) => {
        if (!isPrivateClipRequest(req.body)) return next('route');
        return authenticate(req, res, next);
    }, async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const p = req.principal;
        try {
            if (p?.sub !== 'svc:vision' || p.claims?.actor_type !== 'service' || !namespaceAllowed(p, SCOPE)) {
                throw new AiError(403, 'capability.namespace_denied', 'A Vision service token with ai.embed.clip is required');
            }
            if (req.get('idempotency-key')) throw invalid('Private CLIP does not retain request results for replay');
            const items = itemsOf(req.body);
            if (!configured(config, machines)) throw unavailable();
            if (busy) throw new AiError(429, 'clip.busy', 'The private CLIP encoder is busy', { retry_after_seconds: 1 });
            busy = true;
            const controller = new AbortController();
            const disconnected = () => { if (!res.writableEnded) controller.abort(); };
            res.on('close', disconnected);
            try {
                const [provider, model] = await Promise.all([registry.getProvider('clip'), registry.getModel('clip', MODEL)]);
                if (provider?.status !== 'active' || provider.kind !== 'machine-embed' || model?.status !== 'active') throw unavailable();
                // Count requests for quotas; no run, image, text, vector, input hash or replay entry is written.
                await quotas.reserve({ requesterType: 'service', requesterId: 'vision', workflowKey: SCOPE });
                const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(TIMEOUT_MS)]);
                const data = [];
                for (const [index, item] of items.entries()) {
                    if (signal.aborted) throw unavailable();
                    let out;
                    try {
                        out = await machines.embed({ machine: config.localClip.machine, subject: config.localClip.machineSubject,
                            model: LOCAL_MODEL, input: [item], signal, timeoutMs: TIMEOUT_MS, privatePayload: true });
                    } catch { throw unavailable(); } // an upstream exception may echo input; never log or return it
                    const vector = out?.vectors?.[0];
                    if (out?.model !== LOCAL_MODEL || out.vectors?.length !== 1 || !Array.isArray(vector)
                        || vector.length !== DIMENSIONS || !vector.every(Number.isFinite) || !vector.some((x) => x !== 0)
                        || !Number.isFinite(Math.hypot(...vector))) throw unavailable();
                    data.push({ object: 'embedding', index, embedding: vector });
                }
                if (!signal.aborted) return res.json({ object: 'list', model: LOCAL_MODEL, data,
                    usage: { prompt_tokens: 0, total_tokens: 0 },
                    x_openvibe: { provider: 'local', cost_usd: 0, privacy: PRIVACY } });
                if (!controller.signal.aborted) throw unavailable();
            } finally {
                res.off('close', disconnected);
                busy = false;
            }
        } catch (err) {
            if (!(err instanceof AiError)) err = unavailable();
            if (!res.destroyed) sendError(res, err, req.ov, log);
        }
    });
}

module.exports = { mountLocalClip, LOCAL_MODEL, isPrivateClipRequest };
