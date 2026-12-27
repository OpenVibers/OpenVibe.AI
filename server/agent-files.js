'use strict';
/**
 * The cache and naming rule for the files agents read from this service (plan 238). One rule, from
 * openvibe-shared/cache-policy, so no route here invents its own numbers:
 *
 *   - A content-hashed name never changes its bytes, so it is cached for a year (immutable):
 *     /shared/<file>?v=<hash> (openvibe-shared/serve) and /openapi.<hash>.json (here).
 *   - A fixed name an agent asks for by heart (/openapi.json, /robots.txt, the text index at /) may
 *     change with any release: a short public window (cache.assetHeaders), a strong ETag over its
 *     bytes, and a 304 with no body when the reader already holds them. The tag decides even when the
 *     request says Cache-Control: no-cache, which fetch() adds to every If-None-Match (see conditional.js).
 *   - A page that only sends a reader to OpenVibe.Exchange is short too (cache.htmlHeaders).
 *   - A person's own page (a run receipt) stays private, no-store (run-pages.js).
 *
 * The bodies are sent as built: JSON is compact (no whitespace), and the shared JS/CSS is minified by
 * openvibe-shared/serve. An old hash is not kept: /openapi.<old>.json is a 404, never other bytes.
 */
const cache = require('openvibe-shared/cache-policy');
const { hashAsset } = require('openvibe-shared/assets');
const { http } = require('openvibe-contracts');
const { matches } = require('./conditional');

/** Send `body` (a string) under the fixed-name rule, or a 304 when If-None-Match already names it. */
function sendNamed(req, res, type, body, hash = hashAsset(body)) {
    res.set('Cache-Control', cache.assetHeaders(req.path));
    res.set('ETag', `"${hash}"`);
    if (matches(req.get('If-None-Match'), `"${hash}"`)) return res.status(304).end();
    return res.type(type).send(body);
}

/** Express handler for a fixed-name text file whose body never changes while this process runs. */
function namedFile(type, render) {
    let built = null;
    return (req, res) => {
        if (!built) { const body = render(); built = { body, hash: hashAsset(body) }; }
        return sendNamed(req, res, type, built.body, built.hash);
    };
}

/** The hashed name of a JSON document: /openapi.json → /openapi.<hash>.json. */
function hashedPath(path, hash) {
    return path.replace(/\.json$/, `.${hash}.json`);
}

/**
 * Serve a JSON document at its fixed name (short, tagged) and at its content-hashed name (a year,
 * immutable). The fixed answer names the hashed one in a Link header so a reader can switch to it.
 */
function mountDocument(app, path, document) {
    const body = JSON.stringify(document);
    const hash = hashAsset(body);
    const hashed = hashedPath(path, hash);
    const pattern = new RegExp(`^${path.replace(/\.json$/, '').replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}\\.([0-9a-f]{12})\\.json$`);
    app.get(path, (req, res) => {
        res.set('Link', `<${hashed}>; rel="alternate"; type="application/json"`);
        return sendNamed(req, res, 'application/json; charset=utf-8', body, hash);
    });
    app.get(pattern, (req, res) => {
        if (req.params[0] !== hash) {
            res.set('Link', `<${path}>; rel="latest-version"`);
            return http.sendProblem(res, 404, 'ai.not_found', { detail: `this version is gone; ${path} is the current one`, ctx: req.ov });
        }
        return sendNamed(req, res, 'application/json; charset=utf-8', body, hash);
    });
    return { hash, hashed };
}

/** The Cache-Control of a page that only redirects to OpenVibe.Exchange: short and public. */
const PAGE_CACHE = cache.htmlHeaders();

module.exports = { sendNamed, namedFile, mountDocument, hashedPath, PAGE_CACHE };
