'use strict';
/**
 * live.streamer.overview: a JSON answer cut off before its end is read field by field, never stored as prose (12-12:
 * 25 of Live's 130 channel descriptions were the whole JSON, shown on the About tab as {"line":"…","overview":"… fri).
 *
 *   node test/streamer-overview-cut-json.test.js
 */
const assert = require('assert');
const { POSTPROCESS } = require('../server/workflows/hooks');
const pp = POSTPROCESS['live.streamer.overview'];

const cut = '{"line":"Kitchen cooking, dish duty, a napping cat and friends hanging out on camera.","overview":"Alex streams IRL from home, mostly cooking at the stove, washing dishes and wiping down a cluttered kitchen counter, with the occasional session on a big red glass water pipe. In the living room, fri';
const a = pp({ text: cut });
assert.strictEqual(a.overview, 'Alex streams IRL from home, mostly cooking at the stove, washing dishes and wiping down a cluttered kitchen counter, with the occasional session on a big red glass water pipe.');
assert.strictEqual(a.line, 'Kitchen cooking, dish duty, a napping cat and friends hanging out on camera.');
assert.ok(!/[{}"]/.test(a.overview), 'no JSON in the prose');

// A whole answer, as before.
const b = pp({ text: '{"line":"Builds robots.","overview":"Maticus builds and drives robots live."}' });
assert.deepStrictEqual(b, { overview: 'Maticus builds and drives robots live.', line: 'Builds robots.' });

// Cut before any overview: nothing, rather than the JSON.
assert.strictEqual(pp({ text: '{"line":"Kitchen cook' }), null);

// Plain prose stays the overview.
assert.deepStrictEqual(pp({ text: 'Alex streams IRL from home.' }), { overview: 'Alex streams IRL from home.' });
console.log('streamer overview: a cut JSON answer is read field by field, never kept as prose');
