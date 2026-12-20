'use strict';
/**
 * The one live-speech interface (M30/X7 step 1): /v1/audio/stream, a WebSocket of timed caption cues.
 * Default OFF (Review 5 split): attachAudioStream only serves sockets when enabled
 * (AI_AUDIO_STREAM=1); the route itself always registers so the API inventory stays honest,
 * answering 503 while disabled. Cost/retention routing matches the run pipeline's lane: the
 * same ai.run.create cap guards the socket, segments transcribe on the local live lane
 * (concurrency-bounded there), temp WAVs are deleted per segment, and the paid Deepgram lane
 * additionally needs its own API key AND budget admission (09:48): every Deepgram segment
 * reserves its estimated dollars atomically in the quota ledger before the provider call and
 * reconciles the actual derived-duration cost after it (10:13), and the lane refuses to spend
 * at all when no admission hook is wired. Queued audio is capped per socket by bytes AND by
 * segment-job count (audio.too_large + close past either cap), empty segments are refused,
 * queued work is cancelled on close, and each flush keeps its own boundary; segment start
 * times are reserved at enqueue from each segment's real duration, so back-to-back WAVs never
 * overlap. Nothing is retained:
 * cues are the only output.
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
const { execFile } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');
const { WebSocketServer } = require('ws');
const { CAPS, hasCap, isAppClaims } = require('../auth');

const MAX_BUFFER_BYTES = 25 * 1024 * 1024;
const MAX_QUEUED_JOBS = 32;   // pending segment jobs per socket (10:13): tiny segments are bounded by count, not only bytes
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

/** What a WAV buffer actually carries: clamped data-chunk bytes and the duration derived
 * from its own fmt fields (byte rate, else sampleRate x channels x bits/8), or null when
 * the buffer is not a readable WAV at all (10:13: paid seconds are derived from the audio,
 * never taken from the client's say-so). */
