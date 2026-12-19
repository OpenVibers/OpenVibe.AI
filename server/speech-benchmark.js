'use strict';
/**
 * Speech engine benchmark (plan-media-brain item 161: "benchmark live and batch speech engines on
 * representative streams and validate accuracy, cost and production availability").
 *
 * This is the measuring half. It scores an engine's transcriptions against reference transcripts
 * (word error rate), summarizes latency, cost per audio hour and availability, and runs a list of
 * engines over a list of samples. It invents nothing: a measure with no successful observations is
 * null, and a failed call counts against availability without producing accuracy or cost numbers.
 * bin/speech-benchmark.js drives the same harness against OpenVibe.AI's OpenAI-compatible
 * /v1/audio/transcriptions endpoint: batch sends the whole recording, live sends chunks of a WAV
 * one after another, the way a streamer's live captions arrive.
 */

const MAX_SAMPLES = 200;
const MAX_ENGINES = 20;
const MAX_TEXT = 200000;
const MAX_WORDS = 5000;
const MAX_CHUNK_SECONDS = 600;
const MODES = new Set(['live', 'batch']);

const round = (n, digits = 6) => (Number.isFinite(n) ? Number(n.toFixed(digits)) : null);

/** Normalized word tokens: case folded, diacritics folded, punctuation and symbols are separators. */
function words(text) {
    if (typeof text !== 'string') return [];
    let s = text.slice(0, MAX_TEXT);
    try { s = s.normalize('NFKD').replace(/\p{M}+/gu, ''); } catch { /* keep the text */ }
    return (s.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).slice(0, MAX_WORDS);
}

/**
 * Word error rate of a hypothesis against a reference transcript: Levenshtein distance over
 * normalized words, divided by the reference's word count. A reference with no words cannot give
 * a rate (null), never a made-up 0 or 1.
 *   → { words, errors, wer }
 */
function wordErrorRate(reference, hypothesis) {
    const ref = words(reference);
    const hyp = words(hypothesis);
    if (!ref.length) return { words: 0, errors: hyp.length, wer: null };
    const n = ref.length;
    const m = hyp.length;
    if (!m) return { words: n, errors: n, wer: 1 };
    let prev = new Array(m + 1).fill(0);
    let cur = new Array(m + 1).fill(0);
    for (let j = 0; j <= m; j++) prev[j] = j;
    for (let i = 1; i <= n; i++) {
        cur[0] = i;
        const a = ref[i - 1];
        for (let j = 1; j <= m; j++) {
            const cost = a === hyp[j - 1] ? 0 : 1;
            cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
        }
        const swap = prev;
        prev = cur;
        cur = swap;
    }
    const errors = prev[m];
    return { words: n, errors, wer: round(errors / n, 6) };
}

/** Nearest-rank percentile over finite numbers; null when there is no number. */
function percentile(values, p) {
    const list = (Array.isArray(values) ? values : []).filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
    if (!list.length) return null;
    const pct = Math.min(100, Math.max(0, Number(p) || 0));
    const idx = Math.min(list.length - 1, Math.max(0, Math.ceil((pct / 100) * list.length) - 1));
    return list[idx];
}

function audioMsOf(sample, outcome) {
    if (outcome && Number.isFinite(outcome.audio_ms) && outcome.audio_ms > 0) return outcome.audio_ms;
    if (sample && Number.isFinite(sample.audio_ms) && sample.audio_ms > 0) return sample.audio_ms;
    if (sample && Number.isFinite(sample.seconds) && sample.seconds > 0) return sample.seconds * 1000;
    return null;
}

/**
 * One engine's numbers from its recorded outcomes. Each outcome:
 *   { ok: true, text, latency_ms, cost_usd?, audio_ms?, reference?, synthetic? }
 *   { ok: false, error, latency_ms? }
 * Availability is succeeded/attempts. Accuracy is the corpus word error rate over successful
 * samples that carry a reference transcript. Latency is p50/p95 of successful calls. Cost is per
 * audio hour of the successful calls that reported both a cost and a duration. No observations →
 * null, never zero.
 */
