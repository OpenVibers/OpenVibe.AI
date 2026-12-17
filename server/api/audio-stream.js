'use strict';
/**
 * The one live-speech interface (M30/X7 step 1): /v1/audio/stream, a WebSocket of timed caption cues.
 * Default OFF (Review 5 split): attachAudioStream only serves sockets when enabled
 * (AI_AUDIO_STREAM=1); the route itself always registers so the API inventory stays honest,
 * answering 503 while disabled. Cost/retention routing matches the run pipeline's lane: the
 * same ai.run.create cap guards the socket, segments transcribe on the local live lane
 * (concurrency-bounded there), temp WAVs are deleted per segment, and the paid Deepgram lane
 * additionally needs its own API key. Nothing is retained: cues are the only output.
 *
 * Engines behind it today: the local whisper/Parakeet lane (live lane, segment decode — the same
 * provider the batch routes use) and Deepgram when a key is configured. Browser/Link engines speak
 * the same wire protocol client-side in later steps; servers only ever see segments.
 *
 * Protocol (JSON text control frames + binary audio frames):
 *   client → { type: 'hello', language?, engine?: 'auto'|'whisper'|'deepgram', format?: 'wav'|'pcm16',
 *              sampleRate?, segmentMs? }            (first message, before audio)
 *   server → { type: 'ready', engine, language, segmentMs }
 *   client → binary audio frames. format 'wav': one message is one segment. format 'pcm16'
 *            (default, 16 kHz mono expected): raw PCM16LE chunks, buffered to segmentMs each.
 *   client → { type: 'flush' }                      transcribe the buffered remainder now
 *   client → { type: 'bye' }                        finish + close
 *   server → { type: 'cue', fromMs, toMs, text, final: true, engine, language }   per segment piece
 *   server → { type: 'error', code, message }       bad hello / engine unavailable / transcribe failure
 *
 * Auth is the audio-lines guard's twin: a verified token (Authorization header, or ?access_token= for
 * WebSocket clients that cannot set headers) holding ai.run.create, or an app token holding ai.app.run.
 * Segments transcribe serially per socket (the provider's live lane bounds total concurrency).
 * Cues are segment-final: interim refinement needs a streaming-model provider, not segment decode.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WebSocketServer } = require('ws');
const { CAPS, hasCap, isAppClaims } = require('../auth');

const MAX_BUFFER_BYTES = 25 * 1024 * 1024;
const DEFAULT_SEGMENT_MS = 10000;

function wavHeaderPcm16(sampleRate, dataBytes) {
    const buf = Buffer.alloc(44);
    buf.write('RIFF', 0); buf.writeUInt32LE(36 + dataBytes, 4); buf.write('WAVE', 8);
    buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
    buf.writeUInt32LE(sampleRate, 24); buf.writeUInt32LE(sampleRate * 2, 28);
    buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
    buf.write('data', 36); buf.writeUInt32LE(dataBytes, 40);
    return buf;
}

/** Duration of a WAV buffer's audio in ms (data chunk / byte rate), or null when unreadable. */
function wavDurationMs(buf) {
    try {
        if (!Buffer.isBuffer(buf) || buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF') return null;
        let byteRate = 0;
        let dataBytes = 0;
        for (let off = 12; off + 8 <= buf.length;) {
            const id = buf.toString('ascii', off, off + 4);
            const size = buf.readUInt32LE(off + 4);
            if (id === 'fmt ' && size >= 12) byteRate = buf.readUInt32LE(off + 8);
            if (id === 'data') { dataBytes = size; break; }
            off += 8 + size + (size % 2);
        }
        return byteRate > 0 && dataBytes > 0 ? Math.round((dataBytes / byteRate) * 1000) : null;
    } catch { return null; }
}

function attachAudioStream(server, { auth, config = {}, log = console, transcribeSegment = null, app = null, enabled = false } = {}) {
    if (!server || !auth || typeof auth.verify !== 'function') throw new TypeError('attachAudioStream: pass { server, auth }');
    const doTranscribe = transcribeSegment || defaultTranscribeSegment(config, log);
    const wss = new WebSocketServer({ noServer: true });
    // The route inventory (test/openapi.test.js) reads the Express stack, and an upgrade-only
    // mount is invisible to it: register the path as a real GET route too. Upgrade requests
    // never reach Express (the 'upgrade' listener below owns them); a plain GET gets 426.
    if (app && typeof app.get === 'function') {
        app.get('/v1/audio/stream', (req, res) => {
            if (!enabled) return res.status(503).json({ code: 'speech_stream.disabled', message: 'Live speech streaming is not enabled on this deployment (AI_AUDIO_STREAM=1 turns it on).' });
            res.status(426).json({ code: 'upgrade.required', message: 'Connect as a WebSocket (GET with Upgrade: websocket) to stream live captions.' });
        });
    }
    server.on('upgrade', async (req, socket, head) => {
        let url;
        try { url = new URL(req.url, 'http://localhost'); } catch { socket.destroy(); return; }
        if (url.pathname !== '/v1/audio/stream') return;   // not ours: leave other upgrade handlers / owners alone
        if (!enabled) { socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n'); socket.destroy(); return; }
        const bearer = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ''));
        const token = (bearer && bearer[1]) || url.searchParams.get('access_token') || '';
        let decision = null;
        try {
            if (!token) decision = { status: 401, code: 'token.missing' };
            else {
                const r = await auth.verify(token);
                if (!r.ok) decision = { status: r.code === 'token.unavailable' ? 503 : 401, code: r.code };
                else if (!(hasCap(r.claims, CAPS.runCreate) || (isAppClaims(r.claims) && hasCap(r.claims, CAPS.appRun)))) {
                    decision = { status: 403, code: 'capability.denied' };
                }
            }
        } catch (err) {
            log.warn(`[ai] audio-stream auth: ${err && err.message}`);
            decision = { status: 503, code: 'token.unavailable' };
        }
        if (decision) {
            socket.write(`HTTP/1.1 ${decision.status} ${decision.status === 401 ? 'Unauthorized' : decision.status === 403 ? 'Forbidden' : 'Service Unavailable'}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n${JSON.stringify({ code: decision.code })}`);
            socket.destroy();
            return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => serve(ws));
    });

    async function serve(ws) {
        const send = (obj) => { try { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); } catch { /* closing */ } };
        const fail = (code, message) => { send({ type: 'error', code, message }); };
        let hello = null;
        let engine = null;
        let segIndex = 0;
        let elapsedMs = 0;
        let pcmChunks = [];
        let pcmBytes = 0;
        let chain = Promise.resolve();
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-audio-stream-'));
        const cleanup = () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* */ } };
        ws.on('close', cleanup);
        ws.on('error', cleanup);

        async function transcribeWav(buf, segStartMs) {
            const filePath = path.join(dir, `seg-${segIndex}.wav`);
            fs.writeFileSync(filePath, buf);
            try {
                const r = await doTranscribe({ filePath, language: hello.language, engine: hello.engine });
                const durMs = wavDurationMs(buf) ?? hello.segmentMs;
                for (const s of (r && Array.isArray(r.segments) ? r.segments : [])) {
                    const text = String((s && s.text) || '').trim();
                    if (!text) continue;
                    send({
                        type: 'cue',
                        fromMs: segStartMs + Math.round((Number(s.start) || 0) * 1000),
                        toMs: segStartMs + Math.round((Number(s.end) || 0) * 1000),
                        text, final: true, engine: r.engine || engine, language: r.language || hello.language || null,
                    });
                }
                return durMs;
            } finally {
                try { fs.unlinkSync(filePath); } catch { /* */ }
            }
        }
        const enqueue = (job) => { chain = chain.then(job, job); };

        ws.on('message', (data, isBinary) => {
            if (isBinary) {
                if (!hello) { fail('audio.hello_first', 'send a hello JSON frame before audio'); return; }
                const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
                if (hello.format === 'wav') {
                    const startMs = elapsedMs;
                    enqueue(async () => {
                        segIndex++;
                        try { elapsedMs = startMs + (await transcribeWav(buf, startMs)); }
                        catch (err) { fail((err && err.code) || 'audio.transcribe_failed', String((err && err.message) || err)); elapsedMs = startMs + hello.segmentMs; }
                    });
                } else {
                    pcmChunks.push(buf);
                    pcmBytes += buf.length;
                    if (pcmBytes > MAX_BUFFER_BYTES) { fail('audio.too_large', 'audio buffer full; send smaller segments or flush'); ws.close(4400, 'audio.too_large'); return; }
                    const segBytes = Math.floor((hello.sampleRate * 2 * hello.segmentMs) / 1000);
                    while (pcmBytes >= segBytes) {
                        const all = Buffer.concat(pcmChunks);
                        const seg = all.subarray(0, segBytes);
                        const rest = all.subarray(segBytes);
                        pcmChunks = rest.length ? [Buffer.from(rest)] : [];
                        pcmBytes = rest.length;
                        const startMs = elapsedMs;
                        elapsedMs += hello.segmentMs;
                        segIndex++;
                        const wav = Buffer.concat([wavHeaderPcm16(hello.sampleRate, seg.length), seg]);
                        enqueue(async () => {
                            try { await transcribeWav(wav, startMs); }
                            catch (err) { fail((err && err.code) || 'audio.transcribe_failed', String((err && err.message) || err)); }
                        });
                    }
                }
                return;
            }
            let msg;
            try { msg = JSON.parse(String(data)); } catch { fail('audio.bad_frame', 'control frames must be JSON'); return; }
            if (msg.type === 'hello') {
                if (hello) { fail('audio.hello_twice', 'hello already received'); return; }
                const format = msg.format === 'wav' ? 'wav' : 'pcm16';
                const segmentMs = Number.isFinite(+msg.segmentMs) ? Math.min(30000, Math.max(1000, Math.round(+msg.segmentMs))) : DEFAULT_SEGMENT_MS;
                hello = {
                    language: typeof msg.language === 'string' && msg.language && msg.language !== 'auto' ? msg.language : null,
                    engine: ['auto', 'whisper', 'deepgram'].includes(msg.engine) ? msg.engine : 'auto',
                    format,
                    sampleRate: format === 'pcm16' ? (Number.isFinite(+msg.sampleRate) && +msg.sampleRate >= 8000 ? Math.round(+msg.sampleRate) : 16000) : null,
                    segmentMs,
                };
                engine = hello.engine === 'deepgram' ? 'deepgram' : 'whisper';
                send({ type: 'ready', engine, language: hello.language, segmentMs, format });
                return;
            }
            if (!hello) { fail('audio.hello_first', 'send a hello JSON frame before audio'); return; }
            if (msg.type === 'flush') {
                if (hello.format === 'pcm16' && pcmBytes > 0) {
                    const all = Buffer.concat(pcmChunks);
                    pcmChunks = []; pcmBytes = 0;
                    const startMs = elapsedMs;
                    elapsedMs += hello.segmentMs;
                    segIndex++;
                    const wav = Buffer.concat([wavHeaderPcm16(hello.sampleRate, all.length), all]);
                    enqueue(async () => {
                        try { await transcribeWav(wav, startMs); }
                        catch (err) { fail((err && err.code) || 'audio.transcribe_failed', String((err && err.message) || err)); }
                    });
                }
                enqueue(async () => { send({ type: 'flushed' }); });
                return;
            }
            if (msg.type === 'bye') {
                enqueue(async () => { try { ws.close(1000, 'bye'); } catch { /* */ } });
                return;
            }
            fail('audio.bad_frame', `unknown control frame type: ${String(msg.type || '')}`);
        });
    }

    return wss;
}

