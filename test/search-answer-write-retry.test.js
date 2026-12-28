'use strict';
// Standard Search reads its sources, then the write fails (config-agent 12-05: the rewrite and the write failed, and
// the person got a list and no answer, with nothing saying why). Now a failed write is tried once more without the
// preferred model, inside the same hold, and carries the same read sources; when there is still no answer, no_answer
// names the step that failed. A floor refusal is not tried again.
const assert = require('node:assert/strict');
const { createSearch } = require('../server/search');
const { createLlm } = require('../server/deep-dive/llm');
const { AiError } = require('../server/util');
const { createProviderPool } = require('../server/providers');
const { load } = require('../server/config');
const { LATE } = require('../server/search/late-read');
const { createPublicTarget } = require('../server/search/transport');

// The page reader's address check runs as in production, over this file's own name lookup: the test machines' sandbox
// has no network and no DNS, and a real lookup of example.org failed there, so no page was read and the second write
// had nothing to read from.
const looked = [];
const targetGuard = createPublicTarget({ lookup: (host, opts, cb) => { looked.push(host); cb(null, [{ address: '93.184.215.14', family: 4 }]); } });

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
            writes.push({ prefer: req.prefer || null, user: req.user, retry: req.retry, exclude: req.exclude || [], maxCostUsd: req.maxCostUsd });
            return behaviour(writes.length, req);
        }
        throw new Error('unexpected step ' + req.schemaName);
    } };
    const env = { SEARCH_BRAVE_KEY: 'k', SEARCH_DEEPSEEK_KEY: 'k', SEARCH_SERPER_KEY: 'k', SEARCH_JINA_KEY: 'k' };
    const s = createSearch({ targetGuard, env, fetchImpl, llm, log: { warn() {}, log() {}, error() {} } });
    const ask = () => s.search('web', { q: 'lantern makers Lisbon', depth: 'standard', output: 'answer', cache: false });

    // The rewrite fails, the preferred writer answers a shape nobody can use, the router's own pick writes the answer.
    behaviour = (n) => {
        if (n === 1) throw Object.assign(fail('output.invalid'), { cost_usd: 0 });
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
    assert.ok(looked.includes('example.org'), 'the address check asked this file\'s lookup, not the machine\'s');
    const tries = saved.receipt.steps.filter((x) => x.step === 'answer');
    assert.deepEqual(tries.map((x) => [x.status, x.attempt || 1]), [['error', 1], ['ok', 2]]);
    assert.equal(saved.receipt.steps.find((x) => x.step === 'variants').status, 'error', 'the failed rewrite is on the receipt');
    assert.ok(saved.receipt.cost_usd <= saved.receipt.hold_usd, 'the second write stays inside the hold');
    ok('a failed write is tried once more on another model, from the same read sources, inside the hold');

    // Both writes fail: no answer, the results are still there, and no_answer names the step and the reason.
    writes = [];
    behaviour = () => { throw Object.assign(fail('provider.unavailable'), { cost_usd: 0 }); };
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
    const real = createSearch({ targetGuard, env, fetchImpl, llm: createLlm({ registry, pool: fakePool }), log: { warn() {}, log() {}, error() {} } });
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

    // budget-nested-failure-stop (review of fb363d7c, point 1): each write is given what is left of the hold before it
    // starts, and spend that is not known stops the retry and stays held.
    writes = [];
    behaviour = (n) => {
        if (n === 1) throw Object.assign(fail('output.invalid'), { cost_usd: 0.004, offers: ['pa:pa-model'] });
        return { json: { answer: 'The oldest has worked since 1932 [1].', cited: [1] }, provider: 'pb', model: 'pb-model', offers: ['pb:pb-model'], cost_usd: 0.005 };
    };
    await ask();
    assert.deepEqual(writes.map((w) => w.maxCostUsd), [0.01, 0.006], 'each write is capped by what is left of the $0.010 hold');
    writes = [];
    behaviour = () => { throw fail('provider.unavailable'); };   // an error that does not say what it spent
    const unknown = await ask();
    assert.equal(writes.length, 1, 'a write of unknown spend is not written again');
    const unknownStep = unknown.receipt.steps.find((x) => x.step === 'answer');
    // Main's rule for a model step nobody can say the cost of (late-read.js costOfFailure): its limit is booked, unresolved.
    assert.deepEqual([unknownStep.status, unknownStep.cost_usd, unknownStep.unresolved, unknownStep.unresolved_usd], ['error', 0.01, true, 0.01]);
    assert.ok(unknown.receipt.cost_usd <= unknown.receipt.hold_usd + 1e-9, 'the booked limit stays inside the hold');
    ok('budget-nested-failure-stop: each write gets the remaining ceiling; unknown spend is booked at its limit and not retried');

    {
        // The real model call and the real provider pool, on two metered offers at $0.1/$10 per 1M tokens. The first
        // writer is billed 400 output tokens ($0.004) and answers nothing; the second would write 700 ($0.007). Before:
        // the pool fell over to the second inside the first write (a retry inside the search's retry), $0.011 was spent
        // on the $0.010 hold and $0.007 was reported. Now: one provider call per write, the $0.004 is charged, and the
        // second write gets only what is left.
        const seen = [];
        let mode = 'nested';
        const ctl = { current: null };
        const offers = new Map();
        const epoch = '2026-12-22T10:00:00.000Z';
        for (const key of ['pa', 'pb']) {
            offers.set(key, { key, status: 'active', kind: 'http', auth_mode: 'none', capabilities: ['chat', 'json'], default_model: `${key}-model`,
                billing_profile: 'metered', timeout_ms: 8000, base_url: `https://provider.fixture.invalid/${key}`, updated_at: epoch, metadata: {} });
        }
        const route = { key: 'default.json', version: 1, timeout_ms: 8000, primary: { provider: 'pa', model: 'pa-model' }, fallbacks: [{ provider: 'pb', model: 'pb-model' }] };
        const registry = {
            async getProvider(key) { return offers.get(key); },
            async getModel(provider, model) { return { provider_key: provider, model_key: model, status: 'active', type: 'chat', metadata: {}, cost: { in_per_mtok: 0.1, out_per_mtok: 10 } }; },
            async listProviders() { return [...offers.values()]; },
            async getRoute() { return null; },
            async resolveRoute() { return route; },
            async audit() {},
        };
        const penv = { NODE_ENV: 'test', AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0', AI_PROVIDER_RETRY_DELAY_MS: '0' };
        const answer = (body, usage) => new Response(JSON.stringify({ text: JSON.stringify({ answer: 'The oldest has worked since 1932 [1].', cited: [1] }), model: body.model, usage }), { status: 200 });
        const pool = createProviderPool({
            db: { prepare() { return { async get() { return undefined; }, async all() { return []; }, async run() { return { changes: 1 }; } }; } },
            registry, env: penv, config: load(penv), clock: { now: () => Date.parse(epoch) }, log: { warn() {}, error() {} },
            async fetchImpl(url, init) {
                const who = new URL(url).pathname.slice(1);
                const body = JSON.parse(init.body);
                if (!body.json || body.json.name !== 'search_answer') return new Response(JSON.stringify({ error: 'no' }), { status: 503 });
                seen.push({ who, max: body.max_tokens });
                if (mode === 'nested') {
                    // Billed and empty, then a writer that would spend $0.007 and is held to its max_tokens.
                    if (who === 'pa') return new Response(JSON.stringify({ text: '', model: body.model, usage: { input: 100, output: 400 } }), { status: 200 });
                    return answer(body, { input: 100, output: Math.min(700, body.max_tokens) });
                }
                // The search is stopped while the write runs: the provider either stops (no receipt) or answers late.
                ctl.current.abort('stopped');
                await new Promise((r) => (init.signal.aborted ? r() : init.signal.addEventListener('abort', r, { once: true })));
                if (mode === 'late') return answer(body, { input: 100, output: 300 });
                throw Object.assign(new Error('aborted'), { name: 'AbortError' });
            },
        });
        const real = createSearch({ targetGuard, env, fetchImpl, llm: createLlm({ registry, pool }), log: { warn() {}, log() {}, error() {} } });
        const go = (signal) => real.search('web', { q: 'lantern makers Lisbon', depth: 'standard', output: 'answer', cache: false }, signal ? { signal } : {});
        const priced = (u) => (u.input * 0.1 + u.output * 10) / 1e6;

        const nested = await go();
        const steps = nested.receipt.steps.filter((x) => x.step === 'answer');
        assert.deepEqual(seen.map((x) => x.who), ['pa', 'pb'], 'one provider call per write: the pool does not fall over inside the first write');
        const spent = priced({ input: 100, output: 400 }) + priced({ input: 100, output: Math.min(700, seen[1].max) });
        assert.ok(seen[1].max < 700, `the second write is cut to what is left of the hold: max_tokens ${seen[1].max}`);
        assert.ok(spent <= 0.010 + 1e-9, `every write together stays inside the $0.010 hold: ${spent}`);
        const reported = steps.reduce((n, x) => n + (Number(x.cost_usd) || 0), 0);
        assert.ok(Math.abs(reported - spent) < 2e-6, `the billed empty answer is charged too: ${reported} of ${spent}`);
        assert.deepEqual(steps.map((x) => [x.status, x.attempt || 1]), [['error', 1], ['ok', 2]]);
        assert.ok(nested.answer && /1932/.test(nested.answer.text));

        // Stopped mid-write, the provider stops with no receipt. Main's rule for a step the search stops waiting for
        // (late-read.js): its limit is booked, unresolved, and nothing more is written.
        seen.length = 0; mode = 'stop'; ctl.current = new AbortController();
        const stopped = await go(ctl.current.signal);
        assert.equal(seen.length, 1, 'no second write after a stop');
        const stopStep = stopped.receipt.steps.find((x) => x.step === 'answer');
        assert.deepEqual([stopStep.status, stopStep.reason, stopStep.unresolved], ['error', 'stopped', true], JSON.stringify(stopStep));
        if (stopped[LATE]) await stopped[LATE];
        assert.equal(stopStep.unresolved, true, `a write that ended with no count stays unresolved: ${JSON.stringify(stopStep)}`);
        assert.ok(stopped.receipt.cost_usd <= stopped.receipt.hold_usd + 1e-9, 'the booked write stays inside the hold');

        // Stopped mid-write, the provider answers anyway: once it has ended, the write is charged what it cost.
        seen.length = 0; mode = 'late'; ctl.current = new AbortController();
        const late = await go(ctl.current.signal);
        const lateStep = late.receipt.steps.find((x) => x.step === 'answer');
        assert.equal(seen.length, 1);
        if (late[LATE]) await late[LATE];
        assert.ok(lateStep && Math.abs(lateStep.cost_usd - priced({ input: 100, output: 300 })) < 2e-6, `the late receipt is charged: ${JSON.stringify(lateStep)}`);
        assert.ok(late.receipt.cost_usd + 1e-9 >= priced({ input: 100, output: 300 }), 'the search\'s charge includes the late write');
        ok('budget-nested-failure-stop: one call per write within the remaining hold; a stopped write is booked at its limit, then charged what it cost');
    }

    {
        // Accounting, checked on its own (review of 5a6f74cd): the real search, model call and provider pool, on two
        // metered offers. Two ways a model step was charged more than it held:
        //  - the cap of a write was worked out on the offer's own card ($1 per 1M output tokens), but the write was
        //    priced on the name the provider answered with ('pa-model-2026-12-01', a dated name with no card, so the
        //    flat $15): 800 tokens at $0.0123 on the $0.010 answer hold;
        //  - the rewrite step (held $0.003) was asked twice by the model call (an unusable answer, then again), with no
        //    cap, and both were charged: $0.008, so a search on max_cost_usd 0.010 was charged $0.014.
        const epoch = '2026-12-22T10:00:00.000Z';
        const offers = new Map();
        for (const key of ['pa', 'pb']) {
            offers.set(key, { key, status: 'active', kind: 'http', auth_mode: 'none', capabilities: ['chat', 'json'], default_model: `${key}-model`,
                billing_profile: 'metered', timeout_ms: 8000, base_url: `https://provider.fixture.invalid/${key}`, updated_at: epoch, metadata: {} });
        }
        const route = { key: 'default.json', version: 1, timeout_ms: 8000, primary: { provider: 'pa', model: 'pa-model' }, fallbacks: [{ provider: 'pb', model: 'pb-model' }] };
        let outPerMtok = 1;
        const registry = {
            async getProvider(key) { return offers.get(key); },
            // Only the router's own names have a card; a dated name a provider answers with has none (the flat rate).
            async getModel(provider, model) { return /-model$/.test(model) ? { provider_key: provider, model_key: model, status: 'active', type: 'chat', metadata: {}, cost: { in_per_mtok: 0.1, out_per_mtok: outPerMtok } } : null; },
            async listProviders() { return [...offers.values()]; },
            async getRoute() { return null; },
            async resolveRoute() { return route; },
            async audit() {},
        };
        const penv = { NODE_ENV: 'test', AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0', AI_PROVIDER_RETRY_DELAY_MS: '0' };
        const seen = [];
        let rewrite = 503;
        const pool = createProviderPool({
            db: { prepare() { return { async get() { return undefined; }, async all() { return []; }, async run() { return { changes: 1 }; } }; } },
            registry, env: penv, config: load(penv), clock: { now: () => Date.parse(epoch) }, log: { warn() {}, error() {} },
            async fetchImpl(url, init) {
                const body = JSON.parse(init.body);
                const name = body.json && body.json.name;
                seen.push({ name, max: body.max_tokens });
                // Every answer spends all the output it may, and comes back under a dated name.
                if (name === 'search_answer') return new Response(JSON.stringify({ text: JSON.stringify({ answer: 'The oldest has worked since 1932 [1].', cited: [1] }), model: `${body.model}-2026-12-01`, usage: { input: 100, output: body.max_tokens } }), { status: 200 });
                if (name === 'search_variants' && rewrite === 'unusable') return new Response(JSON.stringify({ text: 'not the JSON asked for', model: body.model, usage: { input: 100, output: body.max_tokens } }), { status: 200 });
                return new Response(JSON.stringify({ error: 'no' }), { status: 503 });
            },
        });
        const real = createSearch({ targetGuard, env, fetchImpl, llm: createLlm({ registry, pool }), log: { warn() {}, log() {}, error() {} } });
        const go = (extra = {}) => real.search('web', { q: 'lantern makers Lisbon', depth: 'standard', output: 'answer', cache: false, ...extra });

        const dated = await go();
        const write = dated.receipt.steps.find((x) => x.step === 'answer');
        const max = seen.find((x) => x.name === 'search_answer').max;
        assert.equal(write.status, 'ok');
        assert.ok(write.cost_usd <= 0.010 + 1e-9, `the write stays inside its $0.010 hold: ${JSON.stringify(write)}`);
        assert.ok(Math.abs(write.cost_usd - (100 * 0.1 + max * 1) / 1e6) < 2e-6, `priced on the card its cap was cut on: ${JSON.stringify(write)}`);

        seen.length = 0; rewrite = 'unusable'; outPerMtok = 10;
        const capped = await go({ max_cost_usd: 0.010 });
        const rewriteStep = capped.receipt.steps.find((x) => x.step === 'variants');
        assert.ok(seen.filter((x) => x.name === 'search_variants').length >= 1);
        assert.ok(rewriteStep.cost_usd <= 0.003 + 1e-9, `the rewrite step is charged at most what it held: ${JSON.stringify(rewriteStep)}`);
        assert.ok(capped.receipt.cost_usd <= capped.receipt.hold_usd + 1e-9, `the search is charged at most its hold: ${capped.receipt.cost_usd} of ${capped.receipt.hold_usd}`);
        ok('accounting: a write is priced on the card its cap was cut on, and no model step is charged more than it held');
    }

    {
        // Long inputs under a step's ceiling (review of a8886934): the ceiling priced every request byte as an input
        // token, four times what an English page is billed, so a Standard Search with summary: true (ten pages read)
        // and /v1/contents on ten pages got budget.ceiling before any model was asked, where main wrote the summaries
        // well inside the step's hold. The input is now estimated as a Balance hold estimates it, and an input billed
        // above that estimate is not passed on: the step is still never charged more than it held.
        const epoch = '2026-12-22T10:00:00.000Z';
        const word = 'Lantern makers of Lisbon open their workshops to visitors this winter. ';
        const pageText = word.repeat(36);
        const quarters = ['Alfama', 'Baixa', 'Chiado', 'Belem', 'Graca', 'Estrela', 'Lapa', 'Campo', 'Areeiro', 'Alvalade'];
        const rows = quarters.map((q, i) => ({ title: `Lantern makers ${i}`, url: `https://site${i}.example.org/p${i}`, description: `Lantern makers in Lisbon, a workshop in the ${q} quarter` }));
        const web = async (url) => {
            const u = new URL(url);
            if (u.hostname === 'api.search.brave.com') return json({ web: { results: rows } });
            if (/example\.org$/.test(u.hostname)) return new Response(`<html><head><title>Lantern ${u.hostname}</title></head><body><p>${pageText}</p><p>${u.hostname}</p></body></html>`, { status: 200, headers: { 'content-type': 'text/html' } });
            return json({}, 503);
        };
        const offers = new Map([['ds', { key: 'ds', status: 'active', kind: 'http', auth_mode: 'none', capabilities: ['chat', 'json'], default_model: 'ds-flash',
            billing_profile: 'metered', timeout_ms: 8000, base_url: 'https://provider.fixture.invalid/ds', updated_at: epoch, metadata: {} }]]);
        const route = { key: 'default.json', version: 1, timeout_ms: 8000, primary: { provider: 'ds', model: 'ds-flash' }, fallbacks: [] };
        // deepseek-flash's peak card and reasoning room (server/workflows/seed.js).
        const registry = {
            async getProvider(key) { return offers.get(key); },
            async getModel(provider, model) { return { provider_key: provider, model_key: model, status: 'active', type: 'chat', metadata: { reasoning_reserve_tokens: 4096 }, cost: { in_per_mtok: 0.30, out_per_mtok: 1.20 } }; },
            async listProviders() { return [...offers.values()]; },
            async getRoute() { return null; },
            async resolveRoute() { return route; },
            async audit() {},
        };
        const penv = { NODE_ENV: 'test', AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0', AI_PROVIDER_RETRY_DELAY_MS: '0' };
        let perToken = 4;   // characters billed as one input token: 4 for English, 1 for the worst case
        const asked = [];
        const pool = createProviderPool({
            db: { prepare() { return { async get() { return undefined; }, async all() { return []; }, async run() { return { changes: 1 }; } }; } },
            registry, env: penv, config: load(penv), clock: { now: () => Date.parse(epoch) }, log: { warn() {}, error() {} },
            async fetchImpl(url, init) {
                const body = JSON.parse(init.body);
                const name = body.json && body.json.name;
                asked.push(name);
                const usage = { input: Math.ceil(Buffer.byteLength(init.body) / perToken), output: Math.min(body.max_tokens, 1200) };
                const n = (JSON.stringify(body.messages).match(/\[\d+\] Lantern/g) || []).length;
                if (name === 'search_summaries' || name === 'contents_summaries')
                    return new Response(JSON.stringify({ text: JSON.stringify({ items: Array.from({ length: n }, (_, i) => ({ n: i + 1, summary: 'Workshops open this winter.' })) }), model: body.model, usage }), { status: 200 });
                return new Response(JSON.stringify({ error: 'no' }), { status: 503 });
            },
        });
        const long = createSearch({ targetGuard, env: { SEARCH_BRAVE_KEY: 'k' }, fetchImpl: web, llm: createLlm({ registry, pool }), log: { warn() {}, log() {}, error() {} } });
        const go = () => long.search('web', { q: 'lantern makers Lisbon', depth: 'standard', summary: true, cache: false });

        // Main's spend cap (providers/spend-cap.js, 12-21) counts a text as at most one token a byte and guesses nothing
        // low: ten read pages cannot fit the summaries step's $0.006 at that bound, so the step is refused before any
        // model is asked and nothing is charged for it, whatever the pages are later billed at.
        const read = await go();
        const sum = read.receipt.steps.find((x) => x.step === 'summaries');
        assert.equal((read.receipt.reads || []).filter((x) => x.status === 'ok').length, 10, 'ten pages read for the summaries');
        assert.deepEqual([sum.status, sum.reason, sum.cost_usd || 0], ['error', 'ai.over_budget', 0], JSON.stringify(sum));
        assert.equal(asked.filter((x) => x === 'search_summaries').length, 0, 'no model is asked for a step its limit cannot cover');
        assert.ok(read.receipt.cost_usd <= read.receipt.hold_usd + 1e-9, `the search is charged at most its hold: ${read.receipt.cost_usd} of ${read.receipt.hold_usd}`);

        // /v1/contents gives its summaries what is left of the whole request (main's rule): charged inside its hold.
        const pages = await long.contents({ urls: rows.map((r) => r.url), summary: true });
        const contentsStep = pages.receipt.steps.find((x) => x.step === 'summaries');
        assert.ok(contentsStep, 'the contents summaries step is on the receipt');
        assert.ok(pages.receipt.cost_usd <= pages.receipt.hold_usd + 1e-9 && (contentsStep.cost_usd || 0) <= pages.receipt.hold_usd + 1e-9, `inside the contents hold: ${JSON.stringify(contentsStep)} of ${pages.receipt.hold_usd}`);

        // Every byte billed as a token: still nothing above the hold.
        perToken = 1; asked.length = 0;
        const dense = await go();
        const denseStep = dense.receipt.steps.find((x) => x.step === 'summaries');
        assert.ok((denseStep.cost_usd || 0) <= 0.006 + 1e-9, `the step is never charged above its hold: ${JSON.stringify(denseStep)}`);
        assert.ok(dense.receipt.cost_usd <= dense.receipt.hold_usd + 1e-9, `the search is charged at most its hold: ${dense.receipt.cost_usd} of ${dense.receipt.hold_usd}`);
        ok('long inputs: a step its hard limit cannot cover is refused before any model is asked, and nothing is charged above a hold');
    }

    {
        // Fitted to main's carried spend (#964): a blank answer the provider billed rides along on the answer of the
        // next offer. Under a hard limit (a spend cap) it is priced on the offer's own card, the one its limit was cut
        // on, like every other attempt there. Before the fit, 'pa-model-2026-12-01' (a dated name with no card) was
        // priced at the flat $3/$15: $0.0063 carried for an attempt the cap had let in at $0.00041.
        const { createSpendCap } = require('../server/providers/spend-cap');
        const epoch = '2026-12-22T10:00:00.000Z';
        const offers = new Map();
        for (const key of ['pa', 'pb']) {
            offers.set(key, { key, status: 'active', kind: 'http', auth_mode: 'none', capabilities: ['chat', 'json'], default_model: `${key}-model`,
                billing_profile: 'metered', timeout_ms: 8000, base_url: `https://provider.fixture.invalid/${key}`, updated_at: epoch, metadata: {} });
        }
        const route = { key: 'default.json', version: 1, timeout_ms: 8000, primary: { provider: 'pa', model: 'pa-model' }, fallbacks: [{ provider: 'pb', model: 'pb-model' }] };
        const registry = {
            async getProvider(key) { return offers.get(key); },
            async getModel(provider, model) { return /-model$/.test(model) ? { provider_key: provider, model_key: model, status: 'active', type: 'chat', metadata: {}, cost: { in_per_mtok: 0.1, out_per_mtok: 1 } } : null; },
            async listProviders() { return [...offers.values()]; },
            async getRoute() { return null; },
            async resolveRoute() { return route; },
            async audit() {},
        };
        const penv = { NODE_ENV: 'test', AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0', AI_PROVIDER_RETRY_DELAY_MS: '0' };
        const rows = [];
        const pool = createProviderPool({
            db: { prepare() { return { async get() { return undefined; }, async all() { return []; }, async run() { return { changes: 1 }; } }; } },
            registry, env: penv, config: load(penv), clock: { now: () => Date.parse(epoch) }, log: { warn() {}, error() {} },
            async fetchImpl(url, init) {
                const who = new URL(url).pathname.slice(1);
                const body = JSON.parse(init.body);
                if (who === 'pa') return new Response(JSON.stringify({ text: '', model: `${body.model}-2026-12-01`, usage: { input: 100, output: 400 } }), { status: 200 });
                return new Response(JSON.stringify({ text: '{"a":1}', model: body.model, usage: { input: 100, output: 300 } }), { status: 200 });
            },
        });
        const priced = (u) => (u.input * 0.1 + u.output * 1) / 1e6;
        const ask = (ctx) => pool.execute(route, 'chat', { messages: [{ role: 'user', content: 'fictional request' }], maxTokens: 800 }, { logRequest: (r) => rows.push(r), ...ctx });

        const capped = await ask({ onRoute: createSpendCap(0.010).onRoute });
        assert.equal(capped.provider, 'pb', 'the blank answer is a failed attempt; the next offer answers');
        const blank = priced({ input: 100, output: 400 });
        assert.ok(Math.abs(capped.cost - (priced({ input: 100, output: 300 }) + blank)) < 2e-9, `the carried blank answer is priced on the offer's card under a hard limit: ${capped.cost}`);
        const row = rows.find((r) => r.status === 'error' && r.model_key === 'pa-model-2026-12-01');
        assert.ok(row && Math.abs(row.cost_usd - blank) < 2e-9, `its row names the model that answered, at the card's price: ${JSON.stringify(row)}`);

        // Without a hard limit main's rule is unchanged: the model that ran it prices it (here the flat rate).
        rows.length = 0;
        const open = await ask({});
        assert.ok(open.cost > capped.cost + 0.005, `without a limit the answered name prices it, as on main: ${open.cost}`);
        ok('carried spend: a billed blank answer under a hard limit is priced on the card its limit was cut on');
    }

    // A results search is unchanged: no no_answer field at all.
    const plain = await s.search('web', { q: 'lantern makers Lisbon', depth: 'fast', cache: false });
    assert.ok(!('no_answer' in plain) && !('answer' in plain));
    ok('a results search has neither answer nor no_answer');
    console.log('search-answer-write-retry: all passed');
})().catch((e) => { console.error(e); process.exit(1); });
