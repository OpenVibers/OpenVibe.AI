'use strict';
/**
 * fetch() for a base URL a person chose (their own provider key, server/credentials.js): https only, no
 * credentials in the URL, no IP-literal hosts, and the connection goes only to public unicast addresses, checked
 * at connect time (fetcher.js safeLookup), so a DNS answer cannot point it inside the network. No redirects; a
 * response is capped at 8 MB (a larger declared Content-Length is refused before its body is read). Returns a standard Response, which is all the provider adapters use.
 */
const https = require('https');
const net = require('net');
const { safeLookup } = require('../fetcher');

const MAX_BYTES = 8 * 1024 * 1024;

function refuse(message) {
    const e = new Error(message);
    e.code = 'EADDRNOTPUBLIC';
    return e;
}

/**
 * The Response for what the server sent, or a thrown error the caller rejects with. A status a Response may not carry
 * (LinkedIn answers 999), a header value the Fetch API refuses, or a body on a no-body status (205, 304) used to throw
 * inside the socket's callback, outside any promise, and that took the whole process down (AI restarted twice on
 * 11-20 at 22:47 and 22:48, from search v2 reading result pages).
 */
function responseOf(status, body, headers) {
    if (!Number.isInteger(status) || status < 200 || status > 599) throw Object.assign(new Error(`the server answered status ${status}`), { code: 'EBADSTATUS' });
    const h = new Headers();
    for (const [k, v] of Object.entries(headers || {})) {
        if (v == null) continue;
        try { h.set(k, Array.isArray(v) ? v.join(', ') : String(v)); } catch { /* a header the Fetch API refuses is left out */ }
    }
    return new Response([204, 205, 304].includes(status) ? null : body, { status, headers: h });
}

function guardedFetch(input, init = {}) {
    return new Promise((resolve, reject) => {
        let url;
        try { url = new URL(String(input)); } catch { return reject(refuse('not a valid URL')); }
        if (url.protocol !== 'https:') return reject(refuse('only https endpoints are called with a person\'s own key'));
        if (url.username || url.password) return reject(refuse('credentials in URLs are not allowed'));
        if (net.isIP(url.hostname.replace(/^\[|\]$/g, ''))) return reject(refuse('IP-literal hosts are not called'));
        // JSON strings are the common case; TinEye's reverse-image upload is the one multipart Buffer
        // (built by its adapter) and stays HTTPS + public-address checked like every other call.
        if (init.body != null && typeof init.body !== 'string' && !Buffer.isBuffer(init.body) && !(init.body instanceof Uint8Array))
            return reject(refuse('only JSON or binary bodies are sent with a person\'s own key'));
        const headers = { ...(init.headers || {}) };
        if (init.body != null) headers['Content-Length'] = Buffer.byteLength(init.body);
        const req = https.request(url, { method: init.method || 'GET', headers, lookup: safeLookup });
        const signal = init.signal;
        const onAbort = () => { req.destroy(); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); };
        if (signal) { if (signal.aborted) return onAbort(); signal.addEventListener('abort', onAbort, { once: true }); }
        req.on('error', (err) => { if (signal) signal.removeEventListener('abort', onAbort); reject(err); });
        req.on('response', (res) => {
            // A declared size past the cap is refused at the headers, before any of the body is read.
            const declared = Number(res.headers && res.headers['content-length']);
            if (Number.isFinite(declared) && declared > MAX_BYTES) {
                if (signal) signal.removeEventListener('abort', onAbort);
                res.destroy(); req.destroy();
                return reject(new Error('response too large'));
            }
            if (init.stream === true && res.statusCode >= 200 && res.statusCode < 300) {
                // A streamed answer: hand the body over as it arrives, still capped at MAX_BYTES.
                if (signal) signal.removeEventListener('abort', onAbort);
                let seen = 0;
                const body = new ReadableStream({
                    start(controller) {
                        res.on('data', (c) => { seen += c.length; if (seen > MAX_BYTES) { res.destroy(); controller.error(new Error('response too large')); } else controller.enqueue(new Uint8Array(c)); });
                        res.on('end', () => { try { controller.close(); } catch { /* already errored */ } });
                        res.on('error', (e) => { try { controller.error(e); } catch { /* already closed */ } });
                    },
                    cancel() { res.destroy(); req.destroy(); },
                });
                try { return resolve(responseOf(res.statusCode, body, res.headers)); } catch (err) { res.destroy(); return reject(err); }
            }
            const chunks = []; let bytes = 0;
            res.on('data', (c) => { bytes += c.length; if (bytes > MAX_BYTES) { res.destroy(); req.destroy(); reject(new Error('response too large')); } else chunks.push(c); });
            res.on('error', reject);
            res.on('end', () => {
                if (signal) signal.removeEventListener('abort', onAbort);
                try { resolve(responseOf(res.statusCode, Buffer.concat(chunks), res.headers)); } catch (err) { reject(err); }
            });
        });
        if (init.body != null) req.write(init.body);
        req.end();
    });
}

module.exports = { guardedFetch, responseOf, MAX_BYTES };
