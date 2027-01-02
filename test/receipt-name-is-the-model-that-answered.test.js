'use strict';
// The name shown under an answer is the model that answered (the run's provenance), not the model
// the person asked for: when a fallback answered, the receipt must not call the shown name
// "the model you chose" (server/receipt-why.js).
//   node test/receipt-name-is-the-model-that-answered.test.js
const assert = require('assert');
const { receiptOf } = require('../server/receipt-why');

const run = (explain, prov = {}, extra = {}) => ({ status: 'succeeded', explain, provenance: { model: 'llama-3.3-70b', ...prov }, ...extra });

// The person chose deepseek-flash, but llama answered: the shown name is llama, and the sentence
// says they chose a model for this task, not that the shown name is the one they chose.
const answered = receiptOf(run({ objective: 'weird', reasons: [] }, {}, { choice: { model: 'deepseek/deepseek-flash' } }));
assert.strictEqual(answered.chose, 'llama-3.3-70b', 'the shown name is the model that answered');
assert.strictEqual(answered.why, 'you chose the model for this task', 'the sentence does not claim the shown name is the model asked for');

// With a fallback, the old sentence read "the model you chose; the first choice did not answer, so
// the next one did" beside the next model's name: the claim and the note contradicted each other.
const fellBack = receiptOf(run({ objective: 'weird', reasons: [] }, { fallback_used: true }, { choice: { model: 'deepseek/deepseek-flash' } }));
assert.strictEqual(fellBack.chose, 'llama-3.3-70b');
assert.strictEqual(fellBack.why, 'you chose the model for this task; the first choice did not answer, so the next one did',
    'a fallback answer is not called the model you chose');

console.log('receipt-name-is-the-model-that-answered: the shown name is the answering model, never the asked-for one');
