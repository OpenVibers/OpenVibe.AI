'use strict';
// The voice a person chose in Chat is the voice the provider is asked for (plan 121). Every Google and Polly voice id is
// sent through POST /v1/audio/speech to a local fake Google or Polly, and each request must carry that voice's own
// provider voice (name, locale, pitch and rate for Google; VoiceId, Engine and LanguageCode for Polly), so no two Chat
// voices reach the provider as the same voice. Polly's neural, long-form and generative voices are only sent to a region
// that offers their engine: in us-east-2 (allowed by the account's policy, but without neural voices) they are refused
// before any call, saying which regions would serve them, while a standard voice still speaks there, and they are
// refused on a route with Gemini's voices too when Polly's circuit is open, never read by a Gemini stand-in. Each fake
// answers bytes of the voice it was asked for, so the audio that comes back is checked to be that voice's own, and Polly's
// "wav" (headerless PCM) comes back as a RIFF WAV file.
//
// No test reaches the internet or spends money: AI_GOOGLE_TTS_BASE_URL / AI_POLLY_BASE_URL point at local fakes and the
// keys are dummies.
const assert = require('assert');
const http = require('http');
const { boot, request, token, suite, ALL, fixedClock } = require('./helpers');
const { VOICES, POLLY_ENGINE_REGIONS, pollyEngineServed } = require('../server/providers/speech');
const { sha256 } = require('../server/util');

const t = suite('speech-voice-delivery');
const service = token('exchange', ALL);
// What each fake answers: bytes naming the voice it was asked for (and Polly's pcm, raw 16-bit samples with no header).
const googleAudio = (sent) => Buffer.from(`ID3 google ${sent.voice.name} ${sent.audioConfig.pitch} ${sent.audioConfig.speakingRate}`);
const pollyAudio = (sent) => Buffer.from(`ID3 polly ${sent.VoiceId}/${sent.Engine}`);
const POLLY_PCM = Buffer.from([1, 2, 3, 4]);

async function fakeHost(answer) {
    const state = { requests: [] };
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            let body = {};
            try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { body = {}; }
            state.requests.push({ url: req.url, headers: req.headers, body });
            answer(res, body);
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    state.url = `http://127.0.0.1:${server.address().port}`;
    state.close = () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });
    return state;
}

const fakeGoogle = () => fakeHost((res, sent) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ audioContent: googleAudio(sent).toString('base64') }));
});
const fakePolly = () => fakeHost((res, sent) => {
    res.writeHead(200, { 'Content-Type': sent.OutputFormat === 'pcm' ? 'audio/pcm' : 'audio/mpeg' });
    res.end(sent.OutputFormat === 'pcm' ? POLLY_PCM : pollyAudio(sent));
});
const fakeGemini = () => fakeHost((res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: Buffer.alloc(4800).toString('base64') } }] } }] }));
});

let clock;
const bootWith = (google, polly, region) => boot({ clock: (clock = fixedClock()), env: {
    AI_STUB_FALLBACK: 'false',
    AI_GOOGLE_TTS_API_KEY: 'test-google-key',
    AI_GOOGLE_TTS_BASE_URL: google.url,
    AI_POLLY_ACCESS_KEY_ID: 'test-polly-key',
    AI_POLLY_SECRET_ACCESS_KEY: 'test-polly-secret',
    AI_POLLY_REGION: region,
    AI_POLLY_BASE_URL: polly.url,
    GM_KEY: 'test-gemini-key',
} });

