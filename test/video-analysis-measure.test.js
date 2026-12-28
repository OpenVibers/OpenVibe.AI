'use strict';
/**
 * scripts/video-analysis-measure.js (plan new 244): what a depth takes, hears, covers and costs on synthetic clips.
 *
 *   - the words a transcript heard, counted against the words that were said
 *   - the three clips ffmpeg makes: silent, speech-only and noisy, the noise measured under the voice
 *   - a run read back as a row: runtime, accuracy, scope and cost; an accuracy only when a real recognizer
 *     answered the speech route, never the stub's words
 *   - the measured section: a row for every depth on every clip, a depth the service does not offer said so,
 *     and the section put in a document in place of the one already there
 *   - the whole thing against a booted service: Basic is not offered and nothing is run in its name, Standard
 *     runs on the silent clip and is read back
 *
 * No test reaches the internet or a paid provider: the clips are made here, OpenVibe.Media is a loopback
 * stand-in, and the speech route is the deterministic stub (so the test asserts that no accuracy is published).
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { boot, token, suite, ALL } = require('./helpers');
const script = require('../scripts/video-analysis-measure');

const HAS_FFMPEG = spawnSync('ffprobe', ['-version']).status === 0 && spawnSync('ffmpeg', ['-version']).status === 0;

const t = suite('video-analysis-measure');

t.test('the words a transcript heard are counted against the words that were said', () => {
    const said = 'The quick brown fox jumps over the lazy dog.';
    assert.deepStrictEqual(script.words("It's a Dog, isn't it?"), ['it\'s', 'a', 'dog', 'isn\'t', 'it']);
    const perfect = script.wordAccuracy(said, 'the quick brown fox jumps over the lazy dog');
    assert.strictEqual(perfect.accuracy, 1);
    assert.strictEqual(perfect.matched, 9);
    assert.strictEqual(perfect.invented, 0);
    // Two words wrong and one heard that was never said: 9 said, 10 heard, 7 right, 2 wrong, none missed, 1 extra.
    const rough = script.wordAccuracy(said, 'the quick brown box jumps over a lazy dog today');
    assert.deepStrictEqual([rough.reference, rough.heard, rough.matched, rough.substitutions, rough.deletions, rough.insertions], [9, 10, 7, 2, 0, 1]);
    assert.strictEqual(Math.round(rough.accuracy * 1000) / 1000, 0.667);
    // Nothing was said: there is no accuracy to compute, and what matters is how many words were invented.
    const silent = script.wordAccuracy('', 'thank you for watching');
    assert.strictEqual(silent.accuracy, null);
    assert.strictEqual(silent.invented, 4);
    assert.strictEqual(script.wordAccuracy('', '').invented, 0);
});

t.test('the three clips ffmpeg makes: silent, speech-only and noisy, the noise measured under the voice', () => {
    if (!HAS_FFMPEG) return console.log('video-analysis-measure clips: skipped (no ffmpeg/ffprobe)');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-ai-measure-clips-'));
    try {
        const built = script.buildClips({ dir, seconds: 5, segmentSec: 5, snrDb: 6 });
        assert.deepStrictEqual(built.clips.map((c) => c.key), ['silent', 'speech', 'noisy']);
        assert.strictEqual(built.seconds, 5);
        assert.deepStrictEqual(built.clips.map((c) => c.seconds), [5, 5, 5]);
        assert.deepStrictEqual(built.clips[0].words, [], 'the silent clip has no words to hear');
        assert.strictEqual(built.speech.words.length, script.words(script.SPEECH).length, 'the voice was given the fixed words');
        // A clip cut shorter than the voice (here 5 s) says only part of them: no ground truth, so no accuracy.
        assert.strictEqual(built.clips[1].words, null);
        assert.strictEqual(built.clips[2].words, null);
        assert.strictEqual(built.noise.snr_db, 6);
        assert.strictEqual(Math.round((built.noise.voice_mean_db - built.noise.noise_mean_db) * 10) / 10, 6, 'the noise sits 6 dB under the voice, measured');
        for (const clip of built.clips) {
            const probe = JSON.parse(spawnSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', clip.path], { encoding: 'utf8' }).stdout);
            assert.ok(probe.streams.some((s) => s.codec_type === 'video'), clip.key + ' has a picture');
            assert.ok(probe.streams.some((s) => s.codec_type === 'audio'), clip.key + ' has an audio stream');
        }
        // The silent clip really is silent, and the noisy one is louder than the voice alone.
        const level = (file) => {
            const res = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-vn', '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' });
            return Number(/mean_volume:\s*(-?[\d.]+) dB/.exec(res.stderr)[1]);
        };
        assert.ok(level(built.clips[0].path) < -80, 'the silent clip is silent');
        assert.ok(level(built.clips[2].path) > level(built.clips[1].path) - 3, 'the noisy clip is not quieter than the voice');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

t.test('a run read back as a row: runtime, accuracy, scope and cost, and no accuracy from the stub\'s words', () => {
    const clip = { key: 'speech', label: 'speech-only', words: ['the', 'quick', 'brown', 'fox'] };
    const report = {
        keyframes: [{ caption: 'A test pattern.' }, { caption: '' }],
        transcript: { lang: 'en', words: [{ t0: 0, t1: 1, w: 'the' }, { t0: 1, t1: 2, w: 'quick' }, { t0: 2, t1: 3, w: 'brown' }, { t0: 3, t1: 4, w: 'box' }], text: 'the quick brown box' },
        chapters: [{ start: 0, end: 4, title: 'One' }],
        entities: [{ name: 'fox', kind: 'object', evidence: [{ t: 1, from: 'speech' }] }],
        tags: ['test'],
        receipt: {
            steps: [
                { key: 'probe', status: 'done', ms: 100, cost_usd: 0 }, { key: 'keyframes', status: 'done', ms: 900, cost_usd: 0 },
                { key: 'transcript', status: 'done', ms: 5000, cost_usd: 0.01 }, { key: 'describe', status: 'done', ms: 2000, cost_usd: 0.02 },
                { key: 'analyse', status: 'done', ms: 700, cost_usd: 0.03 }, { key: 'report', status: 'done', ms: 50, cost_usd: 0 },
            ],
            models: [{ step: 'describe', provider: 'stub', model: 'stub-1', tokens_in: 800, tokens_out: 60, cost_usd: 0.02 }, { step: 'analyse', provider: 'stub', model: 'stub-1', tokens_in: 100, tokens_out: 60, cost_usd: 0.03 }], cost_usd: 0.06,
        },
    };
    const state = { status: 'succeeded', gaps: ['Nothing was said in the video: there is no transcript.'] };
    const real = script.summarizeRun({
        depth: 'standard', clip, created: { price_usd: 0.2 }, state, report, wallMs: 9000,
        requests: [
            { operation: 'transcribe', provider_key: 'whisper', model_key: 'whisper.cpp', status: 'ok', cost_usd: 0.01, tokens_in: 0, tokens_out: 0 },
            { operation: 'chat', provider_key: 'stub', model_key: 'stub-1', status: 'ok', cost_usd: 0.05, tokens_in: 900, tokens_out: 120 },
        ],
    });
    assert.strictEqual(real.offered, true);
    assert.strictEqual(real.wall_ms, 9000);
    assert.deepStrictEqual(real.runtime, { steps_ms: 8750, audio_ms: 5850, frames_ms: 2900 }, 'the audio steps and the frame steps are told apart');
    assert.strictEqual(real.accuracy.measured, true);
    assert.deepStrictEqual([real.accuracy.reference, real.accuracy.matched, real.accuracy.substitutions, real.accuracy.deletions, real.accuracy.insertions], [4, 3, 1, 0, 0]);
    assert.deepStrictEqual([real.scope.frames_taken, real.scope.frames_read, real.scope.words, real.scope.chapters, real.scope.entities], [2, 1, 4, 1, 1]);
    assert.strictEqual(real.scope.transcript_status, 'done');
    assert.deepStrictEqual(real.cost, { price_usd: 0.2, measured_usd: 0.06, audio_usd: 0.06, tokens_in: 900, tokens_out: 120, tokens_frames: 860, tokens_written: 160 });
    assert.deepStrictEqual(real.speech_route, { provider: 'whisper', model: 'whisper.cpp', windows: 1, windows_ok: 1, synthetic: false });
    // A route that was tried and dropped (here: a whisper.cpp that is not installed) is not the one that answered.
    const fellBack = script.summarizeRun({
        depth: 'standard', clip, created: { price_usd: 0.2 }, state, report, wallMs: 9000,
        requests: [
            { operation: 'transcribe', provider_key: 'whisper', model_key: 'whisper.cpp', status: 'error', cost_usd: 0 },
            { operation: 'transcribe', provider_key: 'stub', model_key: 'stub-1', status: 'ok', cost_usd: 0 },
        ],
    });
    assert.deepStrictEqual(fellBack.speech_route, { provider: 'stub', model: 'stub-1', windows: 2, windows_ok: 1, synthetic: true });
    assert.strictEqual(fellBack.accuracy.measured, false, 'the stub answered, so its words are not a measurement');
    assert.deepStrictEqual(real.model_routes, ['stub']);

    // The stub answered the speech route: its words are not a measurement of hearing, so no accuracy is published.
    const stubbed = script.summarizeRun({
        depth: 'standard', clip, created: { price_usd: 0.2 }, state, report, wallMs: 9000,
        requests: [{ operation: 'transcribe', provider_key: 'stub', model_key: 'stub-1', status: 'ok', cost_usd: 0 }],
    });
    assert.strictEqual(stubbed.accuracy.measured, false);
    assert.ok(/stub/.test(stubbed.accuracy.reason), stubbed.accuracy.reason);
    // No speech route at all (a silent clip without one, a host without a recognizer): the same, with its own reason.
    const none = script.summarizeRun({ depth: 'standard', clip: { key: 'silent', label: 'silent', words: [] }, state: { status: 'succeeded', gaps: [] }, report: { ...report, transcript: { lang: 'und', words: [], text: '' } }, requests: [] });
    assert.strictEqual(none.accuracy.measured, false);
    assert.ok(/no speech route/.test(none.accuracy.reason), none.accuracy.reason);
    // A clip cut shorter than the words written for the voice: which words it says is not known, so nothing is claimed.
    const cut = script.summarizeRun({ depth: 'standard', clip: { key: 'speech', label: 'speech-only', words: null }, state, report, requests: [{ operation: 'transcribe', provider_key: 'whisper', model_key: 'whisper.cpp', status: 'ok', cost_usd: 0 }] });
    assert.strictEqual(cut.accuracy.measured, false);
    assert.ok(/shorter/.test(cut.accuracy.reason), cut.accuracy.reason);
    // Several runs of one cell: the median runtime, and what the first run found.
    const merged = script.mergeRepeats([{ ...real, wall_ms: 9000, runtime: { steps_ms: 100, audio_ms: 60, frames_ms: 40 } }, { ...real, wall_ms: 3000, runtime: { steps_ms: 300, audio_ms: 160, frames_ms: 140 } }, { ...real, wall_ms: 6000, runtime: { steps_ms: 200, audio_ms: 120, frames_ms: 80 } }]);
    assert.strictEqual(merged.wall_ms, 6000);
    assert.deepStrictEqual(merged.runtime, { steps_ms: 200, audio_ms: 120, frames_ms: 80 });
    assert.strictEqual(merged.runs, 3);
    assert.strictEqual(merged.runs_heard, 3);
    // A run whose recognizer was cut (here the stub answered) never supplies the accuracy of the cell: the first
    // run a real recognizer answered does.
    const mixed = script.mergeRepeats([{ ...real, accuracy: { measured: false, reason: 'the deterministic stub answered the speech route' }, speech_route: { provider: 'stub' }, wall_ms: 9000 }, { ...real, wall_ms: 5000 }, { ...real, wall_ms: 7000 }]);
    assert.strictEqual(mixed.accuracy.measured, true);
    assert.strictEqual(mixed.speech_route.provider, 'whisper');
    assert.deepStrictEqual([mixed.runs, mixed.runs_heard, mixed.wall_ms], [3, 2, 7000]);
    const deaf = script.mergeRepeats([{ ...real, accuracy: { measured: false, reason: 'no speech route answered' }, wall_ms: 9000 }]);
    assert.strictEqual(deaf.accuracy.measured, false);
    assert.strictEqual(deaf.runs_heard, 0);
});

t.test('the measured section: a row for every depth on every clip, a depth that is not offered said so, and put in a document in place of the old one', () => {
    const clip = { key: 'speech', label: 'speech-only', words: ['hello'] };
    const row = script.summarizeRun({
        depth: 'standard', clip, created: { price_usd: 0.04 }, state: { status: 'succeeded', gaps: [] }, wallMs: 4000,
        report: { keyframes: [{ caption: 'A pattern.' }], transcript: { lang: 'en', words: [{ t0: 0, t1: 1, w: 'hello' }], text: 'hello' }, chapters: [], entities: [], tags: [], receipt: { steps: [{ key: 'transcript', status: 'done', ms: 3000 }], models: [], cost_usd: 0 } },
        requests: [{ operation: 'transcribe', provider_key: 'whisper', model_key: 'whisper.cpp', status: 'ok', cost_usd: 0 }],
    });
    const result = {
        offered: ['quick', 'standard', 'deep'],
        rows: [{ depth: 'basic', offered: false, offered_depths: ['quick', 'standard', 'deep'] }, row],
        clips: { seconds: 40, segments: 8, segment_sec: 5, voice: 'slt', speech: { words: ['hello'] }, noise: { kind: 'pink', seed: 12345, snr_db: 6 } },
    };
    const section = script.renderSection({ result, generatedAt: '2026-12-28', host: 'measure-host', ffmpegVersion: 'ffmpeg 6.1.1', repeats: 3 });
    assert.ok(section.startsWith('## Measured: Basic and Standard on synthetic clips\n\n' + script.START), section.slice(0, 120));
    assert.ok(section.endsWith(script.END));
    assert.ok(section.includes('| basic | every clip | not offered by this service | not measured | not measured | not measured |'), section);
    assert.ok(section.includes('| standard | speech-only (40 s) | 4.0 s wall'), section);
    assert.ok(section.includes('100.0 % of 1 word (1 right, 0 wrong, 0 missed, 0 extra)'), section);
    assert.ok(section.includes('1 of 1 frames read, 1 word, 0 chapters, 0 names, 0 gaps'), section);
    assert.ok(section.includes('whisper / whisper.cpp, a real recognizer on this host'), section);
    assert.ok(section.includes('Not measured: basic. This service offers quick, standard, deep'), section);

    // In a document: at the end when there is none, and in place of the one already there (never twice).
    const doc = '# Video analysis\n\nThe run.\n';
    const once = script.replaceSection(doc, section);
    assert.ok(once.startsWith(doc.trimEnd()));
    assert.ok(once.includes(script.START) && once.includes(script.END));
    const other = script.renderSection({ result: { ...result, rows: [row] }, generatedAt: '2026-12-29', repeats: 1 });
    const twice = script.replaceSection(once, other);
    assert.strictEqual(twice.split(script.START).length - 1, 1, 'the old section is replaced, not added to');
    assert.ok(twice.includes('2026-12-29') && !twice.includes('2026-12-28'));
    assert.ok(twice.startsWith('# Video analysis\n\nThe run.\n'));
});

t.test('against a booted service: Basic is not offered and nothing is run in its name, Standard runs and is read back', async () => {
    if (!HAS_FFMPEG) return console.log('video-analysis-measure service: skipped (no ffmpeg/ffprobe)');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-ai-measure-'));
    const media = await script.mediaStandIn(dir);
    const h = await boot({
        env: { OV_MEDIA_INTERNAL_URL: media.url, OV_MEDIA_URL: media.url, AI_VIDEO_ANALYSIS_DIR: path.join(dir, 'video-tmp'), AI_VIDEO_ANALYSIS_DISK_RESERVE_BYTES: '0' },
    });
    try {
        const built = script.buildClips({ dir, seconds: 5, segmentSec: 5 });
        const clips = built.clips.map((c) => ({ ...c, url: media.url + '/clips/' + c.file }));
        const measured = await script.measure({ base: h.base, token: token('measure', ALL), clips, depths: ['basic', 'standard'], repeats: 1 });
        assert.deepStrictEqual(measured.offered.sort(), ['deep', 'quick', 'standard']);
        const [basic, standard] = measured.rows;
        assert.strictEqual(basic.offered, false, 'this service has no basic depth');
        assert.deepStrictEqual(basic.offered_depths.sort(), ['deep', 'quick', 'standard']);
        assert.strictEqual(basic.clip, undefined, 'no clip was run for a depth the service does not offer');
        assert.strictEqual(standard.offered, true);
        assert.strictEqual(standard.depth, 'standard');
        assert.strictEqual(standard.clip, 'silent');
        assert.strictEqual(standard.status, 'succeeded', JSON.stringify(standard.error));
        assert.ok(standard.wall_ms > 0 && standard.runtime.steps_ms > 0, 'the run took time and its steps were timed');
        assert.ok(standard.scope.frames_taken >= 1, 'a frame was taken');
        assert.strictEqual(standard.accuracy.measured, false, 'the stub answered the speech route: no accuracy is published');
        assert.ok(/stub/.test(standard.accuracy.reason), standard.accuracy.reason);
        // The list price of a standard run on a 5 s clip is its floor; what the stub was paid is nothing.
        assert.strictEqual(standard.cost.price_usd, 0.2);
        assert.strictEqual(standard.cost.measured_usd, 0);
        // Every row renders, and the section says the depth that was not measured.
        const section = script.renderSection({ result: { ...measured, clips: built }, generatedAt: '2026-12-28', repeats: 1 });
        assert.ok(section.includes('| basic | every clip | not offered by this service |'));
        assert.ok(section.includes('| standard | silent (5 s) |'));
    } finally { await h.stop(); await media.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

t.test('the harness boots with an environment that has no database, no provider key and no first-answer cut', () => {
    const env = script.harnessEnv({
        dir: '/tmp/measure', mediaUrl: 'http://127.0.0.1:1', publicKey: 'a pinned key',
        from: { DATABASE_URL: 'postgres://not-used', AI_PROVIDER_API_KEY: 'not-a-key', OPENAI_API_KEY: 'not-a-key', DEEPGRAM_API_KEY: 'not-a-key', WHISPER_MODEL: '/models/base.bin', WHISPER_THREADS: '8' },
    });
    assert.strictEqual(env.DATABASE_URL, undefined, 'no production database');
    assert.strictEqual(env.AI_PROVIDER_API_KEY, undefined, 'no shared provider key');
    assert.strictEqual(env.OPENAI_API_KEY, undefined);
    assert.strictEqual(env.DEEPGRAM_API_KEY, undefined);
    assert.strictEqual(env.WHISPER_MODEL, '/models/base.bin', 'the local recognizer\'s own names pass through');
    assert.strictEqual(env.WHISPER_THREADS, '8');
    assert.strictEqual(env.AI_FIRST_ANSWER_MS, '0', 'a slow local recognizer is measured, not cut after ten seconds');
    assert.strictEqual(env.AI_STUB_FALLBACK, '1');
    assert.strictEqual(env.NODE_ENV, 'test');
    assert.strictEqual(env.OV_MEDIA_INTERNAL_URL, 'http://127.0.0.1:1');
    const flagged = script.harnessEnv({ dir: '/tmp/measure', mediaUrl: 'http://127.0.0.1:1', publicKey: 'a pinned key', whisperBin: '/bin/whisper-cli', whisperModel: '/models/base.bin', from: {} });
    assert.strictEqual(flagged.WHISPER_BIN, '/bin/whisper-cli');
    assert.strictEqual(flagged.WHISPER_MODEL, '/models/base.bin');
});

t.test('the command refuses a clip it does not know before it makes anything', async () => {
    const said = [];
    const code = await script.main(['--clips', 'bogus'], (m) => said.push(m), (m) => said.push(m));
    assert.strictEqual(code, 2);
    assert.ok(said.join('\n').includes('unknown clip: bogus'), said.join('\n'));
});

t.run();
