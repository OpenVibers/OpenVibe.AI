#!/usr/bin/env node
'use strict';
/**
 * Speech engine benchmark CLI (plan-media-brain item 161).
 *
 *   node bin/speech-benchmark.js --corpus corpus.json --ai-url <AI origin> [--token <token>] [--out <file>]
 *   node bin/speech-benchmark.js --corpus corpus.json --dry-run
 *
 * corpus.json:
 *   {
 *     "engines": [
 *       { "id": "whisper-batch-en", "mode": "batch", "model": "whisper-1", "language": "en" },
 *       { "id": "parakeet-live-en", "mode": "live", "model": "whisper-1", "language": "en", "chunk_seconds": 10 }
 *     ],
 *     "samples": [
 *       { "id": "stream-a-00:00-00:10", "audio": "audio/stream-a-0000.wav", "reference": "the words spoken" }
 *     ]
 *   }
 *
 * Each engine calls POST <ai-url>/v1/audio/transcriptions (OpenAI-compatible ai.transcribe workflow,
 * route live.stt): batch sends the whole recording; live splits the WAV with wavChunks and sends the
 * pieces one after another. Cost comes from the response's x_openvibe.cost_usd (the run's own
 * receipt); when a response carries none the cost stays unknown, never guessed. A refused or broken
 * call counts against availability and writes an error line, never a transcript.
 *
 * The token is read from --token or AI_BENCH_TOKEN; it is never printed or written into the record.
 */
const fs = require('fs');
const path = require('path');
const bench = require('../server/speech-benchmark');

const MAX_AUDIO_BYTES = 3 * 1024 * 1024;   // AI's /v1/audio/transcriptions cap
const REQUEST_TIMEOUT_MS = 120000;

function usage() {
    return [
        'usage: speech-benchmark.js --corpus <file> --ai-url <origin> [--token <token>] [--out <file>]',
        '       speech-benchmark.js --corpus <file> --dry-run',
        '',
        'The corpus JSON names the engines and the samples (audio path relative to the corpus file,',
        'an optional reference transcript, and optional seconds or language). AI_BENCH_TOKEN sets the',
        'Bearer token when --token is omitted; a token is never printed.',
    ].join('\n');
}

function parseArgs(argv) {
    const args = { corpus: null, aiUrl: null, token: process.env.AI_BENCH_TOKEN || null, out: null, dryRun: false, help: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--help' || a === '-h') args.help = true;
        else if (a === '--dry-run') args.dryRun = true;
        else if (['--corpus', '--ai-url', '--token', '--out'].includes(a)) {
            if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
            const key = { '--corpus': 'corpus', '--ai-url': 'aiUrl', '--token': 'token', '--out': 'out' }[a];
            args[key] = argv[++i];
        } else throw new Error(`unknown argument ${a}`);
    }
    return args;
}

function loadCorpus(file) {
    const raw = fs.readFileSync(file, 'utf8');
    let doc;
    try { doc = JSON.parse(raw); } catch (err) { throw new Error(`corpus is not JSON: ${err.message}`); }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('corpus must be a JSON object');
    const dir = path.dirname(path.resolve(file));
    const engines = Array.isArray(doc.engines) && doc.engines.length ? doc.engines : [{ id: 'batch-default', mode: 'batch', model: 'whisper-1' }];
    if (!Array.isArray(doc.samples) || !doc.samples.length) throw new Error('corpus needs a non-empty samples array');
    if (doc.samples.length > bench.MAX_SAMPLES) throw new Error(`at most ${bench.MAX_SAMPLES} samples`);
    for (const engine of engines) {
        if (!engine || typeof engine !== 'object' || Array.isArray(engine)) throw new Error('each engine must be an object');
        if (!engine.id || typeof engine.id !== 'string' || engine.id.trim().length > 80) throw new Error('each engine needs an id of 1–80 characters');
        if (!bench.MODES.has(engine.mode)) throw new Error(`engine ${engine.id}: mode must be live or batch`);
        if (!engine.model || typeof engine.model !== 'string' || engine.model.length > 256) throw new Error(`engine ${engine.id}: model must name a transcription model`);
        if (engine.language != null && !/^[a-z]{2}$/.test(String(engine.language))) throw new Error(`engine ${engine.id}: language must be an ISO-639-1 code`);
        if (engine.chunk_seconds != null) {
            const s = Number(engine.chunk_seconds);
            if (!Number.isFinite(s) || s <= 0 || s > 600) throw new Error(`engine ${engine.id}: chunk_seconds must be 0–600`);
        }
    }
    const seenSampleIds = new Set();
    const samples = doc.samples.map((sample, i) => {
        if (!sample || typeof sample !== 'object' || Array.isArray(sample)) throw new Error(`sample ${i + 1} must be an object`);
        if (sample.id != null && seenSampleIds.has(String(sample.id))) throw new Error(`duplicate sample id ${sample.id}`);
        if (sample.id != null) seenSampleIds.add(String(sample.id));
        if (typeof sample.audio !== 'string' || !sample.audio.trim()) throw new Error(`sample ${sample.id || i + 1} needs an audio path`);
        const audioPath = path.resolve(dir, sample.audio);
        let bytes;
        try { bytes = fs.readFileSync(audioPath); } catch (err) { throw new Error(`sample ${sample.id || i + 1}: cannot read audio (${err.code || err.message})`); }
        if (!bytes.length) throw new Error(`sample ${sample.id || i + 1}: audio is empty`);
        if (bytes.length > MAX_AUDIO_BYTES) throw new Error(`sample ${sample.id || i + 1}: audio is larger than ${MAX_AUDIO_BYTES} bytes`);
        if (sample.reference != null && typeof sample.reference !== 'string') throw new Error(`sample ${sample.id || i + 1}: reference must be text`);
        const audioMs = Number.isFinite(Number(sample.audio_ms)) ? Number(sample.audio_ms)
            : Number.isFinite(Number(sample.seconds)) ? Number(sample.seconds) * 1000 : null;
        if (!(audioMs > 0)) throw new Error(`sample ${sample.id || i + 1} needs seconds or audio_ms`);
        return {
            id: String(sample.id || `sample-${i + 1}`).slice(0, 120),
            audioPath,
            bytes,
            mime: /\.(wav)$/i.test(audioPath) || (bytes.length >= 12 && bytes.toString('ascii', 8, 12) === 'WAVE') ? 'audio/wav' : 'audio/mpeg',
            filename: path.basename(audioPath),
            reference: sample.reference == null ? null : String(sample.reference),
            language: sample.language == null ? null : String(sample.language),
            audio_ms: audioMs,
        };
    });
    return { engines, samples };
}

