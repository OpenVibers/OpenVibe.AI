'use strict';
/**
 * The cover kit (12-11): a cover picture from a post's screenshots and its words, in OpenVibe's house look, for anyone
 * (POST /v1/images/covers, openvibe-sdk ai.images.cover). The owner: "use as many screenshots as we can … combined AI
 * analysis of all of them plus the blog text … a more artistic and consistent way across our posts … a multipurpose
 * modular reusable system … SDK and API enabled for all users".
 *
 *   1. the screenshots (up to 8: Media references, allow-listed URLs or data URLs) on one numbered contact sheet;
 *   2. the brief: one vision run (workflow ai.cover_brief, route cover.vision) reads the sheet with the title and the
 *      text and picks the hero shot, what part of it matters, up to two supporting shots, three colours and a motif;
 *   3. the art: an image model's background when one is switched on (workflow ai.image), else OpenVibe's drawn one;
 *   4. the drawing (compose.js): one house layout, so every cover reads as part of a set.
 * A brief that fails still makes a cover (the first shot as the hero, the house colours): a cover never waits on a model.
 */
const { MOTIFS, SIZES, paletteOf, drawnArt, contactSheet, compose } = require('./compose');
const { AiError } = require('../util');

const MAX_IMAGES = 8;
const ART = new Set(['auto', 'drawn', 'ai']);
const text = (v, n) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);

