'use strict';
// A voice whose provider has no key is read by Gemini's voices in a voice of the same gender, and says so (12-05: with
// no Google Cloud key, every gc_* voice failed once the Voices step pointed at Gemini). The setup's Test button tests
// the voice that was chosen, not a fixed Google voice. No test reaches the internet: Gemini is a local fake.
const assert = require('assert');
const http = require('http');
const { boot, request, token, suite, ALL, fixedClock } = require('./helpers');

const t = suite('speech-stand-in');
const service = token('exchange', ALL);
let h;
let gemini;
const PCM = Buffer.alloc(4800);

t.test('boot with a fake Gemini and no Google or Polly key', async () => {
    const state = { bodies: [] };
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            state.bodies.push({ url: req.url, key: req.headers['x-goog-api-key'], body: JSON.parse(raw || '{}') });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: PCM.toString('base64') } }] } }] }));
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    state.url = `http://127.0.0.1:${server.address().port}`;
    state.close = () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });
    gemini = state;
    h = await boot({ clock: fixedClock(), env: { AI_STUB_FALLBACK: 'false', GM_KEY: 'test-gemini-key', AI_GEMINI_TTS_BASE_URL: gemini.url } });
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
    const male = await request(h.base, 'POST', '/v1/audio/speech', { tok: service, body: { model: 'tts-1', input: 'hi there', voice: 'gc_neural_chad' } });
    assert.strictEqual(male.status, 200, male.text.slice(0, 300));
    assert.strictEqual(gemini.bodies.at(-1).body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Charon', 'a male voice for a male one');
    const female = await request(h.base, 'POST', '/v1/audio/speech', { tok: service, body: { model: 'tts-1', input: 'hi there', voice: 'pl_joanna_neural' } });
    assert.strictEqual(female.status, 200, female.text.slice(0, 300));
    assert.strictEqual(gemini.bodies.at(-1).body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Kore', 'Joanna is read by a female voice');
});

t.test('close', async () => { if (h) await h.stop(); if (gemini) await gemini.close(); });
t.run();
