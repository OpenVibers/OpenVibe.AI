'use strict';
// The queued twin of provider-openai-key-scrub.test.js: the OpenAI-compatible batch adapter (server/batch/providers/
// openai-compatible.js) sends the same provider key, and what it keeps of the upstream's words lands in
// provider_batches.error_detail, the service log and, for one item's failure, the item's run record. An upstream that
// echoes the key (a refusal, a raw page cut at 300 characters, a connection failure, an item's error line) must never
// leave it there; the provider's other words and the item's own code stay as they were.

const assert = require('assert');
const { suite } = require('./helpers');
const { createOpenAiCompatibleAdapter } = require('../server/batch/providers/openai-compatible');

const t = suite('batch-openai-key-scrub');
// A made-up key, built at run time so no key-shaped literal sits in the file (not a secret).
const KEY = ['sk', 'batch', 'placeholder', String(1234567890)].join('-');
const ITEMS = [{ customId: 'bni_1', body: { model: 'gpt-4.1-mini', messages: [{ role: 'user', content: 'hi' }] } }];

const adapter = (fetchImpl) => createOpenAiCompatibleAdapter({ baseUrl: 'https://upstream.invalid/v1', apiKey: KEY, fetchImpl });
const answer = (status, text) => async () => ({ ok: status >= 200 && status < 300, status, text: async () => text });

async function refusal(fetchImpl) {
    try { await adapter(fetchImpl).submit({ items: ITEMS }); } catch (e) { return e; }
    throw new Error('the submit did not fail');
}

function assertClean(text, label) {
    assert.ok(!String(text).includes(KEY), `${label}: kept the key: ${text}`);
    assert.ok(!String(text).includes(KEY.slice(0, 12)), `${label}: kept the key's first part: ${text}`);
}

t.test('a batch refusal that echoes the key keeps the provider\'s words without it', async () => {
    const e = await refusal(answer(401, JSON.stringify({ error: { message: `Incorrect API key provided: ${KEY}. Find your key in the dashboard.`, code: 'invalid_api_key' } })));
    assertClean(e.message, 'json refusal');
    assertClean(e.stack, 'json refusal stack');
    assert.equal(e.code, 'batch.provider_refused');
    assert.equal(e.status, 502);
    assert.ok(e.message.includes('(401): Incorrect API key provided: [redacted]. Find your key in the dashboard.'), e.message);
});

t.test('a raw page is redacted before it is cut at 300 characters (a key that straddles the cut)', async () => {
    const page = `<html><body>${'x'.repeat(260)} echoed ${KEY} and more</body></html>`;
    const at = page.indexOf(KEY);
    assert.ok(at < 300 && at + KEY.length > 300, 'the key straddles the cut');
    const e = await refusal(answer(502, page));
    assertClean(e.message, 'page');
    assert.ok(e.message.startsWith('the provider\'s batch API refused the request (502): <html><body>xxx'), e.message);
});

t.test('a connection failure that names the key is redacted', async () => {
    const e = await refusal(async () => { throw new Error(`proxy said: Authorization Bearer ${KEY} refused`); });
    assertClean(e.message, 'unreachable');
    assert.equal(e.code, 'batch.provider_unreachable');
    assert.equal(e.status, 503);
});

t.test('an item\'s error line that echoes the key reaches its run record without it', () => {
    const lines = [
        JSON.stringify({ custom_id: 'bni_1', response: null, error: { code: 'invalid_api_key', message: `Incorrect API key provided: ${KEY}` } }),
        JSON.stringify({ custom_id: 'bni_2', response: null, error: { code: 'server_error', message: 'the provider refused this one' } }),
    ].join('\n');
    const [one, two] = adapter(answer(200, '{}')).parseResults(lines);
    assert.equal(one.ok, false);
    assertClean(one.error.detail, 'item detail');
    assert.equal(one.error.detail, 'Incorrect API key provided: [redacted]');
    assert.equal(one.error.code, 'invalid_api_key');
    // A failure that never held the key is kept exactly as the provider wrote it.
    assert.deepEqual(two.error, { code: 'server_error', detail: 'the provider refused this one' });
});

t.run();
