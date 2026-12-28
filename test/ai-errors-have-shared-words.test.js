'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ERROR_WORDS: codes } = require('../server/actions/error-words');
const { safeError } = require('../server/actions/items');
function emitted(source) {
    return [...source.matchAll(/(?:new AiError\(\s*[^,\n]+\s*,\s*|(?:code|error_code)\s*[:=]\s*)['"]([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+)['"]/g)].map((m) => m[1]);
}
function files(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const p = path.join(dir, entry.name);
        return entry.isDirectory() ? files(p) : p.endsWith('.js') ? [p] : [];
    });
}
const found = new Set(files(path.join(__dirname, '../server')).flatMap((file) => emitted(fs.readFileSync(file, 'utf8'))));
const missing = [...found].filter((code) => !codes[code]);
assert.deepEqual(missing, [], 'Every AI error has words: in openvibe-contracts/manifests/ai-run-error-codes.v1.json, or in server/actions/error-words.js until a release brings them');
assert.ok(found.size > 300, 'the check covers AI routes, providers and run failures');
assert.deepEqual(emitted("throw new AiError(503, 'new.failure', 'detail');"), ['new.failure'], 'a newly added code fails the manifest check');
assert.deepEqual(emitted("throw new AiError(status, 'new.dynamic_status', 'detail');"), ['new.dynamic_status']);
for (const code of found) {
    const error = safeError({ code, detail: 'private prompt and provider diagnostic' });
    assert.equal(error.words, codes[code].words);
    assert.ok(error.words && error.next && error.action, code);
    assert.ok(!error.words.includes('private prompt') && !error.words.includes('could not continue:'), code);
}
console.log(`${found.size} emitted AI codes have shared plain words; raw details never enter the list`);
