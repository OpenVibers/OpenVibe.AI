#!/usr/bin/env node
'use strict';
/**
 * Measure video.analyze on synthetic clips: what a depth takes, hears, covers and costs (the audio-first
 * Basic question, plan new 244).
 *
 *   node scripts/video-analysis-measure.js [--depths basic,standard] [--clips silent,speech,noisy]
 *        [--repeats 3] [--seconds <n>] [--segment <n>] [--snr-db 6] [--json] [--write]
 *        [--doc docs/video-analysis.md] [--whisper-bin <path>] [--whisper-model <path>] [--keep]
 *
 * What it does
 *   1. makes three clips with ffmpeg: a silent one (a picture and digital silence), a speech-only one (a
 *      synthetic voice reading a fixed text) and a noisy one (the same words with pink noise behind them);
 *   2. boots this service on a throwaway embedded database, on a loopback port, with a loopback stand-in for
 *      OpenVibe.Media, and signs its own service token;
 *   3. runs every depth asked for on every clip through POST /api/v1/video-analyses, and waits for each run;
 *   4. reads back runtime, accuracy (the words heard against the words written for the voice), scope (what
 *      the report covers) and cost (the list price and what the providers were paid);
 *   5. prints the table and, with --write, replaces the measured section of docs/video-analysis.md.
 *
 * What it never does: touch a production database or a real provider key (the environment it boots with is
 * built here, name by name), publish its runs to OpenVibe.Events (the outbox is off while it boots), fetch
 * anything but its own clips from this host, or invent a number. A depth the service does not offer is
 * reported as not offered, and an accuracy is published only when a real recognizer answered the speech
 * route: the deterministic stub's words are not a measurement of hearing.
 *
 * The vision route and the model that writes the analysis are the deterministic stub, so the runtime and
 * the measured cost are those of the pipeline with local tools and no paid model; the list price is the
 * service's own. Exit 0 when every depth asked for was measured, 1 when a run failed, 2 on a wrong argument
 * or a host without ffmpeg, 3 when something asked for could not be measured (a depth the service does not
 * offer, or a speech route that was not a real recognizer).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const nodeHttp = require('http');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { parseArgs } = require('util');

const START = '<!-- video-analysis-measure:start -->';
const END = '<!-- video-analysis-measure:end -->';

/**
 * The words the synthetic voice says: the ground truth every transcript is compared with. Ordinary words
 * only, so a recognizer's spelling of a name or a number cannot be the difference between right and wrong.
 */
const SPEECH = [
    'The quick brown fox jumps over the lazy dog.',
    'This clip was made by a script, and nobody spoke it.',
    'Every word in this sentence was written for a synthetic voice to read aloud.',
    'The script counts the words the analysis heard and compares them with the words on this page.',
    'A silent clip should produce no words at all.',
    'A noisy clip carries the same words with noise behind them.',
    'The picture changes many times, so a depth that reads frames has something to look at.',
    'The clock starts when the run is created and stops when the report is stored.',
    'Nothing here is private, and nothing here costs money.',
    'When the run ends, the report says what was measured, what was heard, what was seen, and what it cost.',
].join(' ');

/** The clips: the same picture for all three, and the audio is what tells them apart. */
const CLIPS = {
    silent: { key: 'silent', label: 'silent', audio: 'digital silence' },
    speech: { key: 'speech', label: 'speech-only', audio: 'a synthetic voice, no noise' },
    noisy: { key: 'noisy', label: 'noisy', audio: 'the same voice with pink noise behind it' },
};

/** The lavfi pictures the clip cuts between, so the scene detector has cuts to find. */
const PICTURES = ['testsrc2', 'smptebars', 'rgbtestsrc', 'yuvtestsrc'];

// ── words and accuracy ────────────────────────────────────────────────────────────────────────────────

