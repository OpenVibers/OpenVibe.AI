'use strict';
/**
 * POST /v1/images/covers — the cover kit (server/covers/index.js) for anyone with a run token or an app key.
 *
 *   { title, text?, images: [{ media | url | data_url, caption? }] (1–8), size?: '1600x900' | '1200x630' | '1080x1080'
 *     | '1080x1350', art?: 'auto' | 'drawn' | 'ai', palette?: ['#rrggbb', …], motif?, seed? }
 *   → { object: 'image.cover', image: { b64_json, mime, width, height }, brief, art, art_note?, x_openvibe: { runs, cost_usd } }
 *   art_note (art 'ai' only) says why the drawn background was used. A run still going when the cover stops waiting is
 *   cancelled and its settled cost counted; one whose cancel did not take is listed in x_openvibe.cost_pending, and
 *   cost_usd is null (cost_known_usd holds the rest).
 *
 * The caller pays for the runs it caused (the brief, and the art when an image model drew it), like any other run.
 */
const express = require('express');
const { CAPS } = require('../auth');
const { sendError } = require('../util');
const { createCovers, readRequest } = require('./index');

function coverRoutes({ runs, auth, config, log = console, fetcher = null, covers = null }) {
    const r = express.Router();
    const allow = auth.appOrCap(CAPS.appRun, CAPS.runCreate);
    const kit = covers || createCovers({ runs, fetcher: fetcher || require('../fetcher').createFetcher(config), log });
    r.post('/v1/images/covers', allow, async (req, res) => {
        try {
            readRequest(req.body);   // a bad request is refused before anything runs (and costs nothing)
            res.locals.inferenceAdmitted = true;
            const out = await kit.make(req.body || {}, req.principal, { trace: req.ov && req.ov.traceId });
            // A run whose cost is still pending leaves cost_usd unknown (null): a key's hold then settles at the hold,
            // never at less than the cover may cost.
            const pending = Array.isArray(out.cost_pending) && out.cost_pending.length ? out.cost_pending : null;
            if (!pending) res.locals.inferenceCharge = out.cost_usd;
            res.set('Cache-Control', 'no-store').json({
                object: 'image.cover',
                image: { b64_json: out.image.b64, mime: out.image.mime, width: out.image.width, height: out.image.height },
                brief: out.brief, art: out.art, ...(out.art_note ? { art_note: out.art_note } : {}),
                x_openvibe: pending ? { runs: out.runs, cost_usd: null, cost_known_usd: out.cost_usd, cost_pending: pending } : { runs: out.runs, cost_usd: out.cost_usd },
            });
        } catch (err) {
            if (err && Number.isFinite(err.costUsd)) res.locals.inferenceCharge = err.costUsd;   // runs it already made
            sendError(res, err, req.ov, log);
        }
    });
    return r;
}

module.exports = { coverRoutes };
