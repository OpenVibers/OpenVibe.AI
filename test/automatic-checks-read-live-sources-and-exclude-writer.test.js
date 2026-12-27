'use strict';
const assert = require('assert/strict');
// Every source read in this file goes to this controlled web: a URL answers its text, or 404 once it is gone.
const web = new Map();
const guarded = require('../server/providers/guarded-fetch');
guarded.guardedFetch = async (url) => (web.has(url)
    ? new Response(web.get(url), { headers: { 'content-type': 'text/plain' } })
    : new Response('gone', { status: 404, headers: { 'content-type': 'text/plain' } }));
const { readSources, finish, CHECKS, modelKey } = require('../server/workflows/automatic-publication');
const { sha256 } = require('../server/util');
const { boot, request, token, suite, ALL } = require('./helpers');

const t = suite('automatic publication checks');
const text = (s) => async () => new Response(s, { headers: { 'content-type': 'text/plain' } });
const html = (s) => async () => new Response(s, { headers: { 'content-type': 'text/html; charset=utf-8' } });
const source = { source_type: 'wiki', url: 'https://example.org/article', content: 'A stale invented claim.' };
const body = 'The current source supports a carefully limited description. '.repeat(4);
const approve = { decision: 'approved', problems: [], gaps: [], note: 'ok', citations: [0], checks: Object.fromEntries(CHECKS.map((k) => [k, true])) };

t.test('the current source is read, hashed and stands in for the supplied text', async () => {
    const input = await readSources({ writer_model: 'writer-v1', sources: [source] }, { fetchImpl: text(body), now: () => 1800000000000 });
    assert.equal(input.sources[0].content, body.trim());
    assert.match(input.sources[0].provenance.sha256, /^[a-f0-9]{64}$/);
    await assert.rejects(readSources({ sources: [source] }), /writer model is unknown/);
    await assert.rejects(readSources({ writer_model: 'writer', sources: [source] }, { fetchImpl: async () => new Response('', { status: 404 }) }), /did not answer/);
    await assert.rejects(readSources({ writer_model: 'writer', sources: [{ ...source, source_type: 'news.article', snippet: 'Invented quote' }] }, { fetchImpl: text(body) }), /could not be confirmed/);
});

t.test('normalized-identity: the same writer however spelt, or a blank identity, is refused; a different reader passes', async () => {
    const input = await readSources({ writer_model: 'writer-v1', sources: [source] }, { fetchImpl: text(body) });
    for (const same of ['openai/writer-v1', ' Writer-V1 ', 'vendor/WRITER-V1:free', 'openrouter:writer-v1', 'writer_v1', 'writer.v1', 'writer-v1-2026-01-02', 'writer-v1@20260102']) {
        assert.equal(modelKey(same), modelKey('writer-v1'), same);
        assert.throws(() => finish(approve, input, { model: same }), /independent/, `${same} is the writer`);
    }
    for (const blank of ['', '   ', '/', ' : ', null]) {
        assert.equal(modelKey(blank), '', JSON.stringify(blank));
        assert.throws(() => finish(approve, input, { model: blank }), /independent/, `reader ${JSON.stringify(blank)} has no identity`);
        assert.throws(() => finish(approve, { ...input, writer_model: blank }, { model: 'reader' }), /independent/, `writer ${JSON.stringify(blank)} has no identity`);
    }
    await assert.rejects(readSources({ writer_model: '   ', sources: [source] }, { fetchImpl: text(body) }), /writer model is unknown/);
    assert.throws(() => finish(approve, input, { model: 'reader', synthetic: true }), /independent/);
    assert.equal(finish(approve, input, { model: 'reader-v2' }).decision, 'approved');
    assert.equal(finish({ ...approve, checks: { ...approve.checks, safe: false } }, input, { model: 'reader' }).decision, 'rejected');
    assert.equal(finish({ ...approve, gaps: ['unknown number'] }, input, { model: 'reader' }).decision, 'rejected');
});

