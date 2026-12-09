'use strict';
// A Basic key in either form (12-08: DataForSEO's key, saved as the base64 of login:password, was encoded again by the
// Setup test and the search adapters, so a good key read as refused).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { basicAuthOf } = require('../server/basic-auth');

const pair = 'ada@example.com:s3cret';
const encoded = Buffer.from(pair).toString('base64');
assert.strictEqual(basicAuthOf(pair), `Basic ${encoded}`, 'login:password is encoded');
assert.strictEqual(basicAuthOf(encoded), `Basic ${encoded}`, 'already encoded: sent as it is, not encoded twice');
assert.strictEqual(basicAuthOf(`  ${encoded}\n`), `Basic ${encoded}`, 'surrounding spaces from a paste do not matter');
// an ordinary token that happens to be valid base64 but is not a login:password pair is still encoded
const token = 'abcd1234';
assert.strictEqual(basicAuthOf(token), `Basic ${Buffer.from(token).toString('base64')}`);
assert.strictEqual(basicAuthOf(''), 'Basic ', 'nothing in, nothing to send');
// every caller uses it
for (const f of ['server/owner-inputs.js', 'server/search/adapters/dataforseo.js', 'server/search/adapters/dataforseo-images.js']) {
    assert.ok(fs.readFileSync(path.join(__dirname, '..', f), 'utf8').includes('basicAuthOf('), `${f} uses basicAuthOf`);
}
console.log('basic-auth: login:password or its base64, never encoded twice');
