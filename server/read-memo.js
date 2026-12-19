'use strict';
/**
 * A per-planning-pass read memo for the registry and owner-config reads the provider pool makes
 * for every candidate offer (server/providers/index.js: getProvider/getModel/controlFor/capHit
 * per provider, several times per candidates() call). One execute over the seeded catalog re-read
 * the same provider rows hundreds of times; on PGlite that dominated the test suites.
 *
 * The memo lives in an AsyncLocalStorage store that pool.candidates() opens for the duration of
 * one planning pass (runWithMemo) and that nested planning calls reuse. It never outlives the
 * pass, and dispatch-time reads in execute() (adapter(), skipReason(), trait/pricing reads) run
 * outside it, so a provider disabled, retired or repriced during an earlier attempt is re-read
 * fresh before a later fallback is dispatched. Outside a planning pass there is no memo: reads
 * go to the database exactly as before.
 */
const { AsyncLocalStorage } = require('async_hooks');

const store = new AsyncLocalStorage();

/** The memo map of the running execution, or null outside one. */
function memo() {
    return store.getStore() || null;
}

/** Run fn inside a read memo, reusing the enclosing execution's memo when there is one. */
function runWithMemo(fn) {
    return memo() ? fn() : store.run(new Map(), fn);
}

module.exports = { memo, runWithMemo };
