'use strict';
// Exa-compatible search (12-04, the owner: "Even implement [Exa]"): code written for Exa's API works with Exchange by
// changing the base URL. The requests here are the ones exa-js 2.30.0 sends (x-api-key; search's default body asks for
// text): Exa's fields become ours, ours come back in Exa's shapes, a field we lack is named in warnings, an error answers
// as Exa's do, and each call is billed to the Exchange key at what it cost.
const assert = require('node:assert/strict');
const { testDb } = require('./db');
const { boot } = require('./helpers');
const { createKeys } = require('../server/platform/keys');
const { createSearch, CHARGE } = require('../server/search');
const { createExaCompat, searchBody } = require('../server/search/exa-compat');

const OWNER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const PAGE = '<html><head><title>Lantern makers of Lisbon</title></head><body><p>Five workshops in Alfama make lanterns by hand, and two of them take visitors on Saturdays.</p><a href="https://example.org/visits">Visits</a></body></html>';
const fetchImpl = async (url) => {
    const u = new URL(url);
    if (u.hostname === 'api.search.brave.com') return json({ web: { results: [
        { title: 'Lantern makers of Lisbon', url: 'https://example.org/lanterns', description: 'Five workshops in Alfama make lanterns by hand.', page_age: '2026-11-02T10:00:00' },
        { title: 'Alfama on foot', url: 'https://example.net/alfama', description: 'A walk past the lantern workshops.' },
    ] } });
    if (u.hostname === 'google.serper.dev') return json({ organic: [{ title: 'Lantern makers of Lisbon', link: 'https://example.org/lanterns', snippet: 'Lanterns by hand in Alfama.' }] });
    if (u.hostname === 'example.org' || u.hostname === 'example.net') return new Response(PAGE, { status: 200, headers: { 'content-type': 'text/html' } });
    return json({}, 503);
};

