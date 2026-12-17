'use strict';
/**
 * Audio descriptions, grounded (steps 4–5 of the speech map, M26): the logic Live grew for its
 * VOD description tracks, behind the Exchange route (POST /v1/audio/descriptions) so every
 * service describes the same way. Two halves, both pure:
 *
 *   Sound cues: classifier events (YAMNet labels + confidences from the caller's pipeline —
 *   the classifier itself stays where the audio is decoded) become short bracketed tags, each
 *   from a short list above its own bar, bursts merged. Nothing is written by a model, so
 *   nothing can be invented. Ported from Live's server/ai/sound-captions.js (+ clip-score's
 *   rareSounds), bars unchanged.
 *
 *   Scene cues: scene notes (what a frame shows, written by the caller's scene pipeline)
 *   become description lines fitted into real silences between speech. Ported from Live's
 *   server/ai/descriptions.js placement. The platform line travels with it: a note that says
 *   a moment shows sex acts or pornography (or a child with nudity — always blocked) removes
 *   every scene cue; sounds are classifier tags, not prose, and stay.
 *
 * Times are the object's own seconds. Consent for the model's scene rewriting is the route's
 * `consent` flag (the caller service asserts it may have the object described); without it
 * only the grounded sound cues come back.
 */

// ── The explicit-content gate (ported from Live's server/ai/explicit.js classifyText) ──
// Sex acts and pornography are never described; nudity and body words are not in this (nudity
// is allowed — the owner, 2026-10-31). A child together with nudity is always sexual content
// involving a minor. Only the pure classifier is ported; Live's reporting side stays in Live.
const EXPLICIT = /\b(?:sexual(?:ly)?\s+(?:acts?|activity|intercourse)|sex\s+acts?|having\s+sex|(?:pornographic|sexually\s+explicit|explicit\s+adult)\s+(?:content|material|footage|scenes?|imagery|videos?|acts?)|adult\s+(?:films?|videos?)|porn(?:o|ography|ographic)?|masturbat\w*|intercourse|oral\s+sex|penetrat\w*)\b/i;
const MINOR = /\b(?:child(?:ren)?|kids?|minors?|teen(?:age(?:rs?)?|s)?|toddlers?|bab(?:y|ies)|infants?|boys?|girls?|underage)\b/i;
const NUDE = /\b(?:naked|nude|nudity|undress(?:ed|ing)?|topless|bottomless|genital(?:s|ia)?|penis(?:es)?|vaginas?|vulvas?|breasts?|nipples?)\b/i;
function classifyText(...texts) {
    const all = texts.filter((t) => t != null).map(String).join('\n').trim();
    if (!all) return 'fine';
    if (MINOR.test(all) && NUDE.test(all)) return 'minor_sexual';
    if (EXPLICIT.test(all)) return 'sex_acts';
    return 'fine';
}
const isExplicit = (...texts) => classifyText(...texts) !== 'fine';

// ── Sound cues (ported from Live's sound-captions.js) ──
// [label pattern, tag, minimum confidence, only where rare in the object]
const TAGS = [
    [/^(laughter|giggle|chuckle, chortle|belly laugh|snicker|baby laughter)$/i, 'laughter', 0.7, false],
    [/^(applause|clapping)$/i, 'applause', 0.7, false],
    [/^(cheering|crowd|children shouting)$/i, 'cheering', 0.7, false],
    [/^whistling$/i, 'whistling', 0.75, false],
    [/^(crying, sobbing|baby cry, infant cry|whimper)$/i, 'crying', 0.75, false],
    [/^screaming$/i, 'screaming', 0.8, false],
    [/^(dog|bark|yip|howl|bow-wow)$/i, 'dog barking', 0.8, false],
    [/^(cat|meow|purr)$/i, 'cat meowing', 0.8, false],
    [/^(doorbell|ding-dong)$/i, 'doorbell', 0.8, false],
    [/^(telephone bell ringing|ringtone)$/i, 'phone ringing', 0.8, false],
    [/^(siren|police car \(siren\)|ambulance \(siren\)|fire engine, fire truck \(siren\)|civil defense siren)$/i, 'siren', 0.8, false],
    [/^explosion$/i, 'explosion', 0.85, true],
    [/^(gunshot, gunfire|machine gun|fusillade)$/i, 'gunfire', 0.85, true],
];
const MERGE_GAP = 4;
const MIN_LEN = 1.5;
const MAX_LEN = 6;
const MUSIC_LEN = 3;

function tagOf(label) {
    const l = String(label || '').trim();
    for (const [re, tag, min, rareOnly] of TAGS) if (re.test(l)) return { tag, min, rareOnly };
    return null;
}
function rareLabels(events, spanSec, perHour = 12) {
    const hours = Math.max(0.25, (Number(spanSec) || 0) / 3600);
    const count = new Map();
    for (const e of events || []) { const k = String((e && e.label) || ''); count.set(k, (count.get(k) || 0) + 1); }
    return new Set([...count.keys()].filter((k) => (count.get(k) || 0) / hours <= perHour));
}

