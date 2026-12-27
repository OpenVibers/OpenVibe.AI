'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const { deadline, closeFixtureServer, resetForLease } = require('./helpers/waits');

(async () => {
    // No wall sleeps to prove cancellation; track the actual scheduled timers.
    const realSet = global.setTimeout, realClear = global.clearTimeout;
    const pending = new Set();
    global.setTimeout = (fn, ms, ...args) => {
        let timer;
        timer = realSet(() => { pending.delete(timer); fn(...args); }, ms);
        pending.add(timer);
        return timer;
    };
    global.clearTimeout = timer => { pending.delete(timer); realClear(timer); };
    try {
        assert.equal(await deadline(Promise.resolve('event arrived'), 8000, () => { throw new Error('too late'); }), 'event arrived');
        assert.equal(pending.size, 0, 'successful event clears its deadline');
        const problem = new Error('fixture failed');
        await assert.rejects(deadline(Promise.reject(problem), 8000, () => 'timeout'), err => err === problem);
        assert.equal(pending.size, 0, 'original rejection also clears its deadline');
        await assert.rejects(deadline(new Promise(() => {}), 0, () => { throw problem; }), err => err === problem);
        assert.equal(await deadline(new Promise(() => {}), 0, () => 'not ready'), 'not ready');
        assert.equal(pending.size, 0);
    } finally {
        for (const timer of pending) realClear(timer);
        global.setTimeout = realSet;
        global.clearTimeout = realClear;
    }

    // No claim of production draining: this is a local test-only fixture.
    const server = http.createServer((req,res) => res.end('ready'));
    await new Promise(r => server.listen(0,'127.0.0.1',r));
    assert.equal(await (await fetch('http://127.0.0.1:'+server.address().port)).text(),'ready');
    await closeFixtureServer(server);
    assert.equal(server.listening,false);
    const closeError = new Error('fixture close failed');
    await assert.rejects(closeFixtureServer({close: cb=>cb(closeError),closeAllConnections() {}}), err=>err===closeError);

    let restores=0;
    const db={rows:['baseline']}, backup=['baseline'];
    const state={testdb:{db},backup,pristine:true};
    const restore=async (actual, saved)=>{restores++;actual.rows=[...saved];};
    await resetForLease(state, restore);
    assert.equal(restores,0,'initial fresh snapshot does not restore identical public rows');
    db.rows.push('previous test row');
    await resetForLease(state, restore);
    assert.equal(restores,1,'second lease must restore');
    assert.deepEqual(db.rows,['baseline']);
    db.rows.push('failed boot row');
    const problemForReset = new Error('restore failed');
    await assert.rejects(resetForLease(state,async()=>{throw problemForReset;}),err=>err===problemForReset);
    await resetForLease(state, restore);
    assert.deepEqual(db.rows,['baseline'],'failed lease never marks the snapshot pristine');
    console.log('fixture waits: timers cleared, error preserved, HTTP close awaited, first-only pristine lease');
})().catch(err=>{console.error(err);process.exitCode=1;});