(async () => {
    let pass = 0;
    const ok = (m) => { pass++; console.log(`  ✓ ${m}`); };

    const w = { list: [], ignore(path, why) { this.list.push({ path, why }); } };
    const body = searchBody({ query: 'lantern makers', type: 'neural', numResults: 80, includeDomains: ['example.org'], startPublishedDate: '2026-01-01T00:00:00.000Z', endPublishedDate: '2026-11-30T23:59:59.000Z',
        category: 'research paper', includeText: ['Alfama'], objective: 'plan a visit', systemPrompt: 'Prefer workshops', additionalQueries: ['Lisbon lanterns'], outputSchema: { type: 'object', properties: { workshops: { type: 'integer' } } },
        decisions: { questions: { open_saturday: { type: 'noul', instructions: 'Is a workshop open on Saturdays?' } } }, contents: { text: { maxCharacters: 1000 }, highlights: { numSentences: 2 } }, userLocation: 'PT' }, w);
    assert.deepEqual(body, {
        q: 'lantern makers', depth: 'standard', limit: 50, include_domains: ['example.org'], from: '2026-01-01', to: '2026-11-30', category: 'research', include_text: ['Alfama'],
        objective: 'plan a visit\nPrefer workshops', queries: ['Lisbon lanterns'], output: 'structured', schema: { type: 'object', properties: { workshops: { type: 'integer' } } },
        decisions: { questions: { open_saturday: { type: 'yes_no', instructions: 'Is a workshop open on Saturdays?' } } }, text: { max_characters: 1000 }, highlights: true,
    });
    assert.deepEqual(w.list.map((x) => x.path), ['contents.highlights.numSentences', 'userLocation'], 'what we lack is named, never dropped silently');
    assert.equal(searchBody({ query: 'x', type: 'deep-reasoning' }, w).depth, 'deep');
    assert.equal(searchBody({ query: 'x' }, w).depth, 'fast', 'auto, the SDK\'s default, is two engines merged');
    assert.throws(() => searchBody({ type: 'fast' }, w), /query is required/);
    ok('Exa\'s search fields become search v2\'s; what we lack is named in warnings');

    const dbh = await testDb();
    const llm = { call: async (req) => {
        if (req.schemaName === 'search_answer') return { json: { answer: 'Five workshops in Alfama make lanterns by hand [1].', cited: [1] }, cost_usd: 0.001 };
        if (req.schemaName === 'search_structured') return { json: { value: { workshops: 5 }, grounding: [{ field: 'workshops', cited: [1], confidence: 0.9 }] }, cost_usd: 0.001 };
        if (req.schemaName === 'search_variants') return { json: { queries: [] }, cost_usd: 0.0001 };
        throw new Error('unexpected ' + req.schemaName);
    } };
    const search = createSearch({ env: { SEARCH_BRAVE_KEY: 'k', SEARCH_SERPER_KEY: 'k' }, fetchImpl, llm, log: { warn() {}, log() {}, error() {} } });
    const keys = createKeys({ db: dbh.db });
    const made = await keys.create(OWNER, { name: 'Exa', monthly_cap_usd: 1, allowed_models: ['openvibe'], expires_at: new Date(Date.now() + 600000).toISOString() });
    const exa = createExaCompat({ db: dbh.db, search, keys, CHARGE });
    const who = { owner: OWNER, keyId: made.key.id };
    try {
        const out = await exa.search({ query: 'lantern makers Lisbon', contents: { text: { maxCharacters: 10000 } }, cache: undefined }, who);
        assert.equal(out.resolvedSearchType, 'fast');
        assert.ok(/^req_/.test(out.requestId));
        const first = out.results.find((r) => r.url === 'https://example.org/lanterns');
        assert.deepEqual([first.id, first.title], ['https://example.org/lanterns', 'Lantern makers of Lisbon']);
        assert.match(first.text, /Five workshops in Alfama/, 'contents.text: the page\'s text, as the SDK asks by default');
        assert.match(first.publishedDate, /^2026-11-02T/);
        assert.ok(out.costDollars.total > 0);
        const m = await dbh.db.prepare('SELECT spent,reserved FROM exchange_key_months WHERE key_id = ?').get(made.key.id);
        assert.equal(Number(m.reserved), 0);
        assert.ok(Math.abs(Number(m.spent) - out.costDollars.total) < 1e-9, `the key pays costDollars.total (${m.spent} / ${out.costDollars.total})`);
        ok('/exa/search: Exa\'s results (id, url, title, publishedDate, text), costDollars billed to the key');

        const shaped = await exa.search({ query: 'how many lantern workshops in Alfama', type: 'deep', outputSchema: { type: 'object', properties: { workshops: { type: 'integer' } } }, contents: false }, who);
        assert.deepEqual(shaped.output, { content: { workshops: 5 }, grounding: [{ field: 'workshops', citations: [{ url: shaped.output.grounding[0].citations[0].url, title: shaped.output.grounding[0].citations[0].title }], confidence: 'high' }] });
        const answered = await exa.answer({ query: 'Who makes lanterns in Lisbon?' }, who);
        assert.equal(answered.answer, 'Five workshops in Alfama make lanterns by hand [1].');
        assert.equal(answered.citations.length, 1);
        assert.ok(answered.citations[0].id && answered.citations[0].url && !('text' in answered.citations[0]), 'citations as results, no text unless asked');
        await assert.rejects(() => exa.answer({ query: 'x', stream: true }, who), /stream is not supported/);
        ok('outputSchema → output.content with grounding (low/medium/high); /exa/answer → answer and citations');

        const read = await exa.contents({ urls: ['https://example.org/lanterns', 'ftp://nope'], text: true, extras: { links: 5 }, livecrawl: 'always' }, who).catch((e) => e);
        assert.ok(read instanceof Error && /not a public https address|urls/.test(read.message), 'a bad address is refused as /v1/contents refuses it');
        const pages = await exa.contents({ urls: ['https://example.org/lanterns'], text: { maxCharacters: 500 }, extras: { links: 5 }, livecrawl: 'always' }, who);
        assert.match(pages.results[0].text, /Five workshops/);
        assert.deepEqual(pages.results[0].extras.links, ['https://example.org/visits']);
        assert.deepEqual(pages.statuses, [{ id: 'https://example.org/lanterns', status: 'success', source: 'crawled' }]);
        assert.ok(!pages.warnings, 'livecrawl "always" is ours on /contents (read it now)');
        ok('/exa/contents: text, extras.links, statuses per URL');

        const like = await exa.findSimilar({ url: 'https://example.org/lanterns', excludeSourceDomain: true, numResults: 5 }, who);
        assert.ok(like.results.every((r) => !/^https:\/\/example\.org\//.test(r.url)), 'the page\'s own site left out');
        ok('/exa/findSimilar: pages like a page, its own site left out');
    } finally { await dbh.close(); }

    // The door: Exa's SDK sends x-api-key; an error answers { requestId, error, tag } with its status.
    const h = await boot({ env: { SEARCH_BRAVE_KEY: 'shared-brave-fixture', SEARCH_SERPER_KEY: 'shared-serper-fixture' }, searchFetch: fetchImpl });
    try {
        const k = await createKeys({ db: h.db }).create(OWNER, { name: 'Exa SDK', monthly_cap_usd: 1, allowed_models: ['openvibe'], expires_at: new Date(Date.now() + 600000).toISOString() });
        const call = (path, b, headers = { 'x-api-key': k.secret }) => fetch(`${h.base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(b) });
        const res = await call('/exa/search', { query: 'lantern makers Lisbon', type: 'fast', contents: { text: { maxCharacters: 10000 } } });
        assert.equal(res.status, 200, await res.clone().text());
        const out = await res.json();
        assert.ok(out.results.length && out.results[0].id && out.costDollars.total >= 0);
        const missing = await call('/exa/search', { type: 'fast' });
        assert.equal(missing.status, 400);
        const err = await missing.json();
        assert.deepEqual([typeof err.requestId, err.error, err.tag], ['string', 'query is required', 'EXA_INVALID']);
        assert.equal((await call('/exa/search', { query: 'x' }, {})).status, 401, 'no key, no search');
        assert.equal((await call('/exa/search', { query: 'x' }, { 'x-api-key': 'ovx_not_a_key' })).status, 401);
        ok('the door: x-api-key as Exa sends it; errors as Exa answers them; no key is refused');
    } finally { await h.stop(); }
    console.log(`search exa compat: ${pass} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
