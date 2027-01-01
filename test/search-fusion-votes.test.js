'use strict';
const assert = require('node:assert/strict');
const { fuse } = require('../server/search/fusion');

const noisy = { engine: 'a', query: 'q', results: [
    { url: 'https://noisy.example/story', title: 'First title', snippet: 'short' },
    { url: 'https://www.noisy.example/story?utm_source=a', title: 'Later title', snippet: 'A longer useful snippet', published: '2026-12-30' },
    { url: 'https://noisy.example/story#top', title: 'Last title', snippet: 'last' },
] };
const supported = { url: 'https://supported.example/answer', title: 'Supported answer', snippet: 'answer' };
const lists = [noisy, { engine: 'b', query: 'q', results: [supported] }, { engine: 'c', query: 'q', results: [supported] }];
const original = structuredClone(lists);
const out = fuse(lists);
assert.equal(out.results[0].url, supported.url, 'two independent engines beat three copies from one engine');
assert.deepEqual([out.total, out.duplicates], [5, 3], 'all duplicate rows still appear in receipt accounting');
const single = fuse([{ ...noisy, results: [noisy.results[0]] }]).results[0];
const repeated = out.results.find((r) => r.url === noisy.results[0].url);
assert.equal(repeated.score, single.score, 'one list contributes only its best rank for a page');
assert.equal(repeated.title, 'First title');
assert.equal(repeated.snippet, 'A longer useful snippet');
assert.equal(repeated.published, '2026-12-30');
assert.deepEqual(repeated.engines, ['a']);
assert.deepEqual(lists, original, 'fusion leaves engine responses intact');

// The same engine answering a different query is still an independent ranked list, including follow-up weights.
const second = { ...noisy, query: 'follow-up', weight: 0.5 };
const weighted = fuse([noisy, second]).results[0];
const unique = fuse([{ ...noisy, results: noisy.results.slice(0, 1) }, { ...second, results: noisy.results.slice(0, 1) }]).results[0];
assert.equal(weighted.score, unique.score);
assert.equal(weighted.score, Math.round((1.5 / 61) * 1e5) / 1e5);
assert.deepEqual(weighted.queries, ['q', 'follow-up']);
assert.deepEqual(weighted.engines, ['a']);
console.log(`search-fusion-votes: consensus leads; duplicate score ${repeated.score}; weighted queries ${weighted.score}`);
