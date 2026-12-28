'use strict';
// A voice whose provider has no key is read by Gemini's voices in a voice of the same gender, and says so (12-05: with
// no Google Cloud key, every gc_* voice failed once the Voices step pointed at Gemini). The setup's Test button tests
// the voice that was chosen, not a fixed Google voice. Each voice of a provider gets a Gemini voice of its own (12-23: every
// male voice used to be Charon and every female one Kore), and the operator is warned at most once every 10 minutes per
// provider. No test reaches the internet: Gemini is a local fake.
const assert = require('assert');
const http = require('http');
const { boot, request, token, suite, ALL, fixedClock } = require('./helpers');

const t = suite('speech-stand-in');
const service = token('exchange', ALL);
let h;
let gemini;
const PCM = Buffer.alloc(4800);
const clock = fixedClock();
const warnings = [];
const log = { log() {}, error() {}, warn(m) { warnings.push(String(m)); } };
const spoken = () => gemini.bodies.at(-1).body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName;
const speak = (voice) => request(h.base, 'POST', '/v1/audio/speech', { tok: service, body: { model: 'tts-1', input: 'hi there', voice } });
const standInWarnings = () => warnings.filter((w) => w.startsWith('[ai] speech:'));

t.test('boot with a fake Gemini and no Google or Polly key', async () => {
    const state = { bodies: [] };
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            state.bodies.push({ url: req.url, key: req.headers['x-goog-api-key'], body: JSON.parse(raw || '{}') });
            if (state.fail) { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end('{"error":{"message":"down"}}'); return; }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: PCM.toString('base64') } }] } }] }));
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    state.url = `http://127.0.0.1:${server.address().port}`;
    state.close = () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });
    gemini = state;
    h = await boot({ clock, log, env: { AI_STUB_FALLBACK: 'false', GM_KEY: 'test-gemini-key', AI_GEMINI_TTS_BASE_URL: gemini.url } });
    await h.registry.upsertProvider({ key: 'gemini-tts', kind: 'gemini-tts', status: 'active', base_url: gemini.url, auth_mode: 'x-api-key', secret_ref: 'env:GM_KEY', capabilities: ['speak'], default_model: 'gm_kore' }, { actor: 'test', origin: 'admin' });
    await h.registry.createRouteVersion('default.speech', { capability: 'speak', primary: { provider: 'gemini-tts', model: 'gm_kore' }, fallbacks: [],
        constraints: { model: 'gm_kore', authority: 'gemini-tts:gm_kore', objective: 'correctness' } }, { actor: 'test' });
});

