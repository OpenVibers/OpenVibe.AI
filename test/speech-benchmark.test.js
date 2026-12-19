'use strict';
// Speech engine benchmark (plan-media-brain item 161): word error rate, per-engine summaries
// (availability, accuracy, latency, cost per audio hour), the runner's failure handling, WAV
// chunking for live engines, and the CLI against a local fake AI host.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFile, execFileSync } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);
const { suite } = require('./helpers');
const bench = require('../server/speech-benchmark');

const t = suite('speech-benchmark');

function wav(seconds = 2, { sampleRate = 8000, channels = 1, bits = 16, fill = 0 } = {}) {
    const blockAlign = channels * (bits / 8);
    const dataSize = Math.round(sampleRate * seconds) * blockAlign;
    const buf = Buffer.alloc(44 + dataSize, fill);
    buf.write('RIFF', 0, 'ascii'); buf.writeUInt32LE(36 + dataSize, 4); buf.write('WAVE', 8, 'ascii');
    buf.write('fmt ', 12, 'ascii'); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(channels, 22);
    buf.writeUInt32LE(sampleRate, 24); buf.writeUInt32LE(sampleRate * blockAlign, 28); buf.writeUInt16LE(blockAlign, 32); buf.writeUInt16LE(bits, 34);
    buf.write('data', 36, 'ascii'); buf.writeUInt32LE(dataSize, 40);
    return buf;
}

t.test('word error rate counts substitutions, deletions and insertions after normalizing text', () => {
    assert.deepStrictEqual(bench.wordErrorRate('Hello, world!', 'hello world'), { words: 2, errors: 0, wer: 0 });
    assert.strictEqual(bench.wordErrorRate('one two three', 'one four three').errors, 1);
    assert.strictEqual(bench.wordErrorRate('one two three', 'one two').errors, 1);
    assert.strictEqual(bench.wordErrorRate('one two', 'one two three').errors, 1);
    assert.strictEqual(bench.wordErrorRate('café déjà', 'cafe deja').wer, 0, 'diacritics fold');
    assert.strictEqual(bench.wordErrorRate('', 'unexpected words').wer, null, 'an empty reference cannot give a rate');
    assert.strictEqual(bench.wordErrorRate('', '').wer, null);
    assert.strictEqual(bench.wordErrorRate('two words', '').wer, 1);
});

t.test('summarizeEngine reports availability, WER, latency percentiles and cost per audio hour', () => {
    const outcomes = [
        { ok: true, text: 'hello world', reference: 'hello world', audio_ms: 60000, latency_ms: 100, cost_usd: 0.01 },
        { ok: true, text: 'hello there', reference: 'hello world', audio_ms: 60000, latency_ms: 300, cost_usd: 0.03 },
        { ok: false, error: 'HTTP 503: unavailable', latency_ms: 50 },
    ];
    const s = bench.summarizeEngine({ id: 'whisper', mode: 'batch' }, outcomes);
    assert.strictEqual(s.attempts, 3);
    assert.strictEqual(s.succeeded, 2);
    assert.strictEqual(s.failed, 1);
    assert.strictEqual(s.availability, 0.6667);
    assert.deepStrictEqual(s.accuracy, { samples: 2, words: 4, errors: 1, wer: 0.25 });
    assert.deepStrictEqual(s.latency, { samples: 2, p50_ms: 100, p95_ms: 300 });
    assert.deepStrictEqual(s.cost, { samples: 2, total_usd: 0.04, audio_seconds: 120, usd_per_audio_hour: 1.2 });
    assert.deepStrictEqual(s.errors, ['HTTP 503: unavailable']);
});

t.test('an engine with no successful observations has null numbers, never zeros', () => {
    const s = bench.summarizeEngine({ id: 'down', mode: 'live' }, [{ ok: false, error: 'connection refused' }]);
    assert.strictEqual(s.availability, 0);
    assert.strictEqual(s.accuracy.wer, null);
    assert.strictEqual(s.accuracy.samples, 0);
    assert.strictEqual(s.latency.p50_ms, null);
    assert.strictEqual(s.cost.usd_per_audio_hour, null);
    const empty = bench.summarizeEngine({ id: 'none', mode: 'batch' }, []);
    assert.strictEqual(empty.availability, null);
});

