'use strict';
// A model its provider says is gone is retired from the catalogue (12-05: Google answered "gemini-2.5-flash is no
// longer available to new users" on every call for hours while the catalogue kept it active and the setup kept
// recommending it). Only a 400/404/410 naming the model counts; capacity, a bad request or a name sent to the wrong
// provider never retires anything.
const assert = require('assert');
const { classifyFailure, CLASSES } = require('../server/providers/failure');

const err = (status, message) => Object.assign(new Error(message), { status });
const cls = (status, message) => (classifyFailure(err(status, message)) || {}).class;

assert.ok(CLASSES.includes('gone'));
assert.strictEqual(cls(404, 'This model models/gemini-2.5-flash is no longer available to new users. Please update your code'), 'gone');
assert.strictEqual(cls(404, 'models/gemini-3.8-flash-lite is not found for API version v1beta, or is not supported for generateContent.'), 'gone');
assert.strictEqual(cls(400, 'The model `gpt-4-32k` has been deprecated'), 'gone');
assert.strictEqual(cls(404, 'model_not_found: The model does not exist'), 'gone');
assert.strictEqual(cls(410, 'This model has been decommissioned'), 'gone');
assert.strictEqual(cls(400, 'Invalid model: gemini-2.5-flash'), 'gone', 'a provider refusing the name (the wrong provider has no row to retire)');

assert.strictEqual(cls(503, 'This model is currently experiencing high demand.'), 'transient', 'high demand is not gone');
assert.notStrictEqual(cls(429, 'You exceeded your current quota for this model'), 'gone', 'a quota is not gone');
assert.strictEqual(cls(400, 'Invalid JSON payload received.'), 'request', 'a bad request is not gone');
assert.strictEqual(cls(500, 'model not found in cache, retry'), 'transient', 'a 5xx is never gone');

console.log('model gone: provider-says-gone answers retire the model; capacity and bad requests never do');