/** The request, checked: what the kit reads and nothing else. */
function readRequest(b) {
    if (!b || typeof b !== 'object') throw new AiError(400, 'input.invalid', 'send a JSON object');
    const title = text(b.title, 200);
    if (!title) throw new AiError(400, 'input.invalid', 'title is required');
    const images = Array.isArray(b.images) ? b.images : [];
    if (!images.length) throw new AiError(400, 'input.invalid', 'images needs at least one screenshot');
    if (images.length > MAX_IMAGES) throw new AiError(400, 'input.invalid', `at most ${MAX_IMAGES} images`);
    const refs = images.map((im, i) => {
        if (!im || typeof im !== 'object') throw new AiError(400, 'input.invalid', `images[${i}] must be an object`);
        const ref = {};
        if (typeof im.url === 'string' && im.url) ref.url = im.url.slice(0, 2048);
        else if (typeof im.data_url === 'string' && im.data_url) ref.data_url = im.data_url;
        else if (im.media && typeof im.media === 'object' && /^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(im.media.media_id || ''))) ref.media = { media_id: im.media.media_id, ...(im.media.variant ? { variant: String(im.media.variant).slice(0, 40) } : {}) };
        else throw new AiError(400, 'input.invalid', `images[${i}] needs url, data_url or media`);
        return { ref, caption: text(im.caption, 200) };
    });
    const size = b.size == null ? '1600x900' : String(b.size);
    if (!SIZES[size]) throw new AiError(400, 'input.invalid', `size is one of ${Object.keys(SIZES).join(', ')}`);
    const art = b.art == null ? 'auto' : String(b.art);
    if (!ART.has(art)) throw new AiError(400, 'input.invalid', 'art is auto, drawn or ai');
    const motif = b.motif == null ? null : String(b.motif);
    if (motif && !MOTIFS.includes(motif)) throw new AiError(400, 'input.invalid', `motif is one of ${MOTIFS.join(', ')}`);
    const palette = b.palette == null ? null : (Array.isArray(b.palette) ? b.palette.slice(0, 3).map(String) : null);
    if (b.palette != null && (!palette || palette.some((c) => !/^#[0-9a-f]{6}$/i.test(c)))) throw new AiError(400, 'input.invalid', 'palette is up to three #rrggbb colours');
    return { title, text: String(b.text == null ? '' : b.text).slice(0, 12000), refs, size, art, motif, palette, seed: text(b.seed, 80) || title };
}

/** The brief, whatever the model said: indexes in range, a focus box that keeps most of the shot, colours, a motif. */
function normalizeBrief(raw, { count, palette = null, motif = null }) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const idx = (n) => { const i = Math.round(Number(n)) - 1; return Number.isInteger(i) && i >= 0 && i < count ? i : null; };
    const hero = idx(r.hero) == null ? 0 : idx(r.hero);
    const supporting = [];
    for (const n of Array.isArray(r.supporting) ? r.supporting : []) {
        const i = idx(n);
        if (i != null && i !== hero && !supporting.includes(i) && supporting.length < 2) supporting.push(i);
    }
    // The model's own choice stands (even none); without an answer, the next shots support the hero.
    if (!Array.isArray(r.supporting)) for (let i = 0; supporting.length < Math.min(2, count - 1) && i < count; i++) if (i !== hero && !supporting.includes(i)) supporting.push(i);
    const num = (v, d) => (Number.isFinite(Number(v)) ? Math.max(0, Math.min(1, Number(v))) : d);
    const f = r.focus && typeof r.focus === 'object' ? r.focus : {};
    const focus = { x: num(f.x, 0), y: num(f.y, 0), w: Math.max(0.4, num(f.w, 1)), h: Math.max(0.4, num(f.h, 1)) };
    return {
        hero: hero + 1,
        supporting: supporting.map((i) => i + 1),
        focus,
        palette: paletteOf(palette || r.palette),
        motif: motif || (MOTIFS.includes(r.motif) ? r.motif : 'nodes'),
        subject: text(r.subject, 200),
        mood: text(r.mood, 60),
        alt: text(r.alt, 240),
    };
}

/** What an image model should paint behind the screenshots: the subject's mood in the brief's colours, never text. */
function artPrompt(brief, title) {
    return [
        `Abstract background art for a cover about: ${brief.subject || title}.`,
        brief.mood ? `Mood: ${brief.mood}.` : '',
        `Colours: ${brief.palette[0]} and ${brief.palette[1]} glowing over a deep ${brief.palette[2]} base.`,
        `A subtle ${brief.motif} motif. Soft depth, cinematic light, generous empty space in the middle.`,
        'No text, no letters, no logos, no user interface, no people.',
    ].filter(Boolean).join(' ');
}

const TERMINAL = new Set(['succeeded', 'cached', 'failed', 'cancelled']);
// What the image run's error says about the art: these mean no image model can take the work at all.
const NO_IMAGE_MODEL = new Set(['route.unavailable', 'workflow.not_found', 'task.not_found', 'ai.resting']);

/** Why the drawn background was used when the caller asked for an image model's. */
function artNoteOf(r, err) {
    const code = (r && r.error && r.error.code) || (err && err.code) || null;
    if (r && r.pending) return 'the image model is still running and its picture was not waited for; the drawn background was used';
    if (r && r.late) return 'the image model did not answer in time, so it was stopped; the drawn background was used';
    if (code && NO_IMAGE_MODEL.has(code)) return 'no image model is switched on; the drawn background was used';
    if (code) return `the image model failed (${String(code).slice(0, 80)}); the drawn background was used`;
    if (r && ['succeeded', 'cached'].includes(r.status)) return 'the image model sent no picture; the drawn background was used';
    return 'the image model failed; the drawn background was used';
}

function createCovers({ runs, fetcher, log = console, waitMs = 120000 }) {
    /**
     * One run, waited for. A run still going when the wait ends (runs.wait caps it at the service's longest wait) is
     * cancelled: the cover never uses its answer, and a cancelled run settles what it already cost, so that cost is in
     * the cover's cost_usd. A run whose cancel did not take is marked pending: its cost is not known yet.
     * A wait that failed (or found nothing) after the run was made says nothing about the run: it is treated like a
     * run still going (stopped, else pending), never as one that cost nothing.
     */
    async function run(workflow, input, principal, trace) {
        const created = await runs.create({ workflow, input }, principal, { trace });
        const id = (created && created.run && created.run.id) || (created && created.id) || null;
        let r = null;
        try {
            r = await runs.wait(created, waitMs);
        } catch (err) {
            if (!id) throw err;
            if (log && log.warn) log.warn(`[covers] ${id}: the wait failed: ${err.message}`);
        }
        if (r && TERMINAL.has(r.status)) return r;
        if (!r) {
            if (!id) return r;
            r = { id, status: 'unknown', usage: null };
        }
        let ended = null;
        try {
            ended = await runs.cancel(r.id, principal, { trace });
        } catch (err) {
            if (log && log.warn) log.warn(`[covers] ${r.id}: the cancel did not take: ${err.message}`);
            try { ended = await runs.get(r.id); } catch { ended = null; }
        }
        if (ended && TERMINAL.has(ended.status)) return { ...ended, late: ended.status === 'cancelled' };
        return { ...r, late: true, pending: true };
    }
    const ok = (r) => r && ['succeeded', 'cached'].includes(r.status);
    const costOf = (r) => (r && r.usage && Number(r.usage.cost_usd)) || 0;

    /** A cover: { image: { b64, mime, width, height }, brief, art, cost_usd, runs }. */
    async function make(body, principal, { trace } = {}) {
        const req = readRequest(body);
        const [W, H] = SIZES[req.size];
        const shots = [];
        for (const { ref } of req.refs) {
            const img = await fetcher.loadImage({ ...ref, max_width: 1800 });
            shots.push(Buffer.from(img.base64, 'base64'));
        }
        const used = []; const pending = []; let cost = 0;
        const count = (r) => { used.push(r.id); if (r.pending) pending.push(r.id); else cost += costOf(r); };

        let raw = null;
        try {
            const sheet = await contactSheet(shots);
            const captions = req.refs.map((r, i) => (r.caption ? `${i + 1}: ${r.caption}` : '')).filter(Boolean).join('\n');
            const r = await run('ai.cover_brief', {
                image: { data_url: `data:image/jpeg;base64,${sheet.toString('base64')}` },
                title: req.title, text: req.text.slice(0, 6000), captions, count: shots.length,
            }, principal, trace);
            count(r);
            if (ok(r)) raw = r.output;
        } catch (err) {
            if (log && log.warn) log.warn(`[covers] brief: ${err.message}`);
        }
        const brief = normalizeBrief(raw, { count: shots.length, palette: req.palette, motif: req.motif });

        let art = null; let artKind = 'drawn'; let artNote = null;
        if (req.art !== 'drawn') {
            let r = null;
            try {
                const size = W >= H ? '1536x1024' : (W === H ? '1024x1024' : '1024x1536');
                r = await run('ai.image', { prompt: artPrompt(brief, req.title), size }, principal, trace);
                count(r);
                const first = ok(r) && r.output && Array.isArray(r.output.images) ? r.output.images[0] : null;
                if (first && first.b64) { art = Buffer.from(first.b64, 'base64'); artKind = 'ai'; }
                else artNote = artNoteOf(r, null);
            } catch (err) {
                if (log && log.warn) log.warn(`[covers] art: ${err.message}`);
                artNote = artNoteOf(r, err);
            }
        }
        if (!art) art = drawnArt({ width: W, height: H, palette: brief.palette, motif: brief.motif, seed: req.seed });

        const hero = shots[brief.hero - 1];
        const supports = brief.supporting.map((n) => shots[n - 1]);
        let out;
        try {
            out = await compose({ width: W, height: H, art, hero, supports, focus: brief.focus });
        } catch (err) {
            const e = new AiError(422, 'source.invalid', `a screenshot could not be drawn: ${err.message}`);
            if (!pending.length) e.costUsd = cost;   // a cost still pending is never told as known
            throw e;
        }
        return {
            image: { b64: out.toString('base64'), mime: 'image/webp', width: W, height: H },
            brief, art: artKind, ...(req.art === 'ai' && artKind !== 'ai' ? { art_note: artNote || artNoteOf(null, null) } : {}),
            cost_usd: Math.round(cost * 1e6) / 1e6, runs: used, ...(pending.length ? { cost_pending: pending } : {}),
        };
    }

    return { make };
}

module.exports = { createCovers, readRequest, normalizeBrief, artPrompt, artNoteOf, MAX_IMAGES };
