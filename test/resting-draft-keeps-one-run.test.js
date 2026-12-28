'use strict';
const assert = require('node:assert/strict');
const { whileResting } = require('../server/resting-retry');
(async () => {
    const pauses = [];
    let attempts = 0;
    const value = await whileResting(async () => {
        if (++attempts < 4) throw Object.assign(new Error('resting'), { code: 'ai.resting' });
        return 'one draft';
    }, { workflow: 'blog.draft_post', wait: async (ms) => pauses.push(ms) });
    assert.equal(value, 'one draft');
    assert.deepEqual(pauses, [60000, 120000, 240000]);
    let failures = 0;
    await assert.rejects(whileResting(async () => { failures++; throw Object.assign(new Error('resting'), { code: 'ai.resting' }); },
        { workflow: 'blog.draft_post', wait: async () => {} }), { code: 'ai.resting' });
    assert.equal(failures, 7, 'one bounded execution ends after seven attempts');
    for (const [workflow, code] of [['ai.speak', 'ai.resting'], ['blog.draft_post', 'ai.allowance_spent']]) {
        await assert.rejects(whileResting(async () => { throw Object.assign(new Error(code), { code }); },
            { workflow, wait: async () => assert.fail('unrelated errors do not wait') }), { code });
    }
    const ctl = new AbortController();
    await assert.rejects(whileResting(async () => { throw Object.assign(new Error('resting'), { code: 'ai.resting' }); },
        { workflow: 'blog.draft_post', signal: ctl.signal, wait: async () => ctl.abort() }), { name: 'AbortError' });
    console.log('resting drafts retry inside one execution, grow pauses, stop on cancellation and end once');
})().catch((err) => { console.error(err); process.exitCode = 1; });
