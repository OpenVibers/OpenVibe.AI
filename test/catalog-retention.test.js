'use strict';
// The data policy the Exchange catalog shows (12-09, Codex): Number(null) is 0, so a provider with no stated retention
// read "kept 0 days", a claim of none. Only a number of days is a number; the private rule's word (none, limited,
// standard) is shown beside it, and "none" is 0 days. Nothing stated is no policy at all.
const assert = require('assert');
const { policyOf } = require('../server/exchange/catalog');

const P = (data_policy) => policyOf({ metadata: { data_policy } });
assert.strictEqual(P({ trains: false, retention_days: null }).retention_days, null, 'unknown is unknown, never 0 days');
assert.strictEqual(P({ trains: false, retention_days: false }).retention_days, null);
assert.deepStrictEqual([P({ trains: false, retention: 'none' }).retention_days, P({ trains: false, retention: 'none' }).retention], [0, 'none'], 'none is 0 days');
assert.deepStrictEqual([P({ retention: 'standard' }).retention_days, P({ retention: 'standard' }).retention], [null, 'standard'], 'kept, for an unstated time');
assert.strictEqual(P({ retention_days: 30 }).retention_days, 30);
assert.strictEqual(P({ retention_days: '55' }).retention_days, 55);
assert.strictEqual(P({ retention_days: '' }), null, 'an empty value states nothing');
assert.strictEqual(P({ retention: 'forever' }), null, 'a word the private rule does not know states nothing');
console.log('catalog-retention: unknown retention is never shown as 0 days; none is 0 days');