t.test('runSpeechBenchmark runs engines in order, records failures and times each call', async () => {
    let clock = 0;
    const engineList = [{ id: 'live-a', mode: 'live' }, { id: 'batch-b', mode: 'batch' }];
    const samples = [{ id: 's1', seconds: 10, reference: 'one two' }, { id: 's2', audio_ms: 5000, reference: 'three' }];
    const calls = [];
    const result = await bench.runSpeechBenchmark({
        engines: engineList,
        samples,
        now: () => clock,
        run: async (engine, sample) => {
            calls.push(`${engine.id}:${sample.id}`);
            clock += engine.id === 'live-a' ? 10 : 20;
            if (engine.id === 'live-a' && sample.id === 's2') throw new Error('timeout');
            if (engine.id === 'batch-b') return { text: sample.id === 's1' ? 'one two' : 'three', cost_usd: 0.002 };
            return { text: sample.id === 's1' ? 'one too' : 'ignored' };
        },
    });
    assert.deepStrictEqual(calls, ['live-a:s1', 'live-a:s2', 'batch-b:s1', 'batch-b:s2']);
    const live = result.engines.find((e) => e.id === 'live-a');
    const batch = result.engines.find((e) => e.id === 'batch-b');
    assert.strictEqual(live.mode, 'live');
    assert.strictEqual(live.availability, 0.5);
    assert.strictEqual(live.accuracy.wer, 0.5, 'one of two words wrong in the successful sample');
    assert.deepStrictEqual(live.errors, ['timeout']);
    assert.strictEqual(batch.availability, 1);
    assert.strictEqual(batch.accuracy.wer, 0);
    assert.deepStrictEqual(batch.latency, { samples: 2, p50_ms: 20, p95_ms: 20 });
    assert.strictEqual(batch.cost.usd_per_audio_hour, 0.96, '0.004 USD over 15 audio seconds = 0.96 per hour');
});

t.test('bad engines and samples are refused before any call', async () => {
    await assert.rejects(() => bench.runSpeechBenchmark({ engines: [], samples: [{ audio_ms: 1 }], run: async () => ({ text: '' }) }), /engines/);
    await assert.rejects(() => bench.runSpeechBenchmark({ engines: [{ id: 'a', mode: 'nope' }], samples: [{ audio_ms: 1 }], run: async () => ({ text: '' }) }), /live or batch/);
    await assert.rejects(() => bench.runSpeechBenchmark({ engines: [{ id: 'a', mode: 'batch' }, { id: 'a', mode: 'live' }], samples: [{ audio_ms: 1 }], run: async () => ({ text: '' }) }), /duplicate/);
    await assert.rejects(() => bench.runSpeechBenchmark({ engines: [{ id: 'a', mode: 'batch' }], samples: [{ id: 'x' }], run: async () => ({ text: '' }) }), /audio_ms or seconds/);
    const many = Array.from({ length: bench.MAX_SAMPLES + 1 }, (_, i) => ({ id: String(i), audio_ms: 1000 }));
    await assert.rejects(() => bench.runSpeechBenchmark({ engines: [{ id: 'a', mode: 'batch' }], samples: many, run: async () => ({ text: '' }) }), /at most/);
});

t.test('wavChunks splits PCM WAV into valid headers and keeps the tail', () => {
    const source = wav(1);
    const chunks = bench.wavChunks(source, 0.3);
    assert.strictEqual(chunks.length, 4);
    assert.strictEqual(chunks[0].toString('ascii', 0, 4), 'RIFF');
    assert.strictEqual(chunks[0].toString('ascii', 8, 12), 'WAVE');
    assert.strictEqual(chunks[0].readUInt32LE(24), 8000, 'sample rate preserved');
    assert.strictEqual(chunks[0].readUInt32LE(40), 4800, '0.3 s of 8 kHz 16-bit mono');
    assert.strictEqual(chunks[3].readUInt32LE(40), 1600, '1.0 s tail of 0.1 s');
    assert.strictEqual(chunks[0].readUInt32LE(4), chunks[0].length - 8);
    assert.throws(() => bench.wavChunks(Buffer.from('not audio'), 1), /not a WAV/);
    assert.throws(() => bench.wavChunks(source, 0), /chunkSeconds/);
});

