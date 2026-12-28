'use strict';
// network.guest_answer's shared hour of cache keeps only confirmed public answers (plan #329, 12-22): one guest's
// answer is served to every guest who asks the same, so a refusal, an answer with no words, and an answer to a
// question asked with page text (which may not be public) are never stored, and a stored one that breaks the rule is
// never served. A real answer to a question with no page text is still shared.
//   node test/guest-answer-cache.test.js
const assert = require('assert');
const { boot, request, token, suite, seamServer, ALL } = require('./helpers');
const { CACHE } = require('../server/workflows/network-guest');

const t = suite('guest-answer-cache');
const admin = token('live', ALL);
const network = token('network', ['ai.run.create', 'ai.run.read'], { ns: ['network.*'] });
let h;
let seam;
let reply = 'Press Go live on openvibe.live and allow the camera.';

// How many entries of the shared hour hold this answer (the write is checked on its own, not only through what is served).
const storedWith = async (text) => (await h.db.prepare("SELECT COUNT(*)::int AS n FROM cache_entries WHERE workflow_key = 'network.guest_answer' AND output LIKE ?").get(`%${JSON.stringify(text).slice(1, -1)}%`)).n;
const ask = async (input) => (await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: network, body: { workflow: 'network.guest_answer', input: { site: 'live', ...input }, attribution: { service: 'network', type: 'guest', id: 'g_1' } } })).body.run;

t.test('the rule: words, no refusal, no page text', () => {
    assert.ok(CACHE.output({ text: 'Press Go live on openvibe.live.' }));
    assert.ok(CACHE.output({ text: 'はい、ブラウザから配信できます。' }), 'any language with words');
    assert.ok(CACHE.output({ text: 'Yes. Signing in (free) lets Vibe keep your history.' }));
    for (const text of ['', '   ', '…', '?!', "I'm sorry, but I can't help with that.", 'Sorry, I cannot answer that.', 'I cannot help with that request.',
        "I won't provide instructions for that.", 'As an AI, I am not able to share that.', 'Lo siento, no puedo ayudar con eso.',
        'I can not help with that.', 'Je suis désolé, mais je ne peux pas vous aider avec cela.', 'Je suis désolée, je ne peux pas répondre.']) {
        assert.ok(!CACHE.output({ text }), `not shared: ${JSON.stringify(text)}`);
    }
    assert.ok(!CACHE.output({}) && !CACHE.output(null));
    assert.ok(CACHE.input({ question: 'How do I go live?' }) && CACHE.input({ question: 'q', context: '  ' }));
    assert.ok(!CACHE.input({ question: 'q', context: 'My draft: the meeting with Sam on Friday' }));
});

t.test('boot with a real (non-synthetic) provider on the guest route', async () => {
    seam = await seamServer(() => ({ text: reply, usage: { input: 5, output: 9 } }));
    h = await boot({ env: { AI_STUB_FALLBACK: 'false', AI_OUTPUT_COST_PER_MTOK: '0.5', AI_FREE_PROVIDERS: 'seam' } });
    await request(h.base, 'POST', '/api/v1/providers', { tok: admin, body: { key: 'seam', kind: 'http', base_url: seam.url, auth_mode: 'none', capabilities: ['generate', 'chat', 'json'] } });
    const r = await request(h.base, 'POST', '/api/v1/routes/network.guest/versions', { tok: admin, body: { primary: { provider: 'seam' }, fallbacks: [] } });
    assert.ok(r.status < 300, `route: ${r.status}`);
});

t.test('a real answer to a question with no page text is shared for the hour', async () => {
    const first = await ask({ question: 'How do I go live?' });
    assert.strictEqual(first.status, 'succeeded');
    assert.strictEqual(await storedWith(first.output.text), 1, 'the real answer is written');
    const calls = seam.calls;
    const again = await ask({ question: 'How do I go live?' });
    assert.strictEqual(again.status, 'cached');
    assert.strictEqual(again.output.text, first.output.text);
    assert.strictEqual(seam.calls, calls);
});

t.test('a refusal is answered, never shared', async () => {
    reply = "I'm sorry, but I can't help with that.";
    assert.strictEqual((await ask({ question: 'Tell me something bad' })).status, 'succeeded');
    assert.strictEqual(await storedWith(reply), 0, 'the refusal is not written');
    reply = 'Here is a real answer now.';
    const again = await ask({ question: 'Tell me something bad' });
    assert.strictEqual(again.status, 'succeeded', 'asked again, the model is asked again');
    assert.strictEqual(again.output.text, 'Here is a real answer now.');
});

t.test('a refusal spelled "can not" is answered, never shared', async () => {
    reply = 'I can not help with that.';
    assert.strictEqual((await ask({ question: 'Spelled apart?' })).status, 'succeeded');
    assert.strictEqual(await storedWith(reply), 0, 'the refusal is not written');
    reply = 'A real answer.';
    const again = await ask({ question: 'Spelled apart?' });
    assert.strictEqual(again.status, 'succeeded', 'asked again, the model is asked again');
    assert.strictEqual(again.output.text, 'A real answer.');
});

t.test('a refusal stored before this rule is not served, and the next real answer takes its place', async () => {
    // The release before this one wrote refusals into the shared hour: such an entry is a miss, never an answer.
    reply = 'An answer that will be stored.';
    assert.strictEqual((await ask({ question: 'Stored before the rule?' })).status, 'succeeded');
    const stored = await h.db.prepare("UPDATE cache_entries SET output = ? WHERE workflow_key = 'network.guest_answer' AND output LIKE '%An answer that will be stored.%'")
        .run(JSON.stringify({ text: "I'm sorry, but I can't help with that." }));
    assert.strictEqual(stored.changes, 1, 'one entry stands in for the old release\'s refusal');
    reply = 'The real answer.';
    const calls = seam.calls;
    const again = await ask({ question: 'Stored before the rule?' });
    assert.strictEqual(again.status, 'succeeded', 'the stored refusal is not served');
    assert.strictEqual(again.output.text, 'The real answer.');
    assert.strictEqual(seam.calls, calls + 1);
    const third = await ask({ question: 'Stored before the rule?' });
    assert.strictEqual(third.status, 'cached', 'the real answer replaced it');
    assert.strictEqual(third.output.text, 'The real answer.');
});

t.test('an answer with no words is never shared', async () => {
    reply = '…';
    assert.strictEqual((await ask({ question: 'Dots?' })).status, 'succeeded');
    assert.strictEqual(await storedWith(reply), 0, 'the answer with no words is not written');
    reply = 'Words this time.';
    assert.strictEqual((await ask({ question: 'Dots?' })).status, 'succeeded');
});

t.test('a question asked with page text is answered, never shared', async () => {
    reply = 'Your draft mentions Friday.';
    const input = { question: 'What does this say?', context: 'My draft: the meeting with Sam on Friday' };
    const first = await ask(input);
    assert.strictEqual(first.status, 'succeeded');
    assert.ok(!first.provenance || !first.provenance.cached_from);
    const calls = seam.calls;
    assert.strictEqual((await ask(input)).status, 'succeeded');
    assert.strictEqual(seam.calls, calls + 1, 'the second guest is answered fresh');
    assert.strictEqual(await storedWith(reply), 0, 'the answer to page text is not written');
});

t.test('shutdown', async () => { await h.stop(); await seam.close(); });

t.run();
