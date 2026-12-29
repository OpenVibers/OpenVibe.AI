'use strict';
// Gemini's voices (12-05): the Gemini key speaks through gemini-3.8-flash-tts with 30 prebuilt voices. 3.8 answers WAV;
// an older speech model answers raw L16 PCM, which is wrapped as WAV. Pace is a direction beside the line, never in it.
const assert = require('assert');
const { createSpeechProvider, VOICES, wavFromPcm } = require('../server/providers/speech');

(async () => {
    const gm = Object.values(VOICES).filter((v) => v.provider === 'gemini-tts');
    assert.strictEqual(gm.length, 30, 'thirty Gemini voices');
    assert.ok(VOICES.gm_kore && VOICES.gm_kore.voiceName === 'Kore' && VOICES.gm_kore.price_per_million_chars_usd > 0);

    const calls = [];
    let answer = { mimeType: 'audio/wav', data: wavFromPcm(Buffer.alloc(4800), 24000).toString('base64') };
    const fetchImpl = async (url, init) => {
        calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
        const json = { candidates: [{ content: { parts: [{ inlineData: answer }] } }], usageMetadata: { candidatesTokenCount: 25 } };
        return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify(json), json: async () => json };
    };
    const p = createSpeechProvider({ key: 'gemini-tts', kind: 'gemini-tts', default_model: 'gm_kore' }, { apiKey: 'k', fetchImpl, env: {} });
    const r = await p.speak({ voice: 'gm_puck', text: 'Welcome to OpenVibe Live!', format: 'mp3' });
    assert.strictEqual(r.mimeType, 'audio/wav');
    assert.strictEqual(r.audio.slice(0, 4).toString(), 'RIFF');
    assert.strictEqual(r.usage.characters, 25);
    assert.match(calls[0].url, /\/v1beta\/models\/gemini-3\.8-flash-tts:generateContent$/);
    assert.strictEqual(calls[0].headers['x-goog-api-key'], 'k');
    assert.deepStrictEqual(calls[0].body.generationConfig.responseModalities, ['AUDIO']);
    assert.strictEqual(calls[0].body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Puck');
    assert.strictEqual(calls[0].body.contents[0].parts[0].text, 'Welcome to OpenVibe Live!');

    // Raw PCM from an older model is wrapped; a fast speed becomes a direction.
    answer = { mimeType: 'audio/L16;codec=pcm;rate=24000', data: Buffer.alloc(4800).toString('base64') };
    const r2 = await p.speak({ voice: 'gm_kore', text: 'Hello', speed: 1.5 });
    assert.strictEqual(r2.audio.slice(0, 4).toString(), 'RIFF');
    assert.strictEqual(r2.audio.length, 44 + 4800);
    assert.strictEqual(r2.audio.readUInt32LE(24), 24000, 'the sample rate from the mime type');
    // Gemini 3.8 reads parts[].text verbatim: the pace goes in speech_metadata.style (12-28: it was "Say quickly: Hello").
    assert.strictEqual(calls[1].body.contents[0].parts[0].text, 'Hello');
    assert.match(calls[1].body.contents[0].parts[0].speech_metadata.style, /; speaking quickly$/);
    await p.speak({ voice: 'gm_kore', text: 'Hello', speed: 0.5, style: 'expressive' });
    assert.deepStrictEqual(calls[2].body.contents[0].parts[0], { text: 'Hello', speech_metadata: { style: 'speaking slowly' } });

    // Other providers ignore the style: Google's body is the same with and without it.
    const gcalls = [];
    const gfetch = async (url, init) => { gcalls.push(JSON.parse(init.body)); const json = { audioContent: 'AAAA' }; return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify(json), json: async () => json }; };
    const g = createSpeechProvider({ key: 'google-tts', kind: 'google-tts' }, { apiKey: 'k', fetchImpl: gfetch, env: {} });
    await g.speak({ voice: 'gc_neural_chad', text: 'Read this angrily' });
    await g.speak({ voice: 'gc_neural_chad', text: 'Read this angrily', style: 'expressive' });
    assert.deepStrictEqual(gcalls[0], gcalls[1]);
    assert.strictEqual(gcalls[0].input.text, 'Read this angrily');

    // No key: a clear auth error, never a silent empty clip.
    const nokey = createSpeechProvider({ key: 'gemini-tts', kind: 'gemini-tts' }, { apiKey: '', fetchImpl, env: {} });
    await assert.rejects(() => nokey.speak({ voice: 'gm_kore', text: 'Hi' }), /Gemini key is not set/);
    // A voice of another provider is refused.
    await assert.rejects(() => p.speak({ voice: 'gc_neural_chad', text: 'Hi' }), /not a gemini-tts voice/);

    // The setup offers it for the Voices step, and the seed registers it on the Gemini key.
    const catalog = require('../server/setup/catalog');
    const step = catalog.stepById('speech');
    assert.ok(step.alternatives.some((o) => o.provider === 'gemini-tts' && o.model === 'gm_kore'), 'offered in setup');
    console.log('gemini tts: thirty voices on the Gemini key, WAV out, pace as a direction beside the line');
})().catch((e) => { console.error(e); process.exit(1); });
