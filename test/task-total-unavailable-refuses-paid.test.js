// ov-test: own-process
'use strict';

// Exercise only the admission decision from runs.js, with integer fixture totals.
// Do not boot the service, create a run, consult any ledger or call a provider.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../server/runs'), 'utf8');
const start = source.indexOf('        let spendLeft = null;');
const end = source.indexOf('        let personPays =', start);
assert.ok(start >= 0 && end > start, 'the admission decision is present');
const decide = vm.runInNewContext(`(async (fixture) => {
    let spendConsent = fixture.consent;
    const { principal, runPerson, requester, askedPaid, strictCost, spendConsents } = fixture;
${source.slice(start, end)}
    return { spendLeft, consentRetained: spendConsent !== null };
})`);

async function read({ task, day = 0n, askedPaid = true, strictCost = false }) {
    const taskError = new Error('task cap exhausted');
    const dayError = new Error('day cap exhausted');
    const fixture = {
        consent: { task_cap_nano: 100n, day_cap_nano: 100n },
        principal: { jti: 'sample' }, runPerson: 'sample', requester: { id: 'sample' },
        askedPaid, strictCost,
        spendConsents: {
            taskSpent: async () => { if (task instanceof Error) throw task; return task; },
            daySpent: async () => { if (day instanceof Error) throw day; return day; },
            taskCapError: () => taskError, dayCapError: () => dayError,
        },
    };
    try {
        const value = await decide(fixture);
        return [value.spendLeft, value.consentRetained];
    } catch (err) {
        if (err !== taskError && err !== dayError) throw err;
        return [err.message];
    }
}

(async () => {
    const unavailable = new Error('fixture total unavailable');
    assert.deepEqual(await read({ task: unavailable }), ['task cap exhausted'],
        'unavailable task total must refuse explicit paid admission');
    assert.deepEqual(await read({ task: unavailable, strictCost: true }), ['task cap exhausted']);
    assert.deepEqual(await read({ task: unavailable, askedPaid: false }), [0n, false],
        'unavailable task total removes paid consent from the fallback path');

    assert.deepEqual(await read({ task: 0n }), [100n, true]);
    assert.deepEqual(await read({ task: 40n }), [60n, true]);
    assert.deepEqual(await read({ task: 99n }), [1n, true]);
    assert.deepEqual(await read({ task: 100n }), ['task cap exhausted']);
    assert.deepEqual(await read({ task: 101n }), ['task cap exhausted']);
    assert.deepEqual(await read({ task: 100n, askedPaid: false }), [0n, false]);
    assert.deepEqual(await read({ task: 40n, day: 70n }), [30n, true]);
    assert.deepEqual(await read({ task: 40n, day: unavailable }), ['day cap exhausted']);
    console.log('task-total-unavailable-refuses-paid: 11 assertions passed');
})().catch(err => { console.error(err); process.exitCode = 1; });