function costOf(body) {
    const c = body && body.x_openvibe && body.x_openvibe.cost_usd;
    return typeof c === 'number' && Number.isFinite(c) && c >= 0 ? c : undefined;
}

async function transcribeOne(origin, token, engine, audio, filename, language) {
    const form = new FormData();
    form.append('model', engine.model);
    form.append('file', new Blob([audio], { type: /\.wav$/i.test(filename) ? 'audio/wav' : 'audio/mpeg' }), filename);
    if (language) form.append('language', language);
    const res = await fetch(`${origin}/v1/audio/transcriptions`, {
        method: 'POST',
        headers: { Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: form,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
        let detail = text.slice(0, 200);
        try { const j = JSON.parse(text); detail = (j && j.error && j.error.message) || detail; } catch { /* keep text */ }
        throw new Error(`HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
    }
    let body;
    try { body = JSON.parse(text); } catch { throw new Error('AI answered with non-JSON'); }
    if (!body || typeof body.text !== 'string') throw new Error('AI answered without a transcript');
    return { text: body.text, cost: costOf(body), synthetic: Boolean(body.x_openvibe && body.x_openvibe.synthetic) };
}

async function runEngineSample(origin, token, engine, sample) {
    const language = engine.language || sample.language || null;
    if (engine.mode === 'batch') {
        const out = await transcribeOne(origin, token, engine, sample.bytes, sample.filename, language);
        return { text: out.text, cost_usd: out.cost, synthetic: out.synthetic };
    }
    const chunks = bench.wavChunks(sample.bytes, Number(engine.chunk_seconds) || 10);
    const parts = [];
    let cost = 0;
    let anyCost = false;
    let synthetic = false;
    for (let i = 0; i < chunks.length; i++) {
        const out = await transcribeOne(origin, token, engine, chunks[i], `chunk-${i + 1}.wav`, language);
        parts.push(out.text.trim());
        if (out.cost !== undefined) { cost += out.cost; anyCost = true; }
        if (out.synthetic) synthetic = true;
    }
    return { text: parts.filter(Boolean).join(' '), ...(anyCost ? { cost_usd: cost } : {}), synthetic };
}

async function main(argv = process.argv.slice(2)) {
    const args = parseArgs(argv);
    if (args.help) { console.log(usage()); return 0; }
    if (!args.corpus) throw new Error('--corpus is required');
    const origin = args.aiUrl ? String(args.aiUrl).replace(/\/+$/, '') : 'https://ai.openvibe.services';
    const corpus = loadCorpus(args.corpus);
    if (args.dryRun) {
        console.log(JSON.stringify({ dry_run: true, ai_url: origin, engines: corpus.engines.map((e) => ({ id: e.id, mode: e.mode, model: e.model })),
            samples: corpus.samples.map((s) => ({ id: s.id, audio_ms: s.audio_ms, bytes: s.bytes.length, has_reference: typeof s.reference === 'string' })) }, null, 2));
        return 0;
    }
    if (!/^https?:\/\/[^\s]+$/i.test(origin)) throw new Error('--ai-url must be an http(s) origin');
    const result = await bench.runSpeechBenchmark({
        engines: corpus.engines,
        samples: corpus.samples.map((s) => ({ id: s.id, audio_ms: s.audio_ms, reference: s.reference })),
        run: (engine, sample) => runEngineSample(origin, args.token, engine, corpus.samples.find((s) => s.id === sample.id)),
    });
    result.ai_url = origin;
    const text = JSON.stringify(result, null, 2) + '\n';
    if (args.out) fs.writeFileSync(args.out, text);
    else process.stdout.write(text);
    return 0;
}

if (require.main === module) {
    main().then((code) => process.exit(code)).catch((err) => { console.error(`speech-benchmark: ${err && err.message ? err.message : err}`); process.exit(2); });
}

module.exports = { main, parseArgs, loadCorpus, transcribeOne, runEngineSample };
