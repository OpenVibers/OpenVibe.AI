'use strict';
/**
 * Where the video comes from, and whether the requester may read it.
 *
 * A video.analyze run reads one video, and only a video OpenVibe.Media holds:
 *
 *   media_id       a Media object. AI asks Media for a signed download URL as the run's verified viewer
 *                  (never the body's on_behalf_of); Media answers 404 for an object that viewer may not
 *                  read, so Media decides who may read what. Nothing else is asked of it.
 *   attachment_id  a composer attachment (Media's own attachments API, composer.attachment@1). Its id
 *                  is unguessable and Media serves the bytes under it; Media answers 404 when there is
 *                  no such attachment.
 *   url            a Media URL: the origin must be Media's own public origin (or the internal one the
 *                  service is configured with). Any other URL is refused: this workflow never fetches
 *                  a video from the open internet.
 *
 * The bytes are copied to the work directory before ffprobe and ffmpeg see them, under a byte cap and
 * with room on the disk checked first (a full disk stops every service, so the run refuses before it
 * downloads).
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { AiError } = require('../util');
const { hostAllowed } = require('../fetcher');

const MEDIA_ID = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;

/** The origin of a URL, or null when it is not one. */
function originOf(url) {
    try { return new URL(String(url)).origin; } catch { return null; }
}