t.test('the CLI measures batch and live engines against a fake AI host', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-speech-bench-'));
    fs.writeFileSync(path.join(dir, 'sample.wav'), wav(2));
    const corpusPath = path.join(dir, 'corpus.json');
    fs.writeFileSync(corpusPath, JSON.stringify({
        engines: [
            { id: 'batch-en', mode: 'batch', model: 'whisper-1', language: 'en' },
            { id: 'live-en', mode: 'live', model: 'whisper-1', language: 'en', chunk_seconds: 1 },
        ],
        samples: [{ id: 'two-seconds', audio: 'sample.wav', reference: 'hello world', seconds: 2 }],
    }));
    const replies = ['hello world', 'hello', 'world'];
    const seen = [];
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            seen.push({ url: req.url, auth: req.headers.authorization, type: req.headers['content-type'] });
            const text = replies[seen.length - 1] || 'hello world';
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ text, usage: {}, x_openvibe: { cost_usd: 0.01, synthetic: false } }));
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
        const out = (await execFileAsync(process.execPath, [path.join(__dirname, '..', 'bin', 'speech-benchmark.js'), '--corpus', corpusPath, '--ai-url', `http://127.0.0.1:${server.address().port}`, '--token', 'test-token'], { encoding: 'utf8' })).stdout;
        const result = JSON.parse(out);
        assert.strictEqual(seen.length, 3, 'one batch call and two live chunks');
        assert.ok(seen.every((r) => r.url === '/v1/audio/transcriptions'));
        assert.ok(seen.every((r) => r.auth === 'Bearer test-token'));
        assert.ok(seen.every((r) => /^multipart\/form-data/.test(r.type)));
        const batch = result.engines.find((e) => e.id === 'batch-en');
        const live = result.engines.find((e) => e.id === 'live-en');
        assert.strictEqual(batch.availability, 1);
        assert.strictEqual(batch.accuracy.wer, 0);
        assert.strictEqual(live.availability, 1);
        assert.strictEqual(live.accuracy.wer, 0, 'chunk texts "hello" + "world" match the reference');
        assert.strictEqual(batch.cost.total_usd, 0.01);
        assert.strictEqual(live.cost.total_usd, 0.02);
        assert.strictEqual(batch.cost.usd_per_audio_hour, 18);
        assert.strictEqual(live.cost.usd_per_audio_hour, 36);
        assert.ok(!out.includes('test-token'), 'the token is never written into the record');
        const dry = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, '..', 'bin', 'speech-benchmark.js'), '--corpus', corpusPath, '--dry-run'], { encoding: 'utf8' }));
        assert.strictEqual(dry.dry_run, true);
        assert.strictEqual(dry.engines.length, 2);
    } finally {
        server.closeAllConnections?.();
        await new Promise((r) => server.close(() => r()));
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

t.test('a refused engine call is recorded as unavailable, not as a transcript', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-speech-bench-'));
    fs.writeFileSync(path.join(dir, 'sample.wav'), wav(1));
    const corpusPath = path.join(dir, 'corpus.json');
    fs.writeFileSync(corpusPath, JSON.stringify({ engines: [{ id: 'down', mode: 'batch', model: 'm' }], samples: [{ id: 's', audio: 'sample.wav', reference: 'hello', seconds: 1 }] }));
    const server = http.createServer((_req, res) => { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'unavailable' } })); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
        const out = (await execFileAsync(process.execPath, [path.join(__dirname, '..', 'bin', 'speech-benchmark.js'), '--corpus', corpusPath, '--ai-url', `http://127.0.0.1:${server.address().port}`, '--token', 't'], { encoding: 'utf8' })).stdout;
        const result = JSON.parse(out);
        const e = result.engines[0];
        assert.strictEqual(e.availability, 0);
        assert.strictEqual(e.accuracy.wer, null);
        assert.match(e.errors[0], /HTTP 503/);
    } finally {
        server.closeAllConnections?.();
        await new Promise((r) => server.close(() => r()));
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

t.test('the CLI refuses a malformed corpus and missing flags', () => {
    assert.throws(() => execFileSync(process.execPath, [path.join(__dirname, '..', 'bin', 'speech-benchmark.js')], { encoding: 'utf8', stdio: 'pipe' }), /--corpus is required/);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-speech-bench-'));
    const bad = path.join(dir, 'bad.json');
    fs.writeFileSync(bad, '{not json');
    try {
        assert.throws(() => execFileSync(process.execPath, [path.join(__dirname, '..', 'bin', 'speech-benchmark.js'), '--corpus', bad, '--dry-run'], { encoding: 'utf8', stdio: 'pipe' }), /not JSON/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

t.run();