/** Classifier events → sound cues [{ start, end, kind:'sound', sound }]. */
function soundCues(events, { spanSec = 0 } = {}) {
    const list = (Array.isArray(events) ? events : []).filter((e) => e && Number.isFinite(Number(e.start_sec)));
    let span = Number(spanSec);
    if (!(span > 0)) {
        const times = list.map((e) => Number(e.start_sec) || 0);
        span = times.length ? Math.max(...times) - Math.min(...times) : 0;
    }
    const rare = rareLabels(list, span);
    const raw = [];
    for (const e of list) {
        const start = Math.max(0, Number(e.start_sec));
        const end = Number.isFinite(Number(e.end_sec)) && Number(e.end_sec) > start ? Number(e.end_sec) : start + MIN_LEN;
        if (String(e.label || '') === 'Music') {
            if (Number(e.confidence || 0) >= 0.5) raw.push({ start, end: start + MUSIC_LEN, sound: 'music' });
            continue;
        }
        const t = tagOf(e.label);
        if (!t || Number(e.confidence || 0) < t.min) continue;
        if (t.rareOnly && !rare.has(String(e.label || ''))) continue;
        raw.push({ start, end, sound: t.tag });
    }
    raw.sort((a, b) => a.start - b.start || a.sound.localeCompare(b.sound));
    const out = [];
    const last = new Map();
    for (const c of raw) {
        const prev = last.get(c.sound);
        if (prev && c.start - prev.end <= MERGE_GAP && c.sound !== 'music') {
            prev.end = Math.min(prev.start + MAX_LEN, Math.max(prev.end, c.end));
            continue;
        }
        if (prev && c.sound === 'music' && c.start - prev.end <= MERGE_GAP) continue;
        const cue = { start: c.start, end: Math.min(c.start + MAX_LEN, Math.max(c.start + MIN_LEN, c.end)), sound: c.sound };
        out.push(cue);
        last.set(c.sound, cue);
    }
    return out.map((c) => ({ start: Math.round(c.start * 100) / 100, end: Math.round(c.end * 100) / 100, kind: 'sound', sound: c.sound }));
}

// ── Scene cues (ported from Live's descriptions.js placement) ──
const CHARS_PER_SEC = 13;
const MIN_CUE_SEC = 2;
const MAX_CUE_SEC = 8;
const GAP_PAD_SEC = 0.35;
const MAX_SHIFT_SEC = 20;

function plainText(value) {
    let text = String(value == null ? '' : value).trim();
    if (text.startsWith('{')) {
        try {
            const o = JSON.parse(text);
            text = String((o && (o.description || o.text || o.caption)) || text);
        } catch { /* not JSON, keep it */ }
    }
    return text.replace(/<[^>]*>/g, ' ')
        .replace(/-->/g, '→')
        .replace(/\s+/g, ' ')
        .trim();
}

function speechSpans(rows) {
    const out = [];
    for (const r of (Array.isArray(rows) ? rows : [])) {
        const start = Math.max(0, Number(r.start) || 0);
        const end = Math.max(start + 0.2, Number(r.end == null ? r.end_sec : r.end) || start + 2);
        const last = out[out.length - 1];
        if (last && start <= last.end + 0.5) last.end = Math.max(last.end, end);
        else out.push({ start, end });
    }
    return out.sort((a, b) => a.start - b.start);
}

function gapStart(at, length, spans, duration, minStart = 0) {
    const gaps = [];
    let cursor = Math.max(0, Number(minStart) || 0);
    for (const s of (spans || [])) {
        const end = Math.max(cursor, s.start - GAP_PAD_SEC);
        if (end - cursor >= length) gaps.push({ start: cursor, end });
        cursor = Math.max(cursor, s.end + GAP_PAD_SEC);
    }
    if (duration - cursor >= length) gaps.push({ start: cursor, end: duration });
    const note = Math.max(0, Number(at) || 0);
    const place = (g) => Math.min(g.end - length, Math.max(g.start, note));
    let best = null, bestD = Infinity;
    for (const g of gaps) {
        if (g.end <= note + 0.01) continue;
        const start = place(g);
        const d = Math.abs(start - note);
        if (d < bestD) { bestD = d; best = start; }
    }
    if (best == null) {
        for (const g of gaps) {
            if (g.start >= note) continue;
            const start = place(g);
            const d = Math.abs(start - note);
            if (d < bestD) { bestD = d; best = start; }
        }
    }
    return best == null ? null : Math.round(best * 1000) / 1000;
}

/**
 * Scene notes + speech spans + duration → description cues [{ start, end, kind:'scene', text }].
 * Any explicit note removes every scene cue (the platform line); duplicate lines collapse.
 */
function sceneCues(notes, speech, duration) {
    const total = Number(duration) || 0;
    if (!(total > 0)) return [];
    const list = Array.isArray(notes) ? notes : [];
    if (list.some((n) => isExplicit(plainText(n && n.text)))) return [];
    const spans = speechSpans(speech);
    const seen = new Set();
    const picked = [];
    const ordered = list
        .map((n) => ({ at: Math.max(0, Number(n && n.at) || 0), text: plainText(n && n.text) }))
        .filter((n) => n.text && !isExplicit(n.text))
        .sort((a, b) => a.at - b.at);
    let lastEnd = 0;
    for (const note of ordered) {
        if (picked.length >= 120) break;
        const key = note.text.toLowerCase();
        if (seen.has(key)) continue;
        const length = Math.min(MAX_CUE_SEC, Math.max(MIN_CUE_SEC, note.text.length / CHARS_PER_SEC));
        const near = Math.min(total - 0.05, note.at);
        for (let attempt = 0; attempt < 3; attempt++) {
            const candidate = attempt === 0 ? near : near + attempt * MAX_SHIFT_SEC / 3;
            const start = gapStart(candidate, length, spans, total, lastEnd + (picked.length ? 0.2 : 0));
            if (start == null || Math.abs(start - near) > MAX_SHIFT_SEC) break;
            const end = Math.min(total - 0.05, start + length);
            if (end - start < MIN_CUE_SEC - 0.05) break;
            picked.push({ start: Math.round(start * 1000) / 1000, end: Math.round(end * 1000) / 1000, kind: 'scene', text: note.text });
            seen.add(key);
            lastEnd = end;
            break;
        }
    }
    return picked;
}

module.exports = { soundCues, sceneCues, tagOf, isExplicit, classifyText, plainText, TAGS };