function summarizeEngine(engine, outcomes) {
    const list = Array.isArray(outcomes) ? outcomes : [];
    const ok = list.filter((o) => o && o.ok === true);
    const failed = list.filter((o) => !o || o.ok !== true);
    const attempts = list.length;

    let totalWords = 0;
    let totalErrors = 0;
    let scored = 0;
    for (const o of ok) {
        if (typeof o.reference !== 'string') continue;
        const r = wordErrorRate(o.reference, o.text);
        if (r.wer === null) continue;
        totalWords += r.words;
        totalErrors += r.errors;
        scored += 1;
    }

    const latencies = ok.map((o) => Number(o.latency_ms)).filter((v) => Number.isFinite(v) && v >= 0);
    const costed = ok.map((o) => ({ cost: Number(o.cost_usd), audioMs: audioMsOf(null, o) }))
        .filter((x) => Number.isFinite(x.cost) && x.cost >= 0 && x.audioMs > 0);
    const totalCost = costed.reduce((sum, x) => sum + x.cost, 0);
    const totalAudioMs = costed.reduce((sum, x) => sum + x.audioMs, 0);
    const synthetic = ok.filter((o) => o.synthetic === true).length;

    return {
        id: engine && engine.id != null ? String(engine.id) : null,
        mode: engine && MODES.has(engine.mode) ? engine.mode : null,
        attempts,
        succeeded: ok.length,
        failed: failed.length,
        availability: attempts ? round(ok.length / attempts, 4) : null,
        accuracy: {
            samples: scored,
            words: scored ? totalWords : null,
            errors: scored ? totalErrors : null,
            wer: totalWords ? round(totalErrors / totalWords, 6) : null,
        },
        latency: {
            samples: latencies.length,
            p50_ms: latencies.length ? round(percentile(latencies, 50), 3) : null,
            p95_ms: latencies.length ? round(percentile(latencies, 95), 3) : null,
        },
        cost: {
            samples: costed.length,
            total_usd: costed.length ? round(totalCost, 6) : null,
            audio_seconds: costed.length ? round(totalAudioMs / 1000, 3) : null,
            usd_per_audio_hour: totalAudioMs > 0 ? round((totalCost * 3600000) / totalAudioMs, 6) : null,
        },
        synthetic,
        errors: failed.slice(0, 20).map((o) => String((o && o.error) || 'failed').slice(0, 300)),
    };
}

function validateEngines(engines) {
    if (!Array.isArray(engines) || !engines.length) throw new TypeError('engines must be a non-empty array');
    if (engines.length > MAX_ENGINES) throw new RangeError(`at most ${MAX_ENGINES} engines`);
    const seen = new Set();
    return engines.map((engine) => {
        if (!engine || typeof engine !== 'object' || Array.isArray(engine)) throw new TypeError('each engine must be an object');
        const id = String(engine.id || '').trim();
        if (!id || id.length > 80) throw new TypeError('each engine needs an id of 1–80 characters');
        if (seen.has(id)) throw new TypeError(`duplicate engine id ${id}`);
        seen.add(id);
        if (!MODES.has(engine.mode)) throw new TypeError(`engine ${id}: mode must be live or batch`);
        return { ...engine, id };
    });
}

function validateSamples(samples) {
    if (!Array.isArray(samples) || !samples.length) throw new TypeError('samples must be a non-empty array');
    if (samples.length > MAX_SAMPLES) throw new RangeError(`at most ${MAX_SAMPLES} samples`);
    return samples.map((sample, i) => {
        if (!sample || typeof sample !== 'object' || Array.isArray(sample)) throw new TypeError(`sample ${i + 1} must be an object`);
        const audioMs = audioMsOf(sample, null);
        if (audioMs === null) throw new TypeError(`sample ${sample.id || i + 1} needs audio_ms or seconds`);
        const id = String(sample.id || `sample-${i + 1}`).slice(0, 120);
        const reference = typeof sample.reference === 'string' ? sample.reference.slice(0, MAX_TEXT) : null;
        return { ...sample, id, audio_ms: audioMs, reference };
    });
}

/**
 * Run engines over samples, one at a time in order, and summarize each.
 * run(engine, sample) → { text, cost_usd?, synthetic? } or throws on an outage/refusal.
 * now() is injectable so tests can time a call (default Date.now).
 */
