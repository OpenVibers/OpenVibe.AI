'use strict';
// The voice a person chose in Chat is the voice the provider is asked for (plan 121). Every Google and Polly voice id is
// sent through POST /v1/audio/speech to a local fake Google or Polly, and each request must carry that voice's own
// provider voice (name, locale, pitch and rate for Google; VoiceId, Engine and LanguageCode for Polly), so no two Chat
// voices reach the provider as the same voice. Polly's neural, long-form and generative voices are only sent to a region
// that offers their engine: in us-east-2 (allowed by the account's policy, but without neural voices) they are refused
// before any call, saying which regions would serve them, while a standard voice still speaks there.
//
// No test reaches the internet or spends money: AI_GOOGLE_TTS_BASE_URL / AI_POLLY_BASE_URL point at local fakes and the
// keys are dummies.
const assert = require('assert');
const http = require('http');
const { boot, request, token, suite, ALL, fixedClock } = require('./helpers');
const { VOICES, POLLY_ENGINE_REGIONS, pollyEngineServed } = require('../server/providers/speech');

const t = suite('speech-voice-delivery');
const service = token('exchange', ALL);
const FAKE_MP3 = Buffer.from('ID3\x04fake-mp3-bytes');

async function fakeHost(answer) {
    const state = { requests: [] };
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            let body = {};
            try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { body = {}; }
            state.requests.push({ url: req.url, headers: req.headers, body });
            answer(res);
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    state.url = `http://127.0.0.1:${server.address().port}`;
    state.close = () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });
    return state;
}

const fakeGoogle = () => fakeHost((res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ audioContent: FAKE_MP3.toString('base64') }));
});
const fakePolly = () => fakeHost((res) => {
    res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
    res.end(FAKE_MP3);
});

const bootWith = (google, polly, region) => boot({ clock: fixedClock(), env: {
    AI_STUB_FALLBACK: 'false',
    AI_GOOGLE_TTS_API_KEY: 'test-google-key',
    AI_GOOGLE_TTS_BASE_URL: google.url,
    AI_POLLY_ACCESS_KEY_ID: 'test-polly-key',
    AI_POLLY_SECRET_ACCESS_KEY: 'test-polly-secret',
    AI_POLLY_REGION: region,
    AI_POLLY_BASE_URL: polly.url,
} });

// The region a Polly request was signed for: its SigV4 credential scope.
const signedRegion = (r) => (/Credential=[^/]+\/\d{8}\/([a-z0-9-]+)\/polly\/aws4_request/.exec(String(r.headers.authorization || '')) || [])[1] || null;

const ids = (provider) => Object.keys(VOICES).filter((id) => VOICES[id].provider === provider);

let h;
let google;
let polly;

t.test('in us-east-1, every Google voice reaches Google as its own voice', async () => {
    google = await fakeGoogle();
    polly = await fakePolly();
    h = await bootWith(google, polly, 'us-east-1');
    const heard = new Set();
    for (const id of ids('google-tts')) {
        const entry = VOICES[id];
        const before = google.requests.length;
        const r = await request(h.base, 'POST', '/v1/audio/speech', { tok: service, body: { model: 'tts-1', input: `hello from ${id}`, voice: id } });
        assert.strictEqual(r.status, 200, `${id}: ${r.text.slice(0, 300)}`);
        assert.strictEqual(google.requests.length, before + 1, `${id}: Google was called once`);
        const sent = google.requests.at(-1).body;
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
        const r = await request(h.base, 'POST', '/v1/audio/speech', { tok: service, body: { model: 'tts-1', input: `hello from ${id}`, voice: id } });
        assert.strictEqual(r.status, 200, `${id}: ${r.text.slice(0, 300)}`);
        assert.strictEqual(polly.requests.length, before + 1, `${id}: Polly was called once`);
        const { body: sent, headers } = polly.requests.at(-1);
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

t.test('the region table: neural in us-east-1 and us-west-2, not us-east-2; long-form in us-east-1 only', async () => {
    assert.ok(pollyEngineServed('neural', 'us-east-1') && pollyEngineServed('neural', 'us-west-2'));
    assert.ok(!pollyEngineServed('neural', 'us-east-2'));
    assert.deepStrictEqual(POLLY_ENGINE_REGIONS['long-form'], ['us-east-1']);
    assert.ok(pollyEngineServed('generative', 'us-west-2') && !pollyEngineServed('generative', 'us-east-2'));
    assert.ok(pollyEngineServed('standard', 'us-east-2'), 'standard voices are in every region');
});

t.test('shutdown', async () => { if (h) await h.stop(); if (google) await google.close(); if (polly) await polly.close(); });

t.run();