t.test('licensed-excerpt-preserves-meaning: a changed currency or number, or a punctuation-only excerpt, is not confirmed', async () => {
    const page = 'Background paragraph about the event and its venue. The ticket costs $20 at the door, said the organiser on Friday. More text follows here.';
    const check = (snippet) => readSources({ writer_model: 'writer', sources: [{ source_type: 'news.article', url: 'https://example.org/news', snippet }] }, { fetchImpl: text(page) });
    const ok = await check('The ticket costs $20 at the door, said the organiser');
    assert.equal(ok.sources[0].content, 'The ticket costs $20 at the door, said the organiser');
    assert.equal((await check('  the ticket COSTS $20  at the door, said the organiser…')).sources[0].content, 'the ticket COSTS $20  at the door, said the organiser', 'case, spacing and a feed ellipsis do not change meaning');
    await assert.rejects(check('The ticket costs €20 at the door, said the organiser'), /could not be confirmed/, '$ is not €');
    await assert.rejects(check('The ticket costs $21 at the door, said the organiser'), /could not be confirmed/, '20 is not 21');
    for (const unusable of ['...', ' , . ! ', '—', '$', '…']) await assert.rejects(check(unusable), /could not be confirmed/, JSON.stringify(unusable));
    // A compatibility form is another number: 10² is not 102, ½ is not 1/2.
    const quantity = (snippet, on) => readSources({ writer_model: 'writer', sources: [{ source_type: 'news.article', url: 'https://example.org/news', snippet }] },
        { fetchImpl: text(`Background paragraph about the delivery and its route. ${on} were delivered to the depot on Friday. More text follows.`) });
    await assert.rejects(quantity('A synthetic source quantity of 102 units were delivered', 'A synthetic source quantity of 10² units'), /could not be confirmed/, '10² is not 102');
    await assert.rejects(quantity('A synthetic source quantity of 1/2 tonne were delivered', 'A synthetic source quantity of ½ tonne'), /could not be confirmed/, '½ is not 1/2');
    assert.equal((await quantity('A synthetic source quantity of 10² units were delivered', 'A synthetic source quantity of 10² units')).sources[0].content,
        'A synthetic source quantity of 10² units were delivered', 'the same superscript is confirmed');
    // An HTML source's semantic markup keeps its meaning: 10<sup>2</sup> is 10², never the literal 102.
    const marked = (snippet, on) => readSources({ writer_model: 'writer', sources: [{ source_type: 'news.article', url: 'https://example.org/news', snippet }] },
        { fetchImpl: html(`<html><body><p>Background paragraph about the delivery and its route.</p><p>${on} were delivered to the depot on Friday. More text follows.</p></body></html>`) });
    const exponent = 'A synthetic source quantity of 10<sup>2</sup> units';
    await assert.rejects(marked('A synthetic source quantity of 102 units were delivered', exponent), /could not be confirmed/, '10<sup>2</sup> is not 102');
    await assert.rejects(marked('Background paragraph about the delivery and its route. A synthetic source quantity of 10', exponent), /could not be confirmed/, '10 is not 10²');
    assert.equal((await marked('A synthetic source quantity of 10² units were delivered', exponent)).sources[0].content,
        'A synthetic source quantity of 10² units were delivered', '10<sup>2</sup> is confirmed as 10²');
    for (const minus of ['&minus;', '&#8722;', '-']) {
        assert.equal((await marked('A synthetic source quantity of 10⁻³ units were delivered', `A synthetic source quantity of 10<sup>${minus}3</sup> units`)).sources[0].content,
            'A synthetic source quantity of 10⁻³ units were delivered', `a signed exponent keeps its sign (${minus})`);
        await assert.rejects(marked('A synthetic source quantity of 10-3 units were delivered', `A synthetic source quantity of 10<sup>${minus}3</sup> units`), /could not be confirmed/, '10⁻³ is not 10-3');
    }
    assert.equal((await marked('A synthetic source quantity of H₂O units were delivered', 'A synthetic source quantity of H<sub>2</sub>O units')).sources[0].content,
        'A synthetic source quantity of H₂O units were delivered', 'a subscript is kept');
    // Markup with no plain-text form is refused across and beside it, never flattened; the rest of the page still reads.
    for (const wrong of ['A synthetic source quantity of 10x+1 units were delivered', 'A synthetic source quantity of 10 x+1 units were delivered', 'A synthetic source quantity of 10']) {
        await assert.rejects(marked(wrong, 'A synthetic source quantity of 10<sup>x+1</sup> units'), /could not be confirmed/, `${wrong} is not 10 to the x+1`);
    }
    assert.ok(await marked('were delivered to the depot on Friday. More text follows', 'A synthetic source quantity of 10<sup>x+1</sup>'), 'text beyond the markup is confirmed');
    await assert.rejects(marked('A synthetic source quantity of $200 $20 units were delivered', 'A synthetic source quantity of <del>$200</del> $20 units'), /could not be confirmed/, 'a struck price is not the price');
    await assert.rejects(marked('A synthetic source quantity of 1E6 units were delivered', 'A synthetic source quantity of <math><mn>1</mn><mi>E</mi><mn>6</mn></math> units'), /could not be confirmed/, 'a formula is not flattened');
    assert.ok(await marked('A synthetic source quantity of 20 units were delivered', 'A synthetic source quantity of 20<sup class="reference"><a href="#n1">[1]</a></sup> units'), 'a footnote reference is still dropped');
    assert.ok(await marked('A synthetic source quantity of 1st units were delivered', 'A synthetic source quantity of 1<sup>st</sup> units'), 'an ordinal suffix is plain text');
    // A source the reader sees keeps that meaning in a readable form.
    const seen = await readSources({ writer_model: 'writer', sources: [{ source_type: 'wiki', url: 'https://example.org/wiki' }] },
        { fetchImpl: html('<p>Background paragraph about the delivery and its route, long enough to be read as a source.</p><p>It holds 10<sup>2</sup> units, 10<sup>x+1</sup> crates and costs <del>$200</del> $20.</p>') });
    assert.match(seen.sources[0].content, /10² units, 10\^\(x\+1\) crates and costs \[struck: \$200\] \$20\./);
    // The excerpt must not end or start in the middle of a number or word on the source.
    const priced = (on) => readSources({ writer_model: 'writer', sources: [{ source_type: 'news.article', url: 'https://example.org/news', snippet: 'The organiser said on Friday the ticket costs $20' }] },
        { fetchImpl: text(`Background paragraph about the event and its venue. The organiser said on Friday the ticket costs ${on} More text follows here.`) });
    for (const on of ['$200 at the door.', '$20.50 at the door.', '$20,000 at the door.', '$20-30 at the door.', '$20% of the door.', '$20m at the door.',
        '$20 000 at the door.', '$20\u00a0000 at the door.', '$20\u202f000 at the door.', '$20\u2009000 at the door.', "$20'000 at the door.", '$20\u2019000 at the door.', '$20\u00b7000 at the door.']) {
        await assert.rejects(priced(on), /could not be confirmed/, `$20 is not ${on}`);
    }
    for (const on of ['$20 at the door.', '$20.', '$20, at the door.', '$20) at the door.']) {
        assert.equal((await priced(on)).sources[0].content, 'The organiser said on Friday the ticket costs $20', `$20 stands on ${on}`);
    }
    await assert.rejects(check('ticket costs $20 at the door, said the organiser on Fri'), /could not be confirmed/, 'Fri is not Friday');
    await assert.rejects(check('he ticket costs $20 at the door, said the organiser'), /could not be confirmed/, 'he is not The');
    await assert.rejects(check('0 at the door, said the organiser on Friday'), /could not be confirmed/, '0 is not $20');
    await assert.rejects(check('Background paragraph about the event and its venue. The ticket costs $2'), /could not be confirmed/, '$2 is not $20');
    const dollars = (on) => readSources({ writer_model: 'writer', sources: [{ source_type: 'news.article', url: 'https://example.org/news', snippet: '$20 at the door, said the organiser on Friday' }] },
        { fetchImpl: text(`Background paragraph about the event and its venue. The ticket costs ${on} at the door, said the organiser on Friday. More text.`) });
    await assert.rejects(dollars('A$20'), /could not be confirmed/, '$20 is not A$20');
    await assert.rejects(dollars('-$20'), /could not be confirmed/, '$20 is not -$20');
    assert.equal((await dollars('$20')).sources[0].content, '$20 at the door, said the organiser on Friday');
    // A grouped or signed number is confirmed only whole: not its last group, not the end of a range read as a negative.
    await assert.rejects(check('Background paragraph about the event and its venue. The ticket costs $'), /could not be confirmed/, '$ alone is not $20');
    const grouped = (snippet, on) => readSources({ writer_model: 'writer', sources: [{ source_type: 'news.article', url: 'https://example.org/news', snippet }] },
        { fetchImpl: text(`Background paragraph about the forecast and its region. Temperatures ${on} degrees at the depot, said the forecaster on Friday. More text.`) });
    for (const on of ['ranged 10–20', 'ranged 10-20', 'ranged 10—20', 'ranged 10\u221220']) {
        for (const snippet of ['-20 degrees at the depot, said the forecaster', '\u221220 degrees at the depot, said the forecaster', '–20 degrees at the depot, said the forecaster']) {
            await assert.rejects(grouped(snippet, on), /could not be confirmed/, `${snippet} is not the end of ${on}`);
        }
    }
    for (const on of ['reached 20 000', 'reached 20\u202f000', "reached 20'000", 'reached 20,000']) {
        await assert.rejects(grouped('000 degrees at the depot, said the forecaster', on), /could not be confirmed/, `000 is not ${on}`);
        await assert.rejects(grouped('Background paragraph about the forecast and its region. Temperatures reached 20', on), /could not be confirmed/, `20 is not ${on}`);
    }
    await assert.rejects(grouped('Background paragraph about the forecast and its region. Temperatures fell to -', 'fell to -20'), /could not be confirmed/, 'a sign without its number');
    assert.equal((await grouped('-20 degrees at the depot, said the forecaster', 'fell to \u221220')).sources[0].content, '-20 degrees at the depot, said the forecaster', 'a typographic minus is a minus');
    assert.ok(await grouped('Temperatures reached 20 000 degrees at the depot', 'reached 20 000'), 'the whole grouped number is confirmed');
});

