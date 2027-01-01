'use strict';
const assert = require('node:assert/strict');
const { canonicalUrl, fuse } = require('../server/search/fusion');

const distinct = [
    ['https://example.com/Guide', 'https://example.com/guide'],
    ['https://example.com/watch?v=AbC', 'https://example.com/watch?v=abc'],
    ['https://example.com/?Key=one', 'https://example.com/?key=one'],
    ['https://example.com/?a=x%26b%3Dy', 'https://example.com/?a=x&b=y'],
    ['https://example.com/?a%3Db=c', 'https://example.com/?a=b%3Dc'],
    ['https://example.com/a%252Fb', 'https://example.com/a%2Fb'],
    ['https://example.com/a%2Fb', 'https://example.com/a/b'],
    ['https://example.com/?a=1&a=2', 'https://example.com/?a=2&a=1'],
];
for (const [a, b] of distinct) {
    assert.notEqual(canonicalUrl(a), canonicalUrl(b), `distinct pages keep distinct keys: ${a} / ${b}`);
    const merged = fuse([{ engine: 'a', query: 'q', results: [
        { url: a, title: 'First document', snippet: 'one' },
        { url: b, title: 'Second document', snippet: 'two' },
    ] }]);
    assert.deepEqual(merged.results.map((r) => r.url), [a, b], 'both sources survive fusion');
    assert.equal(merged.duplicates, 0);
}

const aliases = [
    ['https://www.EXAMPLE.com/Guide/?utm_source=x&b=2&a=1#top', 'http://example.com/Guide?a=1&b=2'],
    ['https://example.com/a%2fb', 'https://example.com/a%2Fb'],
    ['https://example.com/%47uide', 'https://example.com/Guide'],
    ['https://example.com/caf%C3%A9', 'https://example.com/café'],
    ['https://example.com/?q=a%20b', 'https://example.com/?q=a+b'],
    ['https://example.com/?b=3&a=2&a=1', 'https://example.com/?a=2&a=1&b=3'],
];
for (const [a, b] of aliases) assert.equal(canonicalUrl(a), canonicalUrl(b), `equivalent spelling: ${a} / ${b}`);
console.log(`search-url-identity: ${distinct.length} distinct pairs survive; ${aliases.length} alias pairs still merge`);