function wavAudioInfo(buf) {
    try {
        if (!Buffer.isBuffer(buf) || buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF') return null;
        let byteRate = 0;
        let dataBytes = 0;
        let channels = 0;
        let sampleRate = 0;
        let bits = 0;
        for (let off = 12; off + 8 <= buf.length;) {
            const id = buf.toString('ascii', off, off + 4);
            const size = buf.readUInt32LE(off + 4);
            // fmt data layout: format(2)@+8 channels(2)@+10 sampleRate(4)@+12 byteRate(4)@+16
            // blockAlign(2)@+20 bitsPerSample(2)@+22 (offsets from the chunk header at off).
            if (id === 'fmt ' && size >= 16 && off + 24 <= buf.length) {
                channels = buf.readUInt16LE(off + 10);
                sampleRate = buf.readUInt32LE(off + 12);
                byteRate = buf.readUInt32LE(off + 16);
                bits = buf.readUInt16LE(off + 22);
            }
            if (id === 'data') { dataBytes = Math.min(size, buf.length - (off + 8)); break; }
            off += 8 + size + (size % 2);
        }
        const rate = byteRate > 0 ? byteRate : (sampleRate > 0 && channels > 0 && bits > 0 ? sampleRate * channels * (bits / 8) : 0);
        return { dataBytes, ms: rate > 0 && dataBytes > 0 ? Math.round((dataBytes / rate) * 1000) : null };
    } catch { return null; }
}

/** Duration of a WAV buffer's audio in ms (data chunk / byte rate), or null when unreadable. */
function wavDurationMs(buf) {
    const info = wavAudioInfo(buf);
    return info ? info.ms : null;
}

function attachAudioStream(server, { auth, config = {}, log = console, transcribeSegment = null, app = null, enabled = false, quotas = null, admitPaidSegment = null, settlePaidSegment = null, releasePaidSegment = null, deepgramFactory = null } = {}) {
    if (!server || !auth || typeof auth.verify !== 'function') throw new TypeError('attachAudioStream: pass { server, auth }');
    // Paid-lane admission (09:48): the segment transcriber's Deepgram path must reserve quota
    // before it spends. Production passes `quotas` (the same reserve/account runs use); tests
    // and custom wiring may pass admit/settle hooks directly. No hook at all = the paid lane
    // refuses (defaultTranscribeSegment fails closed), never spends unbudgeted.
    const admitPaid = admitPaidSegment || (quotas ? async ({ claims, seconds }) => {
        const ctx = quotaCtxForClaims(claims);
        // Reserve the segment's dollars BEFORE dispatch (10:13): the estimate rides the
        // same ledger transaction as the request count, so concurrent segments cannot all
        // pass one remaining-budget check against the same unspent dollars.
        const costUsd = (Math.max(0, Number(seconds) || 0) / 60) * deepgramUsdPerMinute();
        const reserved = await quotas.reserve(ctx, { costUsd });
        return { ctx, reserved, costUsd };
    } : null);
    const settlePaid = settlePaidSegment || (quotas ? async ({ admission, result, seconds }) => {
        if (!admission || !admission.ctx) return;
        // Deepgram reports no cost field (09:57): settle the ACTUAL duration-based cost --
        // segment seconds at the catalog's per-minute Nova-3 price, through the same quota
        // ledger runs account into -- never a $0 placeholder the caps cannot see.
        const cost = (Math.max(0, Number(seconds) || 0) / 60) * deepgramUsdPerMinute();
        await quotas.account(admission.ctx, admission.reserved, {
            provider: 'deepgram', model: (result && result.model) || '',
            cost, attempts: null, reservedCostUsd: admission.costUsd || 0, runId: null,
        });
    } : null);
    const releasePaid = releasePaidSegment || (quotas ? async (admission) => {
        if (!admission || !admission.ctx || !admission.reserved) return;
        // Confirmed-unbilled release (10:40): reconcile the estimate straight back out --
        // delta = 0 - estimate -- and write no daily usage for a call that never billed.
        await quotas.account(admission.ctx, admission.reserved, {
            provider: 'deepgram', model: '', cost: 0,
            reservedCostUsd: admission.costUsd || 0, writeUsage: false, runId: null,
        });
    } : null);
    const doTranscribe = transcribeSegment || defaultTranscribeSegment(config, log, { admitPaidSegment: admitPaid, settlePaidSegment: settlePaid, releasePaidSegment: releasePaid, deepgramFactory });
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
        let verifiedClaims = null;
        try {
            if (!token) decision = { status: 401, code: 'token.missing' };
            else {
                const r = await auth.verify(token);
                if (!r.ok) decision = { status: r.code === 'token.unavailable' ? 503 : 401, code: r.code };
                else if (!(hasCap(r.claims, CAPS.runCreate) || (isAppClaims(r.claims) && hasCap(r.claims, CAPS.appRun)))) {
                    decision = { status: 403, code: 'capability.denied' };
                } else verifiedClaims = r.claims;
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
        wss.handleUpgrade(req, socket, head, (ws) => serve(ws, verifiedClaims));
    });

    async function serve(ws, claims = null) {
        const send = (obj) => { try { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); } catch { /* closing */ } };
        const fail = (code, message) => { send({ type: 'error', code, message }); };
        let hello = null;
        let engine = null;
        let segIndex = 0;
        let nextStartMs = 0;   // start reserved for the next segment at enqueue time (09:48)
        let pcmChunks = [];
        let pcmBytes = 0;
        let queuedBytes = 0;   // audio bytes waiting in the chain (backpressure, 09:48)
        let closed = false;
        let chain = Promise.resolve();
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-audio-stream-'));
        const cleanup = () => { closed = true; try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* */ } };
        ws.on('close', cleanup);
        ws.on('error', cleanup);

        async function transcribeWav(buf, segStartMs, durMsIn = null) {
            const filePath = path.join(dir, `seg-${segIndex}.wav`);
            const durMs = durMsIn ?? wavDurationMs(buf) ?? hello.segmentMs;
            // Empty audio carries no speech and no billable seconds (10:13): refuse it
            // before any provider is touched. Paid seconds are DERIVED from the audio
            // itself (wavAudioInfo); an underivable duration prices nothing and the paid
            // lane refuses below rather than trusting the client's segmentMs say-so.
            const info = wavAudioInfo(buf);
            if (info && info.dataBytes === 0) { const e = new Error('empty audio segment'); e.code = 'audio.empty'; throw e; }
            const derivedSeconds = info && info.ms != null ? info.ms / 1000 : null;
            fs.writeFileSync(filePath, buf);
            try {
                const r = await doTranscribe({ filePath, language: hello.language, engine: hello.engine, claims, seconds: derivedSeconds });
                for (const s of (r && Array.isArray(r.segments) ? r.segments : [])) {
                    const text = String((s && s.text) || '').trim();
                    if (!text) continue;
                    // Clamp into this segment's reserved span: consecutive cues never overlap
                    // into the next segment, whatever offsets the provider returned (09:48).
                    const relFrom = Math.min(Math.max(0, Math.round((Number(s.start) || 0) * 1000)), durMs);
                    const relTo = Math.min(Math.max(relFrom, Math.round((Number(s.end) || 0) * 1000)), durMs);
                    send({
                        type: 'cue',
                        fromMs: segStartMs + relFrom,
                        toMs: segStartMs + relTo,
                        text, final: true, engine: r.engine || engine, language: r.language || hello.language || null,
                    });
                }
                return durMs;
            } finally {
                try { fs.unlinkSync(filePath); } catch { /* */ }
            }
        }
        let flushQueued = false;
        // Bounded queue (09:48): audio bytes waiting behind the serial chain count against a
        // cap; past it the socket is refused (audio.too_large + close) instead of buffering a
        // flood in memory. Control jobs (0 bytes) always queue behind whatever is pending.
        // Control work is bounded too (09:57): flushed sends coalesce into one pending frame
        // and bye is terminal-once, so a flush/bye flood behind a slow segment cannot grow the
        // chain without limit; the pending-control cap is the backstop for any control job.
        let byeQueued = false;
        let pendingControl = 0;
        const enqueueControl = (job) => {
            if (closed) return false;
            if (pendingControl >= 4) {
                fail('audio.too_large', 'too many pending control messages; slow down');
                closed = true;
                try { ws.close(4400, 'audio.too_large'); } catch { /* closing */ }
                return false;
            }
            pendingControl++;
            const run = async () => { try { if (!closed) await job(); } finally { pendingControl--; } };
            chain = chain.then(run, run);
            return true;
        };
        let pendingJobs = 0;
        const enqueue = (job, bytes = 0) => {
            if (closed) return false;
            if (bytes > 0 && queuedBytes + bytes > MAX_BUFFER_BYTES) {
                fail('audio.too_large', 'queued audio is full; slow down or flush');
                closed = true;
                try { ws.close(4400, 'audio.too_large'); } catch { /* closing */ }
                return false;
            }
            if (pendingJobs >= MAX_QUEUED_JOBS) {
                fail('audio.too_large', 'too many queued segments; slow down');
                closed = true;
                try { ws.close(4400, 'audio.too_large'); } catch { /* closing */ }
                return false;
            }
            // An audio segment behind a pending flushed ack ends that flush's boundary
            // (10:13): the next flush gets its own ack after its own audio, never the
            // coalesced one from before the intervening segment.
            flushQueued = false;
            queuedBytes += bytes;
            pendingJobs++;
            const run = async () => { try { if (!closed) await job(); } finally { queuedBytes -= bytes; pendingJobs--; } };
            chain = chain.then(run, run);
            return true;
        };

        ws.on('message', (data, isBinary) => {
            if (isBinary) {
                if (!hello) { fail('audio.hello_first', 'send a hello JSON frame before audio'); return; }
                const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
                if (!buf.length) { fail('audio.empty', 'empty audio frame'); return; }
                if (hello.format === 'wav') {
                    // Reserve this segment's span NOW from its real duration: messages that
                    // arrive while earlier segments are still transcribing must queue behind
                    // them in time, never on top of them (09:48).
                    const durMs = wavDurationMs(buf) ?? hello.segmentMs;
                    const startMs = nextStartMs;
                    nextStartMs += durMs;
                    segIndex++;
                    enqueue(async () => {
                        try { await transcribeWav(buf, startMs, durMs); }
                        catch (err) { fail((err && err.code) || 'audio.transcribe_failed', String((err && err.message) || err)); }
                    }, buf.length);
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
                        const startMs = nextStartMs;
                        nextStartMs += hello.segmentMs;
                        segIndex++;
                        const wav = Buffer.concat([wavHeaderPcm16(hello.sampleRate, seg.length), seg]);
                        enqueue(async () => {
                            try { await transcribeWav(wav, startMs, hello.segmentMs); }
                            catch (err) { fail((err && err.code) || 'audio.transcribe_failed', String((err && err.message) || err)); }
                        }, seg.length);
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
                    const durMs = Math.round((all.length * 1000) / (hello.sampleRate * 2));
                    const startMs = nextStartMs;
                    nextStartMs += durMs;
                    segIndex++;
                    const wav = Buffer.concat([wavHeaderPcm16(hello.sampleRate, all.length), all]);
                    enqueue(async () => {
                        try { await transcribeWav(wav, startMs, durMs); }
                        catch (err) { fail((err && err.code) || 'audio.transcribe_failed', String((err && err.message) || err)); }
                    }, all.length);
                }
                if (!flushQueued) {
                    flushQueued = true;
                    enqueueControl(async () => { flushQueued = false; send({ type: 'flushed' }); });
                }
                return;
            }
            if (msg.type === 'bye') {
                if (!byeQueued) {
                    byeQueued = true;
                    enqueueControl(async () => { try { ws.close(1000, 'bye'); } catch { /* */ } });
                }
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
/** Duration parse over a header slice + the file's true size (10:40): the data chunk is
 * clamped to bytes actually present, so a header claiming more audio than the file holds
 * prices only what is there. Null when unreadable or the data chunk starts past the slice. */
function wavDurationFromParts(head, totalSize) {
    try {
        if (!Buffer.isBuffer(head) || head.length < 44 || head.toString('ascii', 0, 4) !== 'RIFF') return null;
        let byteRate = 0; let channels = 0; let sampleRate = 0; let bits = 0; let dataBytes = 0; let sawData = false;
        for (let off = 12; off + 8 <= head.length;) {
            const id = head.toString('ascii', off, off + 4);
            const size = head.readUInt32LE(off + 4);
            if (id === 'fmt ' && size >= 16 && off + 24 <= head.length) {
                channels = head.readUInt16LE(off + 10);
                sampleRate = head.readUInt32LE(off + 12);
                byteRate = head.readUInt32LE(off + 16);
                bits = head.readUInt16LE(off + 22);
            }
            if (id === 'data') { sawData = true; dataBytes = Math.max(0, Math.min(size, totalSize - (off + 8))); break; }
            off += 8 + size + (size % 2);
        }
        if (!sawData) return null;
        const rate = byteRate > 0 ? byteRate : (sampleRate > 0 && channels > 0 && bits > 0 ? sampleRate * channels * (bits / 8) : 0);
        return { dataBytes, ms: rate > 0 && dataBytes > 0 ? Math.round((dataBytes / rate) * 1000) : null };
    } catch { return null; }
}

/** The audio's own duration in seconds, measured from the file (10:40) -- the only duration
 *  the paid lane prices from, validated before admission rather than trusted from a caller. */
function derivedSecondsFromFile(filePath) {
    let fd = null;
    try {
        fd = fs.openSync(filePath, 'r');
        const size = fs.fstatSync(fd).size;
        const head = Buffer.alloc(Math.min(size, 8192));
        if (head.length) fs.readSync(fd, head, 0, head.length, 0);
        const info = wavDurationFromParts(head, size);
        return info && info.ms != null ? info.ms / 1000 : null;
    } catch { return null; }
    finally { if (fd !== null) { try { fs.closeSync(fd); } catch { /* closing */ } } }
}

/** Normalize a segment to canonical 16 kHz mono PCM16 WAV (10:56): after this the header
 * IS the bytes, so the measured duration prices exactly the file that is sent -- no
 * header claim can bill differently from what was reserved. Null when ffmpeg is absent
 * or fails; the caller then refuses paid dispatch (the header alone cannot bound the bill). */
function normalizeWav(filePath) {
    return new Promise((resolve) => {
        const out = `${filePath}.norm.wav`;
        execFile('ffmpeg', ['-y', '-i', filePath, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', out], { timeout: 30000 }, (err) => {
            if (err) { try { fs.unlinkSync(out); } catch { /* nothing to clean */ } return resolve(null); }
            resolve(out);
        });
    });
}

function defaultTranscribeSegment(config, log, { admitPaidSegment = null, settlePaidSegment = null, releasePaidSegment = null, deepgramFactory = null } = {}) {
    let whisper = null;
    let deepgram = null;
    return async ({ filePath, language, engine, claims = null, seconds = 0 }) => {
        const want = engine === 'deepgram' ? 'deepgram' : 'whisper';
        if (want === 'deepgram') {
            const apiKey = config.deepgramApiKey || process.env.DEEPGRAM_API_KEY || '';
            if (!apiKey) { const e = new Error('no Deepgram key configured on this host'); e.code = 'audio.engine_unavailable'; throw e; }
            // Paid lane (09:48): reserve budget BEFORE the provider call; with no admission
            // wired the lane refuses rather than spending unbudgeted. A denial (quota) throws
            // before any Deepgram call is made.
            if (!admitPaidSegment) { const e = new Error('the paid Deepgram lane needs budget admission, which is not wired on this deployment'); e.code = 'audio.budget_unavailable'; throw e; }
            // Validate the duration against the audio itself BEFORE admission (10:40):
            // price from the measured bytes, never a caller-claimed span, and refuse when
            // the claim and the measurement disagree beyond rounding.
            const measuredSeconds = derivedSecondsFromFile(filePath);
            if (!(measuredSeconds > 0)) { const e = new Error('cannot price a segment whose duration cannot be derived from its audio'); e.code = 'audio.bad_segment'; throw e; }
            if (Number(seconds) > 0 && Math.abs(measuredSeconds - Number(seconds)) > Math.max(1, measuredSeconds * 0.25)) {
                const e = new Error('claimed segment duration does not match the audio itself');
                e.code = 'audio.bad_segment';
                throw e;
            }
            const normalizedPath = await normalizeWav(filePath);
            const measuredSend = normalizedPath ? derivedSecondsFromFile(normalizedPath) : null;
            // Paid dispatch requires measured normalized audio (11:17): without a normalized
            // file whose own bytes measure, the only duration left is the caller's header --
            // which does not bound billable audio -- so the segment is refused, never sent.
            if (!normalizedPath || !(measuredSend > 0)) {
                if (normalizedPath) { try { fs.unlinkSync(normalizedPath); } catch { /* nothing to clean */ } }
                const e = new Error('cannot price the normalized audio this segment would send; paid dispatch refused');
                e.code = 'audio.bad_segment';
                throw e;
            }
            // The normalized temp file's whole lifetime is enclosed (11:17): admission below
            // can refuse (quota) before the transcribe block, and the file must not outlive
            // either path -- it used to wait for the socket to close.
            let admission = null;
            try {
                admission = await admitPaidSegment({ claims, seconds: measuredSend });
                if (!deepgram) deepgram = deepgramFactory ? deepgramFactory({ apiKey }) : require('../providers/deepgram').createDeepgramProvider({ key: 'deepgram' }, { apiKey });
                const r = await deepgram.transcribe({ filePath: normalizedPath, language: language || undefined });
                // Reconcile against the provider's own usage when it reports one (10:40);
                // the reservation was priced on the normalized measured seconds.
                const billedSeconds = Number(r && r.durationSeconds) > 0 ? Number(r.durationSeconds) : measuredSend;
                if (settlePaidSegment) {
                    try { await settlePaidSegment({ admission, result: r, seconds: billedSeconds }); }
                    catch (err) { if (log && typeof log.warn === 'function') log.warn(`[ai] audio-stream quota accounting failed: ${err && err.message}`); }
                }
                return { ...r, engine: 'deepgram' };
            } catch (err) {
                // Release ONLY on confirmed non-dispatch (10:56): provider.input (never
                // sent) and provider.auth (rejected pre-billing). Errors, timeouts and
                // missing usage after submission are ambiguous -- the reservation stays
                // held for reconciliation instead of being given back.
                const confirmedUnbilled = err && (err.code === 'provider.input' || err.code === 'provider.auth');
                if (confirmedUnbilled && releasePaidSegment) {
                    try { await releasePaidSegment(admission); }
                    catch (relErr) { if (log && typeof log.warn === 'function') log.warn(`[ai] audio-stream reservation release failed: ${relErr && relErr.message}`); }
                }
                throw err;
            } finally {
                try { fs.unlinkSync(normalizedPath); } catch { /* already gone */ }
            }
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

/** Deepgram's per-minute price from the setup catalog (the same rate card batch runs price
 *  from); the Nova-3 monolingual minute price is the fallback when the catalog is unavailable. */
function deepgramUsdPerMinute() {
    try {
        const catalog = require('../setup/catalog');
        const step = catalog.BY_ID && catalog.BY_ID.stt;
        const offer = step ? (catalog.offersOf(step) || []).find((o) => o && o.provider === 'deepgram') : null;
        const usd = offer && offer.price && Number(offer.price.per_minute_usd);
        if (usd > 0) return usd;
    } catch { /* catalog unavailable: the published fallback below */ }
    return 0.0077;
}

/** The quota context a verified socket token reserves paid segments under (09:48): the
 *  same requester/actor scopes runs reserve with, from claims alone. */
function quotaCtxForClaims(claims) {
    const c = claims || {};
    const onBehalf = typeof c.on_behalf_of === 'string' && c.on_behalf_of ? c.on_behalf_of : null;
    const m = /^(svc|app|mod):(.+)$/.exec(String(c.sub || ''));
    if (m) return { requesterType: m[1] === 'svc' ? 'service' : m[1], requesterId: m[2], workflowKey: 'audio.stream', ...(onBehalf ? { actorKey: onBehalf } : {}) };
    const personId = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(c.subject_id || '')) ? String(c.subject_id)
        : /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(c.sub || '')) ? String(c.sub) : String(c.sub || 'unknown');
    return { requesterType: 'user', requesterId: personId, workflowKey: 'audio.stream', actorKey: onBehalf || `user:${personId}` };
}

module.exports = { attachAudioStream, defaultTranscribeSegment, wavDurationMs, wavAudioInfo, quotaCtxForClaims, deepgramUsdPerMinute, _wavHeaderPcm16: wavHeaderPcm16 };
