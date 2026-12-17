'use strict';
/**
 * The audio-description and translation routes (speech-map steps 4–5, M26): one object's sounds,
 * scenes and words, described or translated per language, through the same run/cap/receipt
 * machinery as POST /v1/audio/speech.
 *
 *   POST /v1/audio/descriptions  { object_id, lang?, duration?, consent?, events?, scene_notes?, speech_spans? }
 *     → { object_id, lang, cues: [{ start, end, kind: 'sound', sound } | { start, end, kind: 'scene', text }], scene }
 *     Sound cues are grounded classifier tags shaped by server/providers/descriptions.js (no model,
 *     no invention). Scene notes become description lines fitted into silences; with consent:true
 *     a model rewrites them into description lines (workflow ai.describe, cached per object and
 *     language); without it the notes pass through as written. Any note describing sex acts or
 *     pornography removes every scene cue — the platform line, as on Live.
 *
 *   POST /v1/audio/translate     { object_id, lang, source_lang?, segments: [{ from, to, text, speaker? }] }
 *     → { object_id, lang, source_lang, segments: [..., { translation }], runs }
 *     Each chunk is a run of ai.translate (cached per object and language; unchanged chunks are
 *     free on retry). Same-language is a passthrough with no runs.
 *
 * Auth and attribution exactly as /v1/audio/speech: an app's token (ai.app.run, its project pays)
 * or a first-party service's (ai.run.create); a person runs only for themselves.
 */
const express = require('express');
const { CAPS } = require('../auth');
const { appAttribution } = require('../apps');
const { soundCues, sceneCues, plainText } = require('../providers/descriptions');
const { openaiError, gatewaySafe } = require('./speech');

const OBJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,79}$/;
const LANG_RE = /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/;
const MAX_EVENTS = 5000;
const MAX_NOTES = 200;
const MAX_SEGMENTS = 2000;
const MAX_SEGMENT_CHARS = 2000;
const MAX_TOTAL_CHARS = 200000;
const CHUNK_SEGMENTS = 50;
const CHUNK_CHARS = 12000;

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const bad = (res, message) => openaiError(res, 400, message, 'input.invalid');
function cleanLang(v, dflt) {
    if (v == null || v === '') return dflt;
    if (typeof v !== 'string' || v.length > 20) return null;
    const l = v.toLowerCase();
    return l === 'auto' || LANG_RE.test(l) ? l : null;
}
function cleanObjectId(v) {
    return typeof v === 'string' && OBJECT_ID_RE.test(v) ? v : null;
}