/** The words of a text, compared the way a transcript is: lower case, no punctuation, apostrophes kept. */
function words(text) {
    return String(text == null ? '' : text).toLowerCase().replace(/[\u2018\u2019]/g, "'").match(/[a-z0-9']+/g) || [];
}

/**
 * What a transcript got right against the words that were said: the edit distance between the two word
 * lists, with the substitutions, the deletions (words missed) and the insertions (words heard that were
 * never said) counted apart. Accuracy is 1 - WER; with nothing said there is no accuracy to compute, and
 * what matters is how many words were invented.
 */
function wordAccuracy(reference, heard) {
    const a = Array.isArray(reference) ? reference : words(reference);
    const b = Array.isArray(heard) ? heard : words(heard);
    const n = a.length; const m = b.length;
    const d = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
    for (let i = 0; i <= n; i++) d[i][0] = i;
    for (let j = 0; j <= m; j++) d[0][j] = j;
    for (let i = 1; i <= n; i++) {
        for (let j = 1; j <= m; j++) {
            d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        }
    }
    let i = n; let j = m;
    let matched = 0; let substitutions = 0; let deletions = 0; let insertions = 0;
    while (i > 0 || j > 0) {
        if (i > 0 && j > 0 && d[i][j] === d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)) {
            if (a[i - 1] === b[j - 1]) matched++; else substitutions++;
            i--; j--;
        } else if (i > 0 && d[i][j] === d[i - 1][j] + 1) { deletions++; i--; } else { insertions++; j--; }
    }
    const errors = substitutions + deletions + insertions;
    return {
        reference: n, heard: m, matched, substitutions, deletions, insertions, invented: insertions,
        accuracy: n ? Math.max(0, (n - errors) / n) : null,
        recall: n ? matched / n : null,
        precision: m ? matched / m : null,
    };
}

// ── the clips ─────────────────────────────────────────────────────────────────────────────────────────

/** One ffmpeg (or ffprobe) run in a directory; the tail of its log is the error when it fails. */
function runTool(bin, args, { cwd = process.cwd() } = {}) {
    const res = spawnSync(bin, args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    if (res.error) throw new Error(bin + ' could not be run: ' + res.error.message);
    if (res.status !== 0) throw new Error(bin + ' exited ' + res.status + ': ' + String(res.stderr || '').trim().split('\n').slice(-3).join(' | ').slice(0, 400));
    return res;
}

/** The mean level of a WAV in dB (ffmpeg's volumedetect), or null when it says nothing. */
function meanVolume(bin, file, cwd) {
    const res = runTool(bin, ['-hide_banner', '-nostats', '-nostdin', '-i', file, '-af', 'volumedetect', '-f', 'null', '-'], { cwd });
    const m = /mean_volume:\s*(-?[\d.]+) dB/.exec(String(res.stderr || ''));
    return m ? Number(m[1]) : null;
}

const r2 = (n) => Math.round(n * 100) / 100;

/**
 * The three clips in a directory, all the same length and the same picture.
 *
 * The voice is ffmpeg's own (the flite filter), reading the fixed text from a file, so the words that were
 * said are known exactly. The clip is as long as the voice needs, rounded up to whole segments; the picture
 * cuts to another test pattern every segment. The noisy clip adds pink noise from a fixed seed, turned down
 * until its mean level is snrDb under the voice's (measured with ffmpeg, not assumed).
 */
function buildClips({ dir, ffmpeg = 'ffmpeg', ffprobe = 'ffprobe', seconds = null, segmentSec = 5, snrDb = 6, voice = 'slt', seed = 12345 } = {}) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'speech.txt'), SPEECH + '\n');
    const quiet = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y'];
    runTool(ffmpeg, [...quiet, '-f', 'lavfi', '-i', 'flite=textfile=speech.txt:voice=' + voice, '-ac', '1', '-ar', '16000', 'speech.wav'], { cwd: dir });
    const speechSeconds = Number(runTool(ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', 'speech.wav'], { cwd: dir }).stdout) || 0;
    const segments = Math.max(1, Math.round((Number(seconds) > 0 ? Number(seconds) : Math.ceil(speechSeconds / segmentSec) * segmentSec) / segmentSec));
    const total = segments * segmentSec;

    // The picture: segments of a test pattern each, cut together.
    const inputs = []; const pads = [];
    for (let i = 0; i < segments; i++) {
        inputs.push('-f', 'lavfi', '-t', String(segmentSec), '-i', PICTURES[i % PICTURES.length] + '=size=640x360:rate=15');
        pads.push('[' + i + ':v]');
    }
    runTool(ffmpeg, [...quiet, ...inputs, '-filter_complex', pads.join('') + 'concat=n=' + segments + ':v=1:a=0[v]', '-map', '[v]',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', 'picture.mp4'], { cwd: dir });

    // The audio of each clip, as long as the picture.
    runTool(ffmpeg, [...quiet, '-f', 'lavfi', '-t', String(total), '-i', 'anullsrc=r=16000:cl=mono', 'silent.wav'], { cwd: dir });
    runTool(ffmpeg, [...quiet, '-i', 'speech.wav', '-af', 'apad=whole_dur=' + total, '-t', String(total), 'speech-full.wav'], { cwd: dir });
    runTool(ffmpeg, [...quiet, '-f', 'lavfi', '-i', 'anoisesrc=c=pink:r=16000:a=1:d=' + total + ':s=' + seed, 'noise.wav'], { cwd: dir });
    const speechMean = meanVolume(ffmpeg, 'speech-full.wav', dir);
    const noiseMean = meanVolume(ffmpeg, 'noise.wav', dir);
    if (speechMean == null || noiseMean == null) throw new Error('ffmpeg did not measure the level of the voice or the noise');
    const gain = r2((speechMean - Number(snrDb)) - noiseMean);
    runTool(ffmpeg, [...quiet, '-i', 'speech-full.wav', '-i', 'noise.wav',
        '-filter_complex', '[1:a]volume=' + gain + 'dB[n];[0:a][n]amix=inputs=2:duration=first:normalize=0[a]', '-map', '[a]', '-t', String(total), 'noisy.wav'], { cwd: dir });

    const clips = [];
    for (const clip of Object.values(CLIPS)) {
        const audio = clip.key === 'silent' ? 'silent.wav' : clip.key === 'speech' ? 'speech-full.wav' : 'noisy.wav';
        const file = clip.key + '.mp4';
        runTool(ffmpeg, [...quiet, '-i', 'picture.mp4', '-i', audio, '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '64k', '-t', String(total), '-movflags', '+faststart', file], { cwd: dir });
        // A clip cut shorter than the voice says only part of the words, and which part is not known: no ground truth.
        clips.push({ ...clip, file, path: path.join(dir, file), seconds: total, words: clip.key === 'silent' ? [] : (total < speechSeconds - 0.05 ? null : words(SPEECH)) });
    }
    return {
        dir, seconds: total, segments, segment_sec: segmentSec, voice,
        speech: { text: SPEECH, words: words(SPEECH), seconds: r2(speechSeconds) },
        noise: { kind: 'pink', seed, snr_db: Number(snrDb), gain_db: gain, voice_mean_db: speechMean, noise_mean_db: r2(noiseMean + gain) },
        clips,
    };
}

// ── one run, read back ─────────────────────────────────────────────────────────────────────────────────

const AUDIO_STEPS = ['probe', 'transcript', 'analyse', 'explicit', 'report'];
const FRAME_STEPS = ['keyframes', 'describe'];
const sum = (list, pick) => list.reduce((n, x) => n + (Number(pick(x)) || 0), 0);
const median = (list) => {
    const s = list.filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
    if (!s.length) return null;
    const mid = Math.floor(s.length / 2);
    return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
};

/**
 * One finished run as a row: runtime (the wall clock, and the audio steps and the frame steps apart),
 * accuracy (only when a real recognizer answered the speech route), scope (what the report covers) and cost
 * (the list price the caller is charged and what the providers were paid).
 */
function summarizeRun({ depth, clip, created = {}, state = {}, report = null, requests = [], wallMs = null }) {
    const steps = (report && report.receipt && Array.isArray(report.receipt.steps) ? report.receipt.steps : []);
    // The speech route that answered: the request the pool logged as ok, not the ones it tried and dropped.
    const speech = requests.filter((r) => r.operation === 'transcribe');
    const answered = speech.find((r) => r.status === 'ok') || null;
    const speechRoute = answered
        ? { provider: answered.provider_key || null, model: answered.model_key || null, windows: speech.length, windows_ok: speech.filter((r) => r.status === 'ok').length, synthetic: answered.provider_key === 'stub' }
        : null;
    const heard = report ? report.transcript.text : '';
    // The words the clip was made to say: none for a silent clip, null when the clip was cut shorter than the voice.
    const known = Array.isArray(clip.words);
    const counted = known ? wordAccuracy(clip.words, heard) : null;
    let accuracy;
    if (!known) accuracy = { measured: false, reason: 'the clip was cut shorter than the words written for the voice' };
    else if (!speechRoute) accuracy = { measured: false, reason: 'no speech route answered' };
    else if (speechRoute.synthetic) accuracy = { measured: false, reason: 'the deterministic stub answered the speech route' };
    else accuracy = { measured: true, ...counted };
    const keyframes = report && Array.isArray(report.keyframes) ? report.keyframes : [];
    // The model calls the report lists by step: what reading the frames spent, and what writing the analysis spent.
    const models = report && report.receipt && Array.isArray(report.receipt.models) ? report.receipt.models : [];
    const tokensOf = (step) => sum(models.filter((m) => m.step === step), (m) => (Number(m.tokens_in) || 0) + (Number(m.tokens_out) || 0));
    const transcriptStep = steps.find((s) => s.key === 'transcript');
    const gaps = Array.isArray(state.gaps) ? state.gaps : [];
    return {
        depth, clip: clip.key, clip_label: clip.label, offered: true,
        status: state.status || null,
        error: state.error || null,
        wall_ms: wallMs,
        runtime: {
            steps_ms: sum(steps, (s) => s.ms),
            audio_ms: sum(steps.filter((s) => AUDIO_STEPS.includes(s.key)), (s) => s.ms),
            frames_ms: sum(steps.filter((s) => FRAME_STEPS.includes(s.key)), (s) => s.ms),
        },
        accuracy,
        scope: {
            frames_taken: keyframes.length,
            frames_read: keyframes.filter((f) => f.caption).length,
            on_screen_text: keyframes.filter((f) => f.text).length,
            words: report && report.transcript ? report.transcript.words.length : 0,
            chapters: report && Array.isArray(report.chapters) ? report.chapters.length : 0,
            entities: report && Array.isArray(report.entities) ? report.entities.length : 0,
            tags: report && Array.isArray(report.tags) ? report.tags.length : 0,
            transcript_status: transcriptStep ? transcriptStep.status : null,
            gaps,
        },
        cost: {
            price_usd: Number(created.price_usd) || 0,
            measured_usd: report && report.receipt ? Number(report.receipt.cost_usd) || 0 : 0,
            audio_usd: Math.round(sum(requests.filter((r) => r.operation === 'transcribe' || r.operation === 'chat'), (r) => r.cost_usd) * 1e6) / 1e6,
            tokens_in: sum(requests, (r) => r.tokens_in),
            tokens_out: sum(requests, (r) => r.tokens_out),
            tokens_frames: tokensOf('describe'),
            tokens_written: tokensOf('analyse'),
        },
        speech_route: speechRoute,
        model_routes: [...new Set(requests.filter((r) => r.operation !== 'transcribe' && r.status === 'ok').map((r) => r.provider_key).filter(Boolean))],
    };
}

/**
 * Several runs of one cell: the median runtime of all of them, and the accuracy, the scope and the cost of the
 * first run a real recognizer answered (the same clip and the same routes every time); when no run had one, of
 * the first run. A run whose recognizer was cut or killed says nothing about hearing, so it never supplies the
 * accuracy of the cell.
 */
function mergeRepeats(rows) {
    if (!rows.length) return null;
    const measured = (r) => Boolean(r.accuracy && r.accuracy.measured);
    const heard = rows.find(measured) || rows[0];
    return {
        ...heard,
        runs: rows.length,
        runs_heard: rows.filter(measured).length,
        wall_ms: median(rows.map((r) => r.wall_ms)),
        runtime: {
            steps_ms: median(rows.map((r) => r.runtime.steps_ms)),
            audio_ms: median(rows.map((r) => r.runtime.audio_ms)),
            frames_ms: median(rows.map((r) => r.runtime.frames_ms)),
        },
    };
}

// ── the service, and the runs ──────────────────────────────────────────────────────────────────────────

/** A loopback stand-in for OpenVibe.Media: it serves the clips and nothing else. */
async function mediaStandIn(dir) {
    const server = nodeHttp.createServer((req, res) => {
        const name = /^\/clips\/([a-z]+\.mp4)$/.exec(String(req.url || ''));
        const file = name ? path.join(dir, name[1]) : null;
        if (!file || !fs.existsSync(file)) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{}'); return; }
        const bytes = fs.readFileSync(file);
        res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(bytes.length) });
        res.end(bytes);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return {
        url: 'http://127.0.0.1:' + server.address().port,
        close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
    };
}

/**
 * This service, on a throwaway embedded database in dir, on a loopback port, with an environment built here:
 * no DATABASE_URL, no provider key, no Network or Events URL. The speech route is whatever local recognizer
 * this host has (whisper.cpp through WHISPER_BIN/WHISPER_MODEL, Parakeet through PARAKEET_*), passed in or
 * already in the environment; everything else is the deterministic stub.
 */
/** The environment names of a local speech recognizer, the only ones that pass through from the operator's own. */
const SPEECH_ENV = ['WHISPER_BIN', 'WHISPER_MODEL', 'WHISPER_MODEL_LIVE', 'WHISPER_MODEL_MULTI', 'WHISPER_VAD_MODEL', 'WHISPER_VAD', 'WHISPER_THREADS', 'WHISPER_BEAM', 'WHISPER_MAX_CONCURRENT', 'PARAKEET_BIN', 'PARAKEET_MODEL', 'ASR_ENGINE'];

/**
 * The environment the harness boots with, name by name. Nothing else is taken from the operator's environment:
 * no DATABASE_URL, no provider key, no Network or Events URL, so a run here can reach neither production nor a
 * paid provider.
 */
function harnessEnv({ dir, mediaUrl, publicKey, whisperBin = null, whisperModel = null, from = process.env }) {
    const pass = {};
    for (const name of SPEECH_ENV) if (from[name] != null && from[name] !== '') pass[name] = from[name];
    return {
        NODE_ENV: 'test', PORT: '0', HOST: '127.0.0.1', OV_NETWORK_PUBLIC_KEY: publicKey,
        AI_PROVIDER_RETRY_DELAY_MS: '5', AI_QUOTA_SERVICE_RPM: '0', AI_QUOTA_SERVICE_RPD: '0', AI_STUB_FALLBACK: '1',
        // A person waiting gives an offer measured slow ten seconds to start answering, then the next model answers. A local
        // recognizer on a busy host is slow by nature, and what this measures is the recognizer, not the hand-over.
        AI_FIRST_ANSWER_MS: '0',
        AI_VIDEO_ANALYSIS_DIR: path.join(dir, 'video-tmp'), AI_VIDEO_ANALYSIS_DISK_RESERVE_BYTES: '0',
        OV_MEDIA_INTERNAL_URL: mediaUrl, OV_MEDIA_URL: mediaUrl,
        ...pass,
        ...(whisperBin ? { WHISPER_BIN: whisperBin } : {}),
        ...(whisperModel ? { WHISPER_MODEL: whisperModel } : {}),
    };
}

/**
 * Start the service with its Events outbox off. The built environment does not reach server/events.js: start() calls
 * events.init(db, { log }), which reads EVENTS_URL and OV_OAUTH_CLIENT_SECRET from process.env, so an operator who
 * sourced ai.env (for WHISPER_*) would have every measured run's ai.run.*, ai.call.recorded and
 * ai.video_analysis.updated published to the real Events. EVENTS_PUBLISH=off is set while it starts (the only time
 * init reads it) and put back after; an outbox already running in this process, or one that started anyway, refuses
 * the measurement.
 */
async function startOffline(boot, { events = require('../server/events'), env = process.env } = {}) {
    if ((await events.status()).enabled) throw new Error('the Events outbox already runs in this process: the measured runs would be published');
    const had = Object.prototype.hasOwnProperty.call(env, 'EVENTS_PUBLISH');
    const was = env.EVENTS_PUBLISH;
    env.EVENTS_PUBLISH = 'off';
    let h;
    try { h = await boot(); } finally { if (had) env.EVENTS_PUBLISH = was; else delete env.EVENTS_PUBLISH; }
    if ((await events.status()).enabled) {
        await h.close().catch(() => {});
        throw new Error('the Events outbox started: the measured runs would be published');
    }
    return h;
}

async function bootService({ dir, mediaUrl, whisperBin = null, whisperModel = null, log = console }) {
    const { load } = require('../server/config');
    const { start } = require('../server/index');
    const { createDb } = require('openvibe-sdk/db');
    const { MIGRATIONS } = require('../server/db');
    const { serviceAuth } = require('openvibe-contracts');
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    const now = Math.floor(Date.now() / 1000);
    const token = serviceAuth.signServiceToken({
        iss: 'https://openvibe.network', sub: 'svc:measure', actor_type: 'service', aud: ['openvibe.ai'],
        cap: ['ai.run.create', 'ai.run.read'], ns: ['*'], iat: now, exp: now + 6 * 3600, jti: 'tok_' + crypto.randomBytes(8).toString('hex'),
    }, privateKey);
    const env = harnessEnv({ dir, mediaUrl, publicKey, whisperBin, whisperModel });
    const quiet = { log() {}, info() {}, warn(m) { log.warn?.('[measure] ' + m); }, error(m) { log.error?.('[measure] ' + m); } };
    const db = createDb({ pglite: path.join(dir, 'pglite'), service: 'ai', log: quiet });
    await db.migrate({ dir: MIGRATIONS, log: quiet });
    let h;
    try { h = await startOffline(() => start({ config: load(env), db, env, log: quiet, listen: true })); } catch (e) { await db.close().catch(() => {}); throw e; }
    return {
        base: 'http://127.0.0.1:' + h.server.address().port,
        token,
        close: async () => { await h.close(); await db.close(); },
    };
}

async function api(base, token, method, p, body = undefined) {
    const res = await fetch(base + p, {
        method,
        headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: res.status, body: json, text };
}

/** One analysis: start it, wait for it to end, read the report and the run's request log. */
async function runOne({ base, token, clip, depth, seconds, timeoutMs = 30 * 60000 }) {
    const started = Date.now();
    const created = await api(base, token, 'POST', '/api/v1/video-analyses', { url: clip.url, depth, language: 'en', duration_s: seconds });
    if (created.status !== 202) throw new Error('the service refused the run (' + created.status + '): ' + created.text.slice(0, 300));
    const id = created.body.video_analysis.id;
    let state = null;
    for (;;) {
        const r = await api(base, token, 'GET', '/api/v1/video-analyses/' + id + '/state');
        state = r.body && r.body.video_analysis;
        if (state && ['succeeded', 'failed', 'cancelled'].includes(state.status)) break;
        if (Date.now() - started > timeoutMs) throw new Error('the run ' + id + ' did not end within ' + Math.round(timeoutMs / 1000) + ' s');
        await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const wallMs = Date.now() - started;
    const whole = await api(base, token, 'GET', '/api/v1/video-analyses/' + id);
    const run = await api(base, token, 'GET', '/api/v1/runs/' + id);
    return summarizeRun({
        depth, clip, created: created.body, state: whole.body && whole.body.video_analysis ? whole.body.video_analysis : state,
        report: whole.body && whole.body.video_analysis ? whole.body.video_analysis.report : null,
        requests: run.body && Array.isArray(run.body.requests) ? run.body.requests : [],
        wallMs,
    });
}

/**
 * Every depth on every clip. A depth the service does not offer (GET /api/v1/video-analyses/pricing is the
 * list) gets a row that says so and no run; nothing is measured in its name.
 */
async function measure({ base, token, clips, depths = ['basic', 'standard'], repeats = 1, timeoutMs = 30 * 60000, progress = null }) {
    const pricing = await api(base, null, 'GET', '/api/v1/video-analyses/pricing');
    const offered = pricing.body && Array.isArray(pricing.body.depths) ? pricing.body.depths.map((d) => d.key) : [];
    const rows = [];
    for (const depth of depths) {
        if (!offered.includes(depth)) { rows.push({ depth, offered: false, offered_depths: offered }); continue; }
        for (const clip of clips) {
            const runs = [];
            for (let i = 0; i < Math.max(1, repeats); i++) {
                progress?.(depth + ' / ' + clip.label + (repeats > 1 ? ' (run ' + (i + 1) + ' of ' + repeats + ')' : ''));
                runs.push(await runOne({ base, token, clip, depth, seconds: clip.seconds, timeoutMs }));
            }
            rows.push(mergeRepeats(runs));
        }
    }
    return { offered, rows };
}

// ── the document ───────────────────────────────────────────────────────────────────────────────────────

const secs = (ms) => (ms == null ? 'n/a' : (ms / 1000).toFixed(1) + ' s');
const usd = (n) => '$' + (Number(n) || 0).toFixed(4);
const pct = (n) => (n == null ? 'n/a' : (n * 100).toFixed(1) + ' %');
const count = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');

/** The cells of one row: runtime, accuracy, scope, cost. */
function cells(row) {
    if (!row.offered) {
        return ['not offered by this service', 'not measured', 'not measured', 'not measured'];
    }
    const runtime = row.status !== 'succeeded'
        ? 'the run ' + row.status + (row.error && row.error.code ? ' (' + row.error.code + ')' : '')
        : secs(row.wall_ms) + ' wall, of it ' + secs(row.runtime.audio_ms) + ' audio steps and ' + secs(row.runtime.frames_ms) + ' frame steps';
    const a = row.accuracy;
    let accuracy;
    if (!a.measured) accuracy = 'not measured: ' + a.reason;
    else if (!a.reference) accuracy = 'nothing was said; ' + a.invented + (a.invented === 1 ? ' word' : ' words') + ' heard';
    else accuracy = pct(a.accuracy) + ' of ' + count(a.reference, 'word') + ' (' + a.matched + ' right, ' + a.substitutions + ' wrong, ' + a.deletions + ' missed, ' + a.insertions + ' extra)';
    const s = row.scope;
    const scope = s.frames_read + ' of ' + s.frames_taken + ' frames read, ' + count(s.words, 'word') + ', ' + count(s.chapters, 'chapter') + ', ' + count(s.entities, 'name') + ', ' + count(s.gaps.length, 'gap');
    const cost = usd(row.cost.price_usd) + ' list, ' + usd(row.cost.measured_usd) + ' paid to providers, ' + count(row.cost.tokens_in + row.cost.tokens_out, 'token') + ' (' + row.cost.tokens_frames + ' of them reading the frames)';
    return [runtime, accuracy, scope, cost];
}

/** The measured section of docs/video-analysis.md, markers included. */
function renderSection({ result, generatedAt, host = os.hostname(), ffmpegVersion = null, repeats = 1, load = null }) {
    const built = result.clips;
    const lines = [];
    const names = [...new Set(result.rows.map((r) => r.depth))].map((d) => d.charAt(0).toUpperCase() + d.slice(1));
    lines.push('## Measured: ' + names.join(' and ') + ' on synthetic clips');
    lines.push('');
    lines.push(START);
    lines.push('Measured by `node scripts/video-analysis-measure.js` on ' + generatedAt + ' on `' + host + '`' + (ffmpegVersion ? ' with ' + ffmpegVersion : '') + '. Each row is the median of ' + repeats + (repeats === 1 ? ' run' : ' runs') + ' of that depth on that clip; its accuracy, scope and cost are those of the first of them a real recognizer answered, or of the first run when none did.');
    lines.push('');
    lines.push('| depth | clip | runtime | accuracy | scope | cost |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const row of result.rows) {
        const c = cells(row);
        lines.push('| ' + [row.depth, row.offered ? row.clip_label + ' (' + built.seconds + ' s)' : 'every clip', ...c].join(' | ') + ' |');
    }
    lines.push('');
    const speech = result.rows.map((r) => r.speech_route).filter(Boolean);
    const real = speech.find((r) => !r.synthetic);
    const models = [...new Set(result.rows.flatMap((r) => r.model_routes || []))];
    lines.push('How it was measured' + (load == null ? '.' : ' (the host\'s one-minute load average was ' + load.toFixed(1) + ' when the runs started, so the runtimes are read with that in mind).') + ' The clips are made by the script with ffmpeg: ' + built.segments + ' picture segments of ' + built.segment_sec + ' s cut together (so the scene detector finds cuts), and for sound digital silence, the flite voice `' + built.voice + '` reading ' + built.speech.words.length + ' fixed words, or the same voice with ' + built.noise.kind + ' noise ' + built.noise.snr_db + ' dB under it (seed ' + built.noise.seed + '). '
        + 'The speech route was ' + (real ? real.provider + ' / ' + real.model + ', a real recognizer on this host' : 'not a real recognizer' + (speech.length ? ' (' + speech[0].provider + ')' : ' (none answered)') + ', so no accuracy is published')
        + '. The pool\'s first-answer limit for a person waiting is off (AI_FIRST_ANSWER_MS=0), so a local recognizer that is slow on this host is measured instead of being cut after ten seconds and answered by the next model.'
        + ' The frames and the written analysis were read by ' + (models.length ? models.join(', ') : 'no model') + '; a paid provider is never called, so "paid to providers" is what the stub and the local recognizer cost, which is nothing, the token counts are the stub\'s own estimates, and the runtime has no vision model in it. The list price is the service\'s own for a clip of this length.');
    lines.push('');
    const missing = result.rows.filter((r) => !r.offered);
    if (missing.length) {
        lines.push('Not measured: ' + [...new Set(missing.map((r) => r.depth))].join(', ') + '. This service offers ' + (result.offered.join(', ') || 'no depth') + ', so there is no run of ' + (missing.length === 1 ? 'that depth' : 'those depths') + ' to measure; run the script again when it does.');
        lines.push('');
    }
    lines.push('The audio steps are probe, transcript, analyse, explicit and report; the frame steps are the keyframes and the reading of them. An audio-first depth would run the audio steps only: it would take about the time of the audio steps and would not spend the tokens that reading the frames costs (here the stub\'s own estimates of them).');
    lines.push(END);
    return lines.join('\n');
}

/** The heading renderSection writes above the start marker, and the blank lines between them. */
const HEADING_BEFORE_START = /(?:^|\n)## Measured: [^\n]* on synthetic clips[ \t]*\n\s*$/;

/**
 * Put the section in a document: in place of the one already there, or at the end. The section carries its
 * own heading above the start marker, so the heading already there goes with the old section (whatever depths
 * it named) instead of staying above the new one.
 */
function replaceSection(text, section) {
    let from = text.indexOf(START);
    const to = text.indexOf(END);
    if (from >= 0 && to > from) {
        const heading = HEADING_BEFORE_START.exec(text.slice(0, from));
        if (heading) from = heading.index + (heading[0].startsWith('\n') ? 1 : 0);
        return text.slice(0, from) + section + text.slice(to + END.length);
    }
    return text.replace(/\s*$/, '') + '\n\n' + section + '\n';
}

// ── the command ────────────────────────────────────────────────────────────────────────────────────────

async function main(argv = process.argv.slice(2), out = console.log, err = console.error) {
    let values;
    try {
        ({ values } = parseArgs({ args: argv, options: {
            depths: { type: 'string' }, clips: { type: 'string' }, repeats: { type: 'string' }, seconds: { type: 'string' },
            segment: { type: 'string' }, 'snr-db': { type: 'string' }, json: { type: 'boolean' }, write: { type: 'boolean' },
            doc: { type: 'string' }, 'whisper-bin': { type: 'string' }, 'whisper-model': { type: 'string' }, keep: { type: 'boolean' },
        } }));
    } catch (e) { err(e.message); return 2; }
    const depths = String(values.depths || 'basic,standard').split(',').map((s) => s.trim()).filter(Boolean);
    const clipKeys = String(values.clips || 'silent,speech,noisy').split(',').map((s) => s.trim()).filter(Boolean);
    const badClips = clipKeys.filter((k) => !CLIPS[k]);
    const number = (v, fallback) => (v === undefined ? fallback : Number(v));
    const repeats = number(values.repeats, 3);
    const seconds = number(values.seconds, null);
    const segment = number(values.segment, 5);
    const snrDb = number(values['snr-db'], 6);
    if (!depths.length || badClips.length || ![repeats, segment, snrDb].every((n) => Number.isFinite(n)) || repeats < 1 || segment < 1 || (seconds !== null && !(seconds > 0))) {
        err('usage: --depths <a,b> --clips ' + Object.keys(CLIPS).join('|') + ' --repeats <n> --seconds <n> --segment <n> --snr-db <n> [--json] [--write] [--doc <path>] [--whisper-bin <path>] [--whisper-model <path>] [--keep]'
            + (badClips.length ? '; unknown clip: ' + badClips.join(', ') : ''));
        return 2;
    }
    const ffmpeg = process.env.FFMPEG_BIN || 'ffmpeg';
    const ffprobe = process.env.FFPROBE_BIN || 'ffprobe';
    if (spawnSync(ffprobe, ['-version']).status !== 0 || spawnSync(ffmpeg, ['-version']).status !== 0) { err('ffmpeg and ffprobe are needed on this host'); return 2; }
    const version = /^ffmpeg version (\S+)/m.exec(String(spawnSync(ffmpeg, ['-version']).stdout || ''));

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-ai-video-measure-'));
    let media = null; let service = null;
    try {
        err('[measure] making the clips in ' + dir);
        const built = buildClips({ dir, ffmpeg, ffprobe, seconds, segmentSec: segment, snrDb });
        media = await mediaStandIn(dir);
        for (const clip of built.clips) clip.url = media.url + '/clips/' + clip.file;
        err('[measure] starting the service');
        service = await bootService({ dir, mediaUrl: media.url, whisperBin: values['whisper-bin'] || null, whisperModel: values['whisper-model'] || null, log: { warn: (m) => err(m), error: (m) => err(m) } });
        const measured = await measure({
            base: service.base, token: service.token,
            clips: built.clips.filter((c) => clipKeys.includes(c.key)), depths, repeats,
            progress: (m) => err('[measure] ' + m),
        });
        const result = { ...measured, clips: built };
        const generatedAt = new Date().toISOString().slice(0, 10);
        const load = os.loadavg()[0];
        const section = renderSection({ result, generatedAt, ffmpegVersion: version ? 'ffmpeg ' + version[1] : null, repeats, load });
        if (values.json) out(JSON.stringify({ ...result, generated_at: generatedAt, load, section }, null, 2));
        else out(section);
        if (values.write) {
            const doc = path.resolve(values.doc || path.join(__dirname, '..', 'docs', 'video-analysis.md'));
            fs.writeFileSync(doc, replaceSection(fs.readFileSync(doc, 'utf8'), section));
            err('[measure] wrote ' + doc);
        }
        const failed = measured.rows.some((r) => r.offered && r.status !== 'succeeded');
        const incomplete = measured.rows.some((r) => !r.offered || !r.accuracy.measured);
        return failed ? 1 : incomplete ? 3 : 0;
    } catch (e) {
        err('[measure] ' + (e && e.stack ? e.stack : e));
        return 1;
    } finally {
        if (service) await service.close().catch((e) => err('[measure] the service did not close: ' + e.message));
        if (media) await media.close().catch(() => {});
        if (!values.keep) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* the operator cleans it */ } } else err('[measure] kept ' + dir);
    }
}

if (require.main === module) main().then((code) => process.exit(code), (e) => { console.error(e && e.stack ? e.stack : e); process.exit(1); });

module.exports = { main, measure, runOne, buildClips, summarizeRun, mergeRepeats, renderSection, replaceSection, cells, wordAccuracy, words, mediaStandIn, harnessEnv, startOffline, bootService, SPEECH, CLIPS, START, END };
