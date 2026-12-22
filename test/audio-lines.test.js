'use strict';
// The audio description + translation routes (M26 steps 4–5) over a fake runs service: grounded
// sound cues with no model at all, scene notes through consent + the model, the explicit-note
// line, same-language passthrough, per-object/language chunked translation runs, and the run
// failure mapping. The pure shaping is asserted directly too.
const assert = require('assert');
const http = require('http');
const express = require('express');
const desc = require('../server/providers/descriptions');
const { audioLinesRouter } = require('../server/api/audio-lines');

const OID = 'med_0123456789ABCDEFGHJKMNPQRS';

function fakeDb({ failRun = false, failReadOnce = false, interfere = null } = {}) {
    const rows = new Map();
    let readFailed = false;
    let interfered = false;
    return {
        rows,
        prepare(sql) {
            return {
                async run(objectId, lang, kind, payload, updatedAt, ...rest) {
                    if (failRun) throw new Error('store is down');
                    const key = `${objectId}|${lang}|${kind}`;
                    // The CAS sounds merge (AI #920): lands only on the exact revision read;
                    // `interfere` simulates an owner edit landing between that read and this write.
                    const expectedUpdatedAt = rest[1]; const expectedPayload = rest[2]; const expectedStamp = rest[3] || null;
                    if (rest.length === 4) {
                        if (!interfered && interfere) { interfered = true; interfere(rows, key); }
                        const cur = rows.get(key);
                        // Postgres INSERT ... ON CONFLICT: a missing row is inserted even when the
                        // read it came from expected an existing one; the WHERE only checks a real conflict.
                        if (!cur) {
                            rows.set(key, { payload, updated_at: '2026-12-17T00:00:00Z', source_revision: rest[0] || null });
                            return { changes: 1 };
                        }
                        const curPayload = typeof cur.payload === 'string' ? JSON.parse(cur.payload) : cur.payload;
                        const expPayload = typeof expectedPayload === 'string' ? JSON.parse(expectedPayload) : expectedPayload;
                        const match = expectedUpdatedAt === null
                            ? false
                            : cur.updated_at === expectedUpdatedAt && JSON.stringify(curPayload) === JSON.stringify(expPayload) && ((cur.source_revision || null) === expectedStamp);
                        if (!match) return { changes: 0 };
                        rows.set(key, { payload, updated_at: '2026-12-17T00:00:00Z', source_revision: rest[0] || null });
                        return { changes: 1 };
                    }
                    rows.set(key, { payload, updated_at: '2026-12-17T00:00:00Z', source_revision: rest[0] || null });
                    return { changes: 1 };
                },
                async get(objectId, lang, kind) {
                    if (failReadOnce && !readFailed) { readFailed = true; throw new Error('read is down'); }
                    return rows.get(`${objectId}|${lang}|${kind}`) || null;
                },
                async all(objectId, kind) {
                    if (failReadOnce && !readFailed) { readFailed = true; throw new Error('read is down'); }
                    return [...rows.entries()]
                        .filter(([k]) => k.startsWith(`${objectId}|`) && k.endsWith(`|${kind}`))
                        .map(([k, v]) => {
                            const lang = k.split('|')[1];
                            let payload = v.payload;
                            try { payload = typeof payload === 'string' ? JSON.parse(payload) : payload; } catch { /* malformed JSON is checked by the route */ }
                            return { ...v, lang, source_lang: payload && typeof payload === 'object' ? (payload.source_lang || null) : null };
                        })
                        .sort((a, b) => a.lang.localeCompare(b.lang));
                },
            };
        },
    };
}