function createSource({ config = {}, mediaStore = null, fetchImpl = globalThis.fetch, log = console } = {}) {
    const media = config.media || {};
    const cfg = config.videoAnalysis || {};
    const publicOrigin = String(media.publicUrl || 'https://openvibe.media').replace(/\/+$/, '');
    const internalOrigin = media.internalUrl ? originOf(media.internalUrl) : null;

    /** Is this URL one of Media's own? */
    function isMediaUrl(url) {
        const o = originOf(url);
        if (!o) return false;
        return o === publicOrigin || (internalOrigin && o === internalOrigin);
    }

    /** The room left on the disk for the download, in bytes. */
    function roomFor(dir) {
        let free = Infinity;
        try { const st = fs.statfsSync(dir); free = st.bavail * st.bsize; } catch { /* no statfs: trust the byte cap */ }
        const reserve = cfg.reserveBytes == null ? 2 * 1024 ** 3 : cfg.reserveBytes;
        const room = free - reserve;
        if (room < 64 * 1024 ** 2) throw new AiError(503, 'media.no_space', 'not enough free disk to analyse a video right now');
        return Math.min(cfg.maxBytes || 1024 ** 3, room);
    }

    /**
     * The bytes of a URL, into a file in the work directory.
     *
     * The body is read with a reader that the signal cancels. Node's `for await` over a fetch body can stay pending
     * forever when the signal aborts while the loop is busy writing a chunk (Node 22). A run stopped or shut down
     * in the middle of its download would then never end, and the shutdown would wait for it.
     */
    async function download(url, { dir, signal = null, maxBytes }) {
        const sig = signal || AbortSignal.timeout(cfg.fetchTimeoutMs || 20 * 60000);
        const res = await fetchImpl(url, { signal: sig });
        if (res.status === 404) throw new AiError(404, 'media.not_readable', 'OpenVibe.Media does not have that video, or the requester may not read it');
        if (res.status === 401 || res.status === 403) throw new AiError(403, 'media.forbidden', 'the requester may not read this video');
        if (!res.ok) throw new AiError(503, 'media.unavailable', 'OpenVibe.Media answered ' + res.status);
        // An ok answer without a body (a 204, say) holds no video. It is refused before the file is opened: a throw
        // after the open would leave the file's descriptor open after the run's cleanup removed its name.
        if (!res.body || typeof res.body.getReader !== 'function') throw new AiError(503, 'media.unavailable', 'OpenVibe.Media answered ' + res.status + ' without the video');
        const aborted = () => (sig.reason instanceof Error ? sig.reason : Object.assign(new Error('aborted'), { name: 'AbortError' }));
        const reader = res.body.getReader();
        const file = path.join(dir, 'video-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.bin');
        const out = fs.createWriteStream(file);
        // A write that fails (the disk filled up after roomFor, or an I/O error) is the run's failure, never an
        // uncaught error that stops the service, and never a short file taken for the whole video.
        let writeErr = null;
        const writeFailed = (err) => (err && (err.code === 'ENOSPC' || err.code === 'EDQUOT')
            ? new AiError(503, 'media.no_space', 'not enough free disk to analyse a video right now')
            : new AiError(503, 'media.write_failed', 'the video could not be written to the work directory'));
        const onWriteError = (err) => { if (!writeErr) writeErr = writeFailed(err); reader.cancel().catch(() => { /* already closed */ }); };
        out.on('error', onWriteError);
        const onAbort = () => { reader.cancel().catch(() => { /* already closed */ }); };
        sig.addEventListener('abort', onAbort, { once: true });
        const drained = () => new Promise((resolve, reject) => {
            const settle = () => { out.off('drain', settle); out.off('error', settle); out.off('close', settle); if (writeErr) reject(writeErr); else resolve(); };
            out.once('drain', settle);
            out.once('error', settle);
            out.once('close', settle);
        });
        let size = 0;
        let whole = false;
        try {
            if (sig.aborted) throw aborted();
            for (;;) {
                const { done, value } = await reader.read();
                // A cancel on abort ends the read as if the body were done: that is not the whole video.
                if (sig.aborted) throw aborted();
                if (writeErr) throw writeErr;
                if (done) break;
                size += value.length;
                if (size > maxBytes) throw new AiError(413, 'media.too_large', 'the video is larger than the read cap');
                if (!out.write(value)) await drained();
                if (writeErr) throw writeErr;
            }
            whole = true;
        } catch (err) {
            reader.cancel().catch(() => { /* already closed */ });
            throw err;
        } finally {
            sig.removeEventListener('abort', onAbort);
            // The file is closed before the download ends either way, so the run's cleanup can remove it.
            await new Promise((r) => {
                if (out.closed) return r();
                out.once('close', r);
                if (whole && !writeErr) out.end(); else out.destroy();
            });
        }
        // The last bytes are written by the end: a failure there is a short file, not the video.
        if (writeErr) throw writeErr;
        return { file, size };
    }

    /** Where Media serves a composer attachment's video. */
    function attachmentUrl(attachmentId) {
        const id = String(attachmentId);
        if (!/^[A-Za-z0-9_-]{6,80}$/.test(id)) throw new AiError(422, 'input.invalid', 'attachment_id is not an attachment id');
        return publicOrigin + '/a/' + encodeURIComponent(id) + '/video.mp4';
    }

    /**
     * The same Media address on the internal origin when one is configured. openvibe.media sits behind Cloudflare,
     * which keeps an attachment's bytes for a year (`public, immutable`) until Media's purge is confirmed: Media's
     * own answer is asked for, never the edge's copy of an answer from before the delete.
     */
    function askedOfMedia(url) {
        if (!internalOrigin) return url;
        const u = new URL(url);
        return u.origin === publicOrigin ? internalOrigin + u.pathname + u.search : url;
    }

    /**
     * Does Media still serve the attachment or the Media URL this input named? Asked now, with a HEAD on the same
     * address the run read (on Media's internal origin when there is one): a person may delete the attachment after
     * the analysis. Media's 401, 403, 404 or 410 is a "no" (false). A redirect to another Media address is followed;
     * one to Media's object storage (config media.storageHosts) is Media handing the bytes out, a "yes": that store's
     * URL is presigned for GET, so a HEAD there is refused and says nothing about the video. A Media that does not
     * answer, or answers anything else, is an error, never a "yes".
     */
    async function stillThere(input, { timeoutMs = cfg.checkTimeoutMs || 10000 } = {}) {
        let url;
        if (input && input.attachment_id) {
            try { url = attachmentUrl(input.attachment_id); } catch { return false; }
        } else if (input && input.url) {
            url = String(input.url);
            if (!isMediaUrl(url)) return false;
        } else throw new AiError(500, 'media.unavailable', 'this input names no attachment and no Media URL');
        const signal = AbortSignal.timeout(timeoutMs);
        let target = askedOfMedia(url);
        for (let hop = 0; hop < 5; hop++) {
            let res;
            try { res = await fetchImpl(target, { method: 'HEAD', redirect: 'manual', signal }); }
            catch (err) { throw new AiError(503, 'media.unavailable', 'OpenVibe.Media did not answer: ' + (err && err.name === 'TimeoutError' ? 'timeout' : (err && err.message) || 'error')); }
            if ([401, 403, 404, 410].includes(res.status)) return false;
            if (res.ok) return true;
            const location = res.status >= 300 && res.status < 400 && res.headers && typeof res.headers.get === 'function' ? res.headers.get('location') : null;
            if (!location) throw new AiError(503, 'media.unavailable', 'OpenVibe.Media answered ' + res.status);
            let next;
            try { next = new URL(location, target); } catch { throw new AiError(503, 'media.unavailable', 'OpenVibe.Media answered ' + res.status + ' to an address that is not one'); }
            if (isMediaUrl(next.toString())) { target = askedOfMedia(next.toString()); continue; }
            if (hostAllowed(next.hostname, media.storageHosts || [])) return true;
            throw new AiError(503, 'media.unavailable', 'OpenVibe.Media answered ' + res.status + ' to an address that is not Media\'s');
        }
        throw new AiError(503, 'media.unavailable', 'OpenVibe.Media answered with too many redirects');
    }

    /**
     * The video for this input: a local file, and what it came from.
     * Throws 422 for an input that is not a video AI may read; nothing is fetched from elsewhere.
     */
    async function resolve(input, { owner = null, dir, signal = null } = {}) {
        if (!dir) throw new AiError(500, 'media.unavailable', 'no work directory');
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const maxBytes = roomFor(dir);
        if (input.media_id) {
            if (!MEDIA_ID.test(String(input.media_id))) throw new AiError(422, 'input.invalid', 'media_id is not a Media object id');
            if (!mediaStore || typeof mediaStore.downloadUrl !== 'function') throw new AiError(503, 'media.unavailable', 'OpenVibe.Media is not configured on this service');
            let url;
            try { url = await mediaStore.downloadUrl(String(input.media_id), { owner }); }
            catch (err) {
                const status = err && err.status === 404 ? 404 : (err && err.status === 403 ? 403 : 503);
                const code = status === 404 ? 'media.not_readable' : (status === 403 ? 'media.forbidden' : 'media.unavailable');
                throw new AiError(status, code, err && err.message ? err.message : 'Media could not sign the video');
            }
            const got = await download(url, { dir, signal, maxBytes });
            return { file: got.file, size: got.size, mediaId: String(input.media_id), from: 'media_object' };
        }
        if (input.attachment_id) {
            const url = attachmentUrl(input.attachment_id);
            const got = await download(url, { dir, signal, maxBytes });
            return { file: got.file, size: got.size, mediaId: null, from: 'attachment' };
        }
        if (input.url) {
            const url = String(input.url);
            if (!isMediaUrl(url)) throw new AiError(422, 'input.invalid', 'a video must be a Media object, a Media attachment or a Media URL; this one is not Media\'s');
            const got = await download(url, { dir, signal, maxBytes });
            return { file: got.file, size: got.size, mediaId: null, from: 'media_url' };
        }
        throw new AiError(422, 'input.invalid', 'a video.analyze run needs a media_id, an attachment_id or a Media url');
    }

    /** The temporary work directory for a run. */
    function workDir() {
        const dir = cfg.workDir || path.join(os.tmpdir(), 'openvibe-ai-video');
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        return dir;
    }

    return { resolve, isMediaUrl, workDir, publicOrigin, roomFor, download, stillThere };
}

/** Does this input name a video in Media: an object, an attachment or a Media URL? */
function namesVideo(input) {
    return Boolean(input && typeof input === 'object' && (input.media_id != null || input.attachment_id || input.url));
}

module.exports = { createSource, originOf, namesVideo, MEDIA_ID };