t.test('a Gemini voice speaks as itself', async () => {
    const r = await request(h.base, 'POST', '/v1/audio/speech', { tok: service, body: { model: 'tts-1', input: 'hello', voice: 'gm_puck' } });
    assert.strictEqual(r.status, 200, r.text.slice(0, 300));
    assert.strictEqual(r.headers.get('content-type'), 'audio/wav');
    assert.strictEqual(gemini.bodies.at(-1).body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Puck');
    assert.strictEqual(gemini.bodies.at(-1).key, 'test-gemini-key');
});

t.test('a Google voice without a Google key is read by a Gemini voice of its gender', async () => {
    const { VOICES } = require('../server/providers/speech');
    const genderOfGemini = (name) => Object.values(VOICES).find((v) => v.provider === 'gemini-tts' && v.voiceName === name).gender;
    const male = await speak('gc_neural_chad');
    assert.strictEqual(male.status, 200, male.text.slice(0, 300));
    assert.strictEqual(genderOfGemini(spoken()), 'MALE', 'a male voice for a male one');
    const female = await speak('pl_joanna_neural');
    assert.strictEqual(female.status, 200, female.text.slice(0, 300));
    assert.strictEqual(genderOfGemini(spoken()), 'FEMALE', 'Joanna is read by a female voice');
});

t.test('each Google and each Polly voice is read by a Gemini voice of its own, and the operator is warned once', async () => {
    const { VOICES } = require('../server/providers/speech');
    const pollyMale = new Set(['Matthew', 'Brian', 'Joey', 'Stephen', 'Arthur', 'Gregory', 'Kevin']);
    const genderOfGemini = (name) => Object.values(VOICES).find((v) => v.provider === 'gemini-tts' && v.voiceName === name).gender;
    for (const provider of ['google-tts', 'polly']) {
        const read = new Map();
        for (const [id, v] of Object.entries(VOICES).filter(([, e]) => e.provider === provider)) {
            const r = await speak(id);
            assert.strictEqual(r.status, 200, `${id}: ${r.text.slice(0, 300)}`);
            const gender = v.gender || (pollyMale.has(v.voiceId) ? 'MALE' : 'FEMALE');
            assert.strictEqual(genderOfGemini(spoken()), gender, `${id} is read by a ${gender} voice`);
            assert.ok(!read.has(spoken()), `${id} and ${read.get(spoken())} would both be read by ${spoken()}`);
            read.set(spoken(), id);
        }
        assert.ok(read.size >= 20, `${provider}: ${read.size} voices`);
    }
    // One warning per provider in the window, not one per line (the first test's two calls opened both windows).
    assert.deepStrictEqual(standInWarnings().map((w) => w.split(' ')[2]), ['google-tts', 'polly'], standInWarnings().join('\n'));
    assert.match(standInWarnings()[0], /gc_neural_chad is read by Gemini's gm_\w+\. Each google-tts voice has its own Gemini voice; this warning repeats at most every 10 minutes/);
});

// The loop's 24 Google reads and the one at 9 minutes were quiet; the warning after the window says how many.
t.test('after the window one more warning, for two calls at once, counting the quiet reads', async () => {
    clock.advance(9 * 60 * 1000);
    assert.strictEqual((await speak('gc_sheila')).status, 200);
    assert.strictEqual(standInWarnings().length, 2, 'still inside the 10 minutes');
    clock.advance(60 * 1000);
    const both = await Promise.all([speak('gc_sheila'), speak('gc_wave_brit')]);
    assert.deepStrictEqual(both.map((r) => r.status), [200, 200]);
    assert.strictEqual(standInWarnings().length, 3, standInWarnings().join('\n'));
    assert.match(standInWarnings()[2], /^\[ai\] speech: google-tts cannot answer .* \(25 more stand-in reads since the last warning\)/);
});

t.test('a stand-in that fails is not reported as reading', async () => {
    clock.advance(11 * 60 * 1000);
    gemini.fail = true;
    const r = await speak('pl_amy_std');
    gemini.fail = false;
    assert.notStrictEqual(r.status, 200, r.text.slice(0, 300));
    assert.strictEqual(standInWarnings().length, 3, standInWarnings().join('\n'));
});

// An operator switches one Gemini voice off: the voice it stood in for is read by the next of its gender, not refused
// (with gm_puck off, gc_smooth_operator answered 400 "voice:gm_puck cannot run this request").
t.test('a Gemini voice switched off passes its stand-in to the next voice of the gender', async () => {
    const { VOICES, STAND_INS } = require('../server/providers/speech');
    const own = STAND_INS.gc_smooth_operator;
    const model = await h.registry.getModel('gemini-tts', own);
    await h.registry.upsertModel({ ...model, status: 'disabled' }, { actor: 'test' });
    try {
        const r = await speak('gc_smooth_operator');
        assert.strictEqual(r.status, 200, r.text.slice(0, 300));
        const read = Object.values(VOICES).find((v) => v.provider === 'gemini-tts' && v.voiceName === spoken());
        assert.notStrictEqual(read.id, own, `${own} is off`);
        assert.strictEqual(read.gender, 'MALE');
        const other = await speak('gc_brit_butler');
        assert.strictEqual(other.status, 200, 'the other voices keep their own');
        assert.strictEqual(`gm_${spoken().toLowerCase()}`, STAND_INS.gc_brit_butler);
    } finally {
        await h.registry.upsertModel({ ...model, status: 'active' }, { actor: 'test' });
    }
});

t.test('close', async () => { if (h) await h.stop(); if (gemini) await gemini.close(); });
t.run();
