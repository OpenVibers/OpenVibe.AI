'use strict';
// A voice provider's key is tested by speaking one short line, never by a model list (12-05: the Setup test of the
// Amazon Polly key asked https://polly.amazonaws.com/models, which does not exist, and always said "could not be
// reached"). The answer never carries the key or the secret.
const assert = require('node:assert/strict');
const { testProviderKey } = require('../server/owner-inputs');

(async () => {
    const polly = { key: 'polly', kind: 'polly', display_name: 'Amazon Polly', base_url: 'https://polly.amazonaws.com' };
    const env = { AI_POLLY_SECRET_ACCESS_KEY: 'secret-value-of-the-test', AI_POLLY_REGION: 'us-east-1' };
    const asked = [];
    const ok = await testProviderKey(polly, 'AKIATESTTESTTESTTEST', { env, fetchImpl: async (url, init) => {
        asked.push(String(url));
        assert.match(init.headers.Authorization, /^AWS4-HMAC-SHA256 Credential=AKIATESTTESTTESTTEST\//);
        return new Response(Buffer.from('ID3fake-mp3'), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
    } });
    assert.equal(ok.ok, true, ok.message);
    assert.deepEqual(asked, ['https://polly.us-east-1.amazonaws.com/v1/speech'], 'it speaks, in the configured region');
    assert.match(ok.message, /spoke a test line/);

    const refused = await testProviderKey(polly, 'AKIATESTTESTTESTTEST', { env, fetchImpl: async () =>
        new Response(JSON.stringify({ message: 'denied: AKIATESTTESTTESTTEST secret-value-of-the-test' }), { status: 403 }) });
    assert.equal(refused.ok, false);
    assert.ok(!refused.message.includes('AKIATESTTESTTESTTEST') && !refused.message.includes('secret-value-of-the-test'), refused.message);

    // A region without Polly's neural voices (us-east-2, allowed by the account's policy) still tests the key: the line
    // is spoken by a standard voice there, signed for that region, instead of being refused before Polly is asked.
    const east2 = [];
    const inEast2 = await testProviderKey(polly, 'AKIATESTTESTTESTTEST', { env: { ...env, AI_POLLY_REGION: 'us-east-2' }, fetchImpl: async (url, init) => {
        east2.push({ url: String(url), engine: JSON.parse(init.body).Engine, voice: JSON.parse(init.body).VoiceId });
        assert.match(init.headers.Authorization, /\/us-east-2\/polly\/aws4_request/);
        return new Response(Buffer.from('ID3fake-mp3'), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
    } });
    assert.equal(inEast2.ok, true, inEast2.message);
    assert.deepEqual(east2, [{ url: 'https://polly.us-east-2.amazonaws.com/v1/speech', engine: 'standard', voice: 'Joanna' }], 'the key is tested in us-east-2');
    assert.equal(asked.length, 1);

    // A provider with a model list is still asked for it.
    const other = await testProviderKey({ key: 'x', kind: 'openai', display_name: 'X', base_url: 'https://api.x.test/v1' }, 'k-123456', { fetchImpl: async (url) => {
        assert.equal(String(url), 'https://api.x.test/v1/models');
        return new Response(JSON.stringify({ data: [{ id: 'm1' }] }), { status: 200 });
    } });
    assert.equal(other.ok, true);
    console.log('speech key test: a voice key speaks a line, secrets kept out, other keys unchanged: passed');
})().catch((e) => { console.error(e); process.exit(1); });