async function startWorld({ failWorkflow = null, failStore = false, failReadOnce = false, interfere = null, withDb = false, principal = null, objectOwner = undefined, objectShape = undefined, accessAllowed = null, accessThrows = null, objectThrows = null } = {}) {
    const created = [];
    let seq = 0;
    const runs = {
        async create(body, principal, opts = {}) {
            const id = `run_${++seq}`;
            created.push({ id, body, opts });
            return { created: true, id };
        },
        async wait(c) {
            const rec = created.find((x) => x.id === c.id);
            if (failWorkflow && rec.body.workflow === failWorkflow) {
                return { id: c.id, status: 'failed', error: { code: 'run.failed', detail: 'boom' }, usage: { attempts: 1, cost_usd: 0 } };
            }
            if (rec.body.workflow === 'ai.describe') {
                return { id: c.id, status: 'succeeded', output: { lines: rec.body.input.texts.map((t) => `Described: ${t}`) }, usage: { attempts: 1, cost_usd: 0.001 } };
            }
            if (rec.body.workflow === 'ai.translate') {
                return { id: c.id, status: 'succeeded', output: { translations: rec.body.input.texts.map((t) => `ES:${t}`) }, usage: { attempts: 1, cost_usd: 0.001 } };
            }
            if (rec.body.workflow === 'live.media.transcribe') {
                return { id: c.id, status: 'succeeded', output: {
                    text: 'hello world',
                    language: rec.body.input.language === 'auto' ? 'en' : rec.body.input.language,
                    segments: [{ start: 0, end: 1, text: 'hello', ...(rec.body.input.words ? { words: [{ start: 0, end: 0.5, text: 'hello' }] } : {}) }, { start: 1, end: 2, text: 'world' }],
                }, usage: { attempts: 1, cost_usd: 0.002 } };
            }
            throw new Error(`unexpected workflow ${rec.body.workflow}`);
        },
        async explained(run) { return { ...run, explained: true }; },
    };
    let currentPrincipal = principal;
    const auth = { appOrCap: () => (req, _res, next) => { req.principal = currentPrincipal || { kind: 'service', subject: { type: 'service', id: 'ai' } }; req.ov = {}; next(); } };
    const app = express();
    app.use(express.json({ limit: '4mb' }));
    // Media decides readability (the router asks as the run's owner): this object reads, any other
    // med_ id 404s — the review's access-binding checks ride on that line.
    const mediaCalls = { access: [], download: [], object: [] };
    const mediaStore = {
        async access(id, opts = {}) {
            mediaCalls.access.push({ id: String(id), owner: opts.owner || null });
            if (accessThrows) throw accessThrows;
            if (String(id) !== OID) return false;
            if (typeof accessAllowed === 'function') return Boolean(await accessAllowed(String(id), opts.owner || null));
            return accessAllowed !== false;
        },
        async downloadUrl(id, opts = {}) {
            mediaCalls.download.push({ id: String(id), owner: opts.owner || null });
            if (String(id) === OID) return 'https://media.test/signed';
            throw Object.assign(new Error('not readable'), { status: 404, code: 'media.not_readable' });
        },
        async object(id, opts = {}) {
            mediaCalls.object.push({ id: String(id), owner: opts.owner || null });
            if (objectThrows) throw objectThrows;
            if (String(id) !== OID) throw Object.assign(new Error('not found'), { status: 404, code: 'media.not_found' });
            if (objectShape !== undefined) return objectShape;
            return { id: OID, app_id: 'ai', owner: { subject: objectOwner === undefined ? null : objectOwner } };
        },
    };
    const database = withDb ? fakeDb({ failRun: failStore, failReadOnce, interfere }) : null;
    app.use(audioLinesRouter({ runs, auth, config: { runs: { maxWaitMs: 1000 } }, log: { warn: () => {} }, mediaStore, ...(database ? { db: database } : {}) }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (path, body, headers = {}) => {
        const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
        return { status: r.status, body: await r.json().catch(() => null), runId: r.headers.get('x-openvibe-run-id') };
    };
    return { created, call, mediaCalls, db: database, setPrincipal: (pr) => { currentPrincipal = pr; }, close: () => new Promise((r) => server.close(r)) };
}

(async () => {
    // Pure shaping: bursts merge, bars hold, rare-only rarities gate on rarity.
    const burst = desc.soundCues([
        { start_sec: 10, end_sec: 12, label: 'Laughter', confidence: 0.9 },
        { start_sec: 13, end_sec: 15, label: 'Chuckle, chortle', confidence: 0.8 },
        { start_sec: 20, end_sec: 21, label: 'Applause', confidence: 0.5 },
        { start_sec: 30, end_sec: 35, label: 'Music', confidence: 0.9 },
        { start_sec: 36, end_sec: 40, label: 'Music', confidence: 0.9 },
    ], { spanSec: 3600 });
    assert.strictEqual(burst.length, 2, `burst merges, low applause drops, music once (${JSON.stringify(burst)})`);
    assert.strictEqual(burst[0].sound, 'laughter');
    assert.ok(burst[0].end - burst[0].start <= 6, 'a burst cue is at most 6 s');
    assert.strictEqual(burst[1].sound, 'music');
    assert.strictEqual(desc.isExplicit('kids in swimsuits at the beach'), false, 'children without nudity words is fine');
    assert.strictEqual(desc.isExplicit('a naked child waves'), true, 'a child with nudity is always blocked');
    assert.strictEqual(desc.isExplicit('a naked statue in the square'), false, 'adult nudity is allowed');
    const placed = desc.sceneCues(
        [{ at: 10, text: 'The streamer picks up a guitar' }],
        [{ start: 0, end: 8 }, { start: 22, end: 30 }],
        60);
    assert.strictEqual(placed.length, 1, 'the note is placed');
    assert.ok(placed[0].start >= 8.35 && placed[0].end <= 22, `the cue sits in the silence (${placed[0].start}..${placed[0].end})`);

    // Transcribe: one Media object through its authorized signed bytes URL and live.media.transcribe.
    {
        const w = await startWorld();
        let r = await w.call('/v1/audio/transcribe', { object_id: OID, lang: 'auto', words: true, start_sec: 1, seconds: 30 });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.object_id, OID);
        assert.strictEqual(r.body.lang, 'auto');
        assert.strictEqual(r.body.language, 'en');
        assert.strictEqual(r.body.text, 'hello world');
        assert.deepStrictEqual(r.body.segments[0].words, [{ start: 0, end: 0.5, text: 'hello' }]);
        assert.ok(r.body.run_id);
        assert.strictEqual(w.created.length, 1);
        assert.strictEqual(w.created[0].body.workflow, 'live.media.transcribe');
        assert.deepStrictEqual(w.created[0].body.input, { media_id: OID, language: 'auto', words: true, start_sec: 1, seconds: 30 });
        assert.ok(!('media_url' in w.created[0].body.input), 'the stored run input carries the stable object id, never a signed URL');
        assert.deepStrictEqual(w.mediaCalls.access, [{ id: OID, owner: null }], 'Media access was asked as the requester before any run');
        assert.strictEqual(w.mediaCalls.download.length, 0, 'the route does not sign a URL before the run');
        r = await w.call('/v1/audio/transcribe', { object_id: OID, language: 'pt-BR' });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(w.created[1].body.input.language, 'pt-br');
        assert.strictEqual(w.created[1].body.input.words, false);
        assert.strictEqual((await w.call('/v1/audio/transcribe', { lang: 'en' })).status, 400, 'object_id is required');
        assert.strictEqual((await w.call('/v1/audio/transcribe', { object_id: OID, lang: 'auto!' })).status, 400, 'malformed lang refused');
        assert.strictEqual((await w.call('/v1/audio/transcribe', { object_id: OID, words: 'yes' })).status, 400, 'words must be boolean');
        assert.strictEqual((await w.call('/v1/audio/transcribe', { object_id: OID, start_sec: -1 })).status, 400);
        const beforeBadSeconds = w.created.length;
        assert.strictEqual((await w.call('/v1/audio/transcribe', { object_id: OID, seconds: 36001 })).status, 400);
        assert.strictEqual((await w.call('/v1/audio/transcribe', { object_id: OID, seconds: 0.4 })).status, 400, 'a subsecond limit is refused, never rounded to no limit');
        assert.strictEqual((await w.call('/v1/audio/transcribe', { object_id: OID, seconds: 0 })).status, 400, 'zero is not a duration bound');
        assert.strictEqual(w.created.length, beforeBadSeconds, 'invalid bounds create no run');
        assert.strictEqual((await w.call('/v1/audio/transcribe', { object_id: 'med_01JAB2C3D4E5F6G7H8J9K0MNPR' })).status, 404, 'an unreadable object is refused before any run');
        // The same idempotency key gets the same stable object input on every request, even though a fresh signed URL
        // would differ each time; no short-lived signature is stored in the run input.
        let r1 = await w.call('/v1/audio/transcribe', { object_id: OID, lang: 'en' }, { 'idempotency-key': 'same-key-123' });
        let r2 = await w.call('/v1/audio/transcribe', { object_id: OID, lang: 'en' }, { 'idempotency-key': 'same-key-123' });
        assert.strictEqual(r1.status, 200); assert.strictEqual(r2.status, 200);
        assert.deepStrictEqual(w.created.at(-2).body.input, w.created.at(-1).body.input, 'the same object request keeps an identical input across calls');
        assert.deepStrictEqual(w.created.at(-1).body.input, { media_id: OID, language: 'en', words: false });
        await w.close();
        const failed = await startWorld({ failWorkflow: 'live.media.transcribe' });
        assert.strictEqual((await failed.call('/v1/audio/transcribe', { object_id: OID })).status, 503, 'a failed transcription run maps to 503');
        await failed.close();
    }

    // App-granted AI call: Media access is asked as the requester (the verified person on the app token), never as
    // the AI service, and a refused object stops before any transcription run starts.
    {
        const VICTIM = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPR';
        const APP = { kind: 'app', sub: 'app:app_01JAB2C3D4E5F6G7H8J9K0MNPQ', subject: { type: 'project', id: 'prj_01JAB2C3D4E5F6G7H8J9K0MNPQ' }, appId: 'app_01JAB2C3D4E5F6G7H8J9K0MNPQ', projectId: 'prj_01JAB2C3D4E5F6G7H8J9K0MNPQ', env: 'production', onBehalfOf: VICTIM };
        let w = await startWorld({ principal: APP, accessAllowed: () => false });
        let r = await w.call('/v1/audio/transcribe', { object_id: OID, lang: 'en' });
        assert.strictEqual(r.status, 404, `an unreadable object is refused (${JSON.stringify(r.body)})`);
        assert.strictEqual(w.created.length, 0, 'no transcription run starts when Media refuses the requester');
        assert.deepStrictEqual(w.mediaCalls.access, [{ id: OID, owner: VICTIM }], 'Media access check ran as the requester person, not the AI service');
        assert.strictEqual(w.mediaCalls.download.length, 0, 'no AI-service download URL was signed');
        await w.close();
        w = await startWorld({ principal: APP, accessAllowed: () => true });
        r = await w.call('/v1/audio/transcribe', { object_id: OID, lang: 'en' });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(w.created[0].body.on_behalf_of, undefined, 'the app run keeps billing attribution on its project, not the viewer');
        assert.deepStrictEqual(w.created[0].body.attribution, { service: 'network', type: 'project', id: APP.projectId });
        assert.strictEqual(w.created[0].opts.mediaViewer, VICTIM, 'the verified Media viewer is bound separately for processing-time access');
        assert.deepStrictEqual(w.created[0].body.input, { media_id: OID, language: 'en', words: false });
        await w.close();
    }

    // Descriptions: sounds only, no runs made.
    {
        const w = await startWorld();
        const r = await w.call('/v1/audio/descriptions', {
            object_id: OID, duration: 3600,
            events: [{ start_sec: 5, end_sec: 7, label: 'Laughter', confidence: 0.95 }],
        });
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body.cues, [{ start: 5, end: 7, kind: 'sound', sound: 'laughter' }]);
        assert.strictEqual(r.body.scene, 'none');
        assert.strictEqual(w.created.length, 0, 'grounded sounds need no run');
        await w.close();
    }

    // Scene notes: without consent they pass through; with consent the model rewrites (cached per object+lang input).
    {
        const w = await startWorld();
        const body = { object_id: OID, duration: 60, scene_notes: [{ at: 10, text: 'a guitar appears' }], speech_spans: [{ start: 0, end: 8 }, { start: 22, end: 30 }] };
        let r = await w.call('/v1/audio/descriptions', body);
        assert.strictEqual(r.body.scene, 'notes');
        assert.strictEqual(r.body.cues[0].text, 'a guitar appears');
        assert.strictEqual(w.created.length, 0, 'no consent, no model run');
        r = await w.call('/v1/audio/descriptions', { ...body, consent: true });
        assert.strictEqual(r.body.scene, 'model');
        assert.strictEqual(r.body.cues[0].text, 'Described: a guitar appears');
        assert.strictEqual(w.created.length, 1);
        assert.strictEqual(w.created[0].body.workflow, 'ai.describe');
        assert.strictEqual(w.created[0].body.input.object_id, OID);
        await w.close();
    }

    // The explicit line: a sex-act note removes every scene cue; sounds stay.
    {
        const w = await startWorld();
        const r = await w.call('/v1/audio/descriptions', {
            object_id: OID, duration: 60, consent: true,
            events: [{ start_sec: 5, end_sec: 6, label: 'Applause', confidence: 0.9 }],
            scene_notes: [{ at: 10, text: 'the streamer starts a guitar solo' }, { at: 40, text: 'a pornographic performance begins' }],
            speech_spans: [],
        });
        assert.strictEqual(r.status, 200);
        assert.ok(r.body.cues.every((c) => c.kind === 'sound'), 'no scene cues survive an explicit note');
        assert.strictEqual(w.created.length, 0, 'and no model is asked to write around it');
        await w.close();
    }

    // Validation.
    {
        const w = await startWorld();
        assert.strictEqual((await w.call('/v1/audio/descriptions', { duration: 10 })).status, 400, 'object_id is required');
        assert.strictEqual((await w.call('/v1/audio/descriptions', { object_id: OID, lang: 'auto' })).status, 400, 'lang auto is not a description language');
        assert.strictEqual((await w.call('/v1/audio/translate', { object_id: OID, segments: [{ from: 0, to: 1, text: 'x' }] })).status, 400, 'a target lang is required');
        assert.strictEqual((await w.call('/v1/audio/translate', { object_id: OID, lang: 'es', segments: [] })).status, 400, 'segments are required');
        await w.close();
    }

    // Translate: passthrough same-language; chunked runs otherwise; speaker preserved.
    {
        const w = await startWorld();
        let r = await w.call('/v1/audio/translate', { object_id: OID, lang: 'en', source_lang: 'en', segments: [{ from: 0, to: 2, text: 'hello' }] });
        assert.strictEqual(r.body.segments[0].translation, 'hello');
        assert.strictEqual(w.created.length, 0, 'same language makes no runs');

        const many = Array.from({ length: 120 }, (_, i) => ({ from: i * 2, to: i * 2 + 1, text: `line ${i}`, speaker: i % 2 ? 'Ana' : undefined }));
        r = await w.call('/v1/audio/translate', { object_id: OID, lang: 'es', source_lang: 'en', segments: many });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.segments.length, 120);
        assert.strictEqual(r.body.segments[51].translation, 'ES:line 51');
        assert.strictEqual(r.body.segments[1].speaker, 'Ana');
        assert.strictEqual(w.created.length, 3, `120 segments chunk into 3 runs of 50 (got ${w.created.length})`);
        assert.ok(w.created.every((c) => c.body.workflow === 'ai.translate' && c.body.input.object_id === OID && c.body.input.lang === 'es'), 'every chunk is keyed by object and language');
        await w.close();
    }

    // A failed run maps to its HTTP status (503 here), never a partial answer.
    {
        const w = await startWorld({ failWorkflow: 'ai.translate' });
        const r = await w.call('/v1/audio/translate', { object_id: OID, lang: 'de', segments: [{ from: 0, to: 1, text: 'hello' }] });
        assert.strictEqual(r.status, 503, `a failed run is a 503 (${r.status})`);
        await w.close();
    }

    // Captions read-back: a track stored by translate/describe reads back; nothing stored says so plainly.
    {
        const w = await startWorld({ withDb: true });
        let r = await w.call('/v1/audio/captions', { object_id: OID, lang: 'es' });
        assert.strictEqual(r.body.found, false, 'no track yet answers found:false, never an invented one');
        assert.deepStrictEqual(r.body.segments, []);

        r = await w.call('/v1/audio/translate', { object_id: OID, lang: 'es', source_lang: 'en', segments: [{ from: 0, to: 1, text: 'hello' }] });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        r = await w.call('/v1/audio/captions', { object_id: OID, lang: 'es' });
        assert.strictEqual(r.body.found, true);
        assert.strictEqual(r.body.kind, 'captions');
        assert.strictEqual(r.body.segments[0].translation, 'ES:hello');
        assert.strictEqual(r.body.updated_at, '2026-12-17T00:00:00Z');
        assert.strictEqual(r.body.source_revision, null, 'a track stored without a stamp reads back unstamped, never a match');
        assert.deepStrictEqual(r.body.langs, [{ lang: 'es', source_lang: 'en' }], 'the read lists every stored caption language with its source (M31)');
        r = await w.call('/v1/audio/captions', { object_id: OID, lang: 'fr' });
        assert.strictEqual(r.body.found, false, 'an unstored language still answers found:false');
        assert.deepStrictEqual(r.body.langs, [{ lang: 'es', source_lang: 'en' }], '...and still lists what exists, so callers can probe once');
        // Source-language round trip (Review 5): translating en->en stores the original track.
        r = await w.call('/v1/audio/translate', { object_id: OID, lang: 'en', source_lang: 'en', segments: [{ from: 0, to: 1, text: 'hello' }] });
        assert.strictEqual(r.status, 200, `the en->en round trip stores (${JSON.stringify(r.body)})`);
        assert.deepStrictEqual(r.body.runs, [], 'no translation run is spent on the source language');
        r = await w.call('/v1/audio/captions', { object_id: OID, lang: 'en' });
        assert.strictEqual(r.body.found, true, 'the original-language track reads back');
        assert.strictEqual(r.body.segments[0].translation, 'hello');
        assert.deepStrictEqual(r.body.langs.map((e) => e.lang), ['en', 'es'], 'the source language joins the inventory');

        r = await w.call('/v1/audio/descriptions', { object_id: OID, lang: 'en', duration: 60, events: [{ start_sec: 1, end_sec: 3, label: 'Laughter', confidence: 0.9 }] });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        r = await w.call('/v1/audio/captions', { object_id: OID, lang: 'en', kind: 'descriptions' });
        assert.strictEqual(r.body.found, true);
        assert.ok(r.body.cues.length >= 1, 'the description cues read back');

        r = await w.call('/v1/audio/captions', { object_id: 'bad id!', lang: 'es' });
        assert.strictEqual(r.status, 400, 'a malformed object id is a 400');
        await w.close();
    }

    // The generation stamp (#692 contract): stored on translate/describe, read back on
    // captions, cleared by an unstamped regeneration, refused when malformed.
    {
        const w = await startWorld({ withDb: true });
        const STAMP = 'a'.repeat(64);
        let r = await w.call('/v1/audio/translate', { object_id: OID, lang: 'fr', source_lang: 'en', source_revision: 'not-a-stamp', segments: [{ from: 0, to: 1, text: 'hello' }] });
        assert.strictEqual(r.status, 400, 'a malformed source_revision refuses instead of storing an unprovable stamp');
        r = await w.call('/v1/audio/translate', { object_id: OID, lang: 'fr', source_lang: 'en', source_revision: STAMP, segments: [{ from: 0, to: 1, text: 'hello' }] });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        r = await w.call('/v1/audio/captions', { object_id: OID, lang: 'fr' });
        assert.strictEqual(r.body.source_revision, STAMP, 'the generation stamp rides back out on the read');
        r = await w.call('/v1/audio/descriptions', { object_id: OID, lang: 'en', duration: 60, source_revision: STAMP, events: [{ start_sec: 1, end_sec: 3, label: 'Laughter', confidence: 0.9 }] });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        r = await w.call('/v1/audio/captions', { object_id: OID, lang: 'en', kind: 'descriptions' });
        assert.strictEqual(r.body.source_revision, STAMP, 'descriptions carry the stamp too');
        r = await w.call('/v1/audio/translate', { object_id: OID, lang: 'fr', source_lang: 'en', segments: [{ from: 0, to: 1, text: 'hello again' }] });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        r = await w.call('/v1/audio/captions', { object_id: OID, lang: 'fr' });
        assert.strictEqual(r.body.source_revision, null, 'regenerating without a stamp clears the old proof with the old bytes');
        await w.close();
    }

    // Access binding (batch 7): an object the caller may not read in Media answers 404 on every
    // route — nothing computed, nothing stored, no track read back. And a multi-chunk translate
    // under one idempotency-key header keys each chunk run distinctly (no replay across chunks).
    {
        const OTHER = 'med_01JAB2C3D4E5F6G7H8J9K0MNPR';
        const w = await startWorld({ withDb: true });
        let r = await w.call('/v1/audio/descriptions', { object_id: OTHER, duration: 60, events: [{ start_sec: 1, end_sec: 3, label: 'Laughter', confidence: 0.9 }] });
        assert.strictEqual(r.status, 404, `unreadable object: descriptions refused (${JSON.stringify(r.body)})`);
        assert.strictEqual(w.created.length, 0, 'no run was spent on an unreadable object');
        r = await w.call('/v1/audio/translate', { object_id: OTHER, lang: 'es', segments: [{ from: 0, to: 1, text: 'hello' }] });
        assert.strictEqual(r.status, 404, 'unreadable object: translate refused');
        r = await w.call('/v1/audio/captions', { object_id: OTHER, lang: 'es' });
        assert.strictEqual(r.status, 404, 'unreadable object: captions read refused, not found:false');

        const segs = Array.from({ length: 51 }, (_, i) => ({ from: i * 2, to: i * 2 + 1, text: `line ${i}` }));
        r = await w.call('/v1/audio/translate', { object_id: OID, lang: 'es', segments: segs }, { 'idempotency-key': 'req-51' });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body).slice(0, 200));
        assert.strictEqual(r.body.segments.length, 51);
        assert.strictEqual(r.body.segments[50].translation, 'ES:line 50', 'the second chunk translated its own lines, not a replay of the first');
        const keys = w.created.map((c) => c.body.idempotency_key);
        assert.deepStrictEqual(keys.slice(-2), ['req-51#0', 'req-51#1'], `each chunk run carries its own key (${keys.join(',')})`);
        await w.close();
    }

    // Write authority (M28 re-check): a reader cannot overwrite a shared track, and a body
    // on_behalf_of naming the owner confers nothing — attribution is verified principal/claim only.
    {
        const VICTIM = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPR';
        const READER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPS';
        let w = await startWorld({ withDb: true, principal: { kind: 'user', subject: { type: 'user', id: READER } }, objectOwner: VICTIM });
        let r = await w.call('/v1/audio/descriptions', { object_id: OID, duration: 60, events: [{ start_sec: 1, end_sec: 3, label: 'Laughter', confidence: 0.9 }] });
        assert.strictEqual(r.status, 403, `reader overwrite refused (${JSON.stringify(r.body)})`);
        assert.ok(JSON.stringify(r.body).includes('media.not_writable'), 'the refusal names the missing write authority');
        r = await w.call('/v1/audio/translate', { object_id: OID, lang: 'es', segments: [{ from: 0, to: 1, text: 'hello' }] });
        assert.strictEqual(r.status, 403, 'reader translate-store refused');
        assert.strictEqual(w.created.length, 0, 'no run spent for a refused store');
        r = await w.call('/v1/audio/captions', { object_id: OID, lang: 'es' });
        assert.strictEqual(r.status, 200, 'the reader may still read tracks back');
        assert.strictEqual(r.body.found, false, 'the refused writes stored nothing');
        await w.close();

        // A NON-owning service naming the owner in the body gains nothing (M34: the owning
        // service ai would pass on pipeline authority alone, body or no body).
        w = await startWorld({ withDb: true, principal: { kind: 'service', subject: { type: 'service', id: 'media' } }, objectOwner: VICTIM });
        r = await w.call('/v1/audio/descriptions', { object_id: OID, duration: 60, on_behalf_of: { id: VICTIM }, events: [{ start_sec: 1, end_sec: 3, label: 'Laughter', confidence: 0.9 }] });
        assert.strictEqual(r.status, 403, 'a body on_behalf_of naming the owner confers no write authority');
        assert.ok(w.mediaCalls.object.length >= 1 && w.mediaCalls.object.every((c) => c.owner === null), `Media was asked as nobody, not the spoofed body (${JSON.stringify(w.mediaCalls.object)})`);
        r = await w.call('/v1/audio/captions', { object_id: OID, lang: 'es', on_behalf_of: { id: VICTIM } });
        assert.ok(w.mediaCalls.access.every((c) => c.owner === null), 'reads likewise ignore the body attribution');
        await w.close();

        w = await startWorld({ withDb: true, principal: { kind: 'user', subject: { type: 'user', id: VICTIM } }, objectOwner: VICTIM });
        r = await w.call('/v1/audio/descriptions', { object_id: OID, duration: 60, on_behalf_of: { id: VICTIM }, events: [{ start_sec: 1, end_sec: 3, label: 'Laughter', confidence: 0.9 }] });
        assert.strictEqual(r.status, 200, `the verified owner stores (${JSON.stringify(r.body)})`);
        assert.ok(w.mediaCalls.object.every((c) => c.owner === VICTIM), 'the owner check ran as the verified owner');
        await w.close();
    }

    // Incomplete ownership metadata (re-check 3): no owner key, or an owner with
    // no subject key, is refused — only an explicit subject:null is service-owned.
    for (const [name, shape] of [
        ['no owner key', { id: OID, app_id: 'ai' }],
        ['owner without subject', { id: OID, app_id: 'ai', owner: {} }],
        ['owner null', { id: OID, app_id: 'ai', owner: null }],
    ]) {
        const w = await startWorld({ withDb: true, objectShape: shape });
        const r = await w.call('/v1/audio/descriptions', { object_id: OID, duration: 60, events: [{ start_sec: 1, end_sec: 3, label: 'Laughter', confidence: 0.9 }] });
        assert.strictEqual(r.status, 403, `incomplete ownership (${name}) refuses the write (${JSON.stringify(r.body)})`);
        assert.strictEqual(w.created.length, 0, 'no run spent');
        await w.close();
    }
    {
        const w = await startWorld({ withDb: true, objectShape: { id: OID, app_id: 'ai', owner: { subject: null } } });
        const r = await w.call('/v1/audio/descriptions', { object_id: OID, duration: 60, events: [{ start_sec: 1, end_sec: 3, label: 'Laughter', confidence: 0.9 }] });
        assert.strictEqual(r.status, 200, `the owning service (svc ai on an ai object) still writes (${JSON.stringify(r.body)})`);
        await w.close();
    }
    // Review 4: subject:null alone is NOT authority — a verified service must own the object's
    // app (or hold its namespace); app tokens and other services are refused.
    for (const [name, principal, want] of [
        ['another service', { kind: 'service', subject: { type: 'service', id: 'media' } }, 403],
        ['an app token with no person', { kind: 'app', subject: { type: 'project', id: 'proj-1' }, appId: 'media' }, 403],
        ['a service holding the ai namespace', { kind: 'service', subject: { type: 'service', id: 'other' }, ns: ['ai'] }, 200],
        ['a service holding only another namespace', { kind: 'service', subject: { type: 'service', id: 'other' }, ns: ['live'] }, 403],
    ]) {
        const w = await startWorld({ withDb: true, principal, objectShape: { id: OID, app_id: 'ai', owner: { subject: null } } });
        const r = await w.call('/v1/audio/descriptions', { object_id: OID, duration: 60, events: [{ start_sec: 1, end_sec: 3, label: 'Laughter', confidence: 0.9 }] });
        assert.strictEqual(r.status, want, `${name} on a service-owned ai object: ${want} (${JSON.stringify(r.body)})`);
        await w.close();
    }

    // Owning-app source authority (M33): the service that owns the object's app may register
    // the SOURCE track its pipeline produced, even on a user-owned object — but never a
    // translation, and never for another app's objects.
    {
        const VICTIM = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPR';
        let w = await startWorld({ withDb: true, principal: { kind: 'service', subject: { type: 'service', id: 'ai' } }, objectOwner: VICTIM });
        let r = await w.call('/v1/audio/translate', { object_id: OID, lang: 'en', source_lang: 'en', segments: [{ from: 0, to: 1, text: 'hello' }] });
        assert.strictEqual(r.status, 200, `the owning service (ai) registers the source track on a user-owned ai object (${JSON.stringify(r.body)})`);
        r = await w.call('/v1/audio/captions', { object_id: OID, lang: 'en' });
        assert.strictEqual(r.body.found, true, 'the source track reads back');
        r = await w.call('/v1/audio/translate', { object_id: OID, lang: 'es', source_lang: 'en', segments: [{ from: 0, to: 1, text: 'hello' }] });
        assert.strictEqual(r.status, 403, 'the owning service still may not write a TRANSLATION onto a user-owned object');
        assert.strictEqual(w.created.length, 0, 'no translation run spent on the refused store');
        // M34: the same pipeline authority covers the descriptions track (its own sound events).
        r = await w.call('/v1/audio/descriptions', { object_id: OID, duration: 60, events: [{ start_sec: 1, end_sec: 3, label: 'Laughter', confidence: 0.9 }] });
        assert.strictEqual(r.status, 200, `the owning service registers descriptions on a user-owned object (${JSON.stringify(r.body)})`);
        r = await w.call('/v1/audio/captions', { object_id: OID, lang: 'en', kind: 'descriptions' });
        assert.strictEqual(r.body.found, true, 'the descriptions track reads back');
        await w.close();

        w = await startWorld({ withDb: true, principal: { kind: 'service', subject: { type: 'service', id: 'media' } }, objectOwner: VICTIM });
        r = await w.call('/v1/audio/translate', { object_id: OID, lang: 'en', source_lang: 'en', segments: [{ from: 0, to: 1, text: 'hello' }] });
        assert.strictEqual(r.status, 403, 'a non-owning service gets no source-track authority');
        r = await w.call('/v1/audio/descriptions', { object_id: OID, duration: 60, events: [{ start_sec: 1, end_sec: 3, label: 'Laughter', confidence: 0.9 }] });
        assert.strictEqual(r.status, 403, 'nor descriptions authority');
        await w.close();
    }

    // Pipeline exception narrowed to SOUND cues (Review 8): the owning service may not
    // supply scene notes or consent, and a sounds refresh preserves the owner's scenes.
    {
        const VICTIM = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPR';
        const ownerP = { kind: 'user', subject: { type: 'user', id: VICTIM } };
        const svcP = { kind: 'service', subject: { type: 'service', id: 'ai' } };
        const w = await startWorld({ withDb: true, principal: ownerP, objectOwner: VICTIM });
        let r = await w.call('/v1/audio/descriptions', { object_id: OID, duration: 60, scene_notes: [{ start_sec: 2, end_sec: 4, text: 'A robot rolls in.' }], events: [{ start_sec: 1, end_sec: 3, label: 'Laughter', confidence: 0.9 }] });
        assert.strictEqual(r.status, 200, `the owner stores scenes + sounds (${JSON.stringify(r.body)})`);
        assert.ok(r.body.cues.some((c) => c.kind === 'scene'), 'the scene cue stored');
        w.setPrincipal(svcP);
        r = await w.call('/v1/audio/descriptions', { object_id: OID, duration: 60, scene_notes: [{ start_sec: 8, end_sec: 9, text: 'Forged scene.' }], events: [{ start_sec: 20, end_sec: 22, label: 'Applause', confidence: 0.9 }] });
        assert.strictEqual(r.status, 403, 'the pipeline service may not supply scene notes');
        r = await w.call('/v1/audio/descriptions', { object_id: OID, duration: 60, consent: true, events: [] });
        assert.strictEqual(r.status, 403, 'nor model consent');
        r = await w.call('/v1/audio/descriptions', { object_id: OID, duration: 60, events: [{ start_sec: 20, end_sec: 22, label: 'Applause', confidence: 0.9 }] });
        assert.strictEqual(r.status, 200, `a sounds-only pipeline refresh lands (${JSON.stringify(r.body)})`);
        r = await w.call('/v1/audio/captions', { object_id: OID, lang: 'en', kind: 'descriptions' });
        assert.strictEqual(r.body.found, true);
        assert.ok(r.body.cues.some((c) => c.kind === 'scene' && c.text === 'A robot rolls in.'), 'the owner scene cue survived the refresh');
        assert.ok(r.body.cues.some((c) => c.kind === 'sound' && c.sound === 'applause'), 'the refreshed sound cue landed');
        assert.ok(!r.body.cues.some((c) => c.text === 'Forged scene.'), 'the forged scene never stored');
        await w.close();
    }

    // AI #920 atomic round: the sounds merge refuses on a read error (never a blind
    // overwrite), and an owner edit landing between the pipeline's read and write is
    // re-read and re-merged — the newest scenes survive with the refreshed sounds.
    {
        const VICTIM = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPR';
        const ownerP = { kind: 'user', subject: { type: 'user', id: VICTIM } };
        const svcP = { kind: 'service', subject: { type: 'service', id: 'ai' } };
        const w = await startWorld({ withDb: true, principal: ownerP, objectOwner: VICTIM, failReadOnce: true });
        let r = await w.call('/v1/audio/descriptions', { object_id: OID, duration: 60, scene_notes: [{ start_sec: 2, end_sec: 4, text: 'A robot rolls in.' }], events: [{ start_sec: 1, end_sec: 3, label: 'Laughter', confidence: 0.9 }] });
        assert.strictEqual(r.status, 200, `the owner stores scenes (${JSON.stringify(r.body)})`);
        w.setPrincipal(svcP);
        r = await w.call('/v1/audio/descriptions', { object_id: OID, duration: 60, events: [{ start_sec: 20, end_sec: 22, label: 'Applause', confidence: 0.9 }] });
        assert.strictEqual(r.status, 503, `a read error refuses the sounds refresh (${JSON.stringify(r.body)})`);
        r = await w.call('/v1/audio/captions', { object_id: OID, lang: 'en', kind: 'descriptions' });
        assert.strictEqual(r.body.found, true);
        assert.ok(r.body.cues.some((c) => c.kind === 'scene' && c.text === 'A robot rolls in.'), 'the scenes survived the refused refresh');
        assert.ok(!r.body.cues.some((c) => c.kind === 'sound' && c.sound === 'applause'), 'the refused refresh stored nothing');
        await w.close();

        const w2 = await startWorld({ withDb: true, principal: ownerP, objectOwner: VICTIM,
            interfere: (rows, key) => rows.set(key, { payload: JSON.stringify({ cues: [{ kind: 'scene', start: 2, end: 4, text: 'Edited scene.' }, { kind: 'sound', start: 1, end: 3, sound: 'laughter' }], scene: 'notes' }), updated_at: '2026-12-17T01:00:00Z' }) });
        r = await w2.call('/v1/audio/descriptions', { object_id: OID, duration: 60, scene_notes: [{ start_sec: 2, end_sec: 4, text: 'A robot rolls in.' }], events: [{ start_sec: 1, end_sec: 3, label: 'Laughter', confidence: 0.9 }] });
        assert.strictEqual(r.status, 200, `the owner stores v1 scenes (${JSON.stringify(r.body)})`);
        w2.setPrincipal(svcP);
        r = await w2.call('/v1/audio/descriptions', { object_id: OID, duration: 60, events: [{ start_sec: 20, end_sec: 22, label: 'Applause', confidence: 0.9 }] });
        assert.strictEqual(r.status, 200, `the sounds refresh lands after re-merging (${JSON.stringify(r.body)})`);
        assert.ok(r.body.cues.some((c) => c.kind === 'scene' && c.text === 'Edited scene.'), 'the concurrent owner edit survived, not the stale read');
        assert.ok(!r.body.cues.some((c) => c.text === 'A robot rolls in.'), 'the superseded v1 scene is gone with the owner edit that replaced it');
        assert.ok(r.body.cues.some((c) => c.kind === 'sound' && c.sound === 'applause'), 'the refreshed sound cue landed');
        r = await w2.call('/v1/audio/captions', { object_id: OID, lang: 'en', kind: 'descriptions' });
        assert.ok(r.body.cues.some((c) => c.kind === 'scene' && c.text === 'Edited scene.'), 'the stored track carries the edited scenes');
        await w2.close();
    }

    // The stamp binds the sounds-merge CAS too (#931): a pipeline first insert carries
    // the incoming revision; a same-revision refresh keeps it over preserved scenes; an
    // unstamped or differently-stamped refresh mixes unverified bytes and clears it.
    {
        const VICTIM = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPR';
        const ownerP = { kind: 'user', subject: { type: 'user', id: VICTIM } };
        const svcP = { kind: 'service', subject: { type: 'service', id: 'ai' } };
        const STAMP = 'c'.repeat(64);
        const OTHER = 'd'.repeat(64);
        const w = await startWorld({ withDb: true, principal: svcP, objectOwner: VICTIM });
        let r = await w.call('/v1/audio/descriptions', { object_id: OID, duration: 60, source_revision: STAMP, events: [{ start_sec: 1, end_sec: 3, label: 'Laughter', confidence: 0.9 }] });
        assert.strictEqual(r.status, 200, `a Live-service first insert lands (${JSON.stringify(r.body)})`);
        r = await w.call('/v1/audio/captions', { object_id: OID, lang: 'en', kind: 'descriptions' });
        assert.strictEqual(r.body.source_revision, STAMP, 'the CAS first insert carries the incoming stamp, not a dropped null');
        w.setPrincipal(ownerP);
        r = await w.call('/v1/audio/descriptions', { object_id: OID, duration: 60, source_revision: STAMP, scene_notes: [{ start_sec: 2, end_sec: 4, text: 'A robot rolls in.' }], events: [{ start_sec: 1, end_sec: 3, label: 'Laughter', confidence: 0.9 }] });
        assert.strictEqual(r.status, 200, `the owner stores scenes under the same stamp (${JSON.stringify(r.body)})`);
        w.setPrincipal(svcP);
        r = await w.call('/v1/audio/descriptions', { object_id: OID, duration: 60, source_revision: STAMP, events: [{ start_sec: 20, end_sec: 22, label: 'Applause', confidence: 0.9 }] });
        assert.strictEqual(r.status, 200, `a same-revision sounds refresh lands (${JSON.stringify(r.body)})`);
        r = await w.call('/v1/audio/captions', { object_id: OID, lang: 'en', kind: 'descriptions' });
        assert.strictEqual(r.body.source_revision, STAMP, 'same-revision refresh keeps the proof over preserved scenes');
        assert.ok(r.body.cues.some((c) => c.kind === 'scene'), 'owner scenes preserved under the kept stamp');
        r = await w.call('/v1/audio/descriptions', { object_id: OID, duration: 60, events: [{ start_sec: 30, end_sec: 32, label: 'Cheering', confidence: 0.9 }] });
        assert.strictEqual(r.status, 200, `an unstamped sounds refresh lands (${JSON.stringify(r.body)})`);
        r = await w.call('/v1/audio/captions', { object_id: OID, lang: 'en', kind: 'descriptions' });
        assert.strictEqual(r.body.source_revision, null, 'an unstamped refresh clears the stamp: mixed bytes carry no old proof');
        assert.ok(r.body.cues.some((c) => c.kind === 'scene'), 'owner scenes still preserved after the unstamped refresh');
        r = await w.call('/v1/audio/descriptions', { object_id: OID, duration: 60, source_revision: OTHER, events: [{ start_sec: 40, end_sec: 42, label: 'Gasping', confidence: 0.9 }] });
        assert.strictEqual(r.status, 200, `a differently-stamped refresh lands (${JSON.stringify(r.body)})`);
        r = await w.call('/v1/audio/captions', { object_id: OID, lang: 'en', kind: 'descriptions' });
        assert.strictEqual(r.body.source_revision, null, 'a different incoming revision cannot claim the mixed track either');
        await w.close();
    }

    // An ownerless track fully replaced by a fresh refresh takes the incoming stamp
    // (no old scenes retained); an unstamped full replacement clears it.
    {
        const VICTIM = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPR';
        const svcP = { kind: 'service', subject: { type: 'service', id: 'ai' } };
        const w = await startWorld({ withDb: true, principal: svcP, objectOwner: VICTIM });
        let r = await w.call('/v1/audio/descriptions', { object_id: OID, duration: 60, source_revision: 'c'.repeat(64), events: [{ start_sec: 1, end_sec: 3, label: 'Laughter', confidence: 0.9 }] });
        assert.strictEqual(r.status, 200, `first insert lands (${JSON.stringify(r.body)})`);
        r = await w.call('/v1/audio/descriptions', { object_id: OID, duration: 60, source_revision: 'd'.repeat(64), events: [{ start_sec: 20, end_sec: 22, label: 'Applause', confidence: 0.9 }] });
        assert.strictEqual(r.status, 200, `a fresh ownerless refresh lands (${JSON.stringify(r.body)})`);
        r = await w.call('/v1/audio/captions', { object_id: OID, lang: 'en', kind: 'descriptions' });
        assert.strictEqual(r.body.source_revision, 'd'.repeat(64), 'full replacement takes the incoming stamp, not a dropped null');
        assert.ok(r.body.cues.some((c) => c.sound === 'applause') && !r.body.cues.some((c) => c.sound === 'laughter'), 'the old cues were fully replaced');
        r = await w.call('/v1/audio/descriptions', { object_id: OID, duration: 60, events: [{ start_sec: 30, end_sec: 32, label: 'Cheering', confidence: 0.9 }] });
        assert.strictEqual(r.status, 200, `an unstamped full replacement lands (${JSON.stringify(r.body)})`);
        r = await w.call('/v1/audio/captions', { object_id: OID, lang: 'en', kind: 'descriptions' });
        assert.strictEqual(r.body.source_revision, null, 'an unstamped full replacement clears the stamp with the bytes');
        await w.close();
    }

    // Failed track write (Review 6): registration answers a retryable 503, never a 200 for a
    // track that did not persist — on the translate, source round-trip, and descriptions paths.
    {
        const w = await startWorld({ withDb: true, failStore: true });
        let r = await w.call('/v1/audio/translate', { object_id: OID, lang: 'es', source_lang: 'en', segments: [{ from: 0, to: 1, text: 'hello' }] });
        assert.strictEqual(r.status, 503, `a failed caption store is a retryable 503, not 200 (${JSON.stringify(r.body)})`);
        assert.ok(JSON.stringify(r.body).includes('track.store_failed'), 'the error names the failed store');
        r = await w.call('/v1/audio/translate', { object_id: OID, lang: 'en', source_lang: 'en', segments: [{ from: 0, to: 1, text: 'hello' }] });
        assert.strictEqual(r.status, 503, 'the source-language round trip also refuses a false 200');
        r = await w.call('/v1/audio/descriptions', { object_id: OID, duration: 60, events: [{ start_sec: 1, end_sec: 3, label: 'Laughter', confidence: 0.9 }] });
        assert.strictEqual(r.status, 503, 'descriptions likewise never claim an unstored track');
        r = await w.call('/v1/audio/captions', { object_id: OID, lang: 'es' });
        assert.strictEqual(r.body.found, false, 'nothing was persisted by the failed registrations');
        await w.close();
    }

    // Signed real-auth grant (Reviews 11:51 + 12:01): the real createAuth principal has no `kind` field. Only the
    // exact verified svc:media token (single ai.run.read capability, single media.captions namespace) sets the
    // route-private marker; it cannot reach descriptions or unrelated ai.run.read routes, and an ordinary
    // multi-capability token never gets the bypass.
    {
        const crypto = require('node:crypto');
        const { serviceAuth } = require('openvibe-contracts');
        const { createAuth, CAPS } = require('../server/auth');
        const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048,
            publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
        const issuer = 'https://network.ai-captions.test';
        const realAuth = createAuth({ config: { issuer, audience: 'openvibe.ai', networkPublicKey: keys.publicKey }, log: { warn() {}, error() {} } });
        const sign = (over) => {
            const now = Math.floor(Date.now() / 1000);
            return serviceAuth.signServiceToken({ iss: issuer, sub: 'svc:media', actor_type: 'service', aud: ['openvibe.ai'],
                cap: ['ai.run.read'], ns: ['media.captions'], iat: now, exp: now + 300, jti: 'tok_signed_' + crypto.randomBytes(6).toString('hex'), ...over }, keys.privateKey);
        };
        let accessCalls = 0;
        const mediaStore = { access: async () => { accessCalls++; return true; }, object: async () => { throw new Error('not writable'); } };
        const realApp = express();
        realApp.use(express.json());
        realApp.get('/unrelated', realAuth.requireCap(CAPS.runRead), (_req, res) => res.json({ ok: true }));
        realApp.use(audioLinesRouter({ runs: {}, auth: realAuth, config: { runs: { maxWaitMs: 100 } }, db: fakeDb(), mediaStore, log: { warn() {} } }));
        const server = http.createServer(realApp);
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        const base = `http://127.0.0.1:${server.address().port}`;
        const call = async (token, headers = {}, body = { object_id: OID, lang: 'es' }) => {
            const r = await fetch(`${base}/v1/audio/captions`, { method: 'POST',
                headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...headers }, body: JSON.stringify(body) });
            return { status: r.status, body: await r.json().catch(() => null) };
        };
        try {
            const dedicated = sign();
            let r = await call(dedicated, { 'X-OV-Media-Authorized-Object': OID, 'X-OV-Viewer-Subject': 'usr_01JAB2C3D4E5F6G7H8J9K0MNPR' });
            assert.strictEqual(r.status, 200, `signed Media caption grant works with the real principal (${JSON.stringify(r.body)})`);
            assert.strictEqual(accessCalls, 0, 'the exact signed dedicated grant skipped the Media callback');
            // The dedicated token cannot reach descriptions through ordinary Media authorization.
            r = await call(dedicated, { 'X-OV-Media-Authorized-Object': OID }, { object_id: OID, lang: 'es', kind: 'descriptions' });
            assert.strictEqual(r.status, 403, `dedicated caption grant cannot read descriptions (${r.status} ${JSON.stringify(r.body)})`);
            assert.strictEqual(accessCalls, 0, 'descriptions are rejected before any Media callback');
            // Missing or mismatched proof gets no track.
            r = await call(dedicated);
            assert.strictEqual(r.status, 403, 'the dedicated grant without proof gets no track');
            r = await call(dedicated, { 'X-OV-Media-Authorized-Object': 'med_01JAB2C3D4E5F6G7H8J9K0MNPR' });
            assert.strictEqual(r.status, 403, 'media may only bypass for the exact object it authorised');
            r = await call(dedicated, { 'X-OV-Media-Authorized-Object': OID, 'X-OV-Viewer-Subject': 'not-a-subject' });
            assert.strictEqual(r.status, 400, 'a malformed viewer is refused');
            assert.strictEqual(accessCalls, 0);
            // The caption namespace cannot satisfy any ordinary ai.run.read route.
            const unrelated = await fetch(`${base}/unrelated`, { headers: { authorization: `Bearer ${dedicated}` } });
            assert.strictEqual(unrelated.status, 403, 'the caption grant cannot read an unrelated ai.run.read route');
            const otherRead = sign({ sub: 'svc:live', cap: ['ai.run.read'], ns: ['live'] });
            r = await call(otherRead, { 'X-OV-Media-Authorized-Object': OID });
            assert.strictEqual(r.status, 403, 'an unrelated ai.run.read token is refused on the old captions path');
            assert.strictEqual(accessCalls, 0, 'an unrelated ai.run.read token never reaches access');
            // An ordinary multi-capability token with the caption capability and namespace never gets the bypass
            // (ordinary readers refuse the caption namespace too).
            const multi = sign({ cap: ['ai.run.create', 'ai.run.read'], ns: ['pics.orientation', 'media.captions'] });
            r = await call(multi, { 'X-OV-Media-Authorized-Object': OID });
            assert.strictEqual(r.status, 403, 'a multi-capability token carrying media.captions never bypasses');
            assert.strictEqual(accessCalls, 0);
            // An ordinary multi-capability token without the caption namespace keeps the old callback path only.
            const ordinaryMulti = sign({ cap: ['ai.run.create', 'ai.run.read'], ns: ['pics.orientation'] });
            r = await call(ordinaryMulti, { 'X-OV-Media-Authorized-Object': OID });
            assert.strictEqual(r.status, 200, `the ordinary multi-capability path still works (${JSON.stringify(r.body)})`);
            assert.strictEqual(accessCalls, 1, 'ordinary multi-capability tokens use the generic Media access callback, never the bypass');
            // The old run-create path (Media's orientation token) still works through the callback.
            const orientation = sign({ cap: ['ai.run.create'], ns: ['pics.orientation'] });
            r = await call(orientation, { 'X-OV-Media-Authorized-Object': OID });
            assert.strictEqual(r.status, 200, `the old run-create path still works (${JSON.stringify(r.body)})`);
            assert.strictEqual(accessCalls, 2, 'the old path still uses the generic Media access callback');
        } finally {
            await new Promise((ok) => server.close(ok));
        }
    }

    // Stored caption reads distinguish an operational DB error (retryable 503) from a missing track (found:false),
    // and legacy-alias / canonical-case stored language keys stay readable through Media's canonical lookup.
    {
        let w = await startWorld({ withDb: true, failReadOnce: true });
        let r = await w.call('/v1/audio/captions', { object_id: OID, lang: 'es' });
        assert.strictEqual(r.status, 503, `a caption DB read error is retryable 503, not found:false (${JSON.stringify(r.body)})`);
        assert.ok(JSON.stringify(r.body).includes('track.read_failed'), 'the error names the failed caption read');
        await w.close();

        w = await startWorld({ withDb: true });
        const seed = (lang, source_lang) => w.db.rows.set(`${OID}|${lang}|captions`, {
            payload: JSON.stringify({ source_lang, segments: [{ from: 0, to: 1, text: 'hi', translation: 'hola' }] }),
            updated_at: '2026-12-17T00:00:00Z', source_revision: null,
        });
        seed('iw', 'en');
        seed('in', 'en');
        seed('sh', 'en');
        seed('pt-BR', 'en');
        // Existing legacy alias rows stay readable by both the old name and the canonical Media name.
        for (const [oldName, canonical] of [['iw', 'he'], ['in', 'id'], ['sh', 'sr-Latn']]) {
            for (const ask of [oldName, canonical]) {
                r = await w.call('/v1/audio/captions', { object_id: OID, lang: ask });
                assert.strictEqual(r.status, 200, `${oldName}/${canonical} as ${ask}: ${JSON.stringify(r.body)}`);
                assert.strictEqual(r.body.found, true, `${oldName} track is readable by ${ask}`);
            }
        }
        r = await w.call('/v1/audio/captions', { object_id: OID, lang: 'he' });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.found, true, 'the legacy alias track is found when Media asks for canonical he');
        assert.strictEqual(r.body.lang, 'he');
        assert.ok(r.body.langs.some((entry) => entry.lang === 'he'), 'the stored inventory canonicalizes the legacy alias');
        r = await w.call('/v1/audio/captions', { object_id: OID, lang: 'pt-BR' });
        assert.strictEqual(r.body.found, true, 'the canonical-case stored key is found');
        r = await w.call('/v1/audio/translate', { object_id: OID, lang: 'pt-BR', source_lang: 'en', segments: [{ from: 0, to: 1, text: 'hi' }] });
        assert.strictEqual(r.status, 200);
        assert.ok(w.db.rows.has(`${OID}|pt-BR|captions`), 'new stored keys use the Media canonical language form');
        r = await w.call('/v1/audio/captions', { object_id: OID, lang: 'pt-br' });
        assert.strictEqual(r.body.found, true, 'a lower-case request still finds the canonical stored track');
        // A stored row whose payload shape is malformed is a retryable 503, not found:false or a bogus empty track.
        w.db.rows.set(`${OID}|fr|captions`, { payload: JSON.stringify({ source_lang: 'en' }), updated_at: '2026-12-17T00:00:00Z', source_revision: null });
        r = await w.call('/v1/audio/captions', { object_id: OID, lang: 'fr' });
        assert.strictEqual(r.status, 503, `malformed stored caption payload is 503 (${JSON.stringify(r.body)})`);
        assert.ok(JSON.stringify(r.body).includes('track.read_failed'));
        // A Media operational/storage failure during the access or ownership check is retryable 503; only
        // confirmed not-readable/missing stays 404.
        {
            const flaky = await startWorld({ withDb: true, accessThrows: new Error('media object store down') });
            r = await flaky.call('/v1/audio/captions', { object_id: OID, lang: 'es' });
            assert.strictEqual(r.status, 503, `access storage failure is 503 (${JSON.stringify(r.body)})`);
            await flaky.close();
            const flakyWrite = await startWorld({ withDb: true, objectThrows: new Error('media object store down') });
            r = await flakyWrite.call('/v1/audio/translate', { object_id: OID, lang: 'es', segments: [{ from: 0, to: 1, text: 'hi' }] });
            assert.strictEqual(r.status, 503, `object lookup storage failure is 503 (${JSON.stringify(r.body)})`);
            await flakyWrite.close();
        }
        const beforeAliasRuns = w.created.length;
        r = await w.call('/v1/audio/translate', { object_id: OID, lang: 'he', source_lang: 'iw', segments: [{ from: 0, to: 1, text: 'shalom' }] });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.runs.length, 0, 'legacy alias source_lang canonicalizes to the target language (no run)');
        assert.strictEqual(w.created.length, beforeAliasRuns);
        await w.close();
    }

    // Advertised legacy aliases include 3-letter codes, old mixed/lowercase tags and grandfathered tags:
    // every advertised tag is readable, raw source_lang tags canonicalize, and a canonical row wins over
    // a mixed-version legacy duplicate.
    {
        const w = await startWorld({ withDb: true });
        const seedRow = (lang, source_lang) => w.db.rows.set(`${OID}|${lang}|captions`, {
            payload: JSON.stringify({ source_lang, segments: [{ from: 0, to: 1, text: 'hi', translation: 'hola' }] }),
            updated_at: '2026-12-17T00:00:00Z', source_revision: null,
        });
        seedRow('deu', 'deu');
        seedRow('iw', 'iw');
        seedRow('PT-br', 'PT-br');
        seedRow('zh-cmn', 'en');
        for (const [oldName, canonical, source] of [['deu', 'de', 'de'], ['iw', 'he', 'he'], ['PT-br', 'pt-BR', 'pt-BR'], ['zh-cmn', 'zh', 'en']]) {
            for (const ask of [oldName, canonical]) {
                const r = await w.call('/v1/audio/captions', { object_id: OID, lang: ask });
                assert.strictEqual(r.status, 200, `${oldName}/${canonical} as ${ask}: ${JSON.stringify(r.body)}`);
                assert.strictEqual(r.body.found, true, `${oldName} track is readable by ${ask}`);
                const entry = r.body.langs.find((e) => e.lang === canonical);
                assert.ok(entry, `${canonical} is advertised (${JSON.stringify(r.body.langs)})`);
                assert.strictEqual(entry.source_lang, source, `${canonical}'s raw source tag canonicalizes to ${source}`);
            }
        }
        await w.close();

        const dupe = await startWorld({ withDb: true });
        dupe.db.rows.set(`${OID}|pt-br|captions`, {
            payload: JSON.stringify({ source_lang: 'en', segments: [{ from: 0, to: 1, text: 'hi', translation: 'viejo' }] }),
            updated_at: '2026-12-17T00:00:00Z', source_revision: null,
        });
        dupe.db.rows.set(`${OID}|pt-BR|captions`, {
            payload: JSON.stringify({ source_lang: 'en', segments: [{ from: 0, to: 1, text: 'hi', translation: 'nuevo' }] }),
            updated_at: '2026-12-17T00:00:01Z', source_revision: null,
        });
        let r = await dupe.call('/v1/audio/captions', { object_id: OID, lang: 'pt-BR' });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.segments[0].translation, 'nuevo', 'the canonical row wins over an old lowercase duplicate');
        assert.strictEqual(r.body.langs.filter((e) => e.lang === 'pt-BR').length, 1, 'mixed-version duplicates advertise one canonical language');
        await dupe.close();
    }

    // A canonical-row insert must not bypass the CAS on a legacy row: a concurrent owner edit of
    // that legacy row survives the pipeline sounds refresh and no duplicate canonical row hides it.
    {
        const VICTIM = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPR';
        const svcP = { kind: 'service', subject: { type: 'service', id: 'ai' } };
        const w = await startWorld({ withDb: true, principal: svcP, objectOwner: VICTIM,
            interfere: (rows) => rows.set(`${OID}|iw|descriptions`, {
                payload: JSON.stringify({ cues: [{ kind: 'scene', start: 2, end: 4, text: 'Owner edit during refresh.' }, { kind: 'sound', start: 1, end: 3, sound: 'laughter' }], scene: 'notes' }),
                updated_at: '2026-12-17T01:00:00Z', source_revision: null,
            }) });
        w.db.rows.set(`${OID}|iw|descriptions`, {
            payload: JSON.stringify({ cues: [{ kind: 'scene', start: 2, end: 4, text: 'Original scene.' }], scene: 'notes' }),
            updated_at: '2026-12-17T00:00:00Z', source_revision: null,
        });
        let r = await w.call('/v1/audio/descriptions', { object_id: OID, lang: 'he', duration: 60, events: [{ start_sec: 20, end_sec: 22, label: 'Applause', confidence: 0.9 }] });
        assert.strictEqual(r.status, 200, `sounds refresh lands on the legacy row: ${JSON.stringify(r.body)}`);
        assert.ok(r.body.cues.some((c) => c.kind === 'scene' && c.text === 'Owner edit during refresh.'), 'the concurrent owner edit of the legacy row survived, not hidden behind a new canonical row');
        assert.ok(!r.body.cues.some((c) => c.text === 'Original scene.'), 'the stale pre-edit scene was replaced');
        assert.ok(r.body.cues.some((c) => c.kind === 'sound' && c.sound === 'applause'), 'the refreshed sound cue landed');
        assert.ok(!w.db.rows.has(`${OID}|he|descriptions`), 'no canonical duplicate row was inserted over the legacy row');
        const stored = JSON.parse(w.db.rows.get(`${OID}|iw|descriptions`).payload);
        assert.ok(stored.cues.some((c) => c.kind === 'scene' && c.text === 'Owner edit during refresh.'), 'the legacy row itself holds the merged edit');
        await w.close();
    }

    // A script or region change is a translation, never the source-language passthrough; an alias
    // that canonicalizes to the exact same tag still round-trips with no run.
    {
        const w = await startWorld();
        let r = await w.call('/v1/audio/translate', { object_id: OID, lang: 'zh-Hans', source_lang: 'zh-Hant', segments: [{ from: 0, to: 1, text: '繁體中文' }] });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.runs.length, 1, 'zh-Hans from zh-Hant runs a translation');
        assert.strictEqual(r.body.segments[0].translation, 'ES:繁體中文', 'the source text is not reused as its own translation');
        assert.strictEqual(w.created[0].body.workflow, 'ai.translate');
        assert.strictEqual(w.created[0].body.input.lang, 'zh-hans');
        assert.strictEqual(w.created[0].body.input.source_lang, 'zh-hant');
        const before = w.created.length;
        r = await w.call('/v1/audio/translate', { object_id: OID, lang: 'sr-Cyrl', source_lang: 'sr-Latn', segments: [{ from: 0, to: 1, text: 'Здраво' }] });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.runs.length, 1, 'sr-Cyrl from sr-Latn runs a translation');
        assert.strictEqual(w.created.length, before + 1);
        r = await w.call('/v1/audio/translate', { object_id: OID, lang: 'he', source_lang: 'iw', segments: [{ from: 0, to: 1, text: 'שלום' }] });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.runs.length, 0, 'a legacy alias of the same language still round-trips');
        assert.strictEqual(r.body.segments[0].translation, 'שלום');
        assert.strictEqual(w.created.length, before + 1, 'no translation run for the same canonical language');
        await w.close();
    }

    // Malformed stored entries never report found: every bad segment or cue is a retryable 503
    // (track.read_failed), including empty segment arrays and malformed descriptions cues.
    {
        const w = await startWorld({ withDb: true });
        const badRows = [
            ['es', 'captions', { source_lang: 'en', segments: [null] }],
            ['fr', 'captions', { source_lang: 'en', segments: [{ from: 0, to: 1 }] }],
            ['de', 'captions', { source_lang: 'en', segments: [{ from: 2, to: 2, text: 'backwards' }] }],
            ['it', 'captions', { source_lang: 'en', segments: [] }],
            ['pt', 'descriptions', { cues: [{ kind: 'scene', start: 2, end: 4 }] }],
            ['nl', 'descriptions', { cues: [{ kind: 'sound', start: 1, end: 2, sound: '   ' }] }],
        ];
        for (const [lang, kind, payload] of badRows) {
            w.db.rows.set(`${OID}|${lang}|${kind}`, { payload: JSON.stringify(payload), updated_at: '2026-12-17T00:00:00Z', source_revision: null });
        }
        for (const [lang, kind] of badRows) {
            const r = await w.call('/v1/audio/captions', { object_id: OID, lang, kind });
            assert.strictEqual(r.status, 503, `${kind} ${lang} malformed entries are 503: ${JSON.stringify(r.body)}`);
            assert.ok(JSON.stringify(r.body).includes('track.read_failed'), `${kind} ${lang} names the failed read`);
        }
        await w.close();
    }

    console.log('audio-lines: grounded sounds, consented scenes, explicit line, passthrough + chunked translate, failure mapping, stored-track read-back, canonical language aliases, caption DB errors, media access binding, write authority, owning-app source authority, failed-store 503');
})().catch((e) => { console.error(e); process.exit(1); });
