'use strict';
// A search's model steps (the answer, the query rewrites) say who asked (12-08). Without it the pool took every search
// for an outside caller, so with the model catalog on, OpenVibe's own services and a person on Exchange's own search
// page (their forwarded site session) lost every UNVERIFIED offer, the same as an Exchange key reselling them. An
// outside caller still says nothing more, and the resale gate keeps judging it.
//
//   node test/search-says-who-asked.test.js
const assert = require('node:assert/strict');
const { createSearch } = require('../server/search');

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const ok = (name) => console.log(`  ✓ ${name}`);

(async () => {
    const fetchImpl = async (url) => {
        const host = new URL(url).hostname;
        if (host === 'api.search.brave.com') return json({ web: { results: [
            { title: 'K-class blimp', url: 'https://example.org/k-class', description: 'The K-14 had a maximum speed of 68 knots.' },
        ] } });
        if (host === 'api.deepseek.com') return json({ results: [
            { title: 'Airships of the US Navy', url: 'https://example.net/airships', snippet: 'K-class airships reached 68 knots.' },
        ] });
        return json({}, 503);
    };
    const asked = [];
    const llm = { call: async (req) => {
        asked.push(req);
        if (req.schemaName === 'search_answer') return { json: { answer: 'The K-14 reached 68 knots [1][2].', cited: [1, 2] }, model: 'fake/writer', cost_usd: 0.001 };
        if (req.schemaName === 'search_variants') return { json: { queries: [] }, model: 'fake/small', cost_usd: 0.0001 };
        throw new Error('unexpected step ' + req.schemaName);
    } };
    const s = createSearch({ env: { SEARCH_BRAVE_KEY: 'k', SEARCH_DEEPSEEK_KEY: 'k' }, fetchImpl, llm, log: { warn() {}, log() {}, error() {} } });
    // Each case asks something new: identical searches are answered from memory, without a model step.
    const answerCtx = async (q, context) => {
        asked.length = 0;
        const out = await s.search('web', { q, depth: 'fast', output: 'answer', engines: ['brave', 'deepseek'] }, context);
        assert.ok(out.answer && /68 knots/.test(out.answer.text), `an answer is written (${JSON.stringify(out.receipt.steps)})`);
        const step = asked.find((r) => r.schemaName === 'search_answer');
        assert.ok(step, 'the answer step ran');
        return step.ctx || {};
    };

    const service = await answerCtx('top speed of the K-14 blimp', { caller: { requesterType: 'service', siteSession: false } });
    assert.equal(service.requesterType, 'service');
    assert.equal(service.siteSession, undefined);
    ok('OpenVibe\'s own service: the answer step says so (integrated use)');

    const site = await answerCtx('how fast was the K-14 airship', { caller: { requesterType: 'user', siteSession: true } });
    assert.equal(site.requesterType, 'user');
    assert.equal(site.siteSession, true);
    ok('a person on Exchange\'s own search page: their site session rides along');

    const outside = await answerCtx('K-14 blimp maximum speed knots', {});
    assert.equal(outside.requesterType, undefined, 'an outside caller adds nothing: the gate judges it as before');
    assert.equal(outside.siteSession, undefined);
    ok('an outside caller (an Exchange key\'s search) says nothing more');

    console.log('search-says-who-asked: all passed');
})().catch((err) => { console.error(err); process.exit(1); });
