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
 *   POST /v1/audio/captions      { object_id, lang?, kind? }  -> the stored track for that object
 *     and language (kind 'captions' = the translated caption track, 'descriptions' = the description
 *     cues), or { found: false } when nothing has been built for it yet. Describing and translating
 *     store their track as they answer (audio_tracks), so a track built once reads back for free.
 *
 *   POST /v1/audio/transcribe    { object_id, lang?='auto', words?, start_sec?, seconds? }
 *     -> { object_id, lang, language, text, segments (with optional word timings), run_id }
 *     Transcribes one Media object's audio through live.media.transcribe (the same physical bytes
 *     and cache as the OpenAI-shaped /v1/audio/transcriptions). Media confirms the requester (the
 *     verified person on whose behalf the call runs, else nobody) may read the object before any run
 *     and again at processing time; the run stores only the stable media_id, never a signed URL. The
 *     transcript is never stored as a shared track.
 *
 * Auth and attribution exactly as /v1/audio/speech: an app's token (ai.app.run, its project pays)
 * or a first-party service's (ai.run.create); a person runs only for themselves.
 */
const express = require('express');
const { CAPS } = require('../auth');
const { appAttribution } = require('../apps');
const { soundCues, sceneCues, plainText } = require('../providers/descriptions');
const { openaiError, gatewaySafe } = require('./speech');
const { nameRefusalReceipt } = require('../util');

const OBJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,79}$/;
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
// Dedicated Media caption-read namespace (Network grants ai.run.read to svc:media only for this namespace; ordinary
// AI readers refuse it, and only the route-private marker set by the exact verified grant accepts it here).
const MEDIA_CAPTIONS_NS = 'media.captions';
const VIEWER_RE = /^(?:usr|gst)_[0-9A-HJKMNP-TV-Z]{26}$/;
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
// Canonical Media language form (Intl canonical case and legacy-alias mapping, e.g. iw -> he, pt-br -> pt-BR)
// or null when the tag is invalid. Stored audio_tracks keys use this same form Media looks up.
// A few grandfathered tags from the old lowercase-only validator are rejected by Intl itself; map them
// to the valid tag they mean before canonicalizing so old stored rows stay readable and advertised.
const GRANDFATHERED_LANGS = new Map([
    ['zh-cmn', 'zh'], ['zh-cmn-hans', 'zh-hans'], ['zh-cmn-hant', 'zh-hant'],
    ['zh-yue', 'yue'], ['zh-gan', 'gan'], ['zh-wuu', 'wuu'], ['zh-hakka', 'hak'],
    ['zh-min-nan', 'nan'], ['zh-guoyu', 'zh'], ['zh-xiang', 'hsn'],
    ['i-klingon', 'tlh'], ['i-lux', 'lb'], ['i-navajo', 'nv'], ['i-pwn', 'pwn'],
    ['i-tao', 'tao'], ['i-tay', 'tay'], ['i-tsu', 'tsu'],
    ['art-lojban', 'jbo'], ['cel-gaulish', 'xtg'], ['en-gb-oed', 'en-gb-oxendict'],
    ['sgn-be-fr', 'sfb'], ['sgn-be-nl', 'vgt'], ['sgn-ch-de', 'sgg'],
]);
function canonicalTrackLang(v) {
    if (typeof v !== 'string' || !v || v.length > 20) return null;
    try {
        const raw = v.trim();
        const input = GRANDFATHERED_LANGS.get(raw.toLowerCase()) || raw;
        const [canonical] = Intl.getCanonicalLocales(input);
        if (!canonical || canonical.length > 20) return null;
        return LANG_RE.test(canonical.toLowerCase()) ? canonical : null;
    } catch { return null; }
}
function cleanLang(v, dflt) {
    if (v == null || v === '') return dflt;
    if (typeof v !== 'string' || v.length > 20) return null;
    if (v.toLowerCase() === 'auto') return 'auto';
    const canonical = canonicalTrackLang(v);
    return canonical ? canonical.toLowerCase() : null;
}
const storedTrackLang = (lang) => canonicalTrackLang(lang) || String(lang);
const SOURCE_REVISION_RE = /^[0-9a-f]{64}$/;
// The Live source revision a track was generated from (MediaHub #692 contract): the caller
// captures it from the same Live detail snapshot its segments came from and passes it here;
// the stored value rides back out on the captions read so the serving hop can prove the
// track still belongs to the current source. Absent = unstamped (legacy tracks); present
// but malformed is the caller's bug and refuses.
function cleanSourceRevision(v) {
    if (v == null || v === '') return { ok: true, value: null };
    return typeof v === 'string' && SOURCE_REVISION_RE.test(v) ? { ok: true, value: v } : { ok: false };
}
function cleanObjectId(v) {
    return typeof v === 'string' && OBJECT_ID_RE.test(v) ? v : null;
}
// Stored payload validation: a row marked found must carry usable entries, not an array of junk that
// callers would silently render as an empty/missing track.
function validCaptionSegments(segments) {
    return Array.isArray(segments) && segments.length > 0 && segments.every((s) =>
        isObj(s)
        && Number.isFinite(s.from) && Number.isFinite(s.to) && s.from >= 0 && s.to > s.from
        && (s.text === undefined || typeof s.text === 'string')
        && (s.translation === undefined || typeof s.translation === 'string')
        && ((typeof s.text === 'string' && s.text.trim()) || (typeof s.translation === 'string' && s.translation.trim())));
}
function validDescriptionCues(cues) {
    return Array.isArray(cues) && cues.every((c) =>
        isObj(c)
        && Number.isFinite(c.start) && Number.isFinite(c.end) && c.start >= 0 && c.end >= c.start
        && ((c.kind === 'sound' && typeof c.sound === 'string' && c.sound.trim())
            || (c.kind === 'scene' && typeof c.text === 'string' && c.text.trim())));
}

