'use strict';
/**
 * Pictures into OpenVibe.Media (media.object.upload, the AI tenant): init, bytes, complete (the v2
 * object API). Every picture the image task returns is a Media reference (`med_…`), never inline
 * bytes in the run's output: the editor attaches the id, and Media owns the bytes, its visibility
 * and its licence metadata.
 *
 * A picture is uploaded for the person the run acts for (`X-OV-Subject`) when there is one; a
 * service-only find (a guest, when the owner allows it) belongs to the AI tenant. Off unless
 * OV_MEDIA_INTERNAL_URL and the service secret are both configured.
 */
const crypto = require('crypto');
const { createServiceTokenClient } = require('openvibe-sdk/auth');
const { readCapped } = require('./capped-body');

const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;

function createMediaStore({ config, env = process.env, fetchImpl = globalThis.fetch, tokens = null, log = console } = {}) {
    const media = (config && config.media) || {};
    const baseUrl = String(media.internalUrl || '').replace(/\/+$/, '');
    const app = media.app || 'ai';
    let client = tokens;
    const tokenClient = () => {
        if (client) return client;
        const secret = env.OV_OAUTH_CLIENT_SECRET;
        if (!baseUrl || !secret) return null;
        client = createServiceTokenClient({
            tokenUrl: `${String(config.networkInternalUrl).replace(/\/+$/, '')}/oauth/token`,
            clientId: env.OV_OAUTH_CLIENT_ID || 'ai', clientSecret: secret,
            // Upload for a picture or a deep dive's screenshot; read for the signed URL a private object needs.
            audience: 'openvibe.media', scope: 'media.object.upload media.object.read', fetch: fetchImpl,
        });
        return client;
    };
    const configured = () => Boolean(baseUrl && (client || env.OV_OAUTH_CLIENT_SECRET || tokens));

    /** The object's public bytes URL, what a figure block and an editor preview use. */
    function publicUrl(mediaId) {
        return mediaId ? `${String(media.publicUrl || 'https://openvibe.media').replace(/\/+$/, '')}/o/${encodeURIComponent(mediaId)}` : null;
    }

    async function call(url, init, timeoutMs = 30000) {
        let res;
        try {
            res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
        } catch (err) {
            throw Object.assign(new Error(`Media did not answer: ${err && err.name === 'TimeoutError' ? 'timeout' : err && err.message}`), { status: 503, code: 'media.unavailable' });
        }
        const body = await res.json().catch(() => null);
        if (res.status < 200 || res.status > 299) {
            throw Object.assign(new Error(`Media answered ${res.status}${body && (body.code || body.title) ? ` (${body.code || body.title})` : ''}`), {
                status: res.status === 413 || res.status === 415 || res.status === 422 ? 422 : 503, code: 'media.upload_refused',
            });
        }
        return body || {};
    }

    /**
     * A picture into Media for the person the run acts for. `app` is the tenant the calling product keeps its
     * pictures in (blog, wiki, or AI's own ai); absent, the AI tenant. → { media_id, url, width, height, mime }.
     * metadata keeps where it came from (source_url, license, author) or what made it (model, ai).
     */
    async function put({ bytes, mime, filename = 'picture', owner = null, app: tenant = null, metadata = {}, visibility = 'public', timeoutMs = 30000 } = {}) {
        if (!configured()) throw Object.assign(new Error('OpenVibe.Media is not configured (OV_MEDIA_INTERNAL_URL and the AI service secret are needed)'), { status: 503, code: 'media.unavailable' });
        if (!Buffer.isBuffer(bytes) || !bytes.length) throw Object.assign(new Error('the picture has no bytes'), { status: 422, code: 'media.empty' });
        const target = tenant && /^[a-z][a-z0-9-]{1,31}$/.test(String(tenant)) ? String(tenant) : app;
        const base = `${baseUrl}/api/v2/${encodeURIComponent(target)}/objects`;
        const auth = await tokenClient().authHeaders();
        const subject = owner && SUBJECT_RE.test(owner) ? { 'X-OV-Subject': owner } : {};
        const init = await call(base, {
            method: 'POST', headers: { ...auth, ...subject, 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({
                kind: 'asset', visibility, mime_type: mime, size_bytes: bytes.length,
                filename: String(filename || 'picture').slice(0, 120), content_hash: crypto.createHash('sha256').update(bytes).digest('hex'),
                metadata,
            }),
        }, timeoutMs);
        const id = init.id || (init.object && init.object.id);
        const up = init.upload || {};
        if (!id || !up.url) throw Object.assign(new Error('Media did not give an upload address'), { status: 503, code: 'media.upload_refused' });
        // The upload and complete addresses may name Media's public origin; AI reaches it on the internal one.
        const internal = (u) => {
            const x = new URL(u, baseUrl);
            return `${baseUrl}${x.pathname}${x.search}`;
        };
        await call(internal(up.url), { method: 'PUT', headers: { ...auth, ...subject, 'Content-Type': mime, ...(up.token ? { 'X-Upload-Token': up.token } : {}) }, body: bytes }, timeoutMs);
        const done = await call(internal(up.complete_url || `${base}/${encodeURIComponent(id)}/complete`), {
            method: 'POST', headers: { ...auth, ...subject, 'Content-Type': 'application/json', Accept: 'application/json', ...(up.token ? { 'X-Upload-Token': up.token } : {}) }, body: '{}',
        }, timeoutMs);
        const object = done.object || done;
        return {
            media_id: id, url: publicUrl(id),
            width: Number.isInteger(object.width) ? object.width : null, height: Number.isInteger(object.height) ? object.height : null,
            mime: object.mime_type || mime || null,
        };
    }

    /**
     * Current Media object-access decision for one object as this requester (the run's person when known, else nobody).
     * The generic verified object-access contract (POST /api/v1/objects/access) answers whether that viewer may read
     * the object under its current sharing policy and returns the object's authorized source namespace/app; the AI
     * service token alone is only the caller identity (explicitly delegated via X-OV-Viewer-Subject), never proof of
     * the person's access. Generic media reads (screenshots, frames, deep dives, transcription) share this contract.
     */
    async function accessDecision(mediaId, { owner = null } = {}) {
        if (!configured()) throw Object.assign(new Error('OpenVibe.Media is not configured'), { status: 503, code: 'media.unavailable' });
        if (!/^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(mediaId || ''))) throw Object.assign(new Error('not a Media object id'), { status: 422, code: 'media.invalid' });
        const auth = await tokenClient().authHeaders();
        const viewer = owner && SUBJECT_RE.test(owner) ? { 'X-OV-Viewer-Subject': owner } : {};
        let res;
        try {
            res = await fetchImpl(`${baseUrl}/api/v1/objects/access`, {
                method: 'POST', headers: { ...auth, ...viewer, 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify({ objects: [{ object_id: String(mediaId) }] }), signal: AbortSignal.timeout(30000),
            });
        } catch (err) {
            throw Object.assign(new Error(`Media did not answer: ${err && err.name === 'TimeoutError' ? 'timeout' : err && err.message}`), { status: 503, code: 'media.unavailable' });
        }
        const body = await res.json().catch(() => null);
        if (!res.ok) {
            if ([400, 401, 403, 404].includes(res.status)) {
                throw Object.assign(new Error('OpenVibe.Media does not have that object, or the requester may not read it'), { status: 404, code: 'media.not_readable' });
            }
            throw Object.assign(new Error(`Media access check answered ${res.status}`), { status: 503, code: 'media.unavailable' });
        }
        const row = body && Array.isArray(body.results) ? body.results[0] : null;
        if (!row || row.allowed !== true || row.object_id !== String(mediaId)) return null;
        return row;
    }
    async function access(mediaId, { owner = null } = {}) {
        return Boolean(await accessDecision(mediaId, { owner }));
    }

    /**
     * A private object's signed bytes URL: access is checked as the requester through Media first (the app-level
     * service grant is not proof of user access), then GET /api/v2/:app/objects/:id/download?format=json answers a
     * short-lived signed URL (the object stays 404 to everyone without it). AI reads the object as the run's owner
     * when it has one, and as its own tenant otherwise. The deep dive's screenshots are private, so this is how a
     * vision model reads them back and how Exchange's report shows a crop.
     */
    async function downloadUrl(mediaId, { owner = null, ttl = 300 } = {}) {
        if (!configured()) throw Object.assign(new Error('OpenVibe.Media is not configured'), { status: 503, code: 'media.unavailable' });
        if (!/^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(mediaId || ''))) throw Object.assign(new Error('not a Media object id'), { status: 422, code: 'media.invalid' });
        const decision = await accessDecision(mediaId, { owner });
        if (!decision) {
            throw Object.assign(new Error('OpenVibe.Media does not have that object, or the requester may not read it'), { status: 404, code: 'media.not_readable' });
        }
        // The object lives in its own tenant/namespace (e.g. a Live VOD in 'live'), authorized by the decision above.
        const sourceApp = /^[a-z][a-z0-9-]{1,31}$/.test(String(decision.app_id || '')) ? String(decision.app_id) : app;
        const auth = await tokenClient().authHeaders();
        const subject = owner && SUBJECT_RE.test(owner) ? { 'X-OV-Subject': owner } : {};
        const body = await call(`${baseUrl}/api/v2/${encodeURIComponent(sourceApp)}/objects/${encodeURIComponent(mediaId)}/download?format=json&ttl=${Math.max(30, Math.min(3600, Number(ttl) || 300))}`, {
            method: 'GET', headers: { ...auth, ...subject, Accept: 'application/json' },
        });
        if (!body.url) throw Object.assign(new Error('Media did not sign the object'), { status: 503, code: 'media.unavailable' });
        return body.url;
    }

    /**
     * The object as Media describes it (owner, visibility, app): GET /api/v2/:app/objects/:id under the
     * same tenant + subject rules as the signed download. Answers who may WRITE on the object, which a
     * caller must know before it stores anything keyed by the object (audio tracks, M28 re-check).
     */
    async function object(mediaId, { owner = null } = {}) {
        if (!configured()) throw Object.assign(new Error('OpenVibe.Media is not configured'), { status: 503, code: 'media.unavailable' });
        if (!/^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(mediaId || ''))) throw Object.assign(new Error('not a Media object id'), { status: 422, code: 'media.invalid' });
        const decision = await accessDecision(mediaId, { owner });
        if (!decision) throw Object.assign(new Error('OpenVibe.Media does not have that object, or the requester may not read it'), { status: 404, code: 'media.not_readable' });
        const sourceApp = /^[a-z][a-z0-9-]{1,31}$/.test(String(decision.app_id || '')) ? String(decision.app_id) : app;
        const auth = await tokenClient().authHeaders();
        const subject = owner && SUBJECT_RE.test(owner) ? { 'X-OV-Subject': owner } : {};
        return call(`${baseUrl}/api/v2/${encodeURIComponent(sourceApp)}/objects/${encodeURIComponent(mediaId)}`, {
            method: 'GET', headers: { ...auth, ...subject, Accept: 'application/json' },
        });
    }

    /**
     * The object's bytes (maxBytes cap): the bytes are private, the signed URL is the only way in. The cap bounds
     * the transfer, not only the answer: a larger object (a whole VOD behind a frame's id) is refused on its
     * Content-Length, or the read stops once it passes the cap (server/capped-body.js).
     */
    async function bytes(mediaId, { owner = null, maxBytes = 20 * 1024 * 1024, signal = null } = {}) {
        const url = await downloadUrl(mediaId, { owner });
        // A transfer that breaks off (a reset socket, the deadline) is Media being unavailable, said in our words: the
        // routes answer err.code and err.message, and a socket's own code or text is not an answer. A caller's own
        // abort (a cancelled run) is passed on as it is.
        const interrupted = (err) => {
            if (signal && signal.aborted) return err;
            return Object.assign(new Error(`Media did not send the object: ${err && err.name === 'TimeoutError' ? 'timeout' : 'the transfer was interrupted'}`), { status: 503, code: 'media.unavailable' });
        };
        let res;
        try { res = await fetchImpl(url, { signal: signal || AbortSignal.timeout(30000) }); }
        catch (err) { throw interrupted(err); }
        if (!res.ok) throw Object.assign(new Error(`Media bytes answered ${res.status}`), { status: 503, code: 'media.unavailable' });
        let buf;
        try { buf = await readCapped(res, maxBytes); }
        catch (err) {
            if (err && err.code === 'body.too_large') throw Object.assign(new Error('the object is larger than the read cap'), { status: 413, code: 'media.too_large' });
            throw interrupted(err);
        }
        return { buffer: buf, mime: res.headers.get('content-type') || 'image/png' };
    }

    return { configured, publicUrl, put, access, downloadUrl, bytes, object };
}

module.exports = { createMediaStore };
