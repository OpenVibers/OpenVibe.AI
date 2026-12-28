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
    'input.unsupported_media_type': { words: 'The request was sent in a format this does not read.', next: 'Send it again as JSON.', action: 'open' },
    'memory.discovery_changed': { words: 'The memory service holds different notes than when you looked.', next: 'Look again, then choose.', action: 'open' },
    'memory.service_disconnected': { words: 'The memory service was disconnected during the sync.', next: 'Connect it again to sync.', action: 'open' },
};
module.exports = { ERROR_WORDS: { ...HERE, ...codes } };
