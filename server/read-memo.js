'use strict';
/**
 * A per-execution read memo for the registry and owner-config reads the provider pool makes
 * for every candidate offer (server/providers/index.js: getProvider/getModel/controlFor/capHit
 * per provider, several times per execute). One execute over the seeded catalog re-read the
 * same provider rows hundreds of times; on PGlite that dominated the test suites.
 *
 * The memo lives in an AsyncLocalStorage store that pool.execute/candidates open for the
 * duration of one call (runWithMemo) and that nested calls reuse. It never outlives the
 * execution, so a write between executions is always seen, and a write during one deletes
 * its entry (registry upserts do). Outside an execution there is no memo: reads go to the
 * database exactly as before.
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