async function runSpeechBenchmark({ engines, samples, run, now = Date.now } = {}) {
    if (typeof run !== 'function') throw new TypeError('run must be a function');
    const list = validateEngines(engines);
    const inputs = validateSamples(samples);
    const recorded = new Map(list.map((engine) => [engine.id, []]));
    for (const engine of list) {
        for (const sample of inputs) {
            const t0 = Number(now());
            let outcome;
            try {
                const out = await run(engine, sample);
                if (!out || typeof out.text !== 'string') throw new Error('engine returned no transcript');
                const latency = Math.max(0, Number(now()) - t0);
                outcome = {
                    ok: true,
                    text: out.text.slice(0, MAX_TEXT),
                    reference: sample.reference,
                    audio_ms: sample.audio_ms,
                    latency_ms: Number.isFinite(Number(out.latency_ms)) ? Number(out.latency_ms) : latency,
                    ...(Number.isFinite(Number(out.cost_usd)) ? { cost_usd: Number(out.cost_usd) } : {}),
                    ...(out.synthetic === true ? { synthetic: true } : {}),
                };
            } catch (err) {
                outcome = { ok: false, error: String((err && err.message) || err).slice(0, 300), latency_ms: Math.max(0, Number(now()) - t0) };
            }
            recorded.get(engine.id).push(outcome);
        }
    }
    return {
        generated_at: new Date(Number(now())).toISOString(),
        engines: list.map((engine) => summarizeEngine(engine, recorded.get(engine.id))),
        samples: inputs.length,
    };
}

/** Parse a RIFF/WAVE PCM buffer's essential format; throws for anything else. */
function wavFormat(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 12) throw new Error('not a WAV file');
    if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') throw new Error('not a WAV file');
    let off = 12;
    let fmt = null;
    let data = null;
    while (off + 8 <= buf.length) {
        const id = buf.toString('ascii', off, off + 4);
        const size = buf.readUInt32LE(off + 4);
        const body = off + 8;
        if (id === 'fmt ') {
            if (size < 16 || body + 16 > buf.length) throw new Error('WAV has a truncated fmt chunk');
            fmt = {
                audioFormat: buf.readUInt16LE(body),
                channels: buf.readUInt16LE(body + 2),
                sampleRate: buf.readUInt32LE(body + 4),
                byteRate: buf.readUInt32LE(body + 8),
                blockAlign: buf.readUInt16LE(body + 12),
                bitsPerSample: buf.readUInt16LE(body + 14),
            };
        } else if (id === 'data') {
            data = { offset: body, size: Math.min(size, buf.length - body) };
            break;
        }
        off = body + size + (size % 2);
    }
    if (!fmt || !data) throw new Error('WAV is missing its fmt or data chunk');
    if (fmt.audioFormat !== 1 || !fmt.channels || !fmt.sampleRate || !fmt.blockAlign || !fmt.byteRate) throw new Error('WAV must be uncompressed PCM');
    return { fmt, data };
}

/**
 * Split a PCM WAV into chunks of at most chunkSeconds (the tail may be shorter), each a valid WAV
 * with its own header: live engines receive recordings in pieces, never the whole file at once.
 */
function wavChunks(buf, chunkSeconds = 10) {
    const seconds = Number(chunkSeconds);
    if (!Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_CHUNK_SECONDS) throw new RangeError(`chunkSeconds must be between 0 and ${MAX_CHUNK_SECONDS}`);
    const { fmt, data } = wavFormat(buf);
    if (!data.size) throw new Error('WAV has no audio data');
    const align = fmt.blockAlign;
    const perChunk = Math.max(align, Math.floor((fmt.byteRate * seconds) / align) * align);
    const chunks = [];
    for (let at = 0; at < data.size; at += perChunk) {
        const end = Math.min(data.size, at + perChunk);
        const bytes = end - at;
        const header = Buffer.alloc(44);
        header.write('RIFF', 0, 'ascii');
        header.writeUInt32LE(36 + bytes, 4);
        header.write('WAVE', 8, 'ascii');
        header.write('fmt ', 12, 'ascii');
        header.writeUInt32LE(16, 16);
        header.writeUInt16LE(1, 20);
        header.writeUInt16LE(fmt.channels, 22);
        header.writeUInt32LE(fmt.sampleRate, 24);
        header.writeUInt32LE(fmt.byteRate, 28);
        header.writeUInt16LE(fmt.blockAlign, 32);
        header.writeUInt16LE(fmt.bitsPerSample, 34);
        header.write('data', 36, 'ascii');
        header.writeUInt32LE(bytes, 40);
        chunks.push(Buffer.concat([header, buf.subarray(data.offset + at, data.offset + end)]));
    }
    return chunks;
}

module.exports = {
    MAX_SAMPLES, MAX_ENGINES, MODES,
    words, wordErrorRate, percentile, summarizeEngine, runSpeechBenchmark, wavFormat, wavChunks,
};
