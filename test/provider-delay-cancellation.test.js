'use strict';
const assert = require('node:assert/strict');
const { getEventListeners } = require('node:events');
const { sleep } = require('../server/providers/common');

(async () => {
    const failures = [];
    const check = async (name, fn) => {
        try { await fn(); console.log(`  ✓ ${name}`); }
        catch (error) { failures.push(error); console.error(`  ✗ ${name}: ${error.message}`); }
    };
    await check('an already cancelled retry never waits successfully', async () => {
        const controller = new AbortController();
        controller.abort();
        await assert.rejects(sleep(20, controller.signal), { code: 'provider.cancelled' });
        assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    });
    await check('completed polling delays leave no listeners on the request', async () => {
        const controller = new AbortController();
        for (let i = 0; i < 20; i++) await sleep(1, controller.signal);
        assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    });
    await check('cancelling a pending delay clears its listener', async () => {
        const controller = new AbortController();
        const pending = sleep(10000, controller.signal);
        const rejected = assert.rejects(pending, { code: 'provider.cancelled' });
        controller.abort();
        await rejected;
        assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
        await sleep(1);
    });
    assert.equal(failures.length, 0, `${failures.length} delay checks failed`);
    console.log('provider-delay-cancellation: 3 checks passed');
})().catch((error) => { console.error(error); process.exitCode = 1; });
