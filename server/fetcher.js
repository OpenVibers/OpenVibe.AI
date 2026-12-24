'use strict';
/**
 * Media and image inputs, fetched SSRF-safely.
 *
 * Workflows take media by URL or MediaRef, and the service fetches ONLY from allow-listed OpenVibe
 * hosts. The rules, all enforced here:
 *   - https only, to a hostname on the allow-list (exact, or '*.suffix'); the one exception is the
 *     operator-configured Media internal base (OV_MEDIA_INTERNAL_URL), matched by exact origin
 *   - the address actually connected to must be public unicast: the DNS answer is checked inside
 *     the connection's own lookup (no second resolution, so no DNS rebinding), using the platform's
 *     rule (openvibe-shared/egress), which also catches the IPv6 spellings of an internal address
 *     (v4-mapped and v4-compatible, NAT64, 6to4, Teredo)
 *   - redirects are followed by hand (max 3) and every hop is judged by the same rules; the internal
 *     Media origin is reachable by redirect only from the internal origin itself, never from a
 *     public hop (an allow-listed host that redirects must not reach the loopback Media service)
 *   - a byte cap, a timeout and cancellation on every transfer
 * data: URLs (images a caller sends inline) are decoded locally with a size cap — never fetched.
 * A MediaRef (a Media object id, med_…) resolves to that object's public bytes URL, <Media>/o/<id>:
 * Media serves a public, ready object there (redirecting to its storage copy) and answers 404 for a
 * private one, so a MediaRef never reaches more than its URL would. The `legacy:<svc>:<kind>:<id>`
 * form is refused since 2026-10-11 (compatibility register C-24: no run ever sent one).
 */
const dns = require('dns');
const net = require('net');
const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const egress = require('openvibe-shared/egress');
const { AiError } = require('./util');

/** A Media object id (contracts media/media-ref.v1: med_ + a ULID). */
const MEDIA_OBJECT_ID = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;

/**
 * The platform's address rule, openvibe-shared/egress, so this copy cannot drift again: it refuses the IPv6
 * spellings of a private IPv4 (v4-mapped and v4-compatible, NAT64, 6to4, Teredo) as well as loopback, RFC 1918,
 * link-local, CGNAT, documentation, benchmarking, multicast and reserved ranges.
 */
const { isPublicAddress } = egress;

/** dns.lookup replacement used at connect time: fails when any answer is not public unicast. */
function safeLookup(hostname, options, cb) {
    if (typeof options === 'function') { cb = options; options = {}; }
    const host = egress.normalizeHost(hostname);
    dns.lookup(host, { ...options, all: true }, (err, addrs) => {
        if (err) return cb(err);
        const list = Array.isArray(addrs) ? addrs : [{ address: addrs, family: options.family || 4 }];
        const bad = list.find(a => !isPublicAddress(a.address));
        if (bad || !list.length) {
            const e = new Error(`refused: ${host} resolves to a non-public address`);
            e.code = 'EADDRNOTPUBLIC';
            return cb(e);
        }
        if (options.all) return cb(null, list);
        return cb(null, list[0].address, list[0].family);
    });
}

function hostAllowed(hostname, allowHosts) {
    const h = String(hostname || '').toLowerCase().replace(/\.$/, '');
    return allowHosts.some((pat) => {
        const p = String(pat).toLowerCase();
        if (p.startsWith('*.')) return h.endsWith(p.slice(1)) && h.length > p.length - 1;
        return h === p;
    });
}

