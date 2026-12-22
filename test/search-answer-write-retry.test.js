'use strict';
// Standard Search reads its sources, then the write fails (config-agent 12-05: the rewrite and the write failed, and
// the person got a list and no answer, with nothing saying why). Now a failed write is tried once more without the
// preferred model, inside the same hold, and carries the same read sources; when there is still no answer, no_answer
// names the step that failed. A floor refusal is not tried again.
const assert = require('node:assert/strict');
const { createSearch } = require('../server/search');
const { createLlm } = require('../server/deep-dive/llm');
const { AiError } = require('../server/util');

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
            writes.push({ prefer: req.prefer || null, user: req.user, retry: req.retry, exclude: req.exclude || [] });
            return behaviour(writes.length, req);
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

    // One retry owner: the search. The write is asked with retry: false, so the model call never retries it on its own.
    assert.ok(writes.every((w) => w.retry === false), 'every answer write is asked with retry: false');
    ok('the search owns the retry: the model call is asked not to retry the write');

    // Whitespace is not an answer (review of d74b421f, point 3): it is never shown, never kept, and the next writer is
    // asked; when both are blank there is no answer and the search is not remembered.
    writes = [];
    behaviour = (n) => (n === 1
        ? { json: { answer: '   \n\t ' }, provider: 'fake', model: 'blank', cost_usd: 0.001 }
        : { json: { answer: '  The oldest lantern maker in Lisbon has worked since 1932 [1].  ', cited: [1] }, provider: 'fake', model: 'other', cost_usd: 0.001 });
    const blankThenOk = await ask();
    assert.equal(writes.length, 2, 'a blank write is tried once more');
    assert.deepEqual(writes[1].exclude, ['fake:blank'], 'not on the writer that answered blank');
    assert.equal(blankThenOk.answer.text, 'The oldest lantern maker in Lisbon has worked since 1932 [1].');
    assert.deepEqual(blankThenOk.receipt.steps.filter((x) => x.step === 'answer').map((x) => [x.status, x.reason || null]), [['error', 'output.empty'], ['ok', null]]);
    writes = [];
    behaviour = () => ({ json: { answer: ' ' }, provider: 'fake', model: `blank${writes.length}`, cost_usd: 0.001 });
    const cached = () => s.search('web', { q: 'blank lantern makers Lisbon', depth: 'standard', output: 'answer' });
    const blank = await cached();
    assert.equal(blank.answer, null, 'a blank answer is no answer');
    assert.deepEqual([blank.no_answer.step, blank.no_answer.reason], ['answer', 'output.empty']);
    assert.equal(writes.length, 2);
    await cached();
    assert.equal(writes.length, 4, 'a blank answer is never remembered: the same search writes again');
    ok('a whitespace answer is not a success, is tried on another writer, and is never remembered');

    // A distinct writer or none (point 2): the second write excludes every offer that already wrote, and when the pool
    // has no other eligible one, the receipt reports none and no_answer gives the first write's failure.
    writes = [];
    behaviour = (n, req) => {
        if (n === 1) throw Object.assign(fail('output.invalid'), { cost_usd: 0.002, offers: ['deepseek:deepseek-flash'] });
        assert.deepEqual(req.exclude, ['deepseek:deepseek-flash']);
        throw Object.assign(fail('provider.no_other_offer'), { cost_usd: 0, offers: [] });
    };
    const none = await ask();
    assert.equal(none.answer, null);
    assert.deepEqual(none.receipt.steps.filter((x) => x.step === 'answer').map((x) => [x.status, x.reason, x.attempt || 1]),
        [['error', 'output.invalid', 1], ['skipped', 'no_other_writer', 2]]);
    assert.deepEqual([none.no_answer.step, none.no_answer.reason], ['answer', 'output.invalid']);
    ok('with no other eligible writer, the second write is reported as none');

    // Every attempt is accounted for (point 1), through the real model call and a pool that charges each answer it
    // gives: an unusable answer from the preferred writer costs $0.004, another writer's good one $0.004. The review's
    // case: the call retried inside the search's retry, $0.012 was spent on a $0.010 hold and $0.004 was reported.
    const execs = [];
    const fakePool = { async execute(route, op, req, ctx) {
        const name = req.json && req.json.name;
        if (name !== 'search_answer') throw new AiError(503, 'provider.unavailable', 'no provider');
        const excluded = (ctx.excludeOffers || []).includes('deepseek:deepseek-flash');
        execs.push({ cost: 0.004, exclude: ctx.excludeOffers || [], avoid: ctx.avoidOffers || [] });
        return excluded
            ? { provider: 'other', model: 'writer', result: { text: JSON.stringify({ answer: 'The oldest has worked since 1932 [1].', cited: [1] }) }, usage: { input: 10, output: 10 }, cost: 0.004 }
            : { provider: 'deepseek', model: 'deepseek-flash', result: { text: 'Sure! Here it is.' }, usage: { input: 10, output: 10 }, cost: 0.004 };
    } };
    const registry = { async resolveRoute(key) { return { key, version: 1, timeout_ms: 1000 }; } };
    const real = createSearch({ env, fetchImpl, llm: createLlm({ registry, pool: fakePool }), log: { warn() {}, log() {}, error() {} } });
    const paid = await real.search('web', { q: 'lantern makers Lisbon', depth: 'standard', output: 'answer', cache: false });
    const spent = execs.reduce((n, x) => n + x.cost, 0);
    const answerSteps = paid.receipt.steps.filter((x) => x.step === 'answer');
    const reported = answerSteps.reduce((n, x) => n + (Number(x.cost_usd) || 0), 0);
    assert.ok(paid.answer && /1932/.test(paid.answer.text), JSON.stringify(paid.receipt.steps));
    assert.equal(execs.length, 2, 'two writes in all: the model call does not retry inside the search\'s retry');
    assert.deepEqual(execs[1].exclude, ['deepseek:deepseek-flash'], 'the second write never goes to the first writer');
    assert.ok(Math.abs(reported - spent) < 1e-9, `every write's spend is reported: ${reported} of ${spent}`);
    assert.ok(spent <= 0.010 + 1e-9, `the writes stay inside the $0.010 answer hold: ${spent}`);
    assert.ok(paid.receipt.cost_usd + 1e-9 >= spent, 'the search\'s charge includes every write');
    assert.deepEqual(answerSteps.map((x) => [x.status, x.cost_usd]), [['error', 0.004], ['ok', 0.004]]);
    ok('every write is charged and reported, and together they stay inside the answer hold');

    // A results search is unchanged: no no_answer field at all.
    const plain = await s.search('web', { q: 'lantern makers Lisbon', depth: 'fast', cache: false });
    assert.ok(!('no_answer' in plain) && !('answer' in plain));
    ok('a results search has neither answer nor no_answer');
    console.log('search-answer-write-retry: all passed');
})().catch((e) => { console.error(e); process.exit(1); });