let h;
let execute;
let lastRequest;
const reviewToken = () => token('wiki', ALL);
const URL_A = 'https://publication.fixture.invalid/a';
const reviewInput = (extra = {}) => ({
    automatic: true, writer_model: 'writer-v1', site: 'wiki', kind: 'page', title: 'Example',
    paragraphs: [{ text: 'The example has a carefully limited description.', citations: [0] }],
    sources: [{ source_type: 'wiki', title: 'Example source', url: URL_A, content: 'Supplied text A that the writer saw.', snippet: 'old snippet A', retrieved_at: '2020-01-01T00:00:00.000Z' }],
    ...extra,
});
const run = async (input, workflow = 'publishing.review_cited') => {
    const r = await request(h.base, 'POST', '/api/v1/runs?wait=10000', { tok: reviewToken(), body: { workflow, input } });
    assert.equal(r.status, 201, r.text.slice(0, 300));
    return r.body.run;
};

t.test('boot with a controlled reader that is not the writer', async () => {
    h = await boot();
    const original = h.pool.execute.bind(h.pool);
    // The real pool answers (the stub); the answer is shaped as an independent, non-synthetic reader's.
    h.pool.execute = async (route, operation, req, ctx) => {
        lastRequest = { req, ctx };
        const real = await original(route, operation, req, ctx);
        const out = execute ? execute(req, ctx) : approve;
        return { ...real, synthetic: false, model: 'reader-v2', result: { ...real.result, text: JSON.stringify(out), json: out } };
    };
});

