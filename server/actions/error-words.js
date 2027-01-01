'use strict';
// Words for every code a run can end with: openvibe-contracts' shared list, and the codes AI has had since the pinned release.
// A code moves out of HERE when a Contracts release brings its words; the shared words win.
const { codes } = require('openvibe-contracts/manifests/ai-run-error-codes.v1.json');
const LATER = { words: 'The payment is unavailable right now.', next: 'Try again later.', action: 'retry_later' };
const HERE = {
    // The advice run outlasted the wait: its use stays counted (a retry is refused), so the next step is to look, not retry.
    'advisor.timeout': { words: 'The helper model is still working on its advice.', next: 'Open the task to check its details.', action: 'open' },
    'ai.speech_cap_reached': { words: 'Cloud voices have used what OpenVibe spends on them for now.', next: 'Try again later, or let your device read.', action: 'retry_later' },
    'billing.hold_mismatch': { words: 'The payment was set aside for someone else, so this work did not start.', next: 'Open the task to check its details.', action: 'open' },
    'billing.receipt_mismatch': { words: 'The payment receipt does not match this work.', next: 'Open the task to check its details.', action: 'open' },
    'billing.physical_cap': { words: 'This work would cost more than its limit allows.', next: 'Ask for less, or raise the limit.', action: 'open' },
    'billing.physical_disabled': LATER,
    'billing.physical_rate_unavailable': LATER,
    'billing.physical_unavailable': LATER,
    'setup.cap_unsupported': { words: 'This step has no monthly cap.', next: 'Open the task to check its details.', action: 'open' },
    // A shared computer measured slow is cut while a person waits; the network normally answers, so this shows only if none could.
    'community.first_answer': { words: 'The shared computer was too slow to answer while you waited.', next: 'Try again later.', action: 'retry_later' },
    'deep_dive.ended': { words: 'This research has ended, so its sites can no longer change.', next: 'Open the task to check its details.', action: 'open' },
    'deep_dive.too_many_sites': { words: 'The research has more sites than it can capture.', next: 'Drop a site for each one you add.', action: 'open' },
    'exchange.free_busy': { words: 'The free model is busy with other work right now.', next: 'Try again in a few seconds, or use a model paid from Balance.', action: 'retry_later' },
    'exchange.key_cap_held': { words: 'Calls that are still running hold the rest of this key\'s monthly cap.', next: 'Try again when one of them has finished.', action: 'retry_later' },
    'gpu.no_rent_key': { words: 'This private model server cannot be locked with a key of its own here.', next: 'Open the task to check its details.', action: 'open' },
    'idempotency.incomplete': { words: 'The first request with this key is still running, or it stopped before it finished, so there is no complete answer to repeat yet.', next: 'Wait a moment and ask again, or send it with a new Idempotency-Key.', action: 'retry_later' },
    'input.unsupported_media_type': { words: 'The request was sent in a format this does not read.', next: 'Send it again as JSON.', action: 'open' },
    'layout.suggest_slow': { words: 'The model took too long to suggest a layout.', next: 'Try again later.', action: 'retry_later' },
    'memory.discovery_changed': { words: 'The memory service holds different notes than when you looked.', next: 'Look again, then choose.', action: 'open' },
    'memory.service_disconnected': { words: 'The memory service was disconnected during the sync.', next: 'Connect it again to sync.', action: 'open' },
    // Deleting a monitor whose cut-off run still holds part of its key's cap (server/search/monitors.js): it stays until the hold goes back.
    // A monitor run closed by the restart tick, or its monitor deleted, before its hold on the key committed: it took no hold.
    'search.monitor_run_closed': { words: 'This run was closed before it could set aside part of its key\'s monthly cap, so it did not search and nothing was charged.', next: 'The next run searches again.', action: 'open' },
    'search.monitor_busy': { words: 'A run of this monitor still holds part of its key\'s monthly cap, so the monitor was not deleted yet.', next: 'Try again in a minute.', action: 'retry_later' },
};
module.exports = { ERROR_WORDS: { ...HERE, ...codes } };