/** `transport` replaces the single-hop HTTP request (tests script redirect chains with it). */
function createFetcher(config, { transport = null } = {}) {
    const m = config.media;
    const internalOrigin = m.internalUrl ? new URL(m.internalUrl).origin : null;
    // Picture sources (Commons, Openverse) and image providers are separate, narrow lists: a caller's
    // media URL never gets them, only the image task's own fetchPicture does.
    const pictureHosts = [
        ...((config.pictures && config.pictures.sourceHosts) || []),
        ...((config.pictures && config.pictures.providerHosts) || []),
    ];

    /** Judge one URL. Returns { url, internal } or throws AiError 422 fetch.refused. */
    function judge(raw, hosts = m.allowHosts) {
        let u;
        try { u = new URL(String(raw)); } catch { throw new AiError(422, 'fetch.refused', 'not a valid URL'); }
        if (u.username || u.password) throw new AiError(422, 'fetch.refused', 'credentials in URLs are not allowed');
        if (internalOrigin && u.origin === internalOrigin) return { url: u, internal: true };
        if (u.protocol !== 'https:') throw new AiError(422, 'fetch.refused', `only https URLs on allow-listed OpenVibe hosts are fetched (got ${u.protocol})`);
        if (net.isIP(u.hostname.replace(/^\[|\]$/g, ''))) throw new AiError(422, 'fetch.refused', 'IP-literal hosts are not fetched');
        if (!hostAllowed(u.hostname, hosts)) throw new AiError(422, 'fetch.refused', `host ${u.hostname} is not on the allow-list`);
        return { url: u, internal: false };
    }

    /** Judge a redirect from `from`: the same rules, and a public hop may not lead to the internal origin. */
    /** Media's own hosts: the internal origin, or its public URL's host. */
    const mediaPublicHost = (() => { try { return new URL(m.publicUrl).hostname.toLowerCase(); } catch { return null; } })();
    const fromMedia = (t) => t.internal || (mediaPublicHost && t.url.hostname.toLowerCase() === mediaPublicHost);

    function follow(from, location, hosts = m.allowHosts) {
        let next;
        try {
            next = judge(location, hosts);
        } catch (err) {
            // Media hands an offloaded recording to object storage with a 302 to a presigned URL: that storage (and
            // only it) is followed, only from Media, over https, never to an IP literal; connect-time checks still apply.
            let u = null;
            try { u = new URL(String(location)); } catch { /* not a URL */ }
            const storage = u && fromMedia(from) && u.protocol === 'https:' && !u.username && !u.password
                && !net.isIP(u.hostname.replace(/^\[|\]$/g, '')) && hostAllowed(u.hostname, m.storageHosts || []);
            if (!storage) throw err;
            return { url: u, internal: false };
        }
        if (next.internal && !from.internal) throw new AiError(422, 'fetch.refused', 'a redirect from a public host may not reach the internal Media origin');
        return next;
    }

    function once(target, { signal, maxBytes, timeoutMs, toFile }) {
        return new Promise((resolve, reject) => {
            const { url, internal } = target;
            const mod = url.protocol === 'https:' ? https : http;
            const req = mod.request(url, {
                method: 'GET',
                headers: { 'User-Agent': 'OpenVibe.AI/0.1 (+https://ai.openvibe.services)', Accept: '*/*' },
                // Internal Media is operator-configured (usually loopback); everything else must be public.
                lookup: internal ? undefined : safeLookup,
                timeout: timeoutMs,
            });
            let out = null;
            let settled = false;
            const onAbort = () => fail(new AiError(409, 'run.cancelled', 'cancelled'));
            const timer = setTimeout(() => fail(new AiError(502, 'source.unavailable', `fetch timed out after ${timeoutMs}ms`)), timeoutMs);
            const done = (fn) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                signal?.removeEventListener('abort', onAbort);
                fn();
            };
            const fail = (err) => done(() => {
                // Destroy is asynchronous: even a writer that has not opened yet can
                // create the path. Reject after it has closed so the caller can unlink it.
                if (out && !out.closed) {
                    out.once('close', () => reject(err));
                    out.destroy();
                } else {
                    reject(err);
                }
                req.destroy();
            });
            req.on('timeout', () => fail(new AiError(502, 'source.unavailable', 'fetch timed out')));
            req.on('error', (err) => fail(err.code === 'EADDRNOTPUBLIC'
                ? new AiError(422, 'fetch.refused', err.message)
                : new AiError(502, 'source.unavailable', `fetch failed: ${err.message}`)));
            req.on('response', (res) => {
                if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                    res.resume();
                    return done(() => resolve({ redirect: new URL(res.headers.location, url).toString() }));
                }
                if (res.statusCode !== 200) {
                    res.resume();
                    const err = new AiError(502, 'source.unavailable', `source answered HTTP ${res.statusCode}`);
                    err.upstreamStatus = res.statusCode;   // a caller can tell "gone" from "down" (file-inputs does)
                    return done(() => reject(err));
                }
                const tooLarge = (observedBytes) => Object.assign(
                    new AiError(413, 'source.too_large', `source is larger than ${maxBytes} bytes`),
                    { observedBytes },
                );
                const declared = Number(res.headers['content-length']);
                if (Number.isFinite(declared) && declared > maxBytes) { res.resume(); return done(() => reject(tooLarge(declared))); }
                let bytes = 0;
                const chunks = [];
                out = toFile ? fs.createWriteStream(toFile) : null;
                out?.on('error', (err) => fail(err.code === 'ENOSPC' || err.code === 'EDQUOT'
                    ? new AiError(503, 'media.no_space', 'not enough free disk to download media right now')
                    : new AiError(503, 'media.write_failed', 'could not write downloaded media')));
                out?.on('drain', () => { if (!settled) res.resume(); });
                res.on('data', (c) => {
                    if (settled) return;
                    bytes += c.length;
                    if (bytes > maxBytes) return fail(tooLarge(bytes));
                    if (out) {
                        if (!out.write(c)) res.pause();
                    } else {
                        chunks.push(c);
                    }
                });
                res.on('error', (err) => fail(new AiError(502, 'source.unavailable', err.message)));
                res.on('end', () => {
                    if (settled) return;
                    const finish = () => done(() => resolve({ contentType: String(res.headers['content-type'] || ''), bytes, buffer: out ? null : Buffer.concat(chunks), file: toFile || null }));
                    if (out) {
                        out.once('close', finish);
                        out.end();
                    } else {
                        finish();
                    }
                });
            });
            if (signal) {
                if (signal.aborted) return onAbort();
                signal.addEventListener('abort', onAbort, { once: true });
            }
            req.end();
        });
    }

    async function fetchUrl(raw, { signal, maxBytes = m.maxBytes, timeoutMs = m.timeoutMs, toFile = null, hosts = m.allowHosts } = {}) {
        let target = judge(raw, hosts);
        for (let hop = 0; hop < 4; hop++) {
            const r = await (transport || once)(target, { signal, maxBytes, timeoutMs, toFile });
            if (!r.redirect) return { ...r, url: target.url.toString() };
            if (hop === 3) throw new AiError(502, 'source.unavailable', 'too many redirects');
            target = follow(target, r.redirect, hosts);
        }
        throw new AiError(502, 'source.unavailable', 'too many redirects');
    }

    /** A licensed picture (Commons/Openverse) or an image provider's own URL, fetched under the picture host lists. */
    async function fetchPicture(raw, { signal, maxBytes = m.maxImageBytes, timeoutMs = 30000 } = {}) {
        const r = await fetchUrl(raw, { signal, maxBytes, timeoutMs, hosts: [...m.allowHosts, ...pictureHosts] });
        const type = String(r.contentType || '').split(';')[0].trim().toLowerCase();
        if (!/^image\//.test(type)) throw new AiError(422, 'source.invalid', `expected an image, got ${type || 'unknown type'}`);
        return { bytes: r.buffer, mime: type, url: r.url };
    }

    /**
     * One upstream response for a media reader (server/media-proxy.js): the same URL rules as fetchUrl, redirects
     * judged and followed here (the reader never sees them), a Range header passed through, the body left as a stream.
     * → { res, url } (an http.IncomingMessage with status 200/206/416, and the URL it came from after redirects), or
     * throws AiError.
     */
    async function openStream(raw, { method = 'GET', range = null, signal, timeoutMs = m.timeoutMs } = {}) {
        let target = judge(raw);
        for (let hop = 0; hop < 4; hop++) {
            const res = await new Promise((resolve, reject) => {
                const { url, internal } = target;
                const mod = url.protocol === 'https:' ? https : http;
                const req = mod.request(url, {
                    method: method === 'HEAD' ? 'HEAD' : 'GET',
                    headers: { 'User-Agent': 'OpenVibe.AI/0.1 (+https://ai.openvibe.services)', Accept: '*/*', ...(range ? { Range: range } : {}) },
                    lookup: internal ? undefined : safeLookup,
                    timeout: timeoutMs,
                });
                const onAbort = () => { req.destroy(); reject(new AiError(409, 'run.cancelled', 'cancelled')); };
                if (signal) { if (signal.aborted) return onAbort(); signal.addEventListener('abort', onAbort, { once: true }); }
                req.on('timeout', () => { req.destroy(); reject(new AiError(502, 'source.unavailable', 'fetch timed out')); });
                req.on('error', (err) => reject(err.code === 'EADDRNOTPUBLIC' ? new AiError(422, 'fetch.refused', err.message) : new AiError(502, 'source.unavailable', `fetch failed: ${err.message}`)));
                req.on('response', (r) => { if (signal) signal.removeEventListener('abort', onAbort); resolve(r); });
                req.end();
            });
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                res.resume();
                if (hop === 3) throw new AiError(502, 'source.unavailable', 'too many redirects');
                target = follow(target, new URL(res.headers.location, target.url).toString());
                continue;
            }
            if (![200, 206, 416].includes(res.statusCode)) {
                res.resume();
                const err = new AiError(502, 'source.unavailable', `source answered HTTP ${res.statusCode}`);
                err.upstreamStatus = res.statusCode;   // the loopback reader passes a 4xx on, so ffmpeg reads "gone", not "down"
                throw err;
            }
            return { res, url: target.url.toString() };   // url: where the bytes came from, after redirects
        }
        throw new AiError(502, 'source.unavailable', 'too many redirects');
    }

    /** A media input's URL (media_url, or a MediaRef). */
    function mediaUrlOf(input) {
        const url = input.media_url || (input.media ? mediaRefUrl(input.media) : null);
        if (!url) throw new AiError(422, 'input.invalid', 'media needs media_url or media (MediaRef)');
        judge(url);
        return url;
    }

    /** A MediaRef -> the public bytes URL of that Media object. */
    function mediaRefUrl(ref) {
        const id = String((ref && ref.media_id) || '');
        if (!MEDIA_OBJECT_ID.test(id)) throw new AiError(422, 'media.unresolvable', `media ${id || '(none)'} is not a Media object id (med_…)`);
        return `${m.publicUrl}/o/${id}`;
    }

    /** Image input { url } | { data_url } | { media: MediaRef } -> { mediaType, base64 }. */
    async function loadImage(input, { signal } = {}) {
        if (!input) return null;
        let buf; let type = '';
        if (input.data_url) {
            const mm = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(String(input.data_url));
            if (!mm) throw new AiError(422, 'input.invalid', 'image.data_url must be a base64 data:image/* URL');
            buf = Buffer.from(mm[2], 'base64');
            type = mm[1];
            if (buf.length > m.maxImageBytes) throw new AiError(413, 'source.too_large', 'inline image too large');
        } else {
            const url = input.url || (input.media ? mediaRefUrl(input.media) : null);
            if (!url) throw new AiError(422, 'input.invalid', 'image needs url, data_url or media');
            const r = await fetchUrl(url, { signal, maxBytes: m.maxImageBytes, timeoutMs: Math.min(m.timeoutMs, 30000) });
            buf = r.buffer;
            type = r.contentType.split(';')[0].trim();
            if (!/^image\//i.test(type)) throw new AiError(422, 'source.invalid', `expected an image, got ${type || 'unknown type'}`);
        }
        return await downscale(buf, type, input.max_width || 1024);
    }

    /** Media input -> a temp file path (caller deletes it). */
    async function loadMediaToFile(input, { signal, maxBytes, timeoutMs, dir } = {}) {
        const url = input.media_url || (input.media ? mediaRefUrl(input.media) : null);
        if (!url) throw new AiError(422, 'input.invalid', 'media needs media_url or media (MediaRef)');
        const file = path.join(dir || os.tmpdir(), `openvibe-ai-media-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
        try {
            await fetchUrl(url, { signal, toFile: file, ...(maxBytes ? { maxBytes } : {}), ...(timeoutMs ? { timeoutMs } : {}) });
        } catch (e) {
            try { fs.unlinkSync(file); } catch { /* */ }
            throw e;
        }
        return { file, url };
    }

    return { judge, follow, fetchUrl, fetchPicture, openStream, mediaUrlOf, mediaRefUrl, loadImage, loadMediaToFile, hostAllowed: (h) => hostAllowed(h, m.allowHosts) };
}

/** Any image -> downscaled JPEG (sharp, optional). Falls back to the original bytes. */
async function downscale(buf, type, maxWidth) {
    try {
        const sharp = require('sharp');
        const out = await sharp(buf, { failOn: 'none', animated: false }).rotate()
            .resize({ width: maxWidth, height: maxWidth, fit: 'inside', withoutEnlargement: true })
            .jpeg({ quality: 78 }).toBuffer();
        return { mediaType: 'image/jpeg', base64: out.toString('base64') };
    } catch {
        return { mediaType: type || 'image/jpeg', base64: buf.toString('base64') };
    }
}

module.exports = { createFetcher, isPublicAddress, safeLookup, hostAllowed, downscale };
