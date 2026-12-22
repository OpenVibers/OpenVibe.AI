'use strict';
// Standard Search reads its sources, then the write fails (config-agent 12-05: the rewrite and the write failed, and
// the person got a list and no answer, with nothing saying why). Now a failed write is tried once more without the
// preferred model, inside the same hold, and carries the same read sources; when there is still no answer, no_answer
// names the step that failed. A floor refusal is not tried again.
const assert = require('node:assert/strict');
const { createSearch } = require('../server/search');

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const ok = (name) => console.log(`  ✓ ${name}`);
const fail = (code) => Object.assign(new Error(code), { code });

(async () => {
    const fetchImpl = async (url) => {
        const host = new URL(url).hostname;
        if (host === 'api.search.brave.com') return json({ web: { results: [
            { title: 'Lantern makers in Lisbon', url: 'https://example.org/lisbon', description: 'Five lantern makers in Lisbon open their workshops to visitors this winter' },
        ] } });
        if (host === 'google.serper.dev') return json({ organic: [
            { title: 'Lantern makers in Lisbon', link: 'https://example.org/lisbon', snippet: 'Five lantern makers in Lisbon open their workshops to visitors this winter' },
        ] });
        if (host === 'api.deepseek.com') return json({ results: [
            { title: 'Lisbon crafts', url: 'https://example.net/crafts', snippet: 'Lantern makers of Lisbon' },
        ] });
        if (host === 'r.jina.ai') return json({ code: 200, data: { title: 'Lantern', url: 'https://example.org/lisbon', content: 'Lisbon\n\nFive lantern makers in Lisbon open their workshops to visitors this winter; the oldest has worked since 1932.', usage: { tokens: 2000 } } });
        return json({}, 503);
    };
    let writes = [];
    let behaviour = null;
    const llm = { call: async (req) => {
        if (req.schemaName === 'search_variants') throw fail('upstream_error');
        if (req.schemaName === 'search_answer') {
            writes.push({ prefer: req.prefer || null, user: req.user });
            return behaviour(writes.length);
        }
        throw new Error('unexpected step ' + req.schemaName);
    } };
    const env = { SEARCH_BRAVE_KEY: 'k', SEARCH_DEEPSEEK_KEY: 'k', SEARCH_SERPER_KEY: 'k', SEARCH_JINA_KEY: 'k' };
    const s = createSearch({ env, fetchImpl, llm, log: { warn() {}, log() {}, error() {} } });
    const ask = () => s.search('web', { q: 'lantern makers Lisbon', depth: 'standard', output: 'answer', cache: false });

    // The rewrite fails, the preferred writer answers a shape nobody can use, the router's own pick writes the answer.
    behaviour = (n) => {
        if (n === 1) throw fail('output.invalid');
        return { json: { answer: 'The oldest lantern maker in Lisbon has worked since 1932 [1].', cited: [1] }, model: 'fake/other', cost_usd: 0.001 };
    };
    const saved = await ask();
    assert.ok(saved.answer && /1932/.test(saved.answer.text), JSON.stringify(saved.receipt.steps));
    assert.equal(saved.answer.citations[0].url, 'https://example.org/lisbon');
    assert.ok(!('no_answer' in saved), 'an answered search has no no_answer');
    assert.equal(writes.length, 2);
    assert.equal(writes[0].prefer, 'deepseek/deepseek-flash');
    assert.equal(writes[1].prefer, null, 'the second write leaves the model to the router');
    assert.match(writes[1].user, /since 1932/, 'the second write reads the same page that was read');
    const tries = saved.receipt.steps.filter((x) => x.step === 'answer');
    assert.deepEqual(tries.map((x) => [x.status, x.attempt || 1]), [['error', 1], ['ok', 2]]);
    assert.equal(saved.receipt.steps.find((x) => x.step === 'variants').status, 'error', 'the failed rewrite is on the receipt');
    assert.ok(saved.receipt.cost_usd <= saved.receipt.hold_usd, 'the second write stays inside the hold');
    ok('a failed write is tried once more on another model, from the same read sources, inside the hold');

    // Both writes fail: no answer, the results are still there, and no_answer names the step and the reason.
    writes = [];
    behaviour = () => { throw fail('provider.unavailable'); };
    const lost = await ask();
    assert.equal(lost.answer, null);
    assert.ok(lost.results.length >= 1, 'the sources are still returned');
    assert.equal(writes.length, 2, 'tried twice, never more');
    assert.equal(lost.no_answer.step, 'answer');
    assert.equal(lost.no_answer.reason, 'provider.unavailable');
    assert.ok(lost.no_answer.sources >= 1, 'it says how many sources were ready');
    ok('when both writes fail, no_answer says the write failed and why');

    // The floor refused the write: a second try would be refused too, so there is none.
    writes = [];
    behaviour = () => { throw fail('policy.floor_refused'); };
    const refused = await ask();
    assert.equal(writes.length, 1, 'a refusal is not tried again');
    assert.deepEqual([refused.no_answer.step, refused.no_answer.reason], ['answer', 'policy.floor_refused']);
    ok('a floor refusal is not tried again, and no_answer says so');

    // A results search is unchanged: no no_answer field at all.
    const plain = await s.search('web', { q: 'lantern makers Lisbon', depth: 'fast', cache: false });
    assert.ok(!('no_answer' in plain) && !('answer' in plain));
    ok('a results search has neither answer nor no_answer');
    console.log('search-answer-write-retry: all passed');
})().catch((e) => { console.error(e); process.exit(1); });
