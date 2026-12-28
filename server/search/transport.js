'use strict';
const { guardedFetch } = require('../providers/guarded-fetch');
const { safeLookup } = require('../fetcher');
const net = require('node:net');
const egress = require('openvibe-shared/egress');

/** An error answer's own code ({ error: { code } } or { code }) when it is a bare code, else null. Never its text. */
async function errorCodeOf(r) {
    try {
        const body = typeof r.json === 'function' ? await r.json() : null;
        const code = body && typeof body === 'object' ? (body.error && typeof body.error === 'object' ? body.error.code : body.code) : null;
        return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : null;
    } catch { return null; }
}
function requestFor(hosts, fetchImpl = guardedFetch) {
    return async (input, init = {}) => {
        const url = new URL(String(input));
        if (url.protocol !== 'https:' || url.username || url.password ||
            url.port && url.port !== '443' || !hosts.includes(url.hostname))
            throw new Error('Search endpoint is not allowed');
        const r = await fetchImpl(url.href, {
            ...init, redirect: 'error', signal: AbortSignal.timeout(15000),
            headers: { accept: 'application/json', 'user-agent': 'OpenVibe.Exchange/1.0 (https://openvibe.exchange)', ...init.headers },
        });
        // Never include an upstream error or URL: some providers put keys in the query string. The status is kept
        // (upstreamStatus), and the answer's own error code when it is a bare code (upstreamCode, never its message),
        // so the provider refusing the key can be told apart: a 401 or 403, or a code such as Brave's 422
        // SUBSCRIPTION_TOKEN_INVALID.
        if (!r.ok) throw Object.assign(new Error('Search engine unavailable'), { unbilled: true, upstreamStatus: r.status, upstreamCode: await errorCodeOf(r) });
        const body = await r.json();
        if (body.error || body.code && body.code !== 200) throw new Error('Search engine refused the request');
        return body;
    };
}
const post = (body, headers = {}) => ({ method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const bearer = (key) => ({ authorization: `Bearer ${key}` });
const query = (base, params) => base + '?' + new URLSearchParams(Object.entries(params).filter(([, v]) => v != null));
/** An images 'after' date as the nearest time range an engine knows: day, week, month or year (null: older). */
const recencyOf = (after, now = Date.now()) => { const t = Date.parse(String(after || '')); if (!Number.isFinite(t)) return null; const d = (now - t) / 86400000; return d <= 1.5 ? 'day' : d <= 8 ? 'week' : d <= 32 ? 'month' : d <= 367 ? 'year' : null; };
const since = (freshness, now = Date.now()) => new Date(now - ({ day: 1, month: 30, year: 365 }[freshness] || 0) * 86400000).toISOString();
const web = (r, snippet = r.snippet, published = r.published) => ({ title: String(r.title || ''), url: r.url, snippet: String(snippet || ''), published: published == null ? null : String(published) });
// Remote readers must pass the same public-address rule before receiving a target URL.
// Direct reads also recheck at connect time in guardedFetch (including DNS rebinding).
// `lookup` replaces only the name lookup (a test's own answers, as the other egress tests here bring theirs); every
// answer is still judged by openvibe-shared/egress, so a private or internal answer is refused all the same.
function createPublicTarget({ lookup = null } = {}) {
    const look = lookup ? egress.createSafeLookup({ lookup }) : safeLookup;
    return async function publicTarget(input) {
        const url = new URL(input);
        if (url.protocol !== 'https:' || url.username || url.password || net.isIP(url.hostname.replace(/^\[|\]$/g, '')))
            throw new Error('An HTTPS URL without credentials or IP-literal host is required');
        await new Promise((resolve, reject) => look(url.hostname, { all: true }, (e) => e ? reject(e) : resolve()));
        return url.href;
    };
}
const publicTarget = createPublicTarget();
/** A picture sent inside a request (a base64 data URL, 5 MB at most): its bytes and type. */
function decodeImage(data) {
    const match = /^data:(image\/(?:png|jpe?g|gif|bmp|tiff|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(String(data));
    if (!match) throw Object.assign(new Error('Image upload must be a base64 image data URL'), { unbilled: true });
    const buffer = Buffer.from(match[2], 'base64');
    if (buffer.length < 128) throw Object.assign(new Error('Image upload is too small'), { unbilled: true });
    if (buffer.length > 5 * 1024 * 1024) throw Object.assign(new Error('Image upload is larger than 5 MB'), { unbilled: true });
    const mime = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
    return { buffer, mime, extension: mime.split('/')[1].replace('jpeg', 'jpg') };
}
module.exports = { requestFor, post, bearer, query, since, web, publicTarget, createPublicTarget, recencyOf, decodeImage };