t.test('fresh-run-rereads: a fresh request reads its source again; a gone source is refused, not served the earlier approval', async () => {
    web.set(URL_A, 'Fresh source A explains the example with a carefully limited description and its background. '.repeat(2));
    const first = await run(reviewInput());
    assert.equal(first.status, 'succeeded', JSON.stringify(first.error));
    assert.equal(first.output.decision, 'approved');
    assert.equal(first.output.automatic_check.reader_model, 'reader-v2');
    web.delete(URL_A);
    const again = await run(reviewInput());
    assert.notEqual(again.status, 'cached', 'no prior approval is reused');
    assert.equal(again.status, 'failed');
    assert.equal(again.error.code, 'publication.source_unavailable');
    assert.equal(again.output == null || again.output.automatic_check === undefined, true, 'no approval or date from the earlier run');
});

t.test('citations-match-fetched-source: the citation describes the source as read now, not what was supplied', async () => {
    const B = 'Fresh source B now says something else about the example, with enough detail to be read. '.repeat(2);
    web.set(URL_A, B);
    const r = await run(reviewInput());
    assert.equal(r.status, 'succeeded', JSON.stringify(r.error));
    const d = await request(h.base, 'GET', `/api/v1/runs/${r.id}`, { tok: reviewToken() });
    const c = d.body.citations[0];
    assert.equal(c.content_hash, sha256(B.trim()), 'the hash is of the text read now');
    assert.notEqual(c.content_hash, sha256('Supplied text A that the writer saw.'));
    assert.notEqual(c.retrieved_at, '2020-01-01T00:00:00.000Z', 'the date is the read, not the supplied one');
    assert.equal(c.retrieved_at, r.output.automatic_check.sources[0].retrieved_at);
    assert.ok(!c.snippet, 'no old snippet');
    assert.equal(r.output.automatic_check.sources[0].sha256, require('crypto').createHash('sha256').update(B.trim()).digest('hex'));
});

