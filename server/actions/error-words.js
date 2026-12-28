'use strict';
// Words for every code a run can end with: openvibe-contracts' shared list, and the codes AI has had since the pinned release.
// A code moves out of HERE when a Contracts release brings its words; the shared words win.
const { codes } = require('openvibe-contracts/manifests/ai-run-error-codes.v1.json');
const LATER = { words: 'The payment is unavailable right now.', next: 'Try again later.', action: 'retry_later' };
const HERE = {
    'billing.physical_cap': { words: 'This work would cost more than its limit allows.', next: 'Ask for less, or raise the limit.', action: 'open' },
    'billing.physical_disabled': LATER,
    'billing.physical_rate_unavailable': LATER,
    'billing.physical_unavailable': LATER,
};
module.exports = { ERROR_WORDS: { ...HERE, ...codes } };