/**
 * The default segment transcriber: the local whisper/Parakeet live lane (the engine Live's captions
 * lane already runs), or Deepgram when asked and keyed. Engine 'auto' is whisper today — the ready
 * frame names what actually answered, never an aspiration.
 */
function defaultTranscribeSegment(config, log) {
    let whisper = null;
    let deepgram = null;
    return async ({ filePath, language, engine }) => {
        const want = engine === 'deepgram' ? 'deepgram' : 'whisper';
        if (want === 'deepgram') {
            const apiKey = config.deepgramApiKey || process.env.DEEPGRAM_API_KEY || '';
            if (!apiKey) { const e = new Error('no Deepgram key configured on this host'); e.code = 'audio.engine_unavailable'; throw e; }
            if (!deepgram) deepgram = require('../providers/deepgram').createDeepgramProvider({ key: 'deepgram' }, { apiKey });
            const r = await deepgram.transcribe({ filePath, language: language || undefined });
            return { ...r, engine: 'deepgram' };
        }
        try {
            if (!whisper) whisper = require('../providers/whisper').createWhisperProvider({ key: 'whisper' }, { config });
        } catch (err) {
            const e = new Error(`local speech engine is not configured here (${err && err.message})`);
            e.code = 'audio.engine_unavailable';
            throw e;
        }
        if (!whisper.supports('transcribe')) { const e = new Error('whisper.cpp is not installed on this host'); e.code = 'audio.engine_unavailable'; throw e; }
        const r = await whisper.transcribe({ filePath, language: language || undefined, live: true, words: false });
        return { ...r, engine: 'whisper' };
    };
}

module.exports = { attachAudioStream, defaultTranscribeSegment, wavDurationMs, _wavHeaderPcm16: wavHeaderPcm16 };