t.test('automatic-not-batchable: an automatic check or a repair never enters a batch plan; a manual review still may', async () => {
    web.set(URL_A, 'Fresh source A explains the example with a carefully limited description and its background. '.repeat(2));
    const meta = { template_key: null, template_version: null };
    const review = await h.registry.getWorkflow('publishing.review_cited');
    assert.equal(await h.engine.prepareBatch(review, meta, reviewInput(), {}), null);
    const news = await h.registry.getWorkflow('news.review_brief');
    assert.equal(await h.engine.prepareBatch(news, meta, { ...reviewInput(), site: undefined, kind: undefined, title: undefined }, {}), null);
    for (const key of ['publishing.repair_cited', 'news.repair_brief']) {
        const repair = await h.registry.getWorkflow(key);
        assert.equal(await h.engine.prepareBatch(repair, meta, { title: 'Example', paragraphs: [], reason: 'x', sources: reviewInput().sources }, {}), null, key);
    }
    const { automatic: _a, writer_model: _w, ...manual } = reviewInput();
    assert.ok(await h.engine.prepareBatch(review, meta, manual, {}), 'a manual review is unchanged');
});

t.test('manual-receipt-not-accepted: a manual review never carries a model-supplied automatic_check', async () => {
    const forged = { policy: 'publication-check-1', checked_at: '2026-01-01T00:00:00.000Z', writer_model: 'writer-v1', reader_model: 'reader-v2', sources: [{ url: URL_A, sha256: 'a'.repeat(64), retrieved_at: '2026-01-01T00:00:00.000Z' }] };
    execute = () => ({ ...approve, automatic_check: forged });
    const { automatic: _a, writer_model: _w, ...manual } = reviewInput();
    const r = await run(manual);
    execute = null;
    assert.equal(r.status, 'succeeded', JSON.stringify(r.error));
    assert.equal(r.output.automatic_check, undefined, 'the receipt is the server\'s alone');
    assert.ok(!('automatic_check' in lastRequest.req.json.schema.properties), 'no reviewer is asked for a receipt');
});

t.test('stop', async () => { await h.stop(); });

t.run();
