'use strict';
// Synthetic fixture waits: deadline is an upper bound, not a sleep that keeps
// Node alive after the event arrived. Callers keep their own timeout result.
function deadline(work, ms, onTimeout) {
    let timer;
    const expires = new Promise((resolve, reject) => {
        timer = setTimeout(() => {
            try { resolve(onTimeout()); } catch (err) { reject(err); }
        }, ms);
    });
    return Promise.race([work, expires]).finally(() => clearTimeout(timer));
}

// A fixture is done only after its close callback. Close idle and any remaining
// synthetic connections after stopping listen, so a client's keep-alive does not
// hold teardown. A real close error remains a failed test.
function closeFixtureServer(server) {
    return new Promise((resolve, reject) => {
        server.close(err => err ? reject(err) : resolve());
        server.closeAllConnections?.();
    });
}

// The seed snapshot and backup contain the same rows. The first lease is
// pristine; only subsequent leases need the expensive exact reset. Mark it
// used before handing it out, including failed boots.
async function resetForLease(state, restore) {
    const pristine = state.pristine === true;
    state.pristine = false;
    if (!pristine) await restore(state.testdb.db, state.backup);
}

module.exports = { deadline, closeFixtureServer, resetForLease };
