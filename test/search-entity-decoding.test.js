'use strict';
const assert = require('node:assert/strict');
const { decode, excerpt, highlights } = require('../server/search/fusion');

const malformed = ['&#1114112;', '&#x110000;', '&#0;', '&#x0;', '&#55296;', '&#xDFFF;', `&#${'9'.repeat(400)};`];
for (const entity of malformed) assert.equal(decode(`before ${entity} after`), 'before \uFFFD after', entity);
assert.equal(decode('&#65; &#x41; &#X1F680; &#128640;'), 'A A 🚀 🚀');
assert.equal(decode('&#xD7FF;&#xE000;&#x10FFFF;'), String.fromCodePoint(0xD7FF, 0xE000, 0x10FFFF));
assert.equal(decode('&amp; &quot; &#39; &nbsp; &hellip;'), '& " \'   …');
assert.equal(decode('&unknown; &#xZZ; &#123oops; &#65'), '&unknown; &#xZZ; &#123oops; &#65');
assert.equal(decode('&amp;#65;'), '&#65;', 'one layer of decoding');

const page = 'The lantern workshop welcomes visitors every morning &#1114112; and has made lanterns since 1932.';
assert.match(excerpt(page, 'lantern workshop'), /morning \uFFFD and/);
assert.ok(highlights(page, 'lantern workshop').some((s) => s.includes('morning \uFFFD and')));

let finished = false;
process.on('exit', (code) => { if (!finished && code === 0) process.exitCode = 1; });
(async () => {
    const { createSearch } = require('../server/search');
    const search = createSearch({
        env: { SEARCH_BRAVE_KEY: 'test-fixture' },
        targetGuard: async () => {},
        fetchImpl: async (url) => {
            assert.equal(new URL(url).hostname, 'api.search.brave.com');
            return new Response(JSON.stringify({ web: { results: [
                { url: 'https://workshop.example/visit', title: 'Lantern workshop &#1114112;', description: page },
            ] } }));
        },
        log: { warn() {}, log() {}, error() {} },
    });
    const events = [];
    const out = await search.search('web', { q: 'lantern workshop', depth: 'fast', engines: ['brave'], stream: true }, {
        onEvent: (event, data) => events.push({ event, data }),
    });
    assert.equal(out.results.length, 1, 'a malformed entity does not discard the source or fail search');
    assert.equal(out.results[0].title, 'Lantern workshop \uFFFD');
    assert.match(out.results[0].snippet, /morning \uFFFD and/);
    const sources = events.filter((e) => e.event === 'results');
    assert.deepEqual(sources.map((e) => e.data.stage), ['merged'], 'fast search streams its merged sources');
    for (const source of sources) assert.equal(source.data.results[0].title, out.results[0].title);
    finished = true;
    console.log('search-entity-decoding: invalid scalars replaced; decimal/hex decoded; excerpts, highlights and streamed search complete');
})().catch((err) => { console.error(err); process.exitCode = 1; });