/** POST /v1/audio/speech, the answer's bytes kept as bytes. */
async function speak(base, body, tok = service) {
    const res = await fetch(`${base}/v1/audio/speech`, { method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const audio = Buffer.from(await res.arrayBuffer());
    let json = null;
    try { json = JSON.parse(audio.toString('utf8')); } catch { json = null; }
    return { status: res.status, type: res.headers.get('content-type'), audio, body: json, text: audio.toString('utf8') };
}

// The region a Polly request was signed for: its SigV4 credential scope.
const signedRegion = (r) => (/Credential=[^/]+\/\d{8}\/([a-z0-9-]+)\/polly\/aws4_request/.exec(String(r.headers.authorization || '')) || [])[1] || null;

const ids = (provider) => Object.keys(VOICES).filter((id) => VOICES[id].provider === provider);

let h;
let google;
let polly;
let gemini;

t.test('in us-east-1, every Google voice reaches Google as its own voice', async () => {
    google = await fakeGoogle();
    polly = await fakePolly();
    h = await bootWith(google, polly, 'us-east-1');
    const heard = new Set();
    for (const id of ids('google-tts')) {
        const entry = VOICES[id];
        const before = google.requests.length;
        const r = await speak(h.base, { model: 'tts-1', input: `hello from ${id}`, voice: id });
        assert.strictEqual(r.status, 200, `${id}: ${r.text.slice(0, 300)}`);
        assert.strictEqual(google.requests.length, before + 1, `${id}: Google was called once`);
        const sent = google.requests.at(-1).body;
        assert.deepStrictEqual(r.audio, googleAudio(sent), `${id}: the audio is what Google spoke in that voice`);
        assert.strictEqual(sent.voice.name, entry.voice, `${id}: Google is asked for ${entry.voice}`);
        assert.strictEqual(sent.voice.languageCode, entry.locale, `${id}: in its own locale`);
        assert.strictEqual(sent.audioConfig.pitch, Number(entry.pitch) || 0, `${id}: with its own pitch`);
        assert.strictEqual(sent.audioConfig.speakingRate, entry.speakingRate || 1, `${id}: at its own rate`);
        assert.strictEqual(sent.input.text, `hello from ${id}`);
        heard.add(JSON.stringify([sent.voice.name, sent.audioConfig.pitch, sent.audioConfig.speakingRate]));
    }
    assert.strictEqual(heard.size, ids('google-tts').length, 'no two Google voices reach Google as the same voice');
    assert.strictEqual(polly.requests.length, 0, 'Polly was never asked for a Google voice');
});

t.test('in us-east-1, every Polly voice (standard, neural, long-form, generative) reaches Polly as its own voice', async () => {
    const heard = new Set();
    const googleBefore = google.requests.length;
    for (const id of ids('polly')) {
        const entry = VOICES[id];
        const before = polly.requests.length;
        const r = await speak(h.base, { model: 'tts-1', input: `hello from ${id}`, voice: id });
        assert.strictEqual(r.status, 200, `${id}: ${r.text.slice(0, 300)}`);
        assert.strictEqual(polly.requests.length, before + 1, `${id}: Polly was called once`);
        const { body: sent, headers } = polly.requests.at(-1);
        assert.deepStrictEqual(r.audio, pollyAudio(sent), `${id}: the audio is what Polly spoke in that voice`);
        assert.strictEqual(sent.VoiceId, entry.voiceId, `${id}: Polly is asked for ${entry.voiceId}`);
        assert.strictEqual(sent.Engine, entry.engine, `${id}: on the ${entry.engine} engine`);
        assert.strictEqual(sent.LanguageCode, entry.locale, `${id}: in its own locale`);
        assert.strictEqual(sent.Text, `hello from ${id}`);
        assert.strictEqual(signedRegion({ headers }), 'us-east-1', `${id}: signed for the configured region`);
        heard.add(`${sent.VoiceId}/${sent.Engine}`);
    }
    assert.strictEqual(heard.size, ids('polly').length, 'no two Polly voices reach Polly as the same voice');
    assert.strictEqual(google.requests.length, googleBefore, 'Google never stood in for a Polly voice');
    await h.stop();
    h = null;
});

t.test('in us-east-2, a neural, long-form or generative voice is refused before any call; a standard voice still speaks', async () => {
    h = await bootWith(google, polly, 'us-east-2');
    // Routing evidence is behind an owner switch; it is watched here so a failed-provider sample would be seen.
    const evidence = [];
    h.pool.routingEvidence.enabled = () => true;
    h.pool.routingEvidence.record = async (sample) => { evidence.push(sample); };
    const voices = ['pl_joanna_neural', 'pl_joanna_neural', 'pl_danielle_long', 'pl_ruth_gen'];
    for (const id of voices) {
        const before = polly.requests.length + google.requests.length;
        const r = await request(h.base, 'POST', '/v1/audio/speech', { tok: service, body: { model: 'tts-1', input: 'hello', voice: id } });
        assert.strictEqual(r.status, 503, `${id} must not be served in us-east-2: ${r.text.slice(0, 300)}`);
        const words = JSON.stringify(r.body);
        assert.match(words, /us-east-2/, `${id}: the refusal names the region: ${words.slice(0, 300)}`);
        assert.match(words, /AI_POLLY_REGION/, `${id}: and the setting that fixes it`);
        assert.match(String(r.body.error.message), /"skipped":"region_unsupported"/, `${id}: skipped before dispatch, not a failed Polly request`);
        assert.strictEqual(polly.requests.length + google.requests.length, before, `${id}: no provider was called`);
    }
    // Nothing reached Polly, so nothing is counted against it: each refusal is logged as a skip with its reason, and no
    // error, failure count, daily error or failed evidence sample is recorded for Polly.
    const logged = await h.db.prepare("SELECT status, skip_reason FROM requests WHERE provider_key = 'polly'").all();
    assert.deepStrictEqual(logged.map((x) => [x.status, x.skip_reason]), voices.map(() => ['skipped', 'region_unsupported']));
    const failures = await h.db.prepare("SELECT count(*)::int n FROM provider_failure_counts WHERE provider_key = 'polly'").get();
    assert.strictEqual(Number(failures.n), 0, 'no Polly failure is counted');
    const daily = await h.db.prepare("SELECT COALESCE(SUM(requests), 0)::int requests, COALESCE(SUM(errors), 0)::int errors FROM provider_stats_daily WHERE provider = 'polly'").get();
    assert.deepStrictEqual([Number(daily.requests), Number(daily.errors)], [0, 0], 'no Polly request or error in the daily rollup');
    assert.deepStrictEqual(evidence.filter((e) => e.provider === 'polly'), [], 'no Polly evidence sample');
    assert.strictEqual((await h.pool.health('polly', 'pl_joanna_neural')).state, 'closed', 'the circuit stays closed');
    const before = polly.requests.length;
    const ok = await request(h.base, 'POST', '/v1/audio/speech', { tok: service, body: { model: 'tts-1', input: 'hello', voice: 'pl_joanna_std' } });
    assert.strictEqual(ok.status, 200, ok.text.slice(0, 300));
    assert.strictEqual(polly.requests.length, before + 1);
    assert.deepStrictEqual([polly.requests.at(-1).body.VoiceId, polly.requests.at(-1).body.Engine], ['Joanna', 'standard']);
    assert.strictEqual(signedRegion(polly.requests.at(-1)), 'us-east-2', 'a standard voice is signed for us-east-2');
    assert.strictEqual(evidence.filter((e) => e.provider === 'polly' && e.ok === true).length, 1, 'the voice that spoke is a Polly success');
    // The refusal is about the region, not the voice: the neural voice stays in the catalogue for a region that serves it.
    const voice = await h.registry.getModel('polly', 'pl_joanna_neural');
    if (voice) assert.strictEqual(voice.status, 'active', 'the voice was not retired');
});

t.test('wav from Polly is a RIFF WAV file around the PCM it asked for, not raw samples labelled audio/wav', async () => {
    const before = polly.requests.length;
    const r = await speak(h.base, { model: 'tts-1', input: 'hello', voice: 'pl_joanna_std', response_format: 'wav' });
    assert.strictEqual(r.status, 200, r.text.slice(0, 300));
    assert.strictEqual(r.type, 'audio/wav');
    assert.strictEqual(polly.requests.length, before + 1);
    const sent = polly.requests.at(-1).body;
    assert.deepStrictEqual([sent.OutputFormat, sent.SampleRate, sent.VoiceId, sent.Engine], ['pcm', '16000', 'Joanna', 'standard'], 'Polly is asked for 16 kHz PCM');
    assert.strictEqual(r.audio.length, 44 + POLLY_PCM.length, 'a 44-byte header and the samples');
    assert.deepStrictEqual([r.audio.toString('ascii', 0, 4), r.audio.toString('ascii', 8, 16), r.audio.toString('ascii', 36, 40)], ['RIFF', 'WAVEfmt ', 'data'], 'a RIFF WAVE header');
    assert.deepStrictEqual([r.audio.readUInt16LE(20), r.audio.readUInt16LE(22), r.audio.readUInt32LE(24), r.audio.readUInt16LE(34), r.audio.readUInt32LE(40)], [1, 1, 16000, 16, POLLY_PCM.length], 'PCM, mono, 16 kHz, 16-bit');
    assert.deepStrictEqual(r.audio.subarray(44), POLLY_PCM, 'the samples Polly sent, unchanged');
});

t.test('wav from ElevenLabs (headerless pcm_44100) is a RIFF WAV file at 44.1 kHz; its mp3 is passed through', async () => {
    const { createSpeechProvider } = require('../server/providers/speech');
    const asked = [];
    const fetchImpl = async (url) => {
        asked.push(String(url));
        if (/\/v2\/voices/.test(String(url))) return new Response(JSON.stringify({ voices: [{ voice_id: 'v1', name: 'Rachel', category: 'premade' }] }), { status: 200 });
        return new Response(/output_format=pcm_44100/.test(String(url)) ? POLLY_PCM : Buffer.from('ID3 eleven'), { status: 200 });
    };
    const sp = createSpeechProvider({ key: 'elevenlabs', base_url: 'http://127.0.0.1:9' }, { apiKey: 'test-eleven-key', fetchImpl, env: {} });
    const wav = await sp.speak({ voice: 'eleven_voice', text: 'hello', format: 'wav' });
    assert.strictEqual(wav.mimeType, 'audio/wav');
    assert.deepStrictEqual([wav.audio.toString('ascii', 0, 4), wav.audio.toString('ascii', 8, 12), wav.audio.readUInt32LE(24), wav.audio.readUInt32LE(40)], ['RIFF', 'WAVE', 44100, POLLY_PCM.length]);
    assert.deepStrictEqual(wav.audio.subarray(44), POLLY_PCM);
    const mp3 = await sp.speak({ voice: 'eleven_voice', text: 'hello', format: 'mp3' });
    assert.deepStrictEqual([mp3.mimeType, mp3.audio.toString()], ['audio/mpeg', 'ID3 eleven'], 'other formats are unchanged');
    assert.ok(asked.some((u) => /output_format=pcm_44100/.test(u)));
});

t.test('with Polly\'s circuit open on a route with Gemini\'s voices, a voice the region lacks is still refused, never read by Gemini', async () => {
    gemini = await fakeGemini();
    await h.registry.upsertProvider({ key: 'gemini-tts', kind: 'gemini-tts', status: 'active', base_url: gemini.url, auth_mode: 'x-api-key', secret_ref: 'env:GM_KEY', capabilities: ['speak'], default_model: 'gm_kore' }, { actor: 'test', origin: 'admin' });
    await h.registry.createRouteVersion('default.speech', { capability: 'speak', primary: { provider: 'polly', model: 'pl_joanna_std' }, fallbacks: [{ provider: 'gemini-tts', model: 'gm_kore' }],
        constraints: { objective: 'balanced' } }, { actor: 'test' });
    const open = (model) => h.db.prepare(`INSERT INTO provider_circuits (provider_key, model_key, state, failure_class, consecutive_failures, opened_at, retry_at, backoff_ms, key_stamp, last_error)
        VALUES ('polly', ?, 'open', 'server', 3, ?, ?, 0, ?, 'down')
        ON CONFLICT (provider_key, model_key) DO UPDATE SET state = 'open', failure_class = 'server', opened_at = EXCLUDED.opened_at, retry_at = EXCLUDED.retry_at, key_stamp = EXCLUDED.key_stamp`).run(model, clock.now(), clock.now() + 3600000, sha256('test-polly-key'));
    await open('pl_joanna_neural');
    await open('pl_joanna_std');
    const calls = () => polly.requests.length + google.requests.length + gemini.requests.length;
    // The fixture does reach Gemini: a voice the region has, whose circuit is open, is read by its Gemini stand-in and says so.
    const standard = await speak(h.base, { model: 'tts-1', input: 'hello', voice: 'pl_joanna_std' });
    assert.strictEqual(standard.status, 200, standard.text.slice(0, 300));
    assert.strictEqual(gemini.requests.length, 1, 'the open circuit sends a voice the region has to its stand-in');
    const before = calls();
    // POST /v1/audio/speech
    const r = await speak(h.base, { model: 'tts-1', input: 'private words', voice: 'pl_joanna_neural' });
    assert.strictEqual(r.status, 503, r.text.slice(0, 300));
    assert.match(String(r.body.error.message), /us-east-2/, r.text.slice(0, 300));
    assert.match(String(r.body.error.message), /AI_POLLY_REGION/);
    assert.strictEqual(r.body.error.code, 'provider.unavailable');
    // ai.speak through the runs API
    const run = await request(h.base, 'POST', '/api/v1/runs?wait=60000', { tok: service, body: { workflow: 'ai.speak', input: { voice: 'pl_joanna_neural', text: 'private words' } } });
    assert.ok([200, 201].includes(run.status), run.text.slice(0, 300));
    assert.strictEqual(run.body.run.status, 'failed', run.text.slice(0, 300));
    assert.strictEqual(run.body.run.error.code, 'provider.unavailable');
    assert.match(String(run.body.run.error.detail), /us-east-2/);
    assert.strictEqual(run.body.run.output, null, 'no audio');
    assert.strictEqual(calls(), before, 'neither Polly, Google nor Gemini was called: the text went nowhere');
    assert.ok(!gemini.requests.some((x) => JSON.stringify(x.body).includes('private words')), 'Gemini never saw the text');
});

t.test('a provider lookup that fails at the region check is an error, never "no refusal": the text does not go to Gemini', async () => {
    // Same state as above: us-east-2, Polly's circuits open, Gemini's voices on the route. The pin fails with
    // ai.model_unavailable; the next read of Polly's provider row (the region check's) fails once, as a database read can.
    const execute = h.pool.execute;
    const getProvider = h.registry.getProvider;
    let failNext = false;
    let failed = 0;
    h.pool.execute = async (...args) => {
        try { return await execute(...args); } catch (err) { if (err && err.code === 'ai.model_unavailable') failNext = true; throw err; }
    };
    h.registry.getProvider = async (key) => {
        if (failNext && key === 'polly') { failNext = false; failed++; throw new Error('connection terminated unexpectedly'); }
        return getProvider(key);
    };
    const before = gemini.requests.length;
    let r;
    try {
        r = await speak(h.base, { model: 'tts-1', input: 'words for Joanna only', voice: 'pl_joanna_neural' });
    } finally {
        h.pool.execute = execute;
        h.registry.getProvider = getProvider;
    }
    assert.strictEqual(failed, 1, 'the region check read Polly\'s row, and that read failed');
    assert.ok(r.status >= 500, `the failed check is an error, not a stand-in: ${r.status} ${r.text.slice(0, 300)}`);
    assert.notStrictEqual(r.type, 'audio/wav', 'no audio');
    assert.strictEqual(gemini.requests.length, before, 'Gemini was not called');
    assert.ok(!gemini.requests.some((x) => JSON.stringify(x.body).includes('words for Joanna only')), 'Gemini never saw the text');
});

t.test('the region table: neural in us-east-1 and us-west-2, not us-east-2; long-form in us-east-1 only', async () => {
    assert.ok(pollyEngineServed('neural', 'us-east-1') && pollyEngineServed('neural', 'us-west-2'));
    assert.ok(!pollyEngineServed('neural', 'us-east-2'));
    assert.deepStrictEqual(POLLY_ENGINE_REGIONS['long-form'], ['us-east-1']);
    assert.ok(pollyEngineServed('generative', 'us-west-2') && !pollyEngineServed('generative', 'us-east-2'));
    assert.ok(pollyEngineServed('standard', 'us-east-2'), 'standard voices are in every region');
});

t.test('shutdown', async () => { if (h) await h.stop(); if (google) await google.close(); if (polly) await polly.close(); if (gemini) await gemini.close(); });

t.run();
