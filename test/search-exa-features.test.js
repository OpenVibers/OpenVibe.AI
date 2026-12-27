'use strict';
// Exchange search with Exa's features (12-04; the owner: "make openvibe.exchange a way better search … everything [Exa]
// has"): categories with their sites, words and free vertical indexes; highlights, page text and summaries for every
// result shown; must-have and must-not phrases; a date range; the searcher's objective; pages like a page; typed
// decisions; and structured output that says which sources back each field. Over fake engines, a fake page reader, a fake
// OpenAlex and a fake model: what is asked, what comes back, and what is checked.
const assert = require('node:assert/strict');
const { createSearch } = require('../server/search');
const { inputOf } = require('../server/search/multi');
const extras = require('../server/search/extras');
const { highlights } = require('../server/search/fusion');

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

(async () => {
    let pass = 0;
    const ok = (m) => { pass++; console.log(`  ✓ ${m}`); };

    // ── The request ──
    assert.throws(() => inputOf({ q: 'x', category: 'gossip' }), /category must be one of news, tech_news, research/);
    assert.throws(() => inputOf({ q: 'x', highlights: { max_characters: 50 } }), /highlights.max_characters must be 100–8000/);
    assert.throws(() => inputOf({ q: 'x', highlights: { size: 3 } }), /is not a setting/);
    assert.throws(() => inputOf({ q: 'x', include_text: ['a', 'b', 'c', 'd', 'e', 'f'] }), /at most 5 phrases/);
    assert.throws(() => inputOf({ q: 'x', from: '2026-05-01', to: '2026-01-01' }), /to must not be before from/);
    assert.throws(() => inputOf({ q: 'x', similar_to: 'http://example.com' }), /similar_to must be a page's https address/);
    assert.throws(() => inputOf({ depth: 'fast' }), /q \(or queries, or similar_to\)/);
    assert.throws(() => inputOf({ q: 'x', decisions: { questions: { status: { type: 'choice', instructions: 'Status?', criteria: { only: 'one' } } } } }), /2–10 options/);
    assert.throws(() => inputOf({ q: 'x', decisions: { questions: { fit: { type: 'score', instructions: 'Fit?', criteria: { a: 'b' } } } } }), /2–10 levels/);
    assert.throws(() => inputOf({ q: 'x', decisions: { questions: { 'bad name': { type: 'yes_no', instructions: 'x' } } } }), /must be a name/);
    assert.throws(() => inputOf({ q: 'x', model: 'a/b' }), /model is for output answer or structured, summary or decisions/);
    const v = inputOf({ q: 'x', highlights: true, limit: 6, category: 'research', summary: { query: 'what it found' } });
    assert.deepEqual([v.highlights, v.reads, v.category, v.single.category, v.summary.query], [{ max: 1200 }, 6, 'research', 'research', 'what it found']);
    assert.equal(inputOf({ similar_to: 'https://example.com/a' }).queries.length, 0, 'similar_to alone is a search');
    ok('every new field is checked: categories, budgets, phrases, the date range, similar_to, decisions, model');

    // ── The parts ──
    const page = 'Menu\n\nFive lantern makers in Lisbon open their workshops to visitors this winter. The oldest has made lanterns since 1932.\n\nTickets for the lantern workshop tour in Lisbon cost 5 euros.\n\nContact.';
    assert.deepEqual(highlights(page, 'lantern workshop Lisbon', { max: 400 }), ['Five lantern makers in Lisbon open their workshops to visitors this winter.', 'Tickets for the lantern workshop tour in Lisbon cost 5 euros.']);
    assert.deepEqual(highlights(page, 'quantum chromodynamics'), []);
    // 12-04 live: Wikipedia's citation JSON and a BibTeX line came back as highlights; data is not a passage.
    const noisy = 'Shrimp eat algae and small animals in the tank, and they graze all day.\n\n↑ "},"date":{"wt":""},"publisher":{"wt":"Museum Victoria"},"shrimp eat"\n\ntitle = "{S}hrimp eat algae: a study of shrimp", author = "Smith"';
    assert.deepEqual(highlights(noisy, 'what shrimp eat'), ['Shrimp eat algae and small animals in the tank, and they graze all day.']);
    const rows = [{ url: 'https://blog.example.com/a', published: '2020-01-01' }, { url: 'https://arxiv.org/abs/1', engines: ['brave'] }, { url: 'https://x.org/p', engines: ['openalex'] }];
    assert.deepEqual(extras.rankForCategory('research', rows).map((r) => r.url), ['https://arxiv.org/abs/1', 'https://x.org/p', 'https://blog.example.com/a']);
    assert.equal(extras.inCategory('pdf', { url: 'https://a.org/report.pdf' }), true);
    assert.equal(extras.inCategory('personal_site', { url: 'https://www.reddit.com/r/x' }), false);
    assert.equal(extras.inCategory('personal_site', { url: 'https://jane.dev/notes' }), true);
    const dec = extras.decisionsOf({ questions: { status: { type: 'choice', instructions: 'Status?', criteria: { operating: 'Still running', acquired: 'Bought' } },
        b2b: { type: 'yes_no', instructions: 'Sells to businesses?' }, fit: { type: 'score', instructions: 'Fit?', criteria: ['none', 'some', 'strong'] } } });
    const pool = [{ title: 'One', url: 'https://one.com' }, { title: 'Two', url: 'https://two.com' }];
    const ans = extras.decisionsAnswers(dec, { answers: {
        status: { value: 'merged', confidence: 3, probabilities: { operating: 3, acquired: 1 }, cited: [2, 9, 2] },
        b2b: { value: 'yes', confidence: 0.8, cited: [1] }, fit: { value: 2, confidence: 0.6, probabilities: { 0: 0, 1: 1, 2: 3 } },
    } }, pool);
    assert.deepEqual(ans.answers.status, { type: 'choice', value: 'unknown', confidence: 1, probabilities: { operating: 0.75, acquired: 0.25 }, citations: [{ n: 2, title: 'Two', url: 'https://two.com' }] });
    assert.equal(ans.answers.b2b.value, 'yes');
    assert.deepEqual([ans.answers.fit.value, ans.answers.fit.legend['2'], ans.answers.fit.probabilities['2']], [2, 'strong', 0.75]);
    // A number the model left blank is unknown (null), never 0: Number(' ') and Number([]) are 0, Number(true) is 1.
    const counted = extras.decisionsOf({ questions: { staff: { type: 'number', instructions: 'How many staff?' } } });
    for (const blank of [' ', '', 'N/A', true, [], '0x10']) {
        assert.equal(extras.decisionsAnswers(counted, { answers: { staff: { value: blank, confidence: 0.5 } } }, pool).answers.staff.value, null, `staff ${JSON.stringify(blank)} is unknown`);
    }
    assert.deepEqual([' 42 ', '1,500', 0].map((v) => extras.decisionsAnswers(counted, { answers: { staff: { value: v } } }, pool).answers.staff.value), [42, 1500, 0]);
    const g = extras.groundedOf({ value: { name: 'X' }, grounding: [{ field: 'name', cited: [1, 7], confidence: 0.9 }] }, pool);
    assert.deepEqual(g, { structured: { name: 'X' }, grounding: [{ field: 'name', citations: [{ n: 1, title: 'One', url: 'https://one.com' }], confidence: 0.9 }] });
    assert.deepEqual(extras.groundedOf({ name: 'bare' }, pool), { structured: { name: 'bare' }, grounding: [] }, 'a bare object still counts');
    ok('highlights are the answering passages in order; a category ranks its pages first; decisions and grounding are checked');

    // ── The pipeline ──
    const asked = [];
    const llmCalls = [];
    const pages = {
        'example.org/lisbon': 'Lisbon\n\nFive lantern makers in Lisbon open their workshops to visitors this winter; the oldest has worked since 1932. Lantern workshop tickets cost 5 euros.\n\nContact.',
        'arxiv.org/abs/2601.00001': 'Abstract\n\nWe study lantern light and the craft of lantern makers in Lisbon workshops across a century.',
        'www.example.com/lanterns': 'Buy lanterns online. Lantern makers in Lisbon ship worldwide. Sponsored lantern deals.',
        'example.com/makers': 'Lantern makers of Portugal\n\nA guild of lantern makers in Porto and Lisbon who make brass lanterns by hand.',
    };
    const brave = (q) => ({ web: { results: [
        { title: 'Lantern makers in Lisbon', url: 'https://example.org/lisbon', description: 'Five lantern makers in Lisbon open their workshops', page_age: '2026-11-08T12:00:00Z' },
        { title: 'Lantern light in Lisbon workshops (paper)', url: 'https://arxiv.org/abs/2601.00001', description: 'Lantern makers Lisbon study', page_age: '2026-01-02T00:00:00Z' },
        { title: 'Lantern makers in Lisbon shop', url: 'https://www.example.com/lanterns', description: 'Lantern makers in Lisbon, buy online', page_age: '2026-12-01T00:00:00Z' },
        { title: `Brave also for ${q}`, url: `https://example.net/brave/${encodeURIComponent(q)}`, description: 'Lantern makers Lisbon guide' },
    ] } });
    const fetchImpl = async (url, init = {}) => {
        const u = new URL(url);
        const host = u.hostname;
        if (host === 'api.search.brave.com') { asked.push(['brave', u.searchParams.get('q')]); return json(brave(u.searchParams.get('q'))); }
        if (host === 'google.serper.dev') { const q = JSON.parse(init.body).q; asked.push(['serper', q]); return json({ organic: [{ title: 'Similar makers', link: 'https://example.com/makers', snippet: 'Lantern makers of Portugal, Lisbon and Porto' }, { title: 'The source page', link: 'https://www.example.net/about', snippet: 'Lantern makers Lisbon' }] }); }
        if (host === 'api.openalex.org') { asked.push(['openalex', u.searchParams.get('search')]); return json({ results: [{ id: 'https://openalex.org/W9', doi: 'https://doi.org/10.1/lantern', title: 'Lanterns of Lisbon: a history', publication_date: '2025-05-01', abstract_inverted_index: { Lantern: [0], makers: [1], in: [2], Lisbon: [3] } }] }); }
        if (host === 'r.jina.ai') {
            const target = String(JSON.parse(init.body).url).replace(/^https?:\/\//, '').replace(/\/$/, '');
            asked.push(['jina', target]);
            if (target === 'www.example.net/about') return json({ code: 200, data: { title: 'Brass lantern makers of Lisbon', url: 'https://www.example.net/about', content: '# Brass lantern makers of Lisbon\n\nWe are a family of brass lantern makers in Lisbon since 1932.', usage: { tokens: 100 } } });
            return json({ code: 200, data: { title: 'Page', url: `https://${target}`, content: pages[target] || 'Nothing about it.', usage: { tokens: 1000 } } });
        }
        return json({}, 503);
    };
    const llm = { call: async (req) => {
        llmCalls.push(req.schemaName);
        if (req.schemaName === 'search_similar') {
            assert.match(req.user, /family of brass lantern makers/);
            return { json: { queries: ['brass lantern makers workshop'] }, model: 'fake', cost_usd: 0.0003 };
        }
        if (req.schemaName === 'search_summaries') {
            assert.match(req.system, /what it says about: who makes lanterns/);
            const n = (req.user.match(/^\[\d+\]/gm) || []).length;
            return { json: { items: Array.from({ length: n }, (_, i) => ({ n: i + 1, summary: `Summary ${i + 1}` })) }, model: 'fake', cost_usd: 0.001 };
        }
        if (req.schemaName === 'search_structured') {
            assert.match(req.user, /The searcher's goal: plan a workshop visit/);
            assert.ok(req.schema.properties.value && req.schema.properties.grounding, 'the model is asked for the grounding');
            return { json: { value: { makers: 5, since: 1932 }, grounding: [{ field: 'makers', cited: [1], confidence: 0.9 }, { field: 'since', cited: [1, 40] }] }, model: 'fake', cost_usd: 0.002 };
        }
        if (req.schemaName === 'search_decisions') {
            assert.match(req.user, /open_to_visitors \(yes, no, or unknown/);
            return { json: { answers: { open_to_visitors: { value: 'yes', confidence: 0.85, probabilities: { yes: 0.9, no: 0.1 }, cited: [1], reason: 'Source 1 says the workshops open to visitors.' } } }, model: 'fake', cost_usd: 0.002 };
        }
        if (req.schemaName === 'search_variants') return { json: { queries: [] }, cost_usd: 0 };
        throw new Error('unexpected step ' + req.schemaName);
    } };
    const env = { SEARCH_BRAVE_KEY: 'k', SEARCH_SERPER_KEY: 'k', SEARCH_JINA_KEY: 'k' };
    const quiet = { warn() {}, log() {}, error() {} };
    const s = () => createSearch({ targetGuard: async () => {}, env, fetchImpl, llm, log: quiet });

    asked.length = 0;
    const research = await s().search('web', { q: 'lantern makers Lisbon', depth: 'fast', category: 'research', engines: ['brave'] });
    assert.ok(asked.some(([e, q]) => e === 'openalex' && q === 'lantern makers Lisbon'), 'the free paper index is asked');
    assert.ok(asked.some(([e, q]) => e === 'brave' && q === 'lantern makers Lisbon research paper'), 'one query with the category\'s words');
    assert.ok(asked.some(([e, q]) => e === 'brave' && q === 'lantern makers Lisbon site:arxiv.org'), 'and its sites');
    assert.equal(research.results[0].url, 'https://arxiv.org/abs/2601.00001', 'a paper leads');
    assert.ok(research.results.slice(0, 3).some((r) => r.url === 'https://doi.org/10.1/lantern'), 'OpenAlex\'s paper is up top');
    assert.deepEqual([research.receipt.category, research.queries.verticals], ['research', ['openalex']]);
    ok('category research: the paper index, the category\'s words and sites, and its pages first');

    asked.length = 0;
    const read = await s().search('web', { q: 'lantern makers Lisbon', engines: ['brave'], highlights: { max_characters: 300 }, text: { max_characters: 200 }, summary: { query: 'who makes lanterns' }, exclude_text: ['sponsored'], limit: 4 });
    assert.ok(!read.results.some((r) => r.url.includes('www.example.com/lanterns')), `the page with an excluded phrase is gone (found only once its page was read) ${JSON.stringify(read.receipt.reads)} ${JSON.stringify(asked)}`);
    const lisbon = read.results.find((r) => r.url === 'https://example.org/lisbon');
    assert.ok(lisbon.highlights.length >= 1 && lisbon.highlights.join(' ').length <= 300 && /1932|workshop/.test(lisbon.highlights.join(' ')), JSON.stringify(lisbon.highlights));
    assert.ok(lisbon.text.length <= 200 && /Five lantern makers/.test(lisbon.text));
    assert.ok(read.results.every((r) => typeof r.summary === 'string' && /^Summary \d$/.test(r.summary)), 'every read result is summarised');
    assert.ok(read.results.every((r) => Array.isArray(r.highlights) && r.highlights.length), 'every result has highlights');
    assert.ok(!JSON.stringify(read).includes('Contact.\n'), 'a page\'s whole text is never answered beyond text.max_characters');
    assert.equal(read.receipt.steps.find((x) => x.step === 'summaries').status, 'ok');
    ok('highlights, page text and summaries for every result shown; an excluded phrase found on the page drops it');

    const must = await s().search('web', { q: 'lantern makers Lisbon', engines: ['brave'], include_text: ['since 1932'], limit: 4 });
    assert.deepEqual(must.results.map((r) => r.url), ['https://example.org/lisbon'], 'only the page that says it');
    const range = await s().search('web', { q: 'lantern makers Lisbon', engines: ['brave'], from: '2026-01-01', to: '2026-11-30', excerpts: false });
    assert.ok(!range.results.some((r) => r.url.includes('www.example.com/lanterns')), 'a page dated after `to` is left out');
    assert.ok(range.results.some((r) => r.url.includes('example.org/lisbon')) && range.results.some((r) => r.url.includes('example.net/brave')), 'pages in range stay, and undated ones after them');
    ok('include_text keeps only pages that say it; from and to make a date range');

    llmCalls.length = 0;
    const answered = await s().search('web', { q: 'lantern makers Lisbon', engines: ['brave'], output: 'structured', schema: { type: 'object', properties: { makers: { type: 'integer' }, since: { type: 'integer' } } },
        objective: 'plan a workshop visit', decisions: { questions: { open_to_visitors: { type: 'yes_no', instructions: 'Can visitors go into the workshops?' } } } });
    assert.deepEqual(answered.structured, { makers: 5, since: 1932 });
    assert.deepEqual(answered.grounding.map((x) => [x.field, x.citations.map((c) => c.n)]), [['makers', [1]], ['since', [1]]], 'a source that does not exist is dropped');
    assert.deepEqual([answered.decisions.answers.open_to_visitors.value, answered.decisions.answers.open_to_visitors.confidence, answered.decisions.answers.open_to_visitors.citations[0].n], ['yes', 0.85, 1]);
    assert.deepEqual(llmCalls, ['search_structured', 'search_decisions']);
    ok('structured output says which sources back each field; decisions answer typed questions with confidence and sources');

    asked.length = 0; llmCalls.length = 0;
    const like = await s().search('web', { similar_to: 'https://www.example.net/about', engines: ['serper'], excerpts: false });
    assert.equal(asked[0][0], 'jina', 'the page is read first');
    assert.ok(asked.some(([e, q]) => e === 'serper' && q === 'brass lantern makers workshop'), 'then pages like it are searched');
    assert.ok(!like.results.some((r) => r.url.includes('example.net')), 'never the page itself, nor its site');
    assert.deepEqual(like.similar_to, { url: 'https://www.example.net/about', title: 'Brass lantern makers of Lisbon' });
    assert.ok(like.results.some((r) => r.url === 'https://example.com/makers'));
    ok('similar_to: the page read, queries written from it, its own site left out');

    // ── The engines, each on its own ──
    const openalex = require('../server/search/adapters/openalex');
    const hackernews = require('../server/search/adapters/hackernews');
    const nvd = require('../server/search/adapters/nvd');
    const exa = require('../server/search/adapters/exa');
    assert.equal(openalex._abstractOf({ lanterns: [1], Brass: [0], glow: [2] }), 'Brass lanterns glow', 'the inverted abstract read back in order');
    const sent = [];
    const fake = (body) => async (url, init = {}) => { sent.push({ url: new URL(url), init }); return json(body); };
    const papers = await openalex.search({ q: 'brass lanterns', limit: 3 }, { fetchImpl: fake({ results: [{ id: 'https://openalex.org/W1', doi: 'https://dx.doi.org/10.5/x', title: 'Brass lanterns', publication_date: '2024-02-01', abstract_inverted_index: null, cited_by_count: 12, authorships: [{ author: { display_name: 'A. Smith' } }] }] }) });
    assert.deepEqual([papers[0].url, papers[0].snippet, papers[0].published, sent[0].url.searchParams.get('per-page')], ['https://doi.org/10.5/x', 'A. Smith. Cited by 12.', '2024-02-01', '3']);
    const stories = await hackernews.search({ q: 'lanterns', limit: 2, freshness: 'day' }, { fetchImpl: fake({ hits: [{ objectID: '42', title: 'Ask HN: lanterns?', url: null, points: 5, num_comments: 1, created_at: '2026-12-01T00:00:00Z' }] }), now: () => Date.parse('2026-12-04T00:00:00Z') });
    assert.deepEqual([stories[0].url, stories[0].snippet], ['https://news.ycombinator.com/item?id=42', '5 points, 1 comments on Hacker News'], 'a story without a link is its discussion');
    assert.match(sent[1].url.search, /numericFilters=created_at_i%3E1796256000/);
    const cves = await nvd.search({ q: 'what is cve-2024-3094 exploit' }, { fetchImpl: fake({ vulnerabilities: [{ cve: { id: 'CVE-2024-3094', published: '2024-03-29T17:15:21.150', descriptions: [{ lang: 'en', value: 'Malicious code in xz' }], metrics: { cvssMetricV31: [{ cvssData: { baseSeverity: 'CRITICAL', baseScore: 10 } }] } } }] }) });
    assert.deepEqual([cves[0].title, sent[2].url.searchParams.get('cveId'), sent[2].url.searchParams.get('keywordSearch')], ['CVE-2024-3094 (CRITICAL 10)', 'CVE-2024-3094', null], 'a CVE id is looked up as itself');
    const newest = await nvd.search({ q: 'openssl vulnerability', limit: 2 }, { fetchImpl: async (url, init = {}) => {
        const u = new URL(url); sent.push({ url: u, init });
        if (u.searchParams.get('resultsPerPage') === '1') return json({ totalResults: 50, vulnerabilities: [{ cve: { id: 'CVE-1999-0001', descriptions: [] } }] });
        return json({ totalResults: 50, vulnerabilities: [{ cve: { id: 'CVE-2026-0001', descriptions: [] } }, { cve: { id: 'CVE-2026-0002', descriptions: [] } }] });
    } });
    assert.equal(sent[3].url.searchParams.get('keywordSearch'), 'openssl', 'the words that only say "security" are left out of the keyword search');
    assert.deepEqual([sent[4].url.searchParams.get('startIndex'), newest.map((r) => r.title)], ['48', ['CVE-2026-0002', 'CVE-2026-0001']], 'the last page, newest first');
    await exa.search({ q: 'lanterns', limit: 10, category: 'research' }, { fetchImpl: fake({ results: [], costDollars: { total: 0.007 } }), key: 'k', now: () => Date.now() });
    assert.equal(JSON.parse(sent[5].init.body).category, 'publication', 'Exa hears its own word for the category');
    await exa.search({ q: 'lanterns', limit: 10 }, { fetchImpl: fake({ results: [], costDollars: { total: 0.007 } }), key: 'k', now: () => Date.now() });
    assert.equal('category' in JSON.parse(sent[6].init.body), false);
    ok('OpenAlex, Hacker News and NVD read their answers right; Exa is told the category in its own words');

    console.log(`search exa features: ${pass} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
