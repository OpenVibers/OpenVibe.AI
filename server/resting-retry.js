'use strict';

const { setTimeout: sleep } = require('node:timers/promises');

/** A resting draft stays one run. No new admission, billing hold, failure event or retry child. */
async function whileResting(execute, { workflow, signal, wait = (ms) => sleep(ms, undefined, { signal }), pauses = [60_000, 120_000, 240_000, 480_000, 900_000, 900_000] } = {}) {
    for (let attempt = 0; ; attempt++) {
        if (signal) signal.throwIfAborted();
        try { return await execute(); }
        catch (err) {
            if (workflow !== 'blog.draft_post' || err.code !== 'ai.resting' || attempt >= pauses.length || signal?.aborted) throw err;
            await wait(Math.max(pauses[attempt], Math.min(900_000, Number(err.extra?.retry_after_seconds || 0) * 1000)));
        }
    }
}

module.exports = { whileResting };
