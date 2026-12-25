'use strict';
/**
 * Conditional reads for the public cached JSON (plan 238): the prices, the Exchange's public catalogue and
 * the measured metrics. Each answer carries an ETag over what it says, and a reader who sends that tag back
 * in If-None-Match gets a 304 with no body, so an agent polling the same list moves nothing it already has.
 *
 *   r.get('/api/v1/prices/gpus', conditional(), handler)   // the handler's res.json() is tagged
 *
 * Two things Express's own ETag misses, and the reason this exists:
 *   - A field that only says when or how the answer was made (`generated_at`, `cached`) changes on every
 *     read, so the tag never matched. Those top-level fields are left out of the tag: the 304 means "what you
 *     hold is what we would send", and only those fields would differ.
 *   - Express answers 304 only when the request has no `Cache-Control: no-cache`, and fetch() adds exactly
 *     that header whenever a caller sets If-None-Match. no-cache asks a cache to check with the origin first;
 *     this is the origin checking, so the tag decides (RFC 9110 §13.1.2, weak comparison).
 *
 * Only a 2xx JSON answer to GET or HEAD is tagged; errors and every other method pass through untouched.
 * A text twin (the creations' Markdown) passes its own tag, made without its "as of" line, to notModified().
 */
const crypto = require('crypto');

/** The top-level fields that say when or how an answer was made, not what it says. */
const VOLATILE = Object.freeze(['generated_at', 'cached']);

/** The weak ETag of a JSON body, leaving out its volatile top-level fields. */
function tagOf(body, volatile = VOLATILE) {
    let stable = body;
    if (body && typeof body === 'object' && !Array.isArray(body) && volatile.some((k) => Object.prototype.hasOwnProperty.call(body, k))) {
        stable = { ...body };
        for (const k of volatile) delete stable[k];
    }
    const json = JSON.stringify(stable);
    return `W/"${crypto.createHash('sha256').update(json === undefined ? '' : json).digest('base64url').slice(0, 27)}"`;
}

/** If-None-Match against a tag, with the weak comparison RFC 9110 asks of GET and HEAD. */
function matches(header, tag) {
    const h = String(header || '').trim();
    if (!h) return false;
    if (h === '*') return true;
    const opaque = tag.replace(/^W\//, '');
    return h.split(',').some((t) => t.trim().replace(/^W\//, '') === opaque);
}

/**
 * Set this GET or HEAD answer's tag, and answer 304 when the reader already has it. True when the 304 was sent
 * (the caller sends nothing more); false when the caller should send the body. Other methods get no tag.
 */
function notModified(req, res, tag) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;
    res.set('ETag', tag);
    if (!matches(req.get('If-None-Match'), tag)) return false;
    res.removeHeader('Content-Type');
    res.removeHeader('Content-Length');
    res.status(304).end();
    return true;
}

/** Middleware: tag this route's res.json() and answer 304 when the reader already has it. */
function conditional({ volatile = VOLATILE } = {}) {
    return function conditionalJson(req, res, next) {
        if (req.method !== 'GET' && req.method !== 'HEAD') return next();
        const json = res.json.bind(res);
        res.json = (body) => {
            if (res.statusCode < 200 || res.statusCode >= 300) return json(body);
            return notModified(req, res, tagOf(body, volatile)) ? res : json(body);
        };
        return next();
    };
}

module.exports = { conditional, notModified, tagOf, matches, VOLATILE };