function audioLinesRouter({ runs, auth, config, presets = null, receipts = null, db = null, log = console }) {
    const r = express.Router();
    const allow = auth.appOrCap(CAPS.appRun, CAPS.runCreate);

    // One run, with /v1/audio/speech's attribution rules and error mapping.
    async function runOnce(req, res, workflow, input) {
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        let body = { workflow, input, idempotency_key: req.get('idempotency-key') || undefined };
        if (b.on_behalf_of != null) body = { ...body, on_behalf_of: b.on_behalf_of };
        const obo = b.x_openvibe && typeof b.x_openvibe === 'object' ? b.x_openvibe.on_behalf_of : undefined;
        if (obo !== undefined) {
            if (req.principal.kind === 'app') throw { status: 403, code: 'capability.denied', message: 'an app run is attributed to its project, never to a person' };
            if (req.principal.kind === 'user' && (!obo || obo.id !== req.principal.subject.id)) throw { status: 403, code: 'capability.denied', message: 'a person runs for themselves, never for someone else' };
            body = { ...body, on_behalf_of: obo };
        }
        if (req.principal.kind === 'app') body = { ...body, attribution: appAttribution(req.principal) };
        let run;
        try {
            const created = await runs.create(body, req.principal, { trace: req.ov && req.ov.traceId, requestId: req.ov && req.ov.requestId, abuse: req.abuse });
            res.locals.inferenceAdmitted = true;
            if (created.created === false) res.setHeader('x-openvibe-replayed', '1');
            run = await runs.explained(await runs.wait(created, Math.max(config.runs.maxWaitMs, 120000)));
        } catch (err) {
            const status = gatewaySafe((err && err.status) || 500);
            if (status >= 500) log.warn(`[ai] ${workflow}: ${err && err.message}`);
            throw { status, code: (err && err.code) || null, message: (err && (err.detail || err.message)) || 'run failed' };
        }
        if (['succeeded', 'cached'].includes(run.status) || (['failed', 'cancelled'].includes(run.status) && run.usage.attempts === 0)) res.locals.inferenceCharge = Number(run.usage.cost_usd || 0);
        if (run.status === 'failed' || run.status === 'cancelled') {
            const code = (run.error && run.error.code) || 'run.failed';
            const status = code === 'ai.run_budget_reached' || code === 'ai.allowance_spent' || code === 'ai.free_unavailable' || code === 'billing.insufficient_funds' || code === 'billing.payer_required' ? 402 : /^(input|validation)\./.test(code) ? 400 : /quota|allowance|budget/.test(code) ? 429
                : code === 'ai.model_not_found' ? 404
                : code === 'ai.model_unavailable' ? 400 : 503;
            throw { status, code, message: (run.error && run.error.detail) || code, runId: run.id };
        }
        if (!['succeeded', 'cached'].includes(run.status)) throw { status: 504, code: 'run.timeout', message: `the run is still going; GET /api/v1/runs/${run.id}`, runId: run.id };
        return run;
    }
    const fail = (res, e) => {
        if (e && e.runId) res.setHeader('X-OpenVibe-Run-Id', e.runId);
        return openaiError(res, (e && e.status) || 500, e && e.message, e && e.code);
    };

    r.post('/v1/audio/descriptions', allow, async (req, res) => {
        const b = isObj(req.body) ? req.body : {};
        const objectId = cleanObjectId(b.object_id);
        if (!objectId) return bad(res, 'object_id must be a Media object id');
        const lang = cleanLang(b.lang, 'en');
        if (!lang || lang === 'auto') return bad(res, 'lang must be a language like "en" or "pt-BR"');
        const duration = Number.isFinite(+b.duration) && +b.duration > 0 ? +b.duration : 0;
        const events = b.events == null ? [] : b.events;
        if (!Array.isArray(events) || events.length > MAX_EVENTS) return bad(res, `events must be an array of at most ${MAX_EVENTS} classifier events`);
        const notes = b.scene_notes == null ? [] : b.scene_notes;
        if (!Array.isArray(notes) || notes.length > MAX_NOTES) return bad(res, `scene_notes must be an array of at most ${MAX_NOTES} notes`);
        const spans = b.speech_spans == null ? [] : b.speech_spans;
        if (!Array.isArray(spans)) return bad(res, 'speech_spans must be an array of {start, end}');

        const cues = soundCues(events, { spanSec: duration });
        let sceneMode = 'none';
        if (notes.length && duration > 0) {
            let placed = sceneCues(notes, spans, duration);
            if (placed.length) {
                sceneMode = 'notes';
                if (b.consent === true) {
                    try {
                        const run = await runOnce(req, res, 'ai.describe', { object_id: objectId, lang, texts: placed.map((c) => c.text) });
                        const lines = run.output && run.output.lines;
                        if (Array.isArray(lines) && lines.length === placed.length) {
                            placed = placed.map((c, i) => {
                                const t = plainText(lines[i]);
                                return t ? { ...c, text: t } : c;
                            });
                            sceneMode = 'model';
                            res.setHeader('X-OpenVibe-Run-Id', run.id);
                        }
                    } catch { /* the notes as written still describe; the failure is the caller's to retry if it matters */ }
                }
            }
            cues.push(...placed);
        }
        cues.sort((x, y) => x.start - y.start || x.end - y.end);
        return res.status(200).json({ object_id: objectId, lang, cues, scene: sceneMode });
    });

    r.post('/v1/audio/translate', allow, async (req, res) => {
        const b = isObj(req.body) ? req.body : {};
        const objectId = cleanObjectId(b.object_id);
        if (!objectId) return bad(res, 'object_id must be a Media object id');
        const lang = cleanLang(b.lang, null);
        if (!lang || lang === 'auto') return bad(res, 'lang (the target language) is required, like "es" or "pt-BR"');
        const sourceLang = b.source_lang == null ? 'auto' : cleanLang(b.source_lang, 'auto');
        if (!sourceLang) return bad(res, 'source_lang must be a language or "auto"');
        const raw = b.segments;
        if (!Array.isArray(raw) || !raw.length || raw.length > MAX_SEGMENTS) return bad(res, `segments must be 1..${MAX_SEGMENTS} caption segments`);
        const segments = [];
        let totalChars = 0;
        for (const sgm of raw) {
            if (!isObj(sgm)) continue;
            const from = Number(sgm.from), to = Number(sgm.to), text = typeof sgm.text === 'string' ? sgm.text : '';
            if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || from < 0 || !text.trim() || text.length > MAX_SEGMENT_CHARS) continue;
            totalChars += text.length;
            segments.push({ from, to, text, ...(typeof sgm.speaker === 'string' && sgm.speaker ? { speaker: sgm.speaker.slice(0, 80) } : {}) });
        }
        if (!segments.length) return bad(res, 'no usable segments (each needs from < to and text)');
        if (totalChars > MAX_TOTAL_CHARS) return bad(res, `segments total ${totalChars} characters; the limit is ${MAX_TOTAL_CHARS} per call`);

        if (sourceLang !== 'auto' && sourceLang.split('-')[0] === lang.split('-')[0]) {
            return res.status(200).json({
                object_id: objectId, lang, source_lang: sourceLang,
                segments: segments.map((s) => ({ ...s, translation: s.text })),
                runs: [],
            });
        }

        const out = segments.map((s) => ({ ...s }));
        const runIds = [];
        try {
            let i = 0;
            while (i < segments.length) {
                const chunk = [];
                let chars = 0;
                while (i < segments.length && chunk.length < CHUNK_SEGMENTS && (chars + segments[i].text.length <= CHUNK_CHARS || !chunk.length)) {
                    chunk.push(segments[i]);
                    chars += segments[i].text.length;
                    i++;
                }
                const run = await runOnce(req, res, 'ai.translate', { object_id: objectId, lang, source_lang: sourceLang, texts: chunk.map((s) => s.text) });
                const translations = run.output && run.output.translations;
                if (!Array.isArray(translations) || translations.length !== chunk.length) {
                    return openaiError(res, 502, 'the translation did not come back one-for-one', 'run.failed');
                }
                runIds.push(run.id);
                chunk.forEach((s, j) => { out[segments.indexOf(s)].translation = String(translations[j]); });
            }
        } catch (e) {
            return fail(res, e);
        }
        return res.status(200).json({ object_id: objectId, lang, source_lang: sourceLang, segments: out, runs: runIds });
    });

    return r;
}

module.exports = { audioLinesRouter };