function audioLinesRouter({ runs, auth, config, presets = null, receipts = null, db = null, mediaStore = null, log = console }) {
    const r = express.Router();
    const allow = auth.appOrCap(CAPS.appRun, CAPS.runCreate);
    // Stored caption tracks keep the ordinary app/run-create path and additionally accept ONLY Media's exact
    // dedicated caption-read grant (svc:media, single ai.run.read capability, single media.captions namespace) for
    // the narrow pre-authorised translation read contract. The marker is route-private and set only here; other
    // ai.run.read holders never gain this route, and ordinary multi-capability tokens never get the bypass.
    const ordinaryCaptions = auth.appOrCap(CAPS.appRun, CAPS.runCreate);
    const allowCaptions = async (req, res, next) => {
        const header = String((req && req.headers && req.headers.authorization) || '');
        const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
        if (token && typeof auth.verify === 'function') {
            try {
                const checked = await auth.verify(token);
                const c = checked && checked.ok ? checked.claims : null;
                if (c && c.actor_type === 'service' && c.sub === 'svc:media'
                    && Array.isArray(c.cap) && c.cap.length === 1 && c.cap[0] === CAPS.runRead
                    && Array.isArray(c.ns) && c.ns.length === 1 && c.ns[0] === MEDIA_CAPTIONS_NS) {
                    req.mediaCaptionsGrant = true;
                    req.principal = { sub: c.sub, subject: { type: 'service', id: 'media' }, onBehalfOf: typeof c.on_behalf_of === 'string' ? c.on_behalf_of : null,
                        cap: c.cap, ns: c.ns, jti: c.jti, claims: c };
                    return next();
                }
            } catch { /* fall through to the ordinary path */ }
        }
        return ordinaryCaptions(req, res, next);
    };

    // One run, with /v1/audio/speech's attribution rules and error mapping. `chunk` (multi-chunk
    // translate) suffixes the caller's idempotency key so distinct chunks never replay each other.
    async function runOnce(req, res, workflow, input, opts = {}) {
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        const baseKey = req.get('idempotency-key') || undefined;
        const idempotency_key = baseKey && opts.chunk != null ? `${baseKey}#${opts.chunk}` : baseKey;
        let body = { workflow, input, idempotency_key };
        // A body on_behalf_of is forwarded only when it IS the verified attribution (below): a caller
        // naming someone else in the body gains nothing — not attribution, not Media access (re-check).
        if (req.principal.kind !== 'app' && b.on_behalf_of != null) {
            const oboId = typeof b.on_behalf_of === 'string' ? b.on_behalf_of : (b.on_behalf_of && typeof b.on_behalf_of === 'object' ? b.on_behalf_of.id : null);
            if (oboId && oboId === verifiedOwner(req)) body = { ...body, on_behalf_of: b.on_behalf_of };
        }
        const obo = b.x_openvibe && typeof b.x_openvibe === 'object' ? b.x_openvibe.on_behalf_of : undefined;
        if (obo !== undefined) {
            if (req.principal.kind === 'app') throw { status: 403, code: 'capability.denied', message: 'an app run is attributed to its project, never to a person' };
            if (req.principal.kind === 'user' && (!obo || obo.id !== req.principal.subject.id)) throw { status: 403, code: 'capability.denied', message: 'a person runs for themselves, never for someone else' };
            body = { ...body, on_behalf_of: obo };
        }
        if (req.principal.kind === 'app') body = { ...body, attribution: appAttribution(req.principal) };
        // The verified Media viewer travels separately from billing attribution/on_behalf_of; an app token granted for a
        // person (authorization-code flow) keeps its project attribution while Media access is asked as that person.
        const viewer = workflow === 'live.media.transcribe' ? verifiedOwner(req) : undefined;
        let run;
        try {
            const created = await runs.create(body, req.principal, { trace: req.ov && req.ov.traceId, requestId: req.ov && req.ov.requestId, abuse: req.abuse,
                ...(workflow === 'live.media.transcribe' ? { mediaViewer: viewer } : {}) });
            res.locals.inferenceAdmitted = true;
            if (created.created === false) res.setHeader('x-openvibe-replayed', '1');
            run = await runs.explained(await runs.wait(created, Math.max(config.runs.maxWaitMs, 120000)));
        } catch (err) {
            const status = gatewaySafe((err && err.status) || 500);
            if (status >= 500) log.warn(`[ai] ${workflow}: ${err && err.message}`);
            throw { status, code: (err && err.code) || null, message: (err && (err.detail || err.message)) || 'run failed', ...(err && err.extra && err.extra.receipt_id ? { extra: { receipt_id: err.extra.receipt_id } } : {}) };
        }
        if (['succeeded', 'cached'].includes(run.status) || (['failed', 'cancelled'].includes(run.status) && run.usage.attempts === 0)) res.locals.inferenceCharge = Number(run.usage.cost_usd || 0);
        if (run.status === 'failed' || run.status === 'cancelled') {
            const code = (run.error && run.error.code) || 'run.failed';
            const status = code === 'ai.run_budget_reached' || code === 'ai.allowance_spent' || code === 'ai.free_unavailable' || code === 'billing.insufficient_funds' || code === 'billing.payer_required' ? 402 : /^(input|validation)\./.test(code) ? 400 : /quota|allowance|budget/.test(code) || code === 'ai.speech_cap_reached' ? 429
                : code === 'ai.model_not_found' || code === 'media.not_readable' ? 404
                : code === 'media.forbidden' ? 403
                : code === 'ai.model_unavailable' ? 400 : 503;
            throw { status, code, message: (run.error && run.error.detail) || code, runId: run.id };
        }
        if (!['succeeded', 'cached'].includes(run.status)) throw { status: 504, code: 'run.timeout', message: `the run is still going; GET /api/v1/runs/${run.id}`, runId: run.id };
        return run;
    }
    const fail = (res, e) => {
        if (e && e.runId) res.setHeader('X-OpenVibe-Run-Id', e.runId);
        nameRefusalReceipt(res, e);
        return openaiError(res, (e && e.status) || 500, e && e.message, e && e.code);
    };

    /**
     * The person this call is verifiably for: a user principal's own subject, or the on_behalf_of
     * claim Exchange/Network bound into the caller's token at verification (req.principal.onBehalfOf).
     * The request BODY is never consulted (M28 re-check): a caller naming a victim in on_behalf_of
     * must not gain that person's Media access, and read permission alone never authorizes a store.
     */
    function verifiedOwner(req) {
        const p = (req && req.principal) || {};
        if (p.kind === 'user' && p.subject && p.subject.type === 'user' && SUBJECT_RE.test(String(p.subject.id || ''))) return p.subject.id;
        if (p.onBehalfOf && SUBJECT_RE.test(String(p.onBehalfOf))) return String(p.onBehalfOf);
        return null;
    }
    function ownerSubject(req) { return verifiedOwner(req); }

    /**
     * The narrow internal read contract for OpenVibe.Media's transcript translations hop. Media has already
     * authorised the requested object (canonical policy, current sharing, clip/recording source plan and
     * post-read revalidation) and calls with its exact verified dedicated grant (svc:media, single ai.run.read
     * capability, single media.captions namespace), the exact translated-captions kind, and the exact object id
     * plus verified viewer it authorised. Only the route-private marker set by allowCaptions can activate this
     * bypass; an ordinary multi-capability token never can. Non-caption requests carrying the dedicated marker are
     * rejected outright; descriptions never use the bypass; missing/mismatched proof or malformed viewer gets no track.
     */
    function mediaAuthorizedRead(req, objectId) {
        const marker = Boolean(req && req.mediaCaptionsGrant === true);
        if (!marker) return { internal: false };
        const p = (req && req.principal) || {};
        const subject = p.subject || null;
        const svcId = subject && subject.type === 'service' ? String(subject.id || '') : '';
        if (svcId !== 'media') return { error: [403, 'The Media caption-read grant belongs to OpenVibe.Media only', 'media.not_readable'] };
        const bound = req.get ? String(req.get('X-OV-Media-Authorized-Object') || '') : '';
        if (!bound || bound !== String(objectId || '')) return { error: [403, 'OpenVibe.Media may read only the exact object it authorised', 'media.not_readable'] };
        const rawViewer = req.get ? String(req.get('X-OV-Viewer-Subject') || '').trim() : '';
        if (rawViewer && !VIEWER_RE.test(rawViewer)) return { error: [400, 'X-OV-Viewer-Subject must be a person subject', 'input.invalid'] };
        return { internal: true, viewer: rawViewer || null };
    }

    /**
     * Media decides who may read what (the video-analysis pattern): the signed-URL ask as the run's
     * owner answers 404 for an object that owner may not read. Every track route checks it before
     * computing, storing or reading, so a caller holding only the AI cap cannot read or overwrite
     * tracks on objects it has no Media access to. Fails closed when Media is not wired.
     */
    async function ensureReadable(req, res, objectId) {
        if (!mediaStore || typeof mediaStore.access !== 'function') {
            log.warn('[ai] audio-lines: no mediaStore access check wired; refusing object access');
            openaiError(res, 404, 'OpenVibe.Media does not have that object, or the requester may not read it', 'media.not_readable');
            return false;
        }
        try {
            // Ask Media's own access check as this requester (the verified person when there is one, else nobody):
            // the AI service's app-level grant is not proof of a person's access.
            const allowed = await mediaStore.access(objectId, { owner: ownerSubject(req) });
            if (!allowed) {
                openaiError(res, 404, 'OpenVibe.Media does not have that object, or the requester may not read it', 'media.not_readable');
                return false;
            }
            return true;
        } catch (e) {
            // Only Media's confirmed not-readable/not-found/invalid answers are 404; an operational or storage
            // failure (no status, 5xx, generic error) is a retryable 503.
            const confirmedAbsent = e && [403, 404, 422].includes(e.status);
            const status = confirmedAbsent ? 404 : 503;
            if (status === 503) log.warn(`[ai] audio-lines media check ${objectId}: ${e && e.message}`);
            openaiError(res, status, status === 503 ? 'OpenVibe.Media is unavailable' : 'OpenVibe.Media does not have that object, or the requester may not read it', (e && e.code) || 'media.not_readable');
            return false;
        }
    }

    /**
     * Storing a track overwrites a SHARED track every viewer reads, so read access is not enough
     * (M28 re-check): the verified owner must OWN the object (Media's owner_subject). With no
     * verified person, only a VERIFIED SERVICE with write authority may store, and only on a
     * service-owned object (owner subject explicit null) whose owning app is that service's own
     * app or inside its granted namespaces — absence of a person is never authority by itself
     * (Review 4: subject:null alone authorized any caller). A reader of someone else's object is
     * refused before anything is computed or stored.
     */
    function serviceWriteOk(req, obj) {
        const p = (req && req.principal) || {};
        if (p.kind !== 'service') return false;
        const svcId = p.subject && p.subject.type === 'service' ? String(p.subject.id || '') : '';
        const appId = String((obj && (obj.app_id || (obj.owner && obj.owner.app))) || '');
        if (!appId) return false;
        if (svcId && svcId === appId) return true;
        const ns = Array.isArray(p.ns) ? p.ns.map(String) : [];
        return ns.some((n) => n === appId || n.startsWith(`${appId}.`));
    }
    /** The object's OWN app service (Live for its VODs, M33/M34): authoritative for the
     *  pipeline tracks it produced (the source captions, the sound descriptions), even on a
     *  user-owned object — the pipeline that made them is the source of truth for them.
     *  Translations are someone else's work and keep the stricter rules below. Verified
     *  service identity only, never body claims. */
    function owningAppService(req, obj) {
        const pr = (req && req.principal) || {};
        if (pr.kind !== 'service') return false;
        const svcId = pr.subject && pr.subject.type === 'service' ? String(pr.subject.id || '') : '';
        const appId = String((obj && (obj.app_id || (obj.owner && obj.owner.app))) || '');
        return Boolean(svcId && appId && svcId === appId);
    }

    async function ensureWritable(req, res, objectId, opts = {}) {
        if (!mediaStore || typeof mediaStore.object !== 'function') {
            log.warn('[ai] audio-lines: no mediaStore/object wired; refusing track store');
            openaiError(res, 404, 'OpenVibe.Media does not have that object, or the requester may not write to it', 'media.not_writable');
            return false;
        }
        const owner = verifiedOwner(req);
        let obj;
        try {
            obj = await mediaStore.object(objectId, { owner });
        } catch (e) {
            // Only a confirmed missing/not-readable/invalid object is 404; an operational or storage failure is 503.
            const confirmedAbsent = e && [403, 404, 422].includes(e.status);
            const status = confirmedAbsent ? 404 : 503;
            if (status === 503) log.warn(`[ai] audio-lines media check ${objectId}: ${e && e.message}`);
            openaiError(res, status, status === 503 ? 'OpenVibe.Media is unavailable' : 'OpenVibe.Media does not have that object, or the requester may not write to it', (e && e.code) || 'media.not_writable');
            return false;
        }
        // Explicit metadata only: a missing owner (or a missing subject key) is
        // incomplete ownership data, never a licence to write. subject:null marks
        // the service-owned case, writable only by a verified service with authority
        // over that object's owning app (serviceWriteOk).
        const meta = obj && obj.owner && typeof obj.owner === 'object' && 'subject' in obj.owner ? obj.owner : null;
        if (!meta) {
            openaiError(res, 403, 'Storing a track needs complete ownership metadata on that object; Media did not provide it, so the write is refused', 'media.not_writable');
            return false;
        }
        const grant = owner ? (meta.subject === owner ? 'owner' : false)
            : (meta.subject === null && serviceWriteOk(req, obj)) ? 'service'
            : (opts.pipelineTrack === true && owningAppService(req, obj)) ? 'pipeline' : false;
        if (!grant) {
            openaiError(res, 403, 'Storing a track needs write authority on that object: you may read it, but it belongs to someone else', 'media.not_writable');
            return false;
        }
        return grant;
    }

    // The stored track per object + language + kind (0107_audio_tracks). Returns whether the
    // track persisted (Review 6): a registration route must never answer 200 for a track that
    // did not store — callers retry the whole registration (the upsert is idempotent). With no
    // store configured the route is compute-only and promises no persistence, hence true.
    async function storeTrack(objectId, lang, kind, payload, sourceRevision = null) {
        if (!db) return true;
        try {
            // A regeneration without a stamp clears the old one with the payload: new bytes
            // whose source is unstated must never inherit the previous track's proof.
            const key = storedTrackLang(lang);
            await db.prepare('INSERT INTO audio_tracks (object_id, lang, kind, payload, updated_at, source_revision) VALUES (?, ?, ?, ?, ?::timestamptz, ?) ON CONFLICT (object_id, lang, kind) DO UPDATE SET payload = EXCLUDED.payload, updated_at = EXCLUDED.updated_at, source_revision = EXCLUDED.source_revision')
                .run(objectId, key, kind, JSON.stringify(payload), new Date().toISOString(), sourceRevision);
            return true;
        } catch (e) { log.warn(`[ai] audio track store ${objectId}/${lang}/${kind}: ${e && e.message}`); return false; }
    }
    const storeFailed = (res) => openaiError(res, 503, 'the track could not be stored; retry the registration', 'track.store_failed');
    // Strict twin of readTrack for the pipeline sounds merge (AI #920) and caption reads: a DB error THROWS
    // instead of reading as "no row" (or missing content), so callers answer a retryable 503. Null still means
    // no row stored yet. Every row for this object/kind is matched by its canonical language tag so legacy
    // aliases (2- or 3-letter, mixed case) and the canonical new key all address the same track.
    async function readTrackStrict(objectId, lang, kind) {
        if (!db) return null;
        const rows = await db.prepare('SELECT lang, payload, updated_at, source_revision FROM audio_tracks WHERE object_id = ? AND kind = ?').all(objectId, kind);
        const raw = String(lang || '');
        const wantedCanonical = canonicalTrackLang(raw);
        const wantedKey = (wantedCanonical || raw).toLowerCase();
        const preferred = storedTrackLang(raw);
        let best = null;
        for (const row of rows || []) {
            const stored = String(row.lang ?? '');
            const storedCanonical = canonicalTrackLang(stored);
            let rank = null;
            if (stored === preferred) rank = 0;
            else if (stored.toLowerCase() === raw.toLowerCase()) rank = 1;
            else if (wantedCanonical && storedCanonical && storedCanonical.toLowerCase() === wantedKey) rank = 2;
            else if (!wantedCanonical && stored === raw) rank = 3;
            if (rank === null) continue;
            if (!best || rank < best.rank || (rank === best.rank && stored.localeCompare(best.lang) < 0)) best = { row, lang: stored, rank };
        }
        if (!best) return null;
        const row = best.row;
        return { payload: typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload, updated_at: row.updated_at, source_revision: row.source_revision || null, stored_lang: best.lang };
    }
    // Compare-and-swap store for that merge: the upsert lands only when the row still holds
    // the exact revision (updated_at + payload) the merge was computed from — an owner edit
    // in between makes it a no-op (changes 0) and the caller re-reads and re-merges.
    async function storeTrackCas(objectId, lang, kind, payload, expected, sourceRevision = null, retainScenes = false) {
        // The stamp is part of the compare-and-swap (FIX #931): a refresh whose generation
        // revision differs from the stored track's -- or that arrives unstamped -- must
        // neither land on a row it did not read nor keep the old proof over mixed bytes.
        // When no old scenes are retained the payload is wholly the incoming generation,
        // so its stamp carries; when owner scenes survive the merge, only an exact
        // revision match on both sides keeps a proof over the mixed bytes.
        const existingStamp = expected ? (expected.source_revision || null) : null;
        const stamp = !expected || !retainScenes ? (sourceRevision || null)
            : (sourceRevision && existingStamp === sourceRevision ? existingStamp : null);
        // Update the exact row read (a legacy key included): inserting a fresh canonical row
        // would bypass the CAS on an owner edit of that legacy row and hide it behind the new key.
        const key = expected && expected.stored_lang ? String(expected.stored_lang) : storedTrackLang(lang);
        const r = await db.prepare('INSERT INTO audio_tracks (object_id, lang, kind, payload, updated_at, source_revision) VALUES (?, ?, ?, ?, ?::timestamptz, ?) ON CONFLICT (object_id, lang, kind) DO UPDATE SET payload = EXCLUDED.payload, updated_at = EXCLUDED.updated_at, source_revision = EXCLUDED.source_revision WHERE audio_tracks.updated_at = ? AND audio_tracks.payload = ?::jsonb AND audio_tracks.source_revision IS NOT DISTINCT FROM ?')
            .run(objectId, key, kind, JSON.stringify(payload), new Date().toISOString(), stamp,
                expected ? String(expected.updated_at) : null, expected ? JSON.stringify(expected.payload) : null, existingStamp);
        return (r && r.changes) || 0;
    }
    // Every language with a stored track of this kind for the object (M31: Media probes this
    // to know which caption tracks exist before advertising any). Both the advertised language and
    // its source are canonicalized so a legacy row and its raw source tag match the default track.
    // A DB error throws so the route answers retryable 503 rather than pretending the inventory is empty.
    async function listTrackLangs(objectId, kind) {
        if (!db) return [];
        const rows = await db.prepare("SELECT lang, (payload::jsonb)->>'source_lang' AS source_lang FROM audio_tracks WHERE object_id = ? AND kind = ? ORDER BY lang ASC").all(objectId, kind);
        const byLang = new Map();
        for (const row of rows || []) {
            const rawLang = String(row.lang);
            const lang = canonicalTrackLang(rawLang);
            if (!lang) continue;   // never advertise a row no request can read
            const rawSource = row.source_lang ? String(row.source_lang) : null;
            const entry = { lang, source_lang: rawSource ? (canonicalTrackLang(rawSource) || rawSource) : null };
            const key = lang.toLowerCase();
            const prev = byLang.get(key);
            if (!prev || (entry.source_lang && !prev.source_lang)) byLang.set(key, entry);
        }
        return [...byLang.values()].sort((a, b) => a.lang.localeCompare(b.lang));
    }
    r.post('/v1/audio/transcribe', allow, async (req, res) => {
        const b = isObj(req.body) ? req.body : {};
        const objectId = cleanObjectId(b.object_id);
        if (!objectId) return bad(res, 'object_id must be a Media object id');
        const lang = cleanLang(b.lang ?? b.language, 'auto');
        if (!lang) return bad(res, 'lang must be a language like "en" or "pt-BR", or "auto"');
        if (b.words !== undefined && typeof b.words !== 'boolean') return bad(res, 'words must be true or false');
        if (b.start_sec != null && !(Number.isFinite(Number(b.start_sec)) && Number(b.start_sec) >= 0 && Number(b.start_sec) <= 36000)) {
            return bad(res, 'start_sec must be a number from 0 to 36000');
        }
        if (b.seconds != null) {
            const secs = Number(b.seconds);
            if (!Number.isInteger(secs) || secs < 1 || secs > 36000) return bad(res, 'seconds must be a whole number from 1 to 36000');
        }
        if (b.low_power !== undefined && typeof b.low_power !== 'boolean') return bad(res, 'low_power must be true or false');
        if (!await ensureReadable(req, res, objectId)) return;
        // Stable object reference: processing resolves current Media access and the signed URL, so the stored run
        // input carries no short-lived signature and the same idempotency key stays identical across re-signing.
        const input = { media_id: objectId, language: lang, words: b.words === true };
        if (b.start_sec != null) input.start_sec = Number(b.start_sec);
        if (b.seconds != null) input.seconds = Number(b.seconds);
        if (b.low_power === true) input.low_power = true;
        try {
            const run = await runOnce(req, res, 'live.media.transcribe', input);
            if (run.id) res.setHeader('X-OpenVibe-Run-Id', run.id);
            const out = run.output && typeof run.output === 'object' && typeof run.output.text === 'string' && Array.isArray(run.output.segments) ? run.output : null;
            if (!out) {
                // A stored transcript whose current Media access check withheld/denied its output must not look like an
                // empty successful transcript: preserve the access/unavailable outcome instead.
                try {
                    if (typeof runs.assertTranscriptOutput === 'function') await runs.assertTranscriptOutput(run.id);
                } catch (e) {
                    return fail(res, { status: (e && e.status) || 503, code: (e && e.code) || 'media.unavailable', message: (e && (e.detail || e.message)) || 'Media access check failed', runId: run.id });
                }
                return fail(res, { status: 503, code: 'transcript.unavailable', message: 'The transcript output is unavailable', runId: run.id });
            }
            const segments = out.segments;
            const text = out.text || segments.map((s) => String((s && s.text) || '').trim()).filter(Boolean).join(' ');
            return res.status(200).json({
                object_id: objectId,
                lang,
                language: typeof out.language === 'string' && out.language ? out.language : lang,
                text,
                segments,
                ...(out.floor ? { floor: out.floor } : {}),
                run_id: run.id || null,
            });
        } catch (e) { return fail(res, e); }
    });

    r.post('/v1/audio/descriptions', allow, async (req, res) => {
        const b = isObj(req.body) ? req.body : {};
        const objectId = cleanObjectId(b.object_id);
        if (!objectId) return bad(res, 'object_id must be a Media object id');
        const lang = cleanLang(b.lang, 'en');
        if (!lang || lang === 'auto') return bad(res, 'lang must be a language like "en" or "pt-BR"');
        const srcRev = cleanSourceRevision(b.source_revision);
        if (!srcRev.ok) return bad(res, 'source_revision must be the sha256 hex Live detail carries, or omitted');
        const grant = await ensureWritable(req, res, objectId, { pipelineTrack: true });
        if (!grant) return;
        const duration = Number.isFinite(+b.duration) && +b.duration > 0 ? +b.duration : 0;
        const events = b.events == null ? [] : b.events;
        if (!Array.isArray(events) || events.length > MAX_EVENTS) return bad(res, `events must be an array of at most ${MAX_EVENTS} classifier events`);
        const notes = b.scene_notes == null ? [] : b.scene_notes;
        if (!Array.isArray(notes) || notes.length > MAX_NOTES) return bad(res, `scene_notes must be an array of at most ${MAX_NOTES} notes`);
        // The owning-app pipeline exception covers SOUND cues only (Review 8): scene notes
        // and model consent are the owner's to supply, never the service's.
        if (grant === 'pipeline' && (notes.length || b.consent === true)) {
            return openaiError(res, 403, 'Sound descriptions from the owning-app pipeline carry no scene notes or consent: scene description needs the owner', 'media.not_writable');
        }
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
        let storedCues = cues;
        let storedScene = sceneMode;
        if (grant === 'pipeline' && db) {
            // A sounds refresh must never erase the owner's scene cues — atomically
            // (AI #920): merge from a strict read, write back compare-and-swap on the
            // revision read. A read error refuses the write (503, scenes untouched);
            // an owner edit landing between read and write fails the CAS, so the loop
            // re-reads and re-merges against the owner's newest scenes.
            let merged = null;
            for (let attempt = 0; attempt < 4 && !merged; attempt++) {
                let existing;
                try { existing = await readTrackStrict(objectId, lang, 'descriptions'); }
                catch (e) { log.warn(`[ai] descriptions merge read ${objectId}/${lang}: ${e && e.message}`); return storeFailed(res); }
                const keptScenes = existing && existing.payload && Array.isArray(existing.payload.cues)
                    ? existing.payload.cues.filter((c) => c && c.kind === 'scene')
                    : [];
                const candCues = [...cues, ...keptScenes].sort((x, y) => x.start - y.start || x.end - y.end);
                const candScene = existing && existing.payload && existing.payload.scene ? existing.payload.scene : sceneMode;
                let n = 0;
                try { n = await storeTrackCas(objectId, lang, 'descriptions', { cues: candCues, scene: candScene }, existing, srcRev.value, keptScenes.length > 0); }
                catch (e) { log.warn(`[ai] descriptions merge store ${objectId}/${lang}: ${e && e.message}`); return storeFailed(res); }
                if (n) merged = { cues: candCues, scene: candScene };
            }
            if (!merged) return storeFailed(res);
            storedCues = merged.cues;
            storedScene = merged.scene;
        } else if (!await storeTrack(objectId, lang, 'descriptions', { cues: storedCues, scene: storedScene }, srcRev.value)) return storeFailed(res);
        return res.status(200).json({ object_id: objectId, lang, cues: storedCues, scene: storedScene });
    });

    r.post('/v1/audio/translate', allow, async (req, res) => {
        const b = isObj(req.body) ? req.body : {};
        const objectId = cleanObjectId(b.object_id);
        if (!objectId) return bad(res, 'object_id must be a Media object id');
        const lang = cleanLang(b.lang, null);
        if (!lang || lang === 'auto') return bad(res, 'lang (the target language) is required, like "es" or "pt-BR"');
        const sourceLang = b.source_lang == null ? 'auto' : cleanLang(b.source_lang, 'auto');
        if (!sourceLang) return bad(res, 'source_lang must be a language or "auto"');
        const srcRev = cleanSourceRevision(b.source_revision);
        if (!srcRev.ok) return bad(res, 'source_revision must be the sha256 hex Live detail carries, or omitted');
        if (!await ensureReadable(req, res, objectId)) return;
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

        // Both paths store a track now (translated, or the source language itself below), so
        // both need write authority before anything is computed or stored. The source-language
        // registration may ride on the owning-app service's authority (M33); a translation may not.
        // Only an exact canonical language tag is the same language: a script or region change
        // (zh-Hant -> zh-Hans, en-GB -> en-US) must translate, never reuse the source text.
        const sameSourceLang = sourceLang !== 'auto' && sourceLang === lang;
        const isSourceTrack = sameSourceLang;
        if (!await ensureWritable(req, res, objectId, { pipelineTrack: isSourceTrack })) return;

        if (sameSourceLang) {
            // The source-language round trip (Review 5): registering the original captions IS
            // storing them, so this path writes the track (translation = the text itself) and
            // the language joins the object's caption inventory like any translation.
            const out = segments.map((s) => ({ ...s, translation: s.text }));
            if (!await storeTrack(objectId, lang, 'captions', { source_lang: sourceLang, segments: out }, srcRev.value)) return storeFailed(res);
            return res.status(200).json({
                object_id: objectId, lang, source_lang: sourceLang,
                segments: out,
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
                const run = await runOnce(req, res, 'ai.translate', { object_id: objectId, lang, source_lang: sourceLang, texts: chunk.map((s) => s.text) }, { chunk: runIds.length });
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
        if (!await storeTrack(objectId, lang, 'captions', { source_lang: sourceLang, segments: out }, srcRev.value)) return storeFailed(res);
        return res.status(200).json({ object_id: objectId, lang, source_lang: sourceLang, segments: out, runs: runIds });
    });

    r.post('/v1/audio/captions', allowCaptions, async (req, res) => {
        const b = isObj(req.body) ? req.body : {};
        const objectId = cleanObjectId(b.object_id);
        if (!objectId) return bad(res, 'object_id must be a Media object id');
        const lang = cleanLang(b.lang, 'en');
        if (!lang || lang === 'auto') return bad(res, 'lang must be a language like "en" or "pt-BR"');
        const kind = b.kind === 'descriptions' ? 'descriptions' : 'captions';
        if (req.mediaCaptionsGrant === true && kind !== 'captions') {
            return openaiError(res, 403, 'The Media caption-read grant reads stored translated captions only', 'media.not_readable');
        }
        const mediaRead = mediaAuthorizedRead(req, objectId);
        if (mediaRead.error) return openaiError(res, mediaRead.error[0], mediaRead.error[1], mediaRead.error[2]);
        if (mediaRead.internal !== true && !await ensureReadable(req, res, objectId)) return;
        let langs, found;
        try {
            langs = await listTrackLangs(objectId, kind);
            found = await readTrackStrict(objectId, lang, kind);
        } catch (e) {
            log.warn(`[ai] audio captions read ${objectId}/${lang}/${kind}: ${e && e.message}`);
            return openaiError(res, 503, 'the stored caption track could not be read; retry', 'track.read_failed');
        }
        if (!found) return res.status(200).json({ object_id: objectId, lang, kind, found: false, segments: [], cues: [], langs });
        const payload = found.payload;
        const valid = isObj(payload) && (kind === 'descriptions' ? validDescriptionCues(payload.cues) : validCaptionSegments(payload.segments));
        if (!valid) {
            log.warn(`[ai] audio captions malformed stored track ${objectId}/${lang}/${kind}`);
            return openaiError(res, 503, 'the stored caption track could not be read; retry', 'track.read_failed');
        }
        return res.status(200).json({
            object_id: objectId, lang, kind, found: true, updated_at: found.updated_at, source_revision: found.source_revision || null, langs,
            ...(kind === 'descriptions' ? { cues: payload.cues, scene: payload.scene || 'none' } : { source_lang: cleanLang(payload.source_lang, 'auto') || 'auto', segments: payload.segments }),
        });
    });

    return r;
}

module.exports = { audioLinesRouter };
